-- 云待办服务端核心表结构（兼容 Cloudflare D1 与 Node 24+ node:sqlite）

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member',
  auth_version INTEGER NOT NULL DEFAULT 1,
  bootstrap_key TEXT UNIQUE,
  disabled_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS auth_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS auth_sessions (
  id_hash TEXT PRIMARY KEY,
  uid TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_auth_sessions_uid ON auth_sessions(uid);
CREATE INDEX IF NOT EXISTS idx_auth_sessions_expires ON auth_sessions(expires_at);

CREATE TABLE IF NOT EXISTS oauth_authorize_tx (
  id TEXT PRIMARY KEY,
  session_hash TEXT NOT NULL,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  resource TEXT NOT NULL,
  scope TEXT NOT NULL,
  state TEXT NOT NULL,
  nonce TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  prompt TEXT,
  csrf_token TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_oauth_tx_expires ON oauth_authorize_tx(expires_at);

CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash TEXT PRIMARY KEY,
  uid TEXT NOT NULL,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  resource TEXT NOT NULL,
  scope TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  nonce TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  used_token_hash TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_oauth_codes_expires ON oauth_codes(expires_at);
CREATE INDEX IF NOT EXISTS idx_oauth_codes_uid ON oauth_codes(uid);

CREATE TABLE IF NOT EXISTS oauth_refresh_tokens (
  token_hash TEXT PRIMARY KEY,
  family_id TEXT NOT NULL,
  uid TEXT NOT NULL,
  client_id TEXT NOT NULL,
  resource TEXT NOT NULL,
  scope TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  replaced_by_hash TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_oauth_refresh_family ON oauth_refresh_tokens(family_id);
CREATE INDEX IF NOT EXISTS idx_oauth_refresh_uid ON oauth_refresh_tokens(uid);
CREATE INDEX IF NOT EXISTS idx_oauth_refresh_expires ON oauth_refresh_tokens(expires_at);

CREATE TABLE IF NOT EXISTS auth_rate_limits (
  bucket TEXT PRIMARY KEY,
  attempts INTEGER NOT NULL,
  window_start INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_auth_rate_limits_window ON auth_rate_limits(window_start);

CREATE TABLE IF NOT EXISTS todo_user_seq (
  uid TEXT PRIMARY KEY,
  last_seq INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS todo_records (
  uid TEXT NOT NULL,
  id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('list', 'task')),
  version INTEGER NOT NULL,
  value_json TEXT,
  list_id TEXT,
  updated_at TEXT NOT NULL,
  deleted_at TEXT,
  change_seq INTEGER NOT NULL,
  attempt_id TEXT,
  PRIMARY KEY (uid, id)
);

CREATE INDEX IF NOT EXISTS idx_todo_records_uid_seq ON todo_records(uid, change_seq);
CREATE INDEX IF NOT EXISTS idx_todo_records_uid_list
  ON todo_records(uid, list_id)
  WHERE kind = 'task' AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_todo_records_uid_live_export
  ON todo_records(uid, kind, id)
  WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS todo_mutations (
  uid TEXT NOT NULL,
  mutation_id TEXT NOT NULL,
  record_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('list', 'task')),
  request_hash TEXT NOT NULL,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (uid, mutation_id)
);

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
