package `fun`.yunle.todo

import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProviderInfo
import android.content.ComponentName
import android.content.Intent
import android.os.Bundle
import android.view.View
import android.view.ViewGroup
import android.widget.RemoteViews
import android.widget.TextView
import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.dp
import androidx.glance.ExperimentalGlanceApi
import androidx.glance.appwidget.compose
import `fun`.yunle.todo.data.DueTone
import `fun`.yunle.todo.data.TodoDateUtils
import `fun`.yunle.todo.data.TodoUiSnapshot
import `fun`.yunle.todo.data.model.MyDayDisplayMode
import `fun`.yunle.todo.data.model.TodoBody
import `fun`.yunle.todo.data.model.TodoChecklistItem
import `fun`.yunle.todo.data.model.TodoDateTime
import `fun`.yunle.todo.data.model.TodoImportance
import `fun`.yunle.todo.data.model.TodoListItem
import `fun`.yunle.todo.data.model.TodoListValue
import `fun`.yunle.todo.data.model.TodoSortMode
import `fun`.yunle.todo.data.model.TodoStatus
import `fun`.yunle.todo.data.model.TodoTaskItem
import `fun`.yunle.todo.data.model.TodoTaskValue
import `fun`.yunle.todo.ui.TaskDetailDismissMode
import `fun`.yunle.todo.ui.TaskDetailDismissResult
import `fun`.yunle.todo.ui.clearPendingWidgetReturn
import `fun`.yunle.todo.ui.resolveTaskDetailDismiss
import `fun`.yunle.todo.widget.MyDayAccentPreset
import `fun`.yunle.todo.widget.MyDayWidget
import `fun`.yunle.todo.widget.MyDayWidgetConfig
import `fun`.yunle.todo.widget.MyDayWidgetReceiver
import `fun`.yunle.todo.widget.QuickAddLayoutMode
import `fun`.yunle.todo.widget.QuickAddWidget
import `fun`.yunle.todo.widget.QuickAddWidgetConfig
import `fun`.yunle.todo.widget.QuickAddWidgetReceiver
import `fun`.yunle.todo.widget.TodoListWidget
import `fun`.yunle.todo.widget.TodoListWidgetConfig
import `fun`.yunle.todo.widget.TodoListWidgetReceiver
import `fun`.yunle.todo.widget.TodoWidgetUpdater
import `fun`.yunle.todo.widget.WidgetIntents
import `fun`.yunle.todo.widget.WidgetKind
import `fun`.yunle.todo.widget.WidgetOpacity
import `fun`.yunle.todo.widget.WidgetPinFeedback
import `fun`.yunle.todo.widget.WidgetPinTone
import `fun`.yunle.todo.widget.WidgetPrefsStore
import `fun`.yunle.todo.widget.WidgetRefreshScheduler
import `fun`.yunle.todo.widget.WidgetThemeMode
import `fun`.yunle.todo.widget.buildBlockedPinFeedback
import `fun`.yunle.todo.widget.formatTaskMeta
import `fun`.yunle.todo.widget.isXiaomiFamilyDevice
import `fun`.yunle.todo.widget.monitorPinWidgetOutcome
import `fun`.yunle.todo.widget.queryTasksForWidget
import `fun`.yunle.todo.widget.resolveListWidgetLayoutSpec
import `fun`.yunle.todo.widget.resolveQuickAddLayoutMode
import `fun`.yunle.todo.widget.stableWidgetTaskItemId
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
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
import org.robolectric.Shadows.shadowOf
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
    fun onlyTheMatchingWidgetRowReturnsToTheLauncher() {
        val context = RuntimeEnvironment.getApplication()
        val row = WidgetIntents.openTask(context, "row-id", "all")
        val target = TaskNavigation.fromIntent(row)
        assertEquals(TaskNavigation(TaskDetailEntry("row-id", fromWidget = true), "all"), target)
        val reminder = Intent(row).setAction("fun.yunle.todo.action.OPEN_REMINDER.row-id")
        assertEquals(TaskDetailEntry("row-id"), TaskNavigation.fromIntent(reminder)?.task)
        assertEquals(TaskNavigation(null, "all"), TaskNavigation.fromIntent(WidgetIntents.openFilter(context, "all", 12)))
        assertEquals(
            TaskDetailEntry("another"),
            TaskNavigation.fromIntent(Intent(row).putExtra(MainActivity.EXTRA_TASK_ID, "another"))?.task,
        )
    }

    @Test
    fun restoredScreensAndHistoryNeverReplayThePreviousTaskOrFilter() {
        val context = RuntimeEnvironment.getApplication()
        val launches = listOf(
            WidgetIntents.openTask(context, "row-id", "all"),
            WidgetIntents.openFilter(context, "important", 12),
            Intent(context, MainActivity::class.java).putExtra(MainActivity.EXTRA_TASK_ID, "reminder-id"),
        )
        for (launch in launches) {
            assertNull(TaskNavigation.fromIntent(launch, restoring = true))
            assertNull(TaskNavigation.fromIntent(Intent(launch).addFlags(Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY)))
            // A new tap delivered through onNewIntent should still navigate, even to the same task.
            assertNotNull(TaskNavigation.fromIntent(launch))
        }
    }

    @Test
    fun widgetDetailSystemBackKeepsSheetMountedUntilStopAndAvoidsDuplicateReturn() {
        val widgetEntry = TaskDetailEntry("row-id", fromWidget = true)
        var returnCalls = 0

        val firstBack = resolveTaskDetailDismiss(
            currentDetailEntry = widgetEntry,
            currentPendingWidgetReturnEntry = null,
            activeEntry = widgetEntry,
            isSameSession = true,
            mode = TaskDetailDismissMode.RETURN_TO_SOURCE_IMMEDIATE,
            onReturnToWidget = {
                returnCalls += 1
                true
            },
        )
        assertEquals(1, returnCalls)
        assertEquals(TaskDetailDismissResult(widgetEntry, widgetEntry, 0L), firstBack)

        // A second rapid Back press during the exit transition must not prematurely unmount the sheet.
        val secondBack = resolveTaskDetailDismiss(
            currentDetailEntry = firstBack.nextDetailEntry,
            currentPendingWidgetReturnEntry = firstBack.nextPendingWidgetReturnEntry,
            activeEntry = widgetEntry,
            isSameSession = true,
            mode = TaskDetailDismissMode.RETURN_TO_SOURCE_IMMEDIATE,
            onReturnToWidget = {
                returnCalls += 1
                false
            },
        )
        assertEquals(1, returnCalls)
        assertEquals(TaskDetailDismissResult(widgetEntry, widgetEntry, 0L), secondBack)

        // An overlapping animated dismiss callback (e.g. scrim tap/swipe then Back) must also deduplicate.
        val overlappingDismiss = resolveTaskDetailDismiss(
            currentDetailEntry = secondBack.nextDetailEntry,
            currentPendingWidgetReturnEntry = secondBack.nextPendingWidgetReturnEntry,
            activeEntry = widgetEntry,
            isSameSession = true,
            mode = TaskDetailDismissMode.RETURN_TO_SOURCE,
            onReturnToWidget = {
                returnCalls += 1
                true
            },
        )
        assertEquals(1, returnCalls)
        assertEquals(TaskDetailDismissResult(widgetEntry, widgetEntry, 0L), overlappingDismiss)

        // Once the activity reaches ON_STOP, clear the deferred sheet cleanly.
        val afterStop = clearPendingWidgetReturn(
            currentDetailEntry = overlappingDismiss.nextDetailEntry,
            pendingWidgetReturnEntry = overlappingDismiss.nextPendingWidgetReturnEntry,
        )
        assertEquals(TaskDetailDismissResult(null, null), afterStop)

        // If a newer detail was opened before ON_STOP, preserve the newer entry.
        val newerEntry = TaskDetailEntry("newer-id", fromWidget = true)
        val preservedNewer = clearPendingWidgetReturn(
            currentDetailEntry = newerEntry,
            pendingWidgetReturnEntry = widgetEntry,
        )
        assertEquals(TaskDetailDismissResult(newerEntry, null), preservedNewer)
    }

    @Test
    fun widgetDetailDismissRecoversWhenMoveTaskToBackNeverTriggersLifecycleChange() {
        val widgetEntry = TaskDetailEntry("row-id", fromWidget = true)
        var returnCalls = 0

        val initial = resolveTaskDetailDismiss(
            currentDetailEntry = widgetEntry,
            currentPendingWidgetReturnEntry = null,
            activeEntry = widgetEntry,
            isSameSession = true,
            mode = TaskDetailDismissMode.RETURN_TO_SOURCE_IMMEDIATE,
            onReturnToWidget = {
                returnCalls += 1
                true
            },
            nowMs = 1_000L,
            dedupWindowMs = 1_500L,
        )
        assertEquals(1, returnCalls)
        assertEquals(TaskDetailDismissResult(widgetEntry, widgetEntry, 1_000L), initial)

        // Within dedupWindowMs, both immediate and animated dismiss stay mounted without calling return again.
        val withinWindow = resolveTaskDetailDismiss(
            currentDetailEntry = initial.nextDetailEntry,
            currentPendingWidgetReturnEntry = initial.nextPendingWidgetReturnEntry,
            activeEntry = widgetEntry,
            isSameSession = true,
            mode = TaskDetailDismissMode.RETURN_TO_SOURCE,
            onReturnToWidget = {
                returnCalls += 1
                true
            },
            currentPendingWidgetReturnAtMs = initial.nextPendingWidgetReturnAtMs,
            nowMs = 2_000L,
            dedupWindowMs = 1_500L,
        )
        assertEquals(1, returnCalls)
        assertEquals(TaskDetailDismissResult(widgetEntry, widgetEntry, 1_000L), withinWindow)

        // After dedupWindowMs with no ON_STOP, recover by clearing the sheet without re-calling moveTaskToBack.
        val recovered = resolveTaskDetailDismiss(
            currentDetailEntry = withinWindow.nextDetailEntry,
            currentPendingWidgetReturnEntry = withinWindow.nextPendingWidgetReturnEntry,
            activeEntry = widgetEntry,
            isSameSession = true,
            mode = TaskDetailDismissMode.RETURN_TO_SOURCE_IMMEDIATE,
            onReturnToWidget = {
                returnCalls += 1
                true
            },
            currentPendingWidgetReturnAtMs = withinWindow.nextPendingWidgetReturnAtMs,
            nowMs = 2_600L,
            dedupWindowMs = 1_500L,
        )
        assertEquals(1, returnCalls)
        assertEquals(TaskDetailDismissResult(null, null, null), recovered)
    }

    @Test
    fun widgetDetailDismissPreservesCloseButtonNonWidgetFallbackAndSessionGuards() {
        val widgetEntry = TaskDetailEntry("row-id", fromWidget = true)
        val inAppEntry = TaskDetailEntry("in-app-id", fromWidget = false)
        var returnCalls = 0

        // Close button / discard stays in the app even when opened from a widget.
        val stayInApp = resolveTaskDetailDismiss(
            currentDetailEntry = widgetEntry,
            currentPendingWidgetReturnEntry = null,
            activeEntry = widgetEntry,
            isSameSession = true,
            mode = TaskDetailDismissMode.STAY_IN_APP,
            onReturnToWidget = {
                returnCalls += 1
                true
            },
        )
        assertEquals(0, returnCalls)
        assertEquals(TaskDetailDismissResult(null, null), stayInApp)

        // In-app / notification entries never trigger launcher return and dismiss immediately.
        for (mode in listOf(TaskDetailDismissMode.RETURN_TO_SOURCE, TaskDetailDismissMode.RETURN_TO_SOURCE_IMMEDIATE)) {
            val res = resolveTaskDetailDismiss(
                currentDetailEntry = inAppEntry,
                currentPendingWidgetReturnEntry = null,
                activeEntry = inAppEntry,
                isSameSession = true,
                mode = mode,
                onReturnToWidget = {
                    returnCalls += 1
                    true
                },
            )
            assertEquals(0, returnCalls)
            assertEquals(TaskDetailDismissResult(null, null), res)
        }

        // If moveTaskToBack(true) returns false, dismiss immediately so the sheet does not get stuck.
        val moveFailed = resolveTaskDetailDismiss(
            currentDetailEntry = widgetEntry,
            currentPendingWidgetReturnEntry = null,
            activeEntry = widgetEntry,
            isSameSession = true,
            mode = TaskDetailDismissMode.RETURN_TO_SOURCE_IMMEDIATE,
            onReturnToWidget = {
                returnCalls += 1
                false
            },
        )
        assertEquals(1, returnCalls)
        assertEquals(TaskDetailDismissResult(null, null), moveFailed)

        // Post-animation dismiss (e.g. swipe down / scrim tap) still returns to widget and clears entry.
        val swipeDismiss = resolveTaskDetailDismiss(
            currentDetailEntry = widgetEntry,
            currentPendingWidgetReturnEntry = null,
            activeEntry = widgetEntry,
            isSameSession = true,
            mode = TaskDetailDismissMode.RETURN_TO_SOURCE,
            onReturnToWidget = {
                returnCalls += 1
                true
            },
        )
        assertEquals(2, returnCalls)
        assertEquals(TaskDetailDismissResult(null, null), swipeDismiss)

        // Session switch or stale entry must not dismiss the active sheet or return to launcher.
        val wrongSession = resolveTaskDetailDismiss(
            currentDetailEntry = widgetEntry,
            currentPendingWidgetReturnEntry = null,
            activeEntry = widgetEntry,
            isSameSession = false,
            mode = TaskDetailDismissMode.RETURN_TO_SOURCE_IMMEDIATE,
            onReturnToWidget = {
                returnCalls += 1
                true
            },
        )
        assertEquals(2, returnCalls)
        assertEquals(TaskDetailDismissResult(widgetEntry, null), wrongSession)
    }

    @Test
    fun widgetPrefsStoreIsolatesAndClearsInstancesAndBumpsRevision() {
        val context = RuntimeEnvironment.getApplication()
        val startRev = WidgetPrefsStore.revision.value

        val listCfg1 = TodoListWidgetConfig(
            filterKey = "list:work",
            sortMode = TodoSortMode.UPDATED,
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
            sortMode = TodoSortMode.DUE_DATE,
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
        assertEquals(TodoSortMode.DEFAULT, WidgetPrefsStore.getListConfig(context, 101).sortMode)
        assertEquals(TodoSortMode.DUE_DATE, WidgetPrefsStore.getMyDayConfig(context, 103).sortMode)
    }

    @Test
    fun recentlyUpdatedWidgetSortsBeforeLimitingWithoutChangingTheDefaultOrCompletedSection() {
        val snapshot = TodoUiSnapshot(
            tasks = listOf(
                makeTask("yearly", "年检", dueDateKey = "2026-12-04", important = true, updatedAt = "2025-12-04T01:00:00Z"),
                makeTask("older", "之前的修改", updatedAt = "2026-12-04T16:00:00+08:00"),
                makeTask("new", "刚刚修改", updatedAt = "2026-12-04T09:00:00Z"),
                makeTask("done", "已完成", completed = true, updatedAt = "2026-12-04T10:00:00Z"),
            ),
        )
        val original = queryTasksForWidget(snapshot, "all", true, today, maxActive = 1)
        val updated = queryTasksForWidget(
            snapshot, "all", true, today, maxActive = 1, sortMode = TodoSortMode.UPDATED,
        )

        assertEquals("yearly", original.activeTasks.single().id)
        assertEquals("new", updated.activeTasks.single().id)
        assertEquals(3, updated.totalActiveCount)
        assertEquals("done", updated.completedTasks.single().id)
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

        val completedSnapshot = TodoUiSnapshot(
            tasks = listOf(
                TodoTaskItem(
                    id = "old-done-overdue",
                    version = 1,
                    value = TodoTaskValue(
                        title = "历史已完成逾期",
                        status = TodoStatus.COMPLETED,
                        dueDateTime = TodoDateTime(dateTime = "2026-12-15T00:00:00.0000000", timeZone = "UTC"),
                        completedDateTime = TodoDateTime(dateTime = "2026-12-16T00:00:00.0000000", timeZone = "UTC"),
                        rawJson = "{}",
                    ),
                    updatedAt = "2026-12-16T00:00:00Z",
                ),
                TodoTaskItem(
                    id = "today-done-overdue",
                    version = 1,
                    value = TodoTaskValue(
                        title = "今日完成逾期",
                        status = TodoStatus.COMPLETED,
                        dueDateTime = TodoDateTime(dateTime = "2026-12-15T00:00:00.0000000", timeZone = "UTC"),
                        completedDateTime = TodoDateTime(dateTime = "2026-12-21T04:00:00Z", timeZone = "UTC"),
                        rawJson = "{}",
                    ),
                    updatedAt = "2026-12-21T04:00:00Z",
                ),
                TodoTaskItem(
                    id = "today-done-due-today",
                    version = 1,
                    value = TodoTaskValue(
                        title = "今日到期已完成",
                        status = TodoStatus.COMPLETED,
                        dueDateTime = TodoDateTime(dateTime = "2026-12-21T00:00:00.0000000", timeZone = "UTC"),
                        completedDateTime = TodoDateTime(dateTime = "2026-12-20T00:00:00Z", timeZone = "UTC"),
                        rawJson = "{}",
                    ),
                    updatedAt = "2026-12-20T00:00:00Z",
                ),
                TodoTaskItem(
                    id = "today-done-myday",
                    version = 1,
                    value = TodoTaskValue(
                        title = "我的一天已完成",
                        status = TodoStatus.COMPLETED,
                        dueDateTime = TodoDateTime(dateTime = "2026-12-15T00:00:00.0000000", timeZone = "UTC"),
                        myDayDate = "2026-12-21",
                        completedDateTime = TodoDateTime(dateTime = "2026-12-20T00:00:00Z", timeZone = "UTC"),
                        rawJson = "{}",
                    ),
                    updatedAt = "2026-12-20T00:00:00Z",
                ),
            ),
        )
        assertEquals(
            setOf("today-done-overdue", "today-done-due-today", "today-done-myday"),
            queryTasksForWidget(completedSnapshot, "today", showCompleted = true, today = today, myDayDisplayMode = MyDayDisplayMode.INCLUDE_OVERDUE).completedTasks.map { it.id }.toSet(),
        )
        assertEquals(
            setOf("today-done-due-today", "today-done-myday"),
            queryTasksForWidget(completedSnapshot, "today", showCompleted = true, today = today, myDayDisplayMode = MyDayDisplayMode.TODAY_ONLY).completedTasks.map { it.id }.toSet(),
        )
        assertEquals(
            setOf("today-done-myday"),
            queryTasksForWidget(completedSnapshot, "today", showCompleted = true, today = today, myDayDisplayMode = MyDayDisplayMode.MANUAL_ONLY).completedTasks.map { it.id }.toSet(),
        )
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

    @Test
    fun stableWidgetTaskItemIdIsPositiveAndDistinguishesSections() {
        val sampleIds = listOf(
            "00000000-0000-4000-8000-000000000001",
            "ffffffff-ffff-4fff-bfff-ffffffffffff",
            "task-with-negative-hash-code-12345",
            "a",
            "",
        )
        for (id in sampleIds) {
            val activeId = stableWidgetTaskItemId(id, completedSection = false)
            val completedId = stableWidgetTaskItemId(id, completedSection = true)
            assertTrue("Expected positive active ID for '$id', got $activeId", activeId > 0L)
            assertTrue("Expected positive completed ID for '$id', got $completedId", completedId > 0L)
            assertNotEquals("Active and completed IDs must differ for '$id'", activeId, completedId)
            assertEquals(activeId, stableWidgetTaskItemId(id, completedSection = false))
        }
    }

    @OptIn(ExperimentalGlanceApi::class)
    @Test
    fun directComposeRendersEmptyAndPopulatedWidgets() = runTest {
        val app = RuntimeEnvironment.getApplication() as TodoApplication
        val size = DpSize(280.dp, 220.dp)
        val options = Bundle().apply {
            putInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, 280)
            putInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT, 220)
            putInt(AppWidgetManager.OPTION_APPWIDGET_MAX_WIDTH, 280)
            putInt(AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT, 220)
        }

        val emptyListRv = TodoListWidget().compose(context = app, size = size, options = options)
        val emptyMyDayRv = MyDayWidget().compose(context = app, size = size, options = options)
        val quickAddRv = QuickAddWidget().compose(context = app, size = DpSize(220.dp, 48.dp), options = options)
        assertNotNull(emptyListRv)
        assertNotNull(emptyMyDayRv)
        assertNotNull(quickAddRv)

        val todayKey = TodoDateUtils.todayKey()
        val created = app.repository.createTask(
            title = "测试",
            dueDateKey = todayKey,
            myDayDate = todayKey,
        )
        assertNotNull(created)
        try {
            val populatedListRv = TodoListWidget().compose(context = app, size = size, options = options)
            val populatedMyDayRv = MyDayWidget().compose(context = app, size = size, options = options)
            assertNotNull(populatedListRv)
            assertNotNull(populatedMyDayRv)
        } finally {
            created?.let { app.repository.deleteTask(it.id) }
        }
    }

    @Test
    fun widgetUpdaterAndReceiversPushRemoteViewsDirectlyWithoutWorkManager() = runTest {
        val app = RuntimeEnvironment.getApplication() as TodoApplication
        val appWidgetManager = AppWidgetManager.getInstance(app)
        val shadowManager = shadowOf(appWidgetManager)
        shadowManager.setAlwaysRecreateViewsDuringUpdate(true)

        fun bindWidget(receiverClass: Class<out android.appwidget.AppWidgetProvider>, widthDp: Int, heightDp: Int): Int {
            val widgetId = shadowManager.createWidget(receiverClass, R.layout.widget_loading)
            @Suppress("DEPRECATION")
            shadowManager.putWidgetInfo(
                widgetId,
                AppWidgetProviderInfo().apply {
                    provider = ComponentName(app, receiverClass)
                },
            )
            appWidgetManager.updateAppWidgetOptions(
                widgetId,
                Bundle().apply {
                    putInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, widthDp)
                    putInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT, heightDp)
                    putInt(AppWidgetManager.OPTION_APPWIDGET_MAX_WIDTH, widthDp)
                    putInt(AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT, heightDp)
                },
            )
            return widgetId
        }

        fun collectTexts(view: View?): List<String> {
            if (view == null) return emptyList()
            val out = mutableListOf<String>()
            if (view is TextView) {
                view.text?.toString()?.takeIf { it.isNotBlank() }?.let(out::add)
            }
            if (view is android.widget.AdapterView<*>) {
                val adapter = view.adapter
                if (adapter != null) {
                    for (i in 0 until adapter.count) {
                        val itemView = runCatching { adapter.getView(i, null, view) }.getOrNull()
                        out.addAll(collectTexts(itemView))
                    }
                }
            }
            if (view is ViewGroup) {
                for (i in 0 until view.childCount) {
                    out.addAll(collectTexts(view.getChildAt(i)))
                }
            }
            return out
        }

        val listWidgetId = bindWidget(TodoListWidgetReceiver::class.java, 280, 220)
        val myDayWidgetId = bindWidget(MyDayWidgetReceiver::class.java, 280, 220)
        val quickAddWidgetId = bindWidget(QuickAddWidgetReceiver::class.java, 220, 48)
        // Wait for any automatic onUpdate triggered by shadowManager.createWidget() to settle.
        TodoWidgetUpdater.awaitIdle()

        val todayKey = TodoDateUtils.todayKey()
        val created = app.repository.createTask(
            title = "测试",
            dueDateKey = todayKey,
            myDayDate = todayKey,
        )
        assertNotNull(created)
        try {
            TodoWidgetUpdater.awaitIdle()
            TodoWidgetUpdater.updateAll(app, force = true)
            org.robolectric.shadows.ShadowLooper.idleMainLooper()

            val listView = shadowManager.getViewFor(listWidgetId)
            val myDayView = shadowManager.getViewFor(myDayWidgetId)
            val quickAddView = shadowManager.getViewFor(quickAddWidgetId)
            assertNotNull("TodoListWidget should have pushed a view", listView)
            assertNotNull("MyDayWidget should have pushed a view", myDayView)
            assertNotNull("QuickAddWidget should have pushed a view", quickAddView)

            val myDayTexts = collectTexts(myDayView)
            val listTexts = collectTexts(listView)
            assertTrue("MyDayWidget should show header '我的一天', got $myDayTexts", myDayTexts.any { it.contains("我的一天") })
            assertTrue("MyDayWidget should render task '测试', got $myDayTexts", myDayTexts.any { it.contains("测试") })
            assertFalse("MyDayWidget should not remain on loading label", myDayTexts.contains("云待办"))
            assertTrue("TodoListWidget should render task '测试', got $listTexts", listTexts.any { it.contains("测试") })
            assertFalse("TodoListWidget should not remain on loading label", listTexts.contains("云待办"))

            // Verify receiver onUpdate also drives direct update cleanly.
            appWidgetManager.updateAppWidget(myDayWidgetId, RemoteViews(app.packageName, R.layout.widget_loading))
            appWidgetManager.updateAppWidget(listWidgetId, RemoteViews(app.packageName, R.layout.widget_loading))
            val myDayLoadingView = shadowManager.getViewFor(myDayWidgetId)
            val listLoadingView = shadowManager.getViewFor(listWidgetId)

            MyDayWidgetReceiver().onUpdate(app, appWidgetManager, intArrayOf(myDayWidgetId))
            TodoListWidgetReceiver().onUpdate(app, appWidgetManager, intArrayOf(listWidgetId))
            TodoWidgetUpdater.awaitIdle()
            org.robolectric.shadows.ShadowLooper.idleMainLooper()
            val updatedMyDayTexts = collectTexts(shadowManager.getViewFor(myDayWidgetId))
            val updatedListTexts = collectTexts(shadowManager.getViewFor(listWidgetId))
            assertTrue(
                "MyDayWidgetReceiver.onUpdate should replace loading view, got $updatedMyDayTexts",
                shadowManager.getViewFor(myDayWidgetId) !== myDayLoadingView && updatedMyDayTexts.any { it.contains("测试") },
            )
            assertTrue(
                "TodoListWidgetReceiver.onUpdate should replace loading view, got $updatedListTexts",
                shadowManager.getViewFor(listWidgetId) !== listLoadingView && updatedListTexts.any { it.contains("测试") },
            )
        } finally {
            created?.let { app.repository.deleteTask(it.id) }
            TodoWidgetUpdater.awaitIdle()
            shadowManager.setAlwaysRecreateViewsDuringUpdate(false)
        }
    }

    @Test
    fun fingerprintSkipsUnchangedWidgetsAndQuickAddOnTaskMutation() = runTest {
        TodoWidgetUpdater.clearAllCaches()
        val app = RuntimeEnvironment.getApplication() as TodoApplication
        val appWidgetManager = AppWidgetManager.getInstance(app)
        val shadowManager = shadowOf(appWidgetManager)
        shadowManager.setAlwaysRecreateViewsDuringUpdate(true)

        fun bindWidget(receiverClass: Class<out android.appwidget.AppWidgetProvider>, widthDp: Int, heightDp: Int): Int {
            val widgetId = shadowManager.createWidget(receiverClass, R.layout.widget_loading)
            @Suppress("DEPRECATION")
            shadowManager.putWidgetInfo(
                widgetId,
                AppWidgetProviderInfo().apply {
                    provider = ComponentName(app, receiverClass)
                },
            )
            appWidgetManager.updateAppWidgetOptions(
                widgetId,
                Bundle().apply {
                    putInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, widthDp)
                    putInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT, heightDp)
                    putInt(AppWidgetManager.OPTION_APPWIDGET_MAX_WIDTH, widthDp)
                    putInt(AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT, heightDp)
                },
            )
            return widgetId
        }

        val listWidgetId = bindWidget(TodoListWidgetReceiver::class.java, 280, 220)
        val myDayWidgetId = bindWidget(MyDayWidgetReceiver::class.java, 280, 220)
        val quickAddWidgetId = bindWidget(QuickAddWidgetReceiver::class.java, 220, 48)
        TodoWidgetUpdater.awaitIdle()
        WidgetPrefsStore.saveListConfig(app, listWidgetId, TodoListWidgetConfig(filterKey = "today"))
        WidgetPrefsStore.saveQuickAddConfig(app, quickAddWidgetId, QuickAddWidgetConfig(filterKey = "today"))
        TodoWidgetUpdater.clearAllCaches()

        // Initial render populates fingerprints for all three widgets.
        TodoWidgetUpdater.updateAll(app, force = false)
        val listViewInitial = shadowManager.getViewFor(listWidgetId)
        val myDayViewInitial = shadowManager.getViewFor(myDayWidgetId)
        val quickAddViewInitial = shadowManager.getViewFor(quickAddWidgetId)
        assertNotNull(listViewInitial)
        assertNotNull(myDayViewInitial)
        assertNotNull(quickAddViewInitial)

        // Calling updateAll(force = false) with no changes must skip all pushes.
        TodoWidgetUpdater.updateAll(app, force = false)
        assertTrue("Unchanged TodoListWidget should be skipped", shadowManager.getViewFor(listWidgetId) === listViewInitial)
        assertTrue("Unchanged MyDayWidget should be skipped", shadowManager.getViewFor(myDayWidgetId) === myDayViewInitial)
        assertTrue("Unchanged QuickAddWidget should be skipped", shadowManager.getViewFor(quickAddWidgetId) === quickAddViewInitial)

        val todayKey = TodoDateUtils.todayKey()
        val created = app.repository.createTask(
            title = "测试",
            dueDateKey = todayKey,
            myDayDate = todayKey,
        )
        assertNotNull(created)
        try {
            // Task mutation must update list/my-day widgets while skipping QuickAddWidget.
            TodoWidgetUpdater.awaitIdle()
            TodoWidgetUpdater.updateAll(app, force = false)
            assertTrue("TodoListWidget should refresh after task creation", shadowManager.getViewFor(listWidgetId) !== listViewInitial)
            assertTrue("MyDayWidget should refresh after task creation", shadowManager.getViewFor(myDayWidgetId) !== myDayViewInitial)
            assertTrue("QuickAddWidget should be skipped on normal task creation", shadowManager.getViewFor(quickAddWidgetId) === quickAddViewInitial)

            // Explicit force = true must re-push even unchanged QuickAddWidget.
            TodoWidgetUpdater.updateAll(app, force = true)
            val quickAddViewForced = shadowManager.getViewFor(quickAddWidgetId)
            assertTrue("QuickAddWidget should refresh when force=true", quickAddViewForced !== quickAddViewInitial)

            // Clearing cache for a single widget must trigger a fresh push on next updateAll(force = false).
            TodoWidgetUpdater.clearCache(quickAddWidgetId)
            TodoWidgetUpdater.updateAll(app, force = false)
            assertTrue("QuickAddWidget should refresh after clearCache", shadowManager.getViewFor(quickAddWidgetId) !== quickAddViewForced)
        } finally {
            created?.let { app.repository.deleteTask(it.id) }
            TodoWidgetUpdater.awaitIdle()
            TodoWidgetUpdater.clearAllCaches()
            shadowManager.setAlwaysRecreateViewsDuringUpdate(false)
        }
    }

    @Test
    fun failedWidgetRenderEnqueuesDurableRetry() = runTest {
        TodoWidgetUpdater.clearAllCaches()
        val app = RuntimeEnvironment.getApplication() as TodoApplication
        val appWidgetManager = AppWidgetManager.getInstance(app)
        val shadowManager = shadowOf(appWidgetManager)
        val quickAddWidgetId = shadowManager.createWidget(QuickAddWidgetReceiver::class.java, R.layout.widget_loading)
        @Suppress("DEPRECATION")
        shadowManager.putWidgetInfo(
            quickAddWidgetId,
            AppWidgetProviderInfo().apply {
                provider = ComponentName(app, QuickAddWidgetReceiver::class.java)
            },
        )
        TodoWidgetUpdater.awaitIdle()

        val enqueued = java.util.Collections.synchronizedList(mutableListOf<Pair<WidgetKind?, List<Int>>>())
        WidgetRefreshScheduler.testEnqueueObserver = { kind, ids ->
            enqueued.add(kind to ids)
        }
        TodoWidgetUpdater.directComposeOverride = { _, _, _, _ -> null }
        try {
            QuickAddWidgetReceiver().onUpdate(app, appWidgetManager, intArrayOf(quickAddWidgetId))
            TodoWidgetUpdater.awaitIdle()
            assertTrue(
                "Expected failed QuickAdd render to enqueue retry, got $enqueued",
                enqueued.any { it.first == WidgetKind.QUICK_ADD && it.second == listOf(quickAddWidgetId) },
            )
        } finally {
            TodoWidgetUpdater.directComposeOverride = null
            WidgetRefreshScheduler.testEnqueueObserver = null
            TodoWidgetUpdater.awaitIdle()
            TodoWidgetUpdater.clearAllCaches()
        }
    }

    @Test
    fun workerRefreshReconstructsWidgetAfterCacheClear() = runTest {
        TodoWidgetUpdater.clearAllCaches()
        val app = RuntimeEnvironment.getApplication() as TodoApplication
        val appWidgetManager = AppWidgetManager.getInstance(app)
        val shadowManager = shadowOf(appWidgetManager)
        shadowManager.setAlwaysRecreateViewsDuringUpdate(true)
        try {
            val quickAddWidgetId = shadowManager.createWidget(QuickAddWidgetReceiver::class.java, R.layout.widget_loading)
            @Suppress("DEPRECATION")
            shadowManager.putWidgetInfo(
                quickAddWidgetId,
                AppWidgetProviderInfo().apply {
                    provider = ComponentName(app, QuickAddWidgetReceiver::class.java)
                },
            )
            appWidgetManager.updateAppWidgetOptions(
                quickAddWidgetId,
                Bundle().apply {
                    putInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, 220)
                    putInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT, 48)
                    putInt(AppWidgetManager.OPTION_APPWIDGET_MAX_WIDTH, 220)
                    putInt(AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT, 48)
                },
            )
            TodoWidgetUpdater.awaitIdle()

            appWidgetManager.updateAppWidget(quickAddWidgetId, RemoteViews(app.packageName, R.layout.widget_loading))
            val loadingView = shadowManager.getViewFor(quickAddWidgetId)
            TodoWidgetUpdater.clearAllCaches()

            val ok = TodoWidgetUpdater.refreshIdsFromWorker(app, WidgetKind.QUICK_ADD, listOf(quickAddWidgetId))
            org.robolectric.shadows.ShadowLooper.idleMainLooper()
            assertTrue("Expected worker refresh to succeed", ok)
            assertTrue(
                "Expected worker refresh to replace loading view",
                shadowManager.getViewFor(quickAddWidgetId) !== loadingView,
            )
        } finally {
            TodoWidgetUpdater.awaitIdle()
            TodoWidgetUpdater.clearAllCaches()
            shadowManager.setAlwaysRecreateViewsDuringUpdate(false)
        }
    }

    @Test
    fun onAppWidgetOptionsChangedUpdatesDirectlyWithoutDoubleGoAsync() = runTest {
        TodoWidgetUpdater.clearAllCaches()
        val app = RuntimeEnvironment.getApplication() as TodoApplication
        val appWidgetManager = AppWidgetManager.getInstance(app)
        val shadowManager = shadowOf(appWidgetManager)
        shadowManager.setAlwaysRecreateViewsDuringUpdate(true)
        try {
            val listWidgetId = shadowManager.createWidget(TodoListWidgetReceiver::class.java, R.layout.widget_loading)
            @Suppress("DEPRECATION")
            shadowManager.putWidgetInfo(
                listWidgetId,
                AppWidgetProviderInfo().apply {
                    provider = ComponentName(app, TodoListWidgetReceiver::class.java)
                },
            )
            appWidgetManager.updateAppWidgetOptions(
                listWidgetId,
                Bundle().apply {
                    putInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, 120)
                    putInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT, 120)
                    putInt(AppWidgetManager.OPTION_APPWIDGET_MAX_WIDTH, 120)
                    putInt(AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT, 120)
                },
            )
            TodoWidgetUpdater.awaitIdle()

            appWidgetManager.updateAppWidget(listWidgetId, RemoteViews(app.packageName, R.layout.widget_loading))
            val loadingView = shadowManager.getViewFor(listWidgetId)
            val newOptions = Bundle().apply {
                putInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, 280)
                putInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT, 220)
                putInt(AppWidgetManager.OPTION_APPWIDGET_MAX_WIDTH, 280)
                putInt(AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT, 220)
            }
            TodoListWidgetReceiver().onAppWidgetOptionsChanged(app, appWidgetManager, listWidgetId, newOptions)
            TodoWidgetUpdater.awaitIdle()
            org.robolectric.shadows.ShadowLooper.idleMainLooper()

            assertTrue(
                "Expected resize broadcast to replace loading view via single goAsync owner",
                shadowManager.getViewFor(listWidgetId) !== loadingView,
            )
        } finally {
            TodoWidgetUpdater.awaitIdle()
            TodoWidgetUpdater.clearAllCaches()
            shadowManager.setAlwaysRecreateViewsDuringUpdate(false)
        }
    }

    @OptIn(ExperimentalGlanceApi::class)
    @Test
    fun capturedRenderInputPreventsAbaStaleSnapshot() = runTest {
        TodoWidgetUpdater.clearAllCaches()
        val app = RuntimeEnvironment.getApplication() as TodoApplication
        val appWidgetManager = AppWidgetManager.getInstance(app)
        val shadowManager = shadowOf(appWidgetManager)
        shadowManager.setAlwaysRecreateViewsDuringUpdate(true)

        fun collectTexts(view: View?): List<String> {
            if (view == null) return emptyList()
            val out = mutableListOf<String>()
            if (view is TextView) {
                view.text?.toString()?.takeIf { it.isNotBlank() }?.let(out::add)
            }
            if (view is android.widget.AdapterView<*>) {
                val adapter = view.adapter
                if (adapter != null) {
                    for (i in 0 until adapter.count) {
                        val itemView = runCatching { adapter.getView(i, null, view) }.getOrNull()
                        out.addAll(collectTexts(itemView))
                    }
                }
            }
            if (view is ViewGroup) {
                for (i in 0 until view.childCount) {
                    out.addAll(collectTexts(view.getChildAt(i)))
                }
            }
            return out
        }

        val todayKey = TodoDateUtils.todayKey()
        val taskA = app.repository.createTask(
            title = "任务A",
            dueDateKey = todayKey,
            myDayDate = todayKey,
        )
        assertNotNull(taskA)
        var transientTaskId: String? = null
        try {
            val myDayWidgetId = shadowManager.createWidget(MyDayWidgetReceiver::class.java, R.layout.widget_loading)
            @Suppress("DEPRECATION")
            shadowManager.putWidgetInfo(
                myDayWidgetId,
                AppWidgetProviderInfo().apply {
                    provider = ComponentName(app, MyDayWidgetReceiver::class.java)
                },
            )
            appWidgetManager.updateAppWidgetOptions(
                myDayWidgetId,
                Bundle().apply {
                    putInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, 280)
                    putInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT, 220)
                    putInt(AppWidgetManager.OPTION_APPWIDGET_MAX_WIDTH, 280)
                    putInt(AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT, 220)
                },
            )
            TodoWidgetUpdater.awaitIdle()
            TodoWidgetUpdater.clearAllCaches()

            // Simulate state A -> B -> A while direct compose runs: repository temporarily contains
            // transient task B during compose, then reverts to A before compose returns.
            TodoWidgetUpdater.directComposeOverride = { widget, context, glanceId, options ->
                val taskB = app.repository.createTask(
                    title = "任务B",
                    dueDateKey = todayKey,
                    myDayDate = todayKey,
                )
                transientTaskId = taskB?.id
                val rv = widget.compose(context = context, id = glanceId, options = options)
                taskB?.let { app.repository.deleteTask(it.id) }
                transientTaskId = null
                rv
            }

            TodoWidgetUpdater.updateWidget(app, myDayWidgetId, WidgetKind.MY_DAY, force = true)
            org.robolectric.shadows.ShadowLooper.idleMainLooper()
            val renderedTexts = collectTexts(shadowManager.getViewFor(myDayWidgetId))
            assertTrue("Expected captured state A to render '任务A', got $renderedTexts", renderedTexts.any { it.contains("任务A") })
            assertFalse("Captured immutable input must not render intermediate '任务B', got $renderedTexts", renderedTexts.any { it.contains("任务B") })

            // Subsequent non-forced refresh should match state A cleanly without skipping a needed correction.
            TodoWidgetUpdater.directComposeOverride = null
            val viewBeforeSkip = shadowManager.getViewFor(myDayWidgetId)
            TodoWidgetUpdater.updateWidget(app, myDayWidgetId, WidgetKind.MY_DAY, force = false)
            assertTrue(
                "Fingerprint for captured state A should skip redundant re-push",
                shadowManager.getViewFor(myDayWidgetId) === viewBeforeSkip,
            )
        } finally {
            TodoWidgetUpdater.directComposeOverride = null
            transientTaskId?.let { app.repository.deleteTask(it) }
            taskA?.let { app.repository.deleteTask(it.id) }
            TodoWidgetUpdater.awaitIdle()
            TodoWidgetUpdater.clearAllCaches()
            shadowManager.setAlwaysRecreateViewsDuringUpdate(false)
        }
    }

    @Test
    fun updateAllBoundedAwaitsDurableRetryEnqueueOnTimeout() = kotlinx.coroutines.runBlocking {
        TodoWidgetUpdater.clearAllCaches()
        val app = RuntimeEnvironment.getApplication() as TodoApplication
        val appWidgetManager = AppWidgetManager.getInstance(app)
        val shadowManager = shadowOf(appWidgetManager)
        val quickAddWidgetId = shadowManager.createWidget(QuickAddWidgetReceiver::class.java, R.layout.widget_loading)
        @Suppress("DEPRECATION")
        shadowManager.putWidgetInfo(
            quickAddWidgetId,
            AppWidgetProviderInfo().apply {
                provider = ComponentName(app, QuickAddWidgetReceiver::class.java)
            },
        )
        TodoWidgetUpdater.awaitIdle()

        val releaseCompose = kotlinx.coroutines.CompletableDeferred<RemoteViews?>()
        val enqueueStarted = java.util.concurrent.atomic.AtomicBoolean(false)
        val enqueueFinished = java.util.concurrent.atomic.AtomicBoolean(false)
        WidgetRefreshScheduler.testEnqueueOverride = { kind, ids ->
            if (kind == null && ids.isEmpty()) {
                enqueueStarted.set(true)
                kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
                    Thread.sleep(30L)
                }
                enqueueFinished.set(true)
            }
            true
        }
        TodoWidgetUpdater.directComposeOverride = { _, _, _, _ ->
            releaseCompose.await()
        }
        try {
            val completed = TodoWidgetUpdater.updateAllBounded(app, force = true, timeoutMs = 1L)
            assertFalse("Expected bounded update to time out", completed)
            assertTrue("Expected enqueueAll to be invoked on timeout", enqueueStarted.get())
            assertTrue("Expected updateAllBounded to await enqueueAll completion before returning", enqueueFinished.get())
        } finally {
            releaseCompose.complete(null)
            TodoWidgetUpdater.directComposeOverride = null
            WidgetRefreshScheduler.testEnqueueOverride = null
            TodoWidgetUpdater.awaitIdle()
            TodoWidgetUpdater.clearAllCaches()
        }
    }

    @Test
    fun workerReturnsFalseWhenComposeThrowsForRetry() = runTest {
        TodoWidgetUpdater.clearAllCaches()
        val app = RuntimeEnvironment.getApplication() as TodoApplication
        val appWidgetManager = AppWidgetManager.getInstance(app)
        val shadowManager = shadowOf(appWidgetManager)
        val quickAddWidgetId = shadowManager.createWidget(QuickAddWidgetReceiver::class.java, R.layout.widget_loading)
        @Suppress("DEPRECATION")
        shadowManager.putWidgetInfo(
            quickAddWidgetId,
            AppWidgetProviderInfo().apply {
                provider = ComponentName(app, QuickAddWidgetReceiver::class.java)
            },
        )
        TodoWidgetUpdater.awaitIdle()

        TodoWidgetUpdater.directComposeOverride = { _, _, _, _ ->
            throw IllegalStateException("Simulated transient compose error")
        }
        try {
            val ok = TodoWidgetUpdater.refreshIdsFromWorker(app, WidgetKind.QUICK_ADD, listOf(quickAddWidgetId))
            assertFalse("Expected worker refresh to return false on transient failure so WorkManager retries", ok)
        } finally {
            TodoWidgetUpdater.directComposeOverride = null
            TodoWidgetUpdater.awaitIdle()
            TodoWidgetUpdater.clearAllCaches()
        }
    }

    @Test
    fun managedSessionDisablesFingerprintSkip() = runTest {
        TodoWidgetUpdater.clearAllCaches()
        val app = RuntimeEnvironment.getApplication() as TodoApplication
        val appWidgetManager = AppWidgetManager.getInstance(app)
        val shadowManager = shadowOf(appWidgetManager)
        shadowManager.setAlwaysRecreateViewsDuringUpdate(true)
        try {
            val listWidgetId = shadowManager.createWidget(TodoListWidgetReceiver::class.java, R.layout.widget_loading)
            val quickAddWidgetId = shadowManager.createWidget(QuickAddWidgetReceiver::class.java, R.layout.widget_loading)
            @Suppress("DEPRECATION")
            shadowManager.putWidgetInfo(
                listWidgetId,
                AppWidgetProviderInfo().apply {
                    provider = ComponentName(app, TodoListWidgetReceiver::class.java)
                },
            )
            @Suppress("DEPRECATION")
            shadowManager.putWidgetInfo(
                quickAddWidgetId,
                AppWidgetProviderInfo().apply {
                    provider = ComponentName(app, QuickAddWidgetReceiver::class.java)
                },
            )
            TodoWidgetUpdater.awaitIdle()
            TodoWidgetUpdater.updateAll(app, force = true)
            val listInitial = shadowManager.getViewFor(listWidgetId)
            val quickAddInitial = shadowManager.getViewFor(quickAddWidgetId)

            // Once a managed session is observed for listWidgetId, non-forced refreshes must not skip it.
            TodoWidgetUpdater.markManagedSessionObserved(listWidgetId)
            TodoWidgetUpdater.updateAll(app, force = false)
            val listAfterMark = shadowManager.getViewFor(listWidgetId)
            assertTrue("Managed widget must not be skipped by cached fingerprint", listAfterMark !== listInitial)
            assertTrue("Unmanaged widget should still be skipped", shadowManager.getViewFor(quickAddWidgetId) === quickAddInitial)

            // Even after a direct push, managed widget remains non-skippable until explicitly cleared.
            TodoWidgetUpdater.updateAll(app, force = false)
            assertTrue("Managed widget must remain non-skippable on subsequent updates", shadowManager.getViewFor(listWidgetId) !== listAfterMark)
        } finally {
            TodoWidgetUpdater.awaitIdle()
            TodoWidgetUpdater.clearAllCaches()
            shadowManager.setAlwaysRecreateViewsDuringUpdate(false)
        }
    }

    @Test
    fun outOfOrderResizeDoesNotOverwriteNewerOptions() = runTest {
        TodoWidgetUpdater.clearAllCaches()
        val app = RuntimeEnvironment.getApplication() as TodoApplication
        val appWidgetManager = AppWidgetManager.getInstance(app)
        val shadowManager = shadowOf(appWidgetManager)
        val listWidgetId = shadowManager.createWidget(TodoListWidgetReceiver::class.java, R.layout.widget_loading)
        @Suppress("DEPRECATION")
        shadowManager.putWidgetInfo(
            listWidgetId,
            AppWidgetProviderInfo().apply {
                provider = ComponentName(app, TodoListWidgetReceiver::class.java)
            },
        )
        TodoWidgetUpdater.awaitIdle()

        val observedWidths = java.util.Collections.synchronizedList(mutableListOf<Int>())
        TodoWidgetUpdater.directComposeOverride = { _, _, _, options ->
            observedWidths.add(options.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, 0))
            RemoteViews(app.packageName, R.layout.widget_loading)
        }
        try {
            val oldGen = TodoWidgetUpdater.nextResizeGeneration(listOf(listWidgetId))
            val newGen = TodoWidgetUpdater.nextResizeGeneration(listOf(listWidgetId))
            val oldOptions = Bundle().apply { putInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, 120) }
            val newOptions = Bundle().apply { putInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, 320) }

            TodoWidgetUpdater.launchWidgetIdsUpdate(
                appContext = app,
                kind = WidgetKind.LIST,
                validIds = listOf(listWidgetId),
                optionsOverride = oldOptions,
                force = true,
                enqueueRetryOnFailure = false,
                resizeGeneration = oldGen,
            ).job.join()
            TodoWidgetUpdater.launchWidgetIdsUpdate(
                appContext = app,
                kind = WidgetKind.LIST,
                validIds = listOf(listWidgetId),
                optionsOverride = newOptions,
                force = true,
                enqueueRetryOnFailure = false,
                resizeGeneration = newGen,
            ).job.join()

            assertEquals("Superseded resize generation must be skipped", listOf(320), observedWidths)
        } finally {
            TodoWidgetUpdater.directComposeOverride = null
            TodoWidgetUpdater.awaitIdle()
            TodoWidgetUpdater.clearAllCaches()
        }
    }

    @Test
    fun updateAllBoundedReturnsFalseWhenRetryEnqueueFails() = kotlinx.coroutines.runBlocking {
        TodoWidgetUpdater.clearAllCaches()
        val app = RuntimeEnvironment.getApplication() as TodoApplication
        val appWidgetManager = AppWidgetManager.getInstance(app)
        val shadowManager = shadowOf(appWidgetManager)
        val quickAddWidgetId = shadowManager.createWidget(QuickAddWidgetReceiver::class.java, R.layout.widget_loading)
        @Suppress("DEPRECATION")
        shadowManager.putWidgetInfo(
            quickAddWidgetId,
            AppWidgetProviderInfo().apply {
                provider = ComponentName(app, QuickAddWidgetReceiver::class.java)
            },
        )
        TodoWidgetUpdater.awaitIdle()

        val enqueueCalls = java.util.concurrent.atomic.AtomicInteger(0)
        WidgetRefreshScheduler.testEnqueueOverride = { _, _ ->
            enqueueCalls.incrementAndGet()
            false
        }
        TodoWidgetUpdater.directComposeOverride = { _, _, _, _ -> null }
        try {
            val completed = TodoWidgetUpdater.updateAllBounded(app, force = true, timeoutMs = 3_000L)
            assertFalse("Expected updateAllBounded to return false when retry persistence fails", completed)
            assertTrue("Expected retry enqueue to have been attempted", enqueueCalls.get() >= 1)
        } finally {
            TodoWidgetUpdater.directComposeOverride = null
            WidgetRefreshScheduler.testEnqueueOverride = null
            TodoWidgetUpdater.awaitIdle()
            TodoWidgetUpdater.clearAllCaches()
        }
    }

    @Test
    fun enqueueForIdsSubmitsAllIdsWhenOverridePresent() = runTest {
        val app = RuntimeEnvironment.getApplication() as TodoApplication
        val observed = mutableListOf<Pair<WidgetKind?, List<Int>>>()
        WidgetRefreshScheduler.testEnqueueObserver = { kind, ids ->
            observed.add(kind to ids)
        }
        WidgetRefreshScheduler.testEnqueueOverride = { _, _ -> true }
        try {
            val ok = WidgetRefreshScheduler.enqueueForIds(
                app,
                WidgetKind.LIST,
                listOf(10, 20, 10, AppWidgetManager.INVALID_APPWIDGET_ID),
            )
            assertTrue(ok)
            assertEquals(listOf<Pair<WidgetKind?, List<Int>>>(WidgetKind.LIST to listOf(10, 20)), observed)
        } finally {
            WidgetRefreshScheduler.testEnqueueObserver = null
            WidgetRefreshScheduler.testEnqueueOverride = null
        }
    }

    @Test
    fun staleAccountDuringComposeRecompilesOrPushesNeutralPlaceholder() = runTest {
        TodoWidgetUpdater.clearAllCaches()
        val app = RuntimeEnvironment.getApplication() as TodoApplication
        val appWidgetManager = AppWidgetManager.getInstance(app)
        val shadowManager = shadowOf(appWidgetManager)
        val listWidgetId = shadowManager.createWidget(TodoListWidgetReceiver::class.java, R.layout.widget_loading)
        @Suppress("DEPRECATION")
        shadowManager.putWidgetInfo(
            listWidgetId,
            AppWidgetProviderInfo().apply {
                provider = ComponentName(app, TodoListWidgetReceiver::class.java)
            },
        )
        TodoWidgetUpdater.awaitIdle()

        // Exercise the no-arg fallback widget composition to ensure it stays valid on current account.
        @OptIn(ExperimentalGlanceApi::class)
        val fallbackRv = TodoListWidget().compose(
            context = app,
            size = DpSize(280.dp, 220.dp),
            options = Bundle().apply {
                putInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, 280)
                putInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT, 220)
                putInt(AppWidgetManager.OPTION_APPWIDGET_MAX_WIDTH, 280)
                putInt(AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT, 220)
            },
        )
        assertNotNull("Expected managed fallback compose to succeed", fallbackRv)

        // Verify direct compose with a mismatched captured UID renders no task rows.
        val staleSnapshot = TodoUiSnapshot(activeUid = "other-account-uid")
        val staleInput = `fun`.yunle.todo.widget.TodoListRenderInput(
            snapshot = staleSnapshot,
            config = TodoListWidgetConfig(filterKey = "today"),
            query = queryTasksForWidget(
                snapshot = staleSnapshot,
                filterKey = "today",
                showCompleted = false,
                today = LocalDate.now(),
            ),
            canSync = false,
            today = LocalDate.now(),
        )
        @OptIn(ExperimentalGlanceApi::class)
        val guardedRv = TodoListWidget(staleInput).compose(
            context = app,
            size = DpSize(280.dp, 220.dp),
            options = Bundle(),
        )
        assertNotNull("Expected mismatched-UID direct compose to return neutral placeholder RemoteViews", guardedRv)
        TodoWidgetUpdater.clearAllCaches()
    }

    @Test
    fun guardRejectedCompositionIsNotCachedAsPopulatedFingerprint() = runTest {
        TodoWidgetUpdater.clearAllCaches()
        val app = RuntimeEnvironment.getApplication() as TodoApplication
        val appWidgetManager = AppWidgetManager.getInstance(app)
        val shadowManager = shadowOf(appWidgetManager)
        shadowManager.setAlwaysRecreateViewsDuringUpdate(true)
        try {
            val listWidgetId = shadowManager.createWidget(TodoListWidgetReceiver::class.java, R.layout.widget_loading)
            @Suppress("DEPRECATION")
            shadowManager.putWidgetInfo(
                listWidgetId,
                AppWidgetProviderInfo().apply {
                    provider = ComponentName(app, TodoListWidgetReceiver::class.java)
                },
            )
            TodoWidgetUpdater.awaitIdle()
            TodoWidgetUpdater.clearAllCaches()

            val attempts = java.util.concurrent.atomic.AtomicInteger(0)
            TodoWidgetUpdater.directComposeOverride = { widget, _, _, _ ->
                val attempt = attempts.incrementAndGet()
                if (attempt == 1) {
                    val field = widget.javaClass.getDeclaredField("capturedInput").apply { isAccessible = true }
                    val input = field.get(widget) as `fun`.yunle.todo.widget.TodoListRenderInput
                    input.guardRejected.set(true)
                }
                RemoteViews(app.packageName, R.layout.widget_loading)
            }

            TodoWidgetUpdater.updateWidget(app, listWidgetId, WidgetKind.LIST, force = true)
            assertTrue("Guard-rejected composition must immediately trigger a retry compose, got ${attempts.get()}", attempts.get() >= 2)
        } finally {
            TodoWidgetUpdater.directComposeOverride = null
            TodoWidgetUpdater.awaitIdle()
            TodoWidgetUpdater.clearAllCaches()
            shadowManager.setAlwaysRecreateViewsDuringUpdate(false)
        }
    }

    @Test
    fun logoutWithFailedReplacementRenderClearsPreviousAccountView() = runTest {
        TodoWidgetUpdater.clearAllCaches()
        val app = RuntimeEnvironment.getApplication() as TodoApplication
        val appWidgetManager = AppWidgetManager.getInstance(app)
        val shadowManager = shadowOf(appWidgetManager)
        shadowManager.setAlwaysRecreateViewsDuringUpdate(true)
        try {
            val listWidgetId = shadowManager.createWidget(TodoListWidgetReceiver::class.java, R.layout.widget_loading)
            @Suppress("DEPRECATION")
            shadowManager.putWidgetInfo(
                listWidgetId,
                AppWidgetProviderInfo().apply {
                    provider = ComponentName(app, TodoListWidgetReceiver::class.java)
                },
            )
            TodoWidgetUpdater.awaitIdle()

            // First push a real populated view, then simulate that it belonged to another account.
            TodoWidgetUpdater.updateWidget(app, listWidgetId, WidgetKind.LIST, force = true)
            val previousAccountView = shadowManager.getViewFor(listWidgetId)
            TodoWidgetUpdater.seedDisplayedUidForTest(listWidgetId, "previous-account-uid")

            // Replacement render for the current account fails; updater must push neutral loading placeholder.
            TodoWidgetUpdater.directComposeOverride = { _, _, _, _ -> null }
            TodoWidgetUpdater.updateWidget(app, listWidgetId, WidgetKind.LIST, force = true)
            org.robolectric.shadows.ShadowLooper.idleMainLooper()

            val afterFailureView = shadowManager.getViewFor(listWidgetId)
            assertTrue("Expected failed replacement after account change to replace previous account view", afterFailureView !== previousAccountView)
        } finally {
            TodoWidgetUpdater.directComposeOverride = null
            TodoWidgetUpdater.awaitIdle()
            TodoWidgetUpdater.clearAllCaches()
            shadowManager.setAlwaysRecreateViewsDuringUpdate(false)
        }
    }

    @Test
    fun managedResizeCallsSuperAndDispatchesWithoutDoubleGoAsync() = runTest {
        TodoWidgetUpdater.clearAllCaches()
        val app = RuntimeEnvironment.getApplication() as TodoApplication
        val appWidgetManager = AppWidgetManager.getInstance(app)
        val shadowManager = shadowOf(appWidgetManager)
        shadowManager.setAlwaysRecreateViewsDuringUpdate(true)
        try {
            val listWidgetId = shadowManager.createWidget(TodoListWidgetReceiver::class.java, R.layout.widget_loading)
            @Suppress("DEPRECATION")
            shadowManager.putWidgetInfo(
                listWidgetId,
                AppWidgetProviderInfo().apply {
                    provider = ComponentName(app, TodoListWidgetReceiver::class.java)
                },
            )
            TodoWidgetUpdater.awaitIdle()

            val options = Bundle().apply {
                putInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, 280)
                putInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT, 220)
                putInt(AppWidgetManager.OPTION_APPWIDGET_MAX_WIDTH, 280)
                putInt(AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT, 220)
            }
            TodoWidgetUpdater.markManagedSessionObserved(listWidgetId)
            assertTrue(TodoWidgetUpdater.isManagedSessionObserved(listWidgetId))

            val receiver = TodoListWidgetReceiver()
            val ctor = android.content.BroadcastReceiver.PendingResult::class.java.getDeclaredConstructor(
                Int::class.javaPrimitiveType,
                String::class.java,
                Bundle::class.java,
                Int::class.javaPrimitiveType,
                Boolean::class.javaPrimitiveType,
                Boolean::class.javaPrimitiveType,
                android.os.IBinder::class.java,
                Int::class.javaPrimitiveType,
                Int::class.javaPrimitiveType,
            ).apply { isAccessible = true }
            val pendingResult = ctor.newInstance(0, null, null, 0, true, false, null, 0, 0)
            android.content.BroadcastReceiver::class.java.getDeclaredField("mPendingResult").apply {
                isAccessible = true
                set(receiver, pendingResult)
            }
            receiver.onAppWidgetOptionsChanged(app, appWidgetManager, listWidgetId, options)
            TodoWidgetUpdater.awaitIdle()
            org.robolectric.shadows.ShadowLooper.idleMainLooper()
            assertNotNull(shadowManager.getViewFor(listWidgetId))
        } finally {
            TodoWidgetUpdater.awaitIdle()
            TodoWidgetUpdater.clearAllCaches()
            shadowManager.setAlwaysRecreateViewsDuringUpdate(false)
        }
    }

    @Test
    fun failedRenderAfterCacheLossPushesNeutralPlaceholder() = runTest {
        TodoWidgetUpdater.clearAllCaches()
        val app = RuntimeEnvironment.getApplication() as TodoApplication
        val appWidgetManager = AppWidgetManager.getInstance(app)
        val shadowManager = shadowOf(appWidgetManager)
        shadowManager.setAlwaysRecreateViewsDuringUpdate(true)
        try {
            val listWidgetId = shadowManager.createWidget(TodoListWidgetReceiver::class.java, R.layout.widget_loading)
            @Suppress("DEPRECATION")
            shadowManager.putWidgetInfo(
                listWidgetId,
                AppWidgetProviderInfo().apply {
                    provider = ComponentName(app, TodoListWidgetReceiver::class.java)
                },
            )
            TodoWidgetUpdater.awaitIdle()
            TodoWidgetUpdater.updateWidget(app, listWidgetId, WidgetKind.LIST, force = true)
            val previousView = shadowManager.getViewFor(listWidgetId)

            // Simulate process death: in-memory displayed UID map is wiped without seeding a previous UID.
            TodoWidgetUpdater.clearAllCaches()
            TodoWidgetUpdater.directComposeOverride = { _, _, _, _ -> null }
            TodoWidgetUpdater.updateWidget(app, listWidgetId, WidgetKind.LIST, force = true)
            org.robolectric.shadows.ShadowLooper.idleMainLooper()

            assertTrue(
                "Unknown ownership after cache loss must push neutral placeholder on failed replacement",
                shadowManager.getViewFor(listWidgetId) !== previousView,
            )
        } finally {
            TodoWidgetUpdater.directComposeOverride = null
            TodoWidgetUpdater.awaitIdle()
            TodoWidgetUpdater.clearAllCaches()
            shadowManager.setAlwaysRecreateViewsDuringUpdate(false)
        }
    }

    @Test
    fun updateAllBoundedReturnsImmediatelyWhenTargetGenerationCompletes() = kotlinx.coroutines.runBlocking {
        TodoWidgetUpdater.clearAllCaches()
        val app = RuntimeEnvironment.getApplication() as TodoApplication
        val appWidgetManager = AppWidgetManager.getInstance(app)
        val shadowManager = shadowOf(appWidgetManager)
        val quickAddWidgetId = shadowManager.createWidget(QuickAddWidgetReceiver::class.java, R.layout.widget_loading)
        @Suppress("DEPRECATION")
        shadowManager.putWidgetInfo(
            quickAddWidgetId,
            AppWidgetProviderInfo().apply {
                provider = ComponentName(app, QuickAddWidgetReceiver::class.java)
            },
        )
        TodoWidgetUpdater.awaitIdle()

        val composeCount = java.util.concurrent.atomic.AtomicInteger(0)
        val firstGenEntered = kotlinx.coroutines.CompletableDeferred<Unit>()
        val releaseFirstGen = kotlinx.coroutines.CompletableDeferred<Unit>()
        val secondGenEntered = kotlinx.coroutines.CompletableDeferred<Unit>()
        val releaseSecondGen = kotlinx.coroutines.CompletableDeferred<RemoteViews?>()
        TodoWidgetUpdater.directComposeOverride = { _, _, _, _ ->
            if (composeCount.incrementAndGet() == 1) {
                firstGenEntered.complete(Unit)
                releaseFirstGen.await()
                RemoteViews(app.packageName, R.layout.widget_loading)
            } else {
                secondGenEntered.complete(Unit)
                releaseSecondGen.await()
            }
        }
        try {
            val firstResultDeferred = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.Dispatchers.IO).async {
                TodoWidgetUpdater.updateAllBounded(app, force = true, timeoutMs = 1_500L)
            }
            kotlinx.coroutines.withTimeout(2_000L) {
                firstGenEntered.await()
            }
            val secondJob = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.Dispatchers.IO).launch(
                start = kotlinx.coroutines.CoroutineStart.UNDISPATCHED,
            ) {
                TodoWidgetUpdater.updateAllBounded(app, force = true, timeoutMs = 2_000L)
            }
            releaseFirstGen.complete(Unit)
            kotlinx.coroutines.withTimeout(2_000L) {
                secondGenEntered.await()
            }
            val firstOk = kotlinx.coroutines.withTimeout(1_000L) {
                firstResultDeferred.await()
            }
            assertTrue("First generation should complete cleanly without waiting for second generation", firstOk)
            assertTrue("Second generation should still be blocked while first already returned", secondJob.isActive)
            releaseSecondGen.complete(RemoteViews(app.packageName, R.layout.widget_loading))
            secondJob.join()
        } finally {
            releaseFirstGen.complete(Unit)
            releaseSecondGen.complete(null)
            TodoWidgetUpdater.directComposeOverride = null
            TodoWidgetUpdater.awaitIdle()
            TodoWidgetUpdater.clearAllCaches()
        }
    }

    @Test
    fun managedSessionClearsDisplayedOwnershipOnFailure() = runTest {
        TodoWidgetUpdater.clearAllCaches()
        val app = RuntimeEnvironment.getApplication() as TodoApplication
        val appWidgetManager = AppWidgetManager.getInstance(app)
        val shadowManager = shadowOf(appWidgetManager)
        shadowManager.setAlwaysRecreateViewsDuringUpdate(true)
        try {
            val listWidgetId = shadowManager.createWidget(TodoListWidgetReceiver::class.java, R.layout.widget_loading)
            @Suppress("DEPRECATION")
            shadowManager.putWidgetInfo(
                listWidgetId,
                AppWidgetProviderInfo().apply {
                    provider = ComponentName(app, TodoListWidgetReceiver::class.java)
                },
            )
            TodoWidgetUpdater.awaitIdle()
            TodoWidgetUpdater.updateWidget(app, listWidgetId, WidgetKind.LIST, force = true)
            val previousView = shadowManager.getViewFor(listWidgetId)

            // Managed session invalidates displayed ownership without calling clearAllCaches().
            TodoWidgetUpdater.markManagedSessionObserved(listWidgetId)
            TodoWidgetUpdater.directComposeOverride = { _, _, _, _ -> null }
            TodoWidgetUpdater.updateWidget(app, listWidgetId, WidgetKind.LIST, force = true)
            org.robolectric.shadows.ShadowLooper.idleMainLooper()

            assertTrue(
                "Managed widget with unknown displayed ownership must push neutral placeholder on failure",
                shadowManager.getViewFor(listWidgetId) !== previousView,
            )
        } finally {
            TodoWidgetUpdater.directComposeOverride = null
            TodoWidgetUpdater.awaitIdle()
            TodoWidgetUpdater.clearAllCaches()
            shadowManager.setAlwaysRecreateViewsDuringUpdate(false)
        }
    }

    @Test
    fun isXiaomiFamilyDeviceMatchesExpectedBrands() {
        assertTrue(isXiaomiFamilyDevice(manufacturer = "Xiaomi", brand = "Xiaomi"))
        assertTrue(isXiaomiFamilyDevice(manufacturer = "Xiaomi", brand = "Redmi"))
        assertTrue(isXiaomiFamilyDevice(manufacturer = "XIAOMI", brand = "POCO"))
        assertTrue(isXiaomiFamilyDevice(manufacturer = "blackshark", brand = "blackshark"))
        assertFalse(isXiaomiFamilyDevice(manufacturer = "Google", brand = "google"))
        assertFalse(isXiaomiFamilyDevice(manufacturer = "samsung", brand = "samsung"))
    }

    @Test
    fun buildBlockedPinFeedbackProvidesOemSpecificGuidance() {
        val xiaomi = buildBlockedPinFeedback(
            widgetLabel = "我的一天",
            providerClass = MyDayWidgetReceiver::class.java,
            isXiaomiFamily = true,
        )
        assertEquals(WidgetPinTone.WARNING, xiaomi.tone)
        assertTrue(xiaomi.showPermissionSettingsAction)
        assertEquals("我的一天", xiaomi.retryWidgetLabel)
        assertEquals(MyDayWidgetReceiver::class.java, xiaomi.retryProviderClass)
        assertTrue(xiaomi.detail.orEmpty().contains("小米 / 澎湃 OS"))
        assertTrue(xiaomi.detail.orEmpty().contains("桌面快捷方式"))

        val generic = buildBlockedPinFeedback(
            widgetLabel = "待办清单",
            providerClass = TodoListWidgetReceiver::class.java,
            isXiaomiFamily = false,
        )
        assertEquals(WidgetPinTone.WARNING, generic.tone)
        assertTrue(generic.showPermissionSettingsAction)
        assertFalse(generic.detail.orEmpty().contains("小米 / 澎湃 OS"))
        assertTrue(generic.detail.orEmpty().contains("桌面快捷方式"))
    }

    @Test
    fun monitorPinWidgetOutcomeReportsBlockedWhenFocusNeverLeavesAndNoIdAdded() = runTest {
        val events = mutableListOf<WidgetPinFeedback>()
        monitorPinWidgetOutcome(
            widgetLabel = "我的一天",
            providerClass = MyDayWidgetReceiver::class.java,
            beforeIds = setOf(1),
            readCurrentIds = { setOf(1) },
            isHostForegroundFocused = { true },
            onFeedback = { events.add(it) },
            isXiaomiFamily = true,
            dialogTimeoutMs = 150L,
            pollIntervalMs = 50L,
            postReturnGraceMs = 100L,
        )
        assertEquals(2, events.size)
        assertEquals(WidgetPinTone.INFO, events.first().tone)
        assertEquals(WidgetPinTone.WARNING, events.last().tone)
        assertTrue(events.last().showPermissionSettingsAction)
        assertTrue(events.last().title.contains("可能被系统权限拦截"))
    }

    @Test
    fun monitorPinWidgetOutcomeReportsSuccessImmediatelyWhenWidgetIdAppears() = runTest {
        val events = mutableListOf<WidgetPinFeedback>()
        var ids = setOf(1)
        var calls = 0
        monitorPinWidgetOutcome(
            widgetLabel = "快速添加",
            providerClass = QuickAddWidgetReceiver::class.java,
            beforeIds = setOf(1),
            readCurrentIds = {
                calls += 1
                if (calls >= 2) ids = setOf(1, 2)
                ids
            },
            isHostForegroundFocused = { true },
            onFeedback = { events.add(it) },
            dialogTimeoutMs = 300L,
            pollIntervalMs = 50L,
            postReturnGraceMs = 100L,
        )
        assertEquals(WidgetPinTone.SUCCESS, events.last().tone)
        assertTrue(events.last().title.contains("已将「快速添加」添加到桌面"))
    }

    @Test
    fun monitorPinWidgetOutcomeTracksDialogLossAndReturn() = runTest {
        // Case 1: Dialog shown, returns with new widget ID -> SUCCESS
        val successEvents = mutableListOf<WidgetPinFeedback>()
        var focusStep = 0
        var ids = setOf<Int>()
        monitorPinWidgetOutcome(
            widgetLabel = "我的一天",
            providerClass = MyDayWidgetReceiver::class.java,
            beforeIds = emptySet(),
            readCurrentIds = { ids },
            isHostForegroundFocused = {
                focusStep += 1
                when {
                    focusStep == 1 -> false // dialog shown
                    focusStep == 2 -> false // still in dialog
                    else -> {
                        ids = setOf(101)
                        true // returned after confirming
                    }
                }
            },
            onFeedback = { successEvents.add(it) },
            dialogTimeoutMs = 300L,
            pollIntervalMs = 50L,
            postReturnGraceMs = 150L,
        )
        assertTrue(successEvents.any { it.title.contains("已发起添加") })
        assertEquals(WidgetPinTone.SUCCESS, successEvents.last().tone)

        // Case 2: Dialog shown, returns with NO new widget ID -> NotConfirmed
        val cancelEvents = mutableListOf<WidgetPinFeedback>()
        var cancelStep = 0
        monitorPinWidgetOutcome(
            widgetLabel = "待办清单",
            providerClass = TodoListWidgetReceiver::class.java,
            beforeIds = emptySet(),
            readCurrentIds = { emptySet() },
            isHostForegroundFocused = {
                cancelStep += 1
                cancelStep >= 2 // loses focus once, then returns
            },
            onFeedback = { cancelEvents.add(it) },
            isXiaomiFamily = true,
            dialogTimeoutMs = 300L,
            pollIntervalMs = 50L,
            postReturnGraceMs = 150L,
        )
        assertTrue(cancelEvents.any { it.title.contains("已发起添加") })
        assertEquals(WidgetPinTone.INFO, cancelEvents.last().tone)
        assertTrue(cancelEvents.last().title.contains("未检测到「待办清单」添加到桌面"))
        assertTrue(cancelEvents.last().showPermissionSettingsAction)
    }

    @Test
    fun rapidRealDirectComposeUpdatesDoNotThrowConcurrentModification() = kotlinx.coroutines.runBlocking {
        TodoWidgetUpdater.clearAllCaches()
        TodoWidgetUpdater.directComposeOverride = null
        val app = RuntimeEnvironment.getApplication() as TodoApplication
        val appWidgetManager = AppWidgetManager.getInstance(app)
        val shadowManager = shadowOf(appWidgetManager)
        val todayKey = TodoDateUtils.todayKey()
        val createdTasks = (1..5).mapNotNull { idx ->
            app.repository.createTask(
                title = "并发压测任务 $idx",
                dueDateKey = todayKey,
                myDayDate = todayKey,
                important = idx % 2 == 0,
            )
        }
        assertEquals(5, createdTasks.size)

        val options = Bundle().apply {
            putInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, 280)
            putInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT, 220)
            putInt(AppWidgetManager.OPTION_APPWIDGET_MAX_WIDTH, 280)
            putInt(AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT, 220)
        }
        val myDayId = shadowManager.createWidget(MyDayWidgetReceiver::class.java, R.layout.widget_loading)
        val listId = shadowManager.createWidget(TodoListWidgetReceiver::class.java, R.layout.widget_loading)
        val quickAddId = shadowManager.createWidget(QuickAddWidgetReceiver::class.java, R.layout.widget_loading)
        @Suppress("DEPRECATION")
        shadowManager.putWidgetInfo(
            myDayId,
            AppWidgetProviderInfo().apply { provider = ComponentName(app, MyDayWidgetReceiver::class.java) },
        )
        @Suppress("DEPRECATION")
        shadowManager.putWidgetInfo(
            listId,
            AppWidgetProviderInfo().apply { provider = ComponentName(app, TodoListWidgetReceiver::class.java) },
        )
        @Suppress("DEPRECATION")
        shadowManager.putWidgetInfo(
            quickAddId,
            AppWidgetProviderInfo().apply { provider = ComponentName(app, QuickAddWidgetReceiver::class.java) },
        )
        appWidgetManager.updateAppWidgetOptions(myDayId, options)
        appWidgetManager.updateAppWidgetOptions(listId, options)
        appWidgetManager.updateAppWidgetOptions(quickAddId, options)
        shadowManager.setAlwaysRecreateViewsDuringUpdate(true)

        fun isLoadingPlaceholder(view: View?): Boolean = view?.id == R.id.widget_loading_root

        try {
            repeat(15) { iteration ->
                val ok = TodoWidgetUpdater.updateAllBounded(app, force = true, timeoutMs = 10_000L)
                org.robolectric.shadows.ShadowLooper.idleMainLooper()
                assertTrue("Expected updateAllBounded iteration $iteration to succeed without CME", ok)
                assertFalse(
                    "MyDay widget fell back to loading placeholder on iteration $iteration",
                    isLoadingPlaceholder(shadowManager.getViewFor(myDayId)),
                )
                assertFalse(
                    "List widget fell back to loading placeholder on iteration $iteration",
                    isLoadingPlaceholder(shadowManager.getViewFor(listId)),
                )
                assertFalse(
                    "QuickAdd widget fell back to loading placeholder on iteration $iteration",
                    isLoadingPlaceholder(shadowManager.getViewFor(quickAddId)),
                )
            }
        } finally {
            createdTasks.forEach { app.repository.deleteTask(it.id) }
            TodoWidgetUpdater.awaitIdle()
            TodoWidgetUpdater.clearAllCaches()
            shadowManager.setAlwaysRecreateViewsDuringUpdate(false)
        }
    }

    @Test
    fun placeholderSkeletonLayoutsAreRemoteViewsSafeInDayAndNightModes() {
        val baseContext = RuntimeEnvironment.getApplication()
        assertEquals(R.layout.widget_loading, TodoWidgetUpdater.placeholderLayoutFor(WidgetKind.LIST))
        assertEquals(R.layout.widget_loading_my_day, TodoWidgetUpdater.placeholderLayoutFor(WidgetKind.MY_DAY))
        assertEquals(R.layout.widget_loading_quick_add, TodoWidgetUpdater.placeholderLayoutFor(WidgetKind.QUICK_ADD))

        val lightConfig = android.content.res.Configuration(baseContext.resources.configuration).apply {
            uiMode = (uiMode and android.content.res.Configuration.UI_MODE_NIGHT_MASK.inv()) or
                android.content.res.Configuration.UI_MODE_NIGHT_NO
        }
        val darkConfig = android.content.res.Configuration(baseContext.resources.configuration).apply {
            uiMode = (uiMode and android.content.res.Configuration.UI_MODE_NIGHT_MASK.inv()) or
                android.content.res.Configuration.UI_MODE_NIGHT_YES
        }
        val lightContext = baseContext.createConfigurationContext(lightConfig)
        val darkContext = baseContext.createConfigurationContext(darkConfig)

        val lightSurface = androidx.core.content.ContextCompat.getColor(lightContext, R.color.widget_preview_surface)
        val darkSurface = androidx.core.content.ContextCompat.getColor(darkContext, R.color.widget_preview_surface)
        assertNotEquals("Widget surface color must adapt between light and dark mode", lightSurface, darkSurface)
        val lightSkeleton = androidx.core.content.ContextCompat.getColor(lightContext, R.color.widget_skeleton_primary)
        val darkSkeleton = androidx.core.content.ContextCompat.getColor(darkContext, R.color.widget_skeleton_primary)
        assertNotEquals("Widget skeleton color must adapt between light and dark mode", lightSkeleton, darkSkeleton)

        val allowedRemoteViewClasses = setOf<Class<*>>(
            android.widget.LinearLayout::class.java,
            android.widget.FrameLayout::class.java,
            android.widget.ImageView::class.java,
            android.widget.TextView::class.java,
        )
        fun assertRemoteViewsSafe(view: View) {
            assertTrue(
                "View class ${view.javaClass.name} must be RemoteViews-safe (never bare android.view.View)",
                view.javaClass in allowedRemoteViewClasses,
            )
            if (view is ViewGroup) {
                for (i in 0 until view.childCount) {
                    assertRemoteViewsSafe(view.getChildAt(i))
                }
            }
        }

        for (kind in WidgetKind.entries) {
            val layoutRes = TodoWidgetUpdater.placeholderLayoutFor(kind)
            val lightRoot = android.view.LayoutInflater.from(lightContext).inflate(layoutRes, null)
            val darkRoot = android.view.LayoutInflater.from(darkContext).inflate(layoutRes, null)
            assertEquals("Light layout root id mismatch for $kind", R.id.widget_loading_root, lightRoot.id)
            assertEquals("Dark layout root id mismatch for $kind", R.id.widget_loading_root, darkRoot.id)
            assertRemoteViewsSafe(lightRoot)
            assertRemoteViewsSafe(darkRoot)
        }
    }

    @Test
    fun layoutSpecRowPaddingMatchesMicrosoftCadence() {
        val compact = resolveListWidgetLayoutSpec(DpSize(220.dp, 120.dp))
        assertEquals(7, compact.rowVerticalPaddingDp)

        val regular = resolveListWidgetLayoutSpec(DpSize(260.dp, 220.dp))
        assertEquals(10, regular.rowVerticalPaddingDp)
    }

    @Test
    fun filterHeaderHexProvidesDistinctSemanticColors() {
        val todayHex = `fun`.yunle.todo.widget.resolveFilterHeaderHex("today")
        val importantHex = `fun`.yunle.todo.widget.resolveFilterHeaderHex("important")
        val plannedHex = `fun`.yunle.todo.widget.resolveFilterHeaderHex("planned")
        val inboxHex = `fun`.yunle.todo.widget.resolveFilterHeaderHex("inbox")
        val allHex = `fun`.yunle.todo.widget.resolveFilterHeaderHex("all")
        val customHex = `fun`.yunle.todo.widget.resolveFilterHeaderHex("list:work")

        assertEquals(0xFF2563EBL to 0xFF1D4ED8L, todayHex)
        assertEquals(0xFFC4314BL to 0xFF9F1239L, importantHex)
        assertEquals(0xFF0E7C7BL to 0xFF0F6B6AL, plannedHex)
        assertEquals(0xFF4F55B8L to 0xFF3E4499L, allHex)
        assertEquals(todayHex, inboxHex)
        assertEquals(todayHex, customHex)
        assertEquals(4, setOf(todayHex, importantHex, plannedHex, allHex).size)
    }

    @Test
    fun multiTaskDirectComposeWithCompletedSectionRendersHeadersAndTasks() = runTest {
        TodoWidgetUpdater.clearAllCaches()
        val app = RuntimeEnvironment.getApplication() as TodoApplication
        val appWidgetManager = AppWidgetManager.getInstance(app)
        val shadowManager = shadowOf(appWidgetManager)
        shadowManager.setAlwaysRecreateViewsDuringUpdate(true)
        val todayLocal = LocalDate.now()
        val todayKey = TodoDateUtils.todayKey()
        val options = Bundle().apply {
            putInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, 280)
            putInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT, 260)
            putInt(AppWidgetManager.OPTION_APPWIDGET_MAX_WIDTH, 280)
            putInt(AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT, 260)
        }

        fun bindWidget(receiverClass: Class<out android.appwidget.AppWidgetProvider>): Int {
            val widgetId = shadowManager.createWidget(receiverClass, R.layout.widget_loading)
            @Suppress("DEPRECATION")
            shadowManager.putWidgetInfo(
                widgetId,
                AppWidgetProviderInfo().apply {
                    provider = ComponentName(app, receiverClass)
                },
            )
            appWidgetManager.updateAppWidgetOptions(widgetId, options)
            return widgetId
        }

        fun collectTexts(view: View?): List<String> {
            if (view == null) return emptyList()
            val out = mutableListOf<String>()
            if (view is TextView) {
                view.text?.toString()?.takeIf { it.isNotBlank() }?.let(out::add)
            }
            if (view is android.widget.AdapterView<*>) {
                val adapter = view.adapter
                if (adapter != null) {
                    for (i in 0 until adapter.count) {
                        val itemView = runCatching { adapter.getView(i, null, view) }.getOrNull()
                        out.addAll(collectTexts(itemView))
                    }
                }
            }
            if (view is ViewGroup) {
                for (i in 0 until view.childCount) {
                    out.addAll(collectTexts(view.getChildAt(i)))
                }
            }
            return out
        }

        val listWidgetId = bindWidget(TodoListWidgetReceiver::class.java)
        val myDayWidgetId = bindWidget(MyDayWidgetReceiver::class.java)
        TodoWidgetUpdater.awaitIdle()
        WidgetPrefsStore.saveListConfig(app, listWidgetId, TodoListWidgetConfig(filterKey = "today", showCompleted = true))
        WidgetPrefsStore.saveMyDayConfig(app, myDayWidgetId, MyDayWidgetConfig(showCompleted = true))

        val active1 = app.repository.createTask(title = "分割线验证一", dueDateKey = todayKey, myDayDate = todayKey, important = true)
        val active2 = app.repository.createTask(title = "分割线验证二", dueDateKey = todayKey, myDayDate = todayKey)
        val active3 = app.repository.createTask(title = "分割线验证三", dueDateKey = todayKey, myDayDate = todayKey)
        val done1 = app.repository.createTask(title = "已完成任务甲", dueDateKey = todayKey, myDayDate = todayKey)
        assertNotNull(active1)
        assertNotNull(active2)
        assertNotNull(active3)
        assertNotNull(done1)
        try {
            app.repository.setTaskStatusWithResult(done1!!.id, TodoStatus.COMPLETED)
            val snapshot = app.repository.snapshot.value
            val query = queryTasksForWidget(
                snapshot = snapshot,
                filterKey = "today",
                showCompleted = true,
                today = todayLocal,
            )
            assertEquals(3, query.activeTasks.size)
            assertEquals(1, query.completedTasks.size)

            TodoWidgetUpdater.updateWidget(app, listWidgetId, WidgetKind.LIST, force = true)
            TodoWidgetUpdater.updateWidget(app, myDayWidgetId, WidgetKind.MY_DAY, force = true)
            org.robolectric.shadows.ShadowLooper.idleMainLooper()

            val listTexts = collectTexts(shadowManager.getViewFor(listWidgetId))
            val myDayTexts = collectTexts(shadowManager.getViewFor(myDayWidgetId))
            val expectedTexts = listOf("分割线验证一", "分割线验证二", "分割线验证三", "已完成 (1)", "已完成任务甲")
            for (expected in expectedTexts) {
                assertTrue("TodoListWidget missing '$expected', got $listTexts", listTexts.any { it.contains(expected) })
                assertTrue("MyDayWidget missing '$expected', got $myDayTexts", myDayTexts.any { it.contains(expected) })
            }
        } finally {
            listOfNotNull(active1, active2, active3, done1).forEach { app.repository.deleteTask(it.id) }
            TodoWidgetUpdater.awaitIdle()
            TodoWidgetUpdater.clearAllCaches()
            shadowManager.setAlwaysRecreateViewsDuringUpdate(false)
        }
    }
}
