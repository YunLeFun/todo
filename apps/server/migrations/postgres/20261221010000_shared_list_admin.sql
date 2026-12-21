begin;

-- Keep role compatible with older clients. Delegation expires when membership changes.
alter table todo_sync.shared_list_members add column if not exists is_admin boolean not null default false;

create or replace function todo_sync.shared_member_admin(p_list_id uuid, p_target text, p_enabled boolean, p_revision text) returns jsonb
language plpgsql security definer set search_path = pg_catalog
as $$
declare
  v_uid text := todo_sync.require_user();
  rev bigint;
begin
  select list_revision into rev from todo_sync.shared_lists
  where id = p_list_id and owner_uid = v_uid and deleted_at is null for update;
  if not found then
    return jsonb_build_object('status', 'forbidden');
  end if;
  if rev::text is distinct from p_revision then
    return jsonb_build_object('status', 'conflict');
  end if;
  update todo_sync.shared_list_members set is_admin = p_enabled, updated_at = now()
  where list_id = p_list_id and uid = p_target and role = 'editor' and removed_at is null;
  if not found then
    return jsonb_build_object('status', 'conflict');
  end if;
  update todo_sync.shared_lists set list_revision = list_revision + 1, updated_at = now() where id = p_list_id;
  return jsonb_build_object('status', 'ok', 'notifyUids', todo_sync._shared_active_member_uids(p_list_id));
end;
$$;

revoke all on function todo_sync.shared_member_admin(uuid, text, boolean, text) from public;
grant execute on function todo_sync.shared_member_admin(uuid, text, boolean, text) to todo_sync_api;

create or replace function todo_sync._shared_list_summary(p_list_id uuid, p_uid text) returns jsonb
language sql stable security definer set search_path = pg_catalog
as $$
  select jsonb_build_object(
    'id', l.id::text,
    'title', l.title,
    'ownerUid', l.owner_uid,
    'role', m.role,
    'isAdmin', m.is_admin,
    'membershipInstanceId', m.membership_instance_id::text,
    'listRevision', l.list_revision::text,
    'allowCollaboratorDelete', l.allow_collaborator_delete,
    'groupTags', coalesce(l.group_tags, '[]'::jsonb),
    'activeTaskCount', (
      select count(*)::integer from todo_sync.shared_tasks t
      where t.list_id = l.id and t.deleted_at is null and t.value->>'status' <> 'completed'
    ),
    'completedTaskCount', (
      select count(*)::integer from todo_sync.shared_tasks t
      where t.list_id = l.id and t.deleted_at is null and t.value->>'status' = 'completed'
    ),
    'memberCount', (
      select count(*)::integer from todo_sync.shared_list_members am
      where am.list_id = l.id and am.removed_at is null
    ),
    'membersPreview', coalesce((
      select jsonb_agg(
        jsonb_build_object(
          'uid', pm.uid,
          'displayName', coalesce(p.display_name, '协作者'),
          'avatarUrl', p.avatar_url,
          'role', pm.role
        )
        order by case when pm.role = 'owner' then 0 else 1 end, pm.joined_at, pm.uid
      )
      from (
        select m2.uid, m2.role, m2.joined_at
        from todo_sync.shared_list_members m2
        where m2.list_id = l.id and m2.removed_at is null
        order by case when m2.role = 'owner' then 0 else 1 end, m2.joined_at, m2.uid
        limit 5
      ) pm
      left join todo_sync.shared_user_profiles p on p.uid = pm.uid
    ), '[]'::jsonb),
    'updatedAt', l.updated_at
  )
  from todo_sync.shared_lists l
  join todo_sync.shared_list_members m
    on m.list_id = l.id and m.uid = p_uid and m.removed_at is null
  where l.id = p_list_id and l.deleted_at is null;
$$;

create or replace function todo_sync.shared_list_snapshot(p_list_id uuid, p_known_revision text default null) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog
as $$
declare
  v_uid text := todo_sync.require_user();
  list_row todo_sync.shared_lists;
  member_row todo_sync.shared_list_members;
