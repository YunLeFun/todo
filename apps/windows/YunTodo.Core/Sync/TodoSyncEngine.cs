using System.Collections.Concurrent;
using Yunle.Auth;
using YunTodo.Core.Models;
using YunTodo.Core.Storage;
using YunTodo.Core.Repository;

namespace YunTodo.Core.Sync;

public sealed class SyncRunException : Exception
{
    public IReadOnlyList<SyncNotice> Notices { get; }

    public SyncRunException(Exception innerException, IReadOnlyList<SyncNotice> notices)
        : base(innerException.Message, innerException)
    {
        Notices = notices;
    }
}

/// <summary>
/// Offline-first `/v1/todos` sync engine operating strictly inside a per-(deployment, subject) partition.
/// </summary>
public sealed class TodoSyncEngine
{
    private static readonly HashSet<int> PermanentRejectionStatuses = [400, 404, 413, 422];

    private readonly ITodoApiClient _apiClient;
    private readonly Func<long> _nowMs;
    private readonly ConcurrentDictionary<string, SemaphoreSlim> _partitionLocks = new(StringComparer.Ordinal);

    public TodoSyncEngine(ITodoApiClient apiClient, Func<long>? nowMs = null)
    {
        _apiClient = apiClient;
        _nowMs = nowMs ?? (() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
    }

    public string DeploymentKey => _apiClient.DeploymentKey;

    public async Task<SyncRunResult> SyncPartitionAsync(
        SqliteTodoStore store,
        string expectedSubject,
        CancellationToken cancellationToken = default)
    {
        if (!string.Equals(store.Partition.DeploymentKey, _apiClient.DeploymentKey, StringComparison.Ordinal))
            throw new SessionSwitchedException("同步客户端与本地数据库部署环境不一致，已中止同步。");

        var lockKey = $"{store.Partition.DeploymentKey}::{store.Partition.Subject}";
        var gate = _partitionLocks.GetOrAdd(lockKey, _ => new SemaphoreSlim(1, 1));

        await gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var prefs = ListGroupPreferences.Parse(await store.GetMetaValueAsync(TodoRepository.ListGroupPrefsMetaKey, cancellationToken));
            var initialPull = await PullAllAsync(store, expectedSubject, cancellationToken, prefs).ConfigureAwait(false);
            var flushed = await FlushQueueAsync(store, expectedSubject, cancellationToken).ConfigureAwait(false);

            var finalPull = initialPull;
            var totalPulled = initialPull.PulledCount;

            if (flushed.FlushedCount > 0 || flushed.Notices.Count > 0 || flushed.NeedsReconcile)
            {
                try
                {
                    finalPull = await PullAllAsync(store, expectedSubject, cancellationToken).ConfigureAwait(false);
                    totalPulled += finalPull.PulledCount;
                }
                catch (Exception ex) when (flushed.Notices.Count > 0)
                {
                    throw new SyncRunException(ex, flushed.Notices);
                }
            }

            return new SyncRunResult(
                PulledCount: totalPulled,
                FlushedCount: flushed.FlushedCount,
                Notices: flushed.Notices,
                Cursor: finalPull.Cursor,
                LastSyncedAtMs: finalPull.LastSyncedAtMs);
        }
        finally
        {
            gate.Release();
        }
    }

