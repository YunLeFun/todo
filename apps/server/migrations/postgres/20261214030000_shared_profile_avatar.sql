begin;

alter table todo_sync.shared_user_profiles
  add column if not exists avatar_url text;

create or replace function todo_sync._shared_list_summary(p_list_id uuid, p_uid text) returns jsonb
language sql stable security definer set search_path = pg_catalog
as $$
  select jsonb_build_object(
    'id', l.id::text,
    'title', l.title,
    'ownerUid', l.owner_uid,
    'role', m.role,
    'membershipInstanceId', m.membership_instance_id::text,
    'listRevision', l.list_revision::text,
    'allowCollaboratorDelete', l.allow_collaborator_delete,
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

drop function if exists todo_sync.shared_profile_upsert(text);

create or replace function todo_sync.shared_profile_upsert(
  p_display_name text,
  p_avatar_url text default null,
  p_update_avatar boolean default false
) returns jsonb
language plpgsql security definer set search_path = pg_catalog
as $$
declare
  v_uid text := todo_sync.require_user();
  clean_name text := todo_sync.trim_text(coalesce(p_display_name, ''));
  clean_avatar text := nullif(todo_sync.trim_text(coalesce(p_avatar_url, '')), '');
  update_avatar boolean := coalesce(p_update_avatar, false);
  prev_name text;
  prev_avatar text;
  next_avatar text;
  affected_list_ids uuid[];
  affected_uids jsonb := '[]'::jsonb;
begin
  if char_length(clean_name) not between 1 and 80 then
    raise invalid_parameter_value using message = 'Invalid display name';
  end if;
  if clean_avatar is not null and char_length(clean_avatar) > 512 then
    raise invalid_parameter_value using message = 'Invalid avatar URL';
  end if;

  perform pg_advisory_xact_lock(hashtext('shared_user:' || v_uid));

  select p.display_name, p.avatar_url
  into prev_name, prev_avatar
  from todo_sync.shared_user_profiles p
  where p.uid = v_uid;

  next_avatar := case when update_avatar then clean_avatar else prev_avatar end;

  insert into todo_sync.shared_user_profiles (uid, display_name, avatar_url, updated_at)
  values (v_uid, clean_name, case when update_avatar then clean_avatar else null end, now())
  on conflict (uid) do update
    set display_name = excluded.display_name,
        avatar_url = case
          when update_avatar then excluded.avatar_url
          else todo_sync.shared_user_profiles.avatar_url
        end,
        updated_at = now();

  if prev_name is distinct from clean_name or (update_avatar and prev_avatar is distinct from clean_avatar) then
    select coalesce(array_agg(locked.id), array[]::uuid[])
    into affected_list_ids
    from (
      select l.id
      from todo_sync.shared_lists l
      where l.deleted_at is null
        and (
          exists (
            select 1 from todo_sync.shared_list_members m
            where m.list_id = l.id and m.uid = v_uid and m.removed_at is null
          )
          or exists (
            select 1 from todo_sync.shared_tasks t
            where t.list_id = l.id and t.deleted_at is null
              and (
                t.created_by_uid = v_uid
                or t.updated_by_uid = v_uid
                or t.completed_by_uid = v_uid
                or t.value->>'assigneeUid' = v_uid
              )
          )
        )
      order by l.id
      for update of l
    ) locked;

    if coalesce(array_length(affected_list_ids, 1), 0) > 0 then
      update todo_sync.shared_lists
      set list_revision = list_revision + 1,
          updated_at = now()
      where id = any(affected_list_ids);

      select coalesce(jsonb_agg(distinct m.uid), '[]'::jsonb)
      into affected_uids
      from todo_sync.shared_list_members m
      where m.list_id = any(affected_list_ids) and m.removed_at is null;
    end if;
  end if;

  return jsonb_build_object(
    'displayName', clean_name,
    'avatarUrl', next_avatar,
    'affectedUids', affected_uids
  );
end;
$$;

drop function if exists todo_sync.shared_list_create(uuid, text, text, uuid, integer, integer);

create or replace function todo_sync.shared_list_create(
  p_list_id uuid,
  p_title text,
  p_owner_display_name text,
  p_membership_instance_id uuid,
  p_max_owned integer,
  p_max_joined integer,
  p_owner_avatar_url text default null
) returns jsonb
language plpgsql security definer set search_path = pg_catalog
as $$
declare
  v_uid text := todo_sync.require_user();
  clean_title text := todo_sync.trim_text(coalesce(p_title, ''));
  clean_name text := todo_sync.trim_text(coalesce(p_owner_display_name, ''));
  clean_avatar text := nullif(todo_sync.trim_text(coalesce(p_owner_avatar_url, '')), '');
  existing_list todo_sync.shared_lists;
  owned_count integer;
  joined_count integer;
begin
  if p_list_id is null or p_membership_instance_id is null
    or char_length(clean_title) not between 1 and 200
    or char_length(clean_name) not between 1 and 80
    or (clean_avatar is not null and char_length(clean_avatar) > 512) then
    raise invalid_parameter_value using message = 'Invalid shared list parameters';
  end if;

  perform pg_advisory_xact_lock(hashtext('shared_user:' || v_uid));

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

  select * into existing_list
  from todo_sync.shared_lists l
  where l.id = p_list_id
  for update;

  if found then
    if existing_list.owner_uid = v_uid and existing_list.deleted_at is null then
      return jsonb_build_object(
        'status', 'existing',
        'list', todo_sync._shared_list_summary(p_list_id, v_uid)
      );
    end if;
    return jsonb_build_object('status', 'conflict', 'error', 'list_id_conflict');
  end if;

  select count(*)::integer into owned_count
  from todo_sync.shared_lists l
  where l.owner_uid = v_uid and l.deleted_at is null;
  if owned_count >= p_max_owned then
    return jsonb_build_object('status', 'limit_reached', 'error', 'owned_list_limit_reached');
  end if;

  select count(*)::integer into joined_count
  from todo_sync.shared_list_members m
  join todo_sync.shared_lists l on l.id = m.list_id
  where m.uid = v_uid and m.removed_at is null and l.deleted_at is null;
  if joined_count >= p_max_joined then
    return jsonb_build_object('status', 'limit_reached', 'error', 'joined_list_limit_reached');
  end if;

  insert into todo_sync.shared_lists (id, owner_uid, title, list_revision, created_at, updated_at)
  values (p_list_id, v_uid, clean_title, 1, now(), now())
  on conflict (id) do nothing;

  if not found then
    return jsonb_build_object('status', 'conflict', 'error', 'list_id_conflict');
  end if;

  insert into todo_sync.shared_list_members (list_id, uid, membership_instance_id, role, joined_at, updated_at)
  values (p_list_id, v_uid, p_membership_instance_id, 'owner', now(), now());

  return jsonb_build_object(
    'status', 'created',
    'list', todo_sync._shared_list_summary(p_list_id, v_uid)
  );
end;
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
        'membershipInstanceId', member_row.membership_instance_id::text,
        'listRevision', list_row.list_revision::text,
        'allowCollaboratorDelete', list_row.allow_collaborator_delete,
        'updatedAt', list_row.updated_at
      ),
      'members', coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'uid', sub.uid,
            'displayName', coalesce(p.display_name, '协作者'),
            'avatarUrl', p.avatar_url,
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
            m2.role,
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
        select jsonb_agg(todo_sync._shared_render_task(t) order by t.updated_at desc, t.id)
        from todo_sync.shared_tasks t
        where t.list_id = p_list_id and t.deleted_at is null
      ), '[]'::jsonb)
    )
  );
