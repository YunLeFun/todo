import type { PgClientLike, PgPoolLike } from '../storage/postgres-store.js'
import { Client } from 'pg'
import { describe, expect, it, vi } from 'vitest'
import { createServerApp } from '../app.js'
import { resolveServerConfig } from '../config.js'
import { buildPgPoolConfig, createPostgresTodoStore } from '../storage/postgres-store.js'

function createFakePgPool() {
  const client: PgClientLike = {
    query: vi.fn(),
    release: vi.fn(),
  }
  const pool: PgPoolLike = {
    connect: vi.fn(async () => client),
    end: vi.fn(async () => undefined),
    on: vi.fn(),
  }
  return { pool, client }
}

describe('postgresTodoStore and official TODO_SYNC_* / TODO_AUTH_* env parity', () => {
  it('routes sync, mutations (with webListGroupMode), import/preview, import/apply, and export through todo_sync.* RLS transactions', async () => {
    const { pool, client } = createFakePgPool()
    const queryMock = client.query as unknown as ReturnType<typeof vi.fn>
    const releaseMock = client.release as unknown as ReturnType<typeof vi.fn>

    const store = createPostgresTodoStore({ pool })
    const config = resolveServerConfig({
      AUTH_MODE: 'external',
      TODO_SYNC_DATABASE_URL: 'postgresql://user:pass@localhost:5432/yunle',
      TODO_AUTH_ISSUER: 'https://auth.yunle.fun/api/auth',
      TODO_SYNC_ALLOWED_UIDS: 'uid-pg-1',
      AUTH_STATUS_URL: 'http://status.internal/internal/todo-status',
      AUTH_STATUS_SECRET: 'status-secret',
    })
    expect(config.databaseUrl).toBe('postgresql://user:pass@localhost:5432/yunle')
    expect(config.corsOrigins).toEqual(['https://todo.yunle.fun'])
    expect(config.allowedSubjects).toEqual(['uid-pg-1'])
    expect(config.externalAccountStatusUrl).toBe('http://status.internal/internal/todo-status')
    expect(config.externalAccountStatusSecret).toBe('status-secret')

    // Issuer binding in PG runs inside RLS sentinel transaction.
    queryMock.mockReset()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [
          { issuer: 'external:https://other.issuer/api/auth' },
        ],
      })
      .mockResolvedValueOnce({ rows: [] })
    expect(await store.checkOrBindIssuer?.('external:https://auth.yunle.fun/api/auth', false)).toBe(false)

    queryMock.mockReset()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [
          { issuer: 'external:https://other.issuer/api/auth' },
        ],
      })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
    expect(await store.checkOrBindIssuer?.('external:https://auth.yunle.fun/api/auth', true)).toBe(true)

    const app = createServerApp({
      config,
      store,
      authVerifier: {
        async verifyAccessToken(token) {
          return {
            uid: 'uid-pg-1',
            clientId: token.startsWith('native')
              ? 'todo-ios'
              : 'todo-web',
            scopes: ['todos:read', 'todos:write'],
          }
        },
      },
    })

    // 1. /sync
    const page = { records: [], cursor: '42', hasMore: false }
    queryMock.mockReset().mockImplementation(async (sql: string) => ({
      rows: sql.includes('todo_sync_pull')
        ? [
            { result: page },
          ]
        : [],
    }))
    const syncRes = await app.request('/v1/todos/sync?cursor=42&limit=10', {
      headers: { Authorization: 'Bearer native-token-00001' },
    })
    expect(syncRes.status).toBe(200)
    expect(syncRes.headers.get('Yunle-Todo-Subject')).toBe('uid-pg-1')
    expect(await syncRes.json()).toEqual(page)
    expect(queryMock.mock.calls).toEqual([
      ['begin'],
      [
        'select set_config(\'yunlefun.todo_user\', $1, true)',
        ['uid-pg-1'],
      ],
      [
        'select todo_sync.todo_sync_pull($1::bigint, $2::integer) as result',
        ['42', 10],
      ],
      ['commit'],
    ])

    // 2. /mutations from todo-web omitting group sets yunlefun.web_list_group_mode = preserve
    queryMock.mockReset().mockImplementation(async (sql: string) => ({
      rows: sql.includes('todo_sync_apply')
        ? [
            {
              result: {
                record: {
                  id: '2e38a26a-ed02-4c60-83ec-d78bf4090c48',
                  kind: 'list',
                  version: 2,
                  value: {
                    title: 'Renamed',
                    group: { id: 'g1', name: 'Work' },
                  },
                  updatedAt: '2026-12-05T00:00:00Z',
                  deletedAt: null,
                },
              },
            },
          ]
        : [],
    }))
    const mutRes = await app.request('/v1/todos/mutations', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer web-token-00000001', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mutationId: '2e38a26a-ed02-4c60-83ec-d78bf4090c48',
        id: '2e38a26a-ed02-4c60-83ec-d78bf4090c48',
        kind: 'list',
        version: 1,
        value: { title: 'Renamed' },
      }),
    })
    expect(mutRes.status).toBe(200)
    expect(queryMock.mock.calls).toEqual([
      ['begin'],
      [
        'select set_config(\'yunlefun.todo_user\', $1, true)',
        ['uid-pg-1'],
      ],
      [
        'select set_config(\'yunlefun.web_list_group_mode\', $1, true)',
        ['preserve'],
      ],
      [
        'select todo_sync.todo_sync_apply($1::uuid, $2::uuid, $3::text, $4::integer, $5::jsonb) as result',
        [
          '2e38a26a-ed02-4c60-83ec-d78bf4090c48',
          '2e38a26a-ed02-4c60-83ec-d78bf4090c48',
          'list',
          1,
          { title: 'Renamed' },
        ],
      ],
      ['commit'],
    ])

    // 3. /import/preview & /import/apply pass normalized batch + apply flag
    const importResult = {
      items: [
        { id: '2e38a26a-ed02-4c60-83ec-d78bf4090c48', status: 'ready' },
      ],
    }
    queryMock.mockReset().mockImplementation(async (sql: string) => ({
      rows: sql.includes('todo_sync_import')
        ? [
            { result: importResult },
          ]
        : [],
    }))
    const previewRes = await app.request('/v1/todos/import/preview', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer native-token-00001', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mutations: [
          {
            mutationId: '2e38a26a-ed02-4c60-83ec-d78bf4090c48',
            id: '2e38a26a-ed02-4c60-83ec-d78bf4090c48',
            kind: 'list',
            version: 0,
            value: { title: 'Imported' },
          },
        ],
      }),
    })
    expect(previewRes.status).toBe(200)
    expect(await previewRes.json()).toEqual(importResult)
    expect(queryMock.mock.calls[2][1]?.[1]).toBe(false)

    // 4. PG error 22023 rolls back, discards client (release(true)), and returns 400
    queryMock.mockReset()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockRejectedValueOnce(Object.assign(new Error('invalid input'), { code: '22023' }))
      .mockResolvedValueOnce({ rows: [] })
    const badRes = await app.request('/v1/todos/sync', {
      headers: { Authorization: 'Bearer native-token-00001' },
    })
    expect(badRes.status).toBe(400)
    expect(queryMock).toHaveBeenLastCalledWith('rollback')
    expect(releaseMock).toHaveBeenCalledWith(true)

    // 5. Preserves original validated mutation value (uppercase listId, explicit listId: null) for PG receipt parity, and rejects malformed PG outputs / empty issuer readback.
    const rawListId = '2E38A26A-ED02-4C60-83EC-D78BF4090C48'
    queryMock.mockReset().mockImplementation(async (sql: string) => ({
      rows: sql.includes('todo_sync_apply')
        ? [
            {
              result: {
                record: {
                  id: '33333333-3333-4333-8333-333333333333',
                  kind: 'task',
                  version: 1,
                  value: {
                    title: 'Task',
                    status: 'notStarted',
                    listId: rawListId.toLowerCase(),
                  },
                  updatedAt: '2026-12-05T00:00:00Z',
                  deletedAt: null,
                },
              },
            },
          ]
        : [],
    }))
    const upperListRes = await app.request('/v1/todos/mutations', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer native-token-00001', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mutationId: '44444444-4444-4444-8444-444444444441',
        id: '33333333-3333-4333-8333-333333333333',
        kind: 'task',
        version: 0,
        value: { title: 'Task', status: 'notStarted', listId: rawListId },
      }),
    })
    expect(upperListRes.status).toBe(200)
    expect(queryMock.mock.calls[2][1]?.[4]).toEqual({
      title: 'Task',
      status: 'notStarted',
      listId: rawListId,
    })

    const nullListRes = await app.request('/v1/todos/mutations', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer native-token-00001', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mutationId: '44444444-4444-4444-8444-444444444442',
        id: '33333333-3333-4333-8333-333333333334',
        kind: 'task',
        version: 0,
        value: { title: 'Inbox', status: 'notStarted', listId: null },
      }),
    })
    expect(nullListRes.status).toBe(200)
    expect(queryMock.mock.calls[6][1]?.[4]).toEqual({
      title: 'Inbox',
      status: 'notStarted',
      listId: null,
    })

    const compactListId = '2E38A26AED024C6083ECD78BF4090C48'
    const compactListRes = await app.request('/v1/todos/mutations', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer native-token-00001', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mutationId: '44444444-4444-4444-8444-444444444443',
        id: '33333333-3333-4333-8333-333333333335',
        kind: 'task',
        version: 0,
        value: { title: 'Compact List ID', status: 'notStarted', listId: compactListId },
      }),
    })
    expect(compactListRes.status).toBe(200)
    expect(queryMock.mock.calls[10][1]?.[4]).toEqual({
      title: 'Compact List ID',
      status: 'notStarted',
      listId: compactListId,
    })

    const numericListRes = await app.request('/v1/todos/mutations', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer native-token-00001', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mutationId: '44444444-4444-4444-8444-444444444444',
        id: '33333333-3333-4333-8333-333333333336',
        kind: 'task',
        version: 0,
        value: { title: 'Numeric List ID', status: 'notStarted', listId: 1e31 },
      }),
    })
    expect(numericListRes.status).toBe(200)
    expect(queryMock.mock.calls[14][1]?.[4]).toEqual({
      title: 'Numeric List ID',
      status: 'notStarted',
      listId: 1e31,
    })

    queryMock.mockReset()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [
          {
            result: { records: 'not-an-array', cursor: 123 },
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [] })
    const malformedSyncRes = await app.request('/v1/todos/sync', {
      headers: { Authorization: 'Bearer native-token-00001' },
    })
    expect(malformedSyncRes.status).toBe(503)

    queryMock.mockReset()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [
          {
            result: {
              records: [null],
              cursor: '0',
              hasMore: false,
            },
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [] })
    expect((await app.request('/v1/todos/sync', {
      headers: { Authorization: 'Bearer native-token-00001' },
    })).status).toBe(503)

    queryMock.mockReset()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [
          {
            result: {
              records: [
                {
                  id: 'bad',
                  kind: 'task',
                  version: 1,
                  value: {},
                  updatedAt: 'not-a-date',
                  deletedAt: null,
                },
              ],
              cursor: '0',
              hasMore: false,
            },
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [] })
    expect((await app.request('/v1/todos/sync', {
      headers: { Authorization: 'Bearer native-token-00001' },
    })).status).toBe(503)

    queryMock.mockReset()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [
          {
            result: { records: [], cursor: 'abc', hasMore: false },
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [] })
    expect((await app.request('/v1/todos/sync', {
      headers: { Authorization: 'Bearer native-token-00001' },
    })).status).toBe(503)

    queryMock.mockReset()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [
          {
            result: {
              records: [null],
            },
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [] })
    expect((await app.request('/v1/todos/export', {
      headers: { Authorization: 'Bearer native-token-00001' },
    })).status).toBe(503)

    queryMock.mockReset()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [
          {
            result: {
              records: [
                {
                  id: '33333333-3333-4333-8333-333333333337',
                  kind: 'task',
                  version: 1,
                  value: null,
                  updatedAt: '2026-12-05T00:00:00Z',
                  deletedAt: '2026-12-05T00:00:01Z',
                },
              ],
            },
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [] })
    expect((await app.request('/v1/todos/export', {
      headers: { Authorization: 'Bearer native-token-00001' },
    })).status).toBe(503)

    queryMock.mockReset()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [
          {
            result: {
              records: [
                {
                  id: 'bad',
                  kind: 'task',
                  version: 1,
                  value: {},
                  updatedAt: 'not-a-date',
                  deletedAt: null,
                },
              ],
            },
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [] })
    expect((await app.request('/v1/todos/export', {
      headers: { Authorization: 'Bearer native-token-00001' },
    })).status).toBe(503)

    queryMock.mockReset()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [
          {
            result: { items: [] },
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [] })
    expect((await app.request('/v1/todos/import/preview', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer native-token-00001', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mutations: [
          {
            mutationId: '2e38a26a-ed02-4c60-83ec-d78bf4090c48',
            id: '2e38a26a-ed02-4c60-83ec-d78bf4090c48',
            kind: 'list',
            version: 0,
            value: { title: 'Imported' },
          },
        ],
      }),
    })).status).toBe(503)

    queryMock.mockReset()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
    await expect(store.checkOrBindIssuer?.('external:https://auth.yunle.fun/api/auth', false)).rejects.toThrow(/marker readback was empty/)
    expect(queryMock).toHaveBeenLastCalledWith('rollback')

    await store.close()
    expect(pool.end).toHaveBeenCalledTimes(1)
  })

  it('rejects DATABASE_URL when AUTH_MODE=self-hosted', () => {
    expect(() => resolveServerConfig({
      AUTH_MODE: 'self-hosted',
      JWT_SECRET: 'test-jwt-secret-that-is-over-32-bytes-long!!',
      DATABASE_URL: 'postgresql://user:pass@localhost:5432/yunle',
    })).toThrow(/AUTH_MODE=external/)
  })

  it('enforces REQUIRE_DATABASE_URL, custom-issuer status fail-closed, strict TODO_SYNC_CORS_ORIGINS, and sslmode+CA conflict', () => {
    expect(() => resolveServerConfig({
      AUTH_MODE: 'external',
      REQUIRE_DATABASE_URL: 'true',
    })).toThrow(/REQUIRE_DATABASE_URL/)

    const customWithStatus = resolveServerConfig({
      AUTH_MODE: 'external',
      EXTERNAL_AUTH_ISSUER: 'https://oidc.example.com',
      AUTH_STATUS_URL: 'http://status.internal/check',
    })
    expect(customWithStatus.externalRequireStatusCheck).toBe(true)

    expect(() => resolveServerConfig({
      AUTH_MODE: 'external',
      TODO_SYNC_CORS_ORIGINS: 'https://todo.yunle.fun/app',
    })).toThrow(/Invalid CORS origin/)

    expect(() => resolveServerConfig({
      AUTH_MODE: 'external',
      TODO_SYNC_CORS_ORIGINS: 'http://todo.example.com',
    })).toThrow(/Invalid CORS origin/)

    expect(() => resolveServerConfig({
      AUTH_MODE: 'external',
      ALLOWED_WEB_ORIGINS: 'https://todo.yunle.fun/app',
    })).toThrow(/Invalid CORS origin/)

    expect(() => resolveServerConfig({
      AUTH_MODE: 'external',
      ALLOWED_WEB_ORIGINS: 'http://todo.example.com',
    })).toThrow(/Invalid CORS origin/)

    expect(() => createPostgresTodoStore({
      connectionString: 'postgresql://user:pass@localhost:5432/yunle?sslmode=disable',
      sslCa: '-----BEGIN CERTIFICATE-----\nMII\n-----END CERTIFICATE-----',
    })).toThrow(/DATABASE_CA cannot be combined/)

    expect(() => createPostgresTodoStore({
      connectionString: 'postgresql://user:pass@localhost:5432/yunle?sslmode=no-verify',
      sslCa: '-----BEGIN CERTIFICATE-----\nMII\n-----END CERTIFICATE-----',
    })).toThrow(/DATABASE_CA cannot be combined/)

    expect(() => createPostgresTodoStore({
      connectionString: 'postgresql://user:pass@localhost:5432/yunle?ssl=false',
      sslCa: '-----BEGIN CERTIFICATE-----\nMII\n-----END CERTIFICATE-----',
    })).toThrow(/DATABASE_CA cannot be combined/)

    expect(() => resolveServerConfig({
      AUTH_MODE: 'external',
      AUTH_ISSUER: 'https://unexpected-issuer.example/api/auth',
      EXPECTED_AUTH_ISSUER: 'https://auth.yunle.fun/api/auth',
    })).toThrow(/External auth issuer mismatch/)

    expect(() => createPostgresTodoStore({
      connectionString: 'postgresql://user:pass@localhost:5432/yunle?sslnegotiation=direct',
      sslCa: '-----BEGIN CERTIFICATE-----\nMII\n-----END CERTIFICATE-----',
    })).toThrow(/sslnegotiation=direct/)

    const strictSslCfg = buildPgPoolConfig(
      'postgresql://user:pass@localhost:5432/yunle?ssl=true&sslmode=verify-full&uselibpqcompat=true&sslnegotiation=postgres',
      '-----BEGIN CERTIFICATE-----\\nMII\\n-----END CERTIFICATE-----',
    )
    expect(strictSslCfg.connectionString).toBe('postgresql://user:pass@localhost:5432/yunle?sslnegotiation=postgres')
    expect(strictSslCfg.ssl).toEqual({
      ca: '-----BEGIN CERTIFICATE-----\nMII\n-----END CERTIFICATE-----',
      rejectUnauthorized: true,
    })
    const pgClient = new Client(strictSslCfg) as unknown as {
      connectionParameters?: { ssl?: unknown }
    }
    expect(pgClient.connectionParameters?.ssl).toEqual({
      ca: '-----BEGIN CERTIFICATE-----\nMII\n-----END CERTIFICATE-----',
      rejectUnauthorized: true,
    })
  })

  it('persists and consumes Microsoft OAuth states via todo_sync.microsoft_oauth_states', async () => {
    const { pool, client } = createFakePgPool()
    const queryMock = client.query as unknown as ReturnType<typeof vi.fn>
    const store = createPostgresTodoStore({ pool })

    queryMock.mockReset().mockResolvedValue({ rows: [] })
    await store.saveMicrosoftOAuthState?.({
      stateHash: 'hash-abc',
      uid: 'uid-pg-1',
      codeVerifier: 'verifier-123',
      returnTo: 'https://todo.yunle.fun/',
      includeCompleted: true,
      autoSync: true,
      expiresAt: 2_000_000,
      createdAt: 1_000_000,
    })
    expect(queryMock.mock.calls).toEqual([
      ['begin'],
      [
        'delete from todo_sync.microsoft_oauth_states where expires_at <= $1',
        [1_000_000],
      ],
      [
        expect.stringContaining('insert into todo_sync.microsoft_oauth_states'),
        [
          'hash-abc',
          'uid-pg-1',
          'verifier-123',
          'https://todo.yunle.fun/',
          true,
          true,
          2_000_000,
          1_000_000,
        ],
      ],
      ['commit'],
    ])

    queryMock.mockReset()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [
          {
            state_hash: 'hash-abc',
            uid: 'uid-pg-1',
            code_verifier: 'verifier-123',
            return_to: 'https://todo.yunle.fun/',
            include_completed: true,
            auto_sync: true,
            expires_at: '2000000',
            created_at: '1000000',
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [] })
    const consumedState = await store.consumeMicrosoftOAuthState?.('hash-abc', 1_500_000)
    expect(consumedState).toEqual({
      stateHash: 'hash-abc',
      uid: 'uid-pg-1',
      codeVerifier: 'verifier-123',
      returnTo: 'https://todo.yunle.fun/',
      includeCompleted: true,
      autoSync: true,
      expiresAt: 2_000_000,
      createdAt: 1_000_000,
    })
    expect(queryMock.mock.calls).toEqual([
      ['begin'],
      [
        'delete from todo_sync.microsoft_oauth_states where expires_at <= $1',
        [1_500_000],
      ],
      [
        expect.stringContaining('delete from todo_sync.microsoft_oauth_states'),
        ['hash-abc', 1_500_000],
      ],
      ['commit'],
    ])

    queryMock.mockReset()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
    expect(await store.consumeMicrosoftOAuthState?.('hash-missing', 1_500_000)).toBeNull()
  })
})
