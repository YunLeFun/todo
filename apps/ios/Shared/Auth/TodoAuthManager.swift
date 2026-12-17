import Foundation

nonisolated final class TodoAuthManager: @unchecked Sendable {
    private struct MemoryAccessToken: Sendable {
        let uid: String
        let sessionId: String
        let token: String
        let expiresAtMs: Int64
        let profileScopeGranted: Bool?
    }

    private static let tokenSkewMs: Int64 = 15_000
    private static let profileTtlMs: Int64 = 15 * 60 * 1000

    private let storage: AuthSessionStorage
    private let oauthClient: OAuthClient
    private let nowMs: @Sendable () -> Int64
    private let deploymentId: String
    private let lock = NSLock()

    private var callbackGeneration: Int64 = 0
    private var activeCallbackGeneration: Int64?
    private var sessionGeneration: Int64 = 0
    private var memoryAccessToken: MemoryAccessToken?
    private var inFlightRefresh: (generation: Int64, task: Task<(token: String, profileScopeGranted: Bool?), Error>)?
    private var inFlightProfileRefresh: (generation: Int64, fetchesProfile: Bool, task: Task<Void, Never>)?
    private var _snapshot: AuthSnapshot
    private var snapshotObservers: [UUID: @Sendable (AuthSnapshot) -> Void] = [:]

    var snapshot: AuthSnapshot {
        withLock { _snapshot }
    }

    init(
        storage: AuthSessionStorage,
        oauthClient: OAuthClient = OAuthClient(),
        nowMs: @escaping @Sendable () -> Int64 = { TodoDateUtils.currentEpochMillis() },
        deploymentId: String = TodoConfig.deploymentId
    ) {
        self.storage = storage
        self.oauthClient = oauthClient
        self.nowMs = nowMs
        self.deploymentId = deploymentId
        self._snapshot = Self.readInitialSnapshot(storage: storage, deploymentId: deploymentId)
    }

    private func withLock<T>(_ body: () throws -> T) rethrows -> T {
        lock.lock()
        defer { lock.unlock() }
        return try body()
    }

    @discardableResult
    func observeSnapshot(_ handler: @escaping @Sendable (AuthSnapshot) -> Void) -> UUID {
        let id = UUID()
        let current = withLock {
            snapshotObservers[id] = handler
            return _snapshot
        }
        handler(current)
        return id
    }

    func removeObserver(_ id: UUID) {
        _ = withLock {
            snapshotObservers.removeValue(forKey: id)
        }
    }

    func beginAuthUrl(switchAccount: Bool = false, expectedLoginUid: String? = nil) -> URL? {
        beginAuthUrlInternal(
            switchAccount: switchAccount,
            expectedLoginUid: switchAccount ? nil : expectedLoginUid,
            expectedUpgradeUid: nil,
            expectedUpgradeSessionId: nil
        )
    }

    func cancelLogin(state: String) {
        withLock { _ = try? storage.consumePendingFlow(state: state) }
    }

    func beginProfileUpgradeAuthUrl() -> URL? {
        let target: (uid: String, sessionId: String)? = withLock {
            guard let session = try? readMatchingSessionLocked(),
                  !session.reauthRequired,
                  !session.uid.isEmpty
            else {
                updateSnapshotLocked(_snapshot.with(errorMessage: "当前会话状态无效，请重新登录后再试"))
                return nil
            }
            return (session.uid, session.sessionId)
        }
        guard let target else { return nil }
        return beginAuthUrlInternal(
            switchAccount: false,
            expectedUpgradeUid: target.uid,
            expectedUpgradeSessionId: target.sessionId
        )
    }

    private func beginAuthUrlInternal(
        switchAccount: Bool,
        expectedLoginUid: String? = nil,
        expectedUpgradeUid: String?,
        expectedUpgradeSessionId: String?
    ) -> URL? {
        let state = PkceUtils.generateRandomToken(byteCount: 24)
        let nonce = PkceUtils.generateRandomToken(byteCount: 24)
        let codeVerifier = PkceUtils.generateRandomToken(byteCount: 32)
        let codeChallenge = PkceUtils.computeCodeChallenge(codeVerifier)
        let redirectUri = TodoConfig.redirectUri

        do {
            try withLock {
                callbackGeneration += 1
                try storage.writePendingFlow(
                    PendingAuthFlow(
                        state: state,
                        nonce: nonce,
                        codeVerifier: codeVerifier,
                        redirectUri: redirectUri,
                        deploymentId: deploymentId,
                        expectedLoginUid: expectedLoginUid,
                        expectedUpgradeUid: expectedUpgradeUid,
                        expectedUpgradeSessionId: expectedUpgradeSessionId,
                        createdAt: nowMs()
                    )
                )
            }
        } catch {
            withLock {
                updateSnapshotLocked(_snapshot.with(busy: false, errorMessage: (error as? LocalizedError)?.errorDescription ?? error.localizedDescription))
            }
            return nil
        }

        // Custom-scheme native client requires explicit consent per `YunLeFun/api` policy.
        let prompt = switchAccount ? "login consent select_account" : "consent"
        return oauthClient.buildAuthorizeUrl(
            redirectUri: redirectUri,
            state: state,
            nonce: nonce,
            codeChallenge: codeChallenge,
            prompt: prompt
        )
    }

    @discardableResult
    func completeCallback(url: URL) async -> Result<AuthSnapshot, Error> {
        switch oauthClient.parseCallbackUrl(url) {
        case .failure(let message, let failureState, let isProviderError):
            withLock {
                if let failureState {
                    do {
                        if try storage.consumePendingFlow(state: failureState) != nil {
                            activeCallbackGeneration = nil
                            updateSnapshotLocked(_snapshot.with(busy: false, errorMessage: message))
                        }
                    } catch {
                        activeCallbackGeneration = nil
                        updateSnapshotLocked(_snapshot.with(busy: false, errorMessage: (error as? LocalizedError)?.errorDescription ?? error.localizedDescription))
                    }
                } else if activeCallbackGeneration == nil && !_snapshot.busy {
                    let diagnostic = isProviderError ? "授权回调缺少状态校验，请重新发起登录" : message
                    updateSnapshotLocked(_snapshot.with(errorMessage: diagnostic))
                }
            }
            return .failure(OAuthTokenError(status: 400, code: "invalid_callback", message: message))

        case .success(let code, let state):
            let preparedResult: Result<(flow: PendingAuthFlow, startGeneration: Int64)?, Error> = withLock {
                do {
                    guard let consumed = try storage.consumePendingFlow(state: state) else {
                        let msg = "授权会话已过期或状态不匹配，请重新发起登录"
                        if activeCallbackGeneration == nil && !_snapshot.busy {
                            updateSnapshotLocked(_snapshot.with(errorMessage: msg))
                        }
                        return .success(nil)
                    }
                    let flowDeployment = (consumed.deploymentId?.isEmpty == false) ? consumed.deploymentId! : TodoConfig.officialDeploymentId
                    guard flowDeployment == deploymentId else {
                        let msg = "授权会话与当前部署不匹配，请重新发起登录"
                        if activeCallbackGeneration == nil && !_snapshot.busy {
                            updateSnapshotLocked(_snapshot.with(errorMessage: msg))
                        }
                        return .success(nil)
                    }
                    let gen = callbackGeneration
                    activeCallbackGeneration = gen
                    updateSnapshotLocked(_snapshot.with(busy: true, errorMessage: .set(nil)))
                    return .success((consumed, gen))
                } catch {
                    let msg = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
                    activeCallbackGeneration = nil
                    updateSnapshotLocked(_snapshot.with(busy: false, errorMessage: msg))
                    return .failure(error)
                }
            }

            let prepared: (flow: PendingAuthFlow, startGeneration: Int64)?
            switch preparedResult {
            case .failure(let error):
                return .failure(error)
            case .success(let value):
                prepared = value
            }

            guard let prepared else {
                return .failure(OAuthTokenError(status: 400, code: "state_mismatch", message: "授权会话已过期或状态不匹配，请重新发起登录"))
            }

            do {
                let tokens = try await oauthClient.exchangeAuthorizationCode(
                    code: code,
                    redirectUri: prepared.flow.redirectUri,
                    codeVerifier: prepared.flow.codeVerifier
                )
                let uid = try await oauthClient.probeSubject(accessToken: tokens.accessToken)
                if let expected = prepared.flow.expectedLoginUid, expected != uid {
                    throw UpgradeAuthAbortedError(message: "登录账号与所选账号不一致，已取消登录。请使用其他账号登录。")
                }
                if let expectedUid = prepared.flow.expectedUpgradeUid, expectedUid != uid {
                    throw UpgradeAuthAbortedError(
                        message: "当前云乐坊登录账号（\(uid)）与待升级账号（\(expectedUid)）不一致，已取消切换；请使用「切换账号」"
                    )
                }
                guard let refreshToken = tokens.refreshToken, !refreshToken.isEmpty else {
                    throw OAuthTokenError(status: 502, code: "missing_refresh_token", message: "认证服务未返回离线刷新令牌")
                }
                let profileScopeGranted = oauthClient.resolveProfileScopeGranted(
                    accessToken: tokens.accessToken,
                    responseScope: tokens.scope
                )
                let sessionId = UUID().uuidString.lowercased()

                let persistedOutcome: Result<(snapshot: AuthSnapshot, generation: Int64), Error> = try withLock {
                    if let expectedUid = prepared.flow.expectedUpgradeUid {
                        guard let active = try? readMatchingSessionLocked(),
                              active.uid == expectedUid,
                              prepared.flow.expectedUpgradeSessionId == nil || active.sessionId == prepared.flow.expectedUpgradeSessionId
                        else {
                            throw UpgradeAuthAbortedError(
                                message: "授权期间当前账号已退出或已切换，已取消本次授权升级"
                            )
                        }
                    }
                    if callbackGeneration != prepared.startGeneration {
                        return .failure(SessionSwitchedError())
                    }
                    try storage.writeSession(
                        PersistedAuthSession(
                            uid: uid,
                            sessionId: sessionId,
                            deploymentId: deploymentId,
                            refreshToken: refreshToken,
                            reauthRequired: false,
                            updatedAt: nowMs(),
                            profileScopeGranted: profileScopeGranted
                        )
                    )
                    callbackGeneration += 1
                    activeCallbackGeneration = nil
                    sessionGeneration += 1
                    let newGeneration = sessionGeneration
                    inFlightRefresh = nil
                    inFlightProfileRefresh = nil
                    memoryAccessToken = MemoryAccessToken(
                        uid: uid,
                        sessionId: sessionId,
                        token: tokens.accessToken,
                        expiresAtMs: nowMs() + tokens.expiresIn * 1000,
                        profileScopeGranted: profileScopeGranted
                    )
                    let authenticated = AuthSnapshot(
                        status: .authenticated,
                        uid: uid,
                        sessionId: sessionId,
                        profileScopeGranted: profileScopeGranted
                    )
                    updateSnapshotLocked(authenticated)
                    return .success((authenticated, newGeneration))
                }

                let initial: (snapshot: AuthSnapshot, generation: Int64)
                switch persistedOutcome {
                case .failure(let error):
                    return .failure(error)
                case .success(let value):
                    initial = value
                }

                if profileScopeGranted != false,
                   let info = try? await oauthClient.fetchUserInfo(accessToken: tokens.accessToken),
                   info.sub == uid
                {
                    let enriched: AuthSnapshot = withLock {
                        guard sessionGeneration == initial.generation,
                              let current = try? readMatchingSessionLocked(),
                              current.uid == uid,
                              current.sessionId == sessionId
                        else {
                            return initial.snapshot
                        }
                        let profileUpdatedAt = nowMs()
                        let nextProfileScopeGranted = current.profileScopeGranted
                            ?? profileScopeGranted
                            ?? (info.hasProfileClaims ? true : nil)
                        try? storage.writeSession(
                            PersistedAuthSession(
                                uid: current.uid,
                                sessionId: current.sessionId,
                                deploymentId: deploymentId,
                                refreshToken: current.refreshToken,
                                reauthRequired: current.reauthRequired,
                                updatedAt: current.updatedAt,
                                displayName: info.displayName,
                                avatarUrl: info.avatarUrl,
                                profileUpdatedAt: profileUpdatedAt,
                                profileScopeGranted: nextProfileScopeGranted
                            )
                        )
                        let updatedSnapshot = AuthSnapshot(
                            status: current.reauthRequired ? .reauthRequired : .authenticated,
                            uid: uid,
                            sessionId: sessionId,
                            displayName: info.displayName,
                            avatarUrl: info.avatarUrl,
                            profileUpdatedAt: profileUpdatedAt,
                            profileScopeGranted: nextProfileScopeGranted,
                            busy: activeCallbackGeneration != nil,
                            errorMessage: _snapshot.errorMessage
                        )
                        updateSnapshotLocked(updatedSnapshot)
                        return updatedSnapshot
                    }
                    return .success(enriched)
                }

                return .success(initial.snapshot)
            } catch {
                withLock {
                    if activeCallbackGeneration == prepared.startGeneration {
                        activeCallbackGeneration = nil
                        var fallback = Self.readInitialSnapshot(storage: storage, deploymentId: deploymentId)
                        fallback.busy = false
                        fallback.errorMessage = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
                        updateSnapshotLocked(fallback)
                    }
                }
                return .failure(error)
            }
        }
    }

    func getAccessToken(
        forceRefresh: Bool = false,
        expectedUid: String? = nil,
        expectedSessionId: String? = nil,
        allowReauthOnFailure: Bool = true
    ) async throws -> String {
        try await getAccessTokenWithGrant(
            forceRefresh: forceRefresh,
            expectedUid: expectedUid,
            expectedSessionId: expectedSessionId,
            allowReauthOnFailure: allowReauthOnFailure
        ).token
    }

    private func getAccessTokenWithGrant(
        forceRefresh: Bool = false,
        expectedUid: String? = nil,
        expectedSessionId: String? = nil,
        allowReauthOnFailure: Bool = true
    ) async throws -> (token: String, profileScopeGranted: Bool?) {
        enum AccessLookup {
            case cached(token: String, profileScopeGranted: Bool?)
            case refresh(task: Task<(token: String, profileScopeGranted: Bool?), Error>, uid: String, sessionId: String, generation: Int64)
        }

        let lookup: AccessLookup = try withLock {
            guard let session = try readMatchingSessionLocked() else {
                throw ReauthRequiredError(message: "尚未登录云乐坊账号")
            }
            try assertSessionMatches(session, expectedUid: expectedUid, expectedSessionId: expectedSessionId)
            if session.reauthRequired || session.refreshToken.isEmpty {
                throw ReauthRequiredError()
            }
            if !forceRefresh,
               let current = memoryAccessToken,
               current.uid == session.uid,
               current.sessionId == session.sessionId,
               current.expiresAtMs - Self.tokenSkewMs > nowMs()
            {
                return .cached(
                    token: current.token,
                    profileScopeGranted: current.profileScopeGranted ?? session.profileScopeGranted
                )
            }
            let uid = session.uid
            let sessionId = session.sessionId
            let generation = sessionGeneration
            if let existing = inFlightRefresh, existing.generation == generation {
                return .refresh(task: existing.task, uid: uid, sessionId: sessionId, generation: generation)
            }
            let refreshToken = session.refreshToken
            let task = Task<(token: String, profileScopeGranted: Bool?), Error> { [self] in
                try await performRefresh(
                    uid: uid,
                    sessionId: sessionId,
                    refreshToken: refreshToken,
                    generation: generation
                )
            }
            inFlightRefresh = (generation: generation, task: task)
            return .refresh(task: task, uid: uid, sessionId: sessionId, generation: generation)
        }

        switch lookup {
        case .cached(let token, let profileScopeGranted):
            return (token: token, profileScopeGranted: profileScopeGranted)
        case .refresh(let task, let uid, let sessionId, let generation):
            do {
                return try await task.value
            } catch let tokenError as OAuthTokenError {
                let mappedError: Error = withLock {
                    let currentAfter = try? readMatchingSessionLocked()
                    guard sessionGeneration == generation,
                          let currentAfter,
                          currentAfter.uid == uid,
                          currentAfter.sessionId == sessionId
                    else {
                        return SessionSwitchedError()
                    }
                    if allowReauthOnFailure,
                       tokenError.status == 400 || tokenError.status == 401 || tokenError.status == 403 || tokenError.code == "invalid_grant" || tokenError.code == "unauthorized_client"
                    {
                        markReauthRequiredLocked(
                            errorMessage: tokenError.message,
                            expectedUid: uid,
                            expectedSessionId: sessionId
                        )
                        return ReauthRequiredError()
                    }
                    return tokenError
                }
                throw mappedError
            }
        }
    }

    private func performRefresh(
        uid: String,
        sessionId: String,
        refreshToken: String,
        generation: Int64
    ) async throws -> (token: String, profileScopeGranted: Bool?) {
        defer {
            withLock {
                if inFlightRefresh?.generation == generation {
                    inFlightRefresh = nil
                }
            }
        }

        do {
            let refreshed = try await oauthClient.refreshAccessToken(refreshToken: refreshToken)
            return try withLock {
                let currentAfter = try readMatchingSessionLocked()
                guard sessionGeneration == generation,
                      let currentAfter,
                      currentAfter.uid == uid,
                      currentAfter.sessionId == sessionId
                else {
                    throw SessionSwitchedError()
                }

                let nextRefresh = refreshed.refreshToken ?? currentAfter.refreshToken
                let resolvedProfileScopeGranted = oauthClient.resolveProfileScopeGranted(
                    accessToken: refreshed.accessToken,
                    responseScope: refreshed.scope
                )
                let nextProfileScopeGranted = resolvedProfileScopeGranted ?? currentAfter.profileScopeGranted
                try storage.writeSession(
                    PersistedAuthSession(
                        uid: currentAfter.uid,
                        sessionId: currentAfter.sessionId,
                        deploymentId: deploymentId,
                        refreshToken: nextRefresh,
                        reauthRequired: false,
                        updatedAt: nowMs(),
                        displayName: currentAfter.displayName,
                        avatarUrl: currentAfter.avatarUrl,
                        profileUpdatedAt: currentAfter.profileUpdatedAt,
                        profileScopeGranted: nextProfileScopeGranted
                    )
                )
                memoryAccessToken = MemoryAccessToken(
                    uid: uid,
                    sessionId: sessionId,
                    token: refreshed.accessToken,
                    expiresAtMs: nowMs() + refreshed.expiresIn * 1000,
                    profileScopeGranted: nextProfileScopeGranted
                )
                updateSnapshotLocked(
                    AuthSnapshot(
                        status: .authenticated,
                        uid: uid,
                        sessionId: sessionId,
                        displayName: currentAfter.displayName,
                        avatarUrl: currentAfter.avatarUrl,
                        profileUpdatedAt: currentAfter.profileUpdatedAt,
                        profileScopeGranted: nextProfileScopeGranted,
                        busy: activeCallbackGeneration != nil,
                        errorMessage: activeCallbackGeneration != nil ? _snapshot.errorMessage : nil
                    )
                )
                return (token: refreshed.accessToken, profileScopeGranted: nextProfileScopeGranted)
            }
        } catch let tokenError as OAuthTokenError {
            let sessionValid = withLock {
                let currentAfter = try? storage.readSession()
                return sessionGeneration == generation
                    && currentAfter?.uid == uid
                    && currentAfter?.sessionId == sessionId
            }
            if !sessionValid {
                throw SessionSwitchedError()
            }
            throw tokenError
        }
    }

    func refreshProfileIfNeeded(force: Bool = false) async {
        while true {
            enum Lookup {
                case none
                case join(Task<Void, Never>)
                case awaitBeforeRetry(Task<Void, Never>)
            }

            let lookup: Lookup = withLock {
                guard let session = try? readMatchingSessionLocked(),
                      !session.reauthRequired,
                      !session.refreshToken.isEmpty
                else {
                    return .none
                }
                if !force && session.profileScopeGranted == false {
                    return .none
                }
                let profileFresh: Bool
                if let updatedAt = session.profileUpdatedAt {
                    let age = nowMs() - updatedAt
                    profileFresh = age >= 0 && age < Self.profileTtlMs
                } else {
                    profileFresh = false
                }
                let grantUnknown = (session.profileScopeGranted == nil)
                if !force && !grantUnknown && profileFresh {
                    return .none
                }
                let fetchesProfile = force || !profileFresh
                if let existing = inFlightProfileRefresh, existing.generation == sessionGeneration {
                    if force && !existing.fetchesProfile {
                        return .awaitBeforeRetry(existing.task)
                    }
                    return .join(existing.task)
                }
                let uid = session.uid
                let sessionId = session.sessionId
                let generation = sessionGeneration
                let created = Task<Void, Never> { [self] in
                    await performProfileRefresh(
                        uid: uid,
                        sessionId: sessionId,
                        generation: generation,
                        force: force,
                        profileFresh: profileFresh
                    )
                }
                inFlightProfileRefresh = (generation: generation, fetchesProfile: fetchesProfile, task: created)
                return .join(created)
            }

            switch lookup {
            case .none:
                return
            case .join(let task):
                await task.value
                return
            case .awaitBeforeRetry(let task):
                await task.value
            }
        }
    }

    private func performProfileRefresh(
        uid: String,
        sessionId: String,
        generation: Int64,
        force: Bool,
        profileFresh: Bool
    ) async {
        defer {
            withLock {
                if inFlightProfileRefresh?.generation == generation {
                    inFlightProfileRefresh = nil
                }
            }
        }
        do {
            let initial = try await getAccessTokenWithGrant(
                expectedUid: uid,
                expectedSessionId: sessionId,
                allowReauthOnFailure: false
            )
            if let detectedGrant = oauthClient.resolveProfileScopeGranted(accessToken: initial.token, responseScope: nil) {
                persistDetectedProfileScopeGranted(
                    detectedGrant,
                    uid: uid,
                    sessionId: sessionId,
                    generation: generation
                )
                if detectedGrant == false {
                    return
                }
            } else if initial.profileScopeGranted == false {
                return
            }
            if !force && profileFresh {
                return
            }
            let info: AuthUserInfo
            do {
                info = try await oauthClient.fetchUserInfo(accessToken: initial.token)
            } catch let error as OAuthTokenError where error.status == 401 {
                let refreshed = try await getAccessTokenWithGrant(
                    forceRefresh: true,
                    expectedUid: uid,
                    expectedSessionId: sessionId,
                    allowReauthOnFailure: false
                )
                let refreshedGrant = oauthClient.resolveProfileScopeGranted(accessToken: refreshed.token, responseScope: nil)
                if let refreshedGrant {
                    persistDetectedProfileScopeGranted(
                        refreshedGrant,
                        uid: uid,
                        sessionId: sessionId,
                        generation: generation
                    )
                    if refreshedGrant == false {
                        return
                    }
                } else if refreshed.profileScopeGranted == false {
                    return
                }
                info = try await oauthClient.fetchUserInfo(accessToken: refreshed.token)
            }
            guard info.sub == uid else { return }
            withLock {
                guard sessionGeneration == generation,
                      let current = try? readMatchingSessionLocked(),
                      current.uid == uid,
                      current.sessionId == sessionId
                else {
                    return
                }
                let nextDisplayName = info.hasProfileClaims ? info.displayName : current.displayName
                let nextAvatarUrl: String? = if info.hasProfileClaims {
                    info.pictureRejected ? current.avatarUrl : info.avatarUrl
                } else {
                    current.avatarUrl
                }
                let nextProfileScopeGranted = current.profileScopeGranted ?? (info.hasProfileClaims ? true : nil)
                let checkedAt = nowMs()
                let updated = PersistedAuthSession(
                    uid: current.uid,
                    sessionId: current.sessionId,
                    deploymentId: deploymentId,
                    refreshToken: current.refreshToken,
                    reauthRequired: current.reauthRequired,
                    updatedAt: current.updatedAt,
                    displayName: nextDisplayName,
                    avatarUrl: nextAvatarUrl,
                    profileUpdatedAt: checkedAt,
                    profileScopeGranted: nextProfileScopeGranted
                )
                try? storage.writeSession(updated)
                updateSnapshotLocked(
                    AuthSnapshot(
                        status: current.reauthRequired ? .reauthRequired : .authenticated,
                        uid: current.uid,
                        sessionId: current.sessionId,
                        displayName: nextDisplayName,
                        avatarUrl: nextAvatarUrl,
                        profileUpdatedAt: checkedAt,
                        profileScopeGranted: nextProfileScopeGranted,
                        busy: activeCallbackGeneration != nil,
                        errorMessage: _snapshot.errorMessage
                    )
                )
            }
        } catch {
            // Best-effort profile refresh must never fail sync or force reauth.
        }
    }

    private func persistDetectedProfileScopeGranted(
        _ granted: Bool,
        uid: String,
        sessionId: String,
        generation: Int64
    ) {
        withLock {
            guard sessionGeneration == generation,
                  var current = try? readMatchingSessionLocked(),
                  current.uid == uid,
                  current.sessionId == sessionId,
                  current.profileScopeGranted == nil || (granted == false && current.profileScopeGranted != false)
            else {
                return
            }
            current.profileScopeGranted = granted
            try? storage.writeSession(current)
            updateSnapshotLocked(
                AuthSnapshot(
                    status: current.reauthRequired ? .reauthRequired : .authenticated,
                    uid: current.uid,
                    sessionId: current.sessionId,
                    displayName: current.displayName,
                    avatarUrl: current.avatarUrl,
                    profileUpdatedAt: current.profileUpdatedAt,
                    profileScopeGranted: granted,
                    busy: activeCallbackGeneration != nil,
                    errorMessage: _snapshot.errorMessage
                )
            )
        }
    }

    func markReauthRequired(
        errorMessage: String? = nil,
        expectedUid: String? = nil,
        expectedSessionId: String? = nil
    ) {
        withLock {
            markReauthRequiredLocked(errorMessage: errorMessage, expectedUid: expectedUid, expectedSessionId: expectedSessionId)
        }
    }

    func reloadSessionFromStorage() {
        withLock {
            updateSnapshotLocked(Self.readInitialSnapshot(storage: storage, deploymentId: deploymentId))
        }
    }

    func clearError() {
        withLock {
            updateSnapshotLocked(_snapshot.with(errorMessage: .set(nil)))
        }
    }

    func setBusy(_ busy: Bool) {
        withLock {
            let effectiveBusy = busy || activeCallbackGeneration != nil
            updateSnapshotLocked(_snapshot.with(busy: effectiveBusy))
        }
    }

    func setAuthError(_ message: String?) {
        withLock {
            updateSnapshotLocked(_snapshot.with(busy: activeCallbackGeneration != nil, errorMessage: .set(message)))
        }
    }

    @discardableResult
    func signOut() -> Bool {
        withLock {
            do {
                try storage.writeSession(nil)
                callbackGeneration += 1
                activeCallbackGeneration = nil
                sessionGeneration += 1
                memoryAccessToken = nil
                inFlightRefresh = nil
                inFlightProfileRefresh = nil
                storage.clearPendingFlow()
                updateSnapshotLocked(AuthSnapshot(status: .guest, uid: nil, sessionId: nil))
                return true
            } catch {
                updateSnapshotLocked(
                    _snapshot.with(
                        busy: activeCallbackGeneration != nil,
                        errorMessage: (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
                    )
                )
                return false
            }
        }
    }

    private func markReauthRequiredLocked(
        errorMessage: String?,
        expectedUid: String?,
        expectedSessionId: String?
    ) {
        guard let existing = try? readMatchingSessionLocked() else { return }
        if let expectedUid, existing.uid != expectedUid { return }
        if let expectedSessionId, existing.sessionId != expectedSessionId { return }
        memoryAccessToken = nil
        var updated = existing
        updated.deploymentId = deploymentId
        updated.reauthRequired = true
        updated.updatedAt = nowMs()
        try? storage.writeSession(updated)
        updateSnapshotLocked(
            AuthSnapshot(
                status: .reauthRequired,
                uid: existing.uid,
                sessionId: existing.sessionId,
                displayName: existing.displayName,
                avatarUrl: existing.avatarUrl,
                profileUpdatedAt: existing.profileUpdatedAt,
                profileScopeGranted: existing.profileScopeGranted,
                busy: false,
                errorMessage: errorMessage
            )
        )
    }

    private func assertSessionMatches(
        _ session: PersistedAuthSession,
        expectedUid: String?,
        expectedSessionId: String?
    ) throws {
        if let expectedUid, session.uid != expectedUid {
            throw SessionSwitchedError()
        }
        if let expectedSessionId, session.sessionId != expectedSessionId {
            throw SessionSwitchedError()
        }
    }

    private func updateSnapshotLocked(_ next: AuthSnapshot) {
        _snapshot = next
        let observers = Array(snapshotObservers.values)
        for observer in observers {
            observer(next)
        }
    }

    private func readMatchingSessionLocked() throws -> PersistedAuthSession? {
        try Self.readMatchingSession(storage: storage, deploymentId: deploymentId)
    }

    private static func readMatchingSession(storage: AuthSessionStorage, deploymentId: String) throws -> PersistedAuthSession? {
        guard let persisted = try storage.readSession() else { return nil }
        let sessionDeployment = (persisted.deploymentId?.isEmpty == false) ? persisted.deploymentId! : TodoConfig.officialDeploymentId
        guard sessionDeployment == deploymentId else { return nil }
        return persisted
    }

    private static func readInitialSnapshot(storage: AuthSessionStorage, deploymentId: String = TodoConfig.deploymentId) -> AuthSnapshot {
        do {
            guard let persisted = try readMatchingSession(storage: storage, deploymentId: deploymentId) else {
                return AuthSnapshot(status: .guest)
            }
            if persisted.reauthRequired || persisted.refreshToken.isEmpty {
                return AuthSnapshot(
                    status: .reauthRequired,
                    uid: persisted.uid,
                    sessionId: persisted.sessionId,
                    displayName: persisted.displayName,
                    avatarUrl: persisted.avatarUrl,
                    profileUpdatedAt: persisted.profileUpdatedAt,
                    profileScopeGranted: persisted.profileScopeGranted
                )
            }
            return AuthSnapshot(
                status: .authenticated,
                uid: persisted.uid,
                sessionId: persisted.sessionId,
                displayName: persisted.displayName,
                avatarUrl: persisted.avatarUrl,
                profileUpdatedAt: persisted.profileUpdatedAt,
                profileScopeGranted: persisted.profileScopeGranted
            )
        } catch {
            return AuthSnapshot(
                status: .reauthRequired,
                uid: nil,
                sessionId: nil,
                busy: false,
                errorMessage: (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            )
        }
    }
}

private extension AuthSnapshot {
    nonisolated func with(
        busy: Bool? = nil,
        errorMessage: String?
    ) -> AuthSnapshot {
        var copy = self
        if let busy { copy.busy = busy }
        copy.errorMessage = errorMessage
        return copy
    }

    nonisolated func with(
        busy: Bool? = nil,
        errorMessage: OptionalPatch<String?> = .unchanged
    ) -> AuthSnapshot {
        var copy = self
        if let busy { copy.busy = busy }
        if case let .set(value) = errorMessage {
            copy.errorMessage = value
        }
        return copy
    }
}
