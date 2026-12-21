package `fun`.yunle.todo.widget

import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.dp
import `fun`.yunle.todo.data.DueDisplay
import `fun`.yunle.todo.data.TodoDateUtils
import `fun`.yunle.todo.data.TodoUiSnapshot
import `fun`.yunle.todo.data.model.MyDayDisplayMode
import `fun`.yunle.todo.data.model.TodoTaskItem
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

fun queryTasksForWidget(
    snapshot: TodoUiSnapshot,
    filterKey: String,
    showCompleted: Boolean,
    today: LocalDate = LocalDate.now(),
    maxActive: Int = 30,
    maxCompleted: Int = 10,
    myDayDisplayMode: MyDayDisplayMode = MyDayDisplayMode.INCLUDE_OVERDUE,
): WidgetTaskQueryResult {
    val view: ResolvedWidgetView
    val predicate: (TodoTaskItem) -> Boolean

    when {
        filterKey == "today" -> {
            view = ResolvedWidgetView(
                filterKey = "today",
                title = "我的一天",
                subtitle = TodoDateUtils.formatHeaderDate(today),
                isFallback = false,
                showListBadge = true,
            )
            predicate = { it.value.matchesMyDayMode(myDayDisplayMode, today) }
        }

        filterKey == "important" -> {
            view = ResolvedWidgetView(
                filterKey = "important",
                title = "重要",
                subtitle = null,
                isFallback = false,
                showListBadge = true,
            )
            predicate = { it.value.isImportant }
        }

        filterKey == "planned" -> {
            view = ResolvedWidgetView(
                filterKey = "planned",
                title = "计划中",
                subtitle = null,
                isFallback = false,
                showListBadge = true,
            )
            predicate = { !it.value.dueDateKey.isNullOrBlank() }
        }

        filterKey == "inbox" -> {
            view = ResolvedWidgetView(
                filterKey = "inbox",
                title = "收集箱",
                subtitle = null,
                isFallback = false,
                showListBadge = false,
            )
            predicate = { it.value.listId.isNullOrBlank() }
        }

        filterKey == "all" -> {
            view = ResolvedWidgetView(
                filterKey = "all",
                title = "全部待办",
                subtitle = null,
                isFallback = false,
                showListBadge = true,
            )
            predicate = { true }
        }

        filterKey.startsWith("list:") -> {
            val listId = filterKey.removePrefix("list:")
            val customList = snapshot.lists.firstOrNull { it.id == listId }
            if (customList != null) {
                view = ResolvedWidgetView(
                    filterKey = filterKey,
                    title = customList.value.title,
                    subtitle = null,
                    isFallback = false,
                    showListBadge = false,
                )
                predicate = { it.value.listId == listId }
            } else {
                view = ResolvedWidgetView(
                    filterKey = "all",
                    title = "全部待办",
                    subtitle = "原清单已删除 · 点设置重选",
                    isFallback = true,
                    showListBadge = true,
                )
                predicate = { true }
            }
        }

        else -> {
            view = ResolvedWidgetView(
                filterKey = "today",
                title = "我的一天",
                subtitle = TodoDateUtils.formatHeaderDate(today),
                isFallback = false,
                showListBadge = true,
            )
            predicate = { it.value.matchesMyDayMode(myDayDisplayMode, today) }
        }
    }

    val matching = snapshot.tasks.filter(predicate)
    val comparator = if (view.filterKey == "planned") {
        compareBy<TodoTaskItem> { it.value.dueDateKey ?: "9999-99-99" }
            .thenByDescending { it.value.isImportant }
            .thenByDescending { it.updatedAt }
    } else {
        compareByDescending<TodoTaskItem> { it.value.matchesMyDayMode(myDayDisplayMode, today) }
            .thenBy { it.value.dueDateKey ?: "9999-99-99" }
            .thenByDescending { it.value.isImportant }
            .thenByDescending { it.updatedAt }
    }

    val activeAll = matching.filter { !it.value.isCompleted }.sortedWith(comparator)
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
        rowVerticalPaddingDp = if (isCompactHeight) 3 else 5,
    )
}

fun resolveQuickAddLayoutMode(size: DpSize): QuickAddLayoutMode = when {
    size.height >= 100.dp && size.width >= 120.dp -> QuickAddLayoutMode.CARD
    size.width >= 210.dp -> QuickAddLayoutMode.WIDE_BAR
    size.width >= 120.dp -> QuickAddLayoutMode.COMPACT_PILL
    else -> QuickAddLayoutMode.ICON_ONLY
}
