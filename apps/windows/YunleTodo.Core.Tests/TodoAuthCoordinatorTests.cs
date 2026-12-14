using System.Net;
using System.Text;
using Xunit;
using Yunle.Auth;
using YunleTodo.Core.Auth;
using YunleTodo.Core.Config;

namespace YunleTodo.Core.Tests;

public sealed class TodoAuthCoordinatorTests
{
    private sealed class StubHttpMessageHandler(Func<HttpRequestMessage, HttpResponseMessage> handler) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) =>
            Task.FromResult(handler(request));
    }

    [Fact]
    public async Task EstablishesAuthoritativeSubjectFromYunleTodoSubjectHeader()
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
            throw new InvalidOperationException($"Unexpected URI: {req.RequestUri}");
        }));

        using var coordinator = new TodoAuthCoordinator(TodoDeploymentConfig.Official, storage, httpClient);
        await coordinator.AuthClient.InitializeAsync();
        Assert.Equal("guest", coordinator.GetActivePartition().Subject);

        var pending = await coordinator.AuthClient.BeginSignInAsync();
        var callback = new Uri($"fun.yunle.todo.windows:/oauth/callback?code=c1&state={Uri.EscapeDataString(pending.State)}&iss={Uri.EscapeDataString(TodoDeploymentConfig.OfficialAuthIssuerUrl)}");
        var snapshot = await coordinator.AuthClient.CompleteCallbackAsync(callback, pending.AttemptId);

        Assert.Equal(AuthSessionStatus.Authenticated, snapshot.Status);
        Assert.Equal("Canonical-UID.01", snapshot.Subject);
        Assert.Equal("Canonical-UID.01", coordinator.GetActivePartition().Subject);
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
