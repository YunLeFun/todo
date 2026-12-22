begin;

alter table todo_sync.mutations
  add column if not exists created_at timestamptz not null default now();

create index if not exists idx_todo_sync_mutations_owner_created
  on todo_sync.mutations (owner_uid, created_at desc, id desc);

grant delete on todo_sync.mutations to todo_sync_api;

create or replace function todo_sync.task_completed_at(
  record_value jsonb,
  fallback_updated_at timestamptz
) returns timestamptz
language plpgsql immutable set search_path = pg_catalog
as $$
declare
  raw_dt text := nullif(btrim(coalesce(record_value->'completedDateTime'->>'dateTime', '')), '');
begin
  if raw_dt is null then
    return fallback_updated_at;
  end if;
  if raw_dt !~ '^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:?\d{2})?$' then
    return fallback_updated_at;
  end if;
  begin
    if raw_dt ~ '([Zz]|[+-]\d{2}:?\d{2})$' then
      return raw_dt::timestamptz;
    end if;
    return raw_dt::timestamp at time zone 'UTC';
  exception when others then
    return fallback_updated_at;
  end;
end;
$$;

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

  select * into prior from todo_sync.mutations where owner_uid = uid and id = mutation_id;
  if found then
    if (jsonb_typeof(prior.request) = 'array' and prior.request is distinct from request_body)
      or (jsonb_typeof(prior.request) <> 'array' and prior.request is distinct from request_hash_obj) then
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

create or replace function todo_sync.todo_cleanup_completed(
  p_cutoff timestamptz,
  p_dry_run boolean,
  p_limit integer
) returns jsonb
language plpgsql security invoker set search_path = pg_catalog
as $$
declare
  uid text := todo_sync.require_user();
  matched_count integer := 0;
  deleted_count integer := 0;
  affected_attachments integer := 0;
  remaining_count integer := 0;
  base_seq bigint := 0;
  cursor_val bigint := 0;
  target_ids uuid[] := '{}'::uuid[];
  usage_active integer := 0;
  usage_total_tasks integer := 0;
  usage_total_lists integer := 0;
  cleanup_now timestamptz := now();
begin
  if p_dry_run is null or p_limit is null or p_limit not between 1 and 500 then
    raise invalid_parameter_value using message = 'Invalid cleanup parameters';
  end if;

  if not p_dry_run then
    insert into todo_sync.accounts (owner_uid) values (uid) on conflict do nothing;
    perform 1 from todo_sync.accounts where owner_uid = uid for update;
  end if;

  select count(*)::integer into matched_count
  from todo_sync.records r
  where r.owner_uid = uid
    and r.kind = 'task'
    and r.deleted_at is null
    and r.value->>'status' = 'completed'
    and (p_cutoff is null or todo_sync.task_completed_at(r.value, r.updated_at) <= p_cutoff);

  if p_dry_run then
    if matched_count > 0 then
      select count(*)::integer into affected_attachments
      from todo_sync.attachments a
      where a.owner_uid = uid
        and a.status in ('reserved', 'committed')
        and exists (
          select 1
          from todo_sync.records r
          where r.owner_uid = uid
            and r.id = a.task_id
            and r.kind = 'task'
            and r.deleted_at is null
            and r.value->>'status' = 'completed'
            and (p_cutoff is null or todo_sync.task_completed_at(r.value, r.updated_at) <= p_cutoff)
        );
    end if;

    select coalesce(change_seq, 0) into cursor_val
    from todo_sync.accounts
    where owner_uid = uid;

    remaining_count := matched_count;
  else
    select coalesce(array_agg(picked.id order by picked.completed_at asc, picked.id asc), '{}'::uuid[])
      into target_ids
    from (
      select r.id, todo_sync.task_completed_at(r.value, r.updated_at) as completed_at
      from todo_sync.records r
      where r.owner_uid = uid
        and r.kind = 'task'
        and r.deleted_at is null
        and r.value->>'status' = 'completed'
        and (p_cutoff is null or todo_sync.task_completed_at(r.value, r.updated_at) <= p_cutoff)
      order by completed_at asc, r.id asc
      limit p_limit
    ) picked;

    deleted_count := coalesce(array_length(target_ids, 1), 0);

    if deleted_count > 0 then
      select change_seq into base_seq
      from todo_sync.accounts
      where owner_uid = uid;

      update todo_sync.accounts
      set change_seq = base_seq + deleted_count
      where owner_uid = uid
      returning change_seq into cursor_val;

      with ordered as (
        select t.id, t.ord::bigint as ord
        from unnest(target_ids) with ordinality as t(id, ord)
      )
      update todo_sync.records r
      set version = r.version + 1,
          change_seq = base_seq + o.ord,
          value = null,
          updated_at = cleanup_now,
          deleted_at = cleanup_now
      from ordered o
      where r.owner_uid = uid
        and r.id = o.id
        and r.kind = 'task'
        and r.deleted_at is null
        and r.value->>'status' = 'completed';

      with updated_att as (
        update todo_sync.attachments a
        set status = 'deleted',
            deleted_at = coalesce(a.deleted_at, cleanup_now),
            updated_at = cleanup_now
        where a.owner_uid = uid
          and a.task_id = any(target_ids)
          and a.status in ('reserved', 'committed')
        returning 1
      )
      select count(*)::integer into affected_attachments from updated_att;
    else
      select coalesce(change_seq, 0) into cursor_val
      from todo_sync.accounts
      where owner_uid = uid;
    end if;

    remaining_count := greatest(0, matched_count - deleted_count);
  end if;

  select
    coalesce(sum(case when r.kind = 'task' and coalesce(r.value->>'status', '') <> 'completed' then 1 else 0 end), 0)::integer,
    coalesce(sum(case when r.kind = 'task' then 1 else 0 end), 0)::integer,
    coalesce(sum(case when r.kind = 'list' then 1 else 0 end), 0)::integer
  into usage_active, usage_total_tasks, usage_total_lists
  from todo_sync.records r
  where r.owner_uid = uid
    and r.deleted_at is null;

  return jsonb_build_object(
    'matchedCount', matched_count,
    'deletedCount', deleted_count,
    'remainingCount', remaining_count,
    'hasMore', (not p_dry_run) and remaining_count > 0,
    'affectedAttachmentCount', affected_attachments,
    'cursor', coalesce(cursor_val, 0)::text,
    'usage', jsonb_build_object(
      'activeTasks', usage_active,
      'totalLiveTasks', usage_total_tasks,
      'totalLiveLists', usage_total_lists
    )
  );
end;
$$;

revoke execute on function todo_sync.task_completed_at(jsonb, timestamptz) from public;
grant execute on function todo_sync.task_completed_at(jsonb, timestamptz) to todo_sync_api;
revoke execute on function todo_sync.todo_sync_apply(uuid, uuid, text, integer, jsonb) from public;
grant execute on function todo_sync.todo_sync_apply(uuid, uuid, text, integer, jsonb) to todo_sync_api;
revoke execute on function todo_sync.todo_cleanup_completed(timestamptz, boolean, integer) from public;
grant execute on function todo_sync.todo_cleanup_completed(timestamptz, boolean, integer) to todo_sync_api;

commit;
