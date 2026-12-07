begin;

create table todo_sync.attachments (
  owner_uid text not null default todo_sync.current_user_uid() references todo_sync.accounts(owner_uid),
  id text not null,
  task_id uuid not null,
  mutation_id uuid not null,
  status text not null check (status in ('reserved', 'committed', 'deleted', 'expired')),
  name text not null,
  content_type text not null,
  size_bytes bigint not null check (size_bytes > 0),
  sha256 text not null,
  width integer,
  height integer,
  object_key text not null,
  staging_key text,
  reservation_expires_at timestamptz,
  created_at timestamptz not null default now(),
  committed_at timestamptz,
  deleted_at timestamptz,
  cos_deleted_at timestamptz,
  updated_at timestamptz not null default now(),
  primary key (owner_uid, id),
  unique (owner_uid, mutation_id)
);

create index idx_todo_sync_attachments_uid_status on todo_sync.attachments (owner_uid, status);
create index idx_todo_sync_attachments_uid_task on todo_sync.attachments (owner_uid, task_id, status);
create index idx_todo_sync_attachments_uid_expires on todo_sync.attachments (owner_uid, status, reservation_expires_at);
create index idx_todo_sync_attachments_uid_pending_cos_del on todo_sync.attachments (owner_uid, status, cos_deleted_at);

revoke all on todo_sync.attachments from public, todo_sync_api;
grant select, insert, update, delete on todo_sync.attachments to todo_sync_api;

alter table todo_sync.attachments enable row level security;

create policy own_attachments on todo_sync.attachments for all to todo_sync_api
  using (owner_uid = (select todo_sync.current_user_uid()))
  with check (owner_uid = (select todo_sync.current_user_uid()));

create or replace function todo_sync.todo_sync_apply(
  mutation_id uuid, record_id uuid, record_kind text, expected_version integer, record_value jsonb
) returns jsonb
language plpgsql security invoker set search_path = pg_catalog
as $$
declare
  uid text := todo_sync.require_user();
  current_record todo_sync.records;
  prior todo_sync.mutations;
  request_body jsonb;
  result jsonb;
  web_group_mode text := current_setting('yunlefun.web_list_group_mode', true);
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
  if record_kind = 'task' and record_value is not null and jsonb_typeof(record_value) = 'object' then
    record_value := record_value - 'attachments';
  end if;
  request_body := jsonb_build_array(record_id, record_kind, expected_version, record_value);

  if record_value is not null and (
    jsonb_typeof(record_value) <> 'object' or octet_length(record_value::text) > 65536
    or jsonb_typeof(record_value->'title') is distinct from 'string'
    or char_length(todo_sync.trim_text(record_value->>'title')) not between 1 and 512
    or (record_kind = 'list' and (
      record_value - 'title' - 'group' <> '{}'::jsonb
      or (record_value ? 'group' and todo_sync.is_valid_list_group(record_value->'group') is not true)
    ))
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

  if web_group_mode = 'remove' then
    request_body := request_body || '["removeGroup"]'::jsonb;
  end if;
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

  if record_kind = 'list' and record_value is not null and not (record_value ? 'group')
    and current_record.value ? 'group' and web_group_mode = 'preserve' then
    record_value := record_value || jsonb_build_object('group', current_record.value->'group');
  end if;

  if record_kind = 'task' and record_value is not null and current_record.id is not null
    and jsonb_typeof(current_record.value->'attachments') = 'array'
    and jsonb_array_length(current_record.value->'attachments') > 0 then
    record_value := jsonb_set(record_value, '{attachments}', current_record.value->'attachments');
    if octet_length(record_value::text) > 65536 then
      raise invalid_parameter_value using message = 'Invalid record value';
    end if;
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
    if record_kind = 'task' and record_value is null then
      update todo_sync.attachments
        set status = 'deleted', deleted_at = coalesce(deleted_at, now()), updated_at = now()
        where owner_uid = uid and task_id = record_id and status in ('reserved', 'committed');
    end if;
  end if;

  result := jsonb_build_object('record', todo_sync.render_record(current_record));
  insert into todo_sync.mutations (owner_uid, id, request, result) values (uid, mutation_id, request_body, result);
  return result;
end;
$$;

revoke execute on function todo_sync.todo_sync_apply(uuid, uuid, text, integer, jsonb) from public;
grant execute on function todo_sync.todo_sync_apply(uuid, uuid, text, integer, jsonb) to todo_sync_api;

commit;
