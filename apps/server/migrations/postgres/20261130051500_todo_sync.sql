begin;

create schema todo_sync;
revoke all on schema todo_sync from public;
grant usage on schema todo_sync to todo_sync_api;

create function todo_sync.current_user_uid() returns text
language sql stable security invoker set search_path = pg_catalog
as $$
  select nullif(current_setting('yunlefun.todo_user', true), '');
$$;

create table todo_sync.accounts (
  owner_uid text primary key default todo_sync.current_user_uid(),
  change_seq bigint not null default 0 check (change_seq >= 0)
);

create table todo_sync.records (
  owner_uid text not null default todo_sync.current_user_uid() references todo_sync.accounts(owner_uid),
  id uuid not null,
  kind text not null check (kind in ('list', 'task')),
  version integer not null check (version > 0),
  change_seq bigint not null check (change_seq > 0),
  value jsonb,
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  primary key (owner_uid, id),
  unique (owner_uid, change_seq),
  check ((value is null) = (deleted_at is not null))
);

create table todo_sync.mutations (
  owner_uid text not null default todo_sync.current_user_uid() references todo_sync.accounts(owner_uid),
  id uuid not null,
  request jsonb not null,
  result jsonb not null,
  primary key (owner_uid, id)
);

revoke all on all tables in schema todo_sync from public, todo_sync_api;
grant select, insert, update on todo_sync.accounts, todo_sync.records to todo_sync_api;
grant select, insert on todo_sync.mutations to todo_sync_api;

alter table todo_sync.accounts enable row level security;
alter table todo_sync.records enable row level security;
alter table todo_sync.mutations enable row level security;

create policy own_account on todo_sync.accounts for all to todo_sync_api
  using (owner_uid = (select todo_sync.current_user_uid())) with check (owner_uid = (select todo_sync.current_user_uid()));
create policy own_records on todo_sync.records for all to todo_sync_api
  using (owner_uid = (select todo_sync.current_user_uid())) with check (owner_uid = (select todo_sync.current_user_uid()));
create policy own_mutations on todo_sync.mutations for all to todo_sync_api
  using (owner_uid = (select todo_sync.current_user_uid())) with check (owner_uid = (select todo_sync.current_user_uid()));

create function todo_sync.require_user() returns text
language plpgsql stable security invoker set search_path = pg_catalog
as $$
declare
  uid text := todo_sync.current_user_uid();
begin
  if uid is null then
    raise insufficient_privilege using message = 'An authenticated user is required';
  end if;
  return uid;
end;
$$;

create function todo_sync.render_record(row_data todo_sync.records) returns jsonb
language sql stable security invoker set search_path = pg_catalog
as $$
  select jsonb_build_object(
    'id', row_data.id, 'kind', row_data.kind, 'version', row_data.version,
    'value', row_data.value, 'updatedAt', row_data.updated_at, 'deletedAt', row_data.deleted_at
  );
$$;

create function todo_sync.todo_sync_pull(after_seq bigint, page_size integer) returns jsonb
language plpgsql stable security invoker set search_path = pg_catalog
as $$
declare
  uid text := todo_sync.require_user();
  result jsonb;
begin
  if after_seq is null or after_seq < 0 or page_size is null or page_size not between 1 and 100 then
    raise invalid_parameter_value using message = 'Invalid sync cursor or page size';
  end if;
  select jsonb_build_object(
    'records', coalesce(jsonb_agg(todo_sync.render_record(page) order by (page).change_seq)
      filter (where n <= page_size), '[]'::jsonb),
    'cursor', coalesce(max((page).change_seq) filter (where n <= page_size), after_seq)::text,
    'hasMore', count(*) > page_size
  ) into result
  from (
    select record as page, row_number() over (order by record.change_seq) as n
    from todo_sync.records record
    where record.owner_uid = uid and record.change_seq > after_seq
    order by record.change_seq limit page_size + 1
  ) as rows;
  return result;
end;
$$;

create function todo_sync.todo_sync_apply(
  mutation_id uuid, record_id uuid, record_kind text, expected_version integer, record_value jsonb
) returns jsonb
language plpgsql security invoker set search_path = pg_catalog
as $$
declare
  uid text := todo_sync.require_user();
  current_record todo_sync.records;
  prior todo_sync.mutations;
  request_body jsonb := jsonb_build_array(record_id, record_kind, expected_version, record_value);
  result jsonb;
  next_seq bigint;
  list_id uuid;
