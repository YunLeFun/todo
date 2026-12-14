begin;

alter table todo_sync.shared_lists
  add column if not exists group_tags jsonb not null default '[]'::jsonb;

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
        select jsonb_agg(todo_sync._shared_render_task(t) order by t.updated_at desc, t.id asc)
        from todo_sync.shared_tasks t
        where t.list_id = p_list_id and t.deleted_at is null
      ), '[]'::jsonb)
    )
  );
end;
$$;

drop function if exists todo_sync.shared_list_update(uuid, text, boolean);

create or replace function todo_sync.shared_list_update(
  p_list_id uuid,
  p_title text default null,
  p_allow_collaborator_delete boolean default null,
  p_group_tags jsonb default null,
  p_update_group_tags boolean default false
) returns jsonb
language plpgsql security definer set search_path = pg_catalog
as $$
declare
  v_uid text := todo_sync.require_user();
  clean_title text;
  update_group_tags boolean := coalesce(p_update_group_tags, false);
  needs_owner boolean;
  list_row todo_sync.shared_lists;
  member_row todo_sync.shared_list_members;
begin
  if p_list_id is null or (p_title is null and p_allow_collaborator_delete is null and not update_group_tags) then
    raise invalid_parameter_value using message = 'Invalid shared list update parameters';
  end if;

  if p_title is not null then
    clean_title := todo_sync.trim_text(p_title);
    if char_length(clean_title) not between 1 and 200 then
      raise invalid_parameter_value using message = 'Invalid shared list title';
    end if;
  end if;

  if update_group_tags then
    if p_group_tags is null or jsonb_typeof(p_group_tags) <> 'array' or jsonb_array_length(p_group_tags) > 50 then
      raise invalid_parameter_value using message = 'Invalid shared list groupTags';
    end if;
  end if;

  needs_owner := (p_title is not null or p_allow_collaborator_delete is not null);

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
  if needs_owner and member_row.role <> 'owner' then
    return jsonb_build_object('status', 'forbidden', 'error', 'owner_required');
  end if;

  update todo_sync.shared_lists
  set title = coalesce(clean_title, title),
      allow_collaborator_delete = coalesce(p_allow_collaborator_delete, allow_collaborator_delete),
      group_tags = case when update_group_tags then p_group_tags else group_tags end,
      list_revision = list_revision + 1,
      updated_at = now()
  where id = p_list_id;

  return jsonb_build_object(
    'status', 'ok',
    'list', todo_sync._shared_list_summary(p_list_id, v_uid),
    'notifyUids', todo_sync._shared_active_member_uids(p_list_id)
  );
end;
$$;

create or replace function todo_sync._shared_rewrite_tags(
  p_tags jsonb,
  p_from_lower text,
  p_to text
) returns jsonb
language sql immutable security definer set search_path = pg_catalog
as $$
  select coalesce(
    (
      select jsonb_agg(sub.val order by sub.first_ord)
      from (
        select distinct on (lower(mapped.val))
          mapped.val,
          mapped.ord as first_ord
        from (
          select
            case when lower(e.elem) = p_from_lower then p_to else e.elem end as val,
            e.ord
          from jsonb_array_elements_text(p_tags) with ordinality as e(elem, ord)
        ) mapped
        order by lower(mapped.val), mapped.ord
      ) sub
    ),
    '[]'::jsonb
  );
$$;

create or replace function todo_sync.shared_list_rename_tag(
  p_list_id uuid,
  p_from_tag text,
  p_to_tag text
) returns jsonb
language plpgsql security definer set search_path = pg_catalog
as $$
declare
  v_uid text := todo_sync.require_user();
  clean_from text := todo_sync.trim_text(coalesce(p_from_tag, ''));
  clean_to text := todo_sync.trim_text(coalesce(p_to_tag, ''));
  from_lower text;
  list_row todo_sync.shared_lists;
  member_row todo_sync.shared_list_members;
  next_group_tags jsonb;
  group_tags_changed boolean := false;
  updated_task_count integer := 0;
  next_revision bigint;
