-- NULL follows updated_at until an organizational edit freezes the previous timestamp.
-- No table-wide backfill or change_seq bump is necessary for existing tasks.
ALTER TABLE todo_records ADD COLUMN last_activity_at TEXT;
