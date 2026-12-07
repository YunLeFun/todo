-- 用户外部集成配置表（兼容 Cloudflare D1 与 Node 24+ node:sqlite）

CREATE TABLE IF NOT EXISTS user_integrations (
  uid TEXT NOT NULL,
  provider TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  config_json TEXT NOT NULL,
  secret_ciphertext TEXT,
  last_pushed_at TEXT,
  last_error TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (uid, provider)
);

CREATE INDEX IF NOT EXISTS idx_user_integrations_uid_enabled
  ON user_integrations(uid, enabled);
