using System.Text.Json;
using Microsoft.Data.Sqlite;
using YunleTodo.Core.Models;

namespace YunleTodo.Core.SharedLists;

/// <summary>
/// Isolated per-(deployment, subject) cache for collaborative shared lists,
/// completely separate from personal offline-first `records` and `outbox`.
/// Cleared/switched automatically whenever the signed-in user or deployment changes.
/// </summary>
public sealed class SharedListsStore : IAsyncDisposable
{
    private readonly string _databasePath;
    private readonly SemaphoreSlim _lock = new(1, 1);
    private SqliteConnection? _connection;

    public SharedListsStore(string deploymentKey, string subject, string storageRoot)
    {
        var safeSubject = Sanitize(subject);
        var safeDep = Sanitize(deploymentKey);
        _databasePath = Path.Combine(storageRoot, $"{safeDep}_{safeSubject}_shared.db");
    }

    public async Task<IReadOnlyList<SharedListSummary>> GetCachedListsAsync(CancellationToken cancellationToken = default)
    {
        await _lock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var conn = await EnsureOpenLockedAsync(cancellationToken).ConfigureAwait(false);
            await using var cmd = conn.CreateCommand();
            cmd.CommandText = "SELECT json FROM shared_lists ORDER BY updated_at DESC;";
            var results = new List<SharedListSummary>();
            await using var reader = await cmd.ExecuteReaderAsync(cancellationToken).ConfigureAwait(false);
            while (await reader.ReadAsync(cancellationToken).ConfigureAwait(false))
            {
                var parsed = JsonSerializer.Deserialize<SharedListSummary>(reader.GetString(0), TodoJson.CamelCaseOptions);
                if (parsed is not null)
                    results.Add(parsed);
            }
            return results;
        }
        finally
        {
            _lock.Release();
        }
    }

    public async Task SaveListsAsync(IReadOnlyList<SharedListSummary> lists, CancellationToken cancellationToken = default)
    {
        await _lock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var conn = await EnsureOpenLockedAsync(cancellationToken).ConfigureAwait(false);
            await using var tx = (SqliteTransaction)await conn.BeginTransactionAsync(cancellationToken).ConfigureAwait(false);

            await using (var delCmd = conn.CreateCommand())
            {
                delCmd.Transaction = tx;
                delCmd.CommandText = "DELETE FROM shared_lists;";
                await delCmd.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
            }

            foreach (var list in lists)
            {
                await using var insCmd = conn.CreateCommand();
                insCmd.Transaction = tx;
                insCmd.CommandText = """
                    INSERT INTO shared_lists(id, updated_at, json)
                    VALUES ($id, $updatedAt, $json);
                    """;
                insCmd.Parameters.AddWithValue("$id", list.Id);
                insCmd.Parameters.AddWithValue("$updatedAt", list.UpdatedAt);
                insCmd.Parameters.AddWithValue("$json", JsonSerializer.Serialize(list, TodoJson.CamelCaseOptions));
                await insCmd.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
            }

            await tx.CommitAsync(cancellationToken).ConfigureAwait(false);
        }
        finally
        {
            _lock.Release();
        }
    }

    public async Task<(SharedListSnapshot? Snapshot, string? ETag)> GetSnapshotAsync(string listId, CancellationToken cancellationToken = default)
    {
        await _lock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var conn = await EnsureOpenLockedAsync(cancellationToken).ConfigureAwait(false);
            await using var cmd = conn.CreateCommand();
            cmd.CommandText = "SELECT etag, json FROM shared_snapshots WHERE list_id = $id LIMIT 1;";
            cmd.Parameters.AddWithValue("$id", listId);
            await using var reader = await cmd.ExecuteReaderAsync(cancellationToken).ConfigureAwait(false);
            if (!await reader.ReadAsync(cancellationToken).ConfigureAwait(false))
                return (null, null);

            var etag = reader.IsDBNull(0) ? null : reader.GetString(0);
            var snapshot = JsonSerializer.Deserialize<SharedListSnapshot>(reader.GetString(1), TodoJson.CamelCaseOptions);
            return (snapshot, etag);
        }
        finally
        {
            _lock.Release();
        }
    }

    public async Task SaveSnapshotAsync(string listId, SharedListSnapshot snapshot, string? etag, CancellationToken cancellationToken = default)
    {
        await _lock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var conn = await EnsureOpenLockedAsync(cancellationToken).ConfigureAwait(false);
            await using var cmd = conn.CreateCommand();
            cmd.CommandText = """
                INSERT INTO shared_snapshots(list_id, etag, json)
                VALUES ($id, $etag, $json)
                ON CONFLICT(list_id) DO UPDATE SET
                    etag = excluded.etag,
                    json = excluded.json;
                """;
            cmd.Parameters.AddWithValue("$id", listId);
            cmd.Parameters.AddWithValue("$etag", (object?)etag ?? DBNull.Value);
            cmd.Parameters.AddWithValue("$json", JsonSerializer.Serialize(snapshot, TodoJson.CamelCaseOptions));
            await cmd.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
        }
        finally
        {
            _lock.Release();
        }
    }

    public async Task DeleteListCacheAsync(string listId, CancellationToken cancellationToken = default)
    {
        await _lock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var conn = await EnsureOpenLockedAsync(cancellationToken).ConfigureAwait(false);
            await using var tx = (SqliteTransaction)await conn.BeginTransactionAsync(cancellationToken).ConfigureAwait(false);

            await using (var cmd1 = conn.CreateCommand())
            {
                cmd1.Transaction = tx;
                cmd1.CommandText = "DELETE FROM shared_lists WHERE id = $id;";
                cmd1.Parameters.AddWithValue("$id", listId);
                await cmd1.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
            }

            await using (var cmd2 = conn.CreateCommand())
            {
                cmd2.Transaction = tx;
                cmd2.CommandText = "DELETE FROM shared_snapshots WHERE list_id = $id;";
                cmd2.Parameters.AddWithValue("$id", listId);
                await cmd2.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
            }

            await tx.CommitAsync(cancellationToken).ConfigureAwait(false);
        }
        finally
        {
            _lock.Release();
        }
    }

    public async Task ClearAllAsync(CancellationToken cancellationToken = default)
    {
        await _lock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var conn = await EnsureOpenLockedAsync(cancellationToken).ConfigureAwait(false);
            await using var cmd = conn.CreateCommand();
            cmd.CommandText = "DELETE FROM shared_lists; DELETE FROM shared_snapshots;";
            await cmd.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
        }
        finally
        {
            _lock.Release();
        }
    }

    private async Task<SqliteConnection> EnsureOpenLockedAsync(CancellationToken cancellationToken)
    {
        if (_connection is not null)
            return _connection;

        var dir = Path.GetDirectoryName(_databasePath);
        if (!string.IsNullOrEmpty(dir))
            Directory.CreateDirectory(dir);

        var conn = new SqliteConnection($"Data Source={_databasePath}");
        await conn.OpenAsync(cancellationToken).ConfigureAwait(false);

        await using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            PRAGMA journal_mode = WAL;
            CREATE TABLE IF NOT EXISTS shared_lists (
                id TEXT PRIMARY KEY,
                updated_at TEXT NOT NULL,
                json TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS shared_snapshots (
                list_id TEXT PRIMARY KEY,
                etag TEXT,
                json TEXT NOT NULL
            );
            """;
        await cmd.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);

        _connection = conn;
        return conn;
    }

    private static string Sanitize(string raw)
    {
        var chars = raw.Select(c => char.IsLetterOrDigit(c) || c is '-' or '_' or '.' ? c : '_').ToArray();
        return chars.Length == 0 ? "unknown" : new string(chars);
    }

    public async ValueTask DisposeAsync()
    {
        await _lock.WaitAsync().ConfigureAwait(false);
        try
        {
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
            _lock.Release();
            _lock.Dispose();
        }
    }
}