    private async Task<(int PulledCount, string Cursor, long LastSyncedAtMs)> PullAllAsync(
        SqliteTodoStore store,
        string expectedSubject,
        CancellationToken cancellationToken, ListGroupPreferences? sidebar = null)
    {
        var persistedCursor = await store.GetCursorAsync(cancellationToken).ConfigureAwait(false);
        var requestCursor = persistedCursor;
        var encounteredSkipped = false;
        var pulledCount = 0;
        long syncedAtMs = _nowMs();

        while (true)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var page = sidebar is null
                ? await _apiClient.SyncPageAsync(requestCursor, 100, expectedSubject, cancellationToken).ConfigureAwait(false)
                : await _apiClient.SyncSidebarAsync(requestCursor, 100, expectedSubject, sidebar, cancellationToken).ConfigureAwait(false);
            if (sidebar is { } sent && page.Sidebar is { } remote)
            {
                await store.EditSidebarAsync(TodoRepository.ListGroupPrefsMetaKey, false,
                    (_, latest) => new(latest.Accept(remote, sent)), cancellationToken).ConfigureAwait(false);
            }
            sidebar = null;
            syncedAtMs = _nowMs();
            var (appliedCount, skippedCount) = await store.ApplyPulledRecordsAndUpdateMetaAsync(
                page.Records,
                cursorOnNoSkip: page.Cursor,
                currentPersistedCursor: persistedCursor,
                alreadyEncounteredSkipped: encounteredSkipped,
                syncedAtMs: syncedAtMs,
                cancellationToken).ConfigureAwait(false);
            pulledCount += appliedCount;

            if (skippedCount > 0)
                encounteredSkipped = true;
            if (!encounteredSkipped)
                persistedCursor = page.Cursor;

            requestCursor = page.Cursor;
            if (!page.HasMore)
                break;
        }

