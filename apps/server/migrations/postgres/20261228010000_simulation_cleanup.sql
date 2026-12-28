-- Private admin operation. The API can invoke this bounded function, not
-- delete arbitrary account rows. Do not expose it through the sync protocol.
begin;
set local lock_timeout = '5s';
create or replace function todo_sync.control_simulation(purge boolean, expected_objects jsonb)
returns jsonb language plpgsql security definer set search_path = pg_catalog, pg_temp
as $$
declare
  target text := todo_sync.require_user();
  objects jsonb;
  total bigint;
begin
  if target !~ '^(ylf_)?test_[0-9a-f]{32}$' or purge is null then
    raise insufficient_privilege using message='Simulated identity required';
  end if;

  if purge then
    perform 1 from todo_sync.accounts where owner_uid=target for update;
    perform 1 from todo_sync.shared_lists where owner_uid=target for update;
  end if;

  -- Keep collaborative history intact, including departed members and
  -- previously dissolved lists. Only wholly personal lists may cascade.
  if exists (
    select from todo_sync.shared_lists l
    join (
      select list_id,uid as actor from todo_sync.shared_list_members
      union all select list_id,created_by_uid from todo_sync.shared_list_invites
      union all select list_id,actor_uid from todo_sync.shared_mutations
      union all select list_id,unnest(array[created_by_uid,updated_by_uid,completed_by_uid]) from todo_sync.shared_tasks
    ) x on x.list_id=l.id
    where (l.owner_uid=target and x.actor<>target) or (l.owner_uid<>target and x.actor=target)
  ) then
    return jsonb_build_object('state','blocked','reason','shared_data');
  end if;
  if exists (select from todo_sync.attachments where owner_uid=target and status='reserved'
    and (reservation_expires_at is null or reservation_expires_at>statement_timestamp())) then
    return jsonb_build_object('state','blocked','reason','pending_upload');
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id',id,'task',task_id,'contentType',content_type,'key',object_key,'staging',staging_key
  ) order by id), '[]'::jsonb) into objects
    from todo_sync.attachments where owner_uid=target and cos_deleted_at is null;
  select (select count(*) from todo_sync.records where owner_uid=target)
       + (select count(*) from todo_sync.shared_lists where owner_uid=target)
       + (select count(*) from todo_sync.attachments where owner_uid=target)
       + (select count(*) from todo_sync.integrations where owner_uid=target)
       + (select count(*) from todo_sync.microsoft_connections where owner_uid=target)
       + (select count(*) from todo_sync.shared_user_profiles where uid=target) into total;
  if not purge then
    return jsonb_build_object('state','ready','records',total,'objects',objects);
  end if;
  if expected_objects is distinct from objects then
    return jsonb_build_object('state','blocked','reason','changed_attachments');
  end if;
  delete from todo_sync.microsoft_oauth_states where owner_uid=target;
  delete from todo_sync.microsoft_connections where owner_uid=target;
  delete from todo_sync.integrations where owner_uid=target;
  delete from todo_sync.shared_lists where owner_uid=target;
  delete from todo_sync.shared_user_profiles where uid=target;
  delete from todo_sync.attachments where owner_uid=target;
  delete from todo_sync.mutations where owner_uid=target;
  delete from todo_sync.records where owner_uid=target;
  delete from todo_sync.accounts where owner_uid=target;
  return jsonb_build_object('state','purged','records',total);
end
$$;
revoke all on function todo_sync.control_simulation(boolean,jsonb) from public;
grant execute on function todo_sync.control_simulation(boolean,jsonb) to todo_sync_api;
commit;
