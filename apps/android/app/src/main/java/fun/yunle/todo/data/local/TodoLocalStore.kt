package `fun`.yunle.todo.data.local

import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.database.sqlite.SQLiteDatabase
import `fun`.yunle.todo.data.model.PartitionMeta
import `fun`.yunle.todo.data.model.QueuedMutation
import `fun`.yunle.todo.data.model.TodoJson
import `fun`.yunle.todo.data.model.TodoRecord
import `fun`.yunle.todo.data.model.TodoRecordKind
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant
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

interface TodoLocalStore {
    fun listRecords(uid: String): List<TodoRecord>
    fun getRecord(uid: String, id: String): TodoRecord?
    fun putRecords(uid: String, records: List<TodoRecord>)
    fun putPulledRecordsSkippingPending(uid: String, records: List<TodoRecord>): PulledApplyResult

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
        transform: (persisted: TodoRecord?) -> MutationDraft,
    ): TodoRecord?

    fun confirmMutation(uid: String, mutationId: String, serverRecord: TodoRecord)
    fun resolveDroppedMutation(
        uid: String,
        mutationId: String,
        upsertRecord: TodoRecord? = null,
        deleteRecordId: String? = null,
        resetCursor: Boolean = false,
    )

    fun getMeta(uid: String): PartitionMeta
    fun putMeta(meta: PartitionMeta)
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
                )
                val nextSeq = allocateNextSequence(db, uid)
                insertOrReplaceMutation(db, mutation, nextSeq)
            }

            val optimisticRecord = TodoRecord(
                id = normalizedId,
                kind = kind,
                version = if (localOnly) effectiveVersion + 1 else effectiveVersion,
                valueJson = draft.valueJson,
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
    ) {
        val db = dbHelper.writableDatabase
        db.beginTransaction()
        try {
            db.delete(
                TABLE_MUTATIONS,
                "uid = ? AND mutation_id = ?",
                arrayOf(uid, mutationId),
            )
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
            if (resetCursor) {
                val existing = readMeta(db, uid)
                upsertMeta(db, existing.copy(cursor = "0"))
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    override fun getMeta(uid: String): PartitionMeta = readMeta(dbHelper.readableDatabase, uid)

    override fun putMeta(meta: PartitionMeta) {
        val db = dbHelper.writableDatabase
        upsertMeta(db, meta)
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
        updatedAt = getString(4),
        deletedAt = if (isNull(5)) null else getString(5),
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
    )

    companion object {
        private const val TABLE_RECORDS = "todo_records"
        private const val TABLE_MUTATIONS = "queued_mutations"
        private const val TABLE_META = "partition_meta"

        private val RECORD_COLUMNS = arrayOf("id", "kind", "version", "value_json", "updated_at", "deleted_at")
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
        )
        private val META_COLUMNS = arrayOf("uid", "cursor", "last_synced_at")
    }
}
