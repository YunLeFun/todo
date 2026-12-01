package `fun`.yunle.todo.data.sync

import `fun`.yunle.todo.data.local.TodoLocalStore
import `fun`.yunle.todo.data.model.PartitionMeta
import `fun`.yunle.todo.data.model.QueuedMutation
import `fun`.yunle.todo.data.model.SyncNotice
import `fun`.yunle.todo.data.model.SyncRunResult
import `fun`.yunle.todo.data.model.TodoRecord
import `fun`.yunle.todo.data.model.TodoRecordKind
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.io.IOException
import java.time.Instant
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong

/**
 * Offline-first `/v1/todos` sync engine operating strictly inside a per-UID partition.
 */
class TodoSyncEngine(
    private val localStore: TodoLocalStore,
    private val apiClient: TodoApiClient,
) {
    private val partitionMutexes = ConcurrentHashMap<String, Mutex>()
    private val lastCreatedAt = AtomicLong(0L)

    fun enqueueMutation(
        uid: String,
        id: String,
        kind: TodoRecordKind,
        expectedVersion: Int,
        valueJson: String?,
        localOnly: Boolean = false,
    ): TodoRecord {
        val nowMs = System.currentTimeMillis()
        val createdAt = lastCreatedAt.updateAndGet { prev -> maxOf(nowMs, prev + 1L) }
        val nowIso = Instant.ofEpochMilli(nowMs).toString()
        val normalizedId = id.lowercase()

        val persisted = localStore.getRecord(uid, normalizedId)
        val effectiveVersion = if (persisted != null && persisted.version > expectedVersion) {
            persisted.version
        } else {
            expectedVersion
        }

        if (!localOnly) {
            val mutation = QueuedMutation(
                uid = uid,
                mutationId = UUID.randomUUID().toString(),
                id = normalizedId,
                kind = kind,
                version = effectiveVersion,
                valueJson = valueJson,
                createdAt = createdAt,
                attempts = 0,
            )
            // Persist the mutation before updating optimistic local state so kills/crashes never lose writes.
            localStore.putMutation(mutation)
        }

        val optimisticRecord = TodoRecord(
            id = normalizedId,
            kind = kind,
            version = if (localOnly) effectiveVersion + 1 else effectiveVersion,
            valueJson = valueJson,
            updatedAt = nowIso,
            deletedAt = if (valueJson == null) nowIso else null,
        )
        localStore.putRecords(uid, listOf(optimisticRecord))
        return optimisticRecord
    }

    suspend fun syncPartition(uid: String): SyncRunResult {
        val mutex = partitionMutexes.getOrPut(uid) { Mutex() }
        return mutex.withLock {
            val pendingBefore = localStore.listMutations(uid)
            val pendingIds = pendingBefore.mapTo(mutableSetOf()) { it.id }

            val initialPull = pullAll(uid, pendingIds)
            val flushed = flushQueue(uid)

            var afterPull = initialPull
            var totalPulled = initialPull.pulledCount
            if (flushed.flushedCount > 0 || flushed.notices.isNotEmpty() || flushed.needsReconcile) {
                val remainingIds = localStore.listMutations(uid).mapTo(mutableSetOf()) { it.id }
                afterPull = pullAll(uid, remainingIds)
                totalPulled += afterPull.pulledCount
            }

            SyncRunResult(
                pulledCount = totalPulled,
                flushedCount = flushed.flushedCount,
                notices = flushed.notices,
                meta = afterPull.meta,
            )
        }
    }

    private suspend fun pullAll(
        uid: String,
        skipPendingIds: Set<String>,
    ): PullResult {
        var meta = localStore.getMeta(uid)
        var pulledCount = 0

        while (true) {
            val page = apiClient.sync(cursor = meta.cursor, limit = 100, expectedUid = uid)
            val filtered = if (skipPendingIds.isEmpty()) {
                page.records
            } else {
                page.records.filter { it.id !in skipPendingIds }
            }
            if (filtered.isNotEmpty()) {
                localStore.putRecords(uid, filtered)
                pulledCount += filtered.size
            }
            meta = PartitionMeta(
                uid = uid,
                cursor = page.cursor,
                lastSyncedAt = System.currentTimeMillis(),
            )
            localStore.putMeta(meta)
            if (!page.hasMore) break
        }

        return PullResult(pulledCount = pulledCount, meta = meta)
    }

    private suspend fun flushQueue(uid: String): FlushResult {
        val notices = mutableListOf<SyncNotice>()
        var flushedCount = 0
        var needsReconcile = false

        while (true) {
            val queue = localStore.listMutations(uid)
            if (queue.isEmpty()) break

            val mutation = queue.first()
            val response = try {
                apiClient.applyMutation(mutation, uid)
            } catch (e: Exception) {
                if (isRetriable(e)) {
                    localStore.putMutation(
                        mutation.copy(
                            attempts = mutation.attempts + 1,
                            lastError = e.message ?: "网络不可用",
                        ),
                    )
                    throw e
                }

                if (e is TodoApiException && (e.status == 401 || e.status == 403)) {
                    throw e
                }

                if (e is TodoApiException && e.status == 409) {
                    if (e.code == "version_conflict") {
                        localStore.resolveDroppedMutation(
                            uid = uid,
                            mutationId = mutation.mutationId,
                            upsertRecord = e.conflictRecord,
                            deleteRecordId = if (e.conflictRecord == null) mutation.id else null,
                        )
                        notices.add(
                            SyncNotice(
                                id = UUID.randomUUID().toString(),
                                kind = SyncNotice.Kind.CONFLICT,
                                message = "检测到多端并发修改冲突，已按云端最新版本合并。",
                            ),
                        )
                    } else {
                        localStore.resolveDroppedMutation(
                            uid = uid,
                            mutationId = mutation.mutationId,
                            deleteRecordId = if (mutation.version == 0) mutation.id else null,
                            resetCursor = mutation.version > 0 ||
                                e.code == "list_not_empty" ||
                                e.code == "list_not_found",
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

                throw e
            }

            localStore.confirmMutation(uid, mutation.mutationId, response.record)
            flushedCount += 1
        }

        return FlushResult(
            flushedCount = flushedCount,
            notices = notices,
            needsReconcile = needsReconcile,
        )
    }

    private fun isRetriable(error: Exception): Boolean = when (error) {
        is TodoApiException -> error.status == 429 || error.status == 503 || error.status >= 500
        is IOException -> true
        else -> false
    }

    private data class PullResult(val pulledCount: Int, val meta: PartitionMeta)
    private data class FlushResult(
        val flushedCount: Int,
        val notices: List<SyncNotice>,
        val needsReconcile: Boolean,
    )

    companion object {
        private val PERMANENT_REJECTION_STATUSES = setOf(400, 404, 413, 422)
    }
}
