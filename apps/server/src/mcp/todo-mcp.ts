import type { Context } from 'hono'
import type { AuthVerifier } from '../auth/types.js'
import type { TodoDomainServiceDeps } from '../domain/todo-domain.js'
import type { TodoEventHub } from '../todo/events.js'
import { Hono } from 'hono'
import { AuthVerificationError } from '../auth/types.js'
import { BotDomainError, createTodoDomainService } from '../domain/todo-domain.js'
import { BodyTooLargeError, InvalidBodyEncodingError, readTextWithLimit } from '../http-utils.js'
import { SharedStorageNotReadyError } from '../shared/types.js'
import { StoreBadRequestError, StoreUnavailableError } from '../todo/store.js'
import { isPlainObject, MutationValidationError } from '../todo/validation.js'

/** Supported MCP Streamable HTTP protocol version advertised by 云待办. */
export const TODO_MCP_PROTOCOL_VERSION = '2025-03-26'

/** Server identity advertised during MCP `initialize`. */
export const TODO_MCP_SERVER_INFO = {
  name: 'yunlefun-todo',
  version: '1.0.0',
} as const

export const MAX_TODO_MCP_BATCH_SIZE = 20
export const MAX_TODO_MCP_BODY_BYTES = 128 * 1024

export interface TodoMcpHttpResponse {
  status: 200 | 202 | 400
  body: Record<string, unknown> | Array<Record<string, unknown>> | null
}

export interface TodoMcpContext {
  uid: string
  clientId: string
  scopes: readonly string[]
  waitUntil?: (promise: Promise<unknown>) => void
}

export interface TodoMcpHandlerDeps extends TodoDomainServiceDeps {
  eventHub?: TodoEventHub
  onTodosChanged?: (uid: string, waitUntil?: (promise: Promise<unknown>) => void) => void
}

export interface CreateTodoMcpRoutesOptions extends TodoMcpHandlerDeps {
  authVerifier: AuthVerifier
}

interface TodoMcpToolDefinition {
  name: string
  description: string
  requiredScope: 'todos:read' | 'todos:write'
  annotations: {
    readOnlyHint: boolean
    destructiveHint: boolean
    idempotentHint?: boolean
  }
  inputSchema: Record<string, unknown>
  execute: (
    args: Record<string, unknown>,
    ctx: TodoMcpContext,
  ) => Promise<{
    summary: string
    structuredContent: Record<string, unknown>
  }>
}

function jsonRpcResult(id: string | number | null, result: Record<string, unknown>): Record<string, unknown> {
  return {
    jsonrpc: '2.0',
    id,
    result,
  }
}

function jsonRpcError(
  id: string | number | null,
  code: number,
  message: string,
): Record<string, unknown> {
  return {
    jsonrpc: '2.0',
    id,
    error: {
      code,
      message,
    },
  }
}

function tryGetWaitUntil(c: Context): ((promise: Promise<unknown>) => void) | undefined {
  try {
    const execCtx = c.executionCtx
    if (execCtx && typeof execCtx.waitUntil === 'function')
      return promise => execCtx.waitUntil(promise)
  }
  catch {
    // c.executionCtx throws outside Cloudflare Workers runtime
  }
  return undefined
}

function mapToolError(error: unknown): {
  statusCode: number
  code: string
  message: string
  extra?: Record<string, unknown>
} {
  if (error instanceof BotDomainError) {
    return {
      statusCode: error.status,
      code: error.code,
      message: error.message,
      extra: error.extra,
    }
  }
  if (error instanceof MutationValidationError) {
    return {
      statusCode: error.status,
      code: error.code,
      message: error.message,
    }
  }
  if (error instanceof SharedStorageNotReadyError) {
    return {
      statusCode: 503,
      code: 'shared_storage_not_ready',
      message: error.message,
    }
  }
  if (error instanceof StoreBadRequestError) {
    return {
      statusCode: 400,
      code: 'invalid_request',
      message: error.message,
    }
  }
  if (error instanceof StoreUnavailableError) {
    return {
      statusCode: 503,
      code: 'service_unavailable',
      message: error.message,
    }
  }
  return {
    statusCode: 500,
    code: 'internal_error',
    message: '工具执行失败',
  }
}