begin
  if p_list_id is null then
    raise invalid_parameter_value using message = 'Invalid list id';
  end if;

  select * into list_row
  from todo_sync.shared_lists l
  where l.id = p_list_id;

  if not found or list_row.deleted_at is not null then
    return jsonb_build_object('status', 'forbidden', 'error', 'not_a_member');
  end if;

  select * into member_row
  from todo_sync.shared_list_members m
  where m.list_id = p_list_id and m.uid = v_uid and m.removed_at is null;

  if not found then
    return jsonb_build_object('status', 'forbidden', 'error', 'not_a_member');
  end if;

  if p_known_revision = '*'
    or (p_known_revision is not null and list_row.list_revision::text = any(string_to_array(p_known_revision, ','))) then
    return jsonb_build_object(
      'status', 'not_modified',
      'listRevision', list_row.list_revision::text
    );
  end if;

  return jsonb_build_object(
    'status', 'ok',
    'snapshot', jsonb_build_object(
      'list', jsonb_build_object(
        'id', list_row.id::text,
        'title', list_row.title,
        'ownerUid', list_row.owner_uid,
        'role', member_row.role,
        'isAdmin', member_row.is_admin,
        'membershipInstanceId', member_row.membership_instance_id::text,
        'listRevision', list_row.list_revision::text,
        'allowCollaboratorDelete', list_row.allow_collaborator_delete,
        'groupTags', coalesce(list_row.group_tags, '[]'::jsonb),
        'updatedAt', list_row.updated_at
      ),
      'members', coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'uid', sub.uid,
            'displayName', coalesce(p.display_name, '协作者'),
            'avatarUrl', p.avatar_url,
            'isAdmin', sub.is_active and sub.is_admin,
            'role', case when sub.is_active then sub.role else null end,
            'active', sub.is_active,
            'joinedAt', case when sub.is_active then sub.joined_at else null end
          )
          order by
            case when sub.is_active and sub.role = 'owner' then 0 when sub.is_active then 1 else 2 end,
            sub.joined_at nulls last,
            sub.uid
        )
        from (
          select distinct on (candidate_uid)
            candidate_uid as uid,
            m2.role, m2.is_admin,
            m2.joined_at,
            (m2.uid is not null and m2.removed_at is null) as is_active
          from (
            select m_act.uid as candidate_uid
            from todo_sync.shared_list_members m_act
            where m_act.list_id = p_list_id and m_act.removed_at is null
            union
            select ref_uid as candidate_uid
            from todo_sync.shared_tasks t_ref
            cross join lateral (values
              (t_ref.created_by_uid),
              (t_ref.updated_by_uid),
              (t_ref.completed_by_uid),
              (t_ref.value->>'assigneeUid')
            ) as refs(ref_uid)
            where t_ref.list_id = p_list_id and t_ref.deleted_at is null and ref_uid is not null
          ) all_uids
          left join todo_sync.shared_list_members m2
            on m2.list_id = p_list_id and m2.uid = all_uids.candidate_uid
        ) sub
        left join todo_sync.shared_user_profiles p on p.uid = sub.uid
      ), '[]'::jsonb),
      'tasks', coalesce((
        select jsonb_agg(todo_sync._shared_render_task(t) order by t.updated_at desc, t.id asc)
        from todo_sync.shared_tasks t
        where t.list_id = p_list_id and t.deleted_at is null
      ), '[]'::jsonb)
    )
  );
end;
$$;

create or replace function todo_sync.shared_task_apply(
  p_list_id uuid,
  p_membership_instance_id uuid,
  p_mutation_id uuid,
  p_task_id uuid,
  p_expected_version integer,
  p_value jsonb,
  p_request_hash text,
  p_max_tasks integer
) returns jsonb
language plpgsql security definer set search_path = pg_catalog
as $$
declare
  v_uid text := todo_sync.require_user();
  list_row todo_sync.shared_lists;
  member_row todo_sync.shared_list_members;
  prior_mut todo_sync.shared_mutations;
  task_row todo_sync.shared_tasks;
  task_exists boolean;
  next_revision bigint;
  live_count integer;
  new_status text;
  prev_status text;
  prev_assignee text;
  next_assignee text;
  next_completed_by text;
  next_completed_at timestamptz;
  effective_value jsonb;
  rendered_task jsonb;
  result_payload jsonb;
