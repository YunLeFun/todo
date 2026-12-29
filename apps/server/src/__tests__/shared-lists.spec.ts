import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { createServerApp } from '../app.js'
import { resolveServerConfig } from '../config.js'
import { createD1Store } from '../storage/d1-store.js'
import { createNodeSqliteStore, initNodeSqliteSchema } from '../storage/node-sqlite-store.js'
import { createD1TestDatabase } from './d1-shim.js'

const MIGRATION_INIT_SQL = readFileSync(
  fileURLToPath(new URL('../../migrations/0001_init.sql', import.meta.url).href),
  'utf8',
)
const MIGRATION_SHARED_SQL = readFileSync(
  fileURLToPath(new URL('../../migrations/0005_shared_lists.sql', import.meta.url).href),
  'utf8',
)
const MIGRATION_SHARED_COLLAB_DELETE_SQL = readFileSync(
  fileURLToPath(new URL('../../migrations/0006_shared_list_collaborator_delete.sql', import.meta.url).href),
  'utf8',
)
const MIGRATION_SHARED_AVATAR_SQL = readFileSync(
  fileURLToPath(new URL('../../migrations/0007_shared_profile_avatar.sql', import.meta.url).href),
  'utf8',
)
const MIGRATION_RENAME_TAGS_SQL = readFileSync(
  fileURLToPath(new URL('../../migrations/0008_rename_categories_to_tags.sql', import.meta.url).href),
  'utf8',
)
const MIGRATION_GROUP_TAGS_SQL = readFileSync(
  fileURLToPath(new URL('../../migrations/0009_shared_list_group_tags.sql', import.meta.url).href),
  'utf8',
)
const ADMIN_SQL = readFileSync(fileURLToPath(new URL('../../migrations/0010_shared_list_admin.sql', import.meta.url).href), 'utf8')
const CREATED_AT_SQL = readFileSync(fileURLToPath(new URL('../../migrations/0012_todo_record_created_at.sql', import.meta.url).href), 'utf8')
const ACTIVITY_SQL = readFileSync(fileURLToPath(new URL('../../migrations/0013_todo_last_activity.sql', import.meta.url).href), 'utf8')
const SHARED_ACTIVITY_SQL = readFileSync(fileURLToPath(new URL('../../migrations/0014_shared_task_last_activity.sql', import.meta.url).href), 'utf8')
const FULL_MIGRATION_SQL = `${MIGRATION_INIT_SQL}\n\n${MIGRATION_SHARED_SQL}\n\n${MIGRATION_SHARED_COLLAB_DELETE_SQL}\n\n${MIGRATION_SHARED_AVATAR_SQL}\n\n${MIGRATION_RENAME_TAGS_SQL}\n\n${MIGRATION_GROUP_TAGS_SQL}\n${ADMIN_SQL}\n${CREATED_AT_SQL}\n${ACTIVITY_SQL}\n${SHARED_ACTIVITY_SQL}`

interface TestAppOptions {
  driver: 'node-sqlite' | 'd1'
  includeSharedMigration?: boolean
  envOverrides?: Record<string, string>
  nowMs?: () => number
}

function makeSharedTestApp(options: TestAppOptions) {
  let currentMs = Date.parse('2026-12-14T01:00:00.000Z')
  const nowFn = options.nowMs ?? (() => currentMs)
  const sql = options.includeSharedMigration === false
    ? MIGRATION_INIT_SQL
    : FULL_MIGRATION_SQL

  const config = resolveServerConfig({
    AUTH_MODE: 'external',
    PUBLIC_ORIGIN: 'https://todo-api.example.com',
    CORS_ORIGINS: 'https://todo.example.com',
    WEB_CLIENT_IDS: 'todo-web',
    ...options.envOverrides,
  })

  let db: DatabaseSync
  const store = (() => {
    if (options.driver === 'node-sqlite') {
      db = new DatabaseSync(':memory:')
      initNodeSqliteSchema(db, sql)
      if (options.includeSharedMigration !== false) {
        // Verify repeated startup schema runs are idempotent across ALTER TABLE ADD COLUMN migrations.
        initNodeSqliteSchema(db, sql)
      }
      return createNodeSqliteStore(db)
    }
    const created = createD1TestDatabase(sql)
    db = created.db
    return createD1Store(created.d1)
  })()

  const app = createServerApp({
    config,
    store,
    now: nowFn,
    sseHeartbeatMs: 60_000,
    authVerifier: {
      async verifyAccessToken(token, requiredScope) {
        const [uid, scopeMode = 'rw'] = token.split('.')
        const scopes = scopeMode === 'ro'
          ? ['openid', 'profile', 'todos:read']
          : [
              'openid',
              'profile',
              'todos:read',
              'todos:write',
            ]
        if (!scopes.includes(requiredScope)) {
          const { AuthVerificationError } = await import('../auth/types.js')
          throw new AuthVerificationError(403, 'insufficient_scope', '权限范围不足')
        }
        return {
          uid,
          clientId: 'todo-web',
          scopes,
        }
      },
    },
  })

  return {
    app,
    store,
    db,
    advanceMs: (delta: number) => {
      currentMs += delta
    },
    cleanup: () => db.close(),
  }
}

function authHeaders(token: string, extra?: Record<string, string>) {
  return {
    Authorization: `Bearer ${token}`,
    ...extra,
  }
}

function jsonHeaders(token: string, extra?: Record<string, string>) {
  return {
    'Authorization': `Bearer ${token}`,
    'Content-Type': 'application/json',
    ...extra,
  }
}

