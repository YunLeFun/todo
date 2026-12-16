using System.Security.Cryptography;
using System.Text;
using Yunle.Auth;

namespace YunleTodo.Core.Config;

public sealed record TodoDeploymentConfig
{
    public const string OfficialAuthIssuerUrl = "https://auth.yunle.fun/api/auth";
    public const string OfficialApiOrigin = "https://todo-api.yunle.fun";
    public const string OfficialWebOrigin = "https://todo.yunle.fun";
    public const string OfficialAccountManagementUrl = "https://www.yunle.fun/account";
    public const string OfficialPlatformApiOrigin = "https://api.yunle.fun";
    public const string WindowsClientId = "todo-windows";
    public const string WindowsRedirectScheme = "fun.yunle.todo.windows";
    public const string WindowsRedirectPath = "/oauth/callback";
    public const string BusinessDeepLinkScheme = "fun.yunle.todo";

    public static readonly IReadOnlyList<string> DefaultScopes =
    [
        "openid",
        "profile",
        "offline_access",
        "todos:read",
        "todos:write",
    ];

    public required string DeploymentKey { get; init; }
    public required string AuthIssuerUrl { get; init; }
    public required string ApiOrigin { get; init; }
    public required string TodoResource { get; init; }
    public required string WebOrigin { get; init; }
    public required string AccountManagementUrl { get; init; }
    public string PlatformApiOrigin { get; init; } = OfficialPlatformApiOrigin;
    public string ClientId { get; init; } = WindowsClientId;
    public string RedirectScheme { get; init; } = WindowsRedirectScheme;
    public string RedirectPath { get; init; } = WindowsRedirectPath;
    public bool AllowLocalhostHttp { get; init; }

    public string StorageNamespace => $"todo.windows.{DeploymentKey}";
    public string MicrosoftImportUrl => $"{WebOrigin.TrimEnd('/')}/?action=microsoft-import";
    public string IntegrationsUrl => $"{WebOrigin.TrimEnd('/')}/?action=integrations";

    public static TodoDeploymentConfig Official { get; } = new()
    {
        DeploymentKey = "official",
        AuthIssuerUrl = OfficialAuthIssuerUrl,
        ApiOrigin = OfficialApiOrigin,
        TodoResource = OfficialApiOrigin,
        WebOrigin = OfficialWebOrigin,
        AccountManagementUrl = OfficialAccountManagementUrl,
        PlatformApiOrigin = OfficialPlatformApiOrigin,
        AllowLocalhostHttp = false,
    };

    public static TodoDeploymentConfig FromSettings(string address, string issuer)
    {
        var raw = address.Trim();
        if (raw.Length == 0)
            return Official;
        if (!Uri.TryCreate(raw, UriKind.Absolute, out var uri)
            || uri.AbsolutePath != "/" || uri.UserInfo.Length != 0 || uri.Port <= 0
            || raw.IndexOfAny(['?', '#', '@', '\\', '%']) >= 0
            || !raw.TrimEnd('/').Equals(uri.GetLeftPart(UriPartial.Authority), StringComparison.OrdinalIgnoreCase)
                && !raw.TrimEnd('/').Equals($"{uri.Scheme}://{uri.Host}:{uri.Port}", StringComparison.OrdinalIgnoreCase))
            throw new ArgumentException("请填写 HTTPS 地址，可带端口，不含路径、账号或参数。");

        return CreateSelfHosted(raw, authIssuerUrl: issuer.Trim(), allowLocalhostHttp: uri.Scheme == "http" && uri.IsLoopback);
    }

    public static TodoDeploymentConfig CreateSelfHosted(
        string apiOrigin,
        string? authIssuerUrl = null,
        string? todoResource = null,
        string? webOrigin = null,
        string? accountManagementUrl = null,
        bool allowLocalhostHttp = false)
    {
        var normalizedApi = NormalizeOrigin(apiOrigin, allowLocalhostHttp, nameof(apiOrigin));
        var normalizedIssuer = string.IsNullOrWhiteSpace(authIssuerUrl)
            ? $"{normalizedApi}/api/auth"
            : OAuthProtocol.NormalizeIssuerUrl(authIssuerUrl, allowLocalhostHttp);
        var normalizedResource = string.IsNullOrWhiteSpace(todoResource)
            ? normalizedApi
            : NormalizeOrigin(todoResource, allowLocalhostHttp, nameof(todoResource));
        var normalizedWeb = string.IsNullOrWhiteSpace(webOrigin)
            ? normalizedApi
            : NormalizeOrigin(webOrigin, allowLocalhostHttp, nameof(webOrigin));
        var normalizedAccountUrl = string.IsNullOrWhiteSpace(accountManagementUrl)
            ? $"{normalizedIssuer}/account"
            : ValidateUrl(accountManagementUrl, allowLocalhostHttp, nameof(accountManagementUrl));

        var fingerprint = SHA256.HashData(Encoding.UTF8.GetBytes($"{normalizedIssuer}|{normalizedApi}|{normalizedResource}"));
        var key = $"selfhosted.{Convert.ToHexString(fingerprint)[..12].ToLowerInvariant()}";

        return new TodoDeploymentConfig
        {
            DeploymentKey = key,
            AuthIssuerUrl = normalizedIssuer,
            ApiOrigin = normalizedApi,
            TodoResource = normalizedResource,
            WebOrigin = normalizedWeb,
            AccountManagementUrl = normalizedAccountUrl,
            PlatformApiOrigin = normalizedApi,
            AllowLocalhostHttp = allowLocalhostHttp,
        };
    }

    public YunleAuthConfig ToYunleAuthConfig() => new()
    {
        ClientId = ClientId,
        Redirect = AuthRedirect.CustomScheme(RedirectScheme, RedirectPath),
        Resource = TodoResource,
        Scopes = DefaultScopes,
        StorageNamespace = StorageNamespace,
        IssuerUrl = AuthIssuerUrl,
        AllowLocalhostHttp = AllowLocalhostHttp,
        RequireIss = true,
    };

    private static string NormalizeOrigin(string raw, bool allowLocalhostHttp, string paramName)
    {
        var trimmed = raw.Trim().TrimEnd('/');
        if (!OAuthProtocol.IsSecureAuthUrl(trimmed, allowLocalhostHttp)
            || !Uri.TryCreate(trimmed, UriKind.Absolute, out var uri))
        {
            throw new ArgumentException($"Invalid URL for {paramName}: {raw}", paramName);
        }

        return uri.GetLeftPart(UriPartial.Authority);
    }

    private static string ValidateUrl(string raw, bool allowLocalhostHttp, string paramName)
    {
        var trimmed = raw.Trim();
        if (!OAuthProtocol.IsSecureAuthUrl(trimmed, allowLocalhostHttp))
            throw new ArgumentException($"Invalid URL for {paramName}: {raw}", paramName);
        return trimmed;
    }
}
