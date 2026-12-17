using System.Net;
using System.Text;
using Xunit;
using Yunle.Auth;
using YunleTodo.Core.Auth;
using YunleTodo.Core.Config;
using YunleTodo.Core.Sync;

namespace YunleTodo.Core.Tests;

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
        Assert.Contains(expected, TodoAuthCoordinator.LoginFailureMessage(error));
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
}
