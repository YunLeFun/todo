package `fun`.yunle.todo.auth

import java.util.Locale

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
    val reauthReason: AuthReauthReason? = null,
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
    val reauthReason: AuthReauthReason? = null,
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
    val rawMessage: String,
    locale: Locale = Locale.getDefault(),
) : RuntimeException(rawMessage) {
    override val message: String = if (status != 403) {
        rawMessage
    } else {
        AuthErrorMessages.admissionMessage(code, locale)
    }
}

class ReauthRequiredException(
    override val message: String = AuthErrorMessages.reauthMessage(AuthReauthReason.SESSION_EXPIRED),
    val reason: AuthReauthReason? = null,
) : RuntimeException(message)

class SessionSwitchedException(
    override val message: String = "账号会话已切换",
) : RuntimeException(message)