begin
  if p_list_id is null or p_membership_instance_id is null or p_mutation_id is null or p_task_id is null
    or p_expected_version is null or p_expected_version < 0 or p_request_hash is null then
    raise invalid_parameter_value using message = 'Invalid shared task mutation parameters';
  end if;
  if p_value = 'null'::jsonb then
    p_value := null;
  end if;
  if p_expected_version = 0 and p_value is null then
    raise invalid_parameter_value using message = 'Create mutation requires non-null value';
  end if;

  select * into list_row
  from todo_sync.shared_lists l
  where l.id = p_list_id
  for update;

  if not found or list_row.deleted_at is not null then
    return jsonb_build_object('status', 'forbidden', 'error', 'not_a_member');
  end if;

  select * into member_row
  from todo_sync.shared_list_members m
  where m.list_id = p_list_id and m.uid = v_uid and m.removed_at is null;

  if not found then
    return jsonb_build_object('status', 'forbidden', 'error', 'not_a_member');
  end if;

  if member_row.membership_instance_id <> p_membership_instance_id then
    return jsonb_build_object(
      'status', 'conflict',
      'error', 'membership_changed',
      'listRevision', list_row.list_revision::text
    );
  end if;

  select * into prior_mut
  from todo_sync.shared_mutations sm
  where sm.list_id = p_list_id
    and sm.actor_uid = v_uid
    and sm.membership_instance_id = p_membership_instance_id
    and sm.mutation_id = p_mutation_id;

  if found then
    if prior_mut.request_hash <> p_request_hash then
      return jsonb_build_object('status', 'conflict', 'error', 'mutation_reused');
    end if;
    return jsonb_build_object(
      'status', 'ok',
      'task', prior_mut.response->'task',
      'listRevision', coalesce(prior_mut.response->>'listRevision', list_row.list_revision::text),
      'notifyUids', '[]'::jsonb
    );
  end if;

  select * into task_row
  from todo_sync.shared_tasks t
  where t.list_id = p_list_id and t.id = p_task_id;
  task_exists := found;

  if (not task_exists and p_expected_version <> 0)
    or (task_exists and (task_row.deleted_at is not null or task_row.version <> p_expected_version)) then
    return jsonb_build_object(
      'status', 'conflict',
      'error', 'version_conflict',
      'task', case when task_exists then todo_sync._shared_render_task(task_row) else null end,
      'listRevision', list_row.list_revision::text
    );
  end if;

  if p_value is null then
    if member_row.role <> 'owner' and not member_row.is_admin and not list_row.allow_collaborator_delete and task_row.created_by_uid <> v_uid then
      return jsonb_build_object('status', 'forbidden', 'error', 'forbidden_delete');
    end if;

    update todo_sync.shared_lists
    set list_revision = list_revision + 1,
        updated_at = now()
    where id = p_list_id
    returning list_revision into next_revision;

    update todo_sync.shared_tasks
    set version = version + 1,
        value = null,
        updated_by_uid = v_uid,
        completed_by_uid = null,
        completed_at = null,
        updated_at = now(),
        deleted_at = now()
    where list_id = p_list_id and id = p_task_id
    returning * into task_row;
  else
    effective_value := p_value;
    if effective_value ? 'tags' then
      if jsonb_typeof(effective_value->'tags') = 'array' and jsonb_array_length(effective_value->'tags') = 0 then
        effective_value := effective_value - 'tags';
      end if;
    elsif task_exists and task_row.value is not null
      and jsonb_typeof(task_row.value->'tags') = 'array'
      and jsonb_array_length(task_row.value->'tags') > 0 then
      effective_value := jsonb_set(effective_value, '{tags}', task_row.value->'tags');
    end if;

    if octet_length(effective_value::text) > 32768 then
      raise invalid_parameter_value using message = 'Shared task payload exceeds 32 KiB limit';
    end if;

    next_assignee := nullif(effective_value->>'assigneeUid', '');
    prev_assignee := case when task_exists and task_row.value is not null then nullif(task_row.value->>'assigneeUid', '') else null end;

    if next_assignee is not null and next_assignee is distinct from prev_assignee then
      if not exists (
        select 1 from todo_sync.shared_list_members am
        where am.list_id = p_list_id and am.uid = next_assignee and am.removed_at is null
      ) then
        return jsonb_build_object(
          'status', 'conflict',
          'error', 'invalid_assignee',
          'listRevision', list_row.list_revision::text
        );
      end if;
    end if;

    if not task_exists then
      select count(*)::integer into live_count
      from todo_sync.shared_tasks t
      where t.list_id = p_list_id and t.deleted_at is null;
      if live_count >= p_max_tasks then
        return jsonb_build_object('status', 'conflict', 'error', 'list_task_limit_reached');
      end if;
    end if;

    new_status := effective_value->>'status';
    prev_status := case when task_exists and task_row.value is not null then task_row.value->>'status' else null end;

    if new_status = 'completed' then
      if prev_status = 'completed' and task_row.completed_by_uid is not null then
        next_completed_by := task_row.completed_by_uid;
        next_completed_at := coalesce(task_row.completed_at, now());
      else
        next_completed_by := v_uid;
        next_completed_at := now();
      end if;
    else
      next_completed_by := null;
      next_completed_at := null;
    end if;

    update todo_sync.shared_lists
    set list_revision = list_revision + 1,
        updated_at = now()
    where id = p_list_id
    returning list_revision into next_revision;

    if not task_exists then
      insert into todo_sync.shared_tasks (
        list_id, id, version, value, created_by_uid, updated_by_uid,
        completed_by_uid, completed_at, created_at, updated_at, deleted_at
      )
      values (
        p_list_id, p_task_id, 1, effective_value, v_uid, v_uid,
        next_completed_by, next_completed_at, now(), now(), null
      )
      returning * into task_row;
    else
      update todo_sync.shared_tasks
      set version = version + 1,
          value = effective_value,
          updated_by_uid = v_uid,
          completed_by_uid = next_completed_by,
          completed_at = next_completed_at,
          updated_at = now()
      where list_id = p_list_id and id = p_task_id
      returning * into task_row;
    end if;
  end if;

  rendered_task := todo_sync._shared_render_task(task_row);
  result_payload := jsonb_build_object(
    'task', rendered_task,
    'listRevision', next_revision::text
  );

  insert into todo_sync.shared_mutations (
    list_id, actor_uid, membership_instance_id, mutation_id, task_id, request_hash, response, created_at
  )
  values (
    p_list_id, v_uid, p_membership_instance_id, p_mutation_id, p_task_id, p_request_hash, result_payload, now()
  );

  delete from todo_sync.shared_mutations sm
  where sm.list_id = p_list_id
    and (
      sm.created_at < now() - interval '7 days'
      or sm.ctid in (
        select old_sm.ctid
        from todo_sync.shared_mutations old_sm
        where old_sm.list_id = p_list_id
        order by old_sm.created_at desc, old_sm.mutation_id desc
        offset 2000
      )
    );

  delete from todo_sync.shared_tasks st
  where st.list_id = p_list_id
    and st.deleted_at is not null
    and (
      st.deleted_at < now() - interval '30 days'
      or st.id in (
        select old_st.id
        from todo_sync.shared_tasks old_st
        where old_st.list_id = p_list_id and old_st.deleted_at is not null
        order by old_st.deleted_at desc, old_st.id desc
        offset 1000
      )
    );

  return jsonb_build_object(
    'status', 'ok',
    'task', rendered_task,
    'listRevision', next_revision::text,
    'notifyUids', todo_sync._shared_active_member_uids(p_list_id)
  );