function buildTodoMcpTools(deps: TodoMcpHandlerDeps): TodoMcpToolDefinition[] {
  const domain = createTodoDomainService(deps)

  return [
    {
      name: 'todo_list_lists',
      description: '列出当前账号的收件箱统计、个人清单（含分组信息）与可访问的共享清单（含 membershipInstanceId 与 listRevision）。',
      requiredScope: 'todos:read',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
      },
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      async execute(_args, ctx) {
        const directory = await domain.listDirectory(ctx.uid)
        const sharedText = directory.sharedListsAvailable
          ? `，共享清单 ${directory.sharedLists.length} 个`
          : '（共享清单暂不可用）'
        return {
          summary: `收件箱未完成 ${directory.inbox.activeTaskCount} 条，个人清单 ${directory.personalLists.length} 个${sharedText}。`,
          structuredContent: directory as unknown as Record<string, unknown>,
        }
      },
    },
    {
      name: 'todo_search_tasks',
      description: '按作用域、清单、关键词、标签或状态检索云待办紧凑列表，用于查重与项目巡检。按 listId 查询时必须显式指定 scope 为 personal 或 shared。',
      requiredScope: 'todos:read',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
      },
      inputSchema: {
        type: 'object',
        properties: {
          scope: {
            type: 'string',
            enum: ['all', 'personal', 'shared'],
            description: '搜索范围（默认 all）。',
          },
          listId: {
            type: ['string', 'null'],
            description: '清单 UUID；personal 下传 null 表示收件箱。',
          },
          inbox: {
            type: 'boolean',
            description: '仅搜索个人收件箱。',
          },
          query: {
            type: 'string',
            description: '关键词（匹配标题、备注、标签、子步骤）。',
          },
          status: {
            type: 'array',
            items: {
              type: 'string',
              enum: [
                'notStarted',
                'inProgress',
                'completed',
                'waitingOnOthers',
                'deferred',
              ],
            },
            description: '筛选状态列表。',
          },
          includeCompleted: {
            type: 'boolean',
            description: '未指定 status 时是否包含已完成任务（默认 false）。',
          },
          tags: {
            type: 'array',
            items: { type: 'string' },
            description: '标签筛选（AND 语义，忽略前导 # 和大小写）。',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 100,
            description: '最多返回条数（默认 20，最大 100）。',
          },
        },
        additionalProperties: false,
      },
      async execute(args, ctx) {
        const result = await domain.searchTasks(ctx.uid, args)
        const summary = result.returnedCount === 0
          ? '未找到匹配的云待办。'
          : `共匹配 ${result.totalCount} 条（返回 ${result.returnedCount} 条${result.truncated ? '，已截断' : ''}）：${result.items.slice(0, 5).map(item => item.title).join('；')}。`
        return {
          summary,
          structuredContent: result as unknown as Record<string, unknown>,
        }
      },
    },
    {
      name: 'todo_get_task',
      description: '按 scope + taskId（共享任务必填 listId）读取单条云待办详情，含备注、子步骤稳定 ID、版本号及共享成员实例 ID。',
      requiredScope: 'todos:read',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
      },
      inputSchema: {
        type: 'object',
        required: ['scope', 'taskId'],
        properties: {
          scope: {
            type: 'string',
            enum: ['personal', 'shared'],
            description: '任务作用域。',
          },
          taskId: {
            type: 'string',
            description: '任务 UUID。',
          },
          listId: {
            type: ['string', 'null'],
            description: '共享任务必填；个人任务可选校验（null 表示收件箱）。',
          },
        },
        additionalProperties: false,
      },
      async execute(args, ctx) {
        const task = await domain.getTask(ctx.uid, args)
        return {
          summary: `「${task.title}」（${task.listTitle} · ${task.status}）`,
          structuredContent: { task },
        }
      },
    },
    {
      name: 'todo_create_task',
      description: '幂等创建一条个人或共享云待办。personal 必须显式传入 listId（收件箱传 null）；shared 必须传入 listId 与 membershipInstanceId 且不支持个人专属字段（myDayDate、reminderAt）。',
      requiredScope: 'todos:write',
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
      inputSchema: {
        type: 'object',
        required: [
          'scope',
          'taskId',
          'mutationId',
          'title',
        ],
        properties: {
          scope: {
            type: 'string',
            enum: ['personal', 'shared'],
            description: '写入作用域。',
          },
          taskId: {
            type: 'string',
            description: '幂等任务 UUID。',
          },
          mutationId: {
            type: 'string',
            description: '幂等变更 UUID。',
          },
          listId: {
            type: ['string', 'null'],
            description: '目标清单 UUID；personal 下传 null 表示收件箱，shared 必填 UUID。',
          },
          membershipInstanceId: {
            type: 'string',
            description: '仅 shared 必填：当前成员实例 UUID。',
          },
          title: {
            type: 'string',
            description: '任务标题（1–512 字符）。',
          },
          notes: {
            type: ['string', 'null'],
            description: '纯文本备注。',
          },
          dueDate: {
            type: ['string', 'null'],
            description: '截止日期（YYYY-MM-DD 或 ISO 字符串）。',
          },
          timeZone: {
            type: 'string',
            description: 'IANA 时区（默认 Asia/Shanghai）。',
          },
          importance: {
            type: 'string',
            enum: ['low', 'normal', 'high'],
            description: '重要性等级（默认 normal）。',
          },
          tags: {
            type: 'array',
            items: { type: 'string' },
            description: '任务标签数组（自动去除前导 #）。',
          },
          checklistItems: {
            type: 'array',
            items: {
              type: 'object',
              required: ['displayName'],
              properties: {
                id: { type: 'string' },
                displayName: { type: 'string' },
                isChecked: { type: 'boolean' },
              },
              additionalProperties: false,
            },
            description: '可选子步骤列表（缺省 id 时自动派生确定性 UUID）。',
          },
          linkedResources: {
            type: 'array',
            items: {
              type: 'object',
              required: ['webUrl'],
              properties: {
                id: { type: 'string' },
                webUrl: { type: 'string' },
                displayName: { type: 'string' },
              },
              additionalProperties: false,
            },
            description: '可选关联链接列表（仅 http/https）。',
          },
          myDayDate: {
            type: ['string', 'null'],
            description: '仅 personal：我的一天日期（YYYY-MM-DD）。',
          },
          reminderAt: {
            type: ['string', 'null'],
            description: '仅 personal：提醒时间（ISO 字符串）。',
          },
          assigneeUid: {
            type: ['string', 'null'],
            description: '仅 shared：负责人 UID（必须为活跃成员）。',
          },
        },
        additionalProperties: false,
      },
      async execute(args, ctx) {
        const result = await domain.createTaskV2(ctx.uid, ctx.clientId, args)
        if (result.scope === 'personal') {
          deps.eventHub?.publish(ctx.uid, 'mutation')
          try {
            deps.onTodosChanged?.(ctx.uid, ctx.waitUntil)
          }
          catch {
            // Never fail task creation because of integration push scheduling
          }
          return {
            summary: `已创建个人待办「${result.task.title}」（${result.task.listTitle}）。`,
            structuredContent: {
              scope: result.scope,
              listId: result.listId,
              taskId: result.taskId,
              version: result.version,
              record: result.record,
              task: result.task,
            },
          }
        }

        if (result.notifyUids.length > 0)
          deps.eventHub?.publishSharedChange(result.notifyUids)
        return {
          summary: `已创建共享待办「${result.task.title}」（${result.task.listTitle}）。`,
          structuredContent: {
            scope: result.scope,
            listId: result.listId,
            taskId: result.taskId,
            version: result.version,
            listRevision: result.listRevision,
            membershipInstanceId: result.membershipInstanceId,
            task: result.task,
          },
        }
      },
    },
  ]
}

