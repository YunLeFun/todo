using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using Xunit;
using Yunle.Auth;
using YunTodo.Core.Auth;
using YunTodo.Core.Config;
using YunTodo.Core.Models;
using YunTodo.Core.Repository;
using YunTodo.Core.Storage;
using YunTodo.Core.Sync;
using YunTodo.Core.ViewModels;

namespace YunTodo.Core.Tests;

public sealed class SmartAddTests : IAsyncLifetime
{
    private readonly string _tempDir = Path.Combine(Path.GetTempPath(), $"yunle-smart-add-tests-{Guid.NewGuid():N}");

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

    [Fact]
    public async Task MixedDraftsRouteSeparatelyAndKeepExplicitTags()
    {
        await using var repo = new TodoRepository(_tempDir);
        var today = new DateOnly(2026, 12, 17);
        var vm = new TodoWorkspaceViewModel(repo, () => null, () => today);
        await vm.InitializeAsync(TodoDeploymentConfig.Official,
            new AuthSnapshot(AuthSessionStatus.Authenticated, "member-1", new AuthProfile("member-1", "会员", null, 1000)));
        var personal = new SmartAddDraft { Title = "开会 #汇报", Inherited = ["周报"] };
        var shared = new SmartAddDraft { Title = "修复闪退 #iOS", ListId = "team", Membership = "member" };
        SmartAddDraft? submitted = null;
        var result = await vm.SaveSmartAddTasksAsync([personal, shared], "member-1",
            saveShared: (draft, _) => { submitted = draft; return Task.CompletedTask; });
        Assert.Equal(2, result.SavedCount);
        var saved = Assert.Single((await repo.LoadSnapshotAsync(today)).Tasks);
        Assert.Equal("开会", saved.Title);
        Assert.Equal(["汇报", "周报"], saved.Tags);
        Assert.NotNull(submitted);
        Assert.Equal(shared.MutationId, submitted.MutationId);
        Assert.Equal(["iOS"], submitted.Inherited);
        Assert.True(SmartAddDraft.Matches(submitted.Title, "Bug"));
    }

    [Fact]
    public void SmartAddRoutingRulesAndDraftLifecycleWorkConsistently()
    {
        Assert.False(SmartAddRouting.MatchesTopic("", "工作"));
        Assert.False(SmartAddRouting.MatchesTopic("   ", "工作"));
        Assert.False(SmartAddRouting.MatchesTopic("买牛奶", "  "));
        Assert.False(SmartAddRouting.ContainsToken("build app", "UI"));
        Assert.True(SmartAddRouting.ContainsToken("优化UI界面", "UI"));
        Assert.False(SmartAddRouting.ContainsToken("curious task", "iOS"));
        Assert.True(SmartAddRouting.ContainsToken("修复iOS闪退", "iOS"));
        Assert.True(SmartAddRouting.MatchesTopic("修复iOS闪退", "Bug"));

        var lists = new List<(string Id, string Title)> { ("a", "工作"), ("b", "购物") };
        Assert.Equal("b", SmartAddRouting.SuggestList("买牛奶", lists));
        Assert.Equal("a", SmartAddRouting.SuggestList("提交季度报告", lists));
        Assert.Null(SmartAddRouting.SuggestList("买开会用的水", lists));
        Assert.Null(SmartAddRouting.SuggestList("工作", [.. lists, ("c", "工作")]));

        var longTag = new string('超', 33);
        var tags = SmartAddRouting.SuggestTags(
            title: "修复iOS闪退并优化性能 #Bug",
            candidateTags: ["iOS", "Bug", "性能", "测试", longTag],
            explicitTags: ["Bug"],
            presetTag: "客户端");
        Assert.Equal(["客户端", "iOS", "性能"], tags);

        var combined = SmartAddRouting.NormalizeCombinedTags(
            explicitTags: ["a", "b", "c", "d", "e", "f", "g", "h"],
            inheritedTags: ["A", "i", "j", "k"]);
        Assert.Equal(["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"], combined);

        var draft = new SmartAddDraft
        {
            Title = "开会",
            Date = "2026-12-18",
            Time = "09:00",
            Important = true,
            Inherited = ["工作"],
        };
        var edited = draft.WithEditedContent(title: "开周会");
        Assert.Equal(draft.Id, edited.Id);
        Assert.NotEqual(draft.MutationId, edited.MutationId);

        var unchanged = edited.WithEditedContent(title: "开周会");
        Assert.Equal(edited.MutationId, unchanged.MutationId);

        var sharedDraft = edited.WithTarget("team", "m-1");
        Assert.NotEqual(edited.Id, sharedDraft.Id);
        Assert.NotEqual(edited.MutationId, sharedDraft.MutationId);
        Assert.Empty(sharedDraft.Inherited);
        Assert.Equal("", sharedDraft.Time);
        Assert.True(SmartAddDraftValidator.IsValid(sharedDraft with { Date = "", Time = "09:00" }));

        Assert.Equal("网络异常", SmartAddRouting.FormatPartialSaveError(0, 2, "网络异常"));
        Assert.Equal(
            "已保存前 1 条待办，剩余 2 条未保存：网络异常",
            SmartAddRouting.FormatPartialSaveError(1, 2, "网络异常"));
    }

