import type { PgClientLike, PgPoolLike } from '../storage/postgres-store.js'
import type { TodoRecord } from '../todo/types.js'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { createServerApp } from '../app.js'
import { resolveServerConfig } from '../config.js'
import { decryptSecret, encryptSecret, maskSecretHint } from '../crypto.js'
import { createDotTextApiProvider, DOT_TEXT_API_PROVIDER_ID } from '../integrations/providers/dot-text-api.js'
import { buildTodoCardSummary } from '../integrations/todo-summary.js'
import { IntegrationValidationError } from '../integrations/types.js'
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
const MIGRATION_0012 = readFileSync(
  fileURLToPath(new URL('../../migrations/0012_todo_record_created_at.sql', import.meta.url).href),
  'utf8',
)
const MIGRATION_0013 = readFileSync(
  fileURLToPath(new URL('../../migrations/0013_todo_last_activity.sql', import.meta.url).href),
  'utf8',
)
const FULL_MIGRATION_SQL = `${MIGRATION_0001}\n\n${MIGRATION_0002}\n\n${MIGRATION_0012}\n\n${MIGRATION_0013}`

function makeIntegrationTestApp(
  driver: 'node-sqlite' | 'd1',
  opts: {
    encryptionKey?: string
    authMode?: 'external' | 'self-hosted'
    integrationFetch?: typeof fetch
    debounceMs?: number
  } = {},
) {
  const authMode = opts.authMode ?? 'external'
  const config = resolveServerConfig({
    AUTH_MODE: authMode,
    PUBLIC_ORIGIN: 'https://todo-api.example.com',
    CORS_ORIGINS: 'https://todo.example.com',
    ...(authMode === 'self-hosted'
      ? { JWT_SECRET: 'self-hosted-secret-with-at-least-32-bytes!!' }
      : {}),
    ...(opts.encryptionKey !== undefined
      ? { INTEGRATION_ENCRYPTION_KEY: opts.encryptionKey }
      : {}),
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

  const app = createServerApp({
    config,
    store,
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
    integrationFetch: opts.integrationFetch,
    integrationDebounceMs: opts.debounceMs ?? 0,
    dotApiBaseUrl: 'https://dot.example.test',
  })

  return { app, store, cleanup }
}

describe('integration secret crypto & summary helpers', () => {
  it('encrypts, decrypts, and masks secrets with AES-256-GCM', async () => {
    const key = 'master-integration-key-for-tests-32bytes'
    const cipher = await encryptSecret('dot_secret_12345678', key)
    expect(cipher.startsWith('v1$')).toBe(true)
    expect(cipher).not.toContain('dot_secret_12345678')
    expect(await decryptSecret(cipher, key)).toBe('dot_secret_12345678')
    expect(await decryptSecret(cipher, 'wrong-key')).toBeNull()
    expect(await decryptSecret(`${cipher}tampered`, key)).toBeNull()

    expect(maskSecretHint('dot_secret_12345678')).toBe('••••5678')
    expect(maskSecretHint('short')).toBe('••••')
  })

  it('builds todo summary cards matching today/important/planned/all/list rules', () => {
    const listId = '11111111-1111-4111-8111-111111111111'
    const now = new Date('2026-12-07T09:05:00+08:00')
    const records: TodoRecord[] = [
      {
        id: listId,
        kind: 'list',
        version: 1,
        value: { title: '工作清单' },
        createdAt: null,
        updatedAt: '2026-12-07T01:00:00Z',
        deletedAt: null,
      },
      {
        id: '22222222-2222-4222-8222-222222222221',
        kind: 'task',
        version: 1,
        value: {
          title: '普通今日任务',
          status: 'notStarted',
          myDayDate: '2026-12-07',
          listId,
        },
        createdAt: null,
        updatedAt: '2026-12-07T01:00:00Z',
        deletedAt: null,
      },
      {
        id: '22222222-2222-4222-8222-222222222222',
        kind: 'task',
        version: 1,
        value: {
          title: '高优逾期任务',
          status: 'notStarted',
          importance: 'high',
          dueDateTime: { dateTime: '2026-12-06T00:00:00Z' },
        },
        createdAt: null,
        updatedAt: '2026-12-07T02:00:00Z',
        deletedAt: null,
      },
      {
        id: '22222222-2222-4222-8222-222222222223',
        kind: 'task',
        version: 1,
        value: {
          title: '已完成今日任务',
          status: 'completed',
          myDayDate: '2026-12-07',
        },
        createdAt: null,
        updatedAt: '2026-12-07T03:00:00Z',
        deletedAt: null,
      },
      {
        id: '22222222-2222-4222-8222-222222222224',
        kind: 'task',
        version: 1,
        value: {
          title: '未来计划任务',
          status: 'notStarted',
          dueDateTime: { dateTime: '2026-12-09T00:00:00Z' },
        },
        createdAt: null,
        updatedAt: '2026-12-07T04:00:00Z',
        deletedAt: null,
      },
      {
        id: '22222222-2222-4222-8222-222222222225',
        kind: 'task',
        version: 1,
        value: {
          title: '历史已完成逾期任务',
          status: 'completed',
          dueDateTime: { dateTime: '2026-12-01T00:00:00.0000000', timeZone: 'UTC' },
          completedDateTime: { dateTime: '2026-12-02T00:00:00.0000000', timeZone: 'UTC' },
        },
        createdAt: null,
        updatedAt: '2026-12-02T00:00:00Z',
        deletedAt: null,
      },
      {
        id: '22222222-2222-4222-8222-222222222226',
        kind: 'task',
        version: 1,
        value: {
          title: '今日完成逾期任务',
          status: 'completed',
          dueDateTime: { dateTime: '2026-12-05T00:00:00.0000000', timeZone: 'UTC' },
          completedDateTime: { dateTime: '2026-12-07T00:30:00.000Z', timeZone: 'UTC' },
        },
        createdAt: null,
        updatedAt: '2026-12-07T00:30:00Z',
        deletedAt: null,
      },
    ]

    const todayCard = buildTodoCardSummary(records, {
      scope: 'today',
      maxItems: 1,
      timeZone: 'Asia/Shanghai',
    }, now)
    expect(todayCard.title).toBe('我的一天 (2)')
    expect(todayCard.message).toBe('★ 高优逾期任务 [逾期]\n… 还有 1 项')
    expect(todayCard.signature).toBe('云待办 · 2/4 · 09:05')

    const listCard = buildTodoCardSummary(records, {
      scope: 'list',
      listId,
      maxItems: 5,
      timeZone: 'Asia/Shanghai',
    }, now)
    expect(listCard.title).toBe('工作清单 (1)')
    expect(listCard.message).toBe('☐ 普通今日任务')

    const customTitleCard = buildTodoCardSummary([], {
      scope: 'today',
      maxItems: 5,
      titleOverride: '桌面备忘',
      timeZone: 'Asia/Shanghai',
    }, now)
    expect(customTitleCard.title).toBe('桌面备忘')
    expect(customTitleCard.message).toBe('今日待办已全部完成')
    expect(customTitleCard.signature).toBe('云待办 · 09:05')
  })

  it('validates dot_text_api config and maps upstream HTTP errors', async () => {
    const provider = createDotTextApiProvider({ apiBaseUrl: 'https://dot.example.test' })

    expect(() => provider.validateConfig({ deviceId: 'bad' })).toThrow(IntegrationValidationError)
    expect(() => provider.validateConfig({ deviceId: 'ABCD1234', link: 'javascript:alert(1)' })).toThrow(IntegrationValidationError)
    expect(() => provider.validateConfig({ deviceId: 'ABCD1234', scope: 'list' })).toThrow(IntegrationValidationError)

    const valid = provider.validateConfig({
      deviceId: 'ABCD1234',
      scope: 'list',
      listId: '11111111-1111-4111-8111-111111111111',
      link: 'fun.yunle.todo://',
    })
    expect(valid.link).toBe('fun.yunle.todo://')
    expect(valid.taskType).toBe('loop')

    const push429 = await provider.push({
      uid: 'u1',
      records: [],
      now: new Date('2026-12-07T10:00:00Z'),
      config: valid,
      secret: 'key-123',
      fetchImpl: vi.fn(async () => new Response(JSON.stringify({ message: 'Too fast' }), {
        status: 429,
        headers: { 'Retry-After': '3' },
      })),
    })
    expect(push429.ok).toBe(false)
    expect(push429.statusCode).toBe(429)
    expect(push429.retryAfterSeconds).toBe(3)

    const push404 = await provider.push({
      uid: 'u1',
      records: [],
      now: new Date('2026-12-07T10:00:00Z'),
      config: valid,
      secret: 'key-123',
      fetchImpl: vi.fn(async () => new Response(JSON.stringify({ message: 'Not found' }), { status: 404 })),
    })
    expect(push404.ok).toBe(false)
    expect(push404.statusCode).toBe(404)
  })
})

describe.each(['node-sqlite', 'd1'] as const)('/v1/integrations lifecycle & auto-push (%s)', (driver) => {
  it('supports CRUD, dryRun/live push, secret preservation, and auto-push on mutations/import', async () => {
    const fetchCalls: Array<{ url: string, body: Record<string, unknown>, auth: string | null }> = []
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url
      const headers = new Headers(init?.headers)
      fetchCalls.push({
        url,
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
        auth: headers.get('Authorization'),
      })
      return new Response(JSON.stringify({ message: 'Switched' }), { status: 200 })
    }

    const { app, cleanup } = makeIntegrationTestApp(driver, {
      encryptionKey: 'test-integration-master-key-32bytes',
      integrationFetch: mockFetch,
      debounceMs: 0,
    })

    try {
      // 1. CORS preflight allows PUT and DELETE
      const preflight = await app.request(`/v1/integrations/${DOT_TEXT_API_PROVIDER_ID}`, {
        method: 'OPTIONS',
        headers: {
          'Origin': 'https://todo.example.com',
          'Access-Control-Request-Method': 'PUT',
          'Access-Control-Request-Headers': 'Authorization, Content-Type',
        },
      })
      expect(preflight.status).toBe(204)
      expect(preflight.headers.get('Access-Control-Allow-Methods')).toContain('PUT')
      expect(preflight.headers.get('Access-Control-Allow-Methods')).toContain('DELETE')

      // 2. Empty initial list
      const initialRes = await app.request('/v1/integrations', {
        headers: { Authorization: 'Bearer u1.todo-web.token' },
      })
      expect(initialRes.status).toBe(200)
      const initialJson = (await initialRes.json()) as {
        encryptionConfigured: boolean
        providers: Array<{ id: string }>
        integrations: unknown[]
      }
      expect(initialJson.encryptionConfigured).toBe(true)
      expect(initialJson.providers.map(p => p.id)).toContain(DOT_TEXT_API_PROVIDER_ID)
      expect(initialJson.integrations).toEqual([])

      // 3. Upsert dot_text_api with secret (secret must never be returned)
      const putRes = await app.request(`/v1/integrations/${DOT_TEXT_API_PROVIDER_ID}`, {
        method: 'PUT',
        headers: {
          'Authorization': 'Bearer u1.todo-web.token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          enabled: true,
          secret: 'dot_api_key_98765432',
          config: {
            deviceId: 'DEV1234ABCD',
            scope: 'today',
            maxItems: 5,
            timeZone: 'Asia/Shanghai',
          },
        }),
      })
      expect(putRes.status).toBe(200)
      const putJson = (await putRes.json()) as {
        integration: {
          provider: string
          enabled: boolean
          hasSecret: boolean
          secretHint: string | null
          config: Record<string, unknown>
        }
      }
      expect(putJson.integration.enabled).toBe(true)
      expect(putJson.integration.hasSecret).toBe(true)
      expect(putJson.integration.secretHint).toBe('••••5432')
      expect(JSON.stringify(putJson)).not.toContain('dot_api_key_98765432')

      // 4. Update config omitting secret preserves stored secret
      const updateRes = await app.request(`/v1/integrations/${DOT_TEXT_API_PROVIDER_ID}`, {
        method: 'PUT',
        headers: {
          'Authorization': 'Bearer u1.todo-web.token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          enabled: true,
          config: {
            deviceId: 'DEV1234ABCD',
            scope: 'all',
            maxItems: 6,
            timeZone: 'Asia/Shanghai',
          },
        }),
      })
      expect(updateRes.status).toBe(200)
      const updateJson = (await updateRes.json()) as typeof putJson
      expect(updateJson.integration.hasSecret).toBe(true)
      expect(updateJson.integration.secretHint).toBe('••••5432')
      expect(updateJson.integration.config.scope).toBe('all')

      // 5. dryRun push previews without invoking Dot HTTP
      const dryRes = await app.request(`/v1/integrations/${DOT_TEXT_API_PROVIDER_ID}/push`, {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer u1.todo-web.token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ dryRun: true }),
      })
      expect(dryRes.status).toBe(200)
      expect(fetchCalls.length).toBe(0)

      // 6. Todo mutation triggers debounced auto-push
      const mutRes = await app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer u1.todo-web.token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          mutationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
          id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
          kind: 'task',
          version: 0,
          value: {
            title: '准备墨水屏固件测试',
            status: 'notStarted',
            importance: 'high',
          },
        }),
      })
      expect(mutRes.status).toBe(200)

      await vi.waitFor(() => {
        expect(fetchCalls.length).toBe(1)
      })
      expect(fetchCalls[0].url).toBe('https://dot.example.test/api/authV2/open/device/DEV1234ABCD/text')
      expect(fetchCalls[0].auth).toBe('Bearer dot_api_key_98765432')
      expect(fetchCalls[0].body.title).toBe('全部待办 (1)')
      expect(String(fetchCalls[0].body.message)).toContain('★ 准备墨水屏固件测试')

      // 7. Import apply also triggers auto-push
      const importRes = await app.request('/v1/todos/import/apply', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer u1.todo-web.token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          mutations: [
            {
              mutationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
              id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2',
              kind: 'task',
              version: 0,
              value: {
                title: '导入的第二个任务',
                status: 'notStarted',
              },
            },
          ],
        }),
      })
      expect(importRes.status).toBe(200)

      await vi.waitFor(() => {
        expect(fetchCalls.length).toBe(2)
      })
      expect(fetchCalls[1].body.title).toBe('全部待办 (2)')

      // 8. Manual push updates status
      const pushRes = await app.request(`/v1/integrations/${DOT_TEXT_API_PROVIDER_ID}/push`, {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer u1.todo-web.token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
      })
      expect(pushRes.status).toBe(200)
      const pushJson = (await pushRes.json()) as { ok: boolean, pushedAt?: string }
      expect(pushJson.ok).toBe(true)
      expect(pushJson.pushedAt).toBeTruthy()
      expect(fetchCalls.length).toBe(3)

      // 9. Delete integration
      const delRes = await app.request(`/v1/integrations/${DOT_TEXT_API_PROVIDER_ID}`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer u1.todo-web.token' },
      })
      expect(delRes.status).toBe(200)

      const afterDel = await app.request('/v1/integrations', {
        headers: { Authorization: 'Bearer u1.todo-web.token' },
      })
      expect(((await afterDel.json()) as { integrations: unknown[] }).integrations).toEqual([])
    }
    finally {
      cleanup()
    }
  })

  it('returns 503 when external mode has no INTEGRATION_ENCRYPTION_KEY', async () => {
    const { app, cleanup } = makeIntegrationTestApp(driver, {
      authMode: 'external',
    })
    try {
      const listRes = await app.request('/v1/integrations', {
        headers: { Authorization: 'Bearer u1.todo-web.token' },
      })
      expect(listRes.status).toBe(200)
      expect((await listRes.json() as { encryptionConfigured: boolean }).encryptionConfigured).toBe(false)

      const putRes = await app.request(`/v1/integrations/${DOT_TEXT_API_PROVIDER_ID}`, {
        method: 'PUT',
        headers: {
          'Authorization': 'Bearer u1.todo-web.token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          enabled: true,
          secret: 'dot_secret_abc',
          config: { deviceId: 'DEV1234ABCD' },
        }),
      })
      expect(putRes.status).toBe(503)
      expect((await putRes.json() as { error: string }).error).toBe('integration_encryption_unconfigured')
    }
    finally {
      cleanup()
    }
  })
})

