import type { Context } from 'hono'
import type { AuthPrincipal, AuthVerifier } from '../auth/types.js'
import type { TodoStore } from './store.js'
import { Hono } from 'hono'
import { AuthVerificationError } from '../auth/types.js'
import { BodyTooLargeError, InvalidBodyEncodingError, readTextWithLimit } from '../http-utils.js'
import { ExportSnapshotConflictError, StoreBadRequestError, StoreUnavailableError } from './store.js'
import {
  MAX_IMPORT_BODY_BYTES,
  MAX_MUTATION_BODY_BYTES,
  MutationValidationError,
  validateImportRequest,
  validateMutationRequest,
  validateSyncQuery,
} from './validation.js'

export interface CreateTodoRoutesOptions {
  store: TodoStore
  authVerifier: AuthVerifier
  webClientIds?: string[]
  onTodosChanged?: (uid: string, waitUntil?: (promise: Promise<unknown>) => void) => void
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

function sendJsonError(c: Context, status: 400 | 401 | 403 | 409 | 413 | 503, error: string, extra?: Record<string, unknown>) {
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

  app.get('/sync', async (c) => {
    const principalOrResp = await requireAuth(c, 'todos:read')
    if (principalOrResp instanceof Response)
      return principalOrResp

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
      const page = await options.store.syncPage(principalOrResp.uid, query.cursor, query.limit)
      c.header('Yunle-Todo-Subject', principalOrResp.uid)
      c.header('Cache-Control', 'private, no-store')
      return c.json(page, 200)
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
      const result = await options.store.applyMutation(principalOrResp.uid, mutation)
      c.header('Yunle-Todo-Subject', principalOrResp.uid)
      c.header('Cache-Control', 'private, no-store')

      if (result.status === 'ok') {
        try {
          options.onTodosChanged?.(principalOrResp.uid, tryGetWaitUntil(c))
        }
        catch {
          // Never fail a todo mutation because of integration scheduling
        }
        return c.json({ record: result.record }, 200)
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
      const result = await options.store.importBatch(principalOrResp.uid, items, applyChanges)
      if (applyChanges && result.items.some(item => item.status === 'created')) {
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

  return app
}
