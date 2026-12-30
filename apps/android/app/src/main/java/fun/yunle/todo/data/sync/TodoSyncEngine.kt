package `fun`.yunle.todo.data.sync

import `fun`.yunle.todo.auth.ReauthRequiredException
import `fun`.yunle.todo.auth.SessionSwitchedException
import `fun`.yunle.todo.data.local.MutationDraft
import `fun`.yunle.todo.data.local.RecurringCompletionResult
import `fun`.yunle.todo.data.local.TodoLocalStore
import `fun`.yunle.todo.data.model.ListGroupPreferences
import `fun`.yunle.todo.data.model.PartitionMeta
import `fun`.yunle.todo.data.model.SyncNotice
import `fun`.yunle.todo.data.model.SyncRunResult
import `fun`.yunle.todo.data.model.TodoJson
import `fun`.yunle.todo.data.model.TodoRecord
import `fun`.yunle.todo.data.model.TodoRecordKind
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.io.IOException
import java.time.Instant
import java.time.LocalDate
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong

class SyncRunFailure(
    override val cause: Throwable,
    val notices: List<SyncNotice>,
) : Exception(cause.message, cause)

/**
 * Offline-first `/v1/todos` sync engine operating strictly inside a per-UID partition.
 */
class TodoSyncEngine(
    private val localStore: TodoLocalStore,
    private val apiClient: TodoApiClient,
) {
    private val partitionMutexes = ConcurrentHashMap<String, Mutex>()
    private val lastCreatedAt = AtomicLong(0L)

    fun enqueuePatch(
        uid: String,
        id: String,
        kind: TodoRecordKind,
        localOnly: Boolean = false,
        mutationIdOverride: String? = null,
        dependsOnMutationId: String? = null,
        transform: (persisted: TodoRecord?) -> MutationDraft,
    ): TodoRecord? {
        val nowMs = System.currentTimeMillis()
        val createdAt = lastCreatedAt.updateAndGet { prev -> maxOf(nowMs, prev + 1L) }
        val nowIso = Instant.ofEpochMilli(nowMs).toString()

        return localStore.mutateRecordAndEnqueue(
            uid = uid,
            id = id,
            kind = kind,
            localOnly = localOnly,
            createdAt = createdAt,
            nowIso = nowIso,
            mutationIdOverride = mutationIdOverride,
            dependsOnMutationId = dependsOnMutationId,
            transform = transform,
        )
    }

    fun enqueueMutation(
        uid: String,
        id: String,
        kind: TodoRecordKind,
        @Suppress("UNUSED_PARAMETER") expectedVersion: Int,
        valueJson: String?,
        localOnly: Boolean = false,
        mutationIdOverride: String? = null,
        removeGroup: Boolean = false,
    ): TodoRecord {
        return enqueuePatch(
            uid = uid,
            id = id,
            kind = kind,
            localOnly = localOnly,
            mutationIdOverride = mutationIdOverride,
        ) {
            MutationDraft.Apply(valueJson = valueJson, removeGroup = removeGroup)
        }!!
    }

    fun completeTaskWithRecurrence(
        uid: String,
        taskId: String,
        localOnly: Boolean = false,
        today: LocalDate = LocalDate.now(),
        transform: (persisted: TodoRecord?) -> MutationDraft,
    ): RecurringCompletionResult? {
        val nowMs = System.currentTimeMillis()
        val createdAt = lastCreatedAt.updateAndGet { prev -> maxOf(nowMs, prev + 2L) }
        val nowIso = Instant.ofEpochMilli(nowMs).toString()

        return localStore.completeRecurringTaskAndEnqueue(
            uid = uid,
            taskId = taskId,
            localOnly = localOnly,
            createdAt = createdAt,
            nowIso = nowIso,
            today = today,
            transform = transform,
        )
    }

    fun deleteList(
        uid: String,
        listId: String,
        deleteTasks: Boolean = false,
        localOnly: Boolean = false,
    ): Boolean {
        val nowMs = System.currentTimeMillis()
        val createdAt = lastCreatedAt.updateAndGet { prev -> maxOf(nowMs, prev + 10L) }
        val nowIso = Instant.ofEpochMilli(nowMs).toString()

        return localStore.deleteList(
            uid = uid,
            listId = listId,
            deleteTasks = deleteTasks,
            localOnly = localOnly,
            createdAt = createdAt,
            nowIso = nowIso,
        )
    }

    fun deleteListAndMoveTasksToInbox(
        uid: String,
        listId: String,
        localOnly: Boolean = false,
    ): Boolean = deleteList(
        uid = uid,
        listId = listId,
        deleteTasks = false,
        localOnly = localOnly,
    )

    suspend fun syncPartition(uid: String, expectedSessionId: String? = null, sidebar: ListGroupPreferences? = null): SyncRunResult {
        val mutex = partitionMutexes.getOrPut(uid) { Mutex() }
        return mutex.withLock {
            val initialPull = pullAll(uid, expectedSessionId, sidebar)
            val flushed = flushQueue(uid, expectedSessionId)

            var afterPull = initialPull
            var totalPulled = initialPull.pulledCount
            if (flushed.flushedCount > 0 || flushed.notices.isNotEmpty() || flushed.needsReconcile) {
                afterPull = pullAll(uid, expectedSessionId)
                totalPulled += afterPull.pulledCount
            }

            SyncRunResult(
                pulledCount = totalPulled,
                flushedCount = flushed.flushedCount,
                notices = flushed.notices,
                meta = afterPull.meta,
                sidebar = initialPull.sidebar,
            )
        }
    }

    private suspend fun pullAll(
        uid: String,
        expectedSessionId: String?,
        sidebar: ListGroupPreferences? = null,
    ): PullResult {
        var request = sidebar
        var remote: org.json.JSONObject? = null
        var meta = localStore.getMeta(uid)
        var requestCursor = meta.cursor
        var persistedCursor = meta.cursor
        var encounteredSkipped = false
        var pulledCount = 0

        while (true) {
            val page = request?.let {
                apiClient.syncSidebar(requestCursor, uid, expectedSessionId, it.sidebarRevision ?: 0, it.sidebarBody())
            } ?: apiClient.sync(requestCursor, 100, uid, expectedSessionId)
            request = null
            remote = remote ?: page.sidebar
            // Filter against live queued_mutations inside one SQLite transaction so edits queued
            // while the network request was in flight are never overwritten by stale pulled rows.
            // Keep persisted cursor pinned before any skipped record until the pending mutation
            // completes and a subsequent pull reconciles the skipped server state (including tombstones).
            val applyResult = localStore.putPulledRecordsSkippingPending(uid, page.records)
            pulledCount += applyResult.appliedCount
            if (applyResult.skippedCount > 0) {
                encounteredSkipped = true
            }
            if (!encounteredSkipped) {
                persistedCursor = page.cursor
            }
            meta = PartitionMeta(
                uid = uid,
                cursor = persistedCursor,
                lastSyncedAt = System.currentTimeMillis(),
            )
            localStore.putMeta(meta)
            val prevCursor = requestCursor
            requestCursor = page.cursor
            if (!page.hasMore || page.cursor == prevCursor) break
        }

        return PullResult(pulledCount = pulledCount, meta = meta, sidebar = remote)
    }

    private suspend fun flushQueue(uid: String, expectedSessionId: String?): FlushResult {
        val notices = mutableListOf<SyncNotice>()
        var flushedCount = 0
        var needsReconcile = false
        val deferredRecordIds = mutableSetOf<String>()
        var freedTaskSlot = false
        var emittedLimitNotice = false

        while (true) {
            val queue = localStore.listMutations(uid)
            val mutation = queue.firstOrNull { it.id !in deferredRecordIds }
            if (mutation == null) {
                if (deferredRecordIds.isNotEmpty() && freedTaskSlot) {
                    deferredRecordIds.clear()
                    freedTaskSlot = false
                    continue
                }
                break
            }

            val inFlightMutation = mutation.copy(attempts = mutation.attempts + 1)
            localStore.putMutation(inFlightMutation)

            val response = try {
                apiClient.applyMutation(mutation, uid, expectedSessionId)
            } catch (e: Exception) {
                if (e is SessionSwitchedException || e is ReauthRequiredException) {
                    throw wrapWithNoticesIfNeeded(e, notices)
                }

                if (isRetriable(e)) {
                    localStore.putMutation(
                        inFlightMutation.copy(
                            lastError = e.message ?: "网络不可用",
                        ),
                    )
                    throw wrapWithNoticesIfNeeded(e, notices)
                }

                if (e is TodoApiException && (e.status == 401 || e.status == 403)) {
                    throw wrapWithNoticesIfNeeded(e, notices)
                }

                if (e is TodoApiException && e.status == 402 && e.code == "task_limit_exceeded") {
                    val msg = e.message.ifBlank {
                        "普通用户待办条数已达上限（含已完成），该待办已暂存在本地；清理已完成待办或升级会员后将自动同步。"
                    }
                    localStore.putMutation(inFlightMutation.copy(lastError = msg))
                    deferredRecordIds.add(mutation.id)
                    if (!emittedLimitNotice) {
                        emittedLimitNotice = true
                        notices.add(
                            SyncNotice(
                                id = UUID.randomUUID().toString(),
                                kind = SyncNotice.Kind.ERROR,
                                message = msg,
                            ),
                        )
                    }
                    continue
                }

                if (e is TodoApiException && e.status == 409) {
                    if (e.code == "version_conflict") {
                        val mutationCompleted = mutation.valueJson?.let { raw ->
                            runCatching { TodoJson.parseTaskValue(raw).isCompleted }.getOrDefault(false)
                        } ?: false
                        val serverCompleted = e.conflictRecord?.valueJson?.let { raw ->
                            runCatching { TodoJson.parseTaskValue(raw).isCompleted }.getOrDefault(false)
                        } ?: false
                        val dropped = localStore.resolveDroppedMutation(
                            uid = uid,
                            mutationId = mutation.mutationId,
                            upsertRecord = e.conflictRecord,
                            deleteRecordId = if (e.conflictRecord == null) mutation.id else null,
                            cancelDependents = !(mutationCompleted && serverCompleted),
                            expectedVersion = mutation.version,
                        )
                        if (dropped) {
                            notices.add(
                                SyncNotice(
                                    id = UUID.randomUUID().toString(),
                                    kind = SyncNotice.Kind.CONFLICT,
                                    message = "检测到多端并发修改冲突，已按云端最新版本合并。",
                                ),
                            )
                        }
                    } else {
                        localStore.resolveDroppedMutation(
                            uid = uid,
                            mutationId = mutation.mutationId,
                            deleteRecordId = if (mutation.version == 0) mutation.id else null,
                            resetCursor = mutation.version > 0 ||
                                e.code == "list_not_empty" ||
                                e.code == "list_not_found",
                            cancelDependents = true,
                        )
                        needsReconcile = true
                        val msg = when (e.code) {
                            "list_not_empty" -> "清单中仍有未完成的云端待办，已恢复该清单并同步最新状态。"
                            "list_not_found" -> "目标清单已在其他设备删除，已同步最新清单状态。"
                            else -> "操作冲突（${e.code}），已跳过该待发送变更。"
                        }
                        notices.add(
                            SyncNotice(
                                id = UUID.randomUUID().toString(),
                                kind = SyncNotice.Kind.CONFLICT,
                                message = msg,
                            ),
                        )
                    }
                    continue
                }

                if (e is TodoApiException && e.status in PERMANENT_REJECTION_STATUSES) {
                    localStore.resolveDroppedMutation(
                        uid = uid,
                        mutationId = mutation.mutationId,
                        deleteRecordId = if (mutation.version == 0) mutation.id else null,
                        resetCursor = mutation.version > 0,
                        cancelDependents = true,
                    )
                    if (mutation.version > 0) needsReconcile = true
                    notices.add(
                        SyncNotice(
                            id = UUID.randomUUID().toString(),
                            kind = SyncNotice.Kind.ERROR,
                            message = e.message.ifBlank { "提交待办变更失败" },
                        ),
                    )
                    continue
                }

                throw wrapWithNoticesIfNeeded(e, notices)
            }

            localStore.confirmMutation(uid, mutation.mutationId, response.record)
            if (mutation.kind == TodoRecordKind.TASK && mutation.valueJson == null) {
                freedTaskSlot = true
            }
            flushedCount += 1
        }

        return FlushResult(
            flushedCount = flushedCount,
            notices = notices,
            needsReconcile = needsReconcile,
        )
    }

    private fun wrapWithNoticesIfNeeded(error: Exception, notices: List<SyncNotice>): Exception =
        if (notices.isEmpty()) error else SyncRunFailure(cause = error, notices = notices.toList())

    private fun isRetriable(error: Exception): Boolean = when (error) {
        is TodoApiException -> error.status == 429 || error.status == 503 || error.status >= 500
        is IOException -> true
        else -> false
    }

    private data class PullResult(val pulledCount: Int, val meta: PartitionMeta, val sidebar: org.json.JSONObject?)
    private data class FlushResult(
        val flushedCount: Int,
        val notices: List<SyncNotice>,
        val needsReconcile: Boolean,
    )

    companion object {
        private val PERMANENT_REJECTION_STATUSES = setOf(400, 404, 413, 422)
    }
}
