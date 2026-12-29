import type { IntegrationProvider } from '../integrations/types.js'
import type { PgClientLike, PgPoolLike } from '../storage/postgres-store.js'
import { Buffer } from 'node:buffer'
import { createHmac } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { createServerApp } from '../app.js'
import { createCosAttachmentClient } from '../attachments/cos-client.js'
import { resolveServerConfig } from '../config.js'
import {
  MAX_SMART_ADD_IMAGE_BYTES,
  MAX_SMART_ADD_IMAGE_DIMENSION,
  parseDrafts,
  validateSmartAddImage,
} from '../entitlements/smart-add.js'
import { createD1Store } from '../storage/d1-store.js'
import { createNodeSqliteStore, initNodeSqliteSchema } from '../storage/node-sqlite-store.js'
import { createPostgresTodoStore } from '../storage/postgres-store.js'
import { createD1TestDatabase } from './d1-shim.js'

const MIGRATION_0001 = readFileSync(
  fileURLToPath(new URL('../../migrations/0001_init.sql', import.meta.url).href),
  'utf8',
)
const MIGRATION_0002 = readFileSync(
  fileURLToPath(new URL('../../migrations/0002_integrations.sql', import.meta.url).href),
  'utf8',
)
const MIGRATION_0003 = readFileSync(
  fileURLToPath(new URL('../../migrations/0003_microsoft_todo.sql', import.meta.url).href),
  'utf8',
)
const MIGRATION_0004 = readFileSync(
  fileURLToPath(new URL('../../migrations/0004_attachments.sql', import.meta.url).href),
  'utf8',
)
const MIGRATION_0011 = readFileSync(
  fileURLToPath(new URL('../../migrations/0011_todo_mutations_retention.sql', import.meta.url).href),
  'utf8',
)
const MIGRATION_0012 = readFileSync(
  fileURLToPath(new URL('../../migrations/0012_todo_record_created_at.sql', import.meta.url).href),
  'utf8',
)
const MIGRATION_0013 = readFileSync(
  fileURLToPath(new URL('../../migrations/0013_todo_last_activity.sql', import.meta.url).href),
  'utf8',
)
const FULL_MIGRATION_SQL = `${MIGRATION_0001}\n\n${MIGRATION_0002}\n\n${MIGRATION_0003}\n\n${MIGRATION_0004}\n\n${MIGRATION_0011}\n\n${MIGRATION_0012}\n\n${MIGRATION_0013}`

const TEST_KEY = 'test-entitlements-encryption-key-at-least-32-bytes!'

function makeUuid(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
}

function makeTestApp(
  driver: 'node-sqlite' | 'd1',
  options: {
    authMode?: 'external' | 'self-hosted'
    env?: Record<string, string | undefined>
    fetchImpl?: typeof fetch
    integrationProviders?: Array<IntegrationProvider<any>>
    now?: () => number
    serveRuntimeConfig?: boolean
  } = {},
) {
  const authMode = options.authMode ?? 'external'
  const config = resolveServerConfig({
    AUTH_MODE: authMode,
    PUBLIC_ORIGIN: 'https://todo-api.example.com',
    CORS_ORIGINS: 'https://todo.example.com',
    ...(authMode === 'self-hosted'
      ? { JWT_SECRET: TEST_KEY }
      : { INTEGRATION_ENCRYPTION_KEY: TEST_KEY }),
    ...options.env,
  })

  let cleanup: () => void
  const store = (() => {
    if (driver === 'node-sqlite') {
      const db = new DatabaseSync(':memory:')
      initNodeSqliteSchema(db, FULL_MIGRATION_SQL)
      cleanup = () => db.close()
      return createNodeSqliteStore(db)
    }
    const { db, d1 } = createD1TestDatabase(FULL_MIGRATION_SQL)
    cleanup = () => db.close()
    return createD1Store(d1)
  })()

  const cosClient = config.attachmentsEnabled
    ? createCosAttachmentClient({
        bucket: config.attachmentCosBucket,
        region: config.attachmentCosRegion,
        secretId: config.attachmentCosSecretId,
        secretKey: config.attachmentCosSecretKey,
        fetchImpl: async () => new Response(null, { status: 200 }),
        now: options.now,
      })
    : undefined

  const app = createServerApp({
    config,
    store,
    cosClient,
    fetchImpl: options.fetchImpl,
    integrationProviders: options.integrationProviders,
    integrationDebounceMs: 0,
    now: options.now,
    serveRuntimeConfig: options.serveRuntimeConfig,
    authVerifier: {
      async verifyAccessToken(token) {
        const [uid, clientId = 'todo-web'] = token.split('.')
        return {
          uid,
          clientId,
          scopes: [
            'openid',
            'profile',
            'todos:read',
            'todos:write',
          ],
        }
      },
    },
  })

  return { app, store, config, cleanup }
}

