import type { Context } from 'hono'
import type { AuthPrincipal, AuthVerifier } from '../auth/types.js'
import type { EntitlementResolver } from '../entitlements/types.js'
import type { TodoEventHub } from './events.js'
import type { TodoStore } from './store.js'
import { Hono } from 'hono'
import { AuthVerificationError } from '../auth/types.js'
import { BodyTooLargeError, InvalidBodyEncodingError, readTextWithLimit } from '../http-utils.js'
import { parseEdit, syncSidebar } from './sidebar.js'
import { ExportSnapshotConflictError, StoreBadRequestError, StoreUnavailableError } from './store.js'
import {
  MAX_CLEANUP_BODY_BYTES,
  MAX_IMPORT_BODY_BYTES,
  MAX_MUTATION_BODY_BYTES,
  MutationValidationError,
  validateCompletedCleanupRequest,
  validateImportRequest,
  validateMutationRequest,
  validateSyncQuery,
} from './validation.js'

export interface CreateTodoRoutesOptions {
  store: TodoStore
  authVerifier: AuthVerifier
  webClientIds?: string[]
  eventHub?: TodoEventHub
  sseHeartbeatMs?: number
  shutdownSignal?: AbortSignal
  entitlementResolver?: EntitlementResolver
  onTodosChanged?: (uid: string, waitUntil?: (promise: Promise<unknown>) => void) => void
  onTaskDeleted?: (uid: string, taskId: string, waitUntil?: (promise: Promise<unknown>) => void) => Promise<void> | void
  onTasksCleanedUp?: (uid: string, deletedAttachmentCount: number, waitUntil?: (promise: Promise<unknown>) => void) => Promise<void> | void
}

// EdgeOne closes idle origin responses after 15 seconds. Leave room for scheduling and transport delays.
const DEFAULT_SSE_HEARTBEAT_MS = 10_000
const sseEncoder = new TextEncoder()

