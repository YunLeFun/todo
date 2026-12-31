package `fun`.yunle.todo.auth

import java.util.Locale

enum class AuthReauthReason {
    SESSION_ENDED,
    SESSION_EXPIRED,
    PHONE_VERIFICATION_REQUIRED,
    ADMISSION_INCONSISTENT,
    ACCOUNT_DISABLED,
    ACCESS_DENIED,
}

/**
 * Single authoritative localization and classification source for auth errors across Android.
 */
object AuthErrorMessages {
    private fun isEnglish(locale: Locale = Locale.getDefault()): Boolean =
        locale.language.lowercase(Locale.ROOT).startsWith("en")

    fun isTerminalRefreshFailure(status: Int, @Suppress("UNUSED_PARAMETER") code: String): Boolean =
        status == 400 || status == 401 || status == 403

    fun classifyAdmissionCode(code: String): AuthReauthReason = when (code) {
        "PHONE_VERIFICATION_REQUIRED" -> AuthReauthReason.PHONE_VERIFICATION_REQUIRED
        "ADMISSION_INCONSISTENT" -> AuthReauthReason.ADMISSION_INCONSISTENT
        "ACCOUNT_DISABLED", "inactive_account" -> AuthReauthReason.ACCOUNT_DISABLED
        else -> AuthReauthReason.ACCESS_DENIED
    }

    fun classifyRefreshFailure(status: Int, code: String, rawMessage: String): AuthReauthReason {
        if (status == 403) {
            return classifyAdmissionCode(code)
        }
        val lower = rawMessage.lowercase(Locale.ROOT)
        return if (lower.contains("session not found") || lower.contains("grant revoked")) {
            AuthReauthReason.SESSION_ENDED
        } else {
            AuthReauthReason.SESSION_EXPIRED
        }
    }

    fun admissionMessage(code: String, locale: Locale = Locale.getDefault()): String =
        reauthMessage(classifyAdmissionCode(code), locale)

    fun notSignedInMessage(locale: Locale = Locale.getDefault()): String = if (isEnglish(locale)) {
        "Not signed in to a YunLeFun account."
    } else {
        "尚未登录云乐坊账号"
    }

    fun reauthMessage(reason: AuthReauthReason, locale: Locale = Locale.getDefault()): String {
        val en = isEnglish(locale)
        return when (reason) {
            AuthReauthReason.SESSION_ENDED -> if (en) {
                "Your sign-in session is no longer active. Your local data is safely preserved — please sign in again to resume cloud sync."
            } else {
                "当前登录会话已失效，本地数据已安全保留，请重新授权以恢复云同步。"
            }
            AuthReauthReason.SESSION_EXPIRED -> if (en) {
                "Your sign-in has expired. Your local data is safely preserved — please sign in again to resume cloud sync."
            } else {
                "登录状态已过期，本地数据已安全保留，请重新授权以恢复云同步。"
            }
            AuthReauthReason.PHONE_VERIFICATION_REQUIRED -> if (en) {
                "Please link a Mainland China phone number in YunLeFun Security Settings, then sign in again."
            } else {
                "请在云乐坊安全设置中绑定中国大陆手机号，再重新授权。"
            }
            AuthReauthReason.ADMISSION_INCONSISTENT -> if (en) {
                "Your account verification record is inconsistent. Please contact YunLeFun Support — no need to change your phone number."
            } else {
                "账号验证记录异常，请联系云乐坊客服核对，无需更换手机号。"
            }
            AuthReauthReason.ACCOUNT_DISABLED -> if (en) {
                "This account is disabled or restricted. Please check your account status on YunLeFun."
            } else {
                "此账号已停用或受限，请在云乐坊查看账号状态。"
            }
            AuthReauthReason.ACCESS_DENIED -> if (en) {
                "This account does not have access to YunTodo. Please switch accounts or contact an administrator."
            } else {
                "请切换账号，或联系管理员确认云待办访问权限。"
            }
        }
    }

    fun transientRefreshMessage(locale: Locale = Locale.getDefault()): String = if (isEnglish(locale)) {
        "Sync service is temporarily unavailable. Your local data is safely preserved — please try again later."
    } else {
        "同步服务暂时不可用，本地数据已安全保留，请稍后重试。"
    }

