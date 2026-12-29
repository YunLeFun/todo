import { randomUUID } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { createServerApp } from '../app.js'
import { AuthVerificationError } from '../auth/types.js'
import { resolveServerConfig } from '../config.js'
import { createNodeSqliteStore, initNodeSqliteSchema } from '../storage/node-sqlite-store.js'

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

function makeTestApp(mode: 'external' | 'self-hosted' = 'external') {
  const store = createSqliteTodoStore()
  const config = mode === 'external'
    ? resolveServerConfig({
        AUTH_MODE: 'external',
        EXTERNAL_AUTH_ISSUER: 'https://auth.yunle.fun/api/auth',
        TODO_RESOURCE: 'https://todo-api.yunle.fun',
        EXTERNAL_REQUIRE_STATUS_CHECK: 'false',
        ALLOWED_SUBJECTS: 'uid-alice',
        REQUIRE_SUBJECT_ALLOWLIST: 'true',
        TODO_BOT_DELEGATION_SECRET: 'bot-todo-delegation-secret-at-least-32-chars!!',
        ENFORCE_MEMBERSHIP: 'false',
      })
    : resolveServerConfig({
        AUTH_MODE: 'self-hosted',
        JWT_SECRET: 'self-hosted-jwt-secret-at-least-32-chars!!',
        TODO_BOT_DELEGATION_SECRET: 'bot-todo-delegation-secret-at-least-32-chars!!',
      })

  const app = createServerApp({
    config,
    store,
    authVerifier: {
      async verifyAccessToken(token, requiredScope) {
        if (token === 'invalid')
          throw new AuthVerificationError(401, 'invalid_token', '令牌无效')
        const [uid, scopeMode] = token.split('.')
        const scopes = scopeMode === 'ro'
          ? ['openid', 'todos:read']
          : [
              'openid',
              'todos:read',
              'todos:write',
            ]
        if (!scopes.includes(requiredScope))
          throw new AuthVerificationError(403, 'insufficient_scope', '权限范围不足')
        return {
          uid,
          clientId: 'bot-server',
          scopes,
        }
      },
    },
  })
  return { app, store }
}

