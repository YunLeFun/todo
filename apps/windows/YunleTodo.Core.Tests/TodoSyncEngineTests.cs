using System.Net;
using System.Text;
using System.Text.Json;
using Microsoft.Data.Sqlite;
using Xunit;
using Yunle.Auth;
using YunleTodo.Core.Auth;
using YunleTodo.Core.Config;
using YunleTodo.Core.Models;
using YunleTodo.Core.Repository;
using YunleTodo.Core.Storage;
using YunleTodo.Core.Sync;
using YunleTodo.Core.ViewModels;

namespace YunleTodo.Core.Tests;

public sealed class TodoSyncEngineTests : IAsyncLifetime
{
    private readonly string _tempDir = Path.Combine(Path.GetTempPath(), $"yunle-sync-tests-{Guid.NewGuid():N}");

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

    private sealed class StubTodoApiClient : ITodoApiClient
    {
        public string DeploymentKey { get; set; } = "official";
        public Func<string, int, string, SyncResponse>? OnSync { get; set; }
        public Func<string, int, string, Task<SyncResponse>>? OnSyncAsync { get; set; }
        public Func<OutboxMutation, string, MutationResponse>? OnMutate { get; set; }
        public Func<OutboxMutation, string, Task<MutationResponse>>? OnMutateAsync { get; set; }
        public List<OutboxMutation> ReceivedMutations { get; } = [];

        public Task<SyncResponse> SyncPageAsync(string cursor, int limit, string expectedSubject, CancellationToken cancellationToken = default)
        {
            if (OnSyncAsync is not null)
                return OnSyncAsync(cursor, limit, expectedSubject);
            if (OnSync is null)
                return Task.FromResult(new SyncResponse { Records = [], Cursor = cursor, HasMore = false });
            return Task.FromResult(OnSync(cursor, limit, expectedSubject));
        }

        public Task<MutationResponse> ApplyMutationAsync(OutboxMutation mutation, string expectedSubject, CancellationToken cancellationToken = default)
        {
            ReceivedMutations.Add(mutation);
            if (OnMutateAsync is not null)
                return OnMutateAsync(mutation, expectedSubject);
            if (OnMutate is null)
            {
                return Task.FromResult(new MutationResponse
                {
                    Record = new SyncRecord
                    {
                        Id = mutation.RecordId,
                        Kind = mutation.Kind,
                        Version = mutation.BaseVersion + 1,
                        Value = mutation.PayloadJson is null ? null : JsonDocument.Parse(mutation.PayloadJson).RootElement.Clone(),
                        UpdatedAt = "2026-12-14T10:00:00Z",
                        DeletedAt = mutation.PayloadJson is null ? "2026-12-14T10:00:00Z" : null,
                    },
                });
            }
            return Task.FromResult(OnMutate(mutation, expectedSubject));
        }
    }

    [Fact]
    public async Task TransientFailureReplaysExactMutationIdAndPayload()
    {
        await using var store = new SqliteTodoStore(new TodoPartitionKey("official", "uid-1"), _tempDir);
        await store.InitializeAsync();

        var taskId = "11111111-1111-1111-1111-111111111111";
        await store.MutateRecordAndEnqueueAsync(
            taskId,
            TodoRecordKind.Task,
            localOnly: false,
            1000,
            "2026-12-14T00:00:00Z",
            _ => new MutationDraft("""{"title":"Offline Task","status":"notStarted"}"""),
            mutationIdOverride: "mut-replay-1");

        var failNext = true;
        var api = new StubTodoApiClient
        {
            OnMutate = (mut, _) =>
            {
                if (failNext)
                {
                    failNext = false;
                    throw new TodoApiException(503, "upstream_unavailable", "Transient 503");
                }
                return new MutationResponse
                {
                    Record = new SyncRecord
                    {
                        Id = mut.RecordId,
                        Kind = mut.Kind,
                        Version = 1,
                        Value = JsonDocument.Parse(mut.PayloadJson!).RootElement.Clone(),
                        UpdatedAt = "2026-12-14T00:01:00Z",
                    },
                };
            },
        };

        var engine = new TodoSyncEngine(api);
        await Assert.ThrowsAsync<TodoApiException>(() => engine.SyncPartitionAsync(store, "uid-1"));

        var outboxAfterFail = await store.GetOutboxAsync();
        Assert.Single(outboxAfterFail);
        Assert.Equal("mut-replay-1", outboxAfterFail[0].MutationId);
        Assert.Equal(1, outboxAfterFail[0].Attempts);

        var secondRun = await engine.SyncPartitionAsync(store, "uid-1");
        Assert.Equal(1, secondRun.FlushedCount);
        Assert.Empty(await store.GetOutboxAsync());
        Assert.Equal(2, api.ReceivedMutations.Count);
        Assert.Equal("mut-replay-1", api.ReceivedMutations[0].MutationId);
        Assert.Equal("mut-replay-1", api.ReceivedMutations[1].MutationId);
    }

    [Fact]
    public async Task VersionConflictDropsParentAndCancelsUncompletedRecurringSuccessor()
    {
        await using var store = new SqliteTodoStore(new TodoPartitionKey("official", "uid-1"), _tempDir);
        await store.InitializeAsync();

        var parentId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
        var parentJson = """{"title":"Daily","status":"notStarted","dueDateTime":{"dateTime":"2026-12-14T00:00:00"},"recurrence":{"pattern":{"type":"daily","interval":1},"range":{"type":"noEnd","startDate":"2026-12-14"}}}""";

        await store.ApplyPullBatchAsync(
            [
                new SyncRecord
                {
                    Id = parentId,
                    Kind = TodoRecordKind.Task,
                    Version = 1,
                    Value = JsonDocument.Parse(parentJson).RootElement.Clone(),
                    UpdatedAt = "2026-12-14T00:00:00Z",
                },
            ],
            "10");

        var completion = await store.CompleteTaskAtomicallyAsync(
            parentId,
            TodoStatus.Completed,
            localOnly: false,
            new DateOnly(2026, 12, 14),
            "uid-1",
            2000,
            "2026-12-14T01:00:00Z");

        Assert.NotNull(completion?.SpawnedSuccessor);
        var successorId = completion!.SpawnedSuccessor!.Id;

        var serverConflictRecord = new SyncRecord
        {
            Id = parentId,
            Kind = TodoRecordKind.Task,
            Version = 2,
            Value = JsonDocument.Parse("""{"title":"Edited remotely","status":"notStarted"}""").RootElement.Clone(),
            UpdatedAt = "2026-12-14T01:05:00Z",
        };

        var api = new StubTodoApiClient
        {
            OnSync = (cursor, _, _) => new SyncResponse { Records = [], Cursor = cursor, HasMore = false },
            OnMutate = (_, _) => throw new TodoApiException(409, "version_conflict", "Conflict", serverConflictRecord),
        };

        var engine = new TodoSyncEngine(api);
        var result = await engine.SyncPartitionAsync(store, "uid-1");

        Assert.Single(result.Notices);
        Assert.Equal(SyncNoticeKind.Conflict, result.Notices[0].Kind);
        Assert.Empty(await store.GetOutboxAsync());
        Assert.Null(await store.GetRecordAsync(successorId));

        var resolvedParent = await store.GetRecordAsync(parentId);
        Assert.NotNull(resolvedParent);
        Assert.Equal(2, resolvedParent!.Version);
        Assert.Contains("Edited remotely", resolvedParent.ValueJson!);
    }

