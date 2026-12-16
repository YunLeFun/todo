package `fun`.yunle.todo.auth

enum class AuthStatus {
    GUEST,
    AUTHENTICATED,
    REAUTH_REQUIRED,
}

data class AuthSnapshot(
    val status: AuthStatus = AuthStatus.GUEST,
    val uid: String? = null,
    val sessionId: String? = null,
    val displayName: String? = null,
    val avatarUrl: String? = null,
    val profileUpdatedAt: Long? = null,
    val busy: Boolean = false,
    val errorMessage: String? = null,
)

data class PersistedAuthSession(
    val uid: String,
    val sessionId: String,
    val deploymentId: String? = null,
    val refreshToken: String,
    val reauthRequired: Boolean = false,
    val updatedAt: Long,
    val displayName: String? = null,
    val avatarUrl: String? = null,
    val profileUpdatedAt: Long? = null,
)

data class AuthUserInfo(
    val sub: String,
    val displayName: String?,
    val avatarUrl: String?,
    val hasProfileClaims: Boolean = true,
    val pictureRejected: Boolean = false,
)

data class PendingAuthFlow(
    val state: String,
    val nonce: String,
    val codeVerifier: String,
    val redirectUri: String,
    val deploymentId: String? = null,
    val createdAt: Long,
)

data class OAuthTokenResponse(
    val accessToken: String,
    val refreshToken: String?,
    val tokenType: String,
    val expiresIn: Long,
)

class OAuthTokenException(
    val status: Int,
    val code: String,
    message: String,
) : RuntimeException(message) {
    override val message: String = if (status != 403) message else when (code) {
        "PHONE_VERIFICATION_REQUIRED" -> "请在云乐坊安全设置中绑定中国大陆手机号，再重新授权。"
        "ADMISSION_INCONSISTENT" -> "账号验证记录异常，请联系云乐坊客服核对，无需更换手机号。"
        "ACCOUNT_DISABLED" -> "此账号已停用或受限，请在云乐坊查看账号状态。"
        else -> "请切换账号，或联系管理员确认云待办访问权限。"
    }
}

class ReauthRequiredException(
    override val message: String = "需要重新授权云乐坊账号",
) : RuntimeException(message)

class SessionSwitchedException(
    override val message: String = "账号会话已切换",
) : RuntimeException(message)
