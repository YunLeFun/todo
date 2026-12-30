package `fun`.yunle.todo

import `fun`.yunle.todo.data.local.SqliteTodoLocalStore
import `fun`.yunle.todo.data.local.MutationDraft
import `fun`.yunle.todo.data.model.TodoSortMode
import `fun`.yunle.todo.data.model.TodoTagHelper
import `fun`.yunle.todo.data.model.TodoTaskItem
import `fun`.yunle.todo.data.model.sortActiveTasks
import `fun`.yunle.todo.ui.TaskViewState
import java.time.LocalDate
import `fun`.yunle.todo.data.model.OptionalPatch
import `fun`.yunle.todo.data.model.PartitionMeta
import `fun`.yunle.todo.data.model.QueuedMutation
import `fun`.yunle.todo.data.model.TodoJson
import `fun`.yunle.todo.data.model.TodoRecord
import `fun`.yunle.todo.data.model.TodoRecordKind
import `fun`.yunle.todo.data.model.TodoStatus
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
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
class TodoLocalStoreTest {

    @Test
    fun listOrganizationPreservesActivityLocallyAndAfterReopen() {
        val context = RuntimeEnvironment.getApplication()
        val store = SqliteTodoLocalStore(context)
        val old = "2022-11-22T06:00:00Z"
        val moved = "2025-02-01T06:00:00Z"
        val edited = "2025-03-01T06:00:00Z"
        val raw = """{"title":"旧任务","status":"notStarted","checklistItems":[{"displayName":"确认","isChecked":false}]}"""
        val organized = """{"status":"notStarted","title":"旧任务","tags":["蓝色"],"importance":"normal","checklistItems":[{"isChecked":false,"displayName":"确认"}]}"""
        val legacy = TodoRecord("old", TodoRecordKind.TASK, 1, raw, old)
        store.putRecords("a", listOf(legacy))
        val result = store.mutateRecordAndEnqueue("a", "old", legacy.kind, true, 1L, moved) {
            MutationDraft.Apply(organized)
        }
        assertEquals(moved, result?.updatedAt)
        val reopened = SqliteTodoLocalStore(context)
        val stored = reopened.getRecord("a", "old")!!
        assertEquals(old, stored.lastActivityAt)
        assertEquals(old, TodoJson.parseRecord(TodoJson.recordToJson(stored)).lastActivityAt)
        val next = reopened.mutateRecordAndEnqueue("a", "old", legacy.kind, false, 2L, edited) {
            MutationDraft.Apply(organized.replace("false", "true"))
        }
        assertEquals(edited, next?.lastActivityAt)

        assertEquals("2025-02-01T06:00:00.500Z", TodoJson.laterTimestamp("2025-02-01T06:00:00.500Z", moved))
        assertEquals(edited, TodoJson.nextActivityAt(stored.copy(valueJson = "{"), organized, edited))
        val value = TodoJson.parseTaskValue(organized)
        val tasks = listOf(
            TodoTaskItem("old", 1, value, moved, lastActivityAt = stored.lastActivityAt),
            TodoTaskItem("recent", 1, value, "2024-01-01T00:00:00Z"),
        )
        val today = LocalDate.of(2025, 3, 1)
        assertEquals("old", sortActiveTasks(tasks, TodoSortMode.UPDATED, today).first().id)
        assertEquals("recent", sortActiveTasks(tasks, TodoSortMode.UPDATED, today, ignoreOrganizing = true).first().id)
        assertEquals("old", sortActiveTasks(tasks, TodoSortMode.CREATED, today, ignoreOrganizing = true).first().id)
    }

