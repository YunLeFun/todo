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
import { StoreBadRequestError } from '../todo/store.js'
import { verifySidebar } from './sidebar.js'
import { verifyTaskActivity } from './task-activity.js'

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
      .mockResolvedValueOnce({
        rows: [
          { owner_uid: 'uid-pg-1' },
        ],
      })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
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
        expect.stringContaining('select owner_uid from todo_sync.microsoft_oauth_states'),
        ['hash-abc', 1_500_000],
      ],
      [
        'select set_config(\'yunlefun.todo_user\', $1, true)',
        ['uid-pg-1'],
      ],
      [
        expect.stringContaining('insert into todo_sync.accounts'),
        ['uid-pg-1'],
      ],
      [
        expect.stringContaining('from todo_sync.accounts where owner_uid = $1 for update'),
        ['uid-pg-1'],
      ],
      [
        'delete from todo_sync.microsoft_oauth_states where owner_uid = $1 and expires_at <= $2',
        ['uid-pg-1', 1_500_000],
      ],
      [
        expect.stringContaining('delete from todo_sync.microsoft_oauth_states'),
        ['hash-abc', 1_500_000],
      ],
      [
        expect.stringContaining('on conflict (state_hash) do nothing'),
        [
          'completion:hash-abc',
          'uid-pg-1',
          true,
          true,
          1_800_000,
          1_500_000,
        ],
      ],
      ['commit'],
    ])

    queryMock.mockReset()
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
      if (file === '20261214040000_rename_categories_to_tags.sql') {
        // Seed legacy personal and shared records with `categories` before applying migration 20261214040000
        await pg.exec(`
          insert into todo_sync.accounts (owner_uid, change_seq) values ('pg-legacy-mig', 1);
          insert into todo_sync.records (owner_uid, id, kind, version, change_seq, value)
          values (
            'pg-legacy-mig',
            'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            'task',
            1,
            1,
            '{"title":"PG历史个人","status":"notStarted","categories":["Work","旧标签"]}'::jsonb
          );
          insert into todo_sync.shared_lists (id, owner_uid, title, list_revision)
          values ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'pg-legacy-mig', 'PG历史共享清单', 1);
          insert into todo_sync.shared_tasks (list_id, id, version, value, created_by_uid, updated_by_uid)
          values (
            'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
            'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
            1,
            '{"title":"PG历史共享","status":"notStarted","categories":["Bug"]}'::jsonb,
            'pg-legacy-mig',
            'pg-legacy-mig'
          );
        `)
      }
      await pg.exec(readFileSync(join(migDir, file), 'utf8'))
    }

    const migratedPersonal = await pg.query<{ value: Record<string, unknown> }>(
      `select value from todo_sync.records where owner_uid = 'pg-legacy-mig' and id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'`,
    )
    expect(migratedPersonal.rows[0]?.value?.tags).toEqual(['Work', '旧标签'])
    expect('categories' in (migratedPersonal.rows[0]?.value ?? {})).toBe(false)

    const migratedShared = await pg.query<{ value: Record<string, unknown> }>(
      `select value from todo_sync.shared_tasks where list_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' and id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'`,
    )
    expect(migratedShared.rows[0]?.value?.tags).toEqual(['Bug'])
    expect('categories' in (migratedShared.rows[0]?.value ?? {})).toBe(false)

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
        body: JSON.stringify({
          id: listId,
          title: 'PGlite List',
          displayName: 'Alice',
          avatarUrl: 'https://api.yunle.fun/v1/avatars/pg-owner.webp',
        }),
      })
      expect(createRes.status).toBe(201)
      const { list } = await createRes.json() as {
        list: {
          id: string
          membershipInstanceId: string
          membersPreview: Array<{ uid: string, avatarUrl: string | null }>
        }
      }
      expect(list.membersPreview[0]?.avatarUrl).toBe('https://api.yunle.fun/v1/avatars/pg-owner.webp')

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
      expect((await prevRes.json() as { ownerAvatarUrl: string | null }).ownerAvatarUrl).toBe('https://api.yunle.fun/v1/avatars/pg-owner.webp')

      // Profile PUT preserve on omit, update, and clear on null in PGlite
      const omitAvatarProfile = await app.request('/v1/shared-lists/me/profile', {
        method: 'PUT',
        headers: { 'Authorization': `Bearer ${owner}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ displayName: 'Alice PG' }),
      })
      expect(omitAvatarProfile.status).toBe(200)
      expect(await omitAvatarProfile.json()).toEqual({
        displayName: 'Alice PG',
        avatarUrl: 'https://api.yunle.fun/v1/avatars/pg-owner.webp',
      })

      const updateAvatarProfile = await app.request('/v1/shared-lists/me/profile', {
        method: 'PUT',
        headers: { 'Authorization': `Bearer ${owner}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ displayName: 'Alice PG', avatarUrl: 'https://api.yunle.fun/v1/avatars/pg-owner-2.webp' }),
      })
      expect(updateAvatarProfile.status).toBe(200)
      expect(await updateAvatarProfile.json()).toEqual({
        displayName: 'Alice PG',
        avatarUrl: 'https://api.yunle.fun/v1/avatars/pg-owner-2.webp',
      })

      const clearAvatarProfile = await app.request('/v1/shared-lists/me/profile', {
        method: 'PUT',
        headers: { 'Authorization': `Bearer ${owner}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ displayName: 'Alice PG', avatarUrl: null }),
      })
      expect(clearAvatarProfile.status).toBe(200)
      expect(await clearAvatarProfile.json()).toEqual({
        displayName: 'Alice PG',
        avatarUrl: null,
      })

      const restoreAvatarProfile = await app.request('/v1/shared-lists/me/profile', {
        method: 'PUT',
        headers: { 'Authorization': `Bearer ${owner}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ displayName: 'Alice PG', avatarUrl: 'https://api.yunle.fun/v1/avatars/pg-owner-2.webp' }),
      })
      expect(restoreAvatarProfile.status).toBe(200)

      const joinRes = await app.request('/v1/shared-invites/join', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${editor}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, displayName: 'Bob' }),
      })
      expect(joinRes.status).toBe(200)
      const joinBody = await joinRes.json() as { list: { membershipInstanceId: string, allowCollaboratorDelete: boolean } }
      expect(joinBody.list.allowCollaboratorDelete).toBe(false)

      // Collaborator delete permission toggle in PGlite: off -> 403, on -> 200, off -> 403
      const ownerDoneTaskId = crypto.randomUUID()
      const createDoneRes = await app.request(`/v1/shared-lists/${listId}/mutations`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${owner}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: crypto.randomUUID(),
          taskId: ownerDoneTaskId,
          membershipInstanceId: list.membershipInstanceId,
          expectedVersion: 0,
          value: { title: 'Owner Completed Task', status: 'completed' },
        }),
      })
      expect(createDoneRes.status).toBe(200)

      const editorDeniedDel = await app.request(`/v1/shared-lists/${listId}/mutations`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${editor}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: crypto.randomUUID(),
          taskId: ownerDoneTaskId,
          membershipInstanceId: joinBody.list.membershipInstanceId,
          expectedVersion: 1,
          value: null,
        }),
      })
      expect(editorDeniedDel.status).toBe(403)
      expect((await editorDeniedDel.json() as { error: string }).error).toBe('forbidden_delete')

      const adminSnapshot = async () => (await app.request(`/v1/shared-lists/${listId}/snapshot`, {
        headers: { Authorization: `Bearer ${editor}` },
      })).json() as Promise<{ list: { isAdmin: boolean, listRevision: string }, members: { uid: string, isAdmin: boolean }[], tasks: { id: string, canDelete: boolean }[] }>
      const setAdmin = (listRevision: string, isAdmin: boolean, actor = owner, target = editor) => app.request(`/v1/shared-lists/${listId}/members/${target}`, {
        method: 'PATCH',
        headers: { 'Authorization': `Bearer ${actor}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ isAdmin, listRevision }),
      })
      const beforeAdmin = await adminSnapshot()
      expect(beforeAdmin.tasks.find(t => t.id === ownerDoneTaskId)?.canDelete).toBe(false)
      expect((await setAdmin(beforeAdmin.list.listRevision, true, editor, 'other')).status).toBe(403)
      expect((await setAdmin(beforeAdmin.list.listRevision, true)).status).toBe(200)
      expect((await setAdmin(beforeAdmin.list.listRevision, false)).status).toBe(409)
      const delegated = await adminSnapshot()
      expect(delegated.list.isAdmin).toBe(true)
      expect(delegated.members.find(m => m.uid === editor)?.isAdmin).toBe(true)
      expect(delegated.tasks.find(t => t.id === ownerDoneTaskId)?.canDelete).toBe(true)
      expect((await setAdmin(delegated.list.listRevision, true, editor, 'other')).status).toBe(403)
      expect((await app.request(`/v1/shared-lists/${listId}/invites`, {
        headers: { Authorization: `Bearer ${editor}` },
      })).status).toBe(200)
      expect((await setAdmin(delegated.list.listRevision, false)).status).toBe(200)
      expect((await adminSnapshot()).list.isAdmin).toBe(false)

      const enableCollabDelRes = await app.request(`/v1/shared-lists/${listId}`, {
        method: 'PATCH',
        headers: { 'Authorization': `Bearer ${owner}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ allowCollaboratorDelete: true }),
      })
      expect(enableCollabDelRes.status).toBe(200)
      expect((await enableCollabDelRes.json() as { list: { allowCollaboratorDelete: boolean } }).list.allowCollaboratorDelete).toBe(true)

      const editorAllowedDel = await app.request(`/v1/shared-lists/${listId}/mutations`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${editor}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: crypto.randomUUID(),
          taskId: ownerDoneTaskId,
          membershipInstanceId: joinBody.list.membershipInstanceId,
          expectedVersion: 1,
          value: null,
        }),
      })
      expect(editorAllowedDel.status).toBe(200)

      const disableCollabDelRes = await app.request(`/v1/shared-lists/${listId}`, {
        method: 'PATCH',
        headers: { 'Authorization': `Bearer ${owner}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ allowCollaboratorDelete: false }),
      })
      expect(disableCollabDelRes.status).toBe(200)
      expect((await disableCollabDelRes.json() as { list: { allowCollaboratorDelete: boolean } }).list.allowCollaboratorDelete).toBe(false)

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

      // Create task -> set tags -> omitted preserve -> explicit [] clear -> replay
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
          value: {
            title: 'Ephemeral Task',
            status: 'notStarted',
            tags: ['＃ #Work', '蓝色类别'],
          },
        }),
      })
      expect(createTaskRes.status).toBe(200)
      const createdBody = await createTaskRes.json() as { task: { version: number, value: { tags?: string[] } }, listRevision: string }
      expect(createdBody.task.value.tags).toEqual(['Work', '蓝色类别'])

      // Omitting tags preserves existing PG JSONB tags
      const omitUpdateRes = await app.request(`/v1/shared-lists/${listId}/mutations`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${owner}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: crypto.randomUUID(),
          taskId,
          membershipInstanceId: list.membershipInstanceId,
          expectedVersion: createdBody.task.version,
          value: { title: 'Ephemeral Task Updated', status: 'notStarted' },
        }),
      })
      expect(omitUpdateRes.status).toBe(200)
      const omittedUpdateBody = await omitUpdateRes.json() as { task: { version: number, value: { tags?: string[] } } }
      expect(omittedUpdateBody.task.value.tags).toEqual(['Work', '蓝色类别'])

      // Explicit [] clears tags in PG JSONB & omits key from response
      const clearMutId = crypto.randomUUID()
      const clearUpdateRes = await app.request(`/v1/shared-lists/${listId}/mutations`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${owner}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: clearMutId,
          taskId,
          membershipInstanceId: list.membershipInstanceId,
          expectedVersion: omittedUpdateBody.task.version,
          value: { title: 'Ephemeral Task Cleared', status: 'notStarted', tags: [] },
        }),
      })
      expect(clearUpdateRes.status).toBe(200)
      const clearedUpdateBody = await clearUpdateRes.json() as { task: { version: number, value: Record<string, unknown> } }
      expect('tags' in clearedUpdateBody.task.value).toBe(false)

      // Snapshot readback confirms tags were cleared
      const snapAfterClear = await app.request(`/v1/shared-lists/${listId}/snapshot`, {
        headers: { Authorization: `Bearer ${owner}` },
      })
      expect(snapAfterClear.status).toBe(200)
      const snapClearBody = await snapAfterClear.json() as {
        members: Array<{ uid: string, avatarUrl: string | null }>
        tasks: Array<{ id: string, value: Record<string, unknown> | null }>
      }
      expect(snapClearBody.members.find(m => m.uid === owner)?.avatarUrl).toBe('https://api.yunle.fun/v1/avatars/pg-owner-2.webp')
      const clearedTaskSnap = snapClearBody.tasks.find(t => t.id === taskId)
      expect(clearedTaskSnap?.value && 'tags' in clearedTaskSnap.value).toBe(false)

      // Reusing clearMutId with omitted tags returns mutation_reused
      const mismatchReplayRes = await app.request(`/v1/shared-lists/${listId}/mutations`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${owner}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: clearMutId,
          taskId,
          membershipInstanceId: list.membershipInstanceId,
          expectedVersion: omittedUpdateBody.task.version,
          value: { title: 'Ephemeral Task Cleared', status: 'notStarted' },
        }),
      })
      expect(mismatchReplayRes.status).toBe(409)
      expect((await mismatchReplayRes.json() as { error: string }).error).toBe('mutation_reused')

      // Exact replay of clearMutId succeeds
      const exactClearReplayRes = await app.request(`/v1/shared-lists/${listId}/mutations`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${owner}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: clearMutId,
          taskId,
          membershipInstanceId: list.membershipInstanceId,
          expectedVersion: omittedUpdateBody.task.version,
          value: { title: 'Ephemeral Task Cleared', status: 'notStarted', tags: [] },
        }),
      })
      expect(exactClearReplayRes.status).toBe(200)

      // Personal todo in PGlite: legacy/Microsoft tags preserved verbatim across mutation, replay, and import
      const personalId = crypto.randomUUID()
      const personalMutId = crypto.randomUUID()
      const personalLegacyTags = [
        '  #LegacyPG ',
        'work',
        'WORK',
        '超长微软分类标签原样透传保留在个人待办同步记录中不被改写超过三十二字符',
      ]
      const pCreateRes = await app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${owner}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: personalMutId,
          id: personalId,
          kind: 'task',
          version: 0,
          value: { title: 'PG 个人任务', status: 'notStarted', tags: personalLegacyTags },
        }),
      })
      expect(pCreateRes.status).toBe(200)
      const pReplayRes = await app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${owner}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: personalMutId,
          id: personalId,
          kind: 'task',
          version: 0,
          value: { title: 'PG 个人任务', status: 'notStarted', tags: personalLegacyTags },
        }),
      })
      expect(pReplayRes.status).toBe(200)
      const pSyncRes = await app.request('/v1/todos/sync?cursor=0&limit=50', {
        headers: { Authorization: `Bearer ${owner}` },
      })
      expect(pSyncRes.status).toBe(200)
      const pSyncBody = await pSyncRes.json() as { records: Array<{ id: string, value: { tags?: string[] } | null }> }
      expect(pSyncBody.records.find(r => r.id === personalId)?.value?.tags).toEqual(personalLegacyTags)

      const delTaskRes = await app.request(`/v1/shared-lists/${listId}/mutations`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${owner}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: crypto.randomUUID(),
          taskId,
          membershipInstanceId: list.membershipInstanceId,
          expectedVersion: clearedUpdateBody.task.version,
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
          value: {
            title: 'Ephemeral Task',
            status: 'notStarted',
            tags: ['＃ #Work', '蓝色类别'],
          },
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
      const snap200Body = await snap200.json() as { list: { groupTags: string[] } }
      expect(snap200Body.list.groupTags).toEqual([])
      const snap304 = await app.request(`/v1/shared-lists/${listId}/snapshot`, {
        headers: { 'Authorization': `Bearer ${editor}`, 'If-None-Match': `W/"${deletedBody.listRevision}"` },
      })
      expect(snap304.status).toBe(304)

      // Editor updates groupTags and runs atomic tag rename/merge via PostgreSQL functions
      const pgGroupRes = await app.request(`/v1/shared-lists/${listId}`, {
        method: 'PATCH',
        headers: { 'Authorization': `Bearer ${editor}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          groupTags: ['Alpha', 'Beta'],
        }),
      })
      expect(pgGroupRes.status).toBe(200)
      expect(((await pgGroupRes.json()) as { list: { groupTags: string[] } }).list.groupTags).toEqual(['Alpha', 'Beta'])

      const pgEditorTitleRes = await app.request(`/v1/shared-lists/${listId}`, {
        method: 'PATCH',
        headers: { 'Authorization': `Bearer ${editor}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'ShouldFail',
          groupTags: ['Gamma'],
        }),
      })
      expect(pgEditorTitleRes.status).toBe(403)

      const renameTaskId = crypto.randomUUID()
      const editorSnap = await (await app.request(`/v1/shared-lists/${listId}/snapshot`, {
        headers: { Authorization: `Bearer ${editor}` },
      })).json() as { list: { membershipInstanceId: string } }
      const createRenameTaskRes = await app.request(`/v1/shared-lists/${listId}/mutations`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${editor}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: crypto.randomUUID(),
          taskId: renameTaskId,
          membershipInstanceId: editorSnap.list.membershipInstanceId,
          expectedVersion: 0,
          value: {
            title: 'PG Rename Target',
            status: 'notStarted',
            tags: ['Alpha', 'Beta'],
          },
        }),
      })
      expect(createRenameTaskRes.status).toBe(200)
      const beforeRename = await createRenameTaskRes.json() as { task: { lastActivityAt: string, updatedAt: string } }
      expect(beforeRename.task.lastActivityAt).toBeTruthy()
      expect(beforeRename.task.lastActivityAt).toBe(beforeRename.task.updatedAt)

      const pgRenameRes = await app.request(`/v1/shared-lists/${listId}/tags/rename`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${editor}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fromTag: 'Beta', toTag: 'Alpha' }),
      })
      expect(pgRenameRes.status).toBe(200)
      const pgRenameBody = await pgRenameRes.json() as {
        list: { groupTags: string[] }
        updatedTaskCount: number
      }
      expect(pgRenameBody.list.groupTags).toEqual(['Alpha'])
      expect(pgRenameBody.updatedTaskCount).toBe(1)
      const afterRename = await (await app.request(`/v1/shared-lists/${listId}/snapshot`, {
        headers: { Authorization: `Bearer ${editor}` },
      })).json() as { tasks: { id: string, lastActivityAt: string }[] }
      expect(afterRename.tasks.find(t => t.id === renameTaskId)?.lastActivityAt).toBe(beforeRename.task.lastActivityAt)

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

      // Exercise Microsoft OAuth state + completion lease + disconnect under real todo_sync_api privileges
      await store.saveMicrosoftOAuthState?.({
        stateHash: 'pg-state-1',
        uid: owner,
        codeVerifier: 'verifier-pg-1',
        returnTo: 'https://todo.yunle.fun/',
        includeCompleted: true,
        autoSync: false,
        expiresAt: 2_000_000,
        createdAt: 1_000_000,
      })
      const consumed = await store.consumeMicrosoftOAuthState?.('pg-state-1', 1_500_000)
      expect(consumed?.uid).toBe(owner)
      const completed = await store.completeMicrosoftOAuthConnection?.(
        'completion:pg-state-1',
        {
          uid: owner,
          encryptedRefreshToken: 'enc-pg-rt-1',
          includeCompleted: true,
          listIdMapping: {},
          connectedAt: '2026-12-14T00:00:00.000Z',
          lastSyncedAt: null,
          lastSyncSummary: null,
          updatedAt: '2026-12-14T00:00:00.000Z',
        },
        1_500_100,
      )
      expect(completed).toBe(true)

      await store.saveMicrosoftOAuthState?.({
        stateHash: 'pg-state-2',
        uid: owner,
        codeVerifier: 'verifier-pg-2',
        returnTo: null,
        includeCompleted: false,
        autoSync: false,
        expiresAt: 2_000_000,
        createdAt: 1_600_000,
      })
      await store.consumeMicrosoftOAuthState?.('pg-state-2', 1_600_100)
      await store.deleteMicrosoftConnection?.(owner)
      const completedAfterDelete = await store.completeMicrosoftOAuthConnection?.(
        'completion:pg-state-2',
        {
          uid: owner,
          encryptedRefreshToken: 'enc-pg-rt-should-not-stick',
          includeCompleted: false,
          listIdMapping: {},
          connectedAt: '2026-12-14T00:01:00.000Z',
          lastSyncedAt: null,
          lastSyncSummary: null,
          updatedAt: '2026-12-14T00:01:00.000Z',
        },
        1_600_200,
      )
      expect(completedAfterDelete).toBe(false)
      expect(await store.getMicrosoftConnection?.(owner)).toBeNull()

      // Verify personal mutations SHA-256 request format, legacy array compat, retention pruning, and completed cleanup under real PG + todo_sync_api RLS
      const cleanupUid = 'pg-cleanup-user'
      const oldTaskId = 'aaaaaaaa-0000-4000-8000-000000000101'
      const oldTaskMutId = 'bbbbbbbb-0000-4000-8000-000000000101'
      const activeTaskId = 'aaaaaaaa-0000-4000-8000-000000000102'
      const activeTaskMutId = 'bbbbbbbb-0000-4000-8000-000000000102'
      const recentCompletedId = 'aaaaaaaa-0000-4000-8000-000000000103'
      const recentCompletedMutId = 'bbbbbbbb-0000-4000-8000-000000000103'
      const legacyId = 'aaaaaaaa-0000-4000-8000-000000000104'
      const legacyMutId = 'bbbbbbbb-0000-4000-8000-000000000104'

      const applyOld = await store.applyMutation(cleanupUid, {
        mutationId: oldTaskMutId,
        id: oldTaskId,
        kind: 'task',
        version: 0,
        value: {
          title: 'PG 旧已完成',
          status: 'completed',
          completedDateTime: { dateTime: '2025-01-01T00:00:00', timeZone: 'UTC' },
        },
        removeGroup: false,
        listId: null,
        requestHash: 'pg-old-1',
        preserveGroupWhenOmitted: false,
      })
      expect(applyOld.status).toBe('ok')
      // Replay identical mutation with new sha256 request object format
      const replayOld = await store.applyMutation(cleanupUid, {
        mutationId: oldTaskMutId,
        id: oldTaskId,
        kind: 'task',
        version: 0,
        value: {
          title: 'PG 旧已完成',
          status: 'completed',
          completedDateTime: { dateTime: '2025-01-01T00:00:00', timeZone: 'UTC' },
        },
        removeGroup: false,
        listId: null,
        requestHash: 'pg-old-1',
        preserveGroupWhenOmitted: false,
      })
      expect(replayOld.status).toBe('ok')
      // Reusing same mutationId with different payload must return mutation_reused
      const reusedOld = await store.applyMutation(cleanupUid, {
        mutationId: oldTaskMutId,
        id: oldTaskId,
        kind: 'task',
        version: 0,
        value: {
          title: 'PG 被篡改',
          status: 'completed',
        },
        removeGroup: false,
        listId: null,
        requestHash: 'pg-old-2',
        preserveGroupWhenOmitted: false,
      })
      expect(reusedOld).toEqual({ status: 'conflict', error: 'mutation_reused' })

      await store.applyMutation(cleanupUid, {
        mutationId: activeTaskMutId,
        id: activeTaskId,
        kind: 'task',
        version: 0,
        value: { title: 'PG 未完成', status: 'notStarted' },
        removeGroup: false,
        listId: null,
        requestHash: 'pg-active-1',
        preserveGroupWhenOmitted: false,
      })
      await store.applyMutation(cleanupUid, {
        mutationId: recentCompletedMutId,
        id: recentCompletedId,
        kind: 'task',
        version: 0,
        value: {
          title: 'PG 近期已完成',
          status: 'completed',
          completedDateTime: {
            dateTime: new Date().toISOString(),
            timeZone: 'UTC',
          },
        },
        removeGroup: false,
        listId: null,
        requestHash: 'pg-recent-1',
        preserveGroupWhenOmitted: false,
      })

      // Check new mutation row stores sha256 object instead of raw array
      await pg.exec('SET ROLE todo_sync_owner;')
      const mutTypeRes = await pg.query<{ t: string }>(
        `SELECT jsonb_typeof(request) AS t FROM todo_sync.mutations WHERE owner_uid = $1 AND id = $2::uuid`,
        [cleanupUid, oldTaskMutId],
      )
      expect(mutTypeRes.rows[0]?.t).toBe('object')

      // Insert a legacy array-format mutation row and verify backward-compatible replay
      await pg.query(
        `INSERT INTO todo_sync.mutations (owner_uid, id, request, result, created_at)
         VALUES ($1, $2::uuid, $3::jsonb, $4::jsonb, now() - interval '1 day')`,
        [
          cleanupUid,
          legacyMutId,
          JSON.stringify([
            legacyId,
            'task',
            0,
            { title: 'Legacy', status: 'notStarted' },
          ]),
          JSON.stringify({
            record: {
              id: legacyId,
              kind: 'task',
              version: 1,
              value: { title: 'Legacy', status: 'notStarted' },
              updatedAt: '2026-12-21T00:00:00.000Z',
              deletedAt: null,
            },
          }),
        ],
      )
      // Also age oldTaskMutId past 30 days to verify retention pruning on next write
      await pg.query(
        `UPDATE todo_sync.mutations SET created_at = now() - interval '35 days' WHERE owner_uid = $1 AND id = $2::uuid`,
        [cleanupUid, oldTaskMutId],
      )
      await pg.exec('SET ROLE postgres;')

      const legacyReplay = await store.applyMutation(cleanupUid, {
        mutationId: legacyMutId,
        id: legacyId,
        kind: 'task',
        version: 0,
        value: { title: 'Legacy', status: 'notStarted' },
        removeGroup: false,
        listId: null,
        requestHash: 'legacy-hash',
        preserveGroupWhenOmitted: false,
      })
      expect(legacyReplay.status).toBe('ok')

      // Old >30d mutation should be pruned automatically by the write above (triggered via fresh mutation)
      await store.applyMutation(cleanupUid, {
        mutationId: 'bbbbbbbb-0000-4000-8000-000000000199',
        id: 'aaaaaaaa-0000-4000-8000-000000000199',
        kind: 'task',
        version: 0,
        value: { title: 'PG 触发裁剪', status: 'notStarted' },
        removeGroup: false,
        listId: null,
        requestHash: 'pg-prune',
        preserveGroupWhenOmitted: false,
      })
      await pg.exec('SET ROLE todo_sync_owner;')
      const prunedCheck = await pg.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM todo_sync.mutations WHERE owner_uid = $1 AND id = $2::uuid`,
        [cleanupUid, oldTaskMutId],
      )
      expect(prunedCheck.rows[0]?.cnt).toBe(0)
      await pg.exec('SET ROLE postgres;')

      // Pruned mutationId replayed as create should hit version_conflict (not duplicate insert)
      const replayedPruned = await store.applyMutation(cleanupUid, {
        mutationId: oldTaskMutId,
        id: oldTaskId,
        kind: 'task',
        version: 0,
        value: { title: 'PG 旧已完成', status: 'completed' },
        removeGroup: false,
        listId: null,
        requestHash: 'pg-old-1',
        preserveGroupWhenOmitted: false,
      })
      expect(replayedPruned.status).toBe('conflict')

      // Add a committed attachment to oldTaskId and test PG cleanup preview + execution
      await pg.exec('SET ROLE todo_sync_owner;')
      await pg.query(
        `INSERT INTO todo_sync.attachments (owner_uid, id, task_id, mutation_id, status, name, content_type, size_bytes, sha256, object_key)
         VALUES ($1, 'pg-att-1', $2::uuid, 'bbbbbbbb-0000-4000-8000-000000000201'::uuid, 'committed', 'a.jpg', 'image/jpeg', 12, 'sha', 'obj/pg-a.jpg')`,
        [cleanupUid, oldTaskId],
      )
      const mutCountBefore = await pg.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM todo_sync.mutations WHERE owner_uid = $1`,
        [cleanupUid],
      )
      await pg.exec('SET ROLE postgres;')

      const pgPreview = await store.cleanupCompletedTasks!(cleanupUid, {
        mode: 'older_than_days',
        olderThanDays: 90,
        dryRun: true,
        limit: 200,
      })
      expect(pgPreview.matchedCount).toBe(1)
      expect(pgPreview.deletedCount).toBe(0)
      expect(pgPreview.affectedAttachmentCount).toBe(1)
      expect(pgPreview.usage.activeTasks).toBe(2)
      expect(pgPreview.usage.totalLiveTasks).toBe(4)

      const pgExec = await store.cleanupCompletedTasks!(cleanupUid, {
        mode: 'older_than_days',
        olderThanDays: 90,
        dryRun: false,
        limit: 200,
      })
      expect(pgExec.matchedCount).toBe(1)
      expect(pgExec.deletedCount).toBe(1)
      expect(pgExec.remainingCount).toBe(0)
      expect(pgExec.hasMore).toBe(false)
      expect(pgExec.affectedAttachmentCount).toBe(1)
      expect(pgExec.usage.activeTasks).toBe(2)
      expect(pgExec.usage.totalLiveTasks).toBe(3)

      await pg.exec('SET ROLE todo_sync_owner;')
      const mutCountAfter = await pg.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM todo_sync.mutations WHERE owner_uid = $1`,
        [cleanupUid],
      )
      expect(mutCountAfter.rows[0]?.cnt).toBe(mutCountBefore.rows[0]?.cnt)
      const pgAttStatus = await pg.query<{ status: string }>(
        `SELECT status FROM todo_sync.attachments WHERE owner_uid = $1 AND id = 'pg-att-1'`,
        [cleanupUid],
      )
      expect(pgAttStatus.rows[0]?.status).toBe('deleted')
      await pg.exec('SET ROLE postgres;')
    }
    finally {
      await pg.close()
    }
  }, 30_000)

  it('executes createdAt, historical import, same-version repairRecordTimestamps, fresh stale-receipt replay, and undated completed-cleanup protection in real PGlite as todo_sync_api', async () => {
    const pg = new PGlite()
    const migDir = fileURLToPath(new URL('../../migrations/postgres', import.meta.url).href)
    const files = readdirSync(migDir).filter(f => f.endsWith('.sql')).sort()
    await pg.exec('CREATE ROLE todo_sync_owner SUPERUSER; CREATE ROLE todo_sync_api; SET ROLE todo_sync_owner;')
    for (const file of files)
      await pg.exec(readFileSync(join(migDir, file), 'utf8'))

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
    const uid = 'pg-ts-repair-user'
    const isoUtcRe = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

    try {
      await verifySidebar(store)
      await verifyTaskActivity(store)
      // 1. Historical import preserves canonical UTC createdAt / updatedAt
      const importListId = '11111111-1111-4111-8111-111111111101'
      const importListMutId = '22222222-2222-4222-8222-222222222201'
      const importTaskId = '11111111-1111-4111-8111-111111111102'
      const importTaskMutId = '22222222-2222-4222-8222-222222222202'
      const histCreated = '2024-03-01T08:00:00.000Z'
      const histUpdated = '2024-03-02T09:30:00.000Z'

      const importRes = await store.importBatch(
        uid,
        [
          {
            id: importListId,
            mutationId: importListMutId,
            kind: 'list',
            value: { title: 'PG 历史清单' },
            listId: null,
            requestHash: 'pg-imp-list',
            createdAt: '2024-03-01T08:00:00Z',
            updatedAt: '2024-03-02T09:30:00Z',
          },
          {
            id: importTaskId,
            mutationId: importTaskMutId,
            kind: 'task',
            value: { title: 'PG 历史待办', status: 'notStarted', listId: importListId },
            listId: importListId,
            requestHash: 'pg-imp-task',
            createdAt: histCreated,
            updatedAt: histUpdated,
          },
        ],
        true,
      )
      expect(importRes.items).toEqual([
        { id: importListId, status: 'created' },
        { id: importTaskId, status: 'created' },
      ])

      const initialPage = await store.syncPage(uid, '0', 50)
      expect(initialPage.records).toHaveLength(2)
      for (const rec of initialPage.records) {
        expect(rec.createdAt).toBe(histCreated)
        expect(rec.updatedAt).toBe(histUpdated)
        expect(rec.createdAt).toMatch(isoUtcRe)
        expect(rec.updatedAt).toMatch(isoUtcRe)
      }

      // 2. Future timestamp (> now + 5m) is rejected with 22023 -> StoreBadRequestError
      const farFuture = new Date(Date.now() + 60 * 60 * 1000).toISOString()
      await expect(
        store.importBatch(
          uid,
          [
            {
              id: '11111111-1111-4111-8111-111111111199',
              mutationId: '22222222-2222-4222-8222-222222222299',
              kind: 'task',
              value: { title: '未来任务', status: 'notStarted' },
              listId: null,
              requestHash: 'pg-imp-future',
              createdAt: farFuture,
            },
          ],
          true,
        ),
      ).rejects.toThrow(StoreBadRequestError)

      // 3. Seed legacy rows: v1 null created_at, v2 null created_at, tombstone, and a mutation-created v1 record
      const legacyV1Id = '33333333-3333-4333-8333-333333333301'
      const legacyV2Id = '33333333-3333-4333-8333-333333333302'
      const tombstoneId = '33333333-3333-4333-8333-333333333303'
      const receiptV1Id = '33333333-3333-4333-8333-333333333304'
      const receiptV1MutId = '44444444-4444-4444-8444-444444444404'
      const v2OrigUpdated = '2026-12-20T10:00:00.000Z'

      const receiptCreate = await store.applyMutation(uid, {
        mutationId: receiptV1MutId,
        id: receiptV1Id,
        kind: 'task',
        version: 0,
        value: { title: 'PG 收据回放待办', status: 'notStarted' },
        removeGroup: false,
        listId: null,
        requestHash: 'pg-receipt-v1',
        preserveGroupWhenOmitted: false,
      })
      expect(receiptCreate.status).toBe('ok')

      await pg.exec('SET ROLE todo_sync_owner;')
      await pg.query(
        `UPDATE todo_sync.records SET created_at = NULL WHERE owner_uid = $1 AND id = $2::uuid`,
        [uid, receiptV1Id],
      )
      await pg.query(
        `INSERT INTO todo_sync.records (owner_uid, id, kind, version, change_seq, value, created_at, updated_at, deleted_at)
         VALUES
           ($1, $2::uuid, 'task', 1, (SELECT change_seq + 1 FROM todo_sync.accounts WHERE owner_uid = $1), '{"title":"Legacy V1","status":"notStarted"}'::jsonb, NULL, '2026-12-20T08:00:00.000Z', NULL),
           ($1, $3::uuid, 'task', 2, (SELECT change_seq + 2 FROM todo_sync.accounts WHERE owner_uid = $1), '{"title":"Legacy V2","status":"notStarted"}'::jsonb, NULL, $5::timestamptz, NULL),
           ($1, $4::uuid, 'task', 2, (SELECT change_seq + 3 FROM todo_sync.accounts WHERE owner_uid = $1), NULL, NULL, '2026-12-20T11:00:00.000Z', '2026-12-20T11:00:00.000Z')`,
        [
          uid,
          legacyV1Id,
          legacyV2Id,
          tombstoneId,
          v2OrigUpdated,
        ],
      )
      await pg.query(
        `UPDATE todo_sync.accounts SET change_seq = change_seq + 3 WHERE owner_uid = $1`,
        [uid],
      )
      await pg.exec('SET ROLE postgres;')

      const beforeRepairPage = await store.syncPage(uid, '0', 50)
      const cursorBeforeRepair = beforeRepairPage.cursor

      // 4. Repair timestamps: v1 updated, receiptV1 updated, v2 fills createdAt only, tombstone skipped
      const repairV1Created = '2023-06-10T04:00:00.000Z'
      const repairV1Updated = '2023-06-12T06:30:00.000Z'
      const repairV2Created = '2023-05-01T01:00:00.000Z'

      const repairRes = await store.repairRecordTimestamps!(uid, [
        {
          id: legacyV1Id,
          createdAt: repairV1Created,
          updatedAt: repairV1Updated,
          updateUpdatedAtOnlyIfVersion: 1,
        },
        {
          id: receiptV1Id,
          createdAt: repairV1Created,
          updatedAt: repairV1Updated,
          updateUpdatedAtOnlyIfVersion: 1,
        },
        {
          id: legacyV2Id,
          createdAt: repairV2Created,
          updatedAt: '2023-05-02T02:00:00.000Z',
          updateUpdatedAtOnlyIfVersion: 1,
        },
        {
          id: tombstoneId,
          createdAt: repairV1Created,
          updatedAt: repairV1Updated,
          updateUpdatedAtOnlyIfVersion: 1,
        },
      ])
      expect(repairRes.repairedIds.sort()).toEqual([legacyV1Id, legacyV2Id, receiptV1Id].sort())
      expect(repairRes.skippedIds).toEqual([tombstoneId])

      const deltaPage = await store.syncPage(uid, cursorBeforeRepair, 50)
      const deltaById = new Map(deltaPage.records.map(r => [r.id, r]))
      expect(deltaById.get(legacyV1Id)?.version).toBe(1)
      expect(deltaById.get(legacyV1Id)?.createdAt).toBe(repairV1Created)
      expect(deltaById.get(legacyV1Id)?.updatedAt).toBe(repairV1Updated)
      expect(deltaById.get(legacyV2Id)?.version).toBe(2)
      expect(deltaById.get(legacyV2Id)?.createdAt).toBe(repairV2Created)
      expect(deltaById.get(legacyV2Id)?.updatedAt).toBe(v2OrigUpdated)

      // 5. Re-running repair with earlier createdAt/updatedAt preserves immutable createdAt and clamps updatedAt >= createdAt
      const cursorAfterFirstRepair = deltaPage.cursor
      const immutableCheck = await store.repairRecordTimestamps!(uid, [
        {
          id: legacyV1Id,
          createdAt: '2022-01-01T00:00:00.000Z',
          updatedAt: '2022-01-02T00:00:00.000Z',
          updateUpdatedAtOnlyIfVersion: 1,
        },
      ])
      expect(immutableCheck.repairedIds).toEqual([legacyV1Id])
      const immutableDelta = await store.syncPage(uid, cursorAfterFirstRepair, 50)
      expect(immutableDelta.records).toHaveLength(1)
      expect(immutableDelta.records[0]?.createdAt).toBe(repairV1Created)
      expect(immutableDelta.records[0]?.updatedAt).toBe(repairV1Created)
      expect(immutableDelta.records[0]?.version).toBe(1)

      // 6. No-op repair skips and does not advance change_seq
      const noopRes = await store.repairRecordTimestamps!(uid, [
        {
          id: legacyV1Id,
          createdAt: repairV1Created,
          updatedAt: repairV1Created,
          updateUpdatedAtOnlyIfVersion: 1,
        },
      ])
      expect(noopRes).toEqual({
        repairedIds: [],
        skippedIds: [legacyV1Id],
      })
      const noopDelta = await store.syncPage(uid, immutableDelta.cursor, 50)
      expect(noopDelta.records).toHaveLength(0)
      expect(noopDelta.cursor).toBe(immutableDelta.cursor)

      // 7. Replaying original applyMutation receipt returns fresh same-version repaired timestamps
      const replayRes = await store.applyMutation(uid, {
        mutationId: receiptV1MutId,
        id: receiptV1Id,
        kind: 'task',
        version: 0,
        value: { title: 'PG 收据回放待办', status: 'notStarted' },
        removeGroup: false,
        listId: null,
        requestHash: 'pg-receipt-v1',
        preserveGroupWhenOmitted: false,
      })
      expect(replayRes.status).toBe('ok')
      if (replayRes.status === 'ok') {
        expect(replayRes.record.version).toBe(1)
        expect(replayRes.record.createdAt).toBe(repairV1Created)
        expect(replayRes.record.updatedAt).toBe(repairV1Updated)
      }

      // 8. Undated completed task with backfilled old updatedAt is skipped by older_than_days but deleted by mode: 'all'
      const undatedCompletedId = '55555555-5555-4555-8555-555555555501'
      const undatedCompletedMutId = '66666666-6666-4666-8666-666666666601'
      const oldTs = '2024-01-01T00:00:00.000Z'
      const importedUndated = await store.importBatch(
        uid,
        [
          {
            id: undatedCompletedId,
            mutationId: undatedCompletedMutId,
            kind: 'task',
            value: { title: '无完成时间已完成', status: 'completed' },
            listId: null,
            requestHash: 'pg-undated-completed',
            createdAt: oldTs,
            updatedAt: oldTs,
          },
        ],
        true,
      )
      expect(importedUndated.items).toEqual([
        { id: undatedCompletedId, status: 'created' },
      ])
      const verifyOldCompleted = (await store.syncPage(uid, noopDelta.cursor, 50)).records.find(r => r.id === undatedCompletedId)
      expect(verifyOldCompleted?.createdAt).toBe(oldTs)
      expect(verifyOldCompleted?.updatedAt).toBe(oldTs)

      const cleanupAged = await store.cleanupCompletedTasks!(uid, {
        mode: 'older_than_days',
        olderThanDays: 90,
        dryRun: true,
        limit: 200,
      })
      expect(cleanupAged.matchedCount).toBe(0)

      const cleanupAll = await store.cleanupCompletedTasks!(uid, {
        mode: 'all',
        olderThanDays: null,
        dryRun: false,
        limit: 200,
      })
      expect(cleanupAll.matchedCount).toBe(1)
      expect(cleanupAll.deletedCount).toBe(1)
    }
    finally {
      await pg.close()
    }
  }, 30_000)
})
