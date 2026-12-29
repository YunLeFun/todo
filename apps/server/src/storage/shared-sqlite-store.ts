import type { DatabaseSync } from 'node:sqlite'
import type {
  SharedListSnapshot,
  SharedListStore,
  SharedListSummary,
  SharedMemberPreview,
  SharedTaskRecord,
} from '../shared/types.js'
import type {
  ExtraSharedProfileRow,
  RawSharedInviteRow,
  RawSharedListInventoryRow,
  RawSharedListRow,
  RawSharedMemberRow,
  RawSharedMutationRow,
  RawSharedTaskRow,
} from './shared-sql-common.js'
import { SharedStorageNotReadyError } from '../shared/types.js'
import { MAX_SHARED_TASK_VALUE_BYTES, rewriteTagArray } from '../shared/validation.js'
import { StoreBadRequestError } from '../todo/store.js'
import { measurePgJsonbTextBytes } from '../todo/validation.js'
import {
  buildSnapshotMembers,
  isSharedStorageMissingError,
  mapPreviewMembers,
  mapSharedInviteRow,
  mapSharedListInventoryRow,
  mapSharedTaskRow,
  matchesKnownRevision,
  parseGroupTagsJson,
  resolveEffectiveSharedTaskValue,
  subtractDaysIso,
} from './shared-sql-common.js'
import { NEXT_TASK_ACTIVITY_SQL } from './sql-common.js'