    @Test
    fun taskViewIsScopedPerUserAndRoute() {
        val prefs = RuntimeEnvironment.getApplication().getSharedPreferences("test.views", 0)
        prefs.edit().putString("personal:one", "byTag").apply()
        val settings = TaskViewState(prefs, "a", "personal:one")
        assertEquals(TodoTagHelper.TaskViewMode.BY_TAG, settings.group)
        assertTrue(settings.ignoreOrganizing)
        settings.selectGroup(TodoTagHelper.TaskViewMode.BY_TAG)
        settings.selectSort(TodoSortMode.UPDATED)
        settings.toggleIgnoreOrganizing()
        val reloaded = TaskViewState(prefs, "a", "personal:one")
        assertEquals(TodoTagHelper.TaskViewMode.BY_TAG, reloaded.group)
        assertEquals(TodoSortMode.UPDATED, reloaded.sort)
        assertFalse(reloaded.ignoreOrganizing)
        assertTrue(TaskViewState(prefs, "b", "personal:one").ignoreOrganizing)
        assertEquals(TodoTagHelper.TaskViewMode.FLAT, TaskViewState(prefs, "b", "personal:one").group)
        assertTrue(TaskViewState(prefs, "a", "personal:two").ignoreOrganizing)
        assertTrue(TaskViewState(prefs, "a", "shared:one").ignoreOrganizing)
    }

    @Test
    fun persistsRecordsAcrossReopenAndIsolatesPartitionsByUid() {
        val context = RuntimeEnvironment.getApplication()
        val storeA = SqliteTodoLocalStore(context)
        val recordA = TodoRecord(
            id = "task-1",
            kind = TodoRecordKind.TASK,
            version = 1,
            valueJson = TodoJson.buildNewTaskJson(title = "用户 A 的待办"),
            updatedAt = "2026-12-01T08:00:00Z",
        )
        val recordB = TodoRecord(
            id = "task-1",
            kind = TodoRecordKind.TASK,
            version = 2,
            valueJson = TodoJson.buildNewTaskJson(title = "用户 B 的待办"),
            updatedAt = "2026-12-01T09:00:00Z",
        )

        storeA.putRecords("user-a", listOf(recordA))
        storeA.putRecords("user-b", listOf(recordB))
        storeA.putMeta(PartitionMeta(uid = "user-a", cursor = "42", lastSyncedAt = 123456L))

        val reopened = SqliteTodoLocalStore(context)
        val loadedA = reopened.getRecord("user-a", "TASK-1")
        val loadedB = reopened.getRecord("user-b", "task-1")
        assertNotNull(loadedA)
        assertNotNull(loadedB)
        assertEquals("用户 A 的待办", TodoJson.parseTaskValue(loadedA!!.valueJson!!).title)
        assertEquals("用户 B 的待办", TodoJson.parseTaskValue(loadedB!!.valueJson!!).title)
        assertEquals("42", reopened.getMeta("user-a").cursor)
        assertEquals("0", reopened.getMeta("user-b").cursor)
    }

    @Test
    fun preservesUnknownJsonFieldsWhenUpdatingTitleAndStatus() {
        val raw = """
            {
              "title": "旧标题",
              "status": "notStarted",
              "checklistItems": [{"id": "c1", "displayName": "子步骤", "isChecked": false}],
              "linkedResources": [{"webUrl": "https://life.yunle.fun", "displayName": "云生"}],
              "recurrence": {"pattern": {"type": "daily", "interval": 1}}
            }
        """.trimIndent()

        val updatedJson = TodoJson.updateTaskJson(
            existingRawJson = raw,
            title = "新标题",
            status = TodoStatus.COMPLETED,
            dueDateKey = OptionalPatch.Set("2026-12-02"),
            nowIso = "2026-12-01T10:00:00Z",
        )

        val obj = JSONObject(updatedJson)
        assertEquals("新标题", obj.getString("title"))
        assertEquals("completed", obj.getString("status"))
        assertEquals("2026-12-02T00:00:00.0000000", obj.getJSONObject("dueDateTime").getString("dateTime"))
        assertEquals("2026-12-01T10:00:00Z", obj.getJSONObject("completedDateTime").getString("dateTime"))
        assertTrue(obj.has("checklistItems"))
        assertEquals("子步骤", obj.getJSONArray("checklistItems").getJSONObject(0).getString("displayName"))
        assertEquals("https://life.yunle.fun", obj.getJSONArray("linkedResources").getJSONObject(0).getString("webUrl"))
        assertEquals("daily", obj.getJSONObject("recurrence").getJSONObject("pattern").getString("type"))
    }