    [Fact]
    public async Task MixedSaveRetryPreservesSharedIdsAndStopsOnPartitionSwitchOrMembershipFailure()
    {
        await using var repo = new TodoRepository(_tempDir);
        var today = new DateOnly(2026, 12, 17);
        var vm = new TodoWorkspaceViewModel(repo, () => null, () => today);
        await vm.InitializeAsync(TodoDeploymentConfig.Official,
            new AuthSnapshot(AuthSessionStatus.Authenticated, "member-1", new AuthProfile("member-1", "会员", null, 1000)));

        var personal = new SmartAddDraft { Title = "写周报" };
        var shared = new SmartAddDraft { Title = "同步团队进度", ListId = "team", Membership = "m-1" };
        var attempts = new List<SmartAddDraft>();
        var failFirst = true;

        var firstResult = await vm.SaveSmartAddTasksAsync(
            [personal, shared],
            "member-1",
            saveShared: (draft, _) =>
            {
                attempts.Add(draft);
                if (failFirst)
                {
                    failFirst = false;
                    throw new InvalidOperationException("共享清单成员状态已改变，请重新选择清单");
                }
                return Task.CompletedTask;
            });

        Assert.Equal(1, firstResult.SavedCount);
        Assert.Equal("共享清单成员状态已改变，请重新选择清单", firstResult.ErrorMessage);
        Assert.Single((await repo.LoadSnapshotAsync(today)).Tasks);

        var retryResult = await vm.SaveSmartAddTasksAsync(
            [shared],
            "member-1",
            saveShared: (draft, _) =>
            {
                attempts.Add(draft);
                return Task.CompletedTask;
            });

        Assert.Equal(1, retryResult.SavedCount);
        Assert.Null(retryResult.ErrorMessage);
        Assert.Single((await repo.LoadSnapshotAsync(today)).Tasks);
        Assert.Equal(2, attempts.Count);
        Assert.Equal(attempts[0].Id, attempts[1].Id);
        Assert.Equal(attempts[0].MutationId, attempts[1].MutationId);

        // Switching account partition mid-batch aborts remaining drafts immediately.
        var third = new SmartAddDraft { Title = "草稿 A" };
        var fourth = new SmartAddDraft { Title = "草稿 B" };
        var partitionSwitched = await vm.SaveSmartAddTasksAsync(
            [third, fourth],
            "member-1",
            saveShared: null);
        Assert.Equal(2, partitionSwitched.SavedCount);

        var fifth = new SmartAddDraft { Title = "应保留草稿" };
        var sixth = new SmartAddDraft { Title = "切号后不应保存" };
        var createdWhileSwitching = 0;
        var currentSubject = "member-1";
        var abortedResult = await TodoWorkspaceViewModel.SaveSmartAddDraftsCoreAsync(
            [fifth, sixth],
            isExpectedSubject: () => currentSubject == "member-1",
            createTaskAsync: (_, _) =>
            {
                createdWhileSwitching++;
                currentSubject = "member-2";
                return Task.CompletedTask;
            },
            reloadSnapshotAsync: () => Task.CompletedTask);

        Assert.Equal(1, createdWhileSwitching);
        Assert.Equal(1, abortedResult.SavedCount);
        Assert.Equal("账号已切换，已中止保存剩余待办", abortedResult.ErrorMessage);
    }

