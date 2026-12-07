begin;

create table if not exists todo_sync.integrations (
  owner_uid text not null default todo_sync.current_user_uid() references todo_sync.accounts(owner_uid),
  provider text not null,
  enabled boolean not null default false,
  config jsonb not null default '{}'::jsonb,
  secret_ciphertext text,
  last_pushed_at timestamptz,
  last_error text,
  updated_at timestamptz not null default now(),
  primary key (owner_uid, provider)
);

create index if not exists idx_todo_sync_integrations_owner_enabled
  on todo_sync.integrations(owner_uid, enabled);

revoke all on table todo_sync.integrations from public, todo_sync_api;
grant select, insert, update, delete on table todo_sync.integrations to todo_sync_api;

alter table todo_sync.integrations enable row level security;

create policy own_integrations on todo_sync.integrations for all to todo_sync_api
  using (owner_uid = (select todo_sync.current_user_uid()))
  with check (owner_uid = (select todo_sync.current_user_uid()));

commit;
