namespace YunleTodo.Core.Repository;

/// <summary>
/// Tracks per-list snapshot and membership-revocation sequence barriers so stale
/// responses or delayed partial edits cannot un-revoke or overwrite newer list state,
/// and preserves outstanding revocations / disk purges across workspace resets.
/// </summary>
public sealed class SharedListCacheOrderTracker
{
    private readonly record struct CacheState(
        long Seq,
        long RevokedBarrierSeq,
        long? Revision,
        bool Revoked,
        bool NeedsDiskPurge);

    private readonly object _gate = new();
    private readonly Dictionary<string, CacheState> _stateByKey = new(StringComparer.Ordinal);
    private long _sequence;

    public long NextSequence() => Interlocked.Increment(ref _sequence);

    public void Clear()
    {
        lock (_gate)
            _stateByKey.Clear();
    }

    public void ResetNonRevokedEntries()
    {
        lock (_gate)
        {
            var nonRevokedKeys = _stateByKey
                .Where(kv => !kv.Value.Revoked)
                .Select(kv => kv.Key)
                .ToList();
            foreach (var key in nonRevokedKeys)
                _stateByKey.Remove(key);
        }
    }

    public bool IsCacheReadBlocked(string cacheKey)
    {
        lock (_gate)
            return _stateByKey.TryGetValue(cacheKey, out var state) && state.Revoked;
    }

    public bool IsRequestInvalidatedByRevocation(string cacheKey, long requestSeq)
    {
        lock (_gate)
            return _stateByKey.TryGetValue(cacheKey, out var state)
                && state.Revoked
                && requestSeq <= state.RevokedBarrierSeq;
    }

    public bool CanBeginSave(
        string cacheKey,
        long requestSeq,
        long? nextRevision,
        bool allowRestoreFromRevoked)
    {
        lock (_gate)
            return CanBeginSaveLocked(cacheKey, requestSeq, nextRevision, allowRestoreFromRevoked);
    }

    public bool TryCommitSave(
        string cacheKey,
        long requestSeq,
        long? nextRevision,
        bool allowRestoreFromRevoked)
    {
        lock (_gate)
        {
            if (!CanBeginSaveLocked(cacheKey, requestSeq, nextRevision, allowRestoreFromRevoked))
                return false;

            var hasLatest = _stateByKey.TryGetValue(cacheKey, out var latest);
            var prevRevokedBarrierSeq = hasLatest ? latest.RevokedBarrierSeq : 0;
            _stateByKey[cacheKey] = new CacheState(
                Seq: requestSeq,
                RevokedBarrierSeq: prevRevokedBarrierSeq,
                Revision: nextRevision,
                Revoked: false,
                NeedsDiskPurge: false);
            return true;
        }
    }

    public bool TryRevoke(string cacheKey, long requestSeq, out long barrierSeq)
    {
        lock (_gate)
        {
            var hasLatest = _stateByKey.TryGetValue(cacheKey, out var latest);
            if (hasLatest && requestSeq <= latest.RevokedBarrierSeq)
            {
                barrierSeq = latest.RevokedBarrierSeq;
                return false;
            }

            var nextBarrier = NextSequence();
            barrierSeq = hasLatest ? Math.Max(nextBarrier, latest.RevokedBarrierSeq) : nextBarrier;
            _stateByKey[cacheKey] = new CacheState(
                Seq: Math.Max(barrierSeq, hasLatest ? latest.Seq : 0),
                RevokedBarrierSeq: barrierSeq,
                Revision: null,
                Revoked: true,
                NeedsDiskPurge: true);
            return true;
        }
    }

    public bool ShouldDeleteDiskCache(string cacheKey, long barrierSeq)
    {
        lock (_gate)
        {
            return _stateByKey.TryGetValue(cacheKey, out var current)
                && current.Revoked
                && current.RevokedBarrierSeq == barrierSeq
                && current.NeedsDiskPurge;
        }
    }

    public void MarkDiskPurgeCompleted(string cacheKey, long barrierSeq)
    {
        lock (_gate)
        {
            if (_stateByKey.TryGetValue(cacheKey, out var current)
                && current.Revoked
                && current.RevokedBarrierSeq == barrierSeq
                && current.NeedsDiskPurge)
            {
                _stateByKey[cacheKey] = current with { NeedsDiskPurge = false };
            }
        }
    }

    public IReadOnlyList<(string ListId, long BarrierSeq)> GetPendingDiskPurgesForAccount(
        string deploymentKey,
        string subject)
    {
        var prefix = $"{deploymentKey}::{subject}::";
        lock (_gate)
        {
            var pending = new List<(string ListId, long BarrierSeq)>();
            foreach (var (key, state) in _stateByKey)
            {
                if (state.Revoked
                    && state.NeedsDiskPurge
                    && key.StartsWith(prefix, StringComparison.Ordinal))
                {
                    var listId = key[prefix.Length..];
                    if (!string.IsNullOrEmpty(listId))
                        pending.Add((listId, state.RevokedBarrierSeq));
                }
            }
            return pending;
        }
    }

    private bool CanBeginSaveLocked(
        string cacheKey,
        long requestSeq,
        long? nextRevision,
        bool allowRestoreFromRevoked)
    {
        if (!_stateByKey.TryGetValue(cacheKey, out var latest))
            return true;

        if (latest.Revoked)
            return allowRestoreFromRevoked && requestSeq > latest.RevokedBarrierSeq;

        if (nextRevision.HasValue && latest.Revision.HasValue)
        {
            return nextRevision.Value > latest.Revision.Value
                || (nextRevision.Value == latest.Revision.Value && requestSeq >= latest.Seq);
        }

        return requestSeq >= latest.Seq;
    }
}
