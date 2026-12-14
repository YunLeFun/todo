import type { PgClientLike, PgPoolLike } from '../storage/postgres-store.js'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PGlite } from '@electric-sql/pglite'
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

  it('routes SharedListStore queries through todo_sync.shared_* with REPEATABLE READ snapshots and maps 42883/42P01 to 503', async () => {
    const { pool, client } = createFakePgPool()
    const queryMock = client.query as unknown as ReturnType<typeof vi.fn>
    const store = createPostgresTodoStore({ pool })
    const config = resolveServerConfig({
      AUTH_MODE: 'external',
      TODO_SYNC_DATABASE_URL: 'postgresql://user:pass@localhost:5432/yunle',
      TODO_AUTH_ISSUER: 'https://auth.yunle.fun/api/auth',
      TODO_SYNC_ALLOWED_UIDS: 'uid-pg-1',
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

    // 1. Inventory uses REPEATABLE READ READ ONLY
    queryMock.mockReset().mockImplementation(async (sql: string) => ({
      rows: sql.includes('shared_lists_inventory')
        ? [
            { result: [] },
          ]
        : [],
    }))
    const invRes = await app.request('/v1/shared-lists', {
      headers: { Authorization: 'Bearer pg-token-00000001' },
    })
    expect(invRes.status).toBe(200)
    expect(queryMock.mock.calls).toEqual([
      ['begin transaction isolation level repeatable read read only'],
      [
        'select set_config(\'yunlefun.todo_user\', $1, true)',
        ['uid-pg-1'],
      ],
      ['select todo_sync.shared_lists_inventory() as result', []],
      ['commit'],
    ])

    // 2. Missing function (42883) or missing table (42P01) -> 503 shared_storage_not_ready
    for (const pgErrCode of ['42883', '42P01']) {
      queryMock.mockReset().mockImplementation(async (sql: string) => {
        if (sql.includes('shared_lists_inventory'))
          throw Object.assign(new Error('missing shared object'), { code: pgErrCode })
        return { rows: [] }
      })
      const unmigratedRes = await app.request('/v1/shared-lists', {
        headers: { Authorization: 'Bearer pg-token-00000001' },
      })
      expect(unmigratedRes.status).toBe(503)
      expect((await unmigratedRes.json() as { error: string }).error).toBe('shared_storage_not_ready')
    }

    // 3. Static verification of PostgreSQL migration privileges & SECURITY DEFINER isolation
    const pgMigrationSql = readFileSync(
      fileURLToPath(new URL('../../migrations/postgres/20261214000000_shared_lists.sql', import.meta.url).href),
      'utf8',
    )
    expect(pgMigrationSql).toContain('revoke all on table')
    expect(pgMigrationSql).toContain('from public, todo_sync_api')
    expect(pgMigrationSql).toContain('revoke all on function')
    expect(pgMigrationSql).toContain('security definer set search_path = pg_catalog')
    expect(pgMigrationSql).toContain('todo_sync.require_user()')
  })

  it('executes full shared-lists lifecycle, NUL rejection, replay revision, and dissolve purge in real PGlite as todo_sync_api', async () => {
    const pg = new PGlite()
    const migDir = fileURLToPath(new URL('../../migrations/postgres', import.meta.url).href)
    const files = readdirSync(migDir).filter(f => f.endsWith('.sql')).sort()
    await pg.exec('CREATE ROLE todo_sync_owner SUPERUSER; CREATE ROLE todo_sync_api; SET ROLE todo_sync_owner;')
    for (const file of files) {
      await pg.exec(readFileSync(join(migDir, file), 'utf8'))
    }

    const pgPool: PgPoolLike = {
      async connect(): Promise<PgClientLike> {
        return {
          async query<T = Record<string, unknown>>(text: string, values?: unknown[]) {
            const res = await pg.query(text, values)
            if (text.trim().toLowerCase().startsWith('begin'))
              await pg.exec('SET LOCAL ROLE todo_sync_api;')
            return { rows: res.rows as unknown as T[] }
          },
          release() {},
        }
      },
      async end() {},
      on() {},
    }

    const store = createPostgresTodoStore({ pool: pgPool })
    const config = resolveServerConfig({
      AUTH_MODE: 'external',
      PUBLIC_ORIGIN: 'https://todo-api.example.com',
      CORS_ORIGINS: 'https://todo.example.com',
      WEB_CLIENT_IDS: 'todo-web',
    })
    const app = createServerApp({
      config,
      store,
      authVerifier: {
        async verifyAccessToken(token) {
          return {
            uid: token,
            clientId: 'todo-web',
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

    const owner = 'pg-owner-token-0001'
    const editor = 'pg-editor-token-002'
    const listId = '11111111-1111-4111-8111-111111111111'

    try {
      // Direct table access as todo_sync_api must fail
      const rlsClient = await pgPool.connect()
      await rlsClient.query('begin')
      await expect(rlsClient.query('select * from todo_sync.shared_lists')).rejects.toThrow(/permission denied/)
      await rlsClient.query('rollback')

      // Create list + cross-user list_id_conflict
      const createRes = await app.request('/v1/shared-lists', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${owner}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: listId, title: 'PGlite List', displayName: 'Alice' }),
      })
      expect(createRes.status).toBe(201)
      const { list } = await createRes.json() as { list: { id: string, membershipInstanceId: string } }

      const conflictCreate = await app.request('/v1/shared-lists', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${editor}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: listId, title: 'Hijack', displayName: 'Bob' }),
      })
      expect(conflictCreate.status).toBe(409)
      expect((await conflictCreate.json() as { error: string }).error).toBe('list_id_conflict')

      // Invite -> preview -> join
      const invRes = await app.request(`/v1/shared-lists/${listId}/invites`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${owner}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ maxUses: 5 }),
      })
      expect(invRes.status).toBe(201)
      const { token } = await invRes.json() as { token: string }

      const prevRes = await app.request('/v1/shared-invites/preview', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${editor}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      })
      expect(prevRes.status).toBe(200)

      const joinRes = await app.request('/v1/shared-invites/join', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${editor}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, displayName: 'Bob' }),
      })
      expect(joinRes.status).toBe(200)

      // NUL character in body returns 400 (never 503 PG 22P05)
      const nulRes = await app.request(`/v1/shared-lists/${listId}/mutations`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${owner}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: crypto.randomUUID(),
          taskId: crypto.randomUUID(),
          membershipInstanceId: list.membershipInstanceId,
          expectedVersion: 0,
          value: {
            title: 'Bad note',
            status: 'notStarted',
            body: { content: 'abc\u0000def', contentType: 'text' },
          },
        }),
      })
      expect(nulRes.status).toBe(400)

      // Create task -> replay after peer deletion returns original listRevision (NOT current listRevision)
      const taskId = crypto.randomUUID()
      const createMutId = crypto.randomUUID()
      const createTaskRes = await app.request(`/v1/shared-lists/${listId}/mutations`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${owner}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: createMutId,
          taskId,
          membershipInstanceId: list.membershipInstanceId,
          expectedVersion: 0,
          value: { title: 'Ephemeral Task', status: 'notStarted' },
        }),
      })
      expect(createTaskRes.status).toBe(200)
      const createdBody = await createTaskRes.json() as { task: { version: number }, listRevision: string }

      const delTaskRes = await app.request(`/v1/shared-lists/${listId}/mutations`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${owner}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: crypto.randomUUID(),
          taskId,
          membershipInstanceId: list.membershipInstanceId,
          expectedVersion: createdBody.task.version,
          value: null,
        }),
      })
      expect(delTaskRes.status).toBe(200)
      const deletedBody = await delTaskRes.json() as { listRevision: string }

      const replayRes = await app.request(`/v1/shared-lists/${listId}/mutations`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${owner}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: createMutId,
          taskId,
          membershipInstanceId: list.membershipInstanceId,
          expectedVersion: 0,
          value: { title: 'Ephemeral Task', status: 'notStarted' },
        }),
      })
      expect(replayRes.status).toBe(200)
      const replayBody = await replayRes.json() as { listRevision: string }
      expect(replayBody.listRevision).toBe(createdBody.listRevision)
      expect(Number(replayBody.listRevision)).toBeLessThan(Number(deletedBody.listRevision))

      // Snapshot 200 & 304 (multi-tag and *)
      const snap200 = await app.request(`/v1/shared-lists/${listId}/snapshot`, {
        headers: { Authorization: `Bearer ${editor}` },
      })
      expect(snap200.status).toBe(200)
      const snap304 = await app.request(`/v1/shared-lists/${listId}/snapshot`, {
        headers: { 'Authorization': `Bearer ${editor}`, 'If-None-Match': `W/"${deletedBody.listRevision}"` },
      })
      expect(snap304.status).toBe(304)

      // Remove editor -> delete list -> verify child purge as owner role
      const remRes = await app.request(`/v1/shared-lists/${listId}/members/${editor}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${owner}` },
      })
      expect(remRes.status).toBe(200)

      const delListRes = await app.request(`/v1/shared-lists/${listId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${owner}` },
      })
      expect(delListRes.status).toBe(200)

      await pg.exec('SET ROLE todo_sync_owner;')
      const remTasks = await pg.query<{ cnt: number }>('SELECT COUNT(*)::int AS cnt FROM todo_sync.shared_tasks WHERE list_id = $1', [listId])
      const remMuts = await pg.query<{ cnt: number }>('SELECT COUNT(*)::int AS cnt FROM todo_sync.shared_mutations WHERE list_id = $1', [listId])
      const remInvs = await pg.query<{ cnt: number }>('SELECT COUNT(*)::int AS cnt FROM todo_sync.shared_list_invites WHERE list_id = $1', [listId])
      expect(remTasks.rows[0]?.cnt).toBe(0)
      expect(remMuts.rows[0]?.cnt).toBe(0)
      expect(remInvs.rows[0]?.cnt).toBe(0)
    }
    finally {
      await pg.close()
    }
  }, 30_000)
})
