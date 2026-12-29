import type { Context } from 'hono'
import type { AccountStatusDecision } from '../auth/external-verifier.js'
import type { EntitlementResolver } from '../entitlements/types.js'
import type { SharedListLimits, SharedListStore } from '../shared/types.js'
import type { TodoEventHub } from '../todo/events.js'
import type { TodoStore } from '../todo/store.js'
import { Buffer } from 'node:buffer'
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { Hono } from 'hono'
import { BodyTooLargeError, InvalidBodyEncodingError, readTextWithLimit } from '../http-utils.js'
import { handleTodoMcpJsonRpc } from '../mcp/todo-mcp.js'
import { StoreBadRequestError, StoreUnavailableError } from '../todo/store.js'
import {
  MAX_MUTATION_BODY_BYTES,
  MutationValidationError,
  validateMutationRequest,
} from '../todo/validation.js'
import { buildBotTodoSummary } from './todo-summary.js'

const OFFICIAL_UID_RE = /^[\w#@~=*(){}[\]:.,<>+-]{4,64}$/
const HEX_SHA256_RE = /^[0-9a-f]{64}$/i
const DEFAULT_MAX_SKEW_SECONDS = 300
const MAX_NONCE_CACHE_SIZE = 4096

export interface CreateBotDelegationRoutesOptions {
  store: TodoStore
  sharedStore?: SharedListStore
  sharedLimits?: SharedListLimits
  secret: string
  allowedClients?: string[]
  allowedSubjects?: string[]
  requireSubjectAllowlist?: boolean
  requireAccountStatusCheck?: boolean
  checkAccountStatus?: (uid: string, clientId: string) => Promise<AccountStatusDecision>
  entitlementResolver?: EntitlementResolver
  eventHub?: TodoEventHub
  onTodosChanged?: (uid: string, waitUntil?: (promise: Promise<unknown>) => void) => void
  now?: () => number
  maxSkewSeconds?: number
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

function constantTimeEqualHexOrString(actual: string, expected: string): boolean {
  const a = Buffer.from(actual, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length)
    return false
  return timingSafeEqual(a, b)
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function normalizeDueDateTime(raw: string): string {
  const trimmed = raw.trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed))
    return `${trimmed}T00:00:00`
  return trimmed
}

function sendJsonError(
  c: Context,
  status: 400 | 401 | 402 | 403 | 409 | 413 | 503,
  error: string,
  extra?: Record<string, unknown>,
) {
  c.header('Cache-Control', 'private, no-store')
  return c.json({
    statusCode: status,
    error,
    ...extra,
  }, status)
}

/**
 * Create private-network `/internal/bot/todos/*` routes for signed first-party YunBot delegation.
 * Must only be mounted in official `external` auth mode and never exposed on public ingress.
 */
export function createBotDelegationRoutes(options: CreateBotDelegationRoutesOptions): Hono {
  const app = new Hono()
  const nowFn = options.now ?? (() => Date.now())
  const maxSkewSeconds = options.maxSkewSeconds ?? DEFAULT_MAX_SKEW_SECONDS
  const allowedClients = new Set(options.allowedClients?.length
    ? options.allowedClients
    : ['bot-todo'])
  const allowedSubjects = options.allowedSubjects?.length
    ? new Set(options.allowedSubjects)
    : null
  const allowsAllSubjects = allowedSubjects?.has('*') ?? false
  const requireSubjectAllowlist = Boolean(options.requireSubjectAllowlist)
  const requireAccountStatusCheck = Boolean(options.requireAccountStatusCheck)
  const seenNonces = new Map<string, number>()

  function recordNonceOrReject(nonce: string, nowMs: number): boolean {
    for (const [key, expiresAt] of seenNonces) {
      if (expiresAt <= nowMs)
        seenNonces.delete(key)
      else
        break
    }
    if (seenNonces.has(nonce))
      return false
    if (seenNonces.size >= MAX_NONCE_CACHE_SIZE) {
      const oldest = seenNonces.keys().next().value
      if (oldest !== undefined)
        seenNonces.delete(oldest)
    }
    seenNonces.set(nonce, nowMs + maxSkewSeconds * 2 * 1000)
    return true
  }

  async function verifyDelegatedRequest(
    c: Context,
    fullPath: string,
  ): Promise<{ uid: string, delegateClient: string, rawBody: string } | Response> {
    let rawBody: string
    try {
      rawBody = await readTextWithLimit(c.req.raw, MAX_MUTATION_BODY_BYTES)
    }
    catch (error) {
      if (error instanceof BodyTooLargeError)
        return sendJsonError(c, 413, error.code, { message: error.message })
      if (error instanceof InvalidBodyEncodingError)
        return sendJsonError(c, 400, error.code, { message: error.message })
      throw error
    }

    const secretHeader = c.req.header('X-Yunle-Internal-Secret')?.trim() || ''
    if (!secretHeader || !options.secret || !constantTimeEqualHexOrString(secretHeader, options.secret))
      return sendJsonError(c, 401, 'unauthorized', { message: '内部委托密钥无效' })

    const delegateClient = c.req.header('X-Yunle-Delegate-Client')?.trim() || ''
    if (!delegateClient || !allowedClients.has(delegateClient))
      return sendJsonError(c, 403, 'forbidden_delegate', { message: '委托客户端未授权' })

    const uid = c.req.header('X-Yunle-User-Id')?.trim() || ''
    if (!uid || !OFFICIAL_UID_RE.test(uid))
      return sendJsonError(c, 400, 'invalid_uid', { message: '委托用户主体标识无效' })

    const timestampRaw = c.req.header('X-Yunle-Timestamp')?.trim() || ''
    const timestampSec = /^\d+$/.test(timestampRaw)
      ? Number.parseInt(timestampRaw, 10)
      : Number.NaN
    const nowMs = nowFn()
    const nowSec = Math.floor(nowMs / 1000)
    if (!Number.isSafeInteger(timestampSec) || Math.abs(nowSec - timestampSec) > maxSkewSeconds)
      return sendJsonError(c, 401, 'invalid_timestamp', { message: '委托请求时间戳无效或已过期' })

    const nonce = c.req.header('X-Yunle-Nonce')?.trim() || ''
    if (!nonce || nonce.length > 128)
      return sendJsonError(c, 401, 'invalid_nonce', { message: '委托请求 nonce 无效' })

    const signature = c.req.header('X-Yunle-Signature')?.trim() || ''
    if (!HEX_SHA256_RE.test(signature))
      return sendJsonError(c, 401, 'invalid_signature', { message: '委托请求签名格式无效' })

    const canonical = [
      'POST',
      fullPath,
      uid,
      timestampRaw,
      nonce,
      sha256Hex(rawBody),
    ].join('\n')
    const expectedSignature = createHmac('sha256', options.secret)
      .update(canonical, 'utf8')
      .digest('hex')
    if (!constantTimeEqualHexOrString(signature.toLowerCase(), expectedSignature.toLowerCase()))
      return sendJsonError(c, 401, 'invalid_signature', { message: '委托请求签名校验失败' })

    if (!recordNonceOrReject(nonce, nowMs))
      return sendJsonError(c, 401, 'replayed_nonce', { message: '检测到重复的委托请求 nonce' })

    if (requireSubjectAllowlist && !allowedSubjects)
      return sendJsonError(c, 503, 'service_unavailable', { message: '服务端尚未配置访问白名单' })
    if (allowedSubjects && !allowsAllSubjects && !allowedSubjects.has(uid))
      return sendJsonError(c, 403, 'forbidden', { message: '当前账号未在待办服务白名单中' })

    if (requireAccountStatusCheck && !options.checkAccountStatus)
      return sendJsonError(c, 503, 'status_unavailable', { message: '账号状态服务尚未配置' })
    if (options.checkAccountStatus) {
      let decision: AccountStatusDecision
      try {
        decision = await options.checkAccountStatus(uid, delegateClient)
      }
      catch {
        return sendJsonError(c, 503, 'status_unavailable', { message: '账号状态服务暂不可用' })
      }
      if (decision === 'unavailable')
        return sendJsonError(c, 503, 'status_unavailable', { message: '账号状态服务暂不可用' })
      if (decision === 'deny')
        return sendJsonError(c, 403, 'forbidden', { message: '当前账号尚未开通或已停用云待办权限' })
    }

    return { uid, delegateClient, rawBody }
  }

  function handleStoreError(c: Context, error: unknown): Response | null {
    if (error instanceof StoreBadRequestError)
      return sendJsonError(c, 400, 'invalid_request', { message: error.message })
    if (error instanceof StoreUnavailableError)
      return sendJsonError(c, 503, 'service_unavailable', { message: error.message })
    return null
  }

  app.post('/status', async (c) => {
    const auth = await verifyDelegatedRequest(c, '/internal/bot/todos/status')
    if (auth instanceof Response)
      return auth
    c.header('Yunle-Todo-Subject', auth.uid)
    c.header('Cache-Control', 'private, no-store')
    return c.json({
      ok: true,
      uid: auth.uid,
      delegateClient: auth.delegateClient,
    }, 200)
  })

  app.post('/summary', async (c) => {
    const auth = await verifyDelegatedRequest(c, '/internal/bot/todos/summary')
    if (auth instanceof Response)
      return auth

    let payload: { timeZone?: unknown, limit?: unknown } = {}
    if (auth.rawBody.trim()) {
      try {
        const parsed = JSON.parse(auth.rawBody) as unknown
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
          return sendJsonError(c, 400, 'invalid_json', { message: '请求体必须是 JSON 对象' })
        payload = parsed as { timeZone?: unknown, limit?: unknown }
      }
      catch {
        return sendJsonError(c, 400, 'invalid_json', { message: '请求体不是有效的 JSON' })
      }
    }

    try {
      const records = await options.store.exportLiveRecords(auth.uid)
      const summary = buildBotTodoSummary(
        records,
        {
          timeZone: typeof payload.timeZone === 'string'
            ? payload.timeZone
            : undefined,
          limit: typeof payload.limit === 'number' && Number.isFinite(payload.limit)
            ? payload.limit
            : undefined,
        },
        new Date(nowFn()),
      )
      c.header('Yunle-Todo-Subject', auth.uid)
      c.header('Cache-Control', 'private, no-store')
      return c.json(summary, 200)
    }
    catch (error) {
      const handled = handleStoreError(c, error)
      if (handled)
        return handled
      throw error
    }
  })

  app.post('/create', async (c) => {
    const auth = await verifyDelegatedRequest(c, '/internal/bot/todos/create')
    if (auth instanceof Response)
      return auth

    let parsedBody: unknown
    try {
      parsedBody = JSON.parse(auth.rawBody)
    }
    catch {
      return sendJsonError(c, 400, 'invalid_json', { message: '请求体不是有效的 JSON' })
    }
    if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody))
      return sendJsonError(c, 400, 'invalid_request', { message: '请求体必须是 JSON 对象' })

    const input = parsedBody as {
      taskId?: unknown
      mutationId?: unknown
      title?: unknown
      dueDate?: unknown
      important?: unknown
      notes?: unknown
      reminderAt?: unknown
    }
    if (typeof input.taskId !== 'string' || !input.taskId.trim())
      return sendJsonError(c, 400, 'invalid_request', { message: '缺少有效的 taskId' })
    if (typeof input.mutationId !== 'string' || !input.mutationId.trim())
      return sendJsonError(c, 400, 'invalid_request', { message: '缺少有效的 mutationId' })
    if (typeof input.title !== 'string' || !input.title.trim())
      return sendJsonError(c, 400, 'invalid_request', { message: '缺少有效的任务标题' })

    const value: Record<string, unknown> = {
      title: input.title.trim(),
      status: 'notStarted',
      importance: input.important
        ? 'high'
        : 'normal',
    }
    if (typeof input.dueDate === 'string' && input.dueDate.trim()) {
      value.dueDateTime = {
        dateTime: normalizeDueDateTime(input.dueDate),
        timeZone: 'Asia/Shanghai',
      }
    }
    if (typeof input.notes === 'string' && input.notes.trim()) {
      value.body = {
        content: input.notes,
        contentType: 'text',
      }
    }
    if (typeof input.reminderAt === 'string' && input.reminderAt.trim()) {
      value.isReminderOn = true
      value.reminderDateTime = {
        dateTime: input.reminderAt.trim(),
        timeZone: 'UTC',
      }
    }

    let mutation
    try {
      mutation = await validateMutationRequest({
        mutationId: input.mutationId.trim(),
        id: input.taskId.trim(),
        kind: 'task',
        version: 0,
        value,
      }, {
        isWebClient: false,
        dialect: options.store.dialect,
      })
    }
    catch (error) {
      if (error instanceof MutationValidationError)
        return sendJsonError(c, error.status, error.code, { message: error.message })
      throw error
    }

    try {
      let maxTasks: number | null | undefined
      if (options.entitlementResolver) {
        const entitlements = await options.entitlementResolver.resolve(auth.uid, auth.delegateClient)
        maxTasks = entitlements.limits.maxTasks
      }

      const result = await options.store.applyMutation(
        auth.uid,
        mutation,
        undefined,
        maxTasks !== undefined
          ? { maxTasks }
          : undefined,
      )
      c.header('Yunle-Todo-Subject', auth.uid)
      c.header('Cache-Control', 'private, no-store')

      if (result.status === 'ok') {
        options.eventHub?.publish(auth.uid, 'mutation')
        try {
          options.onTodosChanged?.(auth.uid, tryGetWaitUntil(c))
        }
        catch {
          // Never fail a delegated create because of integration push scheduling
        }
        return c.json({ record: result.record }, 200)
      }

      if (result.status === 'limit_exceeded') {
        return sendJsonError(c, 402, 'task_limit_exceeded', {
          message: `普通用户待办条数已达 ${result.limit} 条上限（含已完成），请删除旧待办或升级云乐坊会员后继续`,
          limit: result.limit,
        })
      }

      if (result.error === 'version_conflict')
        return c.json({ error: result.error, record: result.record ?? null }, 409)

      return c.json({ error: result.error }, 409)
    }
    catch (error) {
      const handled = handleStoreError(c, error)
      if (handled)
        return handled
      throw error
    }
  })

  app.post('/mcp', async (c) => {
    const auth = await verifyDelegatedRequest(c, '/internal/bot/todos/mcp')
    if (auth instanceof Response)
      return auth

    let parsed: unknown
    try {
      parsed = JSON.parse(auth.rawBody)
    }
    catch {
      c.header('Yunle-Todo-Subject', auth.uid)
      c.header('Cache-Control', 'private, no-store')
      return c.json({
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32700,
          message: 'Parse error',
        },
      }, 400)
    }

    const res = await handleTodoMcpJsonRpc(parsed, {
      uid: auth.uid,
      clientId: auth.delegateClient,
      scopes: ['todos:read', 'todos:write'],
      waitUntil: tryGetWaitUntil(c),
    }, {
      store: options.store,
      sharedStore: options.sharedStore,
      sharedLimits: options.sharedLimits,
      entitlementResolver: options.entitlementResolver,
      eventHub: options.eventHub,
      onTodosChanged: options.onTodosChanged,
      now: options.now,
    })

    c.header('Yunle-Todo-Subject', auth.uid)
    c.header('Cache-Control', 'private, no-store')
    if (res.status === 202)
      return c.body(null, 202)
    return c.json(res.body, res.status)
  })

  return app
}
