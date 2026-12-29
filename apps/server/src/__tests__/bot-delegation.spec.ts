import { createHash, createHmac, randomUUID } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { createServerApp } from '../app.js'
import { resolveServerConfig } from '../config.js'
import { createEntitlementResolver } from '../entitlements/resolver.js'
import { createBotDelegationRoutes } from '../integrations/bot-delegation-routes.js'
import { createD1Store } from '../storage/d1-store.js'
import { createNodeSqliteStore, initNodeSqliteSchema } from '../storage/node-sqlite-store.js'
import { createTodoEventHub } from '../todo/events.js'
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

  it('does not mount /internal/bot/todos/mcp or /v2/* and deduplicates legacy create retries across SQLite and D1', async () => {
    const fixedNowMs = Date.parse('2026-12-29T08:00:00Z')
    const nowSec = Math.floor(fixedNowMs / 1000)

    const externalApp = createServerApp({
      config: resolveServerConfig({
        AUTH_MODE: 'external',
        EXTERNAL_AUTH_ISSUER: 'https://auth.yunle.fun/api/auth',
        TODO_RESOURCE: 'https://todo-api.yunle.fun',
        EXTERNAL_REQUIRE_STATUS_CHECK: 'false',
        ALLOWED_SUBJECTS: 'uid-alice',
        REQUIRE_SUBJECT_ALLOWLIST: 'true',
        TODO_BOT_DELEGATION_SECRET: DELEGATION_SECRET,
      }),
      store: createSqliteTodoStore(),
      now: () => fixedNowMs,
    })

    for (const removedPath of [
      '/internal/bot/todos/mcp',
      '/internal/bot/todos/v2/lists',
      '/internal/bot/todos/v2/create',
    ]) {
      const removedRes = await externalApp.request(removedPath, {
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
      const createPath = '/internal/bot/todos/create'
      const body = JSON.stringify({
        taskId: randomUUID(),
        mutationId: randomUUID(),
        title: label,
      })
      const send = () => app.request(createPath, {
        method: 'POST',
        headers: signDelegationHeaders({
          path: createPath,
          uid: 'uid-alice',
          bodyText: body,
          timestampSec: nowSec,
        }),
        body,
      })
      const first = await send()
      const retry = await send()
      expect(first.status).toBe(200)
      expect(retry.status).toBe(200)
      expect(await retry.json()).toEqual(await first.json())
      expect(personalEvents).toBe(1)
      expect(pushSchedules).toBe(1)
      unsub()
    }
  })
})