describe('postgres integration store RLS & graceful unmigrated fallback', () => {
  it('runs todo_sync.integrations queries inside per-user RLS transactions and maps 42P01 cleanly', async () => {
    const client: PgClientLike = {
      query: vi.fn(),
      release: vi.fn(),
    }
    const pool: PgPoolLike = {
      connect: vi.fn(async () => client),
      end: vi.fn(async () => undefined),
      on: vi.fn(),
    }
    const queryMock = client.query as unknown as ReturnType<typeof vi.fn>
    const store = createPostgresTodoStore({ pool })
    const config = resolveServerConfig({
      AUTH_MODE: 'external',
      DATABASE_URL: 'postgresql://user:pass@localhost:5432/yunle',
      INTEGRATION_ENCRYPTION_KEY: 'pg-test-encryption-key-32-bytes!!',
    })

    const app = createServerApp({
      config,
      store,
      authVerifier: {
        async verifyAccessToken() {
          return {
            uid: 'uid-pg-1',
            clientId: 'todo-web',
            scopes: ['todos:read', 'todos:write'],
          }
        },
      },
    })

    // 1. Successful list query sets yunlefun.todo_user inside RLS transaction
    queryMock.mockReset().mockImplementation(async (sql: string) => {
      if (sql.includes('from todo_sync.integrations')) {
        return {
          rows: [
            {
              owner_uid: 'uid-pg-1',
              provider: DOT_TEXT_API_PROVIDER_ID,
              enabled: true,
              config: {
                deviceId: 'PGDEV01',
                scope: 'today',
                maxItems: 5,
                timeZone: 'Asia/Shanghai',
              },
              secret_ciphertext: 'v1$abc$def',
              last_pushed_at: null,
              last_error: null,
              updated_at: '2026-12-07T08:00:00.000Z',
            },
          ],
        }
      }
      return { rows: [] }
    })

    const listRes = await app.request('/v1/integrations', {
      headers: { Authorization: 'Bearer token-123456789012' },
    })
    expect(listRes.status).toBe(200)
    expect(queryMock).toHaveBeenCalledWith('select set_config(\'yunlefun.todo_user\', $1, true)', ['uid-pg-1'])
    const listJson = (await listRes.json()) as { integrations: Array<{ provider: string, hasSecret: boolean }> }
    expect(listJson.integrations[0]).toMatchObject({
      provider: DOT_TEXT_API_PROVIDER_ID,
      hasSecret: true,
    })

    // 2. Unmigrated 42P01 returns 503 integration_storage_not_ready on /v1/integrations
    queryMock.mockReset().mockImplementation(async (sql: string) => {
      if (sql.includes('todo_sync.integrations')) {
        const err = new Error('relation "todo_sync.integrations" does not exist') as Error & { code: string }
        err.code = '42P01'
        throw err
      }
      return { rows: [] }
    })

    const notReadyRes = await app.request('/v1/integrations', {
      headers: { Authorization: 'Bearer token-123456789012' },
    })
    expect(notReadyRes.status).toBe(503)
    expect((await notReadyRes.json() as { error: string }).error).toBe('integration_storage_not_ready')
  })
})
