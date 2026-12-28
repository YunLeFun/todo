package `fun`.yunle.todo.data.local

import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.database.sqlite.SQLiteDatabase
import `fun`.yunle.todo.data.model.OptionalPatch
import `fun`.yunle.todo.data.model.PartitionMeta
import `fun`.yunle.todo.data.model.QueuedMutation
import `fun`.yunle.todo.data.model.TodoChecklistItem
import `fun`.yunle.todo.data.model.TodoJson
import `fun`.yunle.todo.data.model.TodoRecord
import `fun`.yunle.todo.data.model.TodoRecordKind
import `fun`.yunle.todo.data.model.TodoRecurrenceEngine
import `fun`.yunle.todo.data.model.TodoReminderEntry
import `fun`.yunle.todo.data.model.TodoStatus
import org.json.JSONArray
import org.json.JSONObject
import java.math.BigDecimal
import java.time.Instant
import java.time.LocalDate
import java.util.UUID

sealed interface MutationDraft {
    data object Abort : MutationDraft
    data class Apply(
        val valueJson: String?,
        val removeGroup: Boolean = false,
    ) : MutationDraft
}

data class PulledApplyResult(
    val appliedCount: Int,
    val skippedCount: Int,
)

data class RecurringCompletionResult(
    val updatedParent: TodoRecord,
    val spawnedSuccessor: TodoRecord?,
)

interface TodoLocalStore {
    fun listRecords(uid: String): List<TodoRecord>
    fun getRecord(uid: String, id: String): TodoRecord?
    fun putRecords(uid: String, records: List<TodoRecord>)
    fun putPulledRecordsSkippingPending(uid: String, records: List<TodoRecord>): PulledApplyResult
    fun applyAuthoritativeAttachmentRecord(uid: String, serverRecord: TodoRecord)

    fun listMutations(uid: String): List<QueuedMutation>
    fun putMutation(mutation: QueuedMutation)
    fun enqueueMutationAndRecord(uid: String, mutation: QueuedMutation?, record: TodoRecord)
    fun mutateRecordAndEnqueue(
        uid: String,
        id: String,
        kind: TodoRecordKind,
        localOnly: Boolean,
        createdAt: Long,
        nowIso: String,
        mutationIdOverride: String? = null,
        dependsOnMutationId: String? = null,
        transform: (persisted: TodoRecord?) -> MutationDraft,
    ): TodoRecord?

    fun completeRecurringTaskAndEnqueue(
        uid: String,
        taskId: String,
        localOnly: Boolean,
        createdAt: Long,
        nowIso: String,
        today: LocalDate = LocalDate.now(),
        transform: (persisted: TodoRecord?) -> MutationDraft,
    ): RecurringCompletionResult?

    fun deleteList(
        uid: String,
        listId: String,
        deleteTasks: Boolean = false,
        localOnly: Boolean,
        createdAt: Long,
        nowIso: String,
    ): Boolean

    fun deleteListAndMoveTasksToInbox(
        uid: String,
        listId: String,
        localOnly: Boolean,
        createdAt: Long,
        nowIso: String,
    ): Boolean = deleteList(
        uid = uid,
        listId = listId,
        deleteTasks = false,
        localOnly = localOnly,
        createdAt = createdAt,
        nowIso = nowIso,
    )

    fun confirmMutation(uid: String, mutationId: String, serverRecord: TodoRecord)
    fun resolveDroppedMutation(
        uid: String,
        mutationId: String,
        upsertRecord: TodoRecord? = null,
        deleteRecordId: String? = null,
        resetCursor: Boolean = false,
        cancelDependents: Boolean = false,
        expectedVersion: Int? = null,
    ): Boolean

    fun getMeta(uid: String): PartitionMeta
    fun putMeta(meta: PartitionMeta)
    fun getListGroupPrefsJson(uid: String): String?
    fun putListGroupPrefsJson(uid: String, prefsJson: String)
    fun exportLocalSnapshotJson(uid: String): String
}

class SqliteTodoLocalStore(context: Context) : TodoLocalStore {
    private val dbHelper = TodoDatabaseHelper(context)

    override fun listRecords(uid: String): List<TodoRecord> {
        val db = dbHelper.readableDatabase
        val records = mutableListOf<TodoRecord>()
        db.query(
            TABLE_RECORDS,
            RECORD_COLUMNS,
            "uid = ?",
            arrayOf(uid),
            null,
            null,
            null,
        ).use { cursor ->
            while (cursor.moveToNext()) {
                records.add(cursor.toTodoRecord())
            }
        }
        return records
    }

    override fun getRecord(uid: String, id: String): TodoRecord? =
        readRecord(dbHelper.readableDatabase, uid, id)

