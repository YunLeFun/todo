begin;

create table todo_sync.microsoft_connections (
  owner_uid text primary key default todo_sync.current_user_uid(),
  encrypted_refresh_token text,
  include_completed boolean not null default false,
  list_id_mapping jsonb not null default '{}'::jsonb,
  connected_at timestamptz,
  last_synced_at timestamptz,
  last_sync_summary jsonb,
  updated_at timestamptz not null default now()
);

revoke all on todo_sync.microsoft_connections from public, todo_sync_api;
grant select, insert, update, delete on todo_sync.microsoft_connections to todo_sync_api;

alter table todo_sync.microsoft_connections enable row level security;

create policy own_microsoft_connection on todo_sync.microsoft_connections for all to todo_sync_api
  using (owner_uid = (select todo_sync.current_user_uid()))
  with check (owner_uid = (select todo_sync.current_user_uid()));

create table todo_sync.microsoft_oauth_states (
  state_hash text primary key,
  owner_uid text not null,
  code_verifier text not null,
  return_to text,
  include_completed boolean not null default false,
  auto_sync boolean not null default true,
  expires_at bigint not null,
  created_at bigint not null
);

create index idx_microsoft_oauth_states_expires on todo_sync.microsoft_oauth_states (expires_at);

revoke all on todo_sync.microsoft_oauth_states from public, todo_sync_api;
grant select, insert, delete on todo_sync.microsoft_oauth_states to todo_sync_api;

commit;
