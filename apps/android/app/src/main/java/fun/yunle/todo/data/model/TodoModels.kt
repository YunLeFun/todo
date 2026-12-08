package `fun`.yunle.todo.data.model

import `fun`.yunle.todo.data.TodoDateUtils
import java.net.URI
import java.time.LocalDate

enum class TodoStatus(val wireValue: String) {
    NOT_STARTED("notStarted"),
    IN_PROGRESS("inProgress"),
    COMPLETED("completed"),
    WAITING_ON_OTHERS("waitingOnOthers"),
    DEFERRED("deferred"),
    ;

    companion object {
        fun fromWire(value: String?): TodoStatus = entries.firstOrNull { it.wireValue == value } ?: NOT_STARTED
    }
}

enum class TodoImportance(val wireValue: String) {
    LOW("low"),
    NORMAL("normal"),
    HIGH("high"),
    ;

    companion object {
        fun fromWire(value: String?): TodoImportance = entries.firstOrNull { it.wireValue == value } ?: NORMAL
    }
}

enum class TodoRecordKind(val wireValue: String) {
    LIST("list"),
    TASK("task"),
    ;

    companion object {
        fun fromWire(value: String): TodoRecordKind = entries.firstOrNull { it.wireValue == value }
            ?: error("Unknown TodoRecordKind: $value")
    }
}

enum class TodoRecurrencePreset(val key: String, val label: String) {
    NONE("none", "不重复"),
    DAILY("daily", "每天"),
    WEEKDAYS("weekdays", "工作日"),
    WEEKLY("weekly", "每周"),
    MONTHLY("monthly", "每月"),
    YEARLY("yearly", "每年"),
}

data class TodoRecurrencePattern(
    val type: String,
    val interval: Int,
    val daysOfWeek: List<String> = emptyList(),
    val dayOfMonth: Int? = null,
    val month: Int? = null,
    val index: String? = null,
    val firstDayOfWeek: String? = null,
)

data class TodoRecurrenceRange(
    val type: String,
    val startDate: String? = null,
    val endDate: String? = null,
    val numberOfOccurrences: Int? = null,
)

data class TodoRecurrence(
    val pattern: TodoRecurrencePattern,
    val range: TodoRecurrenceRange? = null,
    val rawJson: String,
) {
    val displayLabel: String
        get() {
            val interval = maxOf(1, pattern.interval)
            val normalizedDays = pattern.daysOfWeek.map { it.lowercase() }.toSet()
            return when (pattern.type.lowercase()) {
                "daily" -> if (interval == 1) "每天" else "每 $interval 天"
                "weekly" -> {
                    if (interval == 1 && normalizedDays == WEEKDAYS_SET) {
                        "工作日"
                    } else if (interval == 1) {
                        "每周"
                    } else {
                        "每 $interval 周"
                    }
                }
                "absolutemonthly", "relativemonthly" -> if (interval == 1) "每月" else "每 $interval 个月"
                "absoluteyearly", "relativeyearly" -> if (interval == 1) "每年" else "每 $interval 年"
                else -> "重复"
            }
        }

    val preset: TodoRecurrencePreset
        get() {
            val interval = maxOf(1, pattern.interval)
            if (interval != 1) return TodoRecurrencePreset.NONE
            val normalizedDays = pattern.daysOfWeek.map { it.lowercase() }.toSet()
            return when (pattern.type.lowercase()) {
                "daily" -> TodoRecurrencePreset.DAILY
                "weekly" -> if (normalizedDays == WEEKDAYS_SET) {
                    TodoRecurrencePreset.WEEKDAYS
                } else {
                    TodoRecurrencePreset.WEEKLY
                }
                "absolutemonthly", "relativemonthly" -> TodoRecurrencePreset.MONTHLY
                "absoluteyearly", "relativeyearly" -> TodoRecurrencePreset.YEARLY
                else -> TodoRecurrencePreset.NONE
            }
        }

    companion object {
        private val WEEKDAYS_SET = setOf("monday", "tuesday", "wednesday", "thursday", "friday")
    }
}

data class TodoDateTime(
    val dateTime: String,
    val timeZone: String? = null,
)

data class TodoBody(
    val content: String,
    val contentType: String = "text",
)

data class TodoChecklistItem(
    val id: String? = null,
    val displayName: String,
    val isChecked: Boolean = false,
    val rawJson: String? = null,
)

data class TodoLinkedResource(
    val id: String? = null,
    val webUrl: String? = null,
    val applicationName: String? = null,
    val displayName: String? = null,
    val externalId: String? = null,
) {
    val safeHttpsUrl: String?
        get() {
            val raw = webUrl?.trim()?.takeIf { it.isNotEmpty() } ?: return null
            val uri = runCatching { URI(raw) }.getOrNull() ?: return null
            if (!uri.scheme.equals("https", ignoreCase = true)) return null
            if (uri.host.isNullOrBlank()) return null
            return uri.toString()
        }
}