function formatSseFrame(eventName: string, payload: unknown): Uint8Array {
  return sseEncoder.encode(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`)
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

function extractBearerToken(headerValue: string | undefined): string | null {
  if (!headerValue)
    return null
  const match = headerValue.match(/^Bearer ([\w.-]{16,8192})$/i)
  return match ? match[1] : null
}

function sendJsonError(c: Context, status: 400 | 401 | 402 | 403 | 409 | 413 | 503, error: string, extra?: Record<string, unknown>) {
  c.header('Cache-Control', 'private, no-store')
  return c.json({
    statusCode: status,
    error,
    ...extra,
  }, status)
}

/**
 * Create reusable Hono routes implementing `/v1/todos/sync`, `/v1/todos/mutations`, and `/v1/todos/export`.
 */
export function createTodoRoutes(options: CreateTodoRoutesOptions): Hono {
  const app = new Hono()
  const webClients = new Set(options.webClientIds?.length
    ? options.webClientIds
    : ['todo-web'])

  async function requireAuth(c: Context, scope: string): Promise<AuthPrincipal | Response> {
    const token = extractBearerToken(c.req.header('Authorization'))
    if (!token)
      return sendJsonError(c, 401, 'unauthorized', { message: '缺少 Bearer 访问令牌' })

    try {
      return await options.authVerifier.verifyAccessToken(token, scope)
    }
    catch (error) {
      if (error instanceof AuthVerificationError)
        return sendJsonError(c, error.status, error.code, { message: error.message })
      return sendJsonError(c, 503, 'auth_unavailable', { message: '认证服务暂不可用' })
    }
  }

  function handleStoreError(c: Context, error: unknown): Response | null {
    if (error instanceof ExportSnapshotConflictError) {
      c.header('Retry-After', '1')
      return sendJsonError(c, 503, 'export_conflict', { message: error.message })
    }
    if (error instanceof StoreBadRequestError)
      return sendJsonError(c, 400, 'invalid_request', { message: error.message })
    if (error instanceof StoreUnavailableError)
      return sendJsonError(c, 503, 'service_unavailable', { message: error.message })
    return null
  }

  app.on(['GET', 'POST'], '/sync', async (c) => {
    const principalOrResp = await requireAuth(c, 'todos:read')
    if (principalOrResp instanceof Response)
      return principalOrResp

    const known = c.req.query('sidebar')
    if (known !== undefined && (!/^\d{1,15}$/.test(known) || c.req.queries('sidebar')?.length !== 1))
      return sendJsonError(c, 400, 'invalid_query')
    let edit
    if (c.req.method === 'POST') {
      if (!principalOrResp.scopes.includes('todos:write'))
        return sendJsonError(c, 403, 'insufficient_scope')
      try {
        edit = parseEdit(JSON.parse(await readTextWithLimit(c.req.raw, 512 * 1024)))
      }
      catch (error) {
        if (error instanceof BodyTooLargeError)
          return sendJsonError(c, 413, error.code)
        return sendJsonError(c, 400, 'invalid_sidebar')
      }
    }
    const cursorValues = c.req.queries('cursor')
    const limitValues = c.req.queries('limit')
    if ((cursorValues?.length ?? 0) > 1 || (limitValues?.length ?? 0) > 1)
      return sendJsonError(c, 400, 'invalid_query', { message: 'cursor 与 limit 参数不能重复传递' })

    let query: { cursor: string, limit: number }
    try {
      query = validateSyncQuery(c.req.query('cursor'), c.req.query('limit'))
    }
    catch (error) {
      if (error instanceof MutationValidationError)
        return sendJsonError(c, error.status, error.code, { message: error.message })
      throw error
    }

    try {
      const lookup: import('./sidebar.js').SidebarLookup | undefined = edit || known !== undefined
        ? {
            known: edit
              ? -1
              : Number(known),
          }
        : undefined
      const page = await options.store.syncPage(principalOrResp.uid, query.cursor, query.limit, lookup)
      c.header('Yunle-Todo-Subject', principalOrResp.uid)
      c.header('Cache-Control', 'private, no-store')
      const sidebar = edit || known !== undefined
        ? await syncSidebar(options.store, principalOrResp.uid, Number(known ?? 0), edit, lookup?.row)
        : undefined
      if (sidebar?.changed)
        options.eventHub?.publish(principalOrResp.uid, 'mutation', sidebar.revision)
      return c.json(sidebar
        ? {
            ...page,
            sidebar: { revision: sidebar.revision, order: sidebar.order },
          }
        : page, 200)
    }
    catch (error) {
      const handled = handleStoreError(c, error)
      if (handled)
        return handled
      throw error
    }
  })

  app.post('/mutations', async (c) => {
    const principalOrResp = await requireAuth(c, 'todos:write')
    if (principalOrResp instanceof Response)
      return principalOrResp

    let rawText: string
    try {
      rawText = await readTextWithLimit(c.req.raw, MAX_MUTATION_BODY_BYTES)
    }
    catch (error) {
      if (error instanceof BodyTooLargeError)
        return sendJsonError(c, 413, error.code, { message: error.message })
      if (error instanceof InvalidBodyEncodingError)
        return sendJsonError(c, 400, error.code, { message: error.message })
      throw error
    }

    let parsedBody: unknown
    try {
      parsedBody = JSON.parse(rawText)
    }
    catch {
      return sendJsonError(c, 400, 'invalid_json', { message: '请求体不是有效的 JSON' })
    }

    let mutation
    try {
      mutation = await validateMutationRequest(parsedBody, {
        isWebClient: webClients.has(principalOrResp.clientId),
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
      if (
        options.entitlementResolver
        && mutation.version === 0
        && mutation.kind === 'task'
        && mutation.value !== null
      ) {
        const entitlements = await options.entitlementResolver.resolve(principalOrResp.uid, principalOrResp.clientId)
        maxTasks = entitlements.limits.maxTasks
      }

      const result = await options.store.applyMutation(
        principalOrResp.uid,
        mutation,
        undefined,
        maxTasks !== undefined
          ? { maxTasks }
          : undefined,
      )
      c.header('Yunle-Todo-Subject', principalOrResp.uid)
      c.header('Cache-Control', 'private, no-store')

      if (result.status === 'ok') {
        options.eventHub?.publish(principalOrResp.uid, 'mutation')
        const waitUntil = tryGetWaitUntil(c)
        if (mutation.kind === 'task' && mutation.value === null && options.onTaskDeleted) {
          try {
            await options.onTaskDeleted(principalOrResp.uid, mutation.id, waitUntil)
          }
          catch {
            // Never fail a task deletion because of attachment cleanup
          }
        }
        try {
          options.onTodosChanged?.(principalOrResp.uid, waitUntil)
        }
        catch {
          // Never fail a todo mutation because of integration scheduling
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

  async function handleImport(c: Context, applyChanges: boolean) {
    const principalOrResp = await requireAuth(c, 'todos:write')
    if (principalOrResp instanceof Response)
      return principalOrResp

    let rawText: string
    try {
      rawText = await readTextWithLimit(c.req.raw, MAX_IMPORT_BODY_BYTES)
    }
    catch (error) {
      if (error instanceof BodyTooLargeError)
        return sendJsonError(c, 413, error.code, { message: error.message })
      if (error instanceof InvalidBodyEncodingError)
        return sendJsonError(c, 400, error.code, { message: error.message })
      throw error
    }

    let parsedBody: unknown
    try {
      parsedBody = JSON.parse(rawText)
    }
    catch {
      return sendJsonError(c, 400, 'invalid_json', { message: '请求体不是有效的 JSON' })
    }

    let items
    try {
      items = await validateImportRequest(parsedBody, {
        isWebClient: webClients.has(principalOrResp.clientId),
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
      if (
        options.entitlementResolver
        && items.some(item => item.kind === 'task')
      ) {
        const entitlements = await options.entitlementResolver.resolve(principalOrResp.uid, principalOrResp.clientId)
        maxTasks = entitlements.limits.maxTasks
      }

      const result = await options.store.importBatch(
        principalOrResp.uid,
        items,
        applyChanges,
        undefined,
        maxTasks !== undefined
          ? { maxTasks }
          : undefined,
      )
      if (applyChanges && result.items.some(item => item.status === 'created')) {
        options.eventHub?.publish(principalOrResp.uid, 'import')
        try {
          options.onTodosChanged?.(principalOrResp.uid, tryGetWaitUntil(c))
        }
        catch {
          // Never fail a todo import because of integration scheduling
        }
      }
      c.header('Yunle-Todo-Subject', principalOrResp.uid)
      c.header('Cache-Control', 'private, no-store')
      return c.json(result, 200)
    }
    catch (error) {
      const handled = handleStoreError(c, error)
      if (handled)
        return handled
      throw error
    }
  }

  app.post('/import/preview', c => handleImport(c, false))
  app.post('/import/apply', c => handleImport(c, true))

  app.post('/completed/cleanup', async (c) => {
    const principalOrResp = await requireAuth(c, 'todos:write')
    if (principalOrResp instanceof Response)
      return principalOrResp

    let rawText: string
    try {
      rawText = await readTextWithLimit(c.req.raw, MAX_CLEANUP_BODY_BYTES)
    }
    catch (error) {
      if (error instanceof BodyTooLargeError)
        return sendJsonError(c, 413, error.code, { message: error.message })
      if (error instanceof InvalidBodyEncodingError)
        return sendJsonError(c, 400, error.code, { message: error.message })
      throw error
    }

    let parsedBody: unknown
    try {
      parsedBody = JSON.parse(rawText)
    }
    catch {
      return sendJsonError(c, 400, 'invalid_json', { message: '请求体不是有效的 JSON' })
    }

    let input
    try {
      input = validateCompletedCleanupRequest(parsedBody)
    }
    catch (error) {
      if (error instanceof MutationValidationError)
        return sendJsonError(c, error.status, error.code, { message: error.message })
      throw error
    }

    if (!options.store.cleanupCompletedTasks)
      return sendJsonError(c, 503, 'cleanup_unavailable', { message: '当前存储后端不支持批量清理已完成待办' })

    try {
      const result = await options.store.cleanupCompletedTasks(principalOrResp.uid, input)
      if (!input.dryRun && result.deletedCount > 0) {
        const waitUntil = tryGetWaitUntil(c)
        options.eventHub?.publish(principalOrResp.uid, 'cleanup')
        if (result.affectedAttachmentCount > 0 && options.onTasksCleanedUp) {
          try {
            await options.onTasksCleanedUp(principalOrResp.uid, result.affectedAttachmentCount, waitUntil)
          }
          catch {
            // Never fail cleanup because of background COS deletion
          }
        }
        try {
          options.onTodosChanged?.(principalOrResp.uid, waitUntil)
        }
        catch {
          // Never fail cleanup because of integration scheduling
        }
      }
      c.header('Yunle-Todo-Subject', principalOrResp.uid)
      c.header('Cache-Control', 'private, no-store')
      return c.json(result, 200)
    }
    catch (error) {
      const handled = handleStoreError(c, error)
      if (handled)
        return handled
      throw error
    }
  })

  app.get('/export', async (c) => {
    const principalOrResp = await requireAuth(c, 'todos:read')
    if (principalOrResp instanceof Response)
      return principalOrResp

    try {
      const records = await options.store.exportLiveRecords(principalOrResp.uid)
      c.header('Yunle-Todo-Subject', principalOrResp.uid)
      c.header('Cache-Control', 'private, no-store')
      c.header('Content-Disposition', 'attachment; filename="yunle-todo-backup.json"')
      return c.json({
        format: 'yunlefun/todo-backup',
        version: 1,
        exportedAt: new Date().toISOString(),
        records,
      }, 200)
    }
    catch (error) {
      const handled = handleStoreError(c, error)
      if (handled)
        return handled
      throw error
    }
  })

  app.get('/events', async (c) => {
    const principalOrResp = await requireAuth(c, 'todos:read')
    if (principalOrResp instanceof Response)
      return principalOrResp

    const uid = principalOrResp.uid
    const heartbeatMs = options.sseHeartbeatMs ?? DEFAULT_SSE_HEARTBEAT_MS
    let cleanup: (() => void) | null = null

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let closed = false
        let heartbeatTimer: ReturnType<typeof setInterval> | null = null
        let unsubscribe: (() => void) | null = null
        let onAbortListener: (() => void) | null = null
        let onShutdownListener: (() => void) | null = null

        const teardown = (shouldCloseController: boolean) => {
          if (closed)
            return
          closed = true
          if (heartbeatTimer !== null) {
            clearInterval(heartbeatTimer)
            heartbeatTimer = null
          }
          unsubscribe?.()
          unsubscribe = null
          if (onAbortListener) {
            c.req.raw.signal.removeEventListener('abort', onAbortListener)
            onAbortListener = null
          }
          if (onShutdownListener && options.shutdownSignal) {
            options.shutdownSignal.removeEventListener('abort', onShutdownListener)
            onShutdownListener = null
          }
          if (shouldCloseController) {
            try {
              controller.close()
            }
            catch {
              // Ignore already-closed controller errors.
            }
          }
        }

        onAbortListener = () => teardown(true)
        onShutdownListener = () => teardown(true)
        cleanup = () => teardown(false)

        if (c.req.raw.signal.aborted || options.shutdownSignal?.aborted) {
          teardown(true)
          return
        }

        c.req.raw.signal.addEventListener('abort', onAbortListener, { once: true })
        options.shutdownSignal?.addEventListener('abort', onShutdownListener, { once: true })

        controller.enqueue(formatSseFrame('connected', {
          uid,
          timestamp: new Date().toISOString(),
        }))

        if (options.eventHub) {
          unsubscribe = options.eventHub.subscribe(uid, (event) => {
            if (closed)
              return
            try {
              if (event.type === 'shared_lists_changed') {
                controller.enqueue(formatSseFrame('shared_lists_changed', {
                  type: 'shared_lists_changed',
                  timestamp: event.timestamp,
                }))
              }
              else {
                controller.enqueue(formatSseFrame(event.sidebarRevision ? 'sidebar_changed' : 'todos_changed', event))
              }
            }
            catch {
              teardown(false)
            }
          })
        }

        if (heartbeatMs > 0) {
          heartbeatTimer = setInterval(() => {
            if (closed)
              return
            try {
              controller.enqueue(sseEncoder.encode(': ping\n\n'))
            }
            catch {
              teardown(false)
            }
          }, heartbeatMs)
          if (typeof heartbeatTimer === 'object' && heartbeatTimer !== null && 'unref' in heartbeatTimer && typeof heartbeatTimer.unref === 'function')
            heartbeatTimer.unref()
        }
      },
      cancel() {
        cleanup?.()
      },
    })

    return c.newResponse(stream, 200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'private, no-cache, no-store, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Yunle-Todo-Subject': uid,
    })
  })

  return app
}
