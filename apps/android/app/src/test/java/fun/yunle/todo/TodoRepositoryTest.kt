package `fun`.yunle.todo

import `fun`.yunle.todo.auth.SessionSwitchedException
import `fun`.yunle.todo.data.BackupImportException
import `fun`.yunle.todo.data.BackupImportOutcome
import `fun`.yunle.todo.data.TodoDateUtils
import `fun`.yunle.todo.data.TodoRepository
import `fun`.yunle.todo.data.local.SqliteTodoLocalStore
import `fun`.yunle.todo.data.model.ListGroupPreferences
import `fun`.yunle.todo.data.model.ListSidebar
import `fun`.yunle.todo.data.model.SidebarDrop
import `fun`.yunle.todo.data.model.SidebarItem
import `fun`.yunle.todo.data.model.SidebarTarget
import `fun`.yunle.todo.data.model.MutationSuccessResponse
import `fun`.yunle.todo.data.model.OptionalPatch
import `fun`.yunle.todo.data.model.QueuedMutation
import `fun`.yunle.todo.data.model.SyncPageResponse
import `fun`.yunle.todo.data.model.TodoChecklistChange
import `fun`.yunle.todo.data.model.TodoDateTime
import `fun`.yunle.todo.data.model.TodoJson
import `fun`.yunle.todo.data.model.TodoListGroupRef
import `fun`.yunle.todo.data.model.TodoRecord
import `fun`.yunle.todo.data.model.TodoRecordKind
import `fun`.yunle.todo.data.model.TodoRecurrenceEngine
import `fun`.yunle.todo.data.model.TodoRecurrencePreset
import `fun`.yunle.todo.data.model.TodoReminderEntry
import `fun`.yunle.todo.data.model.TodoStatus
import `fun`.yunle.todo.data.sync.TodoApiClient
import `fun`.yunle.todo.data.sync.TodoSyncEngine
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class TodoRepositoryTest {
    @Test
    fun sidebarUpgradeAndLateResponse() {
        val old = ListGroupPreferences(setOf("g"), listOf("g"))
        assertNotNull(old.sidebarBody())
        val remote = org.json.JSONObject("""{"revision":2,"order":{"root":["list:b","group:g"],"group:g":["list:a"]}}""")
        val synced = old.accept(remote, old)
        assertNull(synced.sidebarBody())
        assertEquals(old.collapsedGroupIds, synced.collapsedGroupIds)
        assertEquals(listOf("a"), synced.listOrderByGroup["g"])
        val moved = synced.markMoved(listOf("list:b"))
        assertEquals(moved, ListGroupPreferences.fromJson(moved.toJson()).accept(remote, synced))
    }


    private fun createRepository(
        onCompleted: () -> Unit = {},
        onChanged: () -> Unit = {},
    ): TodoRepository {
        val store = SqliteTodoLocalStore(RuntimeEnvironment.getApplication())
        val noopApi = object : TodoApiClient {
            override suspend fun sync(cursor: String, limit: Int, expectedUid: String?, expectedSessionId: String?) =
                SyncPageResponse(emptyList(), cursor, false)

            override suspend fun applyMutation(mutation: QueuedMutation, expectedUid: String?, expectedSessionId: String?) =
                error("not used in local-only mode")
        }
        return TodoRepository(
            localStore = store,
            syncEngine = TodoSyncEngine(store, noopApi),
            onDataChanged = onChanged,
            onTaskCompleted = onCompleted,
        )
    }

    @Test
    fun stepChimeRequiresSuccessfulCheckAndEnabledSound() {
        var plays = 0
        val sound = CompletionSound(RuntimeEnvironment.getApplication()) { plays++ }
        val repo = createRepository(onCompleted = sound::onCompleted)
        val id = repo.createTask(title = "提示音")!!.id
        val step = repo.addChecklistItem(id, "步骤")!!.value.checklistItems.single()
        repo.toggleChecklistItem(id, 1)
        assertEquals(0, plays)
        repo.toggleChecklistItem(id, 0)
        assertEquals(1, plays)
        repo.toggleChecklistItem(id, 0)
        sound.enabled = false
        repo.toggleChecklistItem(id, 0)
        sound.enabled = true
        assertEquals(1, plays)
        repo.toggleChecklistItem(id, 0)
        val check = `fun`.yunle.todo.data.model.TodoChecklistChange.SetChecked(step.id!!, true)
        repeat(2) { repo.updateTask(id, checklistChanges = listOf(check)) }
        assertEquals(2, plays)
        repo.toggleChecklistItem(id, 0)
        repo.updateTask(id, checklistItems = OptionalPatch.Set(listOf(step.copy(isChecked = true))))
        assertEquals(3, plays)
    }

    @Test
    fun chimeOnlyAfterLocalCompletion() {
        val context: android.app.Application = RuntimeEnvironment.getApplication()
        var plays = 0
        val sound = CompletionSound(context) { plays++ }
        assertTrue(sound.enabled)
        val repo = createRepository(onCompleted = sound::onCompleted)
        val id = repo.createTask(title = "提示音")!!.id
        repo.toggleTaskCompleted(id)
        assertEquals(1, plays)
        repo.setTaskStatus(id, TodoStatus.COMPLETED)
        repo.toggleTaskCompleted(id)
        repo.undoTaskCompletion(id, TodoStatus.COMPLETED)
        repo.toggleTaskCompleted("missing")
        assertFalse(repo.completeTaskFromWidget(id, "wrong-account"))
        assertEquals(1, plays)

        repo.setTaskStatus(id, TodoStatus.NOT_STARTED)
        assertTrue(repo.completeTaskFromWidget(id, repo.activeUid))
        assertFalse(repo.completeTaskFromWidget(id, repo.activeUid))
        assertEquals(2, plays)
        sound.enabled = false
        assertFalse(CompletionSound(context).enabled)
        repo.updateTask(id, completed = false)
        repo.updateTask(id, completed = true)
        sound.enabled = true
        repo.setActiveSession("other", "session")
        val remote = TodoRecord(
            id = "remote", kind = TodoRecordKind.TASK, version = 1,
            valueJson = """{"title":"同步完成","status":"completed"}""",
            updatedAt = "2026-12-01T12:00:00Z",
        )
        assertTrue(repo.applyAuthoritativeServerRecord("other", remote))
        repo.setActiveSession("local", null)
        assertEquals(2, plays)
    }

    @Test
    fun createToggleUpdateAndDeleteTaskUpdatesSnapshotAndNotifiesWidgets() {
        var changeCount = 0
        val repo = createRepository { changeCount += 1 }
        val todayKey = TodoDateUtils.todayKey()

        val created = repo.createTask(
            title = "买牛奶",
            important = true,
            dueDateKey = todayKey,
            noteText = "全脂两盒",
        )
        assertNotNull(created)
        assertEquals(1, changeCount)
        assertEquals(1, repo.snapshot.value.tasks.size)
        assertTrue(created!!.value.isImportant)
        assertEquals(todayKey, created.value.dueDateKey)

        val completed = repo.toggleTaskCompleted(created.id)
        assertNotNull(completed)
        assertTrue(completed!!.value.isCompleted)
        assertNotNull(completed.value.completedDateTime)

        val uncompleted = repo.toggleTaskCompleted(created.id)
        assertFalse(uncompleted!!.value.isCompleted)
        assertNull(uncompleted.value.completedDateTime)

        val updated = repo.updateTask(
            taskId = created.id,
            title = "买燕麦奶",
            dueDateKey = OptionalPatch.Set(null),
            noteText = OptionalPatch.Set(""),
        )
        assertEquals("买燕麦奶", updated?.value?.title)
        assertNull(updated?.value?.dueDateKey)
        assertNull(updated?.value?.body)

        repo.deleteTask(created.id)
        assertTrue(repo.snapshot.value.tasks.isEmpty())
    }

    @Test
    fun deletingListDetachesTasksWithoutDeletingThem() {
        val repo = createRepository()
        val list = repo.createList("工作")!!
        val task = repo.createTask(title = "写周报", listId = list.id)!!

        assertEquals(list.id, repo.getTask(task.id)?.value?.listId)

        repo.deleteList(list.id)
        assertTrue(repo.snapshot.value.lists.isEmpty())
        val remaining = repo.getTask(task.id)
        assertNotNull(remaining)
        assertNull(remaining!!.value.listId)
    }

    @Test
    fun deletingListWithDeleteTasksRemovesMemberTasksAndKeepsOtherTasks() {
        val repo = createRepository()
        val list = repo.createList("临时清单")!!
        val memberA = repo.createTask(title = "成员A", listId = list.id)!!
        val memberB = repo.createTask(title = "成员B", listId = list.id)!!
        val other = repo.createTask(title = "保留任务")!!

        assertFalse(repo.deleteList(list.id, deleteTasks = true, expectedUid = "other-uid"))
        assertNotNull(repo.snapshot.value.lists.firstOrNull { it.id == list.id })
        assertNotNull(repo.getTask(memberA.id))
        assertNotNull(repo.getTask(memberB.id))

        assertTrue(repo.deleteList(list.id, deleteTasks = true))
        assertTrue(repo.snapshot.value.lists.isEmpty())
        assertNull(repo.getTask(memberA.id))
        assertNull(repo.getTask(memberB.id))
        assertNotNull(repo.getTask(other.id))
    }

    @Test
    fun batchTaskOperationsUpdateOnlyEligibleTasks() {
        val repo = createRepository()
        val today = java.time.LocalDate.of(2026, 12, 24)
        val listA = repo.createList("A")!!
        val listB = repo.createList("B")!!
        val t1 = repo.createTask(title = "一", listId = listA.id)!!
        val t2 = repo.createTask(title = "二", listId = null)!!
        val t3 = repo.createTask(title = "三", listId = listB.id)!!

        assertEquals(0, repo.batchMoveTasksToList(listOf(t1.id), "99999999-9999-4999-8999-999999999999"))
        assertEquals(2, repo.batchMoveTasksToList(listOf(t1.id, t2.id, t3.id), listB.id))
        assertEquals(listB.id, repo.getTask(t1.id)?.value?.listId)
        assertEquals(listB.id, repo.getTask(t2.id)?.value?.listId)

        assertEquals(2, repo.batchSetTasksImportant(listOf(t1.id, t2.id), true))
        assertTrue(repo.getTask(t1.id)!!.value.isImportant)
        assertTrue(repo.getTask(t2.id)!!.value.isImportant)
        assertEquals(2, repo.batchSetTasksImportant(listOf(t1.id, t2.id), false))

        assertEquals(2, repo.batchSetTasksMyDay(listOf(t1.id, t2.id), true, today))
        assertTrue(repo.getTask(t1.id)!!.value.isInMyDay(today))
        assertEquals(2, repo.batchSetTasksMyDay(listOf(t1.id, t2.id), false, today))

        assertEquals(2, repo.batchSetTasksCompleted(listOf(t1.id, t2.id), true, today))
        assertTrue(repo.getTask(t1.id)!!.value.isCompleted)
        assertEquals(1, repo.batchSetTasksCompleted(listOf(t1.id), false, today))
        assertTrue(!repo.getTask(t1.id)!!.value.isCompleted)

        assertEquals(2, repo.batchDeleteTasks(listOf(t1.id, t3.id)))
        assertNull(repo.getTask(t1.id))
        assertNotNull(repo.getTask(t2.id))
        assertNull(repo.getTask(t3.id))
    }

    @Test
    fun widgetTasksPrioritizeTodayAndOverdueBeforeFutureAndImportant() {
        val repo = createRepository()
        val todayKey = TodoDateUtils.todayKey()
        val tomorrowKey = TodoDateUtils.tomorrowKey()

        val normalTomorrow = repo.createTask(title = "明天普通", dueDateKey = tomorrowKey)!!
        val importantNoDate = repo.createTask(title = "无日期重要", important = true)!!
        val todayTask = repo.createTask(title = "今天待办", dueDateKey = todayKey)!!
        val doneToday = repo.createTask(title = "已完成今日", dueDateKey = todayKey)!!
        repo.toggleTaskCompleted(doneToday.id)

        val widgetTasks = repo.getWidgetTasks(limit = 10)
        assertEquals(
            listOf(todayTask.id, normalTomorrow.id, importantNoDate.id),
            widgetTasks.map { it.id },
        )
    }

    @Test
    fun rejectsTitlesExceedingMaxLength() {
        val repo = createRepository()
        val tooLong = "a".repeat(TodoRepository.MAX_TITLE_LENGTH + 1)
        assertNull(repo.createTask(tooLong))
        assertNull(repo.createList(tooLong))
        assertTrue(repo.snapshot.value.tasks.isEmpty())
    }

    @Test
    fun rejectsTasksExceedingMaxRecordBytes() {
        val repo = createRepository()
        val hugeNote = "x".repeat(TodoRepository.MAX_RECORD_BYTES + 100)
        assertTrue(TodoRepository.exceedsRecordSizeLimit("正常标题", hugeNote))
        assertNull(repo.createTask(title = "正常标题", noteText = hugeNote))
        assertTrue(repo.snapshot.value.tasks.isEmpty())
    }

    @Test
    fun checklistCrudAndSetTaskStatusRestorePreviousStatusForUndo() {
        val repo = createRepository()
        val task = repo.createTask(title = "准备发布")!!

        val added1 = repo.addChecklistItem(task.id, "跑单元测试")!!
        assertEquals(1, added1.value.checklistTotal)
        val added2 = repo.addChecklistItem(task.id, "真机冒烟测试")!!
        assertEquals(2, added2.value.checklistTotal)
        assertEquals(0, added2.value.checklistDone)
        assertEquals(listOf("跑单元测试", "真机冒烟测试"), added2.value.checklistItems.map { it.displayName })

        val toggled = repo.toggleChecklistItem(task.id, 0)!!
        assertEquals(1, toggled.value.checklistDone)
        assertTrue(toggled.value.checklistItems[0].isChecked)

        val removed = repo.removeChecklistItem(task.id, 0)!!
        assertEquals(1, removed.value.checklistTotal)
        assertEquals(listOf("真机冒烟测试"), removed.value.checklistItems.map { it.displayName })

        repo.setTaskStatus(task.id, TodoStatus.IN_PROGRESS)
        assertEquals(TodoStatus.IN_PROGRESS, repo.getTask(task.id)?.value?.status)

        repo.toggleTaskCompleted(task.id)
        assertTrue(repo.getTask(task.id)!!.value.isCompleted)

        repo.setTaskStatus(task.id, TodoStatus.IN_PROGRESS)
        assertEquals(TodoStatus.IN_PROGRESS, repo.getTask(task.id)?.value?.status)
    }

    @Test
    fun listGroupsTrackRemoveGroupFlagsOnQueuedMutations() {
        val store = SqliteTodoLocalStore(RuntimeEnvironment.getApplication())
        val noopApi = object : TodoApiClient {
            override suspend fun sync(cursor: String, limit: Int, expectedUid: String?, expectedSessionId: String?) =
                SyncPageResponse(emptyList(), cursor, false)

            override suspend fun applyMutation(mutation: QueuedMutation, expectedUid: String?, expectedSessionId: String?) =
                error("not flushed in this test")
        }
        val repo = TodoRepository(localStore = store, syncEngine = TodoSyncEngine(store, noopApi))
        repo.setActiveUid("user-sync")

        val listA = repo.createList("研发")!!
        val listB = repo.createList("设计")!!
        val group = TodoListGroupRef(id = "grp-work", name = "工作")

        repo.setListGroup(listA.id, group)
        repo.setListGroup(listB.id, group)
        assertEquals("grp-work", repo.snapshot.value.lists.first { it.id == listA.id }.value.groupId)

        val renamedCount = repo.renameListGroup("grp-work", "事业部")
        assertEquals(2, renamedCount)
        assertTrue(repo.snapshot.value.lists.all { it.value.groupName == "事业部" })

        val afterRenameMutations = store.listMutations("user-sync")
        assertFalse(afterRenameMutations.any { it.removeGroup })

        repo.setListGroup(listA.id, null)
        assertNull(repo.snapshot.value.lists.first { it.id == listA.id }.value.groupId)
        val afterUnassign = store.listMutations("user-sync")
        assertEquals(1, afterUnassign.count { it.id == listA.id && it.removeGroup })

        val ungroupedCount = repo.ungroupLists("grp-work")
        assertEquals(1, ungroupedCount)
        assertTrue(repo.snapshot.value.lists.all { it.value.groupId == null })
        val allMutations = store.listMutations("user-sync")
        assertEquals(1, allMutations.count { it.id == listB.id && it.removeGroup })
    }

    @Test
    fun updateListAppliesGroupOnlyPatchWithoutOverwritingConcurrentRename() {
        val repo = createRepository()
        val list = repo.createList("初始清单")!!

        // Simulate another device renaming the list while ManageListDialog is open.
        repo.renameList(list.id, "远程改名")

        // User only changed group in ManageListDialog -> title=null preserves "远程改名".
        val updated = repo.updateList(
            listId = list.id,
            title = null,
            group = OptionalPatch.Set(TodoListGroupRef(id = "g1", name = "研发")),
        )!!
        assertEquals("远程改名", updated.value.title)
        assertEquals("g1", updated.value.groupId)
        assertEquals("研发", updated.value.groupName)

        // Exact group ID with whitespace and 128 Unicode code points work consistently.
        val spacedId = " grp-exact "
        val emojiId = "\uD83D\uDE80".repeat(128)
        val list2 = repo.createList("清单二", TodoListGroupRef(id = spacedId, name = "旧组"))!!
        assertEquals(1, repo.renameListGroup(spacedId, "新组"))
        assertEquals(spacedId, repo.snapshot.value.lists.first { it.id == list2.id }.value.groupId)
        assertEquals("新组", repo.snapshot.value.lists.first { it.id == list2.id }.value.groupName)
        assertEquals(1, repo.ungroupLists(spacedId))

        val list3 = repo.createList("清单三", TodoListGroupRef(id = emojiId, name = "表情组"))!!
        assertEquals(1, repo.renameListGroup(emojiId, "表情组2"))
        assertEquals(emojiId, repo.snapshot.value.lists.first { it.id == list3.id }.value.groupId)
    }

    @Test
    fun toggleAndNoteUpdatesHonorPgJsonbMutationLimitAndTaskDetailDraftReconcilePreservesDirtyFields() {
        val repo = createRepository()
        val note61k = "n".repeat(61_000)
        val validLargeTask = repo.createTask(title = "大备注任务", noteText = note61k)!!
        assertNotNull(repo.toggleTaskCompleted(validLargeTask.id))
        assertNotNull(repo.toggleTaskImportant(validLargeTask.id))

        val borderNote = "b".repeat(65_420)
        val borderTask = repo.createTask(title = "极限任务", noteText = borderNote)!!
        // Toggling completed/important would add completedDateTime/importance pushing pg jsonb::text > 65,536 -> rejected.
        assertNull(repo.toggleTaskCompleted(borderTask.id))

        val draft = `fun`.yunle.todo.ui.TaskDetailDraft.fromTask(validLargeTask).copy(
            noteText = "未保存的备注草稿",
            noteDirty = true,
            newStepText = "未提交的步骤输入",
        )
        val ackedTask = validLargeTask.copy(
            version = validLargeTask.version + 1,
            value = validLargeTask.value.copy(
                importance = `fun`.yunle.todo.data.model.TodoImportance.HIGH,
            ),
        )
        val reconciled = draft.reconcile(ackedTask)
        assertEquals("未保存的备注草稿", reconciled.noteText)
        assertEquals("未提交的步骤输入", reconciled.newStepText)
        assertTrue(reconciled.important)

        // When checklist delta is applied immediately (auto-save), reconcile picks up remote updates cleanly
        val step1 = `fun`.yunle.todo.data.model.TodoChecklistItem(id = "s-1", displayName = "步骤一", isChecked = false)
        val taskWithStep = validLargeTask.copy(
            value = validLargeTask.value.copy(checklistItems = listOf(step1)),
        )
        val cleanDraft = `fun`.yunle.todo.ui.TaskDetailDraft.fromTask(taskWithStep)
        val updatedRemote = taskWithStep.copy(
            version = taskWithStep.version + 1,
            value = taskWithStep.value.copy(
                title = "远端新标题",
                checklistItems = listOf(step1.copy(isChecked = true)),
            ),
        )
        val cleanReconciled = cleanDraft.reconcile(updatedRemote)
        assertEquals("远端新标题", cleanReconciled.title)
        assertTrue(cleanReconciled.checklistItems.first().isChecked)
        assertFalse(cleanReconciled.checklistDirty)
    }

    @Test
    fun recurringCompletionSpawnsNextOccurrenceAndUndoDeletesIt() {
        val repo = createRepository()
        val today = java.time.LocalDate.of(2026, 12, 4)
        val todayKey = TodoDateUtils.todayKey(today)
        val rec = TodoRecurrenceEngine.buildRecurrence(TodoRecurrencePreset.DAILY, todayKey, today)!!
        val reminder = TodoDateTime(dateTime = "${todayKey}T09:00:00", timeZone = "Asia/Shanghai")

        val task = repo.createTask(
            title = "每日喝水",
            dueDateKey = todayKey,
            reminderDateTime = reminder,
            isReminderOn = true,
            recurrence = rec,
            myDayDate = todayKey,
        )!!
        assertTrue(task.value.isInMyDay(today))
        assertTrue(task.value.isTodayOrMyDay(today))

        val res = repo.toggleTaskCompletedWithResult(task.id, today = today)!!
        assertTrue(res.updatedParent.value.isCompleted)
        val child = res.spawnedSuccessor
        assertNotNull(child)
        assertEquals("2026-12-05", child!!.value.dueDateKey)
        assertTrue(child.value.isReminderOn)
        assertEquals("2026-12-05T09:00:00", child.value.reminderDateTime?.dateTime)
        assertNull(child.value.myDayDate)

        repo.undoTaskCompletion(task.id, res.previousStatus, child.id, expectedUid = "other-uid")
        assertTrue(repo.getTask(task.id)!!.value.isCompleted)
        assertNotNull(repo.getTask(child.id))

        repo.undoTaskCompletion(task.id, res.previousStatus, child.id, expectedUid = repo.snapshot.value.activeUid)
        assertFalse(repo.getTask(task.id)!!.value.isCompleted)
        assertNull(repo.getTask(child.id))

        // If another device/user already completed the spawned successor, undoing parent keeps it intact.
        val res2 = repo.toggleTaskCompletedWithResult(task.id, today = today)!!
        val child2 = res2.spawnedSuccessor!!
        repo.completeTaskFromWidget(child2.id, expectedUid = repo.snapshot.value.activeUid)
        repo.undoTaskCompletion(task.id, res2.previousStatus, child2.id, expectedUid = repo.snapshot.value.activeUid)
        assertFalse(repo.getTask(task.id)!!.value.isCompleted)
        assertNotNull(repo.getTask(child2.id))
        assertTrue(repo.getTask(child2.id)!!.value.isCompleted)

        // If parent moved to waitingOnOthers after completion, stale undo must NOT clobber it.
        val task3 = repo.createTask(
            title = "每日检查状态",
            dueDateKey = todayKey,
            recurrence = rec,
        )!!
        val res3 = repo.toggleTaskCompletedWithResult(task3.id, today = today)!!
        val child3 = res3.spawnedSuccessor!!
        repo.setTaskStatus(task3.id, TodoStatus.WAITING_ON_OTHERS)
        assertFalse(
            repo.undoTaskCompletion(
                task3.id,
                res3.previousStatus,
                child3.id,
                expectedUid = repo.snapshot.value.activeUid,
                expectedCurrentVersion = res3.updatedParent.version,
                expectedCurrentUpdatedAt = res3.updatedParent.updatedAt,
                expectedChildVersion = child3.version,
                expectedChildUpdatedAt = child3.updatedAt,
            ),
        )
        assertEquals(TodoStatus.WAITING_ON_OTHERS, repo.getTask(task3.id)!!.value.status)
        assertNotNull(repo.getTask(child3.id))

        // If spawned child has moved to IN_PROGRESS, undoing parent keeps the child intact.
        val task4 = repo.createTask(
            title = "每日子任务保护",
            dueDateKey = todayKey,
            recurrence = rec,
        )!!
        val res4 = repo.toggleTaskCompletedWithResult(task4.id, today = today)!!
        val child4 = res4.spawnedSuccessor!!
        repo.setTaskStatus(child4.id, TodoStatus.IN_PROGRESS)
        assertTrue(
            repo.undoTaskCompletion(
                task4.id,
                res4.previousStatus,
                child4.id,
                expectedUid = repo.snapshot.value.activeUid,
                expectedCurrentVersion = res4.updatedParent.version,
                expectedCurrentUpdatedAt = res4.updatedParent.updatedAt,
                expectedChildVersion = child4.version,
                expectedChildUpdatedAt = child4.updatedAt,
            ),
        )
        assertEquals(TodoStatus.NOT_STARTED, repo.getTask(task4.id)!!.value.status)
        assertEquals(TodoStatus.IN_PROGRESS, repo.getTask(child4.id)!!.value.status)
    }

    @Test
    fun widgetCompletionVerifiesExpectedUidAndCompletesExplicitly() {
        val repo = createRepository()
        val task = repo.createTask(title = "小组件任务")!!
        assertFalse(repo.completeTaskFromWidget(task.id, expectedUid = "other-uid"))
        assertFalse(repo.getTask(task.id)!!.value.isCompleted)

        assertTrue(repo.completeTaskFromWidget(task.id, expectedUid = repo.snapshot.value.activeUid))
        assertTrue(repo.getTask(task.id)!!.value.isCompleted)
        // Explicit completion is idempotent, does not toggle back to incomplete.
        assertFalse(repo.completeTaskFromWidget(task.id, expectedUid = repo.snapshot.value.activeUid))
        assertTrue(repo.getTask(task.id)!!.value.isCompleted)

        // Widget reopen verifies expectedUid and refuses to overwrite waitingOnOthers.
        assertFalse(repo.reopenTaskFromWidget(task.id, expectedUid = "other-uid"))
        assertTrue(repo.getTask(task.id)!!.value.isCompleted)
        assertTrue(repo.reopenTaskFromWidget(task.id, expectedUid = repo.snapshot.value.activeUid))
        assertEquals(TodoStatus.NOT_STARTED, repo.getTask(task.id)!!.value.status)
        repo.setTaskStatus(task.id, TodoStatus.WAITING_ON_OTHERS)
        assertFalse(repo.reopenTaskFromWidget(task.id, expectedUid = repo.snapshot.value.activeUid))
        assertEquals(TodoStatus.WAITING_ON_OTHERS, repo.getTask(task.id)!!.value.status)
    }

    @Test
    fun importBackupJsonRestoresListsAndTasksDeduplicatesAndRejectsMalformed() {
        val repo = createRepository()
        val workList = repo.createList("工作清单")!!
        val task = repo.createTask(title = "核对备份", listId = workList.id, important = true)!!
        val backupJson = repo.exportBackupJson()
        assertTrue(backupJson.isNotBlank())

        // Switch to a fresh cloud partition and restore the backup.
        repo.setActiveSession(uid = "uid-backup-restore", sessionId = "sess-restore")
        assertTrue(repo.snapshot.value.lists.isEmpty())
        assertTrue(repo.snapshot.value.tasks.isEmpty())

        val firstImport = repo.importBackupJson(
            backupJson,
            expectedUid = "uid-backup-restore",
            expectedSessionId = "sess-restore",
        )
        assertEquals(BackupImportOutcome(listsImported = 1, tasksImported = 1, skipped = 0), firstImport)
        assertEquals("工作清单", repo.snapshot.value.lists.firstOrNull()?.value?.title)
        assertEquals(workList.id, repo.getTask(task.id)?.value?.listId)

        // Repeating the import skips already-present records.
        val secondImport = repo.importBackupJson(backupJson)
        assertEquals(BackupImportOutcome(listsImported = 0, tasksImported = 0, skipped = 2), secondImport)

        // Malformed records reject atomically before writing anything.
        val malformedJson = """{"format":"yunlefun/todo-backup","records":[{"id":"t-ok","kind":"task","value":{"title":"有效任务"}},{"id":"t-bad","kind":"task","value":{"title":"坏任务","body":{"content":123}}}]}"""
        val rejected = runCatching { repo.importBackupJson(malformedJson) }.exceptionOrNull()
        assertTrue(rejected is BackupImportException)
        assertNull(repo.getTask("t-ok"))

        // Tasks referencing a missing listId fall back to Inbox, and session switch throws SessionSwitchedException.
        val danglingListJson = """{"format":"yunlefun/todo-backup","records":[{"id":"t-orphan","kind":"task","value":{"title":"孤儿清单任务","listId":"missing-list-id"}}]}"""
        val orphanOutcome = repo.importBackupJson(danglingListJson)
        assertEquals(BackupImportOutcome(listsImported = 0, tasksImported = 1, skipped = 0), orphanOutcome)
        assertNull(repo.getTask("t-orphan")?.value?.listId)

        val switched = runCatching {
            repo.importBackupJson(backupJson, expectedUid = "other-uid", expectedSessionId = "sess-restore")
        }.exceptionOrNull()
        assertTrue(switched is SessionSwitchedException)
    }

    @Test
    fun reorderTasksPersistsSortOrderAndUsesMidpoint() {
        val repo = createRepository()
        val t1 = repo.createTask(title = "第一条")!!
        val t2 = repo.createTask(title = "第二条")!!
        val t3 = repo.createTask(title = "第三条")!!

        // Initial reorder moves index 2 to index 0 -> assigns 1024, 2048, 3072
        assertTrue(repo.reorderTasks(listOf(t1, t2, t3), fromIndex = 2, toIndex = 0))
        val afterFirst = listOf(t3, t1, t2).map { repo.getTask(it.id)!! }
        assertEquals(listOf(1024.0, 2048.0, 3072.0), afterFirst.map { it.value.sortOrder })

        // Subsequent move into the middle only updates moved item (midpoint 2560)
        val versionsBefore = afterFirst.map { it.version }
        assertTrue(repo.reorderTasks(afterFirst, fromIndex = 0, toIndex = 1))
        assertEquals(2560.0, repo.getTask(t3.id)!!.value.sortOrder!!, 0.001)
        assertEquals(versionsBefore[1], repo.getTask(t1.id)!!.version)
        assertEquals(versionsBefore[2], repo.getTask(t2.id)!!.version)
        assertTrue(repo.getTask(t3.id)!!.version > versionsBefore[0])
    }

    @Test
    fun createTaskTagsRecurringInheritanceAndBackupTagValidation() {
        val repo = createRepository()
        val today = java.time.LocalDate.of(2026, 12, 10)
        val created = repo.createTask(
            title = "带标签周报",
            dueDateKey = "2026-12-10",
            recurrence = TodoRecurrenceEngine.buildRecurrence(
                preset = TodoRecurrencePreset.WEEKLY,
                baseDateKey = "2026-12-10",
                today = today,
            ),
            tags = listOf("工作", "P0"),
        )!!
        assertEquals(listOf("工作", "P0"), created.value.tags)

        val completion = repo.toggleTaskCompletedWithResult(created.id, today = today)!!
        val next = completion.spawnedSuccessor!!
        assertEquals(listOf("工作", "P0"), next.value.tags)

        // Legacy backup using "categories" imports cleanly and stores pure "tags".
        val legacyBackup = """{"format":"yunlefun/todo-backup","records":[{"id":"t-tag-legacy","kind":"task","value":{"title":"旧备份标签","categories":["历史","工作"]}}]}"""
        val outcome = repo.importBackupJson(legacyBackup)
        assertEquals(1, outcome.tasksImported)
        val importedLegacy = repo.getTask("t-tag-legacy")!!
        assertEquals(listOf("历史", "工作"), importedLegacy.value.tags)
        assertTrue(!importedLegacy.value.rawJson.contains("\"categories\""))

        // Malformed tags in backup (non-string element, NUL byte, unpaired surrogate) reject atomically.
        val badNonString = """{"format":"yunlefun/todo-backup","records":[{"id":"t-tag-bad","kind":"task","value":{"title":"坏标签","tags":[123]}}]}"""
        assertTrue(runCatching { repo.importBackupJson(badNonString) }.exceptionOrNull() is BackupImportException)
        assertNull(repo.getTask("t-tag-bad"))

        val badNul = """{"format":"yunlefun/todo-backup","records":[{"id":"t-tag-nul","kind":"task","value":{"title":"空字符","tags":["bad\u0000tag"]}}]}"""
        assertTrue(runCatching { repo.importBackupJson(badNul) }.exceptionOrNull() is BackupImportException)
        assertNull(repo.getTask("t-tag-nul"))

        val badSurrogate = """{"format":"yunlefun/todo-backup","records":[{"id":"t-tag-sur","kind":"task","value":{"title":"孤立代理","tags":["hi\ud800"]}}]}"""
        assertTrue(runCatching { repo.importBackupJson(badSurrogate) }.exceptionOrNull() is BackupImportException)
        assertNull(repo.getTask("t-tag-sur"))
    }

    @Test
    fun applyAuthoritativeServerRecordPreservesPendingEditsMergesAttachmentsAndRebasesVersion() {
        val store = SqliteTodoLocalStore(RuntimeEnvironment.getApplication())
        val noopApi = object : TodoApiClient {
            override suspend fun sync(cursor: String, limit: Int, expectedUid: String?, expectedSessionId: String?) =
                SyncPageResponse(emptyList(), cursor, false)

            override suspend fun applyMutation(mutation: QueuedMutation, expectedUid: String?, expectedSessionId: String?) =
                error("not used")
        }
        val repo = TodoRepository(localStore = store, syncEngine = TodoSyncEngine(store, noopApi))
        val uid = "uid-att-rebase"
        repo.setActiveSession(uid = uid, sessionId = "sess-1")
        val taskId = "11111111-1111-4111-8111-111111111111"
        store.putRecords(
            uid,
            listOf(
                TodoRecord(
                    id = taskId,
                    kind = TodoRecordKind.TASK,
                    version = 1,
                    valueJson = """{"title":"原始标题","status":"notStarted","importance":"normal"}""",
                    updatedAt = "2026-12-14T00:00:00Z",
                ),
            ),
        )
        repo.refreshSnapshot()

        // User edits title locally while offline / before push
        repo.updateTask(taskId = taskId, title = "用户本地新标题")
        val pendingBefore = store.listMutations(uid)
        assertEquals(1, pendingBefore.size)
        assertEquals(1, pendingBefore[0].version)

        // Meanwhile attachment upload commits on server returning version=2 with stale title
        val serverAttRecord = TodoRecord(
            id = taskId,
            kind = TodoRecordKind.TASK,
            version = 2,
            valueJson = """{"title":"原始标题","status":"notStarted","importance":"normal","attachments":[{"id":"att_1","name":"pic.png","contentType":"image/png","size":123,"sha256":"abc"}]}""",
            updatedAt = "2026-12-14T00:01:00Z",
        )
        assertTrue(repo.applyAuthoritativeServerRecord(uid, serverAttRecord))

        val merged = repo.getTask(taskId)!!
        assertEquals(2, merged.version)
        assertEquals("用户本地新标题", merged.value.title)
        assertEquals(listOf("att_1"), merged.value.attachments.map { it.id })

        val pendingAfter = store.listMutations(uid)
        assertEquals(1, pendingAfter.size)
        assertNotEquals(pendingBefore[0].mutationId, pendingAfter[0].mutationId)
        assertEquals(2, pendingAfter[0].version)
        assertEquals(serverAttRecord.valueJson, pendingAfter[0].baseValueJson)
        val mutParsed = TodoJson.parseTaskValue(pendingAfter[0].valueJson!!)
        assertEquals("用户本地新标题", mutParsed.title)
        assertEquals(listOf("att_1"), mutParsed.attachments.map { it.id })

        // 1) When another device modified a non-attachment field before attachment commit (even if version == +1),
        // queued_mutations MUST stay completely immutable (same mutationId, version, valueJson, baseValueJson).
        val remoteConflictAtNextVersion = TodoRecord(
            id = taskId,
            kind = TodoRecordKind.TASK,
            version = 3,
            valueJson = """{"title":"另一台设备同版本修改","status":"notStarted","importance":"normal","attachments":[{"id":"att_1","name":"pic.png","contentType":"image/png","size":123,"sha256":"abc"},{"id":"att_2","name":"pic2.png","contentType":"image/png","size":456,"sha256":"def"}]}""",
            updatedAt = "2026-12-14T00:02:00Z",
        )
        assertTrue(repo.applyAuthoritativeServerRecord(uid, remoteConflictAtNextVersion))
        assertEquals(pendingAfter, store.listMutations(uid))
        val localAfterConflict = repo.getTask(taskId)!!
        assertEquals(2, localAfterConflict.version)
        assertEquals("用户本地新标题", localAfterConflict.value.title)
        assertEquals(listOf("att_1", "att_2"), localAfterConflict.value.attachments.map { it.id })

        // 2) When another device modified the task before attachment commit (serverRecord.version > pending.version + 1),
        // version must NOT be promoted so the pending edit still triggers 409 conflict checks instead of overwriting remote edits.
        val skippedVerRecord = TodoRecord(
            id = taskId,
            kind = TodoRecordKind.TASK,
            version = 5,
            valueJson = """{"title":"另一台设备的更新","status":"notStarted","importance":"normal","attachments":[{"id":"att_1","name":"pic.png","contentType":"image/png","size":123,"sha256":"abc"},{"id":"att_2","name":"pic2.png","contentType":"image/png","size":456,"sha256":"def"}]}""",
            updatedAt = "2026-12-14T00:05:00Z",
        )
        assertTrue(repo.applyAuthoritativeServerRecord(uid, skippedVerRecord))
        assertEquals(pendingAfter, store.listMutations(uid))
        val localAfterSkip = repo.getTask(taskId)!!
        assertEquals(2, localAfterSkip.version)
        assertEquals("用户本地新标题", localAfterSkip.value.title)
        assertEquals(listOf("att_1", "att_2"), localAfterSkip.value.attachments.map { it.id })

        // 3) Already-attempted pending mutation (attempts > 0) must stay completely immutable even on attachment-only +1
        val attemptedMut = pendingAfter[0].copy(attempts = 1)
        store.putMutation(attemptedMut)
        val nextAttachmentOnlyRecord = TodoRecord(
            id = taskId,
            kind = TodoRecordKind.TASK,
            version = 3,
            valueJson = """{"title":"原始标题","status":"notStarted","importance":"normal","attachments":[{"id":"att_1","name":"pic.png","contentType":"image/png","size":123,"sha256":"abc"},{"id":"att_3","name":"pic3.png","contentType":"image/png","size":789,"sha256":"ghi"}]}""",
            updatedAt = "2026-12-14T00:06:00Z",
        )
        assertTrue(repo.applyAuthoritativeServerRecord(uid, nextAttachmentOnlyRecord))
        assertEquals(listOf(attemptedMut), store.listMutations(uid))
        val localAfterAttempted = repo.getTask(taskId)!!
        assertEquals(2, localAfterAttempted.version)
        assertEquals(listOf("att_1", "att_3"), localAfterAttempted.value.attachments.map { it.id })
    }

    @Test
    fun listGroupCollapseAndOrderPersistAcrossReloadAndIsolatePerUid() {
        val context = RuntimeEnvironment.getApplication()
        val store = SqliteTodoLocalStore(context)
        val noopApi = object : TodoApiClient {
            override suspend fun sync(cursor: String, limit: Int, expectedUid: String?, expectedSessionId: String?) =
                SyncPageResponse(emptyList(), cursor, false)

            override suspend fun applyMutation(mutation: QueuedMutation, expectedUid: String?, expectedSessionId: String?) =
                MutationSuccessResponse(
                    TodoRecord(
                        id = mutation.id,
                        kind = mutation.kind,
                        version = mutation.version + 1,
                        valueJson = mutation.valueJson,
                        updatedAt = "2026-12-14T12:00:00Z",
                    ),
                )
        }
        val repo = TodoRepository(localStore = store, syncEngine = TodoSyncEngine(store, noopApi))

        val grpA = TodoListGroupRef(id = "grp-a", name = "A-归档分组")
        val grpB = TodoListGroupRef(id = "grp-b", name = "B-工作项目")
        val grpC = TodoListGroupRef(id = "grp-c", name = "C-日常清单")
        repo.createList("旧归档", grpA)!!
        repo.createList("主项目", grpB)!!
        repo.createList("购物", grpC)!!

        repo.toggleListGroupCollapsed(grpA.id)
        repo.moveListGroup(grpC.id, -1)
        repo.moveListGroup(grpA.id, -1) // boundary no-op
        var buckets = ListGroupPreferences.buildBuckets(repo.snapshot.value.lists, repo.snapshot.value.groupPreferences)
        assertEquals(listOf("grp-a", "grp-c", "grp-b"), buckets.map { it.group.id })
        assertEquals(listOf(true, false, false), buckets.map { it.isCollapsed })

        repo.reorderListGroups(listOf("grp-b", "grp-a"))
        buckets = ListGroupPreferences.buildBuckets(repo.snapshot.value.lists, repo.snapshot.value.groupPreferences)
        assertEquals(listOf("grp-b", "grp-a", "grp-c"), buckets.map { it.group.id })

        // Re-creating repository against the same SQLite DB retains collapsed state & group order.
        val reloaded = TodoRepository(localStore = store, syncEngine = TodoSyncEngine(store, noopApi))
        val reloadedBuckets = ListGroupPreferences.buildBuckets(
            reloaded.snapshot.value.lists,
            reloaded.snapshot.value.groupPreferences,
        )
        assertEquals(listOf("grp-b", "grp-a", "grp-c"), reloadedBuckets.map { it.group.id })
        assertTrue(reloadedBuckets.first { it.group.id == "grp-a" }.isCollapsed)

        // UID isolation: switching UID loads independent preferences.
        reloaded.setActiveSession("uid-other", "sess-other")
        assertTrue(reloaded.snapshot.value.groupPreferences.collapsedGroupIds.isEmpty())
        assertTrue(reloaded.snapshot.value.groupPreferences.groupOrder.isEmpty())

        reloaded.setActiveSession("local", null)
        assertTrue(reloaded.snapshot.value.groupPreferences.collapsedGroupIds.contains("grp-a"))

        // Auto-expand when creating or moving a list into a collapsed group.
        reloaded.createList("新归档清单", grpA)
        assertFalse(reloaded.snapshot.value.groupPreferences.collapsedGroupIds.contains("grp-a"))

        reloaded.setListGroupCollapsed("grp-a", true)
        val orphan = reloaded.createList("临时清单")!!
        reloaded.setListGroup(orphan.id, grpA)
        assertFalse(reloaded.snapshot.value.groupPreferences.collapsedGroupIds.contains("grp-a"))

        // Ungrouping cleans up groupId from collapsed & order preferences.
        reloaded.setListGroupCollapsed("grp-a", true)
        assertTrue(reloaded.ungroupLists("grp-a") > 0)
        assertFalse(reloaded.snapshot.value.groupPreferences.collapsedGroupIds.contains("grp-a"))
        assertFalse(reloaded.snapshot.value.groupPreferences.groupOrder.contains("grp-a"))
    }

    @Test
    fun sidebarMovesOutAboveFirstCollapsedGroupAndKeepsEachAccountOrder() {
        var changes = 0
        val repo = createRepository { changes++ }
        val archive = TodoListGroupRef("archive", "归档")
        val misc = TodoListGroupRef("misc", "琐事")
        repo.createList("出行", archive)!!
        val ai = SidebarItem.ListItem(repo.createList("AI 自动化", misc)!!.id)
        val other = SidebarItem.ListItem(repo.createList("采购", misc)!!.id)
        val reading = SidebarItem.ListItem(repo.createList("阅读")!!.id)
        val first = SidebarItem.Group(archive.id)
        val second = SidebarItem.Group(misc.id)
        fun layout() = repo.snapshot.value.let { ListSidebar(it.lists, it.groupPreferences) }
        repo.reorderListGroups(listOf(archive.id, misc.id))
        repo.toggleListGroupCollapsed(archive.id)
        val drop = layout().drop(ai, first, .12f)!!
        assertEquals(SidebarDrop.Edge.BEFORE, drop.edge)
        assertTrue(repo.moveSidebarItem(ai, drop.target, "local"))
        assertEquals(listOf(ai, first, second, other, reading), layout().rows)
        assertNull(layout().parent(ai))
        assertTrue(layout().groups.first().isCollapsed)
        val membershipChanges = changes
        assertTrue(repo.moveSidebarItem(second, SidebarTarget(null, ai), "local"))
        assertEquals(listOf(second, other, ai, first, reading), layout().rows)
        assertEquals(membershipChanges, changes)
        assertFalse(repo.moveSidebarItem(second, SidebarTarget(null, ai), "local"))
        assertFalse(repo.moveSidebarItem(second, SidebarTarget(archive.id, null), "local"))
        assertFalse(repo.moveSidebarItem(ai, SidebarTarget(null, SidebarItem.Group("gone")), "local"))
        assertFalse(repo.moveSidebarItem(SidebarItem.ListItem("gone"), drop.target, "local"))

        repo.setActiveSession("another", null)
        assertFalse(repo.moveSidebarItem(ai, drop.target, "local"))
        assertTrue(repo.snapshot.value.groupPreferences.rootOrder.isEmpty())
        repo.setActiveSession("local", null)
        repo.renameListGroup(archive.id, "存档")
        assertTrue(layout().groupsById.getValue(archive.id).isCollapsed)
        assertEquals(listOf(second, other, ai, first, reading), layout().rows)
        repo.reorderListGroups(listOf(archive.id, misc.id))
        assertEquals(listOf(first, ai, second, reading), layout().roots)
    }

    @Test
    fun sidebarChildGapsAndFolderCentersChangeMembershipOnlyWhenCrossingGroups() {
        val repo = createRepository()
        val owner = "owner"
        repo.setActiveSession(owner, "session")
        val group = TodoListGroupRef("target", "工作")
        val a = SidebarItem.ListItem(repo.createList("A", group)!!.id)
        val b = SidebarItem.ListItem(repo.createList("B", group)!!.id)
        val c = SidebarItem.ListItem(repo.createList("C", TodoListGroupRef("old", "临时"))!!.id)
        val g = SidebarItem.Group(group.id)
        fun layout() = repo.snapshot.value.let { ListSidebar(it.lists, it.groupPreferences) }
        val original = repo.snapshot.value.pendingMutationCount
        assertEquals(SidebarDrop.Edge.INSIDE, layout().drop(c, g, .50f)!!.edge)
        assertEquals(b, layout().drop(c, g, .90f)!!.marker)
        assertNull(layout().drop(g, b, .5f))
        assertTrue(repo.moveSidebarItem(c, layout().drop(c, b, .1f)!!.target, owner))
        assertEquals(listOf(g, a, c, b), layout().rows)
        assertTrue(repo.moveSidebarItem(b, layout().drop(b, a, .2f)!!.target, owner))
        assertEquals(listOf(g, b, a, c), layout().rows)
        assertEquals(original + 1, repo.snapshot.value.pendingMutationCount)
        assertEquals(group.id, layout().drop(a, c, .6f)!!.target.groupId)
        assertTrue(repo.moveSidebarItem(c, layout().drop(c, c, .97f)!!.target, owner))
        assertEquals(listOf(g, c), layout().roots)
        assertEquals(original + 2, repo.snapshot.value.pendingMutationCount)
        assertEquals(repo.snapshot.value.groupPreferences,
            ListGroupPreferences.fromJson(repo.snapshot.value.groupPreferences.toJson()))
    }

    @Test
    fun incompleteSidebarGroupMetadataStillDisplaysEachListOnce() {
        val repo = createRepository()
        val first = repo.createList("出行")!!
        val second = repo.createList("AI 自动化")!!
        val lists = listOf(
            first.copy(value = first.value.copy(groupId = " archive ", groupName = "归档")),
            second.copy(value = second.value.copy(groupId = "archive", groupName = " ")),
        )
        val folder = SidebarItem.Group("archive")
        val child = SidebarItem.ListItem(first.id)
        val loose = SidebarItem.ListItem(second.id)
        val prefs = ListGroupPreferences().withSidebarOrder(listOf(loose, folder), null, lists)
        val layout = ListSidebar(lists, prefs)
        assertEquals(listOf(loose, folder, child), layout.rows)
        assertNull(layout.parent(loose))
        assertEquals(folder.id, layout.parent(child))
        assertNull(layout.step(child, 0))
    }

    @Test
    fun sidebarParsesOlderPreferencesAndSeparatesGroupAndListIds() {
        val old = ListGroupPreferences.fromJson("""{"collapsedGroupIds":["b"],"groupOrder":["b","a"]}""")
        assertEquals(ListGroupPreferences(setOf("b"), listOf("b", "a")), old)
        val prefs = ListGroupPreferences.fromJson("""{"rootOrder":["list:x","group:x",null,"bad","group:x"]}""")
        assertEquals(listOf(SidebarItem.ListItem("x"), SidebarItem.Group("x")), prefs.rootOrder)
    }

    @Test
    fun batchUpdateOverdueDueDateAndRestoreSkipsCompletedAndNonOverdue() {
        val repo = createRepository()
        val today = java.time.LocalDate.of(2026, 12, 21)
        val todayKey = "2026-12-21"
        val yesterdayKey = "2026-12-20"
        val twoDaysAgoKey = "2026-12-19"
        val tomorrowKey = "2026-12-22"

        val overdue1 = repo.createTask(title = "逾期1", dueDateKey = yesterdayKey)!!
        val overdue2 = repo.createTask(title = "逾期2", dueDateKey = twoDaysAgoKey)!!
        val doneOverdue = repo.createTask(title = "已完成逾期", dueDateKey = yesterdayKey)!!
        repo.toggleTaskCompletedWithResult(doneOverdue.id, today = today)
        val future = repo.createTask(title = "未来", dueDateKey = tomorrowKey)!!

        val changed = repo.batchUpdateOverdueDueDate(
            taskIds = listOf(overdue1.id, overdue2.id, doneOverdue.id, future.id),
            dueDateKey = todayKey,
            today = today,
        )
        assertEquals(setOf(overdue1.id, overdue2.id), changed.keys)
        assertEquals(todayKey, repo.getTask(overdue1.id)?.value?.dueDateKey)
        assertEquals(todayKey, repo.getTask(overdue2.id)?.value?.dueDateKey)
        assertEquals(yesterdayKey, repo.getTask(doneOverdue.id)?.value?.dueDateKey)
        assertEquals(tomorrowKey, repo.getTask(future.id)?.value?.dueDateKey)

        // UID guard rejects wrong UID
        assertEquals(0, repo.restoreTaskDueDates(changed, expectedUid = "wrong-uid"))
        assertEquals(todayKey, repo.getTask(overdue1.id)?.value?.dueDateKey)

        assertEquals(2, repo.restoreTaskDueDates(changed, expectedUid = repo.snapshot.value.activeUid))
        assertEquals(yesterdayKey, repo.getTask(overdue1.id)?.value?.dueDateKey)
        assertEquals(twoDaysAgoKey, repo.getTask(overdue2.id)?.value?.dueDateKey)

        val cleared = repo.batchUpdateOverdueDueDate(listOf(overdue1.id), dueDateKey = null, today = today)
        assertEquals(1, cleared.size)
        assertNull(repo.getTask(overdue1.id)?.value?.dueDateKey)
        assertEquals(1, repo.restoreTaskDueDates(cleared, expectedUid = repo.snapshot.value.activeUid))
        assertEquals(yesterdayKey, repo.getTask(overdue1.id)?.value?.dueDateKey)
    }

    @Test
    fun reorderChecklistItemsMovesStepsAndPreservesMetadata() {
        val repo = createRepository()
        val task = repo.createTask(title = "步骤排序测试")!!
        repo.addChecklistItem(task.id, "步骤一")
        repo.addChecklistItem(task.id, "步骤二")
        val added3 = repo.addChecklistItem(task.id, "步骤三")!!
        repo.toggleChecklistItem(task.id, 0)

        // Move last step to first
        val movedBackward = repo.reorderChecklistItems(added3.id, fromIndex = 2, toIndex = 0)!!
        assertEquals(listOf("步骤三", "步骤一", "步骤二"), movedBackward.value.checklistItems.map { it.displayName })
        assertTrue(movedBackward.value.checklistItems[1].isChecked)

        // Move first step to last (clamped)
        val movedForward = repo.reorderChecklistItems(task.id, fromIndex = 0, toIndex = 99)!!
        assertEquals(listOf("步骤一", "步骤二", "步骤三"), movedForward.value.checklistItems.map { it.displayName })
        assertTrue(movedForward.value.checklistItems[0].isChecked)

        // No-op and out-of-bounds return null
        assertNull(repo.reorderChecklistItems(task.id, fromIndex = 1, toIndex = 1))
        assertNull(repo.reorderChecklistItems(task.id, fromIndex = -1, toIndex = 1))
        assertNull(repo.reorderChecklistItems(task.id, fromIndex = 5, toIndex = 0))
    }

    @Test
    fun applyChecklistChangesReorderPreservesConcurrentRemoteStep() {
        val repo = createRepository()
        val task = repo.createTask(title = "并发步骤重排")!!
        val s1 = repo.addChecklistItem(task.id, "一")!!.value.checklistItems.last().id!!
        val s2 = repo.addChecklistItem(task.id, "二")!!.value.checklistItems.last().id!!
        val s3 = repo.addChecklistItem(task.id, "三")!!.value.checklistItems.last().id!!

        // Simulate concurrent remote addition before local reorder delta is saved
        val remote = repo.addChecklistItem(task.id, "远程四")!!.value.checklistItems.last()
        repo.toggleChecklistItem(task.id, 1)

        val updated = repo.updateTask(
            taskId = task.id,
            checklistChanges = listOf(
                `fun`.yunle.todo.data.model.TodoChecklistChange.Reordered(listOf(s3, s1, s2)),
                `fun`.yunle.todo.data.model.TodoChecklistChange.SetChecked(s3, true),
            ),
        )!!
        assertEquals(listOf("三", "一", "二", remote.displayName), updated.value.checklistItems.map { it.displayName })
        assertTrue(updated.value.checklistItems[0].isChecked)
        assertTrue(updated.value.checklistItems[2].isChecked)

        // Exact raw ID matching keeps whitespace-distinct IDs separate and removes only one match.
        val baseDup = listOf(
            `fun`.yunle.todo.data.model.TodoChecklistItem(id = "same-id", displayName = "无空格", isChecked = false),
            `fun`.yunle.todo.data.model.TodoChecklistItem(id = " same-id ", displayName = "带空格", isChecked = false),
        )
        val afterToggleAndRemove = TodoRepository.applyChecklistChanges(
            changes = listOf(
                `fun`.yunle.todo.data.model.TodoChecklistChange.SetChecked(" same-id ", true),
                `fun`.yunle.todo.data.model.TodoChecklistChange.Removed("same-id"),
            ),
            base = baseDup,
        )
        assertEquals(listOf("带空格"), afterToggleAndRemove.map { it.displayName })
        assertTrue(afterToggleAndRemove[0].isChecked)
    }

    @Test
    fun recurringCompletionShiftsAdditionalRemindersAndSnoozeTargetsSingleReminder() {
        val repo = createRepository()
        val recurrence = TodoRecurrenceEngine.buildRecurrence(TodoRecurrencePreset.MONTHLY, "2027-01-14")
        val created = repo.createTask(
            title = "吃药",
            dueDateKey = "2027-01-14",
            recurrence = recurrence,
        )!!
        val withMulti = repo.updateTask(
            taskId = created.id,
            reminders = OptionalPatch.Set(
                listOf(
                    TodoReminderEntry(id = "primary", dateTime = "2027-01-14T12:30:00", timeZone = "Asia/Shanghai"),
                    TodoReminderEntry(id = "rem-eve", dateTime = "2027-01-14T18:30:00", timeZone = "Asia/Shanghai"),
                ),
            ),
        )!!
        assertEquals(2, withMulti.value.effectiveReminders().size)

        val snoozeTarget = java.time.ZonedDateTime.parse("2027-01-14T19:00:00+08:00")
        val snoozed = repo.snoozeTaskReminder(
            taskId = created.id,
            reminderId = "rem-eve",
            snoozeUntil = snoozeTarget,
        )!!
        assertEquals(2, snoozed.value.effectiveReminders().size)
        assertEquals("2027-01-14T12:30:00", snoozed.value.reminderDateTime?.dateTime)
        assertEquals("rem-eve", snoozed.value.additionalReminders[0].id)

        repo.toggleTaskCompleted(created.id)
        val successor = repo.snapshot.value.tasks.firstOrNull { it.id != created.id && it.value.title == "吃药" }
        assertNotNull(successor)
        assertEquals("2027-02-14", successor!!.value.dueDateKey)
        assertEquals(true, successor.value.isReminderOn)
        assertEquals("2027-02-14T12:30:00", successor.value.reminderDateTime?.dateTime)
        assertEquals(1, successor.value.additionalReminders.size)
        assertEquals("rem-eve", successor.value.additionalReminders[0].id)
        assertTrue(successor.value.additionalReminders[0].dateTime.startsWith("2027-02-14T"))
    }

    @Test
    fun renameChecklistStepPreservesCompletionAndOtherSteps() {
        var plays = 0
        val repo = createRepository(onCompleted = { plays++ })
        val task = repo.createTask(title = "编辑步骤")!!
        val first = repo.addChecklistItem(task.id, "原文")!!
        val stepId = first.value.checklistItems.first().id!!
        repo.toggleChecklistItem(task.id, 0)
        repo.addChecklistItem(task.id, "新增")
        val playsBeforeRename = plays

        val updated = repo.updateTask(
            task.id,
            checklistChanges = listOf(
                TodoChecklistChange.Renamed(stepId, "修改后"),
                TodoChecklistChange.Renamed("deleted", "已删除"),
            ),
        )!!
        assertEquals(listOf("修改后", "新增"), updated.value.checklistItems.map { it.displayName })
        assertEquals(listOf(true, false), updated.value.checklistItems.map { it.isChecked })
        assertEquals(stepId, updated.value.checklistItems.first().id)
        assertEquals(playsBeforeRename, plays)
    }

    @Test
    fun reorderedAndRenamedChangesApplyTogetherAndCodePointLimitHandlesEmoji() {
        val repo = createRepository(onCompleted = {})
        val task = repo.createTask(title = "排序并重命名")!!
        val first = repo.addChecklistItem(task.id, "步骤A")!!.value.checklistItems.first().id!!
        val second = repo.addChecklistItem(task.id, "步骤B")!!.value.checklistItems.last().id!!
        val emoji512 = "😀".repeat(512)
        assertEquals(512, emoji512.codePointCount(0, emoji512.length))
        val emoji513 = "😀".repeat(513)
        assertEquals(513, emoji513.codePointCount(0, emoji513.length))

        val updated = repo.updateTask(
            task.id,
            checklistChanges = listOf(
                TodoChecklistChange.Reordered(listOf(second, first)),
                TodoChecklistChange.Renamed(first, emoji512),
            ),
        )!!
        assertEquals(listOf(second, first), updated.value.checklistItems.map { it.id })
        assertEquals(listOf("步骤B", emoji512), updated.value.checklistItems.map { it.displayName })

        // Verify TaskDetailDraft reconciliation prunes deleted ID-less draft keys instead of transferring by index (M3/S8)
        val idlessBefore = listOf(
            `fun`.yunle.todo.data.model.TodoChecklistItem(id = null, displayName = "甲", isChecked = false),
            `fun`.yunle.todo.data.model.TodoChecklistItem(id = null, displayName = "乙", isChecked = false),
        )
        val taskBefore = task.copy(value = task.value.copy(checklistItems = idlessBefore))
        val draftBefore = `fun`.yunle.todo.ui.TaskDetailDraft.fromTask(taskBefore)
        val keyFirst = draftBefore.checklistRows[0].key
        val keySecond = draftBefore.checklistRows[1].key
        val draftWithPending = draftBefore.copy(stepNameDrafts = mapOf(keyFirst to "待提交甲"))
        val taskAfterDelete = task.copy(value = task.value.copy(checklistItems = listOf(idlessBefore[1])))
        val reconciled = draftWithPending.reconcile(taskAfterDelete)
        assertEquals(1, reconciled.checklistRows.size)
        assertEquals(keySecond, reconciled.checklistRows[0].key)
        assertTrue(reconciled.stepNameDrafts.isEmpty())
    }

    @Test
    fun syncNowRethrowsCancellationExceptionWithoutRecordingSyncFailure() {
        val store = SqliteTodoLocalStore(RuntimeEnvironment.getApplication())
        val cancellingApi = object : TodoApiClient {
            override suspend fun sync(cursor: String, limit: Int, expectedUid: String?, expectedSessionId: String?): SyncPageResponse {
                throw kotlinx.coroutines.CancellationException("caller cancelled")
            }

            override suspend fun applyMutation(mutation: QueuedMutation, expectedUid: String?, expectedSessionId: String?) =
                error("unused")
        }
        val repo = TodoRepository(store, TodoSyncEngine(store, cancellingApi))
        repo.setActiveSession(uid = "uid-cancel-test", sessionId = "sess-cancel")

        var cancelled = false
        try {
            kotlinx.coroutines.runBlocking {
                repo.syncNow()
            }
        } catch (_: kotlinx.coroutines.CancellationException) {
            cancelled = true
        }
        assertTrue(cancelled)
        assertFalse(repo.syncState.value.isSyncing)
        assertNull(repo.syncState.value.lastError)

        // Wrapped SyncRunFailure(CancellationException) must also clear isSyncing, keep notices, and rethrow.
        val wrappedNotice = `fun`.yunle.todo.data.model.SyncNotice(
            id = "n-1",
            kind = `fun`.yunle.todo.data.model.SyncNotice.Kind.CONFLICT,
            message = "冲突已保留",
        )
        val wrappedApi = object : TodoApiClient {
            override suspend fun sync(cursor: String, limit: Int, expectedUid: String?, expectedSessionId: String?): SyncPageResponse {
                throw `fun`.yunle.todo.data.sync.SyncRunFailure(
                    cause = kotlinx.coroutines.CancellationException("paused"),
                    notices = listOf(wrappedNotice),
                )
            }

            override suspend fun applyMutation(mutation: QueuedMutation, expectedUid: String?, expectedSessionId: String?) =
                error("unused")
        }
        val wrappedRepo = TodoRepository(store, TodoSyncEngine(store, wrappedApi))
        wrappedRepo.setActiveSession(uid = "uid-cancel-wrapped", sessionId = "sess-w")
        var wrappedCancelled = false
        try {
            kotlinx.coroutines.runBlocking {
                wrappedRepo.syncNow()
            }
        } catch (_: kotlinx.coroutines.CancellationException) {
            wrappedCancelled = true
        }
        assertTrue(wrappedCancelled)
        assertFalse(wrappedRepo.syncState.value.isSyncing)
        assertNull(wrappedRepo.syncState.value.lastError)
        assertEquals(listOf(wrappedNotice), wrappedRepo.syncState.value.notices)
    }
}
