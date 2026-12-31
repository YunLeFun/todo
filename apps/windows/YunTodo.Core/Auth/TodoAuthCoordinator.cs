using System.Globalization;
using System.Net.Http.Headers;
using System.Runtime.CompilerServices;
using System.Text.Json;
using Yunle.Auth;
using YunTodo.Core.Config;
using YunTodo.Core.Storage;
using YunTodo.Core.Sync;

namespace YunTodo.Core.Auth;

/// <summary>
/// Coordinates Yunle.Auth with Todo API's authoritative Yunle-Todo-Subject probe,
/// ensuring cloud SQLite partitions are opened only after subject verification succeeds.
/// </summary>
public sealed class TodoAuthCoordinator : IDisposable
{
    public static string LoginFailureMessage(Exception error) =>
        TodoAuthErrorMessages.FormatLoginFailure(error);

    public static string LoginFailureMessage(Exception error, CultureInfo? culture) =>
        TodoAuthErrorMessages.FormatLoginFailure(error, culture);

    public static string UserFacingAuthErrorMessage(Exception error, CultureInfo? culture = null) =>
        TodoAuthErrorMessages.FormatAuthError(error, culture);

    public const string SubjectHeaderName = "Yunle-Todo-Subject";

    private static readonly TimeSpan[] DefaultRefreshRetryDelays =
    [
        TimeSpan.FromMilliseconds(400),
        TimeSpan.FromMilliseconds(1200),
    ];

    private static readonly TimeSpan DefaultRefreshRetryBudget = TimeSpan.FromSeconds(10);

    private static readonly ConditionalWeakTable<YunleAuthClient, AuthSessionTracker> SessionTrackers = new();

    private sealed class AuthSessionTracker
    {
        private long _generation;
        private readonly object _reasonLock = new();
        private readonly object _opsLock = new();
        private readonly HashSet<Task> _activeTokenTasks = [];
        private bool _isShuttingDown;
        private (string Subject, AuthReauthReason Reason)? _lastReauthReason;

        public IReadOnlyList<TimeSpan> RefreshRetryDelays { get; set; } = DefaultRefreshRetryDelays;
        public TimeSpan RefreshRetryBudget { get; set; } = DefaultRefreshRetryBudget;
        public Func<long> NowMs { get; set; } = static () => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        public Func<TimeSpan, Task> DelayAsync { get; set; } = static d => Task.Delay(d);

        public event EventHandler<(string Subject, AuthReauthReason Reason)>? ReauthReasonClassified;

        public AuthSessionTracker(YunleAuthClient client)
        {
            client.SnapshotChanged += (_, snapshot) =>
            {
                Interlocked.Increment(ref _generation);
                if (snapshot.Status != AuthSessionStatus.ReauthRequired)
                {
                    lock (_reasonLock)
                        _lastReauthReason = null;
                }
            };
        }

        public long Generation => Interlocked.Read(ref _generation);

        public bool HasInFlightTokenAcquisition
        {
            get
            {
                lock (_opsLock)
                    return _activeTokenTasks.Count > 0;
            }
        }

        public bool IsShuttingDown
        {
            get
            {
                lock (_opsLock)
                    return _isShuttingDown;
            }
        }

        public bool TryRegisterTokenAcquisition(Func<Task<string>> factory, out Task<string>? trackedTask)
        {
            lock (_opsLock)
            {
                if (_isShuttingDown)
                {
                    trackedTask = null;
                    return false;
                }

                Task<string> task = factory();
                _activeTokenTasks.Add(task);
                _ = task.ContinueWith(
                    completed =>
                    {
                        _ = completed.Exception;
                        lock (_opsLock)
                        {
                            _activeTokenTasks.Remove(completed);
                        }
                    },
                    CancellationToken.None,
                    TaskContinuationOptions.ExecuteSynchronously,
                    TaskScheduler.Default);
                trackedTask = task;
                return true;
            }
        }

        public Task[] BeginShutdown()
        {
            lock (_opsLock)
            {
                _isShuttingDown = true;
                return _activeTokenTasks.ToArray();
            }
        }

        public void SetReauthReason(string subject, AuthReauthReason reason)
        {
            lock (_reasonLock)
                _lastReauthReason = (subject, reason);
            ReauthReasonClassified?.Invoke(this, (subject, reason));
        }

        public AuthReauthReason? GetReauthReason(string? subject)
        {
            if (string.IsNullOrWhiteSpace(subject))
                return null;
            lock (_reasonLock)
            {
                return _lastReauthReason is { } entry
                    && string.Equals(entry.Subject, subject, StringComparison.Ordinal)
                    ? entry.Reason
                    : null;
            }
        }
    }

    private sealed record PersistedReauthReasonEntry(string DeploymentKey, string Subject, string Reason);

