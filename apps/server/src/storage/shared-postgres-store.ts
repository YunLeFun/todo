import type {
  SharedListSnapshot,
  SharedListStore,
  SharedListSummary,
  SharedTaskRecord,
} from '../shared/types.js'
import type { PgClientLike, PgPoolLike } from './postgres-store.js'
import { SharedStorageNotReadyError } from '../shared/types.js'
import { StoreBadRequestError, StoreUnavailableError } from '../todo/store.js'

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function createPostgresSharedStore(
  getPool: () => PgPoolLike | undefined,
): SharedListStore {
  async function runSharedFn<T = Record<string, unknown>>(
    uid: string,
    sql: string,
    args: unknown[],
    options?: { readOnlyRepeatable?: boolean },
  ): Promise<T> {
    const pool = getPool()
    if (!pool)
      throw new StoreUnavailableError('PostgreSQL 待办存储尚未配置')

    let value: unknown
    try {
      const client: PgClientLike = await pool.connect()
      try {
        await client.query(
          options?.readOnlyRepeatable
            ? 'begin transaction isolation level repeatable read read only'
            : 'begin',
        )
        await client.query('select set_config(\'yunlefun.todo_user\', $1, true)', [uid])
        const result = await client.query<{ result: unknown }>(sql, args)
        value = result.rows[0]?.result
        await client.query('commit')
      }
      catch (error) {
        await client.query('rollback').catch(() => undefined)
        client.release(true)
        throw error
      }
      client.release()
    }
    catch (error) {
      if (isPlainRecord(error)) {
        const code = String(error.code ?? '')
        if (code === '42883' || code === '42P01' || code === '42703')
          throw new SharedStorageNotReadyError()
        if (code === '22023' || code === '22P02')
          throw new StoreBadRequestError('无效的共享待办请求参数')
      }
      if (error instanceof SharedStorageNotReadyError || error instanceof StoreBadRequestError)
        throw error
      throw new StoreUnavailableError('PostgreSQL 共享待办数据库暂不可用')
    }

    return value as T
  }

  return {
    async upsertSharedProfile(uid, displayName, _nowIso, avatar) {
      return runSharedFn<{ displayName: string, avatarUrl: string | null, affectedUids: string[] }>(
        uid,
        'select todo_sync.shared_profile_upsert($1::text, $2::text, $3::boolean) as result',
        [
          displayName,
          avatar?.update ? avatar.url : null,
          Boolean(avatar?.update),
        ],
      )
    },

    async listSharedLists(uid) {
      return runSharedFn<SharedListSummary[]>(
        uid,
        'select todo_sync.shared_lists_inventory() as result',
        [],
        { readOnlyRepeatable: true },
      )
    },

    async createSharedList(input) {
      return runSharedFn(
        input.ownerUid,
        'select todo_sync.shared_list_create($1::uuid, $2::text, $3::text, $4::uuid, $5::integer, $6::integer, $7::text) as result',
        [
          input.id,
          input.title,
          input.ownerDisplayName,
          input.membershipInstanceId,
          input.limits.maxOwnedLists,
          input.limits.maxJoinedLists,
          input.ownerAvatarUrl ?? null,
        ],
      )
    },

    async updateSharedList(uid, listId, patch) {
      const updateGroupTags = patch.groupTags !== undefined
      return runSharedFn(
        uid,
        'select todo_sync.shared_list_update($1::uuid, $2::text, $3::boolean, $4::jsonb, $5::boolean) as result',
        [
          listId,
          patch.title ?? null,
          patch.allowCollaboratorDelete ?? null,
          updateGroupTags
            ? JSON.stringify(patch.groupTags)
            : null,
          updateGroupTags,
        ],
      )
    },

    async renameSharedListTag(uid, listId, input) {
      return runSharedFn(
        uid,
        'select todo_sync.shared_list_rename_tag($1::uuid, $2::text, $3::text) as result',
        [listId, input.fromTag, input.toTag],
      )
    },

    async deleteSharedList(uid, listId) {
      return runSharedFn(
        uid,
        'select todo_sync.shared_list_delete($1::uuid) as result',
        [listId],
      )
    },

    async getSharedListSnapshot(uid, listId, knownRevision) {
      return runSharedFn<
        | { status: 'ok', snapshot: SharedListSnapshot }
        | { status: 'not_modified', listRevision: string }
        | { status: 'forbidden', error: 'not_a_member' }
      >(
        uid,
        'select todo_sync.shared_list_snapshot($1::uuid, $2::text) as result',
        [listId, knownRevision ?? null],
        { readOnlyRepeatable: true },
      )
    },

    async applySharedTaskMutation(input) {
      return runSharedFn<
        | { status: 'ok', task: SharedTaskRecord, listRevision: string, notifyUids: string[] }
        | { status: 'forbidden', error: 'not_a_member' | 'forbidden_delete' }
        | {
          status: 'conflict'
          error: 'membership_changed' | 'version_conflict' | 'mutation_reused' | 'invalid_assignee' | 'list_task_limit_reached'
          task?: SharedTaskRecord | null
          listRevision?: string
        }
      >(
        input.actorUid,
        'select todo_sync.shared_task_apply($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::integer, $6::jsonb, $7::text, $8::integer) as result',
        [
          input.listId,
          input.membershipInstanceId,
          input.mutationId,
          input.taskId,
          input.expectedVersion,
          input.value === null
            ? null
            : JSON.stringify(input.value),
          input.requestHash,
          input.limits.maxTasksPerList,
        ],
      )
    },

    async createSharedInvite(input) {
      return runSharedFn(
        input.actorUid,
        'select todo_sync.shared_invite_create($1::uuid, $2::uuid, $3::text, $4::timestamptz, $5::integer, $6::integer) as result',
        [
          input.listId,
          input.inviteId,
          input.tokenHash,
          input.expiresAt,
          input.maxUses,
          input.limits.maxActiveInvitesPerList,
        ],
      )
    },

    async listSharedInvites(uid, listId) {
      return runSharedFn(
        uid,
        'select todo_sync.shared_invite_list($1::uuid) as result',
        [listId],
        { readOnlyRepeatable: true },
      )
    },

    async revokeSharedInvite(uid, listId, inviteId) {
      return runSharedFn(
        uid,
        'select todo_sync.shared_invite_revoke($1::uuid, $2::uuid) as result',
        [listId, inviteId],
      )
    },

    async previewSharedInvite(uid, tokenHash, _nowIso, maxMembersPerList) {
      return runSharedFn(
        uid,
        'select todo_sync.shared_invite_preview($1::text, $2::integer) as result',
        [tokenHash, maxMembersPerList],
        { readOnlyRepeatable: true },
      )
    },

    async joinSharedInvite(input) {
      return runSharedFn(
        input.uid,
        'select todo_sync.shared_invite_join($1::text, $2::text, $3::uuid, $4::integer, $5::integer, $6::text) as result',
        [
          input.tokenHash,
          input.displayName,
          input.membershipInstanceId,
          input.limits.maxMembersPerList,
          input.limits.maxJoinedLists,
          input.avatarUrl ?? null,
        ],
      )
    },

    async setSharedAdmin(uid, listId, targetUid, enabled, revision) {
      return runSharedFn(uid, 'select todo_sync.shared_member_admin($1::uuid, $2::text, $3::boolean, $4::text) as result', [listId, targetUid, enabled, revision])
    },

    async removeSharedMember(uid, listId, targetUid) {
      return runSharedFn(
        uid,
        'select todo_sync.shared_member_remove($1::uuid, $2::text) as result',
        [listId, targetUid],
      )
    },
  }
}
