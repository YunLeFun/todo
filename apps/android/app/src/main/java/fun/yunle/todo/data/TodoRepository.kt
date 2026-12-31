package `fun`.yunle.todo.data

import `fun`.yunle.todo.auth.ReauthRequiredException
import `fun`.yunle.todo.auth.SessionSwitchedException
import `fun`.yunle.todo.config.TodoConfig
import `fun`.yunle.todo.data.local.MutationDraft
import `fun`.yunle.todo.data.local.TodoLocalStore
import `fun`.yunle.todo.data.model.ListGroupPreferences
import `fun`.yunle.todo.data.model.ListSidebar
import `fun`.yunle.todo.data.model.SidebarItem
import `fun`.yunle.todo.data.model.SidebarTarget
import `fun`.yunle.todo.data.model.MyDayDisplayMode
import `fun`.yunle.todo.data.model.OptionalPatch
import `fun`.yunle.todo.data.model.SyncNotice
import `fun`.yunle.todo.data.model.SyncRunResult
import `fun`.yunle.todo.data.model.TodoTagHelper
import `fun`.yunle.todo.data.model.TodoChecklistChange
import `fun`.yunle.todo.data.model.TodoChecklistItem
import `fun`.yunle.todo.data.model.TodoDateTime
import `fun`.yunle.todo.data.model.TodoEntitlementsSnapshot
import `fun`.yunle.todo.data.model.TodoImportance
import `fun`.yunle.todo.data.model.TodoJson
import `fun`.yunle.todo.data.model.TodoListGroupRef
import `fun`.yunle.todo.data.model.TodoListItem
import `fun`.yunle.todo.data.model.TodoRecord
import `fun`.yunle.todo.data.model.TodoRecordKind
import `fun`.yunle.todo.data.model.TodoRecurrence
import `fun`.yunle.todo.data.model.TodoReminderEntry
import `fun`.yunle.todo.data.model.TodoStatus
import `fun`.yunle.todo.data.model.TodoTaskItem
import `fun`.yunle.todo.data.sync.SubjectMismatchException
import `fun`.yunle.todo.data.sync.SyncRunFailure
import `fun`.yunle.todo.data.sync.TodoApiClient
import `fun`.yunle.todo.data.sync.TodoApiException
import `fun`.yunle.todo.data.sync.TodoSyncEngine
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import org.json.JSONArray
import org.json.JSONObject
import java.time.LocalDate
import java.time.ZonedDateTime
import java.util.UUID

data class TodoUiSnapshot(
    val activeUid: String = TodoConfig.LOCAL_UID,
    val lists: List<TodoListItem> = emptyList(),
    val tasks: List<TodoTaskItem> = emptyList(),
    val groupPreferences: ListGroupPreferences = ListGroupPreferences(),
    val pendingMutationCount: Int = 0,
    val deferredTaskErrors: Map<String, String> = emptyMap(),
    val lastSyncedAt: Long? = null,
) {
    val hasPendingSync: Boolean
        get() = pendingMutationCount > 0 || groupPreferences.sidebarToken != null

    fun listTitleById(listId: String?): String? {
        if (listId.isNullOrBlank()) return null
        return lists.firstOrNull { it.id == listId }?.value?.title
    }
}

data class SyncUiState(
    val isSyncing: Boolean = false,
    val lastError: String? = null,
    val notices: List<SyncNotice> = emptyList(),
)

data class TaskCompletionResult(
    val updatedParent: TodoTaskItem,
    val spawnedSuccessor: TodoTaskItem?,
    val previousStatus: TodoStatus,
)

data class GuestMigrationCounts(
    val listsCount: Int,
    val tasksCount: Int,
) {
    val totalCount: Int
        get() = listsCount + tasksCount
}

data class GuestMigrationOutcome(
    val listsMigrated: Int,
    val tasksMigrated: Int,
) {
    val totalMigrated: Int
        get() = listsMigrated + tasksMigrated
}

data class BackupImportOutcome(
    val listsImported: Int,
    val tasksImported: Int,
    val skipped: Int,
)

class BackupImportException(message: String) : IllegalArgumentException(message)

