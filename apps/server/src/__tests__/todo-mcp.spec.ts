import type { AuthVerifier } from '../auth/types.js'
import type { EntitlementResolver } from '../entitlements/types.js'
import type { SharedListLimits, SharedListStore } from '../shared/types.js'
import type { PgPoolLike } from '../storage/postgres-store.js'
import type { TodoEventHub } from '../todo/events.js'
import type { TodoStore } from '../todo/store.js'
import { createHash, randomUUID } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { PGlite } from '@electric-sql/pglite'
import { Hono } from 'hono'
import { generateKeyPair, SignJWT } from 'jose'
import { describe, expect, it } from 'vitest'
import { createServerApp } from '../app.js'
import { createExternalAuthVerifier } from '../auth/external-verifier.js'
import { AuthVerificationError } from '../auth/types.js'
import { resolveServerConfig } from '../config.js'
import { deterministicUuidFromSeed } from '../domain/todo-domain.js'
import { createEntitlementResolver } from '../entitlements/resolver.js'
import { createTodoMcpRoutes } from '../mcp/todo-mcp.js'
import { SharedStorageNotReadyError } from '../shared/types.js'
import { createD1Store } from '../storage/d1-store.js'
import { createNodeSqliteStore, initNodeSqliteSchema } from '../storage/node-sqlite-store.js'
import { createPostgresTodoStore } from '../storage/postgres-store.js'
import { createTodoEventHub } from '../todo/events.js'
import { ExportSnapshotConflictError } from '../todo/store.js'
import { validateMutationRequest } from '../todo/validation.js'
import { createD1TestDatabase } from './d1-shim.js'

const MCP_ACCEPT = 'application/json, text/event-stream'
const DEFAULT_SHARED_LIMITS: SharedListLimits = {
  maxOwnedLists: 10,
  maxJoinedLists: 20,
  maxMembersPerList: 10,
  maxTasksPerList: 50,
  maxActiveInvitesPerList: 5,
}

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
  return { store, pg }
}

