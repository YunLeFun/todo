package `fun`.yunle.todo

import `fun`.yunle.todo.data.TodoDateUtils
import `fun`.yunle.todo.data.TodoRepository
import `fun`.yunle.todo.data.local.SqliteTodoLocalStore
import `fun`.yunle.todo.data.model.MutationSuccessResponse
import `fun`.yunle.todo.data.model.OptionalPatch
import `fun`.yunle.todo.data.model.QueuedMutation
import `fun`.yunle.todo.data.model.SyncPageResponse
import `fun`.yunle.todo.data.sync.TodoApiClient
import `fun`.yunle.todo.data.sync.TodoSyncEngine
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
class TodoRepositoryTest {

    private fun createRepository(onChanged: () -> Unit = {}): TodoRepository {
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
        )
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
}
