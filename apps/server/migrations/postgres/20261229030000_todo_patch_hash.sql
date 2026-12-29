begin;

-- Distinguish MCP incremental edits from full replacements, independently of the completion clock.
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
  request_hash_obj jsonb;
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
  cached_version integer;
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
  request_hash_obj := jsonb_build_object(
    'sha256',
    encode(sha256(convert_to(request_body::text, 'UTF8')), 'hex')
  );

  if nullif(current_setting('yunlefun.todo_patch_hash', true), '') is not null then
    request_hash_obj := jsonb_build_object('patch', current_setting('yunlefun.todo_patch_hash'));
  end if;

  select * into prior from todo_sync.mutations where owner_uid = uid and id = mutation_id;
  if found then
    if (jsonb_typeof(prior.request) = 'array' and (request_hash_obj ? 'patch' or prior.request is distinct from request_body))
      or (jsonb_typeof(prior.request) <> 'array' and prior.request is distinct from request_hash_obj) then
      return jsonb_build_object('error', 'mutation_reused');
    end if;
    -- Same-version metadata repairs update created_at/updated_at without bumping version.
    -- Return the fresh row when versions match so replaying a receipt never emits stale timestamps.
    cached_version := case
      when jsonb_typeof(prior.result->'record'->'version') = 'number'
        then (prior.result->'record'->>'version')::integer
      else null
    end;
    if cached_version is not null then
      select * into current_record from todo_sync.records where owner_uid = uid and id = record_id;
      if found and current_record.version = cached_version then
        return jsonb_build_object('record', todo_sync.render_record(current_record), 'replayed', true);
      end if;
    end if;
    return prior.result || jsonb_build_object('replayed', true);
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
    insert into todo_sync.records (owner_uid, id, kind, version, change_seq, value, created_at, updated_at)
      values (uid, record_id, record_kind, 1, next_seq, record_value, now(), now()) returning * into current_record;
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
  insert into todo_sync.mutations (owner_uid, id, request, result, created_at)
    values (uid, mutation_id, request_hash_obj, result, now());

  delete from todo_sync.mutations m
  where m.owner_uid = uid
    and (
      m.created_at < now() - interval '30 days'
      or m.ctid in (
        select old_m.ctid
        from todo_sync.mutations old_m
        where old_m.owner_uid = uid
        order by old_m.created_at desc, old_m.id desc
        offset 2000
      )
    );

  return result;
end;
$$;

revoke execute on function todo_sync.todo_sync_apply(uuid, uuid, text, integer, jsonb) from public;
grant execute on function todo_sync.todo_sync_apply(uuid, uuid, text, integer, jsonb) to todo_sync_api;

-- A retry may arrive after a move or deletion. A receipt lookup must never
-- issue a write, and must re-check the caller's current membership.
create or replace function todo_sync.patch_receipt(
  mid uuid, digest text, lid uuid, membership uuid
) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog
as $$
declare
  uid_arg text := todo_sync.require_user();
  receipt jsonb;
begin
  if lid is null and membership is null then
    select case when m.request = jsonb_build_object('patch', digest)
      then m.result else jsonb_build_object('reused', true) end into receipt
    from todo_sync.mutations m where m.owner_uid = uid_arg and m.id = mid;
  else
    select case when m.request_hash = digest
      then m.response else jsonb_build_object('reused', true) end into receipt
    from todo_sync.shared_mutations m
    join todo_sync.shared_list_members a on a.list_id = m.list_id and a.uid = m.actor_uid
      and a.membership_instance_id = m.membership_instance_id and a.removed_at is null
    join todo_sync.shared_lists l on l.id = m.list_id and l.deleted_at is null
    where m.list_id = lid and m.actor_uid = uid_arg and m.membership_instance_id = membership and m.mutation_id = mid;
  end if;
  return coalesce(receipt, '{}'::jsonb);
end;
$$;
revoke execute on function todo_sync.patch_receipt(uuid, text, uuid, uuid) from public;
grant execute on function todo_sync.patch_receipt(uuid, text, uuid, uuid) to todo_sync_api;

commit;