    [Fact]
    public async Task TaskLimit402DefersCreateUntilDeleteFreesSlot()
    {
        await using var store = new SqliteTodoStore(new TodoPartitionKey("official", "uid-1"), _tempDir);
        await store.InitializeAsync();

        var newTaskId = "22222222-2222-2222-2222-222222222222";
        var oldTaskId = "33333333-3333-3333-3333-333333333333";

        await store.ApplyPullBatchAsync(
            [
                new SyncRecord
                {
                    Id = oldTaskId,
                    Kind = TodoRecordKind.Task,
                    Version = 1,
                    Value = JsonDocument.Parse("""{"title":"Old","status":"completed"}""").RootElement.Clone(),
                    UpdatedAt = "2026-12-14T00:00:00Z",
                },
            ],
            "5");

        await store.MutateRecordAndEnqueueAsync(
            newTaskId,
            TodoRecordKind.Task,
            localOnly: false,
            1000,
            "2026-12-14T01:00:00Z",
            _ => new MutationDraft("""{"title":"New","status":"notStarted"}"""));

        await store.MutateRecordAndEnqueueAsync(
            oldTaskId,
            TodoRecordKind.Task,
            localOnly: false,
            2000,
            "2026-12-14T01:01:00Z",
            _ => new MutationDraft(null, IsDelete: true));

        var atLimit = true;
        var api = new StubTodoApiClient
        {
            OnSync = (cursor, _, _) => new SyncResponse { Records = [], Cursor = cursor, HasMore = false },
            OnMutate = (mut, _) =>
            {
                if (mut.PayloadJson is null)
                {
                    atLimit = false;
                    return new MutationResponse
                    {
                        Record = new SyncRecord
                        {
                            Id = mut.RecordId,
                            Kind = mut.Kind,
                            Version = 2,
                            Value = null,
                            UpdatedAt = "2026-12-14T02:00:00Z",
                            DeletedAt = "2026-12-14T02:00:00Z",
                        },
                    };
                }

                if (atLimit)
                    throw new TodoApiException(402, "task_limit_exceeded", "Task limit exceeded");

                return new MutationResponse
                {
                    Record = new SyncRecord
                    {
                        Id = mut.RecordId,
                        Kind = mut.Kind,
                        Version = 1,
                        Value = JsonDocument.Parse(mut.PayloadJson).RootElement.Clone(),
                        UpdatedAt = "2026-12-14T02:01:00Z",
                    },
                };
            },
        };

        var engine = new TodoSyncEngine(api);
        var result = await engine.SyncPartitionAsync(store, "uid-1");

        Assert.Equal(2, result.FlushedCount);
        Assert.Empty(await store.GetOutboxAsync());
        Assert.Single(result.Notices);
        Assert.Equal(SyncNoticeKind.Error, result.Notices[0].Kind);
    }

    [Fact]
    public async Task PullAcrossPagesPinsCursorBeforeSkippedPendingRecord()
    {
        await using var store = new SqliteTodoStore(new TodoPartitionKey("official", "uid-1"), _tempDir);
        await store.InitializeAsync();

        var pendingId = "44444444-4444-4444-4444-444444444444";
        var cleanId = "55555555-5555-5555-5555-555555555555";

        await store.MutateRecordAndEnqueueAsync(
            pendingId,
            TodoRecordKind.Task,
            localOnly: false,
            1000,
            "2026-12-14T01:00:00Z",
            _ => new MutationDraft("""{"title":"Local Pending","status":"notStarted"}"""));

        var api = new StubTodoApiClient
        {
            OnSync = (cursor, _, _) =>
            {
                if (cursor == "0")
                {
                    return new SyncResponse
                    {
                        Cursor = "10",
                        HasMore = true,
                        Records =
                        [
                            new SyncRecord
                            {
                                Id = pendingId,
                                Kind = TodoRecordKind.Task,
                                Version = 2,
                                Value = JsonDocument.Parse("""{"title":"Remote Pending","status":"notStarted"}""").RootElement.Clone(),
                                UpdatedAt = "2026-12-14T01:10:00Z",
                            },
                        ],
                    };
                }

                return new SyncResponse
                {
                    Cursor = "20",
                    HasMore = false,
                    Records =
                    [
                        new SyncRecord
                        {
                            Id = cleanId,
                            Kind = TodoRecordKind.Task,
                            Version = 1,
                            Value = JsonDocument.Parse("""{"title":"Remote Clean","status":"notStarted"}""").RootElement.Clone(),
                            UpdatedAt = "2026-12-14T01:20:00Z",
                        },
                    ],
                };
            },
            OnMutate = (_, _) => throw new TodoApiException(500, "server_error", "Fail flush"),
        };

        var engine = new TodoSyncEngine(api);
        await Assert.ThrowsAsync<TodoApiException>(() => engine.SyncPartitionAsync(store, "uid-1"));

        Assert.Equal("0", await store.GetCursorAsync());
        Assert.NotNull(await store.GetRecordAsync(cleanId));
        var pendingRec = await store.GetRecordAsync(pendingId);
        Assert.Contains("Local Pending", pendingRec!.ValueJson!);
    }