describe.each(['node-sqlite', 'd1'] as const)('membership entitlements (%s)', (driver) => {
  it('allows official clients without todos:ai or maxMicroPoints and validates requestId and official clientId in points mode', async () => {
    const secret = 'test-only-independent-signing-key-12345678'
    const requestId = makeUuid(1)
    const path = '/internal/v1/ai/generate'
    const runtime = vi.fn((init?: RequestInit) => {
      const body = String(init?.body)
      const headers = new Headers(init?.headers)
      expect(init?.redirect).toBe('error')
      expect(headers.has('authorization')).toBe(false)
      expect(headers.get('x-ai-signature')).toBe(createHmac('sha256', secret).update(['POST', path, body].join('\n')).digest('hex'))
      const parsed = JSON.parse(body) as Record<string, unknown>
      expect(parsed).toMatchObject({
        appId: 'todo',
        capability: 'smart-add',
        input: { text: '会议', today: '2026-12-17' },
        timestamp: expect.any(Number),
        maxMicroPoints: 5000,
      })
      expect(typeof parsed.requestId).toBe('string')
      return Response.json({
        result: {
          tasks: [
            {
              title: '会议',
              date: '',
              time: '',
              important: false,
            },
          ],
        },
        operationId: 'op1',
        chargedMicroPoints: 120,
      })
    })
    const { app, cleanup } = makeTestApp(driver, {
      env: {
        EXTERNAL_ACCOUNT_STATUS_URL: 'https://status.internal/check',
        EXTERNAL_ACCOUNT_STATUS_SECRET: 'status-secret-123',
        TODO_AI_SIGNING_SECRET: secret,
        TODO_AI_MAX_MICRO_POINTS: '5000',
      },
      fetchImpl: async (input, init) => {
        if (String(input) === 'https://status.internal/check') {
          const { uid, clientId } = JSON.parse(String(init?.body))
          return Response.json({
            uid,
            clientId,
            active: true,
            membershipActive: true,
          })
        }
        expect(String(input)).toBe(`http://yunlefun-ai-runtime:3000${path}`)
        return runtime(init)
      },
    })
    const submit = (
      uid: string,
      clientId = 'todo-web',
      extra: Record<string, unknown> = { requestId },
    ) => app.request('/v1/todos/smart-add', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${uid}.${clientId}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: '会议',
        today: '2026-12-17',
        ...extra,
      }),
    })
    try {
      // Unofficial client is rejected with 403 and reports authorized=false in entitlements
      expect((await submit('uid-member', 'augma-todo-macos')).status).toBe(403)
      const unofficialAccess = await app.request('/v1/todos/entitlements', {
        headers: { Authorization: 'Bearer uid-member.augma-todo-macos' },
      })
      expect(await unofficialAccess.json()).toMatchObject({
        smartAddPoints: { authorized: false, maxMicroPoints: 5000 },
        smartAddImage: { enabled: false, maxImageBytes: MAX_SMART_ADD_IMAGE_BYTES },
      })

      // Unknown body fields, invalid requestId, and mismatched legacy maxMicroPoints return 400
      expect((await submit('uid-member', 'todo-web', { requestId, uid: 'other' })).status).toBe(400)
      expect((await submit('uid-member', 'todo-web', { requestId: 'NOT-UUID' })).status).toBe(400)
      expect((await submit('uid-member', 'todo-web', { requestId, maxMicroPoints: 6000 })).status).toBe(400)
      expect(runtime).not.toHaveBeenCalled()

      // Official clients without todos:ai succeed without passing maxMicroPoints
      for (const clientId of ['todo-web', 'todo-android', 'todo-windows'] as const) {
        const access = await app.request('/v1/todos/entitlements', {
          headers: { Authorization: `Bearer uid-${clientId}.${clientId}` },
        })
        expect(await access.json()).toMatchObject({
          smartAddPoints: { authorized: true, maxMicroPoints: 5000 },
        })
        const response = await submit(`uid-${clientId}`, clientId, { requestId })
        expect(response.status).toBe(200)
        expect(await response.json()).toMatchObject({ chargedMicroPoints: 120, operationId: 'op1' })
      }
      expect(runtime).toHaveBeenCalledTimes(3)
    }
    finally {
      cleanup()
    }
  })

  it('only sends member text to DeepSeek, validates drafts and never writes on preview', async () => {
    const tasks = [
      {
        title: '开会',
        date: '2026-12-18',
        time: '09:00',
        important: true,
      },
      { title: '买牛奶', date: '', time: '' },
    ]
    let now = Date.now()
    let finish!: () => void
    const pending = new Promise<void>((resolve) => {
      finish = resolve
    })
    const provider = vi.fn((_init?: RequestInit) => Response.json({
      choices: [
        {
          finish_reason: 'stop',
          message: {
            content: JSON.stringify({ tasks }),
          },
        },
      ],
    }))
    const { app, store, cleanup } = makeTestApp(driver, {
      now: () => now,
      env: {
        EXTERNAL_ACCOUNT_STATUS_URL: 'https://status.internal/check',
        EXTERNAL_ACCOUNT_STATUS_SECRET: 'status-secret-123',
        DEEPSEEK_API_KEY: 'test-only',
      },
      fetchImpl: async (input, init) => {
        if (String(input) === 'https://api.deepseek.com/chat/completions') {
          const response = provider(init)
          if (provider.mock.calls.length === 1)
            await pending
          return response
        }
        const { uid, clientId } = JSON.parse(String(init?.body))
        return Response.json({
          uid,
          clientId,
          active: true,
          membershipActive: uid.startsWith('uid-member'),
        })
      },
    })
    function preview(uid: string, today = '2026-12-17', extra: Record<string, unknown> = {}) {
      return app.request('/v1/todos/smart-add', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${uid}.todo-web`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '明早九点开会并标为重要，再买牛奶', today, ...extra }),
      })
    }
    try {
      expect((await preview('uid-free')).status).toBe(403)
      expect((await preview('uid-member', '2026-02-30')).status).toBe(400)
      expect((await preview('uid-member', '2026-12-17', { maxMicroPoints: 5000 })).status).toBe(409)
      expect(provider).not.toHaveBeenCalled()
      const first = preview('uid-member', '2026-12-17', {
        requestId: makeUuid(99),
      })
      await vi.waitFor(() => expect(provider).toHaveBeenCalledTimes(1))
      const init = provider.mock.calls[0]![0]!
      expect(init.redirect).toBe('error')
      expect(new Headers(init.headers).get('authorization')).toBe('Bearer test-only')
      expect(JSON.parse(String(init.body))).toMatchObject({
        model: 'deepseek-flash',
        thinking: { type: 'disabled' },
        response_format: { type: 'json_object' },
        messages: [
          expect.objectContaining({ role: 'system' }),
          expect.objectContaining({ role: 'user' }),
        ],
      })
      now += 11000
      expect((await preview('uid-member')).status).toBe(429)
      expect(provider).toHaveBeenCalledTimes(1)
      finish()
      const response = await first
      expect(response.headers.get('Yunle-Todo-Subject')).toBe('uid-member')
      expect(await response.json()).toEqual({
        tasks: [
          tasks[0],
          { ...tasks[1], important: false },
        ],
      })
      expect(await store.exportLiveRecords('uid-member')).toEqual([])
      provider.mockReturnValueOnce(new Response(null, { status: 503 }))
      expect((await preview('uid-member')).status).toBe(502)
      expect((await preview('uid-member')).status).toBe(429)
      tasks[0]!.time = '25:60'
      expect((await preview('uid-member2')).status).toBe(502)
      Object.assign(tasks[0]!, { time: '09:00', important: 'false' })
      expect((await preview('uid-member3')).status).toBe(502)
      expect(provider).toHaveBeenCalledTimes(4)
    }
    finally {
      cleanup()
    }
  })

  it('unlocks all features in self-hosted mode and enforces 2000/configured live task cap for free users only', async () => {
    // 1. Self-hosted mode returns self_hosted tier with unlimited tasks
    const selfHosted = makeTestApp(driver, { authMode: 'self-hosted', serveRuntimeConfig: true })
    try {
      const entRes = await selfHosted.app.request('/v1/todos/entitlements', {
        headers: { Authorization: 'Bearer uid-self.todo-web' },
      })
      expect(entRes.status).toBe(200)
      expect(await entRes.json()).toMatchObject({
        tier: 'self_hosted',
        membershipActive: true,
        membershipStatus: 'not_applicable',
        limits: { maxTasks: null },
        features: {
          microsoftManagedSync: true,
          microsoftAttachmentImport: true,
          dotAutoPush: true,
          dotManualPush: true,
          dotManualPushCooldownSeconds: 0,
        },
      })
      const selfRuntimeRes = await selfHosted.app.request('/runtime-config.json')
      expect(selfRuntimeRes.status).toBe(200)
      expect(await selfRuntimeRes.json()).not.toHaveProperty('membershipUrl')
    }
    finally {
      selfHosted.cleanup()
    }

    // 2. External mode with status endpoint + custom free cap = 2
    const membershipMap: Record<string, boolean | 'unavailable'> = {
      'uid-free': false,
      'uid-member': true,
    }
    const appCtx = makeTestApp(driver, {
      serveRuntimeConfig: true,
      env: {
        EXTERNAL_ACCOUNT_STATUS_URL: 'https://status.internal/check',
        EXTERNAL_ACCOUNT_STATUS_SECRET: 'status-secret-123',
        TODO_FREE_MAX_TASKS: '2',
        TODO_MEMBERSHIP_URL: 'https://www.yunle.fun/pricing',
        TODO_COS_BUCKET: 'bucket-test',
        TODO_COS_SECRET_ID: 'cos-id',
        TODO_COS_SECRET_KEY: 'cos-key',
      },
      fetchImpl: async (input, init) => {
        if (String(input) === 'https://status.internal/check') {
          const body = JSON.parse(String(init?.body ?? '{}')) as { uid: string, clientId: string }
          const state = membershipMap[body.uid]
          if (state === 'unavailable')
            return new Response('unavailable', { status: 503 })
          return Response.json({
            uid: body.uid,
            clientId: body.clientId,
            active: true,
            membershipActive: state === true,
          })
        }
        return new Response('not found', { status: 404 })
      },
    })

    try {
      const freeToken = 'Bearer uid-free.todo-web'
      const memberToken = 'Bearer uid-member.todo-web'

      // Free user hits 2 active tasks limit; completed tasks, lists, and idempotent replay do not fail
      const listRes = await appCtx.app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: { 'Authorization': freeToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: makeUuid(100),
          id: makeUuid(1),
          kind: 'list',
          version: 0,
          value: { title: '工作清单' },
        }),
      })
      expect(listRes.status).toBe(200)

      for (const idx of [1, 2]) {
        const res = await appCtx.app.request('/v1/todos/mutations', {
          method: 'POST',
          headers: { 'Authorization': freeToken, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            mutationId: makeUuid(200 + idx),
            id: makeUuid(10 + idx),
            kind: 'task',
            version: 0,
            value: {
              title: `活跃任务 ${idx}`,
              status: 'notStarted',
              listId: makeUuid(1),
            },
          }),
        })
        expect(res.status).toBe(200)
      }

      // Idempotent replay of the 2nd task succeeds even at cap
      const replayRes = await appCtx.app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: { 'Authorization': freeToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: makeUuid(202),
          id: makeUuid(12),
          kind: 'task',
          version: 0,
          value: {
            title: '活跃任务 2',
            status: 'notStarted',
            listId: makeUuid(1),
          },
        }),
      })
      expect(replayRes.status).toBe(200)

      // 3rd uncompleted task is rejected with 402 task_limit_exceeded
      const blockedRes = await appCtx.app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: { 'Authorization': freeToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: makeUuid(203),
          id: makeUuid(13),
          kind: 'task',
          version: 0,
          value: { title: '超限任务 3', status: 'notStarted' },
        }),
      })
      expect(blockedRes.status).toBe(402)
      expect(await blockedRes.json()).toMatchObject({
        statusCode: 402,
        error: 'task_limit_exceeded',
        limit: 2,
      })

      // Creating a completed task directly is ALSO blocked when live task limit is reached
      const completedCreateRes = await appCtx.app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: { 'Authorization': freeToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: makeUuid(204),
          id: makeUuid(14),
          kind: 'task',
          version: 0,
          value: { title: '历史已完成任务', status: 'completed' },
        }),
      })
      expect(completedCreateRes.status).toBe(402)

      // Import preview & apply block BOTH active and completed new tasks when at cap (lists still ready)
      const previewRes = await appCtx.app.request('/v1/todos/import/preview', {
        method: 'POST',
        headers: { 'Authorization': freeToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutations: [
            {
              mutationId: makeUuid(301),
              id: makeUuid(21),
              kind: 'list',
              version: 0,
              value: { title: '导入清单' },
            },
            {
              mutationId: makeUuid(302),
              id: makeUuid(22),
              kind: 'task',
              version: 0,
              value: {
                title: '导入活跃超限',
                status: 'notStarted',
                listId: makeUuid(21),
              },
            },
            {
              mutationId: makeUuid(303),
              id: makeUuid(23),
              kind: 'task',
              version: 0,
              value: {
                title: '导入已完成超限',
                status: 'completed',
                listId: makeUuid(21),
              },
            },
          ],
        }),
      })
      expect(previewRes.status).toBe(200)
      expect(await previewRes.json()).toEqual({
        items: [
          {
            id: makeUuid(21),
            status: 'ready',
          },
          {
            id: makeUuid(22),
            status: 'limit_exceeded',
          },
          {
            id: makeUuid(23),
            status: 'limit_exceeded',
          },
        ],
      })

      // Completing task 1 succeeds, and still occupies a slot (new task remains blocked)
      const completeRes = await appCtx.app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: { 'Authorization': freeToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: makeUuid(205),
          id: makeUuid(11),
          kind: 'task',
          version: 1,
          value: {
            title: '活跃任务 1',
            status: 'completed',
            listId: makeUuid(1),
          },
        }),
      })
      expect(completeRes.status).toBe(200)

      const stillBlockedAfterComplete = await appCtx.app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: { 'Authorization': freeToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: makeUuid(206),
          id: makeUuid(13),
          kind: 'task',
          version: 0,
          value: { title: '完成后仍超限', status: 'notStarted' },
        }),
      })
      expect(stillBlockedAfterComplete.status).toBe(402)

      // Deleting task 1 frees a slot so task 3 can now be created
      const deleteRes = await appCtx.app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: { 'Authorization': freeToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: makeUuid(207),
          id: makeUuid(11),
          kind: 'task',
          version: 2,
          value: null,
        }),
      })
      expect(deleteRes.status).toBe(200)

      const unblockedRes = await appCtx.app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: { 'Authorization': freeToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: makeUuid(208),
          id: makeUuid(13),
          kind: 'task',
          version: 0,
          value: { title: '删除释出名额后创建', status: 'notStarted' },
        }),
      })
      expect(unblockedRes.status).toBe(200)

      // Entitlements snapshot reflects totalLiveTasks & shared quota
      const freeEntRes = await appCtx.app.request('/v1/todos/entitlements', {
        headers: { Authorization: freeToken },
      })
      expect(freeEntRes.status).toBe(200)
      expect(await freeEntRes.json()).toMatchObject({
        tier: 'free',
        membershipActive: false,
        membershipStatus: 'inactive',
        limits: { maxTasks: 2 },
        usage: { activeTasks: 2, totalLiveTasks: 2, totalLiveLists: 1 },
        attachments: {
          enabled: true,
          quota: {
            quotaBytes: 100 * 1024 * 1024,
            usedBytes: 0,
          },
        },
      })

      // Runtime config exposes membershipUrl when configured
      const runtimeCfgRes = await appCtx.app.request('/runtime-config.json')
      expect(runtimeCfgRes.status).toBe(200)
      expect(await runtimeCfgRes.json()).toMatchObject({
        membershipUrl: 'https://www.yunle.fun/pricing',
      })

      // Upgrade uid-free -> member and call ?refresh=1 to bypass cache immediately
      membershipMap['uid-free'] = true
      const refreshedRes = await appCtx.app.request('/v1/todos/entitlements?refresh=1', {
        headers: { Authorization: freeToken },
      })
      expect(refreshedRes.status).toBe(200)
      expect(await refreshedRes.json()).toMatchObject({
        tier: 'member',
        membershipActive: true,
        membershipStatus: 'active',
        limits: { maxTasks: null },
        attachments: {
          enabled: true,
          quota: {
            quotaBytes: 1024 * 1024 * 1024,
          },
        },
      })

      // Now member can create beyond 2 tasks, and after downgrade existing edits/completions still work
      for (const idx of [4, 5]) {
        const res = await appCtx.app.request('/v1/todos/mutations', {
          method: 'POST',
          headers: { 'Authorization': freeToken, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            mutationId: makeUuid(210 + idx),
            id: makeUuid(30 + idx),
            kind: 'task',
            version: 0,
            value: { title: `会员任务 ${idx}`, status: 'notStarted' },
          }),
        })
        expect(res.status).toBe(200)
      }

      // Downgrade back to free -> edits & deletes on existing tasks still allowed (even though activeTasks = 4 > 2)
      membershipMap['uid-free'] = false
      await appCtx.app.request('/v1/todos/entitlements?refresh=1', {
        headers: { Authorization: freeToken },
      })
      const editOverLimitRes = await appCtx.app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: { 'Authorization': freeToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: makeUuid(220),
          id: makeUuid(34),
          kind: 'task',
          version: 1,
          value: { title: '降级后编辑仍放行', status: 'notStarted' },
        }),
      })
      expect(editOverLimitRes.status).toBe(200)

      // Member user quota & upstream unavailable behavior: quota fails closed (503), todo mutations fail-open
      const memberQuotaOk = await appCtx.app.request('/v1/todos/attachments/quota', {
        headers: { Authorization: memberToken },
      })
      expect(memberQuotaOk.status).toBe(200)

      // Switch uid-unavail to unavailable -> /attachments/quota returns 503 (never silently downgrades to 100 MiB!), while /mutations still succeeds
      membershipMap['uid-unavail'] = 'unavailable'
      const unavailQuotaRes = await appCtx.app.request('/v1/todos/attachments/quota', {
        headers: { Authorization: 'Bearer uid-unavail.todo-web' },
      })
      expect(unavailQuotaRes.status).toBe(503)

      const unavailEntRes = await appCtx.app.request('/v1/todos/entitlements', {
        headers: { Authorization: 'Bearer uid-unavail.todo-web' },
      })
      expect(unavailEntRes.status).toBe(200)
      expect(await unavailEntRes.json()).toMatchObject({
        tier: 'free',
        membershipActive: false,
        membershipStatus: 'unavailable',
        limits: { maxTasks: null },
        attachments: {
          enabled: true,
          quotaUnavailable: true,
          quota: null,
        },
      })

      const unavailMutRes = await appCtx.app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer uid-unavail.todo-web', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: makeUuid(401),
          id: makeUuid(41),
          kind: 'task',
          version: 0,
          value: { title: '状态波动时仍可记待办', status: 'notStarted' },
        }),
      })
      expect(unavailMutRes.status).toBe(200)
    }
    finally {
      appCtx.cleanup()
    }
  })

  it('gates Microsoft managed sync and Dot. auto-push by membership, enforces Dot. free manual cooldown, and triggers Dot. after Microsoft sync', async () => {
    let nowMs = 1_765_200_000_000
    const membershipMap: Record<string, boolean | 'unavailable'> = {
      'uid-free': false,
      'uid-member': true,
      'uid-unavail': 'unavailable',
    }
    const dotPushes: Array<{ uid: string, forceRefresh?: boolean }> = []

    const mockDotProvider: IntegrationProvider<{ deviceId: string }> = {
      id: 'dot_text_api',
      displayName: 'Dot. 墨水屏',
      description: 'Mock Dot provider',
      requiresSecret: true,
      validateConfig(raw) {
        const obj = raw as { deviceId?: string }
        return { deviceId: obj.deviceId || 'DEV-1' }
      },
      buildPreview(_records, config) {
        return { title: 'Preview', message: config.deviceId, signature: '1 条' }
      },
      async push(ctx) {
        dotPushes.push({ uid: ctx.uid, forceRefresh: ctx.forceRefresh })
        return { ok: true, message: 'ok' }
      },
    }

    const appCtx = makeTestApp(driver, {
      now: () => nowMs,
      integrationProviders: [mockDotProvider],
      env: {
        EXTERNAL_ACCOUNT_STATUS_URL: 'https://status.internal/check',
        EXTERNAL_ACCOUNT_STATUS_SECRET: 'status-secret-123',
        MS_TODO_CLIENT_ID: 'ms-cid',
        MS_TODO_CLIENT_SECRET: 'ms-sec',
        MS_TODO_TOKEN_ENCRYPTION_KEY: TEST_KEY,
        TODO_DOT_FREE_MANUAL_PUSH_COOLDOWN_SECONDS: '60',
      },
      fetchImpl: async (input, init) => {
        const url = String(input)
        if (url === 'https://status.internal/check') {
          const body = JSON.parse(String(init?.body ?? '{}')) as { uid: string, clientId: string }
          const state = membershipMap[body.uid]
          if (state === 'unavailable')
            return new Response('unavailable', { status: 503 })
          return Response.json({
            uid: body.uid,
            clientId: body.clientId,
            active: true,
            membershipActive: state === true,
          })
        }
        if (url === 'https://login.microsoftonline.com/common/oauth2/v2.0/token') {
          return Response.json({
            token_type: 'Bearer',
            access_token: 'ms-at-1',
            refresh_token: 'ms-rt-1',
            expires_in: 3600,
          })
        }
        if (url === 'https://graph.microsoft.com/v1.0/me/todo/lists') {
          return Response.json({
            value: [
              { id: 'ms-list-1', displayName: '微软清单' },
            ],
          })
        }
        if (url.includes('/lists/ms-list-1/tasks')) {
          return Response.json({
            value: [
              { id: 'ms-task-1', title: '微软同步来的任务', status: 'notStarted' },
            ],
          })
        }
        return new Response('not found', { status: 404 })
      },
    })

    try {
      const freeToken = 'Bearer uid-free.todo-web'
      const memberToken = 'Bearer uid-member.todo-web'
      const unavailToken = 'Bearer uid-unavail.todo-web'

      // Microsoft /status reflects managedSyncAllowed=false for free, true for member
      const freeStatus = await appCtx.app.request('/v1/integrations/microsoft-todo/status', {
        headers: { Authorization: freeToken },
      })
      expect(freeStatus.status).toBe(200)
      expect(await freeStatus.json()).toMatchObject({
        enabled: true,
        managedSyncAllowed: false,
        membershipRequired: true,
        membershipStatus: 'inactive',
      })

      // Free user blocked from /connect and /sync with 402 membership_required
      const freeConnect = await appCtx.app.request('/v1/integrations/microsoft-todo/connect', {
        method: 'POST',
        headers: { Authorization: freeToken },
      })
      expect(freeConnect.status).toBe(402)
      expect((await freeConnect.json() as { error: string }).error).toBe('membership_required')

      const freeSync = await appCtx.app.request('/v1/integrations/microsoft-todo/sync', {
        method: 'POST',
        headers: { Authorization: freeToken },
      })
      expect(freeSync.status).toBe(402)

      // Configure Dot. for both free & member
      for (const token of [freeToken, memberToken]) {
        const putRes = await appCtx.app.request('/v1/integrations/dot_text_api', {
          method: 'PUT',
          headers: { 'Authorization': token, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            enabled: true,
            config: { deviceId: 'DEV-1' },
            secret: 'dot_app_secret',
          }),
        })
        expect(putRes.status).toBe(200)
      }

      const freeList = await appCtx.app.request('/v1/integrations', {
        headers: { Authorization: freeToken },
      })
      expect(await freeList.json()).toMatchObject({
        autoPushAllowed: false,
        manualPushCooldownSeconds: 60,
      })

      // Free user todo mutation does NOT trigger auto-push
      await appCtx.app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: { 'Authorization': freeToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: makeUuid(501),
          id: makeUuid(51),
          kind: 'task',
          version: 0,
          value: { title: '普通用户任务', status: 'notStarted' },
        }),
      })
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(dotPushes.filter(p => p.uid === 'uid-free')).toHaveLength(0)

      // Free user dryRun preview is never rate limited; real manual push enforces 60s cooldown
      const dryRunRes = await appCtx.app.request('/v1/integrations/dot_text_api/push', {
        method: 'POST',
        headers: { 'Authorization': freeToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ dryRun: true }),
      })
      expect(dryRunRes.status).toBe(200)

      const firstManualPush = await appCtx.app.request('/v1/integrations/dot_text_api/push', {
        method: 'POST',
        headers: { 'Authorization': freeToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
      expect(firstManualPush.status).toBe(200)

      nowMs += 10_000
      const secondManualPush = await appCtx.app.request('/v1/integrations/dot_text_api/push', {
        method: 'POST',
        headers: { 'Authorization': freeToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
      expect(secondManualPush.status).toBe(429)
      expect(secondManualPush.headers.get('Retry-After')).toBe('50')

      nowMs += 55_000
      const thirdManualPush = await appCtx.app.request('/v1/integrations/dot_text_api/push', {
        method: 'POST',
        headers: { 'Authorization': freeToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
      expect(thirdManualPush.status).toBe(200)

      // Fresh app instance sharing the DB still enforces persisted cooldown from lastPushedAt
      nowMs += 15_000
      const restartedApp = createServerApp({
        config: appCtx.config,
        store: appCtx.store,
        fetchImpl: async (input, init) => {
          if (String(input) === 'https://status.internal/check') {
            const body = JSON.parse(String(init?.body ?? '{}')) as { uid: string, clientId: string }
            const state = membershipMap[body.uid]
            if (state === 'unavailable')
              return new Response('unavailable', { status: 503 })
            return Response.json({
              uid: body.uid,
              clientId: body.clientId,
              active: true,
              membershipActive: state === true,
            })
          }
          return new Response('not found', { status: 404 })
        },
        integrationProviders: [mockDotProvider],
        integrationDebounceMs: 0,
        now: () => nowMs,
        authVerifier: {
          async verifyAccessToken(token) {
            const [uid, clientId = 'todo-web'] = token.split('.')
            return {
              uid,
              clientId,
              scopes: [
                'openid',
                'profile',
                'todos:read',
                'todos:write',
              ],
            }
          },
        },
      })
      const persistedCooldownRes = await restartedApp.request('/v1/integrations/dot_text_api/push', {
        method: 'POST',
        headers: { 'Authorization': freeToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
      expect(persistedCooldownRes.status).toBe(429)
      expect(persistedCooldownRes.headers.get('Retry-After')).toBe('45')

      // Member connects & syncs Microsoft To Do -> triggers Dot. auto-push hook!
      const memberConnect = await appCtx.app.request('/v1/integrations/microsoft-todo/connect', {
        method: 'POST',
        headers: { 'Authorization': memberToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ returnTo: 'https://todo.example.com/' }),
      })
      expect(memberConnect.status).toBe(200)
      const { authorizeUrl } = (await memberConnect.json()) as { authorizeUrl: string }
      const state = new URL(authorizeUrl).searchParams.get('state')!

      const cbRes = await appCtx.app.request(`/v1/integrations/microsoft-todo/callback?code=ms-code-1&state=${encodeURIComponent(state)}`)
      expect(cbRes.status).toBe(302)
      await new Promise(resolve => setTimeout(resolve, 25))
      expect(dotPushes.some(p => p.uid === 'uid-member')).toBe(true)

      // Unavailable status fails closed with 503
      const unavailConnect = await appCtx.app.request('/v1/integrations/microsoft-todo/connect', {
        method: 'POST',
        headers: { Authorization: unavailToken },
      })
      expect(unavailConnect.status).toBe(503)
    }
    finally {
      appCtx.cleanup()
    }
  })

  it('exposes GET /internal/storage/usage with TODO_ATTACHMENT_QUOTA_SECRET auth', async () => {
    const appCtx = makeTestApp(driver, {
      serveRuntimeConfig: true,
      env: {
        TODO_ATTACHMENT_QUOTA_URL: 'https://quota.internal/query',
        TODO_ATTACHMENT_QUOTA_SECRET: 'quota-secret-123',
        TODO_COS_BUCKET: 'bucket-test',
        TODO_COS_SECRET_ID: 'cos-id',
        TODO_COS_SECRET_KEY: 'cos-key',
      },
    })
    try {
      const unauthUsageRes = await appCtx.app.request('/internal/storage/usage?uid=uid-free')
      expect(unauthUsageRes.status).toBe(401)
      const wrongUsageRes = await appCtx.app.request('/internal/storage/usage?uid=uid-free', {
        headers: { Authorization: 'Bearer wrong-secret' },
      })
      expect(wrongUsageRes.status).toBe(401)
      const okUsageRes = await appCtx.app.request('/internal/storage/usage?uid=uid-free', {
        headers: { Authorization: 'Bearer quota-secret-123' },
      })
      expect(okUsageRes.status).toBe(200)
      expect(await okUsageRes.json()).toEqual({
        uid: 'uid-free',
        usedBytes: 0,
        reservedBytes: 0,
      })
    }
    finally {
      appCtx.cleanup()
    }
  })

  it('resolves membership from file-quota-membership/v1 authority without cache wipe and avoids silent downgrade when account status omits membershipActive', async () => {
    const nowMs = 1_765_300_000_000
    const authoritySecret = 'm'.repeat(32)

    expect(() => resolveServerConfig({
      AUTH_MODE: 'external',
      TODO_MEMBERSHIP_AUTHORITY_URL: 'http://yunlefun-main-api:3816/internal/v1/finance/storage-membership',
    })).toThrow(/TODO_MEMBERSHIP_AUTHORITY_URL/)

    expect(() => resolveServerConfig({
      AUTH_MODE: 'external',
      TODO_MEMBERSHIP_AUTHORITY_URL: 'http://yunlefun-main-api:3816/internal/v1/finance/storage-membership',
      TODO_MEMBERSHIP_AUTHORITY_SECRET: 'short-secret',
    })).toThrow(/at least 32/)

    // 1. Canonical authority + account status omitting membershipActive
    let authorityCalls = 0
    let authorityMode: 'active' | 'expired' | 'null' | 'bad-nonce' | '503' = 'active'
    const appCtx = makeTestApp(driver, {
      now: () => nowMs,
      env: {
        EXTERNAL_ACCOUNT_STATUS_URL: 'https://status.internal/account-status',
        EXTERNAL_ACCOUNT_STATUS_SECRET: 'status-secret-123',
        EXTERNAL_REQUIRE_STATUS_CHECK: 'false',
        STORAGE_MEMBERSHIP_NATIVE_URL: 'http://yunlefun-main-api:3816/internal/v1/finance/storage-membership',
        TODO_MEMBERSHIP_NATIVE_TOKEN: authoritySecret,
        TODO_COS_BUCKET: 'bucket-test',
        TODO_COS_SECRET_ID: 'cos-id',
        TODO_COS_SECRET_KEY: 'cos-key',
      },
      fetchImpl: async (input, init) => {
        const url = String(input)
        if (url === 'https://status.internal/account-status') {
          const body = JSON.parse(String(init?.body ?? '{}')) as { uid: string, clientId: string }
          return Response.json({
            uid: body.uid,
            clientId: body.clientId,
            active: true,
          })
        }
        if (url === 'http://yunlefun-main-api:3816/internal/v1/finance/storage-membership') {
          authorityCalls += 1
          const headers = new Headers(init?.headers)
          expect(headers.get('authorization')).toBe(`Bearer ${authoritySecret}`)
          expect(headers.get('x-yunle-storage-membership')).toBe('file-quota-membership/v1')
          const body = JSON.parse(String(init?.body ?? '{}')) as { contract: string, uid: string, nonce: string }
          expect(body.contract).toBe('file-quota-membership/v1')
          expect(body.nonce).toMatch(/^[0-9a-f]{64}$/)

          if (authorityMode === '503')
            return new Response('unavailable', { status: 503 })

          const responseNonce = authorityMode === 'bad-nonce'
            ? '0'.repeat(64)
            : body.nonce
          const basePayload = {
            contract: 'file-quota-membership/v1',
            uid: body.uid,
            nonce: responseNonce,
            tenant: 'yunlefun-prod',
            authority: 'native',
          }
          if (authorityMode === 'null')
            return Response.json({ ...basePayload, membership: null })

          const expireAt = authorityMode === 'active'
            ? nowMs + 60_000
            : nowMs - 1_000
          return Response.json({
            ...basePayload,
            membership: {
              expireAt,
              level: 'pro',
            },
          })
        }
        return new Response('not found', { status: 404 })
      },
    })

    try {
      const memberToken = 'Bearer uid-mem.todo-ios'

      // Active member -> tier='member', unlimited tasks, 1 GiB quota
      const firstEnt = await appCtx.app.request('/v1/todos/entitlements', {
        headers: { Authorization: memberToken },
      })
      expect(firstEnt.status).toBe(200)
      expect(await firstEnt.json()).toMatchObject({
        tier: 'member',
        membershipActive: true,
        membershipStatus: 'active',
        limits: { maxTasks: null },
        attachments: {
          enabled: true,
          quota: { quotaBytes: 1024 * 1024 * 1024 },
        },
      })
      expect(authorityCalls).toBe(1)

      // Subsequent /v1/todos/sync + /v1/todos/entitlements within cache TTL must NOT wipe cache
      const syncRes = await appCtx.app.request('/v1/todos/sync?cursor=0&limit=10', {
        headers: { Authorization: memberToken },
      })
      expect(syncRes.status).toBe(200)
      const cachedEnt = await appCtx.app.request('/v1/todos/entitlements', {
        headers: { Authorization: memberToken },
      })
      expect(cachedEnt.status).toBe(200)
      expect(await cachedEnt.json()).toMatchObject({
        tier: 'member',
        membershipActive: true,
        membershipStatus: 'active',
      })
      expect(authorityCalls).toBe(1)

      // Expired membership -> tier='free', membershipStatus='inactive', 100 MiB quota
      authorityMode = 'expired'
      const expiredEnt = await appCtx.app.request('/v1/todos/entitlements?refresh=1', {
        headers: { Authorization: memberToken },
      })
      expect(expiredEnt.status).toBe(200)
      expect(await expiredEnt.json()).toMatchObject({
        tier: 'free',
        membershipActive: false,
        membershipStatus: 'inactive',
        limits: { maxTasks: 2000 },
        attachments: {
          enabled: true,
          quota: { quotaBytes: 100 * 1024 * 1024 },
        },
      })

      // Null membership -> tier='free', membershipStatus='inactive'
      authorityMode = 'null'
      const nullEnt = await appCtx.app.request('/v1/todos/entitlements?refresh=1', {
        headers: { Authorization: memberToken },
      })
      expect(nullEnt.status).toBe(200)
      expect(await nullEnt.json()).toMatchObject({
        tier: 'free',
        membershipActive: false,
        membershipStatus: 'inactive',
      })

      // Bad nonce -> fail-closed 'unavailable', quotaUnavailable=true, maxTasks=null
      authorityMode = 'bad-nonce'
      const badNonceEnt = await appCtx.app.request('/v1/todos/entitlements?refresh=1', {
        headers: { Authorization: memberToken },
      })
      expect(badNonceEnt.status).toBe(200)
      expect(await badNonceEnt.json()).toMatchObject({
        tier: 'free',
        membershipActive: false,
        membershipStatus: 'unavailable',
        limits: { maxTasks: null },
        attachments: {
          enabled: true,
          quotaUnavailable: true,
          quota: null,
        },
      })

      // 503 -> 'unavailable'
      authorityMode = '503'
      const errEnt = await appCtx.app.request('/v1/todos/entitlements?refresh=1', {
        headers: { Authorization: memberToken },
      })
      expect(errEnt.status).toBe(200)
      expect(await errEnt.json()).toMatchObject({
        tier: 'free',
        membershipActive: false,
        membershipStatus: 'unavailable',
        limits: { maxTasks: null },
      })
    }
    finally {
      appCtx.cleanup()
    }

    // 2. Canonical membership-authority/v1 protocol (/internal/v1/finance/membership-authority)
    let canonicalMode: 'active' | 'inconsistent' = 'active'
    const canonicalCtx = makeTestApp(driver, {
      now: () => nowMs,
      env: {
        TODO_MEMBERSHIP_AUTHORITY_URL: 'http://yunlefun-main-api:3816/internal/v1/finance/membership-authority',
        TODO_MEMBERSHIP_AUTHORITY_SECRET: authoritySecret,
        TODO_COS_BUCKET: 'bucket-test',
        TODO_COS_SECRET_ID: 'cos-id',
        TODO_COS_SECRET_KEY: 'cos-key',
      },
      fetchImpl: async (input, init) => {
        expect(String(input)).toBe('http://yunlefun-main-api:3816/internal/v1/finance/membership-authority')
        const headers = new Headers(init?.headers)
        expect(headers.get('authorization')).toBe(`Bearer ${authoritySecret}`)
        expect(headers.get('x-yunle-membership-authority')).toBe('membership-authority/v1')
        const body = JSON.parse(String(init?.body ?? '{}')) as { contract: string, uid: string, nonce: string }
        expect(body.contract).toBe('membership-authority/v1')
        const canonicalExpiry = canonicalMode === 'active'
          ? nowMs + 60_000
          : nowMs - 1_000
        return Response.json({
          contract: 'membership-authority/v1',
          uid: body.uid,
          nonce: body.nonce,
          tenant: 'yunlefun-prod',
          authority: 'native',
          membershipActive: true,
          membership: {
            expireAt: canonicalExpiry,
            level: 'pro',
          },
        })
      },
    })
    try {
      const canonicalOk = await canonicalCtx.app.request('/v1/todos/entitlements', {
        headers: { Authorization: 'Bearer uid-canonical.todo-ios' },
      })
      expect(canonicalOk.status).toBe(200)
      expect(await canonicalOk.json()).toMatchObject({
        tier: 'member',
        membershipActive: true,
        membershipStatus: 'active',
        limits: { maxTasks: null },
        attachments: {
          enabled: true,
          quota: { quotaBytes: 1024 * 1024 * 1024 },
        },
      })

      canonicalMode = 'inconsistent'
      const canonicalInconsistent = await canonicalCtx.app.request('/v1/todos/entitlements?refresh=1', {
        headers: { Authorization: 'Bearer uid-canonical.todo-ios' },
      })
      expect(canonicalInconsistent.status).toBe(200)
      expect(await canonicalInconsistent.json()).toMatchObject({
        tier: 'free',
        membershipActive: false,
        membershipStatus: 'unavailable',
        limits: { maxTasks: null },
      })
    }
    finally {
      canonicalCtx.cleanup()
    }

    // 3. Without membership authority/quota URL, account-status omitting membershipActive returns 'unavailable' (never silently downgrades to 'inactive')
    const statusOnlyCtx = makeTestApp(driver, {
      env: {
        EXTERNAL_ACCOUNT_STATUS_URL: 'https://status.internal/account-status',
        EXTERNAL_ACCOUNT_STATUS_SECRET: 'status-secret-123',
      },
      fetchImpl: async () => Response.json({
        uid: 'uid-no-membership-field',
        clientId: 'todo-ios',
        active: true,
      }),
    })
    try {
      const entRes = await statusOnlyCtx.app.request('/v1/todos/entitlements', {
        headers: { Authorization: 'Bearer uid-no-membership-field.todo-ios' },
      })
      expect(entRes.status).toBe(200)
      expect(await entRes.json()).toMatchObject({
        tier: 'free',
        membershipActive: false,
        membershipStatus: 'unavailable',
        limits: { maxTasks: null },
      })
    }
    finally {
      statusOnlyCtx.cleanup()
    }
  })
})

describe('postgresStore entitlements limit config', () => {
  it('sets yunlefun.max_tasks in PG transaction and maps task_limit_exceeded', async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('todo_sync_apply')) {
        return {
          rows: [
            {
              result: { error: 'task_limit_exceeded', limit: 1000 },
            },
          ],
        }
      }
      return { rows: [] }
    })
    const client: PgClientLike = {
      query: query as unknown as PgClientLike['query'],
      release: vi.fn(),
    }
    const pool: PgPoolLike = {
      connect: vi.fn(async () => client),
      end: vi.fn(async () => undefined),
    }

    const store = createPostgresTodoStore({ pool })
    const result = await store.applyMutation('uid-pg-limit', {
      mutationId: makeUuid(901),
      id: makeUuid(902),
      kind: 'task',
      version: 0,
      value: { title: 'PG Task', status: 'notStarted' },
      removeGroup: false,
      listId: null,
      requestHash: 'hash',
      preserveGroupWhenOmitted: false,
    }, undefined, { maxTasks: 1000 })

    expect(result).toEqual({ status: 'limit_exceeded', limit: 1000 })
    expect(query).toHaveBeenCalledWith(
      'select set_config(\'yunlefun.max_tasks\', $1, true)',
      ['1000'],
    )
  })
})

function buildSyntheticJpeg(options: {
  width?: number
  height?: number
  sofMarker?: number
  omitSof?: boolean
  omitSos?: boolean
  trailingBytes?: number[]
  extraPaddingBytes?: number
} = {}): Uint8Array {
  const width = options.width ?? 640
  const height = options.height ?? 480
  const sofMarker = options.sofMarker ?? 0xC0
  const chunks: number[] = [
    0xFF,
    0xD8, // SOI
    0xFF,
    0xE0,
    0x00,
    0x10,
    0x4A,
    0x46,
    0x49,
    0x46,
    0x00,
    0x01,
    0x01,
    0x00,
    0x00,
    0x01,
    0x00,
    0x01,
    0x00,
    0x00, // APP0 JFIF
    // Minimal 8-bit DQT (id=0, 64 bytes)
    0xFF,
    0xDB,
    0x00,
    0x43,
    0x00,
    ...Array.from<number>({ length: 64 }).fill(0x10),
    // Minimal DC DHT (tc=0, th=0, 16 counts + 1 symbol)
    0xFF,
    0xC4,
    0x00,
    0x14,
    0x00,
    0x01,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    // Minimal AC DHT (tc=1, th=0, 16 counts + 1 symbol)
    0xFF,
    0xC4,
    0x00,
    0x14,
    0x10,
    0x01,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
  ]
  if (!options.omitSof) {
    chunks.push(
      0xFF,
      sofMarker,
      0x00,
      0x11, // length 17 (8 + 3*3 components)
      0x08, // 8-bit precision
      (height >> 8) & 0xFF,
      height & 0xFF,
      (width >> 8) & 0xFF,
      width & 0xFF,
      0x03, // 3 components
      0x01,
      0x11,
      0x00,
      0x02,
      0x11,
      0x00,
      0x03,
      0x11,
      0x00,
    )
  }
  if (!options.omitSos) {
    const se = sofMarker === 0xC2
      ? 0x00
      : 0x3F
    chunks.push(
      0xFF,
      0xDA,
      0x00,
      0x0C,
      0x03,
      0x01,
      0x00,
      0x02,
      0x00,
      0x03,
      0x00,
      0x00,
      se,
      0x00, // SOS header (length 12, scanning all 3 components)
      0x00,
      0x01,
      0x02,
      0x03, // minimal entropy bytes
    )
    if (options.extraPaddingBytes && options.extraPaddingBytes > 0) {
      for (let i = 0; i < options.extraPaddingBytes; i++)
        chunks.push(0x00)
    }
    chunks.push(0xFF, 0xD9) // EOI
  }
  if (options.trailingBytes?.length)
    chunks.push(...options.trailingBytes)
  return Uint8Array.from(chunks)
}

function toJpegDataUrl(bytes: Uint8Array): string {
  return `data:image/jpeg;base64,${Buffer.from(bytes).toString('base64')}`
}

describe('smart-add vision config, image validation, and modality routing', () => {
  it('enforces strict configuration matrix for points vision, direct vision, and conflicts', () => {
    const baseExternalEnv = {
      AUTH_MODE: 'external',
      PUBLIC_ORIGIN: 'https://todo-api.yunle.fun',
      INTEGRATION_ENCRYPTION_KEY: TEST_KEY,
      EXTERNAL_ACCOUNT_STATUS_URL: 'https://status.internal/check',
      EXTERNAL_ACCOUNT_STATUS_SECRET: 'status-secret-12345678901234567890',
      TODO_MEMBERSHIP_AUTHORITY_URL: 'https://member.internal/check',
      TODO_MEMBERSHIP_AUTHORITY_SECRET: 'member-secret-12345678901234567890',
    }
    const textSecret = 'text-signing-secret-123456789012345678'
    const visionSecret = 'vision-signing-secret-1234567890123456'

    // Points vision + points text together is valid
    const pairedPoints = resolveServerConfig({
      ...baseExternalEnv,
      TODO_AI_SIGNING_SECRET: textSecret,
      TODO_AI_MAX_MICRO_POINTS: '5000',
      TODO_AI_VISION_SIGNING_SECRET: visionSecret,
      TODO_AI_VISION_MAX_MICRO_POINTS: '20000',
    })
    expect(pairedPoints.todoPoints).toEqual({ secret: textSecret, maxMicroPoints: 5000 })
    expect(pairedPoints.todoVisionPoints).toEqual({ secret: visionSecret, maxMicroPoints: 20000 })

    // Vision-only direct mode with loopback HTTP is valid (trailing slash normalized)
    const directLoopback = resolveServerConfig({
      ...baseExternalEnv,
      SMART_ADD_VISION_API_KEY: 'vision-key',
      SMART_ADD_VISION_BASE_URL: 'http://127.0.0.1:8080/v1/',
      SMART_ADD_VISION_MODEL: 'gpt-5-mini',
    })
    expect(directLoopback.smartAddVision).toEqual({
      apiKey: 'vision-key',
      baseUrl: 'http://127.0.0.1:8080/v1',
      model: 'gpt-5-mini',
    })

    // Mixed direct-text + points-vision is allowed on config if both valid
    const mixed = resolveServerConfig({
      ...baseExternalEnv,
      DEEPSEEK_API_KEY: 'ds-key',
      TODO_AI_VISION_SIGNING_SECRET: visionSecret,
      TODO_AI_VISION_MAX_MICRO_POINTS: '20000',
    })
    expect(mixed.deepSeekApiKey).toBe('ds-key')
    expect(mixed.todoVisionPoints?.maxMicroPoints).toBe(20000)

    // Reused secret, incomplete vision pair, self-hosted points vision, and direct+points conflicts throw
    expect(() => resolveServerConfig({
      ...baseExternalEnv,
      TODO_AI_SIGNING_SECRET: textSecret,
      TODO_AI_MAX_MICRO_POINTS: '5000',
      TODO_AI_VISION_SIGNING_SECRET: textSecret,
      TODO_AI_VISION_MAX_MICRO_POINTS: '20000',
    })).toThrow()

    expect(() => resolveServerConfig({
      ...baseExternalEnv,
      TODO_AI_VISION_SIGNING_SECRET: visionSecret,
    })).toThrow()

    expect(() => resolveServerConfig({
      AUTH_MODE: 'self-hosted',
      PUBLIC_ORIGIN: 'https://todo.home.example',
      JWT_SECRET: TEST_KEY,
      TODO_AI_VISION_SIGNING_SECRET: visionSecret,
      TODO_AI_VISION_MAX_MICRO_POINTS: '20000',
    })).toThrow()

    expect(() => resolveServerConfig({
      ...baseExternalEnv,
      TODO_AI_SIGNING_SECRET: textSecret,
      TODO_AI_MAX_MICRO_POINTS: '5000',
      SMART_ADD_VISION_API_KEY: 'vision-key',
      SMART_ADD_VISION_BASE_URL: 'https://vision.example.com/v1',
      SMART_ADD_VISION_MODEL: 'vision-model',
    })).toThrow()

    // Direct vision rejects missing trio field, non-HTTPS non-loopback URL, credentials/query in URL
    expect(() => resolveServerConfig({
      ...baseExternalEnv,
      SMART_ADD_VISION_API_KEY: 'vision-key',
      SMART_ADD_VISION_BASE_URL: 'https://vision.example.com/v1',
    })).toThrow()

    expect(() => resolveServerConfig({
      ...baseExternalEnv,
      SMART_ADD_VISION_API_KEY: 'vision-key',
      SMART_ADD_VISION_BASE_URL: 'http://vision.example.com/v1',
      SMART_ADD_VISION_MODEL: 'vision-model',
    })).toThrow()

    expect(() => resolveServerConfig({
      ...baseExternalEnv,
      SMART_ADD_VISION_API_KEY: 'vision-key',
      SMART_ADD_VISION_BASE_URL: 'https://user:pass@vision.example.com/v1?foo=1',
      SMART_ADD_VISION_MODEL: 'vision-model',
    })).toThrow()
  })

  it('validates baseline/progressive JPEGs strictly and rejects malformed, oversized, or non-canonical inputs', () => {
    const baseline = toJpegDataUrl(buildSyntheticJpeg({ width: 1200, height: 800, sofMarker: 0xC0 }))
    expect(validateSmartAddImage(baseline)).toMatchObject({ mimeType: 'image/jpeg', width: 1200, height: 800 })

    const progressive = toJpegDataUrl(buildSyntheticJpeg({ width: 800, height: 1536, sofMarker: 0xC2 }))
    expect(validateSmartAddImage(progressive)).toMatchObject({ mimeType: 'image/jpeg', width: 800, height: 1536 })

    // Exact 1 MiB boundary passes; 1 MiB + 1 byte fails
    const baseHeaderOverhead = buildSyntheticJpeg().byteLength
    const exact1MiB = buildSyntheticJpeg({ extraPaddingBytes: MAX_SMART_ADD_IMAGE_BYTES - baseHeaderOverhead })
    expect(exact1MiB.byteLength).toBe(MAX_SMART_ADD_IMAGE_BYTES)
    expect(validateSmartAddImage(toJpegDataUrl(exact1MiB)).byteLength).toBe(MAX_SMART_ADD_IMAGE_BYTES)

    const over1MiB = buildSyntheticJpeg({ extraPaddingBytes: MAX_SMART_ADD_IMAGE_BYTES - baseHeaderOverhead + 1 })
    expect(() => validateSmartAddImage(toJpegDataUrl(over1MiB))).toThrow('invalid_image')

    // Reject non-JPEG, external URL, oversized dimensions, missing SOF, trailing bytes, non-canonical base64 padding
    expect(() => validateSmartAddImage('https://example.com/photo.jpg')).toThrow('invalid_image')
    expect(() => validateSmartAddImage(`data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4E, 0x47]).toString('base64')}`)).toThrow('invalid_image')
    expect(() => validateSmartAddImage(toJpegDataUrl(Uint8Array.from([
      0x89,
      0x50,
      0x4E,
      0x47,
      0x0D,
      0x0A,
      0x1A,
      0x0A,
      ...(Array.from({ length: 40 }).fill(0) as number[]),
    ])))).toThrow('invalid_image')
    expect(() => validateSmartAddImage(toJpegDataUrl(buildSyntheticJpeg({ width: MAX_SMART_ADD_IMAGE_DIMENSION + 1, height: 100 })))).toThrow('invalid_image')
    expect(() => validateSmartAddImage(toJpegDataUrl(buildSyntheticJpeg({ omitSof: true })))).toThrow('invalid_image')
    expect(() => validateSmartAddImage(toJpegDataUrl(buildSyntheticJpeg({ omitSos: true })))).toThrow('invalid_image')
    expect(() => validateSmartAddImage(toJpegDataUrl(buildSyntheticJpeg({
      trailingBytes: [0x00],
    })))).toThrow('invalid_image')
    // Non-zero canonical padding bit in trailing quantum ('/' = index 63 -> bottom 2 bits = 11 for single '=')
    expect(() => validateSmartAddImage('data:image/jpeg;base64,//////////////////////////////////////////8/')).toThrow('invalid_image')

    // parseDrafts only unwraps a single complete markdown JSON fence
    expect(parseDrafts('```json\n{"tasks":[{"title":"交月报","date":"2026-12-18","time":"","important":false}]}\n```')).toEqual([
      {
        title: '交月报',
        date: '2026-12-18',
        time: '',
        important: false,
      },
    ])
    expect(() => parseDrafts('Here is the result:\n```json\n{"tasks":[{"title":"交月报","date":"","time":"","important":false}]}\n```')).toThrow()
  })

  it('routes vision points requests to todo-vision / smart-add-image, enforces payload/cooldown guards, and rejects unconfigured vision with 503', async () => {
    const sampleImage = toJpegDataUrl(buildSyntheticJpeg({ width: 640, height: 480 }))
    const requestId = makeUuid(501)

    // 1. Text-only server reports smartAddImage.enabled = false and returns 503 smart_add_image_unavailable
    const textOnly = makeTestApp('node-sqlite', {
      env: {
        EXTERNAL_ACCOUNT_STATUS_URL: 'https://status.internal/check',
        EXTERNAL_ACCOUNT_STATUS_SECRET: 'status-secret-123',
        DEEPSEEK_API_KEY: 'ds-only',
      },
      fetchImpl: async (_input, init) => {
        const { uid, clientId } = JSON.parse(String(init?.body))
        return Response.json({
          uid,
          clientId,
          active: true,
          membershipActive: true,
        })
      },
    })
    try {
      const ent = await textOnly.app.request('/v1/todos/entitlements', {
        headers: { Authorization: 'Bearer uid-member.todo-web' },
      })
      expect(await ent.json()).toMatchObject({
        smartAddImage: { enabled: false, maxImageBytes: MAX_SMART_ADD_IMAGE_BYTES },
      })
      const unavail = await textOnly.app.request('/v1/todos/smart-add', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer uid-member.todo-web', 'Content-Type': 'application/json' },
        body: JSON.stringify({ image: sampleImage, today: '2026-12-17', requestId }),
      })
      expect(unavail.status).toBe(503)
      expect(await unavail.json()).toMatchObject({ error: 'smart_add_image_unavailable' })

      // Empty request without text/image returns 400; text-only > 16 KiB returns 413
      const emptyReq = await textOnly.app.request('/v1/todos/smart-add', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer uid-member.todo-web', 'Content-Type': 'application/json' },
        body: JSON.stringify({ today: '2026-12-17' }),
      })
      expect(emptyReq.status).toBe(400)

      const hugeTextOnly = await textOnly.app.request('/v1/todos/smart-add', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer uid-member.todo-web', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: 'a'.repeat(17_000),
          today: '2026-12-17',
        }),
      })
      expect(hugeTextOnly.status).toBe(413)
    }
    finally {
      textOnly.cleanup()
    }

    // 2. Vision points signed runtime contract + distinct limits/secrets + shared cooldown
    const textSecret = 'text-signing-secret-123456789012345678'
    const visionSecret = 'vision-signing-secret-1234567890123456'
    let now = 1_700_000_000_000
    let runtimeStatus = 200
    const runtimeCalls: Array<{ appId: string, capability: string, input: Record<string, unknown>, maxMicroPoints: number }> = []
    const pointsCtx = makeTestApp('node-sqlite', {
      now: () => now,
      env: {
        EXTERNAL_ACCOUNT_STATUS_URL: 'https://status.internal/check',
        EXTERNAL_ACCOUNT_STATUS_SECRET: 'status-secret-123',
        TODO_AI_SIGNING_SECRET: textSecret,
        TODO_AI_MAX_MICRO_POINTS: '5000',
        TODO_AI_VISION_SIGNING_SECRET: visionSecret,
        TODO_AI_VISION_MAX_MICRO_POINTS: '20000',
      },
      fetchImpl: async (input, init) => {
        if (String(input) === 'https://status.internal/check') {
          const { uid, clientId } = JSON.parse(String(init?.body))
          return Response.json({
            uid,
            clientId,
            active: true,
            membershipActive: true,
          })
        }
        expect(String(input)).toBe('http://yunlefun-ai-runtime:3000/internal/v1/ai/generate')
        const rawBody = String(init?.body)
        const parsed = JSON.parse(rawBody) as { appId: string, capability: string, uid: string, requestId: string, input: Record<string, unknown>, maxMicroPoints: number }
        expect(new Headers(init?.headers).get('x-ai-signature')).toBe(
          createHmac('sha256', visionSecret).update(['POST', '/internal/v1/ai/generate', rawBody].join('\n')).digest('hex'),
        )
        runtimeCalls.push({
          appId: parsed.appId,
          capability: parsed.capability,
          input: parsed.input,
          maxMicroPoints: parsed.maxMicroPoints,
        })
        if (runtimeStatus !== 200)
          return Response.json({ code: 'ERR' }, { status: runtimeStatus })
        return Response.json({
          result: {
            tasks: [
              {
                title: '周会纪要整理',
                date: '2026-12-18',
                time: '10:00',
                important: true,
              },
            ],
          },
          operationId: 'op_vision_1',
          chargedMicroPoints: 450,
        })
      },
    })
    try {
      const unofficialEnt = await pointsCtx.app.request('/v1/todos/entitlements', {
        headers: { Authorization: 'Bearer uid-member.augma-todo-macos' },
      })
      expect(await unofficialEnt.json()).toMatchObject({
        smartAddImage: { enabled: false, maxImageBytes: MAX_SMART_ADD_IMAGE_BYTES },
      })

      const officialEnt = await pointsCtx.app.request('/v1/todos/entitlements', {
        headers: { Authorization: 'Bearer uid-member.todo-ios' },
      })
      expect(await officialEnt.json()).toMatchObject({
        smartAddImage: { enabled: true, maxImageBytes: MAX_SMART_ADD_IMAGE_BYTES },
      })

      // Unofficial client rejected even with valid image
      const unoffRes = await pointsCtx.app.request('/v1/todos/smart-add', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer uid-member.augma-todo-macos', 'Content-Type': 'application/json' },
        body: JSON.stringify({ image: sampleImage, today: '2026-12-17', requestId }),
      })
      expect(unoffRes.status).toBe(403)

      // Vision uses vision maxMicroPoints (20000), not text maxMicroPoints (5000)
      const mismatchedLegacy = await pointsCtx.app.request('/v1/todos/smart-add', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer uid-member.todo-ios', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          image: sampleImage,
          today: '2026-12-17',
          requestId,
          maxMicroPoints: 5000,
        }),
      })
      expect(mismatchedLegacy.status).toBe(400)

      // Bad image rejected with 400 before invoking runtime
      const badImg = await pointsCtx.app.request('/v1/todos/smart-add', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer uid-member.todo-ios', 'Content-Type': 'application/json' },
        body: JSON.stringify({ image: 'data:image/png;base64,iVBORw0KGgo=', today: '2026-12-17', requestId }),
      })
      expect(badImg.status).toBe(400)
      expect(runtimeCalls).toHaveLength(0)

      const okRes = await pointsCtx.app.request('/v1/todos/smart-add', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer uid-member.todo-ios', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          image: sampleImage,
          text: '只提取明天上午',
          today: '2026-12-17',
          requestId,
        }),
      })
      expect(okRes.status).toBe(200)
      expect(okRes.headers.get('Yunle-Todo-Subject')).toBe('uid-member')
      expect(await okRes.json()).toEqual({
        tasks: [
          {
            title: '周会纪要整理',
            date: '2026-12-18',
            time: '10:00',
            important: true,
          },
        ],
        chargedMicroPoints: 450,
        operationId: 'op_vision_1',
      })
      expect(runtimeCalls).toEqual([
        {
          appId: 'todo-vision',
          capability: 'smart-add-image',
          input: { image: sampleImage, text: '只提取明天上午', today: '2026-12-17' },
          maxMicroPoints: 20000,
        },
      ])

      // Cooldown shared across image and text for same uid
      const textDuringCooldown = await pointsCtx.app.request('/v1/todos/smart-add', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer uid-member.todo-ios', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: '买牛奶',
          today: '2026-12-17',
          requestId: makeUuid(502),
        }),
      })
      expect(textDuringCooldown.status).toBe(429)

      // Runtime 402/409/422 propagation after cooldown expires
      for (const [idx, code] of [
        [503, 402],
        [504, 409],
        [505, 422],
      ] as const) {
        now += 11_000
        runtimeStatus = code
        const errRes = await pointsCtx.app.request('/v1/todos/smart-add', {
          method: 'POST',
          headers: { 'Authorization': 'Bearer uid-member.todo-ios', 'Content-Type': 'application/json' },
          body: JSON.stringify({
            image: sampleImage,
            today: '2026-12-17',
            requestId: makeUuid(idx),
          }),
        })
        expect(errRes.status).toBe(code)
      }
    }
    finally {
      pointsCtx.cleanup()
    }

    // 3. Direct OpenAI-compatible vision mode + markdown JSON fence normalization
    const directRequests: unknown[] = []
    const directCtx = makeTestApp('d1', {
      env: {
        EXTERNAL_ACCOUNT_STATUS_URL: 'https://status.internal/check',
        EXTERNAL_ACCOUNT_STATUS_SECRET: 'status-secret-123',
        SMART_ADD_VISION_API_KEY: 'vision-direct-key',
        SMART_ADD_VISION_BASE_URL: 'https://vision.example.com/v1',
        SMART_ADD_VISION_MODEL: 'gpt-vision-mini',
      },
      fetchImpl: async (input, init) => {
        if (String(input) === 'https://status.internal/check') {
          const { uid, clientId } = JSON.parse(String(init?.body))
          return Response.json({
            uid,
            clientId,
            active: true,
            membershipActive: true,
          })
        }
        expect(String(input)).toBe('https://vision.example.com/v1/chat/completions')
        expect(init?.redirect).toBe('error')
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer vision-direct-key')
        const parsed = JSON.parse(String(init?.body))
        directRequests.push(parsed)
        return Response.json({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: '```json\n{"tasks":[{"title":"缴纳水电费","date":"2026-12-20","time":"","important":false}]}\n```',
              },
            },
          ],
        })
      },
    })
    try {
      const directRes = await directCtx.app.request('/v1/todos/smart-add', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer uid-member.todo-android', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          image: sampleImage,
          today: '2026-12-17',
          requestId: makeUuid(601),
        }),
      })
      expect(directRes.status).toBe(200)
      expect(await directRes.json()).toEqual({
        tasks: [
          {
            title: '缴纳水电费',
            date: '2026-12-20',
            time: '',
            important: false,
          },
        ],
      })
      expect(directRequests[0]).toMatchObject({
        model: 'gpt-vision-mini',
        response_format: { type: 'json_object' },
        messages: [
          expect.objectContaining({ role: 'system' }),
          {
            role: 'user',
            content: [
              { type: 'text', text: '请提取图片中的待办事项。' },
              {
                type: 'image_url',
                image_url: { url: sampleImage },
              },
            ],
          },
        ],
      })
    }
    finally {
      directCtx.cleanup()
    }
  })

  it('accepts real baseline/progressive JPEGs, rejects malformed JPEG markers, and requires requestId in points mode', async () => {
    const realBaseline = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/2wBDARESEhgVGC8aGi9jQjhCY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2P/wAARCAACAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDrNFtbd9EsGeCJma2jJJQEk7RRRRXnT+Jnk1Pjfqf/2Q=='
    const realProgressive = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/2wBDARESEhgVGC8aGi9jQjhCY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2P/wgARCAACAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUAQEAAAAAAAAAAAAAAAAAAAAE/9oADAMBAAIQAxAAAAGsDE//xAAWEAEBAQAAAAAAAAAAAAAAAAACAxP/2gAIAQEAAQUCiTj/AP/EABYRAAMAAAAAAAAAAAAAAAAAAAACMf/aAAgBAwEBPwFqf//EABYRAAMAAAAAAAAAAAAAAAAAAAABMf/aAAgBAgEBPwF0/8QAGBAAAgMAAAAAAAAAAAAAAAAAAAECITL/2gAIAQEABj8ChSyj/8QAFxABAAMAAAAAAAAAAAAAAAAAAQBBYf/aAAgBAQABPyFzrLRk/9oADAMBAAIAAwAAABAL/8QAFhEAAwAAAAAAAAAAAAAAAAAAADFx/9oACAEDAQE/EG0//8QAFREBAQAAAAAAAAAAAAAAAAAAADH/2gAIAQIBAT8Qs//EABYQAQEBAAAAAAAAAAAAAAAAAAEAEf/aAAgBAQABPxBHcSpVcX//2Q=='
    expect(validateSmartAddImage(realBaseline)).toMatchObject({ mimeType: 'image/jpeg', width: 2, height: 2 })
    expect(validateSmartAddImage(realProgressive)).toMatchObject({ mimeType: 'image/jpeg', width: 2, height: 2 })

    // Codex Cycle 1 M1 32-byte malformed payload reproduction
    const codexMalformed = Uint8Array.from([
      0xFF,
      0xD8,
      0xFF,
      0xC0,
      0x00,
      0x08,
      0x08,
      0x00,
      0x01,
      0x00,
      0x01,
      0x03,
      0xFF,
      0xDA,
      0x00,
      0x02,
      0x00,
      0x01,
      0x02,
      0x03,
      0x04,
      0x05,
      0x06,
      0x07,
      0xFF,
      0xD9,
      0x41,
      0x42,
      0x43,
      0x44,
      0xFF,
      0xD9,
    ])
    expect(() => validateSmartAddImage(toJpegDataUrl(codexMalformed))).toThrow('invalid_image')

    // Wrong SOF length (nf=3 requires len = 8 + 3*3 = 17, not 16)
    const badSofLen = Uint8Array.from([
      0xFF,
      0xD8,
      0xFF,
      0xC0,
      0x00,
      0x10,
      0x08,
      0x00,
      0x10,
      0x00,
      0x10,
      0x03,
      0x01,
      0x11,
      0x00,
      0x02,
      0x11,
      0x00,
      0x03,
      0x11,
      0xFF,
      0xDA,
      0x00,
      0x08,
      0x01,
      0x01,
      0x00,
      0x00,
      0x3F,
      0x00,
      0xFF,
      0xD9,
    ])
    expect(() => validateSmartAddImage(toJpegDataUrl(badSofLen))).toThrow('invalid_image')

    // Truncated SOS header (len = 2) and mismatched SOS length (ns=1 requires len = 8, not 4)
    const badSosLen2 = Uint8Array.from([
      0xFF,
      0xD8,
      0xFF,
      0xC0,
      0x00,
      0x0B,
      0x08,
      0x00,
      0x10,
      0x00,
      0x10,
      0x01,
      0x01,
      0x11,
      0x00,
      0xFF,
      0xDA,
      0x00,
      0x02,
      0xFF,
      0xD9,
    ])
    expect(() => validateSmartAddImage(toJpegDataUrl(badSosLen2))).toThrow('invalid_image')

    const badSosLen4 = Uint8Array.from([
      0xFF,
      0xD8,
      0xFF,
      0xC0,
      0x00,
      0x0B,
      0x08,
      0x00,
      0x10,
      0x00,
      0x10,
      0x01,
      0x01,
      0x11,
      0x00,
      0xFF,
      0xDA,
      0x00,
      0x04,
      0x01,
      0x00,
      0x00,
      0xFF,
      0xD9,
    ])
    expect(() => validateSmartAddImage(toJpegDataUrl(badSosLen4))).toThrow('invalid_image')

    // Missing DQT/DHT even with valid SOF+SOS+EOI
    const missingTables = Uint8Array.from([
      0xFF,
      0xD8,
      0xFF,
      0xC0,
      0x00,
      0x0B,
      0x08,
      0x00,
      0x08,
      0x00,
      0x08,
      0x01,
      0x01,
      0x11,
      0x00,
      0xFF,
      0xDA,
      0x00,
      0x08,
      0x01,
      0x01,
      0x00,
      0x00,
      0x3F,
      0x00,
      0x00,
      0x01,
      0x02,
      0x03,
      0xFF,
      0xD9,
    ])
    expect(() => validateSmartAddImage(toJpegDataUrl(missingTables))).toThrow('invalid_image')

    // Trailing bytes after EOI and truncated 0xFF in entropy stream
    expect(() => validateSmartAddImage(toJpegDataUrl(buildSyntheticJpeg({
      trailingBytes: [0x01, 0x02],
    })))).toThrow('invalid_image')
    const validJpeg = buildSyntheticJpeg()
    const truncatedEntropy = Uint8Array.from([
      ...validJpeg.slice(0, -2),
      0xFF,
    ])
    expect(() => validateSmartAddImage(toJpegDataUrl(truncatedEntropy))).toThrow('invalid_image')

    // Cycle 2 M1 regressions against mutations of the real cjpeg baseline fixture:
    const baselineRaw = Uint8Array.from(Buffer.from(realBaseline.slice('data:image/jpeg;base64,'.length), 'base64'))
    const mutate = (fn: (b: Uint8Array) => void) => {
      const copy = Uint8Array.from(baselineRaw)
      fn(copy)
      return copy
    }
    // 1. Undefined quantization table selector (comp 0 qtSelector = 3)
    expect(() => validateSmartAddImage(toJpegDataUrl(mutate((b) => {
      b[168] = 0x03
    })))).toThrow('invalid_image')
    // 2. Zero quantization coefficient in DQT
    expect(() => validateSmartAddImage(toJpegDataUrl(mutate((b) => {
      b[25] = 0x00
    })))).toThrow('invalid_image')
    // 3. SOF0 with 12-bit precision
    expect(() => validateSmartAddImage(toJpegDataUrl(mutate((b) => {
      b[160] = 12
    })))).toThrow('invalid_image')
    // 4. SOF1 with spectral end = 255
    expect(() => validateSmartAddImage(toJpegDataUrl(mutate((b) => {
      b[159] = 0xC1
      b[621] = 0xFF
    })))).toThrow('invalid_image')
    // 5. Undefined Huffman table selector in SOS
    expect(() => validateSmartAddImage(toJpegDataUrl(mutate((b) => {
      b[614] = 0x20
    })))).toThrow('invalid_image')
    // 6. RST7 without DRI in entropy stream
    const withRst7 = Uint8Array.from([
      ...baselineRaw.slice(0, -2),
      0xFF,
      0xD7,
      0x00,
      0xFF,
      0xD9,
    ])
    expect(() => validateSmartAddImage(toJpegDataUrl(withRst7))).toThrow('invalid_image')
    // 7. Incomplete scan (declares 3 components in SOF but scans only 1)
    const incompleteScan = Uint8Array.from([
      ...baselineRaw.slice(0, 611),
      0x00,
      0x08,
      0x01,
      0x01,
      0x00,
      0x00,
      0x3F,
      0x00,
      ...baselineRaw.slice(623),
    ])
    expect(() => validateSmartAddImage(toJpegDataUrl(incompleteScan))).toThrow('invalid_image')

    let pointsRuntimeCalls = 0
    const pointsReqCtx = makeTestApp('node-sqlite', {
      env: {
        EXTERNAL_ACCOUNT_STATUS_URL: 'https://status.internal/check',
        EXTERNAL_ACCOUNT_STATUS_SECRET: 'status-secret-123',
        TODO_AI_SIGNING_SECRET: 'x'.repeat(32),
        TODO_AI_MAX_MICRO_POINTS: '5000',
        TODO_AI_VISION_SIGNING_SECRET: 'v'.repeat(32),
        TODO_AI_VISION_MAX_MICRO_POINTS: '20000',
      },
      fetchImpl: async (input, init) => {
        if (String(input) === 'https://status.internal/check') {
          const { uid, clientId } = JSON.parse(String(init?.body))
          return Response.json({
            uid,
            clientId,
            active: true,
            membershipActive: true,
          })
        }
        pointsRuntimeCalls++
        return new Response('unexpected runtime call', { status: 500 })
      },
    })
    try {
      const textNoReqId = await pointsReqCtx.app.request('/v1/todos/smart-add', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer uid-member.todo-web', 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '买牛奶', today: '2026-12-17' }),
      })
      expect(textNoReqId.status).toBe(400)
      expect((await textNoReqId.json() as { error: string }).error).toBe('invalid_request_id')

      const imgNoReqId = await pointsReqCtx.app.request('/v1/todos/smart-add', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer uid-member.todo-web', 'Content-Type': 'application/json' },
        body: JSON.stringify({ image: realBaseline, today: '2026-12-17' }),
      })
      expect(imgNoReqId.status).toBe(400)
      expect((await imgNoReqId.json() as { error: string }).error).toBe('invalid_request_id')
      expect(pointsRuntimeCalls).toBe(0)
    }
    finally {
      pointsReqCtx.cleanup()
    }

    // Direct mode preserves optional requestId for backward compatibility
    const directOptionalCtx = makeTestApp('node-sqlite', {
      env: {
        EXTERNAL_ACCOUNT_STATUS_URL: 'https://status.internal/check',
        EXTERNAL_ACCOUNT_STATUS_SECRET: 'status-secret-123',
        DEEPSEEK_API_KEY: 'ds-direct-key',
      },
      fetchImpl: async (input, init) => {
        if (String(input) === 'https://status.internal/check') {
          const { uid, clientId } = JSON.parse(String(init?.body))
          return Response.json({
            uid,
            clientId,
            active: true,
            membershipActive: true,
          })
        }
        return Response.json({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  tasks: [
                    {
                      title: '买牛奶',
                      date: '',
                      time: '',
                      important: false,
                    },
                  ],
                }),
              },
            },
          ],
        })
      },
    })
    try {
      const directNoReqId = await directOptionalCtx.app.request('/v1/todos/smart-add', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer uid-member.todo-web', 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '买牛奶', today: '2026-12-17' }),
      })
      expect(directNoReqId.status).toBe(200)
    }
    finally {
      directOptionalCtx.cleanup()
    }
  })
})
