package `fun`.yunle.todo.data.model

import java.time.LocalDate

enum class TodoSortMode(val key: String, val label: String) {
    DEFAULT("default", "默认排序"),
    MANUAL("manual", "自定义排序"),
    DUE_DATE("due", "按截止日期"),
    IMPORTANCE("importance", "按重要性"),
    UPDATED("updated", "按最近更新"),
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
        compareByDescending<TodoTaskItem> { updatedEpochDescKey(it) }
            .thenBy { it.id },
    )
    TodoSortMode.CREATED -> tasks.sortedWith(
        compareByDescending<TodoTaskItem> { createdEpochDescKey(it) }
            .thenBy { it.id },
    )
}