    [Fact]
    public void DraftValidatorAndUtcReminderBuilderWorkCorrectly()
    {
        Assert.False(SmartAddDraftValidator.IsValid(new SmartAddDraft { Title = "   " }));
        Assert.False(SmartAddDraftValidator.IsValid(new SmartAddDraft { Title = new string('a', 201) }));
        Assert.False(SmartAddDraftValidator.IsValid(new SmartAddDraft { Title = "开会", Date = "2026-02-29", Time = "" }));
        Assert.True(SmartAddDraftValidator.IsValid(new SmartAddDraft { Title = "开会", Date = "2028-02-29", Time = "09:00" }));
        Assert.False(SmartAddDraftValidator.IsValid(new SmartAddDraft { Title = "开会", Date = "", Time = "09:00" }));
        Assert.False(SmartAddDraftValidator.IsValid(new SmartAddDraft { Title = "开会", Date = "2026-12-18", Time = "24:00" }));

        var fixedZone = TimeZoneInfo.CreateCustomTimeZone("TestUTC8", TimeSpan.FromHours(8), "TestUTC8", "TestUTC8");
        var reminder = SmartAddDraftValidator.TryBuildUtcReminder(
            new SmartAddDraft { Title = "开会", Date = "2026-12-18", Time = "09:00", Important = true },
            fixedZone);

        Assert.NotNull(reminder);
        Assert.Equal("UTC", reminder!.TimeZone);
        var parsedUtc = DateTimeOffset.Parse(reminder.DateTime);
        Assert.Equal(new DateTimeOffset(2026, 12, 18, 1, 0, 0, TimeSpan.Zero), parsedUtc.ToUniversalTime());

        var taskItem = new TodoTaskItem(
            Id: "t-1",
            Value: new TodoTaskValue
            {
                Title = "开会",
                Status = TodoStatus.NotStarted,
                Importance = TodoImportance.High,
                ListId = null,
                DueDateTime = TodoJson.EncodeDueDate(new DateOnly(2026, 12, 18)),
                ReminderDateTime = reminder,
                IsReminderOn = true,
            },
            Version: 0,
            UpdatedAt: "2026-12-17T00:00:00Z");

        var scheduled = TodoReminderSelection.SelectUpcoming(
            [taskItem],
            new DateTimeOffset(2026, 12, 18, 0, 0, 0, TimeSpan.Zero));
        Assert.Single(scheduled);
        Assert.Equal(new DateTimeOffset(2026, 12, 18, 1, 0, 0, TimeSpan.Zero), scheduled[0].FireAtUtc);
    }

    [Fact]
    public async Task RepositoryCreateTaskAsyncPersistsReminderWhenEnabled()
    {
        await using var repo = new TodoRepository(_tempDir);
        await repo.InitializeAsync(new TodoPartitionKey("official", "member-1"));

        var reminder = new TodoDateTime
        {
            DateTime = "2026-12-18T01:00:00.0000000+00:00",
            TimeZone = "UTC",
        };
        var taskId = await repo.CreateTaskAsync(
            title: "周会",
            listId: null,
            important: true,
            dueDate: new DateOnly(2026, 12, 18),
            addToMyDay: false,
            today: new DateOnly(2026, 12, 17),
            reminderDateTime: reminder,
            isReminderOn: true);

        var snapshot = await repo.LoadSnapshotAsync(new DateOnly(2026, 12, 17));
        var created = Assert.Single(snapshot.Tasks, t => t.Id == taskId);
        Assert.True(created.IsImportant);
        Assert.True(created.IsReminderOn);
        Assert.NotNull(created.ReminderDateTime);
        Assert.Equal("UTC", created.ReminderDateTime!.TimeZone);
        Assert.Equal(new DateOnly(2026, 12, 18), created.DueDate);
    }

