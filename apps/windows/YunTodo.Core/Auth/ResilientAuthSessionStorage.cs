using Yunle.Auth;

namespace YunTodo.Core.Auth;

/// <summary>
/// Wraps an <see cref="IAuthSessionStorage"/> with bounded write retries and tracks
/// unpersisted credential writes/clears for already-accepted sessions so shutdown can
/// flush durable state without triggering another token refresh or replaying failed sign-ins.
/// </summary>
public sealed class ResilientAuthSessionStorage : IAuthSessionStorage
{
    private readonly record struct SessionIdentity(string Namespace, string Subject, string SessionId);

    private readonly IAuthSessionStorage _inner;
    private readonly int _maxRetries;
    private readonly TimeSpan _retryDelay;
    private readonly SemaphoreSlim _gate = new(1, 1);
    private readonly object _stateLock = new();

    private SessionIdentity? _acceptedSession;
    private PersistedAuthSession? _pendingWrite;
    private string? _pendingClearNamespace;

    public ResilientAuthSessionStorage(
        IAuthSessionStorage inner,
        int maxRetries = 2,
        TimeSpan? retryDelay = null)
    {
        _inner = inner ?? throw new ArgumentNullException(nameof(inner));
        _maxRetries = Math.Max(0, maxRetries);
        _retryDelay = retryDelay ?? TimeSpan.FromMilliseconds(150);
    }

    public bool HasPendingWrite
    {
        get
        {
            lock (_stateLock)
                return _pendingWrite is not null || _pendingClearNamespace is not null;
        }
    }

