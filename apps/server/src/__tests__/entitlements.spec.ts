import type { IntegrationProvider } from '../integrations/types.js'
import type { PgClientLike, PgPoolLike } from '../storage/postgres-store.js'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { createServerApp } from '../app.js'
import { createCosAttachmentClient } from '../attachments/cos-client.js'
import { resolveServerConfig } from '../config.js'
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
const FULL_MIGRATION_SQL = `${MIGRATION_0001}\n\n${MIGRATION_0002}\n\n${MIGRATION_0003}\n\n${MIGRATION_0004}`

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
  it('unlocks all features in self-hosted mode and enforces 1000/configured active task cap for free users only', async () => {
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
