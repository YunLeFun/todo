package `fun`.yunle.todo.widget

import android.content.Context
import android.content.Intent
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.glance.ColorFilter
import androidx.glance.GlanceId
import androidx.glance.GlanceModifier
import androidx.glance.GlanceTheme
import androidx.glance.Image
import androidx.glance.ImageProvider
import androidx.glance.action.ActionParameters
import androidx.glance.action.actionParametersOf
import androidx.glance.action.actionStartActivity
import androidx.glance.action.clickable
import androidx.glance.appwidget.GlanceAppWidget
import androidx.glance.appwidget.GlanceAppWidgetReceiver
import androidx.glance.appwidget.action.ActionCallback
import androidx.glance.appwidget.action.actionRunCallback
import androidx.glance.appwidget.action.actionStartActivity
import androidx.glance.appwidget.cornerRadius
import androidx.glance.appwidget.lazy.LazyColumn
import androidx.glance.appwidget.lazy.items
import androidx.glance.appwidget.provideContent
import androidx.glance.background
import androidx.glance.layout.Alignment
import androidx.glance.layout.Box
import androidx.glance.layout.Column
import androidx.glance.layout.Row
import androidx.glance.layout.Spacer
import androidx.glance.layout.fillMaxSize
import androidx.glance.layout.fillMaxWidth
import androidx.glance.layout.height
import androidx.glance.layout.padding
import androidx.glance.layout.size
import androidx.glance.layout.width
import androidx.glance.material3.ColorProviders
import androidx.glance.text.FontWeight
import androidx.glance.text.Text
import androidx.glance.text.TextStyle
import `fun`.yunle.todo.MainActivity
import `fun`.yunle.todo.QuickAddActivity
import `fun`.yunle.todo.R
import `fun`.yunle.todo.TodoApplication
import `fun`.yunle.todo.data.DueTone
import `fun`.yunle.todo.data.TodoDateUtils
import `fun`.yunle.todo.data.model.TodoTaskItem
import java.time.LocalDate

val TodoGlanceColorProviders = ColorProviders(
    light = lightColorScheme(
        primary = Color(0xFF2563EB),
        onPrimary = Color.White,
        surface = Color(0xFFFFFFFF),
        onSurface = Color(0xFF0F172A),
        surfaceVariant = Color(0xFFF1F5F9),
        onSurfaceVariant = Color(0xFF64748B),
        error = Color(0xFFDC2626),
    ),
    dark = darkColorScheme(
        primary = Color(0xFF60A5FA),
        onPrimary = Color(0xFF0F172A),
        surface = Color(0xFF111827),
        onSurface = Color(0xFFF8FAFC),
        surfaceVariant = Color(0xFF1E293B),
        onSurfaceVariant = Color(0xFF94A3B8),
        error = Color(0xFFF87171),
    ),
)

private val TaskIdKey = ActionParameters.Key<String>("task_id")

class TodoListWidget : GlanceAppWidget() {
    override suspend fun provideGlance(context: Context, id: GlanceId) {
        val repository = (context.applicationContext as TodoApplication).repository
        repository.refreshSnapshot(notifyWidgets = false)

        provideContent {
            val snapshot by repository.snapshot.collectAsState()
            val today = LocalDate.now()
            val incomplete = snapshot.tasks.filter { !it.value.isCompleted }
            val tasks = incomplete.sortedWith(
                compareByDescending<TodoTaskItem> { TodoDateUtils.isDueTodayOrOverdue(it.value.dueDateKey, today) }
                    .thenBy { it.value.dueDateKey ?: "9999-99-99" }
                    .thenByDescending { it.value.isImportant }
                    .thenByDescending { it.updatedAt },
            ).take(15)

            GlanceTheme(colors = TodoGlanceColorProviders) {
                TodoListWidgetContent(
                    context = context,
                    tasks = tasks,
                    totalRemaining = incomplete.size,
                    today = today,
                )
            }
        }
    }
}

