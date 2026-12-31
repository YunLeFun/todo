package `fun`.yunle.todo.widget

import android.appwidget.AppWidgetManager
import android.content.Context
import android.content.Intent
import androidx.glance.GlanceId
import androidx.glance.action.ActionParameters
import androidx.glance.appwidget.action.ActionCallback
import `fun`.yunle.todo.MainActivity
import `fun`.yunle.todo.QuickAddActivity
import `fun`.yunle.todo.TodoApplication
import `fun`.yunle.todo.auth.AuthStatus

val WidgetTaskIdKey = ActionParameters.Key<String>("task_id")
val WidgetExpectedUidKey = ActionParameters.Key<String>("expected_uid")
val WidgetTargetCompletedKey = ActionParameters.Key<Boolean>("target_completed")

class ToggleTaskAction : ActionCallback {
    override suspend fun onAction(
        context: Context,
        glanceId: GlanceId,
        parameters: ActionParameters,
    ) {
        val taskId = parameters[WidgetTaskIdKey] ?: return
        val expectedUid = parameters[WidgetExpectedUidKey]
        val targetCompleted = parameters[WidgetTargetCompletedKey]
        val app = context.applicationContext as TodoApplication
        if (expectedUid != null && expectedUid != app.repository.activeUid) {
            TodoWidgetUpdater.updateAllBounded(context)
            return
        }
        when (targetCompleted) {
            true -> app.repository.completeTaskFromWidget(
                taskId = taskId,
                expectedUid = expectedUid ?: app.repository.activeUid,
            )
            false -> app.repository.reopenTaskFromWidget(
                taskId = taskId,
                expectedUid = expectedUid ?: app.repository.activeUid,
            )
            null -> app.repository.toggleTaskCompletedWithResult(taskId)
        }
        TodoWidgetUpdater.updateAllBounded(context)
    }
}

class ToggleImportantAction : ActionCallback {
    override suspend fun onAction(
        context: Context,
        glanceId: GlanceId,
        parameters: ActionParameters,
    ) {
        val taskId = parameters[WidgetTaskIdKey] ?: return
        val expectedUid = parameters[WidgetExpectedUidKey]
        val app = context.applicationContext as TodoApplication
        if (expectedUid != null && expectedUid != app.repository.activeUid) {
            TodoWidgetUpdater.updateAllBounded(context)
            return
        }
        app.repository.toggleTaskImportant(taskId)
        TodoWidgetUpdater.updateAllBounded(context)
    }
}

class SyncNowAction : ActionCallback {
    override suspend fun onAction(
        context: Context,
        glanceId: GlanceId,
        parameters: ActionParameters,
    ) {
        val app = context.applicationContext as TodoApplication
        app.repository.refreshSnapshot(notifyWidgets = false)
        if (app.authManager.snapshot.value.status == AuthStatus.AUTHENTICATED) {
            app.triggerBackgroundSync(debounceMs = 0L)
        }
        TodoWidgetUpdater.updateAllBounded(context, force = true)
    }
}

object WidgetIntents {
    internal fun taskAction(taskId: String): String = "fun.yunle.todo.action.WIDGET_OPEN_TASK.$taskId"

    fun openFilter(context: Context, filterKey: String, appWidgetId: Int): Intent =
        Intent(context, MainActivity::class.java).apply {
            action = "fun.yunle.todo.action.WIDGET_OPEN_FILTER.$appWidgetId.$filterKey"
            putExtra(MainActivity.EXTRA_FILTER_KEY, filterKey)
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }

    fun openTask(context: Context, taskId: String, filterKey: String): Intent =
        Intent(context, MainActivity::class.java).apply {
            action = taskAction(taskId)
            putExtra(MainActivity.EXTRA_TASK_ID, taskId)
            putExtra(MainActivity.EXTRA_FILTER_KEY, filterKey)
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }

    fun quickAdd(context: Context, filterKey: String, appWidgetId: Int): Intent =
        QuickAddActivity.createIntent(
            context = context,
            filterKey = filterKey,
            actionTag = "widget_${appWidgetId}_${filterKey}",
        ).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK
        }

    fun configureWidget(context: Context, appWidgetId: Int, kind: WidgetKind): Intent =
        Intent(context, WidgetConfigActivity::class.java).apply {
            action = "fun.yunle.todo.action.WIDGET_CONFIG.$appWidgetId"
            putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, appWidgetId)
            putExtra(WidgetConfigActivity.EXTRA_WIDGET_KIND, kind.key)
            flags = Intent.FLAG_ACTIVITY_NEW_TASK
        }
}