    fun codeExchangeErrorMessage(
        status: Int,
        code: String,
        rawMessage: String,
        locale: Locale = Locale.getDefault(),
    ): String {
        val en = isEnglish(locale)
        if (status >= 500 || status == 429) {
            return transientRefreshMessage(locale)
        }
        if (status == 403) {
            return admissionMessage(code, locale)
        }
        val lowerCode = code.lowercase(Locale.ROOT)
        val lowerMsg = rawMessage.lowercase(Locale.ROOT)
        if (lowerCode == "invalid_grant" || lowerMsg.contains("invalid code") || lowerMsg.contains("authorization code")) {
            return if (en) {
                "The authorization code is invalid or expired. Please sign in again."
            } else {
                "授权码已过期或无效，请重新发起登录。"
            }
        }
        if (lowerCode == "missing_refresh_token") {
            return if (en) {
                "The authentication service did not return an offline refresh token."
            } else {
                "认证服务未返回离线刷新令牌"
            }
        }
        if (lowerMsg.contains("session not found") || lowerMsg.contains("invalid refresh token")) {
            return reauthMessage(AuthReauthReason.SESSION_ENDED, locale)
        }
        return rawMessage.ifBlank {
            if (en) "Sign-in failed. Please try again." else "登录失败，请稍后重试"
        }
    }

    fun callbackErrorMessage(
        code: String?,
        rawMessage: String,
        isProviderError: Boolean,
        locale: Locale = Locale.getDefault(),
    ): String {
        val en = isEnglish(locale)
        when (code.orEmpty().trim().lowercase(Locale.ROOT)) {
            "access_denied" -> return if (en) "Authorization was cancelled." else "此次授权已取消"
            "login_required" -> return if (en) "Please sign in to continue." else "请先登录云乐坊账号后再继续"
            "consent_required", "interaction_required" -> return if (en) {
                "Additional authorization is required. Please sign in again."
            } else {
                "需要完成账号授权确认，请重新发起登录"
            }
            "invalid_request" -> return if (en) {
                "The authorization request was invalid. Please try signing in again."
            } else {
                "授权请求无效，请重新发起登录"
            }
            "server_error", "temporarily_unavailable" -> return if (en) {
                "The authentication service is temporarily unavailable. Please try again later."
            } else {
                "认证服务暂时不可用，请稍后重试"
            }
            "state_mismatch" -> return if (en) {
                "The sign-in session expired or did not match. Please try again."
            } else {
                "授权会话已过期或状态不匹配，请重新发起登录"
            }
            "issuer_mismatch" -> return if (en) {
                "Authorization issuer verification failed. Please try again."
            } else {
                "授权来源校验失败，请重新发起登录"
            }
            "missing_issuer" -> return if (en) {
                "The authorization callback is missing issuer information. Please try again."
            } else {
                "授权回调缺少签发方标识（iss），请重新发起登录"
            }
        }
        val lowerMsg = rawMessage.lowercase(Locale.ROOT)
        if (lowerMsg.contains("session not found")) {
            return reauthMessage(AuthReauthReason.SESSION_ENDED, locale)
        }
        if (isProviderError) {
            return if (en) {
                "Authorization was not completed. Please try signing in again."
            } else {
                "授权未完成，请重新发起登录"
            }
        }
        return rawMessage.ifBlank {
            if (en) "Authorization could not be verified. Please try again." else "授权回调校验失败，请重新发起登录"
        }
    }

    fun missingStateMessage(locale: Locale = Locale.getDefault()): String = if (isEnglish(locale)) {
        "The authorization callback is missing state verification. Please try signing in again."
    } else {
        "授权回调缺少状态校验，请重新发起登录"
    }

    fun stateMismatchMessage(locale: Locale = Locale.getDefault()): String =
        callbackErrorMessage("state_mismatch", "", isProviderError = false, locale = locale)

    fun deploymentMismatchMessage(locale: Locale = Locale.getDefault()): String = if (isEnglish(locale)) {
        "The sign-in session does not match the current deployment. Please try signing in again."
    } else {
        "授权会话与当前部署不匹配，请重新发起登录"
    }

    fun reauthDisplayMessage(snapshot: AuthSnapshot, locale: Locale = Locale.getDefault()): String {
        val raw = snapshot.errorMessage?.trim().orEmpty()
        if (raw.isNotEmpty()) {
            val lower = raw.lowercase(Locale.ROOT)
            if (lower.contains("session not found") || lower.contains("invalid refresh token") || lower.contains("grant revoked")) {
                return reauthMessage(AuthReauthReason.SESSION_ENDED, locale)
            }
            return raw
        }
        return reauthMessage(snapshot.reauthReason ?: AuthReauthReason.SESSION_EXPIRED, locale)
    }

    fun reauthTitle(accountDisplay: String, locale: Locale = Locale.getDefault()): String = if (isEnglish(locale)) {
        "Sign-in expired ($accountDisplay)"
    } else {
        "登录状态已失效（$accountDisplay）"
    }

    fun reauthActionLabel(locale: Locale = Locale.getDefault()): String =
        if (isEnglish(locale)) "Re-authorize" else "重新授权"

    fun signOutLabel(locale: Locale = Locale.getDefault()): String =
        if (isEnglish(locale)) "Sign out" else "退出"
}
