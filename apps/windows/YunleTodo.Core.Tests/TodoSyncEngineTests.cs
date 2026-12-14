using System.Text.Json;
using Xunit;
using YunleTodo.Core.Models;
using YunleTodo.Core.Storage;
using YunleTodo.Core.Sync;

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
        public Func<string, int, string, SyncResponse>? OnSync { get; set; }
        public Func<OutboxMutation, string, MutationResponse>? OnMutate { get; set; }
        public List<OutboxMutation> ReceivedMutations { get; } = [];

        public Task<SyncResponse> SyncPageAsync(string cursor, int limit, string expectedSubject, CancellationToken cancellationToken = default)
        {
            if (OnSync is null)
                return Task.FromResult(new SyncResponse { Records = [], Cursor = cursor, HasMore = false });
            return Task.FromResult(OnSync(cursor, limit, expectedSubject));
        }

        public Task<MutationResponse> ApplyMutationAsync(OutboxMutation mutation, string expectedSubject, CancellationToken cancellationToken = default)
        {
            ReceivedMutations.Add(mutation);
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
}
