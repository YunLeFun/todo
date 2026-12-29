begin;

-- NULL follows updated_at until the first organizational edit. Existing rows
-- need neither a full-table rewrite nor a new change_seq/list_revision.
alter table todo_sync.records add column if not exists last_activity_at timestamptz;
alter table todo_sync.shared_tasks add column if not exists last_activity_at timestamptz;

-- Compare only content, progress and importance. Match NEXT_TASK_ACTIVITY_SQL
-- on SQLite/D1 (attachments are written separately there).
create or replace function todo_sync.task_activity_fields(v jsonb) returns jsonb
language sql immutable security invoker set search_path = pg_catalog
as $$
  select jsonb_build_array(
    v->'title', v->'status', coalesce(v->>'importance', 'normal'),
    coalesce(v#>>'{body,contentType}', 'text'),
    coalesce(v#>>'{body,content}', case when jsonb_typeof(v->'body') = 'string' then v->>'body' end, ''),
    coalesce(nullif(v->'checklistItems', 'null'::jsonb), '[]'::jsonb),
    coalesce(nullif(v->'linkedResources', 'null'::jsonb), '[]'::jsonb),
    coalesce(nullif(v->'attachments', 'null'::jsonb), '[]'::jsonb)
  );
$$;

create or replace function todo_sync.track_task_activity() returns trigger
language plpgsql security invoker set search_path = pg_catalog
as $$
begin
  if todo_sync.task_activity_fields(old.value) is distinct from todo_sync.task_activity_fields(new.value) then
    new.last_activity_at := new.updated_at;
  else
    new.last_activity_at := coalesce(old.last_activity_at, old.updated_at);
  end if;
  return new;
end;
$$;

-- Ignore same-version timestamp repairs and historical attachment imports,
-- which intentionally do not write updated_at.
drop trigger if exists track_task_activity on todo_sync.records;
create trigger track_task_activity before update of updated_at on todo_sync.records
  for each row when (new.kind = 'task' and new.deleted_at is null and new.version <> old.version)
  execute function todo_sync.track_task_activity();
drop trigger if exists track_task_activity on todo_sync.shared_tasks;
create trigger track_task_activity before update of updated_at on todo_sync.shared_tasks
  for each row when (new.deleted_at is null and new.version <> old.version)
  execute function todo_sync.track_task_activity();

revoke execute on function todo_sync.task_activity_fields(jsonb) from public;
grant execute on function todo_sync.task_activity_fields(jsonb) to todo_sync_api;
revoke execute on function todo_sync.track_task_activity() from public;

create or replace function todo_sync.render_record(row_data todo_sync.records) returns jsonb
language sql stable security invoker set search_path = pg_catalog
as $$
  select jsonb_build_object(
    'id', row_data.id,
    'kind', row_data.kind,
    'version', row_data.version,
    'value', row_data.value,
    'createdAt', todo_sync.format_utc_iso(row_data.created_at),
    'updatedAt', todo_sync.format_utc_iso(row_data.updated_at),
    'deletedAt', todo_sync.format_utc_iso(row_data.deleted_at)
  ) || case when row_data.kind = 'task' then jsonb_build_object(
    'lastActivityAt', todo_sync.format_utc_iso(coalesce(row_data.last_activity_at, row_data.updated_at))
  ) else '{}'::jsonb end;
$$;

create or replace function todo_sync._shared_render_task(row_data todo_sync.shared_tasks) returns jsonb
language sql stable security definer set search_path = pg_catalog
as $$
  select jsonb_build_object(
    'id', row_data.id::text,
    'version', row_data.version,
    'value', row_data.value,
    'createdByUid', row_data.created_by_uid,
    'updatedByUid', row_data.updated_by_uid,
    'completedByUid', row_data.completed_by_uid,
    'completedAt', row_data.completed_at,
    'createdAt', row_data.created_at,
    'updatedAt', row_data.updated_at,
    'lastActivityAt', coalesce(row_data.last_activity_at, row_data.updated_at),
    'deletedAt', row_data.deleted_at
  );
$$;

-- Only a new record created through import can supply historical activity.
create or replace function todo_sync.todo_sync_import(batch jsonb, apply_changes boolean) returns jsonb
language plpgsql security invoker set search_path = pg_catalog
as $$
declare
  uid text := todo_sync.require_user();
  item jsonb;
  record_id uuid;
  mutation_id uuid;
  record_kind text;
  record_value jsonb;
  list_id uuid;
  current_record todo_sync.records;
  status text;
  result jsonb;
  items jsonb := '[]'::jsonb;
  max_tasks_raw text := coalesce(
    nullif(current_setting('yunlefun.max_tasks', true), ''),
    current_setting('yunlefun.max_active_tasks', true)
  );
  max_tasks integer := case
    when max_tasks_raw ~ '^[1-9][0-9]*$' then max_tasks_raw::integer
    else null
  end;
  live_task_count integer := 0;
  is_task boolean;
  import_now timestamptz := now();
  item_created_at timestamptz;
  item_updated_at timestamptz;
  item_activity_at timestamptz;
  next_seq bigint;
  request_body jsonb;
  request_hash_obj jsonb;
begin
  if jsonb_typeof(batch) is distinct from 'array' or apply_changes is null then
    raise invalid_parameter_value using message = 'Invalid import batch';
  end if;
  if jsonb_array_length(batch) not between 1 and 50 then
    raise invalid_parameter_value using message = 'Invalid import batch size';
  end if;

  if apply_changes then
    insert into todo_sync.accounts (owner_uid) values (uid) on conflict do nothing;
    perform 1 from todo_sync.accounts where owner_uid = uid for update;
  end if;

  if max_tasks is not null then
    select count(*)::integer into live_task_count
    from todo_sync.records
    where owner_uid = uid
      and kind = 'task'
      and deleted_at is null;
  end if;

  for item in
    select entry.value from jsonb_array_elements(batch) with ordinality as entry(value, position)
    order by case when entry.value->>'kind' = 'list' then 0 else 1 end, entry.position
  loop
    record_id := (item->>'id')::uuid;
    mutation_id := (item->>'mutationId')::uuid;
    record_kind := item->>'kind';
    record_value := item->'value';
    list_id := case when record_kind = 'task' then (record_value->>'listId')::uuid else null end;
    if record_id is null or mutation_id is null or record_kind is null or record_kind not in ('list', 'task')
      or jsonb_typeof(record_value) is distinct from 'object'
      or octet_length(record_value::text) > 65536
      or jsonb_typeof(record_value->'title') is distinct from 'string'
      or char_length(todo_sync.trim_text(record_value->>'title')) not between 1 and 512
      or (record_kind = 'list' and (
        record_value - 'title' - 'group' <> '{}'::jsonb
        or (record_value ? 'group' and todo_sync.is_valid_list_group(record_value->'group') is not true)
      ))
      or (record_kind = 'task' and (
        record_value->>'status' is null or record_value->>'status' not in ('notStarted', 'inProgress', 'completed', 'waitingOnOthers', 'deferred')
      )) then
      raise invalid_parameter_value using message = 'Invalid import record';
    end if;

    if record_kind = 'task' then
      record_value := record_value - 'attachments';
    end if;
    if list_id is not null then
      record_value := jsonb_set(record_value, '{listId}', to_jsonb(list_id));
    end if;

    item_created_at := null;
    if item ? 'createdAt' and item->'createdAt' <> 'null'::jsonb then
      if jsonb_typeof(item->'createdAt') <> 'string' then
        raise invalid_parameter_value using message = 'Invalid import createdAt';
      end if;
      item_created_at := (item->>'createdAt')::timestamptz;
      if item_created_at > import_now + interval '5 minutes' then
        raise invalid_parameter_value using message = 'Import createdAt is in the future';
      end if;
      if item_created_at > import_now then
        item_created_at := import_now;
      end if;
    end if;

    item_updated_at := null;
    if item ? 'updatedAt' and item->'updatedAt' <> 'null'::jsonb then
      if jsonb_typeof(item->'updatedAt') <> 'string' then
        raise invalid_parameter_value using message = 'Invalid import updatedAt';
      end if;
      item_updated_at := (item->>'updatedAt')::timestamptz;
      if item_updated_at > import_now + interval '5 minutes' then
        raise invalid_parameter_value using message = 'Import updatedAt is in the future';
      end if;
      if item_updated_at > import_now then
        item_updated_at := import_now;
      end if;
    end if;

    if item_created_at is null and item_updated_at is null then
      item_created_at := import_now;
      item_updated_at := import_now;
    elsif item_updated_at is null then
      item_updated_at := import_now;
    end if;
    if item_created_at is not null and item_created_at > item_updated_at then
      item_created_at := item_updated_at;
    end if;

    is_task := record_kind = 'task';
    item_activity_at := null;
    if is_task and item->>'lastActivityAt' is not null then
      if jsonb_typeof(item->'lastActivityAt') <> 'string' then
        raise invalid_parameter_value using message = 'Invalid import lastActivityAt';
      end if;
      item_activity_at := (item->>'lastActivityAt')::timestamptz;
      if item_activity_at > import_now + interval '5 minutes' then
        raise invalid_parameter_value using message = 'Import lastActivityAt is in the future';
      end if;
      item_activity_at := least(item_updated_at, greatest(item_created_at, item_activity_at));
    end if;

    select * into current_record from todo_sync.records where owner_uid = uid and id = record_id;
    if found then
      status := case
        when current_record.kind <> record_kind then 'conflict'
        when current_record.deleted_at is not null then 'deleted'
        when current_record.value = record_value then 'existing'
        else 'conflict'
      end;
    elsif exists (select 1 from todo_sync.mutations where owner_uid = uid and id = mutation_id) then
      status := 'conflict';
    elsif list_id is not null and not exists (
      select 1 from todo_sync.records as parent
      where parent.owner_uid = uid and parent.id = list_id and parent.kind = 'list' and parent.deleted_at is null
    ) and (apply_changes or not (
      exists (
        select 1 from jsonb_array_elements(batch) as planned
        where planned->>'kind' = 'list' and (planned->>'id')::uuid = list_id
          and not exists (select 1 from todo_sync.mutations where owner_uid = uid and id = (planned->>'mutationId')::uuid)
      )
      and not exists (select 1 from todo_sync.records where owner_uid = uid and id = list_id)
    )) then
      status := 'missing_list';
    elsif max_tasks is not null and is_task and live_task_count >= max_tasks then
      status := 'limit_exceeded';
    elsif apply_changes then
      update todo_sync.accounts set change_seq = change_seq + 1
        where owner_uid = uid returning change_seq into next_seq;
      insert into todo_sync.records (
        owner_uid, id, kind, version, change_seq, value, created_at, updated_at, last_activity_at
      ) values (
        uid, record_id, record_kind, 1, next_seq, record_value, item_created_at, item_updated_at, item_activity_at
      ) returning * into current_record;

      request_body := jsonb_build_array(record_id, record_kind, 0, record_value);
      request_hash_obj := jsonb_build_object(
        'sha256',
        encode(sha256(convert_to(request_body::text, 'UTF8')), 'hex')
      );
      result := jsonb_build_object('record', todo_sync.render_record(current_record));
      insert into todo_sync.mutations (owner_uid, id, request, result, created_at)
        values (uid, mutation_id, request_hash_obj, result, import_now);

      if is_task then
        live_task_count := live_task_count + 1;
      end if;
      status := 'created';
    else
      if is_task then
        live_task_count := live_task_count + 1;
      end if;
      status := 'ready';
    end if;

    items := items || jsonb_build_array(jsonb_build_object('id', record_id, 'status', status));
  end loop;

  if apply_changes then
    delete from todo_sync.mutations m
    where m.owner_uid = uid
      and (
        m.created_at < import_now - interval '30 days'
        or m.ctid in (
          select old_m.ctid
          from todo_sync.mutations old_m
          where old_m.owner_uid = uid
          order by old_m.created_at desc, old_m.id desc
          offset 2000
        )
      );
  end if;

  return jsonb_build_object('items', items);
end;
$$;

commit;
