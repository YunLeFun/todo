package `fun`.yunle.todo

import `fun`.yunle.todo.data.local.SqliteTodoLocalStore
import `fun`.yunle.todo.data.model.OptionalPatch
import `fun`.yunle.todo.data.model.PartitionMeta
import `fun`.yunle.todo.data.model.QueuedMutation
import `fun`.yunle.todo.data.model.TodoJson
import `fun`.yunle.todo.data.model.TodoRecord
import `fun`.yunle.todo.data.model.TodoRecordKind
import `fun`.yunle.todo.data.model.TodoStatus
import org.json.JSONObject
import org.junit.Assert.assertEquals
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
}