    [Fact]
    public async Task EditDuringInFlightUploadRebasesSuccessorOutboxBaseVersion()
    {
        await using var store = new SqliteTodoStore(new TodoPartitionKey("official", "uid-1"), _tempDir);
        await store.InitializeAsync();

        var taskId = "66666666-6666-6666-6666-666666666666";
        await store.MutateRecordAndEnqueueAsync(
            taskId,
            TodoRecordKind.Task,
            localOnly: false,
            1000,
            "2026-12-14T02:00:00Z",
            _ => new MutationDraft("""{"title":"Title v1","status":"notStarted"}"""),
            mutationIdOverride: "mut-create-1");

        var editedWhileUploading = false;
        var api = new StubTodoApiClient
        {
            OnMutateAsync = async (mut, _) =>
            {
                if (!editedWhileUploading)
                {
                    editedWhileUploading = true;
                    // Simulate local user edit while create mutation is in-flight.
                    await store.MutateRecordAndEnqueueAsync(
                        taskId,
                        TodoRecordKind.Task,
                        localOnly: false,
                        2000,
                        "2026-12-14T02:00:05Z",
                        _ => new MutationDraft("""{"title":"Title v2","status":"notStarted"}"""),
                        mutationIdOverride: "mut-edit-2");

                    return new MutationResponse
                    {
                        Record = new SyncRecord
                        {
                            Id = taskId,
                            Kind = TodoRecordKind.Task,
                            Version = 1,
                            Value = JsonDocument.Parse(mut.PayloadJson!).RootElement.Clone(),
                            UpdatedAt = "2026-12-14T02:00:01Z",
                        },
                    };
                }

                return new MutationResponse
                {
                    Record = new SyncRecord
                    {
                        Id = taskId,
                        Kind = TodoRecordKind.Task,
                        Version = mut.BaseVersion + 1,
                        Value = JsonDocument.Parse(mut.PayloadJson!).RootElement.Clone(),
                        UpdatedAt = "2026-12-14T02:00:10Z",
                    },
                };
            },
        };

        var engine = new TodoSyncEngine(api);
        var result = await engine.SyncPartitionAsync(store, "uid-1");

        Assert.Equal(2, result.FlushedCount);
        Assert.Equal(2, api.ReceivedMutations.Count);
        Assert.Equal("mut-create-1", api.ReceivedMutations[0].MutationId);
        Assert.Equal("mut-edit-2", api.ReceivedMutations[1].MutationId);
        Assert.Equal(1, api.ReceivedMutations[1].BaseVersion);

        Assert.Empty(await store.GetOutboxAsync());
        var stored = await store.GetRecordAsync(taskId);
        Assert.NotNull(stored);
        Assert.Equal(2, stored.Version);
        Assert.Contains("Title v2", stored.ValueJson!);
    }

    [Fact]
    public async Task DeleteUnpublishedDuringCreateWritesTombstoneAndEnqueuesDelete()
    {
        var today = new DateOnly(2026, 12, 14);
        var partition = new TodoPartitionKey("official", "uid-delete-inflight");
        string taskId;
        var api = new StubTodoApiClient();
        var deletedDuringCreate = false;

        await using var repo = new TodoRepository(_tempDir);
        await repo.InitializeAsync(partition);
        taskId = await repo.CreateTaskAsync("Temp task", today: today);

        api.OnMutateAsync = async (mut, _) =>
        {
            if (!deletedDuringCreate)
            {
                deletedDuringCreate = true;
                await repo.DeleteTaskAsync(taskId);

                return new MutationResponse
                {
                    Record = new SyncRecord
                    {
                        Id = taskId,
                        Kind = TodoRecordKind.Task,
                        Version = 1,
                        Value = JsonDocument.Parse(mut.PayloadJson!).RootElement.Clone(),
                        UpdatedAt = "2026-12-14T03:00:01Z",
                    },
                };
            }

            return new MutationResponse
            {
                Record = new SyncRecord
                {
                    Id = taskId,
                    Kind = TodoRecordKind.Task,
                    Version = mut.BaseVersion + 1,
                    Value = null,
                    UpdatedAt = "2026-12-14T03:00:10Z",
                    DeletedAt = "2026-12-14T03:00:10Z",
                },
            };
        };

        var engine = new TodoSyncEngine(api);
        var result = await repo.SyncNowAsync(engine);

        Assert.NotNull(result);
        Assert.Equal(2, result!.FlushedCount);
        Assert.Equal(2, api.ReceivedMutations.Count);
        Assert.Null(api.ReceivedMutations[1].PayloadJson);
        Assert.Equal(1, api.ReceivedMutations[1].BaseVersion);

        Assert.Empty(await repo.GetOutboxAsync());
        var snapshot = await repo.LoadSnapshotAsync(today);
        Assert.DoesNotContain(snapshot.Tasks, t => t.Id == taskId);
    }

    [Fact]
    public async Task DeleteUnpublishedDuringCreateWithLostAckAndRestartDoesNotResurrectTask()
    {
        var dir = Path.Combine(_tempDir, "lost-ack-restart");
        var today = new DateOnly(2026, 12, 14);
        var partition = new TodoPartitionKey("official", "uid-lost-ack");
        string taskId;

        SyncRecord? serverRecord = null;
        await using (var repo1 = new TodoRepository(dir))
        {
            await repo1.InitializeAsync(partition);
            taskId = await repo1.CreateTaskAsync("Lost ack delete", today: today);

            var api1 = new StubTodoApiClient
            {
                OnMutateAsync = async (mut, _) =>
                {
                    serverRecord = new SyncRecord
                    {
                        Id = taskId,
                        Kind = TodoRecordKind.Task,
                        Version = 1,
                        Value = JsonDocument.Parse(mut.PayloadJson!).RootElement.Clone(),
                        UpdatedAt = "2026-12-14T03:00:01Z",
                    };
                    await repo1.DeleteTaskAsync(taskId);
                    throw new HttpRequestException("Simulated lost ACK after server commit");
                },
            };

            var engine1 = new TodoSyncEngine(api1);
            await Assert.ThrowsAsync<HttpRequestException>(() => repo1.SyncNowAsync(engine1));
        }

        Assert.NotNull(serverRecord);

        await using var repo2 = new TodoRepository(dir);
        await repo2.InitializeAsync(partition);
        var api2 = new StubTodoApiClient
        {
            OnSync = (cursor, _, _) => cursor == "0"
                ? new SyncResponse { Cursor = "1", HasMore = false, Records = [serverRecord!] }
                : new SyncResponse { Cursor = cursor, HasMore = false, Records = [] },
            OnMutateAsync = (mut, _) =>
            {
                Assert.Null(mut.PayloadJson);
                Assert.Equal(1, mut.BaseVersion);
                serverRecord = serverRecord! with
                {
                    Version = 2,
                    Value = null,
                    UpdatedAt = "2026-12-14T03:00:10Z",
                    DeletedAt = "2026-12-14T03:00:10Z",
                };
                return Task.FromResult(new MutationResponse { Record = serverRecord });
            },
        };

        var engine2 = new TodoSyncEngine(api2);
        var result2 = await repo2.SyncNowAsync(engine2);
        Assert.NotNull(result2);
        Assert.Equal(1, result2!.FlushedCount);
        Assert.Single(api2.ReceivedMutations);
        Assert.Empty(await repo2.GetOutboxAsync());

        var finalSnapshot = await repo2.LoadSnapshotAsync(today);
        Assert.DoesNotContain(finalSnapshot.Tasks, t => t.Id == taskId);
    }

