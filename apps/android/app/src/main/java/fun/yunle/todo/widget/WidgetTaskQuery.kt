package `fun`.yunle.todo.widget

import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.dp
import `fun`.yunle.todo.data.DueDisplay
import `fun`.yunle.todo.data.TodoDateUtils
import `fun`.yunle.todo.data.TodoUiSnapshot
import `fun`.yunle.todo.data.model.MyDayDisplayMode
import `fun`.yunle.todo.data.model.TodoSortMode
import `fun`.yunle.todo.data.model.TodoTaskItem
import `fun`.yunle.todo.data.model.sortActiveTasks
import java.time.LocalDate

data class ResolvedWidgetView(
    val filterKey: String,
    val title: String,
    val subtitle: String?,
    val isFallback: Boolean,
    val showListBadge: Boolean,
)

data class WidgetTaskQueryResult(
    val view: ResolvedWidgetView,
    val activeTasks: List<TodoTaskItem>,
    val completedTasks: List<TodoTaskItem>,
    val totalActiveCount: Int,
)

data class WidgetTaskMeta(
    val dueDisplay: DueDisplay?,
    val checklistLabel: String?,
    val listName: String?,
    val hasNote: Boolean,
) {
    val isEmpty: Boolean
        get() = dueDisplay == null && checklistLabel == null && listName == null && !hasNote
}

data class ListWidgetLayoutSpec(
    val isCompactWidth: Boolean,
    val isCompactHeight: Boolean,
    val showSubtitle: Boolean,
    val showSecondaryMeta: Boolean,
    val showStarToggle: Boolean,
    val showSyncButton: Boolean,
    val showSettingsButton: Boolean,
    val paddingDp: Int,
    val rowVerticalPaddingDp: Int,
)

enum class QuickAddLayoutMode {
    ICON_ONLY,
    COMPACT_PILL,
    WIDE_BAR,
    CARD,
}

fun resolveWidgetView(
    snapshot: TodoUiSnapshot,
    filterKey: String,
    today: LocalDate = LocalDate.now(),
): ResolvedWidgetView = when {
    filterKey == "today" -> ResolvedWidgetView(
        filterKey = "today",
        title = "我的一天",
        subtitle = TodoDateUtils.formatHeaderDate(today),
        isFallback = false,
        showListBadge = true,
    )

    filterKey == "important" -> ResolvedWidgetView(
        filterKey = "important",
        title = "重要",
        subtitle = null,
        isFallback = false,
        showListBadge = true,
    )

    filterKey == "planned" -> ResolvedWidgetView(
        filterKey = "planned",
        title = "计划中",
        subtitle = null,
        isFallback = false,
        showListBadge = true,
    )

    filterKey == "inbox" -> ResolvedWidgetView(
        filterKey = "inbox",
        title = "收集箱",
        subtitle = null,
        isFallback = false,
        showListBadge = false,
    )

    filterKey == "all" -> ResolvedWidgetView(
        filterKey = "all",
        title = "全部待办",
        subtitle = null,
        isFallback = false,
        showListBadge = true,
    )

    filterKey.startsWith("list:") -> {
        val listId = filterKey.removePrefix("list:")
        val customList = snapshot.lists.firstOrNull { it.id == listId }
        if (customList != null) {
            ResolvedWidgetView(
                filterKey = filterKey,
                title = customList.value.title,
                subtitle = null,
                isFallback = false,
                showListBadge = false,
            )
        } else {
            ResolvedWidgetView(
                filterKey = "all",
                title = "全部待办",
                subtitle = "原清单已删除 · 点设置重选",
                isFallback = true,
                showListBadge = true,
            )
        }
    }

    else -> ResolvedWidgetView(
        filterKey = "today",
        title = "我的一天",
        subtitle = TodoDateUtils.formatHeaderDate(today),
        isFallback = false,
        showListBadge = true,
    )
}

