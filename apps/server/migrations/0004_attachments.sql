-- 待办图片附件元数据与配额记账表（兼容 Cloudflare D1 与 Node 24+ node:sqlite）

CREATE TABLE IF NOT EXISTS todo_attachments (
  uid TEXT NOT NULL,
  id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  mutation_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('reserved', 'committed', 'deleted', 'expired')),
  name TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
  sha256 TEXT NOT NULL,
  width INTEGER,
  height INTEGER,
  object_key TEXT NOT NULL,
  staging_key TEXT,
  reservation_expires_at TEXT,
  created_at TEXT NOT NULL,
  committed_at TEXT,
  deleted_at TEXT,
  cos_deleted_at TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (uid, id),
  UNIQUE (uid, mutation_id)
);

CREATE INDEX IF NOT EXISTS idx_todo_attachments_uid_status ON todo_attachments(uid, status);
CREATE INDEX IF NOT EXISTS idx_todo_attachments_uid_task ON todo_attachments(uid, task_id, status);
CREATE INDEX IF NOT EXISTS idx_todo_attachments_uid_expires ON todo_attachments(uid, status, reservation_expires_at);
CREATE INDEX IF NOT EXISTS idx_todo_attachments_uid_pending_cos_del ON todo_attachments(uid, status, cos_deleted_at);
