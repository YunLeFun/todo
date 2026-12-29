package `fun`.yunle.todo.data.local

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper

import `fun`.yunle.todo.config.TodoConfig

class TodoDatabaseHelper(
    context: Context,
    dbName: String = TodoConfig.DATABASE_NAME,
) : SQLiteOpenHelper(
    context.applicationContext,
    dbName,
    null,
    DB_VERSION,
) {
    init {
        setWriteAheadLoggingEnabled(true)
    }

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE todo_records (
                uid TEXT NOT NULL,
                id TEXT NOT NULL,
                kind TEXT NOT NULL,
                version INTEGER NOT NULL,
                value_json TEXT,
                created_at TEXT,
                updated_at TEXT NOT NULL,
                last_activity_at TEXT,
                deleted_at TEXT,
                PRIMARY KEY (uid, id)
            )
            """.trimIndent(),
        )
        db.execSQL(
            "CREATE INDEX idx_records_uid_kind ON todo_records(uid, kind, deleted_at)",
        )

        db.execSQL(
            """
            CREATE TABLE queued_mutations (
                uid TEXT NOT NULL,
                mutation_id TEXT PRIMARY KEY,
                id TEXT NOT NULL,
                kind TEXT NOT NULL,
                version INTEGER NOT NULL,
                value_json TEXT,
                created_at INTEGER NOT NULL,
                seq INTEGER NOT NULL DEFAULT 0,
                attempts INTEGER NOT NULL DEFAULT 0,
                last_error TEXT,
                remove_group INTEGER NOT NULL DEFAULT 0,
                depends_on_mutation_id TEXT,
                base_value_json TEXT
            )
            """.trimIndent(),
        )
        db.execSQL(
            "CREATE INDEX idx_mutations_uid_seq ON queued_mutations(uid, seq, created_at)",
        )

        db.execSQL(
            """
            CREATE TABLE partition_meta (
                uid TEXT PRIMARY KEY,
                cursor TEXT NOT NULL DEFAULT '0',
                last_synced_at INTEGER
            )
            """.trimIndent(),
        )

        db.execSQL(
            """
            CREATE TABLE list_group_prefs (
                uid TEXT PRIMARY KEY,
                prefs_json TEXT NOT NULL
            )
            """.trimIndent(),
        )
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        if (oldVersion < 2) {
            db.execSQL("ALTER TABLE queued_mutations ADD COLUMN seq INTEGER NOT NULL DEFAULT 0")
            val orderedIds = mutableListOf<String>()
            db.rawQuery(
                """
                SELECT mutation_id FROM queued_mutations
                WHERE seq = 0
                ORDER BY
                  CASE
                    WHEN kind = 'list' AND value_json IS NOT NULL THEN 0
                    WHEN kind = 'task' THEN 1
                    ELSE 2
                  END ASC,
                  version ASC,
                  rowid ASC
                """.trimIndent(),
                null,
            ).use { cursor ->
                while (cursor.moveToNext()) {
                    orderedIds.add(cursor.getString(0))
                }
            }
            var nextSeq = 1L
            val updateStmt = db.compileStatement("UPDATE queued_mutations SET seq = ? WHERE mutation_id = ?")
            try {
                for (mutationId in orderedIds) {
                    updateStmt.clearBindings()
                    updateStmt.bindLong(1, nextSeq)
                    updateStmt.bindString(2, mutationId)
                    updateStmt.executeUpdateDelete()
                    nextSeq += 1L
                }
            } finally {
                updateStmt.close()
            }
            db.execSQL("DROP INDEX IF EXISTS idx_mutations_uid_created")
            db.execSQL("CREATE INDEX IF NOT EXISTS idx_mutations_uid_seq ON queued_mutations(uid, seq, created_at)")
        }
        if (oldVersion < 3) {
            db.execSQL("ALTER TABLE queued_mutations ADD COLUMN remove_group INTEGER NOT NULL DEFAULT 0")
        }
        if (oldVersion < 4) {
            db.execSQL("ALTER TABLE queued_mutations ADD COLUMN depends_on_mutation_id TEXT")
        }
        if (oldVersion < 5) {
            db.execSQL("ALTER TABLE queued_mutations ADD COLUMN base_value_json TEXT")
        }
        if (oldVersion < 6) {
            db.execSQL(
                """
                CREATE TABLE IF NOT EXISTS list_group_prefs (
                    uid TEXT PRIMARY KEY,
                    prefs_json TEXT NOT NULL
                )
                """.trimIndent(),
            )
        }
        if (oldVersion < 7) {
            db.execSQL("ALTER TABLE todo_records ADD COLUMN created_at TEXT")
        }
        if (oldVersion < 8) {
            db.execSQL("ALTER TABLE todo_records ADD COLUMN last_activity_at TEXT")
        }
    }

    companion object {
        private const val DB_VERSION = 8
    }
}