async function handleSingleTodoMcpMessage(
  body: unknown,
  ctx: TodoMcpContext,
  toolsByName: ReadonlyMap<string, TodoMcpToolDefinition>,
  isBatch: boolean,
): Promise<TodoMcpHttpResponse> {
  if (!isPlainObject(body)) {
    return {
      status: 400,
      body: jsonRpcError(null, -32600, 'Invalid Request'),
    }
  }

  const hasId = Object.hasOwn(body, 'id')
  const validId = typeof body.id === 'string'
    || (typeof body.id === 'number' && Number.isInteger(body.id))
  if (hasId && !validId) {
    return {
      status: 400,
      body: jsonRpcError(null, -32600, 'Invalid Request: id must be a string or integer'),
    }
  }
  const id: string | number | null = validId
    ? body.id as string | number
    : null

  if (body.jsonrpc !== '2.0' || typeof body.method !== 'string' || !body.method.trim()) {
    return {
      status: 400,
      body: jsonRpcError(id, -32600, 'Invalid Request'),
    }
  }

  // Notifications carry no `id` field and expect HTTP 202 with an empty body.
  if (!hasId) {
    return {
      status: 202,
      body: null,
    }
  }

  const method = body.method
  if (method === 'initialize') {
    if (isBatch) {
      return {
        status: 400,
        body: jsonRpcError(id, -32600, 'Invalid Request: initialize must not be sent inside a batch'),
      }
    }
    if (body.params !== undefined) {
      if (!isPlainObject(body.params)) {
        return {
          status: 200,
          body: jsonRpcError(id, -32602, 'Invalid params: initialize params must be an object.'),
        }
      }
      if (body.params.protocolVersion !== undefined && typeof body.params.protocolVersion !== 'string') {
        return {
          status: 200,
          body: jsonRpcError(id, -32602, 'Invalid params: protocolVersion must be a string.'),
        }
      }
      if (body.params.clientInfo !== undefined) {
        const info = body.params.clientInfo
        if (
          !isPlainObject(info)
          || typeof info.name !== 'string'
          || typeof info.version !== 'string'
        ) {
          return {
            status: 200,
            body: jsonRpcError(id, -32602, 'Invalid params: clientInfo must include string name and version.'),
          }
        }
      }
    }
    return {
      status: 200,
      body: jsonRpcResult(id, {
        protocolVersion: TODO_MCP_PROTOCOL_VERSION,
        capabilities: {
          tools: {},
        },
        serverInfo: TODO_MCP_SERVER_INFO,
      }),
    }
  }

  if (method === 'ping') {
    return {
      status: 200,
      body: jsonRpcResult(id, {}),
    }
  }

  if (method === 'tools/list') {
    const tools = [
      ...toolsByName.values(),
    ]
      .filter(tool => ctx.scopes.includes(tool.requiredScope))
      .map(tool => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: tool.annotations,
      }))
    return {
      status: 200,
      body: jsonRpcResult(id, { tools }),
    }
  }

  if (method === 'tools/call') {
    if (body.params !== undefined && !isPlainObject(body.params)) {
      return {
        status: 200,
        body: jsonRpcError(id, -32602, 'Invalid params: tools/call params must be an object.'),
      }
    }
    const params = isPlainObject(body.params)
      ? body.params
      : {}
    const toolName = typeof params.name === 'string'
      ? params.name.trim()
      : ''
    if (!toolName) {
      return {
        status: 200,
        body: jsonRpcError(id, -32602, 'Missing tool name.'),
      }
    }
    const tool = toolsByName.get(toolName)
    if (!tool || !ctx.scopes.includes(tool.requiredScope)) {
      return {
        status: 200,
        body: jsonRpcError(id, -32602, `Unknown or unauthorized tool: ${toolName}`),
      }
    }
    if (params.arguments !== undefined && !isPlainObject(params.arguments)) {
      return {
        status: 200,
        body: jsonRpcError(id, -32602, 'Invalid params: tool arguments must be an object.'),
      }
    }
    const args = isPlainObject(params.arguments)
      ? params.arguments
      : {}

    try {
      const outcome = await tool.execute(args, ctx)
      return {
        status: 200,
        body: jsonRpcResult(id, {
          content: [
            {
              type: 'text',
              text: outcome.summary,
            },
          ],
          structuredContent: outcome.structuredContent,
          isError: false,
        }),
      }
    }
    catch (error) {
      const mapped = mapToolError(error)
      return {
        status: 200,
        body: jsonRpcResult(id, {
          content: [
            {
              type: 'text',
              text: mapped.message,
            },
          ],
          structuredContent: {
            error: mapped.code,
            statusCode: mapped.statusCode,
            message: mapped.message,
            ...mapped.extra,
          },
          isError: true,
        }),
      }
    }
  }

  return {
    status: 200,
    body: jsonRpcError(id, -32601, `Method not found: ${method}`),
  }
}

