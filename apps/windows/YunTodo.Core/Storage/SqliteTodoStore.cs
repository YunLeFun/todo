using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Data.Sqlite;
using YunTodo.Core.Models;

namespace YunTodo.Core.Storage;

public sealed record TodoPartitionKey(string DeploymentKey, string Subject)
{
    public static TodoPartitionKey Guest(string deploymentKey = "guest") => new(deploymentKey, "guest");
    public string PartitionToken => Convert.ToHexString(
        SHA256.HashData(Encoding.UTF8.GetBytes($"{DeploymentKey}::{Subject}")))[..24].ToLowerInvariant();
}

public sealed record StoredTodoRecord(
    string Id,
    TodoRecordKind Kind,
    long Version,
    string? ValueJson,
    string UpdatedAt,
    string? DeletedAt,
    string? CreatedAt = null,
    string? LastActivityAt = null
);

public sealed record OutboxMutation(
    string MutationId,
    string RecordId,
    TodoRecordKind Kind,
    long BaseVersion,
    string? PayloadJson,
    bool RemoveGroup,
    long CreatedAtMs,
    int Attempts = 0,
    string? LastError = null,
    string? DependsOnMutationId = null,
    bool Dispatched = false
);

public sealed record PullApplyResult(
    int AppliedCount,
    int SkippedCount,
    string EffectiveCursor
);

public sealed record MutationDraft(
    string? ValueJson,
    bool RemoveGroup = false,
    bool IsDelete = false
);

public sealed record RecurringCompletionOutcome(
    StoredTodoRecord UpdatedTask,
    StoredTodoRecord? SpawnedSuccessor
)
{
    public bool NewlyCompleted { get; init; }
}

public sealed record SnapshotInputs(
    IReadOnlyList<StoredTodoRecord> Records,
    int PendingOutboxCount,
    string Cursor,
    long? LastSyncedAtMs,
    string? GroupPrefsJson,
    long ReadSequence = 0
);

/// <summary>
/// Partitioned SQLite offline store.
/// Each (deploymentKey, subject) pair owns an isolated database file so official,
/// self-hosted, and guest data never leak across partitions.
/// </summary>
public sealed class SqliteTodoStore : IAsyncDisposable
{
    private const string SyncCursorKey = "sync_cursor";
    private const string LastSyncedAtKey = "last_synced_at";

    private readonly string _databasePath;
    private readonly SemaphoreSlim _dbLock = new(1, 1);
    private SqliteConnection? _connection;
    private long _snapshotReadSequence;
    private bool _disposed;
    private int _disposeRequested;

    public TodoPartitionKey Partition { get; }
    public string DatabasePath => _databasePath;
    public bool DatabaseFileExists => File.Exists(_databasePath);

    public SqliteTodoStore(TodoPartitionKey partition, string rootDirectory)
    {
        if (string.IsNullOrWhiteSpace(partition.DeploymentKey) || string.IsNullOrWhiteSpace(partition.Subject))
            throw new ArgumentException("Partition deploymentKey and subject must be non-empty.");

        Partition = partition;
        _databasePath = Path.Combine(rootDirectory, $"todo-{partition.PartitionToken}.sqlite");
    }

