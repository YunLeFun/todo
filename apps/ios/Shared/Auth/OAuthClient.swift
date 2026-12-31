import Foundation
import YunleAuth

nonisolated enum CallbackParseResult: Equatable, Sendable {
    case success(code: String, state: String)
    case failure(message: String, code: String? = nil, state: String? = nil, isProviderError: Bool = false)
}

typealias HttpTransport = YunleAuth.AuthHttpTransport

nonisolated enum SharedHttpSession {
    static let ephemeral: URLSession = YunleAuth.SharedAuthHttpSession.ephemeral

    static func resetConnections() async {
        await ephemeral.reset()
    }
}

nonisolated enum TransientNetworkRetry {
    static let defaultDelaysNanoseconds: [UInt64] = [300_000_000, 800_000_000]

    private static let retriableUrlErrorCodes: Set<URLError.Code> = [
        .networkConnectionLost,
        .timedOut,
        .cannotConnectToHost,
        .cannotFindHost,
        .dnsLookupFailed,
        .secureConnectionFailed,
        .notConnectedToInternet,
    ]

    static func isRetriable(_ error: Error) -> Bool {
        if error is CancellationError {
            return false
        }
        if let urlError = error as? URLError {
            return retriableUrlErrorCodes.contains(urlError.code)
        }
        let nsError = error as NSError
        guard nsError.domain == NSURLErrorDomain else {
            return false
        }
        let code = URLError.Code(rawValue: nsError.code)
        return retriableUrlErrorCodes.contains(code)
    }

    static func run<T: Sendable>(
        delaysNanoseconds: [UInt64] = defaultDelaysNanoseconds,
        maxTotalElapsedNanoseconds: UInt64? = nil,
        onResetConnections: (@Sendable () async -> Void)? = nil,
        nowNanoseconds: @Sendable () -> UInt64 = { DispatchTime.now().uptimeNanoseconds },
        sleep: @Sendable (UInt64) async throws -> Void = { try await Task.sleep(nanoseconds: $0) },
        operation: @Sendable () async throws -> T
    ) async throws -> T {
        let startedAt = nowNanoseconds()
        var attempt = 0
        while true {
            try Task.checkCancellation()
            do {
                return try await operation()
            } catch {
                guard attempt < delaysNanoseconds.count, isRetriable(error) else {
                    throw error
                }
                try Task.checkCancellation()
                let delay = delaysNanoseconds[attempt]
                if let maxTotalElapsedNanoseconds {
                    let now = nowNanoseconds()
                    let elapsed = now >= startedAt ? now - startedAt : 0
                    guard elapsed <= maxTotalElapsedNanoseconds,
                          delay <= maxTotalElapsedNanoseconds - elapsed
                    else {
                        throw error
                    }
                }
                await onResetConnections?()
                attempt += 1
                if delay > 0 {
                    try await sleep(delay)
                }
            }
        }
    }
}

