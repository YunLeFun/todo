import type { Context } from 'hono'
import type { AuthVerifier } from '../auth/types.js'
import type { TodoDomainServiceDeps } from '../domain/todo-domain.js'
import type { TodoEventHub } from '../todo/events.js'
import { Hono } from 'hono'
import { AuthVerificationError } from '../auth/types.js'
import { BotDomainError, createTodoDomainService } from '../domain/todo-domain.js'
import { BodyTooLargeError, InvalidBodyEncodingError, readTextWithLimit, tryGetWaitUntil } from '../http-utils.js'
import { SharedStorageNotReadyError } from '../shared/types.js'
import { ExportSnapshotConflictError, StoreBadRequestError, StoreUnavailableError } from '../todo/store.js'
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
  allowedOrigins?: readonly string[]
  resourceMetadataUrl?: string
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
  ) => Promise<Record<string, unknown>>
}

class McpUnexpectedInternalError extends Error {
  constructor(message = 'Internal error') {
    super(message)
    this.name = 'McpUnexpectedInternalError'
  }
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

function formatToolResult(payload: Record<string, unknown>, isError: boolean): Record<string, unknown> {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(payload),
      },
    ],
    structuredContent: payload,
    isError,
  }
}

function mapToolError(error: unknown): {
  statusCode: number
  code: string
  message: string
  extra?: Record<string, unknown>
} | null {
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
  if (error instanceof ExportSnapshotConflictError) {
    return {
      statusCode: 503,
      code: 'export_conflict',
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
  return null
}

function isValidJsonRpcId(id: unknown): id is string | number {
  return typeof id === 'string' || (typeof id === 'number' && Number.isSafeInteger(id))
}

function isJsonRpcResponseEnvelope(msg: Record<string, unknown>): boolean {
  if (!Object.hasOwn(msg, 'id') || Object.hasOwn(msg, 'method'))
    return false
  if (msg.id !== null && !isValidJsonRpcId(msg.id))
    return false
  const hasResult = Object.hasOwn(msg, 'result')
  const hasError = Object.hasOwn(msg, 'error')
  if (hasResult === hasError)
    return false
  if (hasError) {
    if (!isPlainObject(msg.error))
      return false
    if (typeof msg.error.code !== 'number' || !Number.isSafeInteger(msg.error.code) || typeof msg.error.message !== 'string')
      return false
  }
  return true
}

function buildBearerChallenge(
  params: Record<string, string>,
): string {
  const parts = Object.entries(params).map(([k, v]) => `${k}="${v.replace(/"/g, '\\"')}"`)
  return `Bearer ${parts.join(', ')}`
}

function acceptsJson(acceptHeader: string | undefined): boolean {
  if (!acceptHeader || !acceptHeader.trim())
    return true
  let exactQ: number | undefined
  let typeWildcardQ: number | undefined
  let anyWildcardQ: number | undefined

  for (const rawRange of acceptHeader.split(',')) {
    const segments = rawRange.trim().split(';').map(s => s.trim().toLowerCase())
    const mediaType = segments[0]
    if (!mediaType)
      continue
    let quality = 1
    for (let i = 1; i < segments.length; i += 1) {
      const param = segments[i]
      if (param.startsWith('q=')) {
        const parsed = Number.parseFloat(param.slice(2))
        quality = Number.isFinite(parsed) && parsed >= 0 && parsed <= 1
          ? parsed
          : 0
      }
    }
    if (mediaType === 'application/json') {
      exactQ = exactQ === undefined
        ? quality
        : Math.max(exactQ, quality)
    }
    else if (mediaType === 'application/*') {
      typeWildcardQ = typeWildcardQ === undefined
        ? quality
        : Math.max(typeWildcardQ, quality)
    }
    else if (mediaType === '*/*') {
      anyWildcardQ = anyWildcardQ === undefined
        ? quality
        : Math.max(anyWildcardQ, quality)
    }
  }

  const effectiveQ = exactQ ?? typeWildcardQ ?? anyWildcardQ ?? 0
  return effectiveQ > 0
}

function buildTodoMcpTools(deps: TodoMcpHandlerDeps): TodoMcpToolDefinition[] {
  const domain = createTodoDomainService(deps)

  function publish(result: Awaited<ReturnType<typeof domain.changeTask>>, ctx: TodoMcpContext) {
    if (result.scope === 'personal') {
      if (!result.replayed) {
        deps.eventHub?.publish(ctx.uid, 'mutation')
        try {
          deps.onTodosChanged?.(ctx.uid, ctx.waitUntil)
        }
        catch {
          // Never fail task creation because of integration push scheduling
        }
      }
      return {
        scope: result.scope,
        listId: result.listId,
        taskId: result.taskId,
        version: result.version,
        replayed: result.replayed,
        record: result.record,
        task: result.task,
      }
    }

    if (result.notifyUids.length > 0)
      deps.eventHub?.publishSharedChange(result.notifyUids)
    return {
      scope: result.scope,
      listId: result.listId,
      taskId: result.taskId,
      version: result.version,
      listRevision: result.listRevision,
      membershipInstanceId: result.membershipInstanceId,
      task: result.task,
    }
  }

  function editTool(complete: boolean): TodoMcpToolDefinition {
    const uuid = { type: 'string', format: 'uuid' }
    const tags = {
      type: 'array',
      items: { type: 'string' },
      maxItems: 20,
    }
    const steps = (key: string) => ({
      type: 'array',
      items: {
        type: 'object',
        required: [key],
        additionalProperties: false,
        properties: {
          id: { type: 'string' },
          displayName: { type: 'string' },
          isChecked: { type: 'boolean' },
        },
      },
    })
    return {
      name: complete ? 'todo_complete_task' : 'todo_update_task',
      description: `${complete ? '完成非重复待办。' : '在原任务追加备注、增减标签或按稳定 ID 增改步骤。'}先读取版本，重试沿用原 mutationId 和参数；冲突时停止并重新确认。`,
      requiredScope: 'todos:write',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      inputSchema: {
        type: 'object',
        required: [
          'scope',
          'listId',
          'taskId',
          'mutationId',
          'expectedVersion',
        ],
        additionalProperties: false,
        properties: {
          scope: {
            type: 'string',
            enum: ['personal', 'shared'],
          },
          taskId: uuid,
          mutationId: uuid,
          membershipInstanceId: uuid,
          listId: {
            type: ['string', 'null'],
            format: 'uuid',
          },
          expectedVersion: { type: 'integer', minimum: 1, maximum: 2147483646 },
          ...(complete
            ? {}
            : {
                noteAppend: { type: 'string', minLength: 1 },
                addTags: tags,
                removeTags: tags,
                addSteps: steps('displayName'),
                updateSteps: steps('id'),
              }),
        },
        if: {
          properties: {
            scope: { const: 'shared' },
          },
        },
        then: {
          required: ['membershipInstanceId'],
          properties: { listId: uuid },
        },
        else: {
          not: {
            required: ['membershipInstanceId'],
          },
        },
      },
      async execute(args, ctx) {
        return publish(await domain.changeTask(ctx.uid, args, complete), ctx)
      },
    }
  }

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
      async execute(args, ctx) {
        if (Object.keys(args).length > 0)
          throw new MutationValidationError(400, 'invalid_request', 'todo_list_lists 不接受参数')
        const directory = await domain.listDirectory(ctx.uid)
        return {
          inbox: directory.inbox,
          personalLists: directory.personalLists,
          sharedLists: directory.sharedLists,
          sharedListsAvailable: directory.sharedListsAvailable,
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
            maxLength: 200,
            description: '关键词（匹配标题、备注、标签、子步骤）。',
          },
          status: {
            type: 'array',
            minItems: 1,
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
            minItems: 1,
            maxItems: 10,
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
        return {
          items: result.items,
          totalCount: result.totalCount,
          returnedCount: result.returnedCount,
          truncated: result.truncated,
          sharedListsAvailable: result.sharedListsAvailable,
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
            format: 'uuid',
            description: '任务 UUID。',
          },
          listId: {
            type: ['string', 'null'],
            description: '共享任务必填 UUID；个人任务可选校验（null 表示收件箱）。',
          },
        },
        allOf: [
          {
            if: {
              properties: {
                scope: { const: 'shared' },
              },
              required: ['scope'],
            },
            then: {
              required: ['listId'],
              properties: {
                listId: { type: 'string', format: 'uuid' },
              },
            },
          },
        ],
        additionalProperties: false,
      },
      async execute(args, ctx) {
        const task = await domain.getTask(ctx.uid, args)
        return { task }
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
          'listId',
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
            format: 'uuid',
            description: '幂等任务 UUID。',
          },
          mutationId: {
            type: 'string',
            format: 'uuid',
            description: '幂等变更 UUID。',
          },
          listId: {
            type: ['string', 'null'],
            description: '目标清单 UUID；personal 下传 null 表示收件箱，shared 必填 UUID。',
          },
          membershipInstanceId: {
            type: 'string',
            format: 'uuid',
            description: '仅 shared 必填：当前成员实例 UUID。',
          },
          title: {
            type: 'string',
            minLength: 1,
            maxLength: 512,
            description: '任务标题（1–512 字符）。',
          },
          notes: {
            type: ['string', 'null'],
            maxLength: 20_000,
            description: '纯文本备注。',
          },
          dueDate: {
            type: ['string', 'null'],
            maxLength: 64,
            description: '截止日期（YYYY-MM-DD 或严格 ISO 字符串）。',
          },
          timeZone: {
            type: 'string',
            description: 'IANA 时区（默认 Asia/Shanghai，适用于 dueDate 和无偏移 reminderAt）。',
          },
          importance: {
            type: 'string',
            enum: ['low', 'normal', 'high'],
            description: '重要性等级（默认 normal）。',
          },
          tags: {
            type: 'array',
            maxItems: 20,
            items: { type: 'string', maxLength: 64 },
            description: '任务标签数组（自动去除前导 #；personal 最多 20 个/64 字符，shared 最多 10 个/32 字符）。',
          },
          checklistItems: {
            type: 'array',
            maxItems: 100,
            items: {
              type: 'object',
              required: ['displayName'],
              properties: {
                id: { type: 'string', minLength: 1, maxLength: 64 },
                displayName: { type: 'string', minLength: 1, maxLength: 512 },
                isChecked: { type: 'boolean' },
              },
              additionalProperties: false,
            },
            description: '可选子步骤列表（缺省 id 时自动派生确定性 UUID）。',
          },
          linkedResources: {
            type: 'array',
            maxItems: 20,
            items: {
              type: 'object',
              required: ['webUrl'],
              properties: {
                id: { type: 'string', minLength: 1, maxLength: 64 },
                webUrl: { type: 'string', maxLength: 2048 },
                displayName: { type: 'string', maxLength: 256 },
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
            maxLength: 64,
            description: '仅 personal：提醒时间（严格 ISO 字符串；无偏移按 timeZone 解析）。',
          },
          assigneeUid: {
            type: ['string', 'null'],
            maxLength: 128,
            description: '仅 shared：负责人 UID（必须为活跃成员）。',
          },
        },
        allOf: [
          {
            if: {
              properties: {
                scope: { const: 'shared' },
              },
              required: ['scope'],
            },
            then: {
              required: ['listId', 'membershipInstanceId'],
              properties: {
                listId: { type: 'string', format: 'uuid' },
                tags: {
                  type: 'array',
                  maxItems: 10,
                  items: { type: 'string', maxLength: 32 },
                },
              },
            },
          },
        ],
        additionalProperties: false,
      },
      async execute(args, ctx) {
        const result = await domain.createTaskV2(ctx.uid, ctx.clientId, args)
        return publish(result, ctx)
      },
    },
    editTool(false),
    editTool(true),
  ]
}