end;
$$;

create or replace function todo_sync.shared_invite_join(
  p_token_hash text,
  p_display_name text,
  p_membership_instance_id uuid,
  p_max_members integer,
  p_max_joined integer,
  p_avatar_url text default null
) returns jsonb
language plpgsql security definer set search_path = pg_catalog
as $$
declare
  v_uid text := todo_sync.require_user();
  clean_name text := todo_sync.trim_text(coalesce(p_display_name, ''));
  clean_avatar text := nullif(todo_sync.trim_text(coalesce(p_avatar_url, '')), '');
  invite_lookup_list_id uuid;
  list_row todo_sync.shared_lists;
  invite_row todo_sync.shared_list_invites;
  existing_member todo_sync.shared_list_members;
  member_cnt integer;
  joined_cnt integer;
begin
  if p_token_hash is null
    or p_membership_instance_id is null
    or char_length(clean_name) not between 1 and 80
    or (clean_avatar is not null and char_length(clean_avatar) > 512) then
    raise invalid_parameter_value using message = 'Invalid join parameters';
  end if;

  perform pg_advisory_xact_lock(hashtext('shared_user:' || v_uid));

  select i.list_id into invite_lookup_list_id
  from todo_sync.shared_list_invites i
  where i.token_hash = p_token_hash;

  if invite_lookup_list_id is null then
    return jsonb_build_object('status', 'error', 'error', 'invite_invalid');
  end if;

  select * into list_row
  from todo_sync.shared_lists l
  where l.id = invite_lookup_list_id
  for update;

  if not found or list_row.deleted_at is not null then
    return jsonb_build_object('status', 'error', 'error', 'invite_invalid');
  end if;

  select * into invite_row
  from todo_sync.shared_list_invites i
  where i.token_hash = p_token_hash and i.list_id = list_row.id
  for update;

  if not found then
    return jsonb_build_object('status', 'error', 'error', 'invite_invalid');
  end if;
  if invite_row.revoked_at is not null then
    return jsonb_build_object('status', 'error', 'error', 'invite_revoked');
  end if;
  if invite_row.expires_at <= now() then
    return jsonb_build_object('status', 'error', 'error', 'invite_expired');
  end if;

  insert into todo_sync.shared_user_profiles (uid, display_name, avatar_url, updated_at)
  values (v_uid, clean_name, clean_avatar, now())
  on conflict (uid) do update
    set display_name = case
      when coalesce(nullif(todo_sync.shared_user_profiles.display_name, ''), '') = '' then excluded.display_name
      else todo_sync.shared_user_profiles.display_name
    end,
    avatar_url = case
      when coalesce(nullif(todo_sync.shared_user_profiles.avatar_url, ''), '') = '' then excluded.avatar_url
      else todo_sync.shared_user_profiles.avatar_url
    end,
    updated_at = now();

  select * into existing_member
  from todo_sync.shared_list_members m
  where m.list_id = list_row.id and m.uid = v_uid;

  if found and existing_member.removed_at is null then
    return jsonb_build_object(
      'status', 'already_member',
      'list', todo_sync._shared_list_summary(list_row.id, v_uid),
      'notifyUids', '[]'::jsonb
    );
  end if;

  if invite_row.use_count >= invite_row.max_uses then
    return jsonb_build_object('status', 'error', 'error', 'invite_exhausted');
  end if;

  select count(*)::integer into member_cnt
  from todo_sync.shared_list_members m
  where m.list_id = list_row.id and m.removed_at is null;
  if member_cnt >= p_max_members then
    return jsonb_build_object('status', 'error', 'error', 'list_member_limit_reached');
  end if;

  select count(*)::integer into joined_cnt
  from todo_sync.shared_list_members m
  join todo_sync.shared_lists l on l.id = m.list_id
  where m.uid = v_uid and m.removed_at is null and l.deleted_at is null;
  if joined_cnt >= p_max_joined then
    return jsonb_build_object('status', 'error', 'error', 'joined_list_limit_reached');
  end if;

  update todo_sync.shared_list_invites
  set use_count = use_count + 1
  where id = invite_row.id;

  insert into todo_sync.shared_list_members (
    list_id, uid, membership_instance_id, role, joined_at, removed_at, updated_at
  )
  values (
    list_row.id, v_uid, p_membership_instance_id, 'editor', now(), null, now()
  )
  on conflict (list_id, uid) do update
    set membership_instance_id = excluded.membership_instance_id,
        role = 'editor', is_admin = false,
        joined_at = now(),
        removed_at = null,
        updated_at = now();

  update todo_sync.shared_lists
  set list_revision = list_revision + 1,
      updated_at = now()
  where id = list_row.id;

  return jsonb_build_object(
    'status', 'joined',
    'list', todo_sync._shared_list_summary(list_row.id, v_uid),
    'notifyUids', todo_sync._shared_active_member_uids(list_row.id)
  );
