package `fun`.yunle.todo

import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.dp
import `fun`.yunle.todo.data.DueTone
import `fun`.yunle.todo.data.TodoUiSnapshot
import `fun`.yunle.todo.data.model.MyDayDisplayMode
import `fun`.yunle.todo.data.model.TodoBody
import `fun`.yunle.todo.data.model.TodoChecklistItem
import `fun`.yunle.todo.data.model.TodoDateTime
import `fun`.yunle.todo.data.model.TodoImportance
import `fun`.yunle.todo.data.model.TodoListItem
import `fun`.yunle.todo.data.model.TodoListValue
import `fun`.yunle.todo.data.model.TodoStatus
import `fun`.yunle.todo.data.model.TodoTaskItem
import `fun`.yunle.todo.data.model.TodoTaskValue
import `fun`.yunle.todo.widget.MyDayAccentPreset
import `fun`.yunle.todo.widget.MyDayWidgetConfig
import `fun`.yunle.todo.widget.QuickAddLayoutMode
import `fun`.yunle.todo.widget.QuickAddWidgetConfig
import `fun`.yunle.todo.widget.TodoListWidgetConfig
import `fun`.yunle.todo.widget.WidgetOpacity
import `fun`.yunle.todo.widget.WidgetPrefsStore
import `fun`.yunle.todo.widget.WidgetThemeMode
import `fun`.yunle.todo.widget.formatTaskMeta
import `fun`.yunle.todo.widget.queryTasksForWidget
import `fun`.yunle.todo.widget.resolveListWidgetLayoutSpec
import `fun`.yunle.todo.widget.resolveQuickAddLayoutMode
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.time.LocalDate

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class TodoWidgetTest {

    private val today = LocalDate.of(2026, 12, 4)

    private fun makeList(id: String, title: String): TodoListItem = TodoListItem(
        id = id,
        version = 1,
        value = TodoListValue(title = title, rawJson = """{"title":"$title"}"""),
        updatedAt = "2026-12-04T09:00:00Z",
    )

    private fun makeTask(
        id: String,
        title: String,
        listId: String? = null,
        dueDateKey: String? = null,
        myDayDate: String? = null,
        important: Boolean = false,
        completed: Boolean = false,
        note: String? = null,
        checklist: List<TodoChecklistItem> = emptyList(),
        updatedAt: String = "2026-12-04T09:00:00Z",
    ): TodoTaskItem = TodoTaskItem(
        id = id,
        version = 1,
        value = TodoTaskValue(
            title = title,
            status = if (completed) TodoStatus.COMPLETED else TodoStatus.NOT_STARTED,
            listId = listId,
            importance = if (important) TodoImportance.HIGH else TodoImportance.NORMAL,
            body = note?.let { TodoBody(content = it) },
            dueDateTime = dueDateKey?.let { TodoDateTime(dateTime = "${it}T00:00:00") },
            myDayDate = myDayDate,
            checklistItems = checklist,
            rawJson = """{"title":"$title"}""",
        ),
        updatedAt = updatedAt,
    )

    @Test
    fun widgetPrefsStoreIsolatesAndClearsInstancesAndBumpsRevision() {
        val context = RuntimeEnvironment.getApplication()
        val startRev = WidgetPrefsStore.revision.value

        val listCfg1 = TodoListWidgetConfig(
            filterKey = "list:work",
            showCompleted = true,
            themeMode = WidgetThemeMode.DARK,
            opacity = WidgetOpacity.HIGH,
        )
        val listCfg2 = TodoListWidgetConfig(
            filterKey = "important",
            showCompleted = false,
            themeMode = WidgetThemeMode.LIGHT,
            opacity = WidgetOpacity.LOW,
        )
        val myDayCfg = MyDayWidgetConfig(
            showCompleted = true,
            themeMode = WidgetThemeMode.LIGHT,
            opacity = WidgetOpacity.MEDIUM,
            accentPreset = MyDayAccentPreset.TEAL,
        )
        val quickAddCfg = QuickAddWidgetConfig(
            filterKey = "inbox",
            themeMode = WidgetThemeMode.DARK,
            opacity = WidgetOpacity.HIGH,
        )

        WidgetPrefsStore.saveListConfig(context, 101, listCfg1)
        WidgetPrefsStore.saveListConfig(context, 102, listCfg2)
        WidgetPrefsStore.saveMyDayConfig(context, 103, myDayCfg)
        WidgetPrefsStore.saveQuickAddConfig(context, 104, quickAddCfg)

        assertEquals(startRev + 4L, WidgetPrefsStore.revision.value)
        assertEquals(listCfg1, WidgetPrefsStore.getListConfig(context, 101))
        assertEquals(listCfg2, WidgetPrefsStore.getListConfig(context, 102))
        assertEquals(myDayCfg, WidgetPrefsStore.getMyDayConfig(context, 103))
        assertEquals(quickAddCfg, WidgetPrefsStore.getQuickAddConfig(context, 104))

        WidgetPrefsStore.clear(context, 101)
        assertEquals(startRev + 5L, WidgetPrefsStore.revision.value)
        assertEquals(TodoListWidgetConfig(), WidgetPrefsStore.getListConfig(context, 101))
        assertEquals(listCfg2, WidgetPrefsStore.getListConfig(context, 102))
    }

    @Test
    fun queryTasksForWidgetFiltersAndSortsSmartViewsAndCustomList() {
        val workList = makeList("work", "工作")
        val lifeList = makeList("life", "生活")
        val tOverdue = makeTask("t1", "逾期工作", listId = "work", dueDateKey = "2026-12-02", important = false)
        val tTodayImp = makeTask("t2", "今日重要", listId = "life", dueDateKey = "2026-12-04", important = true)
        val tMyDayOnly = makeTask("t2b", "加入我的一天", listId = "work", dueDateKey = null, myDayDate = "2026-12-04", important = false)
        val tTomorrow = makeTask("t3", "明天计划", listId = "work", dueDateKey = "2026-12-05", important = true)
        val tInbox = makeTask("t4", "收件箱随记", listId = null, dueDateKey = null, important = false)
        val tCompleted = makeTask("t5", "已完成今日", listId = "work", dueDateKey = "2026-12-04", completed = true)

        val snapshot = TodoUiSnapshot(
            lists = listOf(workList, lifeList),
            tasks = listOf(tInbox, tTomorrow, tMyDayOnly, tTodayImp, tOverdue, tCompleted),
        )

        val todayRes = queryTasksForWidget(snapshot, "today", showCompleted = false, today = today)
        assertEquals("我的一天", todayRes.view.title)
        assertFalse(todayRes.view.isFallback)
        assertTrue(todayRes.view.showListBadge)
        assertEquals(listOf("t1", "t2", "t2b"), todayRes.activeTasks.map { it.id })
        assertEquals(3, todayRes.totalActiveCount)
        assertTrue(todayRes.completedTasks.isEmpty())

        val importantRes = queryTasksForWidget(snapshot, "important", showCompleted = false, today = today)
        assertEquals("重要", importantRes.view.title)
        assertEquals(listOf("t2", "t3"), importantRes.activeTasks.map { it.id })

        val plannedRes = queryTasksForWidget(snapshot, "planned", showCompleted = false, today = today)
        assertEquals("计划中", plannedRes.view.title)
        assertEquals(listOf("t1", "t2", "t3"), plannedRes.activeTasks.map { it.id })

        val inboxRes = queryTasksForWidget(snapshot, "inbox", showCompleted = false, today = today)
        assertEquals("收集箱", inboxRes.view.title)
        assertFalse(inboxRes.view.showListBadge)
        assertEquals(listOf("t4"), inboxRes.activeTasks.map { it.id })

        val allRes = queryTasksForWidget(snapshot, "all", showCompleted = false, today = today)
        assertEquals(5, allRes.totalActiveCount)
        assertEquals(listOf("t1", "t2", "t2b", "t3", "t4"), allRes.activeTasks.map { it.id })

        val workRes = queryTasksForWidget(snapshot, "list:work", showCompleted = true, today = today)
        assertEquals("工作", workRes.view.title)
        assertFalse(workRes.view.showListBadge)
        assertEquals(listOf("t1", "t2b", "t3"), workRes.activeTasks.map { it.id })
        assertEquals(listOf("t5"), workRes.completedTasks.map { it.id })
    }

    @Test
    fun queryTasksForWidgetFallsBackWhenCustomListDeleted() {
        val snapshot = TodoUiSnapshot(
            lists = emptyList(),
            tasks = listOf(makeTask("t1", "保留待办")),
        )
        val res = queryTasksForWidget(snapshot, "list:deleted-id", showCompleted = false, today = today)
        assertTrue(res.view.isFallback)
        assertEquals("all", res.view.filterKey)
        assertEquals("全部待办", res.view.title)
        assertTrue(res.view.subtitle?.contains("已删除") == true)
        assertEquals(1, res.activeTasks.size)
    }

    @Test
    fun queryTasksForWidgetRespectsShowCompletedAndCaps() {
        val tasks = (1..40).map { idx ->
            makeTask(
                id = "a$idx",
                title = "待办 $idx",
                updatedAt = "2026-12-04T10:${idx.toString().padStart(2, '0')}:00Z",
            )
        } + (1..15).map { idx ->
            makeTask(
                id = "c$idx",
                title = "完成 $idx",
                completed = true,
                updatedAt = "2026-12-04T09:${idx.toString().padStart(2, '0')}:00Z",
            )
        }
        val snapshot = TodoUiSnapshot(tasks = tasks)

        val hiddenCompleted = queryTasksForWidget(snapshot, "all", showCompleted = false, today = today)
        assertEquals(40, hiddenCompleted.totalActiveCount)
        assertEquals(30, hiddenCompleted.activeTasks.size)
        assertTrue(hiddenCompleted.completedTasks.isEmpty())

        val shownCompleted = queryTasksForWidget(snapshot, "all", showCompleted = true, today = today)
        assertEquals(30, shownCompleted.activeTasks.size)
        assertEquals(10, shownCompleted.completedTasks.size)
    }

    @Test
    fun queryTasksForWidgetRespectsMyDayDisplayModes() {
        val today = java.time.LocalDate.of(2026, 12, 21)
        val snapshot = TodoUiSnapshot(
            tasks = listOf(
                makeTask(id = "manual", title = "手动", myDayDate = "2026-12-21"),
                makeTask(id = "dueToday", title = "今日", dueDateKey = "2026-12-21"),
                makeTask(id = "overdue", title = "逾期", dueDateKey = "2026-12-20"),
                makeTask(id = "future", title = "未来", dueDateKey = "2026-12-22"),
            ),
        )

        val includeAll = queryTasksForWidget(snapshot, "today", showCompleted = false, today = today, myDayDisplayMode = MyDayDisplayMode.INCLUDE_OVERDUE)
        assertEquals(setOf("manual", "dueToday", "overdue"), includeAll.activeTasks.map { it.id }.toSet())

        val todayOnly = queryTasksForWidget(snapshot, "today", showCompleted = false, today = today, myDayDisplayMode = MyDayDisplayMode.TODAY_ONLY)
        assertEquals(setOf("manual", "dueToday"), todayOnly.activeTasks.map { it.id }.toSet())

        val manualOnly = queryTasksForWidget(snapshot, "today", showCompleted = false, today = today, myDayDisplayMode = MyDayDisplayMode.MANUAL_ONLY)
        assertEquals(listOf("manual"), manualOnly.activeTasks.map { it.id })
    }

    @Test
    fun formatTaskMetaComputesDueChecklistListBadgeAndNote() {
        val workList = makeList("work", "工作")
        val task = makeTask(
            id = "t1",
            title = "提交报告",
            listId = "work",
            dueDateKey = "2026-12-03",
            note = "附带图表",
            checklist = listOf(
                TodoChecklistItem(displayName = "数据", isChecked = true),
                TodoChecklistItem(displayName = "排版", isChecked = false),
                TodoChecklistItem(displayName = "复核", isChecked = false),
            ),
        )
        val snapshot = TodoUiSnapshot(lists = listOf(workList), tasks = listOf(task))

        val withBadge = formatTaskMeta(task, snapshot, showListBadge = true, today = today)
        assertEquals("昨天", withBadge.dueDisplay?.label)
        assertEquals(DueTone.OVERDUE, withBadge.dueDisplay?.tone)
        assertEquals("1/3", withBadge.checklistLabel)
        assertEquals("工作", withBadge.listName)
        assertTrue(withBadge.hasNote)
        assertFalse(withBadge.isEmpty)

        val withoutBadge = formatTaskMeta(task, snapshot, showListBadge = false, today = today)
        assertNull(withoutBadge.listName)
        assertEquals("1/3", withoutBadge.checklistLabel)
    }

    @Test
    fun quickAddResolveDefaultsMapsAllFilters() {
        assertEquals(
            QuickAddDefaults(inMyDay = true, dueToday = true, important = false, listId = null),
            QuickAddActivity.resolveDefaultsForFilterKey("today"),
        )
        assertEquals(
            QuickAddDefaults(inMyDay = false, dueToday = true, important = false, listId = null),
            QuickAddActivity.resolveDefaultsForFilterKey("planned"),
        )
        assertEquals(
            QuickAddDefaults(inMyDay = false, dueToday = false, important = true, listId = null),
            QuickAddActivity.resolveDefaultsForFilterKey("important"),
        )
        assertEquals(
            QuickAddDefaults(inMyDay = false, dueToday = false, important = false, listId = null),
            QuickAddActivity.resolveDefaultsForFilterKey("inbox"),
        )
        assertEquals(
            QuickAddDefaults(inMyDay = false, dueToday = false, important = false, listId = null),
            QuickAddActivity.resolveDefaultsForFilterKey("all"),
        )
        assertEquals(
            QuickAddDefaults(inMyDay = false, dueToday = false, important = false, listId = "work-123"),
            QuickAddActivity.resolveDefaultsForFilterKey("list:work-123"),
        )
    }

    @Test
    fun responsiveLayoutSpecsAdaptToFreeResizing() {
        val compactBoth = resolveListWidgetLayoutSpec(DpSize(120.dp, 90.dp))
        assertTrue(compactBoth.isCompactWidth)
        assertTrue(compactBoth.isCompactHeight)
        assertFalse(compactBoth.showSubtitle)
        assertFalse(compactBoth.showSecondaryMeta)
        assertFalse(compactBoth.showStarToggle)
        assertFalse(compactBoth.showSyncButton)
        assertFalse(compactBoth.showSettingsButton)
        assertEquals(10, compactBoth.paddingDp)

        val medium = resolveListWidgetLayoutSpec(DpSize(220.dp, 180.dp))
        assertFalse(medium.isCompactWidth)
        assertFalse(medium.isCompactHeight)
        assertTrue(medium.showSubtitle)
        assertTrue(medium.showSecondaryMeta)
        assertTrue(medium.showStarToggle)
        assertFalse(medium.showSyncButton)
        assertTrue(medium.showSettingsButton)
        assertEquals(14, medium.paddingDp)

        val wide = resolveListWidgetLayoutSpec(DpSize(300.dp, 220.dp))
        assertTrue(wide.showSyncButton)
        assertTrue(wide.showSecondaryMeta)

        assertEquals(QuickAddLayoutMode.ICON_ONLY, resolveQuickAddLayoutMode(DpSize(56.dp, 56.dp)))
        assertEquals(QuickAddLayoutMode.COMPACT_PILL, resolveQuickAddLayoutMode(DpSize(140.dp, 56.dp)))
        assertEquals(QuickAddLayoutMode.WIDE_BAR, resolveQuickAddLayoutMode(DpSize(240.dp, 56.dp)))
        assertEquals(QuickAddLayoutMode.CARD, resolveQuickAddLayoutMode(DpSize(150.dp, 120.dp)))
    }
}