end;
$$;

create or replace function todo_sync.shared_invite_preview(p_token_hash text, p_max_members integer) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog
as $$
declare
  v_uid text := todo_sync.require_user();
  invite_row todo_sync.shared_list_invites;
  list_row todo_sync.shared_lists;
  is_member boolean;
  member_cnt integer;
  owner_name text;
  owner_avatar_url text;
begin
  if p_token_hash is null then
    raise invalid_parameter_value using message = 'Invalid token hash';
  end if;

  select * into invite_row from todo_sync.shared_list_invites i where i.token_hash = p_token_hash;
  if not found then
    return jsonb_build_object('status', 'error', 'error', 'invite_invalid');
  end if;

  select * into list_row from todo_sync.shared_lists l where l.id = invite_row.list_id;
  if not found or list_row.deleted_at is not null then
    return jsonb_build_object('status', 'error', 'error', 'invite_invalid');
  end if;

  if invite_row.revoked_at is not null then
    return jsonb_build_object('status', 'error', 'error', 'invite_revoked');
  end if;
  if invite_row.expires_at <= now() then
    return jsonb_build_object('status', 'error', 'error', 'invite_expired');
  end if;

  select exists(
    select 1 from todo_sync.shared_list_members m
    where m.list_id = list_row.id and m.uid = v_uid and m.removed_at is null
  ) into is_member;

  if not is_member and invite_row.use_count >= invite_row.max_uses then
    return jsonb_build_object('status', 'error', 'error', 'invite_exhausted');
  end if;

  select count(*)::integer into member_cnt
  from todo_sync.shared_list_members m
  where m.list_id = list_row.id and m.removed_at is null;

  select coalesce(p.display_name, '清单发起人'), p.avatar_url
  into owner_name, owner_avatar_url
  from todo_sync.shared_user_profiles p
  where p.uid = list_row.owner_uid;

  return jsonb_build_object(
    'status', 'ok',
    'preview', jsonb_build_object(
      'listId', list_row.id::text,
      'listTitle', list_row.title,
      'ownerDisplayName', coalesce(owner_name, '清单发起人'),
      'ownerAvatarUrl', owner_avatar_url,
      'memberCount', member_cnt,
      'maxMembers', p_max_members,
      'alreadyMember', is_member,
      'expiresAt', invite_row.expires_at
    )
  );
end;
$$;

drop function if exists todo_sync.shared_invite_join(text, text, uuid, integer, integer);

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
        role = 'editor',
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

revoke all on function
  todo_sync._shared_list_summary(uuid, text)
from public, todo_sync_api;

revoke all on function
  todo_sync.shared_profile_upsert(text, text, boolean),
  todo_sync.shared_list_create(uuid, text, text, uuid, integer, integer, text),
  todo_sync.shared_list_snapshot(uuid, text),
  todo_sync.shared_invite_preview(text, integer),
  todo_sync.shared_invite_join(text, text, uuid, integer, integer, text)
from public;

grant execute on function
  todo_sync.shared_profile_upsert(text, text, boolean),
  todo_sync.shared_list_create(uuid, text, text, uuid, integer, integer, text),
  todo_sync.shared_list_snapshot(uuid, text),
  todo_sync.shared_invite_preview(text, integer),
  todo_sync.shared_invite_join(text, text, uuid, integer, integer, text)
to todo_sync_api;

commit;
