package `fun`.yunle.todo

import `fun`.yunle.todo.data.model.TodoListItem
import `fun`.yunle.todo.data.model.TodoListValue
import `fun`.yunle.todo.data.model.TodoTaskItem
import `fun`.yunle.todo.data.model.TodoTaskValue
import `fun`.yunle.todo.data.model.quickAddLists
import org.junit.Assert.assertEquals
import org.junit.Test

class QuickAddListsTest {
    @Test
    fun newestAdditionAndNewEmptyListLeadWithoutChangingTiesOrSource() {
        val old = "2026-01-01T00:00:00Z"
        val edited = "2026-01-05T00:00:00Z"
        fun list(id: String, created: String? = old) =
            TodoListItem(id, 1, TodoListValue(id, rawJson = "{}"), edited, created)
        fun task(id: String?, created: String) =
            TodoTaskItem(created, 1, TodoTaskValue("test", listId = id, rawJson = "{}"), edited, created)
        val lists = listOf(list("legacy", null), list("b"), list("a"), list("used"), list("new", "2026-01-03T00:00:00Z"))
        val tasks = listOf(task("used", "2026-01-04T00:00:00Z"), task("used", old), task(null, edited), task("gone", edited))
        assertEquals(listOf("used", "new", "b", "a", "legacy"), quickAddLists(lists, tasks).map { it.id })
        assertEquals("legacy", lists.first().id)
    }
}
