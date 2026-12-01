package `fun`.yunle.todo.data.local

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper

class TodoDatabaseHelper(context: Context) : SQLiteOpenHelper(
    context.applicationContext,
    DB_NAME,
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
                updated_at TEXT NOT NULL,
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
                last_error TEXT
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
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        if (oldVersion < 2) {
            db.execSQL("ALTER TABLE queued_mutations ADD COLUMN seq INTEGER NOT NULL DEFAULT 0")
            db.execSQL("DROP INDEX IF EXISTS idx_mutations_uid_created")
            db.execSQL("CREATE INDEX IF NOT EXISTS idx_mutations_uid_seq ON queued_mutations(uid, seq, created_at)")
        }
    }

    companion object {
        private const val DB_NAME = "yunle_todo.db"
        private const val DB_VERSION = 2
    }
}