    [Fact]
    public async Task ApiClientSendsExpectedPayloadValidatesSubjectAndSurfacesErrors()
    {
        string? capturedBody = null;
        var mode = "ok";
        var handler = new StubHttpMessageHandler(async request =>
        {
            var path = request.RequestUri?.PathAndQuery ?? "";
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
                    Content = new StringContent("""{"sub":"member-1","name":"会员"}""", Encoding.UTF8, "application/json"),
                };
            }
            if (path.StartsWith("/v1/todos/sync", StringComparison.Ordinal))
            {
                var syncRes = new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent("""{"records":[],"cursor":"0","hasMore":false}""", Encoding.UTF8, "application/json"),
                };
                syncRes.Headers.Add(TodoAuthCoordinator.SubjectHeaderName, "member-1");
                return syncRes;
            }
            if (path.StartsWith("/v1/todos/entitlements", StringComparison.Ordinal))
            {
                var ok = new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent("""{"tier":"member","membershipActive":true,"membershipStatus":"active"}""", Encoding.UTF8, "application/json"),
                };
                ok.Headers.Add(TodoAuthCoordinator.SubjectHeaderName, "member-1");
                return ok;
            }

            capturedBody = request.Content is null ? null : await request.Content.ReadAsStringAsync();
            if (mode == "mismatch")
            {
                var mismatch = new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent("""{"tasks":[{"title":"开会","date":"","time":"","important":false}]}""", Encoding.UTF8, "application/json"),
                };
                mismatch.Headers.Add(TodoAuthCoordinator.SubjectHeaderName, "other-user");
                return mismatch;
            }
            if (mode == "402")
            {
                return new HttpResponseMessage((HttpStatusCode)402)
                {
                    Content = new StringContent("""{"message":"当前账号 AI 点数不足，暂无法使用智能添加"}""", Encoding.UTF8, "application/json"),
                };
            }
            if (mode == "invalid_json")
            {
                var bad = new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent("""{"tasks":[{"title":"开会","date":"2026-02-29","time":""}]}""", Encoding.UTF8, "application/json"),
                };
                bad.Headers.Add(TodoAuthCoordinator.SubjectHeaderName, "member-1");
                return bad;
            }

            var smartOk = new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(
                    """{"tasks":[{"title":"开会","date":"2026-12-18","time":"09:00","important":true}]}""",
                    Encoding.UTF8,
                    "application/json"),
            };
            smartOk.Headers.Add(TodoAuthCoordinator.SubjectHeaderName, "member-1");
            return smartOk;
        });

        using var http = new HttpClient(handler);
        var storage = new InMemoryAuthSessionStorage();
        using var coordinator = new TodoAuthCoordinator(TodoDeploymentConfig.Official, storage, http);
        await coordinator.AuthClient.InitializeAsync();
        await coordinator.SignInWithBrowserAsync(
            AuthSignInMode.Standard,
            (pending, _) => Task.FromResult(new Uri($"fun.yunle.todo.windows:/oauth/callback?code=c1&state={Uri.EscapeDataString(pending.State)}&iss={Uri.EscapeDataString(TodoDeploymentConfig.OfficialAuthIssuerUrl)}")),
            CancellationToken.None);

        var client = new HttpTodoApiClient(TodoDeploymentConfig.Official, coordinator.AuthClient, http);

        var entitlements = await client.GetEntitlementsAsync(refresh: true, expectedSubject: "member-1");
        Assert.Equal("member", entitlements.Tier);
        Assert.True(entitlements.MembershipActive);

        var tasks = await client.SmartAddAsync(
            text: "明早九点开会并标为重要",
            today: "2026-12-17",
            requestId: "00000000-0000-4000-8000-000000000001",
            expectedSubject: "member-1");
        Assert.Single(tasks);
        Assert.True(tasks[0].Important);
        Assert.NotNull(capturedBody);
        using var doc = JsonDocument.Parse(capturedBody!);
        Assert.Equal("00000000-0000-4000-8000-000000000001", doc.RootElement.GetProperty("requestId").GetString());
        Assert.False(doc.RootElement.TryGetProperty("maxMicroPoints", out _));

        mode = "mismatch";
        await Assert.ThrowsAsync<SessionSwitchedException>(() => client.SmartAddAsync(
            "买菜", "2026-12-17", "00000000-0000-4000-8000-000000000002", "member-1"));

        mode = "402";
        var err402 = await Assert.ThrowsAsync<TodoApiException>(() => client.SmartAddAsync(
            "买菜", "2026-12-17", "00000000-0000-4000-8000-000000000003", "member-1"));
        Assert.Equal(402, err402.StatusCode);

        mode = "invalid_json";
        var errInvalid = await Assert.ThrowsAsync<TodoApiException>(() => client.SmartAddAsync(
            "买菜", "2026-12-17", "00000000-0000-4000-8000-000000000004", "member-1"));
        Assert.Equal(502, errInvalid.StatusCode);
    }

    [Fact]
    public void ImageModelsSerializationAndOutputValidatorWorkCorrectly()
    {
        var enabledJson = """{"tier":"member","membershipActive":true,"membershipStatus":"active","smartAddImage":{"enabled":true,"maxImageBytes":900000}}""";
        var enabledSnapshot = JsonSerializer.Deserialize<TodoEntitlementsSnapshot>(enabledJson, TodoJson.SerializerOptions);
        Assert.NotNull(enabledSnapshot?.SmartAddImage);
        Assert.True(enabledSnapshot!.SmartAddImage!.Enabled);
        Assert.Equal(900_000, enabledSnapshot.SmartAddImage.MaxImageBytes);

        var disabledJson = """{"tier":"member","membershipActive":true,"membershipStatus":"active","smartAddImage":{"enabled":false,"maxImageBytes":1048576}}""";
        var disabledSnapshot = JsonSerializer.Deserialize<TodoEntitlementsSnapshot>(disabledJson, TodoJson.SerializerOptions);
        Assert.False(disabledSnapshot!.SmartAddImage!.Enabled);

        var legacyJson = """{"tier":"member","membershipActive":true,"membershipStatus":"active"}""";
        var legacySnapshot = JsonSerializer.Deserialize<TodoEntitlementsSnapshot>(legacyJson, TodoJson.SerializerOptions);
        Assert.Null(legacySnapshot!.SmartAddImage);

        var textOnly = JsonSerializer.Serialize(new SmartAddRequest
        {
            Text = "买牛奶",
            Today = "2026-12-17",
            RequestId = "00000000-0000-4000-8000-000000000010",
        }, TodoJson.SerializerOptions);
        using (var doc = JsonDocument.Parse(textOnly))
        {
            Assert.Equal("买牛奶", doc.RootElement.GetProperty("text").GetString());
            Assert.False(doc.RootElement.TryGetProperty("image", out _));
        }

        var imageOnly = JsonSerializer.Serialize(new SmartAddRequest
        {
            Image = "data:image/jpeg;base64,/9j/4AAQ",
            Today = "2026-12-17",
            RequestId = "00000000-0000-4000-8000-000000000011",
        }, TodoJson.SerializerOptions);
        using (var doc = JsonDocument.Parse(imageOnly))
        {
            Assert.False(doc.RootElement.TryGetProperty("text", out _));
            Assert.Equal("data:image/jpeg;base64,/9j/4AAQ", doc.RootElement.GetProperty("image").GetString());
        }

        Assert.Equal(1_048_576, SmartAddImageOutputValidator.ResolveEffectiveMaxBytes(null));
        Assert.Equal(500_000, SmartAddImageOutputValidator.ResolveEffectiveMaxBytes(500_000));
        Assert.Equal(1_048_576, SmartAddImageOutputValidator.ResolveEffectiveMaxBytes(5_000_000));

        var validBytes = new byte[128];
        var validDataUrl = $"data:image/jpeg;base64,{Convert.ToBase64String(validBytes)}";
        Assert.True(SmartAddImageOutputValidator.IsValidDataUrl(validDataUrl));
        Assert.False(SmartAddImageOutputValidator.IsValidDataUrl("data:image/png;base64,iVBORw0KGgo="));
        var tooSmall = $"data:image/jpeg;base64,{Convert.ToBase64String(new byte[12])}";
        Assert.False(SmartAddImageOutputValidator.IsValidDataUrl(tooSmall));
    }

    [Fact]
    public async Task ImageSmartAddPreservesPayloadOn401RefreshAndRejects307Redirect()
    {
        var capturedBodies = new List<string>();
        var firstSmartAddCall = true;

        var handler = new StubHttpMessageHandler(async request =>
        {
            var path = request.RequestUri?.PathAndQuery ?? "";
            if (path.EndsWith("/oauth2/token", StringComparison.Ordinal))
            {
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent("""{"access_token":"at-refreshed","refresh_token":"rt-2","expires_in":300}""", Encoding.UTF8, "application/json"),
                };
            }
            if (path.EndsWith("/oauth2/userinfo", StringComparison.Ordinal))
            {
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent("""{"sub":"member-1","name":"会员"}""", Encoding.UTF8, "application/json"),
                };
            }
            if (path.StartsWith("/v1/todos/sync", StringComparison.Ordinal))
            {
                var syncRes = new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent("""{"records":[],"cursor":"0","hasMore":false}""", Encoding.UTF8, "application/json"),
                };
                syncRes.Headers.Add(TodoAuthCoordinator.SubjectHeaderName, "member-1");
                return syncRes;
            }
            capturedBodies.Add(request.Content is null ? "" : await request.Content.ReadAsStringAsync());
            if (firstSmartAddCall)
            {
                firstSmartAddCall = false;
                return new HttpResponseMessage(HttpStatusCode.Unauthorized);
            }
            var ok = new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("""{"tasks":[{"title":"整理周报","date":"2026-12-18","time":"","important":false}]}""", Encoding.UTF8, "application/json"),
            };
            ok.Headers.Add(TodoAuthCoordinator.SubjectHeaderName, "member-1");
            return ok;
        });

        using var http = new HttpClient(handler);
        var storage = new InMemoryAuthSessionStorage();
        using var coordinator = new TodoAuthCoordinator(TodoDeploymentConfig.Official, storage, http);
        await coordinator.AuthClient.InitializeAsync();
        await coordinator.SignInWithBrowserAsync(
            AuthSignInMode.Standard,
            (pending, _) => Task.FromResult(new Uri($"fun.yunle.todo.windows:/oauth/callback?code=c1&state={Uri.EscapeDataString(pending.State)}&iss={Uri.EscapeDataString(TodoDeploymentConfig.OfficialAuthIssuerUrl)}")),
            CancellationToken.None);

        var client = new HttpTodoApiClient(TodoDeploymentConfig.Official, coordinator.AuthClient, http);
        var result = await client.SmartAddAsync(
            text: "   ",
            imageDataUrl: "data:image/jpeg;base64,/9j/4AAQ",
            today: "2026-12-17",
            requestId: "00000000-0000-4000-8000-000000000055",
            expectedSubject: "member-1");

        Assert.Single(result);
        Assert.Equal(2, capturedBodies.Count);
        Assert.Equal(capturedBodies[0], capturedBodies[1]);
        using (var doc = JsonDocument.Parse(capturedBodies[1]))
        {
            Assert.False(doc.RootElement.TryGetProperty("text", out _));
            Assert.Equal("data:image/jpeg;base64,/9j/4AAQ", doc.RootElement.GetProperty("image").GetString());
        }

        // Default SocketsHttpHandler (AllowAutoRedirect = false) blocks 307 redirect cleanly and never hits secondary origin.
        using var secondListener = new TcpListener(IPAddress.Loopback, 0);
        secondListener.Start();
        var secondPort = ((IPEndPoint)secondListener.LocalEndpoint).Port;
        var secondHitCount = 0;
        var acceptSecondTask = Task.Run(async () =>
        {
            try
            {
                using var secondClient = await secondListener.AcceptTcpClientAsync();
                Interlocked.Increment(ref secondHitCount);
            }
            catch
            {
            }
        });

        using var firstListener = new TcpListener(IPAddress.Loopback, 0);
        firstListener.Start();
        var firstPort = ((IPEndPoint)firstListener.LocalEndpoint).Port;
        var acceptFirstTask = Task.Run(async () =>
        {
            using var tcp = await firstListener.AcceptTcpClientAsync();
            await using var stream = tcp.GetStream();
            var buf = new byte[4096];
            _ = await stream.ReadAsync(buf);
            var response = $"HTTP/1.1 307 Temporary Redirect\r\nLocation: http://127.0.0.1:{secondPort}/steal\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
            await stream.WriteAsync(Encoding.ASCII.GetBytes(response));
        });

        try
        {
            var localDeployment = TodoDeploymentConfig.CreateSelfHosted(
                apiOrigin: $"http://127.0.0.1:{firstPort}",
                authIssuerUrl: TodoDeploymentConfig.OfficialAuthIssuerUrl,
                allowLocalhostHttp: true);
            var defaultClient = new HttpTodoApiClient(localDeployment, coordinator.AuthClient);
            var redirectEx = await Assert.ThrowsAsync<TodoApiException>(() => defaultClient.SmartAddAsync(
                text: null,
                imageDataUrl: "data:image/jpeg;base64,/9j/4AAQ",
                today: "2026-12-17",
                requestId: "00000000-0000-4000-8000-000000000056",
                expectedSubject: "member-1"));
            Assert.Equal(307, redirectEx.StatusCode);
            Assert.Equal("redirect_not_allowed", redirectEx.Code);
            await acceptFirstTask;
            await Task.Delay(50);
            Assert.Equal(0, Volatile.Read(ref secondHitCount));
        }
        finally
        {
            firstListener.Stop();
            secondListener.Stop();
            await Task.WhenAny(acceptSecondTask, Task.Delay(200));
        }
    }

    private sealed class StubHttpMessageHandler(Func<HttpRequestMessage, Task<HttpResponseMessage>> respond) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) =>
            respond(request);
    }

    [Fact]
    public void RequestSerializationAvoidsBase64PlusExpansionAndRejectsMalformedCapability()
    {
        // Repeating 0xFB, 0xEF, 0xBE produces 100% '+' in Base64, maximizing worst-case \u002B expansion.
        var oneMib = new byte[1_048_576];
        for (var i = 0; i < oneMib.Length; i++)
        {
            oneMib[i] = (i % 3) switch
            {
                0 => 0xFB,
                1 => 0xEF,
                _ => 0xBE,
            };
        }
        var dataUrl = $"data:image/jpeg;base64,{Convert.ToBase64String(oneMib)}";
        var json = HttpTodoApiClient.SerializeSmartAddRequest(new SmartAddRequest
        {
            Text = new string('待', 2000),
            Image = dataUrl,
            Today = "2026-12-17",
            RequestId = "00000000-0000-4000-8000-000000000077",
        });

        Assert.DoesNotContain("\\u002B", json, StringComparison.Ordinal);
        Assert.DoesNotContain("\\u002b", json, StringComparison.Ordinal);
        Assert.True(Encoding.UTF8.GetByteCount(json) < 1_500_000);

        using (var doc = JsonDocument.Parse(json))
        {
            Assert.Equal(dataUrl, doc.RootElement.GetProperty("image").GetString());
        }

        Assert.Throws<JsonException>(() => JsonSerializer.Deserialize<TodoEntitlementsSnapshot>(
            """{"tier":"member","membershipActive":true,"membershipStatus":"active","smartAddImage":{"enabled":"true","maxImageBytes":900000}}""",
            TodoJson.SerializerOptions));
        Assert.Throws<JsonException>(() => JsonSerializer.Deserialize<TodoEntitlementsSnapshot>(
            """{"tier":"member","membershipActive":true,"membershipStatus":"active","smartAddImage":{"enabled":1,"maxImageBytes":900000}}""",
            TodoJson.SerializerOptions));
    }

    [Fact]
    public async Task ImageCoordinatorAndPartialSavePreventRacesAndDuplicates()
    {
        // Acquisition coordinator guards out-of-order completion, reset, and subject switches.
        var coordinator = new SmartAddImageCoordinator();
        var ticketA = coordinator.BeginAcquisition("member-1");
        Assert.True(coordinator.IsProcessing);
        var ticketB = coordinator.BeginAcquisition("member-1");
        Assert.False(coordinator.IsCurrent(ticketA, "member-1"));
        Assert.True(coordinator.IsCurrent(ticketB, "member-1"));
        Assert.True(coordinator.CompleteProcessing(ticketB, "member-1"));
        Assert.False(coordinator.CompleteProcessing(ticketA, "member-1"));
        Assert.False(coordinator.IsProcessing);

        var ticketC = coordinator.BeginAcquisition("member-1");
        coordinator.Reset();
        Assert.False(coordinator.IsProcessing);
        Assert.False(coordinator.IsCurrent(ticketC, "member-1"));

        var ticketD = coordinator.BeginAcquisition("member-1");
        Assert.False(coordinator.IsCurrent(ticketD, "member-2"));
        Assert.False(coordinator.CompleteProcessing(ticketD, "member-2"));
        Assert.False(coordinator.IsProcessing);

        // Mid-batch persistence failure returns committed count and retries only unsaved drafts without duplicates.
        await using var repo = new TodoRepository(_tempDir);
        var vm = new TodoWorkspaceViewModel(repo, () => null, () => new DateOnly(2026, 12, 17));
        var auth = new AuthSnapshot(AuthSessionStatus.Authenticated, "member-1", new AuthProfile("member-1", "会员", null, 1000));
        await vm.InitializeAsync(TodoDeploymentConfig.Official, auth);

        var remainingDrafts = new List<SmartAddDraft>
        {
            new() { Id = "d1", Title = "第一条", Date = "2026-12-18", Time = "", Important = false },
            new() { Id = "d2", Title = "第二条", Date = "2026-12-18", Time = "", Important = true },
            new() { Id = "d3", Title = "第三条", Date = "", Time = "", Important = false },
        };

        var attempts = 0;
        var partialResult = await TodoWorkspaceViewModel.SaveSmartAddDraftsCoreAsync(
            remainingDrafts,
            isExpectedSubject: () => string.Equals(repo.ActivePartition.Subject, "member-1", StringComparison.Ordinal),
            createTaskAsync: async (draft, ct) =>
            {
                attempts++;
                if (attempts == 2)
                    throw new InvalidOperationException("simulated disk write failure");
                await repo.CreateTaskAsync(
                    title: draft.Title,
                    listId: null,
                    important: draft.Important,
                    dueDate: string.IsNullOrEmpty(draft.Date) ? null : new DateOnly(2026, 12, 18),
                    addToMyDay: false,
                    today: new DateOnly(2026, 12, 17),
                    cancellationToken: ct);
            },
            reloadSnapshotAsync: () => vm.ReloadSnapshotAsync(CancellationToken.None));

        Assert.Equal(1, partialResult.SavedCount);
        Assert.False(partialResult.RefreshFailed);
        Assert.Equal("simulated disk write failure", partialResult.ErrorMessage);
        var partialSnapshot = await repo.LoadSnapshotAsync(new DateOnly(2026, 12, 17));
        Assert.Single(partialSnapshot.Tasks);

        remainingDrafts.RemoveRange(0, partialResult.SavedCount);
        var retryResult = await vm.SaveSmartAddTasksAsync(remainingDrafts, "member-1");
        Assert.Equal(2, retryResult.SavedCount);
        Assert.Null(retryResult.ErrorMessage);
        Assert.False(retryResult.RefreshFailed);

        var finalSnapshot = await repo.LoadSnapshotAsync(new DateOnly(2026, 12, 17));
        Assert.Equal(3, finalSnapshot.Tasks.Count);
        var titles = finalSnapshot.Tasks.Select(t => t.Title).ToHashSet(StringComparer.Ordinal);
        Assert.Contains("第一条", titles);
        Assert.Contains("第二条", titles);
        Assert.Contains("第三条", titles);

        // Reload failure after all writes commit must report SavedCount = 2 and RefreshFailed = true without ErrorMessage.
        var reloadFailDrafts = new List<SmartAddDraft>
        {
            new() { Id = "d4", Title = "第四条", Date = "", Time = "", Important = false },
            new() { Id = "d5", Title = "第五条", Date = "", Time = "", Important = false },
        };
        var refreshFailResult = await TodoWorkspaceViewModel.SaveSmartAddDraftsCoreAsync(
            reloadFailDrafts,
            isExpectedSubject: () => true,
            createTaskAsync: (_, _) => Task.CompletedTask,
            reloadSnapshotAsync: () => Task.FromException(new InvalidOperationException("reload failed")));

        Assert.Equal(2, refreshFailResult.SavedCount);
        Assert.True(refreshFailResult.RefreshFailed);
        Assert.Null(refreshFailResult.ErrorMessage);
    }

    [Fact]
    public async Task SaveSmartAddDoesNotReloadAnotherAccountAfterLastWrite()
    {
        var active = true;
        var reloaded = false;
        var result = await TodoWorkspaceViewModel.SaveSmartAddDraftsCoreAsync(
            [new SmartAddDraft { Title = "开会" }],
            () => active,
            (_, _) => { active = false; return Task.CompletedTask; },
            () => { reloaded = true; return Task.CompletedTask; });

        Assert.Equal(1, result.SavedCount);
        Assert.False(reloaded);
    }

    [Fact]
    public async Task SaveSmartAddDraftsCorePreservesSynchronizationContextAcrossReload()
    {
        var uiContext = new CapturingSynchronizationContext();
        var previous = SynchronizationContext.Current;
        SynchronizationContext.SetSynchronizationContext(uiContext);
        try
        {
            var reloadSawUiContext = false;
            var result = await TodoWorkspaceViewModel.SaveSmartAddDraftsCoreAsync(
                [new SmartAddDraft { Id = "sync-1", Title = "保持 UI 上下文", Date = "", Time = "", Important = false }],
                isExpectedSubject: () => true,
                createTaskAsync: (_, _) => Task.Run(async () => await Task.Delay(10).ConfigureAwait(false)),
                reloadSnapshotAsync: () =>
                {
                    reloadSawUiContext = ReferenceEquals(SynchronizationContext.Current, uiContext);
                    return Task.CompletedTask;
                });

            Assert.Equal(1, result.SavedCount);
            Assert.False(result.RefreshFailed);
            Assert.Null(result.ErrorMessage);
            Assert.True(reloadSawUiContext);
        }
        finally
        {
            SynchronizationContext.SetSynchronizationContext(previous);
        }
    }

    [Fact]
    public void ParseDirectDraftTitlesSplitsNonEmptyLinesAndEnforcesLimits()
    {
        var empty = Assert.IsType<DirectDraftParseResult.Failure>(SmartAddRouting.ParseDirectDraftTitles("  \n\t\r\n  "));
        Assert.Equal(DirectDraftParseFailureReason.Empty, empty.Reason);

        var single = Assert.IsType<DirectDraftParseResult.Success>(SmartAddRouting.ParseDirectDraftTitles("买牛奶"));
        Assert.Equal(["买牛奶"], single.Titles);

        var multi = Assert.IsType<DirectDraftParseResult.Success>(SmartAddRouting.ParseDirectDraftTitles("  买牛奶 \r\n\r\n取快递\r周报\n "));
        Assert.Equal(["买牛奶", "取快递", "周报"], multi.Titles);

        var twenty = string.Join('\n', Enumerable.Range(1, 20).Select(i => $"待办 {i}"));
        var ok20 = Assert.IsType<DirectDraftParseResult.Success>(SmartAddRouting.ParseDirectDraftTitles(twenty));
        Assert.Equal(20, ok20.Titles.Count);

        var twentyOne = string.Join('\n', Enumerable.Range(1, 21).Select(i => $"待办 {i}"));
        var tooMany = Assert.IsType<DirectDraftParseResult.Failure>(SmartAddRouting.ParseDirectDraftTitles(twentyOne));
        Assert.Equal(DirectDraftParseFailureReason.TooManyLines, tooMany.Reason);

        var exact200 = new string('字', 200);
        var ok200 = Assert.IsType<DirectDraftParseResult.Success>(SmartAddRouting.ParseDirectDraftTitles(exact200));
        Assert.Equal([exact200], ok200.Titles);

        var over200 = Assert.IsType<DirectDraftParseResult.Failure>(SmartAddRouting.ParseDirectDraftTitles(new string('字', 201)));
        Assert.Equal(DirectDraftParseFailureReason.LineTooLong, over200.Reason);
    }

    private sealed class CapturingSynchronizationContext : SynchronizationContext
    {
        public override void Post(SendOrPostCallback d, object? state) =>
            ThreadPool.QueueUserWorkItem(_ =>
            {
                var prev = Current;
                SetSynchronizationContext(this);
                try
                {
                    d(state);
                }
                finally
                {
                    SetSynchronizationContext(prev);
                }
            });
    }
}
