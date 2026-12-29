import type { PgPoolLike } from '../storage/postgres-store.js'
import { createHash, createHmac, randomUUID } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { PGlite } from '@electric-sql/pglite'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { createServerApp } from '../app.js'
import { resolveServerConfig } from '../config.js'
import { deterministicUuidFromSeed } from '../domain/todo-domain.js'
import { createEntitlementResolver } from '../entitlements/resolver.js'
import { createBotDelegationRoutes } from '../integrations/bot-delegation-routes.js'
import { SharedStorageNotReadyError } from '../shared/types.js'
import { createD1Store } from '../storage/d1-store.js'
import { createNodeSqliteStore, initNodeSqliteSchema } from '../storage/node-sqlite-store.js'
import { createPostgresTodoStore } from '../storage/postgres-store.js'
import { createTodoEventHub } from '../todo/events.js'
import { ExportSnapshotConflictError } from '../todo/store.js'
import { validateMutationRequest } from '../todo/validation.js'
import { createD1TestDatabase } from './d1-shim.js'

const DELEGATION_SECRET = 'bot-todo-delegation-secret-at-least-32-chars!!'

function createSqliteTodoStore() {
  const db = new DatabaseSync(':memory:')
  const dir = fileURLToPath(new URL('../../migrations', import.meta.url).href)
  const migrationSql = readdirSync(dir)
    .filter(name => /^\d+_.*\.sql$/.test(name))
    .sort()
    .map(name => readFileSync(path.join(dir, name), 'utf8'))
    .join('\n\n')
  initNodeSqliteSchema(db, migrationSql)
  return createNodeSqliteStore(db)
}

function createD1TodoStore() {
  const dir = fileURLToPath(new URL('../../migrations', import.meta.url).href)
  const migrationSql = readdirSync(dir)
    .filter(name => /^\d+_.*\.sql$/.test(name))
    .sort()
    .map(name => readFileSync(path.join(dir, name), 'utf8'))
    .join('\n\n')
  const { d1 } = createD1TestDatabase(migrationSql)
  return createD1Store(d1)
}

async function createPgliteTodoAndSharedStore() {
  const pg = new PGlite()
  const migDir = fileURLToPath(new URL('../../migrations/postgres', import.meta.url).href)
  const files = readdirSync(migDir).filter(f => f.endsWith('.sql')).sort()
  await pg.exec('CREATE ROLE todo_sync_owner SUPERUSER; CREATE ROLE todo_sync_api; SET ROLE todo_sync_owner;')
  for (const file of files)
    await pg.exec(readFileSync(path.join(migDir, file), 'utf8'))

  const pool: PgPoolLike = {
    async connect() {
      return {
        async query<T = Record<string, unknown>>(sql: string, values?: unknown[]) {
          const res = await pg.query(sql, values)
          return { rows: res.rows as T[], rowCount: res.affectedRows ?? res.rows.length }
        },
        release() {},
      }
    },
    async end() {
      await pg.close()
    },
    on() {},
  }
  const store = createPostgresTodoStore({ pool })
  return {
    store,
    pg,
  }
}

async function callSignedMcp(
  app: ReturnType<typeof createServerApp>,
  uid: string,
  rpcBody: unknown,
  timestampSec: number,
) {
  const fullPath = '/internal/bot/todos/mcp'
  const bodyText = JSON.stringify(rpcBody)
  return app.request(fullPath, {
    method: 'POST',
    headers: signDelegationHeaders({
      path: fullPath,
      uid,
      bodyText,
      timestampSec,
    }),
    body: bodyText,
  })
}

async function callSignedMcpTool(
  app: ReturnType<typeof createServerApp>,
  uid: string,
  name: string,
  args: Record<string, unknown>,
  timestampSec: number,
) {
  const res = await callSignedMcp(app, uid, {
    jsonrpc: '2.0',
    id: randomUUID(),
    method: 'tools/call',
    params: {
      name,
      arguments: args,
    },
  }, timestampSec)
  expect(res.status).toBe(200)
  const envelope = await res.json() as {
    result: {
      isError: boolean
      content: Array<{ type: string, text: string }>
      structuredContent: Record<string, unknown>
    }
  }
  return envelope.result
}

function signDelegationHeaders(input: {
  path: string
  uid: string
  bodyText: string
  secret?: string
  delegateClient?: string
  timestampSec?: number
  nonce?: string
}) {
  const secret = input.secret ?? DELEGATION_SECRET
  const timestamp = String(input.timestampSec ?? Math.floor(Date.now() / 1000))
  const nonce = input.nonce ?? randomUUID()
  const bodyHash = createHash('sha256').update(input.bodyText, 'utf8').digest('hex')
  const canonical = [
    'POST',
    input.path,
    input.uid,
    timestamp,
    nonce,
    bodyHash,
  ].join('\n')
  const signature = createHmac('sha256', secret).update(canonical, 'utf8').digest('hex')
  return {
    'X-Yunle-Internal-Secret': secret,
    'X-Yunle-User-Id': input.uid,
    'X-Yunle-Delegate-Client': input.delegateClient ?? 'bot-todo',
    'X-Yunle-Timestamp': timestamp,
    'X-Yunle-Nonce': nonce,
    'X-Yunle-Signature': signature,
    'Content-Type': 'application/json',
  }
}

