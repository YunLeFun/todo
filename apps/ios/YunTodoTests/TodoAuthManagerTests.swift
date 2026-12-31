import Foundation
import XCTest
@testable import YunTodo

nonisolated final class TodoAuthManagerTests: XCTestCase {
    @MainActor
    func testNativeContinuationOnlySendsProofForOfficialGuestFlow() throws {
        let manager = TodoAuthManager(storage: InMemoryAuthStorage())
        let url = try XCTUnwrap(manager.beginAuthUrl(expectedLoginUid: "alice"))
        var parts = try XCTUnwrap(URLComponents(url: url, resolvingAgainstBaseURL: false))
        let items = try XCTUnwrap(parts.queryItems)
        parts.query = nil
        func single(_ name: String) -> String? {
            let values = items.filter { $0.name == name }
            return values.count == 1 ? values.first?.value : nil
        }
        XCTAssertEqual(parts.string, "https://auth.yunle.fun/api/auth/oauth2/authorize")
        XCTAssertEqual(single("client_id"), "todo-ios")
        XCTAssertEqual(single("prompt"), "consent")
        XCTAssertEqual(single("resource"), "https://todo-api.yunle.fun")
        XCTAssertEqual(single("redirect_uri"), "fun.yunle.todo:/oauth/callback")
        XCTAssertEqual(single("code_challenge_method"), "S256")
        XCTAssertEqual(single("scope"), "openid profile offline_access todos:read todos:write")
        XCTAssertFalse(single("state")?.isEmpty ?? true)
        XCTAssertFalse(single("nonce")?.isEmpty ?? true)
        XCTAssertEqual(single("code_challenge")?.count, 43)

        let other = try XCTUnwrap(manager.beginAuthUrl(switchAccount: true))
        let otherPrompt = URLComponents(url: other, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "prompt" }?.value
        XCTAssertEqual(otherPrompt, "login consent select_account")
        XCTAssertNotEqual(otherPrompt, "consent")
    }

    func testContinuationRejectsDifferentTodoSubjectBeforeSaving() async throws {
        let storage = InMemoryAuthStorage()
        let client = OAuthClient(transport: { request in
            let url = request.url!
            let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil,
                                           headerFields: ["Yunle-Todo-Subject": "bob"])!
            return (Data(#"{"access_token":"acc","refresh_token":"ref","token_type":"Bearer","expires_in":300}"#.utf8), response)
        })
        let manager = TodoAuthManager(storage: storage, oauthClient: client)
        let url = try XCTUnwrap(manager.beginAuthUrl(expectedLoginUid: "alice"))
        let state = try XCTUnwrap(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "state" }?.value)
        let callback = URL(string: "fun.yunle.todo:/oauth/callback?code=code&state=\(state)&iss=https%3A%2F%2Fauth.yunle.fun%2Fapi%2Fauth")!
        let result = await manager.completeCallback(url: callback)
        XCTAssertThrowsError(try result.get()) { XCTAssertTrue($0 is UpgradeAuthAbortedError) }
        XCTAssertNil(try storage.readSession())
    }

    func testStandardLoginDoesNotRequestAiScope() throws {
        let client = OAuthClient()
        let url = client.buildAuthorizeUrl(
            state: PkceUtils.generateRandomToken(byteCount: 24),
            nonce: PkceUtils.generateRandomToken(byteCount: 24),
            codeChallenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
            prompt: "consent"
        )
        let items = try XCTUnwrap(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems)
        XCTAssertEqual(items.first { $0.name == "prompt" }?.value, "consent")
        let scopes = try XCTUnwrap(items.first { $0.name == "scope" }?.value).split(separator: " ")
        XCTAssertFalse(scopes.contains("todos:ai"))
    }

    func testAdmissionErrorsUseTrustedRecoveryMessages() {
        let zhError = OAuthTokenError(status: 403, code: "ADMISSION_INCONSISTENT", message: "raw", language: .zhHans)
        XCTAssertTrue(zhError.localizedDescription.contains("无需更换手机号"))
        XCTAssertFalse(OAuthTokenError(status: 403, code: "unknown", message: "raw", language: .zhHans).message.contains("手机号"))
        XCTAssertEqual(OAuthTokenError(status: 503, code: "unknown", message: "retry", language: .zhHans).message, "retry")

        let enError = OAuthTokenError(status: 403, code: "ADMISSION_INCONSISTENT", message: "raw", language: .en)
        XCTAssertTrue(enError.localizedDescription.lowercased().contains("phone number"))
        XCTAssertFalse(OAuthTokenError(status: 403, code: "unknown", message: "raw", language: .en).message.lowercased().contains("phone"))
    }

    func testPkceChallengeMatchesRfc7636TestVector() {
        let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"
        let expected = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        XCTAssertEqual(PkceUtils.computeCodeChallenge(verifier), expected)
    }

    func testParseCallbackUrlValidatesSchemeHostPathIssuerAndState() {
        let client = OAuthClient()

        let ok = client.parseCallbackUrl(
            URL(string: "fun.yunle.todo:/oauth/callback?code=auth-code-1&state=st-1&iss=https%3A%2F%2Fauth.yunle.fun%2Fapi%2Fauth")!
        )
        XCTAssertEqual(ok, .success(code: "auth-code-1", state: "st-1"))

        let badAuthority = client.parseCallbackUrl(
            URL(string: "fun.yunle.todo://evil.example/oauth/callback?code=c&state=s")!
        )
        if case .failure = badAuthority {} else { XCTFail("Expected failure for non-empty host") }

        let missingIssuer = client.parseCallbackUrl(
            URL(string: "fun.yunle.todo:/oauth/callback?code=c&state=s")!
        )
        if case .failure = missingIssuer {} else { XCTFail("Expected failure when iss is missing") }

        let badIssuer = client.parseCallbackUrl(
            URL(string: "fun.yunle.todo:/oauth/callback?code=c&state=s&iss=https%3A%2F%2Fevil.example")!
        )
        if case .failure = badIssuer {} else { XCTFail("Expected failure for mismatched iss") }

        let denied = client.parseCallbackUrl(
            URL(string: "fun.yunle.todo:/oauth/callback?error=access_denied&error_description=User+cancelled&iss=https%3A%2F%2Fauth.yunle.fun%2Fapi%2Fauth")!
        )
        if case .failure(_, _, _, let isProviderError) = denied {
            XCTAssertTrue(isProviderError)
        } else {
            XCTFail("Expected provider error")
        }

        let customClient = OAuthClient(
            authOrigin: "https://todo.home.arpa",
            apiOrigin: "https://todo.home.arpa",
            callbackScheme: "my.self.todo",
            callbackPath: "/custom/cb"
        )
        let customOk = customClient.parseCallbackUrl(
            URL(string: "my.self.todo:/custom/cb?code=c-ios&state=st-ios&iss=https%3A%2F%2Ftodo.home.arpa%2Fapi%2Fauth")!
        )
        XCTAssertEqual(customOk, .success(code: "c-ios", state: "st-ios"))
    }

    func testCompleteCallbackExchangesCodeProbesSubjectAndRotatesRefreshToken() async throws {
        let storage = InMemoryAuthStorage(nowMs: { 1_000_000 })
        let refreshStatus = StatusBox(200)

        let oauthClient = OAuthClient(transport: { request in
            let url = request.url!
            if url.path.hasSuffix("/oauth2/token") {
                let body = request.httpBody.map { String(decoding: $0, as: UTF8.self) } ?? ""
                if body.contains("grant_type=authorization_code") {
                    let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
                    return (Data(#"{"access_token":"acc-1","refresh_token":"ref-1","token_type":"Bearer","expires_in":300}"#.utf8), resp)
                }
                let status = await refreshStatus.get()
                if status == 200 {
                    let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
                    return (Data(#"{"access_token":"acc-2","refresh_token":"ref-2","token_type":"Bearer","expires_in":300}"#.utf8), resp)
                }
                let resp = HTTPURLResponse(url: url, statusCode: 400, httpVersion: nil, headerFields: nil)!
                return (Data(#"{"error":"invalid_grant","error_description":"refresh expired"}"#.utf8), resp)
            }
            if url.path.hasSuffix("/v1/todos/sync") {
                let resp = HTTPURLResponse(
                    url: url,
                    statusCode: 200,
                    httpVersion: nil,
                    headerFields: ["Yunle-Todo-Subject": "uid-ios-1"]
                )!
                return (Data(#"{"records":[],"cursor":"0","hasMore":false}"#.utf8), resp)
            }
            if url.path.hasSuffix("/oauth2/userinfo") {
                let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
                return (Data(#"{"sub":"uid-ios-1","name":"云游君","picture":"https://api.yunle.fun/v1/avatars/ios.webp"}"#.utf8), resp)
            }
            XCTFail("Unexpected URL: \(url)")
            throw URLError(.badURL)
        })

        let manager = TodoAuthManager(storage: storage, oauthClient: oauthClient, nowMs: { 1_000_000 })
        let authURL = try XCTUnwrap(manager.beginAuthUrl(switchAccount: false))
        let components = try XCTUnwrap(URLComponents(url: authURL, resolvingAgainstBaseURL: false))
        let state = try XCTUnwrap(components.queryItems?.first(where: { $0.name == "state" })?.value)
        XCTAssertEqual(components.queryItems?.first(where: { $0.name == "prompt" })?.value, "consent")
        XCTAssertTrue(authURL.absoluteString.contains("client_id=todo-ios"))
        XCTAssertTrue(authURL.absoluteString.contains("code_challenge_method=S256"))
        XCTAssertTrue(components.queryItems?.first(where: { $0.name == "scope" })?.value?.split(separator: " ").contains("profile") == true)

        let callback = URL(string: "fun.yunle.todo:/oauth/callback?code=code-123&state=\(state)&iss=https%3A%2F%2Fauth.yunle.fun%2Fapi%2Fauth")!
        let snap = try await manager.completeCallback(url: callback).get()
        XCTAssertEqual(snap.uid, "uid-ios-1")
        XCTAssertEqual(snap.displayName, "云游君")
        XCTAssertEqual(snap.avatarUrl, "https://api.yunle.fun/v1/avatars/ios.webp")
        XCTAssertEqual(manager.snapshot.status, .authenticated)

        let tok1 = try await manager.getAccessToken(forceRefresh: false, expectedUid: "uid-ios-1", expectedSessionId: snap.sessionId)
        XCTAssertEqual(tok1, "acc-1")
        let tok2 = try await manager.getAccessToken(forceRefresh: true, expectedUid: "uid-ios-1", expectedSessionId: snap.sessionId)
        XCTAssertEqual(tok2, "acc-2")

        await refreshStatus.set(400)
        do {
            _ = try await manager.getAccessToken(forceRefresh: true, expectedUid: "uid-ios-1", expectedSessionId: snap.sessionId)
            XCTFail("Expected ReauthRequiredError")
        } catch is ReauthRequiredError {
            XCTAssertEqual(manager.snapshot.status, .reauthRequired)
        }
    }

    func testPendingFlowExpiresAfter15MinutesAndRejectsFutureDatedFlow() throws {
        let clock = ClockBox(10_000_000)
        let storage = InMemoryAuthStorage(nowMs: { clock.get() })

        try storage.writePendingFlow(
            PendingAuthFlow(state: "s-expired", nonce: "n", codeVerifier: "v", redirectUri: TodoConfig.redirectUri, createdAt: 10_000_000)
        )
        clock.set(10_000_000 + KeychainAuthStorage.flowTtlMs + 1)
        XCTAssertNil(try storage.consumePendingFlow(state: "s-expired"))

        try storage.writePendingFlow(
            PendingAuthFlow(state: "s-future", nonce: "n", codeVerifier: "v", redirectUri: TodoConfig.redirectUri, createdAt: 99_999_999)
        )
        XCTAssertNil(try storage.consumePendingFlow(state: "s-future"))
    }

    func testAccountSwitchDuringInflightRefreshDoesNotOverwriteNewSession() async throws {
        let storage = InMemoryAuthStorage(nowMs: { 1_000 })
        let refreshStarted = TestSignal()
        let refreshGate = TestSignal()

        let oauthClient = OAuthClient(transport: { request in
            let url = request.url!
            if url.path.hasSuffix("/oauth2/token") {
                let body = request.httpBody.map { String(decoding: $0, as: UTF8.self) } ?? ""
                if body.contains("refresh_token=ref-a") {
                    await refreshStarted.signal()
                    await refreshGate.wait()
                    let resp = HTTPURLResponse(url: url, statusCode: 400, httpVersion: nil, headerFields: nil)!
                    return (Data(#"{"error":"invalid_grant","error_description":"stale"}"#.utf8), resp)
                }
                let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
                return (Data(#"{"access_token":"acc-b","refresh_token":"ref-b","token_type":"Bearer","expires_in":300}"#.utf8), resp)
            }
            if url.path.hasSuffix("/v1/todos/sync") {
                let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Yunle-Todo-Subject": "uid-b"])!
                return (Data(#"{"records":[],"cursor":"0","hasMore":false}"#.utf8), resp)
            }
            if url.path.hasSuffix("/oauth2/userinfo") {
                let resp = HTTPURLResponse(url: url, statusCode: 404, httpVersion: nil, headerFields: nil)!
                return (Data(), resp)
            }
            throw URLError(.badURL)
        })

        try storage.writeSession(PersistedAuthSession(uid: "uid-a", sessionId: "sess-a", refreshToken: "ref-a", updatedAt: 1_000))
        let manager = TodoAuthManager(storage: storage, oauthClient: oauthClient, nowMs: { 1_000 })

        let refreshTask = Task { () -> Error? in
            do {
                _ = try await manager.getAccessToken(forceRefresh: true, expectedUid: "uid-a", expectedSessionId: "sess-a")
                return nil
            } catch {
                return error
            }
        }

        await refreshStarted.wait()
        let urlB = try XCTUnwrap(manager.beginAuthUrl(switchAccount: true))
        XCTAssertEqual(URLComponents(url: urlB, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "prompt" })?.value, "login consent select_account")
        let stateB = try XCTUnwrap(URLComponents(url: urlB, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "state" })?.value)
        let resB = try await manager.completeCallback(url: URL(string: "fun.yunle.todo:/oauth/callback?code=code-b&state=\(stateB)&iss=https%3A%2F%2Fauth.yunle.fun%2Fapi%2Fauth")!).get()
        await refreshGate.signal()

        let refreshError = await refreshTask.value
        XCTAssertTrue(refreshError is SessionSwitchedError)
        XCTAssertEqual(manager.snapshot.status, .authenticated)
        XCTAssertEqual(manager.snapshot.uid, "uid-b")
        XCTAssertEqual(try storage.readSession()?.sessionId, resB.sessionId)
        XCTAssertEqual(try storage.readSession()?.refreshToken, "ref-b")
    }

    func testStorageWriteFailureSurfacesErrorOnBeginAuthAndCallback() async throws {
        let storage = InMemoryAuthStorage()
        storage.writeError = KeychainStorageError(status: -25300)

        let manager = TodoAuthManager(storage: storage, oauthClient: OAuthClient(), nowMs: { 1_000 })
        XCTAssertNil(manager.beginAuthUrl())
        XCTAssertNotNil(manager.snapshot.errorMessage)
    }

    func testKeychainReadErrorStartsInReauthRequiredAndSignOutFailurePreservesSession() async throws {
        let storage = InMemoryAuthStorage()
        try storage.writeSession(
            PersistedAuthSession(uid: "uid-k", sessionId: "sess-k", refreshToken: "ref-k", updatedAt: 1_000)
        )
        storage.readError = KeychainStorageError(status: -25308) // errSecInteractionNotAllowed

        let manager = TodoAuthManager(storage: storage, oauthClient: OAuthClient(), nowMs: { 2_000 })
        XCTAssertEqual(manager.snapshot.status, .reauthRequired)
        XCTAssertNotNil(manager.snapshot.errorMessage)

        storage.readError = nil
        manager.reloadSessionFromStorage()
        XCTAssertEqual(manager.snapshot.status, .authenticated)
        XCTAssertEqual(manager.snapshot.uid, "uid-k")

        // Failed Keychain delete on signOut must keep the authenticated session intact
        storage.writeError = KeychainStorageError(status: -25300)
        XCTAssertFalse(manager.signOut())
        XCTAssertEqual(manager.snapshot.status, .authenticated)
        XCTAssertEqual(manager.snapshot.uid, "uid-k")

        storage.writeError = nil
        XCTAssertTrue(manager.signOut())
        XCTAssertEqual(manager.snapshot.status, .guest)

        // Consume failure must abort callback before exchanging authorization code
        let authorizeUrl = try XCTUnwrap(manager.beginAuthUrl())
        let state = try XCTUnwrap(URLComponents(url: authorizeUrl, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "state" })?.value)
        storage.consumeError = KeychainStorageError(status: -25300)
        let failed = await manager.completeCallback(url: URL(string: "fun.yunle.todo:/oauth/callback?code=c1&state=\(state)&iss=https%3A%2F%2Fauth.yunle.fun%2Fapi%2Fauth")!)
        if case .failure = failed {} else { XCTFail("Expected consume error to abort callback") }
    }

    func testStatelessOAuthErrorNeverSurfacesProviderDescription() async {
        let storage = InMemoryAuthStorage()
        let manager = TodoAuthManager(storage: storage, oauthClient: OAuthClient(), nowMs: { 1_000_000 })

        let res = await manager.completeCallback(
            url: URL(string: "fun.yunle.todo:/oauth/callback?error=access_denied&error_description=FakePhishingPrompt&iss=https%3A%2F%2Fauth.yunle.fun%2Fapi%2Fauth")!
        )
        if case .failure = res {} else { XCTFail("Expected failure") }
        let shown = manager.snapshot.errorMessage ?? ""
        XCTAssertFalse(shown.isEmpty)
        XCTAssertFalse(shown.contains("FakePhishingPrompt"))
    }

    func testInflightRefreshDuringFailedAccountSwitchDoesNotHideSwitchError() async throws {
        let storage = InMemoryAuthStorage(nowMs: { 1_000 })
        try storage.writeSession(PersistedAuthSession(uid: "uid-a", sessionId: "sess-a", refreshToken: "ref-a", updatedAt: 1_000))

        let refreshStarted = TestSignal()
        let allowRefreshFinish = TestSignal()
        let exchangeStarted = TestSignal()
        let allowExchangeFail = TestSignal()

        let oauthClient = OAuthClient(transport: { request in
            let url = try XCTUnwrap(request.url)
            let bodyStr = String(data: request.httpBody ?? Data(), encoding: .utf8) ?? ""
            if url.path.hasSuffix("/oauth2/token"), bodyStr.contains("grant_type=refresh_token") {
                await refreshStarted.signal()
                await allowRefreshFinish.wait()
                let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
                return (Data(#"{"access_token":"acc-a2","refresh_token":"ref-a2","token_type":"Bearer","expires_in":300}"#.utf8), resp)
            }
            if url.path.hasSuffix("/oauth2/token"), bodyStr.contains("grant_type=authorization_code") {
                await exchangeStarted.signal()
                await allowExchangeFail.wait()
                let resp = HTTPURLResponse(url: url, statusCode: 400, httpVersion: nil, headerFields: nil)!
                return (Data(#"{"error":"invalid_grant","error_description":"expired"}"#.utf8), resp)
            }
            throw URLError(.badURL)
        })

        let manager = TodoAuthManager(storage: storage, oauthClient: oauthClient, nowMs: { 1_000 })
        let authUrl = try XCTUnwrap(manager.beginAuthUrl(switchAccount: true))
        let state = try XCTUnwrap(URLComponents(url: authUrl, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "state" })?.value)

        let refreshTask = Task {
            try await manager.getAccessToken(forceRefresh: true, expectedUid: "uid-a", expectedSessionId: "sess-a")
        }
        await refreshStarted.wait()

        let callbackTask = Task {
            await manager.completeCallback(url: URL(string: "fun.yunle.todo:/oauth/callback?code=code-b&state=\(state)&iss=https%3A%2F%2Fauth.yunle.fun%2Fapi%2Fauth")!)
        }
        await exchangeStarted.wait()

        await allowRefreshFinish.signal()
        _ = try await refreshTask.value
        XCTAssertTrue(manager.snapshot.busy)

        await allowExchangeFail.signal()
        let callbackResult = await callbackTask.value
        if case .failure = callbackResult {} else { XCTFail("Expected callback failure") }
        XCTAssertFalse(manager.snapshot.busy)
        XCTAssertNotNil(manager.snapshot.errorMessage)
    }

    func testRefreshProfileIfNeededUpdatesLegacySessionAndFiltersUnsafePictures() async throws {
        let clock = ClockBox(1_000_000)
        let storage = InMemoryAuthStorage(nowMs: { clock.get() })
        let legacyJson = Data(#"{"uid":"uid-legacy","sessionId":"sess-1","refreshToken":"ref-1","reauthRequired":false,"updatedAt":500}"#.utf8)
        let decodedLegacy = try JSONDecoder().decode(PersistedAuthSession.self, from: legacyJson)
        XCTAssertNil(decodedLegacy.displayName)
        XCTAssertNil(decodedLegacy.avatarUrl)
        try storage.writeSession(decodedLegacy)

        let fetchCount = StatusBox(0)
        let nextPicture = PictureBox("cloud://env.bucket/avatars/unsafe.png")
        let oauthClient = OAuthClient(transport: { request in
            let url = try XCTUnwrap(request.url)
            if url.path.hasSuffix("/oauth2/token") {
                let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
                return (Data(#"{"access_token":"acc-1","refresh_token":"ref-2","token_type":"Bearer","expires_in":300}"#.utf8), resp)
            }
            if url.path.hasSuffix("/oauth2/userinfo") {
                let count = await fetchCount.get()
                await fetchCount.set(count + 1)
                let pic = await nextPicture.get()
                let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
                return (Data(#"{"sub":"uid-legacy","nickname":"老用户","picture":"\#(pic)"}"#.utf8), resp)
            }
            throw URLError(.badURL)
        })

        let manager = TodoAuthManager(storage: storage, oauthClient: oauthClient, nowMs: { clock.get() })
        await manager.refreshProfileIfNeeded()
        XCTAssertEqual(manager.snapshot.displayName, "老用户")
        XCTAssertNil(manager.snapshot.avatarUrl)
        let firstCount = await fetchCount.get()
        XCTAssertEqual(firstCount, 1)

        // Within 15m TTL should not hit network again.
        clock.set(1_000_000 + 60_000)
        await manager.refreshProfileIfNeeded()
        let secondCount = await fetchCount.get()
        XCTAssertEqual(secondCount, 1)

        // After TTL expires, safe https picture updates snapshot.
        await nextPicture.set("https://api.yunle.fun/v1/avatars/safe.webp")
        clock.set(1_000_000 + 16 * 60 * 1000)
        await manager.refreshProfileIfNeeded()
        XCTAssertEqual(manager.snapshot.avatarUrl, "https://api.yunle.fun/v1/avatars/safe.webp")

        // Clock rollback (profileUpdatedAt in the future) must still refresh profile.
        await nextPicture.set("https://api.yunle.fun/v1/avatars/rollback.webp")
        clock.set(500_000)
        await manager.refreshProfileIfNeeded()
        XCTAssertEqual(manager.snapshot.avatarUrl, "https://api.yunle.fun/v1/avatars/rollback.webp")
    }

    func testRefreshProfileHandlesClockRollbackServerClearAndNonReauthFailure() async throws {
        let clock = ClockBox(10_000_000)
        let storage = InMemoryAuthStorage(nowMs: { clock.get() })
        try storage.writeSession(
            PersistedAuthSession(
                uid: "uid-p",
                sessionId: "sess-p",
                refreshToken: "ref-p",
                updatedAt: 500,
                displayName: "原昵称",
                avatarUrl: "https://api.yunle.fun/v1/avatars/orig.webp",
                profileUpdatedAt: 9_990_000
            )
        )

        let mode = PictureBox("null-clear")
        let oauthClient = OAuthClient(transport: { request in
            let url = try XCTUnwrap(request.url)
            let currentMode = await mode.get()
            if url.path.hasSuffix("/oauth2/token") {
                if currentMode == "token-401" {
                    let resp = HTTPURLResponse(url: url, statusCode: 401, httpVersion: nil, headerFields: nil)!
                    return (Data(#"{"error":"invalid_grant","error_description":"revoked"}"#.utf8), resp)
                }
                let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
                return (Data(#"{"access_token":"acc-p","refresh_token":"ref-p2","token_type":"Bearer","expires_in":300}"#.utf8), resp)
            }
            if url.path.hasSuffix("/oauth2/userinfo") {
                let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
                switch currentMode {
                case "malformed-pic":
                    return (Data(#"{"sub":"uid-p","name":"新昵称","picture":"javascript:alert(1)"}"#.utf8), resp)
                case "null-clear":
                    return (Data(#"{"sub":"uid-p","name":"原昵称","picture":null}"#.utf8), resp)
                default:
                    return (Data(#"{"sub":"uid-p","name":"恢复昵称","picture":"https://api.yunle.fun/v1/avatars/next.webp"}"#.utf8), resp)
                }
            }
            throw URLError(.badURL)
        })

        let manager = TodoAuthManager(storage: storage, oauthClient: oauthClient, nowMs: { clock.get() })

        // First force a valid avatar, then receive malformed picture -> preserves valid avatar.
        await mode.set("restore")
        await manager.refreshProfileIfNeeded(force: true)
        XCTAssertEqual(manager.snapshot.avatarUrl, "https://api.yunle.fun/v1/avatars/next.webp")

        await mode.set("malformed-pic")
        await manager.refreshProfileIfNeeded(force: true)
        XCTAssertEqual(manager.snapshot.displayName, "新昵称")
        XCTAssertEqual(manager.snapshot.avatarUrl, "https://api.yunle.fun/v1/avatars/next.webp")

        // Server explicitly clearing picture (picture: null) clears cached avatarUrl.
        await mode.set("null-clear")
        await manager.refreshProfileIfNeeded(force: true)
        XCTAssertNil(manager.snapshot.avatarUrl)

        // Opportunistic refresh token failure must NOT mark session as reauthRequired.
        let storage2 = InMemoryAuthStorage(nowMs: { clock.get() })
        try storage2.writeSession(
            PersistedAuthSession(uid: "uid-p", sessionId: "sess-2", refreshToken: "ref-bad", updatedAt: 100)
        )
        let manager2 = TodoAuthManager(storage: storage2, oauthClient: oauthClient, nowMs: { clock.get() })
        await mode.set("token-401")
        await manager2.refreshProfileIfNeeded(force: true)
        XCTAssertEqual(manager2.snapshot.status, .authenticated)
    }

    func testSharedInFlightRefreshAppliesReauthPolicyPerWaiter() async throws {
        let clock = ClockBox(1_000_000)
        let storage = InMemoryAuthStorage(nowMs: { clock.get() })
        try storage.writeSession(
            PersistedAuthSession(uid: "uid-shared", sessionId: "sess-1", refreshToken: "ref-bad", updatedAt: 100)
        )
        let tokenStarted = TestSignal()
        let allowTokenRespond = TestSignal()
        let oauthClient = OAuthClient(transport: { request in
            let url = try XCTUnwrap(request.url)
            if url.path.hasSuffix("/oauth2/token") {
                await tokenStarted.signal()
                await allowTokenRespond.wait()
                let resp = HTTPURLResponse(url: url, statusCode: 401, httpVersion: nil, headerFields: nil)!
                return (Data(#"{"error":"invalid_grant","error_description":"revoked"}"#.utf8), resp)
            }
            throw URLError(.badURL)
        })

        let manager = TodoAuthManager(storage: storage, oauthClient: oauthClient, nowMs: { clock.get() })

        // First waiter is opportunistic profile refresh (allowReauthOnFailure = false).
        let profileTask = Task {
            try? await manager.getAccessToken(allowReauthOnFailure: false)
        }
        await tokenStarted.wait()

        // Second waiter is foreground sync (allowReauthOnFailure = true) joining the same inFlightRefresh.
        let syncTask = Task {
            try await manager.getAccessToken(allowReauthOnFailure: true)
        }
        await allowTokenRespond.signal()

        _ = await profileTask.value
        do {
            _ = try await syncTask.value
            XCTFail("Expected ReauthRequiredError for foreground waiter")
        } catch is ReauthRequiredError {
            // Expected
        }
        XCTAssertEqual(manager.snapshot.status, .reauthRequired)
    }

    func testPersistedSessionFromDifferentDeploymentIsIgnored() async throws {
        let storage = InMemoryAuthStorage(nowMs: { 1_700_000_000_000 })
        try storage.writeSession(
            PersistedAuthSession(
                uid: "uid-legacy",
                sessionId: "sess-legacy",
                deploymentId: nil,
                refreshToken: "ref-legacy",
                updatedAt: 1_000
            )
        )
        let oauthClient = OAuthClient(
            authOrigin: "https://todo.home.arpa",
            apiOrigin: "https://todo.home.arpa",
            resource: "https://todo.home.arpa",
            transport: { _ in
                XCTFail("Custom deployment must not refresh legacy/official session")
                throw URLError(.cancelled)
            }
        )
        let manager = TodoAuthManager(
            storage: storage,
            oauthClient: oauthClient,
            nowMs: { 1_700_000_000_000 },
            deploymentId: "https://todo.home.arpa|https://todo.home.arpa|todo-ios|https://todo.home.arpa"
        )
        XCTAssertEqual(manager.snapshot.status, .guest)
        await manager.refreshProfileIfNeeded(force: true)
        XCTAssertEqual(manager.snapshot.status, .guest)
        XCTAssertNotNil(try storage.readSession())
    }

    func testExtractJwtScopesHandlesValidOpaqueAndMalformedTokens() {
        let withProfile = makeTestJwt(scope: "openid profile todos:read")
        let legacy = makeTestJwt(scope: "openid offline_access todos:read")

        XCTAssertEqual(OAuthClient.extractJwtScopes(withProfile), ["openid", "profile", "todos:read"])
        XCTAssertEqual(OAuthClient.extractJwtScopes(legacy), ["openid", "offline_access", "todos:read"])
        XCTAssertNil(OAuthClient.extractJwtScopes("opaque-token"))
        XCTAssertNil(OAuthClient.extractJwtScopes("a.not-valid-base64!.c"))
    }

    func testLegacyJwtWithoutProfileScopeMarksUpgradeNeededAndSkipsUserinfo() async throws {
        let clock = ClockBox(1_000_000)
        let storage = InMemoryAuthStorage(nowMs: { clock.get() })
        try storage.writeSession(
            PersistedAuthSession(
                uid: "uid-legacy-jwt",
                sessionId: "sess-legacy-jwt",
                refreshToken: "ref-legacy-jwt",
                updatedAt: 500
            )
        )

        let legacyAccessToken = makeTestJwt(scope: "openid offline_access todos:read todos:write")
        let userInfoCalls = StatusBox(0)
        let tokenCalls = StatusBox(0)

        let oauthClient = OAuthClient(transport: { request in
            let url = try XCTUnwrap(request.url)
            if url.path.hasSuffix("/oauth2/token") {
                let count = await tokenCalls.get()
                await tokenCalls.set(count + 1)
                let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
                let body = #"{"access_token":"\#(legacyAccessToken)","refresh_token":"ref-legacy-jwt-2","token_type":"Bearer","expires_in":300}"#
                return (Data(body.utf8), resp)
            }
            if url.path.hasSuffix("/oauth2/userinfo") {
                let count = await userInfoCalls.get()
                await userInfoCalls.set(count + 1)
                let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
                return (Data(#"{"sub":"uid-legacy-jwt","name":"ShouldNotFetch"}"#.utf8), resp)
            }
            throw URLError(.badURL)
        })

        let manager = TodoAuthManager(storage: storage, oauthClient: oauthClient, nowMs: { clock.get() })
        await manager.refreshProfileIfNeeded()

        XCTAssertEqual(manager.snapshot.profileScopeGranted, false)
        XCTAssertTrue(manager.snapshot.needsProfileScopeUpgrade)
        let fetchedAfterFirst = await userInfoCalls.get()
        XCTAssertEqual(fetchedAfterFirst, 0)
        let tokensAfterFirst = await tokenCalls.get()
        XCTAssertEqual(tokensAfterFirst, 1)

        // Subsequent non-forced refresh must not hit token or userinfo endpoints again.
        clock.set(1_000_000 + 20 * 60 * 1000)
        await manager.refreshProfileIfNeeded()
        let fetchedAfterSecond = await userInfoCalls.get()
        let tokensAfterSecond = await tokenCalls.get()
        XCTAssertEqual(fetchedAfterSecond, 0)
        XCTAssertEqual(tokensAfterSecond, 1)
    }

    func testProfileScopeUpgradeUpdatesSameAccountAndRejectsAccountMismatchOrSignOut() async throws {
        let clock = ClockBox(2_000_000)
        let storage = InMemoryAuthStorage(nowMs: { clock.get() })
        try storage.writeSession(
            PersistedAuthSession(
                uid: "uid-up-1",
                sessionId: "sess-up-1",
                deploymentId: TodoConfig.deploymentId,
                refreshToken: "ref-up-1",
                updatedAt: 1_000,
                profileScopeGranted: false
            )
        )

        let upgradedJwt = makeTestJwt(scope: "openid profile offline_access todos:read todos:write")
        let nextSubject = PictureBox("uid-other")
        let gateExchange = StatusBox(0)
        let exchangeStarted = TestSignal()
        let allowExchangeFinish = TestSignal()

        let oauthClient = OAuthClient(transport: { request in
            let url = try XCTUnwrap(request.url)
            if url.path.hasSuffix("/oauth2/token") {
                if await gateExchange.get() == 1 {
                    await exchangeStarted.signal()
                    await allowExchangeFinish.wait()
                }
                let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
                let body = #"{"access_token":"\#(upgradedJwt)","refresh_token":"ref-up-2","token_type":"Bearer","expires_in":300}"#
                return (Data(body.utf8), resp)
            }
            if url.path.hasSuffix("/v1/todos/sync") {
                let sub = await nextSubject.get()
                let resp = HTTPURLResponse(
                    url: url,
                    statusCode: 200,
                    httpVersion: nil,
                    headerFields: ["Yunle-Todo-Subject": sub]
                )!
                return (Data(#"{"records":[],"cursor":"0","hasMore":false}"#.utf8), resp)
            }
            if url.path.hasSuffix("/oauth2/userinfo") {
                let sub = await nextSubject.get()
                let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
                return (Data(#"{"sub":"\#(sub)","name":"云游升级","picture":"https://api.yunle.fun/v1/avatars/up.webp"}"#.utf8), resp)
            }
            throw URLError(.badURL)
        })

        let manager = TodoAuthManager(storage: storage, oauthClient: oauthClient, nowMs: { clock.get() })
        XCTAssertTrue(manager.snapshot.needsProfileScopeUpgrade)

        // 1. Mismatched account during upgrade must abort and preserve original session.
        let mismatchUrl = try XCTUnwrap(manager.beginProfileUpgradeAuthUrl())
        let mismatchState = try XCTUnwrap(URLComponents(url: mismatchUrl, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "state" })?.value)
        await nextSubject.set("uid-other")
        let mismatchRes = await manager.completeCallback(url: URL(string: "fun.yunle.todo:/oauth/callback?code=c-mis&state=\(mismatchState)&iss=https%3A%2F%2Fauth.yunle.fun%2Fapi%2Fauth")!)
        if case .failure(let error) = mismatchRes {
            XCTAssertTrue(error is UpgradeAuthAbortedError)
        } else {
            XCTFail("Expected UpgradeAuthAbortedError for mismatched account")
        }
        XCTAssertFalse(manager.snapshot.busy)
        XCTAssertEqual(manager.snapshot.uid, "uid-up-1")
        XCTAssertEqual(manager.snapshot.sessionId, "sess-up-1")
        XCTAssertEqual(try storage.readSession()?.refreshToken, "ref-up-1")
        XCTAssertNotNil(manager.snapshot.errorMessage)

        // 2. Signing out while upgrade is in flight must abort and remain guest.
        let signOutUrl = try XCTUnwrap(manager.beginProfileUpgradeAuthUrl())
        let signOutState = try XCTUnwrap(URLComponents(url: signOutUrl, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "state" })?.value)
        await nextSubject.set("uid-up-1")
        await gateExchange.set(1)
        let signOutTask = Task {
            await manager.completeCallback(url: URL(string: "fun.yunle.todo:/oauth/callback?code=c-out&state=\(signOutState)&iss=https%3A%2F%2Fauth.yunle.fun%2Fapi%2Fauth")!)
        }
        await exchangeStarted.wait()
        XCTAssertTrue(manager.signOut())
        await allowExchangeFinish.signal()
        await gateExchange.set(0)
        let signOutRes = await signOutTask.value
        if case .failure(let error) = signOutRes {
            XCTAssertTrue(error is UpgradeAuthAbortedError)
        } else {
            XCTFail("Expected UpgradeAuthAbortedError when signed out mid-upgrade")
        }
        XCTAssertFalse(manager.snapshot.busy)
        XCTAssertEqual(manager.snapshot.status, .guest)
        XCTAssertNil(try storage.readSession())

        // 3. Re-seed legacy session and complete same-account upgrade -> profileScopeGranted = true + profile populated.
        try storage.writeSession(
            PersistedAuthSession(
                uid: "uid-up-1",
                sessionId: "sess-up-2",
                deploymentId: TodoConfig.deploymentId,
                refreshToken: "ref-up-old",
                updatedAt: 1_500,
                profileScopeGranted: false
            )
        )
        manager.reloadSessionFromStorage()
        XCTAssertTrue(manager.snapshot.needsProfileScopeUpgrade)

        let okUrl = try XCTUnwrap(manager.beginProfileUpgradeAuthUrl())
        let okState = try XCTUnwrap(URLComponents(url: okUrl, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "state" })?.value)
        let upgraded = try await manager.completeCallback(url: URL(string: "fun.yunle.todo:/oauth/callback?code=c-ok&state=\(okState)&iss=https%3A%2F%2Fauth.yunle.fun%2Fapi%2Fauth")!).get()

        XCTAssertEqual(upgraded.status, .authenticated)
        XCTAssertEqual(upgraded.uid, "uid-up-1")
        XCTAssertEqual(upgraded.profileScopeGranted, true)
        XCTAssertFalse(upgraded.needsProfileScopeUpgrade)
        XCTAssertEqual(upgraded.displayName, "云游升级")
        XCTAssertEqual(upgraded.avatarUrl, "https://api.yunle.fun/v1/avatars/up.webp")
    }

    func testBeginProfileUpgradeRejectsReauthRequiredAndGuestSession() throws {
        let clock = ClockBox(3_000_000)
        final class RecordingStorage: AuthSessionStorage, @unchecked Sendable {
            let base: InMemoryAuthStorage
            var pendingWriteCount = 0
            init(base: InMemoryAuthStorage) { self.base = base }
            func readSession() throws -> PersistedAuthSession? { try base.readSession() }
            func writeSession(_ session: PersistedAuthSession?) throws { try base.writeSession(session) }
            func writePendingFlow(_ flow: PendingAuthFlow) throws {
                pendingWriteCount += 1
                try base.writePendingFlow(flow)
            }
            func consumePendingFlow(state: String) throws -> PendingAuthFlow? { try base.consumePendingFlow(state: state) }
            func clearPendingFlow() { base.clearPendingFlow() }
        }

        let base1 = InMemoryAuthStorage(nowMs: { clock.get() })
        try base1.writeSession(
            PersistedAuthSession(
                uid: "uid-reauth",
                sessionId: "sess-reauth",
                deploymentId: TodoConfig.deploymentId,
                refreshToken: "ref-reauth",
                reauthRequired: true,
                updatedAt: 1_000,
                profileScopeGranted: false
            )
        )
        let storage1 = RecordingStorage(base: base1)
        let manager = TodoAuthManager(storage: storage1, nowMs: { clock.get() })
        XCTAssertNil(manager.beginProfileUpgradeAuthUrl())
        XCTAssertEqual(storage1.pendingWriteCount, 0)
        XCTAssertNotNil(manager.snapshot.errorMessage)

        let base2 = InMemoryAuthStorage(nowMs: { clock.get() })
        let storage2 = RecordingStorage(base: base2)
        let guestManager = TodoAuthManager(storage: storage2, nowMs: { clock.get() })
        XCTAssertNil(guestManager.beginProfileUpgradeAuthUrl())
        XCTAssertEqual(storage2.pendingWriteCount, 0)

        let base3 = InMemoryAuthStorage(nowMs: { clock.get() })
        base3.readError = KeychainStorageError(status: -25308)
        let storage3 = RecordingStorage(base: base3)
        let brokenManager = TodoAuthManager(storage: storage3, nowMs: { clock.get() })
        XCTAssertNil(brokenManager.beginProfileUpgradeAuthUrl())
        XCTAssertEqual(storage3.pendingWriteCount, 0)
    }

    func testProfileScopeUpgradeCompletesWhenSessionMarkedReauthMidFlight() async throws {
        let clock = ClockBox(3_100_000)
        let storage = InMemoryAuthStorage(nowMs: { clock.get() })
        try storage.writeSession(
            PersistedAuthSession(
                uid: "uid-mid-reauth",
                sessionId: "sess-mid-1",
                deploymentId: TodoConfig.deploymentId,
                refreshToken: "ref-mid-old",
                updatedAt: 1_000,
                profileScopeGranted: false
            )
        )
        let upgradedJwt = makeTestJwt(scope: "openid profile offline_access todos:read todos:write")
        let tokenStarted = TestSignal()
        let allowTokenFinish = TestSignal()

        let oauthClient = OAuthClient(transport: { request in
            let url = try XCTUnwrap(request.url)
            if url.path.hasSuffix("/oauth2/token") {
                await tokenStarted.signal()
                await allowTokenFinish.wait()
                let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
                let body = #"{"access_token":"\#(upgradedJwt)","refresh_token":"ref-mid-new","token_type":"Bearer","expires_in":300}"#
                return (Data(body.utf8), resp)
            }
            if url.path.hasSuffix("/v1/todos/sync") {
                let resp = HTTPURLResponse(
                    url: url,
                    statusCode: 200,
                    httpVersion: nil,
                    headerFields: ["Yunle-Todo-Subject": "uid-mid-reauth"]
                )!
                return (Data(#"{"records":[],"cursor":"0","hasMore":false}"#.utf8), resp)
            }
            if url.path.hasSuffix("/oauth2/userinfo") {
                let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
                return (Data(#"{"sub":"uid-mid-reauth","name":"升级成功"}"#.utf8), resp)
            }
            throw URLError(.badURL)
        })

        let manager = TodoAuthManager(storage: storage, oauthClient: oauthClient, nowMs: { clock.get() })
        let upgradeUrl = try XCTUnwrap(manager.beginProfileUpgradeAuthUrl())
        let state = try XCTUnwrap(URLComponents(url: upgradeUrl, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "state" })?.value)

        let callbackTask = Task {
            await manager.completeCallback(url: URL(string: "fun.yunle.todo:/oauth/callback?code=c-mid&state=\(state)&iss=https%3A%2F%2Fauth.yunle.fun%2Fapi%2Fauth")!)
        }
        await tokenStarted.wait()
        try storage.writeSession(
            PersistedAuthSession(
                uid: "uid-mid-reauth",
                sessionId: "sess-mid-1",
                deploymentId: TodoConfig.deploymentId,
                refreshToken: "ref-mid-old",
                reauthRequired: true,
                updatedAt: 2_000,
                profileScopeGranted: false
            )
        )
        await allowTokenFinish.signal()

        let snapshot = try await callbackTask.value.get()
        XCTAssertEqual(snapshot.status, .authenticated)
        XCTAssertEqual(snapshot.profileScopeGranted, true)
        XCTAssertEqual(snapshot.displayName, "升级成功")
    }

    func testForcedProfileRefreshFetchesUserInfoAfterJoiningScopeOnlyCheck() async throws {
        let clock = ClockBox(5_000_000)
        let storage = InMemoryAuthStorage(nowMs: { clock.get() })
        try storage.writeSession(
            PersistedAuthSession(
                uid: "uid-join",
                sessionId: "sess-join",
                deploymentId: TodoConfig.deploymentId,
                refreshToken: "ref-join",
                updatedAt: 1_000,
                displayName: "旧昵称",
                profileUpdatedAt: 4_995_000,
                profileScopeGranted: nil
            )
        )
        let profileJwt = makeTestJwt(scope: "openid profile offline_access todos:read todos:write")
        let tokenStarted = TestSignal()
        let allowTokenFinish = TestSignal()
        let userInfoCalls = StatusBox(0)

        let oauthClient = OAuthClient(transport: { request in
            let url = try XCTUnwrap(request.url)
            if url.path.hasSuffix("/oauth2/token") {
                await tokenStarted.signal()
                await allowTokenFinish.wait()
                let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
                let body = #"{"access_token":"\#(profileJwt)","refresh_token":"ref-join-2","token_type":"Bearer","expires_in":300}"#
                return (Data(body.utf8), resp)
            }
            if url.path.hasSuffix("/oauth2/userinfo") {
                let count = await userInfoCalls.get()
                await userInfoCalls.set(count + 1)
                let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
                return (Data(#"{"sub":"uid-join","name":"最新昵称"}"#.utf8), resp)
            }
            throw URLError(.badURL)
        })

        let manager = TodoAuthManager(storage: storage, oauthClient: oauthClient, nowMs: { clock.get() })
        let startupTask = Task { await manager.refreshProfileIfNeeded(force: false) }
        await tokenStarted.wait()
        let forcedTask = Task { await manager.refreshProfileIfNeeded(force: true) }
        try await Task.sleep(nanoseconds: 30_000_000)
        await allowTokenFinish.signal()
        await startupTask.value
        await forcedTask.value

        let fetched = await userInfoCalls.get()
        XCTAssertEqual(fetched, 1)
        XCTAssertEqual(manager.snapshot.displayName, "最新昵称")
        XCTAssertEqual(manager.snapshot.profileScopeGranted, true)
    }

    func testPerformProfileRefreshSkipsUserInfoWhenRefreshResponseOmitsProfileScope() async throws {
        let clock = ClockBox(6_000_000)
        let storage = InMemoryAuthStorage(nowMs: { clock.get() })
        try storage.writeSession(
            PersistedAuthSession(
                uid: "uid-opaque-scope",
                sessionId: "sess-opaque-1",
                deploymentId: TodoConfig.deploymentId,
                refreshToken: "ref-opaque-1",
                updatedAt: 1_000,
                profileScopeGranted: nil
            )
        )
        let userInfoCalls = StatusBox(0)

        let oauthClient = OAuthClient(transport: { request in
            let url = try XCTUnwrap(request.url)
            if url.path.hasSuffix("/oauth2/token") {
                let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
                let body = #"{"access_token":"opaque-no-jwt-claims","refresh_token":"ref-opaque-2","token_type":"Bearer","expires_in":300,"scope":"openid offline_access todos:read"}"#
                return (Data(body.utf8), resp)
            }
            if url.path.hasSuffix("/oauth2/userinfo") {
                let count = await userInfoCalls.get()
                await userInfoCalls.set(count + 1)
                let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
                return (Data(#"{"sub":"uid-opaque-scope","name":"不应拉取"}"#.utf8), resp)
            }
            throw URLError(.badURL)
        })

        let manager = TodoAuthManager(storage: storage, oauthClient: oauthClient, nowMs: { clock.get() })
        await manager.refreshProfileIfNeeded()

        XCTAssertEqual(manager.snapshot.profileScopeGranted, false)
        XCTAssertTrue(manager.snapshot.needsProfileScopeUpgrade)
        let fetched = await userInfoCalls.get()
        XCTAssertEqual(fetched, 0)
    }

    private func makeTestJwt(scope: String) -> String {
        func base64Url(_ object: [String: Any]) -> String {
            let data = try! JSONSerialization.data(withJSONObject: object)
            return data.base64EncodedString()
                .replacingOccurrences(of: "+", with: "-")
                .replacingOccurrences(of: "/", with: "_")
                .replacingOccurrences(of: "=", with: "")
        }
        let header = base64Url(["alg": "EdDSA", "typ": "JWT"])
        let payload = base64Url(["sub": "u1", "scope": scope])
        return "\(header).\(payload).sig"
    }

    func testRefreshReadAndWriteFailuresPreserveNewestRotatedToken() async throws {
        let clock = ClockBox(1_000_000)
        let storage = InMemoryAuthStorage(nowMs: { clock.get() })
        try storage.writeSession(
            PersistedAuthSession(uid: "uid-r", sessionId: "sess-r", refreshToken: "rt-1", updatedAt: 100)
        )
        let seenTokens = TokenRecorder()
        let step = StatusBox(0)
        let oauthClient = OAuthClient(transport: { request in
            let url = try XCTUnwrap(request.url)
            let body = String(data: request.httpBody ?? Data(), encoding: .utf8) ?? ""
            if let tokenPart = body.split(separator: "&").first(where: { $0.hasPrefix("refresh_token=") }) {
                await seenTokens.append(String(tokenPart.dropFirst("refresh_token=".count)))
            }
            let current = await step.get() + 1
            await step.set(current)
            if current == 1 {
                storage.readError = KeychainStorageError(status: errSecIO)
                storage.writeError = KeychainStorageError(status: errSecIO)
            } else if current == 2 {
                storage.writeError = KeychainStorageError(status: errSecIO)
            }
            let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
            let payload = #"{"access_token":"at-\#(current + 1)","refresh_token":"rt-\#(current + 1)","token_type":"Bearer","expires_in":300}"#
            return (Data(payload.utf8), resp)
        })

        let manager = TodoAuthManager(storage: storage, oauthClient: oauthClient, nowMs: { clock.get() }, language: .zhHans)
        let tok2 = try await manager.getAccessToken(forceRefresh: true)
        XCTAssertEqual(tok2, "at-2")
        // Second rotation while storage still fails must send rt-2 (not rt-1) and retain rt-3.
        let tok3 = try await manager.getAccessToken(forceRefresh: true)
        XCTAssertEqual(tok3, "at-3")
        let recorded = await seenTokens.values()
        XCTAssertEqual(recorded, ["rt-1", "rt-2"])

        // Storage recovers -> next call flushes newest credential (rt-3) without re-rotating.
        storage.readError = nil
        storage.writeError = nil
        let cached = try await manager.getAccessToken(forceRefresh: false)
        XCTAssertEqual(cached, "at-3")
        XCTAssertEqual(try storage.readSession()?.refreshToken, "rt-3")
    }

    func testPendingWriteCannotResurrectAfterReauthOrSignOutAndReloadKeepsPending() async throws {
        let clock = ClockBox(1_000_000)
        let storage = InMemoryAuthStorage(nowMs: { clock.get() })
        try storage.writeSession(
            PersistedAuthSession(uid: "uid-p", sessionId: "sess-p", refreshToken: "rt-1", updatedAt: 100)
        )
        let mode = PictureBox("rotate")
        let oauthClient = OAuthClient(transport: { request in
            let url = try XCTUnwrap(request.url)
            if await mode.get() == "rotate" {
                let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
                return (Data(#"{"access_token":"at-2","refresh_token":"rt-2","token_type":"Bearer","expires_in":300}"#.utf8), resp)
            }
            let resp = HTTPURLResponse(url: url, statusCode: 400, httpVersion: nil, headerFields: nil)!
            return (Data(#"{"error":"invalid_grant","error_description":"session not found"}"#.utf8), resp)
        })

        let manager = TodoAuthManager(storage: storage, oauthClient: oauthClient, nowMs: { clock.get() }, language: .zhHans)
        storage.writeError = KeychainStorageError(status: errSecIO)
        _ = try await manager.getAccessToken(forceRefresh: true)
        // Reload while pending write is unsaved must keep authenticated state.
        manager.reloadSessionFromStorage()
        XCTAssertEqual(manager.snapshot.status, .authenticated)

        // Reauth while storage write still fails must supersede the pending authenticated write.
        await mode.set("session-not-found")
        do {
            _ = try await manager.getAccessToken(forceRefresh: true)
            XCTFail("Expected ReauthRequiredError")
        } catch let error as ReauthRequiredError {
            XCTAssertFalse(error.message.lowercased().contains("session not found"))
            XCTAssertEqual(error.reason, .sessionEnded)
            XCTAssertEqual(manager.snapshot.errorMessage, error.message)
        }
        XCTAssertEqual(manager.snapshot.status, .reauthRequired)

        // Once storage recovers, flushing pending state persists reauthRequired (never resurrects authenticated).
        storage.writeError = nil
        manager.reloadSessionFromStorage()
        XCTAssertEqual(manager.snapshot.status, .reauthRequired)
        XCTAssertEqual(try storage.readSession()?.reauthRequired, true)
        XCTAssertEqual(try storage.readSession()?.reauthReason, .sessionEnded)

        // Failed signOut preserves session; successful signOut clears it permanently.
        storage.writeError = KeychainStorageError(status: errSecIO)
        XCTAssertFalse(manager.signOut())
        XCTAssertEqual(manager.snapshot.status, .reauthRequired)

        storage.writeError = nil
        XCTAssertTrue(manager.signOut())
        XCTAssertEqual(manager.snapshot.status, .guest)
        XCTAssertNil(try storage.readSession())
    }

    func testHttp503WithInvalidGrantPreservesSessionAndLocalizationCoversZhAndEn() async throws {
        let clock = ClockBox(1_000_000)
        let storage503 = InMemoryAuthStorage(nowMs: { clock.get() })
        try storage503.writeSession(
            PersistedAuthSession(uid: "uid-503", sessionId: "sess-503", refreshToken: "rt-1", updatedAt: 100)
        )
        let client503 = OAuthClient(transport: { request in
            let url = try XCTUnwrap(request.url)
            let resp = HTTPURLResponse(url: url, statusCode: 503, httpVersion: nil, headerFields: nil)!
            return (Data(#"{"error":"invalid_grant","error_description":"session not found"}"#.utf8), resp)
        })
        let manager503 = TodoAuthManager(storage: storage503, oauthClient: client503, nowMs: { clock.get() }, language: .zhHans)
        do {
            _ = try await manager503.getAccessToken(forceRefresh: true)
            XCTFail("Expected OAuthTokenError for 503")
        } catch let error as OAuthTokenError {
            XCTAssertEqual(error.status, 503)
        }
        XCTAssertEqual(manager503.snapshot.status, .authenticated)
        XCTAssertEqual(try storage503.readSession()?.reauthRequired, false)

        // Verify English localization never leaks raw "session not found".
        let storageEn = InMemoryAuthStorage(nowMs: { clock.get() })
        try storageEn.writeSession(
            PersistedAuthSession(uid: "uid-en", sessionId: "sess-en", refreshToken: "rt-1", updatedAt: 100)
        )
        let client400 = OAuthClient(transport: { request in
            let url = try XCTUnwrap(request.url)
            let resp = HTTPURLResponse(url: url, statusCode: 400, httpVersion: nil, headerFields: nil)!
            return (Data(#"{"error":"invalid_grant","error_description":"session not found"}"#.utf8), resp)
        })
        let managerEn = TodoAuthManager(storage: storageEn, oauthClient: client400, nowMs: { clock.get() }, language: .en)
        do {
            _ = try await managerEn.getAccessToken(forceRefresh: true)
            XCTFail("Expected ReauthRequiredError")
        } catch let error as ReauthRequiredError {
            XCTAssertFalse(error.message.lowercased().contains("session not found"))
            XCTAssertTrue(error.message.lowercased().contains("no longer active"))
            XCTAssertEqual(managerEn.snapshot.errorMessage, error.message)
        }

        // Verify callback ProviderError is localized in both zh-Hans and en.
        let zhCb = TodoAuthErrorLocalization.callbackErrorMessage(code: "access_denied", rawMessage: "User cancelled", isProviderError: true, language: .zhHans)
        let enCb = TodoAuthErrorLocalization.callbackErrorMessage(code: "access_denied", rawMessage: "User cancelled", isProviderError: true, language: .en)
        XCTAssertEqual(zhCb, "此次授权已取消")
        XCTAssertEqual(enCb, "Authorization was cancelled.")

        // Secondary markReauthRequired without reason preserves the existing specific reason.
        managerEn.markReauthRequired(errorMessage: nil, expectedUid: "uid-en", expectedSessionId: "sess-en")
        XCTAssertEqual(managerEn.snapshot.reauthReason, .sessionEnded)
    }

    func testBeginTerminationClosesAdmissionAndDrainsRotatedTokenToStorage() async throws {
        let clock = ClockBox(1_000_000)
        let storage = InMemoryAuthStorage(nowMs: { clock.get() })
        try storage.writeSession(
            PersistedAuthSession(uid: "uid-term", sessionId: "sess-term", refreshToken: "rt-old", updatedAt: 100)
        )

        let tokenStarted = TestSignal()
        let allowTokenRespond = TestSignal()
        let events = EventBox()
        let oauthClient = OAuthClient(transport: { request in
            let url = try XCTUnwrap(request.url)
            if url.path.hasSuffix("/oauth2/token") {
                events.append("token-start")
                await tokenStarted.signal()
                await allowTokenRespond.wait()
                let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
                return (Data(#"{"access_token":"acc-new","refresh_token":"rt-new","token_type":"Bearer","expires_in":300}"#.utf8), resp)
            }
            throw URLError(.badURL)
        })

        let manager = TodoAuthManager(
            storage: storage,
            oauthClient: oauthClient,
            nowMs: { clock.get() },
            backgroundExecutionProtector: { name in
                events.append("bg-begin:\(name)")
                return {
                    events.append("bg-end:\(name)")
                }
            }
        )

        // Idle check before starting any refresh.
        let idleCapture = await manager.waitForInFlightRefreshToPersist(timeout: .milliseconds(50))
        XCTAssertEqual(idleCapture, .idle)

        let refreshTask = Task {
            try? await manager.getAccessToken(forceRefresh: true)
        }
        await tokenStarted.wait()

        // Atomically close admission and capture in-flight refresh.
        let capture = manager.beginTermination()
        XCTAssertTrue(capture.hasWork)

        // Late caller after beginTermination() must fail with CancellationError and never mark reauth.
        do {
            _ = try await manager.getAccessToken(forceRefresh: true)
            XCTFail("Expected CancellationError after beginTermination")
        } catch is CancellationError {
            // Expected
        }
        XCTAssertEqual(manager.snapshot.status, .authenticated)

        let drainTask = Task {
            await manager.drainAfterTerminationCapture(capture, timeout: .seconds(2))
        }
        await allowTokenRespond.signal()
        let outcome = await drainTask.value
        _ = await refreshTask.value

        XCTAssertEqual(outcome, .persisted)
        XCTAssertFalse(manager.hasInFlightRefresh)
        XCTAssertFalse(manager.hasPendingDurableSession)

        // Verify durability with a fresh manager reading the same storage.
        let restarted = TodoAuthManager(storage: storage, oauthClient: oauthClient, nowMs: { clock.get() })
        XCTAssertEqual(restarted.snapshot.status, .authenticated)
        XCTAssertEqual(try storage.readSession()?.refreshToken, "rt-new")

        let recorded = events.values()
        XCTAssertTrue(recorded.contains("bg-begin:FinishAuthRefresh"))
        XCTAssertTrue(recorded.contains("bg-end:FinishAuthRefresh"))
    }

    func testDrainTimesOutBoundedlyAndFlushesPendingDurableSessionWhenRecovered() async throws {
        let clock = ClockBox(1_000_000)
        let storage = InMemoryAuthStorage(nowMs: { clock.get() })
        try storage.writeSession(
            PersistedAuthSession(uid: "uid-timeout", sessionId: "sess-1", refreshToken: "rt-1", updatedAt: 100)
        )

        // 1. Indefinitely suspended transport returns .timedOut promptly (no withTaskGroup hang).
        let started = TestSignal()
        let neverFinish = TestSignal()
        let blockedClient = OAuthClient(transport: { _ in
            await started.signal()
            await neverFinish.wait()
            throw URLError(.cancelled)
        })
        let blockedManager = TodoAuthManager(storage: storage, oauthClient: blockedClient, nowMs: { clock.get() })
        let blockedCaller = Task {
            try? await blockedManager.getAccessToken(forceRefresh: true)
        }
        await started.wait()

        let start = ContinuousClock.now
        let capture = blockedManager.beginTermination()
        let timeoutOutcome = await blockedManager.drainAfterTerminationCapture(capture, timeout: .milliseconds(80))
        let elapsed = ContinuousClock.now - start
        XCTAssertEqual(timeoutOutcome, .timedOut)
        XCTAssertLessThan(elapsed, .seconds(2))

        // Unblock transport to avoid leaking waiter.
        await neverFinish.signal()
        _ = await blockedCaller.value

        // 2. Failed durable write leaves pendingWriteRemains, then recovery flush persists it.
        let flakyStorage = InMemoryAuthStorage(nowMs: { clock.get() })
        try flakyStorage.writeSession(
            PersistedAuthSession(uid: "uid-flaky", sessionId: "sess-f", refreshToken: "rt-old", updatedAt: 100)
        )
        let okClient = OAuthClient(transport: { request in
            let url = try XCTUnwrap(request.url)
            let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
            return (Data(#"{"access_token":"acc-f","refresh_token":"rt-rotated","token_type":"Bearer","expires_in":300}"#.utf8), resp)
        })
        let flakyManager = TodoAuthManager(storage: flakyStorage, oauthClient: okClient, nowMs: { clock.get() })
        flakyStorage.writeError = KeychainStorageError(status: errSecInteractionNotAllowed)
        _ = try await flakyManager.getAccessToken(forceRefresh: true)
        XCTAssertTrue(flakyManager.hasPendingDurableSession)

        let stillPending = await flakyManager.waitForInFlightRefreshToPersist(timeout: .milliseconds(200))
        XCTAssertEqual(stillPending, .pendingWriteRemains)

        flakyStorage.writeError = nil
        let recovered = await flakyManager.waitForInFlightRefreshToPersist(timeout: .milliseconds(200))
        XCTAssertEqual(recovered, .persisted)
        XCTAssertEqual(try flakyStorage.readSession()?.refreshToken, "rt-rotated")

        // 3. Sign-out during wait resolves cleanly without reviving the old session.
        let signOutStorage = InMemoryAuthStorage(nowMs: { clock.get() })
        try signOutStorage.writeSession(
            PersistedAuthSession(uid: "uid-so", sessionId: "sess-so", refreshToken: "rt-so", updatedAt: 100)
        )
        let soStarted = TestSignal()
        let soRelease = TestSignal()
        let soClient = OAuthClient(transport: { request in
            let url = try XCTUnwrap(request.url)
            await soStarted.signal()
            await soRelease.wait()
            let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
            return (Data(#"{"access_token":"acc-so","refresh_token":"rt-so-2","token_type":"Bearer","expires_in":300}"#.utf8), resp)
        })
        let soManager = TodoAuthManager(storage: signOutStorage, oauthClient: soClient, nowMs: { clock.get() })
        let soTask = Task { try? await soManager.getAccessToken(forceRefresh: true) }
        await soStarted.wait()
        let soCapture = soManager.beginTermination()
        let soDrain = Task { await soManager.drainAfterTerminationCapture(soCapture, timeout: .seconds(2)) }
        XCTAssertTrue(soManager.signOut())
        await soRelease.signal()
        _ = await soDrain.value
        _ = await soTask.value
        XCTAssertEqual(soManager.snapshot.status, .guest)
        XCTAssertNil(try signOutStorage.readSession())
    }

    func testRefreshRetriesTransientTransportErrorsWithinBudgetAndSkipsHttpErrors() async throws {
        let clock = ClockBox(1_000)

        // 1. Retries URLError(.networkConnectionLost) with identical refresh_token and persists rotated token.
        let retryStorage = InMemoryAuthStorage(nowMs: { clock.get() })
        try retryStorage.writeSession(
            PersistedAuthSession(uid: "uid-retry", sessionId: "sess-retry", refreshToken: "rt-1", updatedAt: 1_000)
        )
        let seenTokens = TokenRecorder()
        let attemptBox = StatusBox(0)
        let retryClient = OAuthClient(
            transport: { request in
                let current = await attemptBox.get()
                await attemptBox.set(current + 1)
                let body = String(data: request.httpBody ?? Data(), encoding: .utf8) ?? ""
                await seenTokens.append(body)
                if current == 0 {
                    throw URLError(.networkConnectionLost)
                }
                let url = try XCTUnwrap(request.url)
                let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
                return (Data(#"{"access_token":"acc-2","refresh_token":"rt-2","token_type":"Bearer","expires_in":300}"#.utf8), resp)
            },
            retryDelaysNanoseconds: [300_000_000, 800_000_000],
            refreshRetryBudgetNanoseconds: 22_000_000_000,
            nowNanoseconds: { 0 },
            retrySleep: { _ in }
        )
        let retryManager = TodoAuthManager(storage: retryStorage, oauthClient: retryClient, nowMs: { clock.get() })
        let token = try await retryManager.getAccessToken(forceRefresh: true)
        XCTAssertEqual(token, "acc-2")
        let capturedAttemptCount = await attemptBox.get()
        XCTAssertEqual(capturedAttemptCount, 2)
        let bodies = await seenTokens.values()
        XCTAssertEqual(bodies.count, 2)
        XCTAssertEqual(bodies[0], bodies[1])
        XCTAssertTrue(bodies[0].contains("refresh_token=rt-1"))
        XCTAssertEqual(try retryStorage.readSession()?.refreshToken, "rt-2")

        // 2. Does NOT retry HTTP 400 invalid_grant.
        let invalidGrantStorage = InMemoryAuthStorage(nowMs: { clock.get() })
        try invalidGrantStorage.writeSession(
            PersistedAuthSession(uid: "uid-400", sessionId: "sess-400", refreshToken: "rt-400", updatedAt: 1_000)
        )
        let attempts400 = StatusBox(0)
        let client400 = OAuthClient(
            transport: { request in
                await attempts400.set(await attempts400.get() + 1)
                let url = try XCTUnwrap(request.url)
                let resp = HTTPURLResponse(url: url, statusCode: 400, httpVersion: nil, headerFields: nil)!
                return (Data(#"{"error":"invalid_grant","error_description":"expired"}"#.utf8), resp)
            },
            retrySleep: { _ in }
        )
        let manager400 = TodoAuthManager(storage: invalidGrantStorage, oauthClient: client400, nowMs: { clock.get() })
        do {
            _ = try await manager400.getAccessToken(forceRefresh: true)
            XCTFail("Expected invalid_grant failure")
        } catch {}
        let count400 = await attempts400.get()
        XCTAssertEqual(count400, 1)
        XCTAssertEqual(manager400.snapshot.status, .reauthRequired)

        // 3. Does NOT retry HTTP 503 and preserves session.
        let storage503 = InMemoryAuthStorage(nowMs: { clock.get() })
        try storage503.writeSession(
            PersistedAuthSession(uid: "uid-503", sessionId: "sess-503", refreshToken: "rt-503", updatedAt: 1_000)
        )
        let attempts503 = StatusBox(0)
        let client503 = OAuthClient(
            transport: { request in
                await attempts503.set(await attempts503.get() + 1)
                let url = try XCTUnwrap(request.url)
                let resp = HTTPURLResponse(url: url, statusCode: 503, httpVersion: nil, headerFields: nil)!
                return (Data(#"{"error":"temporarily_unavailable"}"#.utf8), resp)
            },
            retrySleep: { _ in }
        )
        let manager503 = TodoAuthManager(storage: storage503, oauthClient: client503, nowMs: { clock.get() })
        do {
            _ = try await manager503.getAccessToken(forceRefresh: true)
            XCTFail("Expected 503 failure")
        } catch {}
        let count503 = await attempts503.get()
        XCTAssertEqual(count503, 1)
        XCTAssertEqual(manager503.snapshot.status, .authenticated)

        // 4. Stops retrying once elapsed time exceeds refreshRetryBudgetNanoseconds.
        let budgetClock = ClockBox(0)
        let attemptsBudget = StatusBox(0)
        let budgetClient = OAuthClient(
            transport: { _ in
                await attemptsBudget.set(await attemptsBudget.get() + 1)
                budgetClock.set(budgetClock.get() + 20_000_000_000)
                throw URLError(.timedOut)
            },
            retryDelaysNanoseconds: [300_000_000, 800_000_000],
            refreshRetryBudgetNanoseconds: 22_000_000_000,
            nowNanoseconds: { UInt64(max(0, budgetClock.get())) },
            retrySleep: { _ in }
        )
        do {
            _ = try await budgetClient.refreshAccessToken(refreshToken: "rt-budget")
            XCTFail("Expected timeout error")
        } catch {}
        let countBudget = await attemptsBudget.get()
        XCTAssertEqual(countBudget, 2)
    }
}

private nonisolated final class EventBox: @unchecked Sendable {
    private let lock = NSLock()
    private var items: [String] = []
    func append(_ value: String) {
        lock.lock()
        items.append(value)
        lock.unlock()
    }
    func values() -> [String] {
        lock.lock()
        defer { lock.unlock() }
        return items
    }
}

private actor TokenRecorder {
    private var items: [String] = []
    func append(_ value: String) { items.append(value) }
    func values() -> [String] { items }
}

private actor PictureBox {
    private var value: String
    init(_ value: String) { self.value = value }
    func get() -> String { value }
    func set(_ next: String) { value = next }
}

private actor StatusBox {
    private var value: Int
    init(_ value: Int) { self.value = value }
    func get() -> Int { value }
    func set(_ next: Int) { value = next }
}

private nonisolated final class ClockBox: @unchecked Sendable {
    private let lock = NSLock()
    private var value: Int64
    init(_ value: Int64) { self.value = value }
    func get() -> Int64 { lock.lock(); defer { lock.unlock() }; return value }
    func set(_ next: Int64) { lock.lock(); defer { lock.unlock() }; value = next }
}

private actor TestSignal {
    private var signaled = false
    private var waiters: [CheckedContinuation<Void, Never>] = []
    func signal() {
        signaled = true
        for w in waiters { w.resume() }
        waiters.removeAll()
    }
    func wait() async {
        if signaled { return }
        await withCheckedContinuation { cont in
            waiters.append(cont)
        }
    }
}