describe.each(['node-sqlite', 'd1'] as const)('shared lists protocol (%s)', (driver) => {
  it('enforces auth scopes, CORS If-None-Match/ETag, and Yunle-Todo-Subject header discipline', async () => {
    const { app, cleanup } = makeSharedTestApp({ driver })
    try {
      // Unauthenticated request has no Yunle-Todo-Subject
      const unauth = await app.request('/v1/shared-lists')
      expect(unauth.status).toBe(401)
      expect(unauth.headers.get('Yunle-Todo-Subject')).toBeNull()

      // CORS preflight allows If-None-Match and exposes ETag
      const preflight = await app.request('/v1/shared-lists/00000000-0000-4000-8000-000000000001/snapshot', {
        method: 'OPTIONS',
        headers: {
          'Origin': 'https://todo.example.com',
          'Access-Control-Request-Method': 'GET',
          'Access-Control-Request-Headers': 'Authorization, If-None-Match',
        },
      })
      expect(preflight.status).toBe(204)
      expect(preflight.headers.get('Yunle-Todo-Subject')).toBeNull()
      expect(preflight.headers.get('Access-Control-Allow-Headers')).toContain('If-None-Match')
      expect(preflight.headers.get('Access-Control-Expose-Headers')).toContain('ETag')

      // Read-only token cannot mutate or create lists
      const roCreate = await app.request('/v1/shared-lists', {
        method: 'POST',
        headers: jsonHeaders('alice-user-token-001.ro'),
        body: JSON.stringify({ title: 'Project A' }),
      })
      expect(roCreate.status).toBe(403)

      const roList = await app.request('/v1/shared-lists', {
        headers: authHeaders('alice-user-token-001.ro'),
      })
      expect(roList.status).toBe(200)
      expect(roList.headers.get('Yunle-Todo-Subject')).toBe('alice-user-token-001')
    }
    finally {
      cleanup()
    }
  })

  it('supports list creation idempotency, invite flow, role guards, anti-accidental-delete, and snapshot 304', async () => {
    const { app, cleanup } = makeSharedTestApp({ driver })
    const alice = 'alice-uid-00000001'
    const bob = 'bob-uid-000000002'
    const charlie = 'charlie-uid-00003'
    try {
      const listId = '11111111-1111-4111-8111-111111111111'
      const createRes = await app.request('/v1/shared-lists', {
        method: 'POST',
        headers: jsonHeaders(alice),
        body: JSON.stringify({ id: listId, title: '官网改版待办', displayName: 'Alice' }),
      })
      expect(createRes.status).toBe(201)
      const createdBody = await createRes.json() as { list: { id: string, membershipInstanceId: string, listRevision: string, role: string } }
      expect(createdBody.list.id).toBe(listId)
      expect(createdBody.list.role).toBe('owner')

      // Retry same list ID by same owner is idempotent (200)
      const retryCreate = await app.request('/v1/shared-lists', {
        method: 'POST',
        headers: jsonHeaders(alice),
        body: JSON.stringify({ id: listId, title: '官网改版待办', displayName: 'Alice' }),
      })
      expect(retryCreate.status).toBe(200)

      // Different user using same list ID gets 409 list_id_conflict
      const conflictCreate = await app.request('/v1/shared-lists', {
        method: 'POST',
        headers: jsonHeaders(bob),
        body: JSON.stringify({ id: listId, title: 'Hijack', displayName: 'Bob' }),
      })
      expect(conflictCreate.status).toBe(409)
      expect((await conflictCreate.json() as { error: string }).error).toBe('list_id_conflict')

      // Non-member cannot read snapshot
      const nonMemberSnap = await app.request(`/v1/shared-lists/${listId}/snapshot`, {
        headers: authHeaders(bob),
      })
      expect(nonMemberSnap.status).toBe(403)
      expect((await nonMemberSnap.json() as { error: string }).error).toBe('not_a_member')

      // Create invite (owner only)
      const inviteRes = await app.request(`/v1/shared-lists/${listId}/invites`, {
        method: 'POST',
        headers: jsonHeaders(alice),
        body: JSON.stringify({ expiresInHours: 24, maxUses: 5 }),
      })
      expect(inviteRes.status).toBe(201)
      const { token } = await inviteRes.json() as { invite: { id: string }, token: string }

      // Preview never consumes a use
      const previewRes1 = await app.request('/v1/shared-invites/preview', {
        method: 'POST',
        headers: jsonHeaders(bob),
        body: JSON.stringify({ token }),
      })
      expect(previewRes1.status).toBe(200)
      const previewData = await previewRes1.json() as { listTitle: string, ownerDisplayName: string, alreadyMember: boolean }
      expect(previewData.listTitle).toBe('官网改版待办')
      expect(previewData.ownerDisplayName).toBe('Alice')
      expect(previewData.alreadyMember).toBe(false)

      const invitesBeforeJoin = await app.request(`/v1/shared-lists/${listId}/invites`, {
        headers: authHeaders(alice),
      })
      expect((await invitesBeforeJoin.json() as { invites: Array<{ useCount: number }> }).invites[0].useCount).toBe(0)

      // Owner joining own invite preserves owner role & consumes 0 uses
      const ownerSelfJoin = await app.request('/v1/shared-invites/join', {
        method: 'POST',
        headers: jsonHeaders(alice),
        body: JSON.stringify({ token, displayName: 'Alice' }),
      })
      expect(ownerSelfJoin.status).toBe(200)
      const ownerJoinData = await ownerSelfJoin.json() as { status: string, list: { role: string } }
      expect(ownerJoinData.status).toBe('already_member')
      expect(ownerJoinData.list.role).toBe('owner')

      // Bob joins as editor
      const bobJoin = await app.request('/v1/shared-invites/join', {
        method: 'POST',
        headers: jsonHeaders(bob),
        body: JSON.stringify({ token, displayName: 'Bob' }),
      })
      expect(bobJoin.status).toBe(200)
      const bobJoinBody = await bobJoin.json() as { status: string, list: { membershipInstanceId: string, role: string } }
      expect(bobJoinBody.status).toBe('joined')
      expect(bobJoinBody.list.role).toBe('editor')

      // Editor cannot rename, delete list, or create invites
      const editorRename = await app.request(`/v1/shared-lists/${listId}`, {
        method: 'PATCH',
        headers: jsonHeaders(bob),
        body: JSON.stringify({ title: 'Bob Renamed' }),
      })
      expect(editorRename.status).toBe(403)
      expect((await editorRename.json() as { error: string }).error).toBe('owner_required')

      // Alice creates a task
      const aliceTaskId = '22222222-2222-4222-8222-222222222222'
      const aliceMut = await app.request(`/v1/shared-lists/${listId}/mutations`, {
        method: 'POST',
        headers: jsonHeaders(alice),
        body: JSON.stringify({
          mutationId: '33333333-3333-4333-8333-333333333331',
          taskId: aliceTaskId,
          membershipInstanceId: createdBody.list.membershipInstanceId,
          expectedVersion: 0,
          value: { title: '准备上线文案', status: 'inProgress', assigneeUid: bob },
        }),
      })
      expect(aliceMut.status).toBe(200)

      // Bob edits Alice's task (mark completed) -> succeeds & sets completedByUid = bob
      const bobComplete = await app.request(`/v1/shared-lists/${listId}/mutations`, {
        method: 'POST',
        headers: jsonHeaders(bob),
        body: JSON.stringify({
          mutationId: '33333333-3333-4333-8333-333333333332',
          taskId: aliceTaskId,
          membershipInstanceId: bobJoinBody.list.membershipInstanceId,
          expectedVersion: 1,
          value: { title: '准备上线文案', status: 'completed', assigneeUid: bob },
        }),
      })
      expect(bobComplete.status).toBe(200)
      const completedPayload = await bobComplete.json() as { task: { version: number, completedByUid: string, completedAt: string }, listRevision: string }
      expect(completedPayload.task.completedByUid).toBe(bob)
      expect(completedPayload.task.completedAt).toBeTruthy()

      // Bob (editor) CANNOT delete Alice's task -> 403 forbidden_delete
      const bobDeleteAlice = await app.request(`/v1/shared-lists/${listId}/mutations`, {
        method: 'POST',
        headers: jsonHeaders(bob),
        body: JSON.stringify({
          mutationId: '33333333-3333-4333-8333-333333333333',
          taskId: aliceTaskId,
          membershipInstanceId: bobJoinBody.list.membershipInstanceId,
          expectedVersion: 2,
          value: null,
        }),
      })
      expect(bobDeleteAlice.status).toBe(403)
      expect((await bobDeleteAlice.json() as { error: string }).error).toBe('forbidden_delete')

      // Bob creates & deletes his own task -> succeeds
      const bobTaskId = '22222222-2222-4222-8222-222222222223'
      const bobCreateOwn = await app.request(`/v1/shared-lists/${listId}/mutations`, {
        method: 'POST',
        headers: jsonHeaders(bob),
        body: JSON.stringify({
          mutationId: '33333333-3333-4333-8333-333333333334',
          taskId: bobTaskId,
          membershipInstanceId: bobJoinBody.list.membershipInstanceId,
          expectedVersion: 0,
          value: { title: 'Bob 自己提的测试项', status: 'notStarted' },
        }),
      })
      expect(bobCreateOwn.status).toBe(200)

      const bobDeleteOwn = await app.request(`/v1/shared-lists/${listId}/mutations`, {
        method: 'POST',
        headers: jsonHeaders(bob),
        body: JSON.stringify({
          mutationId: '33333333-3333-4333-8333-333333333335',
          taskId: bobTaskId,
          membershipInstanceId: bobJoinBody.list.membershipInstanceId,
          expectedVersion: 1,
          value: null,
        }),
      })
      expect(bobDeleteOwn.status).toBe(200)

      // Terminal tombstone: cannot update or recreate deleted task
      const resurrect = await app.request(`/v1/shared-lists/${listId}/mutations`, {
        method: 'POST',
        headers: jsonHeaders(alice),
        body: JSON.stringify({
          mutationId: '33333333-3333-4333-8333-333333333336',
          taskId: bobTaskId,
          membershipInstanceId: createdBody.list.membershipInstanceId,
          expectedVersion: 0,
          value: { title: 'Resurrect', status: 'notStarted' },
        }),
      })
      expect(resurrect.status).toBe(409)
      expect((await resurrect.json() as { error: string }).error).toBe('version_conflict')

      // Snapshot ETag / If-None-Match 304 negotiation
      const snap1 = await app.request(`/v1/shared-lists/${listId}/snapshot`, {
        headers: authHeaders(bob),
      })
      expect(snap1.status).toBe(200)
      const etag = snap1.headers.get('ETag')
      expect(etag).toBeTruthy()

      const snap304 = await app.request(`/v1/shared-lists/${listId}/snapshot`, {
        headers: authHeaders(bob, { 'If-None-Match': etag! }),
      })
      expect(snap304.status).toBe(304)
      expect(snap304.headers.get('Yunle-Todo-Subject')).toBe(bob)
      expect(snap304.headers.get('ETag')).toBe(etag)

      // Profile displayName update advances listRevision and invalidates 304
      const profileRes = await app.request('/v1/shared-lists/me/profile', {
        method: 'PUT',
        headers: jsonHeaders(alice),
        body: JSON.stringify({ displayName: 'Alice Lin' }),
      })
      expect(profileRes.status).toBe(200)

      const snapAfterProfile = await app.request(`/v1/shared-lists/${listId}/snapshot`, {
        headers: authHeaders(bob, { 'If-None-Match': etag! }),
      })
      expect(snapAfterProfile.status).toBe(200)
      const snapAfterProfileJson = await snapAfterProfile.json() as { members: Array<{ uid: string, displayName: string }> }
      expect(snapAfterProfileJson.members.find(m => m.uid === alice)?.displayName).toBe('Alice Lin')

      // Personal sync & export MUST contain zero shared records
      const personalSync = await app.request('/v1/todos/sync?cursor=0&limit=100', {
        headers: authHeaders(alice),
      })
      expect((await personalSync.json() as { records: unknown[] }).records).toEqual([])
      const personalExport = await app.request('/v1/todos/export', {
        headers: authHeaders(bob),
      })
      expect((await personalExport.json() as { records: unknown[] }).records).toEqual([])

      // Owner cannot leave
      const ownerLeave = await app.request(`/v1/shared-lists/${listId}/members/me`, {
        method: 'DELETE',
        headers: authHeaders(alice),
      })
      expect(ownerLeave.status).toBe(400)
      expect((await ownerLeave.json() as { error: string }).error).toBe('owner_cannot_leave')

      // Charlie cannot inspect deleted/non-member
      const charlieSnap = await app.request(`/v1/shared-lists/${listId}/snapshot`, {
        headers: authHeaders(charlie),
      })
      expect(charlieSnap.status).toBe(403)
    }
    finally {
      cleanup()
    }
  })

  it('rejects non-allowlisted fields, HTML bodies, recurrence, attachments, and javascript URLs', async () => {
    const { app, cleanup } = makeSharedTestApp({ driver })
    const alice = 'alice-uid-val-0001'
    try {
      const listRes = await app.request('/v1/shared-lists', {
        method: 'POST',
        headers: jsonHeaders(alice),
        body: JSON.stringify({ title: '校验测试清单', displayName: 'Alice' }),
      })
      const { list } = await listRes.json() as { list: { id: string, membershipInstanceId: string } }

      const invalidPayloads = [
        {
          title: 't',
          status: 'notStarted',
          recurrence: {
            pattern: { type: 'daily' },
          },
        },
        {
          title: 't',
          status: 'notStarted',
          additionalReminders: [
            { id: 'rem-2', dateTime: '2027-01-14T18:30:00', timeZone: 'Asia/Shanghai' },
          ],
        },
        { title: 't', status: 'notStarted', myDayDate: '2026-12-14' },
        { title: 't', status: 'notStarted', attachments: [] },
        { title: 't', status: 'notStarted', sortOrder: 1 },
        {
          title: 't',
          status: 'notStarted',
          body: { content: '<script>alert(1)</script>', contentType: 'html' },
        },
        {
          title: 't',
          status: 'notStarted',
          linkedResources: [
            { webUrl: 'javascript:alert(1)' },
          ],
        },
      ]

      for (const badValue of invalidPayloads) {
        const res = await app.request(`/v1/shared-lists/${list.id}/mutations`, {
          method: 'POST',
          headers: jsonHeaders(alice),
          body: JSON.stringify({
            mutationId: crypto.randomUUID(),
            taskId: crypto.randomUUID(),
            membershipInstanceId: list.membershipInstanceId,
            expectedVersion: 0,
            value: badValue,
          }),
        })
        expect(res.status).toBe(400)
      }
    }
    finally {
      cleanup()
    }
  })

  it('handles concurrency, membershipInstanceId isolation, rejoin receipt isolation, and close-vs-mutation', async () => {
    const { app, cleanup } = makeSharedTestApp({
      driver,
      envOverrides: {
        TODO_SHARED_MAX_MEMBERS_PER_LIST: '2',
      },
    })
    const alice = 'alice-conc-00001'
    const bob = 'bob-conc-0000002'
    const charlie = 'charlie-conc-003'
    try {
      const listRes = await app.request('/v1/shared-lists', {
        method: 'POST',
        headers: jsonHeaders(alice),
        body: JSON.stringify({ title: '并发抢名额清单', displayName: 'Alice' }),
      })
      const { list } = await listRes.json() as { list: { id: string, membershipInstanceId: string } }

      const inviteRes = await app.request(`/v1/shared-lists/${list.id}/invites`, {
        method: 'POST',
        headers: jsonHeaders(alice),
        body: JSON.stringify({ maxUses: 10 }),
      })
      const { token } = await inviteRes.json() as { token: string }

      // Parallel final-seat join: maxMembersPerList=2 means only 1 of Bob & Charlie can join!
      const [resBob, resCharlie] = await Promise.all([
        app.request('/v1/shared-invites/join', {
          method: 'POST',
          headers: jsonHeaders(bob),
          body: JSON.stringify({ token, displayName: 'Bob' }),
        }),
        app.request('/v1/shared-invites/join', {
          method: 'POST',
          headers: jsonHeaders(charlie),
          body: JSON.stringify({ token, displayName: 'Charlie' }),
        }),
      ])
      const statuses = [resBob.status, resCharlie.status].sort()
      expect(statuses).toEqual([200, 409])

      const winnerUid = resBob.status === 200
        ? bob
        : charlie
      const winnerBody = await (resBob.status === 200
        ? resBob
        : resCharlie).json() as { list: { membershipInstanceId: string } }

      // Duplicate mutationId replay succeeds; same mutationId with different value -> 409 mutation_reused
      const taskId = '44444444-4444-4444-8444-444444444444'
      const mutId = '55555555-5555-4555-8555-555555555555'
      const firstMut = await app.request(`/v1/shared-lists/${list.id}/mutations`, {
        method: 'POST',
        headers: jsonHeaders(winnerUid),
        body: JSON.stringify({
          mutationId: mutId,
          taskId,
          membershipInstanceId: winnerBody.list.membershipInstanceId,
          expectedVersion: 0,
          value: { title: 'Winner task', status: 'notStarted' },
        }),
      })
      expect(firstMut.status).toBe(200)

      const replayMut = await app.request(`/v1/shared-lists/${list.id}/mutations`, {
        method: 'POST',
        headers: jsonHeaders(winnerUid),
        body: JSON.stringify({
          mutationId: mutId,
          taskId,
          membershipInstanceId: winnerBody.list.membershipInstanceId,
          expectedVersion: 0,
          value: { title: 'Winner task', status: 'notStarted' },
        }),
      })
      expect(replayMut.status).toBe(200)

      const reusedMut = await app.request(`/v1/shared-lists/${list.id}/mutations`, {
        method: 'POST',
        headers: jsonHeaders(winnerUid),
        body: JSON.stringify({
          mutationId: mutId,
          taskId,
          membershipInstanceId: winnerBody.list.membershipInstanceId,
          expectedVersion: 0,
          value: { title: 'Different title', status: 'notStarted' },
        }),
      })
      expect(reusedMut.status).toBe(409)
      expect((await reusedMut.json() as { error: string }).error).toBe('mutation_reused')

      // Remove winner -> winner immediately gets 403 not_a_member even for replay of mutId!
      const removeRes = await app.request(`/v1/shared-lists/${list.id}/members/${winnerUid}`, {
        method: 'DELETE',
        headers: authHeaders(alice),
      })
      expect(removeRes.status).toBe(200)

      const removedReplay = await app.request(`/v1/shared-lists/${list.id}/mutations`, {
        method: 'POST',
        headers: jsonHeaders(winnerUid),
        body: JSON.stringify({
          mutationId: mutId,
          taskId,
          membershipInstanceId: winnerBody.list.membershipInstanceId,
          expectedVersion: 0,
          value: { title: 'Winner task', status: 'notStarted' },
        }),
      })
      expect(removedReplay.status).toBe(403)
      expect((await removedReplay.json() as { error: string }).error).toBe('not_a_member')

      // Rejoin winner -> gets NEW membershipInstanceId; old membershipInstanceId returns 409 membership_changed
      const rejoinRes = await app.request('/v1/shared-invites/join', {
        method: 'POST',
        headers: jsonHeaders(winnerUid),
        body: JSON.stringify({ token, displayName: 'Winner Again' }),
      })
      expect(rejoinRes.status).toBe(200)
      const rejoinBody = await rejoinRes.json() as { list: { membershipInstanceId: string } }
      expect(rejoinBody.list.membershipInstanceId).not.toBe(winnerBody.list.membershipInstanceId)

      const staleTenureMut = await app.request(`/v1/shared-lists/${list.id}/mutations`, {
        method: 'POST',
        headers: jsonHeaders(winnerUid),
        body: JSON.stringify({
          mutationId: mutId,
          taskId,
          membershipInstanceId: winnerBody.list.membershipInstanceId,
          expectedVersion: 1,
          value: { title: 'Stale tenure write', status: 'notStarted' },
        }),
      })
      expect(staleTenureMut.status).toBe(409)
      expect((await staleTenureMut.json() as { error: string }).error).toBe('membership_changed')

      // Close (soft-delete) list -> blocks both mutation and receipt replay with 403 not_a_member
      const closeRes = await app.request(`/v1/shared-lists/${list.id}`, {
        method: 'DELETE',
        headers: authHeaders(alice),
      })
      expect(closeRes.status).toBe(200)

      const closedMut = await app.request(`/v1/shared-lists/${list.id}/mutations`, {
        method: 'POST',
        headers: jsonHeaders(alice),
        body: JSON.stringify({
          mutationId: crypto.randomUUID(),
          taskId: crypto.randomUUID(),
          membershipInstanceId: list.membershipInstanceId,
          expectedVersion: 0,
          value: { title: 'After close', status: 'notStarted' },
        }),
      })
      expect(closedMut.status).toBe(403)
      expect((await closedMut.json() as { error: string }).error).toBe('not_a_member')
    }
    finally {
      cleanup()
    }
  })

  it('enforces invite error precedence, rate limiting, operational caps, and 503 when unmigrated', async () => {
    const { app, cleanup, advanceMs } = makeSharedTestApp({
      driver,
      envOverrides: {
        TODO_SHARED_MAX_TASKS_PER_LIST: '1',
        TODO_SHARED_MAX_ACTIVE_INVITES_PER_LIST: '1',
      },
    })
    const alice = 'alice-cap-000001'
    const bob = 'bob-cap-00000002'
    try {
      const listRes = await app.request('/v1/shared-lists', {
        method: 'POST',
        headers: jsonHeaders(alice),
        body: JSON.stringify({ title: '上限与邀请测试', displayName: 'Alice' }),
      })
      const { list } = await listRes.json() as { list: { id: string, membershipInstanceId: string } }

      // Create 1 task (hits maxTasksPerList = 1)
      const t1 = '66666666-6666-4666-8666-666666666661'
      expect((await app.request(`/v1/shared-lists/${list.id}/mutations`, {
        method: 'POST',
        headers: jsonHeaders(alice),
        body: JSON.stringify({
          mutationId: crypto.randomUUID(),
          taskId: t1,
          membershipInstanceId: list.membershipInstanceId,
          expectedVersion: 0,
          value: { title: 'Task 1', status: 'notStarted' },
        }),
      })).status).toBe(200)

      // 2nd create blocked -> 409 list_task_limit_reached
      const overCapCreate = await app.request(`/v1/shared-lists/${list.id}/mutations`, {
        method: 'POST',
        headers: jsonHeaders(alice),
        body: JSON.stringify({
          mutationId: crypto.randomUUID(),
          taskId: crypto.randomUUID(),
          membershipInstanceId: list.membershipInstanceId,
          expectedVersion: 0,
          value: { title: 'Task 2', status: 'notStarted' },
        }),
      })
      expect(overCapCreate.status).toBe(409)
      expect((await overCapCreate.json() as { error: string }).error).toBe('list_task_limit_reached')

      // Editing & deleting existing task at cap MUST still succeed
      const editAtCap = await app.request(`/v1/shared-lists/${list.id}/mutations`, {
        method: 'POST',
        headers: jsonHeaders(alice),
        body: JSON.stringify({
          mutationId: crypto.randomUUID(),
          taskId: t1,
          membershipInstanceId: list.membershipInstanceId,
          expectedVersion: 1,
          value: { title: 'Task 1 Updated', status: 'completed' },
        }),
      })
      expect(editAtCap.status).toBe(200)

      // Invite limit & precedence: active invite cap = 1
      const inv1Res = await app.request(`/v1/shared-lists/${list.id}/invites`, {
        method: 'POST',
        headers: jsonHeaders(alice),
        body: JSON.stringify({ expiresInHours: 1, maxUses: 1 }),
      })
      expect(inv1Res.status).toBe(201)
      const inv1 = await inv1Res.json() as { invite: { id: string }, token: string }

      const invOverCap = await app.request(`/v1/shared-lists/${list.id}/invites`, {
        method: 'POST',
        headers: jsonHeaders(alice),
        body: JSON.stringify({}),
      })
      expect(invOverCap.status).toBe(409)
      expect((await invOverCap.json() as { error: string }).error).toBe('invite_limit_reached')

      // Invalid token -> 404 invite_invalid
      const badPreview = await app.request('/v1/shared-invites/preview', {
        method: 'POST',
        headers: jsonHeaders(bob),
        body: JSON.stringify({ token: 'aaaaaaaaaaaaaaaaaaaa_nonexistent' }),
      })
      expect(badPreview.status).toBe(404)

      // Exhaust invite (maxUses = 1) -> Bob joins, then Charlie gets 410 invite_exhausted, Bob still gets already_member
      const bobJoin = await app.request('/v1/shared-invites/join', {
        method: 'POST',
        headers: jsonHeaders(bob),
        body: JSON.stringify({ token: inv1.token, displayName: 'Bob' }),
      })
      expect(bobJoin.status).toBe(200)

      const exhaustedPreview = await app.request('/v1/shared-invites/preview', {
        method: 'POST',
        headers: jsonHeaders('charlie-cap-0003'),
        body: JSON.stringify({ token: inv1.token }),
      })
      expect(exhaustedPreview.status).toBe(410)
      expect((await exhaustedPreview.json() as { error: string }).error).toBe('invite_exhausted')

      const bobAgainPreview = await app.request('/v1/shared-invites/preview', {
        method: 'POST',
        headers: jsonHeaders(bob),
        body: JSON.stringify({ token: inv1.token }),
      })
      expect(bobAgainPreview.status).toBe(200)
      expect((await bobAgainPreview.json() as { alreadyMember: boolean }).alreadyMember).toBe(true)

      // Expire invite -> 410 invite_expired
      advanceMs(2 * 3600 * 1000)
      const expiredPreview = await app.request('/v1/shared-invites/preview', {
        method: 'POST',
        headers: jsonHeaders(bob),
        body: JSON.stringify({ token: inv1.token }),
      })
      expect(expiredPreview.status).toBe(410)
      expect((await expiredPreview.json() as { error: string }).error).toBe('invite_expired')

      // Revoke invite -> 410 invite_revoked (precedes expired)
      const revokeRes = await app.request(`/v1/shared-lists/${list.id}/invites/${inv1.invite.id}`, {
        method: 'DELETE',
        headers: authHeaders(alice),
      })
      expect(revokeRes.status).toBe(200)
      const revokedPreview = await app.request('/v1/shared-invites/preview', {
        method: 'POST',
        headers: jsonHeaders(bob),
        body: JSON.stringify({ token: inv1.token }),
      })
      expect(revokedPreview.status).toBe(410)
      expect((await revokedPreview.json() as { error: string }).error).toBe('invite_revoked')

      // Rate limit on invite preview (>20/min) -> 429 + Retry-After
      for (let i = 0; i < 20; i += 1) {
        const res = await app.request('/v1/shared-invites/preview', {
          method: 'POST',
          headers: jsonHeaders('rate-limit-uid-01'),
          body: JSON.stringify({ token: inv1.token }),
        })
        if (res.status === 429) {
          expect(res.headers.get('Retry-After')).toBeTruthy()
          return
        }
      }
      const throttled = await app.request('/v1/shared-invites/preview', {
        method: 'POST',
        headers: jsonHeaders('rate-limit-uid-01'),
        body: JSON.stringify({ token: inv1.token }),
      })
      expect(throttled.status).toBe(429)
      expect(throttled.headers.get('Retry-After')).toBeTruthy()
    }
    finally {
      cleanup()
    }
  })

  it('returns 503 shared_storage_not_ready when shared tables are not yet migrated', async () => {
    const { app, cleanup } = makeSharedTestApp({ driver, includeSharedMigration: false })
    try {
      const res = await app.request('/v1/shared-lists', {
        headers: authHeaders('alice-unmigrated-01'),
      })
      expect(res.status).toBe(503)
      expect((await res.json() as { error: string }).error).toBe('shared_storage_not_ready')
    }
    finally {
      cleanup()
    }
  })

  it('publishes content-free shared_lists_changed SSE notifications to active members', async () => {
    const { app, cleanup } = makeSharedTestApp({ driver })
    const alice = 'alice-sse-000001'
    const bob = 'bob-sse-00000002'
    try {
      const listRes = await app.request('/v1/shared-lists', {
        method: 'POST',
        headers: jsonHeaders(alice),
        body: JSON.stringify({ title: 'Secret Project Title', displayName: 'Alice' }),
      })
      const { list } = await listRes.json() as { list: { id: string, membershipInstanceId: string } }
      const inviteRes = await app.request(`/v1/shared-lists/${list.id}/invites`, {
        method: 'POST',
        headers: jsonHeaders(alice),
        body: JSON.stringify({}),
      })
      const { token } = await inviteRes.json() as { token: string }
      await app.request('/v1/shared-invites/join', {
        method: 'POST',
        headers: jsonHeaders(bob),
        body: JSON.stringify({ token, displayName: 'Bob' }),
      })

      const sseRes = await app.request('/v1/todos/events', {
        headers: authHeaders(bob),
      })
      expect(sseRes.status).toBe(200)
      const reader = sseRes.body!.getReader()
      const decoder = new TextDecoder()

      const firstChunk = decoder.decode((await reader.read()).value)
      expect(firstChunk).toContain('event: connected')

      await app.request(`/v1/shared-lists/${list.id}/mutations`, {
        method: 'POST',
        headers: jsonHeaders(alice),
        body: JSON.stringify({
          mutationId: crypto.randomUUID(),
          taskId: crypto.randomUUID(),
          membershipInstanceId: list.membershipInstanceId,
          expectedVersion: 0,
          value: { title: 'Confidential Task Name', status: 'notStarted' },
        }),
      })

      const secondChunk = decoder.decode((await reader.read()).value)
      expect(secondChunk).toContain('event: shared_lists_changed')
      expect(secondChunk).not.toContain('Secret Project Title')
      expect(secondChunk).not.toContain('Confidential Task Name')
      expect(secondChunk).not.toContain(list.id)
      await reader.cancel()
    }
    finally {
      cleanup()
    }
  })

  if (driver === 'd1') {
    it('rolls back entire D1 batch if receipt insert raises a constraint error', async () => {
      const { app, db, cleanup } = makeSharedTestApp({ driver: 'd1' })
      const alice = 'alice-d1-rollback-1'
      try {
        const listRes = await app.request('/v1/shared-lists', {
          method: 'POST',
          headers: jsonHeaders(alice),
          body: JSON.stringify({ title: 'D1 原子回滚测试', displayName: 'Alice' }),
        })
        const { list } = await listRes.json() as { list: { id: string, membershipInstanceId: string } }

        // Install trigger that aborts receipt insertion to simulate constraint failure inside db.batch().
        db.exec(`
          CREATE TRIGGER fail_shared_receipt_insert
          BEFORE INSERT ON shared_mutations
          BEGIN
            SELECT RAISE(ABORT, 'simulated_receipt_failure');
          END;
        `)

        const mutRes = await app.request(`/v1/shared-lists/${list.id}/mutations`, {
          method: 'POST',
          headers: jsonHeaders(alice),
          body: JSON.stringify({
            mutationId: crypto.randomUUID(),
            taskId: crypto.randomUUID(),
            membershipInstanceId: list.membershipInstanceId,
            expectedVersion: 0,
            value: { title: 'Must rollback', status: 'notStarted' },
          }),
        })
        expect(mutRes.status).toBe(503)

        const taskCount = Number((db.prepare(`SELECT COUNT(*) AS cnt FROM shared_tasks WHERE list_id = ?`).get(list.id) as { cnt: number }).cnt)
        const listRev = Number((db.prepare(`SELECT list_revision AS rev FROM shared_lists WHERE id = ?`).get(list.id) as { rev: number }).rev)
        expect(taskCount).toBe(0)
        expect(listRev).toBe(1)
      }
      finally {
        cleanup()
      }
    })

    it('D1 snapshot 304 gates payload queries to zero rows and profile upsert advances revision without TOCTOU loss', async () => {
      const created = createD1TestDatabase(FULL_MIGRATION_SQL)
      const stmtSql = new WeakMap<object, string>()
      const queriesSeen: Array<{ sql: string, rowCount: number }> = []
      const instrumentedD1 = {
        prepare(sql: string) {
          const stmt = created.d1.prepare(sql)
          stmtSql.set(stmt as unknown as object, sql)
          const origBind = stmt.bind.bind(stmt)
          return Object.assign(stmt, {
            bind(...args: unknown[]) {
              const bound = origBind(...args)
              stmtSql.set(bound as unknown as object, sql)
              return bound
            },
          })
        },
        async batch<T = unknown>(stmts: Array<ReturnType<typeof created.d1.prepare>>) {
          const results = await created.d1.batch<T>(stmts)
          for (let i = 0; i < stmts.length; i++) {
            queriesSeen.push({
              sql: stmtSql.get(stmts[i] as unknown as object) ?? '',
              rowCount: results[i]?.results?.length ?? 0,
            })
          }
          return results
        },
      }
      const store = createD1Store(instrumentedD1 as unknown as Parameters<typeof createD1Store>[0])
      try {
        const listId = 'aaaaaaaa-1111-4111-8111-111111111111'
        const memberInst = 'bbbbbbbb-2222-4222-8222-222222222222'
        const limits = {
          maxOwnedLists: 20,
          maxJoinedLists: 50,
          maxMembersPerList: 20,
          maxTasksPerList: 300,
          maxActiveInvitesPerList: 5,
        }
        const createdRes = await store.createSharedList({
          id: listId,
          title: 'D1 304 Gate Test',
          ownerUid: 'u-d1-1',
          ownerDisplayName: 'Alice',
          membershipInstanceId: memberInst,
          nowIso: '2026-12-14T00:00:00.000Z',
          limits,
        })
        expect(createdRes.status).toBe('created')
        if (createdRes.status === 'created')
          expect(createdRes.list).toBeTruthy()

        await store.applySharedTaskMutation({
          listId,
          actorUid: 'u-d1-1',
          membershipInstanceId: memberInst,
          mutationId: 'cccccccc-3333-4333-8333-333333333333',
          taskId: 'dddddddd-4444-4444-8444-444444444444',
          expectedVersion: 0,
          value: { title: 'Heavy payload task', status: 'notStarted' },
          requestHash: 'hash-1',
          nowIso: '2026-12-14T00:01:00.000Z',
          limits,
        })

        // Snapshot 304 must read 0 rows from shared_tasks in batch.
        queriesSeen.length = 0
        const snap304 = await store.getSharedListSnapshot('u-d1-1', listId, '2')
        expect(snap304.status).toBe('not_modified')
        const taskRead = queriesSeen.find(q => q.sql.includes('FROM shared_tasks'))
        expect(taskRead).toBeDefined()
        expect(taskRead?.rowCount).toBe(0)

        // Sequential & concurrent/overlapping profile changes always bump listRevision when name differs
        const beforeSnap = await store.getSharedListSnapshot('u-d1-1', listId, null)
        expect(beforeSnap.status).toBe('ok')
        const revBefore = beforeSnap.status === 'ok'
          ? Number(beforeSnap.snapshot.list.listRevision)
          : 0
        await Promise.all([
          store.upsertSharedProfile('u-d1-1', 'Bob', '2026-12-14T00:02:00.000Z'),
          store.upsertSharedProfile('u-d1-1', 'Alice', '2026-12-14T00:03:00.000Z'),
        ])
        const afterSnap = await store.getSharedListSnapshot('u-d1-1', listId, null)
        expect(afterSnap.status).toBe('ok')
        const revAfter = afterSnap.status === 'ok'
          ? Number(afterSnap.snapshot.list.listRevision)
          : 0
        // If Save A ("Bob") won first and Save B ("Alice") ran second, both changed from prior value -> revBefore + 2;
        // if Save B ("Alice") won first (same as existing "Alice") and Save A ("Bob") ran second -> revBefore + 1. Never 0!
        expect(revAfter).toBeGreaterThanOrEqual(revBefore + 1)

        // Verify D1 snapshot profile query uses indexed lookup instead of scanning shared_user_profiles
        queriesSeen.length = 0
        await store.getSharedListSnapshot('u-d1-1', listId, null)
        const profileQuerySql = queriesSeen.find(q => q.sql.includes('JOIN shared_user_profiles p ON p.uid = refs.ref_uid'))?.sql
        expect(profileQuerySql).toBeDefined()
        const explainRows = created.db.prepare(`EXPLAIN QUERY PLAN ${profileQuerySql}`).all(
          listId,
          listId,
          listId,
          listId,
          listId,
          listId,
          'u-d1-1',
        ) as Array<{ detail?: string }>
        const details = explainRows.map(r => r.detail ?? '').join('\n')
        expect(details).not.toMatch(/SCAN\s+p\b/i)
      }
      finally {
        created.db.close()
      }
    })
  }

  it('rejects duplicate trimmed checklist IDs, honors RFC 9110 If-None-Match tags/*, and purges child rows on dissolve', async () => {
    const { app, db, cleanup } = makeSharedTestApp({ driver })
    const alice = 'alice-edge-000001'
    const charlie = 'charlie-edge-0002'
    try {
      const listRes = await app.request('/v1/shared-lists', {
        method: 'POST',
        headers: jsonHeaders(alice),
        body: JSON.stringify({ title: 'Edge Fixes', displayName: 'Alice' }),
      })
      const { list } = await listRes.json() as { list: { id: string, membershipInstanceId: string, listRevision: string } }

      // Duplicate checklist ID after trimming -> 400
      const dupChecklist = await app.request(`/v1/shared-lists/${list.id}/mutations`, {
        method: 'POST',
        headers: jsonHeaders(alice),
        body: JSON.stringify({
          mutationId: crypto.randomUUID(),
          taskId: crypto.randomUUID(),
          membershipInstanceId: list.membershipInstanceId,
          expectedVersion: 0,
          value: {
            title: 'Task',
            status: 'notStarted',
            checklistItems: [
              { id: 'step-1', displayName: 'A', isChecked: false },
              { id: ' step-1 ', displayName: 'B', isChecked: false },
            ],
          },
        }),
      })
      expect(dupChecklist.status).toBe(400)

      // NUL byte in note or title -> 400 (consistent with PG text validation)
      const nulNote = await app.request(`/v1/shared-lists/${list.id}/mutations`, {
        method: 'POST',
        headers: jsonHeaders(alice),
        body: JSON.stringify({
          mutationId: crypto.randomUUID(),
          taskId: crypto.randomUUID(),
          membershipInstanceId: list.membershipInstanceId,
          expectedVersion: 0,
          value: {
            title: 'Task',
            status: 'notStarted',
            body: { content: 'bad\u0000text', contentType: 'text' },
          },
        }),
      })
      expect(nulNote.status).toBe(400)

      // Multi-tag If-None-Match (beyond 16 tags) & quoted "*" vs unquoted *
      const tagsBeyond16 = [
        ...Array.from({ length: 19 }, (_, idx) => `"${900 + idx}"`),
        `W/"${list.listRevision}"`,
      ].join(', ')
      const tag20Match = await app.request(`/v1/shared-lists/${list.id}/snapshot`, {
        headers: authHeaders(alice, { 'If-None-Match': tagsBeyond16 }),
      })
      expect(tag20Match.status).toBe(304)

      const quotedStar200 = await app.request(`/v1/shared-lists/${list.id}/snapshot`, {
        headers: authHeaders(alice, { 'If-None-Match': '"*"' }),
      })
      expect(quotedStar200.status).toBe(200)

      const wildcard304 = await app.request(`/v1/shared-lists/${list.id}/snapshot`, {
        headers: authHeaders(alice, { 'If-None-Match': '*' }),
      })
      expect(wildcard304.status).toBe(304)

      // Non-member with * STILL receives 403, not 304
      const nonMemberWildcard = await app.request(`/v1/shared-lists/${list.id}/snapshot`, {
        headers: authHeaders(charlie, { 'If-None-Match': '*' }),
      })
      expect(nonMemberWildcard.status).toBe(403)

      // Add a task, delete it, then replay original create mutation -> returns original listRevision (NOT current listRevision)
      const replayTaskId = crypto.randomUUID()
      const replayMutId = crypto.randomUUID()
      const createTaskRes = await app.request(`/v1/shared-lists/${list.id}/mutations`, {
        method: 'POST',
        headers: jsonHeaders(alice),
        body: JSON.stringify({
          mutationId: replayMutId,
          taskId: replayTaskId,
          membershipInstanceId: list.membershipInstanceId,
          expectedVersion: 0,
          value: { title: 'Purge me', status: 'notStarted' },
        }),
      })
      expect(createTaskRes.status).toBe(200)
      const createTaskBody = await createTaskRes.json() as { task: { version: number }, listRevision: string }

      const delTaskRes = await app.request(`/v1/shared-lists/${list.id}/mutations`, {
        method: 'POST',
        headers: jsonHeaders(alice),
        body: JSON.stringify({
          mutationId: crypto.randomUUID(),
          taskId: replayTaskId,
          membershipInstanceId: list.membershipInstanceId,
          expectedVersion: createTaskBody.task.version,
          value: null,
        }),
      })
      expect(delTaskRes.status).toBe(200)

      const replayedCreate = await app.request(`/v1/shared-lists/${list.id}/mutations`, {
        method: 'POST',
        headers: jsonHeaders(alice),
        body: JSON.stringify({
          mutationId: replayMutId,
          taskId: replayTaskId,
          membershipInstanceId: list.membershipInstanceId,
          expectedVersion: 0,
          value: { title: 'Purge me', status: 'notStarted' },
        }),
      })
      expect(replayedCreate.status).toBe(200)
      const replayedBody = await replayedCreate.json() as { listRevision: string }
      expect(replayedBody.listRevision).toBe(createTaskBody.listRevision)

      // Invite -> then delete the list and confirm child rows are physically purged
      await app.request(`/v1/shared-lists/${list.id}/invites`, {
        method: 'POST',
        headers: jsonHeaders(alice),
        body: JSON.stringify({}),
      })

      const delRes = await app.request(`/v1/shared-lists/${list.id}`, {
        method: 'DELETE',
        headers: authHeaders(alice),
      })
      expect(delRes.status).toBe(200)

      const tasksLeft = Number((db.prepare(`SELECT COUNT(*) AS cnt FROM shared_tasks WHERE list_id = ?`).get(list.id) as { cnt: number }).cnt)
      const mutsLeft = Number((db.prepare(`SELECT COUNT(*) AS cnt FROM shared_mutations WHERE list_id = ?`).get(list.id) as { cnt: number }).cnt)
      const invitesLeft = Number((db.prepare(`SELECT COUNT(*) AS cnt FROM shared_list_invites WHERE list_id = ?`).get(list.id) as { cnt: number }).cnt)
      expect(tasksLeft).toBe(0)
      expect(mutsLeft).toBe(0)
      expect(invitesLeft).toBe(0)
    }
    finally {
      cleanup()
    }
  })

  if (driver === 'node-sqlite') {
    it('SQLite listSharedLists reads inventory and member previews from a single consistent snapshot', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'yunle-shared-snap-'))
      const dbPath = join(dir, 'test.sqlite')
      const db1 = new DatabaseSync(dbPath)
      const db2 = new DatabaseSync(dbPath)
      try {
        db1.exec('PRAGMA journal_mode = WAL')
        db1.exec('PRAGMA busy_timeout = 5000')
        db2.exec('PRAGMA busy_timeout = 5000')
        initNodeSqliteSchema(db1, FULL_MIGRATION_SQL)
        const store1 = createNodeSqliteStore(db1)
        const store2 = createNodeSqliteStore(db2)

        const limits = {
          maxOwnedLists: 20,
          maxJoinedLists: 50,
          maxMembersPerList: 20,
          maxTasksPerList: 300,
          maxActiveInvitesPerList: 5,
        }
        const listId = 'eeeeeeee-5555-4555-8555-555555555555'
        await store1.createSharedList({
          id: listId,
          title: 'Snapshot Consistency',
          ownerUid: 'owner-1',
          ownerDisplayName: 'Owner',
          membershipInstanceId: crypto.randomUUID(),
          nowIso: '2026-12-14T00:00:00.000Z',
          limits,
        })
        const createdInvite = await store1.createSharedInvite({
          listId,
          actorUid: 'owner-1',
          inviteId: crypto.randomUUID(),
          tokenHash: 'hash-snap-cons',
          expiresAt: '2026-12-21T00:00:00.000Z',
          maxUses: 5,
          nowIso: '2026-12-14T00:00:00.000Z',
          limits,
        })
        expect(createdInvite.status).toBe('ok')
        const joined = await store1.joinSharedInvite({
          tokenHash: 'hash-snap-cons',
          uid: 'bob-1',
          displayName: 'Bob',
          membershipInstanceId: crypto.randomUUID(),
          nowIso: '2026-12-14T00:01:00.000Z',
          limits,
        })
        expect(joined.status).toBe('joined')

        // Hook db2.prepare to simulate db1 committing removal of bob-1 and adding charlie-1
        // strictly between Query 1 (inventory rows) and Query 2 (member previews) on db2!
        let interleaved = false
        const origPrepare = db2.prepare.bind(db2)
        const patchedPrepare = ((sql: string) => {
          const stmt = origPrepare(sql)
          if (sql.includes('FROM shared_list_members m') && sql.includes('LEFT JOIN shared_user_profiles p')) {
            const origAll = stmt.all.bind(stmt)
            stmt.all = ((...args: unknown[]) => {
              if (!interleaved) {
                interleaved = true
                db1.prepare(`UPDATE shared_list_members SET removed_at = '2026-12-14T00:02:00.000Z' WHERE list_id = ? AND uid = 'bob-1'`).run(listId)
                db1.prepare(
                  `INSERT INTO shared_list_members (list_id, uid, membership_instance_id, role, joined_at, removed_at, updated_at)
                   VALUES (?, 'charlie-1', ?, 'editor', '2026-12-14T00:02:00.000Z', NULL, '2026-12-14T00:02:00.000Z')`,
                ).run(listId, crypto.randomUUID())
              }
              return origAll(...(args as Parameters<typeof origAll>))
            }) as typeof stmt.all
          }
          return stmt
        }) as typeof db2.prepare
        db2.prepare = patchedPrepare

        const inv = await store2.listSharedLists('bob-1')
        expect(interleaved).toBe(true)
        expect(inv).toHaveLength(1)
        // Because store2 holds a read snapshot across both queries, it MUST see bob-1 and NEVER charlie-1!
        expect(inv[0]!.membersPreview.map(m => m.uid)).toContain('bob-1')
        expect(inv[0]!.membersPreview.map(m => m.uid)).not.toContain('charlie-1')
      }
      finally {
        db1.close()
        db2.close()
        rmSync(dir, { recursive: true, force: true })
      }
    })
  }

  it('supports shared task tags normalization, omitted preserve, explicit [] clear, and strict validation', async () => {
    const { app, cleanup } = makeSharedTestApp({ driver })
    try {
      const owner = 'owner-cat-1.rw.token1234'
      const listId = 'ffffffff-6666-4666-8666-666666666666'
      const createListRes = await app.request('/v1/shared-lists', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${owner}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: listId, title: '共享标签清单' }),
      })
      expect(createListRes.status).toBe(201)
      const { list } = await createListRes.json() as { list: { membershipInstanceId: string } }

      const taskId = 'ffffffff-6666-4666-8666-666666666601'
      // Rejects legacy categories field on pure tags endpoint
      const legacyFieldRes = await app.request(`/v1/shared-lists/${listId}/mutations`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${owner}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: crypto.randomUUID(),
          taskId,
          membershipInstanceId: list.membershipInstanceId,
          expectedVersion: 0,
          value: {
            title: '旧字段被拒绝',
            status: 'notStarted',
            categories: ['Work'],
          },
        }),
      })
      expect(legacyFieldRes.status).toBe(400)

      // Create with raw tags including ＃ # prefix, NFC/NFD, and case duplicates
      const createRes = await app.request(`/v1/shared-lists/${listId}/mutations`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${owner}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: crypto.randomUUID(),
          taskId,
          membershipInstanceId: list.membershipInstanceId,
          expectedVersion: 0,
          value: {
            title: '共享标签任务',
            status: 'notStarted',
            tags: [
              '＃ #Work',
              'work',
              'Cafe\u0301',
              'café',
              '蓝色类别',
            ],
          },
        }),
      })
      expect(createRes.status).toBe(200)
      const createdBody = await createRes.json() as { task: { version: number, value: { tags?: string[] } } }
      expect(createdBody.task.value.tags).toEqual(['Work', 'Café', '蓝色类别'])

      // Omitting tags on update preserves existing tags
      const omitMutId = crypto.randomUUID()
      const omitRes = await app.request(`/v1/shared-lists/${listId}/mutations`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${owner}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: omitMutId,
          taskId,
          membershipInstanceId: list.membershipInstanceId,
          expectedVersion: createdBody.task.version,
          value: {
            title: '省略标签改标题',
            status: 'notStarted',
          },
        }),
      })
      expect(omitRes.status).toBe(200)
      const omittedBody = await omitRes.json() as { task: { version: number, value: { tags?: string[] } } }
      expect(omittedBody.task.value.tags).toEqual(['Work', 'Café', '蓝色类别'])

      // Explicit tags: [] clears tags and omits key from stored/returned value
      const clearMutId = crypto.randomUUID()
      const clearRes = await app.request(`/v1/shared-lists/${listId}/mutations`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${owner}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: clearMutId,
          taskId,
          membershipInstanceId: list.membershipInstanceId,
          expectedVersion: omittedBody.task.version,
          value: {
            title: '显式清空标签',
            status: 'notStarted',
            tags: [],
          },
        }),
      })
      expect(clearRes.status).toBe(200)
      const clearedBody = await clearRes.json() as { task: { version: number, value: Record<string, unknown> } }
      expect('tags' in clearedBody.task.value).toBe(false)

      // Reusing clearMutId with omitted tags (preserve vs clear) MUST fail with 409 mutation_reused
      const reusedMismatchRes = await app.request(`/v1/shared-lists/${listId}/mutations`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${owner}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: clearMutId,
          taskId,
          membershipInstanceId: list.membershipInstanceId,
          expectedVersion: omittedBody.task.version,
          value: {
            title: '显式清空标签',
            status: 'notStarted',
          },
        }),
      })
      expect(reusedMismatchRes.status).toBe(409)
      expect((await reusedMismatchRes.json() as { error: string }).error).toBe('mutation_reused')

      // Exact replay of clearMutId succeeds
      const replayClearRes = await app.request(`/v1/shared-lists/${listId}/mutations`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${owner}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: clearMutId,
          taskId,
          membershipInstanceId: list.membershipInstanceId,
          expectedVersion: omittedBody.task.version,
          value: {
            title: '显式清空标签',
            status: 'notStarted',
            tags: [],
          },
        }),
      })
      expect(replayClearRes.status).toBe(200)
      const replayClearBody = await replayClearRes.json() as { task: { version: number } }

      // Validation errors: >10, >32 code points, empty normalized, unpaired surrogate, NUL
      for (const badTags of [
        Array.from({ length: 11 }, (_, i) => `t${i}`),
        [
          'a'.repeat(33),
        ],
        ['###'],
        ['bad\uD800'],
        ['bad\u0000'],
      ]) {
        const badRes = await app.request(`/v1/shared-lists/${listId}/mutations`, {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${owner}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            mutationId: crypto.randomUUID(),
            taskId: crypto.randomUUID(),
            membershipInstanceId: list.membershipInstanceId,
            expectedVersion: 0,
            value: {
              title: '校验失败任务',
              status: 'notStarted',
              tags: badTags,
            },
          }),
        })
        expect(badRes.status).toBe(400)
      }

      // Replay of a near-limit update without tags returns original receipt
      // even if a later edit added tags that would push old-note+new-tags > 32 KiB.
      const replayNearMutId = crypto.randomUUID()
      const nearLimitValue = {
        title: '临界大小旧版写入',
        status: 'notStarted' as const,
        body: {
          content: 'n'.repeat(19_800),
          contentType: 'text' as const,
        },
        checklistItems: Array.from({ length: 23 }, (_, idx) => ({
          id: `s-${idx}`,
          displayName: 's'.repeat(500),
          isChecked: false,
        })),
      }
      const replayNearRes = await app.request(`/v1/shared-lists/${listId}/mutations`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${owner}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: replayNearMutId,
          taskId,
          membershipInstanceId: list.membershipInstanceId,
          expectedVersion: replayClearBody.task.version,
          value: nearLimitValue,
        }),
      })
      expect(replayNearRes.status).toBe(200)
      const nearBody = await replayNearRes.json() as { task: { version: number } }

      const shrinkAndTagRes = await app.request(`/v1/shared-lists/${listId}/mutations`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${owner}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: crypto.randomUUID(),
          taskId,
          membershipInstanceId: list.membershipInstanceId,
          expectedVersion: nearBody.task.version,
          value: {
            title: '缩减正文并加标签',
            status: 'notStarted',
            body: { content: 'short', contentType: 'text' },
            tags: Array.from({ length: 10 }, (_, idx) => `${'长'.repeat(28)}${idx}`),
          },
        }),
      })
      expect(shrinkAndTagRes.status).toBe(200)

      const replayAfterTagRes = await app.request(`/v1/shared-lists/${listId}/mutations`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${owner}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: replayNearMutId,
          taskId,
          membershipInstanceId: list.membershipInstanceId,
          expectedVersion: replayClearBody.task.version,
          value: nearLimitValue,
        }),
      })
      expect(replayAfterTagRes.status).toBe(200)
      const replayReceipt = await replayAfterTagRes.json() as { task: { version: number, value: { title: string } } }
      expect(replayReceipt.task.version).toBe(nearBody.task.version)
      expect(replayReceipt.task.value.title).toBe('临界大小旧版写入')
    }
    finally {
      cleanup()
    }
  })

  it('migrates legacy categories JSON key to tags idempotently in 0008_rename_categories_to_tags.sql', async () => {
    const pre0008Sql = `${MIGRATION_INIT_SQL}\n\n${MIGRATION_SHARED_SQL}\n\n${MIGRATION_SHARED_COLLAB_DELETE_SQL}\n\n${MIGRATION_SHARED_AVATAR_SQL}`
    const db = new DatabaseSync(':memory:')
    initNodeSqliteSchema(db, pre0008Sql)

    const nowIso = '2026-12-14T00:00:00.000Z'
    db.prepare(
      `INSERT INTO todo_records (uid, id, kind, version, value_json, list_id, updated_at, deleted_at, change_seq)
       VALUES (?, ?, 'task', 1, ?, NULL, ?, NULL, 1)`,
    ).run('u-mig', 'aaaaaaaa-1111-4111-8111-111111111111', JSON.stringify({
      title: '历史个人任务',
      status: 'notStarted',
      categories: ['Work', '重要'],
    }), nowIso)

    db.prepare(
      `INSERT INTO shared_lists (id, owner_uid, title, list_revision, created_at, updated_at)
       VALUES (?, ?, '历史共享清单', 1, ?, ?)`,
    ).run('bbbbbbbb-1111-4111-8111-111111111111', 'u-mig', nowIso, nowIso)

    db.prepare(
      `INSERT INTO shared_tasks (list_id, id, version, value_json, created_by_uid, updated_by_uid, created_at, updated_at)
       VALUES (?, ?, 1, ?, ?, ?, ?, ?)`,
    ).run(
      'bbbbbbbb-1111-4111-8111-111111111111',
      'cccccccc-1111-4111-8111-111111111111',
      JSON.stringify({
        title: '历史共享任务',
        status: 'notStarted',
        categories: ['Bug', '前端'],
      }),
      'u-mig',
      'u-mig',
      nowIso,
      nowIso,
    )

    // Run 0008 twice to verify idempotency
    initNodeSqliteSchema(db, MIGRATION_RENAME_TAGS_SQL)
    initNodeSqliteSchema(db, MIGRATION_RENAME_TAGS_SQL)

    const personalRow = db.prepare(`SELECT value_json FROM todo_records WHERE id = ?`).get('aaaaaaaa-1111-4111-8111-111111111111') as { value_json: string }
    const personalVal = JSON.parse(personalRow.value_json) as Record<string, unknown>
    expect(personalVal.tags).toEqual(['Work', '重要'])
    expect('categories' in personalVal).toBe(false)

    const sharedRow = db.prepare(`SELECT value_json FROM shared_tasks WHERE id = ?`).get('cccccccc-1111-4111-8111-111111111111') as { value_json: string }
    const sharedVal = JSON.parse(sharedRow.value_json) as Record<string, unknown>
    expect(sharedVal.tags).toEqual(['Bug', '前端'])
    expect('categories' in sharedVal).toBe(false)

    db.close()
  })

  it('supports owner-configurable allowCollaboratorDelete for deleting owner completed tasks', async () => {
    const { app, cleanup } = makeSharedTestApp({ driver })
    try {
      const owner = 'u-owner-del-000001'
      const editor = 'u-editor-del-000002'
      const listId = crypto.randomUUID()

      const createRes = await app.request('/v1/shared-lists', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${owner}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: listId, title: '协作删除权限清单', displayName: 'Owner' }),
      })
      expect(createRes.status).toBe(201)
      const { list } = await createRes.json() as {
        list: { id: string, membershipInstanceId: string, allowCollaboratorDelete: boolean, listRevision: string }
      }
      expect(list.allowCollaboratorDelete).toBe(false)

      const invRes = await app.request(`/v1/shared-lists/${listId}/invites`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${owner}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ maxUses: 3 }),
      })
      const { token } = await invRes.json() as { token: string }
      const joinRes = await app.request('/v1/shared-invites/join', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${editor}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, displayName: 'Editor' }),
      })
      expect(joinRes.status).toBe(200)
      const joined = await joinRes.json() as { list: { membershipInstanceId: string } }

      // Owner creates two completed tasks
      const t1 = crypto.randomUUID()
      const t2 = crypto.randomUUID()
      for (const tid of [t1, t2]) {
        const r = await app.request(`/v1/shared-lists/${listId}/mutations`, {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${owner}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            mutationId: crypto.randomUUID(),
            taskId: tid,
            membershipInstanceId: list.membershipInstanceId,
            expectedVersion: 0,
            value: { title: `已完成任务 ${tid.slice(0, 4)}`, status: 'completed' },
          }),
        })
        expect(r.status).toBe(200)
      }

      // Editor cannot delete owner's task while allowCollaboratorDelete === false
      const deniedRes = await app.request(`/v1/shared-lists/${listId}/mutations`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${editor}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: crypto.randomUUID(),
          taskId: t1,
          membershipInstanceId: joined.list.membershipInstanceId,
          expectedVersion: 1,
          value: null,
        }),
      })
      expect(deniedRes.status).toBe(403)
      expect((await deniedRes.json() as { error: string }).error).toBe('forbidden_delete')

      const adminSnapshot = async () => (await app.request(`/v1/shared-lists/${listId}/snapshot`, {
        headers: { Authorization: `Bearer ${editor}` },
      })).json() as Promise<{ list: { isAdmin: boolean, listRevision: string }, members: { uid: string, isAdmin: boolean }[], tasks: { id: string, canDelete: boolean }[] }>
      const setAdmin = (listRevision: string, isAdmin: boolean, actor = owner, target = editor) => app.request(`/v1/shared-lists/${listId}/members/${target}`, {
        method: 'PATCH',
        headers: { 'Authorization': `Bearer ${actor}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ isAdmin, listRevision }),
      })
      const beforeAdmin = await adminSnapshot()
      expect(beforeAdmin.tasks.find(t => t.id === t1)?.canDelete).toBe(false)
      expect((await setAdmin(beforeAdmin.list.listRevision, true, editor, 'other')).status).toBe(403)
      expect((await setAdmin(beforeAdmin.list.listRevision, true)).status).toBe(200)
      expect((await setAdmin(beforeAdmin.list.listRevision, false)).status).toBe(409)
      const delegated = await adminSnapshot()
      expect(delegated.list.isAdmin).toBe(true)
      expect(delegated.members.find(m => m.uid === editor)?.isAdmin).toBe(true)
      expect(delegated.tasks.find(t => t.id === t1)?.canDelete).toBe(true)
      expect((await setAdmin(delegated.list.listRevision, true, editor, 'other')).status).toBe(403)
      expect((await app.request(`/v1/shared-lists/${listId}/invites`, {
        headers: { Authorization: `Bearer ${editor}` },
      })).status).toBe(200)
      expect((await setAdmin(delegated.list.listRevision, false)).status).toBe(200)
      expect((await adminSnapshot()).list.isAdmin).toBe(false)

      // Editor cannot toggle allowCollaboratorDelete
      const editorPatch = await app.request(`/v1/shared-lists/${listId}`, {
        method: 'PATCH',
        headers: { 'Authorization': `Bearer ${editor}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ allowCollaboratorDelete: true }),
      })
      expect(editorPatch.status).toBe(403)
      expect((await editorPatch.json() as { error: string }).error).toBe('owner_required')

      // Invalid PATCH body returns 400
      const invalidPatch = await app.request(`/v1/shared-lists/${listId}`, {
        method: 'PATCH',
        headers: { 'Authorization': `Bearer ${owner}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
      expect(invalidPatch.status).toBe(400)

      const badTypePatch = await app.request(`/v1/shared-lists/${listId}`, {
        method: 'PATCH',
        headers: { 'Authorization': `Bearer ${owner}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ allowCollaboratorDelete: 'yes' }),
      })
      expect(badTypePatch.status).toBe(400)

      // Owner enables allowCollaboratorDelete
      const enablePatch = await app.request(`/v1/shared-lists/${listId}`, {
        method: 'PATCH',
        headers: { 'Authorization': `Bearer ${owner}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ allowCollaboratorDelete: true }),
      })
      expect(enablePatch.status).toBe(200)
      const enabledBody = await enablePatch.json() as {
        list: { allowCollaboratorDelete: boolean, listRevision: string, title: string }
      }
      expect(enabledBody.list.allowCollaboratorDelete).toBe(true)
      expect(enabledBody.list.title).toBe('协作删除权限清单')
      expect(Number(enabledBody.list.listRevision)).toBeGreaterThan(Number(list.listRevision))

      const snapEnabled = await app.request(`/v1/shared-lists/${listId}/snapshot`, {
        headers: { Authorization: `Bearer ${editor}` },
      })
      expect(snapEnabled.status).toBe(200)
      const snapEnabledBody = await snapEnabled.json() as { list: { allowCollaboratorDelete: boolean } }
      expect(snapEnabledBody.list.allowCollaboratorDelete).toBe(true)

      // Editor can now delete t1
      const allowedDel = await app.request(`/v1/shared-lists/${listId}/mutations`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${editor}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: crypto.randomUUID(),
          taskId: t1,
          membershipInstanceId: joined.list.membershipInstanceId,
          expectedVersion: 1,
          value: null,
        }),
      })
      expect(allowedDel.status).toBe(200)

      // Owner disables allowCollaboratorDelete again -> editor cannot delete t2
      const disablePatch = await app.request(`/v1/shared-lists/${listId}`, {
        method: 'PATCH',
        headers: { 'Authorization': `Bearer ${owner}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ allowCollaboratorDelete: false }),
      })
      expect(disablePatch.status).toBe(200)
      expect((await disablePatch.json() as { list: { allowCollaboratorDelete: boolean } }).list.allowCollaboratorDelete).toBe(false)

      const deniedAgain = await app.request(`/v1/shared-lists/${listId}/mutations`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${editor}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: crypto.randomUUID(),
          taskId: t2,
          membershipInstanceId: joined.list.membershipInstanceId,
          expectedVersion: 1,
          value: null,
        }),
      })
      expect(deniedAgain.status).toBe(403)
      expect((await deniedAgain.json() as { error: string }).error).toBe('forbidden_delete')
      expect((await setAdmin((await adminSnapshot()).list.listRevision, true)).status).toBe(200)
      const adminDelete = await app.request(`/v1/shared-lists/${listId}/mutations`, {
        method: 'POST',
        headers: jsonHeaders(editor),
        body: JSON.stringify({
          mutationId: crypto.randomUUID(),
          taskId: t2,
          membershipInstanceId: joined.list.membershipInstanceId,
          expectedVersion: 1,
          value: null,
        }),
      })
      expect(adminDelete.status).toBe(200)

      const other = 'u-member-third-0003'
      const join = (uid: string) => app.request(`/v1/shared-invites/join`, {
        method: 'POST',
        headers: jsonHeaders(uid),
        body: JSON.stringify({ token, displayName: 'Member' }),
      })
      const remove = (uid: string) => app.request(`/v1/shared-lists/${listId}/members/${uid}`, {
        method: 'DELETE',
        headers: authHeaders(editor),
      })
      expect((await join(other)).status).toBe(200)
      expect((await setAdmin((await adminSnapshot()).list.listRevision, true, owner, other)).status).toBe(200)
      expect((await remove(other)).status).toBe(403)
      expect((await setAdmin((await adminSnapshot()).list.listRevision, false, owner, other)).status).toBe(200)
      expect((await remove(owner)).status).toBe(403)
      expect((await remove(other)).status).toBe(200)
      expect((await remove(other)).status).toBe(404)
      expect((await remove('me')).status).toBe(200)
      expect((await join(editor)).status).toBe(200)
      expect((await adminSnapshot()).list.isAdmin).toBe(false)
    }
    finally {
      cleanup()
    }
  })

  it('stores, validates, preserves, clears, and propagates member avatarUrl across profiles, lists, snapshots, and invite previews', async () => {
    const { app, cleanup } = makeSharedTestApp({ driver })
    const owner = 'avatar-owner-uid-01'
    const editor = 'avatar-editor-uid-02'
    const ownerAvatar = 'https://api.yunle.fun/v1/avatars/owner.webp'
    const ownerUpdatedAvatar = 'https://api.yunle.fun/v1/avatars/owner-v2.webp'
    const editorAvatar = 'https://api.yunle.fun/v1/avatars/editor.webp'

    try {
      // Reject unsafe or oversized avatar URLs
      const invalidAvatarUrls = [
        'javascript:alert(1)',
        'cloud://env.bucket/avatars/a.png',
        'http://example.com/avatar.png',
        'https://user:pass@api.yunle.fun/a.png',
        `https://api.yunle.fun/v1/avatars/${'a'.repeat(500)}.webp`,
      ]
      for (const badUrl of invalidAvatarUrls) {
        const badRes = await app.request('/v1/shared-lists/me/profile', {
          method: 'PUT',
          headers: { 'Authorization': `Bearer ${owner}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ displayName: 'Alice', avatarUrl: badUrl }),
        })
        expect(badRes.status).toBe(400)
        expect((await badRes.json() as { error: string }).error).toBe('invalid_avatar_url')
      }

      // Create list with owner avatarUrl
      const createRes = await app.request('/v1/shared-lists', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${owner}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: '头像协作清单',
          displayName: 'Alice',
          avatarUrl: ownerAvatar,
        }),
      })
      expect(createRes.status).toBe(201)
      const created = await createRes.json() as {
        list: {
          id: string
          listRevision: string
          membersPreview: Array<{ uid: string, displayName: string, avatarUrl: string | null }>
        }
      }
      expect(created.list.membersPreview).toEqual([
        {
          uid: owner,
          displayName: 'Alice',
          avatarUrl: ownerAvatar,
          role: 'owner',
        },
      ])

      // Create invite & preview exposes ownerAvatarUrl
      const invRes = await app.request(`/v1/shared-lists/${created.list.id}/invites`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${owner}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ maxUses: 5 }),
      })
      expect(invRes.status).toBe(201)
      const { token } = await invRes.json() as { token: string }

      const previewRes = await app.request('/v1/shared-invites/preview', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${editor}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      })
      expect(previewRes.status).toBe(200)
      const previewBody = await previewRes.json() as { ownerDisplayName: string, ownerAvatarUrl: string | null }
      expect(previewBody.ownerDisplayName).toBe('Alice')
      expect(previewBody.ownerAvatarUrl).toBe(ownerAvatar)

      // Editor joins with avatarUrl -> both list summary and snapshot include both avatars
      const joinRes = await app.request('/v1/shared-invites/join', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${editor}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, displayName: 'Bob', avatarUrl: editorAvatar }),
      })
      expect(joinRes.status).toBe(200)
      const joinBody = await joinRes.json() as {
        list: {
          listRevision: string
          membersPreview: Array<{ uid: string, displayName: string, avatarUrl: string | null }>
        }
      }
      expect(joinBody.list.membersPreview).toEqual([
        {
          uid: owner,
          displayName: 'Alice',
          avatarUrl: ownerAvatar,
          role: 'owner',
        },
        {
          uid: editor,
          displayName: 'Bob',
          avatarUrl: editorAvatar,
          role: 'editor',
        },
      ])

      // Omitting avatarUrl in PUT /me/profile preserves existing avatarUrl
      const preserveRes = await app.request('/v1/shared-lists/me/profile', {
        method: 'PUT',
        headers: { 'Authorization': `Bearer ${owner}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ displayName: 'Alice Lin' }),
      })
      expect(preserveRes.status).toBe(200)
      expect(await preserveRes.json()).toEqual({
        displayName: 'Alice Lin',
        avatarUrl: ownerAvatar,
      })

      // Updating avatarUrl bumps listRevision and updates snapshot/preview
      const snapBefore = await app.request(`/v1/shared-lists/${created.list.id}/snapshot`, {
        headers: { Authorization: `Bearer ${editor}` },
      })
      const etagBefore = snapBefore.headers.get('ETag')
      expect(etagBefore).toBeTruthy()

      const updateAvatarRes = await app.request('/v1/shared-lists/me/profile', {
        method: 'PUT',
        headers: { 'Authorization': `Bearer ${owner}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ displayName: 'Alice Lin', avatarUrl: ownerUpdatedAvatar }),
      })
      expect(updateAvatarRes.status).toBe(200)
      expect(await updateAvatarRes.json()).toEqual({
        displayName: 'Alice Lin',
        avatarUrl: ownerUpdatedAvatar,
      })

      const snapAfterUpdate = await app.request(`/v1/shared-lists/${created.list.id}/snapshot`, {
        headers: { 'Authorization': `Bearer ${editor}`, 'If-None-Match': etagBefore! },
      })
      expect(snapAfterUpdate.status).toBe(200)
      const snapAfterUpdateJson = await snapAfterUpdate.json() as {
        members: Array<{ uid: string, displayName: string, avatarUrl: string | null }>
      }
      expect(snapAfterUpdateJson.members.find(m => m.uid === owner)?.avatarUrl).toBe(ownerUpdatedAvatar)
      expect(snapAfterUpdateJson.members.find(m => m.uid === editor)?.avatarUrl).toBe(editorAvatar)

      // Explicit null clears avatarUrl
      const clearAvatarRes = await app.request('/v1/shared-lists/me/profile', {
        method: 'PUT',
        headers: { 'Authorization': `Bearer ${owner}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ displayName: 'Alice Lin', avatarUrl: null }),
      })
      expect(clearAvatarRes.status).toBe(200)
      expect(await clearAvatarRes.json()).toEqual({
        displayName: 'Alice Lin',
        avatarUrl: null,
      })

      const listsAfterClear = await app.request('/v1/shared-lists', {
        headers: { Authorization: `Bearer ${editor}` },
      })
      expect(listsAfterClear.status).toBe(200)
      const listsJson = await listsAfterClear.json() as {
        lists: Array<{ id: string, membersPreview: Array<{ uid: string, avatarUrl: string | null }> }>
      }
      const targetList = listsJson.lists.find(l => l.id === created.list.id)
      expect(targetList?.membersPreview.find(m => m.uid === owner)?.avatarUrl).toBeNull()
      expect(targetList?.membersPreview.find(m => m.uid === editor)?.avatarUrl).toBe(editorAvatar)
    }
    finally {
      cleanup()
    }
  })

  it.each(['node-sqlite', 'd1'] as const)('[%s] supports groupTags updates by editors/owners and atomic tag rename/merge with revision bumps', async (driver) => {
    const { app, cleanup, advanceMs } = makeSharedTestApp({ driver })
    try {
      const owner = 'uid-owner-group-tags'
      const editor = 'uid-editor-group-tags'
      const outsider = 'uid-outsider-group-tags'

      const createRes = await app.request('/v1/shared-lists', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${owner}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '项目灵感池', displayName: 'Owner' }),
      })
      expect(createRes.status).toBe(201)
      const created = await createRes.json() as {
        list: { id: string, membershipInstanceId: string, listRevision: string, groupTags: string[] }
      }
      expect(created.list.groupTags).toEqual([])

      // Invite and join editor
      const invRes = await app.request(`/v1/shared-lists/${created.list.id}/invites`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${owner}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ maxUses: 5 }),
      })
      const { token } = await invRes.json() as { token: string }
      const joinRes = await app.request('/v1/shared-invites/join', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${editor}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, displayName: 'Editor' }),
      })
      expect(joinRes.status).toBe(200)
      const joined = await joinRes.json() as { list: { membershipInstanceId: string, listRevision: string } }

      // Editor CAN update groupTags, normalized & case-deduped
      const editorGroupRes = await app.request(`/v1/shared-lists/${created.list.id}`, {
        method: 'PATCH',
        headers: { 'Authorization': `Bearer ${editor}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          groupTags: [' #ios ', 'WEB', 'ios', '桌面'],
        }),
      })
      expect(editorGroupRes.status).toBe(200)
      const editorGroupBody = await editorGroupRes.json() as { list: { groupTags: string[], listRevision: string } }
      expect(editorGroupBody.list.groupTags).toEqual(['ios', 'WEB', '桌面'])
      expect(Number(editorGroupBody.list.listRevision)).toBeGreaterThan(Number(joined.list.listRevision))

      // Editor CANNOT modify title even when also passing groupTags
      const editorTitleRes = await app.request(`/v1/shared-lists/${created.list.id}`, {
        method: 'PATCH',
        headers: { 'Authorization': `Bearer ${editor}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: '非法改名',
          groupTags: ['WEB'],
        }),
      })
      expect(editorTitleRes.status).toBe(403)
      expect((await editorTitleRes.json() as { error: string }).error).toBe('owner_required')

      // Create tasks: one with ['ios', '桌面'], one with ['IOS', 'WEB'], one with ['Android']
      const task1Id = crypto.randomUUID()
      const task2Id = crypto.randomUUID()
      const task3Id = crypto.randomUUID()
      const createTask = async (actor: string, membershipInstanceId: string, taskId: string, title: string, tags: string[]) => {
        const res = await app.request(`/v1/shared-lists/${created.list.id}/mutations`, {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${actor}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            mutationId: crypto.randomUUID(),
            taskId,
            membershipInstanceId,
            expectedVersion: 0,
            value: { title, status: 'notStarted', tags },
          }),
        })
        expect(res.status).toBe(200)
      }
      await createTask(owner, created.list.membershipInstanceId, task1Id, 'Task 1', ['ios', '桌面'])
      await createTask(editor, joined.list.membershipInstanceId, task2Id, 'Task 2', ['IOS', 'WEB'])
      await createTask(owner, created.list.membershipInstanceId, task3Id, 'Task 3', ['Android'])

      advanceMs(60_000)
      // Case-only rename (`ios` -> `iOS`) allowed and updates both groupTags and affected tasks
      const caseRenameRes = await app.request(`/v1/shared-lists/${created.list.id}/tags/rename`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${editor}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fromTag: 'ios', toTag: '#iOS' }),
      })
      expect(caseRenameRes.status).toBe(200)
      const caseRenameBody = await caseRenameRes.json() as {
        list: { groupTags: string[] }
        updatedTaskCount: number
        listRevision: string
      }
      expect(caseRenameBody.list.groupTags).toEqual(['iOS', 'WEB', '桌面'])
      expect(caseRenameBody.updatedTaskCount).toBe(2)

      // Merge `#桌面` -> `#WEB` on a list & task where both exist (dedupes task2 if needed and groupTags)
      // Add `桌面` to task2 first so merge tests deduplication (`['iOS', 'WEB', '桌面']` -> `['iOS', 'WEB']`)
      const addDesktopToTask2 = await app.request(`/v1/shared-lists/${created.list.id}/mutations`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${editor}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: crypto.randomUUID(),
          taskId: task2Id,
          membershipInstanceId: joined.list.membershipInstanceId,
          expectedVersion: 2,
          value: {
            title: 'Task 2',
            status: 'notStarted',
            tags: ['iOS', 'WEB', '桌面'],
          },
        }),
      })
      expect(addDesktopToTask2.status).toBe(200)
      const tagEdit = await addDesktopToTask2.json() as { task: { createdAt: string, updatedAt: string, lastActivityAt: string } }
      expect(tagEdit.task.updatedAt).not.toBe(tagEdit.task.createdAt)
      expect(tagEdit.task.lastActivityAt).toBe(tagEdit.task.createdAt)
      advanceMs(60_000)

      const mergeRes = await app.request(`/v1/shared-lists/${created.list.id}/tags/rename`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${editor}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fromTag: '桌面', toTag: 'WEB' }),
      })
      expect(mergeRes.status).toBe(200)
      const mergeBody = await mergeRes.json() as {
        list: { groupTags: string[] }
        updatedTaskCount: number
      }
      expect(mergeBody.list.groupTags).toEqual(['iOS', 'WEB'])
      expect(mergeBody.updatedTaskCount).toBe(2)

      const snapRes = await app.request(`/v1/shared-lists/${created.list.id}/snapshot`, {
        headers: { Authorization: `Bearer ${owner}` },
      })
      expect(snapRes.status).toBe(200)
      const snap = await snapRes.json() as {
        list: { groupTags: string[] }
        tasks: Array<{ id: string, version: number, value: { tags?: string[] } }>
      }
      expect(snap.tasks.find(t => t.id === task2Id)).toMatchObject({ lastActivityAt: tagEdit.task.createdAt })
      expect(snap.list.groupTags).toEqual(['iOS', 'WEB'])
      expect(snap.tasks.find(t => t.id === task1Id)?.value.tags).toEqual(['iOS', 'WEB'])
      expect(snap.tasks.find(t => t.id === task1Id)?.version).toBe(3)
      expect(snap.tasks.find(t => t.id === task2Id)?.value.tags).toEqual(['iOS', 'WEB'])
      expect(snap.tasks.find(t => t.id === task2Id)?.version).toBe(4)
      expect(snap.tasks.find(t => t.id === task3Id)?.version).toBe(1)

      // Outsider forbidden
      const outsiderRes = await app.request(`/v1/shared-lists/${created.list.id}/tags/rename`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${outsider}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fromTag: 'Android', toTag: 'Mobile' }),
      })
      expect(outsiderRes.status).toBe(403)
      expect((await outsiderRes.json() as { error: string }).error).toBe('not_a_member')
    }
    finally {
      cleanup()
    }
  })
})