async function handleSingleTodoMcpMessage(
  body: unknown,
  ctx: TodoMcpContext,
  toolsByName: ReadonlyMap<string, TodoMcpToolDefinition>,
  isBatch: boolean,
): Promise<{
  kind: 'request' | 'notification' | 'response' | 'invalid'
  status: 200 | 202 | 400
  body: Record<string, unknown> | null
}> {
  if (!isPlainObject(body) || body.jsonrpc !== '2.0') {
    return {
      kind: 'invalid',
      status: 400,
      body: jsonRpcError(null, -32600, 'Invalid Request'),
    }
  }

  if (isJsonRpcResponseEnvelope(body)) {
    return {
      kind: 'response',
      status: 202,
      body: null,
    }
  }

  const hasId = Object.hasOwn(body, 'id')
  if (hasId && !isValidJsonRpcId(body.id)) {
    return {
      kind: 'invalid',
      status: 400,
      body: jsonRpcError(null, -32600, 'Invalid Request: id must be a string or safe integer'),
    }
  }
  const id: string | number | null = hasId
    ? body.id as string | number
    : null

  if (typeof body.method !== 'string' || !body.method.trim()) {
    return {
      kind: 'invalid',
      status: 400,
      body: jsonRpcError(id, -32600, 'Invalid Request'),
    }
  }

  // Notifications carry no `id` field and expect HTTP 202 with an empty body.
  if (!hasId) {
    return {
      kind: 'notification',
      status: 202,
      body: null,
    }
  }

  const method = body.method
  if (method === 'initialize') {
    if (isBatch) {
      return {
        kind: 'invalid',
        status: 400,
        body: jsonRpcError(id, -32600, 'Invalid Request: initialize must not be sent inside a batch'),
      }
    }
    if (!isPlainObject(body.params)) {
      return {
        kind: 'request',
        status: 200,
        body: jsonRpcError(id, -32602, 'Invalid params: initialize params must be an object.'),
      }
    }
    if (typeof body.params.protocolVersion !== 'string' || !body.params.protocolVersion.trim()) {
      return {
        kind: 'request',
        status: 200,
        body: jsonRpcError(id, -32602, 'Invalid params: protocolVersion is required.'),
      }
    }
    if (!isPlainObject(body.params.capabilities)) {
      return {
        kind: 'request',
        status: 200,
        body: jsonRpcError(id, -32602, 'Invalid params: capabilities must be an object.'),
      }
    }
    const info = body.params.clientInfo
    if (!isPlainObject(info) || typeof info.name !== 'string' || typeof info.version !== 'string') {
      return {
        kind: 'request',
        status: 200,
        body: jsonRpcError(id, -32602, 'Invalid params: clientInfo must include string name and version.'),
      }
    }
    return {
      kind: 'request',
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
    if (body.params !== undefined && !isPlainObject(body.params)) {
      return {
        kind: 'request',
        status: 200,
        body: jsonRpcError(id, -32602, 'Invalid params: ping params must be an object.'),
      }
    }
    return {
      kind: 'request',
      status: 200,
      body: jsonRpcResult(id, {}),
    }
  }

  if (method === 'tools/list') {
    if (body.params !== undefined) {
      if (!isPlainObject(body.params)) {
        return {
          kind: 'request',
          status: 200,
          body: jsonRpcError(id, -32602, 'Invalid params: tools/list params must be an object.'),
        }
      }
      if (body.params.cursor !== undefined && typeof body.params.cursor !== 'string') {
        return {
          kind: 'request',
          status: 200,
          body: jsonRpcError(id, -32602, 'Invalid params: cursor must be a string.'),
        }
      }
    }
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
      kind: 'request',
      status: 200,
      body: jsonRpcResult(id, { tools }),
    }
  }

  if (method === 'tools/call') {
    if (body.params !== undefined && !isPlainObject(body.params)) {
      return {
        kind: 'request',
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
        kind: 'request',
        status: 200,
        body: jsonRpcError(id, -32602, 'Missing tool name.'),
      }
    }
    const tool = toolsByName.get(toolName)
    if (!tool || !ctx.scopes.includes(tool.requiredScope)) {
      return {
        kind: 'request',
        status: 200,
        body: jsonRpcError(id, -32602, `Unknown or unauthorized tool: ${toolName}`),
      }
    }
    if (params.arguments !== undefined && !isPlainObject(params.arguments)) {
      return {
        kind: 'request',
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
        kind: 'request',
        status: 200,
        body: jsonRpcResult(id, formatToolResult(outcome, false)),
      }
    }
    catch (error) {
      const mapped = mapToolError(error)
      if (!mapped || error instanceof McpUnexpectedInternalError) {
        return {
          kind: 'request',
          status: 200,
          body: jsonRpcError(id, -32603, 'Internal error'),
        }
      }
      return {
        kind: 'request',
        status: 200,
        body: jsonRpcResult(
          id,
          formatToolResult({
            error: mapped.code,
            statusCode: mapped.statusCode,
            message: mapped.message,
            ...mapped.extra,
          }, true),
        ),
      }
    }
  }

  return {
    kind: 'request',
    status: 200,
    body: jsonRpcError(id, -32601, `Method not found: ${method}`),
  }
}