@Composable
private fun TodoListWidgetContent(
    context: Context,
    tasks: List<TodoTaskItem>,
    totalRemaining: Int,
    today: LocalDate,
) {
    Column(
        modifier = GlanceModifier
            .fillMaxSize()
            .background(GlanceTheme.colors.surface)
            .cornerRadius(20.dp)
            .padding(14.dp),
    ) {
        Row(
            modifier = GlanceModifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Row(
                modifier = GlanceModifier
                    .defaultWeight()
                    .clickable(actionStartActivity<MainActivity>()),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = "云乐坊待办",
                    style = TextStyle(
                        color = GlanceTheme.colors.onSurface,
                        fontSize = 15.sp,
                        fontWeight = FontWeight.Bold,
                    ),
                )
                if (totalRemaining > 0) {
                    Spacer(GlanceModifier.width(6.dp))
                    Text(
                        text = "$totalRemaining",
                        style = TextStyle(
                            color = GlanceTheme.colors.onSurfaceVariant,
                            fontSize = 13.sp,
                            fontWeight = FontWeight.Medium,
                        ),
                    )
                }
            }

            Box(
                modifier = GlanceModifier
                    .size(30.dp)
                    .cornerRadius(15.dp)
                    .background(GlanceTheme.colors.primary)
                    .clickable(actionStartActivity<QuickAddActivity>()),
                contentAlignment = Alignment.Center,
            ) {
                Image(
                    provider = ImageProvider(R.drawable.ic_add),
                    contentDescription = "快速添加",
                    colorFilter = ColorFilter.tint(GlanceTheme.colors.onPrimary),
                    modifier = GlanceModifier.size(16.dp),
                )
            }
        }

        Spacer(GlanceModifier.height(10.dp))

        if (tasks.isEmpty()) {
            Box(
                modifier = GlanceModifier
                    .fillMaxSize()
                    .clickable(actionStartActivity<QuickAddActivity>()),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    text = "今天已清空 · 点 + 快速记录",
                    style = TextStyle(
                        color = GlanceTheme.colors.onSurfaceVariant,
                        fontSize = 13.sp,
                    ),
                )
            }
        } else {
            LazyColumn(modifier = GlanceModifier.fillMaxSize()) {
                items(tasks, itemId = { it.id.hashCode().toLong() }) { task ->
                    WidgetTaskRow(context = context, task = task, today = today)
                }
            }
        }
    }
}

@Composable
private fun WidgetTaskRow(
    context: Context,
    task: TodoTaskItem,
    today: LocalDate,
) {
    val dueDisplay = TodoDateUtils.formatDueDisplay(task.value.dueDateKey, today)
    val openIntent = Intent(context, MainActivity::class.java).apply {
        putExtra(MainActivity.EXTRA_TASK_ID, task.id)
        flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
    }

    Row(
        modifier = GlanceModifier
            .fillMaxWidth()
            .padding(vertical = 5.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(
            modifier = GlanceModifier
                .size(28.dp)
                .clickable(
                    actionRunCallback<ToggleTaskAction>(
                        actionParametersOf(TaskIdKey to task.id),
                    ),
                ),
            contentAlignment = Alignment.CenterStart,
        ) {
            Image(
                provider = ImageProvider(R.drawable.ic_checkbox_unchecked),
                contentDescription = "完成待办",
                modifier = GlanceModifier.size(20.dp),
            )
        }

        Spacer(GlanceModifier.width(6.dp))

        Row(
            modifier = GlanceModifier
                .defaultWeight()
                .clickable(actionStartActivity(openIntent)),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                text = task.value.title,
                style = TextStyle(
                    color = GlanceTheme.colors.onSurface,
                    fontSize = 14.sp,
                ),
                maxLines = 1,
                modifier = GlanceModifier.defaultWeight(),
            )

            if (dueDisplay != null) {
                Spacer(GlanceModifier.width(6.dp))
                Text(
                    text = dueDisplay.label,
                    style = TextStyle(
                        color = if (dueDisplay.tone == DueTone.OVERDUE) {
                            GlanceTheme.colors.error
                        } else {
                            GlanceTheme.colors.primary
                        },
                        fontSize = 11.sp,
                    ),
                )
            }

            if (task.value.isImportant) {
                Spacer(GlanceModifier.width(4.dp))
                Image(
                    provider = ImageProvider(R.drawable.ic_star),
                    contentDescription = "重要",
                    modifier = GlanceModifier.size(13.dp),
                )
            }
        }
    }
}

class ToggleTaskAction : ActionCallback {
    override suspend fun onAction(
        context: Context,
        glanceId: GlanceId,
        parameters: ActionParameters,
    ) {
        val taskId = parameters[TaskIdKey] ?: return
        val app = context.applicationContext as TodoApplication
        app.repository.toggleTaskCompleted(taskId)
        TodoWidgetUpdater.updateAll(context)
        app.triggerBackgroundSync(debounceMs = 0L)
    }
}

class TodoListWidgetReceiver : GlanceAppWidgetReceiver() {
    override val glanceAppWidget: GlanceAppWidget = TodoListWidget()
}
