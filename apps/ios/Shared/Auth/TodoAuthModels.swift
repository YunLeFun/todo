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
    var profileScopeGranted: Bool?
    var busy: Bool = false
    var errorMessage: String?
    var reauthReason: AuthReauthReason? = nil

    var needsProfileScopeUpgrade: Bool {
        status == .authenticated && profileScopeGranted == false
    }
}

nonisolated struct PersistedAuthSession: Codable, Equatable, Sendable {
    var uid: String
    var sessionId: String
    var deploymentId: String?
    var refreshToken: String
    var reauthRequired: Bool = false
    var reauthReason: AuthReauthReason? = nil
    var updatedAt: Int64
    var displayName: String?
    var avatarUrl: String?
    var profileUpdatedAt: Int64?
    var profileScopeGranted: Bool? = nil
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
    var expectedLoginUid: String? = nil
    var expectedUpgradeUid: String? = nil
    var expectedUpgradeSessionId: String? = nil
    var createdAt: Int64
}

nonisolated struct OAuthTokenResponse: Equatable, Sendable {
    var accessToken: String
    var refreshToken: String?
    var tokenType: String
    var expiresIn: Int64
    var scope: String? = nil
}

nonisolated struct OAuthTokenError: Error, LocalizedError, Sendable {
    let status: Int
    let code: String
    let message: String
    let rawMessage: String

    init(status: Int, code: String, message: String, language: AuthErrorLanguage? = nil) {
        self.status = status
        self.code = code
        self.rawMessage = message
        guard status == 403 else {
            self.message = message
            return
        }
        self.message = TodoAuthErrorLocalization.admissionMessage(code: code, language: language)
    }

    var errorDescription: String? { message }
}

nonisolated struct ReauthRequiredError: Error, LocalizedError, Sendable {
    let message: String
    let reason: AuthReauthReason?

    init(message: String? = nil, reason: AuthReauthReason? = nil) {
        self.reason = reason
        self.message = message ?? TodoAuthErrorLocalization.reauthMessage(for: reason ?? .sessionExpired)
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

nonisolated struct UpgradeAuthAbortedError: Error, LocalizedError, Sendable {
    let message: String

    var errorDescription: String? { message }
}
