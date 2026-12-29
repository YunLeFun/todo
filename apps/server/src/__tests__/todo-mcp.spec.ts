import { randomUUID } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { generateKeyPair, SignJWT } from 'jose'
import { describe, expect, it } from 'vitest'
import { createServerApp } from '../app.js'
import { createExternalAuthVerifier } from '../auth/external-verifier.js'
import { AuthVerificationError } from '../auth/types.js'
import { resolveServerConfig } from '../config.js'
import { createNodeSqliteStore, initNodeSqliteSchema } from '../storage/node-sqlite-store.js'

const MCP_ACCEPT = 'application/json, text/event-stream'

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
    expect(prMcpRes.status).toBe(200)
    const asRes = await app.request('/.well-known/oauth-authorization-server')
    expect(asRes.status).toBe(200)
    expect(await asRes.json()).toMatchObject({
      issuer: 'https://auth.yunle.fun/api/auth',
      code_challenge_methods_supported: ['S256'],
    })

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

    for (const path of [
      '/.well-known/oauth-authorization-server',
      '/.well-known/oauth-authorization-server/api/auth',
    ]) {
      const asRes = await app.request(path)
      expect(asRes.status).toBe(200)
      expect(await asRes.json()).toMatchObject({
        issuer: 'https://todo.home.example/api/auth',
        authorization_endpoint: 'https://todo.home.example/api/auth/oauth2/authorize',
        token_endpoint: 'https://todo.home.example/api/auth/oauth2/token',
        userinfo_endpoint: 'https://todo.home.example/api/auth/oauth2/userinfo',
      })
    }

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

  it('derives resource_metadata URL from TODO_RESOURCE when PUBLIC_ORIGIN is unset in external mode', async () => {
    const store = createSqliteTodoStore()
    const config = resolveServerConfig({
      AUTH_MODE: 'external',
      EXTERNAL_AUTH_ISSUER: 'https://auth.yunle.fun/api/auth',
      TODO_RESOURCE: 'https://todo-api.yunle.fun',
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
    expect(res.headers.get('WWW-Authenticate')).toContain('resource_metadata="https://todo-api.yunle.fun/.well-known/oauth-protected-resource"')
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
})