    [Fact]
    public async Task ResolveDroppedMutationDoesNotOverwriteWhenSuperseded()
    {
        await using var store = new SqliteTodoStore(new TodoPartitionKey("official", "uid-1"), _tempDir);
        await store.InitializeAsync();

        var taskId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
        await store.MutateRecordAndEnqueueAsync(
            taskId,
            TodoRecordKind.Task,
            localOnly: false,
            1000,
            "2026-12-14T05:00:00Z",
            _ => new MutationDraft("""{"title":"Original","status":"notStarted"}"""),
            mutationIdOverride: "mut-superseded-1");

        await store.MutateRecordAndEnqueueAsync(
            taskId,
            TodoRecordKind.Task,
            localOnly: false,
            2000,
            "2026-12-14T05:00:05Z",
            _ => new MutationDraft("""{"title":"Newer Local","status":"notStarted"}"""),
            mutationIdOverride: "mut-current-2");

        await store.SetMetaValueAsync("sync_cursor", "42");

        var dropped = await store.ResolveDroppedMutationAsync(
            "mut-superseded-1",
            conflictRecord: new SyncRecord
            {
                Id = taskId,
                Kind = TodoRecordKind.Task,
                Version = 5,
                Value = JsonDocument.Parse("""{"title":"Stale Remote","status":"notStarted"}""").RootElement.Clone(),
                UpdatedAt = "2026-12-14T05:00:02Z",
            },
            deleteRecordId: taskId,
            resetCursor: true,
            cancelDependents: true);

        Assert.False(dropped);
        Assert.Equal("42", await store.GetCursorAsync());
        var outbox = await store.GetOutboxAsync();
        Assert.Single(outbox);
        Assert.Equal("mut-current-2", outbox[0].MutationId);
        var stored = await store.GetRecordAsync(taskId);
        Assert.NotNull(stored);
        Assert.Contains("Newer Local", stored!.ValueJson!);
    }

    [Fact]
    public async Task GetNextOutboxMutationAsyncReturnsOldestQueuedMutationFirst()
    {
        await using var store = new SqliteTodoStore(new TodoPartitionKey("official", "uid-1"), _tempDir);
        await store.InitializeAsync();

        var newerId = "88888888-8888-8888-8888-888888888888";
        var olderId = "99999999-9999-9999-9999-999999999999";

        await store.MutateRecordAndEnqueueAsync(
            newerId,
            TodoRecordKind.Task,
            localOnly: false,
            2000,
            "2026-12-14T04:00:02Z",
            _ => new MutationDraft("""{"title":"Newer","status":"notStarted"}"""),
            mutationIdOverride: "mut-newer");

        await store.MutateRecordAndEnqueueAsync(
            olderId,
            TodoRecordKind.Task,
            localOnly: false,
            1000,
            "2026-12-14T04:00:01Z",
            _ => new MutationDraft("""{"title":"Older","status":"notStarted"}"""),
            mutationIdOverride: "mut-older");

        var first = await store.GetNextOutboxMutationAsync();
        Assert.NotNull(first);
        Assert.Equal("mut-older", first.MutationId);

        await store.ConfirmMutationAsync("mut-older", new SyncRecord
        {
            Id = olderId,
            Kind = TodoRecordKind.Task,
            Version = 1,
            Value = JsonDocument.Parse("""{"title":"Older","status":"notStarted"}""").RootElement.Clone(),
            UpdatedAt = "2026-12-14T04:00:01Z",
        });

        var second = await store.GetNextOutboxMutationAsync();
        Assert.NotNull(second);
        Assert.Equal("mut-newer", second.MutationId);
    }

    [Fact]
    public async Task CoalescedSyncNowAsyncSharesInFlightAndRunsOneTrailingPass()
    {
        var today = new DateOnly(2026, 12, 14);
        var syncCalls = 0;
        var firstCallStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var releaseFirstCall = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        var api = new StubTodoApiClient
        {
            OnSyncAsync = async (cursor, _, _) =>
            {
                var call = Interlocked.Increment(ref syncCalls);
                if (call == 1)
                {
                    firstCallStarted.TrySetResult();
                    await releaseFirstCall.Task;
                }

                return new SyncResponse { Records = [], Cursor = cursor, HasMore = false };
            },
        };

        var engine = new TodoSyncEngine(api);
        await using var repo = new TodoRepository(_tempDir);
        var vm = new TodoWorkspaceViewModel(repo, () => engine, () => today);
        var auth = new AuthSnapshot(AuthSessionStatus.Authenticated, "uid-coalesce", new AuthProfile("uid-coalesce", "Coalesce User", null, 1000));
        await vm.InitializeAsync(TodoDeploymentConfig.Official, auth);

        var sync1 = vm.SyncNowAsync();
        await firstCallStarted.Task;

        var sync2 = vm.SyncNowAsync();
        var sync3 = vm.SyncNowAsync();
        releaseFirstCall.TrySetResult();

        await Task.WhenAll(sync1, sync2, sync3);
        Assert.Equal(2, syncCalls);
    }

    private sealed class MemorySessionStorage(PersistedAuthSession initial) : IAuthSessionStorage
    {
        private PersistedAuthSession? _session = initial;
        private PersistedPendingFlow? _flow;