        return (pulledCount, persistedCursor, syncedAtMs);
    }

    private async Task<(int FlushedCount, IReadOnlyList<SyncNotice> Notices, bool NeedsReconcile)> FlushQueueAsync(
        SqliteTodoStore store,
        string expectedSubject,
        CancellationToken cancellationToken)
    {
        var notices = new List<SyncNotice>();
        var flushedCount = 0;
        var needsReconcile = false;
        var deferredRecordIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var freedTaskSlot = false;
        var emittedLimitNotice = false;

        while (true)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var mutation = await store.ClaimNextOutboxMutationAsync(deferredRecordIds, cancellationToken).ConfigureAwait(false);

            if (mutation is null)
            {
                if (deferredRecordIds.Count > 0 && freedTaskSlot)
                {
                    deferredRecordIds.Clear();
                    freedTaskSlot = false;
                    continue;
                }
                break;
            }

            try
            {
                var response = await _apiClient.ApplyMutationAsync(mutation, expectedSubject, cancellationToken).ConfigureAwait(false);
                await store.ConfirmMutationAsync(mutation.MutationId, response.Record, cancellationToken).ConfigureAwait(false);
                if (mutation.Kind == TodoRecordKind.Task && mutation.PayloadJson is null)
                    freedTaskSlot = true;

                flushedCount++;
            }
            catch (SessionSwitchedException ex)
            {
                throw WrapIfNotices(ex, notices);
            }
            catch (YunleAuthException ex)
            {
                throw WrapIfNotices(ex, notices);
            }
            catch (TodoApiException ex)
            {
                if (ex.StatusCode == 401 || ex.StatusCode == 403)
                    throw WrapIfNotices(ex, notices);

                if (ex.StatusCode >= 500 || ex.StatusCode == 429)
                {
                    await store.RecordMutationAttemptAsync(mutation.MutationId, ex.Message, cancellationToken).ConfigureAwait(false);
                    throw WrapIfNotices(ex, notices);
                }

                if (ex.StatusCode == 402 && string.Equals(ex.Code, "task_limit_exceeded", StringComparison.Ordinal))
                {
                    var message = string.IsNullOrWhiteSpace(ex.Message)
                        ? "普通用户待办条数已达上限（含已完成），该待办已暂存在本地；清理已完成待办或升级会员后将自动同步。"
                        : ex.Message;
                    await store.ReconcileQuotaRejectedMutationAsync(mutation.MutationId, message, cancellationToken).ConfigureAwait(false);
                    deferredRecordIds.Add(mutation.RecordId);
                    if (!emittedLimitNotice)
                    {
                        emittedLimitNotice = true;
                        notices.Add(NewNotice(SyncNoticeKind.Error, message));
                    }
                    continue;
                }

                if (ex.StatusCode == 409)
                {
                    if (string.Equals(ex.Code, "version_conflict", StringComparison.Ordinal))
                    {
                        if (mutation.BaseVersion == 0
                            && mutation.PayloadJson is null
                            && ex.ConflictRecord is { Version: 1, DeletedAt: null } conflict
                            && await store.RebasePendingOutboxMutationAsync(mutation.MutationId, conflict.Version, cancellationToken).ConfigureAwait(false))
                        {
                            continue;
                        }

                        var serverCompleted = false;
                        if (ex.ConflictRecord?.Value is { } conflictVal && conflictVal.ValueKind == System.Text.Json.JsonValueKind.Object)
                        {
                            var parsed = TodoJson.ParseTaskValue(conflictVal.GetRawText());
                            serverCompleted = parsed?.IsCompleted ?? false;
                        }

                        var dropped = await store.ResolveDroppedMutationAsync(
                            mutation.MutationId,
                            conflictRecord: ex.ConflictRecord,
                            deleteRecordId: ex.ConflictRecord is null ? mutation.RecordId : null,
                            resetCursor: false,
                            cancelDependents: !serverCompleted,
                            cancellationToken).ConfigureAwait(false);

                        if (dropped)
                            notices.Add(NewNotice(SyncNoticeKind.Conflict, "检测到多端并发修改冲突，已按云端最新版本合并。"));
                    }
                    else
                    {
                        var shouldReset = mutation.BaseVersion > 0
                            || string.Equals(ex.Code, "list_not_empty", StringComparison.Ordinal)
                            || string.Equals(ex.Code, "list_not_found", StringComparison.Ordinal);

                        await store.ResolveDroppedMutationAsync(
                            mutation.MutationId,
                            conflictRecord: null,
                            deleteRecordId: mutation.BaseVersion == 0 ? mutation.RecordId : null,
                            resetCursor: shouldReset,
                            cancelDependents: true,
                            cancellationToken).ConfigureAwait(false);

                        needsReconcile = true;
                        var message = ex.Code switch
                        {
                            "list_not_empty" => "清单中仍有未完成的云端待办，已恢复该清单并同步最新状态。",
                            "list_not_found" => "目标清单已在其他设备删除，已同步最新清单状态。",
                            _ => $"操作冲突（{ex.Code}），已跳过该待发送变更。",
                        };
                        notices.Add(NewNotice(SyncNoticeKind.Conflict, message));
                    }

                    continue;
                }

                if (PermanentRejectionStatuses.Contains(ex.StatusCode))
                {
                    await store.ResolveDroppedMutationAsync(
                        mutation.MutationId,
                        conflictRecord: null,
                        deleteRecordId: mutation.BaseVersion == 0 ? mutation.RecordId : null,
                        resetCursor: mutation.BaseVersion > 0,
                        cancelDependents: true,
                        cancellationToken).ConfigureAwait(false);

                    if (mutation.BaseVersion > 0)
                        needsReconcile = true;

                    notices.Add(NewNotice(SyncNoticeKind.Error, string.IsNullOrWhiteSpace(ex.Message) ? "提交待办变更失败" : ex.Message));
                    continue;
                }

                await store.RecordMutationAttemptAsync(mutation.MutationId, ex.Message, cancellationToken).ConfigureAwait(false);
                throw WrapIfNotices(ex, notices);
            }
            catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException)
            {
                await store.RecordMutationAttemptAsync(mutation.MutationId, ex.Message, cancellationToken).ConfigureAwait(false);
                throw WrapIfNotices(ex, notices);
            }
        }

        return (flushedCount, notices, needsReconcile);
    }

    private static Exception WrapIfNotices(Exception ex, List<SyncNotice> notices) =>
        notices.Count > 0 ? new SyncRunException(ex, notices) : ex;

    private static SyncNotice NewNotice(SyncNoticeKind kind, string message) =>
        new(Guid.NewGuid().ToString("D").ToLowerInvariant(), kind, message);
}