describe('public Streamable HTTP MCP (/v1/todo/mcp)', () => {
  it('enforces Bearer auth, method restrictions, notifications, and todos:read/todos:write scope gating', async () => {
    const { app, store } = makeTestApp('external')

    // Missing or invalid token -> 401
    expect((await app.request('/v1/todo/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    })).status).toBe(401)
    expect((await app.request('/v1/todo/mcp', {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer invalid',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    })).status).toBe(401)

    // GET & DELETE -> 405 with Allow: POST
    for (const method of ['GET', 'DELETE'] as const) {
      const res = await app.request('/v1/todo/mcp', { method })
      expect(res.status).toBe(405)
      expect(res.headers.get('Allow')).toBe('POST')
    }

    // Read-only token: initialize, notification -> 202, tools/list hides write tool, write call rejected (-32602)
    const roHeaders = {
      'Authorization': 'Bearer uid-alice.ro',
      'Content-Type': 'application/json',
    }
    const initRes = await app.request('/v1/todo/mcp', {
      method: 'POST',
      headers: roHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          clientInfo: { name: 'codex-test', version: '1.0.0' },
        },
      }),
    })
    expect(initRes.status).toBe(200)
    expect(initRes.headers.get('Yunle-Todo-Subject')).toBe('uid-alice')
    expect(await initRes.json()).toMatchObject({
      result: {
        protocolVersion: '2025-03-26',
        serverInfo: { name: 'yunlefun-todo' },
      },
    })

    const notifyRes = await app.request('/v1/todo/mcp', {
      method: 'POST',
      headers: roHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    })
    expect(notifyRes.status).toBe(202)

    const roListRes = await app.request('/v1/todo/mcp', {
      method: 'POST',
      headers: roHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    })
    const roListJson = await roListRes.json() as { result: { tools: Array<{ name: string }> } }
    expect(roListJson.result.tools.map(t => t.name)).toEqual([
      'todo_list_lists',
      'todo_search_tasks',
      'todo_get_task',
    ])

    const deniedWriteRes = await app.request('/v1/todo/mcp', {
      method: 'POST',
      headers: roHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'todo_create_task',
          arguments: {
            scope: 'personal',
            taskId: randomUUID(),
            mutationId: randomUUID(),
            listId: null,
            title: '不应创建成功',
          },
        },
      }),
    })
    expect(deniedWriteRes.status).toBe(200)
    expect(await deniedWriteRes.json()).toMatchObject({
      error: { code: -32602 },
    })

    // Invalid JSON -> HTTP 400 with -32700 Parse error
    const badJsonRes = await app.request('/v1/todo/mcp', {
      method: 'POST',
      headers: roHeaders,
      body: '{bad',
    })
    expect(badJsonRes.status).toBe(400)
    expect(await badJsonRes.json()).toMatchObject({
      error: { code: -32700 },
    })

    // Read/write token: batch calls create personal + shared tasks and read them back
    const rwHeaders = {
      'Authorization': 'Bearer uid-alice.rw',
      'Content-Type': 'application/json',
    }
    const sharedListId = randomUUID()
    const membershipId = randomUUID()
    await store.createSharedList({
      id: sharedListId,
      ownerUid: 'uid-alice',
      title: 'MCP 共享清单',
      ownerDisplayName: 'Alice',
      membershipInstanceId: membershipId,
      nowIso: new Date().toISOString(),
      limits: {
        maxOwnedLists: 10,
        maxJoinedLists: 20,
        maxMembersPerList: 10,
        maxTasksPerList: 50,
        maxActiveInvitesPerList: 5,
      },
    })

    const personalTaskId = randomUUID()
    const sharedTaskId = randomUUID()
    const batchRes = await app.request('/v1/todo/mcp', {
      method: 'POST',
      headers: rwHeaders,
      body: JSON.stringify([
        {
          jsonrpc: '2.0',
          id: 'p1',
          method: 'tools/call',
          params: {
            name: 'todo_create_task',
            arguments: {
              scope: 'personal',
              taskId: personalTaskId,
              mutationId: randomUUID(),
              listId: null,
              title: 'MCP 个人收件箱任务',
              tags: ['bot', 'ai'],
            },
          },
        },
        {
          jsonrpc: '2.0',
          id: 's1',
          method: 'tools/call',
          params: {
            name: 'todo_create_task',
            arguments: {
              scope: 'shared',
              taskId: sharedTaskId,
              mutationId: randomUUID(),
              listId: sharedListId,
              membershipInstanceId: membershipId,
              title: 'MCP 共享任务',
              tags: ['saier', 'ai'],
            },
          },
        },
        { jsonrpc: '2.0', method: 'notifications/cancelled' },
      ]),
    })
    expect(batchRes.status).toBe(200)
    expect(batchRes.headers.get('Yunle-Todo-Subject')).toBe('uid-alice')
    const batchBody = await batchRes.json() as Array<{ id: string, result: { isError: boolean, structuredContent: Record<string, unknown> } }>
    expect(batchBody).toHaveLength(2)
    expect(batchBody[0]).toMatchObject({
      id: 'p1',
      result: {
        isError: false,
        structuredContent: { scope: 'personal', taskId: personalTaskId },
      },
    })
    expect(batchBody[1]).toMatchObject({
      id: 's1',
      result: {
        isError: false,
        structuredContent: { scope: 'shared', listId: sharedListId, taskId: sharedTaskId },
      },
    })

    const readBackRes = await app.request('/v1/todo/mcp', {
      method: 'POST',
      headers: rwHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'todo_search_tasks',
          arguments: {
            scope: 'all',
            tags: ['ai'],
          },
        },
      }),
    })
    expect(await readBackRes.json()).toMatchObject({
      result: {
        isError: false,
        structuredContent: {
          totalCount: 2,
          returnedCount: 2,
        },
      },
    })
  })

  it('mounts /v1/todo/mcp in self-hosted mode while keeping /internal/bot/todos/mcp unmounted', async () => {
    const { app } = makeTestApp('self-hosted')
    const mcpRes = await app.request('/v1/todo/mcp', {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer uid-alice.ro',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    })
    expect(mcpRes.status).toBe(200)
    expect(await mcpRes.json()).toMatchObject({ result: {} })

    const internalRes = await app.request('/internal/bot/todos/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    })
    expect(internalRes.status).toBe(404)
  })
})
