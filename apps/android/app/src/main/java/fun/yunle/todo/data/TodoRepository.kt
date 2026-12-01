package `fun`.yunle.todo.data

import `fun`.yunle.todo.auth.ReauthRequiredException
import `fun`.yunle.todo.auth.SessionSwitchedException
import `fun`.yunle.todo.config.TodoConfig
import `fun`.yunle.todo.data.local.TodoLocalStore
import `fun`.yunle.todo.data.model.OptionalPatch
import `fun`.yunle.todo.data.model.SyncNotice
import `fun`.yunle.todo.data.model.SyncRunResult
import `fun`.yunle.todo.data.model.TodoImportance
import `fun`.yunle.todo.data.model.TodoJson
import `fun`.yunle.todo.data.model.TodoListItem
import `fun`.yunle.todo.data.model.TodoRecord
import `fun`.yunle.todo.data.model.TodoRecordKind
import `fun`.yunle.todo.data.model.TodoStatus
import `fun`.yunle.todo.data.model.TodoTaskItem
import `fun`.yunle.todo.data.sync.SubjectMismatchException
import `fun`.yunle.todo.data.sync.TodoApiException
import `fun`.yunle.todo.data.sync.TodoSyncEngine
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import java.time.LocalDate
import java.util.UUID

data class TodoUiSnapshot(
    val activeUid: String = TodoConfig.LOCAL_UID,
    val lists: List<TodoListItem> = emptyList(),
    val tasks: List<TodoTaskItem> = emptyList(),
    val pendingMutationCount: Int = 0,
    val lastSyncedAt: Long? = null,
) {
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

class TodoRepository(
    private val localStore: TodoLocalStore,
    private val syncEngine: TodoSyncEngine,
    private val onDataChanged: () -> Unit = {},
    private val onSyncRequested: () -> Unit = {},
    private val onReauthRequired: (message: String?, uid: String, sessionId: String?) -> Unit = { _, _, _ -> },
) {
    private val lock = Any()
    private val _snapshot = MutableStateFlow(TodoUiSnapshot())
    val snapshot: StateFlow<TodoUiSnapshot> = _snapshot.asStateFlow()

    private val _syncState = MutableStateFlow(SyncUiState())
    val syncState: StateFlow<SyncUiState> = _syncState.asStateFlow()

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
        onDataChanged()
    }

    fun refreshSnapshot(notifyWidgets: Boolean = false) {
        synchronized(lock) {
            _snapshot.value = buildSnapshot(activeUid)
        }
        if (notifyWidgets) {
            onDataChanged()
        }
    }

    fun clearSyncNotices() {
        _syncState.value = _syncState.value.copy(lastError = null, notices = emptyList())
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
        _syncState.value = _syncState.value.copy(isSyncing = true, lastError = null)
        return try {
            val result = syncEngine.syncPartition(uid, sessionId)
            val stillSamePartition = synchronized(lock) {
                if (activeUid == uid && activeSessionId == sessionId) {
                    _snapshot.value = buildSnapshot(uid)
                    true
                } else {
                    false
                }
            }
            if (stillSamePartition) {
                _syncState.value = SyncUiState(
                    isSyncing = false,
                    lastError = null,
                    notices = result.notices,
                )
                onDataChanged()
            } else {
                _syncState.value = _syncState.value.copy(isSyncing = false)
            }
            Result.success(result)
        } catch (e: SessionSwitchedException) {
            _syncState.value = _syncState.value.copy(isSyncing = false)
            Result.failure(e)
        } catch (e: ReauthRequiredException) {
            onReauthRequired(e.message, uid, sessionId)
            _syncState.value = _syncState.value.copy(
                isSyncing = false,
                lastError = e.message,
            )
            Result.failure(e)
        } catch (e: SubjectMismatchException) {
            onReauthRequired(e.message, uid, sessionId)
            _syncState.value = _syncState.value.copy(
                isSyncing = false,
                lastError = e.message,
            )
            Result.failure(e)
        } catch (e: TodoApiException) {
            if (e.status == 401) {
                onReauthRequired(e.message, uid, sessionId)
            }
            synchronized(lock) {
                if (activeUid == uid && activeSessionId == sessionId) {
                    _snapshot.value = buildSnapshot(uid)
                }
            }
            _syncState.value = _syncState.value.copy(
                isSyncing = false,
                lastError = e.message,
            )
            Result.failure(e)
        } catch (e: Exception) {
            synchronized(lock) {
                if (activeUid == uid && activeSessionId == sessionId) {
                    _snapshot.value = buildSnapshot(uid)
                }
            }
            _syncState.value = _syncState.value.copy(
                isSyncing = false,
                lastError = e.message ?: "同步失败，请稍后重试",
            )
            Result.failure(e)
        }
    }

    fun localGuestTaskCount(): Int = synchronized(lock) {
        val targetUid = activeUid
        if (targetUid == TodoConfig.LOCAL_UID) return 0
        loadSnapshotTasks(TodoConfig.LOCAL_UID).count { task ->
            val destId = deterministicMigrationId(targetUid, task.id)
            localStore.getRecord(targetUid, destId) == null
        }
    }

    fun migrateLocalTasksToActiveAccount(): Int {
        val migratedCount = synchronized(lock) {
            val targetUid = activeUid
            if (targetUid == TodoConfig.LOCAL_UID) return 0

            val localLists = loadSnapshotLists(TodoConfig.LOCAL_UID)
            val localTasks = loadSnapshotTasks(TodoConfig.LOCAL_UID)
            if (localLists.isEmpty() && localTasks.isEmpty()) return 0

            val listIdMap = mutableMapOf<String, String>()
            for (list in localLists) {
                val destListId = deterministicMigrationId(targetUid, list.id)
                listIdMap[list.id] = destListId
                if (localStore.getRecord(targetUid, destListId) == null) {
                    syncEngine.enqueueMutation(
                        uid = targetUid,
                        id = destListId,
                        kind = TodoRecordKind.LIST,
                        expectedVersion = 0,
                        valueJson = list.value.rawJson,
                        localOnly = false,
                        mutationIdOverride = deterministicMigrationId("$targetUid:mut", list.id),
                    )
                }
            }

            var count = 0
            for (task in localTasks) {
                val destTaskId = deterministicMigrationId(targetUid, task.id)
                if (localStore.getRecord(targetUid, destTaskId) != null) {
                    continue
                }
                val mappedListId = task.value.listId?.let { listIdMap[it] }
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
                count += 1
            }

            _snapshot.value = buildSnapshot(targetUid)
            count
        }

        if (migratedCount > 0) {
            notifyMutated()
        }
        return migratedCount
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
        noteText: String? = null,
    ): TodoTaskItem? {
        val trimmed = title.trim()
        if (!isValidTitle(trimmed)) return null

        val record = synchronized(lock) {
            val uid = activeUid
            val id = UUID.randomUUID().toString().lowercase()
            val valueJson = TodoJson.buildNewTaskJson(
                title = trimmed,
                listId = listId,
                importance = if (important) TodoImportance.HIGH else TodoImportance.NORMAL,
                dueDateKey = dueDateKey,
                noteText = noteText,
            )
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

    fun toggleTaskCompleted(taskId: String): TodoTaskItem? {
        val record = synchronized(lock) {
            val uid = activeUid
            val current = localStore.getRecord(uid, taskId.lowercase()) ?: return null
            val rawJson = current.valueJson ?: return null
            val parsed = TodoJson.parseTaskValue(rawJson)
            val nextStatus = if (parsed.isCompleted) TodoStatus.NOT_STARTED else TodoStatus.COMPLETED
            val nextJson = TodoJson.updateTaskJson(
                existingRawJson = rawJson,
                status = nextStatus,
            )
            val updated = syncEngine.enqueueMutation(
                uid = uid,
                id = current.id,
                kind = TodoRecordKind.TASK,
                expectedVersion = current.version,
                valueJson = nextJson,
                localOnly = isLocalOnly,
            )
            _snapshot.value = buildSnapshot(uid)
            updated
        }
        notifyMutated()
        return record.toTaskItemOrNull()
    }

    fun toggleTaskImportant(taskId: String): TodoTaskItem? {
        val record = synchronized(lock) {
            val uid = activeUid
            val current = localStore.getRecord(uid, taskId.lowercase()) ?: return null
            val rawJson = current.valueJson ?: return null
            val parsed = TodoJson.parseTaskValue(rawJson)
            val nextImportance = if (parsed.isImportant) TodoImportance.NORMAL else TodoImportance.HIGH
            val nextJson = TodoJson.updateTaskJson(
                existingRawJson = rawJson,
                importance = nextImportance,
            )
            val updated = syncEngine.enqueueMutation(
                uid = uid,
                id = current.id,
                kind = TodoRecordKind.TASK,
                expectedVersion = current.version,
                valueJson = nextJson,
                localOnly = isLocalOnly,
            )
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
        noteText: OptionalPatch<String?> = OptionalPatch.Unchanged,
    ): TodoTaskItem? {
        if (title != null && !isValidTitle(title.trim())) return null
        val record = synchronized(lock) {
            val uid = activeUid
            val current = localStore.getRecord(uid, taskId.lowercase()) ?: return null
            val rawJson = current.valueJson ?: return null
            val nextJson = TodoJson.updateTaskJson(
                existingRawJson = rawJson,
                title = title,
                status = completed?.let { if (it) TodoStatus.COMPLETED else TodoStatus.NOT_STARTED },
                listId = listId,
                importance = important?.let { if (it) TodoImportance.HIGH else TodoImportance.NORMAL },
                dueDateKey = dueDateKey,
                noteText = noteText,
            )
            val updated = syncEngine.enqueueMutation(
                uid = uid,
                id = current.id,
                kind = TodoRecordKind.TASK,
                expectedVersion = current.version,
                valueJson = nextJson,
                localOnly = isLocalOnly,
            )
            _snapshot.value = buildSnapshot(uid)
            updated
        }
        notifyMutated()
        return record.toTaskItemOrNull()
    }

    fun deleteTask(taskId: String) {
        synchronized(lock) {
            val uid = activeUid
            val current = localStore.getRecord(uid, taskId.lowercase()) ?: return
            syncEngine.enqueueMutation(
                uid = uid,
                id = current.id,
                kind = TodoRecordKind.TASK,
                expectedVersion = current.version,
                valueJson = null,
                localOnly = isLocalOnly,
            )
            _snapshot.value = buildSnapshot(uid)
        }
        notifyMutated()
    }

    fun createList(title: String): TodoListItem? {
        val trimmed = title.trim()
        if (!isValidTitle(trimmed)) return null
        val record = synchronized(lock) {
            val uid = activeUid
            val id = UUID.randomUUID().toString().lowercase()
            val valueJson = TodoJson.buildListJson(trimmed)
            val created = syncEngine.enqueueMutation(
                uid = uid,
                id = id,
                kind = TodoRecordKind.LIST,
                expectedVersion = 0,
                valueJson = valueJson,
                localOnly = isLocalOnly,
            )
            _snapshot.value = buildSnapshot(uid)
            created
        }
        notifyMutated()
        return record.toListItemOrNull()
    }

    fun renameList(listId: String, title: String): TodoListItem? {
        val trimmed = title.trim()
        if (!isValidTitle(trimmed)) return null
        val record = synchronized(lock) {
            val uid = activeUid
            val current = localStore.getRecord(uid, listId.lowercase()) ?: return null
            val rawJson = current.valueJson ?: return null
            val nextJson = TodoJson.buildListJson(trimmed, rawJson)
            val updated = syncEngine.enqueueMutation(
                uid = uid,
                id = current.id,
                kind = TodoRecordKind.LIST,
                expectedVersion = current.version,
                valueJson = nextJson,
                localOnly = isLocalOnly,
            )
            _snapshot.value = buildSnapshot(uid)
            updated
        }
        notifyMutated()
        return record.toListItemOrNull()
    }

    fun deleteList(listId: String) {
        synchronized(lock) {
            val uid = activeUid
            val normalizedListId = listId.lowercase()
            val currentList = localStore.getRecord(uid, normalizedListId) ?: return

            val tasks = loadSnapshotTasks(uid)
            for (task in tasks) {
                if (task.value.listId == normalizedListId) {
                    val nextJson = TodoJson.updateTaskJson(
                        existingRawJson = task.value.rawJson,
                        listId = OptionalPatch.Set(null),
                    )
                    syncEngine.enqueueMutation(
                        uid = uid,
                        id = task.id,
                        kind = TodoRecordKind.TASK,
                        expectedVersion = task.version,
                        valueJson = nextJson,
                        localOnly = isLocalOnly,
                    )
                }
            }

            syncEngine.enqueueMutation(
                uid = uid,
                id = currentList.id,
                kind = TodoRecordKind.LIST,
                expectedVersion = currentList.version,
                valueJson = null,
                localOnly = isLocalOnly,
            )
            _snapshot.value = buildSnapshot(uid)
        }
        notifyMutated()
    }

    fun exportBackupJson(): String = synchronized(lock) {
        localStore.exportLocalSnapshotJson(activeUid)
    }

    fun getWidgetTasks(limit: Int = 15, today: LocalDate = LocalDate.now()): List<TodoTaskItem> {
        val tasks = _snapshot.value.tasks.filter { !it.value.isCompleted }
        return tasks.sortedWith(
            compareByDescending<TodoTaskItem> { TodoDateUtils.isDueTodayOrOverdue(it.value.dueDateKey, today) }
                .thenBy { it.value.dueDateKey ?: "9999-99-99" }
                .thenByDescending { it.value.isImportant }
                .thenByDescending { it.updatedAt },
        ).take(limit)
    }

    private fun notifyMutated() {
        onDataChanged()
        if (!isLocalOnly) {
            onSyncRequested()
        }
    }

    private fun isValidTitle(trimmed: String): Boolean =
        trimmed.isNotEmpty() && trimmed.codePointCount(0, trimmed.length) <= MAX_TITLE_LENGTH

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
        val meta = localStore.getMeta(uid)

        return TodoUiSnapshot(
            activeUid = uid,
            lists = lists,
            tasks = tasks,
            pendingMutationCount = mutations.size,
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
                updatedAt = updatedAt,
            )
        }.getOrNull()
    }

    companion object {
        const val MAX_TITLE_LENGTH = 512
    }
}