data class TodoListGroupRef(
    val id: String,
    val name: String,
)

data class TodoListValue(
    val title: String,
    val groupId: String? = null,
    val groupName: String? = null,
    val rawJson: String,
)

data class TodoTaskValue(
    val title: String,
    val status: TodoStatus = TodoStatus.NOT_STARTED,
    val listId: String? = null,
    val importance: TodoImportance = TodoImportance.NORMAL,
    val body: TodoBody? = null,
    val dueDateTime: TodoDateTime? = null,
    val completedDateTime: TodoDateTime? = null,
    val reminderDateTime: TodoDateTime? = null,
    val isReminderOn: Boolean = false,
    val recurrence: TodoRecurrence? = null,
    val myDayDate: String? = null,
    val checklistItems: List<TodoChecklistItem> = emptyList(),
    val linkedResources: List<TodoLinkedResource> = emptyList(),
    val sortOrder: Double? = null,
    val rawJson: String,
) {
    val isCompleted: Boolean get() = status == TodoStatus.COMPLETED
    val isImportant: Boolean get() = importance == TodoImportance.HIGH
    val checklistTotal: Int get() = checklistItems.size
    val checklistDone: Int get() = checklistItems.count { it.isChecked }
    val safeLinkedResources: List<TodoLinkedResource>
        get() = linkedResources.filter { it.safeHttpsUrl != null }

    /**
     * Extract YYYY-MM-DD local date key from dueDateTime if present.
     */
    val dueDateKey: String?
        get() = dueDateTime?.dateTime?.take(10)?.takeIf { it.length == 10 && it[4] == '-' && it[7] == '-' }

    fun isInMyDay(today: LocalDate = LocalDate.now()): Boolean =
        myDayDate == TodoDateUtils.todayKey(today)

    fun isTodayOrMyDay(today: LocalDate = LocalDate.now()): Boolean =
        isInMyDay(today) || TodoDateUtils.isDueTodayOrOverdue(dueDateKey, today)
}

data class TodoRecord(
    val id: String,
    val kind: TodoRecordKind,
    val version: Int,
    val valueJson: String?,
    val updatedAt: String,
    val deletedAt: String? = null,
)

data class QueuedMutation(
    val uid: String,
    val mutationId: String,
    val id: String,
    val kind: TodoRecordKind,
    val version: Int,
    val valueJson: String?,
    val createdAt: Long,
    val attempts: Int = 0,
    val lastError: String? = null,
    val removeGroup: Boolean = false,
    val dependsOnMutationId: String? = null,
)

data class PartitionMeta(
    val uid: String,
    val cursor: String = "0",
    val lastSyncedAt: Long? = null,
)

data class SyncPageResponse(
    val records: List<TodoRecord>,
    val cursor: String,
    val hasMore: Boolean,
)

data class MutationSuccessResponse(
    val record: TodoRecord,
)

data class SyncNotice(
    val id: String,
    val kind: Kind,
    val message: String,
) {
    enum class Kind {
        CONFLICT,
        ERROR,
    }
}

data class SyncRunResult(
    val pulledCount: Int,
    val flushedCount: Int,
    val notices: List<SyncNotice>,
    val meta: PartitionMeta,
)

data class TodoListItem(
    val id: String,
    val version: Int,
    val value: TodoListValue,
    val updatedAt: String,
)

data class TodoTaskItem(
    val id: String,
    val version: Int,
    val value: TodoTaskValue,
    val updatedAt: String,
)

data class TodoAttachmentQuota(
    val quotaBytes: Long,
    val usedBytes: Long,
    val todoUsedBytes: Long,
    val externalUsedBytes: Long,
    val reservedBytes: Long,
    val availableBytes: Long,
    val isOverQuota: Boolean,
)

data class TodoEntitlementsAttachments(
    val enabled: Boolean,
    val maxUploadBytes: Long,
    val maxPerTask: Int,
    val quotaUnavailable: Boolean,
    val quota: TodoAttachmentQuota?,
)

data class TodoEntitlementsLimits(
    val maxTasks: Int?,
)

data class TodoEntitlementsUsage(
    val activeTasks: Int,
    val totalLiveTasks: Int,
    val totalLiveLists: Int,
)

data class TodoEntitlementsSnapshot(
    val tier: String,
    val membershipActive: Boolean,
    val membershipStatus: String,
    val limits: TodoEntitlementsLimits,
    val usage: TodoEntitlementsUsage,
    val attachments: TodoEntitlementsAttachments,
)
