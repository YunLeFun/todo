-- 微软 To Do 集成持久化表（D1 / SQLite 增量迁移）

CREATE TABLE IF NOT EXISTS ms_todo_connections (
  uid TEXT PRIMARY KEY,
  encrypted_refresh_token TEXT,
  include_completed INTEGER NOT NULL DEFAULT 0,
  list_id_mapping_json TEXT NOT NULL DEFAULT '{}',
  connected_at TEXT,
  last_synced_at TEXT,
  last_sync_summary_json TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ms_todo_oauth_states (
  state_hash TEXT PRIMARY KEY,
  uid TEXT NOT NULL,
  code_verifier TEXT NOT NULL,
  return_to TEXT,
  include_completed INTEGER NOT NULL DEFAULT 0,
  auto_sync INTEGER NOT NULL DEFAULT 1,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ms_todo_oauth_states_expires ON ms_todo_oauth_states(expires_at);
