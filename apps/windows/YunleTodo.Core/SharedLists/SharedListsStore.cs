using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text;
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
    private sealed class PartitionMarkerState
    {
        public readonly object Gate = new();
        public readonly Dictionary<string, long> InMemoryRevokedVersions = new(StringComparer.Ordinal);
        public readonly Dictionary<string, long> LastMarkedVersionById = new(StringComparer.Ordinal);
        public long Clock;
    }

    private static readonly ConcurrentDictionary<string, PartitionMarkerState> PartitionMarkersByPath =
        new(OperatingSystem.IsWindows() ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal);

    private readonly string _databasePath;
    private readonly string _revokedMarkerPath;
    private readonly PartitionMarkerState _partitionMarkerState;
    private readonly SemaphoreSlim _lock = new(1, 1);
    private SqliteConnection? _connection;
    private bool _disposed;
    private int _disposeRequested;

    public string DeploymentKey { get; }
    public string Subject { get; }
    public string DatabasePath => _databasePath;
    public string RevokedMarkerPath => _revokedMarkerPath;

    public SharedListsStore(string deploymentKey, string subject, string storageRoot)
    {
        DeploymentKey = deploymentKey;
        Subject = subject;
        var hash = Convert.ToHexString(
            SHA256.HashData(Encoding.UTF8.GetBytes($"{deploymentKey}::{subject}")))[..24].ToLowerInvariant();
        _databasePath = Path.Combine(storageRoot, $"shared-{hash}.sqlite");
        _revokedMarkerPath = Path.Combine(storageRoot, $"shared-{hash}.revoked.json");
        _partitionMarkerState = PartitionMarkersByPath.GetOrAdd(
            Path.GetFullPath(_revokedMarkerPath),
            static _ => new PartitionMarkerState());
    }

    public bool MatchesPartition(string deploymentKey, string subject) =>
        string.Equals(DeploymentKey, deploymentKey, StringComparison.Ordinal)
        && string.Equals(Subject, subject, StringComparison.Ordinal);

    public bool TryMarkListRevoked(string listId, out long markerVersion)
    {
        if (string.IsNullOrWhiteSpace(listId))
        {
            markerVersion = 0;
            return false;
        }

        lock (_partitionMarkerState.Gate)
        {
            markerVersion = ++_partitionMarkerState.Clock;
            _partitionMarkerState.InMemoryRevokedVersions[listId] = markerVersion;
            _partitionMarkerState.LastMarkedVersionById[listId] = markerVersion;

            if (!TryReadDiskMarkersLocked(out var diskIds))
                return false;

            diskIds.UnionWith(_partitionMarkerState.InMemoryRevokedVersions.Keys);
            diskIds.Add(listId);
            try
            {
                PersistRevokedMarkersLocked(diskIds);
                return true;
            }
            catch
            {
                return false;
            }
        }
    }

    public long MarkListRevoked(string listId)
    {
        _ = TryMarkListRevoked(listId, out var version);
        return version;
    }

    public void ClearListRevokedMarker(string listId, long? expectedVersion = null)
    {
        if (string.IsNullOrWhiteSpace(listId))
            return;

        lock (_partitionMarkerState.Gate)
        {
            var currentVer = _partitionMarkerState.LastMarkedVersionById.TryGetValue(listId, out var recordedVer)
                ? recordedVer
                : 0L;
            if (expectedVersion.HasValue && currentVer != expectedVersion.Value)
                return;

            _partitionMarkerState.InMemoryRevokedVersions.Remove(listId);

            if (!TryReadDiskMarkersLocked(out var diskIds))
                return;

            var removed = diskIds.Remove(listId);
            foreach (var memId in _partitionMarkerState.InMemoryRevokedVersions.Keys)
            {
                if (diskIds.Add(memId))
                    removed = true;
            }

            if (!removed)
                return;

            try
            {
                PersistRevokedMarkersLocked(diskIds);
            }
            catch
            {
                // Keep store functional if sidecar update/delete fails after SQLite commit.
            }
        }
    }

    public bool IsListRevokedMarked(string listId)
    {
        if (string.IsNullOrWhiteSpace(listId))
            return false;

        lock (_partitionMarkerState.Gate)
        {
            if (_partitionMarkerState.InMemoryRevokedVersions.ContainsKey(listId))
                return true;

            if (!TryReadDiskMarkersLocked(out var diskIds))
                return true; // Fail closed when marker state is unreadable/unknown; retry on next check.

            return diskIds.Contains(listId);
        }
    }

    private bool TrySnapshotRevokedMarkers(out Dictionary<string, long> combined)
    {
        lock (_partitionMarkerState.Gate)
        {
            var copy = new Dictionary<string, long>(_partitionMarkerState.InMemoryRevokedVersions, StringComparer.Ordinal);
            if (!TryReadDiskMarkersLocked(out var diskIds))
            {
                combined = copy;
                return false;
            }

            foreach (var id in diskIds)
            {
                if (!copy.ContainsKey(id))
                {
                    var recordedVer = _partitionMarkerState.LastMarkedVersionById.TryGetValue(id, out var v) ? v : 0L;
                    copy[id] = recordedVer;
                }
            }

            combined = copy;
            return true;
        }
    }

    private void ClearAllRevokedMarkers()
    {
        lock (_partitionMarkerState.Gate)
        {
            _partitionMarkerState.InMemoryRevokedVersions.Clear();
            _partitionMarkerState.LastMarkedVersionById.Clear();
            try
            {
                File.Delete(_revokedMarkerPath);
            }
            catch (FileNotFoundException)
            {
            }
            catch (DirectoryNotFoundException)
            {
            }
            catch
            {
                // Best effort when clearing all cache files.
            }
        }
    }

    private bool TryReadDiskMarkersLocked(out HashSet<string> diskIds)
    {
        diskIds = new HashSet<string>(StringComparer.Ordinal);
        try
        {
            using var stream = new FileStream(_revokedMarkerPath, FileMode.Open, FileAccess.Read, FileShare.Read);
            var ids = JsonSerializer.Deserialize<string[]>(stream, TodoJson.CamelCaseOptions);
            if (ids is null)
                return false;

            foreach (var id in ids)
            {
                if (!string.IsNullOrWhiteSpace(id))
                    diskIds.Add(id);
            }
            return true;
        }
        catch (FileNotFoundException)
        {
            return true;
        }
        catch (DirectoryNotFoundException)
        {
            return true;
        }
        catch
        {
            // Never cache an empty set on permission/access errors, transient I/O errors, or malformed JSON.
            return false;
        }
    }

    private void PersistRevokedMarkersLocked(HashSet<string> diskIds)
    {
        if (diskIds.Count == 0)
        {
            try
            {
                File.Delete(_revokedMarkerPath);
            }
            catch (FileNotFoundException)
            {
            }
            catch (DirectoryNotFoundException)
            {
            }
            return;
        }

        var dir = Path.GetDirectoryName(_revokedMarkerPath);
        if (!string.IsNullOrEmpty(dir))
            Directory.CreateDirectory(dir);

        var tmpPath = $"{_revokedMarkerPath}.{Guid.NewGuid():N}.tmp";
        var payload = JsonSerializer.Serialize(
            diskIds.OrderBy(x => x, StringComparer.Ordinal).ToArray(),
            TodoJson.CamelCaseOptions);
        try
        {
            File.WriteAllText(tmpPath, payload);
            File.Move(tmpPath, _revokedMarkerPath, overwrite: true);
        }
        catch
        {
            try
            {
                if (File.Exists(tmpPath))
                    File.Delete(tmpPath);
            }
            catch
            {
                // Ignore temp cleanup failure.
            }
            throw;
        }
    }

    public Task<IReadOnlyList<SharedListSummary>> GetCachedListsAsync(CancellationToken cancellationToken = default) =>
        Task.Run<IReadOnlyList<SharedListSummary>>(async () =>
        {
            if (!TrySnapshotRevokedMarkers(out var revokedIds))
                return [];

            await _lock.WaitAsync(cancellationToken).ConfigureAwait(false);
            try
            {
                var conn = await EnsureOpenLockedAsync(cancellationToken).ConfigureAwait(false);
                if (!TrySnapshotRevokedMarkers(out revokedIds))
                    return [];

                await using var cmd = conn.CreateCommand();
                cmd.CommandText = "SELECT json FROM shared_lists ORDER BY updated_at DESC;";
                var results = new List<SharedListSummary>();
                await using var reader = await cmd.ExecuteReaderAsync(cancellationToken).ConfigureAwait(false);
                while (await reader.ReadAsync(cancellationToken).ConfigureAwait(false))
                {
                    var parsed = JsonSerializer.Deserialize<SharedListSummary>(reader.GetString(0), TodoJson.CamelCaseOptions);
                    if (parsed is not null && !revokedIds.ContainsKey(parsed.Id))
                        results.Add(parsed);
                }
                return results;
            }
            finally
            {
                _lock.Release();
            }
        }, cancellationToken);

    public Task SaveListsAsync(IReadOnlyList<SharedListSummary> lists, CancellationToken cancellationToken = default) =>
        Task.Run(async () =>
        {
            if (!TrySnapshotRevokedMarkers(out var revokedIds))
                return;

            await _lock.WaitAsync(cancellationToken).ConfigureAwait(false);
            try
            {
                var conn = await EnsureOpenLockedAsync(cancellationToken).ConfigureAwait(false);
                if (!TrySnapshotRevokedMarkers(out revokedIds))
                    return;

                await using var tx = (SqliteTransaction)await conn.BeginTransactionAsync(cancellationToken).ConfigureAwait(false);

                await using (var delCmd = conn.CreateCommand())
                {
                    delCmd.Transaction = tx;
                    delCmd.CommandText = "DELETE FROM shared_lists;";
                    await delCmd.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
                }

                foreach (var list in lists)
                {
                    if (revokedIds.ContainsKey(list.Id))
                        continue;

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
        }, cancellationToken);

    public Task<(SharedListSnapshot? Snapshot, string? ETag)> GetSnapshotAsync(string listId, CancellationToken cancellationToken = default)
    {
        if (IsListRevokedMarked(listId))
            return Task.FromResult<(SharedListSnapshot?, string?)>((null, null));

        return Task.Run<(SharedListSnapshot? Snapshot, string? ETag)>(async () =>
        {
            await _lock.WaitAsync(cancellationToken).ConfigureAwait(false);
            try
            {
                if (IsListRevokedMarked(listId))
                    return (null, null);

                var conn = await EnsureOpenLockedAsync(cancellationToken).ConfigureAwait(false);
                if (IsListRevokedMarked(listId))
                    return (null, null);

                await using var cmd = conn.CreateCommand();
                cmd.CommandText = "SELECT etag, json FROM shared_snapshots WHERE list_id = $id LIMIT 1;";
                cmd.Parameters.AddWithValue("$id", listId);
                await using var reader = await cmd.ExecuteReaderAsync(cancellationToken).ConfigureAwait(false);
                if (!await reader.ReadAsync(cancellationToken).ConfigureAwait(false))
                    return (null, null);

                var etag = reader.IsDBNull(0) ? null : reader.GetString(0);
                var snapshot = JsonSerializer.Deserialize<SharedListSnapshot>(reader.GetString(1), TodoJson.CamelCaseOptions);
                if (IsListRevokedMarked(listId))
                    return (null, null);

                return (snapshot, etag);
            }
            finally
            {
                _lock.Release();
            }
        }, cancellationToken);
    }

    public Task SaveSnapshotAsync(string listId, SharedListSnapshot snapshot, string? etag, CancellationToken cancellationToken = default) =>
        Task.Run(async () =>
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
        }, cancellationToken);

    public Task DeleteListCacheAsync(string listId, CancellationToken cancellationToken = default)
    {
        var markerPersisted = TryMarkListRevoked(listId, out var markerVersion);
        return Task.Run(async () =>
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
                ClearListRevokedMarker(listId, markerVersion);
            }
            catch
            {
                if (!markerPersisted)
                    _ = TryMarkListRevoked(listId, out _);
                throw;
            }
            finally
            {
                _lock.Release();
            }
        }, cancellationToken);
    }

    public Task ClearAllAsync(CancellationToken cancellationToken = default) =>
        Task.Run(async () =>
        {
            await _lock.WaitAsync(cancellationToken).ConfigureAwait(false);
            try
            {
                var conn = await EnsureOpenLockedAsync(cancellationToken).ConfigureAwait(false);
                await using var cmd = conn.CreateCommand();
                cmd.CommandText = "DELETE FROM shared_lists; DELETE FROM shared_snapshots;";
                await cmd.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
                ClearAllRevokedMarkers();
            }
            finally
            {
                _lock.Release();
            }
        }, cancellationToken);

    private async Task<SqliteConnection> EnsureOpenLockedAsync(CancellationToken cancellationToken)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        if (_connection is not null)
            return _connection;

        var dir = Path.GetDirectoryName(_databasePath);
        if (!string.IsNullOrEmpty(dir))
            Directory.CreateDirectory(dir);

        // Each store owns one long-lived connection. Reopening after a read-only
        // session must obtain a fresh handle so pending revocations can be purged.
        var conn = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = _databasePath,
            Pooling = false,
        }.ToString());
        await conn.OpenAsync(cancellationToken).ConfigureAwait(false);

        await using (var cmd = conn.CreateCommand())
        {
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
        }

        if (TrySnapshotRevokedMarkers(out var pendingPurges) && pendingPurges.Count > 0)
        {
            try
            {
                await using var purgeTx = (SqliteTransaction)await conn.BeginTransactionAsync(cancellationToken).ConfigureAwait(false);
                foreach (var revokedId in pendingPurges.Keys)
                {
                    await using (var cmd1 = conn.CreateCommand())
                    {
                        cmd1.Transaction = purgeTx;
                        cmd1.CommandText = "DELETE FROM shared_lists WHERE id = $id;";
                        cmd1.Parameters.AddWithValue("$id", revokedId);
                        await cmd1.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
                    }

                    await using (var cmd2 = conn.CreateCommand())
                    {
                        cmd2.Transaction = purgeTx;
                        cmd2.CommandText = "DELETE FROM shared_snapshots WHERE list_id = $id;";
                        cmd2.Parameters.AddWithValue("$id", revokedId);
                        await cmd2.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
                    }
                }

                await purgeTx.CommitAsync(cancellationToken).ConfigureAwait(false);
                foreach (var (revokedId, version) in pendingPurges)
                    ClearListRevokedMarker(revokedId, version);
            }
            catch
            {
                // Leave durable markers intact when SQLite purge fails (e.g., locked or read-only database).
            }
        }

        _connection = conn;
        return conn;
    }

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposeRequested, 1) != 0)
            return;

        await _lock.WaitAsync().ConfigureAwait(false);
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
