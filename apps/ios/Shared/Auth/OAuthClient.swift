import Foundation

nonisolated enum CallbackParseResult: Equatable, Sendable {
    case success(code: String, state: String)
    case failure(message: String, state: String? = nil, isProviderError: Bool = false)
}

typealias HttpTransport = @Sendable (URLRequest) async throws -> (Data, URLResponse)

private final class NoRedirectDelegate: NSObject, URLSessionTaskDelegate, Sendable {
    nonisolated func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

nonisolated enum SharedHttpSession {
    static let ephemeral: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.urlCache = nil
        config.urlCredentialStorage = nil
        config.timeoutIntervalForRequest = 20
        return URLSession(configuration: config, delegate: NoRedirectDelegate(), delegateQueue: nil)
    }()
}

nonisolated final class OAuthClient: Sendable {
    let authOrigin: String
    let apiOrigin: String
    let clientId: String
    let resource: String
    let scopes: String
    let callbackScheme: String
    let callbackPath: String
    private let transport: HttpTransport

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
        transport: HttpTransport? = nil
    ) {
        self.authOrigin = authOrigin
        self.apiOrigin = apiOrigin
        self.clientId = clientId
        self.resource = resource
        self.scopes = scopes
        self.callbackScheme = callbackScheme
        self.callbackPath = callbackPath
        self.transport = transport ?? { request in
            try await SharedHttpSession.ephemeral.data(for: request)
        }
    }

    func buildAuthorizeUrl(
        redirectUri: String = TodoConfig.redirectUri,
        state: String,
        nonce: String,
        codeChallenge: String,
        prompt: String? = nil
    ) -> URL {
        var components = URLComponents(string: "\(normalizedAuthOrigin)/api/auth/oauth2/authorize")!
        var items: [URLQueryItem] = [
            URLQueryItem(name: "response_type", value: "code"),
            URLQueryItem(name: "client_id", value: clientId),
            URLQueryItem(name: "redirect_uri", value: redirectUri),
            URLQueryItem(name: "resource", value: resource),
            URLQueryItem(name: "scope", value: scopes),
            URLQueryItem(name: "state", value: state),
            URLQueryItem(name: "nonce", value: nonce),
            URLQueryItem(name: "code_challenge_method", value: "S256"),
            URLQueryItem(name: "code_challenge", value: codeChallenge),
        ]
        if let prompt = prompt?.trimmingCharacters(in: .whitespacesAndNewlines), !prompt.isEmpty {
            items.append(URLQueryItem(name: "prompt", value: prompt))
        }
        components.queryItems = items
        return components.url!
    }

    func parseCallbackUrl(_ url: URL) -> CallbackParseResult {
        guard let scheme = url.scheme, scheme.caseInsensitiveCompare(callbackScheme) == .orderedSame else {
            return .failure(message: "未知的回调协议")
        }
        if let host = url.host, !host.isEmpty {
            return .failure(message: "回调地址格式无效")
        }
        guard url.path == callbackPath else {
            return .failure(message: "回调路径不匹配")
        }
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
            return .failure(message: "回调参数格式无效")
        }
        let queryItems = components.queryItems ?? []
        if Set(queryItems.map(\.name)).count != queryItems.count {
            return .failure(message: "回调参数存在重复键")
        }
        var params: [String: String] = [:]
        for item in queryItems {
            params[item.name] = item.value ?? ""
        }

        let state = params["state"]?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedState = (state?.isEmpty == false) ? state : nil

        if let iss = params["iss"]?.trimmingCharacters(in: .whitespacesAndNewlines), !iss.isEmpty, iss != expectedIssuer {
            return .failure(message: "授权签发方不匹配", state: resolvedState)
        }

        if let oauthError = params["error"]?.trimmingCharacters(in: .whitespacesAndNewlines), !oauthError.isEmpty {
            let desc = params["error_description"]?.trimmingCharacters(in: .whitespacesAndNewlines)
            let label = (desc?.isEmpty == false) ? desc! : oauthError
            return .failure(message: "授权未完成：\(label)", state: resolvedState, isProviderError: true)
        }

        let code = params["code"] ?? ""
        guard !code.isEmpty, let resolvedState else {
            return .failure(message: "回调参数缺少授权码或状态校验", state: resolvedState)
        }
        return .success(code: code, state: resolvedState)
    }

    func exchangeAuthorizationCode(
        code: String,
        redirectUri: String = TodoConfig.redirectUri,
        codeVerifier: String
    ) async throws -> OAuthTokenResponse {
        try await postTokenForm([
            ("grant_type", "authorization_code"),
            ("client_id", clientId),
            ("resource", resource),
            ("redirect_uri", redirectUri),
            ("code", code),
            ("code_verifier", codeVerifier),
        ])
    }

    func refreshAccessToken(refreshToken: String) async throws -> OAuthTokenResponse {
        try await postTokenForm([
            ("grant_type", "refresh_token"),
            ("client_id", clientId),
            ("resource", resource),
            ("refresh_token", refreshToken),
        ])
    }

    func probeSubject(accessToken: String) async throws -> String {
        let url = URL(string: "\(normalizedApiOrigin)/v1/todos/sync?cursor=0&limit=1")!
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.timeoutInterval = 20
        request.setValue("Bearer \(accessToken)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Accept")

        let (_, response) = try await transport(request)
        guard let http = response as? HTTPURLResponse else {
            throw OAuthTokenError(status: 502, code: "invalid_response", message: "同步服务响应格式无效")
        }
        guard (200 ..< 300).contains(http.statusCode) else {
            if http.statusCode == 403 {
                throw OAuthTokenError(status: 403, code: "forbidden", message: "当前账号尚未开通云待办访问权限，请确认账号准入状态")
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
        let url = URL(string: "\(normalizedAuthOrigin)/api/auth/oauth2/userinfo")!
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.timeoutInterval = 10
        request.setValue("Bearer \(accessToken)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Accept")

        let (data, response) = try await transport(request)
        guard let http = response as? HTTPURLResponse else {
            throw OAuthTokenError(status: 502, code: "invalid_response", message: "认证服务响应格式无效")
        }
        guard (200 ..< 300).contains(http.statusCode) else {
            throw OAuthTokenError(status: http.statusCode, code: "userinfo_failed", message: "获取账号资料失败（HTTP \(http.statusCode)）")
        }
        guard let dict = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let sub = (dict["sub"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
              !sub.isEmpty
        else {
            throw OAuthTokenError(status: 502, code: "invalid_userinfo", message: "认证服务返回了无效的用户资料")
        }

        let hasProfileClaims = dict["name"] != nil
            || dict["nickname"] != nil
            || dict["preferred_username"] != nil
            || dict["picture"] != nil
        let displayName = [dict["name"], dict["nickname"], dict["preferred_username"]]
            .compactMap { ($0 as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .first(where: { !$0.isEmpty })
        let rawPicture = (dict["picture"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let avatarUrl = sanitizeAvatarUrl(rawPicture)
        let pictureRejected = (rawPicture?.isEmpty == false) && avatarUrl == nil

        return AuthUserInfo(
            sub: sub,
            displayName: displayName,
            avatarUrl: avatarUrl,
            hasProfileClaims: hasProfileClaims,
            pictureRejected: pictureRejected
        )
    }

    private func sanitizeAvatarUrl(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty,
              trimmed.count <= 512,
              let components = URLComponents(string: trimmed),
              components.user == nil,
              components.password == nil,
              let scheme = components.scheme?.lowercased(),
              let host = components.host?.lowercased(),
              !host.isEmpty
        else {
            return nil
        }
        if scheme == "https" {
            return components.url?.absoluteString
        }
        if scheme == "http",
           Self.isLoopbackOrigin(normalizedAuthOrigin),
           Self.isLoopbackHost(host)
        {
            return components.url?.absoluteString
        }
        return nil
    }

    private static func isLoopbackOrigin(_ rawUrl: String) -> Bool {
        guard let host = URL(string: rawUrl)?.host?.lowercased() else { return false }
        return isLoopbackHost(host)
    }

    private static func isLoopbackHost(_ host: String) -> Bool {
        host == "localhost" || host == "127.0.0.1" || host == "::1" || host == "[::1]" || host.hasSuffix(".localhost")
    }

    private func postTokenForm(_ params: [(String, String)]) async throws -> OAuthTokenResponse {
        let url = URL(string: "\(normalizedAuthOrigin)/api/auth/oauth2/token")!
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = 20
        request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.httpBody = Data(encodeForm(params).utf8)

        let (data, response) = try await transport(request)
        guard let http = response as? HTTPURLResponse else {
            throw OAuthTokenError(status: 502, code: "invalid_response", message: "认证服务响应格式无效")
        }

        if !(200 ..< 300).contains(http.statusCode) {
            var code = "token_request_failed"
            var desc = "HTTP \(http.statusCode)"
            if let dict = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                if let err = dict["error"] as? String, !err.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    code = err
                }
                if let errDesc = dict["error_description"] as? String, !errDesc.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    desc = errDesc
                }
            }
            throw OAuthTokenError(status: http.statusCode, code: code, message: desc)
        }

        guard let dict = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw OAuthTokenError(status: 502, code: "invalid_token_response", message: "认证服务返回了无效的令牌响应")
        }
        let accessToken = (dict["access_token"] as? String) ?? ""
        let refreshRaw = (dict["refresh_token"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let refreshToken = (refreshRaw?.isEmpty == false) ? refreshRaw : nil
        let tokenType = (dict["token_type"] as? String) ?? "Bearer"
        let expiresIn = (dict["expires_in"] as? NSNumber)?.int64Value ?? 300

        guard !accessToken.isEmpty, expiresIn > 0 else {
            throw OAuthTokenError(status: 502, code: "invalid_token_response", message: "认证服务返回了无效的令牌响应")
        }

        return OAuthTokenResponse(
            accessToken: accessToken,
            refreshToken: refreshToken,
            tokenType: tokenType,
            expiresIn: expiresIn
        )
    }

    private func encodeForm(_ params: [(String, String)]) -> String {
        var allowed = CharacterSet.urlQueryAllowed
        allowed.remove(charactersIn: "+&=?")
        return params.map { key, value in
            let ek = key.addingPercentEncoding(withAllowedCharacters: allowed) ?? key
            let ev = value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
            return "\(ek)=\(ev)"
        }.joined(separator: "&")
    }
}
