using System.Globalization;
using System.Net;
using System.Text;
using Xunit;
using Yunle.Auth;
using YunTodo.Core.Auth;
using YunTodo.Core.Config;
using YunTodo.Core.Models;
using YunTodo.Core.Sync;

namespace YunTodo.Core.Tests;

public sealed class TodoAuthCoordinatorTests
{
    private sealed class StubHttpMessageHandler(Func<HttpRequestMessage, HttpResponseMessage> handler) : HttpMessageHandler
    {
        public TaskCompletionSource? PendingSummary { get; set; }

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            if (PendingSummary != null && request.RequestUri!.AbsolutePath.EndsWith("/summary"))
            {
                PendingSummary.TrySetResult();
                await Task.Delay(Timeout.Infinite, cancellationToken);
            }
            return handler(request);
        }
    }

    [Theory]
    [InlineData("PHONE_VERIFICATION_REQUIRED", "绑定")]
    [InlineData("ADMISSION_INCONSISTENT", "无需更换手机号")]
    [InlineData("ACCOUNT_DISABLED", "账号状态")]
    [InlineData("unknown", "切换账号")]
    public void AdmissionFailureUsesTrustedRecoveryMessage(string code, string expected)
    {
        var error = new YunleAuthException(YunleAuthErrorCode.TokenRequestFailed, "raw", 403, code);
        Assert.Contains(expected, TodoAuthCoordinator.LoginFailureMessage(error, CultureInfo.GetCultureInfo("zh-CN")));
    }

    [Theory]
    [InlineData("session not found", "session not found")]
    [InlineData("refresh token expired", "refresh token expired")]
    [InlineData("OAuth client disabled", "OAuth client disabled")]
    [InlineData("Phone verification required", "Phone verification required")]
    public void FormatSnapshotErrorNeverLeaksRawServerText(string raw, string forbidden)
    {
        var snapshot = new AuthSnapshot(AuthSessionStatus.ReauthRequired, "uid-1", ErrorMessage: raw);
        var zh = TodoAuthErrorMessages.FormatSnapshotError(snapshot, CultureInfo.GetCultureInfo("zh-CN"));
        var en = TodoAuthErrorMessages.FormatSnapshotError(snapshot, CultureInfo.GetCultureInfo("en-US"));

        Assert.DoesNotContain(forbidden, zh, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain(forbidden, en, StringComparison.OrdinalIgnoreCase);
        Assert.False(string.IsNullOrWhiteSpace(zh));
        Assert.False(string.IsNullOrWhiteSpace(en));
    }

    [Fact]
    public void FormatSnapshotErrorDoesNotInferPhoneVerificationFromDescription()
    {
        var snapshot = new AuthSnapshot(AuthSessionStatus.ReauthRequired, "uid-1", ErrorMessage: "Phone verification required");
        var zh = TodoAuthErrorMessages.FormatSnapshotError(snapshot, CultureInfo.GetCultureInfo("zh-CN"));
        var en = TodoAuthErrorMessages.FormatSnapshotError(snapshot, CultureInfo.GetCultureInfo("en-US"));
        Assert.DoesNotContain("手机号", zh, StringComparison.Ordinal);
        Assert.DoesNotContain("phone number", en, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task BrowserLaunchFailureClearsPendingAttempt()
    {
        var storage = new InMemoryAuthSessionStorage();
        using var coordinator = new TodoAuthCoordinator(TodoDeploymentConfig.Official, storage);
        await coordinator.AuthClient.InitializeAsync();

        await Assert.ThrowsAsync<InvalidOperationException>(() => coordinator.SignInWithBrowserAsync(
            AuthSignInMode.Standard, (_, _) => throw new InvalidOperationException("No browser"),
            CancellationToken.None));

        Assert.Null(await storage.LoadPendingFlowAsync(coordinator.AuthClient.Config.StorageNamespace));
        Assert.Equal(AuthSessionStatus.Guest, coordinator.AuthClient.CurrentSnapshot.Status);
    }

    [Fact]
    public async Task CancelWinsAgainstQueuedCallbackAndRetryIgnoresOldTabs()
    {
        var storage = new InMemoryAuthSessionStorage();
        using var coordinator = new TodoAuthCoordinator(TodoDeploymentConfig.Official, storage);
        await coordinator.AuthClient.InitializeAsync();
        using var cancellation = new CancellationTokenSource();
        var issuer = TodoDeploymentConfig.OfficialAuthIssuerUrl;
        Uri Callback(string state, string result) =>
            new($"fun.yunle.todo.windows:/oauth/callback?{result}&state={state}&iss={Uri.EscapeDataString(issuer)}");

        string previousState = "";
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => coordinator.SignInWithBrowserAsync(
            AuthSignInMode.Standard, (pending, _) =>
            {
                previousState = pending.State;
                cancellation.Cancel();
                return Task.FromResult(Callback(previousState, "code=old"));
            }, cancellation.Token));
        Assert.Null(await storage.LoadPendingFlowAsync(coordinator.AuthClient.Config.StorageNamespace));

        var error = await Assert.ThrowsAsync<YunleAuthException>(() => coordinator.SignInWithBrowserAsync(
            AuthSignInMode.Standard, (pending, _) =>
            {
                Assert.NotEqual(previousState, pending.State);
                foreach (var result in new[] { "code=old", "error=access_denied" })
                {
                    Assert.False(TodoAuthCoordinator.MatchesBrowserAttempt(pending.Redirect, pending.State, Callback(previousState, result), issuer));
                    Assert.True(TodoAuthCoordinator.MatchesBrowserAttempt(pending.Redirect, pending.State, Callback(pending.State, result), issuer));
                }
                return Task.FromResult(Callback(pending.State, "error=access_denied"));
            }, CancellationToken.None));
        Assert.Equal(YunleAuthErrorCode.Canceled, error.Code);
        Assert.Null(await storage.LoadPendingFlowAsync(coordinator.AuthClient.Config.StorageNamespace));
    }

    [Fact]
    public async Task EstablishesAuthoritativeSubjectFromYunleTodoSubjectHeader()
    {
        var storage = new InMemoryAuthSessionStorage();
        var handler = new StubHttpMessageHandler(req =>
        {
            if (req.RequestUri!.AbsolutePath.EndsWith("/oauth2/token", StringComparison.Ordinal))
            {
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(
                        """{"access_token":"at-1","refresh_token":"rt-1","expires_in":300}""",
                        Encoding.UTF8,
                        "application/json"),
                };
            }
            if (req.RequestUri!.AbsolutePath.EndsWith("/oauth2/userinfo", StringComparison.Ordinal))
            {
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent("""{"sub":"userinfo-sub","name":"User"}""", Encoding.UTF8, "application/json"),
                };
            }
            if (req.RequestUri!.AbsolutePath.EndsWith("/v1/todos/sync", StringComparison.Ordinal))
            {
                var res = new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent("""{"records":[],"cursor":"0","hasMore":false}""", Encoding.UTF8, "application/json"),
                };
                res.Headers.Add(TodoAuthCoordinator.SubjectHeaderName, "Canonical-UID.01");
                return res;
            }
            if (req.RequestUri.AbsolutePath.EndsWith("/summary"))
                return new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent("""{"uid":"Canonical-UID.01","schemaVersion":1,"business":"todo","period":{"kind":"month","timeZone":"Asia/Shanghai","startAt":1,"endAt":2},"aiPoints":{"chargedMicroPoints":30,"refundedMicroPoints":10,"netChargedMicroPoints":20,"transactionCount":2}}""") };
            if (req.RequestUri.AbsolutePath.EndsWith("/transactions"))
            {
                var body = """{"uid":"Canonical-UID.01","schemaVersion":1,"business":"todo","items":[{"id":"i","type":"refund","scope":"s","taskId":null,"appId":"todo","chargedMicroPoints":-10,"availableDelta":10,"createdAt":1}],"nextCursor":"next"}""";
                if (req.RequestUri.Query.Contains("cursor=next")) body = body.Replace("\"next\"", "null");
                return new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(body) };
            }
            throw new InvalidOperationException($"Unexpected URI: {req.RequestUri}");
        });
        using var httpClient = new HttpClient(handler);

        using var coordinator = new TodoAuthCoordinator(TodoDeploymentConfig.Official, storage, httpClient);
        await coordinator.AuthClient.InitializeAsync();
        Assert.Equal("guest", coordinator.GetActivePartition().Subject);

        var snapshot = await coordinator.SignInWithBrowserAsync(AuthSignInMode.Standard,
            (pending, _) => Task.FromResult(new Uri($"fun.yunle.todo.windows:/oauth/callback?code=c1&state={Uri.EscapeDataString(pending.State)}&iss={Uri.EscapeDataString(TodoDeploymentConfig.OfficialAuthIssuerUrl)}")),
            CancellationToken.None);

        Assert.Equal(AuthSessionStatus.Authenticated, snapshot.Status);
        Assert.Equal("Canonical-UID.01", snapshot.Subject);
        Assert.Equal("Canonical-UID.01", coordinator.GetActivePartition().Subject);
        const string uid = "Canonical-UID.01";
        Assert.Equal(20L, (await coordinator.FetchUsageSummaryAsync(uid, default)).AiPoints.NetChargedMicroPoints);
        var first = await coordinator.ListUsageTransactionsAsync(uid, null, default);
        Assert.Equal("next", first.NextCursor);
        Assert.Null((await coordinator.ListUsageTransactionsAsync(uid, first.NextCursor, default)).NextCursor);
        handler.PendingSummary = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var pendingRead = coordinator.FetchUsageSummaryAsync(uid, default);
        await handler.PendingSummary.Task.WaitAsync(TimeSpan.FromSeconds(5));
        var invalidated = false;
        coordinator.AccountSessionChanged += (_, _) => invalidated = true;
        await coordinator.SignInWithBrowserAsync(AuthSignInMode.SwitchAccount,
            (pending, _) => Task.FromResult(new Uri($"fun.yunle.todo.windows:/oauth/callback?code=c2&state={Uri.EscapeDataString(pending.State)}&iss={Uri.EscapeDataString(TodoDeploymentConfig.OfficialAuthIssuerUrl)}")),
            CancellationToken.None);
        Assert.True(invalidated);
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => pendingRead.WaitAsync(TimeSpan.FromSeconds(5)));
        await coordinator.AuthClient.SignOutAsync(false);
        await Assert.ThrowsAnyAsync<SessionSwitchedException>(() => coordinator.FetchUsageSummaryAsync(uid, default));
        using var custom = new TodoAuthCoordinator(TodoDeploymentConfig.CreateSelfHosted("https://private.example"), storage, httpClient);
        await Assert.ThrowsAsync<InvalidOperationException>(() => custom.ListUsageTransactionsAsync(uid, null, default));
    }

    [Fact]
    public async Task FailsClosedWhenProbeOmitsSubjectHeaderOrDeniesAccess()
    {
        var storage = new InMemoryAuthSessionStorage();
        using var httpClient = new HttpClient(new StubHttpMessageHandler(req =>
        {
            if (req.RequestUri!.AbsolutePath.EndsWith("/oauth2/token", StringComparison.Ordinal))
            {
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(
                        """{"access_token":"at-1","refresh_token":"rt-1","expires_in":300}""",
                        Encoding.UTF8,
                        "application/json"),
                };
            }
            if (req.RequestUri!.AbsolutePath.EndsWith("/oauth2/userinfo", StringComparison.Ordinal))
            {
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent("""{"sub":"userinfo-sub"}""", Encoding.UTF8, "application/json"),
                };
            }
            if (req.RequestUri!.AbsolutePath.EndsWith("/v1/todos/sync", StringComparison.Ordinal))
            {
                return new HttpResponseMessage(HttpStatusCode.Forbidden);
            }
            throw new InvalidOperationException($"Unexpected URI: {req.RequestUri}");
        }));

        using var coordinator = new TodoAuthCoordinator(TodoDeploymentConfig.Official, storage, httpClient);
        var pending = await coordinator.AuthClient.BeginSignInAsync();
        var callback = new Uri($"fun.yunle.todo.windows:/oauth/callback?code=c1&state={Uri.EscapeDataString(pending.State)}&iss={Uri.EscapeDataString(TodoDeploymentConfig.OfficialAuthIssuerUrl)}");

        var ex = await Assert.ThrowsAsync<YunleAuthException>(() => coordinator.AuthClient.CompleteCallbackAsync(callback, pending.AttemptId));
        Assert.Equal(YunleAuthErrorCode.SubjectMismatch, ex.Code);
        Assert.Equal("guest", coordinator.GetActivePartition().Subject);
    }

    [Theory]
    [InlineData("zh-CN", "PHONE_VERIFICATION_REQUIRED", "绑定")]
    [InlineData("zh-CN", "ADMISSION_INCONSISTENT", "无需更换手机号")]
    [InlineData("zh-CN", "ACCOUNT_DISABLED", "账号状态")]
    [InlineData("zh-CN", "unknown", "切换账号")]
    [InlineData("en-US", "PHONE_VERIFICATION_REQUIRED", "phone number")]
    [InlineData("en-US", "ADMISSION_INCONSISTENT", "Support")]
    [InlineData("en-US", "ACCOUNT_DISABLED", "disabled")]
    [InlineData("en-US", "unknown", "switch accounts")]
    public void LoginFailureMessageSupportsZhAndEn(string cultureName, string code, string expected)
    {
        var error = new YunleAuthException(YunleAuthErrorCode.TokenRequestFailed, "raw", 403, code);
        var message = TodoAuthCoordinator.LoginFailureMessage(error, CultureInfo.GetCultureInfo(cultureName));
        Assert.Contains(expected, message, StringComparison.OrdinalIgnoreCase);
    }

    [Theory]
    [InlineData("zh-CN", "当前登录会话已失效")]
    [InlineData("en-US", "no longer active")]
    public void WrappedSyncRunAuthErrorLocalizesSessionNotFound(string cultureName, string expected)
    {
        var culture = CultureInfo.GetCultureInfo(cultureName);
        var inner = new YunleAuthException(YunleAuthErrorCode.InvalidGrant, "session not found", 400, "invalid_grant");
        var wrapped = new SyncRunException(inner, [new SyncNotice("n1", SyncNoticeKind.Conflict, "existing")]);
        var message = TodoAuthCoordinator.UserFacingAuthErrorMessage(wrapped, culture);
        Assert.Contains(expected, message, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("session not found", message, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public void Http503InvalidGrantIsNotTerminalRefreshFailure()
    {
        var transient = new YunleAuthException(YunleAuthErrorCode.TokenRequestFailed, "session not found", 503, "invalid_grant");
        Assert.False(TodoAuthErrorMessages.IsTerminalRefreshFailure(transient));
        var transientMsgZh = TodoAuthCoordinator.UserFacingAuthErrorMessage(transient, CultureInfo.GetCultureInfo("zh-CN"));
        var transientMsgEn = TodoAuthCoordinator.UserFacingAuthErrorMessage(transient, CultureInfo.GetCultureInfo("en-US"));
        Assert.Contains("暂时不可用", transientMsgZh, StringComparison.Ordinal);
        Assert.Contains("temporarily unavailable", transientMsgEn, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("session not found", transientMsgZh, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("session not found", transientMsgEn, StringComparison.OrdinalIgnoreCase);

        var nonTerminal400 = new YunleAuthException(YunleAuthErrorCode.TokenRequestFailed, "invalid_request", 400, "invalid_request");
        Assert.False(TodoAuthErrorMessages.IsTerminalRefreshFailure(nonTerminal400));

        var terminal = new YunleAuthException(YunleAuthErrorCode.InvalidGrant, "session not found", 400, "invalid_grant");
        Assert.True(TodoAuthErrorMessages.IsTerminalRefreshFailure(terminal));
    }

    [Fact]
    public void FormatSnapshotErrorPrefersStructuredAdmissionReasonOverGenericDescription()
    {
        var snapshot = new AuthSnapshot(AuthSessionStatus.ReauthRequired, "uid-1", ErrorMessage: "Access denied by policy");
        var zh = TodoAuthErrorMessages.FormatSnapshotError(snapshot, CultureInfo.GetCultureInfo("zh-CN"), AuthReauthReason.PhoneVerificationRequired);
        var en = TodoAuthErrorMessages.FormatSnapshotError(snapshot, CultureInfo.GetCultureInfo("en-US"), AuthReauthReason.PhoneVerificationRequired);
        Assert.Contains("绑定中国大陆手机号", zh, StringComparison.Ordinal);
        Assert.Contains("phone number", en, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task CoordinatorRefreshPreservesSessionOn503InvalidGrantAndCapturesAdmissionReason()
    {
        var now = 1_700_000_000_000L;
        var storage = new InMemoryAuthSessionStorage();
        var config = TodoDeploymentConfig.Official.ToYunleAuthConfig();
        await storage.SaveSessionAsync(new PersistedAuthSession(
            config.StorageNamespace, config.IssuerUrl, config.ClientId, config.Resource,
            "sess-1", "uid-1", "rt-1", new AuthProfile("uid-1", "Tester", null, now), now));

        var status = HttpStatusCode.ServiceUnavailable;
        var body = """{"error":"invalid_grant","error_description":"session not found"}""";
        using var http = new HttpClient(new StubHttpMessageHandler(_ =>
            new HttpResponseMessage(status)
            {
                Content = new StringContent(body, Encoding.UTF8, "application/json"),
            }));
        var reasonPath = Path.Combine(Path.GetTempPath(), $"yunle-reason-{Guid.NewGuid():N}.json");
        try
        {
            using var coordinator = new TodoAuthCoordinator(TodoDeploymentConfig.Official, storage, http, () => now, reauthReasonStorePath: reasonPath);
            await coordinator.AuthClient.InitializeAsync();

            await Assert.ThrowsAsync<YunleAuthException>(() =>
                TodoAuthCoordinator.AcquireAccessTokenForSubjectAsync(coordinator.AuthClient, "uid-1", forceRefresh: true));
            Assert.Equal(AuthSessionStatus.Authenticated, coordinator.AuthClient.CurrentSnapshot.Status);

            status = HttpStatusCode.Forbidden;
            body = """{"error":"PHONE_VERIFICATION_REQUIRED","error_description":"Generic policy rejection"}""";
            await Assert.ThrowsAsync<YunleAuthException>(() =>
                TodoAuthCoordinator.AcquireAccessTokenForSubjectAsync(coordinator.AuthClient, "uid-1", forceRefresh: true));
            Assert.Equal(AuthSessionStatus.ReauthRequired, coordinator.AuthClient.CurrentSnapshot.Status);
            Assert.Equal(AuthReauthReason.PhoneVerificationRequired, coordinator.GetClassifiedReauthReason("uid-1"));

            // Restarting with a fresh coordinator restores the persisted admission reason.
            using var restarted = new TodoAuthCoordinator(TodoDeploymentConfig.Official, storage, http, () => now, reauthReasonStorePath: reasonPath);
            await restarted.AuthClient.InitializeAsync();
            Assert.Equal(AuthSessionStatus.ReauthRequired, restarted.AuthClient.CurrentSnapshot.Status);
            Assert.Equal(AuthReauthReason.PhoneVerificationRequired, restarted.GetClassifiedReauthReason("uid-1"));
        }
        finally
        {
            if (File.Exists(reasonPath))
                File.Delete(reasonPath);
        }
    }

    private sealed class GatedHttpMessageHandler(
        Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> handler) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) =>
            handler(request, cancellationToken);
    }

    private sealed class FlakyAuthSessionStorage(IAuthSessionStorage inner) : IAuthSessionStorage
    {
        public int FailRemainingWrites { get; set; }
        public int SaveAttempts { get; private set; }

        public Task<PersistedAuthSession?> LoadSessionAsync(string storageNamespace, CancellationToken cancellationToken = default) =>
            inner.LoadSessionAsync(storageNamespace, cancellationToken);

        public Task SaveSessionAsync(PersistedAuthSession session, CancellationToken cancellationToken = default)
        {
            SaveAttempts++;
            if (FailRemainingWrites > 0)
            {
                FailRemainingWrites--;
                throw new IOException("Transient DPAPI failure");
            }
            return inner.SaveSessionAsync(session, cancellationToken);
        }

        public Task DeleteSessionAsync(string storageNamespace, CancellationToken cancellationToken = default) =>
            inner.DeleteSessionAsync(storageNamespace, cancellationToken);

        public Task<PersistedPendingFlow?> LoadPendingFlowAsync(string storageNamespace, CancellationToken cancellationToken = default) =>
            inner.LoadPendingFlowAsync(storageNamespace, cancellationToken);

        public Task SavePendingFlowAsync(PersistedPendingFlow flow, CancellationToken cancellationToken = default) =>
            inner.SavePendingFlowAsync(flow, cancellationToken);

        public Task DeletePendingFlowAsync(string storageNamespace, CancellationToken cancellationToken = default) =>
            inner.DeletePendingFlowAsync(storageNamespace, cancellationToken);
    }

    [Fact]
    public async Task ResilientStorageRejectsFailedNewSignInAndBuffersAcceptedSessionRotation()
    {
        var inner = new InMemoryAuthSessionStorage();
        var flaky = new FlakyAuthSessionStorage(inner);
        var resilient = new ResilientAuthSessionStorage(flaky, maxRetries: 1, retryDelay: TimeSpan.Zero);
        var config = TodoDeploymentConfig.Official.ToYunleAuthConfig();

        // 1. New login / account-switch failure MUST throw and MUST NOT queue a deferred write.
        flaky.FailRemainingWrites = 5;
        var failedNewSession = new PersistedAuthSession(
            config.StorageNamespace, config.IssuerUrl, config.ClientId, config.Resource,
            "sess-new", "uid-b", "rt-b", new AuthProfile("uid-b", "B", null, 100), 100);
        await Assert.ThrowsAsync<IOException>(() => resilient.SaveSessionAsync(failedNewSession));
        Assert.False(resilient.HasPendingWrite);
        Assert.Equal(2, flaky.SaveAttempts);
        Assert.Null(await inner.LoadSessionAsync(config.StorageNamespace));

        // 2. Establish an accepted session first.
        flaky.FailRemainingWrites = 0;
        var initial = new PersistedAuthSession(
            config.StorageNamespace, config.IssuerUrl, config.ClientId, config.Resource,
            "sess-a", "uid-a", "rt-a1", new AuthProfile("uid-a", "A", null, 100), 100);
        await resilient.SaveSessionAsync(initial);
        Assert.False(resilient.HasPendingWrite);

        // 3. Rotation update for the accepted session buffers pending write AND returns cleanly
        // so YunleAuthClient advances its live _activeSession to rt-a2.
        flaky.FailRemainingWrites = 5;
        var rotated = initial with { RefreshToken = "rt-a2", UpdatedAtMs = 200 };
        await resilient.SaveSessionAsync(rotated);
        Assert.True(resilient.HasPendingWrite);

        // Once underlying storage recovers, TryFlushPendingWriteAsync persists without re-refreshing.
        flaky.FailRemainingWrites = 0;
        var flushed = await resilient.TryFlushPendingWriteAsync();
        Assert.True(flushed);
        Assert.False(resilient.HasPendingWrite);
        Assert.Equal("rt-a2", (await inner.LoadSessionAsync(config.StorageNamespace))?.RefreshToken);
    }

    [Fact]
    public async Task DetachedTokenAcquisitionPersistsAfterWaiterCancellationAndClassifiesTerminalFailure()
    {
        var now = 1_700_000_000_000L;
        var storage = new InMemoryAuthSessionStorage();
        var config = TodoDeploymentConfig.Official.ToYunleAuthConfig();
        await storage.SaveSessionAsync(new PersistedAuthSession(
            config.StorageNamespace, config.IssuerUrl, config.ClientId, config.Resource,
            "sess-1", "uid-1", "rt-1", new AuthProfile("uid-1", "Tester", null, now), now));

        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var http = new HttpClient(new GatedHttpMessageHandler(async (req, ct) =>
        {
            started.TrySetResult();
            await release.Task;
            ct.ThrowIfCancellationRequested();
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("""{"access_token":"acc-2","refresh_token":"rt-2","token_type":"Bearer","expires_in":300}""", Encoding.UTF8, "application/json"),
            };
        }));

        var coordinator = new TodoAuthCoordinator(TodoDeploymentConfig.Official, storage, http, () => now);
        await coordinator.AuthClient.InitializeAsync();

        using var callerCts = new CancellationTokenSource();
        var waiter = TodoAuthCoordinator.AcquireAccessTokenForSubjectAsync(
            coordinator.AuthClient, "uid-1", forceRefresh: true, callerCts.Token);
        await started.Task;
        callerCts.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => waiter);

        // BeginShutdown closes admission to new calls while draining the active refresh safely.
        var drainTask = coordinator.DrainShutdownAsync(TimeSpan.FromSeconds(2));
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            TodoAuthCoordinator.AcquireAccessTokenForSubjectAsync(
                coordinator.AuthClient, "uid-1", forceRefresh: true));

        release.TrySetResult();
        Assert.True(await drainTask);
        Assert.Equal("rt-2", (await storage.LoadSessionAsync(config.StorageNamespace))?.RefreshToken);
        await coordinator.RetireAndDisposeAsync(TimeSpan.FromSeconds(2));
    }

    [Fact]
    public async Task CancelledLastWaiterStillClassifiesTerminal403ReauthReason()
    {
        var now = 1_700_000_000_000L;
        var storage = new InMemoryAuthSessionStorage();
        var config = TodoDeploymentConfig.Official.ToYunleAuthConfig();
        await storage.SaveSessionAsync(new PersistedAuthSession(
            config.StorageNamespace, config.IssuerUrl, config.ClientId, config.Resource,
            "sess-1", "uid-1", "rt-1", new AuthProfile("uid-1", "Tester", null, now), now));

        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var http = new HttpClient(new GatedHttpMessageHandler(async (_, _) =>
        {
            started.TrySetResult();
            await release.Task;
            return new HttpResponseMessage(HttpStatusCode.Forbidden)
            {
                Content = new StringContent("""{"error":"PHONE_VERIFICATION_REQUIRED","error_description":"policy"}""", Encoding.UTF8, "application/json"),
            };
        }));

        using var coordinator = new TodoAuthCoordinator(TodoDeploymentConfig.Official, storage, http, () => now);
        await coordinator.AuthClient.InitializeAsync();

        using var cts = new CancellationTokenSource();
        var waiter = TodoAuthCoordinator.AcquireAccessTokenForSubjectAsync(
            coordinator.AuthClient, "uid-1", forceRefresh: true, cts.Token);
        await started.Task;
        cts.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => waiter);

        var drainTask = coordinator.DrainShutdownAsync(TimeSpan.FromSeconds(2));
        release.TrySetResult();
        await drainTask;

        Assert.Equal(AuthSessionStatus.ReauthRequired, coordinator.AuthClient.CurrentSnapshot.Status);
        Assert.Equal(AuthReauthReason.PhoneVerificationRequired, coordinator.GetClassifiedReauthReason("uid-1"));
    }

    [Fact]
    public async Task AcquireAccessTokenRetriesTransientNetworkAndTimeoutErrorsWithinBudgetAndSkipsHttpErrors()
    {
        var now = 1_700_000_000_000L;
        var config = TodoDeploymentConfig.Official.ToYunleAuthConfig();

        // 1. Retries HttpRequestException (NetworkError) with identical refresh_token.
        var storage1 = new InMemoryAuthSessionStorage();
        await storage1.SaveSessionAsync(new PersistedAuthSession(
            config.StorageNamespace, config.IssuerUrl, config.ClientId, config.Resource,
            "sess-1", "uid-1", "rt-1", new AuthProfile("uid-1", "Tester", null, now), now));
        var bodies = new List<string>();
        var attempts1 = 0;
        using var http1 = new HttpClient(new GatedHttpMessageHandler(async (req, _) =>
        {
            bodies.Add(req.Content is null ? string.Empty : await req.Content.ReadAsStringAsync());
            attempts1++;
            if (attempts1 == 1)
                throw new HttpRequestException("connection reset");
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("""{"access_token":"acc-2","refresh_token":"rt-2","token_type":"Bearer","expires_in":300}""", Encoding.UTF8, "application/json"),
            };
        }));
        using var coord1 = new TodoAuthCoordinator(
            TodoDeploymentConfig.Official, storage1, http1, () => now,
            refreshRetryDelays: [TimeSpan.FromMilliseconds(400), TimeSpan.FromMilliseconds(1200)],
            refreshRetryBudget: TimeSpan.FromSeconds(22),
            refreshRetryDelayAsync: _ => Task.CompletedTask);
        await coord1.AuthClient.InitializeAsync();
        var token1 = await TodoAuthCoordinator.AcquireAccessTokenForSubjectAsync(coord1.AuthClient, "uid-1", forceRefresh: true);
        Assert.Equal("acc-2", token1);
        Assert.Equal(2, attempts1);
        Assert.Equal(bodies[0], bodies[1]);
        Assert.Contains("refresh_token=rt-1", bodies[0], StringComparison.Ordinal);
        Assert.Equal("rt-2", (await storage1.LoadSessionAsync(config.StorageNamespace))?.RefreshToken);

        // 2. Retries TaskCanceledException (HttpClient.Timeout).
        var storage2 = new InMemoryAuthSessionStorage();
        await storage2.SaveSessionAsync(new PersistedAuthSession(
            config.StorageNamespace, config.IssuerUrl, config.ClientId, config.Resource,
            "sess-2", "uid-2", "rt-t1", new AuthProfile("uid-2", "Tester", null, now), now));
        var attempts2 = 0;
        using var http2 = new HttpClient(new GatedHttpMessageHandler((_, _) =>
        {
            attempts2++;
            if (attempts2 == 1)
                throw new TaskCanceledException("timeout");
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("""{"access_token":"acc-t2","refresh_token":"rt-t2","token_type":"Bearer","expires_in":300}""", Encoding.UTF8, "application/json"),
            });
        }));
        using var coord2 = new TodoAuthCoordinator(
            TodoDeploymentConfig.Official, storage2, http2, () => now,
            refreshRetryDelayAsync: _ => Task.CompletedTask);
        await coord2.AuthClient.InitializeAsync();
        var token2 = await TodoAuthCoordinator.AcquireAccessTokenForSubjectAsync(coord2.AuthClient, "uid-2", forceRefresh: true);
        Assert.Equal("acc-t2", token2);
        Assert.Equal(2, attempts2);

        // 3. Does NOT retry HTTP 400 invalid_grant or HTTP 503.
        var storage3 = new InMemoryAuthSessionStorage();
        await storage3.SaveSessionAsync(new PersistedAuthSession(
            config.StorageNamespace, config.IssuerUrl, config.ClientId, config.Resource,
            "sess-3", "uid-3", "rt-3", new AuthProfile("uid-3", "Tester", null, now), now));
        var attempts400 = 0;
        using var http400 = new HttpClient(new GatedHttpMessageHandler((_, _) =>
        {
            attempts400++;
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.BadRequest)
            {
                Content = new StringContent("""{"error":"invalid_grant","error_description":"expired"}""", Encoding.UTF8, "application/json"),
            });
        }));
        using var coord400 = new TodoAuthCoordinator(
            TodoDeploymentConfig.Official, storage3, http400, () => now,
            refreshRetryDelayAsync: _ => Task.CompletedTask);
        await coord400.AuthClient.InitializeAsync();
        await Assert.ThrowsAsync<YunleAuthException>(() =>
            TodoAuthCoordinator.AcquireAccessTokenForSubjectAsync(coord400.AuthClient, "uid-3", forceRefresh: true));
        Assert.Equal(1, attempts400);

        var storage4 = new InMemoryAuthSessionStorage();
        await storage4.SaveSessionAsync(new PersistedAuthSession(
            config.StorageNamespace, config.IssuerUrl, config.ClientId, config.Resource,
            "sess-4", "uid-4", "rt-4", new AuthProfile("uid-4", "Tester", null, now), now));
        var attempts503 = 0;
        using var http503 = new HttpClient(new GatedHttpMessageHandler((_, _) =>
        {
            attempts503++;
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.ServiceUnavailable)
            {
                Content = new StringContent("""{"error":"temporarily_unavailable"}""", Encoding.UTF8, "application/json"),
            });
        }));
        using var coord503 = new TodoAuthCoordinator(
            TodoDeploymentConfig.Official, storage4, http503, () => now,
            refreshRetryDelayAsync: _ => Task.CompletedTask);
        await coord503.AuthClient.InitializeAsync();
        await Assert.ThrowsAsync<YunleAuthException>(() =>
            TodoAuthCoordinator.AcquireAccessTokenForSubjectAsync(coord503.AuthClient, "uid-4", forceRefresh: true));
        Assert.Equal(1, attempts503);

        // 4. Stops retrying once elapsed time exceeds refreshRetryBudget.
        var clockMs = 1_700_000_000_000L;
        var storage5 = new InMemoryAuthSessionStorage();
        await storage5.SaveSessionAsync(new PersistedAuthSession(
            config.StorageNamespace, config.IssuerUrl, config.ClientId, config.Resource,
            "sess-5", "uid-5", "rt-5", new AuthProfile("uid-5", "Tester", null, clockMs), clockMs));
        var budgetAttempts = 0;
        using var httpBudget = new HttpClient(new GatedHttpMessageHandler((_, _) =>
        {
            budgetAttempts++;
            clockMs += 20_000L;
            throw new HttpRequestException("connection reset");
        }));
        using var coordBudget = new TodoAuthCoordinator(
            TodoDeploymentConfig.Official, storage5, httpBudget, () => clockMs,
            refreshRetryDelays: [TimeSpan.FromMilliseconds(400), TimeSpan.FromMilliseconds(1200)],
            refreshRetryBudget: TimeSpan.FromSeconds(22),
            refreshRetryDelayAsync: _ => Task.CompletedTask);
        await coordBudget.AuthClient.InitializeAsync();
        await Assert.ThrowsAsync<YunleAuthException>(() =>
            TodoAuthCoordinator.AcquireAccessTokenForSubjectAsync(coordBudget.AuthClient, "uid-5", forceRefresh: true));
        Assert.Equal(2, budgetAttempts);
    }
}
