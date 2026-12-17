using System.Net.Http.Headers;
using System.Runtime.CompilerServices;
using System.Text.Json;
using Yunle.Auth;
using YunleTodo.Core.Config;
using YunleTodo.Core.Storage;
using YunleTodo.Core.Sync;

namespace YunleTodo.Core.Auth;

/// <summary>
/// Coordinates Yunle.Auth with Todo API's authoritative Yunle-Todo-Subject probe,
/// ensuring cloud SQLite partitions are opened only after subject verification succeeds.
/// </summary>
public sealed class TodoAuthCoordinator : IDisposable
{
    public static string LoginFailureMessage(Exception error) =>
        error is YunleAuthException { HttpStatus: 403 } denial
            ? denial.OAuthError switch
            {
                "PHONE_VERIFICATION_REQUIRED" => "请在云乐坊安全设置中绑定中国大陆手机号，再重新授权。",
                "ADMISSION_INCONSISTENT" => "账号验证记录异常，请联系云乐坊客服核对，无需更换手机号。",
                "ACCOUNT_DISABLED" => "此账号已停用或受限，请在云乐坊查看账号状态。",
                _ => "请切换账号，或联系管理员确认云待办访问权限。",
            }
            : error.Message;

    public const string SubjectHeaderName = "Yunle-Todo-Subject";

    private static readonly ConditionalWeakTable<YunleAuthClient, AuthSessionTracker> SessionTrackers = new();

    private sealed class AuthSessionTracker
    {
        private long _generation;

        public AuthSessionTracker(YunleAuthClient client)
        {
            client.SnapshotChanged += (_, _) => Interlocked.Increment(ref _generation);
        }

        public long Generation => Interlocked.Read(ref _generation);
    }

    private readonly HttpClient _httpClient;

    public TodoDeploymentConfig Deployment { get; }
    public YunleAuthClient AuthClient { get; }
    public event EventHandler<AuthSnapshot>? AccountSessionChanged;

    private void InvalidateAccountReads(object? sender, AuthSnapshot snapshot) =>
        AccountSessionChanged?.Invoke(this, snapshot);

    public TodoAuthCoordinator(
        TodoDeploymentConfig deployment,
        IAuthSessionStorage? storage = null,
        HttpClient? httpClient = null,
        Func<long>? nowMs = null)
    {
        Deployment = deployment;
        _httpClient = httpClient ?? new HttpClient();
        AuthClient = new YunleAuthClient(
            deployment.ToYunleAuthConfig(),
            storage,
            _httpClient,
            subjectValidator: (accessToken, userInfoSubject, ct) =>
                ProbeAuthoritativeSubjectAsync(_httpClient, deployment, accessToken, userInfoSubject, ct),
            nowMs: nowMs);
        AuthClient.SnapshotChanged += InvalidateAccountReads;
        _ = SessionTrackers.GetValue(AuthClient, static c => new AuthSessionTracker(c));
    }

    public async Task<AuthSnapshot> SignInWithBrowserAsync(
        AuthSignInMode mode,
        Func<PendingSignInRequest, CancellationToken, Task<Uri>> openBrowser,
        CancellationToken cancellationToken)
    {
        var pending = await AuthClient.BeginSignInAsync(mode, cancellationToken);
        try
        {
            cancellationToken.ThrowIfCancellationRequested();
            var callback = await openBrowser(pending, cancellationToken);
            // Cancel may win while the browser result is queued on the UI thread.
            cancellationToken.ThrowIfCancellationRequested();
            var before = AuthClient.CurrentSnapshot;
            var result = await AuthClient.CompleteCallbackAsync(callback, pending.AttemptId, cancellationToken);
            // The SDK suppresses equal snapshots even when a new login replaced the session.
            if (ReferenceEquals(before, AuthClient.CurrentSnapshot))
                InvalidateAccountReads(this, result);
            return result;
        }
        catch
        {
            await AuthClient.CancelSignInAsync(pending.AttemptId);
            throw;
        }
    }

    public static bool MatchesBrowserAttempt(AuthRedirect redirect, string expectedState, Uri callback, string issuer)
    {
        // A late denial from an older tab must not consume the new broker's waiter.
        var result = OAuthProtocol.ParseNativeCallbackUri(callback.OriginalString, redirect, issuer);
        var state = result switch
        {
            CallbackParseResult.Success success => success.State,
            CallbackParseResult.Failure failure => failure.State,
            _ => null,
        };
        return string.Equals(state, expectedState, StringComparison.Ordinal);
    }

    public static async Task<string> AcquireAccessTokenForSubjectAsync(
        YunleAuthClient authClient,
        string expectedSubject,
        bool forceRefresh,
        CancellationToken cancellationToken = default)
    {
        var tracker = SessionTrackers.GetValue(authClient, static c => new AuthSessionTracker(c));
        var genBefore = tracker.Generation;
        var snapBefore = authClient.CurrentSnapshot;
        if (snapBefore.Status != AuthSessionStatus.Authenticated
            || !string.Equals(snapBefore.Subject, expectedSubject, StringComparison.Ordinal))
        {
            throw new SessionSwitchedException("当前会话账号已切换或未登录，已中止请求。");
        }

        var accessToken = await authClient.GetValidAccessTokenAsync(forceRefresh, cancellationToken).ConfigureAwait(false);

        var genAfter = tracker.Generation;
        var snapAfter = authClient.CurrentSnapshot;
        if (genAfter != genBefore
            || snapAfter.Status != AuthSessionStatus.Authenticated
            || !string.Equals(snapAfter.Subject, expectedSubject, StringComparison.Ordinal))
        {
            throw new SessionSwitchedException("Token 刷新或获取期间账号已切换，已中止请求。");
        }

        if (!string.IsNullOrWhiteSpace(accessToken))
        {
            var tokenSubject = TryExtractJwtSubject(accessToken);
            if (!string.IsNullOrEmpty(tokenSubject)
                && !string.Equals(tokenSubject, expectedSubject, StringComparison.Ordinal))
            {
                throw new SessionSwitchedException("访问令牌主体与目标账号不一致，已中止请求。");
            }
        }

        return accessToken;
    }

