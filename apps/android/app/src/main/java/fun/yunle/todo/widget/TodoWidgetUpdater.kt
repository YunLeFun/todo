package `fun`.yunle.todo.widget

import android.content.Context
import androidx.glance.appwidget.GlanceAppWidgetManager
import androidx.glance.appwidget.updateAll
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

object TodoWidgetUpdater {
    suspend fun updateAll(context: Context) {
        val appContext = context.applicationContext
        withContext(Dispatchers.IO) {
            runCatching { TodoListWidget().updateAll(appContext) }
            runCatching { MyDayWidget().updateAll(appContext) }
            runCatching { QuickAddWidget().updateAll(appContext) }
        }
    }

    suspend fun updateWidget(context: Context, appWidgetId: Int, kind: WidgetKind) {
        val appContext = context.applicationContext
        withContext(Dispatchers.IO) {
            val glanceId = runCatching {
                GlanceAppWidgetManager(appContext).getGlanceIdBy(appWidgetId)
            }.getOrNull()

            if (glanceId == null) {
                updateAll(appContext)
                return@withContext
            }

            val updated = runCatching {
                when (kind) {
                    WidgetKind.LIST -> TodoListWidget().update(appContext, glanceId)
                    WidgetKind.MY_DAY -> MyDayWidget().update(appContext, glanceId)
                    WidgetKind.QUICK_ADD -> QuickAddWidget().update(appContext, glanceId)
                }
            }.isSuccess

            if (!updated) {
                updateAll(appContext)
            }
        }
    }
}
