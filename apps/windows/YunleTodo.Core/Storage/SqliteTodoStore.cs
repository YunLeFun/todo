using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Data.Sqlite;
using YunleTodo.Core.Models;

namespace YunleTodo.Core.Storage;

public sealed record TodoPartitionKey(string DeploymentKey, string Subject)
{
    public static TodoPartitionKey Guest(string deploymentKey = "guest") => new(deploymentKey, "guest");
}

public sealed record StoredTodoRecord(
    string Id,
    TodoRecordKind Kind,
    long Version,
    string? ValueJson,
    string UpdatedAt,
    string? DeletedAt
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
    string? DependsOnMutationId = null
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

    public TodoPartitionKey Partition { get; }

    public SqliteTodoStore(TodoPartitionKey partition, string rootDirectory)
    {
        if (string.IsNullOrWhiteSpace(partition.DeploymentKey) || string.IsNullOrWhiteSpace(partition.Subject))
            throw new ArgumentException("Partition deploymentKey and subject must be non-empty.");

        Partition = partition;
        var hash = Convert.ToHexString(
            SHA256.HashData(Encoding.UTF8.GetBytes($"{partition.DeploymentKey}::{partition.Subject}")))[..24].ToLowerInvariant();
        _databasePath = Path.Combine(rootDirectory, $"todo-{hash}.sqlite");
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

    public async Task<RecurringCompletionOutcome?> CompleteTaskAtomicallyAsync(
        string taskId,
        TodoStatus targetStatus,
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

            await tx.CommitAsync(cancellationToken).ConfigureAwait(false);
            return new RecurringCompletionOutcome(updatedParent ?? existing, spawnedRecord);
        }
        finally
        {
            _dbLock.Release();
        }
    }

    public async Task<bool> DeleteListAndMoveTasksToInboxAsync(
        string listId,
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
                new StoredTodoRecord(normalizedId, serverRecord.Kind, serverRecord.Version, valueJson, serverRecord.UpdatedAt, serverRecord.DeletedAt),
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

            await DeleteOutboxByMutationIdLockedAsync(conn, tx, mutationId, cancellationToken).ConfigureAwait(false);

            var normalizedId = serverRecord.Id.ToLowerInvariant();
            var pendingIds = await LoadPendingRecordIdsAsync(conn, tx, cancellationToken).ConfigureAwait(false);
            if (!pendingIds.Contains(normalizedId))
            {
                var valueJson = serverRecord.Value is { } v && v.ValueKind != System.Text.Json.JsonValueKind.Null
                    ? v.GetRawText()
                    : null;
                await UpsertRecordAsync(
                    conn,
                    tx,
                    new StoredTodoRecord(normalizedId, serverRecord.Kind, serverRecord.Version, valueJson, serverRecord.UpdatedAt, serverRecord.DeletedAt),
                    cancellationToken).ConfigureAwait(false);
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

            if (conflictRecord is not null)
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
                        conflictRecord.DeletedAt),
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
                SELECT mutation_id, record_id, kind, base_version, payload_json, remove_group, created_at_ms, attempts, last_error, depends_on_mutation_id
                FROM outbox
                ORDER BY created_at_ms ASC;
                """;

            var items = new List<OutboxMutation>();
            await using var reader = await cmd.ExecuteReaderAsync(cancellationToken).ConfigureAwait(false);
            while (await reader.ReadAsync(cancellationToken).ConfigureAwait(false))
            {
                items.Add(new OutboxMutation(
                    MutationId: reader.GetString(0),
                    RecordId: reader.GetString(1),
                    Kind: string.Equals(reader.GetString(2), "list", StringComparison.Ordinal) ? TodoRecordKind.List : TodoRecordKind.Task,
                    BaseVersion: reader.GetInt64(3),
                    PayloadJson: reader.IsDBNull(4) ? null : reader.GetString(4),
                    RemoveGroup: reader.GetInt64(5) != 0,
                    CreatedAtMs: reader.GetInt64(6),
                    Attempts: reader.GetInt32(7),
                    LastError: reader.IsDBNull(8) ? null : reader.GetString(8),
                    DependsOnMutationId: reader.IsDBNull(9) ? null : reader.GetString(9)));
            }

            return items;
        }
        finally
        {
            _dbLock.Release();
        }
    }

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
        var existingPending = await LoadOutboxForRecordLockedAsync(conn, tx, normalizedId, cancellationToken).ConfigureAwait(false);
        var baseVersion = existingPending?.BaseVersion ?? existing?.Version ?? 0L;

        if (draft.IsDelete)
        {
            if (localOnly || (baseVersion == 0 && (existing is null || existing.Version == 0)))
            {
                await DeleteOutboxForRecordLockedAsync(conn, tx, normalizedId, cancellationToken).ConfigureAwait(false);
                await DeleteRecordPhysicalLockedAsync(conn, tx, normalizedId, cancellationToken).ConfigureAwait(false);
                return null;
            }

            var tombstone = new StoredTodoRecord(normalizedId, kind, baseVersion, null, nowIso, nowIso);
            await UpsertRecordAsync(conn, tx, tombstone, cancellationToken).ConfigureAwait(false);
            await DeleteOutboxForRecordLockedAsync(conn, tx, normalizedId, cancellationToken).ConfigureAwait(false);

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
                    createdAtMs,
                    DependsOnMutationId: dependsOnMutationId ?? existingPending?.DependsOnMutationId),
                cancellationToken).ConfigureAwait(false);
            return tombstone;
        }

        var nextRecord = new StoredTodoRecord(normalizedId, kind, baseVersion, draft.ValueJson, nowIso, null);
        await UpsertRecordAsync(conn, tx, nextRecord, cancellationToken).ConfigureAwait(false);

        if (!localOnly)
        {
            await DeleteOutboxForRecordLockedAsync(conn, tx, normalizedId, cancellationToken).ConfigureAwait(false);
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
                    createdAtMs,
                    DependsOnMutationId: dependsOnMutationId ?? existingPending?.DependsOnMutationId),
                cancellationToken).ConfigureAwait(false);
        }

        return nextRecord;
    }

    private async Task<SqliteConnection> EnsureOpenAndMigratedLockedAsync(CancellationToken cancellationToken)
    {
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
                    updated_at TEXT NOT NULL,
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
                    depends_on_mutation_id TEXT
                );

                CREATE INDEX IF NOT EXISTS idx_outbox_record_id ON outbox(record_id);

                CREATE TABLE IF NOT EXISTS sync_meta (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );
                """;
            await cmd.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
        }

        await EnsureOutboxColumnsLockedAsync(conn, cancellationToken).ConfigureAwait(false);

        _connection = conn;
        return conn;
    }

    private static async Task EnsureOutboxColumnsLockedAsync(SqliteConnection conn, CancellationToken cancellationToken)
    {
        var existingCols = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        await using (var pragmaCmd = conn.CreateCommand())
        {
            pragmaCmd.CommandText = "PRAGMA table_info(outbox);";
            await using var reader = await pragmaCmd.ExecuteReaderAsync(cancellationToken).ConfigureAwait(false);
            while (await reader.ReadAsync(cancellationToken).ConfigureAwait(false))
            {
                existingCols.Add(reader.GetString(1));
            }
        }

        if (!existingCols.Contains("attempts"))
            await ExecuteSimpleSqlAsync(conn, "ALTER TABLE outbox ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;", cancellationToken).ConfigureAwait(false);
        if (!existingCols.Contains("last_error"))
            await ExecuteSimpleSqlAsync(conn, "ALTER TABLE outbox ADD COLUMN last_error TEXT;", cancellationToken).ConfigureAwait(false);
        if (!existingCols.Contains("depends_on_mutation_id"))
            await ExecuteSimpleSqlAsync(conn, "ALTER TABLE outbox ADD COLUMN depends_on_mutation_id TEXT;", cancellationToken).ConfigureAwait(false);
    }

    private static async Task ExecuteSimpleSqlAsync(SqliteConnection conn, string sql, CancellationToken cancellationToken)
    {
        await using var cmd = conn.CreateCommand();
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
                skipped++;
                continue;
            }

            var valueJson = remote.Value is { } v && v.ValueKind != System.Text.Json.JsonValueKind.Null
                ? v.GetRawText()
                : null;

            await UpsertRecordAsync(
                conn,
                tx,
                new StoredTodoRecord(normalizedId, remote.Kind, remote.Version, valueJson, remote.UpdatedAt, remote.DeletedAt),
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
        cmd.CommandText = "SELECT id, kind, version, value_json, updated_at, deleted_at FROM records WHERE id = $id LIMIT 1;";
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
        cmd.CommandText = $"SELECT id, kind, version, value_json, updated_at, deleted_at FROM records {whereSql} ORDER BY updated_at ASC;";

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
            DeletedAt: reader.IsDBNull(5) ? null : reader.GetString(5));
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
            SELECT mutation_id, record_id, kind, base_version, payload_json, remove_group, created_at_ms, attempts, last_error, depends_on_mutation_id
            FROM outbox
            WHERE record_id = $recordId
            ORDER BY created_at_ms ASC
            LIMIT 1;
            """;
        cmd.Parameters.AddWithValue("$recordId", normalizedRecordId);
        await using var reader = await cmd.ExecuteReaderAsync(cancellationToken).ConfigureAwait(false);
        if (!await reader.ReadAsync(cancellationToken).ConfigureAwait(false))
            return null;

        return new OutboxMutation(
            MutationId: reader.GetString(0),
            RecordId: reader.GetString(1),
            Kind: string.Equals(reader.GetString(2), "list", StringComparison.Ordinal) ? TodoRecordKind.List : TodoRecordKind.Task,
            BaseVersion: reader.GetInt64(3),
            PayloadJson: reader.IsDBNull(4) ? null : reader.GetString(4),
            RemoveGroup: reader.GetInt64(5) != 0,
            CreatedAtMs: reader.GetInt64(6),
            Attempts: reader.GetInt32(7),
            LastError: reader.IsDBNull(8) ? null : reader.GetString(8),
            DependsOnMutationId: reader.IsDBNull(9) ? null : reader.GetString(9));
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
            INSERT INTO outbox (mutation_id, record_id, kind, base_version, payload_json, remove_group, created_at_ms, attempts, last_error, depends_on_mutation_id)
            VALUES ($mutationId, $recordId, $kind, $baseVersion, $payloadJson, $removeGroup, $createdAtMs, $attempts, $lastError, $dependsOn)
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
            INSERT INTO records (id, kind, version, value_json, updated_at, deleted_at)
            VALUES ($id, $kind, $version, $valueJson, $updatedAt, $deletedAt)
            ON CONFLICT(id) DO UPDATE SET
                kind = excluded.kind,
                version = excluded.version,
                value_json = excluded.value_json,
                updated_at = excluded.updated_at,
                deleted_at = excluded.deleted_at;
            """;
        cmd.Parameters.AddWithValue("$id", record.Id.ToLowerInvariant());
        cmd.Parameters.AddWithValue("$kind", record.Kind == TodoRecordKind.List ? "list" : "task");
        cmd.Parameters.AddWithValue("$version", record.Version);
        cmd.Parameters.AddWithValue("$valueJson", (object?)record.ValueJson ?? DBNull.Value);
        cmd.Parameters.AddWithValue("$updatedAt", record.UpdatedAt);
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
        var conn = _connection;
        _connection = null;
        if (conn is not null)
        {
            await conn.CloseAsync().ConfigureAwait(false);
            SqliteConnection.ClearPool(conn);
            await conn.DisposeAsync().ConfigureAwait(false);
        }
        _dbLock.Dispose();
    }
}
