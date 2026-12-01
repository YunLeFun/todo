package `fun`.yunle.todo.widget

import android.content.Context
import androidx.glance.appwidget.updateAll
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

object TodoWidgetUpdater {
    suspend fun updateAll(context: Context) {
        withContext(Dispatchers.IO) {
            runCatching { TodoListWidget().updateAll(context.applicationContext) }
            runCatching { QuickAddWidget().updateAll(context.applicationContext) }
        }
    }
}