describe('first-party YunBot delegation routes (/internal/bot/todos/*)', () => {
  it('supports status, structured summary (dueDateTime/importance/myDay/weekly window), and idempotent create with membership limits', async () => {
    const store = createSqliteTodoStore()
    const fixedNowMs = Date.parse('2026-12-24T04:00:00Z') // Thursday CST (week 2026-12-21..2026-12-27)
    const config = resolveServerConfig({
      AUTH_MODE: 'external',
      EXTERNAL_AUTH_ISSUER: 'https://auth.yunle.fun/api/auth',
      TODO_RESOURCE: 'https://todo-api.yunle.fun',
      EXTERNAL_REQUIRE_STATUS_CHECK: 'true',
      ALLOWED_SUBJECTS: 'uid-alice,uid-bob',
      REQUIRE_SUBJECT_ALLOWLIST: 'true',
      TODO_BOT_DELEGATION_SECRET: DELEGATION_SECRET,
      ENFORCE_MEMBERSHIP: 'true',
      FREE_MAX_TASKS: '2',
    })

    const statusDecisions = new Map<string, 'allow' | 'deny' | 'unavailable'>([
      ['uid-alice', 'allow'],
      ['uid-bob', 'deny'],
    ])
    const app = createServerApp({
      config,
      store,
      now: () => fixedNowMs,
      checkAccountStatus: async (uid, clientId) => {
        expect(clientId).toBe('bot-todo')
        return statusDecisions.get(uid) ?? 'deny'
      },
      entitlementResolver: createEntitlementResolver({
        enforceMembership: true,
        freeMaxTasks: 2,
        resolveMembershipStatus: async () => 'inactive',
        now: () => fixedNowMs,
      }),
    })

    const seedTask = async (value: Record<string, unknown>) => {
      const mutation = await validateMutationRequest({
        mutationId: randomUUID(),
        id: randomUUID(),
        kind: 'task',
        version: 0,
        value,
      }, {
        isWebClient: false,
        dialect: store.dialect,
      })
      await store.applyMutation('uid-alice', mutation)
    }

    // Seed tasks for uid-alice
    await seedTask({
      title: '逾期高优任务',
      status: 'notStarted',
      importance: 'high',
      dueDateTime: { dateTime: '2026-12-20T00:00:00', timeZone: 'Asia/Shanghai' },
    })
    await seedTask({
      title: '远期计划不应入今日',
      status: 'notStarted',
      importance: 'high',
      dueDateTime: { dateTime: '2099-01-01T00:00:00', timeZone: 'Asia/Shanghai' },
    })
    await seedTask({
      title: '我的一天',
      status: 'notStarted',
      importance: 'normal',
      myDayDate: '2026-12-24',
    })
    await seedTask({
      title: '本周完成',
      status: 'completed',
      completedDateTime: { dateTime: '2026-12-22T09:00:00Z', timeZone: 'UTC' },
    })
    await seedTask({
      title: '去年完成',
      status: 'completed',
      completedDateTime: { dateTime: '2025-11-01T09:00:00Z', timeZone: 'UTC' },
    })

    // 1. Status
    const statusBody = JSON.stringify({})
    const statusRes = await app.request('/internal/bot/todos/status', {
      method: 'POST',
      headers: signDelegationHeaders({
        path: '/internal/bot/todos/status',
        uid: 'uid-alice',
        bodyText: statusBody,
        timestampSec: Math.floor(fixedNowMs / 1000),
      }),
      body: statusBody,
    })
    expect(statusRes.status).toBe(200)
    expect(await statusRes.json()).toEqual({
      ok: true,
      uid: 'uid-alice',
      delegateClient: 'bot-todo',
    })

    // 2. Summary matches Todo canonical semantics
    const summaryBody = JSON.stringify({ timeZone: 'Asia/Shanghai', limit: 10 })
    const summaryRes = await app.request('/internal/bot/todos/summary', {
      method: 'POST',
      headers: signDelegationHeaders({
        path: '/internal/bot/todos/summary',
        uid: 'uid-alice',
        bodyText: summaryBody,
        timestampSec: Math.floor(fixedNowMs / 1000),
      }),
      body: summaryBody,
    })
    expect(summaryRes.status).toBe(200)
    const summaryData = await summaryRes.json() as {
      todayTasks: Array<{ title: string, important: boolean, dueDate: string | null }>
      weekly: { total: number, completed: number, pending: number, overdue: number }
    }
    expect(summaryData.todayTasks.map(t => t.title)).toEqual(['逾期高优任务', '我的一天'])
    expect(summaryData.todayTasks[0]).toMatchObject({ important: true, dueDate: '2026-12-20' })
    expect(summaryData.weekly).toMatchObject({
      total: 4,
      completed: 1,
      pending: 3,
      overdue: 1,
    })

    // 3. Create respects membership limit (402) and idempotency on allowed user
    const createOverLimitBody = JSON.stringify({
      taskId: randomUUID(),
      mutationId: randomUUID(),
      title: '超限任务',
      dueDate: '2026-12-25',
    })
    const overLimitRes = await app.request('/internal/bot/todos/create', {
      method: 'POST',
      headers: signDelegationHeaders({
        path: '/internal/bot/todos/create',
        uid: 'uid-alice',
        bodyText: createOverLimitBody,
        timestampSec: Math.floor(fixedNowMs / 1000),
      }),
      body: createOverLimitBody,
    })
    expect(overLimitRes.status).toBe(402)

    const freshConfig = resolveServerConfig({
      AUTH_MODE: 'external',
      EXTERNAL_AUTH_ISSUER: 'https://auth.yunle.fun/api/auth',
      TODO_RESOURCE: 'https://todo-api.yunle.fun',
      EXTERNAL_REQUIRE_STATUS_CHECK: 'true',
      ALLOWED_SUBJECTS: 'uid-alice',
      REQUIRE_SUBJECT_ALLOWLIST: 'true',
      TODO_BOT_DELEGATION_SECRET: DELEGATION_SECRET,
      ENFORCE_MEMBERSHIP: 'false',
    })
    const createApp = createServerApp({
      config: freshConfig,
      store,
      now: () => fixedNowMs,
      checkAccountStatus: async () => 'allow',
    })
    const taskId = randomUUID()
    const mutationId = randomUUID()
    const createBody = JSON.stringify({
      taskId,
      mutationId,
      title: '带伞',
      dueDate: '2026-12-25',
      important: true,
      notes: '明天有雨',
    })
    const createRes1 = await createApp.request('/internal/bot/todos/create', {
      method: 'POST',
      headers: signDelegationHeaders({
        path: '/internal/bot/todos/create',
        uid: 'uid-alice',
        bodyText: createBody,
        timestampSec: Math.floor(fixedNowMs / 1000),
      }),
      body: createBody,
    })
    expect(createRes1.status).toBe(200)
    const created1 = await createRes1.json() as { record: { id: string, value: Record<string, unknown> } }
    expect(created1.record.id).toBe(taskId)
    expect(created1.record.value).toMatchObject({
      title: '带伞',
      importance: 'high',
      dueDateTime: { dateTime: '2026-12-25T00:00:00', timeZone: 'Asia/Shanghai' },
      body: { content: '明天有雨', contentType: 'text' },
    })

    // Replay same mutationId with fresh nonce returns idempotent receipt
    const createRes2 = await createApp.request('/internal/bot/todos/create', {
      method: 'POST',
      headers: signDelegationHeaders({
        path: '/internal/bot/todos/create',
        uid: 'uid-alice',
        bodyText: createBody,
        timestampSec: Math.floor(fixedNowMs / 1000),
      }),
      body: createBody,
    })
    expect(createRes2.status).toBe(200)
    const created2 = await createRes2.json() as { record: { id: string } }
    expect(created2.record.id).toBe(taskId)
  })

  it('enforces secret, signature, timestamp, nonce replay, delegate client, allowlist, and status checks', async () => {
    const store = createSqliteTodoStore()
    const fixedNowMs = Date.parse('2026-12-24T04:00:00Z')
    const nowSec = Math.floor(fixedNowMs / 1000)
    const config = resolveServerConfig({
      AUTH_MODE: 'external',
      EXTERNAL_AUTH_ISSUER: 'https://auth.yunle.fun/api/auth',
      TODO_RESOURCE: 'https://todo-api.yunle.fun',
      EXTERNAL_REQUIRE_STATUS_CHECK: 'true',
      ALLOWED_SUBJECTS: 'uid-alice,uid-bob,uid-down',
      REQUIRE_SUBJECT_ALLOWLIST: 'true',
      TODO_BOT_DELEGATION_SECRET: DELEGATION_SECRET,
    })
    const app = createServerApp({
      config,
      store,
      now: () => fixedNowMs,
      checkAccountStatus: async (uid) => {
        if (uid === 'uid-bob')
          return 'deny'
        if (uid === 'uid-down')
          return 'unavailable'
        return 'allow'
      },
    })

    const body = '{}'
    const path = '/internal/bot/todos/status'

    // Bad secret -> 401
    expect((await app.request(path, {
      method: 'POST',
      headers: {
        ...signDelegationHeaders({
          path,
          uid: 'uid-alice',
          bodyText: body,
          timestampSec: nowSec,
        }),
        'X-Yunle-Internal-Secret': 'wrong-secret',
      },
      body,
    })).status).toBe(401)

    // Invalid delegate client -> 403
    expect((await app.request(path, {
      method: 'POST',
      headers: signDelegationHeaders({
        path,
        uid: 'uid-alice',
        bodyText: body,
        timestampSec: nowSec,
        delegateClient: 'other',
      }),
      body,
    })).status).toBe(403)

    // Expired timestamp -> 401
    expect((await app.request(path, {
      method: 'POST',
      headers: signDelegationHeaders({
        path,
        uid: 'uid-alice',
        bodyText: body,
        timestampSec: nowSec - 600,
      }),
      body,
    })).status).toBe(401)

    // Tampered body -> bad signature -> 401
    expect((await app.request(path, {
      method: 'POST',
      headers: signDelegationHeaders({
        path,
        uid: 'uid-alice',
        bodyText: body,
        timestampSec: nowSec,
      }),
      body: '{"tampered":true}',
    })).status).toBe(401)

    // Replay nonce -> 401
    const replayHeaders = signDelegationHeaders({
      path,
      uid: 'uid-alice',
      bodyText: body,
      timestampSec: nowSec,
      nonce: 'fixed-nonce-1',
    })
    expect((await app.request(path, { method: 'POST', headers: replayHeaders, body })).status).toBe(200)
    expect((await app.request(path, { method: 'POST', headers: replayHeaders, body })).status).toBe(401)

    // Subject allowlist deny -> 403
    expect((await app.request(path, {
      method: 'POST',
      headers: signDelegationHeaders({
        path,
        uid: 'uid-unlisted',
        bodyText: body,
        timestampSec: nowSec,
      }),
      body,
    })).status).toBe(403)

    // Account status deny -> 403, unavailable -> 503
    expect((await app.request(path, {
      method: 'POST',
      headers: signDelegationHeaders({
        path,
        uid: 'uid-bob',
        bodyText: body,
        timestampSec: nowSec,
      }),
      body,
    })).status).toBe(403)
    expect((await app.request(path, {
      method: 'POST',
      headers: signDelegationHeaders({
        path,
        uid: 'uid-down',
        bodyText: body,
        timestampSec: nowSec,
      }),
      body,
    })).status).toBe(503)
  })

  it('never mounts /internal/bot/todos/* in self-hosted mode', async () => {
    const store = createSqliteTodoStore()
    const config = resolveServerConfig({
      AUTH_MODE: 'self-hosted',
      JWT_SECRET: 'self-hosted-jwt-secret-at-least-32-chars!!',
      TODO_BOT_DELEGATION_SECRET: DELEGATION_SECRET,
    })
    const app = createServerApp({ config, store })
    const res = await app.request('/internal/bot/todos/status', {
      method: 'POST',
      headers: signDelegationHeaders({
        path: '/internal/bot/todos/status',
        uid: 'uid-alice',
        bodyText: '{}',
      }),
      body: '{}',
    })
    expect(res.status).toBe(404)
  })

  it('supports v2 lists, scoped search, task disambiguation, and strict personal/shared create on SQLite', async () => {
    const store = createSqliteTodoStore()
    const fixedNowMs = Date.parse('2026-12-29T08:00:00Z')
    const nowSec = Math.floor(fixedNowMs / 1000)
    const nowIso = new Date(fixedNowMs).toISOString()
    const limits = {
      maxOwnedLists: 10,
      maxJoinedLists: 20,
      maxMembersPerList: 10,
      maxTasksPerList: 2,
      maxActiveInvitesPerList: 5,
    }
    const config = resolveServerConfig({
      AUTH_MODE: 'external',
      EXTERNAL_AUTH_ISSUER: 'https://auth.yunle.fun/api/auth',
      TODO_RESOURCE: 'https://todo-api.yunle.fun',
      EXTERNAL_REQUIRE_STATUS_CHECK: 'true',
      ALLOWED_SUBJECTS: 'uid-alice,uid-bob,uid-outsider',
      REQUIRE_SUBJECT_ALLOWLIST: 'true',
      TODO_BOT_DELEGATION_SECRET: DELEGATION_SECRET,
      TODO_ENFORCE_MEMBERSHIP: 'true',
      TODO_FREE_MAX_TASKS: '5',
      TODO_SHARED_MAX_TASKS_PER_LIST: '2',
    })
    const eventHub = createTodoEventHub()
    const receivedEvents: Array<{ uid: string, type: string }> = []
    const unsubAlice = eventHub.subscribe('uid-alice', event => receivedEvents.push({ uid: 'uid-alice', type: event.type }))
    const unsubBob = eventHub.subscribe('uid-bob', event => receivedEvents.push({ uid: 'uid-bob', type: event.type }))

    const app = createServerApp({
      config,
      store,
      now: () => fixedNowMs,
      checkAccountStatus: async () => 'allow',
      entitlementResolver: createEntitlementResolver({
        enforceMembership: true,
        freeMaxTasks: 5,
        resolveMembershipStatus: async () => 'inactive',
        now: () => fixedNowMs,
      }),
    })

    // Replace internal eventHub observation using direct route app for SSE spy
    const spyApp = new Hono()
    spyApp.route('/internal/bot/todos', createBotDelegationRoutes({
      store,
      sharedStore: store,
      sharedLimits: limits,
      secret: DELEGATION_SECRET,
      allowedSubjects: ['uid-alice', 'uid-bob', 'uid-outsider'],
      requireSubjectAllowlist: true,
      requireAccountStatusCheck: true,
      checkAccountStatus: async () => 'allow',
      eventHub,
      now: () => fixedNowMs,
    }))

    // Seed personal list with group
    const personalListId = randomUUID()
    const listMutation = await validateMutationRequest({
      mutationId: randomUUID(),
      id: personalListId,
      kind: 'list',
      version: 0,
      value: {
        title: 'AI 自动化',
        group: { id: 'grp-1', name: '开源社区' },
      },
    }, { isWebClient: false, dialect: store.dialect })
    await store.applyMutation('uid-alice', listMutation)

    // Seed shared list with Alice (owner) and Bob (editor)
    const sharedListId = randomUUID()
    const aliceMembership = randomUUID()
    const bobMembership = randomUUID()
    await store.createSharedList({
      id: sharedListId,
      ownerUid: 'uid-alice',
      title: '一起做项目！',
      ownerDisplayName: 'Alice',
      membershipInstanceId: aliceMembership,
      nowIso,
      limits,
    })
    const inviteTokenHash = createHash('sha256').update('invite-token-for-bob-12345').digest('hex')
    await store.createSharedInvite({
      listId: sharedListId,
      actorUid: 'uid-alice',
      inviteId: randomUUID(),
      tokenHash: inviteTokenHash,
      expiresAt: new Date(fixedNowMs + 3600_000).toISOString(),
      maxUses: 5,
      nowIso,
      limits,
    })
    await store.joinSharedInvite({
      uid: 'uid-bob',
      tokenHash: inviteTokenHash,
      displayName: 'Bob',
      membershipInstanceId: bobMembership,
      nowIso,
      limits,
    })

    // Confirm bespoke /v2/* internal routes are removed
    for (const removedPath of ['/internal/bot/todos/v2/lists', '/internal/bot/todos/v2/create']) {
      const removedRes = await app.request(removedPath, {
        method: 'POST',
        headers: signDelegationHeaders({
          path: removedPath,
          uid: 'uid-alice',
          bodyText: '{}',
          timestampSec: nowSec,
        }),
        body: '{}',
      })
      expect(removedRes.status).toBe(404)
    }

    // Confirm MCP initialize, ping, and tools/list over signed delegation
    const initRes = await callSignedMcp(app, 'uid-alice', {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'yunbot-test', version: '1.0.0' },
      },
    }, nowSec)
    expect(initRes.status).toBe(200)
    expect(await initRes.json()).toMatchObject({
      result: {
        protocolVersion: '2025-03-26',
        serverInfo: { name: 'yunlefun-todo' },
      },
    })
    const pingRes = await callSignedMcp(app, 'uid-alice', {
      jsonrpc: '2.0',
      id: 2,
      method: 'ping',
    }, nowSec)
    expect(pingRes.status).toBe(200)
    expect(await pingRes.json()).toMatchObject({ result: {} })

    const toolsListRes = await callSignedMcp(app, 'uid-alice', {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/list',
    }, nowSec)
    expect(toolsListRes.status).toBe(200)
    const toolsPayload = await toolsListRes.json() as { result: { tools: Array<{ name: string }> } }
    expect(toolsPayload.result.tools.map(t => t.name)).toEqual([
      'todo_list_lists',
      'todo_search_tasks',
      'todo_get_task',
      'todo_create_task',
    ])

    // 1. todo_list_lists returns inbox, personal lists with group, and shared lists with membershipInstanceId
    const listsCall = await callSignedMcpTool(app, 'uid-alice', 'todo_list_lists', {}, nowSec)
    expect(listsCall.isError).toBe(false)
    const listsData = listsCall.structuredContent as {
      inbox: { activeTaskCount: number, completedTaskCount: number }
      personalLists: Array<{ id: string, title: string, group?: { id: string, name: string } }>
      sharedLists: Array<{ id: string, title: string, role: string, membershipInstanceId: string }>
      sharedListsAvailable: boolean
    }
    expect(listsData.sharedListsAvailable).toBe(true)
    expect(listsData.inbox).toEqual({ activeTaskCount: 0, completedTaskCount: 0 })
    expect(listsData.personalLists).toEqual([
      expect.objectContaining({
        id: personalListId,
        title: 'AI 自动化',
        group: { id: 'grp-1', name: '开源社区' },
      }),
    ])
    expect(listsData.sharedLists).toEqual([
      expect.objectContaining({
        id: sharedListId,
        title: '一起做项目！',
        role: 'owner',
        membershipInstanceId: aliceMembership,
      }),
    ])

    // 2. todo_create_task personal: missing listId rejected, nonexistent listId -> list_not_found (NO inbox fallback!)
    const missingKeyCall = await callSignedMcpTool(app, 'uid-alice', 'todo_create_task', {
      scope: 'personal',
      taskId: randomUUID(),
      mutationId: randomUUID(),
      title: '缺少 listId',
    }, nowSec)
    expect(missingKeyCall.isError).toBe(true)
    expect(missingKeyCall.structuredContent).toMatchObject({ statusCode: 400, error: 'invalid_list_id' })

    const missingListCall = await callSignedMcpTool(app, 'uid-alice', 'todo_create_task', {
      scope: 'personal',
      taskId: randomUUID(),
      mutationId: randomUUID(),
      listId: randomUUID(),
      title: '不存在清单',
    }, nowSec)
    expect(missingListCall.isError).toBe(true)
    expect(missingListCall.structuredContent).toMatchObject({ statusCode: 409, error: 'list_not_found' })

    const rejectedSharedFieldCall = await callSignedMcpTool(app, 'uid-alice', 'todo_create_task', {
      scope: 'personal',
      taskId: randomUUID(),
      mutationId: randomUUID(),
      listId: null,
      membershipInstanceId: aliceMembership,
      title: '混入共享字段',
    }, nowSec)
    expect(rejectedSharedFieldCall.isError).toBe(true)
    expect(rejectedSharedFieldCall.structuredContent).toMatchObject({ statusCode: 400, error: 'invalid_value' })

    // Verify inbox is still empty after failed writes
    const checkListsAfterErrors = (await callSignedMcpTool(app, 'uid-alice', 'todo_list_lists', {}, nowSec)).structuredContent as {
      inbox: { activeTaskCount: number, completedTaskCount: number }
    }
    expect(checkListsAfterErrors.inbox).toEqual({ activeTaskCount: 0, completedTaskCount: 0 })

    // 3. todo_create_task personal with SAME UUID later reused in shared list!
    const sharedUuid = randomUUID()
    const personalMutationId = randomUUID()
    const personalPayload = {
      scope: 'personal',
      taskId: sharedUuid,
      mutationId: personalMutationId,
      listId: personalListId,
      title: '个人同 UUID 任务',
      notes: '个人备注：含关键字导出进度',
      dueDate: '2026-12-30',
      myDayDate: '2026-12-29',
      importance: 'high',
      tags: ['#ylf-todo', 'AI', 'ai'],
      checklistItems: [
        { displayName: '第一步设计' },
        { displayName: '第二步实现', isChecked: true },
      ],
      linkedResources: [
        { webUrl: 'https://todo.yunle.fun/spec', displayName: '设计稿' },
      ],
    }
    const pCreate1 = await callSignedMcpTool(app, 'uid-alice', 'todo_create_task', personalPayload, nowSec)
    expect(pCreate1.isError).toBe(false)
    const pCreated1 = pCreate1.structuredContent as {
      scope: string
      listId: string
      taskId: string
      version: number
      task: { tags: string[], checklistItems: Array<{ id: string, displayName: string, isChecked: boolean }>, myDayDate: string }
    }
    expect(pCreated1).toMatchObject({
      scope: 'personal',
      listId: personalListId,
      taskId: sharedUuid,
      version: 1,
      task: {
        tags: ['ylf-todo', 'AI'],
        myDayDate: '2026-12-29',
      },
    })
    expect(pCreated1.task.checklistItems).toHaveLength(2)
    expect(pCreated1.task.checklistItems[0]?.id).toMatch(/^[0-9a-f-]{36}$/)

    // Idempotent replay produces identical step IDs
    const pCreate2 = await callSignedMcpTool(app, 'uid-alice', 'todo_create_task', personalPayload, nowSec)
    expect(pCreate2.isError).toBe(false)
    const pCreated2 = pCreate2.structuredContent as typeof pCreated1
    expect(pCreated2.task.checklistItems).toEqual(pCreated1.task.checklistItems)

    // Mutated payload with same mutationId -> mutation_reused
    const pReuse = await callSignedMcpTool(app, 'uid-alice', 'todo_create_task', {
      ...personalPayload,
      notes: '被篡改的备注',
    }, nowSec)
    expect(pReuse.isError).toBe(true)
    expect(pReuse.structuredContent).toMatchObject({ statusCode: 409, error: 'mutation_reused' })

    // Explicit inbox task (listId: null)
    const inboxTaskCall = await callSignedMcpTool(app, 'uid-alice', 'todo_create_task', {
      scope: 'personal',
      taskId: randomUUID(),
      mutationId: randomUUID(),
      listId: null,
      title: '收件箱速记',
      tags: ['inbox'],
    }, nowSec)
    expect(inboxTaskCall.isError).toBe(false)
    expect(inboxTaskCall.structuredContent).toMatchObject({ scope: 'personal', listId: null })

    // 4. todo_create_task shared with the SAME taskId UUID, verify SSE eventHub push & strict rejections
    const sharedPayload = {
      scope: 'shared',
      taskId: sharedUuid,
      mutationId: randomUUID(),
      listId: sharedListId,
      membershipInstanceId: aliceMembership,
      title: '共享同 UUID 任务',
      notes: '协作者可见需求摘要',
      dueDate: '2026-12-31',
      tags: ['saier', 'ai'],
      checklistItems: [
        { displayName: '补齐导出进度条' },
      ],
      linkedResources: [
        { webUrl: 'https://github.com/YunYouJun/saier', displayName: 'Saier 仓库' },
      ],
      assigneeUid: 'uid-bob',
    }
    const sPersonalFieldCall = await callSignedMcpTool(app, 'uid-alice', 'todo_create_task', {
      ...sharedPayload,
      myDayDate: '2026-12-29',
    }, nowSec)
    expect(sPersonalFieldCall.isError).toBe(true)
    expect(sPersonalFieldCall.structuredContent).toMatchObject({ statusCode: 400, error: 'invalid_value' })

    const sReminderFieldCall = await callSignedMcpTool(app, 'uid-alice', 'todo_create_task', {
      ...sharedPayload,
      reminderAt: '2026-12-30T09:00:00Z',
    }, nowSec)
    expect(sReminderFieldCall.isError).toBe(true)
    expect(sReminderFieldCall.structuredContent).toMatchObject({ statusCode: 400, error: 'invalid_value' })

    const sNullListCall = await callSignedMcpTool(app, 'uid-alice', 'todo_create_task', {
      ...sharedPayload,
      listId: null,
    }, nowSec)
    expect(sNullListCall.isError).toBe(true)
    expect(sNullListCall.structuredContent).toMatchObject({ statusCode: 400, error: 'invalid_list_id' })

    const sOutsiderCall = await callSignedMcpTool(app, 'uid-outsider', 'todo_create_task', sharedPayload, nowSec)
    expect(sOutsiderCall.isError).toBe(true)
    expect(sOutsiderCall.structuredContent).toMatchObject({ statusCode: 403, error: 'not_a_member' })

    const sBadAssigneeCall = await callSignedMcpTool(app, 'uid-alice', 'todo_create_task', {
      ...sharedPayload,
      mutationId: randomUUID(),
      assigneeUid: 'uid-outsider',
    }, nowSec)
    expect(sBadAssigneeCall.isError).toBe(true)
    expect(sBadAssigneeCall.structuredContent).toMatchObject({ statusCode: 409, error: 'invalid_assignee' })

    const sCreateCall = await callSignedMcpTool(spyApp as unknown as ReturnType<typeof createServerApp>, 'uid-alice', 'todo_create_task', sharedPayload, nowSec)
    expect(sCreateCall.isError).toBe(false)
    const sCreated = sCreateCall.structuredContent as {
      scope: string
      listId: string
      taskId: string
      version: number
      listRevision: string
      membershipInstanceId: string
      task: { title: string, assigneeUid: string }
    }
    expect(sCreated).toMatchObject({
      scope: 'shared',
      listId: sharedListId,
      taskId: sharedUuid,
      version: 1,
      membershipInstanceId: aliceMembership,
      task: { title: '共享同 UUID 任务', assigneeUid: 'uid-bob' },
    })
    expect('notifyUids' in sCreated).toBe(false)
    expect(receivedEvents.some(e => e.uid === 'uid-bob' && e.type === 'shared_lists_changed')).toBe(true)

    // Replay shared mutation idempotently; changed payload -> mutation_reused
    const eventCount = receivedEvents.length
    const sharedReplay = await callSignedMcpTool(spyApp as unknown as ReturnType<typeof createServerApp>, 'uid-alice', 'todo_create_task', sharedPayload, nowSec)
    expect(sharedReplay.isError).toBe(false)
    expect(sharedReplay.structuredContent).toEqual(sCreated)
    expect(receivedEvents).toHaveLength(eventCount)
    const sReuseCall = await callSignedMcpTool(app, 'uid-alice', 'todo_create_task', {
      ...sharedPayload,
      title: '冲突标题',
    }, nowSec)
    expect(sReuseCall.isError).toBe(true)
    expect(sReuseCall.structuredContent).toMatchObject({ statusCode: 409, error: 'mutation_reused' })

    // Shared task limit reached (maxTasksPerList = 2)
    expect((await callSignedMcpTool(app, 'uid-alice', 'todo_create_task', {
      scope: 'shared',
      taskId: randomUUID(),
      mutationId: randomUUID(),
      listId: sharedListId,
      membershipInstanceId: aliceMembership,
      title: '第二条共享任务',
    }, nowSec)).isError).toBe(false)
    const sLimitCall = await callSignedMcpTool(app, 'uid-alice', 'todo_create_task', {
      scope: 'shared',
      taskId: randomUUID(),
      mutationId: randomUUID(),
      listId: sharedListId,
      membershipInstanceId: aliceMembership,
      title: '第三条超限共享任务',
    }, nowSec)
    expect(sLimitCall.isError).toBe(true)
    expect(sLimitCall.structuredContent).toMatchObject({ statusCode: 409, error: 'list_task_limit_reached' })

    // Membership changed after leave + rejoin
    const removeRes = await store.removeSharedMember('uid-bob', sharedListId, 'uid-bob', nowIso)
    expect(removeRes.status).toBe('ok')
    const bobRejoinMembership = randomUUID()
    const rejoinRes = await store.joinSharedInvite({
      uid: 'uid-bob',
      tokenHash: inviteTokenHash,
      displayName: 'Bob',
      membershipInstanceId: bobRejoinMembership,
      nowIso,
      limits,
    })
    expect(rejoinRes.status).toBe('joined')
    const sStaleMemberCall = await callSignedMcpTool(app, 'uid-bob', 'todo_create_task', {
      scope: 'shared',
      taskId: randomUUID(),
      mutationId: randomUUID(),
      listId: sharedListId,
      membershipInstanceId: bobMembership,
      title: '旧成员实例写入',
    }, nowSec)
    expect(sStaleMemberCall.isError).toBe(true)
    expect(sStaleMemberCall.structuredContent).toMatchObject({ statusCode: 409, error: 'membership_changed' })

    // 5. todo_get_task disambiguates identical UUID across personal vs shared
    const pDetailCall = await callSignedMcpTool(app, 'uid-alice', 'todo_get_task', {
      scope: 'personal',
      taskId: sharedUuid,
      listId: personalListId,
    }, nowSec)
    expect(pDetailCall.isError).toBe(false)
    expect(pDetailCall.structuredContent).toMatchObject({
      task: { scope: 'personal', title: '个人同 UUID 任务', listId: personalListId },
    })

    const pMismatchCall = await callSignedMcpTool(app, 'uid-alice', 'todo_get_task', {
      scope: 'personal',
      taskId: sharedUuid,
      listId: null,
    }, nowSec)
    expect(pMismatchCall.isError).toBe(true)
    expect(pMismatchCall.structuredContent).toMatchObject({ statusCode: 404, error: 'task_not_found' })

    const sDetailCall = await callSignedMcpTool(app, 'uid-alice', 'todo_get_task', {
      scope: 'shared',
      taskId: sharedUuid,
      listId: sharedListId,
    }, nowSec)
    expect(sDetailCall.isError).toBe(false)
    expect(sDetailCall.structuredContent).toMatchObject({
      task: {
        scope: 'shared',
        title: '共享同 UUID 任务',
        listId: sharedListId,
        membershipInstanceId: aliceMembership,
      },
    })

    // 6. todo_search_tasks scoping, tag AND filtering, query matching, truncation, and rejections
    const tagSearchCall = await callSignedMcpTool(app, 'uid-alice', 'todo_search_tasks', {
      scope: 'shared',
      listId: sharedListId,
      tags: ['#SAIER', 'ai'],
    }, nowSec)
    expect(tagSearchCall.isError).toBe(false)
    expect(tagSearchCall.structuredContent).toMatchObject({
      totalCount: 1,
      returnedCount: 1,
      truncated: false,
      items: [
        expect.objectContaining({ title: '共享同 UUID 任务', stepProgress: '0/1', linkCount: 1 }),
      ],
    })

    const inboxSearchCall = await callSignedMcpTool(app, 'uid-alice', 'todo_search_tasks', {
      scope: 'personal',
      inbox: true,
    }, nowSec)
    expect(inboxSearchCall.isError).toBe(false)
    expect(inboxSearchCall.structuredContent).toMatchObject({
      totalCount: 1,
      items: [
        expect.objectContaining({ title: '收件箱速记', listId: null, listTitle: '收件箱' }),
      ],
    })

    const truncSearchCall = await callSignedMcpTool(app, 'uid-alice', 'todo_search_tasks', {
      scope: 'all',
      limit: 2,
    }, nowSec)
    expect(truncSearchCall.isError).toBe(false)
    expect(truncSearchCall.structuredContent).toMatchObject({
      totalCount: 4,
      returnedCount: 2,
      truncated: true,
    })

    const notesQueryCall = await callSignedMcpTool(app, 'uid-alice', 'todo_search_tasks', {
      scope: 'personal',
      query: '导出进度',
    }, nowSec)
    expect(notesQueryCall.isError).toBe(false)
    expect(notesQueryCall.structuredContent).toMatchObject({
      totalCount: 1,
      items: [
        expect.objectContaining({ title: '个人同 UUID 任务', stepProgress: '1/2' }),
      ],
    })

    expect((await callSignedMcpTool(app, 'uid-alice', 'todo_search_tasks', { scope: 'all', listId: sharedListId }, nowSec)).structuredContent).toMatchObject({ statusCode: 400 })
    expect((await callSignedMcpTool(app, 'uid-alice', 'todo_search_tasks', { scope: 'shared', listId: null }, nowSec)).structuredContent).toMatchObject({ statusCode: 400 })
    expect((await callSignedMcpTool(app, 'uid-outsider', 'todo_search_tasks', { scope: 'shared', listId: sharedListId }, nowSec)).structuredContent).toMatchObject({ statusCode: 403, error: 'not_a_member' })
    expect((await callSignedMcpTool(app, 'uid-alice', 'todo_search_tasks', {
      scope: 'personal',
      listId: randomUUID(),
    }, nowSec)).structuredContent).toMatchObject({ statusCode: 404, error: 'list_not_found' })

    // 7. Personal maxTasks limit (402)
    for (let i = 0; i < 3; i += 1) {
      expect((await callSignedMcpTool(app, 'uid-alice', 'todo_create_task', {
        scope: 'personal',
        taskId: randomUUID(),
        mutationId: randomUUID(),
        listId: null,
        title: `配额任务 ${i}`,
      }, nowSec)).isError).toBe(false)
    }
    const overQuotaCall = await callSignedMcpTool(app, 'uid-alice', 'todo_create_task', {
      scope: 'personal',
      taskId: randomUUID(),
      mutationId: randomUUID(),
      listId: null,
      title: '超额个人任务',
    }, nowSec)
    expect(overQuotaCall.isError).toBe(true)
    expect(overQuotaCall.structuredContent).toMatchObject({ statusCode: 402, error: 'task_limit_exceeded', limit: 5 })

    unsubAlice()
    unsubBob()
  })

  it('rejects missing/non-UUID personal listId and sorts mixed PG timezone timestamps accurately as todo_sync_api', async () => {
    const { store, pg } = await createPgliteTodoAndSharedStore()
    try {
      await pg.exec('SET ROLE todo_sync_api;')
      await pg.exec('SET TIME ZONE \'Asia/Shanghai\';')
      const fixedNowMs = Date.parse('2026-12-29T08:00:00Z')
      const nowSec = Math.floor(fixedNowMs / 1000)
      const nowIso = new Date(fixedNowMs).toISOString()
      const eventHub = createTodoEventHub()
      let personalPushes = 0
      const pgSpyApp = new Hono()
      pgSpyApp.route('/internal/bot/todos', createBotDelegationRoutes({
        store,
        sharedStore: store,
        sharedLimits: {
          maxOwnedLists: 10,
          maxJoinedLists: 20,
          maxMembersPerList: 10,
          maxTasksPerList: 50,
          maxActiveInvitesPerList: 5,
        },
        secret: DELEGATION_SECRET,
        allowedSubjects: ['uid-pg-alice'],
        requireSubjectAllowlist: true,
        requireAccountStatusCheck: true,
        checkAccountStatus: async () => 'allow',
        eventHub,
        onTodosChanged: () => {
          personalPushes += 1
        },
        now: () => fixedNowMs,
      }))
      const app = pgSpyApp as unknown as ReturnType<typeof createServerApp>

      const badListCall = await callSignedMcpTool(app, 'uid-pg-alice', 'todo_create_task', {
        scope: 'personal',
        taskId: randomUUID(),
        mutationId: randomUUID(),
        listId: 'not-a-uuid',
        title: '非法 listId',
      }, nowSec)
      expect(badListCall.isError).toBe(true)
      expect(badListCall.structuredContent).toMatchObject({ statusCode: 400, error: 'invalid_list_id' })

      const missingListCall = await callSignedMcpTool(app, 'uid-pg-alice', 'todo_create_task', {
        scope: 'personal',
        taskId: randomUUID(),
        mutationId: randomUUID(),
        title: '缺少 listId',
      }, nowSec)
      expect(missingListCall.isError).toBe(true)
      expect(missingListCall.structuredContent).toMatchObject({ statusCode: 400, error: 'invalid_list_id' })

      const sharedListId = randomUUID()
      const membershipId = randomUUID()
      await store.createSharedList({
        id: sharedListId,
        ownerUid: 'uid-pg-alice',
        title: 'PG 共享项目',
        ownerDisplayName: 'Alice',
        membershipInstanceId: membershipId,
        nowIso,
        limits: {
          maxOwnedLists: 10,
          maxJoinedLists: 20,
          maxMembersPerList: 10,
          maxTasksPerList: 50,
          maxActiveInvitesPerList: 5,
        },
      })

      // Older shared task (+08:00), then newer personal task (Z) -> personal MUST sort first!
      const createdCall = await callSignedMcpTool(app, 'uid-pg-alice', 'todo_create_task', {
        scope: 'shared',
        taskId: randomUUID(),
        mutationId: randomUUID(),
        listId: sharedListId,
        membershipInstanceId: membershipId,
        title: 'PG 共享任务',
        tags: ['ylf-todo', 'ai'],
        checklistItems: [
          { displayName: '验证 PG 路径' },
        ],
      }, nowSec)
      expect(createdCall.isError).toBe(false)
      expect(createdCall.structuredContent).toMatchObject({
        scope: 'shared',
        listId: sharedListId,
        membershipInstanceId: membershipId,
      })

      await new Promise(resolve => setTimeout(resolve, 25))
      const personalPayload = {
        scope: 'personal',
        taskId: randomUUID(),
        mutationId: randomUUID(),
        listId: null,
        title: 'PG 较新个人任务',
        tags: ['ylf-todo', 'ai'],
      }
      const p1 = await callSignedMcpTool(app, 'uid-pg-alice', 'todo_create_task', personalPayload, nowSec)
      const p2 = await callSignedMcpTool(app, 'uid-pg-alice', 'todo_create_task', personalPayload, nowSec)
      expect(p1.isError).toBe(false)
      expect(p1.structuredContent).toMatchObject({ replayed: false })
      expect(p2.isError).toBe(false)
      expect(p2.structuredContent).toMatchObject({ replayed: true })
      expect(personalPushes).toBe(1)

      const searchCall = await callSignedMcpTool(app, 'uid-pg-alice', 'todo_search_tasks', {
        scope: 'all',
        tags: ['ylf-todo', 'ai'],
      }, nowSec)
      expect(searchCall.isError).toBe(false)
      const items = searchCall.structuredContent.items as Array<{ title: string }>
      expect(items.map(i => i.title)).toEqual(['PG 较新个人任务', 'PG 共享任务'])
    }
    finally {
      await pg.close()
    }
  }, 20_000)

  it('suppresses duplicate side effects on personal replay across SQLite and D1, preserves reminders timezone, and survives post-commit title lookup failures', async () => {
    const fixedNowMs = Date.parse('2026-12-29T08:00:00Z')
    const nowSec = Math.floor(fixedNowMs / 1000)
    const limits = {
      maxOwnedLists: 10,
      maxJoinedLists: 20,
      maxMembersPerList: 10,
      maxTasksPerList: 50,
      maxActiveInvitesPerList: 50,
    }

    for (const [label, store] of [
      [
        'sqlite',
        createSqliteTodoStore(),
      ],
      [
        'd1',
        createD1TodoStore(),
      ],
    ] as const) {
      const eventHub = createTodoEventHub()
      let personalEvents = 0
      let pushSchedules = 0
      const unsub = eventHub.subscribe('uid-alice', (e) => {
        if (e.type === 'todos_changed')
          personalEvents += 1
      })
      const app = new Hono()
      app.route('/internal/bot/todos', createBotDelegationRoutes({
        store,
        sharedStore: store,
        sharedLimits: limits,
        secret: DELEGATION_SECRET,
        allowedSubjects: ['uid-alice'],
        requireSubjectAllowlist: true,
        requireAccountStatusCheck: true,
        checkAccountStatus: async () => 'allow',
        eventHub,
        onTodosChanged: () => {
          pushSchedules += 1
        },
        now: () => fixedNowMs,
      }))
      const typedApp = app as unknown as ReturnType<typeof createServerApp>

      // Wall-clock reminder preserves caller timezone; invalid calendar date rejected
      const badDate = await callSignedMcpTool(typedApp, 'uid-alice', 'todo_create_task', {
        scope: 'personal',
        taskId: randomUUID(),
        mutationId: randomUUID(),
        listId: null,
        title: `非法日期-${label}`,
        reminderAt: '2027-02-30T12:30:00Z',
      }, nowSec)
      expect(badDate.isError).toBe(true)
      expect(badDate.structuredContent).toMatchObject({ statusCode: 400 })

      const payload = {
        scope: 'personal',
        taskId: randomUUID(),
        mutationId: randomUUID(),
        listId: null,
        title: `幂等提醒-${label}`,
        timeZone: 'Asia/Shanghai',
        reminderAt: '2026-12-30T09:00:00',
      }
      const r1 = await callSignedMcpTool(typedApp, 'uid-alice', 'todo_create_task', payload, nowSec)
      const r2 = await callSignedMcpTool(typedApp, 'uid-alice', 'todo_create_task', payload, nowSec)
      expect(r1.isError).toBe(false)
      expect(r1.structuredContent).toMatchObject({
        replayed: false,
        record: {
          value: {
            isReminderOn: true,
            reminderDateTime: {
              dateTime: '2026-12-30T09:00:00',
              timeZone: 'Asia/Shanghai',
            },
          },
        },
      })
      expect(r2.isError).toBe(false)
      expect(r2.structuredContent).toMatchObject({ replayed: true })
      expect(personalEvents).toBe(1)
      expect(pushSchedules).toBe(1)

      // Legacy signed create also retries with a fresh nonce and the same receipt.
      const path = '/internal/bot/todos/create'
      const body = JSON.stringify({
        taskId: randomUUID(),
        mutationId: randomUUID(),
        title: label,
      })
      const create = () => app.request(path, {
        method: 'POST',
        headers: signDelegationHeaders({
          path,
          uid: 'uid-alice',
          bodyText: body,
          timestampSec: nowSec,
        }),
        body,
      })
      const first = await create()
      const retry = await create()
      expect(first.status).toBe(200)
      expect(retry.status).toBe(200)
      expect(await retry.json()).toEqual(await first.json())
      expect(personalEvents).toBe(2)
      expect(pushSchedules).toBe(2)
      unsub()
    }

    // Post-commit list title lookup failure MUST still succeed and emit notifications
    const rawStore = createSqliteTodoStore()
    const listId = randomUUID()
    const listMut = await validateMutationRequest({
      mutationId: randomUUID(),
      id: listId,
      kind: 'list',
      version: 0,
      value: { title: '目标个人清单' },
    }, { isWebClient: false, dialect: rawStore.dialect })
    await rawStore.applyMutation('uid-alice', listMut)

    const sharedListId = randomUUID()
    const membershipId = randomUUID()
    await rawStore.createSharedList({
      id: sharedListId,
      ownerUid: 'uid-alice',
      title: '目标共享清单',
      ownerDisplayName: 'Alice',
      membershipInstanceId: membershipId,
      nowIso: new Date(fixedNowMs).toISOString(),
      limits,
    })

    const flakyStore = {
      ...rawStore,
      async exportLiveRecords(): Promise<never> {
        throw new Error('simulated post-commit personal read failure')
      },
      async listSharedLists(): Promise<never> {
        throw new Error('simulated post-commit shared read failure')
      },
    }
    const eventHub = createTodoEventHub()
    const seenTypes: string[] = []
    const unsubFlaky = eventHub.subscribe('uid-alice', e => seenTypes.push(e.type))
    let flakyPushes = 0
    const flakyApp = new Hono()
    flakyApp.route('/internal/bot/todos', createBotDelegationRoutes({
      store: flakyStore,
      sharedStore: flakyStore,
      sharedLimits: limits,
      secret: DELEGATION_SECRET,
      allowedSubjects: ['uid-alice'],
      requireSubjectAllowlist: true,
      requireAccountStatusCheck: true,
      checkAccountStatus: async () => 'allow',
      eventHub,
      onTodosChanged: () => {
        flakyPushes += 1
      },
      now: () => fixedNowMs,
    }))
    const typedFlaky = flakyApp as unknown as ReturnType<typeof createServerApp>

    const pRes = await callSignedMcpTool(typedFlaky, 'uid-alice', 'todo_create_task', {
      scope: 'personal',
      taskId: randomUUID(),
      mutationId: randomUUID(),
      listId,
      title: '个人提交成功但标题查询失败',
    }, nowSec)
    expect(pRes.isError).toBe(false)
    expect(flakyPushes).toBe(1)

    const sRes = await callSignedMcpTool(typedFlaky, 'uid-alice', 'todo_create_task', {
      scope: 'shared',
      taskId: randomUUID(),
      mutationId: randomUUID(),
      listId: sharedListId,
      membershipInstanceId: membershipId,
      title: '共享提交成功但标题查询失败',
    }, nowSec)
    expect(sRes.isError).toBe(false)
    expect(seenTypes).toEqual(['todos_changed', 'shared_lists_changed'])
    unsubFlaky()
  })

  it('degrades gracefully when shared storage is not ready and maps ExportSnapshotConflictError vs unexpected errors', async () => {
    const fixedNowMs = Date.parse('2026-12-29T08:00:00Z')
    const nowSec = Math.floor(fixedNowMs / 1000)
    const rawStore = createSqliteTodoStore()
    const seedMut = await validateMutationRequest({
      mutationId: randomUUID(),
      id: randomUUID(),
      kind: 'task',
      version: 0,
      value: { title: '个人任务保留', status: 'notStarted' },
    }, { isWebClient: false, dialect: rawStore.dialect })
    await rawStore.applyMutation('uid-alice', seedMut)

    const notReadySharedStore = {
      ...rawStore,
      async listSharedLists(): Promise<never> {
        throw new SharedStorageNotReadyError()
      },
    }
    const app = new Hono()
    app.route('/internal/bot/todos', createBotDelegationRoutes({
      store: rawStore,
      sharedStore: notReadySharedStore,
      sharedLimits: {
        maxOwnedLists: 10,
        maxJoinedLists: 20,
        maxMembersPerList: 10,
        maxTasksPerList: 50,
        maxActiveInvitesPerList: 5,
      },
      secret: DELEGATION_SECRET,
      allowedSubjects: ['uid-alice'],
      requireSubjectAllowlist: true,
      requireAccountStatusCheck: true,
      checkAccountStatus: async () => 'allow',
      now: () => fixedNowMs,
    }))
    const typedApp = app as unknown as ReturnType<typeof createServerApp>

    const listsCall = await callSignedMcpTool(typedApp, 'uid-alice', 'todo_list_lists', {}, nowSec)
    expect(listsCall.isError).toBe(false)
    expect(listsCall.structuredContent).toMatchObject({ sharedListsAvailable: false, sharedLists: [] })

    const allSearchCall = await callSignedMcpTool(typedApp, 'uid-alice', 'todo_search_tasks', { scope: 'all' }, nowSec)
    expect(allSearchCall.isError).toBe(false)
    expect(allSearchCall.structuredContent).toMatchObject({ totalCount: 1, sharedListsAvailable: false })

    const sharedSearchCall = await callSignedMcpTool(typedApp, 'uid-alice', 'todo_search_tasks', { scope: 'shared' }, nowSec)
    expect(sharedSearchCall.isError).toBe(true)
    expect(sharedSearchCall.structuredContent).toMatchObject({ statusCode: 503, error: 'shared_storage_not_ready' })

    const conflictStore = {
      ...rawStore,
      async exportLiveRecords(): Promise<never> {
        throw new ExportSnapshotConflictError()
      },
    }
    const conflictApp = new Hono()
    conflictApp.route('/internal/bot/todos', createBotDelegationRoutes({
      store: conflictStore,
      secret: DELEGATION_SECRET,
      allowedSubjects: ['uid-alice'],
      requireSubjectAllowlist: true,
      requireAccountStatusCheck: true,
      checkAccountStatus: async () => 'allow',
      now: () => fixedNowMs,
    }))
    const conflictCall = await callSignedMcpTool(conflictApp as unknown as ReturnType<typeof createServerApp>, 'uid-alice', 'todo_list_lists', {}, nowSec)
    expect(conflictCall.isError).toBe(true)
    expect(conflictCall.structuredContent).toMatchObject({ statusCode: 503, error: 'export_conflict' })

    const boomStore = {
      ...rawStore,
      async exportLiveRecords(): Promise<never> {
        throw new Error('sensitive internal stack detail')
      },
    }
    const boomApp = new Hono()
    boomApp.route('/internal/bot/todos', createBotDelegationRoutes({
      store: boomStore,
      secret: DELEGATION_SECRET,
      allowedSubjects: ['uid-alice'],
      requireSubjectAllowlist: true,
      requireAccountStatusCheck: true,
      checkAccountStatus: async () => 'allow',
      now: () => fixedNowMs,
    }))
    const boomRes = await callSignedMcp(boomApp as unknown as ReturnType<typeof createServerApp>, 'uid-alice', {
      jsonrpc: '2.0',
      id: 99,
      method: 'tools/call',
      params: { name: 'todo_list_lists', arguments: {} },
    }, nowSec)
    expect(boomRes.status).toBe(200)
    const boomJson = await boomRes.json()
    expect(boomJson).toMatchObject({
      error: { code: -32603, message: 'Internal error' },
    })
    expect(JSON.stringify(boomJson)).not.toContain('sensitive internal stack detail')
  })

  it('preserves pre-change reminder mutation receipts and reports unavailable shared store accurately on personal search', async () => {
    const fixedNowMs = Date.parse('2026-12-29T08:00:00Z')
    const nowSec = Math.floor(fixedNowMs / 1000)
    const store = createSqliteTodoStore()

    // Seed pre-change receipts: (a) explicit-offset verbatim string, (b) offset-free stored with timeZone='UTC'
    const explicitTaskId = randomUUID()
    const explicitMutationId = randomUUID()
    const legacyExplicitMut = await validateMutationRequest({
      mutationId: explicitMutationId,
      id: explicitTaskId,
      kind: 'task',
      version: 0,
      value: {
        title: '旧版显式偏移提醒',
        status: 'notStarted',
        importance: 'normal',
        isReminderOn: true,
        reminderDateTime: {
          dateTime: '2026-12-30T09:00:00Z',
          timeZone: 'UTC',
        },
      },
    }, { isWebClient: false, dialect: store.dialect })
    await store.applyMutation('uid-alice', legacyExplicitMut)

    const wallTaskId = randomUUID()
    const wallMutationId = randomUUID()
    const legacyWallMut = await validateMutationRequest({
      mutationId: wallMutationId,
      id: wallTaskId,
      kind: 'task',
      version: 0,
      value: {
        title: '旧版无偏移提醒',
        status: 'notStarted',
        importance: 'normal',
        isReminderOn: true,
        reminderDateTime: {
          dateTime: '2026-12-30T09:00:00',
          timeZone: 'UTC',
        },
      },
    }, { isWebClient: false, dialect: store.dialect })
    await store.applyMutation('uid-alice', legacyWallMut)

    // App with NO sharedStore configured
    const app = new Hono()
    app.route('/internal/bot/todos', createBotDelegationRoutes({
      store,
      secret: DELEGATION_SECRET,
      allowedSubjects: ['uid-alice'],
      requireSubjectAllowlist: true,
      requireAccountStatusCheck: true,
      checkAccountStatus: async () => 'allow',
      now: () => fixedNowMs,
    }))
    const typedApp = app as unknown as ReturnType<typeof createServerApp>

    const replayExplicit = await callSignedMcpTool(typedApp, 'uid-alice', 'todo_create_task', {
      scope: 'personal',
      taskId: explicitTaskId,
      mutationId: explicitMutationId,
      listId: null,
      title: '旧版显式偏移提醒',
      reminderAt: '2026-12-30T09:00:00Z',
    }, nowSec)
    expect(replayExplicit.isError).toBe(false)
    expect(replayExplicit.structuredContent).toMatchObject({
      replayed: true,
      taskId: explicitTaskId,
      record: {
        value: {
          reminderDateTime: {
            dateTime: '2026-12-30T09:00:00Z',
            timeZone: 'UTC',
          },
        },
      },
    })

    const replayWall = await callSignedMcpTool(typedApp, 'uid-alice', 'todo_create_task', {
      scope: 'personal',
      taskId: wallTaskId,
      mutationId: wallMutationId,
      listId: null,
      title: '旧版无偏移提醒',
      timeZone: 'Asia/Shanghai',
      reminderAt: '2026-12-30T09:00:00',
    }, nowSec)
    expect(replayWall.isError).toBe(false)
    expect(replayWall.structuredContent).toMatchObject({
      replayed: true,
      taskId: wallTaskId,
    })

    // Mismatched payload with same mutationId MUST still fail with 409 mutation_reused
    const reused = await callSignedMcpTool(typedApp, 'uid-alice', 'todo_create_task', {
      scope: 'personal',
      taskId: wallTaskId,
      mutationId: wallMutationId,
      listId: null,
      title: '被篡改的标题',
      timeZone: 'Asia/Shanghai',
      reminderAt: '2026-12-30T09:00:00',
    }, nowSec)
    expect(reused.isError).toBe(true)
    expect(reused.structuredContent).toMatchObject({
      statusCode: 409,
      error: 'mutation_reused',
    })

    // Personal-only search with no sharedStore reports sharedListsAvailable: false
    const personalSearch = await callSignedMcpTool(typedApp, 'uid-alice', 'todo_search_tasks', {
      scope: 'personal',
    }, nowSec)
    expect(personalSearch.isError).toBe(false)
    expect(personalSearch.structuredContent).toMatchObject({
      sharedListsAvailable: false,
      totalCount: 2,
    })
  })

  it('matches golden deterministic UUID vectors for @yunlefun/todo/domain parity', async () => {
    const vectors: Array<[string, string]> = [
      ['yunle-todo-bot-step-v1:12345678-1234-4234-8234-1234567890ab:0:第一步', 'b0dda07f-0014-5e80-a338-72aeaddee8fe'],
      ['hello-world-seed', 'b3f75180-bd84-58cc-95ba-085efc91139b'],
      ['yunle-todo:中文:🚀', 'f54a1820-723e-58f1-b8ed-0647d4adf172'],
    ]
    for (const [seed, expected] of vectors) {
      expect(await deterministicUuidFromSeed(seed)).toBe(expected)
    }
  })
})