begin
  if mutation_id is null or record_id is null or record_kind is null or record_kind not in ('list', 'task')
    or expected_version is null or expected_version < 0 then
    raise invalid_parameter_value using message = 'Invalid mutation';
  end if;
  if record_value = 'null'::jsonb then
    record_value := null;
  end if;
  if record_value is not null and (
    jsonb_typeof(record_value) <> 'object' or octet_length(record_value::text) > 65536
    or jsonb_typeof(record_value->'title') is distinct from 'string'
    or char_length(btrim(record_value->>'title')) not between 1 and 512
    or (record_kind = 'list' and record_value - 'title' <> '{}'::jsonb)
    or (record_kind = 'task' and (
      record_value->>'status' is null or record_value->>'status' not in ('notStarted', 'inProgress', 'completed', 'waitingOnOthers', 'deferred')
    ))
  ) then
    raise invalid_parameter_value using message = 'Invalid record value';
  end if;
  if record_kind = 'task' and record_value->>'listId' is not null then
    list_id := (record_value->>'listId')::uuid;
    record_value := jsonb_set(record_value, '{listId}', to_jsonb(list_id));
  end if;

  insert into todo_sync.accounts (owner_uid) values (uid) on conflict do nothing;
  perform 1 from todo_sync.accounts where owner_uid = uid for update;

  select * into prior from todo_sync.mutations where owner_uid = uid and id = mutation_id;
  if found then
    if prior.request is distinct from request_body then
      return jsonb_build_object('error', 'mutation_reused');
    end if;
    return prior.result;
  end if;

  select * into current_record from todo_sync.records where owner_uid = uid and id = record_id;
  if (current_record.id is null and record_value is null)
    or coalesce(current_record.version, 0) <> expected_version
    or (current_record.id is not null and (current_record.kind <> record_kind or current_record.deleted_at is not null)) then
    return jsonb_build_object('error', 'version_conflict', 'record',
      case when current_record.id is not null then todo_sync.render_record(current_record) end);
  end if;

  if list_id is not null and not exists (
    select 1 from todo_sync.records
    where owner_uid = uid and id = list_id and kind = 'list' and deleted_at is null
  ) then
    return jsonb_build_object('error', 'list_not_found');
  end if;
  if record_kind = 'list' and record_value is null and exists (
    select 1 from todo_sync.records
    where owner_uid = uid and kind = 'task' and deleted_at is null and value->>'listId' = record_id::text
  ) then
    return jsonb_build_object('error', 'list_not_empty');
  end if;

  update todo_sync.accounts set change_seq = change_seq + 1
    where owner_uid = uid returning change_seq into next_seq;
  if current_record.id is null then
    insert into todo_sync.records (owner_uid, id, kind, version, change_seq, value)
      values (uid, record_id, record_kind, 1, next_seq, record_value) returning * into current_record;
  else
    update todo_sync.records
      set version = version + 1, change_seq = next_seq, value = record_value,
        updated_at = now(), deleted_at = case when record_value is null then now() end
      where owner_uid = uid and id = record_id returning * into current_record;
  end if;

  result := jsonb_build_object('record', todo_sync.render_record(current_record));
  insert into todo_sync.mutations (owner_uid, id, request, result) values (uid, mutation_id, request_body, result);
  return result;
end;
$$;

create function todo_sync.todo_sync_export() returns jsonb
language plpgsql stable security invoker set search_path = pg_catalog
as $$
declare
  uid text := todo_sync.require_user();
  result jsonb;
begin
  select jsonb_build_object(
    'format', 'yunlefun/todo-backup', 'version', 1, 'exportedAt', now(),
    'records', coalesce(jsonb_agg(todo_sync.render_record(record) order by record.kind, record.id), '[]'::jsonb)
  ) into result from todo_sync.records record where record.owner_uid = uid and record.deleted_at is null;
  return result;
end;
$$;

revoke execute on all functions in schema todo_sync from public;
grant execute on all functions in schema todo_sync to todo_sync_api;

commit;