function makeMockAuthVerifier(): AuthVerifier {
  return {
    async verifyAccessToken(token, requiredScope) {
      if (token === 'invalid')
        throw new AuthVerificationError(401, 'invalid_token', '令牌无效')
      if (token === 'noscope')
        throw new AuthVerificationError(403, 'insufficient_scope', '缺少 todos:read 权限')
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
  }
}

function createPublicMcpTestApp(options: {
  store: TodoStore
  sharedStore?: SharedListStore
  sharedLimits?: SharedListLimits
  entitlementResolver?: EntitlementResolver
  eventHub?: TodoEventHub
  onTodosChanged?: (uid: string, waitUntil?: (promise: Promise<unknown>) => void) => void
  now?: () => number
}) {
  const app = new Hono()
  app.route('/v1/todo/mcp', createTodoMcpRoutes({
    store: options.store,
    sharedStore: options.sharedStore,
    sharedLimits: options.sharedLimits ?? DEFAULT_SHARED_LIMITS,
    authVerifier: makeMockAuthVerifier(),
    allowedOrigins: ['https://todo.yunle.fun'],
    resourceMetadataUrl: 'https://todo-api.yunle.fun/.well-known/oauth-protected-resource',
    entitlementResolver: options.entitlementResolver,
    eventHub: options.eventHub,
    onTodosChanged: options.onTodosChanged,
    now: options.now,
  }))
  return app
}

async function callPublicMcp(
  app: Pick<Hono, 'request'>,
  uid: string,
  rpcBody: unknown,
  scopeMode: 'ro' | 'rw' = 'rw',
) {
  return app.request('/v1/todo/mcp', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${uid}.${scopeMode}`,
      'Content-Type': 'application/json',
      'Accept': MCP_ACCEPT,
    },
    body: JSON.stringify(rpcBody),
  })
}

async function callPublicMcpTool(
  app: Pick<Hono, 'request'>,
  uid: string,
  name: string,
  args: Record<string, unknown>,
  scopeMode: 'ro' | 'rw' = 'rw',
) {
  const res = await callPublicMcp(app, uid, {
    jsonrpc: '2.0',
    id: randomUUID(),
    method: 'tools/call',
    params: { name, arguments: args },
  }, scopeMode)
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

function makeTestApp(mode: 'external' | 'self-hosted' = 'external') {
  const store = createSqliteTodoStore()
  const config = mode === 'external'
    ? resolveServerConfig({
        AUTH_MODE: 'external',
        EXTERNAL_AUTH_ISSUER: 'https://auth.yunle.fun/api/auth',
        TODO_RESOURCE: 'https://todo-api.yunle.fun',
        CORS_ORIGINS: 'https://todo.yunle.fun',
        EXTERNAL_REQUIRE_STATUS_CHECK: 'false',
        ALLOWED_SUBJECTS: 'uid-alice',
        REQUIRE_SUBJECT_ALLOWLIST: 'true',
        TODO_BOT_DELEGATION_SECRET: 'bot-todo-delegation-secret-at-least-32-chars!!',
        TODO_ENFORCE_MEMBERSHIP: 'false',
      })
    : resolveServerConfig({
        AUTH_MODE: 'self-hosted',
        PUBLIC_ORIGIN: 'https://todo.home.example',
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
        if (token === 'noscope')
          throw new AuthVerificationError(403, 'insufficient_scope', '缺少 todos:read 权限')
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
  it('challenges invalid tokens before parsing and enforces the 128 KiB request boundary', async () => {
    const { app } = makeTestApp('external')
    const post = (body: string, token = 'uid-alice.ro', encoding = 'identity') => app.request('/v1/todo/mcp', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Content-Encoding': encoding,
        'Accept': MCP_ACCEPT,
      },
      body,
    })
    const invalid = await post('{', 'invalid')
    expect(invalid.status).toBe(401)
    expect(invalid.headers.get('WWW-Authenticate')).toContain('error="invalid_token"')
    expect(invalid.headers.get('WWW-Authenticate')).toContain('resource_metadata=')

    const ping = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }).padEnd(128 * 1024)
    expect((await post(ping)).status).toBe(200)
    const oversized = await post(`${ping} `)
    expect(oversized.status).toBe(413)
    expect(await oversized.json()).toMatchObject({ error: 'payload_too_large' })
    const unsupported = await post('{}', 'uid-alice.ro', 'unsupported')
    expect(unsupported.status).toBe(400)
    expect(await unsupported.json()).toMatchObject({ error: 'invalid_encoding' })
  })

  it('enforces Origin, Content-Type, Accept, Bearer auth, WWW-Authenticate challenges, discovery metadata, and scope gating', async () => {
    const { app, store } = makeTestApp('external')

    // OAuth discovery endpoints for external mode
    const prRes = await app.request('/.well-known/oauth-protected-resource')
    expect(prRes.status).toBe(200)
    expect(await prRes.json()).toMatchObject({
      resource: 'https://todo-api.yunle.fun',
      authorization_servers: ['https://auth.yunle.fun/api/auth'],
    })
    const prMcpRes = await app.request('/.well-known/oauth-protected-resource/v1/todo/mcp')
    expect(prMcpRes.status).toBe(404)
    expect((await app.request('/.well-known/oauth-authorization-server')).status).toBe(404)
    expect((await app.request('/.well-known/oauth-authorization-server/api/auth')).status).toBe(404)

    // Origin enforcement: disallowed -> 403, allowed -> passes, missing -> passes
    const badOriginRes = await app.request('/v1/todo/mcp', {
      method: 'POST',
      headers: {
        'Origin': 'https://evil.example',
        'Content-Type': 'application/json',
        'Accept': MCP_ACCEPT,
        'Authorization': 'Bearer uid-alice.ro',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    })
    expect(badOriginRes.status).toBe(403)
    expect(await badOriginRes.json()).toMatchObject({ error: 'forbidden_origin' })

    const okOriginRes = await app.request('/v1/todo/mcp', {
      method: 'POST',
      headers: {
        'Origin': 'https://todo.yunle.fun',
        'Content-Type': 'application/json',
        'Accept': MCP_ACCEPT,
        'Authorization': 'Bearer uid-alice.ro',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    })
    expect(okOriginRes.status).toBe(200)
    expect(okOriginRes.headers.get('Access-Control-Expose-Headers')).toContain('WWW-Authenticate')

    // Content-Type -> 415, Accept -> 406
    expect((await app.request('/v1/todo/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain',
        'Accept': MCP_ACCEPT,
      },
      body: '{}',
    })).status).toBe(415)
    expect((await app.request('/v1/todo/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'text/html',
      },
      body: '{}',
    })).status).toBe(406)

    // Missing / invalid token -> 401 with WWW-Authenticate; insufficient_scope -> 403 with WWW-Authenticate
    const missingRes = await app.request('/v1/todo/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': MCP_ACCEPT,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    })
    expect(missingRes.status).toBe(401)
    expect(missingRes.headers.get('WWW-Authenticate')).toContain('resource_metadata=')

    const noScopeRes = await app.request('/v1/todo/mcp', {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer noscope',
        'Content-Type': 'application/json',
        'Accept': MCP_ACCEPT,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    })
    expect(noScopeRes.status).toBe(403)
    expect(noScopeRes.headers.get('WWW-Authenticate')).toContain('insufficient_scope')

    // GET & DELETE -> 405 with Allow: POST
    for (const method of ['GET', 'DELETE'] as const) {
      const res = await app.request('/v1/todo/mcp', { method })
      expect(res.status).toBe(405)
      expect(res.headers.get('Allow')).toBe('POST')
    }

    const roHeaders = {
      'Authorization': 'Bearer uid-alice.ro',
      'Content-Type': 'application/json',
      'Accept': MCP_ACCEPT,
    }

    // Strict initialize / ping / tools/list param validation
    expect(await (await app.request('/v1/todo/mcp', {
      method: 'POST',
      headers: roHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 100, method: 'initialize' }),
    })).json()).toMatchObject({
      error: { code: -32602 },
    })
    expect(await (await app.request('/v1/todo/mcp', {
      method: 'POST',
      headers: roHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 101,
        method: 'ping',
        params: 123,
      }),
    })).json()).toMatchObject({
      error: { code: -32602 },
    })
    expect(await (await app.request('/v1/todo/mcp', {
      method: 'POST',
      headers: roHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 102,
        method: 'tools/list',
        params: { cursor: true },
      }),
    })).json()).toMatchObject({
      error: { code: -32602 },
    })

    const initRes = await app.request('/v1/todo/mcp', {
      method: 'POST',
      headers: roHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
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

    // Single notification, single response, and pure-response batch all return HTTP 202 empty body
    expect((await app.request('/v1/todo/mcp', {
      method: 'POST',
      headers: roHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    })).status).toBe(202)
    expect((await app.request('/v1/todo/mcp', {
      method: 'POST',
      headers: roHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 'srv-1', result: {} }),
    })).status).toBe(202)
    expect((await app.request('/v1/todo/mcp', {
      method: 'POST',
      headers: roHeaders,
      body: JSON.stringify([
        {
          jsonrpc: '2.0',
          id: 'srv-2',
          result: { ok: true },
        },
        { jsonrpc: '2.0', method: 'notifications/cancelled' },
      ]),
    })).status).toBe(202)

    // Duplicate IDs inside batch -> 400 -32600
    const dupBatchRes = await app.request('/v1/todo/mcp', {
      method: 'POST',
      headers: roHeaders,
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 7, method: 'ping' },
        { jsonrpc: '2.0', id: 7, method: 'ping' },
      ]),
    })
    expect(dupBatchRes.status).toBe(400)
    expect(await dupBatchRes.json()).toMatchObject({
      error: { code: -32600 },
    })

    // Read-only tools/list hides write tool; todo_list_lists rejects extra args and mirrors JSON into content[0].text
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

    const extraArgRes = await app.request('/v1/todo/mcp', {
      method: 'POST',
      headers: roHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 21,
        method: 'tools/call',
        params: {
          name: 'todo_list_lists',
          arguments: { unexpected: true },
        },
      }),
    })
    const extraArgJson = await extraArgRes.json() as {
      result: {
        isError: boolean
        content: Array<{ text: string }>
        structuredContent: Record<string, unknown>
      }
    }
    expect(extraArgJson.result.isError).toBe(true)
    expect(JSON.parse(extraArgJson.result.content[0].text)).toEqual(extraArgJson.result.structuredContent)
    expect(extraArgJson.result.structuredContent).toMatchObject({ error: 'invalid_request', statusCode: 400 })

    for (const name of ['todo_update_task', 'todo_complete_task']) {
      const denied = await callPublicMcp(app, 'uid-alice', {
        jsonrpc: '2.0',
        id: randomUUID(),
        method: 'tools/call',
        params: { name, arguments: {} },
      }, 'ro')
      expect(await denied.json()).toMatchObject({
        error: { code: -32602 },
      })
    }

    // Write tool denied on read-only token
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
    expect(await deniedWriteRes.json()).toMatchObject({
      error: { code: -32602 },
    })

    // Read/write token: batch calls create personal + shared tasks and content[0].text matches structuredContent
    const rwHeaders = {
      'Authorization': 'Bearer uid-alice.rw',
      'Content-Type': 'application/json',
      'Accept': MCP_ACCEPT,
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
    const batchBody = await batchRes.json() as Array<{
      id: string
      result: {
        isError: boolean
        content: Array<{ text: string }>
        structuredContent: Record<string, unknown>
      }
    }>
    expect(batchBody).toHaveLength(2)
    expect(batchBody[0].id).toBe('p1')
    expect(batchBody[0].result.isError).toBe(false)
    expect(batchBody[0].result.structuredContent).toMatchObject({
      scope: 'personal',
      taskId: personalTaskId,
      replayed: false,
    })
    expect(JSON.parse(batchBody[0].result.content[0].text)).toEqual(batchBody[0].result.structuredContent)

    expect(batchBody[1].id).toBe('s1')
    expect(batchBody[1].result.isError).toBe(false)
    expect(batchBody[1].result.structuredContent).toMatchObject({
      scope: 'shared',
      listId: sharedListId,
      taskId: sharedTaskId,
      version: 1,
      membershipInstanceId: membershipId,
    })
    expect(JSON.parse(batchBody[1].result.content[0].text)).toEqual(batchBody[1].result.structuredContent)

    // Verify both created tasks can be read back via todo_get_task
    const readBackRes = await app.request('/v1/todo/mcp', {
      method: 'POST',
      headers: rwHeaders,
      body: JSON.stringify([
        {
          jsonrpc: '2.0',
          id: 'get-p',
          method: 'tools/call',
          params: {
            name: 'todo_get_task',
            arguments: { scope: 'personal', taskId: personalTaskId },
          },
        },
        {
          jsonrpc: '2.0',
          id: 'get-s',
          method: 'tools/call',
          params: {
            name: 'todo_get_task',
            arguments: { scope: 'shared', listId: sharedListId, taskId: sharedTaskId },
          },
        },
      ]),
    })
    expect(readBackRes.status).toBe(200)
    const readBackBody = await readBackRes.json() as Array<{
      id: string
      result: { isError: boolean, structuredContent: Record<string, unknown> }
    }>
    expect(readBackBody).toHaveLength(2)
    expect(readBackBody[0].result.isError).toBe(false)
    expect(readBackBody[0].result.structuredContent).toMatchObject({
      task: {
        scope: 'personal',
        taskId: personalTaskId,
        title: 'MCP 个人收件箱任务',
      },
    })
    expect(readBackBody[1].result.isError).toBe(false)
    expect(readBackBody[1].result.structuredContent).toMatchObject({
      task: {
        scope: 'shared',
        taskId: sharedTaskId,
        title: 'MCP 共享任务',
      },
    })

    // Accept specificity negotiation: explicit application/json;q=0 overrides */*;q=1
    const excludedAcceptRes = await app.request('/v1/todo/mcp', {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer uid-alice.ro',
        'Content-Type': 'application/json',
        'Accept': 'application/json;q=0, */*;q=1',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
    })
    expect(excludedAcceptRes.status).toBe(406)

    // tools/list advertises shared-task tag constraints inside conditional schema
    const toolsRes = await app.request('/v1/todo/mcp', {
      method: 'POST',
      headers: rwHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'tl',
        method: 'tools/list',
        params: {},
      }),
    })
    expect(toolsRes.status).toBe(200)
    const toolsBody = await toolsRes.json() as {
      result: {
        tools: Array<{
          name: string
          inputSchema: {
            properties: { tags?: { maxItems?: number, items?: { maxLength?: number } } }
            allOf?: Array<{ then?: { properties?: { tags?: { maxItems?: number, items?: { maxLength?: number } } } } }>
          }
        }>
      }
    }
    const createTool = toolsBody.result.tools.find(t => t.name === 'todo_create_task')
    expect(createTool?.inputSchema.properties.tags).toMatchObject({
      maxItems: 20,
      items: { maxLength: 64 },
    })
    expect(createTool?.inputSchema.allOf?.[0]?.then?.properties?.tags).toMatchObject({
      maxItems: 10,
      items: { maxLength: 32 },
    })
  })

  it('publishes self-hosted OAuth discovery endpoints and keeps /internal/bot/todos/mcp unmounted', async () => {
    const { app } = makeTestApp('self-hosted')
    const prRes = await app.request('/.well-known/oauth-protected-resource')
    expect(prRes.status).toBe(200)
    expect(await prRes.json()).toMatchObject({
      authorization_servers: ['https://todo.home.example/api/auth'],
    })

    expect((await app.request('/.well-known/oauth-authorization-server')).status).toBe(404)
    const asRes = await app.request('/.well-known/oauth-authorization-server/api/auth')
    expect(asRes.status).toBe(200)
    expect(await asRes.json()).toMatchObject({
      issuer: 'https://todo.home.example/api/auth',
      authorization_endpoint: 'https://todo.home.example/api/auth/oauth2/authorize',
      token_endpoint: 'https://todo.home.example/api/auth/oauth2/token',
      userinfo_endpoint: 'https://todo.home.example/api/auth/oauth2/userinfo',
    })

    const mcpRes = await app.request('/v1/todo/mcp', {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer uid-alice.ro',
        'Content-Type': 'application/json',
        'Accept': MCP_ACCEPT,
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

  it.each(['', '/v1/todo/mcp'])('matches resource_metadata to TODO_RESOURCE path %s', async (suffix) => {
    const store = createSqliteTodoStore()
    const config = resolveServerConfig({
      AUTH_MODE: 'external',
      EXTERNAL_AUTH_ISSUER: 'https://auth.yunle.fun/api/auth',
      TODO_RESOURCE: `https://todo-api.yunle.fun${suffix}`,
      EXTERNAL_REQUIRE_STATUS_CHECK: 'false',
      ALLOWED_SUBJECTS: 'uid-alice',
      REQUIRE_SUBJECT_ALLOWLIST: 'true',
      TODO_ENFORCE_MEMBERSHIP: 'false',
    })
    const app = createServerApp({
      config,
      store,
      authVerifier: {
        async verifyAccessToken() {
          throw new AuthVerificationError(401, 'invalid_token', '无效令牌')
        },
      },
    })
    const res = await app.request('/v1/todo/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': MCP_ACCEPT,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    })
    expect(res.status).toBe(401)
    expect(res.headers.get('WWW-Authenticate')).toContain(`resource_metadata="https://todo-api.yunle.fun/.well-known/oauth-protected-resource${suffix}"`)
    const meta = await app.request(`/.well-known/oauth-protected-resource${suffix}`)
    expect(await meta.json()).toMatchObject({ resource: config.todoResource })
    if (suffix)
      expect((await app.request('/.well-known/oauth-protected-resource')).status).toBe(404)
  })

  it('verifies bot-server JWT admission via real createExternalAuthVerifier under default vs explicit allowlists', async () => {
    const { publicKey, privateKey } = await generateKeyPair('EdDSA')
    const issuer = 'https://auth.yunle.fun/api/auth'
    const audience = 'https://todo-api.yunle.fun'
    const nowSec = Math.floor(Date.now() / 1000)

    const token = await new SignJWT({
      azp: 'bot-server',
      client_id: 'bot-server',
      scope: 'openid todos:read todos:write',
    })
      .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid: 'k1' })
      .setIssuer(issuer)
      .setAudience(audience)
      .setSubject('uid-alice')
      .setIssuedAt(nowSec)
      .setExpirationTime(nowSec + 180)
      .sign(privateKey)

    const jwks = async () => publicKey

    const defaultCfg = resolveServerConfig({
      AUTH_MODE: 'external',
      EXTERNAL_AUTH_ISSUER: issuer,
      TODO_RESOURCE: audience,
      EXTERNAL_REQUIRE_STATUS_CHECK: 'false',
      ALLOWED_SUBJECTS: 'uid-alice',
      REQUIRE_SUBJECT_ALLOWLIST: 'true',
    })
    const defaultVerifier = createExternalAuthVerifier({
      issuer,
      jwksUrl: `${issuer}/jwks`,
      todoResource: audience,
      algorithms: ['EdDSA'],
      expectedTyp: 'at+jwt',
      maxTokenAgeSeconds: 300,
      allowedClientIds: defaultCfg.externalAllowedClientIds,
      requireAzpMatch: true,
      allowUserinfoAud: true,
      allowedSubjects: defaultCfg.allowedSubjects,
      requireSubjectAllowlist: true,
      requireAccountStatusCheck: false,
      jwks,
    })
    const principal = await defaultVerifier.verifyAccessToken(token, 'todos:read')
    expect(principal).toMatchObject({ uid: 'uid-alice', clientId: 'bot-server' })

    const lockedCfg = resolveServerConfig({
      AUTH_MODE: 'external',
      EXTERNAL_AUTH_ISSUER: issuer,
      TODO_RESOURCE: audience,
      EXTERNAL_REQUIRE_STATUS_CHECK: 'false',
      EXTERNAL_ALLOWED_CLIENT_IDS: 'todo-web,todo-cli',
      ALLOWED_SUBJECTS: 'uid-alice',
      REQUIRE_SUBJECT_ALLOWLIST: 'true',
    })
    const lockedVerifier = createExternalAuthVerifier({
      issuer,
      jwksUrl: `${issuer}/jwks`,
      todoResource: audience,
      algorithms: ['EdDSA'],
      expectedTyp: 'at+jwt',
      maxTokenAgeSeconds: 300,
      allowedClientIds: lockedCfg.externalAllowedClientIds,
      requireAzpMatch: true,
      allowUserinfoAud: true,
      allowedSubjects: lockedCfg.allowedSubjects,
      requireSubjectAllowlist: true,
      requireAccountStatusCheck: false,
      jwks,
    })
    await expect(lockedVerifier.verifyAccessToken(token, 'todos:read')).rejects.toMatchObject({ status: 401 })
  })

  it.each(['sqlite', 'd1', 'postgres'])('applies MCP edits once across midnight and enforces versions on %s', async (driver) => {
    const pgStore = driver === 'postgres'
      ? await createPgliteTodoAndSharedStore()
      : null
    try {
      await pgStore?.pg.exec('SET ROLE todo_sync_api;')
      const store = pgStore?.store ?? (driver === 'd1'
        ? createD1TodoStore()
        : createSqliteTodoStore())
      const uid = 'uid-alice'
      const taskId = randomUUID()
      const listId = randomUUID()
      const membershipInstanceId = randomUUID()
      let clock = Date.parse('2026-12-29T23:59:59Z')
      const nowIso = new Date(clock).toISOString()
      await store.createSharedList({
        id: listId,
        ownerUid: uid,
        ownerDisplayName: 'Alice',
        title: '协作',
        membershipInstanceId,
        nowIso,
        limits: DEFAULT_SHARED_LIMITS,
      })
      const tokenHash = createHash('sha256').update(randomUUID()).digest('hex')
      const bob = 'uid-bob'
      const bobMembership = randomUUID()
      await store.createSharedInvite({
        listId,
        actorUid: uid,
        inviteId: randomUUID(),
        tokenHash,
        expiresAt: new Date(Math.max(clock, Date.now()) + 3600000).toISOString(),
        maxUses: 5,
        nowIso,
        limits: DEFAULT_SHARED_LIMITS,
      })
      expect((await store.joinSharedInvite({
        uid: bob,
        tokenHash,
        displayName: 'Bob',
        membershipInstanceId: bobMembership,
        nowIso,
        limits: DEFAULT_SHARED_LIMITS,
      })).status).toBe('joined')
      let pushes = 0
      const app = createPublicMcpTestApp({
        store,
        sharedStore: store,
        sharedLimits: DEFAULT_SHARED_LIMITS,
        now: () => clock,
        onTodosChanged: () => { pushes++ },
      })
      const call = (name: string, args: Record<string, unknown>, actor = uid) => callPublicMcpTool(app, actor, name, args)
      const personal = { scope: 'personal', taskId, listId: null }
      const shared = {
        scope: 'shared',
        taskId,
        listId,
        membershipInstanceId,
      }
      const stepId = randomUUID()
      for (const target of [personal, shared]) {
        const created = await call('todo_create_task', {
          ...target,
          mutationId: randomUUID(),
          title: target.scope,
          notes: '原文',
          tags: ['Keep', 'Old'],
          checklistItems: [
            { id: stepId, displayName: '原步骤' },
          ],
        })
        expect(created.structuredContent).toMatchObject({ version: 1 })
      }
      const patch = {
        ...shared,
        mutationId: randomUUID(),
        expectedVersion: 1,
        noteAppend: '补充',
        addTags: ['New'],
        removeTags: ['old'],
        updateSteps: [
          { id: stepId, isChecked: true },
        ],
        addSteps: [
          { displayName: '新步骤' },
        ],
      }
      for (const invalid of [
        { displayName: null },
        { isChecked: null },
      ]) {
        const rejected = await call('todo_update_task', {
          ...patch,
          mutationId: randomUUID(),
          updateSteps: [
            { id: stepId, ...invalid },
          ],
        })
        expect(rejected.structuredContent).toMatchObject({ error: 'invalid_value' })
      }
      const edited = await call('todo_update_task', patch)
      expect(edited.structuredContent).toMatchObject({
        version: 2,
        task: {
          title: 'shared',
          notes: '原文\n\n补充',
          tags: ['Keep', 'New'],
          checklistItems: [
            { id: stepId, displayName: '原步骤', isChecked: true },
            { displayName: '新步骤' },
          ],
        },
      })
      expect((await call('todo_update_task', {
        ...patch,
        membershipInstanceId: bobMembership,
        mutationId: randomUUID(),
      }, bob)).structuredContent).toMatchObject({ error: 'version_conflict' })
      expect((await call('todo_update_task', {
        ...patch,
        membershipInstanceId: randomUUID(),
      })).structuredContent).toMatchObject({ error: 'membership_changed' })
      expect((await call('todo_update_task', { ...patch, noteAppend: '另一个请求' })).structuredContent).toMatchObject({ error: 'mutation_reused' })
      expect((await call('todo_update_task', {
        ...patch,
        expectedVersion: 2,
        mutationId: randomUUID(),
        updateSteps: [
          {
            id: randomUUID(),
            isChecked: false,
          },
        ],
      })).structuredContent).toMatchObject({ error: 'step_conflict' })
      const sharedDone = {
        ...shared,
        expectedVersion: 2,
        mutationId: randomUUID(),
      }
      expect((await call('todo_complete_task', sharedDone)).structuredContent).toMatchObject({
        version: 3,
        task: { status: 'completed' },
      })
      const personalPatch = {
        ...personal,
        expectedVersion: 1,
        mutationId: randomUUID(),
        noteAppend: '个人',
      }
      expect((await call('todo_update_task', personalPatch)).structuredContent).toMatchObject({
        version: 2,
        task: { title: 'personal', notes: '原文\n\n个人' },
      })
      const done = {
        ...personal,
        expectedVersion: 2,
        mutationId: randomUUID(),
      }
      const completed = await call('todo_complete_task', done)
      expect(completed.structuredContent).toMatchObject({
        version: 3,
        replayed: false,
        record: {
          value: {
            status: 'completed',
            completedDateTime: { dateTime: nowIso },
          },
        },
      })
      clock += 60000
      expect((await call('todo_complete_task', done)).structuredContent).toMatchObject({
        version: 3,
        replayed: true,
        record: {
          value: {
            completedDateTime: { dateTime: nowIso },
          },
        },
      })
      expect((await call('todo_update_task', personalPatch)).structuredContent).toMatchObject({ version: 2, replayed: true })
      expect((await call('todo_update_task', patch)).structuredContent).toEqual(edited.structuredContent)
      expect((await call('todo_complete_task', sharedDone)).structuredContent).toMatchObject({ version: 3 })
      expect(pushes).toBe(3)
      const remove = await store.applySharedTaskMutation({
        listId,
        actorUid: uid,
        membershipInstanceId,
        mutationId: randomUUID(),
        taskId,
        expectedVersion: 3,
        value: null,
        requestHash: tokenHash,
        nowIso,
        limits: DEFAULT_SHARED_LIMITS,
      })
      expect(remove.status).toBe('ok')
      expect((await call('todo_update_task', patch)).structuredContent).toEqual(edited.structuredContent)
      expect((await call('todo_complete_task', {
        ...sharedDone,
        mutationId: randomUUID(),
      })).structuredContent).toMatchObject({ error: 'task_not_found' })
      const moveList = randomUUID()
      const apply = async (id: string, kind: string, version: number, value: unknown) => store.applyMutation(uid, await validateMutationRequest({
        id,
        kind,
        version,
        value,
        mutationId: randomUUID(),
      }, { dialect: store.dialect, isWebClient: false }))
      expect((await apply(moveList, 'list', 0, { title: '目标' })).status).toBe('ok')
      expect((await apply(taskId, 'task', 3, { title: '移动', listId: moveList, status: 'completed' })).status).toBe('ok')
      expect((await call('todo_complete_task', done)).structuredContent).toMatchObject({ replayed: true, version: 3, listId: null })
      expect((await apply(taskId, 'task', 4, null)).status).toBe('ok')
      expect((await call('todo_update_task', personalPatch)).structuredContent).toMatchObject({ replayed: true, version: 2 })
      expect((await call('todo_update_task', { ...personalPatch, noteAppend: '其他内容' })).structuredContent).toMatchObject({ error: 'mutation_reused' })
      expect(pushes).toBe(3)
      const recurring = randomUUID()
      await store.applyMutation(uid, await validateMutationRequest({
        id: recurring,
        kind: 'task',
        version: 0,
        mutationId: randomUUID(),
        value: {
          title: '重复',
          status: 'notStarted',
          recurrence: {
            pattern: { type: 'daily' },
          },
        },
      }, { dialect: store.dialect, isWebClient: false }))
      expect((await call('todo_complete_task', {
        ...personal,
        taskId: recurring,
        mutationId: randomUUID(),
        expectedVersion: 1,
      })).structuredContent).toMatchObject({ error: 'recurrence_not_supported' })
    }
    finally {
      await pgStore?.pg.close()
    }
  }, 30000)

  it('supports lists, scoped search, task disambiguation, and strict personal/shared create on SQLite', async () => {
    const store = createSqliteTodoStore()
    const fixedNowMs = Date.parse('2026-12-29T08:00:00Z')
    const nowIso = new Date(fixedNowMs).toISOString()
    const limits: SharedListLimits = {
      maxOwnedLists: 10,
      maxJoinedLists: 20,
      maxMembersPerList: 10,
      maxTasksPerList: 2,
      maxActiveInvitesPerList: 5,
    }
    const eventHub = createTodoEventHub()
    const receivedEvents: Array<{ uid: string, type: string }> = []
    const unsubAlice = eventHub.subscribe('uid-alice', event => receivedEvents.push({ uid: 'uid-alice', type: event.type }))
    const unsubBob = eventHub.subscribe('uid-bob', event => receivedEvents.push({ uid: 'uid-bob', type: event.type }))

    const app = createPublicMcpTestApp({
      store,
      sharedStore: store,
      sharedLimits: limits,
      eventHub,
      now: () => fixedNowMs,
      entitlementResolver: createEntitlementResolver({
        enforceMembership: true,
        freeMaxTasks: 5,
        resolveMembershipStatus: async () => 'inactive',
        now: () => fixedNowMs,
      }),
    })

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

    const initRes = await callPublicMcp(app, 'uid-alice', {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'yunbot-test', version: '1.0.0' },
      },
    })
    expect(initRes.status).toBe(200)
    expect(await initRes.json()).toMatchObject({
      result: {
        protocolVersion: '2025-03-26',
        serverInfo: { name: 'yunlefun-todo' },
      },
    })
    const pingRes = await callPublicMcp(app, 'uid-alice', {
      jsonrpc: '2.0',
      id: 2,
      method: 'ping',
    })
    expect(pingRes.status).toBe(200)
    expect(await pingRes.json()).toMatchObject({ result: {} })

    const toolsListRes = await callPublicMcp(app, 'uid-alice', {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/list',
    })
    expect(toolsListRes.status).toBe(200)
    const toolsPayload = await toolsListRes.json() as { result: { tools: Array<{ name: string }> } }
    expect(toolsPayload.result.tools.map(t => t.name)).toEqual([
      'todo_list_lists',
      'todo_search_tasks',
      'todo_get_task',
      'todo_create_task',
      'todo_update_task',
      'todo_complete_task',
    ])

    // 1. todo_list_lists returns inbox, personal lists with group, and shared lists with membershipInstanceId
    const listsCall = await callPublicMcpTool(app, 'uid-alice', 'todo_list_lists', {})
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
    const missingKeyCall = await callPublicMcpTool(app, 'uid-alice', 'todo_create_task', {
      scope: 'personal',
      taskId: randomUUID(),
      mutationId: randomUUID(),
      title: '缺少 listId',
    })
    expect(missingKeyCall.isError).toBe(true)
    expect(missingKeyCall.structuredContent).toMatchObject({ statusCode: 400, error: 'invalid_list_id' })

    const missingListCall = await callPublicMcpTool(app, 'uid-alice', 'todo_create_task', {
      scope: 'personal',
      taskId: randomUUID(),
      mutationId: randomUUID(),
      listId: randomUUID(),
      title: '不存在清单',
    })
    expect(missingListCall.isError).toBe(true)
    expect(missingListCall.structuredContent).toMatchObject({ statusCode: 409, error: 'list_not_found' })

    const rejectedSharedFieldCall = await callPublicMcpTool(app, 'uid-alice', 'todo_create_task', {
      scope: 'personal',
      taskId: randomUUID(),
      mutationId: randomUUID(),
      listId: null,
      membershipInstanceId: aliceMembership,
      title: '混入共享字段',
    })
    expect(rejectedSharedFieldCall.isError).toBe(true)
    expect(rejectedSharedFieldCall.structuredContent).toMatchObject({ statusCode: 400, error: 'invalid_value' })

    const checkListsAfterErrors = (await callPublicMcpTool(app, 'uid-alice', 'todo_list_lists', {})).structuredContent as {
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
    const pCreate1 = await callPublicMcpTool(app, 'uid-alice', 'todo_create_task', personalPayload)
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
    const pCreate2 = await callPublicMcpTool(app, 'uid-alice', 'todo_create_task', personalPayload)
    expect(pCreate2.isError).toBe(false)
    const pCreated2 = pCreate2.structuredContent as typeof pCreated1
    expect(pCreated2.task.checklistItems).toEqual(pCreated1.task.checklistItems)

    // Mutated payload with same mutationId -> mutation_reused
    const pReuse = await callPublicMcpTool(app, 'uid-alice', 'todo_create_task', {
      ...personalPayload,
      notes: '被篡改的备注',
    })
    expect(pReuse.isError).toBe(true)
    expect(pReuse.structuredContent).toMatchObject({ statusCode: 409, error: 'mutation_reused' })

    // Explicit inbox task (listId: null)
    const inboxTaskCall = await callPublicMcpTool(app, 'uid-alice', 'todo_create_task', {
      scope: 'personal',
      taskId: randomUUID(),
      mutationId: randomUUID(),
      listId: null,
      title: '收件箱速记',
      tags: ['inbox'],
    })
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
    const sPersonalFieldCall = await callPublicMcpTool(app, 'uid-alice', 'todo_create_task', {
      ...sharedPayload,
      myDayDate: '2026-12-29',
    })
    expect(sPersonalFieldCall.isError).toBe(true)
    expect(sPersonalFieldCall.structuredContent).toMatchObject({ statusCode: 400, error: 'invalid_value' })

    const sReminderFieldCall = await callPublicMcpTool(app, 'uid-alice', 'todo_create_task', {
      ...sharedPayload,
      reminderAt: '2026-12-30T09:00:00Z',
    })
    expect(sReminderFieldCall.isError).toBe(true)
    expect(sReminderFieldCall.structuredContent).toMatchObject({ statusCode: 400, error: 'invalid_value' })

    const sNullListCall = await callPublicMcpTool(app, 'uid-alice', 'todo_create_task', {
      ...sharedPayload,
      listId: null,
    })
    expect(sNullListCall.isError).toBe(true)
    expect(sNullListCall.structuredContent).toMatchObject({ statusCode: 400, error: 'invalid_list_id' })

    const sOutsiderCall = await callPublicMcpTool(app, 'uid-outsider', 'todo_create_task', sharedPayload)
    expect(sOutsiderCall.isError).toBe(true)
    expect(sOutsiderCall.structuredContent).toMatchObject({ statusCode: 403, error: 'not_a_member' })

    const sBadAssigneeCall = await callPublicMcpTool(app, 'uid-alice', 'todo_create_task', {
      ...sharedPayload,
      mutationId: randomUUID(),
      assigneeUid: 'uid-outsider',
    })
    expect(sBadAssigneeCall.isError).toBe(true)
    expect(sBadAssigneeCall.structuredContent).toMatchObject({ statusCode: 409, error: 'invalid_assignee' })

    const sCreateCall = await callPublicMcpTool(app, 'uid-alice', 'todo_create_task', sharedPayload)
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
    const sharedReplay = await callPublicMcpTool(app, 'uid-alice', 'todo_create_task', sharedPayload)
    expect(sharedReplay.isError).toBe(false)
    expect(sharedReplay.structuredContent).toEqual(sCreated)
    expect(receivedEvents).toHaveLength(eventCount)
    const sReuseCall = await callPublicMcpTool(app, 'uid-alice', 'todo_create_task', {
      ...sharedPayload,
      title: '冲突标题',
    })
    expect(sReuseCall.isError).toBe(true)
    expect(sReuseCall.structuredContent).toMatchObject({ statusCode: 409, error: 'mutation_reused' })

    // Shared task limit reached (maxTasksPerList = 2)
    expect((await callPublicMcpTool(app, 'uid-alice', 'todo_create_task', {
      scope: 'shared',
      taskId: randomUUID(),
      mutationId: randomUUID(),
      listId: sharedListId,
      membershipInstanceId: aliceMembership,
      title: '第二条共享任务',
    })).isError).toBe(false)
    const sLimitCall = await callPublicMcpTool(app, 'uid-alice', 'todo_create_task', {
      scope: 'shared',
      taskId: randomUUID(),
      mutationId: randomUUID(),
      listId: sharedListId,
      membershipInstanceId: aliceMembership,
      title: '第三条超限共享任务',
    })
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
    const sStaleMemberCall = await callPublicMcpTool(app, 'uid-bob', 'todo_create_task', {
      scope: 'shared',
      taskId: randomUUID(),
      mutationId: randomUUID(),
      listId: sharedListId,
      membershipInstanceId: bobMembership,
      title: '旧成员实例写入',
    })
    expect(sStaleMemberCall.isError).toBe(true)
    expect(sStaleMemberCall.structuredContent).toMatchObject({ statusCode: 409, error: 'membership_changed' })

    // 5. todo_get_task disambiguates identical UUID across personal vs shared
    const pDetailCall = await callPublicMcpTool(app, 'uid-alice', 'todo_get_task', {
      scope: 'personal',
      taskId: sharedUuid,
      listId: personalListId,
    })
    expect(pDetailCall.isError).toBe(false)
    expect(pDetailCall.structuredContent).toMatchObject({
      task: { scope: 'personal', title: '个人同 UUID 任务', listId: personalListId },
    })

    const pMismatchCall = await callPublicMcpTool(app, 'uid-alice', 'todo_get_task', {
      scope: 'personal',
      taskId: sharedUuid,
      listId: null,
    })
    expect(pMismatchCall.isError).toBe(true)
    expect(pMismatchCall.structuredContent).toMatchObject({ statusCode: 404, error: 'task_not_found' })

    const sDetailCall = await callPublicMcpTool(app, 'uid-alice', 'todo_get_task', {
      scope: 'shared',
      taskId: sharedUuid,
      listId: sharedListId,
    })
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
    const tagSearchCall = await callPublicMcpTool(app, 'uid-alice', 'todo_search_tasks', {
      scope: 'shared',
      listId: sharedListId,
      tags: ['#SAIER', 'ai'],
    })
    expect(tagSearchCall.isError).toBe(false)
    expect(tagSearchCall.structuredContent).toMatchObject({
      totalCount: 1,
      returnedCount: 1,
      truncated: false,
      items: [
        expect.objectContaining({ title: '共享同 UUID 任务', stepProgress: '0/1', linkCount: 1 }),
      ],
    })

    const inboxSearchCall = await callPublicMcpTool(app, 'uid-alice', 'todo_search_tasks', {
      scope: 'personal',
      inbox: true,
    })
    expect(inboxSearchCall.isError).toBe(false)
    expect(inboxSearchCall.structuredContent).toMatchObject({
      totalCount: 1,
      items: [
        expect.objectContaining({ title: '收件箱速记', listId: null, listTitle: '收件箱' }),
      ],
    })

    const truncSearchCall = await callPublicMcpTool(app, 'uid-alice', 'todo_search_tasks', {
      scope: 'all',
      limit: 2,
    })
    expect(truncSearchCall.isError).toBe(false)
    expect(truncSearchCall.structuredContent).toMatchObject({
      totalCount: 4,
      returnedCount: 2,
      truncated: true,
    })

    const notesQueryCall = await callPublicMcpTool(app, 'uid-alice', 'todo_search_tasks', {
      scope: 'personal',
      query: '导出进度',
    })
    expect(notesQueryCall.isError).toBe(false)
    expect(notesQueryCall.structuredContent).toMatchObject({
      totalCount: 1,
      items: [
        expect.objectContaining({ title: '个人同 UUID 任务', stepProgress: '1/2' }),
      ],
    })

    expect((await callPublicMcpTool(app, 'uid-alice', 'todo_search_tasks', { scope: 'all', listId: sharedListId })).structuredContent).toMatchObject({ statusCode: 400 })
    expect((await callPublicMcpTool(app, 'uid-alice', 'todo_search_tasks', { scope: 'shared', listId: null })).structuredContent).toMatchObject({ statusCode: 400 })
    expect((await callPublicMcpTool(app, 'uid-outsider', 'todo_search_tasks', { scope: 'shared', listId: sharedListId })).structuredContent).toMatchObject({ statusCode: 403, error: 'not_a_member' })
    expect((await callPublicMcpTool(app, 'uid-alice', 'todo_search_tasks', {
      scope: 'personal',
      listId: randomUUID(),
    })).structuredContent).toMatchObject({ statusCode: 404, error: 'list_not_found' })

    // 7. Personal maxTasks limit (402)
    for (let i = 0; i < 3; i += 1) {
      expect((await callPublicMcpTool(app, 'uid-alice', 'todo_create_task', {
        scope: 'personal',
        taskId: randomUUID(),
        mutationId: randomUUID(),
        listId: null,
        title: `配额任务 ${i}`,
      })).isError).toBe(false)
    }
    const overQuotaCall = await callPublicMcpTool(app, 'uid-alice', 'todo_create_task', {
      scope: 'personal',
      taskId: randomUUID(),
      mutationId: randomUUID(),
      listId: null,
      title: '超额个人任务',
    })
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
      const nowIso = new Date(fixedNowMs).toISOString()
      let personalPushes = 0
      const app = createPublicMcpTestApp({
        store,
        sharedStore: store,
        sharedLimits: DEFAULT_SHARED_LIMITS,
        onTodosChanged: () => {
          personalPushes += 1
        },
        now: () => fixedNowMs,
      })

      const badListCall = await callPublicMcpTool(app, 'uid-pg-alice', 'todo_create_task', {
        scope: 'personal',
        taskId: randomUUID(),
        mutationId: randomUUID(),
        listId: 'not-a-uuid',
        title: '非法 listId',
      })
      expect(badListCall.isError).toBe(true)
      expect(badListCall.structuredContent).toMatchObject({ statusCode: 400, error: 'invalid_list_id' })

      const missingListCall = await callPublicMcpTool(app, 'uid-pg-alice', 'todo_create_task', {
        scope: 'personal',
        taskId: randomUUID(),
        mutationId: randomUUID(),
        title: '缺少 listId',
      })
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
        limits: DEFAULT_SHARED_LIMITS,
      })

      // Older shared task (+08:00), then newer personal task (Z) -> personal MUST sort first!
      const createdCall = await callPublicMcpTool(app, 'uid-pg-alice', 'todo_create_task', {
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
      })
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
      const p1 = await callPublicMcpTool(app, 'uid-pg-alice', 'todo_create_task', personalPayload)
      const p2 = await callPublicMcpTool(app, 'uid-pg-alice', 'todo_create_task', personalPayload)
      expect(p1.isError).toBe(false)
      expect(p1.structuredContent).toMatchObject({ replayed: false })
      expect(p2.isError).toBe(false)
      expect(p2.structuredContent).toMatchObject({ replayed: true })
      expect(personalPushes).toBe(1)

      const searchCall = await callPublicMcpTool(app, 'uid-pg-alice', 'todo_search_tasks', {
        scope: 'all',
        tags: ['ylf-todo', 'ai'],
      })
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
      const app = createPublicMcpTestApp({
        store,
        sharedStore: store,
        sharedLimits: DEFAULT_SHARED_LIMITS,
        eventHub,
        onTodosChanged: () => {
          pushSchedules += 1
        },
        now: () => fixedNowMs,
      })

      // Wall-clock reminder preserves caller timezone; invalid calendar date rejected
      const badDate = await callPublicMcpTool(app, 'uid-alice', 'todo_create_task', {
        scope: 'personal',
        taskId: randomUUID(),
        mutationId: randomUUID(),
        listId: null,
        title: `非法日期-${label}`,
        reminderAt: '2027-02-30T12:30:00Z',
      })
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
      const r1 = await callPublicMcpTool(app, 'uid-alice', 'todo_create_task', payload)
      const r2 = await callPublicMcpTool(app, 'uid-alice', 'todo_create_task', payload)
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
      limits: DEFAULT_SHARED_LIMITS,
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
    const flakyApp = createPublicMcpTestApp({
      store: flakyStore,
      sharedStore: flakyStore,
      sharedLimits: DEFAULT_SHARED_LIMITS,
      eventHub,
      onTodosChanged: () => {
        flakyPushes += 1
      },
      now: () => fixedNowMs,
    })

    const pRes = await callPublicMcpTool(flakyApp, 'uid-alice', 'todo_create_task', {
      scope: 'personal',
      taskId: randomUUID(),
      mutationId: randomUUID(),
      listId,
      title: '个人提交成功但标题查询失败',
    })
    expect(pRes.isError).toBe(false)
    expect(flakyPushes).toBe(1)

    const sRes = await callPublicMcpTool(flakyApp, 'uid-alice', 'todo_create_task', {
      scope: 'shared',
      taskId: randomUUID(),
      mutationId: randomUUID(),
      listId: sharedListId,
      membershipInstanceId: membershipId,
      title: '共享提交成功但标题查询失败',
    })
    expect(sRes.isError).toBe(false)
    expect(seenTypes).toEqual(['todos_changed', 'shared_lists_changed'])
    unsubFlaky()
  })

  it('degrades gracefully when shared storage is not ready and maps ExportSnapshotConflictError vs unexpected errors', async () => {
    const fixedNowMs = Date.parse('2026-12-29T08:00:00Z')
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
    const app = createPublicMcpTestApp({
      store: rawStore,
      sharedStore: notReadySharedStore,
      sharedLimits: DEFAULT_SHARED_LIMITS,
      now: () => fixedNowMs,
    })

    const listsCall = await callPublicMcpTool(app, 'uid-alice', 'todo_list_lists', {})
    expect(listsCall.isError).toBe(false)
    expect(listsCall.structuredContent).toMatchObject({ sharedListsAvailable: false, sharedLists: [] })

    const personalSearch = await callPublicMcpTool(app, 'uid-alice', 'todo_search_tasks', { scope: 'personal' })
    expect(personalSearch.isError).toBe(false)
    expect(personalSearch.structuredContent).not.toHaveProperty('sharedListsAvailable')
    const allSearchCall = await callPublicMcpTool(app, 'uid-alice', 'todo_search_tasks', { scope: 'all' })
    expect(allSearchCall.isError).toBe(false)
    expect(allSearchCall.structuredContent).toMatchObject({ totalCount: 1, sharedListsAvailable: false })

    const sharedSearchCall = await callPublicMcpTool(app, 'uid-alice', 'todo_search_tasks', { scope: 'shared' })
    expect(sharedSearchCall.isError).toBe(true)
    expect(sharedSearchCall.structuredContent).toMatchObject({ statusCode: 503, error: 'shared_storage_not_ready' })

    const conflictStore = {
      ...rawStore,
      async exportLiveRecords(): Promise<never> {
        throw new ExportSnapshotConflictError()
      },
    }
    const conflictApp = createPublicMcpTestApp({
      store: conflictStore,
      now: () => fixedNowMs,
    })
    const conflictCall = await callPublicMcpTool(conflictApp, 'uid-alice', 'todo_list_lists', {})
    expect(conflictCall.isError).toBe(true)
    expect(conflictCall.structuredContent).toMatchObject({ statusCode: 503, error: 'export_conflict' })

    const boomStore = {
      ...rawStore,
      async exportLiveRecords(): Promise<never> {
        throw new Error('sensitive internal stack detail')
      },
    }
    const boomApp = createPublicMcpTestApp({
      store: boomStore,
      now: () => fixedNowMs,
    })
    const boomRes = await callPublicMcp(boomApp, 'uid-alice', {
      jsonrpc: '2.0',
      id: 99,
      method: 'tools/call',
      params: { name: 'todo_list_lists', arguments: {} },
    })
    expect(boomRes.status).toBe(200)
    const boomJson = await boomRes.json()
    expect(boomJson).toMatchObject({
      error: { code: -32603, message: 'Internal error' },
    })
    expect(JSON.stringify(boomJson)).not.toContain('sensitive internal stack detail')
  })

  it('preserves pre-change reminder mutation receipts and reports unavailable shared store accurately on personal search', async () => {
    const fixedNowMs = Date.parse('2026-12-29T08:00:00Z')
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

    const app = createPublicMcpTestApp({
      store,
      now: () => fixedNowMs,
    })

    const replayExplicit = await callPublicMcpTool(app, 'uid-alice', 'todo_create_task', {
      scope: 'personal',
      taskId: explicitTaskId,
      mutationId: explicitMutationId,
      listId: null,
      title: '旧版显式偏移提醒',
      reminderAt: '2026-12-30T09:00:00Z',
    })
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

    const replayWall = await callPublicMcpTool(app, 'uid-alice', 'todo_create_task', {
      scope: 'personal',
      taskId: wallTaskId,
      mutationId: wallMutationId,
      listId: null,
      title: '旧版无偏移提醒',
      timeZone: 'Asia/Shanghai',
      reminderAt: '2026-12-30T09:00:00',
    })
    expect(replayWall.isError).toBe(false)
    expect(replayWall.structuredContent).toMatchObject({
      replayed: true,
      taskId: wallTaskId,
    })

    // Mismatched payload with same mutationId MUST still fail with 409 mutation_reused
    const reused = await callPublicMcpTool(app, 'uid-alice', 'todo_create_task', {
      scope: 'personal',
      taskId: wallTaskId,
      mutationId: wallMutationId,
      listId: null,
      title: '被篡改的标题',
      timeZone: 'Asia/Shanghai',
      reminderAt: '2026-12-30T09:00:00',
    })
    expect(reused.isError).toBe(true)
    expect(reused.structuredContent).toMatchObject({
      statusCode: 409,
      error: 'mutation_reused',
    })

    // Personal-only search with no sharedStore reports sharedListsAvailable: false
    const personalSearch = await callPublicMcpTool(app, 'uid-alice', 'todo_search_tasks', {
      scope: 'personal',
    })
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
    for (const [seed, expected] of vectors)
      expect(await deterministicUuidFromSeed(seed)).toBe(expected)
  })
})