class TodoRepository(
    private val localStore: TodoLocalStore,
    private val syncEngine: TodoSyncEngine,
    private val onDataChanged: () -> Unit = {},
    private val onSyncRequested: () -> Unit = {},
    private val onSidebarSyncRequested: () -> Unit = onSyncRequested,
    private val onReauthRequired: (message: String?, uid: String, sessionId: String?) -> Unit = { _, _, _ -> },
    private val apiClient: TodoApiClient? = null,
    private val onTaskCompleted: () -> Unit = {},
) {
    private val lock = Any()
    private val _snapshot = MutableStateFlow(TodoUiSnapshot())
    val snapshot: StateFlow<TodoUiSnapshot> = _snapshot.asStateFlow()

    private val _syncState = MutableStateFlow(SyncUiState())
    val syncState: StateFlow<SyncUiState> = _syncState.asStateFlow()

    private val _entitlements = MutableStateFlow<TodoEntitlementsSnapshot?>(null)
    val entitlements: StateFlow<TodoEntitlementsSnapshot?> = _entitlements.asStateFlow()

    private val _isLoadingEntitlements = MutableStateFlow(false)
    val isLoadingEntitlements: StateFlow<Boolean> = _isLoadingEntitlements.asStateFlow()

    @Volatile
    var activeUid: String = TodoConfig.LOCAL_UID
        private set

    @Volatile
    var activeSessionId: String? = null
        private set

    init {
        refreshSnapshot(notifyWidgets = false)
    }

    private val isLocalOnly: Boolean
        get() = activeUid == TodoConfig.LOCAL_UID

    fun setActiveUid(uid: String) {
        setActiveSession(uid, null)
    }

    fun setActiveSession(uid: String, sessionId: String?) {
        val targetUid = uid.ifBlank { TodoConfig.LOCAL_UID }
        synchronized(lock) {
            if (activeUid == targetUid && activeSessionId == sessionId) return
            activeUid = targetUid
            activeSessionId = if (targetUid == TodoConfig.LOCAL_UID) null else sessionId
            _snapshot.value = buildSnapshot(targetUid)
        }
        _syncState.value = SyncUiState()
        _entitlements.value = null
        onDataChanged()
    }

    suspend fun refreshEntitlements(force: Boolean = false) {
        val client = apiClient ?: return
        val uid: String
        val sessionId: String?
        synchronized(lock) {
            uid = activeUid
            sessionId = activeSessionId
        }
        if (uid == TodoConfig.LOCAL_UID) {
            _entitlements.value = null
            return
        }
        if (!force && _entitlements.value != null) {
            return
        }
        _isLoadingEntitlements.value = true
        try {
            val fetched = client.getEntitlements(
                refresh = force,
                expectedUid = uid,
                expectedSessionId = sessionId,
            )
            val stillSame = synchronized(lock) { activeUid == uid && activeSessionId == sessionId }
            if (stillSame) {
                _entitlements.value = fetched
            }
        } catch (_: Exception) {
            // Keep existing entitlements snapshot on transient errors
        } finally {
            _isLoadingEntitlements.value = false
        }
    }

    suspend fun fetchFreshEntitlements(
        expectedUid: String,
        expectedSessionId: String?,
    ): `fun`.yunle.todo.data.model.TodoEntitlementsSnapshot {
        val client = apiClient
            ?: throw IllegalStateException("同步接口未就绪")
        val stillSame = synchronized(lock) {
            activeUid == expectedUid && activeSessionId == expectedSessionId
        }
        if (!stillSame || expectedUid == TodoConfig.LOCAL_UID) {
            throw IllegalStateException("账号会话已切换，请重试")
        }
        val fetched = client.getEntitlements(
            refresh = true,
            expectedUid = expectedUid,
            expectedSessionId = expectedSessionId,
        )
        val stillSameAfter = synchronized(lock) {
            activeUid == expectedUid && activeSessionId == expectedSessionId
        }
        if (!stillSameAfter) {
            throw IllegalStateException("账号会话已切换，请重试")
        }
        _entitlements.value = fetched
        return fetched
    }

    suspend fun previewCompletedCleanup(
        preset: `fun`.yunle.todo.data.model.CompletedCleanupPreset,
        nowMillis: Long = System.currentTimeMillis(),
    ): `fun`.yunle.todo.data.model.CompletedCleanupExecutionSummary {
        val (uid, sessionId, client) = synchronized(lock) {
            Triple(activeUid, activeSessionId, apiClient)
        }
        if (uid != TodoConfig.LOCAL_UID && client != null) {
            val res = client.cleanupCompletedTasks(
                request = `fun`.yunle.todo.data.model.CompletedCleanupRequest(
                    mode = preset.mode,
                    olderThanDays = preset.olderThanDays,
                    dryRun = true,
                    limit = null,
                ),
                expectedUid = uid,
                expectedSessionId = sessionId,
            )
            return `fun`.yunle.todo.data.model.CompletedCleanupExecutionSummary(
                matchedCount = res.matchedCount,
                deletedCount = 0,
                affectedAttachmentCount = res.affectedAttachmentCount,
                isCloud = true,
            )
        }
        val matched = `fun`.yunle.todo.data.model.CompletedCleanupTimestampHelper.filterCompletedTasks(
            _snapshot.value.tasks,
            preset,
            nowMillis,
        )
        return `fun`.yunle.todo.data.model.CompletedCleanupExecutionSummary(
            matchedCount = matched.size,
            deletedCount = 0,
            affectedAttachmentCount = 0,
            isCloud = false,
        )
    }

    suspend fun executeCompletedCleanup(
        preset: `fun`.yunle.todo.data.model.CompletedCleanupPreset,
        nowMillis: Long = System.currentTimeMillis(),
    ): `fun`.yunle.todo.data.model.CompletedCleanupExecutionSummary {
        val (uid, sessionId, client) = synchronized(lock) {
            Triple(activeUid, activeSessionId, apiClient)
        }
        if (uid != TodoConfig.LOCAL_UID && client != null) {
            runCatching { syncNow() }
            var matchedCount = 0
            var deletedCount = 0
            var affectedAttachmentCount = 0
            for (round in 0 until 100) {
                val stillSame = synchronized(lock) { activeUid == uid && activeSessionId == sessionId }
                if (!stillSame) {
                    throw IllegalStateException("账号已切换，已停止清理")
                }
                val res = client.cleanupCompletedTasks(
                    request = `fun`.yunle.todo.data.model.CompletedCleanupRequest(
                        mode = preset.mode,
                        olderThanDays = preset.olderThanDays,
                        dryRun = false,
                        limit = 200,
                    ),
                    expectedUid = uid,
                    expectedSessionId = sessionId,
                )
                if (round == 0) matchedCount = res.matchedCount
                deletedCount += res.deletedCount
                affectedAttachmentCount += res.affectedAttachmentCount
                if (!res.hasMore || res.deletedCount == 0) break
            }
            runCatching { syncNow() }
            runCatching { refreshEntitlements(force = true) }
            return `fun`.yunle.todo.data.model.CompletedCleanupExecutionSummary(
                matchedCount = matchedCount,
                deletedCount = deletedCount,
                affectedAttachmentCount = affectedAttachmentCount,
                isCloud = true,
            )
        }
        val targets = `fun`.yunle.todo.data.model.CompletedCleanupTimestampHelper.filterCompletedTasks(
            _snapshot.value.tasks,
            preset,
            nowMillis,
        )
        targets.forEach { deleteTask(it.id) }
        return `fun`.yunle.todo.data.model.CompletedCleanupExecutionSummary(
            matchedCount = targets.size,
            deletedCount = targets.size,
            affectedAttachmentCount = 0,
            isCloud = false,
        )
    }

    suspend fun smartAdd(
        text: String?,
        today: String,
        requestId: String,
        expectedUid: String,
        expectedSessionId: String?,
        image: String? = null,
    ): List<`fun`.yunle.todo.data.model.SmartAddDraft> {
        val client = apiClient
            ?: throw IllegalStateException("同步接口未就绪")
        val stillSame = synchronized(lock) {
            activeUid == expectedUid && activeSessionId == expectedSessionId
        }
        if (!stillSame || expectedUid == TodoConfig.LOCAL_UID) {
            throw IllegalStateException("账号会话已切换，请重试")
        }
        return client.smartAdd(
            text = text,
            today = today,
            requestId = requestId,
            expectedUid = expectedUid,
            expectedSessionId = expectedSessionId,
            image = image,
        )
    }

    suspend fun fetchLegacyMicrosoftConnected(): Boolean {
        val client = apiClient ?: return false
        val uid: String
        val sessionId: String?
        synchronized(lock) {
            uid = activeUid
            sessionId = activeSessionId
        }
        if (uid == TodoConfig.LOCAL_UID) return false
        return runCatching {
            client.fetchLegacyMicrosoftConnected(expectedUid = uid, expectedSessionId = sessionId)
        }.getOrDefault(false)
    }

    suspend fun disconnectLegacyMicrosoft(
        expectedUid: String,
        expectedSessionId: String?,
    ): Result<Unit> {
        val client = apiClient
            ?: return Result.failure(IllegalStateException("同步接口未就绪"))
        val stillSame = synchronized(lock) {
            activeUid == expectedUid && activeSessionId == expectedSessionId
        }
        if (!stillSame || expectedUid == TodoConfig.LOCAL_UID) {
            return Result.failure(IllegalStateException("账号会话已切换，已取消断开微软授权"))
        }
        return runCatching {
            client.disconnectLegacyMicrosoft(expectedUid = expectedUid, expectedSessionId = expectedSessionId)
        }
    }

    fun refreshSnapshot(notifyWidgets: Boolean = false) {
        synchronized(lock) {
            _snapshot.value = buildSnapshot(activeUid)
        }
        if (notifyWidgets) {
            onDataChanged()
        }
    }

    fun applyAuthoritativeServerRecord(
        uid: String,
        record: TodoRecord,
        expectedSessionId: String? = null,
    ): Boolean {
        val applied = synchronized(lock) {
            if (activeUid != uid) return false
            if (expectedSessionId != null && activeSessionId != expectedSessionId) return false
            localStore.applyAuthoritativeAttachmentRecord(uid, record)
            _snapshot.value = buildSnapshot(uid)
            true
        }
        if (applied) {
            onDataChanged()
        }
        return applied
    }

    fun clearSyncNotices() {
        _syncState.value = _syncState.value.copy(lastError = null, notices = emptyList())
    }

    private var activeSyncRunId: Long = 0L
    private val activeSyncRuns = mutableMapOf<Long, Pair<String, String?>>()

    private fun handleSyncCancellation(
        runId: Long,
        uid: String,
        sessionId: String?,
        notices: List<SyncNotice>? = null,
    ) {
        val (stillSamePartition, stillSyncing) = synchronized(lock) {
            activeSyncRuns.remove(runId)
            val same = activeUid == uid && activeSessionId == sessionId
            if (same) {
                _snapshot.value = buildSnapshot(uid)
            }
            val syncing = activeSyncRuns.values.any { it.first == uid && it.second == sessionId }
            same to syncing
        }
        if (stillSamePartition) {
            _syncState.value = _syncState.value.copy(
                isSyncing = stillSyncing,
                notices = if (notices != null && notices.isNotEmpty()) notices else _syncState.value.notices,
            )
            // Reconcile reminders/widgets for any page already committed before cancellation.
            onDataChanged()
        }
    }

    suspend fun syncNow(): Result<SyncRunResult> {
        val uid: String
        val sessionId: String?
        synchronized(lock) {
            uid = activeUid
            sessionId = activeSessionId
        }
        if (uid == TodoConfig.LOCAL_UID) {
            return Result.failure(IllegalStateException("当前处于本地离线模式"))
        }
        val runId = synchronized(lock) {
            activeSyncRunId += 1L
            val id = activeSyncRunId
            activeSyncRuns[id] = uid to sessionId
            id
        }
        _syncState.value = _syncState.value.copy(isSyncing = true, lastError = null)
        return try {
            val sent = synchronized(lock) { loadGroupPreferencesLocked(uid) }
            val result = syncEngine.syncPartition(uid, sessionId, sent)
            val (stillSamePartition, stillSyncing) = synchronized(lock) {
                activeSyncRuns.remove(runId)
                val same = activeUid == uid && activeSessionId == sessionId
                if (same) {
                    result.sidebar?.let {
                        val latest = loadGroupPreferencesLocked(uid)
                        localStore.putListGroupPrefsJson(uid, latest.accept(it, sent).toJson())
                    }
                    _snapshot.value = buildSnapshot(uid)
                }
                val syncing = activeSyncRuns.values.any { it.first == uid && it.second == sessionId }
                same to syncing
            }
            if (stillSamePartition) {
                _syncState.value = SyncUiState(
                    isSyncing = stillSyncing,
                    lastError = null,
                    notices = result.notices,
                )
                if (result.sidebar == null || result.pulledCount > 0 || result.flushedCount > 0 || result.notices.isNotEmpty()) {
                    onDataChanged()
                    refreshEntitlements(force = true)
                }
            }
            Result.success(result)
        } catch (e: SyncRunFailure) {
            val underlying = e.cause
            when (underlying) {
                is CancellationException -> {
                    handleSyncCancellation(runId, uid, sessionId, notices = e.notices)
                    throw underlying
                }
                is SessionSwitchedException -> {
                    synchronized(lock) { activeSyncRuns.remove(runId) }
                    Result.failure(underlying)
                }
                is ReauthRequiredException -> {
                    onReauthRequired(underlying.message, uid, sessionId)
                    updateSyncFailureIfActive(runId, uid, sessionId, underlying.message, notices = e.notices)
                    Result.failure(underlying)
                }
                is SubjectMismatchException -> {
                    onReauthRequired(underlying.message, uid, sessionId)
                    updateSyncFailureIfActive(runId, uid, sessionId, underlying.message, notices = e.notices)
                    Result.failure(underlying)
                }
                is TodoApiException -> {
                    if (underlying.status == 401) {
                        onReauthRequired(underlying.message, uid, sessionId)
                    }
                    updateSyncFailureIfActive(runId, uid, sessionId, underlying.message, notices = e.notices)
                    Result.failure(underlying)
                }
                else -> {
                    updateSyncFailureIfActive(runId, uid, sessionId, underlying.message ?: "同步失败，请稍后重试", notices = e.notices)
                    Result.failure(underlying)
                }
            }
        } catch (e: SessionSwitchedException) {
            synchronized(lock) { activeSyncRuns.remove(runId) }
            Result.failure(e)
        } catch (e: ReauthRequiredException) {
            onReauthRequired(e.message, uid, sessionId)
            updateSyncFailureIfActive(runId, uid, sessionId, e.message)
            Result.failure(e)
        } catch (e: SubjectMismatchException) {
            onReauthRequired(e.message, uid, sessionId)
            updateSyncFailureIfActive(runId, uid, sessionId, e.message)
            Result.failure(e)
        } catch (e: TodoApiException) {
            if (e.status == 401) {
                onReauthRequired(e.message, uid, sessionId)
            }
            updateSyncFailureIfActive(runId, uid, sessionId, e.message)
            Result.failure(e)
        } catch (e: CancellationException) {
            handleSyncCancellation(runId, uid, sessionId)
            throw e
        } catch (e: Exception) {
            updateSyncFailureIfActive(runId, uid, sessionId, e.message ?: "同步失败，请稍后重试")
            Result.failure(e)
        }
    }

    private fun updateSyncFailureIfActive(
        runId: Long,
        uid: String,
        sessionId: String?,
        errorMessage: String?,
        notices: List<SyncNotice>? = null,
    ) {
        val (stillActive, stillSyncing) = synchronized(lock) {
            activeSyncRuns.remove(runId)
            val same = activeUid == uid && activeSessionId == sessionId
            if (same) {
                _snapshot.value = buildSnapshot(uid)
            }
            val syncing = activeSyncRuns.values.any { it.first == uid && it.second == sessionId }
            same to syncing
        }
        if (stillActive) {
            _syncState.value = _syncState.value.copy(
                isSyncing = stillSyncing,
                lastError = errorMessage,
                notices = if (notices != null && notices.isNotEmpty()) notices else _syncState.value.notices,
            )
            onDataChanged()
        }
    }

    fun localGuestMigratableCounts(): GuestMigrationCounts = synchronized(lock) {
        val targetUid = activeUid
        if (targetUid == TodoConfig.LOCAL_UID) return GuestMigrationCounts(0, 0)
        val listCount = loadSnapshotLists(TodoConfig.LOCAL_UID).count { list ->
            val destId = deterministicMigrationId(targetUid, list.id)
            localStore.getRecord(targetUid, destId) == null
        }
        val taskCount = loadSnapshotTasks(TodoConfig.LOCAL_UID).count { task ->
            val destId = deterministicMigrationId(targetUid, task.id)
            localStore.getRecord(targetUid, destId) == null
        }
        GuestMigrationCounts(listsCount = listCount, tasksCount = taskCount)
    }

    fun localGuestMigratableCount(): Int = localGuestMigratableCounts().totalCount

    fun localGuestTaskCount(): Int = synchronized(lock) {
        val targetUid = activeUid
        if (targetUid == TodoConfig.LOCAL_UID) return 0
        loadSnapshotTasks(TodoConfig.LOCAL_UID).count { task ->
            val destId = deterministicMigrationId(targetUid, task.id)
            localStore.getRecord(targetUid, destId) == null
        }
    }

    fun migrateLocalTasksToActiveAccount(): Int = migrateLocalGuestDataToActiveAccount().tasksMigrated

    fun migrateLocalGuestDataToActiveAccount(): GuestMigrationOutcome {
        val outcome = synchronized(lock) {
            val targetUid = activeUid
            if (targetUid == TodoConfig.LOCAL_UID) return GuestMigrationOutcome(0, 0)

            val localLists = loadSnapshotLists(TodoConfig.LOCAL_UID)
            val localTasks = loadSnapshotTasks(TodoConfig.LOCAL_UID)
            if (localLists.isEmpty() && localTasks.isEmpty()) return GuestMigrationOutcome(0, 0)

            val liveListIdMap = mutableMapOf<String, String>()
            var migratedLists = 0
            for (list in localLists) {
                val destListId = deterministicMigrationId(targetUid, list.id)
                val existing = localStore.getRecord(targetUid, destListId)
                when {
                    existing == null -> {
                        syncEngine.enqueueMutation(
                            uid = targetUid,
                            id = destListId,
                            kind = TodoRecordKind.LIST,
                            expectedVersion = 0,
                            valueJson = list.value.rawJson,
                            localOnly = false,
                            mutationIdOverride = deterministicMigrationId("$targetUid:mut", list.id),
                        )
                        liveListIdMap[list.id] = destListId
                        migratedLists += 1
                    }
                    existing.deletedAt == null && existing.valueJson != null -> {
                        liveListIdMap[list.id] = destListId
                    }
                    // If the cloud copy was deleted, omit from liveListIdMap so new tasks fall back to Inbox.
                }
            }

            var migratedTasks = 0
            for (task in localTasks) {
                val destTaskId = deterministicMigrationId(targetUid, task.id)
                if (localStore.getRecord(targetUid, destTaskId) != null) {
                    continue
                }
                val mappedListId = task.value.listId?.let { liveListIdMap[it] }
                val valueJson = if (task.value.listId != mappedListId) {
                    TodoJson.updateTaskJson(
                        existingRawJson = task.value.rawJson,
                        listId = OptionalPatch.Set(mappedListId),
                    )
                } else {
                    task.value.rawJson
                }
                syncEngine.enqueueMutation(
                    uid = targetUid,
                    id = destTaskId,
                    kind = TodoRecordKind.TASK,
                    expectedVersion = 0,
                    valueJson = valueJson,
                    localOnly = false,
                    mutationIdOverride = deterministicMigrationId("$targetUid:mut", task.id),
                )
                migratedTasks += 1
            }

            _snapshot.value = buildSnapshot(targetUid)
            GuestMigrationOutcome(listsMigrated = migratedLists, tasksMigrated = migratedTasks)
        }

        if (outcome.totalMigrated > 0) {
            notifyMutated()
        }
        return outcome
    }

    fun getTask(taskId: String): TodoTaskItem? = synchronized(lock) {
        val normalized = taskId.lowercase()
        _snapshot.value.tasks.firstOrNull { it.id == normalized }
            ?: loadSnapshotTasks(activeUid).firstOrNull { it.id == normalized }
    }

    fun createTask(
        title: String,
        listId: String? = null,
        important: Boolean = false,
        dueDateKey: String? = null,
        reminderDateTime: TodoDateTime? = null,
        isReminderOn: Boolean = false,
        recurrence: TodoRecurrence? = null,
        myDayDate: String? = null,
        tags: List<String> = emptyList(),
        noteText: String? = null,
    ): TodoTaskItem? {
        val trimmed = title.trim()
        if (!isValidTitle(trimmed)) return null
        val valueJson = TodoJson.buildNewTaskJson(
            title = trimmed,
            listId = listId,
            importance = if (important) TodoImportance.HIGH else TodoImportance.NORMAL,
            dueDateKey = dueDateKey,
            reminderDateTime = reminderDateTime,
            isReminderOn = isReminderOn,
            recurrence = recurrence,
            myDayDate = myDayDate,
            tags = tags,
            noteText = noteText,
        )
        if (!TodoJson.fitsMutationPayloadLimit(valueJson)) return null

        val record = synchronized(lock) {
            val uid = activeUid
            val id = UUID.randomUUID().toString().lowercase()
            val created = syncEngine.enqueueMutation(
                uid = uid,
                id = id,
                kind = TodoRecordKind.TASK,
                expectedVersion = 0,
                valueJson = valueJson,
                localOnly = isLocalOnly,
            )
            _snapshot.value = buildSnapshot(uid)
            created
        }
        notifyMutated()
        return record.toTaskItemOrNull()
    }

    fun toggleTaskCompleted(taskId: String): TodoTaskItem? =
        toggleTaskCompletedWithResult(taskId)?.updatedParent

    fun toggleTaskCompletedWithResult(
        taskId: String,
        today: LocalDate = LocalDate.now(),
    ): TaskCompletionResult? {
        var previousStatus = TodoStatus.NOT_STARTED
        val result = synchronized(lock) {
            val uid = activeUid
            val completed = syncEngine.completeTaskWithRecurrence(
                uid = uid,
                taskId = taskId,
                localOnly = isLocalOnly,
                today = today,
            ) { persisted ->
                val rawJson = persisted?.valueJson ?: return@completeTaskWithRecurrence MutationDraft.Abort
                if (persisted.deletedAt != null) return@completeTaskWithRecurrence MutationDraft.Abort
                val parsed = TodoJson.parseTaskValue(rawJson)
                previousStatus = parsed.status
                val nextStatus = if (parsed.isCompleted) TodoStatus.NOT_STARTED else TodoStatus.COMPLETED
                val nextJson = TodoJson.updateTaskJson(existingRawJson = rawJson, status = nextStatus)
                if (!TodoJson.fitsMutationPayloadLimit(nextJson)) {
                    return@completeTaskWithRecurrence MutationDraft.Abort
                }
                MutationDraft.Apply(nextJson)
            } ?: return null
            _snapshot.value = buildSnapshot(uid)
            if (previousStatus != TodoStatus.COMPLETED) onTaskCompleted()
            completed
        }
        notifyMutated()
        val updatedParent = result.updatedParent.toTaskItemOrNull() ?: return null
        return TaskCompletionResult(
            updatedParent = updatedParent,
            spawnedSuccessor = result.spawnedSuccessor?.toTaskItemOrNull(),
            previousStatus = previousStatus,
        )
    }

    fun setTaskStatus(taskId: String, status: TodoStatus): TodoTaskItem? =
        setTaskStatusWithResult(taskId, status)?.updatedParent

    fun setTaskStatusWithResult(
        taskId: String,
        status: TodoStatus,
        today: LocalDate = LocalDate.now(),
    ): TaskCompletionResult? {
        var didMutate = false
        var previousStatus = TodoStatus.NOT_STARTED
        var completionResult: `fun`.yunle.todo.data.local.RecurringCompletionResult? = null
        val fallbackItem: TodoTaskItem? = synchronized(lock) {
            val uid = activeUid
            val res = syncEngine.completeTaskWithRecurrence(
                uid = uid,
                taskId = taskId,
                localOnly = isLocalOnly,
                today = today,
            ) { persisted ->
                val rawJson = persisted?.valueJson ?: return@completeTaskWithRecurrence MutationDraft.Abort
                if (persisted.deletedAt != null) return@completeTaskWithRecurrence MutationDraft.Abort
                val parsed = TodoJson.parseTaskValue(rawJson)
                if (parsed.status == status) return@completeTaskWithRecurrence MutationDraft.Abort
                previousStatus = parsed.status
                val nextJson = TodoJson.updateTaskJson(existingRawJson = rawJson, status = status)
                if (!TodoJson.fitsMutationPayloadLimit(nextJson)) {
                    return@completeTaskWithRecurrence MutationDraft.Abort
                }
                MutationDraft.Apply(nextJson)
            }
            if (res != null) {
                completionResult = res
                _snapshot.value = buildSnapshot(uid)
                if (status == TodoStatus.COMPLETED) onTaskCompleted()
                didMutate = true
                res.updatedParent.toTaskItemOrNull()
            } else {
                localStore.getRecord(uid, taskId.lowercase())?.toTaskItemOrNull()
            }
        }
        if (didMutate) {
            notifyMutated()
        }
        val activeRes = completionResult
        if (activeRes != null) {
            val parentItem = activeRes.updatedParent.toTaskItemOrNull() ?: return null
            return TaskCompletionResult(
                updatedParent = parentItem,
                spawnedSuccessor = activeRes.spawnedSuccessor?.toTaskItemOrNull(),
                previousStatus = previousStatus,
            )
        }
        return fallbackItem?.let {
            TaskCompletionResult(
                updatedParent = it,
                spawnedSuccessor = null,
                previousStatus = it.value.status,
            )
        }
    }

    fun undoTaskCompletion(
        taskId: String,
        previousStatus: TodoStatus,
        spawnedSuccessorId: String? = null,
        expectedUid: String? = null,
        expectedCurrentVersion: Int? = null,
        expectedCurrentUpdatedAt: String? = null,
        expectedChildVersion: Int? = null,
        expectedChildUpdatedAt: String? = null,
    ): Boolean {
        var parentRestored = false
        var didMutate = false
        synchronized(lock) {
            val uid = activeUid
            if (expectedUid != null && expectedUid != uid) {
                return false
            }
            val restoreMutationId = UUID.randomUUID().toString()
            val restored = syncEngine.enqueuePatch(
                uid = uid,
                id = taskId,
                kind = TodoRecordKind.TASK,
                localOnly = isLocalOnly,
                mutationIdOverride = restoreMutationId,
            ) { persisted ->
                val rawJson = persisted?.valueJson ?: return@enqueuePatch MutationDraft.Abort
                if (persisted.deletedAt != null) return@enqueuePatch MutationDraft.Abort
                val parsed = TodoJson.parseTaskValue(rawJson)
                if (previousStatus != TodoStatus.COMPLETED) {
                    if (parsed.status != TodoStatus.COMPLETED) return@enqueuePatch MutationDraft.Abort
                } else {
                    if (parsed.status == TodoStatus.COMPLETED) return@enqueuePatch MutationDraft.Abort
                }
                if (expectedCurrentVersion != null && persisted.version != expectedCurrentVersion) {
                    return@enqueuePatch MutationDraft.Abort
                }
                if (expectedCurrentUpdatedAt != null && persisted.updatedAt != expectedCurrentUpdatedAt) {
                    return@enqueuePatch MutationDraft.Abort
                }
                val nextJson = TodoJson.updateTaskJson(existingRawJson = rawJson, status = previousStatus)
                if (!TodoJson.fitsMutationPayloadLimit(nextJson)) {
                    return@enqueuePatch MutationDraft.Abort
                }
                MutationDraft.Apply(nextJson)
            }
            if (restored != null) {
                parentRestored = true
                didMutate = true
            }
            if (restored != null && previousStatus != TodoStatus.COMPLETED && !spawnedSuccessorId.isNullOrBlank()) {
                val deletedChild = syncEngine.enqueuePatch(
                    uid = uid,
                    id = spawnedSuccessorId,
                    kind = TodoRecordKind.TASK,
                    localOnly = isLocalOnly,
                    dependsOnMutationId = if (isLocalOnly) null else restoreMutationId,
                ) { persisted ->
                    val parsed = persisted?.valueJson?.let { raw ->
                        runCatching { TodoJson.parseTaskValue(raw) }.getOrNull()
                    }
                    if (
                        persisted == null ||
                        persisted.deletedAt != null ||
                        parsed == null ||
                        parsed.status != TodoStatus.NOT_STARTED ||
                        (expectedChildVersion != null && persisted.version != expectedChildVersion) ||
                        (expectedChildUpdatedAt != null && persisted.updatedAt != expectedChildUpdatedAt)
                    ) {
                        MutationDraft.Abort
                    } else {
                        MutationDraft.Apply(null)
                    }
                }
                if (deletedChild != null) {
                    didMutate = true
                }
            }
            if (didMutate) {
                _snapshot.value = buildSnapshot(uid)
            }
        }
        if (didMutate) {
            notifyMutated()
        }
        return parentRestored
    }

    fun reopenTaskFromWidget(
        taskId: String,
        expectedUid: String,
    ): Boolean {
        var didMutate = false
        synchronized(lock) {
            val uid = activeUid
            if (uid != expectedUid) return false
            val updated = syncEngine.enqueuePatch(
                uid = uid,
                id = taskId,
                kind = TodoRecordKind.TASK,
                localOnly = isLocalOnly,
            ) { persisted ->
                val rawJson = persisted?.valueJson ?: return@enqueuePatch MutationDraft.Abort
                if (persisted.deletedAt != null) return@enqueuePatch MutationDraft.Abort
                val parsed = TodoJson.parseTaskValue(rawJson)
                if (parsed.status != TodoStatus.COMPLETED) return@enqueuePatch MutationDraft.Abort
                val nextJson = TodoJson.updateTaskJson(existingRawJson = rawJson, status = TodoStatus.NOT_STARTED)
                if (!TodoJson.fitsMutationPayloadLimit(nextJson)) {
                    return@enqueuePatch MutationDraft.Abort
                }
                MutationDraft.Apply(nextJson)
            }
            if (updated != null) {
                _snapshot.value = buildSnapshot(uid)
                didMutate = true
            }
        }
        if (didMutate) {
            notifyMutated()
        }
        return didMutate
    }

    fun completeTaskFromWidget(
        taskId: String,
        expectedUid: String,
        today: LocalDate = LocalDate.now(),
    ): Boolean {
        var didMutate = false
        synchronized(lock) {
            val uid = activeUid
            if (uid != expectedUid) return false
            val res = syncEngine.completeTaskWithRecurrence(
                uid = uid,
                taskId = taskId,
                localOnly = isLocalOnly,
                today = today,
            ) { persisted ->
                val rawJson = persisted?.valueJson ?: return@completeTaskWithRecurrence MutationDraft.Abort
                if (persisted.deletedAt != null) return@completeTaskWithRecurrence MutationDraft.Abort
                val parsed = TodoJson.parseTaskValue(rawJson)
                if (parsed.isCompleted) return@completeTaskWithRecurrence MutationDraft.Abort
                val nextJson = TodoJson.updateTaskJson(existingRawJson = rawJson, status = TodoStatus.COMPLETED)
                if (!TodoJson.fitsMutationPayloadLimit(nextJson)) {
                    return@completeTaskWithRecurrence MutationDraft.Abort
                }
                MutationDraft.Apply(nextJson)
            }
            if (res != null) {
                _snapshot.value = buildSnapshot(uid)
                onTaskCompleted()
                didMutate = true
            }
        }
        if (didMutate) {
            notifyMutated()
        }
        return didMutate
    }

    fun toggleTaskMyDay(taskId: String, today: LocalDate = LocalDate.now()): TodoTaskItem? {
        val todayKey = TodoDateUtils.todayKey(today)
        val record = synchronized(lock) {
            val uid = activeUid
            val updated = syncEngine.enqueuePatch(
                uid = uid,
                id = taskId,
                kind = TodoRecordKind.TASK,
                localOnly = isLocalOnly,
            ) { persisted ->
                val rawJson = persisted?.valueJson ?: return@enqueuePatch MutationDraft.Abort
                if (persisted.deletedAt != null) return@enqueuePatch MutationDraft.Abort
                val parsed = TodoJson.parseTaskValue(rawJson)
                val nextMyDay = if (parsed.isInMyDay(today)) null else todayKey
                val nextJson = TodoJson.updateTaskJson(
                    existingRawJson = rawJson,
                    myDayDate = OptionalPatch.Set(nextMyDay),
                )
                if (!TodoJson.fitsMutationPayloadLimit(nextJson)) {
                    return@enqueuePatch MutationDraft.Abort
                }
                MutationDraft.Apply(nextJson)
            } ?: return null
            _snapshot.value = buildSnapshot(uid)
            updated
        }
        notifyMutated()
        return record.toTaskItemOrNull()
    }

    fun addTaskToMyDay(taskId: String, today: LocalDate = LocalDate.now()): TodoTaskItem? {
        val todayKey = TodoDateUtils.todayKey(today)
        var didMutate = false
        val record = synchronized(lock) {
            val uid = activeUid
            val updated = syncEngine.enqueuePatch(
                uid = uid,
                id = taskId,
                kind = TodoRecordKind.TASK,
                localOnly = isLocalOnly,
            ) { persisted ->
                val rawJson = persisted?.valueJson ?: return@enqueuePatch MutationDraft.Abort
                if (persisted.deletedAt != null) return@enqueuePatch MutationDraft.Abort
                val parsed = TodoJson.parseTaskValue(rawJson)
                if (parsed.isInMyDay(today)) return@enqueuePatch MutationDraft.Abort
                val nextJson = TodoJson.updateTaskJson(
                    existingRawJson = rawJson,
                    myDayDate = OptionalPatch.Set(todayKey),
                )
                if (!TodoJson.fitsMutationPayloadLimit(nextJson)) {
                    return@enqueuePatch MutationDraft.Abort
                }
                MutationDraft.Apply(nextJson)
            }
            if (updated != null) {
                _snapshot.value = buildSnapshot(uid)
                didMutate = true
            }
            updated ?: localStore.getRecord(uid, taskId.lowercase())
        }
        if (didMutate) {
            notifyMutated()
        }
        return record?.toTaskItemOrNull()
    }

    fun toggleTaskImportant(taskId: String): TodoTaskItem? {
        val record = synchronized(lock) {
            val uid = activeUid
            val updated = syncEngine.enqueuePatch(
                uid = uid,
                id = taskId,
                kind = TodoRecordKind.TASK,
                localOnly = isLocalOnly,
            ) { persisted ->
                val rawJson = persisted?.valueJson ?: return@enqueuePatch MutationDraft.Abort
                if (persisted.deletedAt != null) return@enqueuePatch MutationDraft.Abort
                val parsed = TodoJson.parseTaskValue(rawJson)
                val nextImportance = if (parsed.isImportant) TodoImportance.NORMAL else TodoImportance.HIGH
                val nextJson = TodoJson.updateTaskJson(existingRawJson = rawJson, importance = nextImportance)
                if (!TodoJson.fitsMutationPayloadLimit(nextJson)) {
                    return@enqueuePatch MutationDraft.Abort
                }
                MutationDraft.Apply(nextJson)
            } ?: return null
            _snapshot.value = buildSnapshot(uid)
            updated
        }
        notifyMutated()
        return record.toTaskItemOrNull()
    }

    fun updateTask(
        taskId: String,
        title: String? = null,
        completed: Boolean? = null,
        important: Boolean? = null,
        listId: OptionalPatch<String?> = OptionalPatch.Unchanged,
        dueDateKey: OptionalPatch<String?> = OptionalPatch.Unchanged,
        reminderDateTime: OptionalPatch<TodoDateTime?> = OptionalPatch.Unchanged,
        isReminderOn: OptionalPatch<Boolean> = OptionalPatch.Unchanged,
        additionalReminders: OptionalPatch<List<TodoReminderEntry>> = OptionalPatch.Unchanged,
        reminders: OptionalPatch<List<TodoReminderEntry>> = OptionalPatch.Unchanged,
        recurrence: OptionalPatch<TodoRecurrence?> = OptionalPatch.Unchanged,
        myDayDate: OptionalPatch<String?> = OptionalPatch.Unchanged,
        tags: OptionalPatch<List<String>> = OptionalPatch.Unchanged,
        noteText: OptionalPatch<String?> = OptionalPatch.Unchanged,
        checklistItems: OptionalPatch<List<TodoChecklistItem>> = OptionalPatch.Unchanged,
        checklistChanges: List<TodoChecklistChange> = emptyList(),
        sortOrder: OptionalPatch<Double?> = OptionalPatch.Unchanged,
    ): TodoTaskItem? {
        if (title != null && !isValidTitle(title.trim())) return null
        val record = synchronized(lock) {
            val uid = activeUid
            var newlyCompleted = false
            val res = syncEngine.completeTaskWithRecurrence(
                uid = uid,
                taskId = taskId,
                localOnly = isLocalOnly,
            ) { persisted ->
                val rawJson = persisted?.valueJson ?: return@completeTaskWithRecurrence MutationDraft.Abort
                if (persisted.deletedAt != null) return@completeTaskWithRecurrence MutationDraft.Abort
                val currentParsed = TodoJson.parseTaskValue(rawJson)
                val resolvedChecklistPatch = if (checklistChanges.isNotEmpty()) {
                    OptionalPatch.Set(applyChecklistChanges(checklistChanges, currentParsed.checklistItems))
                } else {
                    checklistItems
                }
                newlyCompleted = (completed == true && !currentParsed.isCompleted) ||
                    (resolvedChecklistPatch is OptionalPatch.Set &&
                        hasNewlyCheckedStep(currentParsed.checklistItems, resolvedChecklistPatch.value))
                val nextJson = TodoJson.updateTaskJson(
                    existingRawJson = rawJson,
                    title = title,
                    status = completed?.let { if (it) TodoStatus.COMPLETED else TodoStatus.NOT_STARTED },
                    listId = listId,
                    importance = important?.let { if (it) TodoImportance.HIGH else TodoImportance.NORMAL },
                    dueDateKey = dueDateKey,
                    reminderDateTime = reminderDateTime,
                    isReminderOn = isReminderOn,
                    additionalReminders = additionalReminders,
                    reminders = reminders,
                    recurrence = recurrence,
                    myDayDate = myDayDate,
                    tags = tags,
                    noteText = noteText,
                    checklistItems = resolvedChecklistPatch,
                    sortOrder = sortOrder,
                )
                if (!TodoJson.fitsMutationPayloadLimit(nextJson)) {
                    return@completeTaskWithRecurrence MutationDraft.Abort
                }
                MutationDraft.Apply(nextJson)
            } ?: return null
            _snapshot.value = buildSnapshot(uid)
            if (newlyCompleted) onTaskCompleted()
            res.updatedParent
        }
        notifyMutated()
        return record.toTaskItemOrNull()
    }

    fun snoozeTaskReminder(
        taskId: String,
        reminderId: String = TodoReminderEntry.PRIMARY_ID,
        snoozeUntil: ZonedDateTime,
    ): TodoTaskItem? {
        val existing = getTask(taskId) ?: return null
        val snoozed = TodoDateUtils.encodeLocalReminderDateTime(snoozeUntil)
        val current = existing.value.effectiveReminders()
        var replaced = false
        val nextList = current.map { entry ->
            if (entry.id == reminderId) {
                replaced = true
                TodoReminderEntry(id = entry.id, dateTime = snoozed.dateTime, timeZone = snoozed.timeZone)
            } else {
                entry
            }
        }.toMutableList()
        if (!replaced) {
            val newId = if (reminderId.isBlank() || reminderId.equals(TodoReminderEntry.PRIMARY_ID, ignoreCase = true)) {
                TodoReminderEntry.PRIMARY_ID
            } else {
                reminderId
            }
            nextList.add(TodoReminderEntry(id = newId, dateTime = snoozed.dateTime, timeZone = snoozed.timeZone))
        }
        return updateTask(
            taskId = taskId,
            reminders = OptionalPatch.Set(nextList),
        )
    }

    fun reorderTasks(
        orderedTasks: List<TodoTaskItem>,
        fromIndex: Int,
        toIndex: Int,
    ): Boolean {
        if (
            fromIndex !in orderedTasks.indices ||
            toIndex !in orderedTasks.indices ||
            fromIndex == toIndex
        ) {
            return false
        }

        val reordered = orderedTasks.toMutableList()
        val moved = reordered.removeAt(fromIndex)
        reordered.add(toIndex, moved)

        val prev = reordered.getOrNull(toIndex - 1)
        val next = reordered.getOrNull(toIndex + 1)
        val prevOrder = prev?.value?.sortOrder?.takeIf { it.isFinite() }
        val nextOrder = next?.value?.sortOrder?.takeIf { it.isFinite() }

        val step = 1024.0
        val minGap = 1e-4

        val updates = buildList {
            if (prev != null && next != null && prevOrder != null && nextOrder != null && nextOrder - prevOrder >= minGap) {
                add(moved.id to ((prevOrder + nextOrder) / 2.0))
            } else if (prev == null && next != null && nextOrder != null) {
                add(moved.id to (nextOrder - step))
            } else if (next == null && prev != null && prevOrder != null) {
                add(moved.id to (prevOrder + step))
            } else {
                reordered.forEachIndexed { idx, item ->
                    val targetOrder = (idx + 1) * step
                    if (item.value.sortOrder != targetOrder) {
                        add(item.id to targetOrder)
                    }
                }
            }
        }

        if (updates.isEmpty()) return false
        var allOk = true
        for ((id, nextSortOrder) in updates) {
            if (updateTask(taskId = id, sortOrder = OptionalPatch.Set(nextSortOrder)) == null) {
                allOk = false
            }
        }
        return allOk
    }

    fun addChecklistItem(taskId: String, displayName: String): TodoTaskItem? {
        val trimmed = displayName.trim()
        if (!isValidTitle(trimmed)) return null
        return mutateTaskChecklist(taskId) { existing ->
            existing + TodoChecklistItem(
                id = UUID.randomUUID().toString().lowercase(),
                displayName = trimmed,
                isChecked = false,
            )
        }
    }

    fun toggleChecklistItem(taskId: String, itemIndex: Int): TodoTaskItem? =
        mutateTaskChecklist(taskId) { existing ->
            if (itemIndex !in existing.indices) return@mutateTaskChecklist null
            existing.mapIndexed { idx, item ->
                if (idx == itemIndex) item.copy(isChecked = !item.isChecked) else item
            }
        }

    fun removeChecklistItem(taskId: String, itemIndex: Int): TodoTaskItem? =
        mutateTaskChecklist(taskId) { existing ->
            if (itemIndex !in existing.indices) return@mutateTaskChecklist null
            existing.filterIndexed { idx, _ -> idx != itemIndex }
        }

    fun reorderChecklistItems(taskId: String, fromIndex: Int, toIndex: Int): TodoTaskItem? =
        mutateTaskChecklist(taskId) { existing ->
            if (existing.size <= 1) return@mutateTaskChecklist null
            if (fromIndex !in existing.indices) return@mutateTaskChecklist null
            val targetIndex = toIndex.coerceIn(0, existing.lastIndex)
            if (fromIndex == targetIndex) return@mutateTaskChecklist null
            val mutable = existing.toMutableList()
            val moved = mutable.removeAt(fromIndex)
            mutable.add(targetIndex, moved)
            mutable
        }

    private fun hasNewlyCheckedStep(before: List<TodoChecklistItem>, after: List<TodoChecklistItem>): Boolean {
        // Legacy steps can share a name or lack IDs. Reordering them must stay silent.
        fun TodoChecklistItem.key() = id to if (id == null) displayName else ""
        val unchecked = before.filterNot { it.isChecked }.map { it.key() }.toSet()
        val checkedCounts = before.filter { it.isChecked }.groupingBy { it.key() }.eachCount()
        return after.filter { it.isChecked }.groupingBy { it.key() }.eachCount().any { (key, count) ->
            key in unchecked && count > (checkedCounts[key] ?: 0)
        }
    }

    private fun mutateTaskChecklist(
        taskId: String,
        transform: (List<TodoChecklistItem>) -> List<TodoChecklistItem>?,
    ): TodoTaskItem? {
        val record = synchronized(lock) {
            val uid = activeUid
            var newlyChecked = false
            val updated = syncEngine.enqueuePatch(
                uid = uid,
                id = taskId,
                kind = TodoRecordKind.TASK,
                localOnly = isLocalOnly,
            ) { persisted ->
                val rawJson = persisted?.valueJson ?: return@enqueuePatch MutationDraft.Abort
                if (persisted.deletedAt != null) return@enqueuePatch MutationDraft.Abort
                val parsed = TodoJson.parseTaskValue(rawJson)
                val nextItems = transform(parsed.checklistItems) ?: return@enqueuePatch MutationDraft.Abort
                newlyChecked = hasNewlyCheckedStep(parsed.checklistItems, nextItems)
                val nextJson = TodoJson.updateTaskJson(
                    existingRawJson = rawJson,
                    checklistItems = OptionalPatch.Set(nextItems),
                )
                if (!TodoJson.fitsMutationPayloadLimit(nextJson)) {
                    return@enqueuePatch MutationDraft.Abort
                }
                MutationDraft.Apply(nextJson)
            } ?: return null
            _snapshot.value = buildSnapshot(uid)
            if (newlyChecked) onTaskCompleted()
            updated
        }
        notifyMutated()
        return record.toTaskItemOrNull()
    }

    fun deleteTask(taskId: String) {
        val deleted = synchronized(lock) {
            val uid = activeUid
            val res = syncEngine.enqueuePatch(
                uid = uid,
                id = taskId,
                kind = TodoRecordKind.TASK,
                localOnly = isLocalOnly,
            ) { persisted ->
                if (persisted == null || persisted.deletedAt != null) {
                    MutationDraft.Abort
                } else {
                    MutationDraft.Apply(null)
                }
            }
            if (res != null) {
                _snapshot.value = buildSnapshot(uid)
            }
            res
        }
        if (deleted != null) {
            notifyMutated()
        }
    }

    fun createList(title: String, group: TodoListGroupRef? = null): TodoListItem? {
        val trimmed = title.trim()
        if (!isValidTitle(trimmed)) return null
        val normalizedGroup = if (group != null) {
            sanitizeGroupRef(group) ?: return null
        } else {
            null
        }
        val valueJson = TodoJson.buildListJson(
            title = trimmed,
            group = if (normalizedGroup != null) OptionalPatch.Set(normalizedGroup) else OptionalPatch.Unchanged,
        )
        if (!TodoJson.fitsMutationPayloadLimit(valueJson)) return null

        val record = synchronized(lock) {
            val uid = activeUid
            val id = UUID.randomUUID().toString().lowercase()
            val created = syncEngine.enqueueMutation(
                uid = uid,
                id = id,
                kind = TodoRecordKind.LIST,
                expectedVersion = 0,
                valueJson = valueJson,
                localOnly = isLocalOnly,
            )
            if (normalizedGroup != null) {
                expandGroupIfCollapsedLocked(uid, normalizedGroup.id)
            }
            _snapshot.value = buildSnapshot(uid)
            created
        }
        notifyMutated()
        return record.toListItemOrNull()
    }

    fun renameList(listId: String, title: String): TodoListItem? =
        updateList(listId = listId, title = title, group = OptionalPatch.Unchanged)

    fun setListGroup(listId: String, group: TodoListGroupRef?): TodoListItem? =
        updateList(listId = listId, title = null, group = OptionalPatch.Set(group))

    fun updateList(
        listId: String,
        title: String? = null,
        group: OptionalPatch<TodoListGroupRef?> = OptionalPatch.Unchanged,
    ): TodoListItem? {
        val trimmedTitle = title?.trim()
        if (trimmedTitle != null && !isValidTitle(trimmedTitle)) return null
        val resolvedGroupPatch: OptionalPatch<TodoListGroupRef?> = when (group) {
            OptionalPatch.Unchanged -> OptionalPatch.Unchanged
            is OptionalPatch.Set -> {
                val value = group.value
                if (value == null) {
                    OptionalPatch.Set(null)
                } else {
                    OptionalPatch.Set(sanitizeGroupRef(value) ?: return null)
                }
            }
        }
        val result = synchronized(lock) {
            val uid = activeUid
            val result = patchListLocked(uid, listId, trimmedTitle, resolvedGroupPatch)
            if (result.changed) _snapshot.value = buildSnapshot(uid)
            result
        }
        if (result.changed) notifyMutated()
        return result.record?.toListItemOrNull()
    }

    private data class ListEdit(val record: TodoRecord?, val changed: Boolean)

    private fun patchListLocked(
        uid: String,
        listId: String,
        trimmedTitle: String?,
        resolvedGroupPatch: OptionalPatch<TodoListGroupRef?>,
    ): ListEdit {
        var unchangedRecord: TodoRecord? = null
        val updated = syncEngine.enqueuePatch(
            uid = uid,
            id = listId,
            kind = TodoRecordKind.LIST,
            localOnly = isLocalOnly,
        ) { persisted ->
            val rawJson = persisted?.valueJson ?: return@enqueuePatch MutationDraft.Abort
            if (persisted.deletedAt != null) return@enqueuePatch MutationDraft.Abort
            val parsed = TodoJson.parseListValue(rawJson)
            val targetTitle = trimmedTitle ?: parsed.title
            val titleChanged = trimmedTitle != null && targetTitle != parsed.title
            val groupChanged = when (resolvedGroupPatch) {
                OptionalPatch.Unchanged -> false
                is OptionalPatch.Set -> {
                    val nextG = resolvedGroupPatch.value
                    parsed.groupId != nextG?.id || parsed.groupName != nextG?.name
                }
            }
            if (!titleChanged && !groupChanged) {
                unchangedRecord = persisted
                return@enqueuePatch MutationDraft.Abort
            }
            val nextJson = TodoJson.buildListJson(
                title = targetTitle,
                existingRawJson = rawJson,
                group = resolvedGroupPatch,
            )
            if (!TodoJson.fitsMutationPayloadLimit(nextJson)) {
                return@enqueuePatch MutationDraft.Abort
            }
            val removeGroup = resolvedGroupPatch is OptionalPatch.Set && resolvedGroupPatch.value == null
            MutationDraft.Apply(nextJson, removeGroup = removeGroup)
        }
        if (updated != null) {
            if (resolvedGroupPatch is OptionalPatch.Set) {
                resolvedGroupPatch.value?.let { expandGroupIfCollapsedLocked(uid, it.id) }
            }
        }
        return ListEdit(updated ?: unchangedRecord, updated != null)
    }

    fun moveSidebarItem(item: SidebarItem, target: SidebarTarget, expectedUid: String): Boolean {
        val membershipChanged = synchronized(lock) {
            if (activeUid != expectedUid) return false
            val current = _snapshot.value
            val layout = ListSidebar(current.lists, current.groupPreferences)
            val order = layout.movedOrder(item, target) ?: return false
            val changed = item is SidebarItem.ListItem && layout.parent(item) != target.groupId
            val next = if (changed) {
                val group = target.groupId?.let { layout.groupsById[it]?.group ?: return false }
                val result = patchListLocked(expectedUid, item.id, null, OptionalPatch.Set(group))
                if (result.record == null) return false
                buildSnapshot(expectedUid)
            } else {
                current
            }
            // Publish membership and the new position together so a list never flashes at the end.
            val prefs = next.groupPreferences.withSidebarOrder(order, target.groupId, next.lists).markMoved(listOf(item.key))
            localStore.putListGroupPrefsJson(expectedUid, prefs.toJson())
            _snapshot.value = next.copy(groupPreferences = prefs)
            changed
        }
        if (membershipChanged) notifyMutated() else if (!isLocalOnly) onSidebarSyncRequested()
        return true
    }

    fun renameListGroup(groupId: String, newName: String): Int {
        val trimmedName = newName.trim()
        if (!isValidGroupId(groupId) || !isValidTitle(trimmedName)) {
            return 0
        }
        val groupRef = TodoListGroupRef(id = groupId, name = trimmedName)
        val updatedCount = synchronized(lock) {
            val uid = activeUid
            val lists = loadSnapshotLists(uid)
            var count = 0
            for (list in lists) {
                if (list.value.groupId == groupId) {
                    val patched = syncEngine.enqueuePatch(
                        uid = uid,
                        id = list.id,
                        kind = TodoRecordKind.LIST,
                        localOnly = isLocalOnly,
                    ) { persisted ->
                        val rawJson = persisted?.valueJson ?: return@enqueuePatch MutationDraft.Abort
                        if (persisted.deletedAt != null) return@enqueuePatch MutationDraft.Abort
                        val parsed = TodoJson.parseListValue(rawJson)
                        if (parsed.groupId != groupId) return@enqueuePatch MutationDraft.Abort
                        val nextJson = TodoJson.buildListJson(
                            title = parsed.title,
                            existingRawJson = rawJson,
                            group = OptionalPatch.Set(groupRef),
                        )
                        if (!TodoJson.fitsMutationPayloadLimit(nextJson)) {
                            return@enqueuePatch MutationDraft.Abort
                        }
                        MutationDraft.Apply(nextJson, removeGroup = false)
                    }
                    if (patched != null) {
                        count += 1
                    }
                }
            }
            if (count > 0) {
                _snapshot.value = buildSnapshot(uid)
            }
            count
        }
        if (updatedCount > 0) {
            notifyMutated()
        }
        return updatedCount
    }

    fun ungroupLists(groupId: String): Int {
        if (groupId.trim().isEmpty()) return 0
        val updatedCount = synchronized(lock) {
            val uid = activeUid
            val lists = loadSnapshotLists(uid)
            var count = 0
            for (list in lists) {
                if (list.value.groupId == groupId) {
                    val patched = syncEngine.enqueuePatch(
                        uid = uid,
                        id = list.id,
                        kind = TodoRecordKind.LIST,
                        localOnly = isLocalOnly,
                    ) { persisted ->
                        val rawJson = persisted?.valueJson ?: return@enqueuePatch MutationDraft.Abort
                        if (persisted.deletedAt != null) return@enqueuePatch MutationDraft.Abort
                        val parsed = TodoJson.parseListValue(rawJson)
                        if (parsed.groupId != groupId) return@enqueuePatch MutationDraft.Abort
                        val nextJson = TodoJson.buildListJson(
                            title = parsed.title,
                            existingRawJson = rawJson,
                            group = OptionalPatch.Set(null),
                        )
                        MutationDraft.Apply(nextJson, removeGroup = true)
                    }
                    if (patched != null) {
                        count += 1
                    }
                }
            }
            if (count > 0) {
                val currentPrefs = loadGroupPreferencesLocked(uid)
                val updatedPrefs = currentPrefs.removing(groupId)
                if (updatedPrefs != currentPrefs) {
                    localStore.putListGroupPrefsJson(uid, updatedPrefs.toJson())
                }
                _snapshot.value = buildSnapshot(uid)
            }
            count
        }
        if (updatedCount > 0) {
            notifyMutated()
        }
        return updatedCount
    }

    fun toggleListGroupCollapsed(groupId: String) {
        synchronized(lock) {
            val uid = activeUid
            val current = loadGroupPreferencesLocked(uid)
            val updated = current.togglingCollapsed(groupId)
            if (updated != current) {
                localStore.putListGroupPrefsJson(uid, updated.toJson())
                _snapshot.value = _snapshot.value.copy(groupPreferences = updated)
            }
        }
    }

    fun setListGroupCollapsed(groupId: String, collapsed: Boolean) {
        synchronized(lock) {
            val uid = activeUid
            val current = loadGroupPreferencesLocked(uid)
            val updated = current.settingCollapsed(groupId, collapsed)
            if (updated != current) {
                localStore.putListGroupPrefsJson(uid, updated.toJson())
                _snapshot.value = _snapshot.value.copy(groupPreferences = updated)
            }
        }
    }

    fun moveListGroup(groupId: String, delta: Int) {
        synchronized(lock) {
            val uid = activeUid
            val current = loadGroupPreferencesLocked(uid)
            val currentOrderedIds = ListGroupPreferences.buildBuckets(_snapshot.value.lists, current)
                .map { it.group.id }
            val updated = current.moving(groupId, delta, currentOrderedIds)
            if (updated == current) return
            val pending = updated.markMoved(listOf("group:$groupId"))
            localStore.putListGroupPrefsJson(uid, pending.toJson())
            _snapshot.value = _snapshot.value.copy(groupPreferences = pending)
        }
        if (!isLocalOnly) onSidebarSyncRequested()
    }

    fun reorderListGroups(orderedIds: List<String>) {
        synchronized(lock) {
            val uid = activeUid
            val current = loadGroupPreferencesLocked(uid)
            val currentOrderedIds = ListGroupPreferences.buildBuckets(_snapshot.value.lists, current)
                .map { it.group.id }
            val incomingSet = orderedIds.toHashSet()
            val merged = orderedIds + currentOrderedIds.filterNot { incomingSet.contains(it) }
            val updated = current.reordering(merged)
            if (updated == current) return
            val pending = updated.markMoved(merged.map { "group:$it" })
            localStore.putListGroupPrefsJson(uid, pending.toJson())
            _snapshot.value = _snapshot.value.copy(groupPreferences = pending)
        }
        if (!isLocalOnly) onSidebarSyncRequested()
    }

    private fun loadGroupPreferencesLocked(uid: String): ListGroupPreferences =
        ListGroupPreferences.fromJson(localStore.getListGroupPrefsJson(uid))

    private fun expandGroupIfCollapsedLocked(uid: String, groupId: String) {
        val current = loadGroupPreferencesLocked(uid)
        if (!current.collapsedGroupIds.contains(groupId)) return
        val updated = current.settingCollapsed(groupId, collapsed = false)
        localStore.putListGroupPrefsJson(uid, updated.toJson())
    }

    fun deleteList(listId: String, deleteTasks: Boolean = false, expectedUid: String? = null): Boolean {
        val didDelete = synchronized(lock) {
            val uid = activeUid
            if (expectedUid != null && uid != expectedUid) return false
            val deleted = syncEngine.deleteList(
                uid = uid,
                listId = listId,
                deleteTasks = deleteTasks,
                localOnly = isLocalOnly,
            )
            if (deleted) {
                _snapshot.value = buildSnapshot(uid)
            }
            deleted
        }
        if (didDelete) {
            notifyMutated()
        }
        return didDelete
    }

    fun batchDeleteTasks(taskIds: Collection<String>, expectedUid: String? = null): Int {
        val uniqueIds = taskIds.map { it.trim().lowercase() }.filter { it.isNotEmpty() }.distinct()
        if (uniqueIds.isEmpty()) return 0
        var deletedCount = 0
        synchronized(lock) {
            val uid = activeUid
            if (expectedUid != null && uid != expectedUid) return 0
            for (taskId in uniqueIds) {
                val res = syncEngine.enqueuePatch(
                    uid = uid,
                    id = taskId,
                    kind = TodoRecordKind.TASK,
                    localOnly = isLocalOnly,
                ) { persisted ->
                    if (persisted == null || persisted.kind != TodoRecordKind.TASK || persisted.deletedAt != null) {
                        MutationDraft.Abort
                    } else {
                        MutationDraft.Apply(null)
                    }
                }
                if (res != null) {
                    deletedCount += 1
                }
            }
            if (deletedCount > 0) {
                _snapshot.value = buildSnapshot(uid)
            }
        }
        if (deletedCount > 0) {
            notifyMutated()
        }
        return deletedCount
    }

    fun batchMoveTasksToList(
        taskIds: Collection<String>,
        targetListId: String?,
        expectedUid: String? = null,
    ): Int {
        val uniqueIds = taskIds.map { it.trim().lowercase() }.filter { it.isNotEmpty() }.distinct()
        if (uniqueIds.isEmpty()) return 0
        val normalizedTarget = targetListId?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }
        var movedCount = 0
        synchronized(lock) {
            val uid = activeUid
            if (expectedUid != null && uid != expectedUid) return 0
            if (normalizedTarget != null) {
                val targetList = localStore.getRecord(uid, normalizedTarget)
                if (targetList == null || targetList.kind != TodoRecordKind.LIST || targetList.deletedAt != null) {
                    return 0
                }
            }
            for (taskId in uniqueIds) {
                val res = syncEngine.enqueuePatch(
                    uid = uid,
                    id = taskId,
                    kind = TodoRecordKind.TASK,
                    localOnly = isLocalOnly,
                ) { persisted ->
                    val rawJson = persisted?.valueJson ?: return@enqueuePatch MutationDraft.Abort
                    if (persisted.kind != TodoRecordKind.TASK || persisted.deletedAt != null) {
                        return@enqueuePatch MutationDraft.Abort
                    }
                    val parsed = TodoJson.parseTaskValue(rawJson)
                    val currentListId = parsed.listId?.lowercase()?.takeIf { it.isNotEmpty() }
                    if (currentListId == normalizedTarget) {
                        return@enqueuePatch MutationDraft.Abort
                    }
                    val nextJson = TodoJson.updateTaskJson(
                        existingRawJson = rawJson,
                        listId = OptionalPatch.Set(normalizedTarget),
                    )
                    if (!TodoJson.fitsMutationPayloadLimit(nextJson)) {
                        return@enqueuePatch MutationDraft.Abort
                    }
                    MutationDraft.Apply(nextJson)
                }
                if (res != null) {
                    movedCount += 1
                }
            }
            if (movedCount > 0) {
                _snapshot.value = buildSnapshot(uid)
            }
        }
        if (movedCount > 0) {
            notifyMutated()
        }
        return movedCount
    }

    fun batchSetTasksCompleted(
        taskIds: Collection<String>,
        completed: Boolean,
        today: LocalDate = LocalDate.now(),
        expectedUid: String? = null,
    ): Int {
        val uniqueIds = taskIds.map { it.trim().lowercase() }.filter { it.isNotEmpty() }.distinct()
        if (uniqueIds.isEmpty()) return 0
        var updatedCount = 0
        synchronized(lock) {
            val uid = activeUid
            if (expectedUid != null && uid != expectedUid) return 0
            for (taskId in uniqueIds) {
                val res = syncEngine.completeTaskWithRecurrence(
                    uid = uid,
                    taskId = taskId,
                    localOnly = isLocalOnly,
                    today = today,
                ) { persisted ->
                    val rawJson = persisted?.valueJson ?: return@completeTaskWithRecurrence MutationDraft.Abort
                    if (persisted.kind != TodoRecordKind.TASK || persisted.deletedAt != null) {
                        return@completeTaskWithRecurrence MutationDraft.Abort
                    }
                    val parsed = TodoJson.parseTaskValue(rawJson)
                    if (parsed.isCompleted == completed) {
                        return@completeTaskWithRecurrence MutationDraft.Abort
                    }
                    val nextJson = TodoJson.updateTaskJson(
                        existingRawJson = rawJson,
                        status = if (completed) TodoStatus.COMPLETED else TodoStatus.NOT_STARTED,
                    )
                    if (!TodoJson.fitsMutationPayloadLimit(nextJson)) {
                        return@completeTaskWithRecurrence MutationDraft.Abort
                    }
                    MutationDraft.Apply(nextJson)
                }
                if (res != null) {
                    updatedCount += 1
                }
            }
            if (updatedCount > 0) {
                _snapshot.value = buildSnapshot(uid)
                if (completed) onTaskCompleted()
            }
        }
        if (updatedCount > 0) {
            notifyMutated()
        }
        return updatedCount
    }

    fun batchSetTasksImportant(
        taskIds: Collection<String>,
        important: Boolean,
        expectedUid: String? = null,
    ): Int {
        val uniqueIds = taskIds.map { it.trim().lowercase() }.filter { it.isNotEmpty() }.distinct()
        if (uniqueIds.isEmpty()) return 0
        var updatedCount = 0
        synchronized(lock) {
            val uid = activeUid
            if (expectedUid != null && uid != expectedUid) return 0
            for (taskId in uniqueIds) {
                val res = syncEngine.enqueuePatch(
                    uid = uid,
                    id = taskId,
                    kind = TodoRecordKind.TASK,
                    localOnly = isLocalOnly,
                ) { persisted ->
                    val rawJson = persisted?.valueJson ?: return@enqueuePatch MutationDraft.Abort
                    if (persisted.kind != TodoRecordKind.TASK || persisted.deletedAt != null) {
                        return@enqueuePatch MutationDraft.Abort
                    }
                    val parsed = TodoJson.parseTaskValue(rawJson)
                    if (parsed.isImportant == important) {
                        return@enqueuePatch MutationDraft.Abort
                    }
                    val nextJson = TodoJson.updateTaskJson(
                        existingRawJson = rawJson,
                        importance = if (important) TodoImportance.HIGH else TodoImportance.NORMAL,
                    )
                    if (!TodoJson.fitsMutationPayloadLimit(nextJson)) {
                        return@enqueuePatch MutationDraft.Abort
                    }
                    MutationDraft.Apply(nextJson)
                }
                if (res != null) {
                    updatedCount += 1
                }
            }
            if (updatedCount > 0) {
                _snapshot.value = buildSnapshot(uid)
            }
        }
        if (updatedCount > 0) {
            notifyMutated()
        }
        return updatedCount
    }

    fun batchSetTasksMyDay(
        taskIds: Collection<String>,
        inMyDay: Boolean,
        today: LocalDate = LocalDate.now(),
        expectedUid: String? = null,
    ): Int {
        val uniqueIds = taskIds.map { it.trim().lowercase() }.filter { it.isNotEmpty() }.distinct()
        if (uniqueIds.isEmpty()) return 0
        val targetDate = if (inMyDay) TodoDateUtils.todayKey(today) else null
        var updatedCount = 0
        synchronized(lock) {
            val uid = activeUid
            if (expectedUid != null && uid != expectedUid) return 0
            for (taskId in uniqueIds) {
                val res = syncEngine.enqueuePatch(
                    uid = uid,
                    id = taskId,
                    kind = TodoRecordKind.TASK,
                    localOnly = isLocalOnly,
                ) { persisted ->
                    val rawJson = persisted?.valueJson ?: return@enqueuePatch MutationDraft.Abort
                    if (persisted.kind != TodoRecordKind.TASK || persisted.deletedAt != null) {
                        return@enqueuePatch MutationDraft.Abort
                    }
                    val parsed = TodoJson.parseTaskValue(rawJson)
                    val currentlyInMyDay = parsed.isInMyDay(today)
                    if (currentlyInMyDay == inMyDay) {
                        return@enqueuePatch MutationDraft.Abort
                    }
                    val nextJson = TodoJson.updateTaskJson(
                        existingRawJson = rawJson,
                        myDayDate = OptionalPatch.Set(targetDate),
                    )
                    if (!TodoJson.fitsMutationPayloadLimit(nextJson)) {
                        return@enqueuePatch MutationDraft.Abort
                    }
                    MutationDraft.Apply(nextJson)
                }
                if (res != null) {
                    updatedCount += 1
                }
            }
            if (updatedCount > 0) {
                _snapshot.value = buildSnapshot(uid)
            }
        }
        if (updatedCount > 0) {
            notifyMutated()
        }
        return updatedCount
    }

    fun exportBackupJson(
        expectedUid: String? = null,
        expectedSessionId: String? = null,
    ): String = synchronized(lock) {
        if (expectedUid != null && expectedUid != activeUid) {
            throw SessionSwitchedException()
        }
        if (expectedSessionId != null && expectedSessionId != activeSessionId) {
            throw SessionSwitchedException()
        }
        localStore.exportLocalSnapshotJson(activeUid)
    }

    fun importBackupJson(
        rawJson: String,
        expectedUid: String? = null,
        expectedSessionId: String? = null,
    ): BackupImportOutcome {
        val outcome = synchronized(lock) {
            if (expectedUid != null && expectedUid != activeUid) {
                throw SessionSwitchedException()
            }
            if (expectedSessionId != null && expectedSessionId != activeSessionId) {
                throw SessionSwitchedException()
            }

            val root = runCatching { JSONObject(rawJson) }.getOrNull()
                ?: throw BackupImportException("备份文件不是有效的 JSON 格式")
            if (root.opt("format") as? String != "yunlefun/todo-backup") {
                throw BackupImportException("不支持的备份格式（需为 yunlefun/todo-backup）")
            }
            val rawRecords = root.optJSONArray("records")
                ?: throw BackupImportException("不支持的备份格式（需为 yunlefun/todo-backup）")

            data class PreparedBackupItem(
                val id: String,
                val kind: TodoRecordKind,
                val valueJson: String,
            )

            val listItems = mutableListOf<PreparedBackupItem>()
            val taskItems = mutableListOf<PreparedBackupItem>()
            var invalidCount = 0

            for (i in 0 until rawRecords.length()) {
                val rec = rawRecords.optJSONObject(i)
                if (rec == null) {
                    invalidCount += 1
                    continue
                }
                if (rec.has("deletedAt") && !rec.isNull("deletedAt")) {
                    continue
                }
                val rawId = rec.opt("id") as? String
                val normalizedId = rawId?.trim()?.lowercase().orEmpty()
                val kindRaw = rec.opt("kind") as? String
                val kind = kindRaw?.let { TodoRecordKind.fromWire(it) }
                val rawValueObj = rec.optJSONObject("value")
                if (normalizedId.isEmpty() || kind == null || rawValueObj == null) {
                    invalidCount += 1
                    continue
                }
                val valueObj = JSONObject(rawValueObj.toString())

                when (kind) {
                    TodoRecordKind.LIST -> {
                        val trimmedTitle = (valueObj.opt("title") as? String)?.trim().orEmpty()
                        if (!isValidTitle(trimmedTitle)) {
                            invalidCount += 1
                            continue
                        }
                        if (valueObj.has("group") && !valueObj.isNull("group")) {
                            val groupObj = valueObj.optJSONObject("group")
                            val gid = (groupObj?.opt("id") as? String)?.trim().orEmpty()
                            val gname = (groupObj?.opt("name") as? String)?.trim().orEmpty()
                            val sanitized = sanitizeGroupRef(TodoListGroupRef(id = gid, name = gname))
                            if (sanitized != null) {
                                valueObj.put(
                                    "group",
                                    JSONObject().apply {
                                        put("id", sanitized.id)
                                        put("name", sanitized.name)
                                    },
                                )
                            } else {
                                valueObj.remove("group")
                            }
                        } else if (valueObj.has("group")) {
                            valueObj.remove("group")
                        }
                        val valueJson = valueObj.toString()
                        if (!TodoJson.fitsMutationPayloadLimit(valueJson)) {
                            invalidCount += 1
                            continue
                        }
                        listItems.add(PreparedBackupItem(id = normalizedId, kind = TodoRecordKind.LIST, valueJson = valueJson))
                    }

                    TodoRecordKind.TASK -> {
                        val trimmedTitle = (valueObj.opt("title") as? String)?.trim().orEmpty()
                        if (!isValidTitle(trimmedTitle)) {
                            invalidCount += 1
                            continue
                        }
                        if (valueObj.has("body") && !valueObj.isNull("body")) {
                            val rawBody = valueObj.opt("body")
                            when (rawBody) {
                                is JSONObject -> {
                                    if (rawBody.opt("content") !is String) {
                                        invalidCount += 1
                                        continue
                                    }
                                }
                                is String -> Unit
                                else -> {
                                    invalidCount += 1
                                    continue
                                }
                            }
                        }
                        if (valueObj.has("status") && !valueObj.isNull("status")) {
                            if (valueObj.opt("status") !is String) {
                                invalidCount += 1
                                continue
                            }
                        } else {
                            valueObj.put("status", TodoStatus.NOT_STARTED.wireValue)
                        }
                        var invalidTagField = false
                        var importedTags: JSONArray? = null
                        for (fieldName in listOf("tags", "categories")) {
                            if (!valueObj.has(fieldName) || valueObj.isNull(fieldName)) continue
                            val rawArr = valueObj.optJSONArray(fieldName)
                            if (rawArr == null) {
                                invalidTagField = true
                                break
                            }
                            for (idx in 0 until rawArr.length()) {
                                val el = rawArr.opt(idx)
                                if (el !is String || el.contains('\u0000') || TodoTagHelper.hasUnpairedSurrogate(el)) {
                                    invalidTagField = true
                                    break
                                }
                            }
                            if (invalidTagField) break
                            if (fieldName == "tags" || importedTags == null) {
                                importedTags = rawArr
                            }
                        }
                        if (invalidTagField) {
                            invalidCount += 1
                            continue
                        }
                        valueObj.remove("categories")
                        if (importedTags != null) {
                            valueObj.put("tags", importedTags)
                        }
                        val valueJson = valueObj.toString()
                        if (!TodoJson.fitsMutationPayloadLimit(valueJson)) {
                            invalidCount += 1
                            continue
                        }
                        taskItems.add(PreparedBackupItem(id = normalizedId, kind = TodoRecordKind.TASK, valueJson = valueJson))
                    }
                }
            }

            if (invalidCount > 0) {
                throw BackupImportException("备份文件中包含 $invalidCount 条格式无效或超出大小限制的记录")
            }
            if (listItems.isEmpty() && taskItems.isEmpty()) {
                return@synchronized BackupImportOutcome(listsImported = 0, tasksImported = 0, skipped = 0)
            }

            val uid = activeUid
            val localOnly = isLocalOnly
            val validListIds = loadSnapshotLists(uid).mapTo(mutableSetOf()) { it.id }
            for (item in listItems) {
                validListIds.add(item.id)
            }

            val seenIds = mutableSetOf<String>()
            var listsImported = 0
            var tasksImported = 0
            var skipped = 0

            for (item in listItems) {
                if (!seenIds.add(item.id) || localStore.getRecord(uid, item.id) != null) {
                    skipped += 1
                    continue
                }
                syncEngine.enqueueMutation(
                    uid = uid,
                    id = item.id,
                    kind = TodoRecordKind.LIST,
                    expectedVersion = 0,
                    valueJson = item.valueJson,
                    localOnly = localOnly,
                )
                listsImported += 1
            }

            for (item in taskItems) {
                if (!seenIds.add(item.id) || localStore.getRecord(uid, item.id) != null) {
                    skipped += 1
                    continue
                }
                val parsedTask = TodoJson.parseTaskValue(item.valueJson)
                val normalizedListId = parsedTask.listId?.trim()?.lowercase()
                val finalJson = if (!normalizedListId.isNullOrEmpty() && !validListIds.contains(normalizedListId)) {
                    TodoJson.updateTaskJson(
                        existingRawJson = item.valueJson,
                        listId = OptionalPatch.Set(null),
                    )
                } else {
                    item.valueJson
                }
                syncEngine.enqueueMutation(
                    uid = uid,
                    id = item.id,
                    kind = TodoRecordKind.TASK,
                    expectedVersion = 0,
                    valueJson = finalJson,
                    localOnly = localOnly,
                )
                tasksImported += 1
            }

            if (listsImported > 0 || tasksImported > 0) {
                _snapshot.value = buildSnapshot(uid)
            }
            BackupImportOutcome(
                listsImported = listsImported,
                tasksImported = tasksImported,
                skipped = skipped,
            )
        }

        if (outcome.listsImported > 0 || outcome.tasksImported > 0) {
            notifyMutated()
        }
        return outcome
    }

    fun batchUpdateOverdueDueDate(
        taskIds: List<String>,
        dueDateKey: String?,
        today: LocalDate = LocalDate.now(),
    ): Map<String, String?> {
        val uniqueIds = taskIds.filter { it.isNotBlank() }.distinct()
        if (uniqueIds.isEmpty()) return emptyMap()
        val changed = LinkedHashMap<String, String?>()
        synchronized(lock) {
            val uid = activeUid
            for (taskId in uniqueIds) {
                var capturedPrevious: String? = null
                val patched = syncEngine.enqueuePatch(
                    uid = uid,
                    id = taskId,
                    kind = TodoRecordKind.TASK,
                    localOnly = isLocalOnly,
                ) { persisted ->
                    val rawJson = persisted?.valueJson ?: return@enqueuePatch MutationDraft.Abort
                    if (persisted.deletedAt != null) return@enqueuePatch MutationDraft.Abort
                    val parsed = TodoJson.parseTaskValue(rawJson)
                    if (parsed.isCompleted) return@enqueuePatch MutationDraft.Abort
                    if (TodoDateUtils.bucketForDueDate(parsed.dueDateKey, today) != PlannedHorizon.OVERDUE) {
                        return@enqueuePatch MutationDraft.Abort
                    }
                    capturedPrevious = parsed.dueDateKey
                    val nextJson = TodoJson.updateTaskJson(
                        existingRawJson = rawJson,
                        dueDateKey = OptionalPatch.Set(dueDateKey),
                    )
                    if (!TodoJson.fitsMutationPayloadLimit(nextJson)) {
                        return@enqueuePatch MutationDraft.Abort
                    }
                    MutationDraft.Apply(nextJson)
                }
                if (patched != null) {
                    changed[taskId] = capturedPrevious
                }
            }
            if (changed.isNotEmpty()) {
                _snapshot.value = buildSnapshot(uid)
            }
        }
        if (changed.isNotEmpty()) {
            notifyMutated()
        }
        return changed
    }

    fun restoreTaskDueDates(
        previousByTaskId: Map<String, String?>,
        expectedUid: String,
    ): Int {
        if (previousByTaskId.isEmpty()) return 0
        var restored = 0
        synchronized(lock) {
            if (activeUid != expectedUid) return 0
            val uid = activeUid
            for ((taskId, prevDueDate) in previousByTaskId) {
                val patched = syncEngine.enqueuePatch(
                    uid = uid,
                    id = taskId,
                    kind = TodoRecordKind.TASK,
                    localOnly = isLocalOnly,
                ) { persisted ->
                    val rawJson = persisted?.valueJson ?: return@enqueuePatch MutationDraft.Abort
                    if (persisted.deletedAt != null) return@enqueuePatch MutationDraft.Abort
                    val nextJson = TodoJson.updateTaskJson(
                        existingRawJson = rawJson,
                        dueDateKey = OptionalPatch.Set(prevDueDate),
                    )
                    if (!TodoJson.fitsMutationPayloadLimit(nextJson)) {
                        return@enqueuePatch MutationDraft.Abort
                    }
                    MutationDraft.Apply(nextJson)
                }
                if (patched != null) {
                    restored += 1
                }
            }
            if (restored > 0) {
                _snapshot.value = buildSnapshot(uid)
            }
        }
        if (restored > 0) {
            notifyMutated()
        }
        return restored
    }

    fun getWidgetTasks(
        limit: Int = 15,
        today: LocalDate = LocalDate.now(),
        myDayDisplayMode: MyDayDisplayMode = MyDayDisplayMode.INCLUDE_OVERDUE,
    ): List<TodoTaskItem> =
        sortTasksForWidget(_snapshot.value.tasks, today, limit, myDayDisplayMode)

    private fun notifyMutated() {
        onDataChanged()
        if (!isLocalOnly) {
            onSyncRequested()
        }
    }

    private fun isValidTitle(trimmed: String): Boolean =
        trimmed.isNotEmpty() && trimmed.codePointCount(0, trimmed.length) <= MAX_TITLE_LENGTH

    private fun isValidGroupId(id: String): Boolean =
        id.trim().isNotEmpty() && id.codePointCount(0, id.length) <= MAX_GROUP_ID_LENGTH

    private fun sanitizeGroupRef(group: TodoListGroupRef): TodoListGroupRef? {
        val name = group.name.trim()
        if (!isValidGroupId(group.id) || !isValidTitle(name)) {
            return null
        }
        return TodoListGroupRef(id = group.id, name = name)
    }

    private fun deterministicMigrationId(namespace: String, sourceId: String): String =
        UUID.nameUUIDFromBytes("yunle-todo-migrate-v1:$namespace:$sourceId".toByteArray(Charsets.UTF_8))
            .toString()
            .lowercase()

    private fun buildSnapshot(uid: String): TodoUiSnapshot {
        val records = localStore.listRecords(uid)
        val lists = records
            .filter { it.kind == TodoRecordKind.LIST && it.deletedAt == null && it.valueJson != null }
            .mapNotNull { it.toListItemOrNull() }
            .sortedBy { it.value.title.lowercase() }

        val tasks = records
            .filter { it.kind == TodoRecordKind.TASK && it.deletedAt == null && it.valueJson != null }
            .mapNotNull { it.toTaskItemOrNull() }
            .sortedByDescending { it.updatedAt }

        val mutations = localStore.listMutations(uid)
        val deferredTaskErrors = buildMap {
            for (mutation in mutations) {
                if (mutation.kind == TodoRecordKind.TASK && mutation.version == 0) {
                    val err = mutation.lastError?.trim()
                    if (!err.isNullOrEmpty()) {
                        put(mutation.id, err)
                    }
                }
            }
        }
        val meta = localStore.getMeta(uid)
        val groupPreferences = loadGroupPreferencesLocked(uid)

        return TodoUiSnapshot(
            activeUid = uid,
            lists = lists,
            tasks = tasks,
            groupPreferences = groupPreferences,
            pendingMutationCount = mutations.size,
            deferredTaskErrors = deferredTaskErrors,
            lastSyncedAt = meta.lastSyncedAt,
        )
    }

    private fun loadSnapshotLists(uid: String): List<TodoListItem> =
        localStore.listRecords(uid)
            .filter { it.kind == TodoRecordKind.LIST && it.deletedAt == null && it.valueJson != null }
            .mapNotNull { it.toListItemOrNull() }

    private fun loadSnapshotTasks(uid: String): List<TodoTaskItem> =
        localStore.listRecords(uid)
            .filter { it.kind == TodoRecordKind.TASK && it.deletedAt == null && it.valueJson != null }
            .mapNotNull { it.toTaskItemOrNull() }

    private fun TodoRecord.toListItemOrNull(): TodoListItem? {
        val raw = valueJson ?: return null
        if (deletedAt != null) return null
        return runCatching {
            TodoListItem(
                id = id,
                version = version,
                value = TodoJson.parseListValue(raw),
                createdAt = createdAt,
                updatedAt = updatedAt,
            )
        }.getOrNull()
    }

    private fun TodoRecord.toTaskItemOrNull(): TodoTaskItem? {
        val raw = valueJson ?: return null
        if (deletedAt != null) return null
        return runCatching {
            TodoTaskItem(
                id = id,
                version = version,
                value = TodoJson.parseTaskValue(raw),
                lastActivityAt = lastActivityAt,
                createdAt = createdAt,
                updatedAt = updatedAt,
            )
        }.getOrNull()
    }

    companion object {
        const val MAX_TITLE_LENGTH = 512
        const val MAX_GROUP_ID_LENGTH = 128
        const val MAX_RECORD_BYTES = TodoJson.MAX_MUTATION_JSONB_BYTES

        fun exceedsRecordSizeLimit(
            title: String,
            noteText: String?,
            listId: String? = null,
            important: Boolean = false,
            dueDateKey: String? = null,
            tags: List<String> = emptyList(),
        ): Boolean {
            val payload = TodoJson.buildNewTaskJson(
                title = title.trim(),
                listId = listId,
                importance = if (important) TodoImportance.HIGH else TodoImportance.NORMAL,
                dueDateKey = dueDateKey,
                tags = tags,
                noteText = noteText,
            )
            return !TodoJson.fitsMutationPayloadLimit(payload)
        }

        fun applyChecklistChanges(
            changes: List<TodoChecklistChange>,
            base: List<TodoChecklistItem>,
        ): List<TodoChecklistItem> {
            val result = base.toMutableList()
            for (change in changes) {
                when (change) {
                    is TodoChecklistChange.Added -> {
                        val addedId = change.item.id?.takeIf { it.isNotEmpty() }
                        if (addedId != null && result.any { it.id == addedId }) {
                            continue
                        }
                        result.add(change.item)
                    }
                    is TodoChecklistChange.Renamed -> {
                        val idx = result.indexOfFirst { it.id == change.id }
                        if (idx != -1) {
                            result[idx] = result[idx].copy(displayName = change.displayName)
                        }
                    }
                    is TodoChecklistChange.SetChecked -> {
                        val idx = result.indexOfFirst { it.id == change.id }
                        if (idx != -1) {
                            result[idx] = result[idx].copy(isChecked = change.isChecked)
                        }
                    }
                    is TodoChecklistChange.Removed -> {
                        val idx = result.indexOfFirst { it.id == change.id }
                        if (idx != -1) {
                            result.removeAt(idx)
                        }
                    }
                    is TodoChecklistChange.Reordered -> {
                        val remaining = result.toMutableList()
                        val reordered = mutableListOf<TodoChecklistItem>()
                        for (id in change.orderedIds) {
                            if (id.isEmpty()) continue
                            val idx = remaining.indexOfFirst { it.id == id }
                            if (idx != -1) {
                                reordered.add(remaining.removeAt(idx))
                            }
                        }
                        reordered.addAll(remaining)
                        result.clear()
                        result.addAll(reordered)
                    }
                }
            }
            return result
        }

        fun sortTasksForWidget(
            tasks: List<TodoTaskItem>,
            today: LocalDate = LocalDate.now(),
            limit: Int = 15,
            myDayDisplayMode: MyDayDisplayMode = MyDayDisplayMode.INCLUDE_OVERDUE,
        ): List<TodoTaskItem> =
            tasks.asSequence()
                .filter { !it.value.isCompleted }
                .sortedWith(
                    compareByDescending<TodoTaskItem> { it.value.matchesMyDayMode(myDayDisplayMode, today) }
                        .thenBy { it.value.dueDateKey ?: "9999-99-99" }
                        .thenByDescending { it.value.isImportant }
                        .thenByDescending { it.updatedAt },
                )
                .take(limit)
                .toList()
    }
}
