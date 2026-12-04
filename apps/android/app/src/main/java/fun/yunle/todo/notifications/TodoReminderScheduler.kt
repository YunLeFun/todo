package `fun`.yunle.todo.notifications

import android.Manifest
import android.app.AlarmManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.content.ContextCompat
import `fun`.yunle.todo.data.TodoDateUtils
import `fun`.yunle.todo.data.TodoUiSnapshot
import `fun`.yunle.todo.data.model.TodoTaskItem
import java.time.Instant

class TodoReminderScheduler(private val context: Context) {
    private val appContext = context.applicationContext
    private val prefs = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    private val lock = Any()

    fun ensureNotificationChannel() {
        val manager = appContext.getSystemService(NotificationManager::class.java) ?: return
        val existing = manager.getNotificationChannel(CHANNEL_ID)
        if (existing != null) return
        val channel = NotificationChannel(
            CHANNEL_ID,
            "待办提醒",
            NotificationManager.IMPORTANCE_HIGH,
        ).apply {
            description = "待办事项到期与定时提醒"
            enableVibration(true)
        }
        manager.createNotificationChannel(channel)
    }

    fun hasNotificationPermission(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return true
        return ContextCompat.checkSelfPermission(
            appContext,
            Manifest.permission.POST_NOTIFICATIONS,
        ) == PackageManager.PERMISSION_GRANTED
    }

    fun markDelivered(uid: String, taskId: String, fireMillis: Long) {
        val key = compositeKey(uid, taskId, fireMillis)
        synchronized(lock) {
            val delivered = prefs.getStringSet(KEY_DELIVERED_KEYS, emptySet())?.toMutableSet()
                ?: mutableSetOf()
            if (delivered.add(key)) {
                prefs.edit().putStringSet(KEY_DELIVERED_KEYS, delivered).apply()
            }
        }
    }

    fun reconcile(snapshot: TodoUiSnapshot, nowMillis: Long = System.currentTimeMillis()) {
        ensureNotificationChannel()
        val alarmManager = appContext.getSystemService(AlarmManager::class.java) ?: return
        val notificationManager = appContext.getSystemService(NotificationManager::class.java)

        val activeReminders = LinkedHashMap<String, Pair<TodoTaskItem, Long>>()
        for (task in snapshot.tasks) {
            if (task.value.isCompleted || !task.value.isReminderOn) continue
            val fireMillis = TodoDateUtils.parseLocalDateTime(task.value.reminderDateTime)
                ?.toInstant()
                ?.toEpochMilli()
                ?: continue
            activeReminders[task.id.lowercase()] = task to fireMillis
        }

        synchronized(lock) {
            val previousKeys = prefs.getStringSet(KEY_SCHEDULED_KEYS, emptySet())?.toSet().orEmpty()
            val previousDelivered = prefs.getStringSet(KEY_DELIVERED_KEYS, emptySet())?.toSet().orEmpty()

            val validDelivered = mutableSetOf<String>()
            for (deliveredKey in previousDelivered) {
                val entry = parseCompositeKey(deliveredKey) ?: continue
                val currentFire = activeReminders[entry.taskId]?.second
                if (entry.uid == snapshot.activeUid && currentFire == entry.fireMillis) {
                    validDelivered.add(deliveredKey)
                } else {
                    notificationManager?.cancel(notificationIdFor(entry.uid, entry.taskId))
                }
            }

            val retainedPendingKeys = mutableSetOf<String>()
            for (oldKey in previousKeys) {
                val entry = parseCompositeKey(oldKey) ?: continue
                val currentFire = activeReminders[entry.taskId]?.second
                val stillValid = entry.uid == snapshot.activeUid && currentFire == entry.fireMillis
                if (stillValid && oldKey !in validDelivered && entry.fireMillis <= nowMillis) {
                    if (retainedPendingKeys.size < MAX_SCHEDULED_REMINDERS) {
                        retainedPendingKeys.add(oldKey)
                    }
                }
            }

            val remainingSlots = (MAX_SCHEDULED_REMINDERS - retainedPendingKeys.size).coerceAtLeast(0)
            val upcoming = activeReminders.values.asSequence()
                .filter { (task, fireMillis) ->
                    val key = compositeKey(snapshot.activeUid, task.id, fireMillis)
                    fireMillis > nowMillis && key !in validDelivered
                }
                .sortedBy { it.second }
                .take(remainingSlots)
                .toList()

            val nextScheduledKeys = retainedPendingKeys.toMutableSet()
            for ((task, fireMillis) in upcoming) {
                val pending = buildFirePendingIntent(
                    uid = snapshot.activeUid,
                    taskId = task.id,
                    flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                ) ?: continue
                scheduleAlarm(alarmManager, fireMillis, pending)
                nextScheduledKeys.add(compositeKey(snapshot.activeUid, task.id, fireMillis))
            }

            for (oldKey in previousKeys) {
                val entry = parseCompositeKey(oldKey) ?: continue
                val currentFire = activeReminders[entry.taskId]?.second
                val stillValid = entry.uid == snapshot.activeUid && currentFire == entry.fireMillis
                if (oldKey !in nextScheduledKeys) {
                    val pending = buildFirePendingIntent(
                        uid = entry.uid,
                        taskId = entry.taskId,
                        flags = PendingIntent.FLAG_NO_CREATE or PendingIntent.FLAG_IMMUTABLE,
                    )
                    if (pending != null) {
                        alarmManager.cancel(pending)
                        pending.cancel()
                    }
                }
                if (!stillValid) {
                    notificationManager?.cancel(notificationIdFor(entry.uid, entry.taskId))
                }
            }

            prefs.edit()
                .putStringSet(KEY_SCHEDULED_KEYS, nextScheduledKeys)
                .putStringSet(KEY_DELIVERED_KEYS, validDelivered)
                .apply()
        }
    }

