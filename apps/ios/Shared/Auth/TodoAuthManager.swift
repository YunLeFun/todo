import Foundation
import OSLog

nonisolated enum AuthShutdownDrainOutcome: Equatable, Sendable {
    case idle
    case persisted
    case pendingWriteRemains
    case timedOut
}

nonisolated struct TerminationRefreshCapture: Sendable {
    let hasWork: Bool
    fileprivate let inFlightTask: Task<(token: String, profileScopeGranted: Bool?), Error>?
    fileprivate let hadPendingDurableSession: Bool

    fileprivate init(
        inFlightTask: Task<(token: String, profileScopeGranted: Bool?), Error>?,
        hadPendingDurableSession: Bool
    ) {
        self.inFlightTask = inFlightTask
        self.hadPendingDurableSession = hadPendingDurableSession
        self.hasWork = (inFlightTask != nil) || hadPendingDurableSession
    }
}

typealias BackgroundExecutionProtector = @Sendable (_ name: String) -> (@Sendable () -> Void)

nonisolated private final class OnceContinuationResolver<Value: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<Value, Never>?

    init(_ continuation: CheckedContinuation<Value, Never>) {
        self.continuation = continuation
    }

    func resolve(_ value: Value) {
        let pending: CheckedContinuation<Value, Never>? = {
            lock.lock()
            defer { lock.unlock() }
            let cont = continuation
            continuation = nil
            return cont
        }()
        pending?.resume(returning: value)
    }
}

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
    private let backgroundExecutionProtector: BackgroundExecutionProtector?
    private let sleep: @Sendable (Duration) async throws -> Void
    private let deploymentId: String
    private let lock = NSLock()
    // Dedicated fast lock solely for shutdown admission and in-flight refresh tracking; never held across Keychain I/O.
    private let admissionLock = NSLock()

    private var callbackGeneration: Int64 = 0
    private var activeCallbackGeneration: Int64?
    private var sessionGeneration: Int64 = 0
    private var isTerminating = false
    private var activeSessionCache: PersistedAuthSession?
    private var pendingDurableSession: PersistedAuthSession?
    private var memoryAccessToken: MemoryAccessToken?
    private var inFlightRefresh: (generation: Int64, refreshToken: String, task: Task<(token: String, profileScopeGranted: Bool?), Error>)?
    private var inFlightProfileRefresh: (generation: Int64, fetchesProfile: Bool, task: Task<Void, Never>)?
    private let language: AuthErrorLanguage?
    private var _snapshot: AuthSnapshot
    private var snapshotObservers: [UUID: @Sendable (AuthSnapshot) -> Void] = [:]

    var snapshot: AuthSnapshot {
        withLock { _snapshot }
    }

    var hasInFlightRefresh: Bool {
        withAdmissionLock { inFlightRefresh != nil }
    }

    var hasPendingDurableSession: Bool {
        withLock { pendingDurableSession != nil }
    }

    init(
        storage: AuthSessionStorage,
        oauthClient: OAuthClient = OAuthClient(),
        nowMs: @escaping @Sendable () -> Int64 = { TodoDateUtils.currentEpochMillis() },
        deploymentId: String = TodoConfig.deploymentId,
        language: AuthErrorLanguage? = nil,
        backgroundExecutionProtector: BackgroundExecutionProtector? = nil,
        sleep: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
    ) {
        self.storage = storage
        self.oauthClient = oauthClient
        self.nowMs = nowMs
        self.deploymentId = deploymentId
        self.language = language
        self.backgroundExecutionProtector = backgroundExecutionProtector
        self.sleep = sleep
        do {
            let initialSession = try Self.readMatchingSession(storage: storage, deploymentId: deploymentId)
            self.activeSessionCache = initialSession
            self._snapshot = initialSession.map { Self.snapshot(from: $0, language: language) } ?? AuthSnapshot(status: .guest)
        } catch {
            self.activeSessionCache = nil
            self._snapshot = AuthSnapshot(
                status: .reauthRequired,
                uid: nil,
                sessionId: nil,
                busy: false,
                errorMessage: (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            )
        }
    }

    private func withLock<T>(_ body: () throws -> T) rethrows -> T {
        lock.lock()
        defer { lock.unlock() }
        return try body()
    }

    private func withAdmissionLock<T>(_ body: () throws -> T) rethrows -> T {
        admissionLock.lock()
        defer { admissionLock.unlock() }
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
        case .failure(let message, let code, let failureState, let isProviderError):
            withLock {
                let localizedMessage = TodoAuthErrorLocalization.callbackErrorMessage(
                    code: code,
                    rawMessage: message,
                    isProviderError: isProviderError,
                    language: language
                )
                if let failureState {
                    do {
                        if try storage.consumePendingFlow(state: failureState) != nil {
                            activeCallbackGeneration = nil
                            updateSnapshotLocked(_snapshot.with(busy: false, errorMessage: localizedMessage))
                        }
                    } catch {
                        activeCallbackGeneration = nil
                        updateSnapshotLocked(_snapshot.with(busy: false, errorMessage: (error as? LocalizedError)?.errorDescription ?? error.localizedDescription))
                    }
                } else if activeCallbackGeneration == nil && !_snapshot.busy {
                    let diagnostic = isProviderError
                        ? TodoAuthErrorLocalization.missingStateMessage(language: language)
                        : localizedMessage
                    updateSnapshotLocked(_snapshot.with(errorMessage: diagnostic))
                }
            }
            let returnMessage = TodoAuthErrorLocalization.callbackErrorMessage(
                code: code,
                rawMessage: message,
                isProviderError: isProviderError,
                language: language
            )
            return .failure(OAuthTokenError(status: 400, code: code ?? "invalid_callback", message: returnMessage, language: language))

        case .success(let code, let state):
            let preparedResult: Result<(flow: PendingAuthFlow, startGeneration: Int64)?, Error> = withLock {
                do {
                    guard let consumed = try storage.consumePendingFlow(state: state) else {
                        let msg = TodoAuthErrorLocalization.stateMismatchMessage(language: language)
                        if activeCallbackGeneration == nil && !_snapshot.busy {
                            updateSnapshotLocked(_snapshot.with(errorMessage: msg))
                        }
                        return .success(nil)
                    }
                    let flowDeployment = (consumed.deploymentId?.isEmpty == false) ? consumed.deploymentId! : TodoConfig.officialDeploymentId
                    guard flowDeployment == deploymentId else {
                        let msg = TodoAuthErrorLocalization.deploymentMismatchMessage(language: language)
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
                let msg = TodoAuthErrorLocalization.stateMismatchMessage(language: language)
                return .failure(OAuthTokenError(status: 400, code: "state_mismatch", message: msg, language: language))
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
                        guard let active = try? readMatchingSessionLocked(allowFallbackToCache: true),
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
                    let newSession = PersistedAuthSession(
                        uid: uid,
                        sessionId: sessionId,
                        deploymentId: deploymentId,
                        refreshToken: refreshToken,
                        reauthRequired: false,
                        reauthReason: nil,
                        updatedAt: nowMs(),
                        profileScopeGranted: profileScopeGranted
                    )
                    // Require durable persistence before replacing an existing valid pending session.
                    try storage.writeSession(newSession)
                    activeSessionCache = newSession
                    pendingDurableSession = nil
                    callbackGeneration += 1
                    activeCallbackGeneration = nil
                    sessionGeneration += 1
                    let newGeneration = sessionGeneration
                    withAdmissionLock {
                        inFlightRefresh = nil
                    }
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
                              let current = try? readMatchingSessionLocked(allowFallbackToCache: true),
                              current.uid == uid,
                              current.sessionId == sessionId
                        else {
                            return initial.snapshot
                        }
                        let profileUpdatedAt = nowMs()
                        let nextProfileScopeGranted = current.profileScopeGranted
                            ?? profileScopeGranted
                            ?? (info.hasProfileClaims ? true : nil)
                        let enrichedSession = PersistedAuthSession(
                            uid: current.uid,
                            sessionId: current.sessionId,
                            deploymentId: deploymentId,
                            refreshToken: current.refreshToken,
                            reauthRequired: current.reauthRequired,
                            reauthReason: current.reauthReason,
                            updatedAt: current.updatedAt,
                            displayName: info.displayName,
                            avatarUrl: info.avatarUrl,
                            profileUpdatedAt: profileUpdatedAt,
                            profileScopeGranted: nextProfileScopeGranted
                        )
                        persistSessionLocked(enrichedSession)
                        let updatedSnapshot = AuthSnapshot(
                            status: current.reauthRequired ? .reauthRequired : .authenticated,
                            uid: uid,
                            sessionId: sessionId,
                            displayName: info.displayName,
                            avatarUrl: info.avatarUrl,
                            profileUpdatedAt: profileUpdatedAt,
                            profileScopeGranted: nextProfileScopeGranted,
                            busy: activeCallbackGeneration != nil,
                            errorMessage: _snapshot.errorMessage,
                            reauthReason: current.reauthReason
                        )
                        updateSnapshotLocked(updatedSnapshot)
                        return updatedSnapshot
                    }
                    return .success(enriched)
                }

                return .success(initial.snapshot)
            } catch {
                let displayError: String
                if let tokenError = error as? OAuthTokenError {
                    displayError = TodoAuthErrorLocalization.codeExchangeErrorMessage(
                        status: tokenError.status,
                        code: tokenError.code,
                        rawMessage: tokenError.rawMessage,
                        language: language
                    )
                } else {
                    displayError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
                }
                withLock {
                    if activeCallbackGeneration == prepared.startGeneration {
                        activeCallbackGeneration = nil
                        var fallback = snapshotFromCurrentStateLocked()
                        fallback.busy = false
                        fallback.errorMessage = displayError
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
            case refresh(task: Task<(token: String, profileScopeGranted: Bool?), Error>, uid: String, sessionId: String, generation: Int64, refreshToken: String)
        }

        let lookup: AccessLookup = try withLock {
            guard let session = try readMatchingSessionLocked(allowFallbackToCache: true) else {
                throw ReauthRequiredError(message: TodoAuthErrorLocalization.notSignedInMessage(language: language))
            }
            try assertSessionMatches(session, expectedUid: expectedUid, expectedSessionId: expectedSessionId)
            if session.reauthRequired || session.refreshToken.isEmpty {
                let reason = session.reauthReason ?? .sessionExpired
                throw ReauthRequiredError(
                    message: TodoAuthErrorLocalization.reauthMessage(for: reason, language: language),
                    reason: reason
                )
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
            let refreshToken = session.refreshToken
            return try withAdmissionLock {
                if isTerminating {
                    throw CancellationError()
                }
                if let existing = inFlightRefresh, existing.generation == generation {
                    return .refresh(task: existing.task, uid: uid, sessionId: sessionId, generation: generation, refreshToken: existing.refreshToken)
                }
                let task = Task<(token: String, profileScopeGranted: Bool?), Error> { [self] in
                    try await performRefresh(
                        uid: uid,
                        sessionId: sessionId,
                        refreshToken: refreshToken,
                        generation: generation
                    )
                }
                inFlightRefresh = (generation: generation, refreshToken: refreshToken, task: task)
                return .refresh(task: task, uid: uid, sessionId: sessionId, generation: generation, refreshToken: refreshToken)
            }
        }

        switch lookup {
        case .cached(let token, let profileScopeGranted):
            return (token: token, profileScopeGranted: profileScopeGranted)
        case .refresh(let task, let uid, let sessionId, let generation, let refreshToken):
            do {
                return try await task.value
            } catch let tokenError as OAuthTokenError {
                let mappedError: Error = withLock {
                    let currentAfter = try? readMatchingSessionLocked(allowFallbackToCache: true)
                    // Rotation preserves the session ID. A delayed denial must not invalidate its successor.
                    guard sessionGeneration == generation,
                          let currentAfter,
                          currentAfter.uid == uid,
                          currentAfter.sessionId == sessionId,
                          currentAfter.refreshToken == refreshToken
                    else {
                        return SessionSwitchedError()
                    }
                    if allowReauthOnFailure,
                       TodoAuthErrorLocalization.isTerminalRefreshFailure(status: tokenError.status, code: tokenError.code)
                    {
                        let reason = TodoAuthErrorLocalization.classifyRefreshFailure(
                            status: tokenError.status,
                            code: tokenError.code,
                            rawMessage: tokenError.rawMessage
                        )
                        let userMessage = TodoAuthErrorLocalization.reauthMessage(for: reason, language: language)
                        markReauthRequiredLocked(
                            errorMessage: userMessage,
                            reason: reason,
                            expectedUid: uid,
                            expectedSessionId: sessionId
                        )
                        return ReauthRequiredError(message: userMessage, reason: reason)
                    }
                    if tokenError.status >= 500 || tokenError.status == 429 {
                        return OAuthTokenError(
                            status: tokenError.status,
                            code: tokenError.code,
                            message: TodoAuthErrorLocalization.transientRefreshMessage(language: language),
                            language: language
                        )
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
        let endBackgroundProtection = backgroundExecutionProtector?("FinishAuthRefresh")
        defer {
            withAdmissionLock {
                if inFlightRefresh?.generation == generation {
                    inFlightRefresh = nil
                }
            }
            endBackgroundProtection?()
        }

        do {
            let refreshed = try await oauthClient.refreshAccessToken(refreshToken: refreshToken)
            return try withLock {
                let currentAfter = try readMatchingSessionLocked(allowFallbackToCache: true)
                guard sessionGeneration == generation,
                      let currentAfter,
                      currentAfter.uid == uid,
                      currentAfter.sessionId == sessionId,
                      currentAfter.refreshToken == refreshToken
                else {
                    throw SessionSwitchedError()
                }

                let nextRefresh = refreshed.refreshToken ?? currentAfter.refreshToken
                let resolvedProfileScopeGranted = oauthClient.resolveProfileScopeGranted(
                    accessToken: refreshed.accessToken,
                    responseScope: refreshed.scope
                )
                let nextProfileScopeGranted = resolvedProfileScopeGranted ?? currentAfter.profileScopeGranted
                let updatedSession = PersistedAuthSession(
                    uid: currentAfter.uid,
                    sessionId: currentAfter.sessionId,
                    deploymentId: deploymentId,
                    refreshToken: nextRefresh,
                    reauthRequired: false,
                    reauthReason: nil,
                    updatedAt: nowMs(),
                    displayName: currentAfter.displayName,
                    avatarUrl: currentAfter.avatarUrl,
                    profileUpdatedAt: currentAfter.profileUpdatedAt,
                    profileScopeGranted: nextProfileScopeGranted
                )
                // Always retain rotated credential in memory even if durable Keychain write temporarily fails.
                persistSessionLocked(updatedSession)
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
                        errorMessage: activeCallbackGeneration != nil ? _snapshot.errorMessage : nil,
                        reauthReason: nil
                    )
                )
                return (token: refreshed.accessToken, profileScopeGranted: nextProfileScopeGranted)
            }
        } catch let tokenError as OAuthTokenError {
            // Only emit fixed categories. OAuth descriptions can contain untrusted data.
            let category: String
            switch (tokenError.code, tokenError.rawMessage.lowercased()) {
            case ("invalid_grant", "session not found"): category = "session_not_found"
            case ("invalid_grant", "invalid refresh token"): category = "invalid_refresh_token"
            case ("invalid_grant", _): category = "invalid_grant"
            case ("invalid_request", _): category = "invalid_request"
            case ("invalid_target", _): category = "invalid_target"
            case ("transport_error", _): category = "transport_error"
            default: category = "other"
            }
            Logger(subsystem: "fun.yunle.todo", category: "auth-refresh")
                .error("Refresh failed status=\(tokenError.status, privacy: .public) reason=\(category, privacy: .public)")
            let sessionValid = withLock {
                let currentAfter = try? readMatchingSessionLocked(allowFallbackToCache: true)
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
                      let current = try? readMatchingSessionLocked(allowFallbackToCache: true),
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
                    reauthReason: current.reauthReason,
                    updatedAt: current.updatedAt,
                    displayName: nextDisplayName,
                    avatarUrl: nextAvatarUrl,
                    profileUpdatedAt: checkedAt,
                    profileScopeGranted: nextProfileScopeGranted
                )
                persistSessionLocked(updated)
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
                        errorMessage: _snapshot.errorMessage,
                        reauthReason: current.reauthReason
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
                  var current = try? readMatchingSessionLocked(allowFallbackToCache: true),
                  current.uid == uid,
                  current.sessionId == sessionId,
                  current.profileScopeGranted == nil || (granted == false && current.profileScopeGranted != false)
            else {
                return
            }
            current.profileScopeGranted = granted
            persistSessionLocked(current)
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
                    errorMessage: _snapshot.errorMessage,
                    reauthReason: current.reauthReason
                )
            )
        }
    }

    func markReauthRequired(
        errorMessage: String? = nil,
        reason: AuthReauthReason? = nil,
        expectedUid: String? = nil,
        expectedSessionId: String? = nil
    ) {
        withLock {
            markReauthRequiredLocked(
                errorMessage: errorMessage,
                reason: reason,
                expectedUid: expectedUid,
                expectedSessionId: expectedSessionId
            )
        }
    }

    /// Atomically closes admission to new refreshes and captures outstanding work
    /// without blocking on Keychain I/O.
    func beginTermination() -> TerminationRefreshCapture {
        captureWorkNonblocking(closeAdmission: true)
    }

    /// Captures any active refresh or contended/pending credential write without
    /// closing admission or blocking the caller on Keychain I/O.
    func captureInFlightWorkNonblocking() -> TerminationRefreshCapture {
        captureWorkNonblocking(closeAdmission: false)
    }

    private func captureWorkNonblocking(closeAdmission: Bool) -> TerminationRefreshCapture {
        let task: Task<(token: String, profileScopeGranted: Bool?), Error>? = withAdmissionLock {
            if closeAdmission {
                isTerminating = true
            }
            return inFlightRefresh?.task
        }
        // Avoid blocking the main thread if performRefresh currently holds `lock` during a slow Keychain write.
        let hadPending: Bool
        if lock.try() {
            hadPending = pendingDurableSession != nil
            lock.unlock()
        } else {
            hadPending = true
        }
        return TerminationRefreshCapture(
            inFlightTask: task,
            hadPendingDurableSession: hadPending
        )
    }

    func flushPendingDurableSessionIfNeeded() {
        withLock {
            flushPendingDurableSessionLocked()
        }
    }

    func drainAfterTerminationCapture(
        _ capture: TerminationRefreshCapture,
        timeout: Duration = .seconds(4)
    ) async -> AuthShutdownDrainOutcome {
        guard capture.hasWork else {
            return .idle
        }
        let sleepFn = sleep
        return await withCheckedContinuation { continuation in
            let resolver = OnceContinuationResolver(continuation)
            let deadlineTask = Task.detached(priority: .userInitiated) {
                do {
                    try await sleepFn(timeout)
                } catch {
                    return
                }
                guard !Task.isCancelled else { return }
                resolver.resolve(.timedOut)
            }
            Task.detached(priority: .userInitiated) { [self] in
                if let inFlightTask = capture.inFlightTask {
                    _ = try? await inFlightTask.value
                }
                self.flushPendingDurableSessionIfNeeded()
                let stillPending = self.hasPendingDurableSession
                deadlineTask.cancel()
                resolver.resolve(stillPending ? .pendingWriteRemains : .persisted)
            }
        }
    }

    /// Waits boundedly for any currently active refresh / pending credential write
    /// without starting a new refresh or closing termination admission.
    func waitForInFlightRefreshToPersist(timeout: Duration = .seconds(4)) async -> AuthShutdownDrainOutcome {
        let capture = captureInFlightWorkNonblocking()
        return await drainAfterTerminationCapture(capture, timeout: timeout)
    }

    func reloadSessionFromStorage() {
        withLock {
            flushPendingDurableSessionLocked()
            if pendingDurableSession != nil {
                return
            }
            let refreshed = try? Self.readMatchingSession(storage: storage, deploymentId: deploymentId)
            if let refreshed {
                activeSessionCache = refreshed
            }
            updateSnapshotLocked(Self.readInitialSnapshot(storage: storage, deploymentId: deploymentId, language: language))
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
                activeSessionCache = nil
                pendingDurableSession = nil
                callbackGeneration += 1
                activeCallbackGeneration = nil
                sessionGeneration += 1
                memoryAccessToken = nil
                withAdmissionLock {
                    inFlightRefresh = nil
                }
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
        reason: AuthReauthReason? = nil,
        expectedUid: String?,
        expectedSessionId: String?
    ) {
        guard let existing = try? readMatchingSessionLocked(allowFallbackToCache: true) else { return }
        if let expectedUid, existing.uid != expectedUid { return }
        if let expectedSessionId, existing.sessionId != expectedSessionId { return }
        memoryAccessToken = nil
        let effectiveReason = reason ?? existing.reauthReason ?? .sessionExpired
        let effectiveMessage: String
        if let errorMessage, !errorMessage.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            let lower = errorMessage.lowercased()
            if lower.contains("session not found") || lower.contains("invalid refresh token") || lower.contains("grant revoked") {
                effectiveMessage = TodoAuthErrorLocalization.reauthMessage(for: .sessionEnded, language: language)
            } else {
                effectiveMessage = errorMessage
            }
        } else {
            effectiveMessage = TodoAuthErrorLocalization.reauthMessage(for: effectiveReason, language: language)
        }
        var updated = existing
        updated.deploymentId = deploymentId
        updated.reauthRequired = true
        updated.reauthReason = effectiveReason
        updated.updatedAt = nowMs()
        // Always supersede pending authenticated writes even if Keychain write fails.
        persistSessionLocked(updated)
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
                errorMessage: effectiveMessage,
                reauthReason: effectiveReason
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

    private func flushPendingDurableSessionLocked() {
        guard let pending = pendingDurableSession else { return }
        if (try? storage.writeSession(pending)) != nil {
            pendingDurableSession = nil
        }
    }

    private func persistSessionLocked(_ updated: PersistedAuthSession) {
        activeSessionCache = updated
        do {
            try storage.writeSession(updated)
            pendingDurableSession = nil
        } catch {
            pendingDurableSession = updated
        }
    }

    private func snapshotFromCurrentStateLocked() -> AuthSnapshot {
        flushPendingDurableSessionLocked()
        if let pending = pendingDurableSession {
            let sessionDeployment = (pending.deploymentId?.isEmpty == false) ? pending.deploymentId! : TodoConfig.officialDeploymentId
            guard sessionDeployment == deploymentId else {
                return AuthSnapshot(status: .guest)
            }
            return Self.snapshot(from: pending, language: language)
        }
        return Self.readInitialSnapshot(storage: storage, deploymentId: deploymentId, language: language)
    }

    private func readMatchingSessionLocked(allowFallbackToCache: Bool = false) throws -> PersistedAuthSession? {
        flushPendingDurableSessionLocked()
        if let pending = pendingDurableSession {
            let sessionDeployment = (pending.deploymentId?.isEmpty == false) ? pending.deploymentId! : TodoConfig.officialDeploymentId
            guard sessionDeployment == deploymentId else { return nil }
            return pending
        }
        do {
            guard let persisted = try storage.readSession() else {
                activeSessionCache = nil
                return nil
            }
            let sessionDeployment = (persisted.deploymentId?.isEmpty == false) ? persisted.deploymentId! : TodoConfig.officialDeploymentId
            guard sessionDeployment == deploymentId else {
                activeSessionCache = nil
                return nil
            }
            activeSessionCache = persisted
            return persisted
        } catch {
            if allowFallbackToCache, let cached = activeSessionCache {
                let sessionDeployment = (cached.deploymentId?.isEmpty == false) ? cached.deploymentId! : TodoConfig.officialDeploymentId
                if sessionDeployment == deploymentId {
                    return cached
                }
            }
            throw error
        }
    }

    private static func readMatchingSession(storage: AuthSessionStorage, deploymentId: String) throws -> PersistedAuthSession? {
        guard let persisted = try storage.readSession() else { return nil }
        let sessionDeployment = (persisted.deploymentId?.isEmpty == false) ? persisted.deploymentId! : TodoConfig.officialDeploymentId
        guard sessionDeployment == deploymentId else { return nil }
        return persisted
    }

    private static func snapshot(from persisted: PersistedAuthSession, language: AuthErrorLanguage? = nil) -> AuthSnapshot {
        if persisted.reauthRequired || persisted.refreshToken.isEmpty {
            let reason = persisted.reauthReason ?? .sessionExpired
            return AuthSnapshot(
                status: .reauthRequired,
                uid: persisted.uid,
                sessionId: persisted.sessionId,
                displayName: persisted.displayName,
                avatarUrl: persisted.avatarUrl,
                profileUpdatedAt: persisted.profileUpdatedAt,
                profileScopeGranted: persisted.profileScopeGranted,
                errorMessage: TodoAuthErrorLocalization.reauthMessage(for: reason, language: language),
                reauthReason: reason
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
    }

    private static func readInitialSnapshot(
        storage: AuthSessionStorage,
        deploymentId: String = TodoConfig.deploymentId,
        language: AuthErrorLanguage? = nil
    ) -> AuthSnapshot {
        do {
            guard let persisted = try readMatchingSession(storage: storage, deploymentId: deploymentId) else {
                return AuthSnapshot(status: .guest)
            }
            return snapshot(from: persisted, language: language)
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
