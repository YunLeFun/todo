using System.Net;
using System.Text;
using System.Text.Json;
using Xunit;
using Yunle.Auth;
using YunTodo.Core.Auth;
using YunTodo.Core.Config;
using YunTodo.Core.Models;
using YunTodo.Core.SharedLists;
using YunTodo.Core.Sync;

namespace YunTodo.Core.Tests;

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
        var snapshotRequests = 0;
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
                if (++snapshotRequests == 1)
                    return new HttpResponseMessage(HttpStatusCode.BadGateway);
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
        Assert.Equal(3, snapshotRequests);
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

    [Fact]
    public async Task EvaluatesAllowCollaboratorDeleteDefaultsCanDeleteMatrixAndUpdatePatch()
    {
        const string legacySummaryJson = """
            {"id":"l1","title":"旧清单","role":"editor","listRevision":"1","memberCount":2,"createdAt":"2026-12-14T00:00:00Z","updatedAt":"2026-12-14T00:00:00Z"}
            """;
        var legacySummary = JsonSerializer.Deserialize<SharedListSummary>(legacySummaryJson, TodoJson.CamelCaseOptions)!;
        Assert.False(legacySummary.AllowCollaboratorDelete);

        const string enabledHeaderJson = """
            {"id":"l2","title":"新清单","ownerUid":"u-owner","role":"editor","listRevision":"2","membershipInstanceId":"m-1","allowCollaboratorDelete":true}
            """;
        var enabledHeader = JsonSerializer.Deserialize<SharedListHeader>(enabledHeaderJson, TodoJson.CamelCaseOptions)!;
        Assert.True(enabledHeader.AllowCollaboratorDelete);

        var ownerDoneTask = new SharedTaskRecord
        {
            Id = "t-owner",
            Version = 1,
            Value = new SharedTaskValue { Title = "Owner Done", Status = TodoStatus.Completed },
            CreatedByUid = "u-owner",
            UpdatedByUid = "u-owner",
        };
        var restrictedHeader = enabledHeader with { AllowCollaboratorDelete = false };
        Assert.False(restrictedHeader.CanDeleteTask(ownerDoneTask, "u-editor"));
        Assert.True(restrictedHeader.CanDeleteTask(ownerDoneTask, "u-owner"));
        Assert.True(enabledHeader.CanDeleteTask(ownerDoneTask, "u-editor"));

        string? capturedPatchBody = null;
        var handler = new StubHttpMessageHandler(req =>
        {
            var path = req.RequestUri!.AbsolutePath;
            if (path.EndsWith("/oauth2/token", StringComparison.Ordinal))
            {
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent("""{"access_token":"at-1","refresh_token":"rt-1","expires_in":300}""", Encoding.UTF8, "application/json"),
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
            if (path == "/v1/shared-lists/list-1" && req.Method == HttpMethod.Patch)
            {
                capturedPatchBody = req.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
                var res = new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(
                        """{"list":{"id":"list-1","title":"协作清单","role":"owner","listRevision":"2","allowCollaboratorDelete":true,"memberCount":2,"createdAt":"2026-12-14T00:00:00Z","updatedAt":"2026-12-14T01:00:00Z"}}""",
                        Encoding.UTF8,
                        "application/json"),
                };
                res.Headers.Add(TodoAuthCoordinator.SubjectHeaderName, "uid-shared-1");
                return res;
            }
            throw new InvalidOperationException($"Unexpected URI: {req.RequestUri}");
        });

        using var coordinator = await CreateSignedInCoordinatorAsync(handler);
        var client = new HttpSharedListApiClient(TodoDeploymentConfig.Official, coordinator.AuthClient, new HttpClient(handler));
        var updated = await client.UpdateSharedListAsync("list-1", title: null, allowCollaboratorDelete: true, "uid-shared-1");
        Assert.True(updated.AllowCollaboratorDelete);
        Assert.NotNull(capturedPatchBody);
        Assert.Contains("\"allowCollaboratorDelete\":true", capturedPatchBody);
        Assert.DoesNotContain("\"title\"", capturedPatchBody);
    }

    [Fact]
    public async Task SyncsAndDeserializesMemberAvatarsAcrossSharedEndpoints()
    {
        var capturedBodies = new List<string>();
        var handler = new StubHttpMessageHandler(req =>
        {
            var path = req.RequestUri!.AbsolutePath;
            if (path.EndsWith("/oauth2/token", StringComparison.Ordinal))
            {
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent("""{"access_token":"at-1","refresh_token":"rt-1","expires_in":300}""", Encoding.UTF8, "application/json"),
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
            if (path == "/v1/shared-lists/me/profile" && req.Method == HttpMethod.Put)
            {
                var bodyText = req.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
                capturedBodies.Add(bodyText);
                var respBody = bodyText.Contains("avatarUrl", StringComparison.Ordinal) && !bodyText.Contains("\"avatarUrl\":null", StringComparison.Ordinal)
                    ? """{"displayName":"Alice","avatarUrl":"https://api.yunle.fun/v1/avatars/alice.webp"}"""
                    : """{"displayName":"Alice","avatarUrl":null}""";
                var res = new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(respBody, Encoding.UTF8, "application/json"),
                };
                res.Headers.Add(TodoAuthCoordinator.SubjectHeaderName, "uid-shared-1");
                return res;
            }
            if (path == "/v1/shared-lists" && req.Method == HttpMethod.Get)
            {
                var res = new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(
                        """{"lists":[{"id":"l1","title":"头像清单","role":"owner","listRevision":"1","memberCount":1,"membersPreview":[{"uid":"uid-shared-1","displayName":"Alice","avatarUrl":"https://api.yunle.fun/v1/avatars/alice.webp","role":"owner"}],"createdAt":"2026-12-14T00:00:00Z","updatedAt":"2026-12-14T00:00:00Z"}]}""",
                        Encoding.UTF8,
                        "application/json"),
                };
                res.Headers.Add(TodoAuthCoordinator.SubjectHeaderName, "uid-shared-1");
                return res;
            }
            if (path == "/v1/shared-invites/preview" && req.Method == HttpMethod.Post)
            {
                var res = new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(
                        """{"listId":"l1","listTitle":"头像清单","ownerDisplayName":"Alice","ownerAvatarUrl":"https://api.yunle.fun/v1/avatars/alice.webp","memberCount":1,"maxMembers":20,"alreadyMember":false,"expiresAt":"2026-12-21T00:00:00Z"}""",
                        Encoding.UTF8,
                        "application/json"),
                };
                res.Headers.Add(TodoAuthCoordinator.SubjectHeaderName, "uid-shared-1");
                return res;
            }
            throw new InvalidOperationException($"Unexpected URI: {req.RequestUri}");
        });

        using var coordinator = await CreateSignedInCoordinatorAsync(handler);
        var client = new HttpSharedListApiClient(TodoDeploymentConfig.Official, coordinator.AuthClient, new HttpClient(handler));

        var preserved = await client.UpsertProfileAsync("Alice", "uid-shared-1");
        Assert.Equal("Alice", preserved.DisplayName);
        Assert.DoesNotContain("avatarUrl", capturedBodies[0]);

        var updated = await client.UpsertProfileAsync("Alice", "uid-shared-1", "https://api.yunle.fun/v1/avatars/alice.webp", updateAvatar: true);
        Assert.Equal("https://api.yunle.fun/v1/avatars/alice.webp", updated.AvatarUrl);
        Assert.Contains("\"avatarUrl\":\"https://api.yunle.fun/v1/avatars/alice.webp\"", capturedBodies[1]);

        var cleared = await client.UpsertProfileAsync("Alice", "uid-shared-1", avatarUrl: null, updateAvatar: true);
        Assert.Null(cleared.AvatarUrl);
        Assert.Contains("\"avatarUrl\":null", capturedBodies[2]);

        var lists = await client.ListSharedListsAsync("uid-shared-1");
        Assert.Single(lists);
        Assert.Single(lists[0].MembersPreview);
        Assert.Equal("https://api.yunle.fun/v1/avatars/alice.webp", lists[0].MembersPreview[0].AvatarUrl);

        var preview = await client.PreviewInviteAsync("AbCdEfGhIjKlMnOpQrStUv", "uid-shared-1");
        Assert.Equal("https://api.yunle.fun/v1/avatars/alice.webp", preview.OwnerAvatarUrl);
    }

    [Fact]
    public async Task UpdatesSharedListGroupTagsAndRenamesTagsAtomically()
    {
        var summaryWithGroupTags = JsonSerializer.Deserialize<SharedListSummary>(
            """{"id":"l1","title":"团队项目","role":"member","listRevision":"1","groupTags":["前端","#后端","前端"],"memberCount":2,"createdAt":"2026-12-14T00:00:00Z","updatedAt":"2026-12-14T00:00:00Z"}""",
            TodoJson.CamelCaseOptions);
        Assert.NotNull(summaryWithGroupTags);
        Assert.Equal(["前端", "后端"], summaryWithGroupTags!.GroupTags);

        string? capturedPatchBody = null;
        string? capturedRenameBody = null;

        var handler = new StubHttpMessageHandler(req =>
        {
            var path = req.RequestUri!.AbsolutePath;
            if (path.EndsWith("/oauth2/token", StringComparison.Ordinal))
            {
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent("""{"access_token":"at-1","refresh_token":"rt-1","expires_in":300}""", Encoding.UTF8, "application/json"),
                };
            }
            if (path.EndsWith("/oauth2/userinfo", StringComparison.Ordinal))
            {
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent("""{"sub":"uid-shared-editor","name":"Editor"}""", Encoding.UTF8, "application/json"),
                };
            }
            if (path.EndsWith("/v1/todos/sync", StringComparison.Ordinal))
            {
                var probeRes = new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent("""{"records":[],"cursor":"0","hasMore":false}""", Encoding.UTF8, "application/json"),
                };
                probeRes.Headers.Add(TodoAuthCoordinator.SubjectHeaderName, "uid-shared-editor");
                return probeRes;
            }
            if (path == "/v1/shared-lists/list-1" && req.Method == HttpMethod.Patch)
            {
                capturedPatchBody = req.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
                var res = new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(
                        """{"list":{"id":"list-1","title":"团队项目","role":"member","listRevision":"4","groupTags":["需求","前端"],"memberCount":2,"createdAt":"2026-12-14T00:00:00Z","updatedAt":"2026-12-14T02:00:00Z"}}""",
                        Encoding.UTF8,
                        "application/json"),
                };
                res.Headers.Add(TodoAuthCoordinator.SubjectHeaderName, "uid-shared-editor");
                return res;
            }
            if (path == "/v1/shared-lists/list-1/tags/rename" && req.Method == HttpMethod.Post)
            {
                capturedRenameBody = req.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
                var res = new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(
                        """{"list":{"id":"list-1","title":"团队项目","role":"member","listRevision":"5","groupTags":["产品需求","前端"],"memberCount":2,"createdAt":"2026-12-14T00:00:00Z","updatedAt":"2026-12-14T03:00:00Z"},"fromTag":"需求","toTag":"产品需求","updatedTaskCount":3}""",
                        Encoding.UTF8,
                        "application/json"),
                };
                res.Headers.Add(TodoAuthCoordinator.SubjectHeaderName, "uid-shared-editor");
                return res;
            }
            throw new InvalidOperationException($"Unexpected URI: {req.RequestUri}");
        });

        using var coordinator = await CreateSignedInCoordinatorAsync(handler);
        var client = new HttpSharedListApiClient(TodoDeploymentConfig.Official, coordinator.AuthClient, new HttpClient(handler));

        var patched = await client.UpdateSharedListGroupTagsAsync("list-1", ["需求", "#前端", "需求"], "uid-shared-editor");
        Assert.Equal(["需求", "前端"], patched.GroupTags);
        Assert.NotNull(capturedPatchBody);
        using (var patchDoc = JsonDocument.Parse(capturedPatchBody!))
        {
            var tagsArray = patchDoc.RootElement.GetProperty("groupTags").EnumerateArray().Select(e => e.GetString() ?? "").ToArray();
            Assert.Equal(["需求", "前端"], tagsArray);
        }

        var renamed = await client.RenameSharedListTagAsync("list-1", "需求", "产品需求", "uid-shared-editor");
        Assert.Equal("需求", renamed.FromTag);
        Assert.Equal("产品需求", renamed.ToTag);
        Assert.Equal(3, renamed.UpdatedTaskCount);
        Assert.Equal(["产品需求", "前端"], renamed.List.GroupTags);
        Assert.NotNull(capturedRenameBody);
        using (var renameDoc = JsonDocument.Parse(capturedRenameBody!))
        {
            Assert.Equal("需求", renameDoc.RootElement.GetProperty("fromTag").GetString());
            Assert.Equal("产品需求", renameDoc.RootElement.GetProperty("toTag").GetString());
        }
    }

    [Fact]
    public void CopyProjectionPreservesStatusesDueDateTimeStripsPrivateFieldsAndReportsBodyTruncation()
    {
        var tasks = new List<YunTodo.Core.Repository.TodoTaskItem>
        {
            new(
                Id: "t-1",
                Value: new TodoTaskValue
                {
                    Title = "进行中任务",
                    Status = TodoStatus.InProgress,
                    Importance = TodoImportance.High,
                    DueDateTime = new TodoDateTime { DateTime = "2026-12-25T14:30:00", TimeZone = "Asia/Shanghai" },
                    Body = new TodoBody { Content = new string('a', 20_001), ContentType = "text" },
                    Attachments = [new TodoCloudAttachment { Id = "att-1", Name = "a.png", ContentType = "image/png", Size = 100, Sha256 = "abc" }],
                    IsReminderOn = true,
                    MyDayDate = "2026-12-24",
                    LinkedResources = [new TodoLinkedResource { Id = "l1", WebUrl = "https://example.com/ok" }, new TodoLinkedResource { Id = "l2", WebUrl = "javascript:alert(1)" }],
                    ChecklistItems = [new TodoChecklistItem { Id = "dup", DisplayName = "步骤1" }, new TodoChecklistItem { Id = "dup", DisplayName = "步骤2" }],
                    Tags = ["#t1", "t1", "t2", "t3", "t4", "t5", "t6", "t7", "t8", "t9", "t10", "t11"],
                },
                Version: 1,
                UpdatedAt: "2026-12-24T00:00:00Z"),
            new(
                Id: "t-2",
                Value: new TodoTaskValue { Title = "等待他人", Status = TodoStatus.WaitingOnOthers },
                Version: 1,
                UpdatedAt: "2026-12-24T00:00:00Z"),
            new(
                Id: "t-3",
                Value: new TodoTaskValue { Title = "已推迟", Status = TodoStatus.Deferred },
                Version: 1,
                UpdatedAt: "2026-12-24T00:00:00Z"),
            new(
                Id: "t-4",
                Value: new TodoTaskValue { Title = "已完成", Status = TodoStatus.Completed },
                Version: 1,
                UpdatedAt: "2026-12-24T00:00:00Z"),
        };

        var result = SharedCopyProjection.ProjectPersonalTasks(tasks, includeCompleted: false);
        Assert.Equal(3, result.Included.Count);
        Assert.Equal(1, result.CompletedSkippedCount);
        Assert.Equal(1, result.DroppedAttachmentsCount);
        Assert.Equal(1, result.DroppedRecurrenceCount);
        Assert.Equal(1, result.DroppedMyDayCount);
        Assert.Equal(1, result.DroppedInvalidLinkCount);
        Assert.Equal(1, result.TruncatedBodyCount);
        Assert.Equal(1, result.TagsTrimmedCount);

        var projected = result.Included[0].Value;
        Assert.Equal(TodoStatus.InProgress, projected.Status);
        Assert.Equal(TodoStatus.WaitingOnOthers, result.Included[1].Value.Status);
        Assert.Equal(TodoStatus.Deferred, result.Included[2].Value.Status);
        Assert.Equal("2026-12-25T14:30:00", projected.DueDateTime?.DateTime);
        Assert.Equal("Asia/Shanghai", projected.DueDateTime?.TimeZone);
        Assert.Equal(20_000, SharedCopyProjection.CountCodePoints(projected.Body?.Content ?? ""));
        Assert.EndsWith("…", projected.Body?.Content);
        Assert.Equal(10, projected.Tags?.Count);
        Assert.Single(projected.LinkedResources!);
        Assert.Equal(2, projected.ChecklistItems!.Count);
        Assert.NotEqual(projected.ChecklistItems[0].Id, projected.ChecklistItems[1].Id);
    }

    [Fact]
    public void SharedTaskRecordSubtitleText_ShowsOnlyActiveSubStatuses()
    {
        static SharedTaskRecord Make(TodoStatus status) => new()
        {
            Id = "shared-status-1",
            Version = 1,
            Value = new SharedTaskValue { Title = "共享任务", Status = status },
        };

        Assert.Equal("", Make(TodoStatus.NotStarted).SubtitleText);
        Assert.Equal("", Make(TodoStatus.Completed).SubtitleText);
        Assert.Equal("进行中", Make(TodoStatus.InProgress).SubtitleText);
        Assert.Equal("等待他人", Make(TodoStatus.WaitingOnOthers).SubtitleText);
        Assert.Equal("已推迟", Make(TodoStatus.Deferred).SubtitleText);
    }
}
