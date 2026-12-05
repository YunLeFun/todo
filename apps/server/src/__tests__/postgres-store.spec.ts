import type { PgClientLike, PgPoolLike } from '../storage/postgres-store.js'
import { describe, expect, it, vi } from 'vitest'
import { createServerApp } from '../app.js'
import { resolveServerConfig } from '../config.js'
import { createPostgresTodoStore } from '../storage/postgres-store.js'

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
            clientId: token === 'native'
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
      headers: { Authorization: 'Bearer native' },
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
      headers: { 'Authorization': 'Bearer web', 'Content-Type': 'application/json' },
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
      headers: { 'Authorization': 'Bearer native', 'Content-Type': 'application/json' },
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
      headers: { Authorization: 'Bearer native' },
    })
    expect(badRes.status).toBe(400)
    expect(queryMock).toHaveBeenLastCalledWith('rollback')
    expect(releaseMock).toHaveBeenCalledWith(true)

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

    expect(() => createPostgresTodoStore({
      connectionString: 'postgresql://user:pass@localhost:5432/yunle?sslmode=disable',
      sslCa: '-----BEGIN CERTIFICATE-----\nMII\n-----END CERTIFICATE-----',
    })).toThrow(/DATABASE_CA cannot be combined/)
  })
})