    override fun putRecords(uid: String, records: List<TodoRecord>) {
        if (records.isEmpty()) return
        val db = dbHelper.writableDatabase
        db.beginTransaction()
        try {
            for (record in records) {
                upsertRecord(db, uid, record)
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    override fun putPulledRecordsSkippingPending(uid: String, records: List<TodoRecord>): PulledApplyResult {
        if (records.isEmpty()) return PulledApplyResult(appliedCount = 0, skippedCount = 0)
        val db = dbHelper.writableDatabase
        var applied = 0
        var skipped = 0
        db.beginTransaction()
        try {
            val pendingIds = HashSet<String>()
            db.rawQuery(
                "SELECT DISTINCT id FROM $TABLE_MUTATIONS WHERE uid = ?",
                arrayOf(uid),
            ).use { cursor ->
                while (cursor.moveToNext()) {
                    pendingIds.add(cursor.getString(0).lowercase())
                }
            }
            for (record in records) {
                val normalizedId = record.id.lowercase()
                if (normalizedId in pendingIds) {
                    skipped += 1
                    continue
                }
                val existing = readRecord(db, uid, normalizedId)
                if (existing != null && record.version < existing.version) {
                    continue
                }
                upsertRecord(db, uid, record)
                applied += 1
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
        return PulledApplyResult(appliedCount = applied, skippedCount = skipped)
    }

    override fun applyAuthoritativeAttachmentRecord(uid: String, serverRecord: TodoRecord) {
        val normalizedId = serverRecord.id.lowercase()
        val db = dbHelper.writableDatabase
        db.beginTransaction()
        try {
            val pending = mutableListOf<QueuedMutation>()
            db.query(
                TABLE_MUTATIONS,
                MUTATION_COLUMNS,
                "uid = ? AND id = ?",
                arrayOf(uid, normalizedId),
                null,
                null,
                "seq ASC, created_at ASC",
            ).use { cursor ->
                while (cursor.moveToNext()) {
                    pending.add(cursor.toQueuedMutation())
                }
            }

            if (pending.isEmpty()) {
                val existing = readRecord(db, uid, normalizedId)
                if (existing != null && serverRecord.version < existing.version) {
                    db.setTransactionSuccessful()
                    return
                }
                upsertRecord(db, uid, serverRecord)
                db.setTransactionSuccessful()
                return
            }

            val serverAttachments: JSONArray? = serverRecord.valueJson
                ?.let { raw -> runCatching { JSONObject(raw).optJSONArray("attachments") }.getOrNull() }
                ?.takeIf { it.length() > 0 }

            fun spliceAttachments(rawJson: String): String {
                val obj = runCatching { JSONObject(rawJson) }.getOrNull() ?: return rawJson
                if (serverAttachments != null) {
                    obj.put("attachments", serverAttachments)
                } else {
                    obj.remove("attachments")
                }
                return obj.toString()
            }

            fun jsonValuesEqual(a: Any?, b: Any?): Boolean {
                val aNull = a == null || a == JSONObject.NULL
                val bNull = b == null || b == JSONObject.NULL
                if (aNull || bNull) return aNull && bNull
                return when {
                    a is JSONObject && b is JSONObject -> {
                        if (a.length() != b.length()) return false
                        val keys = a.keys()
                        while (keys.hasNext()) {
                            val key = keys.next()
                            if (!b.has(key) || !jsonValuesEqual(a.opt(key), b.opt(key))) {
                                return false
                            }
                        }
                        true
                    }
                    a is JSONArray && b is JSONArray -> {
                        if (a.length() != b.length()) return false
                        for (i in 0 until a.length()) {
                            if (!jsonValuesEqual(a.opt(i), b.opt(i))) return false
                        }
                        true
                    }
                    a is Number && b is Number -> runCatching {
                        BigDecimal(a.toString()).compareTo(BigDecimal(b.toString())) == 0
                    }.getOrElse { a == b }
                    else -> a == b
                }
            }

            fun parseObjectWithoutAttachments(rawJson: String): JSONObject? {
                val parsed = runCatching { JSONObject(rawJson) }.getOrNull() ?: return null
                parsed.remove("attachments")
                return parsed
            }

            val serverObjWithoutAttachments = if (serverRecord.deletedAt == null) {
                serverRecord.valueJson?.let { parseObjectWithoutAttachments(it) }
            } else {
                null
            }

            val canSafelyRebase = serverObjWithoutAttachments != null &&
                pending.all { mut ->
                    val baseObj = mut.baseValueJson?.let { parseObjectWithoutAttachments(it) }
                    mut.version > 0 &&
                        mut.version + 1 == serverRecord.version &&
                        mut.attempts == 0 &&
                        mut.valueJson != null &&
                        baseObj != null &&
                        jsonValuesEqual(baseObj, serverObjWithoutAttachments)
                }

            if (canSafelyRebase) {
                for (mut in pending) {
                    val mutValueJson = mut.valueJson ?: continue
                    val newMutationId = UUID.randomUUID().toString()
                    val nextValueJson = spliceAttachments(mutValueJson)
                    val values = ContentValues().apply {
                        put("mutation_id", newMutationId)
                        put("version", serverRecord.version)
                        put("value_json", nextValueJson)
                        if (serverRecord.valueJson != null) {
                            put("base_value_json", serverRecord.valueJson)
                        } else {
                            putNull("base_value_json")
                        }
                    }
                    db.update(
                        TABLE_MUTATIONS,
                        values,
                        "uid = ? AND mutation_id = ?",
                        arrayOf(uid, mut.mutationId),
                    )
                    val depValues = ContentValues().apply {
                        put("depends_on_mutation_id", newMutationId)
                    }
                    db.update(
                        TABLE_MUTATIONS,
                        depValues,
                        "uid = ? AND depends_on_mutation_id = ?",
                        arrayOf(uid, mut.mutationId),
                    )
                }
            }

            val existing = readRecord(db, uid, normalizedId)
            if (existing != null) {
                val nextValueJson = if (existing.deletedAt == null) {
                    existing.valueJson?.let { spliceAttachments(it) }
                } else {
                    existing.valueJson
                }
                upsertRecord(
                    db,
                    uid,
                    existing.copy(
                        version = if (canSafelyRebase) maxOf(existing.version, serverRecord.version) else existing.version,
                        valueJson = nextValueJson,
                        createdAt = existing.createdAt ?: serverRecord.createdAt,
                        updatedAt = maxOf(existing.updatedAt, serverRecord.updatedAt),
                    ),
                )
            } else if (canSafelyRebase) {
                upsertRecord(db, uid, serverRecord)
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    override fun listMutations(uid: String): List<QueuedMutation> {
        val db = dbHelper.readableDatabase
        val list = mutableListOf<QueuedMutation>()
        db.query(
            TABLE_MUTATIONS,
            MUTATION_COLUMNS,
            "uid = ?",
            arrayOf(uid),
            null,
            null,
            "seq ASC, created_at ASC",
        ).use { cursor ->
            while (cursor.moveToNext()) {
                list.add(cursor.toQueuedMutation())
            }
        }
        return list
    }

    override fun putMutation(mutation: QueuedMutation) {
        val db = dbHelper.writableDatabase
        db.beginTransaction()
        try {
            val seq = resolveSequenceForMutation(db, mutation)
            insertOrReplaceMutation(db, mutation, seq)
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    override fun enqueueMutationAndRecord(uid: String, mutation: QueuedMutation?, record: TodoRecord) {
        val db = dbHelper.writableDatabase
        db.beginTransaction()
        try {
            if (mutation != null) {
                val nextSeq = allocateNextSequence(db, uid)
                insertOrReplaceMutation(db, mutation, nextSeq)
            }
            upsertRecord(db, uid, record)
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    override fun mutateRecordAndEnqueue(
        uid: String,
        id: String,
        kind: TodoRecordKind,
        localOnly: Boolean,
        createdAt: Long,
        nowIso: String,
        mutationIdOverride: String?,
        dependsOnMutationId: String?,
        transform: (persisted: TodoRecord?) -> MutationDraft,
    ): TodoRecord? {
        val normalizedId = id.lowercase()
        val db = dbHelper.writableDatabase
        db.beginTransaction()
        try {
            val persisted = readRecord(db, uid, normalizedId)
            val draft = transform(persisted)
            if (draft !is MutationDraft.Apply) {
                return null
            }

            val maxQueuedVersion = db.rawQuery(
                "SELECT COALESCE(MAX(version), 0) FROM $TABLE_MUTATIONS WHERE uid = ? AND id = ?",
                arrayOf(uid, normalizedId),
            ).use { cursor ->
                if (cursor.moveToFirst()) cursor.getInt(0) else 0
            }
            val effectiveVersion = maxOf(persisted?.version ?: 0, maxQueuedVersion)

            if (!localOnly) {
                val baseValueJson = resolveBaseValueJson(db, uid, normalizedId, persisted?.valueJson)
                val mutation = QueuedMutation(
                    uid = uid,
                    mutationId = mutationIdOverride ?: UUID.randomUUID().toString(),
                    id = normalizedId,
                    kind = kind,
                    version = effectiveVersion,
                    valueJson = draft.valueJson,
                    createdAt = createdAt,
                    attempts = 0,
                    removeGroup = draft.removeGroup,
                    dependsOnMutationId = dependsOnMutationId,
                    baseValueJson = baseValueJson,
                )
                val nextSeq = allocateNextSequence(db, uid)
                insertOrReplaceMutation(db, mutation, nextSeq)
            }

            val optimisticRecord = TodoRecord(
                id = normalizedId,
                kind = kind,
                version = if (localOnly) effectiveVersion + 1 else effectiveVersion,
                valueJson = draft.valueJson,
                createdAt = if (persisted == null) nowIso else persisted.createdAt,
                updatedAt = nowIso,
                deletedAt = if (draft.valueJson == null) nowIso else null,
            )
            upsertRecord(db, uid, optimisticRecord)
            db.setTransactionSuccessful()
            return optimisticRecord
        } finally {
            db.endTransaction()
        }
    }

    override fun completeRecurringTaskAndEnqueue(
        uid: String,
        taskId: String,
        localOnly: Boolean,
        createdAt: Long,
        nowIso: String,
        today: LocalDate,
        transform: (persisted: TodoRecord?) -> MutationDraft,
    ): RecurringCompletionResult? {
        val normalizedId = taskId.lowercase()
        val db = dbHelper.writableDatabase
        db.beginTransaction()
        try {
            val persisted = readRecord(db, uid, normalizedId)
            val wasCompleted = persisted?.valueJson?.let { raw ->
                runCatching { TodoJson.parseTaskValue(raw).isCompleted }.getOrDefault(false)
            } ?: false
            val draft = transform(persisted)
            if (draft !is MutationDraft.Apply) {
                return null
            }

            val maxQueuedVersion = db.rawQuery(
                "SELECT COALESCE(MAX(version), 0) FROM $TABLE_MUTATIONS WHERE uid = ? AND id = ?",
                arrayOf(uid, normalizedId),
            ).use { cursor ->
                if (cursor.moveToFirst()) cursor.getInt(0) else 0
            }
            val effectiveVersion = maxOf(persisted?.version ?: 0, maxQueuedVersion)
            val parentMutationId = UUID.randomUUID().toString()

            if (!localOnly) {
                val baseValueJson = resolveBaseValueJson(db, uid, normalizedId, persisted?.valueJson)
                val parentMutation = QueuedMutation(
                    uid = uid,
                    mutationId = parentMutationId,
                    id = normalizedId,
                    kind = TodoRecordKind.TASK,
                    version = effectiveVersion,
                    valueJson = draft.valueJson,
                    createdAt = createdAt,
                    attempts = 0,
                    removeGroup = draft.removeGroup,
                    baseValueJson = baseValueJson,
                )
                val nextSeq = allocateNextSequence(db, uid)
                insertOrReplaceMutation(db, parentMutation, nextSeq)
            }

            val updatedParent = TodoRecord(
                id = normalizedId,
                kind = TodoRecordKind.TASK,
                version = if (localOnly) effectiveVersion + 1 else effectiveVersion,
                valueJson = draft.valueJson,
                createdAt = persisted?.createdAt,
                updatedAt = nowIso,
                deletedAt = if (draft.valueJson == null) nowIso else null,
            )
            upsertRecord(db, uid, updatedParent)

            var spawnedSuccessor: TodoRecord? = null
            val parentJson = draft.valueJson
            val parsed = if (!wasCompleted && parentJson != null) {
                runCatching { TodoJson.parseTaskValue(parentJson) }.getOrNull()
            } else {
                null
            }
            val recurrence = parsed?.recurrence
            val nextOcc = if (parsed != null && parsed.isCompleted && recurrence != null) {
                TodoRecurrenceEngine.nextOccurrence(
                    fromBaseDateKey = parsed.dueDateKey,
                    recurrence = recurrence,
                    today = today,
                )
            } else {
                null
            }

            if (parsed != null && nextOcc != null) {
                val parentId = persisted?.id ?: normalizedId
                var chosenId: String? = null
                var chosenAttempt = 0
                for (attempt in 0 until 64) {
                    val candidateId = TodoRecurrenceEngine.deterministicNextTaskId(
                        parentTaskId = parentId,
                        nextDueKey = nextOcc.dueDateKey,
                        attempt = attempt,
                    )
                    val existing = readRecord(db, uid, candidateId)
                    if (existing == null) {
                        chosenId = candidateId
                        chosenAttempt = attempt
                        break
                    }
                    if (existing.deletedAt == null && existing.valueJson != null) {
                        // Active successor already exists for this occurrence.
                        break
                    }
                }

                if (chosenId != null) {
                    val shiftedReminders = parsed.effectiveReminders().mapNotNull { entry ->
                        val shifted = TodoRecurrenceEngine.shiftedReminderDateTime(
                            from = entry.asDateTime(),
                            oldDueKey = parsed.dueDateKey,
                            nextDueKey = nextOcc.dueDateKey,
                        ) ?: return@mapNotNull null
                        TodoReminderEntry(id = entry.id, dateTime = shifted.dateTime, timeZone = shifted.timeZone)
                    }
                    val uncheckedSteps = parsed.checklistItems.mapIndexed { idx, item ->
                        TodoChecklistItem(
                            id = TodoRecurrenceEngine.deterministicChecklistStepId(
                                parentTaskId = parentId,
                                nextDueKey = nextOcc.dueDateKey,
                                stepIndex = idx,
                            ),
                            displayName = item.displayName,
                            isChecked = false,
                        )
                    }
                    val childJson = TodoJson.updateTaskJson(
                        existingRawJson = parentJson!!,
                        status = TodoStatus.NOT_STARTED,
                        dueDateKey = OptionalPatch.Set(nextOcc.dueDateKey),
                        reminders = OptionalPatch.Set(shiftedReminders),
                        recurrence = OptionalPatch.Set(nextOcc.nextRecurrence),
                        myDayDate = OptionalPatch.Set(null),
                        checklistItems = OptionalPatch.Set(uncheckedSteps),
                        nowIso = nowIso,
                    )
                    if (TodoJson.fitsMutationPayloadLimit(childJson)) {
                        if (!localOnly) {
                            val childMutation = QueuedMutation(
                                uid = uid,
                                mutationId = TodoRecurrenceEngine.deterministicChildMutationId(
                                    uid = uid,
                                    parentTaskId = parentId,
                                    nextDueKey = nextOcc.dueDateKey,
                                    attempt = chosenAttempt,
                                ),
                                id = chosenId,
                                kind = TodoRecordKind.TASK,
                                version = 0,
                                valueJson = childJson,
                                createdAt = createdAt + 1L,
                                attempts = 0,
                                removeGroup = false,
                                dependsOnMutationId = parentMutationId,
                            )
                            val childSeq = allocateNextSequence(db, uid)
                            insertOrReplaceMutation(db, childMutation, childSeq)
                        }
                        val childRecord = TodoRecord(
                            id = chosenId,
                            kind = TodoRecordKind.TASK,
                            version = if (localOnly) 1 else 0,
                            valueJson = childJson,
                            createdAt = nowIso,
                            updatedAt = nowIso,
                            deletedAt = null,
                        )
                        upsertRecord(db, uid, childRecord)
                        spawnedSuccessor = childRecord
                    }
                }
            }

            db.setTransactionSuccessful()
            return RecurringCompletionResult(
                updatedParent = updatedParent,
                spawnedSuccessor = spawnedSuccessor,
            )
        } finally {
            db.endTransaction()
        }
    }

    override fun deleteListAndMoveTasksToInbox(
        uid: String,
        listId: String,
        localOnly: Boolean,
        createdAt: Long,
        nowIso: String,
    ): Boolean = deleteList(
        uid = uid,
        listId = listId,
        deleteTasks = false,
        localOnly = localOnly,
        createdAt = createdAt,
        nowIso = nowIso,
    )

    override fun deleteList(
        uid: String,
        listId: String,
        deleteTasks: Boolean,
        localOnly: Boolean,
        createdAt: Long,
        nowIso: String,
    ): Boolean {
        val normalizedListId = listId.lowercase()
        val db = dbHelper.writableDatabase
        db.beginTransaction()
        try {
            val existingList = readRecord(db, uid, normalizedListId)
            if (existingList == null || existingList.kind != TodoRecordKind.LIST || existingList.deletedAt != null) {
                return false
            }

            val memberTasks = mutableListOf<TodoRecord>()
            db.query(
                TABLE_RECORDS,
                RECORD_COLUMNS,
                "uid = ? AND kind = ? AND deleted_at IS NULL AND value_json IS NOT NULL",
                arrayOf(uid, TodoRecordKind.TASK.wireValue),
                null,
                null,
                null,
            ).use { cursor ->
                while (cursor.moveToNext()) {
                    memberTasks.add(cursor.toTodoRecord())
                }
            }

            var seqOffset = 0L
            for (task in memberTasks) {
                val raw = task.valueJson ?: continue
                val parsed = runCatching { TodoJson.parseTaskValue(raw) }.getOrNull() ?: continue
                if (parsed.listId?.lowercase() != normalizedListId) continue

                val maxQueuedTaskVersion = db.rawQuery(
                    "SELECT COALESCE(MAX(version), 0) FROM $TABLE_MUTATIONS WHERE uid = ? AND id = ?",
                    arrayOf(uid, task.id.lowercase()),
                ).use { cursor ->
                    if (cursor.moveToFirst()) cursor.getInt(0) else 0
                }
                val taskEffectiveVersion = maxOf(task.version, maxQueuedTaskVersion)

                if (deleteTasks) {
                    if (!localOnly) {
                        val taskMutation = QueuedMutation(
                            uid = uid,
                            mutationId = UUID.randomUUID().toString(),
                            id = task.id.lowercase(),
                            kind = TodoRecordKind.TASK,
                            version = taskEffectiveVersion,
                            valueJson = null,
                            createdAt = createdAt + seqOffset,
                            attempts = 0,
                        )
                        val nextSeq = allocateNextSequence(db, uid)
                        insertOrReplaceMutation(db, taskMutation, nextSeq)
                        seqOffset += 1L
                    }
                    upsertRecord(
                        db,
                        uid,
                        TodoRecord(
                            id = task.id.lowercase(),
                            kind = TodoRecordKind.TASK,
                            version = if (localOnly) taskEffectiveVersion + 1 else taskEffectiveVersion,
                            valueJson = null,
                            createdAt = task.createdAt,
                            updatedAt = nowIso,
                            deletedAt = nowIso,
                        ),
                    )
                } else {
                    val updatedTaskJson = TodoJson.updateTaskJson(
                        existingRawJson = raw,
                        listId = OptionalPatch.Set(null),
                        nowIso = nowIso,
                    )
                    if (!TodoJson.fitsMutationPayloadLimit(updatedTaskJson)) continue

                    if (!localOnly) {
                        val baseValueJson = resolveBaseValueJson(db, uid, task.id.lowercase(), raw)
                        val taskMutation = QueuedMutation(
                            uid = uid,
                            mutationId = UUID.randomUUID().toString(),
                            id = task.id.lowercase(),
                            kind = TodoRecordKind.TASK,
                            version = taskEffectiveVersion,
                            valueJson = updatedTaskJson,
                            createdAt = createdAt + seqOffset,
                            attempts = 0,
                            baseValueJson = baseValueJson,
                        )
                        val nextSeq = allocateNextSequence(db, uid)
                        insertOrReplaceMutation(db, taskMutation, nextSeq)
                        seqOffset += 1L
                    }
                    upsertRecord(
                        db,
                        uid,
                        TodoRecord(
                            id = task.id.lowercase(),
                            kind = TodoRecordKind.TASK,
                            version = if (localOnly) taskEffectiveVersion + 1 else taskEffectiveVersion,
                            valueJson = updatedTaskJson,
                            createdAt = task.createdAt,
                            updatedAt = nowIso,
                            deletedAt = null,
                        ),
                    )
                }
            }

            val maxQueuedListVersion = db.rawQuery(
                "SELECT COALESCE(MAX(version), 0) FROM $TABLE_MUTATIONS WHERE uid = ? AND id = ?",
                arrayOf(uid, normalizedListId),
            ).use { cursor ->
                if (cursor.moveToFirst()) cursor.getInt(0) else 0
            }
            val listEffectiveVersion = maxOf(existingList.version, maxQueuedListVersion)
            if (!localOnly) {
                val listMutation = QueuedMutation(
                    uid = uid,
                    mutationId = UUID.randomUUID().toString(),
                    id = normalizedListId,
                    kind = TodoRecordKind.LIST,
                    version = listEffectiveVersion,
                    valueJson = null,
                    createdAt = createdAt + seqOffset,
                    attempts = 0,
                )
                val nextSeq = allocateNextSequence(db, uid)
                insertOrReplaceMutation(db, listMutation, nextSeq)
            }
            upsertRecord(
                db,
                uid,
                TodoRecord(
                    id = normalizedListId,
                    kind = TodoRecordKind.LIST,
                    version = if (localOnly) listEffectiveVersion + 1 else listEffectiveVersion,
                    valueJson = null,
                    createdAt = existingList.createdAt,
                    updatedAt = nowIso,
                    deletedAt = nowIso,
                ),
            )

            db.setTransactionSuccessful()
            return true
        } finally {
            db.endTransaction()
        }
    }

    override fun confirmMutation(uid: String, mutationId: String, serverRecord: TodoRecord) {
        val normalizedId = serverRecord.id.lowercase()
        val db = dbHelper.writableDatabase
        db.beginTransaction()
        try {
            db.delete(
                TABLE_MUTATIONS,
                "uid = ? AND mutation_id = ?",
                arrayOf(uid, mutationId),
            )

            // Rebase any queued follow-up mutations for the same record onto the confirmed server version,
            // and keep the optimistic local record value intact until all follow-ups flush.
            val followupsCount = db.rawQuery(
                "SELECT COUNT(*) FROM $TABLE_MUTATIONS WHERE uid = ? AND id = ?",
                arrayOf(uid, normalizedId),
            ).use { cursor ->
                if (cursor.moveToFirst()) cursor.getInt(0) else 0
            }

            if (followupsCount > 0) {
                val rebaseValues = ContentValues().apply {
                    put("version", serverRecord.version)
                    if (serverRecord.valueJson != null) {
                        put("base_value_json", serverRecord.valueJson)
                    } else {
                        putNull("base_value_json")
                    }
                }
                db.update(
                    TABLE_MUTATIONS,
                    rebaseValues,
                    "uid = ? AND id = ?",
                    arrayOf(uid, normalizedId),
                )
                db.update(
                    TABLE_RECORDS,
                    ContentValues().apply { put("version", serverRecord.version) },
                    "uid = ? AND id = ?",
                    arrayOf(uid, normalizedId),
                )
            } else {
                upsertRecord(db, uid, serverRecord)
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    override fun resolveDroppedMutation(
        uid: String,
        mutationId: String,
        upsertRecord: TodoRecord?,
        deleteRecordId: String?,
        resetCursor: Boolean,
        cancelDependents: Boolean,
        expectedVersion: Int?,
    ): Boolean {
        val db = dbHelper.writableDatabase
        db.beginTransaction()
        try {
            if (expectedVersion != null) {
                var shouldAbort = false
                db.query(
                    TABLE_MUTATIONS,
                    arrayOf("version"),
                    "uid = ? AND mutation_id = ?",
                    arrayOf(uid, mutationId),
                    null,
                    null,
                    null,
                ).use { cursor ->
                    if (!cursor.moveToFirst() || cursor.getInt(0) > expectedVersion) {
                        shouldAbort = true
                    }
                }
                if (shouldAbort) {
                    db.setTransactionSuccessful()
                    return false
                }
            }
            db.delete(
                TABLE_MUTATIONS,
                "uid = ? AND mutation_id = ?",
                arrayOf(uid, mutationId),
            )
            var canceledVersionedDependent = false
            if (cancelDependents) {
                val frontier = ArrayDeque<String>()
                frontier.addLast(mutationId)
                val visited = hashSetOf(mutationId)
                while (frontier.isNotEmpty()) {
                    val parentMutId = frontier.removeFirst()
                    val dependents = mutableListOf<Triple<String, String, Int>>()
                    db.query(
                        TABLE_MUTATIONS,
                        arrayOf("mutation_id", "id", "version"),
                        "uid = ? AND depends_on_mutation_id = ?",
                        arrayOf(uid, parentMutId),
                        null,
                        null,
                        null,
                    ).use { cursor ->
                        while (cursor.moveToNext()) {
                            dependents.add(
                                Triple(
                                    cursor.getString(0),
                                    cursor.getString(1).lowercase(),
                                    cursor.getInt(2),
                                ),
                            )
                        }
                    }
                    for ((depMutId, depRecordId, depVersion) in dependents) {
                        db.delete(
                            TABLE_MUTATIONS,
                            "uid = ? AND mutation_id = ?",
                            arrayOf(uid, depMutId),
                        )
                        if (depVersion == 0) {
                            db.delete(
                                TABLE_RECORDS,
                                "uid = ? AND id = ?",
                                arrayOf(uid, depRecordId),
                            )
                            val followUpIds = mutableListOf<String>()
                            db.query(
                                TABLE_MUTATIONS,
                                arrayOf("mutation_id"),
                                "uid = ? AND id = ?",
                                arrayOf(uid, depRecordId),
                                null,
                                null,
                                null,
                            ).use { followCursor ->
                                while (followCursor.moveToNext()) {
                                    followUpIds.add(followCursor.getString(0))
                                }
                            }
                            for (followMutId in followUpIds) {
                                db.delete(
                                    TABLE_MUTATIONS,
                                    "uid = ? AND mutation_id = ?",
                                    arrayOf(uid, followMutId),
                                )
                                if (visited.add(followMutId)) {
                                    frontier.addLast(followMutId)
                                }
                            }
                        } else {
                            canceledVersionedDependent = true
                        }
                        if (visited.add(depMutId)) {
                            frontier.addLast(depMutId)
                        }
                    }
                }
            }
            if (upsertRecord != null) {
                upsertRecord(db, uid, upsertRecord)
            }
            if (!deleteRecordId.isNullOrBlank()) {
                db.delete(
                    TABLE_RECORDS,
                    "uid = ? AND id = ?",
                    arrayOf(uid, deleteRecordId.lowercase()),
                )
            }
            if (resetCursor || canceledVersionedDependent) {
                val existing = readMeta(db, uid)
                upsertMeta(db, existing.copy(cursor = "0"))
            }
            db.setTransactionSuccessful()
            return true
        } finally {
            db.endTransaction()
        }
    }

    override fun getMeta(uid: String): PartitionMeta = readMeta(dbHelper.readableDatabase, uid)

    override fun putMeta(meta: PartitionMeta) {
        val db = dbHelper.writableDatabase
        upsertMeta(db, meta)
    }

    override fun getListGroupPrefsJson(uid: String): String? {
        val db = dbHelper.readableDatabase
        db.query(
            TABLE_LIST_GROUP_PREFS,
            arrayOf("prefs_json"),
            "uid = ?",
            arrayOf(uid),
            null,
            null,
            null,
        ).use { cursor ->
            return if (cursor.moveToFirst()) cursor.getString(0) else null
        }
    }

    override fun putListGroupPrefsJson(uid: String, prefsJson: String) {
        val db = dbHelper.writableDatabase
        val cv = ContentValues().apply {
            put("uid", uid)
            put("prefs_json", prefsJson)
        }
        db.insertWithOnConflict(TABLE_LIST_GROUP_PREFS, null, cv, SQLiteDatabase.CONFLICT_REPLACE)
    }

    override fun exportLocalSnapshotJson(uid: String): String {
        val active = listRecords(uid)
            .filter { it.deletedAt == null && it.valueJson != null }
            .sortedWith(compareBy<TodoRecord> { it.kind.wireValue }.thenBy { it.id })
        val arr = JSONArray()
        for (record in active) {
            arr.put(TodoJson.recordToJson(record))
        }
        return JSONObject().apply {
            put("format", "yunlefun/todo-backup")
            put("version", 1)
            put("exportedAt", Instant.now().toString())
            put("records", arr)
        }.toString(2)
    }

    private fun resolveBaseValueJson(
        db: SQLiteDatabase,
        uid: String,
        normalizedId: String,
        fallback: String?,
    ): String? {
        db.rawQuery(
            "SELECT base_value_json FROM $TABLE_MUTATIONS WHERE uid = ? AND id = ? ORDER BY seq ASC, created_at ASC LIMIT 1",
            arrayOf(uid, normalizedId),
        ).use { cursor ->
            if (cursor.moveToFirst()) {
                return if (cursor.isNull(0)) null else cursor.getString(0)
            }
        }
        return fallback
    }

    private fun readRecord(db: SQLiteDatabase, uid: String, id: String): TodoRecord? {
        val normalizedId = id.lowercase()
        db.query(
            TABLE_RECORDS,
            RECORD_COLUMNS,
            "uid = ? AND id = ?",
            arrayOf(uid, normalizedId),
            null,
            null,
            null,
        ).use { cursor ->
            return if (cursor.moveToFirst()) cursor.toTodoRecord() else null
        }
    }

    private fun resolveSequenceForMutation(db: SQLiteDatabase, mutation: QueuedMutation): Long {
        db.rawQuery(
            "SELECT seq FROM $TABLE_MUTATIONS WHERE mutation_id = ?",
            arrayOf(mutation.mutationId),
        ).use { cursor ->
            if (cursor.moveToFirst()) return cursor.getLong(0)
        }
        return allocateNextSequence(db, mutation.uid)
    }

    private fun allocateNextSequence(db: SQLiteDatabase, uid: String): Long {
        db.rawQuery(
            "SELECT COALESCE(MAX(seq), 0) + 1 FROM $TABLE_MUTATIONS WHERE uid = ?",
            arrayOf(uid),
        ).use { cursor ->
            return if (cursor.moveToFirst()) cursor.getLong(0) else 1L
        }
    }

    private fun insertOrReplaceMutation(db: SQLiteDatabase, mutation: QueuedMutation, seq: Long) {
        val cv = ContentValues().apply {
            put("uid", mutation.uid)
            put("mutation_id", mutation.mutationId)
            put("id", mutation.id.lowercase())
            put("kind", mutation.kind.wireValue)
            put("version", mutation.version)
            if (mutation.valueJson != null) put("value_json", mutation.valueJson) else putNull("value_json")
            put("created_at", mutation.createdAt)
            put("seq", seq)
            put("attempts", mutation.attempts)
            if (mutation.lastError != null) put("last_error", mutation.lastError) else putNull("last_error")
            put("remove_group", if (mutation.removeGroup) 1 else 0)
            if (mutation.dependsOnMutationId != null) {
                put("depends_on_mutation_id", mutation.dependsOnMutationId)
            } else {
                putNull("depends_on_mutation_id")
            }
            if (mutation.baseValueJson != null) {
                put("base_value_json", mutation.baseValueJson)
            } else {
                putNull("base_value_json")
            }
        }
        db.insertWithOnConflict(TABLE_MUTATIONS, null, cv, SQLiteDatabase.CONFLICT_REPLACE)
    }

    private fun readMeta(db: SQLiteDatabase, uid: String): PartitionMeta {
        db.query(
            TABLE_META,
            META_COLUMNS,
            "uid = ?",
            arrayOf(uid),
            null,
            null,
            null,
        ).use { cursor ->
            if (!cursor.moveToFirst()) return PartitionMeta(uid = uid)
            val cursorVal = cursor.getString(1) ?: "0"
            val syncedAt = if (cursor.isNull(2)) null else cursor.getLong(2)
            return PartitionMeta(
                uid = uid,
                cursor = cursorVal,
                lastSyncedAt = syncedAt,
            )
        }
    }

    private fun upsertMeta(db: SQLiteDatabase, meta: PartitionMeta) {
        val cv = ContentValues().apply {
            put("uid", meta.uid)
            put("cursor", meta.cursor)
            if (meta.lastSyncedAt != null) put("last_synced_at", meta.lastSyncedAt) else putNull("last_synced_at")
        }
        db.insertWithOnConflict(TABLE_META, null, cv, SQLiteDatabase.CONFLICT_REPLACE)
    }

    private fun upsertRecord(db: SQLiteDatabase, uid: String, record: TodoRecord) {
        val cv = ContentValues().apply {
            put("uid", uid)
            put("id", record.id.lowercase())
            put("kind", record.kind.wireValue)
            put("version", record.version)
            if (record.valueJson != null) put("value_json", record.valueJson) else putNull("value_json")
            if (record.createdAt != null) put("created_at", record.createdAt) else putNull("created_at")
            put("updated_at", record.updatedAt)
            if (record.deletedAt != null) put("deleted_at", record.deletedAt) else putNull("deleted_at")
        }
        db.insertWithOnConflict(TABLE_RECORDS, null, cv, SQLiteDatabase.CONFLICT_REPLACE)
    }

    private fun Cursor.toTodoRecord(): TodoRecord = TodoRecord(
        id = getString(0),
        kind = TodoRecordKind.fromWire(getString(1)),
        version = getInt(2),
        valueJson = if (isNull(3)) null else getString(3),
        createdAt = if (isNull(4)) null else getString(4),
        updatedAt = getString(5),
        deletedAt = if (isNull(6)) null else getString(6),
    )

    private fun Cursor.toQueuedMutation(): QueuedMutation = QueuedMutation(
        uid = getString(0),
        mutationId = getString(1),
        id = getString(2),
        kind = TodoRecordKind.fromWire(getString(3)),
        version = getInt(4),
        valueJson = if (isNull(5)) null else getString(5),
        createdAt = getLong(6),
        attempts = getInt(7),
        lastError = if (isNull(8)) null else getString(8),
        removeGroup = getInt(9) != 0,
        dependsOnMutationId = if (isNull(10)) null else getString(10),
        baseValueJson = if (isNull(11)) null else getString(11),
    )

    companion object {
        private const val TABLE_RECORDS = "todo_records"
        private const val TABLE_MUTATIONS = "queued_mutations"
        private const val TABLE_META = "partition_meta"
        private const val TABLE_LIST_GROUP_PREFS = "list_group_prefs"

        private val RECORD_COLUMNS = arrayOf("id", "kind", "version", "value_json", "created_at", "updated_at", "deleted_at")
        private val MUTATION_COLUMNS = arrayOf(
            "uid",
            "mutation_id",
            "id",
            "kind",
            "version",
            "value_json",
            "created_at",
            "attempts",
            "last_error",
            "remove_group",
            "depends_on_mutation_id",
            "base_value_json",
        )
        private val META_COLUMNS = arrayOf("uid", "cursor", "last_synced_at")
    }
}