/**
 * Handle a stateless Streamable HTTP MCP JSON-RPC 2.0 request (single message or batch array)
 * for `/v1/todo/mcp` (OAuth2 Bearer).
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
    const seenRequestIds = new Set<string>()
    for (const item of body) {
      if (isPlainObject(item) && Object.hasOwn(item, 'method') && Object.hasOwn(item, 'id') && isValidJsonRpcId(item.id)) {
        const key = `${typeof item.id}:${String(item.id)}`
        if (seenRequestIds.has(key)) {
          return {
            status: 400,
            body: jsonRpcError(null, -32600, 'Invalid Request: duplicate id in batch'),
          }
        }
        seenRequestIds.add(key)
      }
    }
    const responses: Array<Record<string, unknown>> = []
    let hasValidRequest = false
    let hasValidPassive = false
    let hasInvalid = false
    for (const item of body) {
      const res = await handleSingleTodoMcpMessage(item, ctx, toolsByName, true)
      if (res.kind === 'request')
        hasValidRequest = true
      else if (res.kind === 'notification' || res.kind === 'response')
        hasValidPassive = true
      else
        hasInvalid = true
      if (res.body)
        responses.push(res.body)
    }
    if (responses.length === 0)
      return { status: 202, body: null }
    if (!hasValidRequest && !hasValidPassive && hasInvalid)
      return { status: 400, body: responses }
    return { status: 200, body: responses }
  }

  const single = await handleSingleTodoMcpMessage(body, ctx, toolsByName, false)
  return {
    status: single.status,
    body: single.body,
  }
}

/**
 * Create the public OAuth2-protected `/v1/todo/mcp` Streamable HTTP MCP route group.
 */
