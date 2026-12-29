-- Same lazy initialization as personal tasks. Renaming tags must preserve this clock.
ALTER TABLE shared_tasks ADD COLUMN last_activity_at TEXT;