end;
$$;

create or replace function todo_sync.shared_invite_create(
  p_list_id uuid,
  p_invite_id uuid,
  p_token_hash text,
  p_expires_at timestamptz,
  p_max_uses integer,
  p_max_active_invites integer
) returns jsonb
language plpgsql security definer set search_path = pg_catalog
as $$
declare
  v_uid text := todo_sync.require_user();
  list_row todo_sync.shared_lists;
  member_row todo_sync.shared_list_members;
  active_count integer;
  invite_row todo_sync.shared_list_invites;
begin
  if p_list_id is null or p_invite_id is null or p_token_hash is null or p_expires_at is null
    or p_max_uses is null or p_max_uses not between 1 and 50 then
    raise invalid_parameter_value using message = 'Invalid invite parameters';
  end if;

  select * into list_row
  from todo_sync.shared_lists l
  where l.id = p_list_id
  for update;

  if not found or list_row.deleted_at is not null then
    return jsonb_build_object('status', 'forbidden', 'error', 'not_a_member');
  end if;

  select * into member_row
  from todo_sync.shared_list_members m
  where m.list_id = p_list_id and m.uid = v_uid and m.removed_at is null;

  if not found then
    return jsonb_build_object('status', 'forbidden', 'error', 'not_a_member');
  end if;
  if member_row.role <> 'owner' and not member_row.is_admin then
    return jsonb_build_object('status', 'forbidden', 'error', 'owner_required');
  end if;

  select count(*)::integer into active_count
  from todo_sync.shared_list_invites i
  where i.list_id = p_list_id
    and i.revoked_at is null
    and i.expires_at > now()
    and i.use_count < i.max_uses;

  if active_count >= p_max_active_invites then
    return jsonb_build_object('status', 'limit_reached', 'error', 'invite_limit_reached');
  end if;

  delete from todo_sync.shared_list_invites i
  where i.list_id = p_list_id
    and (i.revoked_at is not null or i.expires_at <= now() or i.use_count >= i.max_uses)
    and (
      (i.revoked_at is not null and i.revoked_at < now() - interval '30 days')
      or (i.revoked_at is null and i.expires_at < now() - interval '30 days')
      or i.id in (
        select old_i.id
        from todo_sync.shared_list_invites old_i
        where old_i.list_id = p_list_id
          and (old_i.revoked_at is not null or old_i.expires_at <= now() or old_i.use_count >= old_i.max_uses)
        order by old_i.created_at desc, old_i.id desc
        offset 100
      )
    );

  insert into todo_sync.shared_list_invites (
    id, list_id, token_hash, created_by_uid, max_uses, use_count, expires_at, created_at
  )
  values (
    p_invite_id, p_list_id, p_token_hash, v_uid, p_max_uses, 0, p_expires_at, now()
  )
  returning * into invite_row;

  return jsonb_build_object(
    'status', 'ok',
    'invite', jsonb_build_object(
      'id', invite_row.id::text,
      'expiresAt', invite_row.expires_at,
      'maxUses', invite_row.max_uses,
      'useCount', invite_row.use_count,
      'createdAt', invite_row.created_at
    )
  );