nonisolated final class OAuthClient: Sendable {
    let authOrigin: String
    let apiOrigin: String
    let clientId: String
    let resource: String
    let scopes: String
    let callbackScheme: String
    let callbackPath: String
    static let defaultRefreshRetryBudgetNanoseconds: UInt64 = 10_000_000_000

    private let transport: HttpTransport
    private let retryDelaysNanoseconds: [UInt64]
    private let refreshRetryBudgetNanoseconds: UInt64
    private let nowNanoseconds: @Sendable () -> UInt64
    private let retrySleep: @Sendable (UInt64) async throws -> Void
    private let resetConnections: @Sendable () async -> Void
    private let sdkConfig: YunleAuthConfig
    private let sdkHttpClient: OAuthHttpClient

    private var normalizedAuthOrigin: String {
        authOrigin.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    }

    private var normalizedApiOrigin: String {
        apiOrigin.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    }

    var expectedIssuer: String {
        "\(normalizedAuthOrigin)/api/auth"
    }

    init(
        authOrigin: String = TodoConfig.authOrigin,
        apiOrigin: String = TodoConfig.apiOrigin,
        clientId: String = TodoConfig.clientId,
        resource: String = TodoConfig.todoResource,
        scopes: String = TodoConfig.todoScopes,
        callbackScheme: String = TodoConfig.callbackScheme,
        callbackPath: String = TodoConfig.callbackPath,
        transport: HttpTransport? = nil,
        retryDelaysNanoseconds: [UInt64] = TransientNetworkRetry.defaultDelaysNanoseconds,
        refreshRetryBudgetNanoseconds: UInt64 = OAuthClient.defaultRefreshRetryBudgetNanoseconds,
        nowNanoseconds: @escaping @Sendable () -> UInt64 = { DispatchTime.now().uptimeNanoseconds },
        retrySleep: @escaping @Sendable (UInt64) async throws -> Void = { try await Task.sleep(nanoseconds: $0) },
        onResetConnections: (@Sendable () async -> Void)? = nil
    ) {
        self.authOrigin = authOrigin
        self.apiOrigin = apiOrigin
        self.clientId = clientId
        self.resource = resource
        self.scopes = scopes
        self.callbackScheme = callbackScheme
        self.callbackPath = callbackPath

        let resolvedTransport: HttpTransport = transport ?? { request in
            try await SharedHttpSession.ephemeral.data(for: request)
        }
        self.transport = resolvedTransport
        self.retryDelaysNanoseconds = retryDelaysNanoseconds
        self.refreshRetryBudgetNanoseconds = refreshRetryBudgetNanoseconds
        self.nowNanoseconds = nowNanoseconds
        self.retrySleep = retrySleep
        if let onResetConnections {
            self.resetConnections = onResetConnections
        } else if transport == nil {
            self.resetConnections = {
                await SharedHttpSession.resetConnections()
            }
        } else {
            self.resetConnections = {}
        }

        let trimmedAuth = authOrigin.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let allowLocalhost = Self.isLoopbackOrigin(trimmedAuth)
        let scopeList = scopes.split(whereSeparator: \.isWhitespace).map(String.init)
        let config = YunleAuthConfig(
            issuerURL: "\(trimmedAuth)/api/auth",
            clientID: clientId,
            redirect: .customScheme(scheme: callbackScheme, path: callbackPath),
            resource: resource,
            scopes: scopeList,
            storageNamespace: TodoConfig.authStorageNamespace,
            requireIss: true,
            allowLocalhostHttp: allowLocalhost
        )
        self.sdkConfig = config
        self.sdkHttpClient = OAuthHttpClient(config: config, transport: resolvedTransport)
    }

    func buildAuthorizeUrl(
        redirectUri: String = TodoConfig.redirectUri,
        state: String,
        nonce: String,
        codeChallenge: String,
        prompt: String? = nil
    ) -> URL {
        var configForBuild = sdkConfig
        if redirectUri != sdkConfig.redirect.uriString {
            configForBuild.redirect = Self.parseRedirect(redirectUri, fallback: sdkConfig.redirect)
        }
        let promptTokens: [AuthPromptToken] = (prompt ?? "")
            .split(whereSeparator: \.isWhitespace)
            .compactMap { AuthPromptToken(rawValue: String($0)) }
        return (try? OAuthProtocol.buildAuthorizeURL(
            config: configForBuild,
            state: state,
            nonce: nonce,
            codeChallenge: codeChallenge,
            prompt: promptTokens
        )) ?? URL(string: "\(expectedIssuer)/oauth2/authorize")!
    }

    func parseCallbackUrl(_ url: URL) -> CallbackParseResult {
        switch OAuthProtocol.parseCallbackURL(
            url,
            redirect: sdkConfig.redirect,
            expectedIssuer: expectedIssuer,
            requireIss: true
        ) {
        case .success(let code, let state, _):
            return .success(code: code, state: state)
        case .failure(let error, let state):
            switch error {
            case .providerError(let code, let description):
                return .failure(
                    message: TodoAuthErrorLocalization.callbackErrorMessage(
                        code: code,
                        rawMessage: description,
                        isProviderError: true
                    ),
                    code: code,
                    state: state,
                    isProviderError: true
                )
            case .stateMismatch:
                return .failure(
                    message: TodoAuthErrorLocalization.callbackErrorMessage(code: "state_mismatch", rawMessage: error.localizedDescription, isProviderError: false),
                    code: "state_mismatch",
                    state: state,
                    isProviderError: false
                )
            case .issuerMismatch:
                return .failure(
                    message: TodoAuthErrorLocalization.callbackErrorMessage(code: "issuer_mismatch", rawMessage: error.localizedDescription, isProviderError: false),
                    code: "issuer_mismatch",
                    state: state,
                    isProviderError: false
                )
            case .missingIssuer:
                return .failure(
                    message: TodoAuthErrorLocalization.callbackErrorMessage(code: "missing_issuer", rawMessage: error.localizedDescription, isProviderError: false),
                    code: "missing_issuer",
                    state: state,
                    isProviderError: false
                )
            case .invalidCallback(let code, let message):
                return .failure(
                    message: TodoAuthErrorLocalization.callbackErrorMessage(code: code, rawMessage: message, isProviderError: false),
                    code: code,
                    state: state,
                    isProviderError: false
                )
            default:
                return .failure(
                    message: TodoAuthErrorLocalization.callbackErrorMessage(code: nil, rawMessage: error.localizedDescription, isProviderError: false),
                    code: nil,
                    state: state,
                    isProviderError: false
                )
            }
        }
    }

    func exchangeAuthorizationCode(
        code: String,
        redirectUri: String = TodoConfig.redirectUri,
        codeVerifier: String
    ) async throws -> OAuthTokenResponse {
        do {
            let resp = try await sdkHttpClient.exchangeAuthorizationCode(
                code: code,
                redirectURI: redirectUri,
                codeVerifier: codeVerifier
            )
            return OAuthTokenResponse(
                accessToken: resp.accessToken,
                refreshToken: resp.refreshToken,
                tokenType: resp.tokenType,
                expiresIn: resp.expiresIn,
                scope: resp.scope
            )
        } catch {
            throw Self.mapTokenError(error)
        }
    }

    func refreshAccessToken(refreshToken: String) async throws -> OAuthTokenResponse {
        do {
            let client = sdkHttpClient
            let resp = try await TransientNetworkRetry.run(
                delaysNanoseconds: retryDelaysNanoseconds,
                maxTotalElapsedNanoseconds: refreshRetryBudgetNanoseconds,
                onResetConnections: resetConnections,
                nowNanoseconds: nowNanoseconds,
                sleep: retrySleep
            ) {
                try await client.refreshAccessToken(refreshToken: refreshToken)
            }
            return OAuthTokenResponse(
                accessToken: resp.accessToken,
                refreshToken: resp.refreshToken,
                tokenType: resp.tokenType,
                expiresIn: resp.expiresIn,
                scope: resp.scope
            )
        } catch {
            throw Self.mapTokenError(error)
        }
    }

    func probeSubject(accessToken: String) async throws -> String {
        let url = URL(string: "\(normalizedApiOrigin)/v1/todos/sync?cursor=0&limit=1")!
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.timeoutInterval = 20
        request.assumesHTTP3Capable = false
        request.setValue("Bearer \(accessToken)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Accept")

        let finalRequest = request
        let currentTransport = transport
        let (_, response) = try await TransientNetworkRetry.run(
            delaysNanoseconds: retryDelaysNanoseconds,
            onResetConnections: resetConnections
        ) {
            try await currentTransport(finalRequest)
        }
        guard let http = response as? HTTPURLResponse else {
            throw OAuthTokenError(status: 502, code: "invalid_response", message: "同步服务响应格式无效")
        }
        guard (200 ..< 300).contains(http.statusCode) else {
            if http.statusCode == 403 {
                throw OAuthTokenError(status: 403, code: "ACCESS_DENIED", message: "")
            }
            throw OAuthTokenError(status: http.statusCode, code: "probe_failed", message: "核对账号主体失败（HTTP \(http.statusCode)）")
        }
        let subject = http.value(forHTTPHeaderField: "Yunle-Todo-Subject")?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !subject.isEmpty else {
            throw OAuthTokenError(status: 502, code: "missing_subject", message: "同步服务未返回 Yunle-Todo-Subject 响应头")
        }
        return subject
    }

    func fetchUserInfo(accessToken: String) async throws -> AuthUserInfo {
        do {
            let info = try await sdkHttpClient.fetchUserInfo(accessToken: accessToken)
            return AuthUserInfo(
                sub: info.sub,
                displayName: info.displayName,
                avatarUrl: info.avatarURL,
                hasProfileClaims: info.hasProfileClaims,
                pictureRejected: info.pictureRejected
            )
        } catch {
            throw Self.mapTokenError(error)
        }
    }

    static func extractJwtScopes(_ accessToken: String) -> [String]? {
        let parts = accessToken.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 3, !parts[1].isEmpty else {
            return nil
        }
        var base64 = String(parts[1])
            .replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        let remainder = base64.count % 4
        if remainder != 0 {
            base64.append(String(repeating: "=", count: 4 - remainder))
        }
        guard let payloadData = Data(base64Encoded: base64),
              let dict = try? JSONSerialization.jsonObject(with: payloadData) as? [String: Any],
              let scopeRaw = dict["scope"] as? String
        else {
            return nil
        }
        return scopeRaw.components(separatedBy: .whitespacesAndNewlines).filter { !$0.isEmpty }
    }

    func resolveProfileScopeGranted(accessToken: String, responseScope: String?) -> Bool? {
        let configured = scopes.components(separatedBy: .whitespacesAndNewlines).filter { !$0.isEmpty }
        if !configured.contains("profile") {
            return true
        }
        if let jwtScopes = Self.extractJwtScopes(accessToken) {
            return jwtScopes.contains("profile")
        }
        if let responseScopes = responseScope?.components(separatedBy: .whitespacesAndNewlines).filter({ !$0.isEmpty }),
           !responseScopes.isEmpty
        {
            return responseScopes.contains("profile")
        }
        return nil
    }

    private static func mapTokenError(_ error: Error) -> OAuthTokenError {
        if let tokenError = error as? OAuthTokenError {
            return tokenError
        }
        if let authError = error as? YunleAuthError {
            switch authError {
            case .tokenRequestFailed(let status, let code, let message):
                return OAuthTokenError(status: status, code: code, message: message)
            case .inactiveAccount:
                return OAuthTokenError(status: 403, code: "inactive_account", message: authError.localizedDescription)
            default:
                return OAuthTokenError(status: 502, code: "auth_error", message: authError.localizedDescription)
            }
        }
        return OAuthTokenError(status: 502, code: "transport_error", message: error.localizedDescription)
    }

    private static func parseRedirect(_ raw: String, fallback: AuthRedirect) -> AuthRedirect {
        if let url = URL(string: raw),
           let scheme = url.scheme?.lowercased(),
           scheme == "https" || scheme == "http"
        {
            return .https(url)
        }
        if let colon = raw.firstIndex(of: ":") {
            let scheme = String(raw[..<colon])
            let path = String(raw[raw.index(after: colon)...])
            if !scheme.isEmpty && !path.isEmpty {
                return .customScheme(scheme: scheme, path: path)
            }
        }
        return fallback
    }

    private static func isLoopbackOrigin(_ rawUrl: String) -> Bool {
        guard let host = URL(string: rawUrl)?.host?.lowercased() else { return false }
        return host == "localhost" || host == "127.0.0.1" || host == "::1" || host == "[::1]"
    }
}
