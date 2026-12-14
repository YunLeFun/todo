import type {
  SharedListSnapshot,
  SharedListStore,
  SharedListSummary,
  SharedMemberPreview,
  SharedTaskRecord,
} from '../shared/types.js'
import type { D1DatabaseLike, D1PreparedStatementLike } from './d1-store.js'
import type {
  RawSharedInviteRow,
  RawSharedListInventoryRow,
  RawSharedListRow,
  RawSharedMemberRow,
  RawSharedMutationRow,
  RawSharedTaskRow,
} from './shared-sql-common.js'
import { SharedStorageNotReadyError } from '../shared/types.js'
import { MAX_SHARED_TASK_VALUE_BYTES } from '../shared/validation.js'
import { StoreBadRequestError } from '../todo/store.js'
import { measurePgJsonbTextBytes } from '../todo/validation.js'
import {
  buildSnapshotMembers,
  hasExplicitSharedCategories,
  isSharedStorageMissingError,
  mapPreviewMembers,
  mapSharedInviteRow,
  mapSharedListInventoryRow,
  mapSharedTaskRow,
  matchesKnownRevision,
  parseKnownRevisionList,
  resolveEffectiveSharedTaskValue,
  subtractDaysIso,
} from './shared-sql-common.js'

export function createD1SharedStore<S extends D1PreparedStatementLike<S>>(
  db: D1DatabaseLike<S>,
  withD1Guard: <T>(fn: () => Promise<T>) => Promise<T>,
): SharedListStore {
  async function guard<T>(fn: () => Promise<T>): Promise<T> {
    return withD1Guard(async () => {
      try {
        return await fn()
      }
      catch (error) {
        if (isSharedStorageMissingError(error))
          throw new SharedStorageNotReadyError()
        throw error
      }
    })
  }

  function summaryBatchStatements(listId: string, uid: string): [S, S] {
    return [
      db
        .prepare(
          `SELECT
             l.id, l.owner_uid, l.title, CAST(l.list_revision AS TEXT) AS list_revision,
             l.created_at, l.updated_at, l.deleted_at,
             m.role, m.membership_instance_id,
             (SELECT COUNT(*) FROM shared_tasks t WHERE t.list_id = l.id AND t.deleted_at IS NULL AND json_extract(t.value_json, '$.status') <> 'completed') AS active_task_count,
             (SELECT COUNT(*) FROM shared_tasks t WHERE t.list_id = l.id AND t.deleted_at IS NULL AND json_extract(t.value_json, '$.status') = 'completed') AS completed_task_count,
             (SELECT COUNT(*) FROM shared_list_members am WHERE am.list_id = l.id AND am.removed_at IS NULL) AS member_count
           FROM shared_lists l
           JOIN shared_list_members m
             ON m.list_id = l.id AND m.uid = ? AND m.removed_at IS NULL
           WHERE l.id = ? AND l.deleted_at IS NULL`,
        )
        .bind(uid, listId),
      db
        .prepare(
          `SELECT m.list_id, m.uid, m.role, p.display_name
           FROM shared_list_members m
           LEFT JOIN shared_user_profiles p ON p.uid = m.uid
           WHERE m.list_id = ? AND m.removed_at IS NULL
           ORDER BY CASE WHEN m.role = 'owner' THEN 0 ELSE 1 END, m.joined_at ASC, m.uid ASC
           LIMIT 5`,
        )
        .bind(listId),
    ]
  }

  function parseSummaryBatchResults(
    summaryResults: unknown[] | undefined,
    previewResults: unknown[] | undefined,
  ): SharedListSummary | null {
    const row = summaryResults?.[0] as RawSharedListInventoryRow | undefined
    if (!row)
      return null

    const previewRows = (previewResults ?? []) as Array<{
      list_id: string
      uid: string
      role: string
      display_name: string | null
    }>
    const preview: SharedMemberPreview[] = previewRows.map(r => ({
      uid: r.uid,
      displayName: r.display_name?.trim() || '协作者',
      role: r.role === 'owner'
        ? 'owner'
        : 'editor',
    }))
    return mapSharedListInventoryRow(row, preview)
  }

  return {
    async upsertSharedProfile(uid, displayName, nowIso) {
      return guard(async () => {
        const cleanName = displayName.trim()
        const bumpStmt = db
          .prepare(
            `UPDATE shared_lists
             SET list_revision = list_revision + 1, updated_at = ?
             WHERE deleted_at IS NULL
               AND (
                 NOT EXISTS (SELECT 1 FROM shared_user_profiles p WHERE p.uid = ?)
                 OR EXISTS (SELECT 1 FROM shared_user_profiles p WHERE p.uid = ? AND p.display_name <> ?)
               )
               AND (
                 EXISTS (
                   SELECT 1 FROM shared_list_members m
                   WHERE m.list_id = shared_lists.id AND m.uid = ? AND m.removed_at IS NULL
                 )
                 OR EXISTS (
                   SELECT 1 FROM shared_tasks t
                   WHERE t.list_id = shared_lists.id AND t.deleted_at IS NULL
                     AND (
                       t.created_by_uid = ?
                       OR t.updated_by_uid = ?
                       OR t.completed_by_uid = ?
                       OR json_extract(t.value_json, '$.assigneeUid') = ?
                     )
                 )
               )`,
          )
          .bind(nowIso, uid, uid, cleanName, uid, uid, uid, uid, uid)

        const affectedStmt = db
          .prepare(
            `SELECT DISTINCT m.uid
             FROM shared_list_members m
             JOIN shared_lists l ON l.id = m.list_id
             WHERE m.removed_at IS NULL
               AND l.deleted_at IS NULL
               AND (
                 NOT EXISTS (SELECT 1 FROM shared_user_profiles p WHERE p.uid = ?)
                 OR EXISTS (SELECT 1 FROM shared_user_profiles p WHERE p.uid = ? AND p.display_name <> ?)
               )
               AND (
                 EXISTS (
                   SELECT 1 FROM shared_list_members m2
                   WHERE m2.list_id = l.id AND m2.uid = ? AND m2.removed_at IS NULL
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
               )
             ORDER BY m.uid ASC`,
          )
          .bind(uid, uid, cleanName, uid, uid, uid, uid, uid)

        const upsertStmt = db
          .prepare(
            `INSERT INTO shared_user_profiles (uid, display_name, updated_at)
             VALUES (?, ?, ?)
             ON CONFLICT(uid) DO UPDATE SET
               display_name = excluded.display_name,
               updated_at = excluded.updated_at`,
          )
          .bind(uid, cleanName, nowIso)

        const batchRes = await db.batch([bumpStmt, affectedStmt, upsertStmt])
        const affectedRows = (batchRes[1]?.results ?? []) as Array<{ uid: string }>
        return {
          displayName: cleanName,
          affectedUids: affectedRows.map(r => r.uid),
        }
      })
    },

    async listSharedLists(uid) {
      return guard(async () => {
        const res = await db.batch([
          db
            .prepare(
              `SELECT
                 l.id, l.owner_uid, l.title, CAST(l.list_revision AS TEXT) AS list_revision,
                 l.created_at, l.updated_at, l.deleted_at,
                 m.role, m.membership_instance_id,
                 (SELECT COUNT(*) FROM shared_tasks t WHERE t.list_id = l.id AND t.deleted_at IS NULL AND json_extract(t.value_json, '$.status') <> 'completed') AS active_task_count,
                 (SELECT COUNT(*) FROM shared_tasks t WHERE t.list_id = l.id AND t.deleted_at IS NULL AND json_extract(t.value_json, '$.status') = 'completed') AS completed_task_count,
                 (SELECT COUNT(*) FROM shared_list_members am WHERE am.list_id = l.id AND am.removed_at IS NULL) AS member_count
               FROM shared_lists l
               JOIN shared_list_members m
                 ON m.list_id = l.id AND m.uid = ? AND m.removed_at IS NULL
               WHERE l.deleted_at IS NULL
               ORDER BY l.updated_at DESC, l.id ASC`,
            )
            .bind(uid),
          db
            .prepare(
              `SELECT m.list_id, m.uid, m.role, p.display_name
               FROM shared_list_members m
               JOIN shared_list_members self_m
                 ON self_m.list_id = m.list_id AND self_m.uid = ? AND self_m.removed_at IS NULL
               JOIN shared_lists l
                 ON l.id = m.list_id AND l.deleted_at IS NULL
               LEFT JOIN shared_user_profiles p ON p.uid = m.uid
               WHERE m.removed_at IS NULL
               ORDER BY CASE WHEN m.role = 'owner' THEN 0 ELSE 1 END, m.joined_at ASC, m.uid ASC`,
            )
            .bind(uid),
        ])

        const rows = (res[0]?.results ?? []) as unknown as RawSharedListInventoryRow[]
        if (rows.length === 0)
          return []
        const previewRows = (res[1]?.results ?? []) as Array<{
          list_id: string
          uid: string
          role: string
          display_name: string | null
        }>
        const previewsByList = mapPreviewMembers(previewRows)
        return rows.map(row => mapSharedListInventoryRow(row, previewsByList.get(row.id) ?? []))
      })
    },

    async createSharedList(input) {
      return guard(async () => {
        const attemptId = crypto.randomUUID()
        const cleanName = input.ownerDisplayName.trim()

        const res = await db.batch([
          db
            .prepare(
              `INSERT INTO shared_user_profiles (uid, display_name, updated_at)
               VALUES (?, ?, ?)
               ON CONFLICT(uid) DO UPDATE SET
                 display_name = CASE
                   WHEN TRIM(shared_user_profiles.display_name) = '' THEN excluded.display_name
                   ELSE shared_user_profiles.display_name
                 END,
                 updated_at = excluded.updated_at`,
            )
            .bind(input.ownerUid, cleanName, input.nowIso),
          db
            .prepare(
              `INSERT INTO shared_lists (id, owner_uid, title, list_revision, created_at, updated_at, attempt_id)
               SELECT ?, ?, ?, 1, ?, ?, ?
               WHERE NOT EXISTS (SELECT 1 FROM shared_lists WHERE id = ?)
                 AND (SELECT COUNT(*) FROM shared_lists WHERE owner_uid = ? AND deleted_at IS NULL) < ?
                 AND (SELECT COUNT(*) FROM shared_list_members m JOIN shared_lists l ON l.id = m.list_id WHERE m.uid = ? AND m.removed_at IS NULL AND l.deleted_at IS NULL) < ?`,
            )
            .bind(
              input.id,
              input.ownerUid,
              input.title,
              input.nowIso,
              input.nowIso,
              attemptId,
              input.id,
              input.ownerUid,
              input.limits.maxOwnedLists,
              input.ownerUid,
              input.limits.maxJoinedLists,
            ),
          db
            .prepare(
              `INSERT INTO shared_list_members (list_id, uid, membership_instance_id, role, joined_at, updated_at)
               SELECT ?, ?, ?, 'owner', ?, ?
               WHERE EXISTS (SELECT 1 FROM shared_lists WHERE id = ? AND attempt_id = ?)`,
            )
            .bind(input.id, input.ownerUid, input.membershipInstanceId, input.nowIso, input.nowIso, input.id, attemptId),
          db
            .prepare(
              `SELECT id, owner_uid, title, CAST(list_revision AS TEXT) AS list_revision, created_at, updated_at, deleted_at, attempt_id
               FROM shared_lists WHERE id = ?`,
            )
            .bind(input.id),
          db
            .prepare(
              `SELECT COUNT(*) AS cnt FROM shared_lists WHERE owner_uid = ? AND deleted_at IS NULL`,
            )
            .bind(input.ownerUid),
          db
            .prepare(
              `SELECT COUNT(*) AS cnt FROM shared_list_members m JOIN shared_lists l ON l.id = m.list_id
               WHERE m.uid = ? AND m.removed_at IS NULL AND l.deleted_at IS NULL`,
            )
            .bind(input.ownerUid),
          ...summaryBatchStatements(input.id, input.ownerUid),
        ])

        const listRow = res[3]?.results?.[0] as RawSharedListRow | undefined
        if (listRow) {
          if (listRow.attempt_id === attemptId) {
            const summary = parseSummaryBatchResults(res[6]?.results, res[7]?.results)
            return { status: 'created', list: summary! }
          }
          if (listRow.owner_uid === input.ownerUid && listRow.deleted_at === null) {
            const summary = parseSummaryBatchResults(res[6]?.results, res[7]?.results)
            if (summary)
              return { status: 'existing', list: summary }
          }
          return { status: 'conflict', error: 'list_id_conflict' }
        }

        const ownedCount = Number((res[4]?.results?.[0] as { cnt?: number } | undefined)?.cnt ?? 0)
        if (ownedCount >= input.limits.maxOwnedLists)
          return { status: 'limit_reached', error: 'owned_list_limit_reached' }

        return { status: 'limit_reached', error: 'joined_list_limit_reached' }
      })
    },

    async renameSharedList(uid, listId, title, nowIso) {
      return guard(async () => {
        const attemptId = crypto.randomUUID()
        const res = await db.batch([
          db
            .prepare(
              `UPDATE shared_lists
               SET title = ?, list_revision = list_revision + 1, updated_at = ?, attempt_id = ?
               WHERE id = ? AND deleted_at IS NULL
                 AND EXISTS (
                   SELECT 1 FROM shared_list_members m
                   WHERE m.list_id = shared_lists.id AND m.uid = ? AND m.removed_at IS NULL AND m.role = 'owner'
                 )`,
            )
            .bind(title, nowIso, attemptId, listId, uid),
          db
            .prepare(
              `SELECT id, deleted_at, attempt_id FROM shared_lists WHERE id = ?`,
            )
            .bind(listId),
          db
            .prepare(
              `SELECT role FROM shared_list_members WHERE list_id = ? AND uid = ? AND removed_at IS NULL`,
            )
            .bind(listId, uid),
          db
            .prepare(
              `SELECT uid FROM shared_list_members WHERE list_id = ? AND removed_at IS NULL ORDER BY uid ASC`,
            )
            .bind(listId),
          ...summaryBatchStatements(listId, uid),
        ])

        const listRow = res[1]?.results?.[0] as { id: string, deleted_at: string | null, attempt_id: string | null } | undefined
        const memberRow = res[2]?.results?.[0] as { role: string } | undefined
        if (!listRow || listRow.deleted_at !== null || !memberRow)
          return { status: 'forbidden', error: 'not_a_member' }
        if (listRow.attempt_id !== attemptId)
          return { status: 'forbidden', error: 'owner_required' }

        const summary = parseSummaryBatchResults(res[4]?.results, res[5]?.results)
        const notifyUids = ((res[3]?.results ?? []) as Array<{ uid: string }>).map(r => r.uid)
        return {
          status: 'ok',
          list: summary!,
          notifyUids,
        }
      })
    },

    async deleteSharedList(uid, listId, nowIso) {
      return guard(async () => {
        const attemptId = crypto.randomUUID()
        const res = await db.batch([
          db
            .prepare(
              `SELECT uid FROM shared_list_members WHERE list_id = ? AND removed_at IS NULL ORDER BY uid ASC`,
            )
            .bind(listId),
          db
            .prepare(
              `UPDATE shared_lists
               SET deleted_at = ?, list_revision = list_revision + 1, updated_at = ?, attempt_id = ?
               WHERE id = ? AND deleted_at IS NULL
                 AND EXISTS (
                   SELECT 1 FROM shared_list_members m
                   WHERE m.list_id = shared_lists.id AND m.uid = ? AND m.removed_at IS NULL AND m.role = 'owner'
                 )`,
            )
            .bind(nowIso, nowIso, attemptId, listId, uid),
          db
            .prepare(
              `DELETE FROM shared_tasks
               WHERE list_id = ?
                 AND EXISTS (SELECT 1 FROM shared_lists l WHERE l.id = ? AND l.attempt_id = ? AND l.deleted_at IS NOT NULL)`,
            )
            .bind(listId, listId, attemptId),
          db
            .prepare(
              `DELETE FROM shared_mutations
               WHERE list_id = ?
                 AND EXISTS (SELECT 1 FROM shared_lists l WHERE l.id = ? AND l.attempt_id = ? AND l.deleted_at IS NOT NULL)`,
            )
            .bind(listId, listId, attemptId),
          db
            .prepare(
              `DELETE FROM shared_list_invites
               WHERE list_id = ?
                 AND EXISTS (SELECT 1 FROM shared_lists l WHERE l.id = ? AND l.attempt_id = ? AND l.deleted_at IS NOT NULL)`,
            )
            .bind(listId, listId, attemptId),
          db
            .prepare(
              `SELECT id, deleted_at, attempt_id FROM shared_lists WHERE id = ?`,
            )
            .bind(listId),
          db
            .prepare(
              `SELECT role FROM shared_list_members WHERE list_id = ? AND uid = ? AND removed_at IS NULL`,
            )
            .bind(listId, uid),
        ])

        const listRow = res[5]?.results?.[0] as { id: string, deleted_at: string | null, attempt_id: string | null } | undefined
        const memberRow = res[6]?.results?.[0] as { role: string } | undefined
        if (!listRow || !memberRow)
          return { status: 'forbidden', error: 'not_a_member' }
        if (listRow.attempt_id !== attemptId) {
          return listRow.deleted_at !== null
            ? { status: 'forbidden', error: 'not_a_member' }
            : { status: 'forbidden', error: 'owner_required' }
        }

        const notifyUids = ((res[0]?.results ?? []) as Array<{ uid: string }>).map(r => r.uid)
        return { status: 'ok', notifyUids }
      })
    },

    async getSharedListSnapshot(uid, listId, knownRevision) {
      return guard(async () => {
        const parsedKnown = parseKnownRevisionList(knownRevision)
        let revisionGateSql = ''
        const revisionGateParams: string[] = []
        if (parsedKnown.any) {
          revisionGateSql = ' AND 0 = 1'
        }
        else if (parsedKnown.tags.length > 0) {
          revisionGateSql = ` AND CAST(l.list_revision AS TEXT) NOT IN (${parsedKnown.tags.map(() => '?').join(', ')})`
          revisionGateParams.push(...parsedKnown.tags)
        }

        const res = await db.batch([
          db
            .prepare(
              `SELECT id, owner_uid, title, CAST(list_revision AS TEXT) AS list_revision, created_at, updated_at, deleted_at
               FROM shared_lists WHERE id = ?`,
            )
            .bind(listId),
          db
            .prepare(
              `SELECT * FROM shared_list_members WHERE list_id = ? AND uid = ? AND removed_at IS NULL`,
            )
            .bind(listId, uid),
          db
            .prepare(
              `SELECT * FROM shared_tasks
               WHERE list_id = ? AND deleted_at IS NULL
                 AND EXISTS (SELECT 1 FROM shared_lists l WHERE l.id = ? AND l.deleted_at IS NULL${revisionGateSql})
                 AND EXISTS (SELECT 1 FROM shared_list_members m WHERE m.list_id = ? AND m.uid = ? AND m.removed_at IS NULL)
               ORDER BY updated_at DESC, id ASC`,
            )
            .bind(listId, listId, ...revisionGateParams, listId, uid),
          db
            .prepare(
              `SELECT m.list_id, m.uid, m.membership_instance_id, m.role, m.joined_at, m.removed_at, m.updated_at, p.display_name
               FROM shared_list_members m
               LEFT JOIN shared_user_profiles p ON p.uid = m.uid
               WHERE m.list_id = ?
                 AND EXISTS (SELECT 1 FROM shared_lists l WHERE l.id = ? AND l.deleted_at IS NULL${revisionGateSql})
                 AND EXISTS (SELECT 1 FROM shared_list_members self_m WHERE self_m.list_id = ? AND self_m.uid = ? AND self_m.removed_at IS NULL)`,
            )
            .bind(listId, listId, ...revisionGateParams, listId, uid),
          db
            .prepare(
              `SELECT p.uid, p.display_name
               FROM (
                 SELECT created_by_uid AS ref_uid FROM shared_tasks
                 WHERE list_id = ? AND deleted_at IS NULL
                 UNION
                 SELECT updated_by_uid AS ref_uid FROM shared_tasks
                 WHERE list_id = ? AND deleted_at IS NULL
                 UNION
                 SELECT completed_by_uid AS ref_uid FROM shared_tasks
                 WHERE list_id = ? AND deleted_at IS NULL AND completed_by_uid IS NOT NULL
                 UNION
                 SELECT json_extract(value_json, '$.assigneeUid') AS ref_uid FROM shared_tasks
                 WHERE list_id = ? AND deleted_at IS NULL AND json_extract(value_json, '$.assigneeUid') IS NOT NULL
               ) refs
               JOIN shared_user_profiles p ON p.uid = refs.ref_uid
               WHERE EXISTS (SELECT 1 FROM shared_lists l WHERE l.id = ? AND l.deleted_at IS NULL${revisionGateSql})
                 AND EXISTS (SELECT 1 FROM shared_list_members self_m WHERE self_m.list_id = ? AND self_m.uid = ? AND self_m.removed_at IS NULL)`,
            )
            .bind(listId, listId, listId, listId, listId, ...revisionGateParams, listId, uid),
        ])

        const listRow = res[0]?.results?.[0] as RawSharedListRow | undefined
        const member = res[1]?.results?.[0] as RawSharedMemberRow | undefined
        if (!listRow || listRow.deleted_at !== null || !member)
          return { status: 'forbidden', error: 'not_a_member' }

        const revisionStr = String(listRow.list_revision)
        if (matchesKnownRevision(revisionStr, knownRevision))
          return { status: 'not_modified', listRevision: revisionStr }

        const taskRows = (res[2]?.results ?? []) as unknown as RawSharedTaskRow[]
        const memberRows = (res[3]?.results ?? []) as unknown as RawSharedMemberRow[]
        const refProfileRows = (res[4]?.results ?? []) as Array<{ uid: string, display_name: string }>

        const memberMap = new Map<string, RawSharedMemberRow>()
        for (const m of memberRows)
          memberMap.set(m.uid, m)
        const extraProfiles = new Map<string, string>()
        for (const p of refProfileRows)
          extraProfiles.set(p.uid, p.display_name)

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

        const members = buildSnapshotMembers(neededUids, memberMap, extraProfiles)

        const snapshot: SharedListSnapshot = {
          list: {
            id: listRow.id,
            title: listRow.title,
            ownerUid: listRow.owner_uid,
            role: member.role === 'owner'
              ? 'owner'
              : 'editor',
            membershipInstanceId: member.membership_instance_id,
            listRevision: revisionStr,
            updatedAt: listRow.updated_at,
          },
          members,
          tasks,
        }
        return { status: 'ok', snapshot }
      })
    },

    async applySharedTaskMutation(input) {
      return guard(async () => {
        const attemptId = crypto.randomUUID()
        const commonGateSql = `
          EXISTS (
            SELECT 1
            FROM shared_lists l
            JOIN shared_list_members m ON m.list_id = l.id
            WHERE l.id = ? AND l.deleted_at IS NULL
              AND m.uid = ? AND m.removed_at IS NULL AND m.membership_instance_id = ?
          )
          AND NOT EXISTS (
            SELECT 1 FROM shared_mutations sm
            WHERE sm.list_id = ? AND sm.actor_uid = ? AND sm.membership_instance_id = ? AND sm.mutation_id = ?
          )`

        let writeTaskStmt: S
        if (input.expectedVersion === 0 && input.value !== null) {
          const effectiveValue = resolveEffectiveSharedTaskValue(input.value)
          const valueJson = JSON.stringify(effectiveValue)
          const nextAssignee = input.value.assigneeUid?.trim() || null
          const isCompleted = input.value.status === 'completed'
          writeTaskStmt = db
            .prepare(
              `INSERT INTO shared_tasks (
                 list_id, id, version, value_json, created_by_uid, updated_by_uid,
                 completed_by_uid, completed_at, created_at, updated_at, deleted_at, attempt_id
               )
               SELECT
                 ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, NULL, ?
               WHERE ${commonGateSql}
                 AND NOT EXISTS (SELECT 1 FROM shared_tasks t WHERE t.list_id = ? AND t.id = ?)
                 AND (SELECT COUNT(*) FROM shared_tasks t WHERE t.list_id = ? AND t.deleted_at IS NULL) < ?
                 AND (? IS NULL OR EXISTS (
                   SELECT 1 FROM shared_list_members am
                   WHERE am.list_id = ? AND am.uid = ? AND am.removed_at IS NULL
                 ))`,
            )
            .bind(
              input.listId,
              input.taskId,
              valueJson,
              input.actorUid,
              input.actorUid,
              isCompleted
                ? input.actorUid
                : null,
              isCompleted
                ? input.nowIso
                : null,
              input.nowIso,
              input.nowIso,
              attemptId,
              input.listId,
              input.actorUid,
              input.membershipInstanceId,
              input.listId,
              input.actorUid,
              input.membershipInstanceId,
              input.mutationId,
              input.listId,
              input.taskId,
              input.listId,
              input.limits.maxTasksPerList,
              nextAssignee,
              input.listId,
              nextAssignee,
            )
        }
        else if (input.value === null) {
          writeTaskStmt = db
            .prepare(
              `UPDATE shared_tasks
               SET version = version + 1,
                   value_json = NULL,
                   updated_by_uid = ?,
                   completed_by_uid = NULL,
                   completed_at = NULL,
                   updated_at = ?,
                   deleted_at = ?,
                   attempt_id = ?
               WHERE list_id = ? AND id = ? AND deleted_at IS NULL AND version = ?
                 AND ${commonGateSql}
                 AND (
                   created_by_uid = ?
                   OR EXISTS (
                     SELECT 1 FROM shared_list_members m
                     WHERE m.list_id = shared_tasks.list_id AND m.uid = ? AND m.removed_at IS NULL AND m.role = 'owner'
                   )
                 )`,
            )
            .bind(
              input.actorUid,
              input.nowIso,
              input.nowIso,
              attemptId,
              input.listId,
              input.taskId,
              input.expectedVersion,
              input.listId,
              input.actorUid,
              input.membershipInstanceId,
              input.listId,
              input.actorUid,
              input.membershipInstanceId,
              input.mutationId,
              input.actorUid,
              input.actorUid,
            )
        }
        else {
          const explicitCategories = hasExplicitSharedCategories(input.value)
          const effectiveValue = resolveEffectiveSharedTaskValue(input.value)
          const valueJson = JSON.stringify(effectiveValue)
          if (!explicitCategories && new TextEncoder().encode(valueJson).byteLength > 20_000) {
            const existingRow = await db
              .prepare(
                `SELECT t.value_json
                 FROM shared_tasks t
                 JOIN shared_lists l ON l.id = t.list_id
                 JOIN shared_list_members m ON m.list_id = l.id
                 WHERE t.list_id = ?
                   AND t.id = ?
                   AND t.deleted_at IS NULL
                   AND t.version = ?
                   AND l.deleted_at IS NULL
                   AND m.uid = ?
                   AND m.removed_at IS NULL
                   AND m.membership_instance_id = ?
                   AND NOT EXISTS (
                     SELECT 1 FROM shared_mutations sm
                     WHERE sm.list_id = ?
                       AND sm.actor_uid = ?
                       AND sm.membership_instance_id = ?
                       AND sm.mutation_id = ?
                   )`,
              )
              .bind(
                input.listId,
                input.taskId,
                input.expectedVersion,
                input.actorUid,
                input.membershipInstanceId,
                input.listId,
                input.actorUid,
                input.membershipInstanceId,
                input.mutationId,
              )
              .first<{ value_json?: string | null }>()
            if (existingRow?.value_json) {
              const prevParsed = JSON.parse(existingRow.value_json) as { categories?: unknown }
              const merged = resolveEffectiveSharedTaskValue(input.value, prevParsed.categories)
              const mergedJson = JSON.stringify(merged)
              if (
                new TextEncoder().encode(mergedJson).byteLength > MAX_SHARED_TASK_VALUE_BYTES
                  || measurePgJsonbTextBytes(merged) > MAX_SHARED_TASK_VALUE_BYTES
              ) {
                throw new StoreBadRequestError('共享任务载荷超出 32 KiB 上限')
              }
            }
          }
          const nextStatus = input.value.status
          const nextAssignee = input.value.assigneeUid?.trim() || null
          const updateValueSql = explicitCategories
            ? `value_json = ?`
            : `value_json = CASE
                     WHEN json_type(value_json, '$.categories') = 'array' AND json_array_length(value_json, '$.categories') > 0
                       THEN json_set(?, '$.categories', json(json_extract(value_json, '$.categories')))
                     ELSE ?
                   END`
          const valueBindings = explicitCategories
            ? [valueJson]
            : [valueJson, valueJson]
          writeTaskStmt = db
            .prepare(
              `UPDATE shared_tasks
               SET version = version + 1,
                   ${updateValueSql},
                   updated_by_uid = ?,
                   completed_by_uid = CASE
                     WHEN ? = 'completed' THEN
                       CASE
                         WHEN json_extract(value_json, '$.status') = 'completed' AND completed_by_uid IS NOT NULL THEN completed_by_uid
                         ELSE ?
                       END
                     ELSE NULL
                   END,
                   completed_at = CASE
                     WHEN ? = 'completed' THEN
                       CASE
                         WHEN json_extract(value_json, '$.status') = 'completed' AND completed_by_uid IS NOT NULL THEN COALESCE(completed_at, ?)
                         ELSE ?
                       END
                     ELSE NULL
                   END,
                   updated_at = ?,
                   attempt_id = ?
               WHERE list_id = ? AND id = ? AND deleted_at IS NULL AND version = ?
                 AND ${commonGateSql}
                 AND (
                   ? IS NULL
                   OR ? = COALESCE(json_extract(value_json, '$.assigneeUid'), '')
                   OR EXISTS (
                     SELECT 1 FROM shared_list_members am
                     WHERE am.list_id = shared_tasks.list_id AND am.uid = ? AND am.removed_at IS NULL
                   )
                 )`,
            )
            .bind(
              ...valueBindings,
              input.actorUid,
              nextStatus,
              input.actorUid,
              nextStatus,
              input.nowIso,
              input.nowIso,
              input.nowIso,
              attemptId,
              input.listId,
              input.taskId,
              input.expectedVersion,
              input.listId,
              input.actorUid,
              input.membershipInstanceId,
              input.listId,
              input.actorUid,
              input.membershipInstanceId,
              input.mutationId,
              nextAssignee,
              nextAssignee,
              nextAssignee,
            )
        }

        const bumpListStmt = db
          .prepare(
            `UPDATE shared_lists
             SET list_revision = list_revision + 1, updated_at = ?
             WHERE id = ? AND EXISTS (
               SELECT 1 FROM shared_tasks t WHERE t.list_id = ? AND t.id = ? AND t.attempt_id = ?
             )`,
          )
          .bind(input.nowIso, input.listId, input.listId, input.taskId, attemptId)

        // Plain INSERT (never INSERT OR IGNORE) so a receipt constraint violation aborts the entire D1 batch.
        const insertReceiptStmt = db
          .prepare(
            `INSERT INTO shared_mutations (
               list_id, actor_uid, membership_instance_id, mutation_id, task_id, request_hash, response_json, created_at
             )
             SELECT
               t.list_id, ?, ?, ?, t.id, ?,
               json_object(
                 'task', json_object(
                   'id', t.id,
                   'version', t.version,
                   'value', CASE WHEN t.value_json IS NULL THEN NULL ELSE json(t.value_json) END,
                   'createdByUid', t.created_by_uid,
                   'updatedByUid', t.updated_by_uid,
                   'completedByUid', t.completed_by_uid,
                   'completedAt', t.completed_at,
                   'createdAt', t.created_at,
                   'updatedAt', t.updated_at,
                   'deletedAt', t.deleted_at
                 ),
                 'listRevision', CAST(l.list_revision AS TEXT)
               ),
               ?
             FROM shared_tasks t
             JOIN shared_lists l ON l.id = t.list_id
             WHERE t.list_id = ? AND t.id = ? AND t.attempt_id = ?`,
          )
          .bind(
            input.actorUid,
            input.membershipInstanceId,
            input.mutationId,
            input.requestHash,
            input.nowIso,
            input.listId,
            input.taskId,
            attemptId,
          )

        const pruneReceiptsStmt = db
          .prepare(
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
               )
               AND EXISTS (SELECT 1 FROM shared_tasks t WHERE t.list_id = ? AND t.id = ? AND t.attempt_id = ?)`,
          )
          .bind(input.listId, subtractDaysIso(input.nowIso, 7), input.listId, input.listId, input.taskId, attemptId)

        const readListStmt = db
          .prepare(
            `SELECT id, owner_uid, title, CAST(list_revision AS TEXT) AS list_revision, created_at, updated_at, deleted_at
             FROM shared_lists WHERE id = ?`,
          )
          .bind(input.listId)

        const readMemberStmt = db
          .prepare(
            `SELECT * FROM shared_list_members WHERE list_id = ? AND uid = ? AND removed_at IS NULL`,
          )
          .bind(input.listId, input.actorUid)

        const readMutStmt = db
          .prepare(
            `SELECT * FROM shared_mutations
             WHERE list_id = ? AND actor_uid = ? AND membership_instance_id = ? AND mutation_id = ?`,
          )
          .bind(input.listId, input.actorUid, input.membershipInstanceId, input.mutationId)

        const readTaskStmt = db
          .prepare(
            `SELECT * FROM shared_tasks WHERE list_id = ? AND id = ?`,
          )
          .bind(input.listId, input.taskId)

        const readLiveCountStmt = db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM shared_tasks WHERE list_id = ? AND deleted_at IS NULL`,
          )
          .bind(input.listId)

        const readActiveUidsStmt = db
          .prepare(
            `SELECT uid FROM shared_list_members WHERE list_id = ? AND removed_at IS NULL ORDER BY uid ASC`,
          )
          .bind(input.listId)

        const pruneTombstonesStmt = db
          .prepare(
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
               )
               AND EXISTS (SELECT 1 FROM shared_tasks t WHERE t.list_id = ? AND t.id = ? AND t.attempt_id = ?)`,
          )
          .bind(input.listId, subtractDaysIso(input.nowIso, 30), input.listId, input.listId, input.taskId, attemptId)

        const res = await db.batch([
          writeTaskStmt,
          bumpListStmt,
          insertReceiptStmt,
          pruneReceiptsStmt,
          readListStmt,
          readMemberStmt,
          readMutStmt,
          readTaskStmt,
          readLiveCountStmt,
          readActiveUidsStmt,
          pruneTombstonesStmt,
        ])

        const listRow = res[4]?.results?.[0] as RawSharedListRow | undefined
        const member = res[5]?.results?.[0] as RawSharedMemberRow | undefined
        if (!listRow || listRow.deleted_at !== null || !member)
          return { status: 'forbidden', error: 'not_a_member' }

        const revisionStr = String(listRow.list_revision)
        if (member.membership_instance_id !== input.membershipInstanceId) {
          return {
            status: 'conflict',
            error: 'membership_changed',
            listRevision: revisionStr,
          }
        }

        const taskRow = res[7]?.results?.[0] as RawSharedTaskRow | undefined
        if (taskRow && taskRow.attempt_id === attemptId) {
          const notifyUids = ((res[9]?.results ?? []) as Array<{ uid: string }>).map(r => r.uid)
          return {
            status: 'ok',
            task: mapSharedTaskRow(taskRow),
            listRevision: revisionStr,
            notifyUids,
          }
        }

        const mutRow = res[6]?.results?.[0] as RawSharedMutationRow | undefined
        if (mutRow) {
          if (mutRow.request_hash !== input.requestHash)
            return { status: 'conflict', error: 'mutation_reused' }
          const parsed = JSON.parse(mutRow.response_json) as { task: SharedTaskRecord, listRevision?: string }
          return {
            status: 'ok',
            task: parsed.task,
            listRevision: parsed.listRevision ?? revisionStr,
            notifyUids: [],
          }
        }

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

        if (input.value === null)
          return { status: 'forbidden', error: 'forbidden_delete' }

        const liveCount = Number((res[8]?.results?.[0] as { cnt?: number } | undefined)?.cnt ?? 0)
        if (!taskRow && liveCount >= input.limits.maxTasksPerList)
          return { status: 'conflict', error: 'list_task_limit_reached' }

        return {
          status: 'conflict',
          error: 'invalid_assignee',
          listRevision: revisionStr,
        }
      })
    },

    async createSharedInvite(input) {
      return guard(async () => {
        const cutoff30d = subtractDaysIso(input.nowIso, 30)
        const res = await db.batch([
          db
            .prepare(
              `INSERT INTO shared_list_invites (
                 id, list_id, token_hash, created_by_uid, max_uses, use_count, expires_at, created_at
               )
               SELECT ?, ?, ?, ?, ?, 0, ?, ?
               WHERE EXISTS (
                 SELECT 1 FROM shared_lists l
                 JOIN shared_list_members m ON m.list_id = l.id
                 WHERE l.id = ? AND l.deleted_at IS NULL
                   AND m.uid = ? AND m.removed_at IS NULL AND m.role = 'owner'
               )
               AND (
                 SELECT COUNT(*) FROM shared_list_invites i
                 WHERE i.list_id = ? AND i.revoked_at IS NULL AND i.expires_at > ? AND i.use_count < i.max_uses
               ) < ?`,
            )
            .bind(
              input.inviteId,
              input.listId,
              input.tokenHash,
              input.actorUid,
              input.maxUses,
              input.expiresAt,
              input.nowIso,
              input.listId,
              input.actorUid,
              input.listId,
              input.nowIso,
              input.limits.maxActiveInvitesPerList,
            ),
          db
            .prepare(`SELECT id, deleted_at FROM shared_lists WHERE id = ?`)
            .bind(input.listId),
          db
            .prepare(`SELECT role FROM shared_list_members WHERE list_id = ? AND uid = ? AND removed_at IS NULL`)
            .bind(input.listId, input.actorUid),
          db
            .prepare(`SELECT * FROM shared_list_invites WHERE id = ?`)
            .bind(input.inviteId),
          db
            .prepare(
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
                 )
                 AND EXISTS (SELECT 1 FROM shared_list_invites inserted WHERE inserted.id = ?)`,
            )
            .bind(input.listId, input.nowIso, cutoff30d, cutoff30d, input.listId, input.nowIso, input.inviteId),
        ])

        const listRow = res[1]?.results?.[0] as { id: string, deleted_at: string | null } | undefined
        const member = res[2]?.results?.[0] as { role: string } | undefined
        if (!listRow || listRow.deleted_at !== null || !member)
          return { status: 'forbidden', error: 'not_a_member' }
        if (member.role !== 'owner')
          return { status: 'forbidden', error: 'owner_required' }

        const inviteRow = res[3]?.results?.[0] as RawSharedInviteRow | undefined
        if (!inviteRow)
          return { status: 'limit_reached', error: 'invite_limit_reached' }

        return {
          status: 'ok',
          invite: mapSharedInviteRow(inviteRow),
        }
      })
    },

    async listSharedInvites(uid, listId, nowIso) {
      return guard(async () => {
        const res = await db.batch([
          db
            .prepare(`SELECT id, deleted_at FROM shared_lists WHERE id = ?`)
            .bind(listId),
          db
            .prepare(`SELECT role FROM shared_list_members WHERE list_id = ? AND uid = ? AND removed_at IS NULL`)
            .bind(listId, uid),
          db
            .prepare(
              `SELECT * FROM shared_list_invites
               WHERE list_id = ? AND revoked_at IS NULL AND expires_at > ? AND use_count < max_uses
               AND EXISTS (
                 SELECT 1 FROM shared_lists l
                 JOIN shared_list_members m ON m.list_id = l.id
                 WHERE l.id = ? AND l.deleted_at IS NULL
                   AND m.uid = ? AND m.removed_at IS NULL AND m.role = 'owner'
               )
               ORDER BY created_at DESC, id ASC`,
            )
            .bind(listId, nowIso, listId, uid),
        ])

        const listRow = res[0]?.results?.[0] as { id: string, deleted_at: string | null } | undefined
        const member = res[1]?.results?.[0] as { role: string } | undefined
        if (!listRow || listRow.deleted_at !== null || !member)
          return { status: 'forbidden', error: 'not_a_member' }
        if (member.role !== 'owner')
          return { status: 'forbidden', error: 'owner_required' }

        const inviteRows = (res[2]?.results ?? []) as unknown as RawSharedInviteRow[]
        return {
          status: 'ok',
          invites: inviteRows.map(mapSharedInviteRow),
        }
      })
    },

    async revokeSharedInvite(uid, listId, inviteId, nowIso) {
      return guard(async () => {
        const attemptId = crypto.randomUUID()
        const res = await db.batch([
          db
            .prepare(
              `UPDATE shared_list_invites
               SET revoked_at = COALESCE(revoked_at, ?), last_attempt_id = ?
               WHERE id = ? AND list_id = ?
                 AND EXISTS (
                   SELECT 1 FROM shared_lists l
                   JOIN shared_list_members m ON m.list_id = l.id
                   WHERE l.id = ? AND l.deleted_at IS NULL
                     AND m.uid = ? AND m.removed_at IS NULL AND m.role = 'owner'
                 )`,
            )
            .bind(nowIso, attemptId, inviteId, listId, listId, uid),
          db
            .prepare(`SELECT id, deleted_at FROM shared_lists WHERE id = ?`)
            .bind(listId),
          db
            .prepare(`SELECT role FROM shared_list_members WHERE list_id = ? AND uid = ? AND removed_at IS NULL`)
            .bind(listId, uid),
          db
            .prepare(`SELECT last_attempt_id FROM shared_list_invites WHERE id = ? AND list_id = ?`)
            .bind(inviteId, listId),
        ])

        const listRow = res[1]?.results?.[0] as { id: string, deleted_at: string | null } | undefined
        const member = res[2]?.results?.[0] as { role: string } | undefined
        if (!listRow || listRow.deleted_at !== null || !member)
          return { status: 'forbidden', error: 'not_a_member' }
        if (member.role !== 'owner')
          return { status: 'forbidden', error: 'owner_required' }

        const inv = res[3]?.results?.[0] as { last_attempt_id: string | null } | undefined
        if (!inv || inv.last_attempt_id !== attemptId)
          return { status: 'not_found' }
        return { status: 'ok' }
      })
    },

    async previewSharedInvite(uid, tokenHash, nowIso, maxMembersPerList) {
      return guard(async () => {
        const res = await db.batch([
          db
            .prepare(
              `SELECT i.*, l.deleted_at AS list_deleted_at
               FROM shared_list_invites i
               LEFT JOIN shared_lists l ON l.id = i.list_id
               WHERE i.token_hash = ?`,
            )
            .bind(tokenHash),
          db
            .prepare(
              `SELECT l.id, l.owner_uid, l.title, p.display_name AS owner_display_name
               FROM shared_list_invites i
               JOIN shared_lists l ON l.id = i.list_id
               LEFT JOIN shared_user_profiles p ON p.uid = l.owner_uid
               WHERE i.token_hash = ?`,
            )
            .bind(tokenHash),
          db
            .prepare(
              `SELECT 1 AS flag
               FROM shared_list_members m
               JOIN shared_list_invites i ON i.list_id = m.list_id
               WHERE i.token_hash = ? AND m.uid = ? AND m.removed_at IS NULL`,
            )
            .bind(tokenHash, uid),
          db
            .prepare(
              `SELECT COUNT(*) AS cnt
               FROM shared_list_members m
               JOIN shared_list_invites i ON i.list_id = m.list_id
               WHERE i.token_hash = ? AND m.removed_at IS NULL`,
            )
            .bind(tokenHash),
        ])

        const inviteRow = res[0]?.results?.[0] as RawSharedInviteRow | undefined
        const listRow = res[1]?.results?.[0] as {
          id: string
          owner_uid: string
          title: string
          owner_display_name: string | null
        } | undefined
        if (!inviteRow || !listRow || inviteRow.list_deleted_at !== null)
          return { status: 'error', error: 'invite_invalid' }

        if (inviteRow.revoked_at !== null)
          return { status: 'error', error: 'invite_revoked' }
        if (inviteRow.expires_at <= nowIso)
          return { status: 'error', error: 'invite_expired' }

        const alreadyMember = Boolean(res[2]?.results?.[0])
        if (!alreadyMember && Number(inviteRow.use_count) >= Number(inviteRow.max_uses))
          return { status: 'error', error: 'invite_exhausted' }

        const memberCount = Number((res[3]?.results?.[0] as { cnt?: number } | undefined)?.cnt ?? 0)
        return {
          status: 'ok',
          preview: {
            listId: listRow.id,
            listTitle: listRow.title,
            ownerDisplayName: listRow.owner_display_name?.trim() || '清单发起人',
            memberCount,
            maxMembers: maxMembersPerList,
            alreadyMember,
            expiresAt: inviteRow.expires_at,
          },
        }
      })
    },

    async joinSharedInvite(input) {
      return guard(async () => {
        const attemptId = crypto.randomUUID()
        const cleanName = input.displayName.trim()

        const res = await db.batch([
          db
            .prepare(
              `INSERT INTO shared_user_profiles (uid, display_name, updated_at)
               VALUES (?, ?, ?)
               ON CONFLICT(uid) DO UPDATE SET
                 display_name = CASE
                   WHEN TRIM(shared_user_profiles.display_name) = '' THEN excluded.display_name
                   ELSE shared_user_profiles.display_name
                 END,
                 updated_at = excluded.updated_at`,
            )
            .bind(input.uid, cleanName, input.nowIso),
          db
            .prepare(
              `UPDATE shared_list_invites
               SET use_count = use_count + 1, last_attempt_id = ?
               WHERE token_hash = ?
                 AND revoked_at IS NULL
                 AND expires_at > ?
                 AND use_count < max_uses
                 AND EXISTS (
                   SELECT 1 FROM shared_lists l
                   WHERE l.id = shared_list_invites.list_id AND l.deleted_at IS NULL
                 )
                 AND NOT EXISTS (
                   SELECT 1 FROM shared_list_members m
                   WHERE m.list_id = shared_list_invites.list_id AND m.uid = ? AND m.removed_at IS NULL
                 )
                 AND (
                   SELECT COUNT(*) FROM shared_list_members m
                   WHERE m.list_id = shared_list_invites.list_id AND m.removed_at IS NULL
                 ) < ?
                 AND (
                   SELECT COUNT(*) FROM shared_list_members m
                   JOIN shared_lists l ON l.id = m.list_id
                   WHERE m.uid = ? AND m.removed_at IS NULL AND l.deleted_at IS NULL
                 ) < ?`,
            )
            .bind(
              attemptId,
              input.tokenHash,
              input.nowIso,
              input.uid,
              input.limits.maxMembersPerList,
              input.uid,
              input.limits.maxJoinedLists,
            ),
          db
            .prepare(
              `INSERT INTO shared_list_members (
                 list_id, uid, membership_instance_id, role, joined_at, removed_at, updated_at
               )
               SELECT i.list_id, ?, ?, 'editor', ?, NULL, ?
               FROM shared_list_invites i
               WHERE i.token_hash = ? AND i.last_attempt_id = ?
               ON CONFLICT(list_id, uid) DO UPDATE SET
                 membership_instance_id = excluded.membership_instance_id,
                 role = 'editor',
                 joined_at = excluded.joined_at,
                 removed_at = NULL,
                 updated_at = excluded.updated_at`,
            )
            .bind(
              input.uid,
              input.membershipInstanceId,
              input.nowIso,
              input.nowIso,
              input.tokenHash,
              attemptId,
            ),
          db
            .prepare(
              `UPDATE shared_lists
               SET list_revision = list_revision + 1, updated_at = ?
               WHERE id = (
                 SELECT list_id FROM shared_list_invites WHERE token_hash = ? AND last_attempt_id = ?
               )`,
            )
            .bind(input.nowIso, input.tokenHash, attemptId),
          db
            .prepare(
              `SELECT i.*, l.deleted_at AS list_deleted_at
               FROM shared_list_invites i
               LEFT JOIN shared_lists l ON l.id = i.list_id
               WHERE i.token_hash = ?`,
            )
            .bind(input.tokenHash),
          db
            .prepare(
              `SELECT m.role, m.removed_at
               FROM shared_list_members m
               JOIN shared_list_invites i ON i.list_id = m.list_id
               WHERE i.token_hash = ? AND m.uid = ?`,
            )
            .bind(input.tokenHash, input.uid),
          db
            .prepare(
              `SELECT COUNT(*) AS cnt
               FROM shared_list_members m
               JOIN shared_list_invites i ON i.list_id = m.list_id
               WHERE i.token_hash = ? AND m.removed_at IS NULL`,
            )
            .bind(input.tokenHash),
          db
            .prepare(
              `SELECT COUNT(*) AS cnt
               FROM shared_list_members m
               JOIN shared_lists l ON l.id = m.list_id
               WHERE m.uid = ? AND m.removed_at IS NULL AND l.deleted_at IS NULL`,
            )
            .bind(input.uid),
          db
            .prepare(
              `SELECT m.uid
               FROM shared_list_members m
               JOIN shared_list_invites i ON i.list_id = m.list_id
               WHERE i.token_hash = ? AND m.removed_at IS NULL
               ORDER BY m.uid ASC`,
            )
            .bind(input.tokenHash),
          db
            .prepare(
              `SELECT
                 l.id, l.owner_uid, l.title, CAST(l.list_revision AS TEXT) AS list_revision,
                 l.created_at, l.updated_at, l.deleted_at,
                 m.role, m.membership_instance_id,
                 (SELECT COUNT(*) FROM shared_tasks t WHERE t.list_id = l.id AND t.deleted_at IS NULL AND json_extract(t.value_json, '$.status') <> 'completed') AS active_task_count,
                 (SELECT COUNT(*) FROM shared_tasks t WHERE t.list_id = l.id AND t.deleted_at IS NULL AND json_extract(t.value_json, '$.status') = 'completed') AS completed_task_count,
                 (SELECT COUNT(*) FROM shared_list_members am WHERE am.list_id = l.id AND am.removed_at IS NULL) AS member_count
               FROM shared_lists l
               JOIN shared_list_invites i ON i.list_id = l.id
               JOIN shared_list_members m
                 ON m.list_id = l.id AND m.uid = ? AND m.removed_at IS NULL
               WHERE i.token_hash = ? AND l.deleted_at IS NULL`,
            )
            .bind(input.uid, input.tokenHash),
          db
            .prepare(
              `SELECT m.list_id, m.uid, m.role, p.display_name
               FROM shared_list_members m
               JOIN shared_list_invites i ON i.list_id = m.list_id
               LEFT JOIN shared_user_profiles p ON p.uid = m.uid
               WHERE i.token_hash = ? AND m.removed_at IS NULL
               ORDER BY CASE WHEN m.role = 'owner' THEN 0 ELSE 1 END, m.joined_at ASC, m.uid ASC
               LIMIT 5`,
            )
            .bind(input.tokenHash),
        ])

        const inviteRow = res[4]?.results?.[0] as RawSharedInviteRow | undefined
        if (!inviteRow || inviteRow.list_deleted_at !== null)
          return { status: 'error', error: 'invite_invalid' }

        if (inviteRow.revoked_at !== null)
          return { status: 'error', error: 'invite_revoked' }
        if (inviteRow.expires_at <= input.nowIso)
          return { status: 'error', error: 'invite_expired' }

        if (inviteRow.last_attempt_id === attemptId) {
          const summary = parseSummaryBatchResults(res[9]?.results, res[10]?.results)
          const notifyUids = ((res[8]?.results ?? []) as Array<{ uid: string }>).map(r => r.uid)
          return {
            status: 'joined',
            list: summary!,
            notifyUids,
          }
        }

        const memberRow = res[5]?.results?.[0] as { role: string, removed_at: string | null } | undefined
        if (memberRow && memberRow.removed_at === null) {
          const summary = parseSummaryBatchResults(res[9]?.results, res[10]?.results)
          return {
            status: 'already_member',
            list: summary!,
            notifyUids: [],
          }
        }

        if (Number(inviteRow.use_count) >= Number(inviteRow.max_uses))
          return { status: 'error', error: 'invite_exhausted' }

        const memberCount = Number((res[6]?.results?.[0] as { cnt?: number } | undefined)?.cnt ?? 0)
        if (memberCount >= input.limits.maxMembersPerList)
          return { status: 'error', error: 'list_member_limit_reached' }

        return { status: 'error', error: 'joined_list_limit_reached' }
      })
    },

    async removeSharedMember(uid, listId, targetUid, nowIso) {
      return guard(async () => {
        const effectiveTarget = targetUid === 'me'
          ? uid
          : targetUid
        const attemptId = crypto.randomUUID()

        const res = await db.batch([
          db
            .prepare(
              `SELECT uid FROM shared_list_members WHERE list_id = ? AND removed_at IS NULL ORDER BY uid ASC`,
            )
            .bind(listId),
          db
            .prepare(
              `UPDATE shared_list_members
               SET removed_at = ?, updated_at = ?, attempt_id = ?
               WHERE list_id = ? AND uid = ? AND removed_at IS NULL AND role <> 'owner'
                 AND EXISTS (SELECT 1 FROM shared_lists l WHERE l.id = ? AND l.deleted_at IS NULL)
                 AND EXISTS (
                   SELECT 1 FROM shared_list_members actor
                   WHERE actor.list_id = ? AND actor.uid = ? AND actor.removed_at IS NULL
                     AND (? = ? OR actor.role = 'owner')
                 )`,
            )
            .bind(
              nowIso,
              nowIso,
              attemptId,
              listId,
              effectiveTarget,
              listId,
              listId,
              uid,
              effectiveTarget,
              uid,
            ),
          db
            .prepare(
              `UPDATE shared_lists
               SET list_revision = list_revision + 1, updated_at = ?, attempt_id = ?
               WHERE id = ? AND deleted_at IS NULL
                 AND EXISTS (
                   SELECT 1 FROM shared_list_members t
                   WHERE t.list_id = ? AND t.uid = ? AND t.attempt_id = ?
                 )`,
            )
            .bind(nowIso, attemptId, listId, listId, effectiveTarget, attemptId),
          db
            .prepare(`SELECT id, deleted_at, attempt_id FROM shared_lists WHERE id = ?`)
            .bind(listId),
          db
            .prepare(`SELECT role FROM shared_list_members WHERE list_id = ? AND uid = ? AND removed_at IS NULL`)
            .bind(listId, uid),
          db
            .prepare(`SELECT role, removed_at FROM shared_list_members WHERE list_id = ? AND uid = ?`)
            .bind(listId, effectiveTarget),
          db
            .prepare(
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
                 )
                 AND EXISTS (SELECT 1 FROM shared_lists l WHERE l.id = ? AND l.attempt_id = ?)`,
            )
            .bind(listId, subtractDaysIso(nowIso, 90), listId, listId, attemptId),
        ])

        const listRow = res[3]?.results?.[0] as { id: string, deleted_at: string | null, attempt_id: string | null } | undefined
        const actor = res[4]?.results?.[0] as { role: string } | undefined
        if (!listRow || listRow.deleted_at !== null)
          return { status: 'forbidden', error: 'not_a_member' }

        if (listRow.attempt_id === attemptId) {
          const notifyUids = ((res[0]?.results ?? []) as Array<{ uid: string }>).map(r => r.uid)
          return { status: 'ok', notifyUids }
        }

        if (!actor)
          return { status: 'forbidden', error: 'not_a_member' }
        if (effectiveTarget !== uid && actor.role !== 'owner')
          return { status: 'forbidden', error: 'owner_required' }

        const targetRow = res[5]?.results?.[0] as { role: string, removed_at: string | null } | undefined
        if (!targetRow || targetRow.removed_at !== null)
          return { status: 'not_found' }
        if (targetRow.role === 'owner')
          return { status: 'bad_request', error: 'owner_cannot_leave' }

        return { status: 'not_found' }
      })
    },
  }
}