/**
 * Handle a stateless Streamable HTTP MCP JSON-RPC 2.0 request (single message or batch array).
 * Shared between `/v1/todo/mcp` (OAuth2 Bearer) and `/internal/bot/todos/mcp` (signed delegation).
 */
export async function handleTodoMcpJsonRpc(
  body: unknown,
  ctx: TodoMcpContext,
  deps: TodoMcpHandlerDeps,
): Promise<TodoMcpHttpResponse> {
  const tools = buildTodoMcpTools(deps)
  const toolsByName = new Map(tools.map(tool => [tool.name, tool]))

  if (Array.isArray(body)) {
    if (body.length === 0 || body.length > MAX_TODO_MCP_BATCH_SIZE) {
      return {
        status: 400,
        body: jsonRpcError(null, -32600, 'Invalid Request'),
      }
    }
    const responses: Array<Record<string, unknown>> = []
    for (const item of body) {
      const res = await handleSingleTodoMcpMessage(item, ctx, toolsByName, true)
      if (res.body && !Array.isArray(res.body))
        responses.push(res.body)
    }
    if (responses.length === 0)
      return { status: 202, body: null }
    return { status: 200, body: responses }
  }

  return handleSingleTodoMcpMessage(body, ctx, toolsByName, false)
}

/**
 * Create the public OAuth2-protected `/v1/todo/mcp` Streamable HTTP MCP route group.
 */
