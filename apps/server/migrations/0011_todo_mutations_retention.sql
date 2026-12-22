CREATE INDEX IF NOT EXISTS idx_todo_mutations_uid_created
  ON todo_mutations(uid, created_at DESC, mutation_id DESC);