    @Test
    fun confirmsAndDropsMutationsTransactionally() {
        val context = RuntimeEnvironment.getApplication()
        val store = SqliteTodoLocalStore(context)
        val uid = "user-1"

        val mutation = QueuedMutation(
            uid = uid,
            mutationId = "mut-1",
            id = "task-1",
            kind = TodoRecordKind.TASK,
            version = 0,
            valueJson = TodoJson.buildNewTaskJson("离线任务"),
            createdAt = 100L,
        )
        store.putMutation(mutation)
        store.putRecords(
            uid,
            listOf(
                TodoRecord(
                    id = "task-1",
                    kind = TodoRecordKind.TASK,
                    version = 0,
                    valueJson = mutation.valueJson,
                    updatedAt = "2026-12-01T08:00:00Z",
                ),
            ),
        )
        assertEquals(1, store.listMutations(uid).size)

        val serverRecord = TodoRecord(
            id = "task-1",
            kind = TodoRecordKind.TASK,
            version = 1,
            valueJson = mutation.valueJson,
            updatedAt = "2026-12-01T08:00:01Z",
        )
        store.confirmMutation(uid, "mut-1", serverRecord)
        assertTrue(store.listMutations(uid).isEmpty())
        assertEquals(1, store.getRecord(uid, "task-1")?.version)

        store.putMutation(mutation.copy(mutationId = "mut-2", id = "task-2", createdAt = 200L))
        store.putRecords(
            uid,
            listOf(
                TodoRecord(
                    id = "task-2",
                    kind = TodoRecordKind.TASK,
                    version = 0,
                    valueJson = mutation.valueJson,
                    updatedAt = "2026-12-01T08:05:00Z",
                ),
            ),
        )
        store.resolveDroppedMutation(uid, "mut-2", deleteRecordId = "task-2", resetCursor = true)
        assertTrue(store.listMutations(uid).isEmpty())
        assertNull(store.getRecord(uid, "task-2"))
        assertEquals("0", store.getMeta(uid).cursor)
    }

    @Test
    fun ordersMutationsByDurableSequenceEvenAfterClockRollback() {
        val store = SqliteTodoLocalStore(RuntimeEnvironment.getApplication())
        val uid = "uid-seq"
        val mutFirst = QueuedMutation(
            uid = uid,
            mutationId = "m-first",
            id = "list-1",
            kind = TodoRecordKind.LIST,
            version = 0,
            valueJson = TodoJson.buildListJson("清单"),
            createdAt = 5_000_000L,
        )
        val recFirst = TodoRecord("list-1", TodoRecordKind.LIST, 0, mutFirst.valueJson, "2026-12-01T08:00:00Z")
        store.enqueueMutationAndRecord(uid, mutFirst, recFirst)

        // Simulate wall-clock rollback on next process run where createdAt is earlier than mutFirst.
        val mutSecond = QueuedMutation(
            uid = uid,
            mutationId = "m-second",
            id = "task-1",
            kind = TodoRecordKind.TASK,
            version = 0,
            valueJson = TodoJson.buildNewTaskJson("子任务", listId = "list-1"),
            createdAt = 1_000L,
        )
        val recSecond = TodoRecord("task-1", TodoRecordKind.TASK, 0, mutSecond.valueJson, "2026-12-01T07:00:00Z")
        store.enqueueMutationAndRecord(uid, mutSecond, recSecond)

        val ordered = store.listMutations(uid)
        assertEquals(listOf("m-first", "m-second"), ordered.map { it.mutationId })
    }