end;
$$;

create or replace function todo_sync.shared_invite_list(p_list_id uuid) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog
as $$
declare
  v_uid text := todo_sync.require_user();
  list_row todo_sync.shared_lists;
  member_row todo_sync.shared_list_members;
begin
  if p_list_id is null then
    raise invalid_parameter_value using message = 'Invalid list id';
  end if;

  select * into list_row from todo_sync.shared_lists l where l.id = p_list_id;
  if not found or list_row.deleted_at is not null then
    return jsonb_build_object('status', 'forbidden', 'error', 'not_a_member');
  end if;

  select * into member_row
  from todo_sync.shared_list_members m
  where m.list_id = p_list_id and m.uid = v_uid and m.removed_at is null;
  if not found then
    return jsonb_build_object('status', 'forbidden', 'error', 'not_a_member');
  end if;
  if member_row.role <> 'owner' and not member_row.is_admin then
    return jsonb_build_object('status', 'forbidden', 'error', 'owner_required');
  end if;

  return jsonb_build_object(
    'status', 'ok',
    'invites', coalesce((
      select jsonb_agg(
        jsonb_build_object(
          'id', i.id::text,
          'expiresAt', i.expires_at,
          'maxUses', i.max_uses,
          'useCount', i.use_count,
          'createdAt', i.created_at
        )
        order by i.created_at desc, i.id
      )
      from todo_sync.shared_list_invites i
      where i.list_id = p_list_id
        and i.revoked_at is null
        and i.expires_at > now()
        and i.use_count < i.max_uses
    ), '[]'::jsonb)
  );
end;
$$;

