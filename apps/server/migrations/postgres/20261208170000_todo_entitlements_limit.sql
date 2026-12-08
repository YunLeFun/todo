begin;

create index if not exists idx_todo_sync_records_live_tasks
  on todo_sync.records (owner_uid)
  where kind = 'task' and deleted_at is null;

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
  max_tasks_raw text := coalesce(
    nullif(current_setting('yunlefun.max_tasks', true), ''),
    current_setting('yunlefun.max_active_tasks', true)
  );
  max_tasks integer := case
    when max_tasks_raw ~ '^[1-9][0-9]*$' then max_tasks_raw::integer
    else null
  end;
  live_task_count integer;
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

  if max_tasks is not null
    and current_record.id is null
    and record_kind = 'task'
    and record_value is not null then
    select count(*)::integer into live_task_count
    from todo_sync.records
    where owner_uid = uid
      and kind = 'task'
      and deleted_at is null;
    if live_task_count >= max_tasks then
      return jsonb_build_object('error', 'task_limit_exceeded', 'limit', max_tasks);
    end if;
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

    if list_id is not null then
      record_value := jsonb_set(record_value, '{listId}', to_jsonb(list_id));
    end if;

    is_task := record_kind = 'task';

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
      result := todo_sync.todo_sync_apply(mutation_id, record_id, record_kind, 0, record_value);
      if result ? 'error' then
        if result->>'error' = 'task_limit_exceeded' then
          status := 'limit_exceeded';
        else
          raise serialization_failure using message = 'Import candidate changed during apply';
        end if;
      else
        if is_task then
          live_task_count := live_task_count + 1;
        end if;
        status := 'created';
      end if;
    else
      if is_task then
        live_task_count := live_task_count + 1;
      end if;
      status := 'ready';
    end if;

    items := items || jsonb_build_array(jsonb_build_object('id', record_id, 'status', status));
  end loop;

  return jsonb_build_object('items', items);
end;
$$;

revoke execute on function todo_sync.todo_sync_apply(uuid, uuid, text, integer, jsonb) from public;
grant execute on function todo_sync.todo_sync_apply(uuid, uuid, text, integer, jsonb) to todo_sync_api;
revoke execute on function todo_sync.todo_sync_import(jsonb, boolean) from public;
grant execute on function todo_sync.todo_sync_import(jsonb, boolean) to todo_sync_api;

commit;
