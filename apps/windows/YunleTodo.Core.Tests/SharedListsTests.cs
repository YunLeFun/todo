using System.Net;
using System.Text;
using System.Text.Json;
using Xunit;
using Yunle.Auth;
using YunleTodo.Core.Auth;
using YunleTodo.Core.Config;
using YunleTodo.Core.Models;
using YunleTodo.Core.SharedLists;
using YunleTodo.Core.Sync;

namespace YunleTodo.Core.Tests;

public sealed class SharedListsTests : IAsyncLifetime
{
    private readonly string _tempDir = Path.Combine(Path.GetTempPath(), $"yunle-shared-tests-{Guid.NewGuid():N}");

    public Task InitializeAsync()
    {
        Directory.CreateDirectory(_tempDir);
        return Task.CompletedTask;
    }

    public Task DisposeAsync()
    {
        if (Directory.Exists(_tempDir))
            Directory.Delete(_tempDir, recursive: true);
        return Task.CompletedTask;
    }

    private sealed class StubHttpMessageHandler(Func<HttpRequestMessage, HttpResponseMessage> handler) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) =>
            Task.FromResult(handler(request));
    }

    private static async Task<TodoAuthCoordinator> CreateSignedInCoordinatorAsync(
        StubHttpMessageHandler handler,
        string subject = "uid-shared-1")
    {
        var storage = new InMemoryAuthSessionStorage();
        var http = new HttpClient(handler);
        var coordinator = new TodoAuthCoordinator(TodoDeploymentConfig.Official, storage, http);
        await coordinator.AuthClient.InitializeAsync();
        var pending = await coordinator.AuthClient.BeginSignInAsync();
        var callback = new Uri($"fun.yunle.todo.windows:/oauth/callback?code=c1&state={Uri.EscapeDataString(pending.State)}&iss={Uri.EscapeDataString(TodoDeploymentConfig.OfficialAuthIssuerUrl)}");
        await coordinator.AuthClient.CompleteCallbackAsync(callback, pending.AttemptId);
        return coordinator;
    }

    [Theory]
    [InlineData("abcdefghijklmnop1234", "abcdefghijklmnop1234")]
    [InlineData("#token=abcdefghijklmnop1234", "abcdefghijklmnop1234")]
    [InlineData("/join#token=abcdefghijklmnop1234", "abcdefghijklmnop1234")]
    [InlineData("https://todo.yunle.fun/join#token=AbCdEfGhIjKlMnOpQr_12", "AbCdEfGhIjKlMnOpQr_12")]
    [InlineData("fun.yunle.todo://join#foo=bar&token=Token_1234567890ABCD", "Token_1234567890ABCD")]
    [InlineData("short", null)]
    [InlineData("https://todo.yunle.fun/join?token=in_query_not_fragment", null)]
    public void ExtractsInviteTokensOnlyFromSafeFormats(string input, string? expected)
    {
        Assert.Equal(expected, SharedInviteTokenParser.ExtractToken(input));
    }

    [Fact]
    public void BuildsInviteUrlUsingFragmentOnly()
    {
        var url = SharedInviteTokenParser.BuildShareUrl("https://todo.yunle.fun/", "AbcDef1234567890");
        Assert.Equal("https://todo.yunle.fun/join#token=AbcDef1234567890", url);
    }

    [Fact]
    public async Task SharedListsStoreIsolatesCacheAndTracksEtag()
    {
        await using var storeA = new SharedListsStore("official", "uid-a", _tempDir);
        await using var storeB = new SharedListsStore("official", "uid-b", _tempDir);

        var summary = new SharedListSummary
        {
            Id = "list-1",
            Title = "家庭采买",
            Role = "owner",
            ListRevision = "rev-1",
            MemberCount = 2,
            CreatedAt = "2026-12-14T00:00:00Z",
            UpdatedAt = "2026-12-14T01:00:00Z",
        };
        await storeA.SaveListsAsync([summary]);

        var listA = await storeA.GetCachedListsAsync();
        var listB = await storeB.GetCachedListsAsync();
        Assert.Single(listA);
        Assert.Empty(listB);

        var snapshot = new SharedListSnapshot
        {
            List = new SharedListHeader
            {
                Id = "list-1",
                Title = "家庭采买",
                OwnerUid = "uid-a",
                Role = "owner",
                ListRevision = "rev-1",
                MembershipInstanceId = "mem-1",
            },
            Members = [new SharedListMember { Uid = "uid-a", DisplayName = "Alice", Role = "owner", MembershipInstanceId = "mem-1" }],
            Tasks = [],
        };
        await storeA.SaveSnapshotAsync("list-1", snapshot, "rev-1");

        var (loaded, etag) = await storeA.GetSnapshotAsync("list-1");
        Assert.NotNull(loaded);
        Assert.Equal("rev-1", etag);
        Assert.Equal("家庭采买", loaded.List.Title);

        await storeA.ClearAllAsync();
        Assert.Empty(await storeA.GetCachedListsAsync());
        Assert.Null((await storeA.GetSnapshotAsync("list-1")).Snapshot);
    }

    [Fact]
    public async Task SharedApiClientHandlesEtagNotModifiedAndConflictAndSubjectMismatch()
    {
        var tokenRefreshCount = 0;
        var seenIfNoneMatch = "";

        var handler = new StubHttpMessageHandler(req =>
        {
            var path = req.RequestUri!.AbsolutePath;
            if (path.EndsWith("/oauth2/token", StringComparison.Ordinal))
            {
                tokenRefreshCount++;
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(
                        $$"""{"access_token":"at-{{tokenRefreshCount}}","refresh_token":"rt-{{tokenRefreshCount}}","expires_in":300}""",
                        Encoding.UTF8,
                        "application/json"),
                };
            }
            if (path.EndsWith("/oauth2/userinfo", StringComparison.Ordinal))
            {
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent("""{"sub":"uid-shared-1","name":"Tester"}""", Encoding.UTF8, "application/json"),
                };
            }
            if (path.EndsWith("/v1/todos/sync", StringComparison.Ordinal))
            {
                var probeRes = new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent("""{"records":[],"cursor":"0","hasMore":false}""", Encoding.UTF8, "application/json"),
                };
                probeRes.Headers.Add(TodoAuthCoordinator.SubjectHeaderName, "uid-shared-1");
                return probeRes;
            }
            if (path == "/v1/shared-lists/list-1/snapshot")
            {
                seenIfNoneMatch = req.Headers.TryGetValues("If-None-Match", out var vals) ? vals.FirstOrDefault() ?? "" : "";
                var auth = req.Headers.Authorization?.Parameter;
                if (auth == "at-1")
                    return new HttpResponseMessage(HttpStatusCode.Unauthorized);

                var res = new HttpResponseMessage(HttpStatusCode.NotModified);
                res.Headers.ETag = new System.Net.Http.Headers.EntityTagHeaderValue("\"rev-9\"");
                res.Headers.Add(TodoAuthCoordinator.SubjectHeaderName, "uid-shared-1");
                return res;
            }
            if (path == "/v1/shared-lists/list-1/mutations")
            {
                var conflictBody = JsonSerializer.Serialize(new
                {
                    error = "version_conflict",
                    listRevision = "rev-10",
                    task = new
                    {
                        id = "task-1",
                        version = 4,
                        value = new { title = "Remote Updated", status = "notStarted" },
                        createdByUid = "uid-shared-2",
                        updatedByUid = "uid-shared-2",
                        createdAt = "2026-12-14T00:00:00Z",
                        updatedAt = "2026-12-14T02:00:00Z",
                    },
                });
                var res = new HttpResponseMessage(HttpStatusCode.Conflict)
                {
                    Content = new StringContent(conflictBody, Encoding.UTF8, "application/json"),
                };
                return res;
            }
            if (path == "/v1/shared-lists")
            {
                var wrongSub = new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent("""{"lists":[]}""", Encoding.UTF8, "application/json"),
                };
                wrongSub.Headers.Add(TodoAuthCoordinator.SubjectHeaderName, "uid-different");
                return wrongSub;
            }

            throw new InvalidOperationException($"Unexpected URI: {req.RequestUri}");
        });

        using var coordinator = await CreateSignedInCoordinatorAsync(handler);
        var client = new HttpSharedListApiClient(TodoDeploymentConfig.Official, coordinator.AuthClient, new HttpClient(handler));

        // 401 triggers single force refresh retry, then 304 NotModified honors If-None-Match.
        var fetchRes = await client.FetchSnapshotAsync("list-1", "rev-9", "uid-shared-1");
        Assert.True(fetchRes.NotModified);
        Assert.Equal("\"rev-9\"", seenIfNoneMatch);
        Assert.Equal(2, tokenRefreshCount);

        // 409 version_conflict exposes authoritative server task.
        var conflict = await Assert.ThrowsAsync<SharedApiException>(() => client.MutateTaskAsync(
            "list-1",
            "mut-1",
            "task-1",
            "mem-1",
            expectedVersion: 3,
            new SharedTaskValue { Title = "Local Edit", Status = TodoStatus.NotStarted },
            "uid-shared-1"));
        Assert.Equal("version_conflict", conflict.Code);
        Assert.NotNull(conflict.ConflictTask);
        Assert.Equal(4, conflict.ConflictTask!.Version);

        // Subject mismatch header throws SessionSwitchedException.
        await Assert.ThrowsAsync<SessionSwitchedException>(() => client.ListSharedListsAsync("uid-shared-1"));
    }
}