    @Test
    fun upgradeFromV1BackfillsSeqToPreserveInsertionOrderAfterClockRollback() {
        val context = RuntimeEnvironment.getApplication()
        val dbFile = context.getDatabasePath("yunle_todo.db")
        dbFile.parentFile?.mkdirs()

        // Pre-seed a v1 schema database before TodoDatabaseHelper opens at v2.
        android.database.sqlite.SQLiteDatabase.openOrCreateDatabase(dbFile, null).use { v1 ->
            v1.execSQL(
                """
                CREATE TABLE todo_records (
                    uid TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL, version INTEGER NOT NULL,
                    value_json TEXT, updated_at TEXT NOT NULL, deleted_at TEXT, PRIMARY KEY (uid, id)
                )
                """.trimIndent(),
            )
            v1.execSQL(
                """
                CREATE TABLE queued_mutations (
                    uid TEXT NOT NULL, mutation_id TEXT PRIMARY KEY, id TEXT NOT NULL, kind TEXT NOT NULL,
                    version INTEGER NOT NULL, value_json TEXT, created_at INTEGER NOT NULL,
                    attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT
                )
                """.trimIndent(),
            )
            v1.execSQL("CREATE INDEX idx_mutations_uid_created ON queued_mutations(uid, created_at)")
            v1.execSQL("CREATE TABLE partition_meta (uid TEXT PRIMARY KEY, cursor TEXT NOT NULL DEFAULT '0', last_synced_at INTEGER)")

            // Insert list create first with a high clock, then dependent task create after clock rollback.
            v1.execSQL("INSERT INTO queued_mutations VALUES ('u1', 'm1-list', 'l1', 'list', 0, '{\"title\":\"L\"}', 9000000, 0, NULL)")
            v1.execSQL("INSERT INTO queued_mutations VALUES ('u1', 'm2-task', 't1', 'task', 0, '{\"title\":\"T\",\"status\":\"notStarted\",\"listId\":\"l1\"}', 1000, 0, NULL)")
            v1.version = 1
        }

        val store = SqliteTodoLocalStore(context)
        val ordered = store.listMutations("u1")
        assertEquals(listOf("m1-list", "m2-task"), ordered.map { it.mutationId })
        assertTrue(ordered.none { it.removeGroup })
    }

    @Test
    fun persistsRemoveGroupFlagAcrossReopen() {
        val context = RuntimeEnvironment.getApplication()
        val store = SqliteTodoLocalStore(context)
        val mutation = QueuedMutation(
            uid = "u-grp",
            mutationId = "m-ungroup",
            id = "list-1",
            kind = TodoRecordKind.LIST,
            version = 2,
            valueJson = TodoJson.buildListJson("工作"),
            createdAt = 500L,
            removeGroup = true,
        )
        store.putMutation(mutation)

        val reopened = SqliteTodoLocalStore(context)
        val loaded = reopened.listMutations("u-grp").single()
        assertTrue(loaded.removeGroup)
    }

    @Test
    fun deleteListWithDeleteTasksQueuesTaskDeletesBeforeListDelete() {
        val context = RuntimeEnvironment.getApplication()
        val store = SqliteTodoLocalStore(context)
        val uid = "u-del-list"
        val listId = "11111111-1111-4111-8111-111111111111"
        val taskIdA = "22222222-2222-4222-8222-222222222222"
        val taskIdB = "33333333-3333-4333-8333-333333333333"
        val otherTaskId = "44444444-4444-4444-8444-444444444444"

        store.putRecords(
            uid,
            listOf(
                TodoRecord(listId, TodoRecordKind.LIST, 2, TodoJson.buildListJson("待删清单"), "2026-12-01T08:00:00Z"),
                TodoRecord(taskIdA, TodoRecordKind.TASK, 3, TodoJson.buildNewTaskJson("任务A", listId = listId), "2026-12-01T08:00:01Z"),
                TodoRecord(taskIdB, TodoRecordKind.TASK, 1, TodoJson.buildNewTaskJson("任务B", listId = listId), "2026-12-01T08:00:02Z"),
                TodoRecord(otherTaskId, TodoRecordKind.TASK, 1, TodoJson.buildNewTaskJson("无关任务"), "2026-12-01T08:00:03Z"),
            ),
        )

        val deleted = store.deleteList(
            uid = uid,
            listId = listId,
            deleteTasks = true,
            localOnly = false,
            createdAt = 10_000L,
            nowIso = "2026-12-02T00:00:00Z",
        )
        assertTrue(deleted)

        val mutations = store.listMutations(uid)
        assertEquals(3, mutations.size)
        assertEquals(listOf(TodoRecordKind.TASK, TodoRecordKind.TASK, TodoRecordKind.LIST), mutations.map { it.kind })
        assertTrue(mutations.all { it.valueJson == null })
        assertEquals(listId, mutations.last().id)
        assertNotNull(store.getRecord(uid, taskIdA)?.deletedAt)
        assertNotNull(store.getRecord(uid, taskIdB)?.deletedAt)
        assertNotNull(store.getRecord(uid, listId)?.deletedAt)
        assertNull(store.getRecord(uid, otherTaskId)?.deletedAt)
    }

