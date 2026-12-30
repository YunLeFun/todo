begin;
-- Reuse account RLS and lifecycle. Sidebar edits never advance the record cursor.
alter table todo_sync.accounts
  add column if not exists sidebar_revision bigint not null default 0,
  add column if not exists sidebar_payload text;
commit;
