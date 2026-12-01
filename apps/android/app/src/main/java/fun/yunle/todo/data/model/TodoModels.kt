package `fun`.yunle.todo.data.model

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

data class TodoDateTime(
    val dateTime: String,
    val timeZone: String? = null,
)

data class TodoBody(
    val content: String,
    val contentType: String = "text",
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
    val rawJson: String,
) {
    val isCompleted: Boolean get() = status == TodoStatus.COMPLETED
    val isImportant: Boolean get() = importance == TodoImportance.HIGH

    /**
     * Extract YYYY-MM-DD local date key from dueDateTime if present.
     */
    val dueDateKey: String?
        get() = dueDateTime?.dateTime?.take(10)?.takeIf { it.length == 10 && it[4] == '-' && it[7] == '-' }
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
