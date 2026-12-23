using System.Text.Json;
using Xunit;
using YunTodo.Core.Models;
using YunTodo.Core.Storage;

namespace YunTodo.Core.Tests;

public sealed class SqliteTodoStoreTests : IAsyncLifetime
{
    private readonly string _tempDir = Path.Combine(Path.GetTempPath(), $"yunle-todo-tests-{Guid.NewGuid():N}");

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
    public async Task PartitionsIsolateGuestOfficialAndSelfHostedWithSameUid()
    {
        await using var guestStore = new SqliteTodoStore(TodoPartitionKey.Guest(), _tempDir);
        await using var officialStore = new SqliteTodoStore(new TodoPartitionKey("official", "uid-shared"), _tempDir);
        await using var selfHostedStore = new SqliteTodoStore(new TodoPartitionKey("selfhosted.abc", "uid-shared"), _tempDir);

        await guestStore.SaveLocalEditWithOutboxAsync(
            new StoredTodoRecord("11111111-1111-1111-1111-111111111111", TodoRecordKind.Task, 0, """{"title":"Guest","status":"notStarted"}""", "2026-12-14T00:00:00Z", null),
            new OutboxMutation("mut-1", "11111111-1111-1111-1111-111111111111", TodoRecordKind.Task, 0, """{"title":"Guest","status":"notStarted"}""", false, 100));

        await officialStore.SaveLocalEditWithOutboxAsync(
            new StoredTodoRecord("22222222-2222-2222-2222-222222222222", TodoRecordKind.Task, 0, """{"title":"Official","status":"notStarted"}""", "2026-12-14T00:00:00Z", null),
            new OutboxMutation("mut-2", "22222222-2222-2222-2222-222222222222", TodoRecordKind.Task, 0, """{"title":"Official","status":"notStarted"}""", false, 100));

        Assert.Single(await guestStore.GetAllRecordsAsync());
        Assert.Single(await officialStore.GetAllRecordsAsync());
        Assert.Empty(await selfHostedStore.GetAllRecordsAsync());
    }

    [Fact]
    public async Task ApplyPullBatchPreservesTombstonesAndHoldsCursorWhenPendingOutboxConflicts()
    {
        await using var store = new SqliteTodoStore(new TodoPartitionKey("official", "uid-1"), _tempDir);
        var pendingTaskId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
        var remoteDeletedId = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";

        await store.SaveLocalEditWithOutboxAsync(
            new StoredTodoRecord(pendingTaskId, TodoRecordKind.Task, 1, """{"title":"Local Draft","status":"notStarted"}""", "2026-12-14T01:00:00Z", null),
            new OutboxMutation("mut-pending", pendingTaskId, TodoRecordKind.Task, 1, """{"title":"Local Draft","status":"notStarted"}""", false, 1000));

        var remoteBatch = new List<SyncRecord>
        {
            new()
            {
                Id = pendingTaskId,
                Kind = TodoRecordKind.Task,
                Version = 2,
                Value = JsonDocument.Parse("""{"title":"Remote Overwrite","status":"completed"}""").RootElement.Clone(),
                UpdatedAt = "2026-12-14T02:00:00Z",
            },
            new()
            {
                Id = remoteDeletedId,
                Kind = TodoRecordKind.Task,
                Version = 3,
                Value = null,
                UpdatedAt = "2026-12-14T02:01:00Z",
                DeletedAt = "2026-12-14T02:01:00Z",
            },
        };

        var applyResult = await store.ApplyPullBatchAsync(remoteBatch, "42");
        Assert.Equal(1, applyResult.AppliedCount);
        Assert.Equal(1, applyResult.SkippedCount);
        Assert.Equal("0", applyResult.EffectiveCursor);
        Assert.Equal("0", await store.GetCursorAsync());

        var active = await store.GetAllRecordsAsync(includeDeleted: false);
        Assert.Single(active);
        Assert.Contains("Local Draft", active[0].ValueJson!);

        var allIncludingTombstones = await store.GetAllRecordsAsync(includeDeleted: true);
        Assert.Equal(2, allIncludingTombstones.Count);
        Assert.Contains(allIncludingTombstones, r => r.Id == remoteDeletedId && r.DeletedAt is not null && r.ValueJson is null);
    }

    [Fact]
    public async Task DeleteListWithDeleteTasksQueuesTaskDeletesBeforeListDelete()
    {
        await using var store = new SqliteTodoStore(new TodoPartitionKey("official", "uid-purge"), _tempDir);
        var listId = "11111111-1111-4111-8111-111111111111";
        var taskId = "22222222-2222-4222-8222-222222222222";
        var otherId = "33333333-3333-4333-8333-333333333333";

        await store.SaveLocalEditWithOutboxAsync(
            new StoredTodoRecord(listId, TodoRecordKind.List, 1, """{"title":"待删清单"}""", "2026-12-14T00:00:00Z", null),
            new OutboxMutation("mut-l", listId, TodoRecordKind.List, 0, """{"title":"待删清单"}""", false, 10));
        await store.SaveLocalEditWithOutboxAsync(
            new StoredTodoRecord(taskId, TodoRecordKind.Task, 1, $$$"""{"title":"成员","status":"notStarted","listId":"{{{listId}}}"}""", "2026-12-14T00:01:00Z", null),
            new OutboxMutation("mut-t", taskId, TodoRecordKind.Task, 0, $$$"""{"title":"成员","status":"notStarted","listId":"{{{listId}}}"}""", false, 11));
        await store.SaveLocalEditWithOutboxAsync(
            new StoredTodoRecord(otherId, TodoRecordKind.Task, 1, """{"title":"保留","status":"notStarted"}""", "2026-12-14T00:02:00Z", null),
            new OutboxMutation("mut-o", otherId, TodoRecordKind.Task, 0, """{"title":"保留","status":"notStarted"}""", false, 12));

        Assert.True(await store.DeleteListAsync(listId, deleteTasks: true, localOnly: false, 100, "2026-12-15T00:00:00Z"));

        var outbox = await store.GetOutboxAsync();
        var deleteOps = outbox.Where(m => m.PayloadJson is null).ToList();
        Assert.Equal(2, deleteOps.Count);
        Assert.Equal(TodoRecordKind.Task, deleteOps[0].Kind);
        Assert.Equal(taskId, deleteOps[0].RecordId);
        Assert.Equal(TodoRecordKind.List, deleteOps[1].Kind);
        Assert.Equal(listId, deleteOps[1].RecordId);

        var remaining = await store.GetAllRecordsAsync(includeDeleted: false);
        Assert.Single(remaining);
        Assert.Equal(otherId, remaining[0].Id);
    }
}