    private static string? TryExtractJwtSubject(string token)
    {
        var firstDot = token.IndexOf('.');
        if (firstDot <= 0)
            return null;
        var secondDot = token.IndexOf('.', firstDot + 1);
        if (secondDot <= firstDot + 1)
            return null;

        var segment = token[(firstDot + 1)..secondDot]
            .Replace('-', '+')
            .Replace('_', '/');
        switch (segment.Length % 4)
        {
            case 2: segment += "=="; break;
            case 3: segment += "="; break;
        }

        try
        {
            var bytes = Convert.FromBase64String(segment);
            using var doc = JsonDocument.Parse(bytes);
            if (doc.RootElement.TryGetProperty("sub", out var subProp) && subProp.ValueKind == JsonValueKind.String)
                return subProp.GetString()?.Trim();
        }
        catch
        {
            // Treat non-JWT opaque tokens as lacking a local sub claim.
        }

        return null;
    }

    public Task<YunleAccountBalances> FetchBalancesAsync(string subject, CancellationToken cancellationToken) =>
        ReadAccountAsync(subject, cancellationToken, (client, token, ct) => client.FetchBalancesAsync(token, subject, ct));

    public async Task<YunleAccountUsageSummary> FetchUsageSummaryAsync(string subject, CancellationToken cancellationToken)
    {
        var result = await ReadAccountAsync(subject, cancellationToken, (client, token, ct) => client.FetchUsageSummaryAsync(token, subject, ct));
        return result.Business == "todo" ? result : throw new InvalidDataException("Unexpected usage business");
    }

    public async Task<YunleUsageTransactionPage> ListUsageTransactionsAsync(string subject, string? cursor, CancellationToken cancellationToken)
    {
        var page = await ReadAccountAsync(subject, cancellationToken, (client, token, ct) =>
            client.ListUsageTransactionsAsync(token, subject, cursor, cancellationToken: ct));
        return page.Business == "todo" ? page : throw new InvalidDataException("Unexpected usage business");
    }

    private async Task<T> ReadAccountAsync<T>(string subject, CancellationToken cancellationToken,
        Func<YunleAccountClient, string, CancellationToken, Task<T>> request)
    {
        if (Deployment != TodoDeploymentConfig.Official || Deployment.PlatformApiOrigin != YunleAccountClient.DefaultPlatformApiOrigin)
            throw new InvalidOperationException("仅官方服务支持查询账户余额");
        using var lifetime = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        void Changed(object? sender, AuthSnapshot snapshot) => lifetime.Cancel();
        AccountSessionChanged += Changed;
        async Task<T> ReadAsync(bool refresh)
        {
            var token = await AcquireAccessTokenForSubjectAsync(AuthClient, subject, refresh, lifetime.Token);
            var result = await request(CreateAccountClient(), token, lifetime.Token);
            lifetime.Token.ThrowIfCancellationRequested();
            return result;
        }
        try { return await ReadAsync(false); }
        catch (YunleAccountDeletionException error) when (error.HttpStatus == 401)
        {
            return await ReadAsync(true);
        }
        finally { AccountSessionChanged -= Changed; }
    }

    public YunleAccountClient CreateAccountClient() =>
        new(Deployment.ToYunleAuthConfig(), Deployment.PlatformApiOrigin, _httpClient);

    public TodoPartitionKey GetActivePartition()
    {
        var snapshot = AuthClient.CurrentSnapshot;
        if (snapshot.Status == AuthSessionStatus.Guest || string.IsNullOrWhiteSpace(snapshot.Subject))
            return TodoPartitionKey.Guest(Deployment.DeploymentKey);

        return new TodoPartitionKey(Deployment.DeploymentKey, snapshot.Subject);
    }

    private static async Task<string> ProbeAuthoritativeSubjectAsync(
        HttpClient httpClient,
        TodoDeploymentConfig deployment,
        string accessToken,
        string userInfoSubject,
        CancellationToken cancellationToken)
    {
        var probeUri = new Uri($"{deployment.ApiOrigin.TrimEnd('/')}/v1/todos/sync?cursor=0&limit=1", UriKind.Absolute);
        using var request = new HttpRequestMessage(HttpMethod.Get, probeUri);
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", accessToken);
        request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));

        using var response = await httpClient.SendAsync(request, cancellationToken).ConfigureAwait(false);
        if (!response.IsSuccessStatusCode)
        {
            throw new YunleAuthException(
                YunleAuthErrorCode.SubjectMismatch,
                $"待办服务准入校验失败 (HTTP {(int)response.StatusCode})",
                (int)response.StatusCode);
        }

        if (!response.Headers.TryGetValues(SubjectHeaderName, out var values))
        {
            throw new YunleAuthException(
                YunleAuthErrorCode.SubjectMismatch,
                $"待办服务响应缺少 {SubjectHeaderName} 权威身份头");
        }

        var headerSubject = values.FirstOrDefault()?.Trim();
        if (string.IsNullOrWhiteSpace(headerSubject))
        {
            throw new YunleAuthException(
                YunleAuthErrorCode.SubjectMismatch,
                $"{SubjectHeaderName} 权威身份头为空");
        }

        return headerSubject;
    }

    public void Dispose()
    {
        AuthClient.SnapshotChanged -= InvalidateAccountReads;
        InvalidateAccountReads(this, AuthSnapshot.Guest);
        AuthClient.Dispose();
    }
}