export function createTodoMcpRoutes(options: CreateTodoMcpRoutesOptions): Hono {
  const app = new Hono()
  const allowedOriginSet = options.allowedOrigins?.length
    ? new Set(options.allowedOrigins.map(origin => origin.replace(/\/+$/, '')))
    : null

  function checkOrigin(c: Context): Response | null {
    const origin = c.req.header('Origin')?.trim()
    if (!origin)
      return null
    if (allowedOriginSet && allowedOriginSet.has(origin.replace(/\/+$/, '')))
      return null
    c.header('Cache-Control', 'private, no-store')
    return c.json({
      statusCode: 403,
      error: 'forbidden_origin',
      message: '不允许的请求来源 Origin',
    }, 403)
  }

  app.post('/', async (c) => {
    const originErr = checkOrigin(c)
    if (originErr)
      return originErr

    const contentType = (c.req.header('Content-Type') ?? '').split(';')[0]?.trim().toLowerCase()
    if (contentType !== 'application/json') {
      c.header('Cache-Control', 'private, no-store')
      return c.json({
        statusCode: 415,
        error: 'unsupported_media_type',
        message: 'Content-Type 必须为 application/json',
      }, 415)
    }

    if (!acceptsJson(c.req.header('Accept'))) {
      c.header('Cache-Control', 'private, no-store')
      return c.json({
        statusCode: 406,
        error: 'not_acceptable',
        message: 'Accept 头必须接受 application/json',
      }, 406)
    }

    const authHeader = c.req.header('Authorization') ?? ''
    const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim())
    const token = match?.[1]
    if (!token) {
      c.header('WWW-Authenticate', buildBearerChallenge({
        realm: 'yunle-todo',
        ...(options.resourceMetadataUrl
          ? { resource_metadata: options.resourceMetadataUrl }
          : {}),
      }))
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
        if (error.status === 401) {
          c.header('WWW-Authenticate', buildBearerChallenge({
            error: 'invalid_token',
            ...(options.resourceMetadataUrl
              ? { resource_metadata: options.resourceMetadataUrl }
              : {}),
          }))
        }
        else if (error.status === 403 && error.code === 'insufficient_scope') {
          c.header('WWW-Authenticate', buildBearerChallenge({
            error: 'insufficient_scope',
            scope: 'todos:read',
            ...(options.resourceMetadataUrl
              ? { resource_metadata: options.resourceMetadataUrl }
              : {}),
          }))
        }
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
    const originErr = checkOrigin(c)
    if (originErr)
      return originErr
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
