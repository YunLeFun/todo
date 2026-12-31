using System.Globalization;
using Yunle.Auth;
using YunTodo.Core.Sync;

namespace YunTodo.Core.Auth;

public enum AuthReauthReason
{
    SessionEnded,
    SessionExpired,
    PhoneVerificationRequired,
    AdmissionInconsistent,
    AccountDisabled,
    AccessDenied,
}

/// <summary>
/// Single authoritative localization and classification source for auth errors across Windows Core and WinUI.
/// </summary>
public static class TodoAuthErrorMessages
{
    private static bool IsEnglish(CultureInfo? culture = null) =>
        (culture ?? CultureInfo.CurrentUICulture).TwoLetterISOLanguageName.Equals("en", StringComparison.OrdinalIgnoreCase);

    public static bool IsTerminalRefreshFailure(YunleAuthException error) =>
        error is { Code: YunleAuthErrorCode.InvalidGrant, HttpStatus: 400 or 401 or 403 }
        || error is { Code: YunleAuthErrorCode.TokenRequestFailed, HttpStatus: 401 or 403 };

    public static string TransientUnavailableMessage(CultureInfo? culture = null) =>
        IsEnglish(culture)
            ? "Sync service is temporarily unavailable. Your local data is safely preserved — please try again later."
            : "同步服务暂时不可用，本地数据已安全保留，请稍后重试。";

    public static AuthReauthReason ClassifyAdmissionCode(string? code) => code switch
    {
        "PHONE_VERIFICATION_REQUIRED" => AuthReauthReason.PhoneVerificationRequired,
        "ADMISSION_INCONSISTENT" => AuthReauthReason.AdmissionInconsistent,
        "ACCOUNT_DISABLED" or "inactive_account" => AuthReauthReason.AccountDisabled,
        _ => AuthReauthReason.AccessDenied,
    };

    public static AuthReauthReason ClassifyRefreshFailure(YunleAuthException error)
    {
        if (error.HttpStatus == 403)
            return ClassifyAdmissionCode(error.OAuthError);

        var lower = error.Message.ToLowerInvariant();
        if (lower.Contains("session not found", StringComparison.Ordinal)
            || lower.Contains("grant revoked", StringComparison.Ordinal))
        {
            return AuthReauthReason.SessionEnded;
        }
        return AuthReauthReason.SessionExpired;
    }

    public static string FormatReauthMessage(AuthReauthReason reason, CultureInfo? culture = null)
    {
        var en = IsEnglish(culture);
        return reason switch
        {
            AuthReauthReason.SessionEnded => en
                ? "Your sign-in session is no longer active. Your local data is safely preserved — please sign in again to resume cloud sync."
                : "当前登录会话已失效，本地数据已安全保留，请重新授权以恢复云同步。",
            AuthReauthReason.SessionExpired => en
                ? "Your sign-in has expired. Your local data is safely preserved — please sign in again to resume cloud sync."
                : "登录状态已过期，本地数据已安全保留，请重新授权以恢复云同步。",
            AuthReauthReason.PhoneVerificationRequired => en
                ? "Please link a Mainland China phone number in YunLeFun Security Settings, then sign in again."
                : "请在云乐坊安全设置中绑定中国大陆手机号，再重新授权。",
            AuthReauthReason.AdmissionInconsistent => en
                ? "Your account verification record is inconsistent. Please contact YunLeFun Support — no need to change your phone number."
                : "账号验证记录异常，请联系云乐坊客服核对，无需更换手机号。",
            AuthReauthReason.AccountDisabled => en
                ? "This account is disabled or restricted. Please check your account status on YunLeFun."
                : "此账号已停用或受限，请在云乐坊查看账号状态。",
            AuthReauthReason.AccessDenied => en
                ? "This account does not have access to YunTodo. Please switch accounts or contact an administrator."
                : "请切换账号，或联系管理员确认云待办访问权限。",
            _ => en
                ? "Your sign-in has expired. Your local data is safely preserved — please sign in again to resume cloud sync."
                : "登录状态已过期，本地数据已安全保留，请重新授权以恢复云同步。",
        };
    }

