package `fun`.yunle.todo.notifications

import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.core.app.NotificationCompat
import `fun`.yunle.todo.MainActivity
import `fun`.yunle.todo.R
import `fun`.yunle.todo.TodoApplication
import `fun`.yunle.todo.auth.AuthStatus
import `fun`.yunle.todo.data.TodoDateUtils
import `fun`.yunle.todo.data.model.TodoReminderEntry
import java.time.ZonedDateTime

class TodoReminderReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        val action = intent?.action ?: return
        val app = context.applicationContext as? TodoApplication ?: return
        val uid = intent.getStringExtra(EXTRA_UID)?.takeIf { it.isNotBlank() } ?: return
        val taskId = intent.getStringExtra(EXTRA_TASK_ID)?.takeIf { it.isNotBlank() }?.lowercase() ?: return
        val reminderId = intent.getStringExtra(EXTRA_REMINDER_ID)?.trim()?.takeIf { it.isNotEmpty() }
            ?: TodoReminderEntry.PRIMARY_ID

        if (uid != app.repository.activeUid) {
            return
        }

        when (action) {
            ACTION_FIRE_REMINDER -> handleFireReminder(context, app, uid, taskId, reminderId)
            ACTION_COMPLETE_TASK -> handleCompleteTask(context, app, uid, taskId, reminderId)
            ACTION_SNOOZE_TASK -> handleSnoozeTask(context, app, uid, taskId, reminderId)
        }
    }

    private fun handleFireReminder(
        context: Context,
        app: TodoApplication,
        uid: String,
        taskId: String,
        reminderId: String,
    ) {
        val scheduler = app.reminderScheduler
        scheduler.ensureNotificationChannel()
        if (!scheduler.hasNotificationPermission()) {
            return
        }

        val task = app.repository.getTask(taskId)
        if (!TodoReminderScheduler.shouldFireTaskReminder(task, reminderId)) {
            scheduler.reconcile(app.repository.snapshot.value)
            return
        }
        val safeTask = task ?: return
        val matchedEntry = safeTask.value.effectiveReminders().firstOrNull { it.id == reminderId } ?: return

        val listTitle = app.repository.snapshot.value.listTitleById(safeTask.value.listId)
        val dueLabel = TodoDateUtils.formatDueDisplay(safeTask.value.dueDateKey)?.label
        val contentText = listOfNotNull(listTitle, dueLabel).joinToString(" · ").ifBlank {
            "点击查看待办详情"
        }

        val openIntent = Intent(context, MainActivity::class.java).apply {
            this.action = "fun.yunle.todo.action.OPEN_REMINDER.$taskId.$reminderId"
            putExtra(MainActivity.EXTRA_TASK_ID, taskId)
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val openPendingIntent = PendingIntent.getActivity(
            context,
            ("open:$uid:$taskId:$reminderId").hashCode(),
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val completeIntent = Intent(context, TodoReminderReceiver::class.java).apply {
            this.action = ACTION_COMPLETE_TASK
            putExtra(EXTRA_UID, uid)
            putExtra(EXTRA_TASK_ID, taskId)
            putExtra(EXTRA_REMINDER_ID, reminderId)
        }
        val completePendingIntent = PendingIntent.getBroadcast(
            context,
            ("complete:$uid:$taskId:$reminderId").hashCode(),
            completeIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val snoozeIntent = Intent(context, TodoReminderReceiver::class.java).apply {
            this.action = ACTION_SNOOZE_TASK
            putExtra(EXTRA_UID, uid)
            putExtra(EXTRA_TASK_ID, taskId)
            putExtra(EXTRA_REMINDER_ID, reminderId)
        }
        val snoozePendingIntent = PendingIntent.getBroadcast(
            context,
            ("snooze:$uid:$taskId:$reminderId").hashCode(),
            snoozeIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val notification = NotificationCompat.Builder(context, TodoReminderScheduler.CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_checklist)
            .setContentTitle(safeTask.value.title)
            .setContentText(contentText)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_REMINDER)
            .setAutoCancel(true)
            .setContentIntent(openPendingIntent)
            .addAction(0, "完成", completePendingIntent)
            .addAction(0, "推迟 15 分钟", snoozePendingIntent)
            .build()

        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        manager.notify(TodoReminderScheduler.notificationIdFor(uid, taskId, reminderId), notification)
        val fireMillis = TodoDateUtils.parseLocalDateTime(matchedEntry.asDateTime())
            ?.toInstant()
            ?.toEpochMilli()
        if (fireMillis != null) {
            scheduler.markDelivered(uid, taskId, fireMillis, reminderId)
        }
        scheduler.reconcile(app.repository.snapshot.value)
    }

    private fun handleCompleteTask(
        context: Context,
        app: TodoApplication,
        uid: String,
        taskId: String,
        reminderId: String,
    ) {
        val manager = context.getSystemService(NotificationManager::class.java)
        manager?.cancel(TodoReminderScheduler.notificationIdFor(uid, taskId, reminderId))
        app.repository.completeTaskFromWidget(taskId = taskId, expectedUid = uid)
        app.reminderScheduler.reconcile(app.repository.snapshot.value)
        if (app.authManager.snapshot.value.status == AuthStatus.AUTHENTICATED) {
            app.triggerBackgroundSync(debounceMs = 0L)
        }
    }

    private fun handleSnoozeTask(
        context: Context,
        app: TodoApplication,
        uid: String,
        taskId: String,
        reminderId: String,
    ) {
        val manager = context.getSystemService(NotificationManager::class.java)
        manager?.cancel(TodoReminderScheduler.notificationIdFor(uid, taskId, reminderId))
        app.repository.snoozeTaskReminder(
            taskId = taskId,
            reminderId = reminderId,
            snoozeUntil = ZonedDateTime.now().plusMinutes(15),
        )
        app.reminderScheduler.reconcile(app.repository.snapshot.value)
        if (app.authManager.snapshot.value.status == AuthStatus.AUTHENTICATED) {
            app.triggerBackgroundSync(debounceMs = 0L)
        }
    }

    companion object {
        const val ACTION_FIRE_REMINDER = "fun.yunle.todo.action.FIRE_REMINDER"
        const val ACTION_COMPLETE_TASK = "fun.yunle.todo.action.COMPLETE_REMINDER_TASK"
        const val ACTION_SNOOZE_TASK = "fun.yunle.todo.action.SNOOZE_REMINDER_TASK"
        const val EXTRA_UID = "extra_uid"
        const val EXTRA_TASK_ID = "extra_task_id"
        const val EXTRA_REMINDER_ID = "extra_reminder_id"
    }
}

class TodoReminderBootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        val action = intent?.action ?: return
        if (action !in SUPPORTED_ACTIONS) return
        val app = context.applicationContext as? TodoApplication ?: return
        app.repository.refreshSnapshot(notifyWidgets = false)
        app.reminderScheduler.reconcile(app.repository.snapshot.value)
    }

    companion object {
        private val SUPPORTED_ACTIONS = setOf(
            Intent.ACTION_BOOT_COMPLETED,
            Intent.ACTION_TIME_CHANGED,
            Intent.ACTION_TIMEZONE_CHANGED,
            Intent.ACTION_MY_PACKAGE_REPLACED,
        )
    }
}