    public async Task<PersistedAuthSession?> LoadSessionAsync(
        string storageNamespace,
        CancellationToken cancellationToken = default)
    {
        await _gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            await FlushPendingLockedAsync(cancellationToken).ConfigureAwait(false);
            lock (_stateLock)
            {
                if (_pendingWrite is { } pending
                    && string.Equals(pending.Namespace, storageNamespace, StringComparison.Ordinal))
                {
                    _acceptedSession = ToIdentity(pending);
                    return pending;
                }
                if (_pendingClearNamespace is not null
                    && string.Equals(_pendingClearNamespace, storageNamespace, StringComparison.Ordinal))
                {
                    return null;
                }
            }

            var loaded = await _inner.LoadSessionAsync(storageNamespace, cancellationToken).ConfigureAwait(false);
            lock (_stateLock)
            {
                if (loaded is not null)
                    _acceptedSession = ToIdentity(loaded);
                else if (_acceptedSession is { } existing && string.Equals(existing.Namespace, storageNamespace, StringComparison.Ordinal))
                    _acceptedSession = null;
            }
            return loaded;
        }
        finally
        {
            _gate.Release();
        }
    }

    public async Task SaveSessionAsync(PersistedAuthSession session, CancellationToken cancellationToken = default)
    {
        await _gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var identity = ToIdentity(session);
            bool isUpdateForAcceptedSession;
            lock (_stateLock)
            {
                isUpdateForAcceptedSession = _acceptedSession is { } accepted && accepted == identity;
            }

            Exception? lastError = null;
            for (var attempt = 0; attempt <= _maxRetries; attempt++)
            {
                try
                {
                    await _inner.SaveSessionAsync(session, cancellationToken).ConfigureAwait(false);
                    lock (_stateLock)
                    {
                        _acceptedSession = identity;
                        _pendingWrite = null;
                        _pendingClearNamespace = null;
                    }
                    return;
                }
                catch (Exception ex) when (attempt < _maxRetries && ex is not OperationCanceledException)
                {
                    lastError = ex;
                    if (_retryDelay > TimeSpan.Zero)
                    {
                        await Task.Delay(_retryDelay, cancellationToken).ConfigureAwait(false);
                    }
                }
                catch (Exception ex)
                {
                    lastError = ex;
                    break;
                }
            }

            if (isUpdateForAcceptedSession)
            {
                // Queue the update for the already-accepted session AND return normally so YunleAuthClient
                // advances its live _activeSession to the rotated refresh token instead of replaying the old one.
                lock (_stateLock)
                {
                    _pendingWrite = session;
                    _pendingClearNamespace = null;
                }
                return;
            }

            // Never queue or replay a failed new sign-in / account-switch write.
            if (lastError is not null)
                throw lastError;
        }
        finally
        {
            _gate.Release();
        }
    }

    public async Task DeleteSessionAsync(string storageNamespace, CancellationToken cancellationToken = default)
    {
        await _gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            // Supersede any pending write immediately so a failed delete never resurrects old credentials.
            lock (_stateLock)
            {
                if (_acceptedSession is { } accepted
                    && string.Equals(accepted.Namespace, storageNamespace, StringComparison.Ordinal))
                {
                    _acceptedSession = null;
                }
                if (_pendingWrite is { } pending
                    && string.Equals(pending.Namespace, storageNamespace, StringComparison.Ordinal))
                {
                    _pendingWrite = null;
                }
                _pendingClearNamespace = storageNamespace;
            }

            Exception? lastError = null;
            for (var attempt = 0; attempt <= _maxRetries; attempt++)
            {
                try
                {
                    await _inner.DeleteSessionAsync(storageNamespace, cancellationToken).ConfigureAwait(false);
                    lock (_stateLock)
                    {
                        if (string.Equals(_pendingClearNamespace, storageNamespace, StringComparison.Ordinal))
                            _pendingClearNamespace = null;
                    }
                    return;
                }
                catch (Exception ex) when (attempt < _maxRetries && ex is not OperationCanceledException)
                {
                    lastError = ex;
                    if (_retryDelay > TimeSpan.Zero)
                    {
                        await Task.Delay(_retryDelay, cancellationToken).ConfigureAwait(false);
                    }
                }
                catch (Exception ex)
                {
                    lastError = ex;
                    break;
                }
            }

            if (lastError is not null)
                throw lastError;
        }
        finally
        {
            _gate.Release();
        }
    }

    public async Task<bool> TryFlushPendingWriteAsync(CancellationToken cancellationToken = default)
    {
        try
        {
            await _gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
            return !HasPendingWrite;
        }

        try
        {
            await FlushPendingLockedAsync(cancellationToken).ConfigureAwait(false);
            return !HasPendingWrite;
        }
        finally
        {
            _gate.Release();
        }
    }

    private async Task FlushPendingLockedAsync(CancellationToken cancellationToken)
    {
        PersistedAuthSession? pendingWrite;
        string? pendingClear;
        lock (_stateLock)
        {
            pendingWrite = _pendingWrite;
            pendingClear = _pendingClearNamespace;
        }

        if (pendingClear is not null)
        {
            try
            {
                await _inner.DeleteSessionAsync(pendingClear, cancellationToken).ConfigureAwait(false);
                lock (_stateLock)
                {
                    if (string.Equals(_pendingClearNamespace, pendingClear, StringComparison.Ordinal))
                        _pendingClearNamespace = null;
                }
            }
            catch
            {
                // Keep pending marker intact for a later flush attempt.
            }
            return;
        }

        if (pendingWrite is not null)
        {
            try
            {
                await _inner.SaveSessionAsync(pendingWrite, cancellationToken).ConfigureAwait(false);
                lock (_stateLock)
                {
                    if (ReferenceEquals(_pendingWrite, pendingWrite))
                        _pendingWrite = null;
                }
            }
            catch
            {
                // Keep pending write intact for a later flush attempt.
            }
        }
    }

    private static SessionIdentity ToIdentity(PersistedAuthSession session) =>
        new(session.Namespace, session.Subject, session.SessionId);

    public Task<PersistedPendingFlow?> LoadPendingFlowAsync(
        string storageNamespace,
        CancellationToken cancellationToken = default) =>
        _inner.LoadPendingFlowAsync(storageNamespace, cancellationToken);

    public Task SavePendingFlowAsync(PersistedPendingFlow flow, CancellationToken cancellationToken = default) =>
        _inner.SavePendingFlowAsync(flow, cancellationToken);

    public Task DeletePendingFlowAsync(string storageNamespace, CancellationToken cancellationToken = default) =>
        _inner.DeletePendingFlowAsync(storageNamespace, cancellationToken);
}