create or replace function todo_sync.shared_invite_revoke(p_list_id uuid, p_invite_id uuid) returns jsonb
language plpgsql security definer set search_path = pg_catalog
as $$
declare
  v_uid text := todo_sync.require_user();
  list_row todo_sync.shared_lists;
  member_row todo_sync.shared_list_members;
  updated_id uuid;
begin
  if p_list_id is null or p_invite_id is null then
    raise invalid_parameter_value using message = 'Invalid invite revoke parameters';
  end if;

  select * into list_row
  from todo_sync.shared_lists l
  where l.id = p_list_id
  for update;

  if not found or list_row.deleted_at is not null then
    return jsonb_build_object('status', 'forbidden', 'error', 'not_a_member');
  end if;

  select * into member_row
  from todo_sync.shared_list_members m
  where m.list_id = p_list_id and m.uid = v_uid and m.removed_at is null;
  if not found then
    return jsonb_build_object('status', 'forbidden', 'error', 'not_a_member');
  end if;
  if member_row.role <> 'owner' and not member_row.is_admin then
    return jsonb_build_object('status', 'forbidden', 'error', 'owner_required');
  end if;

  update todo_sync.shared_list_invites
  set revoked_at = coalesce(revoked_at, now())
  where id = p_invite_id and list_id = p_list_id
  returning id into updated_id;

  if updated_id is null then
    return jsonb_build_object('status', 'not_found');
  end if;

  return jsonb_build_object('status', 'ok');
end;
$$;

create or replace function todo_sync.shared_member_remove(p_list_id uuid, p_target_uid text) returns jsonb
language plpgsql security definer set search_path = pg_catalog
as $$
declare
  v_uid text := todo_sync.require_user();
  effective_target text;
  list_row todo_sync.shared_lists;
  actor_member todo_sync.shared_list_members;
  target_member todo_sync.shared_list_members;
  notify_uids jsonb;
begin
  if p_list_id is null or p_target_uid is null or btrim(p_target_uid) = '' then
    raise invalid_parameter_value using message = 'Invalid member removal parameters';
  end if;

  effective_target := case when p_target_uid = 'me' then v_uid else p_target_uid end;

  select * into list_row
  from todo_sync.shared_lists l
  where l.id = p_list_id
  for update;

  if not found or list_row.deleted_at is not null then
    return jsonb_build_object('status', 'forbidden', 'error', 'not_a_member');
  end if;

  select * into actor_member
  from todo_sync.shared_list_members m
  where m.list_id = p_list_id and m.uid = v_uid and m.removed_at is null;

  if not found then
    return jsonb_build_object('status', 'forbidden', 'error', 'not_a_member');
  end if;

  if effective_target <> v_uid and actor_member.role <> 'owner' and not actor_member.is_admin then
    return jsonb_build_object('status', 'forbidden', 'error', 'owner_required');
  end if;

  select * into target_member
  from todo_sync.shared_list_members
  where list_id = p_list_id and uid = effective_target and removed_at is null;

  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;

  if effective_target <> v_uid and actor_member.role <> 'owner' and (target_member.is_admin or target_member.role = 'owner') then
    return jsonb_build_object('status', 'forbidden', 'error', 'owner_required');
  end if;
  if target_member.role = 'owner' then
    return jsonb_build_object('status', 'bad_request', 'error', 'owner_cannot_leave');
  end if;

  -- Capture active members including target before setting removed_at so removed client receives invalidation.
  notify_uids := todo_sync._shared_active_member_uids(p_list_id);

  update todo_sync.shared_list_members
  set removed_at = now(),
      updated_at = now()
  where list_id = p_list_id and uid = effective_target;

  delete from todo_sync.shared_list_members rm
  where rm.list_id = p_list_id
    and rm.removed_at is not null
    and rm.role <> 'owner'
    and (
      rm.removed_at < now() - interval '90 days'
      or rm.uid in (
        select old_rm.uid
        from todo_sync.shared_list_members old_rm
        where old_rm.list_id = p_list_id and old_rm.removed_at is not null and old_rm.role <> 'owner'
        order by old_rm.removed_at desc, old_rm.uid desc
        offset 200
      )
    );

  update todo_sync.shared_lists
  set list_revision = list_revision + 1,
      updated_at = now()
  where id = p_list_id;

  return jsonb_build_object(
    'status', 'ok',
    'notifyUids', notify_uids
  );
end;
$$;

commit;
