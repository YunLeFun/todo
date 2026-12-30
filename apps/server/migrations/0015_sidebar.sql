CREATE TABLE IF NOT EXISTS todo_sidebar (
  uid TEXT PRIMARY KEY,
  revision INTEGER NOT NULL,
  payload TEXT NOT NULL
);