    public async Task InitializeAsync(CancellationToken cancellationToken = default)
    {
        await _dbLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            await EnsureOpenAndMigratedLockedAsync(cancellationToken).ConfigureAwait(false);
        }
        finally
        {
            _dbLock.Release();
        }
    }

    public async Task<StoredTodoRecord?> GetRecordAsync(string id, CancellationToken cancellationToken = default)
    {
        var normalizedId = id.Trim().ToLowerInvariant();
        await _dbLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var conn = await EnsureOpenAndMigratedLockedAsync(cancellationToken).ConfigureAwait(false);
            return await GetRecordLockedAsync(conn, null, normalizedId, cancellationToken).ConfigureAwait(false);
        }
        finally
        {
            _dbLock.Release();
        }
    }

    public async Task SaveLocalEditWithOutboxAsync(
        StoredTodoRecord record,
        OutboxMutation mutation,
        CancellationToken cancellationToken = default)
    {
        await _dbLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var conn = await EnsureOpenAndMigratedLockedAsync(cancellationToken).ConfigureAwait(false);
            await using var tx = (SqliteTransaction)await conn.BeginTransactionAsync(cancellationToken).ConfigureAwait(false);

            await UpsertRecordAsync(conn, tx, record, cancellationToken).ConfigureAwait(false);
            await InsertOutboxLockedAsync(conn, tx, mutation, cancellationToken).ConfigureAwait(false);

            await tx.CommitAsync(cancellationToken).ConfigureAwait(false);
        }
        finally
        {
            _dbLock.Release();
        }
    }

    public async Task<StoredTodoRecord?> MutateRecordAndEnqueueAsync(
        string id,
        TodoRecordKind kind,
        bool localOnly,
        long createdAtMs,
        string nowIso,
        Func<StoredTodoRecord?, MutationDraft?> transform,
        string? mutationIdOverride = null,
        CancellationToken cancellationToken = default)
    {
        var normalizedId = id.Trim().ToLowerInvariant();
        await _dbLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var conn = await EnsureOpenAndMigratedLockedAsync(cancellationToken).ConfigureAwait(false);
            await using var tx = (SqliteTransaction)await conn.BeginTransactionAsync(cancellationToken).ConfigureAwait(false);

            var existing = await GetRecordLockedAsync(conn, tx, normalizedId, cancellationToken).ConfigureAwait(false);
            var draft = transform(existing);
            if (draft is null)
            {
                await tx.RollbackAsync(cancellationToken).ConfigureAwait(false);
                return existing;
            }

            var updatedRecord = await ApplyMutationDraftLockedAsync(
                conn,
                tx,
                normalizedId,
                kind,
                existing,
                draft,
                localOnly,
                createdAtMs,
                nowIso,
                mutationIdOverride,
                dependsOnMutationId: null,
                cancellationToken).ConfigureAwait(false);

            await tx.CommitAsync(cancellationToken).ConfigureAwait(false);
            return updatedRecord;
        }
        finally
        {
            _dbLock.Release();
        }
    }

    internal sealed record SidebarMembership(
        StoredTodoRecord List, MutationDraft Draft, bool LocalOnly, long CreatedAtMs, string NowIso);

    internal sealed record SidebarEdit(ListGroupPreferences Preferences, SidebarMembership? Membership = null);

    // Collapse and reorder share one preference record. Keep read-modify-write under the same
    // lock as list mutations, even for a collapse that doesn't need to load the lists.
    internal async Task<(bool Applied, ListGroupPreferences Preferences)> EditSidebarAsync(
        string prefsKey,
        bool readLists,
        Func<IReadOnlyList<StoredTodoRecord>, ListGroupPreferences, SidebarEdit?> resolve,
        CancellationToken cancellationToken)
    {
        await _dbLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var conn = await EnsureOpenAndMigratedLockedAsync(cancellationToken).ConfigureAwait(false);
            await using var tx = (SqliteTransaction)await conn.BeginTransactionAsync(cancellationToken).ConfigureAwait(false);
            var raw = await GetMetaLockedAsync(conn, tx, prefsKey, cancellationToken).ConfigureAwait(false);
            var prefs = ListGroupPreferences.Parse(raw);
            IReadOnlyList<StoredTodoRecord> records = readLists
                ? await LoadRecordsByKindLockedAsync(conn, tx, TodoRecordKind.List, false, cancellationToken).ConfigureAwait(false)
                : [];
            var edit = resolve(records, prefs);
            if (edit is null || (edit.Membership is null && edit.Preferences.ValueEquals(prefs)))
                return (false, prefs);

            if (edit.Membership is { } change)
            {
                var result = await ApplyMutationDraftLockedAsync(conn, tx, change.List.Id, TodoRecordKind.List,
                    change.List, change.Draft, change.LocalOnly, change.CreatedAtMs, change.NowIso,
                    mutationIdOverride: null, dependsOnMutationId: null, cancellationToken).ConfigureAwait(false);
                if (result is null) return (false, prefs);
            }

            await SetMetaLockedAsync(conn, tx, prefsKey, edit.Preferences.ToJson(), cancellationToken).ConfigureAwait(false);
            await tx.CommitAsync(cancellationToken).ConfigureAwait(false);
            return (true, edit.Preferences);
        }
        finally
        {
            _dbLock.Release();
        }
    }

    public async Task<RecurringCompletionOutcome?> CompleteTaskAtomicallyAsync(
        string taskId,
        TodoStatus? targetStatus,
        bool localOnly,
        DateOnly today,
        string uid,
        long createdAtMs,
        string nowIso,
        CancellationToken cancellationToken = default)
    {
        var normalizedId = taskId.Trim().ToLowerInvariant();
        await _dbLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var conn = await EnsureOpenAndMigratedLockedAsync(cancellationToken).ConfigureAwait(false);
            await using var tx = (SqliteTransaction)await conn.BeginTransactionAsync(cancellationToken).ConfigureAwait(false);

            var existing = await GetRecordLockedAsync(conn, tx, normalizedId, cancellationToken).ConfigureAwait(false);
            if (existing is null || existing.Kind != TodoRecordKind.Task || existing.DeletedAt is not null || string.IsNullOrWhiteSpace(existing.ValueJson))
            {
                await tx.RollbackAsync(cancellationToken).ConfigureAwait(false);
                return null;
            }

            var parsed = TodoJson.ParseTaskValue(existing.ValueJson);
            if (parsed is null)
            {
                await tx.RollbackAsync(cancellationToken).ConfigureAwait(false);
                return null;
            }

            var wasCompleted = parsed.IsCompleted;
            var resolvedTarget = targetStatus ?? (wasCompleted ? TodoStatus.NotStarted : TodoStatus.Completed);
            var outcome = await CompleteTaskLockedAsync(
                conn,
                tx,
                normalizedId,
                existing,
                parsed,
                wasCompleted,
                resolvedTarget,
                localOnly,
                today,
                uid,
                createdAtMs,
                nowIso,
                cancellationToken).ConfigureAwait(false);

            await tx.CommitAsync(cancellationToken).ConfigureAwait(false);
            return outcome;
        }
        finally
        {
            _dbLock.Release();
        }
    }

    public async Task<bool> MarkTaskCompletedAtomicallyAsync(
        string taskId,
        DateOnly today,
        bool localOnly,
        string uid,
        long createdAtMs,
        string nowIso,
        CancellationToken cancellationToken = default)
    {
        var normalizedId = taskId.Trim().ToLowerInvariant();
        await _dbLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var conn = await EnsureOpenAndMigratedLockedAsync(cancellationToken).ConfigureAwait(false);
            await using var tx = (SqliteTransaction)await conn.BeginTransactionAsync(cancellationToken).ConfigureAwait(false);

            var existing = await GetRecordLockedAsync(conn, tx, normalizedId, cancellationToken).ConfigureAwait(false);
            if (existing is null || existing.Kind != TodoRecordKind.Task || existing.DeletedAt is not null || string.IsNullOrWhiteSpace(existing.ValueJson))
            {
                await tx.RollbackAsync(cancellationToken).ConfigureAwait(false);
                return false;
            }

            var parsed = TodoJson.ParseTaskValue(existing.ValueJson);
            if (parsed is null || parsed.IsCompleted)
            {
                await tx.RollbackAsync(cancellationToken).ConfigureAwait(false);
                return false;
            }

            await CompleteTaskLockedAsync(
                conn,
                tx,
                normalizedId,
                existing,
                parsed,
                wasCompleted: false,
                TodoStatus.Completed,
                localOnly,
                today,
                uid,
                createdAtMs,
                nowIso,
                cancellationToken).ConfigureAwait(false);

            await tx.CommitAsync(cancellationToken).ConfigureAwait(false);
            return true;
        }
        finally
        {
            _dbLock.Release();
        }
    }

    private async Task<RecurringCompletionOutcome> CompleteTaskLockedAsync(
        SqliteConnection conn,
        SqliteTransaction tx,
        string normalizedId,
        StoredTodoRecord existing,
        TodoTaskValue parsed,
        bool wasCompleted,
        TodoStatus targetStatus,
        bool localOnly,
        DateOnly today,
        string uid,
        long createdAtMs,
        string nowIso,
        CancellationToken cancellationToken)
    {
        var nextCompletedDateTime = targetStatus == TodoStatus.Completed
            ? (parsed.CompletedDateTime ?? TodoJson.EncodeCompletedNow())
            : null;
        var updatedTaskValue = parsed with
        {
            Status = targetStatus,
            CompletedDateTime = nextCompletedDateTime,
        };

        var parentMutationId = Guid.NewGuid().ToString("D").ToLowerInvariant();
        var updatedParent = await ApplyMutationDraftLockedAsync(
            conn,
            tx,
            normalizedId,
            TodoRecordKind.Task,
            existing,
            new MutationDraft(TodoJson.SerializeTaskValue(updatedTaskValue)),
            localOnly,
            createdAtMs,
            nowIso,
            parentMutationId,
            dependsOnMutationId: null,
            cancellationToken).ConfigureAwait(false);

        StoredTodoRecord? spawnedRecord = null;
        if (!wasCompleted && targetStatus == TodoStatus.Completed && parsed.Recurrence is not null)
        {
            var successor = TodoRecurrenceEngine.ComputeSuccessorTask(normalizedId, parsed, today, uid);
            if (successor is not null)
            {
                var existingSuccessor = await GetRecordLockedAsync(conn, tx, successor.TaskId, cancellationToken).ConfigureAwait(false);
                if (existingSuccessor is null)
                {
                    var childJson = TodoJson.SerializeTaskValue(successor.Value);
                    spawnedRecord = await ApplyMutationDraftLockedAsync(
                        conn,
                        tx,
                        successor.TaskId,
                        TodoRecordKind.Task,
                        existing: null,
                        new MutationDraft(childJson),
                        localOnly,
                        createdAtMs + 1,
                        nowIso,
                        localOnly ? null : successor.MutationId,
                        dependsOnMutationId: localOnly ? null : parentMutationId,
                        cancellationToken).ConfigureAwait(false);
                }
            }
        }

        return new RecurringCompletionOutcome(updatedParent ?? existing, spawnedRecord)
        {
            NewlyCompleted = updatedParent is not null && !wasCompleted && targetStatus == TodoStatus.Completed,
        };
    }

    public Task<bool> DeleteListAndMoveTasksToInboxAsync(
        string listId,
        bool localOnly,
        long createdAtMs,
        string nowIso,
        CancellationToken cancellationToken = default) =>
        DeleteListAsync(listId, deleteTasks: false, localOnly, createdAtMs, nowIso, cancellationToken);

    public async Task<bool> DeleteListAsync(
        string listId,
        bool deleteTasks,
        bool localOnly,
        long createdAtMs,
        string nowIso,
        CancellationToken cancellationToken = default)
    {
        var normalizedListId = listId.Trim().ToLowerInvariant();
        await _dbLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var conn = await EnsureOpenAndMigratedLockedAsync(cancellationToken).ConfigureAwait(false);
            await using var tx = (SqliteTransaction)await conn.BeginTransactionAsync(cancellationToken).ConfigureAwait(false);

            var listRecord = await GetRecordLockedAsync(conn, tx, normalizedListId, cancellationToken).ConfigureAwait(false);
            if (listRecord is null || listRecord.Kind != TodoRecordKind.List || listRecord.DeletedAt is not null)
            {
                await tx.RollbackAsync(cancellationToken).ConfigureAwait(false);
                return false;
            }

            var allTasks = await LoadRecordsByKindLockedAsync(conn, tx, TodoRecordKind.Task, includeDeleted: false, cancellationToken).ConfigureAwait(false);
            var offset = 0L;

            foreach (var taskRecord in allTasks)
            {
                var taskValue = TodoJson.ParseTaskValue(taskRecord.ValueJson);
                if (taskValue is null || !string.Equals(taskValue.ListId, normalizedListId, StringComparison.OrdinalIgnoreCase))
                    continue;

                if (deleteTasks)
                {
                    await ApplyMutationDraftLockedAsync(
                        conn,
                        tx,
                        taskRecord.Id,
                        TodoRecordKind.Task,
                        taskRecord,
                        new MutationDraft(null, IsDelete: true),
                        localOnly,
                        createdAtMs + offset,
                        nowIso,
                        mutationIdOverride: null,
                        dependsOnMutationId: null,
                        cancellationToken).ConfigureAwait(false);
                }
                else
                {
                    var movedTask = taskValue with { ListId = null };
                    await ApplyMutationDraftLockedAsync(
                        conn,
                        tx,
                        taskRecord.Id,
                        TodoRecordKind.Task,
                        taskRecord,
                        new MutationDraft(TodoJson.SerializeTaskValue(movedTask)),
                        localOnly,
                        createdAtMs + offset,
                        nowIso,
                        mutationIdOverride: null,
                        dependsOnMutationId: null,
                        cancellationToken).ConfigureAwait(false);
                }
                offset++;
            }

            await ApplyMutationDraftLockedAsync(
                conn,
                tx,
                normalizedListId,
                TodoRecordKind.List,
                listRecord,
                new MutationDraft(null, IsDelete: true),
                localOnly,
                createdAtMs + offset,
                nowIso,
                mutationIdOverride: null,
                dependsOnMutationId: null,
                cancellationToken).ConfigureAwait(false);

            await tx.CommitAsync(cancellationToken).ConfigureAwait(false);
            return true;
        }
        finally
        {
            _dbLock.Release();
        }
    }

    public async Task<int> BatchDeleteTasksAsync(
        IReadOnlyList<string> taskIds,
        bool localOnly,
        long createdAtMs,
        string nowIso,
        CancellationToken cancellationToken = default)
    {
        var uniqueIds = taskIds
            .Where(id => !string.IsNullOrWhiteSpace(id))
            .Select(id => id.Trim().ToLowerInvariant())
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .ToList();
        if (uniqueIds.Count == 0)
            return 0;

        var deleted = 0;
        await _dbLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var conn = await EnsureOpenAndMigratedLockedAsync(cancellationToken).ConfigureAwait(false);
            await using var tx = (SqliteTransaction)await conn.BeginTransactionAsync(cancellationToken).ConfigureAwait(false);
            var offset = 0L;

            foreach (var taskId in uniqueIds)
            {
                var record = await GetRecordLockedAsync(conn, tx, taskId, cancellationToken).ConfigureAwait(false);
                if (record is null || record.Kind != TodoRecordKind.Task || record.DeletedAt is not null)
                    continue;

                await ApplyMutationDraftLockedAsync(
                    conn,
                    tx,
                    record.Id,
                    TodoRecordKind.Task,
                    record,
                    new MutationDraft(null, IsDelete: true),
                    localOnly,
                    createdAtMs + offset,
                    nowIso,
                    mutationIdOverride: null,
                    dependsOnMutationId: null,
                    cancellationToken).ConfigureAwait(false);
                deleted++;
                offset++;
            }

            await tx.CommitAsync(cancellationToken).ConfigureAwait(false);
            return deleted;
        }
        finally
        {
            _dbLock.Release();
        }
    }

    public async Task<int> BatchMoveTasksToListAsync(
        IReadOnlyList<string> taskIds,
        string? targetListId,
        bool localOnly,
        long createdAtMs,
        string nowIso,
        CancellationToken cancellationToken = default)
    {
        var uniqueIds = taskIds
            .Where(id => !string.IsNullOrWhiteSpace(id))
            .Select(id => id.Trim().ToLowerInvariant())
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .ToList();
        if (uniqueIds.Count == 0)
            return 0;

        var normalizedTarget = string.IsNullOrWhiteSpace(targetListId) ? null : targetListId.Trim().ToLowerInvariant();
        var moved = 0;
        await _dbLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var conn = await EnsureOpenAndMigratedLockedAsync(cancellationToken).ConfigureAwait(false);
            await using var tx = (SqliteTransaction)await conn.BeginTransactionAsync(cancellationToken).ConfigureAwait(false);

            if (normalizedTarget is not null)
            {
                var targetList = await GetRecordLockedAsync(conn, tx, normalizedTarget, cancellationToken).ConfigureAwait(false);
                if (targetList is null || targetList.Kind != TodoRecordKind.List || targetList.DeletedAt is not null)
                {
                    await tx.RollbackAsync(cancellationToken).ConfigureAwait(false);
                    return 0;
                }
            }

            var offset = 0L;
            foreach (var taskId in uniqueIds)
            {
                var record = await GetRecordLockedAsync(conn, tx, taskId, cancellationToken).ConfigureAwait(false);
                if (record is null || record.Kind != TodoRecordKind.Task || record.DeletedAt is not null)
                    continue;

                var taskValue = TodoJson.ParseTaskValue(record.ValueJson);
                if (taskValue is null)
                    continue;

                var currentListId = string.IsNullOrWhiteSpace(taskValue.ListId) ? null : taskValue.ListId.Trim().ToLowerInvariant();
                if (string.Equals(currentListId, normalizedTarget, StringComparison.OrdinalIgnoreCase))
                    continue;

                var updated = taskValue with { ListId = normalizedTarget };
                await ApplyMutationDraftLockedAsync(
                    conn,
                    tx,
                    record.Id,
                    TodoRecordKind.Task,
                    record,
                    new MutationDraft(TodoJson.SerializeTaskValue(updated)),
                    localOnly,
                    createdAtMs + offset,
                    nowIso,
                    mutationIdOverride: null,
                    dependsOnMutationId: null,
                    cancellationToken).ConfigureAwait(false);
                moved++;
                offset++;
            }

            await tx.CommitAsync(cancellationToken).ConfigureAwait(false);
            return moved;
        }
        finally
        {
            _dbLock.Release();
        }
    }

    internal async Task<bool> SaveTaskOrderAsync(
        IReadOnlyList<Repository.TodoTaskItem> tasks, IReadOnlyDictionary<string, double> updates,
        bool localOnly, long createdAtMs, string nowIso, CancellationToken cancellationToken)
    {
        await _dbLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var conn = await EnsureOpenAndMigratedLockedAsync(cancellationToken).ConfigureAwait(false);
            await using var tx = (SqliteTransaction)await conn.BeginTransactionAsync(cancellationToken).ConfigureAwait(false);
            foreach (var task in tasks)
            {
                var record = await GetRecordLockedAsync(conn, tx, task.Id, cancellationToken).ConfigureAwait(false);
                if (record is not { Kind: TodoRecordKind.Task, DeletedAt: null }
                    || record.Version != task.Version || record.UpdatedAt != task.UpdatedAt)
                    return false;
                if (!updates.TryGetValue(task.Id, out var order))
                    continue;
                var current = TodoJson.ParseTaskValue(record.ValueJson);
                if (current is null || current.IsCompleted)
                    return false;
                if (current.SortOrder == order)
                    continue;
                await ApplyMutationDraftLockedAsync(conn, tx, task.Id, TodoRecordKind.Task, record,
                    new MutationDraft(TodoJson.SerializeTaskValue(current with { SortOrder = order })),
                    localOnly, createdAtMs++, nowIso, mutationIdOverride: null, dependsOnMutationId: null,
                    cancellationToken).ConfigureAwait(false);
            }
            await tx.CommitAsync(cancellationToken).ConfigureAwait(false);
            return true;
        }
        finally
        {
            _dbLock.Release();
        }
    }

    public async Task<int> BatchSetTasksImportantAsync(
        IReadOnlyList<string> taskIds,
        bool important,
        bool localOnly,
        long createdAtMs,
        string nowIso,
        CancellationToken cancellationToken = default)
    {
        var uniqueIds = taskIds
            .Where(id => !string.IsNullOrWhiteSpace(id))
            .Select(id => id.Trim().ToLowerInvariant())
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .ToList();
        if (uniqueIds.Count == 0)
            return 0;

        var targetImportance = important ? TodoImportance.High : TodoImportance.Normal;
        var updatedCount = 0;
        await _dbLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var conn = await EnsureOpenAndMigratedLockedAsync(cancellationToken).ConfigureAwait(false);
            await using var tx = (SqliteTransaction)await conn.BeginTransactionAsync(cancellationToken).ConfigureAwait(false);
            var offset = 0L;

            foreach (var taskId in uniqueIds)
            {
                var record = await GetRecordLockedAsync(conn, tx, taskId, cancellationToken).ConfigureAwait(false);
                if (record is null || record.Kind != TodoRecordKind.Task || record.DeletedAt is not null)
                    continue;

                var taskValue = TodoJson.ParseTaskValue(record.ValueJson);
                if (taskValue is null || taskValue.IsImportant == important)
                    continue;

                var updated = taskValue with { Importance = targetImportance };
                await ApplyMutationDraftLockedAsync(
                    conn,
                    tx,
                    record.Id,
                    TodoRecordKind.Task,
                    record,
                    new MutationDraft(TodoJson.SerializeTaskValue(updated)),
                    localOnly,
                    createdAtMs + offset,
                    nowIso,
                    mutationIdOverride: null,
                    dependsOnMutationId: null,
                    cancellationToken).ConfigureAwait(false);
                updatedCount++;
                offset++;
            }

            await tx.CommitAsync(cancellationToken).ConfigureAwait(false);
            return updatedCount;
        }
        finally
        {
            _dbLock.Release();
        }
    }

    public async Task<int> BatchSetTasksCompletedAsync(
        IReadOnlyList<string> taskIds,
        bool completed,
        DateOnly today,
        string uid,
        bool localOnly,
        long createdAtMs,
        string nowIso,
        CancellationToken cancellationToken = default)
    {
        var uniqueIds = taskIds
            .Where(id => !string.IsNullOrWhiteSpace(id))
            .Select(id => id.Trim().ToLowerInvariant())
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .ToList();
        if (uniqueIds.Count == 0)
            return 0;

        var targetStatus = completed ? TodoStatus.Completed : TodoStatus.NotStarted;
        var updatedCount = 0;
        await _dbLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var conn = await EnsureOpenAndMigratedLockedAsync(cancellationToken).ConfigureAwait(false);
            await using var tx = (SqliteTransaction)await conn.BeginTransactionAsync(cancellationToken).ConfigureAwait(false);
            var offset = 0L;

            foreach (var taskId in uniqueIds)
            {
                var record = await GetRecordLockedAsync(conn, tx, taskId, cancellationToken).ConfigureAwait(false);
                if (record is null || record.Kind != TodoRecordKind.Task || record.DeletedAt is not null)
                    continue;

                var taskValue = TodoJson.ParseTaskValue(record.ValueJson);
                if (taskValue is null || taskValue.IsCompleted == completed)
                    continue;

                await CompleteTaskLockedAsync(
                    conn,
                    tx,
                    record.Id,
                    record,
                    taskValue,
                    wasCompleted: taskValue.IsCompleted,
                    targetStatus: targetStatus,
                    localOnly: localOnly,
                    today: today,
                    uid: uid,
                    createdAtMs: createdAtMs + offset,
                    nowIso: nowIso,
                    cancellationToken: cancellationToken).ConfigureAwait(false);
                updatedCount++;
                offset += 2;
            }

            await tx.CommitAsync(cancellationToken).ConfigureAwait(false);
            return updatedCount;
        }
        finally
        {
            _dbLock.Release();
        }
    }

    public async Task<int> BatchSetTasksMyDayAsync(
        IReadOnlyList<string> taskIds,
        bool inMyDay,
        DateOnly today,
        bool localOnly,
        long createdAtMs,
        string nowIso,
        CancellationToken cancellationToken = default)
    {
        var uniqueIds = taskIds
            .Where(id => !string.IsNullOrWhiteSpace(id))
            .Select(id => id.Trim().ToLowerInvariant())
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .ToList();
        if (uniqueIds.Count == 0)
            return 0;

        var todayKey = TodoJson.FormatDateKey(today);
        var updatedCount = 0;
        await _dbLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var conn = await EnsureOpenAndMigratedLockedAsync(cancellationToken).ConfigureAwait(false);
            await using var tx = (SqliteTransaction)await conn.BeginTransactionAsync(cancellationToken).ConfigureAwait(false);
            var offset = 0L;

            foreach (var taskId in uniqueIds)
            {
                var record = await GetRecordLockedAsync(conn, tx, taskId, cancellationToken).ConfigureAwait(false);
                if (record is null || record.Kind != TodoRecordKind.Task || record.DeletedAt is not null)
                    continue;

                var taskValue = TodoJson.ParseTaskValue(record.ValueJson);
                if (taskValue is null)
                    continue;

                var currentlyInMyDay = string.Equals(taskValue.MyDayDate, todayKey, StringComparison.Ordinal);
                if (currentlyInMyDay == inMyDay)
                    continue;

                var updated = taskValue with { MyDayDate = inMyDay ? todayKey : null };
                await ApplyMutationDraftLockedAsync(
                    conn,
                    tx,
                    record.Id,
                    TodoRecordKind.Task,
                    record,
                    new MutationDraft(TodoJson.SerializeTaskValue(updated)),
                    localOnly,
                    createdAtMs + offset,
                    nowIso,
                    mutationIdOverride: null,
                    dependsOnMutationId: null,
                    cancellationToken).ConfigureAwait(false);
                updatedCount++;
                offset++;
            }

            await tx.CommitAsync(cancellationToken).ConfigureAwait(false);
            return updatedCount;
        }
        finally
        {
            _dbLock.Release();
        }
    }

    public async Task<Dictionary<string, DateOnly?>> BatchUpdateTasksDueDateAsync(
        IReadOnlyList<string> taskIds,
        DateOnly? nextDueDate,
        bool onlyOverdue,
        DateOnly today,
        bool localOnly,
        long createdAtMs,
        string nowIso,
        CancellationToken cancellationToken = default)
    {
        var changed = new Dictionary<string, DateOnly?>(StringComparer.OrdinalIgnoreCase);
        var uniqueIds = taskIds
            .Where(id => !string.IsNullOrWhiteSpace(id))
            .Select(id => id.Trim().ToLowerInvariant())
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .ToList();
        if (uniqueIds.Count == 0)
            return changed;

        await _dbLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var conn = await EnsureOpenAndMigratedLockedAsync(cancellationToken).ConfigureAwait(false);
            await using var tx = (SqliteTransaction)await conn.BeginTransactionAsync(cancellationToken).ConfigureAwait(false);
            var offset = 0L;
            var nextDueDateTime = nextDueDate.HasValue ? TodoJson.EncodeDueDate(nextDueDate.Value) : null;

            foreach (var taskId in uniqueIds)
            {
                var record = await GetRecordLockedAsync(conn, tx, taskId, cancellationToken).ConfigureAwait(false);
                if (record is null || record.Kind != TodoRecordKind.Task || record.DeletedAt is not null)
                    continue;

                var taskValue = TodoJson.ParseTaskValue(record.ValueJson);
                if (taskValue is null)
                    continue;

                if (onlyOverdue)
                {
                    if (taskValue.IsCompleted || !taskValue.DueDate.HasValue || taskValue.DueDate.Value >= today)
                        continue;
                }

                var previousDue = taskValue.DueDate;
                var updatedValue = taskValue with { DueDateTime = nextDueDateTime };
                await ApplyMutationDraftLockedAsync(
                    conn,
                    tx,
                    record.Id,
                    TodoRecordKind.Task,
                    record,
                    new MutationDraft(TodoJson.SerializeTaskValue(updatedValue)),
                    localOnly,
                    createdAtMs + offset,
                    nowIso,
                    mutationIdOverride: null,
                    dependsOnMutationId: null,
                    cancellationToken).ConfigureAwait(false);
                changed[record.Id] = previousDue;
                offset++;
            }

            await tx.CommitAsync(cancellationToken).ConfigureAwait(false);
            return changed;
        }
        finally
        {
            _dbLock.Release();
        }
    }

    public async Task<int> RestoreTasksDueDatesAsync(
        IReadOnlyDictionary<string, DateOnly?> previousByTaskId,
        bool localOnly,
        long createdAtMs,
        string nowIso,
        CancellationToken cancellationToken = default)
    {
        if (previousByTaskId.Count == 0)
            return 0;

        await _dbLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var conn = await EnsureOpenAndMigratedLockedAsync(cancellationToken).ConfigureAwait(false);
            await using var tx = (SqliteTransaction)await conn.BeginTransactionAsync(cancellationToken).ConfigureAwait(false);
            var offset = 0L;
            var restored = 0;

            foreach (var (rawId, previousDue) in previousByTaskId)
            {
                if (string.IsNullOrWhiteSpace(rawId))
                    continue;
                var taskId = rawId.Trim().ToLowerInvariant();
                var record = await GetRecordLockedAsync(conn, tx, taskId, cancellationToken).ConfigureAwait(false);
                if (record is null || record.Kind != TodoRecordKind.Task || record.DeletedAt is not null)
                    continue;

                var taskValue = TodoJson.ParseTaskValue(record.ValueJson);
                if (taskValue is null)
                    continue;

                var restoredDueDateTime = previousDue.HasValue ? TodoJson.EncodeDueDate(previousDue.Value) : null;
                var updatedValue = taskValue with { DueDateTime = restoredDueDateTime };
                await ApplyMutationDraftLockedAsync(
                    conn,
                    tx,
                    record.Id,
                    TodoRecordKind.Task,
                    record,
                    new MutationDraft(TodoJson.SerializeTaskValue(updatedValue)),
                    localOnly,
                    createdAtMs + offset,
                    nowIso,
                    mutationIdOverride: null,
                    dependsOnMutationId: null,
                    cancellationToken).ConfigureAwait(false);
                restored++;
                offset++;
            }

            await tx.CommitAsync(cancellationToken).ConfigureAwait(false);
            return restored;
        }
        finally
        {
            _dbLock.Release();
        }
    }

    public async Task<PullApplyResult> ApplyPullBatchAsync(
        IReadOnlyList<SyncRecord> records,
        string nextCursor,
        CancellationToken cancellationToken = default)
    {
        await _dbLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var conn = await EnsureOpenAndMigratedLockedAsync(cancellationToken).ConfigureAwait(false);
            await using var tx = (SqliteTransaction)await conn.BeginTransactionAsync(cancellationToken).ConfigureAwait(false);

            var pendingIds = await LoadPendingRecordIdsAsync(conn, tx, cancellationToken).ConfigureAwait(false);
            var previousCursor = await GetMetaLockedAsync(conn, tx, SyncCursorKey, cancellationToken).ConfigureAwait(false) ?? "0";

            var (applied, skipped) = await ApplyPulledRecordsLockedAsync(conn, tx, records, pendingIds, cancellationToken).ConfigureAwait(false);

            // Hold cursor before any skipped record so remote updates are re-fetched once local outbox drains.
            var effectiveCursor = skipped == 0 ? nextCursor : previousCursor;
            await SetMetaLockedAsync(conn, tx, SyncCursorKey, effectiveCursor, cancellationToken).ConfigureAwait(false);

            await tx.CommitAsync(cancellationToken).ConfigureAwait(false);
            return new PullApplyResult(applied, skipped, effectiveCursor);
        }
        finally
        {
            _dbLock.Release();
        }
    }

    public async Task<(int AppliedCount, int SkippedCount)> ApplyPulledRecordsAndUpdateMetaAsync(
        IReadOnlyList<SyncRecord> records,
        string cursorOnNoSkip,
        string currentPersistedCursor,
        bool alreadyEncounteredSkipped,
        long syncedAtMs,
        CancellationToken cancellationToken = default)
    {
        await _dbLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var conn = await EnsureOpenAndMigratedLockedAsync(cancellationToken).ConfigureAwait(false);
            await using var tx = (SqliteTransaction)await conn.BeginTransactionAsync(cancellationToken).ConfigureAwait(false);

            var pendingIds = await LoadPendingRecordIdsAsync(conn, tx, cancellationToken).ConfigureAwait(false);
            var (applied, skipped) = await ApplyPulledRecordsLockedAsync(conn, tx, records, pendingIds, cancellationToken).ConfigureAwait(false);

            var effectiveCursor = (alreadyEncounteredSkipped || skipped > 0)
                ? currentPersistedCursor
                : cursorOnNoSkip;
            await SetMetaLockedAsync(conn, tx, SyncCursorKey, effectiveCursor, cancellationToken).ConfigureAwait(false);
            await SetMetaLockedAsync(conn, tx, LastSyncedAtKey, syncedAtMs.ToString(CultureInfo.InvariantCulture), cancellationToken).ConfigureAwait(false);

            await tx.CommitAsync(cancellationToken).ConfigureAwait(false);
            return (applied, skipped);
        }
        finally
        {
            _dbLock.Release();
        }
    }

    public async Task<(int AppliedCount, int SkippedCount)> ApplyPulledRecordsSkippingPendingAsync(
        IReadOnlyList<SyncRecord> records,
        CancellationToken cancellationToken = default)
    {
        await _dbLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var conn = await EnsureOpenAndMigratedLockedAsync(cancellationToken).ConfigureAwait(false);
            await using var tx = (SqliteTransaction)await conn.BeginTransactionAsync(cancellationToken).ConfigureAwait(false);

            var pendingIds = await LoadPendingRecordIdsAsync(conn, tx, cancellationToken).ConfigureAwait(false);
            var result = await ApplyPulledRecordsLockedAsync(conn, tx, records, pendingIds, cancellationToken).ConfigureAwait(false);

            await tx.CommitAsync(cancellationToken).ConfigureAwait(false);
            return result;
        }
        finally
        {
            _dbLock.Release();
        }
    }

    public async Task<bool> UpsertAuthoritativeRecordAsync(
        SyncRecord serverRecord,
        CancellationToken cancellationToken = default)
    {
        await _dbLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var conn = await EnsureOpenAndMigratedLockedAsync(cancellationToken).ConfigureAwait(false);
            await using var tx = (SqliteTransaction)await conn.BeginTransactionAsync(cancellationToken).ConfigureAwait(false);

            var normalizedId = serverRecord.Id.ToLowerInvariant();
            var pendingIds = await LoadPendingRecordIdsAsync(conn, tx, cancellationToken).ConfigureAwait(false);
            if (pendingIds.Contains(normalizedId))
            {
                await tx.RollbackAsync(cancellationToken).ConfigureAwait(false);
                return false;
            }

            var valueJson = serverRecord.Value is { } v && v.ValueKind != System.Text.Json.JsonValueKind.Null
                ? v.GetRawText()
                : null;
            await UpsertRecordAsync(
                conn,
                tx,
                new StoredTodoRecord(normalizedId, serverRecord.Kind, serverRecord.Version, valueJson, serverRecord.UpdatedAt, serverRecord.DeletedAt, serverRecord.CreatedAt, serverRecord.LastActivityAt),
                cancellationToken).ConfigureAwait(false);

            await tx.CommitAsync(cancellationToken).ConfigureAwait(false);
            return true;
        }
        finally
        {
            _dbLock.Release();
        }
    }

    public async Task ConfirmMutationAsync(
        string mutationId,
        SyncRecord serverRecord,
        CancellationToken cancellationToken = default)
    {
        await _dbLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var conn = await EnsureOpenAndMigratedLockedAsync(cancellationToken).ConfigureAwait(false);
            await using var tx = (SqliteTransaction)await conn.BeginTransactionAsync(cancellationToken).ConfigureAwait(false);

            var deleted = await DeleteOutboxByMutationIdLockedAsync(conn, tx, mutationId, cancellationToken).ConfigureAwait(false);

            var normalizedId = serverRecord.Id.ToLowerInvariant();
            if (await HasPendingOutboxForRecordLockedAsync(conn, tx, normalizedId, cancellationToken).ConfigureAwait(false))
            {
                await RebasePendingOutboxAndRecordVersionLockedAsync(
                    conn,
                    tx,
                    normalizedId,
                    serverRecord.Version,
                    cancellationToken).ConfigureAwait(false);
            }
            else if (deleted > 0)
            {
                var valueJson = serverRecord.Value is { } v && v.ValueKind != System.Text.Json.JsonValueKind.Null
                    ? v.GetRawText()
                    : null;
                await UpsertRecordAsync(
                    conn,
                    tx,
                    new StoredTodoRecord(normalizedId, serverRecord.Kind, serverRecord.Version, valueJson, serverRecord.UpdatedAt, serverRecord.DeletedAt, serverRecord.CreatedAt, serverRecord.LastActivityAt),
                    cancellationToken).ConfigureAwait(false);
            }
            else
            {
                var local = await GetRecordLockedAsync(conn, tx, normalizedId, cancellationToken).ConfigureAwait(false);
                if (local is null && serverRecord.DeletedAt is null)
                {
                    // An unpublished local task was deleted while its create mutation was in flight.
                    // Write a tombstone and enqueue a delete mutation instead of resurrecting it.
                    var deleteAt = TodoJson.Iso8601NowString(DateTimeOffset.UtcNow);
                    var tombstone = new StoredTodoRecord(
                        normalizedId,
                        serverRecord.Kind,
                        serverRecord.Version,
                        null,
                        deleteAt,
                        deleteAt,
                        local?.CreatedAt ?? serverRecord.CreatedAt);
                    await UpsertRecordAsync(conn, tx, tombstone, cancellationToken).ConfigureAwait(false);
                    await InsertOutboxLockedAsync(
                        conn,
                        tx,
                        new OutboxMutation(
                            Guid.NewGuid().ToString("D").ToLowerInvariant(),
                            normalizedId,
                            serverRecord.Kind,
                            serverRecord.Version,
                            null,
                            false,
                            DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()),
                        cancellationToken).ConfigureAwait(false);
                }
                else if (local is not null)
                {
                    var valueJson = serverRecord.Value is { } v && v.ValueKind != System.Text.Json.JsonValueKind.Null
                        ? v.GetRawText()
                        : null;
                    await UpsertRecordAsync(
                        conn,
                        tx,
                        new StoredTodoRecord(normalizedId, serverRecord.Kind, serverRecord.Version, valueJson, serverRecord.UpdatedAt, serverRecord.DeletedAt, serverRecord.CreatedAt ?? local.CreatedAt, serverRecord.LastActivityAt),
                        cancellationToken).ConfigureAwait(false);
                }
            }

            await tx.CommitAsync(cancellationToken).ConfigureAwait(false);
        }
        finally
        {
            _dbLock.Release();
        }
    }

    public async Task RecordMutationAttemptAsync(
        string mutationId,
        string? lastError,
        CancellationToken cancellationToken = default)
    {
        await _dbLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var conn = await EnsureOpenAndMigratedLockedAsync(cancellationToken).ConfigureAwait(false);
            await using var cmd = conn.CreateCommand();
            cmd.CommandText = """
                UPDATE outbox
                SET attempts = attempts + 1,
                    last_error = $lastError
                WHERE mutation_id = $mutationId;
                """;
            cmd.Parameters.AddWithValue("$mutationId", mutationId);
            cmd.Parameters.AddWithValue("$lastError", (object?)lastError ?? DBNull.Value);
            await cmd.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
        }
        finally
        {
            _dbLock.Release();
        }
    }

    public async Task ReconcileQuotaRejectedMutationAsync(
        string mutationId,
        string? lastError,
        CancellationToken cancellationToken = default)
    {
        await _dbLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var conn = await EnsureOpenAndMigratedLockedAsync(cancellationToken).ConfigureAwait(false);
            await using var tx = (SqliteTransaction)await conn.BeginTransactionAsync(cancellationToken).ConfigureAwait(false);

            OutboxMutation? rejected = null;
            await using (var selectCmd = conn.CreateCommand())
            {
                selectCmd.Transaction = tx;
                selectCmd.CommandText = """
                    SELECT mutation_id, record_id, kind, base_version, payload_json, remove_group, created_at_ms, attempts, last_error, depends_on_mutation_id, dispatched
                    FROM outbox
                    WHERE mutation_id = $mutationId
                    LIMIT 1;
                    """;
                selectCmd.Parameters.AddWithValue("$mutationId", mutationId);
                await using var reader = await selectCmd.ExecuteReaderAsync(cancellationToken).ConfigureAwait(false);
                if (await reader.ReadAsync(cancellationToken).ConfigureAwait(false))
                    rejected = ReadOutboxMutation(reader);
            }

            if (rejected is null)
            {
                await tx.CommitAsync(cancellationToken).ConfigureAwait(false);
                return;
            }

            if (rejected.BaseVersion == 0 && rejected.PayloadJson is not null)
            {
                var successor = await LoadOutboxByDispatchedForRecordLockedAsync(
                    conn,
                    tx,
                    rejected.RecordId,
                    dispatched: false,
                    cancellationToken).ConfigureAwait(false);

                if (successor is { PayloadJson: null })
                {
                    await DeleteOutboxForRecordLockedAsync(conn, tx, rejected.RecordId, cancellationToken).ConfigureAwait(false);
                    await DeleteRecordPhysicalLockedAsync(conn, tx, rejected.RecordId, cancellationToken).ConfigureAwait(false);
                    await tx.CommitAsync(cancellationToken).ConfigureAwait(false);
                    return;
                }

                if (successor is { PayloadJson: not null })
                {
                    await DeleteOutboxByMutationIdLockedAsync(conn, tx, mutationId, cancellationToken).ConfigureAwait(false);
                    await IncrementOutboxAttemptLockedAsync(conn, tx, successor.MutationId, lastError, cancellationToken).ConfigureAwait(false);
                    await tx.CommitAsync(cancellationToken).ConfigureAwait(false);
                    return;
                }

                await using var resetCmd = conn.CreateCommand();
                resetCmd.Transaction = tx;
                resetCmd.CommandText = """
                    UPDATE outbox
                    SET dispatched = 0,
                        attempts = attempts + 1,
                        last_error = $lastError
                    WHERE mutation_id = $mutationId;
                    """;
                resetCmd.Parameters.AddWithValue("$mutationId", mutationId);
                resetCmd.Parameters.AddWithValue("$lastError", (object?)lastError ?? DBNull.Value);
                await resetCmd.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
                await tx.CommitAsync(cancellationToken).ConfigureAwait(false);
                return;
            }

            await IncrementOutboxAttemptLockedAsync(conn, tx, mutationId, lastError, cancellationToken).ConfigureAwait(false);
            await tx.CommitAsync(cancellationToken).ConfigureAwait(false);
        }
        finally
        {
            _dbLock.Release();
        }
    }

    public async Task MarkMutationDispatchedAsync(string mutationId, CancellationToken cancellationToken = default)
    {
        await _dbLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var conn = await EnsureOpenAndMigratedLockedAsync(cancellationToken).ConfigureAwait(false);
            await using var cmd = conn.CreateCommand();
            cmd.CommandText = "UPDATE outbox SET dispatched = 1 WHERE mutation_id = $mutationId;";
            cmd.Parameters.AddWithValue("$mutationId", mutationId);
            await cmd.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
        }
        finally
        {
            _dbLock.Release();
        }
    }

    public async Task<bool> RebasePendingOutboxMutationAsync(
        string mutationId,
        long serverVersion,
        CancellationToken cancellationToken = default)
    {
        await _dbLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var conn = await EnsureOpenAndMigratedLockedAsync(cancellationToken).ConfigureAwait(false);
            await using var tx = (SqliteTransaction)await conn.BeginTransactionAsync(cancellationToken).ConfigureAwait(false);

            string? recordId = null;
            await using (var findCmd = conn.CreateCommand())
            {
                findCmd.Transaction = tx;
                findCmd.CommandText = "SELECT record_id FROM outbox WHERE mutation_id = $mutationId LIMIT 1;";
                findCmd.Parameters.AddWithValue("$mutationId", mutationId);
                recordId = await findCmd.ExecuteScalarAsync(cancellationToken).ConfigureAwait(false) as string;
            }

            if (string.IsNullOrWhiteSpace(recordId))
            {
                await tx.CommitAsync(cancellationToken).ConfigureAwait(false);
                return false;
            }

            int updatedOutbox;
            await using (var outboxCmd = conn.CreateCommand())
            {
                outboxCmd.Transaction = tx;
                outboxCmd.CommandText = """
                    UPDATE outbox
                    SET base_version = $ver
                    WHERE mutation_id = $mutationId AND base_version < $ver;
                    """;
                outboxCmd.Parameters.AddWithValue("$ver", serverVersion);
                outboxCmd.Parameters.AddWithValue("$mutationId", mutationId);
                updatedOutbox = await outboxCmd.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
            }

            if (updatedOutbox > 0)
            {
                await using var recordCmd = conn.CreateCommand();
                recordCmd.Transaction = tx;
                recordCmd.CommandText = """
                    UPDATE records
                    SET version = $ver
                    WHERE id = $recordId AND version < $ver;
                    """;
                recordCmd.Parameters.AddWithValue("$ver", serverVersion);
                recordCmd.Parameters.AddWithValue("$recordId", recordId.ToLowerInvariant());
                await recordCmd.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
            }

            await tx.CommitAsync(cancellationToken).ConfigureAwait(false);
            return updatedOutbox > 0;
        }
        finally
        {
            _dbLock.Release();
        }
    }

    public async Task<bool> ResolveDroppedMutationAsync(
        string mutationId,
        SyncRecord? conflictRecord,
        string? deleteRecordId,
        bool resetCursor,
        bool cancelDependents,
        CancellationToken cancellationToken = default)
    {
        await _dbLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var conn = await EnsureOpenAndMigratedLockedAsync(cancellationToken).ConfigureAwait(false);
            await using var tx = (SqliteTransaction)await conn.BeginTransactionAsync(cancellationToken).ConfigureAwait(false);

            var deletedRows = await DeleteOutboxByMutationIdLockedAsync(conn, tx, mutationId, cancellationToken).ConfigureAwait(false);
            if (deletedRows == 0)
            {
                await tx.CommitAsync(cancellationToken).ConfigureAwait(false);
                return false;
            }

            if (cancelDependents)
            {
                var dependentRecordIds = new List<string>();
                await using (var selectCmd = conn.CreateCommand())
                {
                    selectCmd.Transaction = tx;
                    selectCmd.CommandText = "SELECT record_id FROM outbox WHERE depends_on_mutation_id = $depId;";
                    selectCmd.Parameters.AddWithValue("$depId", mutationId);
                    await using var reader = await selectCmd.ExecuteReaderAsync(cancellationToken).ConfigureAwait(false);
                    while (await reader.ReadAsync(cancellationToken).ConfigureAwait(false))
                    {
                        dependentRecordIds.Add(reader.GetString(0));
                    }
                }

                await using (var delDepOutbox = conn.CreateCommand())
                {
                    delDepOutbox.Transaction = tx;
                    delDepOutbox.CommandText = "DELETE FROM outbox WHERE depends_on_mutation_id = $depId;";
                    delDepOutbox.Parameters.AddWithValue("$depId", mutationId);
                    await delDepOutbox.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
                }

                foreach (var depRecordId in dependentRecordIds)
                {
                    await DeleteRecordIfUnpublishedLockedAsync(conn, tx, depRecordId, cancellationToken).ConfigureAwait(false);
                }
            }

            var hasMorePending = !string.IsNullOrWhiteSpace(conflictRecord?.Id ?? deleteRecordId)
                && await HasPendingOutboxForRecordLockedAsync(
                    conn,
                    tx,
                    (conflictRecord?.Id ?? deleteRecordId)!.Trim().ToLowerInvariant(),
                    cancellationToken).ConfigureAwait(false);

            if (hasMorePending)
            {
                // Leave pending follow-up edits/deletes untouched at their existing base_version
                // so normal replay/409 handling resolves conflicts without silently overwriting remote state.
            }
            else if (conflictRecord is not null)
            {
                var valueJson = conflictRecord.Value is { } v && v.ValueKind != System.Text.Json.JsonValueKind.Null
                    ? v.GetRawText()
                    : null;
                await UpsertRecordAsync(
                    conn,
                    tx,
                    new StoredTodoRecord(
                        conflictRecord.Id.ToLowerInvariant(),
                        conflictRecord.Kind,
                        conflictRecord.Version,
                        valueJson,
                        conflictRecord.UpdatedAt,
                        conflictRecord.DeletedAt,
                        conflictRecord.CreatedAt,
                        conflictRecord.LastActivityAt),
                    cancellationToken).ConfigureAwait(false);
            }
            else if (!string.IsNullOrWhiteSpace(deleteRecordId))
            {
                await DeleteRecordPhysicalLockedAsync(conn, tx, deleteRecordId.ToLowerInvariant(), cancellationToken).ConfigureAwait(false);
            }

            if (resetCursor)
                await SetMetaLockedAsync(conn, tx, SyncCursorKey, "0", cancellationToken).ConfigureAwait(false);

            await tx.CommitAsync(cancellationToken).ConfigureAwait(false);
            return deletedRows > 0;
        }
        finally
        {
            _dbLock.Release();
        }
    }

    public async Task<string> GetCursorAsync(CancellationToken cancellationToken = default)
    {
        await _dbLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var conn = await EnsureOpenAndMigratedLockedAsync(cancellationToken).ConfigureAwait(false);
            return await GetMetaLockedAsync(conn, null, SyncCursorKey, cancellationToken).ConfigureAwait(false) ?? "0";
        }
        finally
        {
            _dbLock.Release();
        }
    }

    public async Task<long?> GetLastSyncedAtAsync(CancellationToken cancellationToken = default)
    {
        await _dbLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var conn = await EnsureOpenAndMigratedLockedAsync(cancellationToken).ConfigureAwait(false);
            var raw = await GetMetaLockedAsync(conn, null, LastSyncedAtKey, cancellationToken).ConfigureAwait(false);
            return long.TryParse(raw, NumberStyles.Integer, CultureInfo.InvariantCulture, out var ms) ? ms : null;
        }
        finally
        {
            _dbLock.Release();
        }
    }

    public async Task UpdateSyncMetaAsync(string cursor, long lastSyncedAtMs, CancellationToken cancellationToken = default)
    {
        await _dbLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var conn = await EnsureOpenAndMigratedLockedAsync(cancellationToken).ConfigureAwait(false);
            await using var tx = (SqliteTransaction)await conn.BeginTransactionAsync(cancellationToken).ConfigureAwait(false);
            await SetMetaLockedAsync(conn, tx, SyncCursorKey, cursor, cancellationToken).ConfigureAwait(false);
            await SetMetaLockedAsync(conn, tx, LastSyncedAtKey, lastSyncedAtMs.ToString(CultureInfo.InvariantCulture), cancellationToken).ConfigureAwait(false);
            await tx.CommitAsync(cancellationToken).ConfigureAwait(false);
        }
        finally
        {
            _dbLock.Release();
        }
    }

    public async Task<SnapshotInputs> LoadSnapshotInputsAsync(string groupPrefsMetaKey, CancellationToken cancellationToken = default)
    {
        await _dbLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var conn = await EnsureOpenAndMigratedLockedAsync(cancellationToken).ConfigureAwait(false);
            var readSeq = ++_snapshotReadSequence;
            var records = await LoadRecordsByKindLockedAsync(conn, null, kindFilter: null, includeDeleted: false, cancellationToken).ConfigureAwait(false);

            int outboxCount;
            await using (var countCmd = conn.CreateCommand())
            {
                countCmd.CommandText = "SELECT COUNT(*) FROM outbox;";
                var rawCount = await countCmd.ExecuteScalarAsync(cancellationToken).ConfigureAwait(false);
                outboxCount = rawCount is long l ? (int)l : Convert.ToInt32(rawCount, CultureInfo.InvariantCulture);
            }

            string cursor = "0";
            long? lastSyncedAtMs = null;
            string? groupPrefsJson = null;

            await using (var metaCmd = conn.CreateCommand())
            {
                metaCmd.CommandText = """
                    SELECT key, value
                    FROM sync_meta
                    WHERE key IN ($cursorKey, $lastSyncedKey, $groupPrefsKey);
                    """;
                metaCmd.Parameters.AddWithValue("$cursorKey", SyncCursorKey);
                metaCmd.Parameters.AddWithValue("$lastSyncedKey", LastSyncedAtKey);
                metaCmd.Parameters.AddWithValue("$groupPrefsKey", groupPrefsMetaKey);

                await using var reader = await metaCmd.ExecuteReaderAsync(cancellationToken).ConfigureAwait(false);
                while (await reader.ReadAsync(cancellationToken).ConfigureAwait(false))
                {
                    var key = reader.GetString(0);
                    var value = reader.GetString(1);
                    if (string.Equals(key, SyncCursorKey, StringComparison.Ordinal))
                        cursor = value;
                    else if (string.Equals(key, LastSyncedAtKey, StringComparison.Ordinal))
                        lastSyncedAtMs = long.TryParse(value, NumberStyles.Integer, CultureInfo.InvariantCulture, out var ms) ? ms : null;
                    else if (string.Equals(key, groupPrefsMetaKey, StringComparison.Ordinal))
                        groupPrefsJson = value;
                }
            }

            return new SnapshotInputs(records, outboxCount, cursor, lastSyncedAtMs, groupPrefsJson, readSeq);
        }
        finally
        {
            _dbLock.Release();
        }
    }

    public async Task<HashSet<string>> GetAllRecordIdsAsync(CancellationToken cancellationToken = default)
    {
        await _dbLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var conn = await EnsureOpenAndMigratedLockedAsync(cancellationToken).ConfigureAwait(false);
            var ids = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            await using var cmd = conn.CreateCommand();
            cmd.CommandText = "SELECT id FROM records;";
            await using var reader = await cmd.ExecuteReaderAsync(cancellationToken).ConfigureAwait(false);
            while (await reader.ReadAsync(cancellationToken).ConfigureAwait(false))
            {
                ids.Add(reader.GetString(0));
            }
            return ids;
        }
        finally
        {
            _dbLock.Release();
        }
    }

    public async Task<OutboxMutation?> ClaimNextOutboxMutationAsync(
        IReadOnlyCollection<string>? excludedRecordIds = null,
        CancellationToken cancellationToken = default)
    {
        await _dbLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var conn = await EnsureOpenAndMigratedLockedAsync(cancellationToken).ConfigureAwait(false);
            await using var tx = (SqliteTransaction)await conn.BeginTransactionAsync(cancellationToken).ConfigureAwait(false);

            OutboxMutation? candidate = null;
            await using (var selectCmd = conn.CreateCommand())
            {
                selectCmd.Transaction = tx;
                selectCmd.CommandText = """
                    SELECT mutation_id, record_id, kind, base_version, payload_json, remove_group, created_at_ms, attempts, last_error, depends_on_mutation_id, dispatched
                    FROM outbox
                    ORDER BY created_at_ms ASC;
                    """;
                await using var reader = await selectCmd.ExecuteReaderAsync(cancellationToken).ConfigureAwait(false);
                while (await reader.ReadAsync(cancellationToken).ConfigureAwait(false))
                {
                    var recordId = reader.GetString(1);
                    if (excludedRecordIds is not null && excludedRecordIds.Contains(recordId))
                        continue;

                    candidate = ReadOutboxMutation(reader);
                    break;
                }
            }

            if (candidate is null)
            {
                await tx.CommitAsync(cancellationToken).ConfigureAwait(false);
                return null;
            }

            if (!candidate.Dispatched)
            {
                await using var markCmd = conn.CreateCommand();
                markCmd.Transaction = tx;
                markCmd.CommandText = "UPDATE outbox SET dispatched = 1 WHERE mutation_id = $mutationId;";
                markCmd.Parameters.AddWithValue("$mutationId", candidate.MutationId);
                await markCmd.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
                candidate = candidate with { Dispatched = true };
            }

            await tx.CommitAsync(cancellationToken).ConfigureAwait(false);
            return candidate;
        }
        finally
        {
            _dbLock.Release();
        }
    }

    public async Task<OutboxMutation?> GetNextOutboxMutationAsync(
        IReadOnlyCollection<string>? excludedRecordIds = null,
        CancellationToken cancellationToken = default)
    {
        await _dbLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var conn = await EnsureOpenAndMigratedLockedAsync(cancellationToken).ConfigureAwait(false);
            await using var cmd = conn.CreateCommand();
            cmd.CommandText = """
                SELECT mutation_id, record_id, kind, base_version, payload_json, remove_group, created_at_ms, attempts, last_error, depends_on_mutation_id, dispatched
                FROM outbox
                ORDER BY created_at_ms ASC;
                """;

            await using var reader = await cmd.ExecuteReaderAsync(cancellationToken).ConfigureAwait(false);
            while (await reader.ReadAsync(cancellationToken).ConfigureAwait(false))
            {
                var recordId = reader.GetString(1);
                if (excludedRecordIds is not null && excludedRecordIds.Contains(recordId))
                    continue;

                return ReadOutboxMutation(reader);
            }

            return null;
        }
        finally
        {
            _dbLock.Release();
        }
    }

    public async Task<IReadOnlyList<StoredTodoRecord>> GetAllRecordsAsync(bool includeDeleted = false, CancellationToken cancellationToken = default)
    {
        await _dbLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var conn = await EnsureOpenAndMigratedLockedAsync(cancellationToken).ConfigureAwait(false);
            return await LoadRecordsByKindLockedAsync(conn, null, kindFilter: null, includeDeleted, cancellationToken).ConfigureAwait(false);
        }
        finally
        {
            _dbLock.Release();
        }
    }

    public async Task<IReadOnlyList<OutboxMutation>> GetOutboxAsync(CancellationToken cancellationToken = default)
    {
        await _dbLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var conn = await EnsureOpenAndMigratedLockedAsync(cancellationToken).ConfigureAwait(false);
            await using var cmd = conn.CreateCommand();
            cmd.CommandText = """
                SELECT mutation_id, record_id, kind, base_version, payload_json, remove_group, created_at_ms, attempts, last_error, depends_on_mutation_id, dispatched
                FROM outbox
                ORDER BY created_at_ms ASC;
                """;

            var items = new List<OutboxMutation>();
            await using var reader = await cmd.ExecuteReaderAsync(cancellationToken).ConfigureAwait(false);
            while (await reader.ReadAsync(cancellationToken).ConfigureAwait(false))
            {
                items.Add(ReadOutboxMutation(reader));
            }

            return items;
        }
        finally
        {
            _dbLock.Release();
        }
    }

    private static OutboxMutation ReadOutboxMutation(SqliteDataReader reader) =>
        new(
            MutationId: reader.GetString(0),
            RecordId: reader.GetString(1),
            Kind: string.Equals(reader.GetString(2), "list", StringComparison.Ordinal) ? TodoRecordKind.List : TodoRecordKind.Task,
            BaseVersion: reader.GetInt64(3),
            PayloadJson: reader.IsDBNull(4) ? null : reader.GetString(4),
            RemoveGroup: reader.GetInt64(5) != 0,
            CreatedAtMs: reader.GetInt64(6),
            Attempts: reader.GetInt32(7),
            LastError: reader.IsDBNull(8) ? null : reader.GetString(8),
            DependsOnMutationId: reader.IsDBNull(9) ? null : reader.GetString(9),
            Dispatched: reader.GetInt64(10) != 0);

    private async Task<StoredTodoRecord?> ApplyMutationDraftLockedAsync(
        SqliteConnection conn,
        SqliteTransaction tx,
        string normalizedId,
        TodoRecordKind kind,
        StoredTodoRecord? existing,
        MutationDraft draft,
        bool localOnly,
        long createdAtMs,
        string nowIso,
        string? mutationIdOverride,
        string? dependsOnMutationId,
        CancellationToken cancellationToken)
    {
        var dispatchedPending = await LoadOutboxByDispatchedForRecordLockedAsync(conn, tx, normalizedId, dispatched: true, cancellationToken).ConfigureAwait(false);
        var undispatchedPending = await LoadOutboxByDispatchedForRecordLockedAsync(conn, tx, normalizedId, dispatched: false, cancellationToken).ConfigureAwait(false);
        var baseVersion = dispatchedPending?.BaseVersion ?? undispatchedPending?.BaseVersion ?? existing?.Version ?? 0L;
        var effectiveCreatedAtMs = dispatchedPending is not null
            ? Math.Max(createdAtMs, dispatchedPending.CreatedAtMs + 1)
            : createdAtMs;

        if (draft.IsDelete)
        {
            if (localOnly || (baseVersion == 0 && (existing is null || (existing.Version == 0 && existing.DeletedAt is null)) && dispatchedPending is null))
            {
                await DeleteOutboxForRecordLockedAsync(conn, tx, normalizedId, cancellationToken).ConfigureAwait(false);
                await DeleteRecordPhysicalLockedAsync(conn, tx, normalizedId, cancellationToken).ConfigureAwait(false);
                return null;
            }

            var tombstone = new StoredTodoRecord(normalizedId, kind, baseVersion, null, nowIso, nowIso, existing?.CreatedAt);
            await UpsertRecordAsync(conn, tx, tombstone, cancellationToken).ConfigureAwait(false);
            await DeleteUndispatchedOutboxForRecordLockedAsync(conn, tx, normalizedId, cancellationToken).ConfigureAwait(false);

            if (dispatchedPending is not { PayloadJson: null })
            {
                var mutationId = mutationIdOverride ?? Guid.NewGuid().ToString("D").ToLowerInvariant();
                await InsertOutboxLockedAsync(
                    conn,
                    tx,
                    new OutboxMutation(
                        mutationId,
                        normalizedId,
                        kind,
                        baseVersion,
                        null,
                        false,
                        effectiveCreatedAtMs,
                        DependsOnMutationId: dependsOnMutationId ?? undispatchedPending?.DependsOnMutationId),
                    cancellationToken).ConfigureAwait(false);
            }
            return tombstone;
        }

        var activityAt = kind == TodoRecordKind.Task && existing?.ValueJson is { } prior
            && draft.ValueJson is { } next && TodoJson.HasSameActivity(prior, next)
                ? existing.LastActivityAt ?? existing.UpdatedAt
                : null;
        var nextRecord = new StoredTodoRecord(normalizedId, kind, baseVersion, draft.ValueJson, nowIso, null,
            existing is null ? nowIso : existing.CreatedAt, activityAt);
        await UpsertRecordAsync(conn, tx, nextRecord, cancellationToken).ConfigureAwait(false);

        if (!localOnly)
        {
            await DeleteUndispatchedOutboxForRecordLockedAsync(conn, tx, normalizedId, cancellationToken).ConfigureAwait(false);
            var mutationId = mutationIdOverride ?? Guid.NewGuid().ToString("D").ToLowerInvariant();
            await InsertOutboxLockedAsync(
                conn,
                tx,
                new OutboxMutation(
                    mutationId,
                    normalizedId,
                    kind,
                    baseVersion,
                    draft.ValueJson,
                    draft.RemoveGroup,
                    effectiveCreatedAtMs,
                    DependsOnMutationId: dependsOnMutationId ?? undispatchedPending?.DependsOnMutationId),
                cancellationToken).ConfigureAwait(false);

            if (undispatchedPending is not null && !string.Equals(undispatchedPending.MutationId, mutationId, StringComparison.Ordinal))
            {
                await using var relinkCmd = conn.CreateCommand();
                relinkCmd.Transaction = tx;
                relinkCmd.CommandText = "UPDATE outbox SET depends_on_mutation_id = $nextId WHERE depends_on_mutation_id = $prevId;";
                relinkCmd.Parameters.AddWithValue("$nextId", mutationId);
                relinkCmd.Parameters.AddWithValue("$prevId", undispatchedPending.MutationId);
                await relinkCmd.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
            }
        }

        return nextRecord;
    }

    private async Task<SqliteConnection> EnsureOpenAndMigratedLockedAsync(CancellationToken cancellationToken)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        if (_connection is not null)
            return _connection;

        var dir = Path.GetDirectoryName(_databasePath);
        if (!string.IsNullOrEmpty(dir))
            Directory.CreateDirectory(dir);

        var conn = new SqliteConnection($"Data Source={_databasePath}");
        await conn.OpenAsync(cancellationToken).ConfigureAwait(false);

        await using (var cmd = conn.CreateCommand())
        {
            cmd.CommandText = """
                PRAGMA journal_mode = WAL;
                PRAGMA foreign_keys = ON;

                CREATE TABLE IF NOT EXISTS records (
                    id TEXT PRIMARY KEY,
                    kind TEXT NOT NULL,
                    version INTEGER NOT NULL,
                    value_json TEXT,
                    created_at TEXT,
                    updated_at TEXT NOT NULL,
                    last_activity_at TEXT,
                    deleted_at TEXT
                );

                CREATE TABLE IF NOT EXISTS outbox (
                    mutation_id TEXT PRIMARY KEY,
                    record_id TEXT NOT NULL,
                    kind TEXT NOT NULL,
                    base_version INTEGER NOT NULL,
                    payload_json TEXT,
                    remove_group INTEGER NOT NULL DEFAULT 0,
                    created_at_ms INTEGER NOT NULL,
                    attempts INTEGER NOT NULL DEFAULT 0,
                    last_error TEXT,
                    depends_on_mutation_id TEXT,
                    dispatched INTEGER NOT NULL DEFAULT 0
                );

                CREATE INDEX IF NOT EXISTS idx_outbox_record_id ON outbox(record_id);
                CREATE INDEX IF NOT EXISTS idx_outbox_created_at ON outbox(created_at_ms ASC);

                CREATE TABLE IF NOT EXISTS sync_meta (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );
                """;
            await cmd.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
        }

        await EnsureRecordsColumnsLockedAsync(conn, cancellationToken).ConfigureAwait(false);
        await EnsureOutboxColumnsLockedAsync(conn, cancellationToken).ConfigureAwait(false);

        _connection = conn;
        return conn;
    }

    private static async Task EnsureRecordsColumnsLockedAsync(SqliteConnection conn, CancellationToken cancellationToken)
    {
        await using var tx = (SqliteTransaction)await conn.BeginTransactionAsync(cancellationToken).ConfigureAwait(false);
        var existingCols = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        await using (var pragmaCmd = conn.CreateCommand())
        {
            pragmaCmd.Transaction = tx;
            pragmaCmd.CommandText = "PRAGMA table_info(records);";
            await using var reader = await pragmaCmd.ExecuteReaderAsync(cancellationToken).ConfigureAwait(false);
            while (await reader.ReadAsync(cancellationToken).ConfigureAwait(false))
                existingCols.Add(reader.GetString(1));
        }
        if (!existingCols.Contains("last_activity_at"))
            await ExecuteSimpleSqlAsync(conn, tx, "ALTER TABLE records ADD COLUMN last_activity_at TEXT;", cancellationToken).ConfigureAwait(false);
        if (!existingCols.Contains("created_at"))
            await ExecuteSimpleSqlAsync(conn, tx, "ALTER TABLE records ADD COLUMN created_at TEXT;", cancellationToken).ConfigureAwait(false);
        await tx.CommitAsync(cancellationToken).ConfigureAwait(false);
    }

    private static async Task EnsureOutboxColumnsLockedAsync(SqliteConnection conn, CancellationToken cancellationToken)
    {
        await using var tx = (SqliteTransaction)await conn.BeginTransactionAsync(cancellationToken).ConfigureAwait(false);

        var existingCols = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        await using (var pragmaCmd = conn.CreateCommand())
        {
            pragmaCmd.Transaction = tx;
            pragmaCmd.CommandText = "PRAGMA table_info(outbox);";
            await using var reader = await pragmaCmd.ExecuteReaderAsync(cancellationToken).ConfigureAwait(false);
            while (await reader.ReadAsync(cancellationToken).ConfigureAwait(false))
            {
                existingCols.Add(reader.GetString(1));
            }
        }

        if (!existingCols.Contains("attempts"))
            await ExecuteSimpleSqlAsync(conn, tx, "ALTER TABLE outbox ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;", cancellationToken).ConfigureAwait(false);
        if (!existingCols.Contains("last_error"))
            await ExecuteSimpleSqlAsync(conn, tx, "ALTER TABLE outbox ADD COLUMN last_error TEXT;", cancellationToken).ConfigureAwait(false);
        if (!existingCols.Contains("depends_on_mutation_id"))
            await ExecuteSimpleSqlAsync(conn, tx, "ALTER TABLE outbox ADD COLUMN depends_on_mutation_id TEXT;", cancellationToken).ConfigureAwait(false);
        if (!existingCols.Contains("dispatched"))
        {
            await ExecuteSimpleSqlAsync(conn, tx, "ALTER TABLE outbox ADD COLUMN dispatched INTEGER NOT NULL DEFAULT 0;", cancellationToken).ConfigureAwait(false);
            await ExecuteSimpleSqlAsync(conn, tx, "UPDATE outbox SET dispatched = 1 WHERE base_version = 0;", cancellationToken).ConfigureAwait(false);
        }

        await tx.CommitAsync(cancellationToken).ConfigureAwait(false);
    }

    private static async Task ExecuteSimpleSqlAsync(
        SqliteConnection conn,
        SqliteTransaction tx,
        string sql,
        CancellationToken cancellationToken)
    {
        await using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = sql;
        await cmd.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
    }

    private static async Task<(int AppliedCount, int SkippedCount)> ApplyPulledRecordsLockedAsync(
        SqliteConnection conn,
        SqliteTransaction tx,
        IReadOnlyList<SyncRecord> records,
        HashSet<string> pendingIds,
        CancellationToken cancellationToken)
    {
        var applied = 0;
        var skipped = 0;

        foreach (var remote in records)
        {
            var normalizedId = remote.Id.ToLowerInvariant();
            if (pendingIds.Contains(normalizedId))
            {
                if (remote.Version > 0
                    && await HasPendingUnpublishedDeleteForRecordLockedAsync(conn, tx, normalizedId, cancellationToken).ConfigureAwait(false))
                {
                    if (remote.DeletedAt is not null)
                    {
                        await DeleteOutboxForRecordLockedAsync(conn, tx, normalizedId, cancellationToken).ConfigureAwait(false);
                        await UpsertRecordAsync(
                            conn,
                            tx,
                            new StoredTodoRecord(normalizedId, remote.Kind, remote.Version, null, remote.UpdatedAt, remote.DeletedAt, remote.CreatedAt, remote.LastActivityAt),
                            cancellationToken).ConfigureAwait(false);
                        applied++;
                        continue;
                    }

                    await DeleteDispatchedCreateOutboxForRecordLockedAsync(conn, tx, normalizedId, cancellationToken).ConfigureAwait(false);
                    await RebaseUnpublishedDeleteAndRecordVersionLockedAsync(conn, tx, normalizedId, 1L, cancellationToken).ConfigureAwait(false);
                }

                skipped++;
                continue;
            }

            var valueJson = remote.Value is { } v && v.ValueKind != System.Text.Json.JsonValueKind.Null
                ? v.GetRawText()
                : null;

            await UpsertRecordAsync(
                conn,
                tx,
                new StoredTodoRecord(normalizedId, remote.Kind, remote.Version, valueJson, remote.UpdatedAt, remote.DeletedAt, remote.CreatedAt, remote.LastActivityAt),
                cancellationToken).ConfigureAwait(false);
            applied++;
        }

        return (applied, skipped);
    }

    private static async Task<StoredTodoRecord?> GetRecordLockedAsync(
        SqliteConnection conn,
        SqliteTransaction? tx,
        string normalizedId,
        CancellationToken cancellationToken)
    {
        await using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = "SELECT id, kind, version, value_json, updated_at, deleted_at, created_at, last_activity_at FROM records WHERE id = $id LIMIT 1;";
        cmd.Parameters.AddWithValue("$id", normalizedId);
        await using var reader = await cmd.ExecuteReaderAsync(cancellationToken).ConfigureAwait(false);
        if (!await reader.ReadAsync(cancellationToken).ConfigureAwait(false))
            return null;

        return ReadRecord(reader);
    }

    private static async Task<List<StoredTodoRecord>> LoadRecordsByKindLockedAsync(
        SqliteConnection conn,
        SqliteTransaction? tx,
        TodoRecordKind? kindFilter,
        bool includeDeleted,
        CancellationToken cancellationToken)
    {
        await using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;

        var whereClauses = new List<string>();
        if (!includeDeleted)
            whereClauses.Add("deleted_at IS NULL");
        if (kindFilter.HasValue)
        {
            whereClauses.Add("kind = $kind");
            cmd.Parameters.AddWithValue("$kind", kindFilter.Value == TodoRecordKind.List ? "list" : "task");
        }

        var whereSql = whereClauses.Count > 0 ? $"WHERE {string.Join(" AND ", whereClauses)}" : "";
        cmd.CommandText = $"SELECT id, kind, version, value_json, updated_at, deleted_at, created_at, last_activity_at FROM records {whereSql} ORDER BY updated_at ASC;";

        var results = new List<StoredTodoRecord>();
        await using var reader = await cmd.ExecuteReaderAsync(cancellationToken).ConfigureAwait(false);
        while (await reader.ReadAsync(cancellationToken).ConfigureAwait(false))
        {
            results.Add(ReadRecord(reader));
        }

        return results;
    }

    private static StoredTodoRecord ReadRecord(SqliteDataReader reader)
    {
        var kind = string.Equals(reader.GetString(1), "list", StringComparison.Ordinal)
            ? TodoRecordKind.List
            : TodoRecordKind.Task;
        return new StoredTodoRecord(
            Id: reader.GetString(0),
            Kind: kind,
            Version: reader.GetInt64(2),
            ValueJson: reader.IsDBNull(3) ? null : reader.GetString(3),
            UpdatedAt: reader.GetString(4),
            DeletedAt: reader.IsDBNull(5) ? null : reader.GetString(5),
            CreatedAt: reader.IsDBNull(6) ? null : reader.GetString(6),
            LastActivityAt: reader.IsDBNull(7) ? null : reader.GetString(7));
    }

    private static async Task<OutboxMutation?> LoadOutboxForRecordLockedAsync(
        SqliteConnection conn,
        SqliteTransaction tx,
        string normalizedRecordId,
        CancellationToken cancellationToken)
    {
        await using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = """
            SELECT mutation_id, record_id, kind, base_version, payload_json, remove_group, created_at_ms, attempts, last_error, depends_on_mutation_id, dispatched
            FROM outbox
            WHERE record_id = $recordId
            ORDER BY created_at_ms ASC
            LIMIT 1;
            """;
        cmd.Parameters.AddWithValue("$recordId", normalizedRecordId);
        await using var reader = await cmd.ExecuteReaderAsync(cancellationToken).ConfigureAwait(false);
        if (!await reader.ReadAsync(cancellationToken).ConfigureAwait(false))
            return null;

        return ReadOutboxMutation(reader);
    }

    private static async Task<OutboxMutation?> LoadOutboxByDispatchedForRecordLockedAsync(
        SqliteConnection conn,
        SqliteTransaction tx,
        string normalizedRecordId,
        bool dispatched,
        CancellationToken cancellationToken)
    {
        await using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = """
            SELECT mutation_id, record_id, kind, base_version, payload_json, remove_group, created_at_ms, attempts, last_error, depends_on_mutation_id, dispatched
            FROM outbox
            WHERE record_id = $recordId AND dispatched = $dispatched
            ORDER BY created_at_ms ASC
            LIMIT 1;
            """;
        cmd.Parameters.AddWithValue("$recordId", normalizedRecordId);
        cmd.Parameters.AddWithValue("$dispatched", dispatched ? 1 : 0);
        await using var reader = await cmd.ExecuteReaderAsync(cancellationToken).ConfigureAwait(false);
        if (!await reader.ReadAsync(cancellationToken).ConfigureAwait(false))
            return null;

        return ReadOutboxMutation(reader);
    }

    private static async Task DeleteUndispatchedOutboxForRecordLockedAsync(
        SqliteConnection conn,
        SqliteTransaction tx,
        string normalizedRecordId,
        CancellationToken cancellationToken)
    {
        await using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = "DELETE FROM outbox WHERE record_id = $recordId AND dispatched = 0;";
        cmd.Parameters.AddWithValue("$recordId", normalizedRecordId);
        await cmd.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
    }

    private static async Task DeleteDispatchedCreateOutboxForRecordLockedAsync(
        SqliteConnection conn,
        SqliteTransaction tx,
        string normalizedRecordId,
        CancellationToken cancellationToken)
    {
        await using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = """
            DELETE FROM outbox
            WHERE record_id = $recordId
              AND dispatched = 1
              AND base_version = 0
              AND payload_json IS NOT NULL;
            """;
        cmd.Parameters.AddWithValue("$recordId", normalizedRecordId);
        await cmd.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
    }

    private static async Task<bool> HasPendingOutboxForRecordLockedAsync(
        SqliteConnection conn,
        SqliteTransaction tx,
        string normalizedRecordId,
        CancellationToken cancellationToken)
    {
        await using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = "SELECT 1 FROM outbox WHERE record_id = $recordId LIMIT 1;";
        cmd.Parameters.AddWithValue("$recordId", normalizedRecordId);
        var scalar = await cmd.ExecuteScalarAsync(cancellationToken).ConfigureAwait(false);
        return scalar is not null && scalar != DBNull.Value;
    }

    private static async Task<bool> HasPendingUnpublishedDeleteForRecordLockedAsync(
        SqliteConnection conn,
        SqliteTransaction tx,
        string normalizedRecordId,
        CancellationToken cancellationToken)
    {
        await using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = """
            SELECT 1 FROM outbox
            WHERE record_id = $recordId
              AND base_version = 0
              AND payload_json IS NULL
            LIMIT 1;
            """;
        cmd.Parameters.AddWithValue("$recordId", normalizedRecordId);
        var scalar = await cmd.ExecuteScalarAsync(cancellationToken).ConfigureAwait(false);
        return scalar is not null && scalar != DBNull.Value;
    }

    private static async Task RebaseUnpublishedDeleteAndRecordVersionLockedAsync(
        SqliteConnection conn,
        SqliteTransaction tx,
        string normalizedRecordId,
        long serverVersion,
        CancellationToken cancellationToken)
    {
        await using (var outboxCmd = conn.CreateCommand())
        {
            outboxCmd.Transaction = tx;
            outboxCmd.CommandText = """
                UPDATE outbox
                SET base_version = $ver
                WHERE record_id = $recordId
                  AND base_version = 0
                  AND payload_json IS NULL;
                """;
            outboxCmd.Parameters.AddWithValue("$ver", serverVersion);
            outboxCmd.Parameters.AddWithValue("$recordId", normalizedRecordId);
            await outboxCmd.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
        }

        await using (var recordCmd = conn.CreateCommand())
        {
            recordCmd.Transaction = tx;
            recordCmd.CommandText = """
                UPDATE records
                SET version = $ver
                WHERE id = $recordId
                  AND version = 0;
                """;
            recordCmd.Parameters.AddWithValue("$ver", serverVersion);
            recordCmd.Parameters.AddWithValue("$recordId", normalizedRecordId);
            await recordCmd.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
        }
    }

    private static async Task IncrementOutboxAttemptLockedAsync(
        SqliteConnection conn,
        SqliteTransaction tx,
        string mutationId,
        string? lastError,
        CancellationToken cancellationToken)
    {
        await using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = """
            UPDATE outbox
            SET attempts = attempts + 1,
                last_error = $lastError
            WHERE mutation_id = $mutationId;
            """;
        cmd.Parameters.AddWithValue("$mutationId", mutationId);
        cmd.Parameters.AddWithValue("$lastError", (object?)lastError ?? DBNull.Value);
        await cmd.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
    }

    private static async Task RebasePendingOutboxAndRecordVersionLockedAsync(
        SqliteConnection conn,
        SqliteTransaction tx,
        string normalizedRecordId,
        long serverVersion,
        CancellationToken cancellationToken)
    {
        await using (var outboxCmd = conn.CreateCommand())
        {
            outboxCmd.Transaction = tx;
            outboxCmd.CommandText = """
                UPDATE outbox
                SET base_version = $ver
                WHERE record_id = $recordId AND base_version < $ver;
                """;
            outboxCmd.Parameters.AddWithValue("$ver", serverVersion);
            outboxCmd.Parameters.AddWithValue("$recordId", normalizedRecordId);
            await outboxCmd.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
        }

        await using (var recordCmd = conn.CreateCommand())
        {
            recordCmd.Transaction = tx;
            recordCmd.CommandText = """
                UPDATE records
                SET version = $ver
                WHERE id = $recordId AND version < $ver;
                """;
            recordCmd.Parameters.AddWithValue("$ver", serverVersion);
            recordCmd.Parameters.AddWithValue("$recordId", normalizedRecordId);
            await recordCmd.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
        }
    }

    private static async Task InsertOutboxLockedAsync(
        SqliteConnection conn,
        SqliteTransaction tx,
        OutboxMutation mutation,
        CancellationToken cancellationToken)
    {
        await using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = """
            INSERT INTO outbox (mutation_id, record_id, kind, base_version, payload_json, remove_group, created_at_ms, attempts, last_error, depends_on_mutation_id, dispatched)
            VALUES ($mutationId, $recordId, $kind, $baseVersion, $payloadJson, $removeGroup, $createdAtMs, $attempts, $lastError, $dependsOn, $dispatched)
            ON CONFLICT(mutation_id) DO NOTHING;
            """;
        cmd.Parameters.AddWithValue("$mutationId", mutation.MutationId);
        cmd.Parameters.AddWithValue("$recordId", mutation.RecordId.ToLowerInvariant());
        cmd.Parameters.AddWithValue("$kind", mutation.Kind == TodoRecordKind.List ? "list" : "task");
        cmd.Parameters.AddWithValue("$baseVersion", mutation.BaseVersion);
        cmd.Parameters.AddWithValue("$payloadJson", (object?)mutation.PayloadJson ?? DBNull.Value);
        cmd.Parameters.AddWithValue("$removeGroup", mutation.RemoveGroup ? 1 : 0);
        cmd.Parameters.AddWithValue("$createdAtMs", mutation.CreatedAtMs);
        cmd.Parameters.AddWithValue("$attempts", mutation.Attempts);
        cmd.Parameters.AddWithValue("$lastError", (object?)mutation.LastError ?? DBNull.Value);
        cmd.Parameters.AddWithValue("$dependsOn", (object?)mutation.DependsOnMutationId ?? DBNull.Value);
        cmd.Parameters.AddWithValue("$dispatched", mutation.Dispatched ? 1 : 0);
        await cmd.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
    }

    private static async Task DeleteOutboxForRecordLockedAsync(
        SqliteConnection conn,
        SqliteTransaction tx,
        string normalizedRecordId,
        CancellationToken cancellationToken)
    {
        await using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = "DELETE FROM outbox WHERE record_id = $recordId;";
        cmd.Parameters.AddWithValue("$recordId", normalizedRecordId);
        await cmd.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
    }

    private static async Task<int> DeleteOutboxByMutationIdLockedAsync(
        SqliteConnection conn,
        SqliteTransaction tx,
        string mutationId,
        CancellationToken cancellationToken)
    {
        await using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = "DELETE FROM outbox WHERE mutation_id = $mutationId;";
        cmd.Parameters.AddWithValue("$mutationId", mutationId);
        return await cmd.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
    }

    private static async Task DeleteRecordPhysicalLockedAsync(
        SqliteConnection conn,
        SqliteTransaction tx,
        string normalizedId,
        CancellationToken cancellationToken)
    {
        await using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = "DELETE FROM records WHERE id = $id;";
        cmd.Parameters.AddWithValue("$id", normalizedId);
        await cmd.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
    }

    private static async Task DeleteRecordIfUnpublishedLockedAsync(
        SqliteConnection conn,
        SqliteTransaction tx,
        string normalizedId,
        CancellationToken cancellationToken)
    {
        await using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = "DELETE FROM records WHERE id = $id AND version = 0;";
        cmd.Parameters.AddWithValue("$id", normalizedId);
        await cmd.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
    }

    private static async Task UpsertRecordAsync(
        SqliteConnection conn,
        SqliteTransaction tx,
        StoredTodoRecord record,
        CancellationToken cancellationToken)
    {
        await using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = """
            INSERT INTO records (id, kind, version, value_json, created_at, updated_at, deleted_at, last_activity_at)
            VALUES ($id, $kind, $version, $valueJson, $createdAt, $updatedAt, $deletedAt, $lastActivityAt)
            ON CONFLICT(id) DO UPDATE SET
                kind = excluded.kind,
                version = excluded.version,
                value_json = excluded.value_json,
                created_at = excluded.created_at,
                updated_at = excluded.updated_at,
                last_activity_at = excluded.last_activity_at,
                deleted_at = excluded.deleted_at;
            """;
        cmd.Parameters.AddWithValue("$id", record.Id.ToLowerInvariant());
        cmd.Parameters.AddWithValue("$kind", record.Kind == TodoRecordKind.List ? "list" : "task");
        cmd.Parameters.AddWithValue("$version", record.Version);
        cmd.Parameters.AddWithValue("$valueJson", (object?)record.ValueJson ?? DBNull.Value);
        cmd.Parameters.AddWithValue("$createdAt", (object?)record.CreatedAt ?? DBNull.Value);
        cmd.Parameters.AddWithValue("$updatedAt", record.UpdatedAt);
        cmd.Parameters.AddWithValue("$lastActivityAt", (object?)record.LastActivityAt ?? DBNull.Value);
        cmd.Parameters.AddWithValue("$deletedAt", (object?)record.DeletedAt ?? DBNull.Value);
        await cmd.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
    }

    private static async Task<HashSet<string>> LoadPendingRecordIdsAsync(
        SqliteConnection conn,
        SqliteTransaction tx,
        CancellationToken cancellationToken)
    {
        await using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = "SELECT DISTINCT record_id FROM outbox;";

        var ids = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        await using var reader = await cmd.ExecuteReaderAsync(cancellationToken).ConfigureAwait(false);
        while (await reader.ReadAsync(cancellationToken).ConfigureAwait(false))
        {
            ids.Add(reader.GetString(0));
        }
        return ids;
    }

    private static async Task<string?> GetMetaLockedAsync(
        SqliteConnection conn,
        SqliteTransaction? tx,
        string key,
        CancellationToken cancellationToken)
    {
        await using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = "SELECT value FROM sync_meta WHERE key = $key LIMIT 1;";
        cmd.Parameters.AddWithValue("$key", key);
        var result = await cmd.ExecuteScalarAsync(cancellationToken).ConfigureAwait(false);
        return result as string;
    }

    private static async Task SetMetaLockedAsync(
        SqliteConnection conn,
        SqliteTransaction tx,
        string key,
        string value,
        CancellationToken cancellationToken)
    {
        await using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = """
            INSERT INTO sync_meta (key, value)
            VALUES ($key, $value)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value;
            """;
        cmd.Parameters.AddWithValue("$key", key);
        cmd.Parameters.AddWithValue("$value", value);
        await cmd.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
    }

    public async Task<string?> GetMetaValueAsync(string key, CancellationToken cancellationToken = default)
    {
        await _dbLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var conn = await EnsureOpenAndMigratedLockedAsync(cancellationToken).ConfigureAwait(false);
            return await GetMetaLockedAsync(conn, null, key, cancellationToken).ConfigureAwait(false);
        }
        finally
        {
            _dbLock.Release();
        }
    }

    public async Task SetMetaValueAsync(string key, string value, CancellationToken cancellationToken = default)
    {
        await _dbLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var conn = await EnsureOpenAndMigratedLockedAsync(cancellationToken).ConfigureAwait(false);
            await using var tx = (SqliteTransaction)await conn.BeginTransactionAsync(cancellationToken).ConfigureAwait(false);
            await SetMetaLockedAsync(conn, tx, key, value, cancellationToken).ConfigureAwait(false);
            await tx.CommitAsync(cancellationToken).ConfigureAwait(false);
        }
        finally
        {
            _dbLock.Release();
        }
    }

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposeRequested, 1) != 0)
            return;

        await _dbLock.WaitAsync().ConfigureAwait(false);
        try
        {
            if (_disposed)
                return;
            _disposed = true;

            var conn = _connection;
            _connection = null;
            if (conn is not null)
            {
                await conn.CloseAsync().ConfigureAwait(false);
                SqliteConnection.ClearPool(conn);
                await conn.DisposeAsync().ConfigureAwait(false);
            }
        }
        finally
        {
            _dbLock.Release();
            _dbLock.Dispose();
        }
    }
}
