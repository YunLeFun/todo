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

    init(status: Int, code: String, message: String) {
        self.status = status
        self.code = code
        guard status == 403 else {
            self.message = message
            return
        }
        self.message = switch code {
        case "PHONE_VERIFICATION_REQUIRED": "请在云乐坊安全设置中绑定中国大陆手机号，再重新授权。"
        case "ADMISSION_INCONSISTENT": "账号验证记录异常，请联系云乐坊客服核对，无需更换手机号。"
        case "ACCOUNT_DISABLED": "此账号已停用或受限，请在云乐坊查看账号状态。"
        default: "请切换账号，或联系管理员确认云待办访问权限。"
        }
    }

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

nonisolated struct UpgradeAuthAbortedError: Error, LocalizedError, Sendable {
    let message: String

    var errorDescription: String? { message }
}
