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
    long CreatedAtMs
);

public sealed record PullApplyResult(
    int AppliedCount,
    int SkippedCount,
    string EffectiveCursor
);

/// <summary>
/// Partitioned SQLite offline store.
/// Each (deploymentKey, subject) pair owns an isolated database file so official,
/// self-hosted, and guest data never leak across partitions.
/// </summary>
public sealed class SqliteTodoStore : IAsyncDisposable
{
    private const string SyncCursorKey = "sync_cursor";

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

            await using (var cmd = conn.CreateCommand())
            {
                cmd.Transaction = tx;
                cmd.CommandText = """
                    INSERT INTO outbox (mutation_id, record_id, kind, base_version, payload_json, remove_group, created_at_ms)
                    VALUES ($mutationId, $recordId, $kind, $baseVersion, $payloadJson, $removeGroup, $createdAtMs)
                    ON CONFLICT(mutation_id) DO NOTHING;
                    """;
                cmd.Parameters.AddWithValue("$mutationId", mutation.MutationId);
                cmd.Parameters.AddWithValue("$recordId", mutation.RecordId.ToLowerInvariant());
                cmd.Parameters.AddWithValue("$kind", mutation.Kind == TodoRecordKind.List ? "list" : "task");
                cmd.Parameters.AddWithValue("$baseVersion", mutation.BaseVersion);
                cmd.Parameters.AddWithValue("$payloadJson", (object?)mutation.PayloadJson ?? DBNull.Value);
                cmd.Parameters.AddWithValue("$removeGroup", mutation.RemoveGroup ? 1 : 0);
                cmd.Parameters.AddWithValue("$createdAtMs", mutation.CreatedAtMs);
                await cmd.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
            }

            await tx.CommitAsync(cancellationToken).ConfigureAwait(false);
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
            var previousCursor = await GetCursorLockedAsync(conn, tx, cancellationToken).ConfigureAwait(false);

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

            // Hold cursor before any skipped record so remote updates are re-fetched once local outbox drains.
            var effectiveCursor = skipped == 0 ? nextCursor : previousCursor;
            await SetCursorLockedAsync(conn, tx, effectiveCursor, cancellationToken).ConfigureAwait(false);

            await tx.CommitAsync(cancellationToken).ConfigureAwait(false);
            return new PullApplyResult(applied, skipped, effectiveCursor);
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
            return await GetCursorLockedAsync(conn, null, cancellationToken).ConfigureAwait(false);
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
            await using var cmd = conn.CreateCommand();
            cmd.CommandText = includeDeleted
                ? "SELECT id, kind, version, value_json, updated_at, deleted_at FROM records ORDER BY updated_at ASC;"
                : "SELECT id, kind, version, value_json, updated_at, deleted_at FROM records WHERE deleted_at IS NULL ORDER BY updated_at ASC;";

            var results = new List<StoredTodoRecord>();
            await using var reader = await cmd.ExecuteReaderAsync(cancellationToken).ConfigureAwait(false);
            while (await reader.ReadAsync(cancellationToken).ConfigureAwait(false))
            {
                var kind = string.Equals(reader.GetString(1), "list", StringComparison.Ordinal)
                    ? TodoRecordKind.List
                    : TodoRecordKind.Task;
                results.Add(new StoredTodoRecord(
                    Id: reader.GetString(0),
                    Kind: kind,
                    Version: reader.GetInt64(2),
                    ValueJson: reader.IsDBNull(3) ? null : reader.GetString(3),
                    UpdatedAt: reader.GetString(4),
                    DeletedAt: reader.IsDBNull(5) ? null : reader.GetString(5)));
            }

            return results;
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
            cmd.CommandText = "SELECT mutation_id, record_id, kind, base_version, payload_json, remove_group, created_at_ms FROM outbox ORDER BY created_at_ms ASC;";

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
                    CreatedAtMs: reader.GetInt64(6)));
            }

            return items;
        }
        finally
        {
            _dbLock.Release();
        }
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
                    created_at_ms INTEGER NOT NULL
                );

                CREATE INDEX IF NOT EXISTS idx_outbox_record_id ON outbox(record_id);

                CREATE TABLE IF NOT EXISTS sync_meta (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );
                """;
            await cmd.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
        }

        _connection = conn;
        return conn;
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

    private static async Task<string> GetCursorLockedAsync(
        SqliteConnection conn,
        SqliteTransaction? tx,
        CancellationToken cancellationToken)
    {
        await using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = "SELECT value FROM sync_meta WHERE key = $key LIMIT 1;";
        cmd.Parameters.AddWithValue("$key", SyncCursorKey);
        var result = await cmd.ExecuteScalarAsync(cancellationToken).ConfigureAwait(false);
        return result as string ?? "0";
    }

    private static async Task SetCursorLockedAsync(
        SqliteConnection conn,
        SqliteTransaction tx,
        string cursor,
        CancellationToken cancellationToken)
    {
        await using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = """
            INSERT INTO sync_meta (key, value)
            VALUES ($key, $value)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value;
            """;
        cmd.Parameters.AddWithValue("$key", SyncCursorKey);
        cmd.Parameters.AddWithValue("$value", cursor);
        await cmd.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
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