begin
  if p_list_id is null
    or char_length(clean_from) not between 1 and 64
    or char_length(clean_to) not between 1 and 32
    or clean_from = clean_to then
    raise invalid_parameter_value using message = 'Invalid tag rename parameters';
  end if;

  from_lower := lower(clean_from);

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

  if exists (
    select 1
    from todo_sync.shared_tasks t
    where t.list_id = p_list_id
      and t.deleted_at is null
      and t.value ? 'tags'
      and jsonb_typeof(t.value->'tags') = 'array'
      and exists (
        select 1 from jsonb_array_elements_text(t.value->'tags') e(elem)
        where lower(e.elem) = from_lower
      )
      and octet_length(
        jsonb_set(
          t.value,
          '{tags}',
          todo_sync._shared_rewrite_tags(t.value->'tags', from_lower, clean_to),
          true
        )::text
      ) > 32768
  ) then
    return jsonb_build_object('status', 'error', 'error', 'payload_too_large');
  end if;

  next_group_tags := coalesce(list_row.group_tags, '[]'::jsonb);
  if jsonb_typeof(next_group_tags) = 'array'
    and exists (
      select 1 from jsonb_array_elements_text(next_group_tags) e(elem)
      where lower(e.elem) = from_lower
    ) then
    next_group_tags := todo_sync._shared_rewrite_tags(next_group_tags, from_lower, clean_to);
    group_tags_changed := (coalesce(list_row.group_tags, '[]'::jsonb) is distinct from next_group_tags);
  end if;

  update todo_sync.shared_tasks t
  set value = jsonb_set(
        t.value,
        '{tags}',
        todo_sync._shared_rewrite_tags(t.value->'tags', from_lower, clean_to),
        true
      ),
      version = t.version + 1,
      updated_by_uid = v_uid,
      updated_at = now()
  where t.list_id = p_list_id
    and t.deleted_at is null
    and t.value ? 'tags'
    and jsonb_typeof(t.value->'tags') = 'array'
    and exists (
      select 1 from jsonb_array_elements_text(t.value->'tags') e(elem)
      where lower(e.elem) = from_lower
    )
    and (t.value->'tags') is distinct from todo_sync._shared_rewrite_tags(t.value->'tags', from_lower, clean_to);

  get diagnostics updated_task_count = row_count;

  if group_tags_changed or updated_task_count > 0 then
    update todo_sync.shared_lists
    set group_tags = next_group_tags,
        list_revision = list_revision + 1,
        updated_at = now()
    where id = p_list_id
    returning list_revision into next_revision;

    return jsonb_build_object(
      'status', 'ok',
      'list', todo_sync._shared_list_summary(p_list_id, v_uid),
      'updatedTaskCount', updated_task_count,
      'listRevision', next_revision::text,
      'notifyUids', todo_sync._shared_active_member_uids(p_list_id)
    );
  end if;

  return jsonb_build_object(
    'status', 'ok',
    'list', todo_sync._shared_list_summary(p_list_id, v_uid),
    'updatedTaskCount', 0,
    'listRevision', list_row.list_revision::text,
    'notifyUids', '[]'::jsonb
  );
end;
$$;

revoke all on function
  todo_sync._shared_list_summary(uuid, text),
  todo_sync._shared_rewrite_tags(jsonb, text, text)
from public, todo_sync_api;

revoke all on function
  todo_sync.shared_list_snapshot(uuid, text),
  todo_sync.shared_list_update(uuid, text, boolean, jsonb, boolean),
  todo_sync.shared_list_rename_tag(uuid, text, text)
from public;

grant execute on function
  todo_sync.shared_list_snapshot(uuid, text),
  todo_sync.shared_list_update(uuid, text, boolean, jsonb, boolean),
  todo_sync.shared_list_rename_tag(uuid, text, text)
to todo_sync_api;

commit;