    public static string FormatLoginFailure(Exception error, CultureInfo? culture = null)
    {
        var en = IsEnglish(culture);
        if (error is YunleAuthException denial)
        {
            if (denial.HttpStatus == 403)
                return FormatReauthMessage(ClassifyAdmissionCode(denial.OAuthError), culture);

            if (denial.HttpStatus is >= 500 or 429)
                return TransientUnavailableMessage(culture);

            if (denial.Code == YunleAuthErrorCode.InvalidGrant
                || string.Equals(denial.OAuthError, "invalid_grant", StringComparison.OrdinalIgnoreCase))
            {
                var lower = denial.Message.ToLowerInvariant();
                if (lower.Contains("session not found", StringComparison.Ordinal)
                    || lower.Contains("invalid refresh token", StringComparison.Ordinal))
                {
                    return FormatReauthMessage(AuthReauthReason.SessionEnded, culture);
                }
                return en
                    ? "The authorization code is invalid or expired. Please sign in again."
                    : "授权码已过期或无效，请重新发起登录。";
            }

            if (denial.Code == YunleAuthErrorCode.ProviderError)
            {
                if (string.Equals(denial.OAuthError, "access_denied", StringComparison.OrdinalIgnoreCase))
                    return en ? "Authorization was cancelled." : "此次授权已取消";
                return en ? "Authorization was not completed. Please try signing in again." : "授权未完成，请重新发起登录";
            }

            if (denial.Code == YunleAuthErrorCode.StateMismatch)
                return en ? "The sign-in session expired or did not match. Please try again." : "授权会话已过期或状态不匹配，请重新发起登录";
        }
        return FormatAuthError(error, culture);
    }

    public static string FormatAuthError(Exception error, CultureInfo? culture = null)
    {
        var underlying = error is SyncRunException syncEx && syncEx.InnerException is not null
            ? syncEx.InnerException
            : error;

        if (underlying is YunleAuthException authEx)
        {
            if (IsTerminalRefreshFailure(authEx))
                return FormatReauthMessage(ClassifyRefreshFailure(authEx), culture);

            if (authEx.HttpStatus is not null)
                return TransientUnavailableMessage(culture);

            var lower = authEx.Message.ToLowerInvariant();
            if (lower.Contains("session not found", StringComparison.Ordinal)
                || lower.Contains("invalid refresh token", StringComparison.Ordinal)
                || lower.Contains("grant revoked", StringComparison.Ordinal))
            {
                return FormatReauthMessage(AuthReauthReason.SessionEnded, culture);
            }
        }

        var msg = underlying.Message ?? string.Empty;
        var lowerMsg = msg.ToLowerInvariant();
        if (lowerMsg.Contains("session not found", StringComparison.Ordinal)
            || lowerMsg.Contains("invalid refresh token", StringComparison.Ordinal)
            || lowerMsg.Contains("grant revoked", StringComparison.Ordinal))
        {
            return FormatReauthMessage(AuthReauthReason.SessionEnded, culture);
        }
        return msg;
    }

    public static string FormatSnapshotError(
        AuthSnapshot snapshot,
        CultureInfo? culture = null,
        AuthReauthReason? knownReason = null)
    {
        var raw = snapshot.ErrorMessage?.Trim();
        if (snapshot.Status == AuthSessionStatus.ReauthRequired)
        {
            if (knownReason.HasValue)
                return FormatReauthMessage(knownReason.Value, culture);
            var reason = AuthReauthReason.SessionExpired;
            if (!string.IsNullOrEmpty(raw))
            {
                var lower = raw.ToLowerInvariant();
                if (lower.Contains("session not found", StringComparison.Ordinal)
                    || lower.Contains("grant revoked", StringComparison.Ordinal))
                {
                    reason = AuthReauthReason.SessionEnded;
                }
            }
            return FormatReauthMessage(reason, culture);
        }
        if (!string.IsNullOrEmpty(raw))
        {
            var lower = raw.ToLowerInvariant();
            if (lower.Contains("session not found", StringComparison.Ordinal)
                || lower.Contains("invalid refresh token", StringComparison.Ordinal)
                || lower.Contains("grant revoked", StringComparison.Ordinal))
            {
                return FormatReauthMessage(AuthReauthReason.SessionEnded, culture);
            }
            return raw;
        }
        return FormatReauthMessage(AuthReauthReason.SessionExpired, culture);
    }

    public static string ReauthSubtitle(CultureInfo? culture = null) =>
        IsEnglish(culture) ? "Sign-in expired · Click to re-authorize" : "登录已过期 · 点击重新授权";

    public static string ReauthBadgeText(CultureInfo? culture = null) =>
        IsEnglish(culture) ? "Re-auth required" : "需要重新授权";

    public static string ReauthActionLabel(CultureInfo? culture = null) =>
        IsEnglish(culture) ? "Re-authorize" : "重新授权登录";
}