    @Test
    fun upgradeFromV1PlacesRetriedListCreationBeforeDependentTask() {
        val context = RuntimeEnvironment.getApplication()
        val dbFile = context.getDatabasePath("yunle_todo.db")
        dbFile.parentFile?.mkdirs()

        android.database.sqlite.SQLiteDatabase.openOrCreateDatabase(dbFile, null).use { v1 ->
            v1.execSQL(
                """
                CREATE TABLE todo_records (
                    uid TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL, version INTEGER NOT NULL,
                    value_json TEXT, updated_at TEXT NOT NULL, deleted_at TEXT, PRIMARY KEY (uid, id)
                )
                """.trimIndent(),
            )
            v1.execSQL(
                """
                CREATE TABLE queued_mutations (
                    uid TEXT NOT NULL, mutation_id TEXT PRIMARY KEY, id TEXT NOT NULL, kind TEXT NOT NULL,
                    version INTEGER NOT NULL, value_json TEXT, created_at INTEGER NOT NULL,
                    attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT
                )
                """.trimIndent(),
            )
            v1.execSQL("CREATE INDEX idx_mutations_uid_created ON queued_mutations(uid, created_at)")
            v1.execSQL("CREATE TABLE partition_meta (uid TEXT PRIMARY KEY, cursor TEXT NOT NULL DEFAULT '0', last_synced_at INTEGER)")

            // Dependent task has lower rowid because INSERT OR REPLACE bumped the retried list mutation rowid.
            v1.execSQL("INSERT INTO queued_mutations VALUES ('u-retry', 'm-task', 't-dep', 'task', 0, '{\"title\":\"子任务\",\"status\":\"notStarted\",\"listId\":\"l-retried\"}', 1000, 0, NULL)")
            v1.execSQL("INSERT INTO queued_mutations VALUES ('u-retry', 'm-list', 'l-retried', 'list', 0, '{\"title\":\"重试清单\"}', 2000, 1, 'timeout')")
            v1.version = 1
        }

        val store = SqliteTodoLocalStore(context)
        val ordered = store.listMutations("u-retry")
        assertEquals(listOf("m-list", "m-task"), ordered.map { it.mutationId })
    }

