-- Add top-level immutable server-owned creation timestamp to todo_records.
-- Existing legacy rows remain NULL (unknown creation date).
ALTER TABLE todo_records ADD COLUMN created_at TEXT;