fun queryTasksForWidget(
    snapshot: TodoUiSnapshot,
    filterKey: String,
    showCompleted: Boolean,
    today: LocalDate = LocalDate.now(),
    maxActive: Int = 30,
    maxCompleted: Int = 10,
    myDayDisplayMode: MyDayDisplayMode = MyDayDisplayMode.INCLUDE_OVERDUE,
    sortMode: TodoSortMode = TodoSortMode.DEFAULT,
): WidgetTaskQueryResult {
    val view = resolveWidgetView(snapshot = snapshot, filterKey = filterKey, today = today)
    val predicate: (TodoTaskItem) -> Boolean = when {
        view.filterKey == "today" -> { task -> task.value.matchesMyDayMode(myDayDisplayMode, today) }
        view.filterKey == "important" -> { task -> task.value.isImportant }
        view.filterKey == "planned" -> { task -> !task.value.dueDateKey.isNullOrBlank() }
        view.filterKey == "inbox" -> { task -> task.value.listId.isNullOrBlank() }
        view.filterKey == "all" -> { _ -> true }
        view.filterKey.startsWith("list:") -> {
            val listId = view.filterKey.removePrefix("list:")
            val listPredicate: (TodoTaskItem) -> Boolean = { task -> task.value.listId == listId }
            listPredicate
        }
        else -> { task -> task.value.matchesMyDayMode(myDayDisplayMode, today) }
    }

    val matching = snapshot.tasks.filter(predicate)
    val active = matching.filterNot { it.value.isCompleted }
    val activeAll = if (sortMode != TodoSortMode.DEFAULT) {
        sortActiveTasks(active, sortMode, today, myDayDisplayMode)
    } else if (view.filterKey == "planned") {
        active.sortedWith(
            compareBy<TodoTaskItem> { it.value.dueDateKey ?: "9999-99-99" }
                .thenByDescending { it.value.isImportant }
                .thenByDescending { it.updatedAt },
        )
    } else {
        active.sortedWith(
            compareByDescending<TodoTaskItem> { it.value.matchesMyDayMode(myDayDisplayMode, today) }
                .thenBy { it.value.dueDateKey ?: "9999-99-99" }
                .thenByDescending { it.value.isImportant }
                .thenByDescending { it.updatedAt },
        )
    }

    val completed = if (showCompleted) {
        matching.filter { it.value.isCompleted }
            .sortedByDescending { it.updatedAt }
            .take(maxCompleted)
    } else {
        emptyList()
    }

    return WidgetTaskQueryResult(
        view = view,
        activeTasks = activeAll.take(maxActive),
        completedTasks = completed,
        totalActiveCount = activeAll.size,
    )
}

fun formatTaskMeta(
    task: TodoTaskItem,
    snapshot: TodoUiSnapshot,
    showListBadge: Boolean,
    today: LocalDate = LocalDate.now(),
): WidgetTaskMeta {
    val dueDisplay = TodoDateUtils.formatDueDisplay(task.value.dueDateKey, today)
    val checklistLabel = if (task.value.checklistTotal > 0) {
        "${task.value.checklistDone}/${task.value.checklistTotal}"
    } else {
        null
    }
    val listName = if (showListBadge) snapshot.listTitleById(task.value.listId) else null
    val hasNote = !task.value.body?.content.isNullOrBlank()
    return WidgetTaskMeta(
        dueDisplay = dueDisplay,
        checklistLabel = checklistLabel,
        listName = listName,
        hasNote = hasNote,
    )
}

fun resolveListWidgetLayoutSpec(size: DpSize): ListWidgetLayoutSpec {
    val isCompactWidth = size.width < 190.dp
    val isCompactHeight = size.height < 140.dp
    return ListWidgetLayoutSpec(
        isCompactWidth = isCompactWidth,
        isCompactHeight = isCompactHeight,
        showSubtitle = !isCompactHeight && size.width >= 190.dp,
        showSecondaryMeta = !isCompactWidth && !isCompactHeight,
        showStarToggle = size.width >= 175.dp,
        showSyncButton = size.width >= 260.dp && !isCompactHeight,
        showSettingsButton = size.width >= 165.dp,
        paddingDp = if (isCompactWidth || isCompactHeight) 10 else 14,
        rowVerticalPaddingDp = if (isCompactHeight) 7 else 10,
    )
}

fun resolveQuickAddLayoutMode(size: DpSize): QuickAddLayoutMode = when {
    size.height >= 100.dp && size.width >= 120.dp -> QuickAddLayoutMode.CARD
    size.width >= 210.dp -> QuickAddLayoutMode.WIDE_BAR
    size.width >= 120.dp -> QuickAddLayoutMode.COMPACT_PILL
    else -> QuickAddLayoutMode.ICON_ONLY
}

fun stableWidgetTaskItemId(taskId: String, completedSection: Boolean = false): Long {
    var h = 1125899906842597L
    for (ch in taskId) {
        h = 31L * h + ch.code.toLong()
    }
    if (completedSection) {
        h = h xor 0x5A5A_5A5A_5A5A_5A5AL
    }
    return (h and 0x7FFF_FFFF_FFFF_FFFFL).let { if (it == 0L) 1L else it }
}