        public Task<PersistedAuthSession?> LoadSessionAsync(string storageNamespace, CancellationToken cancellationToken = default) =>
            Task.FromResult(_session is not null && string.Equals(_session.Namespace, storageNamespace, StringComparison.Ordinal) ? _session : null);

        public Task SaveSessionAsync(PersistedAuthSession session, CancellationToken cancellationToken = default)
        {
            _session = session;
            return Task.CompletedTask;
        }

        public Task DeleteSessionAsync(string storageNamespace, CancellationToken cancellationToken = default)
        {
            _session = null;
            return Task.CompletedTask;
        }

        public Task<PersistedPendingFlow?> LoadPendingFlowAsync(string storageNamespace, CancellationToken cancellationToken = default) =>
            Task.FromResult(_flow);

        public Task SavePendingFlowAsync(PersistedPendingFlow flow, CancellationToken cancellationToken = default)
        {
            _flow = flow;
            return Task.CompletedTask;
        }

        public Task DeletePendingFlowAsync(string storageNamespace, CancellationToken cancellationToken = default)
        {
            _flow = null;
            return Task.CompletedTask;
        }
    }

    private sealed class CapturingHttpHandler(Func<HttpRequestMessage, string?, HttpResponseMessage> responder) : HttpMessageHandler
    {
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var body = request.Content is null
                ? null
                : await request.Content.ReadAsStringAsync(cancellationToken).ConfigureAwait(false);
            return responder(request, body);
        }
    }

    [Fact]
    public async Task HttpTodoApiClientSerializesExplicitNullValueOnDelete()
    {
        var deployment = TodoDeploymentConfig.Official;
        var session = new PersistedAuthSession(
            deployment.StorageNamespace,
            deployment.AuthIssuerUrl,
            deployment.ClientId,
            deployment.TodoResource,
            "sess-wire",
            "uid-wire",
            "refresh-wire",
            new AuthProfile("uid-wire", "Wire Tester", null, 1000),
            1000);

        string? capturedMutationJson = null;
        using var handler = new CapturingHttpHandler((req, body) =>
        {
            var path = req.RequestUri!.AbsolutePath;
            if (path.EndsWith("/.well-known/openid-configuration", StringComparison.Ordinal))
            {
                var issuer = deployment.AuthIssuerUrl.TrimEnd('/');
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(
                        $$"""{"issuer":"{{issuer}}","authorization_endpoint":"{{issuer}}/authorize","token_endpoint":"{{issuer}}/token","userinfo_endpoint":"{{issuer}}/userinfo","jwks_uri":"{{issuer}}/jwks"}""",
                        Encoding.UTF8,
                        "application/json"),
                };
            }

            if (path.EndsWith("/token", StringComparison.Ordinal))
            {
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(
                        """{"access_token":"tok-wire","token_type":"Bearer","expires_in":3600,"refresh_token":"refresh-wire-2"}""",
                        Encoding.UTF8,
                        "application/json"),
                };
            }

            if (path.EndsWith("/userinfo", StringComparison.Ordinal))
            {
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent("""{"sub":"uid-wire"}""", Encoding.UTF8, "application/json"),
                };
            }

            if (path.EndsWith("/v1/todos/sync", StringComparison.Ordinal))
            {
                var syncResp = new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent("""{"records":[],"cursor":"0","hasMore":false}""", Encoding.UTF8, "application/json"),
                };
                syncResp.Headers.Add(TodoAuthCoordinator.SubjectHeaderName, "uid-wire");
                return syncResp;
            }

            if (path.EndsWith("/v1/todos/mutations", StringComparison.Ordinal))
            {
                capturedMutationJson = body;
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(
                        """{"record":{"id":"bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb","kind":"task","version":2,"value":null,"updatedAt":"2026-12-15T00:00:00Z","deletedAt":"2026-12-15T00:00:00Z"}}""",
                        Encoding.UTF8,
                        "application/json"),
                };
            }

            return new HttpResponseMessage(HttpStatusCode.NotFound);
        });

        using var httpClient = new HttpClient(handler);
        using var coordinator = new TodoAuthCoordinator(deployment, new MemorySessionStorage(session), httpClient);
        await coordinator.AuthClient.InitializeAsync();
        var apiClient = new HttpTodoApiClient(deployment, coordinator.AuthClient, httpClient);

        var deleteMutation = new OutboxMutation(
            "mut-del-wire",
            "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
            TodoRecordKind.Task,
            BaseVersion: 1,
            PayloadJson: null,
            RemoveGroup: false,
            CreatedAtMs: 1000);

        var resp = await apiClient.ApplyMutationAsync(deleteMutation, "uid-wire");
        Assert.Equal(2, resp.Record.Version);
        Assert.NotNull(capturedMutationJson);

        using var doc = JsonDocument.Parse(capturedMutationJson!);
        Assert.True(doc.RootElement.TryGetProperty("value", out var valueProp));
        Assert.Equal(JsonValueKind.Null, valueProp.ValueKind);
    }

    [Fact]
    public async Task EditThenDeleteDuringInFlightCreatePreservesDispatchedCreateAndDoesNotResurrect()
    {
        var dir = Path.Combine(_tempDir, "edit-then-delete-inflight");
        var today = new DateOnly(2026, 12, 14);
        var partition = new TodoPartitionKey("official", "uid-edit-del");
        string taskId;
        SyncRecord? serverRecord = null;

        await using (var repo1 = new TodoRepository(dir))
        {
            await repo1.InitializeAsync(partition);
            taskId = await repo1.CreateTaskAsync("Initial Title", today: today);

            var api1 = new StubTodoApiClient
            {
                OnMutateAsync = async (mut, _) =>
                {
                    serverRecord = new SyncRecord
                    {
                        Id = taskId,
                        Kind = TodoRecordKind.Task,
                        Version = 1,
                        Value = JsonDocument.Parse(mut.PayloadJson!).RootElement.Clone(),
                        UpdatedAt = "2026-12-15T01:00:01Z",
                    };
                    await repo1.UpdateTaskDetailsAsync(taskId, title: "Edited Before Delete", today: today);
                    await repo1.DeleteTaskAsync(taskId);
                    throw new HttpRequestException("Lost create ACK after edit + delete");
                },
            };

            var engine1 = new TodoSyncEngine(api1);
            await Assert.ThrowsAsync<HttpRequestException>(() => repo1.SyncNowAsync(engine1));
        }

        Assert.NotNull(serverRecord);

        await using var repo2 = new TodoRepository(dir);
        await repo2.InitializeAsync(partition);
        var api2 = new StubTodoApiClient
        {
            OnSync = (cursor, _, _) => cursor == "0"
                ? new SyncResponse { Cursor = "1", HasMore = false, Records = [serverRecord!] }
                : new SyncResponse { Cursor = cursor, HasMore = false, Records = [] },
            OnMutateAsync = (mut, _) =>
            {
                Assert.Null(mut.PayloadJson);
                Assert.Equal(1, mut.BaseVersion);
                serverRecord = serverRecord! with
                {
                    Version = 2,
                    Value = null,
                    UpdatedAt = "2026-12-15T01:00:10Z",
                    DeletedAt = "2026-12-15T01:00:10Z",
                };
                return Task.FromResult(new MutationResponse { Record = serverRecord });
            },
        };

        var engine2 = new TodoSyncEngine(api2);
        var result2 = await repo2.SyncNowAsync(engine2);
        Assert.NotNull(result2);
        Assert.Equal(1, result2!.FlushedCount);
        Assert.Single(api2.ReceivedMutations);
        Assert.Empty(await repo2.GetOutboxAsync());

        var finalSnapshot = await repo2.LoadSnapshotAsync(today);
        Assert.DoesNotContain(finalSnapshot.Tasks, t => t.Id == taskId);
    }

    [Fact]
    public async Task SyncEngineRejectsStoreAndClientDeploymentMismatchBeforeNetworkCall()
    {
        await using var store = new SqliteTodoStore(new TodoPartitionKey("official", "uid-shared"), _tempDir);
        await store.InitializeAsync();
        await store.MutateRecordAndEnqueueAsync(
            "cccccccc-cccc-cccc-cccc-cccccccccccc",
            TodoRecordKind.Task,
            localOnly: false,
            1000,
            "2026-12-15T02:00:00Z",
            _ => new MutationDraft("""{"title":"Mismatch Test","status":"notStarted"}"""));

        var syncCalled = false;
        var api = new StubTodoApiClient
        {
            DeploymentKey = "selfhosted-example",
            OnSync = (_, _, _) =>
            {
                syncCalled = true;
                return new SyncResponse { Records = [], Cursor = "0", HasMore = false };
            },
        };

        var engine = new TodoSyncEngine(api);
        await Assert.ThrowsAsync<SessionSwitchedException>(() => engine.SyncPartitionAsync(store, "uid-shared"));
        Assert.False(syncCalled);
        Assert.Empty(api.ReceivedMutations);
    }

    [Fact]
    public async Task LegacyMigrationMarksPendingCreatesAsDispatched()
    {
        var dir = Path.Combine(_tempDir, "legacy-outbox");
        var partition = new TodoPartitionKey("official", "uid-legacy");
        Directory.CreateDirectory(dir);
        var dbPath = Path.Combine(dir, $"todo-{partition.PartitionToken}.sqlite");

        await using (var rawConn = new SqliteConnection($"Data Source={dbPath}"))
        {
            await rawConn.OpenAsync();
            await using var cmd = rawConn.CreateCommand();
            cmd.CommandText = """
                CREATE TABLE records (
                    id TEXT PRIMARY KEY,
                    kind TEXT NOT NULL,
                    version INTEGER NOT NULL,
                    value_json TEXT,
                    updated_at TEXT NOT NULL,
                    deleted_at TEXT
                );
                CREATE TABLE outbox (
                    mutation_id TEXT PRIMARY KEY,
                    record_id TEXT NOT NULL,
                    kind TEXT NOT NULL,
                    base_version INTEGER NOT NULL,
                    payload_json TEXT,
                    remove_group INTEGER NOT NULL DEFAULT 0,
                    created_at_ms INTEGER NOT NULL
                );
                CREATE TABLE sync_meta (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );
                INSERT INTO records (id, kind, version, value_json, updated_at, deleted_at)
                VALUES ('dddddddd-dddd-dddd-dddd-dddddddddddd', 'task', 0, '{"title":"Legacy"}', '2026-12-15T03:00:00Z', NULL);
                INSERT INTO outbox (mutation_id, record_id, kind, base_version, payload_json, remove_group, created_at_ms)
                VALUES ('mut-legacy-create', 'dddddddd-dddd-dddd-dddd-dddddddddddd', 'task', 0, '{"title":"Legacy"}', 0, 1000);
                """;
            await cmd.ExecuteNonQueryAsync();
            SqliteConnection.ClearPool(rawConn);
        }

        await using var store = new SqliteTodoStore(partition, dir);
        await store.InitializeAsync();
        var outbox = await store.GetOutboxAsync();
        Assert.Single(outbox);
        Assert.True(outbox[0].Dispatched);
    }

    [Fact]
    public async Task LegacyPendingEditOnVersionZeroIsPreservedAcrossPullAndResolvesViaServerReplay()
    {
        var dir = Path.Combine(_tempDir, "legacy-edit-pull");
        var partition = new TodoPartitionKey("official", "uid-legacy-edit");
        Directory.CreateDirectory(dir);
        var dbPath = Path.Combine(dir, $"todo-{partition.PartitionToken}.sqlite");
        var taskId = "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee";

        await using (var rawConn = new SqliteConnection($"Data Source={dbPath}"))
        {
            await rawConn.OpenAsync();
            await using var cmd = rawConn.CreateCommand();
            cmd.CommandText = """
                CREATE TABLE records (
                    id TEXT PRIMARY KEY,
                    kind TEXT NOT NULL,
                    version INTEGER NOT NULL,
                    value_json TEXT,
                    updated_at TEXT NOT NULL,
                    deleted_at TEXT
                );
                CREATE TABLE outbox (
                    mutation_id TEXT PRIMARY KEY,
                    record_id TEXT NOT NULL,
                    kind TEXT NOT NULL,
                    base_version INTEGER NOT NULL,
                    payload_json TEXT,
                    remove_group INTEGER NOT NULL DEFAULT 0,
                    created_at_ms INTEGER NOT NULL
                );
                CREATE TABLE sync_meta (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );
                INSERT INTO records (id, kind, version, value_json, updated_at, deleted_at)
                VALUES ('eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee', 'task', 0, '{"title":"Local Edit","status":"notStarted"}', '2026-12-15T04:00:05Z', NULL);
                INSERT INTO outbox (mutation_id, record_id, kind, base_version, payload_json, remove_group, created_at_ms)
                VALUES ('mut-legacy-edit', 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee', 'task', 0, '{"title":"Local Edit","status":"notStarted"}', 0, 2000);
                """;
            await cmd.ExecuteNonQueryAsync();
            SqliteConnection.ClearPool(rawConn);
        }

        await using var store = new SqliteTodoStore(partition, dir);
        await store.InitializeAsync();

        var serverRecord = new SyncRecord
        {
            Id = taskId,
            Kind = TodoRecordKind.Task,
            Version = 1,
            Value = JsonDocument.Parse("""{"title":"Old Server Title","status":"notStarted"}""").RootElement.Clone(),
            UpdatedAt = "2026-12-15T04:00:01Z",
        };
        StoredTodoRecord? recordRightBeforeMutate = null;

        var api = new StubTodoApiClient
        {
            OnSync = (cursor, _, _) => cursor == "0"
                ? new SyncResponse
                {
                    Cursor = "1",
                    HasMore = false,
                    Records = [serverRecord],
                }
                : new SyncResponse { Cursor = cursor, HasMore = false, Records = [] },
            OnMutateAsync = async (mut, _) =>
            {
                recordRightBeforeMutate = await store.GetRecordAsync(taskId);
                serverRecord = new SyncRecord
                {
                    Id = taskId,
                    Kind = TodoRecordKind.Task,
                    Version = 1,
                    Value = JsonDocument.Parse(mut.PayloadJson!).RootElement.Clone(),
                    UpdatedAt = "2026-12-15T04:00:06Z",
                };
                return new MutationResponse { Record = serverRecord };
            },
        };

        var engine = new TodoSyncEngine(api);
        var result = await engine.SyncPartitionAsync(store, "uid-legacy-edit");

        Assert.Equal(1, result.FlushedCount);
        Assert.NotNull(recordRightBeforeMutate);
        Assert.Contains("Local Edit", recordRightBeforeMutate!.ValueJson!);
        Assert.Single(api.ReceivedMutations);
        Assert.Equal("mut-legacy-edit", api.ReceivedMutations[0].MutationId);
        Assert.Empty(await store.GetOutboxAsync());

        var stored = await store.GetRecordAsync(taskId);
        Assert.NotNull(stored);
        Assert.Contains("Local Edit", stored!.ValueJson!);
    }

    [Fact]
    public async Task ConflictOnDispatchedCreateDoesNotOverwriteRemoteRenameWithStaleQueuedEdit()
    {
        var today = new DateOnly(2026, 12, 14);
        var partition = new TodoPartitionKey("official", "uid-conflict-rename");
        await using var repo = new TodoRepository(_tempDir);
        await repo.InitializeAsync(partition);
        var taskId = await repo.CreateTaskAsync("Original Title", today: today);

        var remoteRecord = new SyncRecord
        {
            Id = taskId,
            Kind = TodoRecordKind.Task,
            Version = 2,
            Value = JsonDocument.Parse("""{"title":"Remote Rename","status":"notStarted"}""").RootElement.Clone(),
            UpdatedAt = "2026-12-15T05:00:10Z",
        };

        var mutatedOnce = false;
        var api = new StubTodoApiClient
        {
            OnSync = (cursor, _, _) => new SyncResponse
            {
                Cursor = "10",
                HasMore = false,
                Records = cursor == "0" ? [remoteRecord] : [],
            },
            OnMutateAsync = async (mut, _) =>
            {
                if (!mutatedOnce)
                {
                    mutatedOnce = true;
                    // User queues a stale edit against baseVersion 0 while create is in-flight.
                    await repo.UpdateTaskDetailsAsync(taskId, title: "Stale Local Edit", today: today);
                    throw new TodoApiException(409, "version_conflict", "Version mismatch", conflictRecord: remoteRecord);
                }

                // Follow-up queued edit still carries BaseVersion = 0 and MUST NOT be auto-rebased to v2!
                Assert.Equal(0, mut.BaseVersion);
                throw new TodoApiException(409, "version_conflict", "Version mismatch", conflictRecord: remoteRecord);
            },
        };

        var engine = new TodoSyncEngine(api);
        var result = await repo.SyncNowAsync(engine);
        Assert.NotNull(result);
        Assert.Empty(await repo.GetOutboxAsync());

        var finalSnapshot = await repo.LoadSnapshotAsync(today);
        var task = Assert.Single(finalSnapshot.Tasks, t => t.Id == taskId);
        Assert.Equal("Remote Rename", task.Title);
    }

    [Fact]
    public async Task QuotaRejectedCreateCanBeDeletedCleanlyWhileAtQuota()
    {
        var today = new DateOnly(2026, 12, 14);
        var partition = new TodoPartitionKey("official", "uid-quota");
        await using var repo = new TodoRepository(_tempDir);
        await repo.InitializeAsync(partition);

        var taskA = await repo.CreateTaskAsync("Quota Task A", today: today);
        var taskB = await repo.CreateTaskAsync("Quota Task B", today: today);

        var api = new StubTodoApiClient
        {
            OnMutateAsync = async (mut, _) =>
            {
                if (mut.RecordId == taskA)
                {
                    // Delete task A while its quota-rejected create is still in-flight.
                    await repo.DeleteTaskAsync(taskA);
                }
                throw new TodoApiException(402, "task_limit_exceeded", "Task quota exceeded");
            },
        };

        var engine = new TodoSyncEngine(api);
        await repo.SyncNowAsync(engine);

        // Task A was deleted during in-flight 402 and must be reconciled out immediately.
        var midOutbox = await repo.GetOutboxAsync();
        Assert.Single(midOutbox);
        Assert.Equal(taskB, midOutbox[0].RecordId);
        Assert.False(midOutbox[0].Dispatched);

        // Task B was deleted AFTER 402 reconciliation reset dispatched = 0 -> must cleanly wipe locally too.
        await repo.DeleteTaskAsync(taskB);
        Assert.Empty(await repo.GetOutboxAsync());
        var finalSnapshot = await repo.LoadSnapshotAsync(today);
        Assert.Empty(finalSnapshot.Tasks);
    }

    [Fact]
    public async Task HttpTodoApiClientRejectsAccountSwitchAndMismatchedJwtSubjectBeforeSendingMutation()
    {
        var deployment = TodoDeploymentConfig.Official;
        var sessionA = new PersistedAuthSession(
            deployment.StorageNamespace,
            deployment.AuthIssuerUrl,
            deployment.ClientId,
            deployment.TodoResource,
            "sess-a",
            "uid-a",
            "refresh-a",
            new AuthProfile("uid-a", "User A", null, 1000),
            1000);

        static string MakeJwtForSubject(string subject)
        {
            static string Base64Url(string json) => Convert.ToBase64String(Encoding.UTF8.GetBytes(json)).TrimEnd('=').Replace('+', '-').Replace('/', '_');
            return $"{Base64Url("""{"alg":"none"}""")}.{Base64Url($$"""{"sub":"{{subject}}"}""")}.sig";
        }

        var mutationSentCount = 0;
        var mismatchedJwt = MakeJwtForSubject("uid-b");
        var storage = new MemorySessionStorage(sessionA);
        using var handler = new CapturingHttpHandler((req, _) =>
        {
            var path = req.RequestUri!.AbsolutePath;
            if (path.EndsWith("/.well-known/openid-configuration", StringComparison.Ordinal))
            {
                var issuer = deployment.AuthIssuerUrl.TrimEnd('/');
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(
                        $$"""{"issuer":"{{issuer}}","authorization_endpoint":"{{issuer}}/authorize","token_endpoint":"{{issuer}}/token","userinfo_endpoint":"{{issuer}}/userinfo","jwks_uri":"{{issuer}}/jwks"}""",
                        Encoding.UTF8,
                        "application/json"),
                };
            }

            if (path.EndsWith("/token", StringComparison.Ordinal))
            {
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(
                        $$"""{"access_token":"{{mismatchedJwt}}","token_type":"Bearer","expires_in":3600,"refresh_token":"refresh-b"}""",
                        Encoding.UTF8,
                        "application/json"),
                };
            }

            if (path.EndsWith("/v1/todos/mutations", StringComparison.Ordinal))
                Interlocked.Increment(ref mutationSentCount);

            return new HttpResponseMessage(HttpStatusCode.OK);
        });

        using var httpClient = new HttpClient(handler);
        using var coordinator = new TodoAuthCoordinator(deployment, storage, httpClient);
        await coordinator.AuthClient.InitializeAsync();
        var apiClient = new HttpTodoApiClient(deployment, coordinator.AuthClient, httpClient);

        var mutation = new OutboxMutation(
            "mut-cross-account",
            "ffffffff-ffff-ffff-ffff-ffffffffffff",
            TodoRecordKind.Task,
            BaseVersion: 0,
            PayloadJson: """{"title":"Should Not Send","status":"notStarted"}""",
            RemoveGroup: false,
            CreatedAtMs: 1000);

        await Assert.ThrowsAsync<SessionSwitchedException>(() => apiClient.ApplyMutationAsync(mutation, "uid-a"));
        Assert.Equal(0, mutationSentCount);

        await coordinator.AuthClient.SignOutAsync(revokeRemote: false);
        await Assert.ThrowsAsync<SessionSwitchedException>(() => apiClient.ApplyMutationAsync(mutation, "uid-a"));
        Assert.Equal(0, mutationSentCount);
    }

    [Fact]
    public async Task OrdinaryOfflineDeleteRetainsBaseVersionAndDetectsRemoteConflict()
    {
        await using var store = new SqliteTodoStore(new TodoPartitionKey("official", "uid-1"), _tempDir);
        await store.InitializeAsync();

        var taskId = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
        await store.ApplyPullBatchAsync(
            [
                new SyncRecord
                {
                    Id = taskId,
                    Kind = TodoRecordKind.Task,
                    Version = 1,
                    Value = JsonDocument.Parse("""{"title":"V1","status":"notStarted"}""").RootElement.Clone(),
                    UpdatedAt = "2026-12-14T00:00:00Z",
                },
            ],
            "1");

        await store.MutateRecordAndEnqueueAsync(
            taskId,
            TodoRecordKind.Task,
            localOnly: false,
            createdAtMs: 2000,
            nowIso: "2026-12-14T01:00:00Z",
            _ => new MutationDraft(null, IsDelete: true));

        var pendingBeforePull = Assert.Single(await store.GetOutboxAsync());
        Assert.Null(pendingBeforePull.PayloadJson);
        Assert.Equal(1, pendingBeforePull.BaseVersion);

        var remoteV2 = new SyncRecord
        {
            Id = taskId,
            Kind = TodoRecordKind.Task,
            Version = 2,
            Value = JsonDocument.Parse("""{"title":"Remote edit v2","status":"notStarted"}""").RootElement.Clone(),
            UpdatedAt = "2026-12-14T01:05:00Z",
        };
        await store.ApplyPullBatchAsync([remoteV2], "2");

        // An ordinary offline delete against version 1 must NOT be rebased to remote version 2 during pull.
        var pendingAfterPull = Assert.Single(await store.GetOutboxAsync());
        Assert.Null(pendingAfterPull.PayloadJson);
        Assert.Equal(1, pendingAfterPull.BaseVersion);
        var storedAfterPull = await store.GetRecordAsync(taskId);
        Assert.NotNull(storedAfterPull);
        Assert.Equal(1, storedAfterPull!.Version);

        var api = new StubTodoApiClient
        {
            OnSync = (cursor, _, _) => new SyncResponse { Records = [], Cursor = cursor, HasMore = false },
            OnMutate = (mutation, _) =>
            {
                Assert.Equal(1, mutation.BaseVersion);
                Assert.Null(mutation.PayloadJson);
                throw new TodoApiException(409, "version_conflict", "Conflict", remoteV2);
            },
        };

        var engine = new TodoSyncEngine(api);
        var result = await engine.SyncPartitionAsync(store, "uid-1");

        Assert.Single(result.Notices);
        Assert.Equal(SyncNoticeKind.Conflict, result.Notices[0].Kind);
        Assert.Single(api.ReceivedMutations);
        Assert.Empty(await store.GetOutboxAsync());
        var resolved = await store.GetRecordAsync(taskId);
        Assert.NotNull(resolved);
        Assert.Equal(2, resolved!.Version);
        Assert.Null(resolved.DeletedAt);
        Assert.Contains("Remote edit v2", resolved.ValueJson!);
    }
}