    private readonly string? _reauthReasonStorePath;
    private readonly AuthSessionTracker _tracker;

    public event EventHandler<(string Subject, AuthReauthReason Reason)>? ReauthReasonClassified;

    public AuthReauthReason? GetClassifiedReauthReason(string? subject)
    {
        var live = _tracker.GetReauthReason(subject);
        if (live.HasValue)
            return live;
        if (string.IsNullOrWhiteSpace(subject) || string.IsNullOrWhiteSpace(_reauthReasonStorePath))
            return null;
        return LoadPersistedReauthReason(_reauthReasonStorePath, Deployment.DeploymentKey, subject);
    }

    private void PersistReauthReason(string subject, AuthReauthReason? reason)
    {
        if (string.IsNullOrWhiteSpace(_reauthReasonStorePath))
            return;
        try
        {
            if (!reason.HasValue)
            {
                var entries = LoadAllPersistedReauthReasons(_reauthReasonStorePath);
                entries.RemoveAll(e => string.Equals(e.DeploymentKey, Deployment.DeploymentKey, StringComparison.Ordinal));
                SaveAllPersistedReauthReasons(_reauthReasonStorePath, entries);
                return;
            }
            var updated = LoadAllPersistedReauthReasons(_reauthReasonStorePath);
            updated.RemoveAll(e => string.Equals(e.DeploymentKey, Deployment.DeploymentKey, StringComparison.Ordinal));
            updated.Add(new PersistedReauthReasonEntry(Deployment.DeploymentKey, subject, reason.Value.ToString()));
            SaveAllPersistedReauthReasons(_reauthReasonStorePath, updated);
        }
        catch
        {
            // Best-effort metadata persistence must never disrupt auth state transitions.
        }
    }

    private static List<PersistedReauthReasonEntry> LoadAllPersistedReauthReasons(string path)
    {
        try
        {
            if (!File.Exists(path))
                return [];
            var json = File.ReadAllText(path);
            return JsonSerializer.Deserialize<List<PersistedReauthReasonEntry>>(json) ?? [];
        }
        catch
        {
            return [];
        }
    }

    private static void SaveAllPersistedReauthReasons(string path, List<PersistedReauthReasonEntry> entries)
    {
        var dir = Path.GetDirectoryName(path);
        if (!string.IsNullOrEmpty(dir))
            Directory.CreateDirectory(dir);
        if (entries.Count == 0)
        {
            if (File.Exists(path))
                File.Delete(path);
            return;
        }
        var json = JsonSerializer.Serialize(entries);
        File.WriteAllText(path, json);
    }

    private static AuthReauthReason? LoadPersistedReauthReason(string path, string deploymentKey, string subject)
    {
        var match = LoadAllPersistedReauthReasons(path).FirstOrDefault(e =>
            string.Equals(e.DeploymentKey, deploymentKey, StringComparison.Ordinal)
            && string.Equals(e.Subject, subject, StringComparison.Ordinal));
        return match is not null && Enum.TryParse<AuthReauthReason>(match.Reason, ignoreCase: false, out var parsed)
            ? parsed
            : null;
    }

    private readonly HttpClient _httpClient;
    private readonly bool _ownsHttpClient;
    private readonly ResilientAuthSessionStorage? _resilientStorage;
    private int _disposed;

    public TodoDeploymentConfig Deployment { get; }
    public YunleAuthClient AuthClient { get; }
    public bool HasInFlightTokenAcquisition => _tracker.HasInFlightTokenAcquisition;
    public bool HasPendingCredentialWrite => _resilientStorage?.HasPendingWrite == true;
    public event EventHandler<AuthSnapshot>? AccountSessionChanged;

    private void InvalidateAccountReads(object? sender, AuthSnapshot snapshot)
    {
        if (snapshot.Status != AuthSessionStatus.ReauthRequired)
            PersistReauthReason(snapshot.Subject ?? string.Empty, null);
        AccountSessionChanged?.Invoke(this, snapshot);
    }

    private void OnTrackerReauthReasonClassified(object? sender, (string Subject, AuthReauthReason Reason) args)
    {
        PersistReauthReason(args.Subject, args.Reason);
        ReauthReasonClassified?.Invoke(this, args);
    }

