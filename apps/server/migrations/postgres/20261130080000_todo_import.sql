begin;

create function todo_sync.todo_sync_import(batch jsonb, apply_changes boolean) returns jsonb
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

  for item in
    select entry.value from jsonb_array_elements(batch) with ordinality as entry(value, position)
    order by case when entry.value->>'kind' = 'list' then 0 else 1 end, entry.position
  loop
    record_id := (item->>'id')::uuid;
    mutation_id := (item->>'mutationId')::uuid;
    record_kind := item->>'kind';
    record_value := item->'value';
    list_id := (record_value->>'listId')::uuid;
    if record_id is null or mutation_id is null or record_kind is null or record_kind not in ('list', 'task')
      or jsonb_typeof(record_value) is distinct from 'object'
      or octet_length(record_value::text) > 65536
      or jsonb_typeof(record_value->'title') is distinct from 'string'
      or char_length(btrim(record_value->>'title')) not between 1 and 512
      or (record_kind = 'list' and record_value - 'title' <> '{}'::jsonb)
      or (record_kind = 'task' and (
        record_value->>'status' is null or record_value->>'status' not in ('notStarted', 'inProgress', 'completed', 'waitingOnOthers', 'deferred')
      )) then
      raise invalid_parameter_value using message = 'Invalid import record';
    end if;

    if list_id is not null then
      record_value := jsonb_set(record_value, '{listId}', to_jsonb(list_id));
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
    elsif apply_changes then
      result := todo_sync.todo_sync_apply(mutation_id, record_id, record_kind, 0, record_value);
      if result ? 'error' then
        raise serialization_failure using message = 'Import candidate changed during apply';
      end if;
      status := 'created';
    else
      status := 'ready';
    end if;

    items := items || jsonb_build_array(jsonb_build_object('id', record_id, 'status', status));
  end loop;

  return jsonb_build_object('items', items);
end;
$$;

revoke execute on function todo_sync.todo_sync_import(jsonb, boolean) from public;
grant execute on function todo_sync.todo_sync_import(jsonb, boolean) to todo_sync_api;

commit;