export function createNodeSqliteSharedStore(
  db: DatabaseSync,
  runImmediate: <T>(db: DatabaseSync, fn: () => T) => T,
  withSqliteGuard: <T>(fn: () => T) => T,
): SharedListStore {
  function guard<T>(fn: () => T): T {
    return withSqliteGuard(() => {
      try {
        return fn()
      }
      catch (error) {
        if (isSharedStorageMissingError(error))
          throw new SharedStorageNotReadyError()
        throw error
      }
    })
  }

  function immediate<T>(fn: () => T): T {
    return runImmediate(db, () => {
      try {
        return fn()
      }
      catch (error) {
        if (isSharedStorageMissingError(error))
          throw new SharedStorageNotReadyError()
        throw error
      }
    })
  }

  function readTx<T>(fn: () => T): T {
    return guard(() => {
      db.exec('BEGIN')
      try {
        const result = fn()
        db.exec('COMMIT')
        return result
      }
      catch (error) {
        try {
          db.exec('ROLLBACK')
        }
        catch {
          // Ignore rollback error if transaction already closed.
        }
        throw error
      }
    })
  }

  function readListSummary(listId: string, uid: string): SharedListSummary | null {
    const row = db.prepare(
      `SELECT
         l.id, l.owner_uid, l.title, CAST(l.list_revision AS TEXT) AS list_revision,
         l.allow_collaborator_delete, l.group_tags_json,
         l.created_at, l.updated_at, l.deleted_at,
         m.role, m.is_admin, m.membership_instance_id,
         (SELECT COUNT(*) FROM shared_tasks t WHERE t.list_id = l.id AND t.deleted_at IS NULL AND json_extract(t.value_json, '$.status') <> 'completed') AS active_task_count,
         (SELECT COUNT(*) FROM shared_tasks t WHERE t.list_id = l.id AND t.deleted_at IS NULL AND json_extract(t.value_json, '$.status') = 'completed') AS completed_task_count,
         (SELECT COUNT(*) FROM shared_list_members am WHERE am.list_id = l.id AND am.removed_at IS NULL) AS member_count
       FROM shared_lists l
       JOIN shared_list_members m
         ON m.list_id = l.id AND m.uid = ? AND m.removed_at IS NULL
       WHERE l.id = ? AND l.deleted_at IS NULL`,
    ).get(uid, listId) as RawSharedListInventoryRow | undefined
    if (!row)
      return null

    const previewRows = db.prepare(
      `SELECT m.list_id, m.uid, m.role, p.display_name, p.avatar_url
       FROM shared_list_members m
       LEFT JOIN shared_user_profiles p ON p.uid = m.uid
       WHERE m.list_id = ? AND m.removed_at IS NULL
       ORDER BY CASE WHEN m.role = 'owner' THEN 0 ELSE 1 END, m.joined_at ASC, m.uid ASC
       LIMIT 5`,
    ).all(listId) as Array<{ list_id: string, uid: string, role: string, display_name: string | null, avatar_url: string | null }>

    const preview: SharedMemberPreview[] = previewRows.map(r => ({
      uid: r.uid,
      displayName: r.display_name?.trim() || '协作者',
      avatarUrl: r.avatar_url?.trim() || null,
      role: r.role === 'owner'
        ? 'owner'
        : 'editor',
    }))
    return mapSharedListInventoryRow(row, preview)
  }

  function readActiveMemberUids(listId: string): string[] {
    const rows = db.prepare(
      `SELECT uid FROM shared_list_members
       WHERE list_id = ? AND removed_at IS NULL
       ORDER BY uid ASC`,
    ).all(listId) as Array<{ uid: string }>
    return rows.map(r => r.uid)
  }

  return {
    async upsertSharedProfile(uid, displayName, nowIso, avatar) {
      return immediate(() => {
        const cleanName = displayName.trim()
        const updateAvatar = Boolean(avatar?.update)
        const existing = db.prepare(
          `SELECT display_name, avatar_url FROM shared_user_profiles WHERE uid = ?`,
        ).get(uid) as { display_name: string, avatar_url: string | null } | undefined

        const nextAvatarUrl = updateAvatar
          ? (avatar?.url ?? null)
          : (existing?.avatar_url ?? null)

        db.prepare(
          `INSERT INTO shared_user_profiles (uid, display_name, avatar_url, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(uid) DO UPDATE SET
             display_name = excluded.display_name,
             avatar_url = CASE
               WHEN ? = 1 THEN excluded.avatar_url
               ELSE shared_user_profiles.avatar_url
             END,
             updated_at = excluded.updated_at`,
        ).run(uid, cleanName, nextAvatarUrl, nowIso, updateAvatar ? 1 : 0)

        const affectedUids = new Set<string>()
        const prevAvatarUrl = existing?.avatar_url ?? null
        if (!existing || existing.display_name !== cleanName || prevAvatarUrl !== nextAvatarUrl) {
          const listRows = db.prepare(
            `SELECT l.id
             FROM shared_lists l
             WHERE l.deleted_at IS NULL
               AND (
                 EXISTS (
                   SELECT 1 FROM shared_list_members m
                   WHERE m.list_id = l.id AND m.uid = ? AND m.removed_at IS NULL
                 )
                 OR EXISTS (
                   SELECT 1 FROM shared_tasks t
                   WHERE t.list_id = l.id AND t.deleted_at IS NULL
                     AND (
                       t.created_by_uid = ?
                       OR t.updated_by_uid = ?
                       OR t.completed_by_uid = ?
                       OR json_extract(t.value_json, '$.assigneeUid') = ?
                     )
                 )
               )`,
          ).all(uid, uid, uid, uid, uid) as Array<{ id: string }>

          for (const row of listRows) {
            db.prepare(
              `UPDATE shared_lists
               SET list_revision = list_revision + 1, updated_at = ?
               WHERE id = ?`,
            ).run(nowIso, row.id)
            for (const memberUid of readActiveMemberUids(row.id))
              affectedUids.add(memberUid)
          }
        }

        return {
          displayName: cleanName,
          avatarUrl: nextAvatarUrl,
          affectedUids: [...affectedUids],
        }
      })
    },

    async listSharedLists(uid) {
      return readTx(() => {
        const rows = db.prepare(
          `SELECT
             l.id, l.owner_uid, l.title, CAST(l.list_revision AS TEXT) AS list_revision,
             l.allow_collaborator_delete, l.group_tags_json,
             l.created_at, l.updated_at, l.deleted_at,
             m.role, m.is_admin, m.membership_instance_id,
             (SELECT COUNT(*) FROM shared_tasks t WHERE t.list_id = l.id AND t.deleted_at IS NULL AND json_extract(t.value_json, '$.status') <> 'completed') AS active_task_count,
             (SELECT COUNT(*) FROM shared_tasks t WHERE t.list_id = l.id AND t.deleted_at IS NULL AND json_extract(t.value_json, '$.status') = 'completed') AS completed_task_count,
             (SELECT COUNT(*) FROM shared_list_members am WHERE am.list_id = l.id AND am.removed_at IS NULL) AS member_count
           FROM shared_lists l
           JOIN shared_list_members m
             ON m.list_id = l.id AND m.uid = ? AND m.removed_at IS NULL
           WHERE l.deleted_at IS NULL
           ORDER BY l.updated_at DESC, l.id ASC`,
        ).all(uid) as unknown as RawSharedListInventoryRow[]

        if (rows.length === 0)
          return []

        const placeholders = rows.map(() => '?').join(', ')
        const previewRows = db.prepare(
          `SELECT m.list_id, m.uid, m.role, p.display_name, p.avatar_url
           FROM shared_list_members m
           LEFT JOIN shared_user_profiles p ON p.uid = m.uid
           WHERE m.list_id IN (${placeholders}) AND m.removed_at IS NULL
           ORDER BY CASE WHEN m.role = 'owner' THEN 0 ELSE 1 END, m.joined_at ASC, m.uid ASC`,
        ).all(...rows.map(r => r.id)) as Array<{ list_id: string, uid: string, role: string, display_name: string | null, avatar_url: string | null }>

        const previewsByList = mapPreviewMembers(previewRows)
        return rows.map(row => mapSharedListInventoryRow(row, previewsByList.get(row.id) ?? []))
      })
    },

    async createSharedList(input) {
      return immediate(() => {
        db.prepare(
          `INSERT INTO shared_user_profiles (uid, display_name, avatar_url, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(uid) DO UPDATE SET
             display_name = CASE
               WHEN TRIM(shared_user_profiles.display_name) = '' THEN excluded.display_name
               ELSE shared_user_profiles.display_name
             END,
             avatar_url = CASE
               WHEN COALESCE(TRIM(shared_user_profiles.avatar_url), '') = '' THEN excluded.avatar_url
               ELSE shared_user_profiles.avatar_url
             END,
             updated_at = excluded.updated_at`,
        ).run(input.ownerUid, input.ownerDisplayName.trim(), input.ownerAvatarUrl ?? null, input.nowIso)

        const existing = db.prepare(
          `SELECT id, owner_uid, title, CAST(list_revision AS TEXT) AS list_revision, created_at, updated_at, deleted_at
           FROM shared_lists WHERE id = ?`,
        ).get(input.id) as RawSharedListRow | undefined

        if (existing) {
          if (existing.owner_uid === input.ownerUid && existing.deleted_at === null) {
            const summary = readListSummary(input.id, input.ownerUid)
            if (summary)
              return { status: 'existing', list: summary }
          }
          return { status: 'conflict', error: 'list_id_conflict' }
        }

        const ownedCount = Number(
          (db.prepare(
            `SELECT COUNT(*) AS cnt FROM shared_lists WHERE owner_uid = ? AND deleted_at IS NULL`,
          ).get(input.ownerUid) as { cnt: number }).cnt,
        )
        if (ownedCount >= input.limits.maxOwnedLists)
          return { status: 'limit_reached', error: 'owned_list_limit_reached' }

        const joinedCount = Number(
          (db.prepare(
            `SELECT COUNT(*) AS cnt
             FROM shared_list_members m
             JOIN shared_lists l ON l.id = m.list_id
             WHERE m.uid = ? AND m.removed_at IS NULL AND l.deleted_at IS NULL`,
          ).get(input.ownerUid) as { cnt: number }).cnt,
        )
        if (joinedCount >= input.limits.maxJoinedLists)
          return { status: 'limit_reached', error: 'joined_list_limit_reached' }

        db.prepare(
          `INSERT INTO shared_lists (id, owner_uid, title, list_revision, created_at, updated_at)
           VALUES (?, ?, ?, 1, ?, ?)`,
        ).run(input.id, input.ownerUid, input.title, input.nowIso, input.nowIso)

        db.prepare(
          `INSERT INTO shared_list_members (list_id, uid, membership_instance_id, role, joined_at, updated_at)
           VALUES (?, ?, ?, 'owner', ?, ?)`,
        ).run(input.id, input.ownerUid, input.membershipInstanceId, input.nowIso, input.nowIso)

        const created = readListSummary(input.id, input.ownerUid)!
        return { status: 'created', list: created }
      })
    },

    async updateSharedList(uid, listId, patch, nowIso) {
      return immediate(() => {
        const listRow = db.prepare(
          `SELECT id, owner_uid, title, CAST(list_revision AS TEXT) AS list_revision, allow_collaborator_delete, group_tags_json, created_at, updated_at, deleted_at
           FROM shared_lists WHERE id = ?`,
        ).get(listId) as RawSharedListRow | undefined
        if (!listRow || listRow.deleted_at !== null)
          return { status: 'forbidden', error: 'not_a_member' }

        const member = db.prepare(
          `SELECT * FROM shared_list_members WHERE list_id = ? AND uid = ? AND removed_at IS NULL`,
        ).get(listId, uid) as RawSharedMemberRow | undefined
        if (!member)
          return { status: 'forbidden', error: 'not_a_member' }

        const needsOwner = patch.title !== undefined || patch.allowCollaboratorDelete !== undefined
        if (needsOwner && member.role !== 'owner')
          return { status: 'forbidden', error: 'owner_required' }

        const nextTitle = patch.title ?? listRow.title
        const nextAllow = patch.allowCollaboratorDelete !== undefined
          ? (patch.allowCollaboratorDelete ? 1 : 0)
          : Number(Boolean(listRow.allow_collaborator_delete))
        const nextGroupTagsJson = patch.groupTags !== undefined
          ? JSON.stringify(patch.groupTags)
          : (listRow.group_tags_json ?? '[]')

        db.prepare(
          `UPDATE shared_lists
           SET title = ?, allow_collaborator_delete = ?, group_tags_json = ?, list_revision = list_revision + 1, updated_at = ?
           WHERE id = ?`,
        ).run(nextTitle, nextAllow, nextGroupTagsJson, nowIso, listId)

        return {
          status: 'ok',
          list: readListSummary(listId, uid)!,
          notifyUids: readActiveMemberUids(listId),
        }
      })
    },

    async renameSharedListTag(uid, listId, input, nowIso) {
      return immediate(() => {
        const listRow = db.prepare(
          `SELECT id, owner_uid, title, CAST(list_revision AS TEXT) AS list_revision, allow_collaborator_delete, group_tags_json, created_at, updated_at, deleted_at
           FROM shared_lists WHERE id = ?`,
        ).get(listId) as RawSharedListRow | undefined
        if (!listRow || listRow.deleted_at !== null)
          return { status: 'forbidden', error: 'not_a_member' }

        const member = db.prepare(
          `SELECT * FROM shared_list_members WHERE list_id = ? AND uid = ? AND removed_at IS NULL`,
        ).get(listId, uid) as RawSharedMemberRow | undefined
        if (!member)
          return { status: 'forbidden', error: 'not_a_member' }

        const currentGroupTags = parseGroupTagsJson(listRow.group_tags_json)
        const groupRewrite = rewriteTagArray(currentGroupTags, input.fromTag, input.toTag)

        const taskRows = db.prepare(
          `SELECT list_id, id, version, value_json, created_by_uid, updated_by_uid, completed_by_uid, completed_at, created_at, updated_at, deleted_at
           FROM shared_tasks WHERE list_id = ? AND deleted_at IS NULL`,
        ).all(listId) as unknown as RawSharedTaskRow[]

        const pendingTaskUpdates: Array<{ id: string, valueJson: string }> = []
        const textEncoder = new TextEncoder()
        for (const row of taskRows) {
          if (!row.value_json)
            continue
          const parsed = JSON.parse(row.value_json) as Record<string, unknown>
          const rawTags = Array.isArray(parsed.tags)
            ? parsed.tags.filter((item): item is string => typeof item === 'string')
            : []
          if (rawTags.length === 0)
            continue
          const rewritten = rewriteTagArray(rawTags, input.fromTag, input.toTag)
          if (!rewritten.changed)
            continue

          const nextValue = { ...parsed, tags: rewritten.next }
          const serialized = JSON.stringify(nextValue)
          if (
            textEncoder.encode(serialized).byteLength > MAX_SHARED_TASK_VALUE_BYTES
            || measurePgJsonbTextBytes(nextValue) > MAX_SHARED_TASK_VALUE_BYTES
          ) {
            return { status: 'error', error: 'payload_too_large' }
          }
          pendingTaskUpdates.push({ id: row.id, valueJson: serialized })
        }

        if (!groupRewrite.changed && pendingTaskUpdates.length === 0) {
          return {
            status: 'ok',
            list: readListSummary(listId, uid)!,
            updatedTaskCount: 0,
            listRevision: String(listRow.list_revision),
            notifyUids: [],
          }
        }

        const updateTaskStmt = db.prepare(
          `UPDATE shared_tasks
           SET value_json = ?, version = version + 1, updated_by_uid = ?, last_activity_at = COALESCE(last_activity_at, updated_at), updated_at = ?
           WHERE list_id = ? AND id = ? AND deleted_at IS NULL`,
        )
        for (const update of pendingTaskUpdates)
          updateTaskStmt.run(update.valueJson, uid, nowIso, listId, update.id)

        db.prepare(
          `UPDATE shared_lists
           SET group_tags_json = ?, list_revision = list_revision + 1, updated_at = ?
           WHERE id = ?`,
        ).run(JSON.stringify(groupRewrite.next), nowIso, listId)

        const updatedList = readListSummary(listId, uid)!
        return {
          status: 'ok',
          list: updatedList,
          updatedTaskCount: pendingTaskUpdates.length,
          listRevision: updatedList.listRevision,
          notifyUids: readActiveMemberUids(listId),
        }
      })
    },

    async deleteSharedList(uid, listId, nowIso) {
      return immediate(() => {
        const listRow = db.prepare(
          `SELECT id, deleted_at FROM shared_lists WHERE id = ?`,
        ).get(listId) as { id: string, deleted_at: string | null } | undefined
        if (!listRow || listRow.deleted_at !== null)
          return { status: 'forbidden', error: 'not_a_member' }

        const member = db.prepare(
          `SELECT * FROM shared_list_members WHERE list_id = ? AND uid = ? AND removed_at IS NULL`,
        ).get(listId, uid) as RawSharedMemberRow | undefined
        if (!member)
          return { status: 'forbidden', error: 'not_a_member' }
        if (member.role !== 'owner')
          return { status: 'forbidden', error: 'owner_required' }

        const notifyUids = readActiveMemberUids(listId)
        db.prepare(`DELETE FROM shared_tasks WHERE list_id = ?`).run(listId)
        db.prepare(`DELETE FROM shared_mutations WHERE list_id = ?`).run(listId)
        db.prepare(`DELETE FROM shared_list_invites WHERE list_id = ?`).run(listId)
        db.prepare(
          `UPDATE shared_lists SET deleted_at = ?, list_revision = list_revision + 1, updated_at = ? WHERE id = ?`,
        ).run(nowIso, nowIso, listId)

        return { status: 'ok', notifyUids }
      })
    },

    async getSharedListSnapshot(uid, listId, knownRevision) {
      return readTx(() => {
        const listRow = db.prepare(
          `SELECT id, owner_uid, title, CAST(list_revision AS TEXT) AS list_revision, allow_collaborator_delete, group_tags_json, created_at, updated_at, deleted_at
           FROM shared_lists WHERE id = ?`,
        ).get(listId) as RawSharedListRow | undefined
        if (!listRow || listRow.deleted_at !== null)
          return { status: 'forbidden', error: 'not_a_member' }

        const member = db.prepare(
          `SELECT * FROM shared_list_members WHERE list_id = ? AND uid = ? AND removed_at IS NULL`,
        ).get(listId, uid) as RawSharedMemberRow | undefined
        if (!member)
          return { status: 'forbidden', error: 'not_a_member' }

        const revisionStr = String(listRow.list_revision)
        if (matchesKnownRevision(revisionStr, knownRevision))
          return { status: 'not_modified', listRevision: revisionStr }

        const taskRows = db.prepare(
          `SELECT * FROM shared_tasks
           WHERE list_id = ? AND deleted_at IS NULL
           ORDER BY updated_at DESC, id ASC`,
        ).all(listId) as unknown as RawSharedTaskRow[]

        const memberRows = db.prepare(
          `SELECT m.list_id, m.uid, m.membership_instance_id, m.role, m.is_admin, m.joined_at, m.removed_at, m.updated_at, p.display_name, p.avatar_url
           FROM shared_list_members m
           LEFT JOIN shared_user_profiles p ON p.uid = m.uid
           WHERE m.list_id = ?`,
        ).all(listId) as unknown as RawSharedMemberRow[]

        const memberMap = new Map<string, RawSharedMemberRow>()
        for (const m of memberRows)
          memberMap.set(m.uid, m)

        const neededUids = new Set<string>()
        for (const m of memberRows) {
          if (m.removed_at === null)
            neededUids.add(m.uid)
        }
        const tasks = taskRows.map(mapSharedTaskRow)
        for (const t of tasks) {
          neededUids.add(t.createdByUid)
          neededUids.add(t.updatedByUid)
          if (t.completedByUid)
            neededUids.add(t.completedByUid)
          if (t.value?.assigneeUid)
            neededUids.add(t.value.assigneeUid)
        }

        const missingProfileUids = [...neededUids].filter(u => !memberMap.has(u))
        const extraProfiles = new Map<string, ExtraSharedProfileRow>()
        if (missingProfileUids.length > 0) {
          const placeholders = missingProfileUids.map(() => '?').join(', ')
          const profileRows = db.prepare(
            `SELECT uid, display_name, avatar_url FROM shared_user_profiles WHERE uid IN (${placeholders})`,
          ).all(...missingProfileUids) as Array<{ uid: string, display_name: string, avatar_url: string | null }>
          for (const p of profileRows) {
            extraProfiles.set(p.uid, {
              displayName: p.display_name,
              avatarUrl: p.avatar_url ?? null,
            })
          }
        }

        const members = buildSnapshotMembers(neededUids, memberMap, extraProfiles)

        const snapshot: SharedListSnapshot = {
          list: {
            id: listRow.id,
            title: listRow.title,
            ownerUid: listRow.owner_uid,
            role: member.role === 'owner'
              ? 'owner'
              : 'editor',
            isAdmin: Boolean(member.is_admin),
            membershipInstanceId: member.membership_instance_id,
            listRevision: revisionStr,
            allowCollaboratorDelete: Boolean(listRow.allow_collaborator_delete),
            groupTags: parseGroupTagsJson(listRow.group_tags_json),
            updatedAt: listRow.updated_at,
          },
          members,
          tasks,
        }
        return { status: 'ok', snapshot }
      })
    },

    async applySharedTaskMutation(input) {
      return immediate(() => {
        const listRow = db.prepare(
          `SELECT id, owner_uid, title, CAST(list_revision AS TEXT) AS list_revision, allow_collaborator_delete, created_at, updated_at, deleted_at
           FROM shared_lists WHERE id = ?`,
        ).get(input.listId) as RawSharedListRow | undefined
        if (!listRow || listRow.deleted_at !== null)
          return { status: 'forbidden', error: 'not_a_member' }

        const member = db.prepare(
          `SELECT * FROM shared_list_members WHERE list_id = ? AND uid = ? AND removed_at IS NULL`,
        ).get(input.listId, input.actorUid) as RawSharedMemberRow | undefined
        if (!member)
          return { status: 'forbidden', error: 'not_a_member' }

        const revisionStr = String(listRow.list_revision)
        if (member.membership_instance_id !== input.membershipInstanceId) {
          return {
            status: 'conflict',
            error: 'membership_changed',
            listRevision: revisionStr,
          }
        }

        const priorMut = db.prepare(
          `SELECT * FROM shared_mutations
           WHERE list_id = ? AND actor_uid = ? AND membership_instance_id = ? AND mutation_id = ?`,
        ).get(input.listId, input.actorUid, input.membershipInstanceId, input.mutationId) as RawSharedMutationRow | undefined
        if (priorMut) {
          if (priorMut.request_hash !== input.requestHash)
            return { status: 'conflict', error: 'mutation_reused' }
          const parsed = JSON.parse(priorMut.response_json) as { task: SharedTaskRecord, listRevision?: string }
          return {
            status: 'ok',
            task: parsed.task,
            listRevision: parsed.listRevision ?? revisionStr,
            notifyUids: [],
          }
        }

        const taskRow = db.prepare(
          `SELECT * FROM shared_tasks WHERE list_id = ? AND id = ?`,
        ).get(input.listId, input.taskId) as RawSharedTaskRow | undefined

        if (
          (!taskRow && input.expectedVersion !== 0)
          || (taskRow && (taskRow.deleted_at !== null || Number(taskRow.version) !== input.expectedVersion))
        ) {
          return {
            status: 'conflict',
            error: 'version_conflict',
            task: taskRow
              ? mapSharedTaskRow(taskRow)
              : null,
            listRevision: revisionStr,
          }
        }

        if (input.value === null) {
          if (
            member.role !== 'owner' && !member.is_admin
            && !listRow.allow_collaborator_delete
            && taskRow!.created_by_uid !== input.actorUid
          ) {
            return { status: 'forbidden', error: 'forbidden_delete' }
          }

          db.prepare(
            `UPDATE shared_lists SET list_revision = list_revision + 1, updated_at = ? WHERE id = ?`,
          ).run(input.nowIso, input.listId)

          db.prepare(
            `UPDATE shared_tasks
             SET version = version + 1,
                 value_json = NULL,
                 updated_by_uid = ?,
                 completed_by_uid = NULL,
                 completed_at = NULL,
                 updated_at = ?,
                 deleted_at = ?
             WHERE list_id = ? AND id = ?`,
          ).run(input.actorUid, input.nowIso, input.nowIso, input.listId, input.taskId)
        }
        else {
          const nextAssignee = input.value.assigneeUid?.trim() || null
          const prevValue = taskRow?.value_json
            ? (JSON.parse(taskRow.value_json) as { assigneeUid?: string | null, status?: string, tags?: unknown })
            : null
          const prevAssignee = prevValue?.assigneeUid?.trim() || null

          if (nextAssignee && nextAssignee !== prevAssignee) {
            const activeAssignee = db.prepare(
              `SELECT 1 FROM shared_list_members WHERE list_id = ? AND uid = ? AND removed_at IS NULL`,
            ).get(input.listId, nextAssignee)
            if (!activeAssignee) {
              return {
                status: 'conflict',
                error: 'invalid_assignee',
                listRevision: revisionStr,
              }
            }
          }

          if (!taskRow) {
            const liveCount = Number(
              (db.prepare(
                `SELECT COUNT(*) AS cnt FROM shared_tasks WHERE list_id = ? AND deleted_at IS NULL`,
              ).get(input.listId) as { cnt: number }).cnt,
            )
            if (liveCount >= input.limits.maxTasksPerList)
              return { status: 'conflict', error: 'list_task_limit_reached' }
          }

          let nextCompletedBy: string | null = null
          let nextCompletedAt: string | null = null
          if (input.value.status === 'completed') {
            if (prevValue?.status === 'completed' && taskRow?.completed_by_uid) {
              nextCompletedBy = taskRow.completed_by_uid
              nextCompletedAt = taskRow.completed_at ?? input.nowIso
            }
            else {
              nextCompletedBy = input.actorUid
              nextCompletedAt = input.nowIso
            }
          }

          db.prepare(
            `UPDATE shared_lists SET list_revision = list_revision + 1, updated_at = ? WHERE id = ?`,
          ).run(input.nowIso, input.listId)

          const effectiveValue = resolveEffectiveSharedTaskValue(
            input.value,
            taskRow ? prevValue?.tags : undefined,
          )
          const valueJson = JSON.stringify(effectiveValue)
          if (
            new TextEncoder().encode(valueJson).byteLength > MAX_SHARED_TASK_VALUE_BYTES
              || measurePgJsonbTextBytes(effectiveValue) > MAX_SHARED_TASK_VALUE_BYTES
          ) {
            throw new StoreBadRequestError('共享任务载荷超出 32 KiB 上限')
          }
          if (!taskRow) {
            db.prepare(
              `INSERT INTO shared_tasks (
                 list_id, id, version, value_json, created_by_uid, updated_by_uid,
                 completed_by_uid, completed_at, created_at, updated_at, deleted_at
               ) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, NULL)`,
            ).run(
              input.listId,
              input.taskId,
              valueJson,
              input.actorUid,
              input.actorUid,
              nextCompletedBy,
              nextCompletedAt,
              input.nowIso,
              input.nowIso,
            )
          }
          else {
            db.prepare(
              `UPDATE shared_tasks
               SET version = version + 1,
                   value_json = ?,
                   last_activity_at = ${NEXT_TASK_ACTIVITY_SQL},
                   updated_by_uid = ?,
                   completed_by_uid = ?,
                   completed_at = ?,
                   updated_at = ?
               WHERE list_id = ? AND id = ?`,
            ).run(
              valueJson,
              input.nowIso,
              valueJson,
              input.actorUid,
              nextCompletedBy,
              nextCompletedAt,
              input.nowIso,
              input.listId,
              input.taskId,
            )
          }
        }

        const updatedTaskRow = db.prepare(
          `SELECT * FROM shared_tasks WHERE list_id = ? AND id = ?`,
        ).get(input.listId, input.taskId) as unknown as RawSharedTaskRow
        const updatedListRow = db.prepare(
          `SELECT CAST(list_revision AS TEXT) AS list_revision FROM shared_lists WHERE id = ?`,
        ).get(input.listId) as { list_revision: string }

        const task = mapSharedTaskRow(updatedTaskRow)
        const nextRevision = String(updatedListRow.list_revision)
        const responseJson = JSON.stringify({ task, listRevision: nextRevision })

        db.prepare(
          `INSERT INTO shared_mutations (
             list_id, actor_uid, membership_instance_id, mutation_id, task_id, request_hash, response_json, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          input.listId,
          input.actorUid,
          input.membershipInstanceId,
          input.mutationId,
          input.taskId,
          input.requestHash,
          responseJson,
          input.nowIso,
        )

        db.prepare(
          `DELETE FROM shared_mutations
           WHERE list_id = ?
             AND (
               created_at < ?
               OR rowid IN (
                 SELECT rowid FROM shared_mutations
                 WHERE list_id = ?
                 ORDER BY created_at DESC, rowid DESC
                 LIMIT -1 OFFSET 2000
               )
             )`,
        ).run(input.listId, subtractDaysIso(input.nowIso, 7), input.listId)

        db.prepare(
          `DELETE FROM shared_tasks
           WHERE list_id = ?
             AND deleted_at IS NOT NULL
             AND (
               deleted_at < ?
               OR id IN (
                 SELECT id FROM shared_tasks
                 WHERE list_id = ? AND deleted_at IS NOT NULL
                 ORDER BY deleted_at DESC, id DESC
                 LIMIT -1 OFFSET 1000
               )
             )`,
        ).run(input.listId, subtractDaysIso(input.nowIso, 30), input.listId)

        return {
          status: 'ok',
          task,
          listRevision: nextRevision,
          notifyUids: readActiveMemberUids(input.listId),
        }
      })
    },

    async createSharedInvite(input) {
      return immediate(() => {
        const listRow = db.prepare(
          `SELECT id, deleted_at FROM shared_lists WHERE id = ?`,
        ).get(input.listId) as { id: string, deleted_at: string | null } | undefined
        if (!listRow || listRow.deleted_at !== null)
          return { status: 'forbidden', error: 'not_a_member' }

        const member = db.prepare(
          `SELECT * FROM shared_list_members WHERE list_id = ? AND uid = ? AND removed_at IS NULL`,
        ).get(input.listId, input.actorUid) as RawSharedMemberRow | undefined
        if (!member)
          return { status: 'forbidden', error: 'not_a_member' }
        if (member.role !== 'owner' && !member.is_admin)
          return { status: 'forbidden', error: 'owner_required' }

        const activeCount = Number(
          (db.prepare(
            `SELECT COUNT(*) AS cnt FROM shared_list_invites
             WHERE list_id = ? AND revoked_at IS NULL AND expires_at > ? AND use_count < max_uses`,
          ).get(input.listId, input.nowIso) as { cnt: number }).cnt,
        )
        if (activeCount >= input.limits.maxActiveInvitesPerList)
          return { status: 'limit_reached', error: 'invite_limit_reached' }

        const cutoff30d = subtractDaysIso(input.nowIso, 30)
        db.prepare(
          `DELETE FROM shared_list_invites
           WHERE list_id = ?
             AND (revoked_at IS NOT NULL OR expires_at <= ? OR use_count >= max_uses)
             AND (
               (revoked_at IS NOT NULL AND revoked_at < ?)
               OR (revoked_at IS NULL AND expires_at < ?)
               OR id IN (
                 SELECT id FROM shared_list_invites
                 WHERE list_id = ?
                   AND (revoked_at IS NOT NULL OR expires_at <= ? OR use_count >= max_uses)
                 ORDER BY created_at DESC, id DESC
                 LIMIT -1 OFFSET 100
               )
             )`,
        ).run(input.listId, input.nowIso, cutoff30d, cutoff30d, input.listId, input.nowIso)

        db.prepare(
          `INSERT INTO shared_list_invites (
             id, list_id, token_hash, created_by_uid, max_uses, use_count, expires_at, created_at
           ) VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
        ).run(
          input.inviteId,
          input.listId,
          input.tokenHash,
          input.actorUid,
          input.maxUses,
          input.expiresAt,
          input.nowIso,
        )

        const row = db.prepare(
          `SELECT * FROM shared_list_invites WHERE id = ?`,
        ).get(input.inviteId) as unknown as RawSharedInviteRow
        return {
          status: 'ok',
          invite: mapSharedInviteRow(row),
        }
      })
    },

    async listSharedInvites(uid, listId, nowIso) {
      return readTx(() => {
        const listRow = db.prepare(
          `SELECT id, deleted_at FROM shared_lists WHERE id = ?`,
        ).get(listId) as { id: string, deleted_at: string | null } | undefined
        if (!listRow || listRow.deleted_at !== null)
          return { status: 'forbidden', error: 'not_a_member' }

        const member = db.prepare(
          `SELECT * FROM shared_list_members WHERE list_id = ? AND uid = ? AND removed_at IS NULL`,
        ).get(listId, uid) as RawSharedMemberRow | undefined
        if (!member)
          return { status: 'forbidden', error: 'not_a_member' }
        if (member.role !== 'owner' && !member.is_admin)
          return { status: 'forbidden', error: 'owner_required' }

        const rows = db.prepare(
          `SELECT * FROM shared_list_invites
           WHERE list_id = ? AND revoked_at IS NULL AND expires_at > ? AND use_count < max_uses
           ORDER BY created_at DESC, id ASC`,
        ).all(listId, nowIso) as unknown as RawSharedInviteRow[]

        return {
          status: 'ok',
          invites: rows.map(mapSharedInviteRow),
        }
      })
    },

    async revokeSharedInvite(uid, listId, inviteId, nowIso) {
      return immediate(() => {
        const listRow = db.prepare(
          `SELECT id, deleted_at FROM shared_lists WHERE id = ?`,
        ).get(listId) as { id: string, deleted_at: string | null } | undefined
        if (!listRow || listRow.deleted_at !== null)
          return { status: 'forbidden', error: 'not_a_member' }

        const member = db.prepare(
          `SELECT * FROM shared_list_members WHERE list_id = ? AND uid = ? AND removed_at IS NULL`,
        ).get(listId, uid) as RawSharedMemberRow | undefined
        if (!member)
          return { status: 'forbidden', error: 'not_a_member' }
        if (member.role !== 'owner' && !member.is_admin)
          return { status: 'forbidden', error: 'owner_required' }

        const res = db.prepare(
          `UPDATE shared_list_invites
           SET revoked_at = COALESCE(revoked_at, ?)
           WHERE id = ? AND list_id = ?`,
        ).run(nowIso, inviteId, listId)
        if (Number(res.changes ?? 0) === 0)
          return { status: 'not_found' }
        return { status: 'ok' }
      })
    },

    async previewSharedInvite(uid, tokenHash, nowIso, maxMembersPerList) {
      return readTx(() => {
        const inviteRow = db.prepare(
          `SELECT * FROM shared_list_invites WHERE token_hash = ?`,
        ).get(tokenHash) as RawSharedInviteRow | undefined
        if (!inviteRow)
          return { status: 'error', error: 'invite_invalid' }

        const listRow = db.prepare(
          `SELECT id, owner_uid, title, deleted_at FROM shared_lists WHERE id = ?`,
        ).get(inviteRow.list_id) as RawSharedListRow | undefined
        if (!listRow || listRow.deleted_at !== null)
          return { status: 'error', error: 'invite_invalid' }

        if (inviteRow.revoked_at !== null)
          return { status: 'error', error: 'invite_revoked' }
        if (inviteRow.expires_at <= nowIso)
          return { status: 'error', error: 'invite_expired' }

        const existingMember = db.prepare(
          `SELECT 1 FROM shared_list_members WHERE list_id = ? AND uid = ? AND removed_at IS NULL`,
        ).get(listRow.id, uid)
        const alreadyMember = Boolean(existingMember)

        if (!alreadyMember && Number(inviteRow.use_count) >= Number(inviteRow.max_uses))
          return { status: 'error', error: 'invite_exhausted' }

        const memberCount = Number(
          (db.prepare(
            `SELECT COUNT(*) AS cnt FROM shared_list_members WHERE list_id = ? AND removed_at IS NULL`,
          ).get(listRow.id) as { cnt: number }).cnt,
        )
        const ownerProfile = db.prepare(
          `SELECT display_name, avatar_url FROM shared_user_profiles WHERE uid = ?`,
        ).get(listRow.owner_uid) as { display_name: string, avatar_url: string | null } | undefined

        return {
          status: 'ok',
          preview: {
            listId: listRow.id,
            listTitle: listRow.title,
            ownerDisplayName: ownerProfile?.display_name?.trim() || '清单发起人',
            ownerAvatarUrl: ownerProfile?.avatar_url?.trim() || null,
            memberCount,
            maxMembers: maxMembersPerList,
            alreadyMember,
            expiresAt: inviteRow.expires_at,
          },
        }
      })
    },

    async joinSharedInvite(input) {
      return immediate(() => {
        const inviteRow = db.prepare(
          `SELECT * FROM shared_list_invites WHERE token_hash = ?`,
        ).get(input.tokenHash) as RawSharedInviteRow | undefined
        if (!inviteRow)
          return { status: 'error', error: 'invite_invalid' }

        const listRow = db.prepare(
          `SELECT id, owner_uid, title, deleted_at FROM shared_lists WHERE id = ?`,
        ).get(inviteRow.list_id) as RawSharedListRow | undefined
        if (!listRow || listRow.deleted_at !== null)
          return { status: 'error', error: 'invite_invalid' }

        if (inviteRow.revoked_at !== null)
          return { status: 'error', error: 'invite_revoked' }
        if (inviteRow.expires_at <= input.nowIso)
          return { status: 'error', error: 'invite_expired' }

        db.prepare(
          `INSERT INTO shared_user_profiles (uid, display_name, avatar_url, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(uid) DO UPDATE SET
             display_name = CASE
               WHEN TRIM(shared_user_profiles.display_name) = '' THEN excluded.display_name
               ELSE shared_user_profiles.display_name
             END,
             avatar_url = CASE
               WHEN COALESCE(TRIM(shared_user_profiles.avatar_url), '') = '' THEN excluded.avatar_url
               ELSE shared_user_profiles.avatar_url
             END,
             updated_at = excluded.updated_at`,
        ).run(input.uid, input.displayName.trim(), input.avatarUrl ?? null, input.nowIso)

        const existingMember = db.prepare(
          `SELECT * FROM shared_list_members WHERE list_id = ? AND uid = ?`,
        ).get(listRow.id, input.uid) as RawSharedMemberRow | undefined
        if (existingMember && existingMember.removed_at === null) {
          return {
            status: 'already_member',
            list: readListSummary(listRow.id, input.uid)!,
            notifyUids: [],
          }
        }

        if (Number(inviteRow.use_count) >= Number(inviteRow.max_uses))
          return { status: 'error', error: 'invite_exhausted' }

        const memberCount = Number(
          (db.prepare(
            `SELECT COUNT(*) AS cnt FROM shared_list_members WHERE list_id = ? AND removed_at IS NULL`,
          ).get(listRow.id) as { cnt: number }).cnt,
        )
        if (memberCount >= input.limits.maxMembersPerList)
          return { status: 'error', error: 'list_member_limit_reached' }

        const joinedCount = Number(
          (db.prepare(
            `SELECT COUNT(*) AS cnt
             FROM shared_list_members m
             JOIN shared_lists l ON l.id = m.list_id
             WHERE m.uid = ? AND m.removed_at IS NULL AND l.deleted_at IS NULL`,
          ).get(input.uid) as { cnt: number }).cnt,
        )
        if (joinedCount >= input.limits.maxJoinedLists)
          return { status: 'error', error: 'joined_list_limit_reached' }

        db.prepare(
          `UPDATE shared_list_invites SET use_count = use_count + 1 WHERE id = ?`,
        ).run(inviteRow.id)

        db.prepare(
          `INSERT INTO shared_list_members (
             list_id, uid, membership_instance_id, role, joined_at, removed_at, updated_at
           ) VALUES (?, ?, ?, 'editor', ?, NULL, ?)
           ON CONFLICT(list_id, uid) DO UPDATE SET
             membership_instance_id = excluded.membership_instance_id,
             role = 'editor', is_admin = 0,
             joined_at = excluded.joined_at,
             removed_at = NULL,
             updated_at = excluded.updated_at`,
        ).run(listRow.id, input.uid, input.membershipInstanceId, input.nowIso, input.nowIso)

        db.prepare(
          `UPDATE shared_lists SET list_revision = list_revision + 1, updated_at = ? WHERE id = ?`,
        ).run(input.nowIso, listRow.id)

        return {
          status: 'joined',
          list: readListSummary(listRow.id, input.uid)!,
          notifyUids: readActiveMemberUids(listRow.id),
        }
      })
    },

    async setSharedAdmin(uid, listId, targetUid, enabled, revision, nowIso) {
      return immediate(() => {
        const list = db.prepare(`SELECT list_revision FROM shared_lists WHERE id = ? AND owner_uid = ? AND deleted_at IS NULL`).get(listId, uid)
        if (!list)
          return { status: 'forbidden' }
        if (String(list.list_revision) !== revision)
          return { status: 'conflict' }
        const result = db.prepare(`UPDATE shared_list_members SET is_admin = ?, updated_at = ?
          WHERE list_id = ? AND uid = ? AND removed_at IS NULL AND role = 'editor'`).run(Number(enabled), nowIso, listId, targetUid)
        if (!result.changes)
          return { status: 'conflict' }
        db.prepare('UPDATE shared_lists SET list_revision = list_revision + 1, updated_at = ? WHERE id = ?').run(nowIso, listId)
        return {
          status: 'ok',
          notifyUids: readActiveMemberUids(listId),
        }
      })
    },

    async removeSharedMember(uid, listId, targetUid, nowIso) {
      return immediate(() => {
        const effectiveTarget = targetUid === 'me'
          ? uid
          : targetUid

        const listRow = db.prepare(
          `SELECT id, deleted_at FROM shared_lists WHERE id = ?`,
        ).get(listId) as { id: string, deleted_at: string | null } | undefined
        if (!listRow || listRow.deleted_at !== null)
          return { status: 'forbidden', error: 'not_a_member' }

        const actor = db.prepare(
          `SELECT * FROM shared_list_members WHERE list_id = ? AND uid = ? AND removed_at IS NULL`,
        ).get(listId, uid) as RawSharedMemberRow | undefined
        if (!actor)
          return { status: 'forbidden', error: 'not_a_member' }

        if (effectiveTarget !== uid && actor.role !== 'owner' && !actor.is_admin)
          return { status: 'forbidden', error: 'owner_required' }

        const target = db.prepare(
          `SELECT * FROM shared_list_members WHERE list_id = ? AND uid = ? AND removed_at IS NULL`,
        ).get(listId, effectiveTarget) as RawSharedMemberRow | undefined
        if (!target)
          return { status: 'not_found' }

        if (effectiveTarget !== uid && actor.role !== 'owner' && (target.is_admin || target.role === 'owner'))
          return { status: 'forbidden', error: 'owner_required' }
        if (target.role === 'owner')
          return { status: 'bad_request', error: 'owner_cannot_leave' }

        const notifyUids = readActiveMemberUids(listId)

        db.prepare(
          `UPDATE shared_list_members SET removed_at = ?, updated_at = ? WHERE list_id = ? AND uid = ?`,
        ).run(nowIso, nowIso, listId, effectiveTarget)

        db.prepare(
          `DELETE FROM shared_list_members
           WHERE list_id = ?
             AND removed_at IS NOT NULL
             AND role <> 'owner'
             AND (
               removed_at < ?
               OR uid IN (
                 SELECT uid FROM shared_list_members
                 WHERE list_id = ? AND removed_at IS NOT NULL AND role <> 'owner'
                 ORDER BY removed_at DESC, uid DESC
                 LIMIT -1 OFFSET 200
               )
             )`,
        ).run(listId, subtractDaysIso(nowIso, 90), listId)

        db.prepare(
          `UPDATE shared_lists SET list_revision = list_revision + 1, updated_at = ? WHERE id = ?`,
        ).run(nowIso, listId)

        return { status: 'ok', notifyUids }
      })
    },
  }
}