    public TodoAuthCoordinator(
        TodoDeploymentConfig deployment,
        IAuthSessionStorage? storage = null,
        HttpClient? httpClient = null,
        Func<long>? nowMs = null,
        string? reauthReasonStorePath = null,
        IReadOnlyList<TimeSpan>? refreshRetryDelays = null,
        TimeSpan? refreshRetryBudget = null,
        Func<TimeSpan, Task>? refreshRetryDelayAsync = null)
    {
        Deployment = deployment;
        _ownsHttpClient = httpClient is null;
        _httpClient = httpClient ?? new HttpClient { Timeout = TimeSpan.FromSeconds(20) };
        _reauthReasonStorePath = reauthReasonStorePath;
        if (storage is not null)
        {
            _resilientStorage = storage as ResilientAuthSessionStorage ?? new ResilientAuthSessionStorage(storage);
        }
        AuthClient = new YunleAuthClient(
            deployment.ToYunleAuthConfig(),
            _resilientStorage,
            _httpClient,
            subjectValidator: (accessToken, userInfoSubject, ct) =>
                ProbeAuthoritativeSubjectAsync(_httpClient, deployment, accessToken, userInfoSubject, ct),
            nowMs: nowMs);
        AuthClient.SnapshotChanged += InvalidateAccountReads;
        _tracker = SessionTrackers.GetValue(AuthClient, static c => new AuthSessionTracker(c));
        if (refreshRetryDelays is not null)
            _tracker.RefreshRetryDelays = refreshRetryDelays;
        if (refreshRetryBudget.HasValue)
            _tracker.RefreshRetryBudget = refreshRetryBudget.Value;
        if (nowMs is not null)
            _tracker.NowMs = nowMs;
        if (refreshRetryDelayAsync is not null)
            _tracker.DelayAsync = refreshRetryDelayAsync;
        _tracker.ReauthReasonClassified += OnTrackerReauthReasonClassified;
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
        cancellationToken.ThrowIfCancellationRequested();
        var tracker = SessionTrackers.GetValue(authClient, static c => new AuthSessionTracker(c));
        var genBefore = tracker.Generation;
        var snapBefore = authClient.CurrentSnapshot;
        if (snapBefore.Status != AuthSessionStatus.Authenticated
            || !string.Equals(snapBefore.Subject, expectedSubject, StringComparison.Ordinal))
        {
            throw new SessionSwitchedException("当前会话账号已切换或未登录，已中止请求。");
        }

        // Detach underlying token refresh from caller cancellation so an aborted caller cannot drop a rotated refresh token.
        if (!tracker.TryRegisterTokenAcquisition(
            () => RunDetachedAcquisitionAsync(authClient, tracker, genBefore, expectedSubject, forceRefresh),
            out var trackedTask)
            || trackedTask is null)
        {
            throw new OperationCanceledException("认证服务正在关闭，已中止新的令牌获取。");
        }

        var accessToken = await trackedTask.WaitAsync(cancellationToken).ConfigureAwait(false);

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

    private static async Task<string> RunDetachedAcquisitionAsync(
        YunleAuthClient authClient,
        AuthSessionTracker tracker,
        long genBefore,
        string expectedSubject,
        bool forceRefresh)
    {
        var delays = tracker.RefreshRetryDelays;
        var budgetMs = Math.Max(0L, (long)tracker.RefreshRetryBudget.TotalMilliseconds);
        var startedAtMs = tracker.NowMs();
        var attempt = 0;

        while (true)
        {
            try
            {
                return await authClient.GetValidAccessTokenAsync(forceRefresh, CancellationToken.None).ConfigureAwait(false);
            }
            catch (YunleAuthException ex) when (ex.Code == YunleAuthErrorCode.NetworkError)
            {
                if (!await TryWaitForRefreshRetryAsync(tracker, genBefore, expectedSubject, delays, budgetMs, startedAtMs, attempt).ConfigureAwait(false))
                    throw;
                attempt++;
            }
            catch (OperationCanceledException)
            {
                // Because CancellationToken.None is passed to GetValidAccessTokenAsync, this indicates HttpClient.Timeout.
                if (!await TryWaitForRefreshRetryAsync(tracker, genBefore, expectedSubject, delays, budgetMs, startedAtMs, attempt).ConfigureAwait(false))
                    throw;
                attempt++;
            }
            catch (YunleAuthException ex) when (TodoAuthErrorMessages.IsTerminalRefreshFailure(ex))
            {
                // Transitioning to ReauthRequired increments tracker.Generation, so validate by subject/status instead.
                var snap = authClient.CurrentSnapshot;
                var stillSameOrEndedForSubject =
                    (snap.Status == AuthSessionStatus.ReauthRequired
                        && (string.IsNullOrEmpty(snap.Subject) || string.Equals(snap.Subject, expectedSubject, StringComparison.Ordinal)))
                    || (snap.Status == AuthSessionStatus.Authenticated
                        && string.Equals(snap.Subject, expectedSubject, StringComparison.Ordinal));
                if (stillSameOrEndedForSubject)
                {
                    tracker.SetReauthReason(expectedSubject, TodoAuthErrorMessages.ClassifyRefreshFailure(ex));
                }
                throw;
            }
        }

        async Task<bool> TryWaitForRefreshRetryAsync(
            AuthSessionTracker sessionTracker,
            long expectedGeneration,
            string subject,
            IReadOnlyList<TimeSpan> retryDelays,
            long maxBudgetMs,
            long startMs,
            int currentAttempt)
        {
            if (currentAttempt >= retryDelays.Count)
                return false;
            var currentSnap = authClient.CurrentSnapshot;
            if (sessionTracker.Generation != expectedGeneration
                || currentSnap.Status != AuthSessionStatus.Authenticated
                || !string.Equals(currentSnap.Subject, subject, StringComparison.Ordinal))
            {
                return false;
            }
            var delay = retryDelays[currentAttempt];
            var delayMs = Math.Max(0L, (long)delay.TotalMilliseconds);
            var elapsedMs = Math.Max(0L, sessionTracker.NowMs() - startMs);
            if (elapsedMs > maxBudgetMs || delayMs > maxBudgetMs - elapsedMs)
                return false;
            if (delay > TimeSpan.Zero)
                await sessionTracker.DelayAsync(delay).ConfigureAwait(false);
            var afterDelaySnap = authClient.CurrentSnapshot;
            return sessionTracker.Generation == expectedGeneration
                && afterDelaySnap.Status == AuthSessionStatus.Authenticated
                && string.Equals(afterDelaySnap.Subject, subject, StringComparison.Ordinal);
        }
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
            var token = await AcquireAccessTokenForSubjectAsync(AuthClient, subject, refresh, cancellationToken);
            lifetime.Token.ThrowIfCancellationRequested();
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

    public Task[] BeginShutdown() => _tracker.BeginShutdown();

    public async Task<bool> DrainShutdownAsync(TimeSpan timeout)
    {
        var captured = _tracker.BeginShutdown();
        var deadline = DateTimeOffset.UtcNow + (timeout < TimeSpan.Zero ? TimeSpan.Zero : timeout);
        var drained = true;
        if (captured.Length > 0)
        {
            var remaining = deadline - DateTimeOffset.UtcNow;
            if (remaining < TimeSpan.Zero)
                remaining = TimeSpan.Zero;
            var allTasks = Task.WhenAll(captured);
            var completed = await Task.WhenAny(allTasks, Task.Delay(remaining)).ConfigureAwait(false);
            drained = ReferenceEquals(completed, allTasks);
        }

        if (_resilientStorage is { HasPendingWrite: true })
        {
            var remaining = deadline - DateTimeOffset.UtcNow;
            if (remaining <= TimeSpan.Zero)
                return false;
            using var cts = new CancellationTokenSource(remaining);
            // Run off the caller thread and bound independently because synchronous DPAPI/file I/O may not observe cts.
            var flushTask = Task.Run(() => _resilientStorage.TryFlushPendingWriteAsync(cts.Token));
            var completed = await Task.WhenAny(flushTask, Task.Delay(remaining)).ConfigureAwait(false);
            if (!ReferenceEquals(completed, flushTask))
                return false;
            var flushed = await flushTask.ConfigureAwait(false);
            return drained && flushed;
        }

        return drained;
    }

    public async Task RetireAndDisposeAsync(TimeSpan? drainTimeout = null)
    {
        var captured = _tracker.BeginShutdown();
        if (drainTimeout.HasValue)
        {
            await DrainShutdownAsync(drainTimeout.Value).ConfigureAwait(false);
            _ = ScheduleDeferredDisposeAsync(captured);
            return;
        }

        await ScheduleDeferredDisposeAsync(captured).ConfigureAwait(false);
    }

    private async Task ScheduleDeferredDisposeAsync(Task[] captured)
    {
        try
        {
            if (captured.Length > 0)
            {
                try
                {
                    await Task.WhenAll(captured).ConfigureAwait(false);
                }
                catch
                {
                    // Faults are already observed; continue retirement.
                }
            }

            if (_resilientStorage is { HasPendingWrite: true })
            {
                await _resilientStorage.TryFlushPendingWriteAsync(CancellationToken.None).ConfigureAwait(false);
            }
        }
        catch
        {
            // Best-effort flush before releasing locks.
        }
        finally
        {
            FinalizeDispose();
        }
    }

    private void FinalizeDispose()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0)
            return;
        AuthClient.Dispose();
        if (_ownsHttpClient)
            _httpClient.Dispose();
    }

    public void Dispose()
    {
        AuthClient.SnapshotChanged -= InvalidateAccountReads;
        _tracker.ReauthReasonClassified -= OnTrackerReauthReasonClassified;
        // Do not wipe persisted reauth-reason metadata during shutdown/restart disposal.
        AccountSessionChanged?.Invoke(this, AuthSnapshot.Guest);
        var captured = _tracker.BeginShutdown();
        if (captured.Length == 0 && !HasPendingCredentialWrite)
        {
            FinalizeDispose();
            return;
        }
        _ = ScheduleDeferredDisposeAsync(captured);
    }
}