export function createTodoMcpRoutes(options: CreateTodoMcpRoutesOptions): Hono {
  const app = new Hono()

  app.post('/', async (c) => {
    const authHeader = c.req.header('Authorization') ?? ''
    const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim())
    const token = match?.[1]
    if (!token) {
      c.header('WWW-Authenticate', 'Bearer realm="yunle-todo"')
      c.header('Cache-Control', 'private, no-store')
      return c.json({
        statusCode: 401,
        error: 'missing_token',
        message: '缺少有效的 Bearer 访问令牌',
      }, 401)
    }

    let principal
    try {
      principal = await options.authVerifier.verifyAccessToken(token, 'todos:read')
    }
    catch (error) {
      if (error instanceof AuthVerificationError) {
        c.header('Cache-Control', 'private, no-store')
        if (error.status === 401)
          c.header('WWW-Authenticate', 'Bearer error="invalid_token"')
        return c.json({
          statusCode: error.status,
          error: error.code,
          message: error.message,
        }, error.status)
      }
      throw error
    }

    let rawBody: string
    try {
      rawBody = await readTextWithLimit(c.req.raw, MAX_TODO_MCP_BODY_BYTES)
    }
    catch (error) {
      if (error instanceof BodyTooLargeError) {
        return c.json({
          statusCode: 413,
          error: error.code,
          message: error.message,
        }, 413)
      }
      if (error instanceof InvalidBodyEncodingError) {
        return c.json({
          statusCode: 400,
          error: error.code,
          message: error.message,
        }, 400)
      }
      throw error
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(rawBody)
    }
    catch {
      c.header('Yunle-Todo-Subject', principal.uid)
      c.header('Cache-Control', 'private, no-store')
      return c.json(jsonRpcError(null, -32700, 'Parse error'), 400)
    }

    const res = await handleTodoMcpJsonRpc(parsed, {
      uid: principal.uid,
      clientId: principal.clientId,
      scopes: principal.scopes,
      waitUntil: tryGetWaitUntil(c),
    }, options)

    c.header('Yunle-Todo-Subject', principal.uid)
    c.header('Cache-Control', 'private, no-store')
    if (res.status === 202)
      return c.body(null, 202)
    return c.json(res.body, res.status)
  })

  const methodNotAllowed = (c: Context) => {
    c.header('Allow', 'POST')
    c.header('Cache-Control', 'private, no-store')
    return c.json({
      statusCode: 405,
      error: 'method_not_allowed',
      message: '云待办 MCP 为无状态 Streamable HTTP 端点，仅支持 POST JSON-RPC 请求',
    }, 405)
  }

  app.get('/', methodNotAllowed)
  app.delete('/', methodNotAllowed)

  return app
}
