import Foundation

nonisolated enum AuthStatus: String, Sendable, Equatable {
    case guest
    case authenticated
    case reauthRequired
}

nonisolated struct AuthSnapshot: Equatable, Sendable {
    var status: AuthStatus = .guest
    var uid: String?
    var sessionId: String?
    var displayName: String?
    var avatarUrl: String?
    var profileUpdatedAt: Int64?
    var busy: Bool = false
    var errorMessage: String?
}

nonisolated struct PersistedAuthSession: Codable, Equatable, Sendable {
    var uid: String
    var sessionId: String
    var deploymentId: String?
    var refreshToken: String
    var reauthRequired: Bool = false
    var updatedAt: Int64
    var displayName: String?
    var avatarUrl: String?
    var profileUpdatedAt: Int64?
}

nonisolated struct AuthUserInfo: Equatable, Sendable {
    let sub: String
    let displayName: String?
    let avatarUrl: String?
    let hasProfileClaims: Bool
    let pictureRejected: Bool

    init(
        sub: String,
        displayName: String?,
        avatarUrl: String?,
        hasProfileClaims: Bool = true,
        pictureRejected: Bool = false
    ) {
        self.sub = sub
        self.displayName = displayName
        self.avatarUrl = avatarUrl
        self.hasProfileClaims = hasProfileClaims
        self.pictureRejected = pictureRejected
    }
}

nonisolated struct PendingAuthFlow: Codable, Equatable, Sendable {
    var state: String
    var nonce: String
    var codeVerifier: String
    var redirectUri: String
    var deploymentId: String?
    var createdAt: Int64
}

nonisolated struct OAuthTokenResponse: Equatable, Sendable {
    var accessToken: String
    var refreshToken: String?
    var tokenType: String
    var expiresIn: Int64
}

nonisolated struct OAuthTokenError: Error, LocalizedError, Sendable {
    let status: Int
    let code: String
    let message: String

    var errorDescription: String? { message }
}

nonisolated struct ReauthRequiredError: Error, LocalizedError, Sendable {
    let message: String

    init(message: String = "需要重新授权云乐坊账号") {
        self.message = message
    }

    var errorDescription: String? { message }
}

nonisolated struct SessionSwitchedError: Error, LocalizedError, Sendable {
    let message: String

    init(message: String = "账号会话已切换") {
        self.message = message
    }

    var errorDescription: String? { message }
}
