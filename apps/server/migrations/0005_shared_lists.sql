-- 共享项目待办清单（SQLite / Cloudflare D1，与个人 todo_records 完全隔离）

CREATE TABLE IF NOT EXISTS shared_user_profiles (
  uid TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS shared_lists (
  id TEXT PRIMARY KEY,
  owner_uid TEXT NOT NULL,
  title TEXT NOT NULL,
  list_revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT,
  attempt_id TEXT
);

CREATE INDEX IF NOT EXISTS idx_shared_lists_owner_live
  ON shared_lists(owner_uid)
  WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS shared_list_members (
  list_id TEXT NOT NULL,
  uid TEXT NOT NULL,
  membership_instance_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'editor')),
  joined_at TEXT NOT NULL,
  removed_at TEXT,
  updated_at TEXT NOT NULL,
  attempt_id TEXT,
  PRIMARY KEY (list_id, uid),
  FOREIGN KEY (list_id) REFERENCES shared_lists(id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_shared_list_single_owner
  ON shared_list_members(list_id)
  WHERE role = 'owner' AND removed_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_shared_list_members_uid_active
  ON shared_list_members(uid, removed_at);

CREATE TABLE IF NOT EXISTS shared_list_invites (
  id TEXT PRIMARY KEY,
  list_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_by_uid TEXT NOT NULL,
  max_uses INTEGER NOT NULL CHECK (max_uses BETWEEN 1 AND 50),
  use_count INTEGER NOT NULL DEFAULT 0 CHECK (use_count >= 0 AND use_count <= max_uses),
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL,
  last_attempt_id TEXT,
  FOREIGN KEY (list_id) REFERENCES shared_lists(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_shared_list_invites_list
  ON shared_list_invites(list_id, revoked_at, expires_at);

CREATE TABLE IF NOT EXISTS shared_tasks (
  list_id TEXT NOT NULL,
  id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  value_json TEXT,
  created_by_uid TEXT NOT NULL,
  updated_by_uid TEXT NOT NULL,
  completed_by_uid TEXT,
  completed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT,
  attempt_id TEXT,
  PRIMARY KEY (list_id, id),
  CHECK ((value_json IS NULL) = (deleted_at IS NOT NULL)),
  FOREIGN KEY (list_id) REFERENCES shared_lists(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_shared_tasks_list_live
  ON shared_tasks(list_id, updated_at)
  WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS shared_mutations (
  list_id TEXT NOT NULL,
  actor_uid TEXT NOT NULL,
  membership_instance_id TEXT NOT NULL,
  mutation_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (list_id, actor_uid, membership_instance_id, mutation_id),
  FOREIGN KEY (list_id) REFERENCES shared_lists(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_shared_mutations_list_created
  ON shared_mutations(list_id, created_at);