    @Test
    fun upgradeFromV3AddsDependsOnMutationIdAndCascadesCancellation() {
        val context = RuntimeEnvironment.getApplication()
        val dbFile = context.getDatabasePath("yunle_todo.db")
        dbFile.parentFile?.mkdirs()

        android.database.sqlite.SQLiteDatabase.openOrCreateDatabase(dbFile, null).use { v3 ->
            v3.execSQL(
                """
                CREATE TABLE todo_records (
                    uid TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL, version INTEGER NOT NULL,
                    value_json TEXT, updated_at TEXT NOT NULL, deleted_at TEXT, PRIMARY KEY (uid, id)
                )
                """.trimIndent(),
            )
            v3.execSQL(
                """
                CREATE TABLE queued_mutations (
                    uid TEXT NOT NULL, mutation_id TEXT PRIMARY KEY, id TEXT NOT NULL, kind TEXT NOT NULL,
                    version INTEGER NOT NULL, value_json TEXT, created_at INTEGER NOT NULL,
                    seq INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
                    last_error TEXT, remove_group INTEGER NOT NULL DEFAULT 0
                )
                """.trimIndent(),
            )
            v3.execSQL("CREATE INDEX idx_mutations_uid_seq ON queued_mutations(uid, seq, created_at)")
            v3.execSQL("CREATE TABLE partition_meta (uid TEXT PRIMARY KEY, cursor TEXT NOT NULL DEFAULT '0', last_synced_at INTEGER)")
            v3.version = 3
        }

        val store = SqliteTodoLocalStore(context)
        val uid = "u-dep"
        store.putMutation(
            QueuedMutation(
                uid = uid,
                mutationId = "mut-parent",
                id = "t-parent",
                kind = TodoRecordKind.TASK,
                version = 1,
                valueJson = TodoJson.buildNewTaskJson("父任务"),
                createdAt = 100L,
            ),
        )
        store.putMutation(
            QueuedMutation(
                uid = uid,
                mutationId = "mut-child",
                id = "t-child",
                kind = TodoRecordKind.TASK,
                version = 0,
                valueJson = TodoJson.buildNewTaskJson("下一期"),
                createdAt = 101L,
                dependsOnMutationId = "mut-parent",
            ),
        )
        store.putRecords(
            uid,
            listOf(
                TodoRecord("t-child", TodoRecordKind.TASK, 0, TodoJson.buildNewTaskJson("下一期"), "2026-12-04T09:00:00Z"),
            ),
        )
        // Follow-up offline edit to the optimistic child does not carry dependsOnMutationId itself.
        store.putMutation(
            QueuedMutation(
                uid = uid,
                mutationId = "mut-child-edit",
                id = "t-child",
                kind = TodoRecordKind.TASK,
                version = 0,
                valueJson = TodoJson.buildNewTaskJson("下一期（已修改标题）"),
                createdAt = 102L,
            ),
        )

        store.resolveDroppedMutation(uid = uid, mutationId = "mut-parent", cancelDependents = true)
        assertTrue(store.listMutations(uid).isEmpty())
        assertNull(store.getRecord(uid, "t-child"))
    }

    @Test
    fun resolveDroppedMutationSkipsWhenVersionRebasedInQueue() {
        val store = SqliteTodoLocalStore(RuntimeEnvironment.getApplication())
        val uid = "u-rebase-drop"
        val valueJson = TodoJson.buildNewTaskJson("附件并发")
        val mut = QueuedMutation(
            uid = uid,
            mutationId = "mut-rebase",
            id = "task-rebase",
            kind = TodoRecordKind.TASK,
            version = 2,
            valueJson = valueJson,
            createdAt = 100L,
        )
        val rec = TodoRecord(
            id = "task-rebase",
            kind = TodoRecordKind.TASK,
            version = 2,
            valueJson = valueJson,
            updatedAt = "2026-12-01T08:05:00Z",
        )
        store.enqueueMutationAndRecord(uid, mut, rec)

        val conflictRec = TodoRecord(
            id = "task-rebase",
            kind = TodoRecordKind.TASK,
            version = 1,
            valueJson = TodoJson.buildNewTaskJson("旧版冲突"),
            updatedAt = "2026-12-01T08:01:00Z",
        )
        val dropped = store.resolveDroppedMutation(
            uid = uid,
            mutationId = "mut-rebase",
            upsertRecord = conflictRec,
            cancelDependents = true,
            expectedVersion = 1,
        )
        assertEquals(false, dropped)
        assertEquals(listOf(2), store.listMutations(uid).map { it.version })
        assertEquals(2, store.getRecord(uid, "task-rebase")?.version)
    }
}