    fun cancelAll() {
        val alarmManager = appContext.getSystemService(AlarmManager::class.java)
        val notificationManager = appContext.getSystemService(NotificationManager::class.java)
        synchronized(lock) {
            val previousKeys = prefs.getStringSet(KEY_SCHEDULED_KEYS, emptySet())?.toSet().orEmpty()
            for (oldKey in previousKeys) {
                val entry = parseCompositeKey(oldKey) ?: continue
                val pending = buildFirePendingIntent(
                    uid = entry.uid,
                    taskId = entry.taskId,
                    flags = PendingIntent.FLAG_NO_CREATE or PendingIntent.FLAG_IMMUTABLE,
                )
                if (pending != null && alarmManager != null) {
                    alarmManager.cancel(pending)
                    pending.cancel()
                }
            }
            prefs.edit()
                .remove(KEY_SCHEDULED_KEYS)
                .remove(KEY_DELIVERED_KEYS)
                .apply()
        }
        notificationManager?.cancelAll()
    }

    private fun scheduleAlarm(
        alarmManager: AlarmManager,
        triggerAtMillis: Long,
        pendingIntent: PendingIntent,
    ) {
        val canExact = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            runCatching { alarmManager.canScheduleExactAlarms() }.getOrDefault(false)
        } else {
            true
        }
        if (canExact) {
            runCatching {
                alarmManager.setExactAndAllowWhileIdle(
                    AlarmManager.RTC_WAKEUP,
                    triggerAtMillis,
                    pendingIntent,
                )
            }.onFailure {
                alarmManager.setAndAllowWhileIdle(
                    AlarmManager.RTC_WAKEUP,
                    triggerAtMillis,
                    pendingIntent,
                )
            }
        } else {
            alarmManager.setAndAllowWhileIdle(
                AlarmManager.RTC_WAKEUP,
                triggerAtMillis,
                pendingIntent,
            )
        }
    }

    private fun buildFirePendingIntent(
        uid: String,
        taskId: String,
        flags: Int,
    ): PendingIntent? {
        val intent = Intent(appContext, TodoReminderReceiver::class.java).apply {
            action = TodoReminderReceiver.ACTION_FIRE_REMINDER
            putExtra(TodoReminderReceiver.EXTRA_UID, uid)
            putExtra(TodoReminderReceiver.EXTRA_TASK_ID, taskId)
        }
        return PendingIntent.getBroadcast(
            appContext,
            requestCodeFor(uid, taskId),
            intent,
            flags,
        )
    }

    companion object {
        const val CHANNEL_ID = "yunle_todo_reminders"
        const val MAX_SCHEDULED_REMINDERS = 60
        private const val PREFS_NAME = "yunle_todo_reminders_prefs"
        private const val KEY_SCHEDULED_KEYS = "scheduled_keys"
        private const val KEY_DELIVERED_KEYS = "delivered_keys"

        private data class ScheduledReminderEntry(
            val uid: String,
            val taskId: String,
            val fireMillis: Long,
        )

        fun notificationIdFor(uid: String, taskId: String): Int =
            ("$uid:${taskId.lowercase()}").hashCode()

        private fun requestCodeFor(uid: String, taskId: String): Int =
            ("alarm:$uid:${taskId.lowercase()}").hashCode()

        private fun compositeKey(uid: String, taskId: String, fireMillis: Long): String =
            "$uid\u0000${taskId.lowercase()}\u0000$fireMillis"

        private fun parseCompositeKey(key: String): ScheduledReminderEntry? {
            val parts = key.split('\u0000')
            if (parts.size != 3) return null
            val uid = parts[0]
            val taskId = parts[1]
            val fireMillis = parts[2].toLongOrNull() ?: return null
            if (uid.isEmpty() || taskId.isEmpty()) return null
            return ScheduledReminderEntry(uid = uid, taskId = taskId, fireMillis = fireMillis)
        }

        fun shouldFireTaskReminder(task: TodoTaskItem?, now: Instant = Instant.now()): Boolean {
            if (task == null || task.value.isCompleted || !task.value.isReminderOn) return false
            val fireInstant = TodoDateUtils.parseLocalDateTime(task.value.reminderDateTime)?.toInstant()
                ?: return false
            return !fireInstant.isAfter(now.plusSeconds(60))
        }
    }
}
