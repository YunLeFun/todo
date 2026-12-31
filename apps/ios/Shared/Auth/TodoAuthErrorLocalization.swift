import Foundation

nonisolated enum AuthErrorLanguage: String, Equatable, Sendable {
    case zhHans = "zh-Hans"
    case en
}

nonisolated enum AuthReauthReason: String, Codable, Equatable, Sendable {
    case sessionEnded = "session_ended"
    case sessionExpired = "session_expired"
    case phoneVerificationRequired = "phone_verification_required"
    case admissionInconsistent = "admission_inconsistent"
    case accountDisabled = "account_disabled"
    case accessDenied = "access_denied"
}

/// Single authoritative localization and error classification source for auth across iOS, macOS, Widgets, and Share.
nonisolated enum TodoAuthErrorLocalization {
    static func resolveLanguage(
        preferredLanguages: [String]? = nil,
        bundle: Bundle = .main
    ) -> AuthErrorLanguage {
        let candidates = preferredLanguages ?? (bundle.preferredLocalizations.isEmpty ? Locale.preferredLanguages : bundle.preferredLocalizations)
        for tag in candidates {
            let normalized = tag.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if normalized.hasPrefix("en") {
                return .en
            }
            if normalized.hasPrefix("zh") {
                return .zhHans
            }
        }
        return .zhHans
    }

    static func isTerminalRefreshFailure(status: Int, code _: String) -> Bool {
        status == 400 || status == 401 || status == 403
    }

    static func classifyRefreshFailure(status: Int, code: String, rawMessage: String) -> AuthReauthReason {
        if status == 403 {
            return classifyAdmissionCode(code)
        }
        let lower = rawMessage.lowercased()
        if lower.contains("session not found") || lower.contains("grant revoked") {
            return .sessionEnded
        }
        return .sessionExpired
    }

    static func classifyAdmissionCode(_ code: String) -> AuthReauthReason {
        switch code {
        case "PHONE_VERIFICATION_REQUIRED":
            return .phoneVerificationRequired
        case "ADMISSION_INCONSISTENT":
            return .admissionInconsistent
        case "ACCOUNT_DISABLED", "inactive_account":
            return .accountDisabled
        default:
            return .accessDenied
        }
    }

    static func admissionMessage(code: String, language: AuthErrorLanguage? = nil) -> String {
        reauthMessage(for: classifyAdmissionCode(code), language: language)
    }

    static func notSignedInMessage(language: AuthErrorLanguage? = nil) -> String {
        (language ?? resolveLanguage()) == .en
            ? "Not signed in to a YunLeFun account."
            : "尚未登录云乐坊账号"
    }

    static func reauthMessage(for reason: AuthReauthReason, language: AuthErrorLanguage? = nil) -> String {
        switch (reason, language ?? resolveLanguage()) {
        case (.sessionEnded, .zhHans):
            return "当前登录会话已失效，本地数据已安全保留，请重新授权以恢复云同步。"
        case (.sessionEnded, .en):
            return "Your sign-in session is no longer active. Your local data is safely preserved — please sign in again to resume cloud sync."
        case (.sessionExpired, .zhHans):
            return "登录状态已过期，本地数据已安全保留，请重新授权以恢复云同步。"
        case (.sessionExpired, .en):
            return "Your sign-in has expired. Your local data is safely preserved — please sign in again to resume cloud sync."
        case (.phoneVerificationRequired, .zhHans):
            return "请在云乐坊安全设置中绑定中国大陆手机号，再重新授权。"
        case (.phoneVerificationRequired, .en):
            return "Please link a Mainland China phone number in YunLeFun Security Settings, then sign in again."
        case (.admissionInconsistent, .zhHans):
            return "账号验证记录异常，请联系云乐坊客服核对，无需更换手机号。"
        case (.admissionInconsistent, .en):
            return "Your account verification record is inconsistent. Please contact YunLeFun Support — no need to change your phone number."
        case (.accountDisabled, .zhHans):
            return "此账号已停用或受限，请在云乐坊查看账号状态。"
        case (.accountDisabled, .en):
            return "This account is disabled or restricted. Please check your account status on YunLeFun."
        case (.accessDenied, .zhHans):
            return "请切换账号，或联系管理员确认云待办访问权限。"
        case (.accessDenied, .en):
            return "This account does not have access to YunTodo. Please switch accounts or contact an administrator."
        }
    }

    static func transientRefreshMessage(language: AuthErrorLanguage? = nil) -> String {
        (language ?? resolveLanguage()) == .en
            ? "Sync service is temporarily unavailable. Your local data is safely preserved — please try again later."
            : "同步服务暂时不可用，本地数据已安全保留，请稍后重试。"
    }

    static func codeExchangeErrorMessage(
        status: Int,
        code: String,
        rawMessage: String,
        language: AuthErrorLanguage? = nil
    ) -> String {
        let lang = language ?? resolveLanguage()
        if status >= 500 || status == 429 {
            return transientRefreshMessage(language: lang)
        }
        if status == 403 {
            return admissionMessage(code: code, language: lang)
        }
        let lowerCode = code.lowercased()
        let lowerMsg = rawMessage.lowercased()
        if lowerCode == "invalid_grant" || lowerMsg.contains("invalid code") || lowerMsg.contains("authorization code") {
            return lang == .en
                ? "The authorization code is invalid or expired. Please sign in again."
                : "授权码已过期或无效，请重新发起登录。"
        }
        if lowerCode == "missing_refresh_token" {
            return lang == .en
                ? "The authentication service did not return an offline refresh token."
                : "认证服务未返回离线刷新令牌"
        }
        if lowerMsg.contains("session not found") || lowerMsg.contains("invalid refresh token") {
            return reauthMessage(for: .sessionEnded, language: lang)
        }
        return rawMessage.isEmpty
            ? (lang == .en ? "Sign-in failed. Please try again." : "登录失败，请稍后重试")
            : rawMessage
    }

    static func callbackErrorMessage(
        code: String?,
        rawMessage: String,
        isProviderError: Bool,
        language: AuthErrorLanguage? = nil
    ) -> String {
        let lang = language ?? resolveLanguage()
        let normalizedCode = (code ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        switch normalizedCode {
        case "access_denied":
            return lang == .en ? "Authorization was cancelled." : "此次授权已取消"
        case "login_required":
            return lang == .en ? "Please sign in to continue." : "请先登录云乐坊账号后再继续"
        case "consent_required", "interaction_required":
            return lang == .en ? "Additional authorization is required. Please sign in again." : "需要完成账号授权确认，请重新发起登录"
        case "invalid_request":
            return lang == .en ? "The authorization request was invalid. Please try signing in again." : "授权请求无效，请重新发起登录"
        case "server_error", "temporarily_unavailable":
            return lang == .en ? "The authentication service is temporarily unavailable. Please try again later." : "认证服务暂时不可用，请稍后重试"
        case "state_mismatch":
            return lang == .en ? "The sign-in session expired or did not match. Please try again." : "授权会话已过期或状态不匹配，请重新发起登录"
        case "issuer_mismatch":
            return lang == .en ? "Authorization issuer verification failed. Please try again." : "授权来源校验失败，请重新发起登录"
        case "missing_issuer":
            return lang == .en ? "The authorization callback is missing issuer information. Please try again." : "授权回调缺少签发方标识（iss），请重新发起登录"
        case "missing_code":
            return lang == .en ? "The authorization callback did not include a code. Please try again." : "授权回调缺少授权码，请重新发起登录"
        case "invalid_callback", "redirect_mismatch":
            return lang == .en ? "The authorization callback could not be verified. Please try again." : "授权回调地址无效，请重新发起登录"
        default:
            break
        }
        let lowerMsg = rawMessage.lowercased()
        if lowerMsg.contains("session not found") {
            return reauthMessage(for: .sessionEnded, language: lang)
        }
        if isProviderError {
            return lang == .en
                ? "Authorization was not completed. Please try signing in again."
                : "授权未完成，请重新发起登录"
        }
        return rawMessage.isEmpty
            ? (lang == .en ? "Authorization could not be verified. Please try again." : "授权回调校验失败，请重新发起登录")
            : rawMessage
    }

    static func missingStateMessage(language: AuthErrorLanguage? = nil) -> String {
        (language ?? resolveLanguage()) == .en
            ? "The authorization callback is missing state verification. Please try signing in again."
            : "授权回调缺少状态校验，请重新发起登录"
    }

    static func stateMismatchMessage(language: AuthErrorLanguage? = nil) -> String {
        callbackErrorMessage(code: "state_mismatch", rawMessage: "", isProviderError: false, language: language)
    }

    static func deploymentMismatchMessage(language: AuthErrorLanguage? = nil) -> String {
        (language ?? resolveLanguage()) == .en
            ? "The sign-in session does not match the current deployment. Please try signing in again."
            : "授权会话与当前部署不匹配，请重新发起登录"
    }

    // MARK: - UI Labels

    static func reauthSidebarSubtitle(language: AuthErrorLanguage? = nil) -> String {
        (language ?? resolveLanguage()) == .en ? "Sign-in expired · re-authorize" : "登录已过期，需重新授权"
    }

    static func reauthActionButton(language: AuthErrorLanguage? = nil) -> String {
        (language ?? resolveLanguage()) == .en ? "Re-authorize to resume sync" : "重新授权以恢复云同步"
    }

    static func reauthStatusShort(language: AuthErrorLanguage? = nil) -> String {
        (language ?? resolveLanguage()) == .en ? "Re-authorization required" : "需要重新授权"
    }

    static func openAccountSettingsButton(language: AuthErrorLanguage? = nil) -> String {
        (language ?? resolveLanguage()) == .en ? "Account Settings" : "打开账号设置"
    }

    static func reauthOverviewBanner(language: AuthErrorLanguage? = nil) -> String {
        (language ?? resolveLanguage()) == .en
            ? "Sign-in expired — tap to re-authorize and resume sync"
            : "登录已过期，点击重新授权恢复同步"
    }

    static func reauthOverviewSubtitle(language: AuthErrorLanguage? = nil) -> String {
        (language ?? resolveLanguage()) == .en ? "Tap to sign in again and resume sync" : "点击重新登录恢复同步"
    }

    static func reauthLocalDataKeptSubtitle(language: AuthErrorLanguage? = nil) -> String {
        (language ?? resolveLanguage()) == .en
            ? "Sign-in expired; local changes are safely preserved"
            : "登录已过期，本地改动已安全保留"
    }

    static func reauthAccountDetailSubtitle(language: AuthErrorLanguage? = nil) -> String {
        (language ?? resolveLanguage()) == .en
            ? "Re-authorization required to resume cloud sync"
            : "需要重新授权以恢复云端同步"
    }

    static func reauthHandleButton(language: AuthErrorLanguage? = nil) -> String {
        (language ?? resolveLanguage()) == .en ? "Fix" : "去处理"
    }

    static func reauthDisplayMessage(for snapshot: AuthSnapshot, language: AuthErrorLanguage? = nil) -> String {
        let lang = language ?? resolveLanguage()
        if let message = snapshot.errorMessage?.trimmingCharacters(in: .whitespacesAndNewlines),
           !message.isEmpty
        {
            let lower = message.lowercased()
            if lower.contains("session not found") || lower.contains("invalid refresh token") || lower.contains("grant revoked") {
                return reauthMessage(for: .sessionEnded, language: lang)
            }
            return message
        }
        return reauthMessage(for: snapshot.reauthReason ?? .sessionExpired, language: lang)
    }
}
