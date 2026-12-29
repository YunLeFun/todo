package `fun`.yunle.todo.data.model

import `fun`.yunle.todo.data.shared.SharedTaskRecord
import java.time.LocalDate

enum class TodoSortMode(val key: String, val label: String) {
    DEFAULT("default", "默认排序"),
    MANUAL("manual", "自定义排序"),
    DUE_DATE("due", "按截止日期"),
    IMPORTANCE("importance", "按重要性"),
    UPDATED("updated", "最近更新"),
    CREATED("created", "按创建时间"),
    ;

    companion object {
        fun fromKey(key: String): TodoSortMode = entries.firstOrNull { it.key == key } ?: DEFAULT
    }
}

private fun updatedEpochDescKey(task: TodoTaskItem): Long =
    CompletedCleanupTimestampHelper.parseEpochMillis(task.updatedAt) ?: 0L

private fun createdEpochDescKey(task: TodoTaskItem): Long =
    CompletedCleanupTimestampHelper.parseEpochMillis(task.createdAt ?: task.updatedAt)
        ?: updatedEpochDescKey(task)

internal fun sortActiveTasks(
    tasks: List<TodoTaskItem>,
    sortMode: TodoSortMode,
    today: LocalDate,
    myDayDisplayMode: MyDayDisplayMode = MyDayDisplayMode.INCLUDE_OVERDUE,
    ignoreOrganizing: Boolean = false,
): List<TodoTaskItem> = when (sortMode) {
    TodoSortMode.DEFAULT -> tasks.sortedWith(
        compareByDescending<TodoTaskItem> { it.value.matchesMyDayMode(myDayDisplayMode, today) }
            .thenBy { it.value.dueDateKey ?: "9999-99-99" }
            .thenByDescending { it.value.isImportant }
            .thenByDescending { updatedEpochDescKey(it) }
            .thenBy { it.id },
    )
    TodoSortMode.MANUAL -> tasks.sortedWith(
        compareBy<TodoTaskItem> {
            it.value.sortOrder?.takeIf { order -> order.isFinite() } ?: Double.POSITIVE_INFINITY
        }
            .thenByDescending { updatedEpochDescKey(it) }
            .thenBy { it.id },
    )
    TodoSortMode.DUE_DATE -> tasks.sortedWith(
        compareBy<TodoTaskItem> { it.value.dueDateKey ?: "9999-99-99" }
            .thenByDescending { it.value.isImportant }
            .thenByDescending { updatedEpochDescKey(it) }
            .thenBy { it.id },
    )
    TodoSortMode.IMPORTANCE -> tasks.sortedWith(
        compareByDescending<TodoTaskItem> { it.value.isImportant }
            .thenBy { it.value.dueDateKey ?: "9999-99-99" }
            .thenByDescending { updatedEpochDescKey(it) }
            .thenBy { it.id },
    )
    TodoSortMode.UPDATED -> tasks.sortedWith(
        compareByDescending<TodoTaskItem> {
            if (ignoreOrganizing) activityMillis(it.lastActivityAt, it.updatedAt) else updatedEpochDescKey(it)
        }
            .thenBy { it.id },
    )
    TodoSortMode.CREATED -> tasks.sortedWith(
        compareByDescending<TodoTaskItem> { createdEpochDescKey(it) }
            .thenBy { it.id },
    )
}

private fun activityMillis(activity: String?, updated: String): Long =
    activity?.let { CompletedCleanupTimestampHelper.parseEpochMillis(it) }
        ?: CompletedCleanupTimestampHelper.parseEpochMillis(updated) ?: 0L

internal fun sortSharedTasks(
    tasks: List<SharedTaskRecord>,
    sort: TodoSortMode,
    ignoreOrganizing: Boolean,
): List<SharedTaskRecord> {
    val byTime = compareByDescending<SharedTaskRecord> {
        val time = when {
            sort == TodoSortMode.UPDATED && ignoreOrganizing -> it.lastActivityAt
            sort == TodoSortMode.CREATED -> it.createdAt
            else -> null
        }
        activityMillis(time, it.updatedAt)
    }.thenBy { it.id }
    val byImportance = compareByDescending<SharedTaskRecord> { it.value?.isImportant == true }
    val byDue = compareBy<SharedTaskRecord> { it.value?.dueDateKey ?: "9999-99-99" }
    return tasks.sortedWith(
        when (sort) {
            TodoSortMode.DUE_DATE -> byDue.then(byImportance).then(byTime)
            TodoSortMode.IMPORTANCE -> byImportance.then(byDue).then(byTime)
            else -> byTime
        },
    )
}

// Only creation counts, so completing a task or reordering the sidebar won't promote a list.
fun quickAddLists(lists: List<TodoListItem>, tasks: List<TodoTaskItem>): List<TodoListItem> {
    if (lists.size < 2) return lists
    val latest = mutableMapOf<String, Long>()
    fun record(id: String, createdAt: String?) {
        val time = createdAt?.let { CompletedCleanupTimestampHelper.parseEpochMillis(it) } ?: return
        latest[id] = maxOf(latest[id] ?: Long.MIN_VALUE, time)
    }
    lists.forEach { record(it.id, it.createdAt) }
    tasks.forEach { task -> task.value.listId?.let { record(it, task.createdAt) } }
    return lists.sortedByDescending { latest[it.id] }
}
