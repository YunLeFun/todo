import type { Context } from 'hono'
import type { AuthPrincipal, AuthVerifier } from '../auth/types.js'
import type { ServerConfig } from '../config.js'
import type { EntitlementResolver, MembershipCheckStatus } from '../entitlements/types.js'
import type { TodoEventHub } from '../todo/events.js'
import type {
  MicrosoftIntegrationStore,
  StoredMicrosoftConnection,
  StoredMicrosoftOAuthState,
  StoredMicrosoftSyncSummary,
  TodoStore,
} from '../todo/store.js'
import type { YunleStatusCardPageOptions } from '../ui/yunle-page.js'
import type { MicrosoftAttachmentImporter, MsAttachmentImportTarget } from './microsoft-todo.js'
import { Hono } from 'hono'
import { AuthVerificationError } from '../auth/types.js'
import { encryptSecret, generateToken, sha256Base64Url, sha256Hex } from '../crypto.js'
import { BodyTooLargeError, InvalidBodyEncodingError, readTextWithLimit } from '../http-utils.js'
import {
  MICROSOFT_COMPLETION_LEASE_PREFIX,
  StoreBadRequestError,
  StoreUnavailableError,
} from '../todo/store.js'
import { renderYunleStatusCardPage, YUNLE_PAGE_CSP } from '../ui/yunle-page.js'
import {
  buildMicrosoftServerAuthorizeUrl,
  exchangeMicrosoftServerCode,
  MicrosoftIntegrationError,
  repairMicrosoftTimestampsWithToken,
  runServerMicrosoftSync,
  transferMicrosoftAttachmentsWithToken,
} from './microsoft-todo.js'

const MAX_BODY_BYTES = 16 * 1024
const MAX_TRANSFER_BODY_BYTES = 128 * 1024
const MAX_TRANSFER_ITEMS = 50
const MAX_REPAIR_LIST_IDS = 200
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const STATE_TTL_MS = 20 * 60 * 1000
const CALLBACK_CACHE_TTL_MS = 5 * 60 * 1000
const CALLBACK_CACHE_MAX_ENTRIES = 256
const DEFAULT_CALLBACK_SYNC_TIMEOUT_MS = 12_000

export interface CreateMicrosoftTodoRoutesOptions {
  config: ServerConfig
  store: TodoStore & Partial<MicrosoftIntegrationStore>
  authVerifier: AuthVerifier
  attachmentImporter?: MicrosoftAttachmentImporter
  entitlementResolver?: EntitlementResolver
  eventHub?: TodoEventHub
  onTodosChanged?: (uid: string, waitUntil?: (promise: Promise<unknown>) => void) => void
  fetchImpl?: typeof fetch
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  callbackSyncTimeoutMs?: number
}

function tryGetWaitUntil(c: Context): ((promise: Promise<unknown>) => void) | undefined {
  try {
    const execCtx = c.executionCtx
    if (execCtx && typeof execCtx.waitUntil === 'function')
      return promise => execCtx.waitUntil(promise)
  }
  catch {
    // Node/Vitest runtime has no Cloudflare ExecutionContext
  }
  return undefined
}

type CallbackHttpStatus = 200 | 400 | 402 | 502 | 503
type CallbackPageSpec = Omit<YunleStatusCardPageOptions, 'primaryAction'>

type CallbackOutcome
  = | {
    kind: 'redirect'
    location: string
  }
  | {
    kind: 'page'
    status: CallbackHttpStatus
    page: CallbackPageSpec
    includeWebAction: boolean
  }

interface CallbackCacheEntry {
  expiresAt: number
  promise: Promise<CallbackOutcome>
  settled?: CallbackOutcome
}

function extractBearerToken(headerValue: string | undefined): string | null {
  if (!headerValue)
    return null
  const match = headerValue.match(/^Bearer ([\w.-]{16,8192})$/i)
  return match ? match[1] : null
}

function sendJsonError(
  c: Context,
  status: 400 | 401 | 402 | 403 | 409 | 413 | 429 | 501 | 502 | 503,
  error: string,
  message: string,
) {
  c.header('Cache-Control', 'private, no-store')
  return c.json({
    statusCode: status,
    error,
    message,
  }, status)
}

function applyCallbackSecurityHeaders(c: Context, includeCsp = false): void {
  c.header('Cache-Control', 'no-store')
  c.header('X-Content-Type-Options', 'nosniff')
  c.header('X-Frame-Options', 'DENY')
  c.header('Referrer-Policy', 'no-referrer')
  if (includeCsp)
    c.header('Content-Security-Policy', YUNLE_PAGE_CSP)
}

const OAUTH_PREFETCH_HEADERS = [
  'sec-purpose',
  'purpose',
  'x-purpose',
  'x-moz',
]

function isPrefetchRequest(c: Context): boolean {
  for (const name of OAUTH_PREFETCH_HEADERS) {
    const value = c.req.header(name)?.toLowerCase()
    if (value && (value.includes('prefetch') || value.includes('prerender') || value.includes('preview')))
      return true
  }
  return false
}

function getAllowedWebOrigins(config: ServerConfig): string[] {
  return [
    ...config.corsOrigins,
    ...(config.authMode === 'self-hosted'
      ? [config.publicOrigin]
      : []),
  ]
}

function resolveWebAppUrl(config: ServerConfig): string | undefined {
  for (const raw of getAllowedWebOrigins(config)) {
    try {
      const parsed = new URL(raw)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:')
        return parsed.toString()
    }
    catch {
      // Ignore invalid origin entries
    }
  }
  return undefined
}

function redirectOutcome(baseUrl: string, params: Record<string, string | number>): CallbackOutcome {
  const url = new URL(baseUrl)
  for (const [key, value] of Object.entries(params))
    url.searchParams.set(key, String(value))
  return {
    kind: 'redirect',
    location: url.toString(),
  }
}

function pageOutcome(
  status: CallbackHttpStatus,
  page: CallbackPageSpec,
  includeWebAction = true,
): CallbackOutcome {
  return {
    kind: 'page',
    status,
    page,
    includeWebAction,
  }
}

function renderCallbackPage(
  c: Context,
  status: CallbackHttpStatus,
  page: CallbackPageSpec,
  config: ServerConfig,
  includeWebAction = true,
): Response {
  applyCallbackSecurityHeaders(c, true)
  const webAppUrl = includeWebAction
    ? resolveWebAppUrl(config)
    : undefined
  const html = renderYunleStatusCardPage({
    ...page,
    primaryAction: webAppUrl
      ? { label: '打开云待办', href: webAppUrl }
      : undefined,
  })
  return c.html(html, status)
}

function renderCallbackOutcome(c: Context, outcome: CallbackOutcome, config: ServerConfig): Response {
  if (outcome.kind === 'redirect') {
    applyCallbackSecurityHeaders(c)
    return c.redirect(outcome.location, 302)
  }
  return renderCallbackPage(c, outcome.status, outcome.page, config, outcome.includeWebAction)
}

function buildSuccessOutcome(
  oauthState: StoredMicrosoftOAuthState,
  syncResult: {
    syncSummary: StoredMicrosoftSyncSummary | null
    syncFailed: boolean
    syncTimedOut: boolean
  },
): CallbackOutcome {
  if (oauthState.returnTo) {
    if (syncResult.syncSummary) {
      return redirectOutcome(oauthState.returnTo, {
        ms_sync: 'ok',
        ms_tasks: syncResult.syncSummary.newTasks,
        ms_lists: syncResult.syncSummary.newLists,
      })
    }
    return redirectOutcome(oauthState.returnTo, {
      ms_sync: syncResult.syncFailed
        ? 'sync_error'
        : 'connected',
    })
  }

  if (syncResult.syncSummary) {
    const detail = syncResult.syncSummary.newTasks > 0
      ? `已连接微软 To Do，并同步了 ${syncResult.syncSummary.newTasks} 条新增待办${syncResult.syncSummary.newLists > 0
        ? `（含 ${syncResult.syncSummary.newLists} 个新清单）`
        : ''}。`
      : '已连接微软 To Do，目前暂无新增待办。'
    return pageOutcome(200, {
      title: '微软 To Do 绑定并同步成功',
      detail,
      tone: 'success',
      statusLabel: '绑定并同步完成',
      icon: 'check',
      stats: [
        {
          label: '新增待办',
          value: String(syncResult.syncSummary.newTasks),
        },
        {
          label: '新增清单',
          value: String(syncResult.syncSummary.newLists),
        },
      ],
    })
  }

  if (syncResult.syncTimedOut) {
    return pageOutcome(200, {
      title: '微软 To Do 绑定成功',
      detail: '已成功绑定微软 To Do 账号，后台正在同步你的待办数据，稍后返回客户端即可自动刷新。',
      tone: 'success',
      statusLabel: '后台同步中',
      icon: 'cloud',
      hint: '若待办数量较多，首次同步将在后台继续完成，无需停留在当前页面。',
    })
  }

  return pageOutcome(200, {
    title: '微软 To Do 绑定成功',
    detail: syncResult.syncFailed
      ? '已成功绑定微软 To Do 账号，但首次拉取待办遇到网络波动；请返回客户端再点击一次「同步微软」。'
      : '已成功绑定微软 To Do 账号，后续可在各客户端一键同步新增待办。',
    tone: syncResult.syncFailed
      ? 'warning'
      : 'success',
    statusLabel: syncResult.syncFailed
      ? '同步需重试'
      : '绑定成功',
    icon: syncResult.syncFailed
      ? 'alert'
      : 'check',
  })
}

function validateReturnToUrl(raw: unknown, config: ServerConfig): string | null {
  if (raw === undefined || raw === null || raw === '')
    return null
  if (typeof raw !== 'string')
    throw new MicrosoftIntegrationError(400, 'invalid_return_to', '无效的回调跳转地址')
  let parsed: URL
  try {
    parsed = new URL(raw)
  }
  catch {
    throw new MicrosoftIntegrationError(400, 'invalid_return_to', '无效的回调跳转地址')
  }
  if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password)
    throw new MicrosoftIntegrationError(400, 'invalid_return_to', '回调跳转地址必须为安全 HTTP(S) URL')
  const allowedOrigins = new Set<string>(getAllowedWebOrigins(config))
  if (!allowedOrigins.has(parsed.origin))
    throw new MicrosoftIntegrationError(400, 'invalid_return_to', '回调跳转域名不在允许列表中')
  return parsed.toString()
}

function hasMicrosoftStore(
  store: TodoStore & Partial<MicrosoftIntegrationStore>,
): store is TodoStore & MicrosoftIntegrationStore {
  return Boolean(
    store.getMicrosoftConnection
    && store.upsertMicrosoftConnection
    && store.completeMicrosoftOAuthConnection
    && store.deleteMicrosoftConnection
    && store.saveMicrosoftOAuthState
    && store.consumeMicrosoftOAuthState,
  )
}

function formatStatusResponse(
  enabled: boolean,
  conn: StoredMicrosoftConnection | null,
  entitlement?: {
    managedSyncAllowed: boolean
    membershipRequired: boolean
    membershipStatus: MembershipCheckStatus
  },
) {
  return {
    enabled,
    connected: Boolean(conn?.encryptedRefreshToken),
    includeCompleted: conn?.includeCompleted ?? false,
    connectedAt: conn?.connectedAt ?? null,
    lastSyncedAt: conn?.lastSyncedAt ?? null,
    lastSyncSummary: conn?.lastSyncSummary ?? null,
    ...(entitlement
      ? {
          managedSyncAllowed: entitlement.managedSyncAllowed,
          membershipRequired: entitlement.membershipRequired,
          membershipStatus: entitlement.membershipStatus,
        }
      : {}),
  }
}

export function createMicrosoftTodoRoutes(options: CreateMicrosoftTodoRoutesOptions): Hono {
  const app = new Hono()
  const { config, store } = options
  const nowFn = options.now ?? (() => Date.now())
  const syncTimeoutMs = Math.max(0, options.callbackSyncTimeoutMs ?? DEFAULT_CALLBACK_SYNC_TIMEOUT_MS)
  const callbackCache = new Map<string, CallbackCacheEntry>()

  function pruneCallbackCache(nowMs: number): void {
    for (const [key, entry] of callbackCache) {
      if (entry.expiresAt <= nowMs)
        callbackCache.delete(key)
    }
    while (callbackCache.size >= CALLBACK_CACHE_MAX_ENTRIES) {
      const oldestKey = callbackCache.keys().next().value
      if (!oldestKey)
        break
      callbackCache.delete(oldestKey)
    }
  }

  async function requireAuth(c: Context, scope: string): Promise<AuthPrincipal | Response> {
    const token = extractBearerToken(c.req.header('Authorization'))
    if (!token)
      return sendJsonError(c, 401, 'unauthorized', '缺少 Bearer 访问令牌')

    try {
      return await options.authVerifier.verifyAccessToken(token, scope)
    }
    catch (error) {
      if (error instanceof AuthVerificationError)
        return sendJsonError(c, error.status, error.code, error.message)
      return sendJsonError(c, 503, 'auth_unavailable', '认证服务暂不可用')
    }
  }

  function handleRouteError(c: Context, error: unknown): Response | null {
    if (error instanceof MicrosoftIntegrationError)
      return sendJsonError(c, error.status, error.code, error.message)
    if (error instanceof StoreBadRequestError)
      return sendJsonError(c, 400, 'invalid_request', error.message)
    if (error instanceof StoreUnavailableError)
      return sendJsonError(c, 503, 'service_unavailable', error.message)
    return null
  }

  async function readOptionalJsonBody(c: Context, maxBytes = MAX_BODY_BYTES): Promise<Record<string, unknown> | Response> {
    let rawText: string
    try {
      rawText = await readTextWithLimit(c.req.raw, maxBytes)
    }
    catch (error) {
      if (error instanceof BodyTooLargeError)
        return sendJsonError(c, 413, error.code, error.message)
      if (error instanceof InvalidBodyEncodingError)
        return sendJsonError(c, 400, error.code, error.message)
      throw error
    }
    if (!rawText.trim())
      return {}
    let parsed: unknown
    try {
      parsed = JSON.parse(rawText)
    }
    catch {
      return sendJsonError(c, 400, 'invalid_json', '请求体不是有效的 JSON')
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return sendJsonError(c, 400, 'invalid_json', '请求体必须是 JSON 对象')
    return parsed as Record<string, unknown>
  }

  async function requireManagedSyncEntitlement(
    uid: string,
    clientId: string,
    alwaysBypassCache = false,
  ): Promise<{ ok: true, allowAttachments: boolean } | { ok: false, status: 402 | 503, error: string, message: string }> {
    if (!options.entitlementResolver)
      return { ok: true, allowAttachments: true }
    let resolved = await options.entitlementResolver.resolve(uid, clientId, {
      bypassCache: alwaysBypassCache,
    })
    if (!alwaysBypassCache && resolved.membershipStatus === 'inactive')
      resolved = await options.entitlementResolver.resolve(uid, clientId, { bypassCache: true })
    if (resolved.membershipStatus === 'unavailable') {
      return {
        ok: false,
        status: 503,
        error: 'entitlements_unavailable',
        message: '会员状态服务暂不可用，请稍后重试',
      }
    }
    if (!resolved.features.microsoftManagedSync) {
      return {
        ok: false,
        status: 402,
        error: 'membership_required',
        message: '微软 To Do 服务端托管同步为云乐坊会员权益；普通用户可在网页端免费使用单向搬家导入',
      }
    }
    return { ok: true, allowAttachments: resolved.features.microsoftAttachmentImport }
  }

  async function requireAttachmentImportEntitlement(
    uid: string,
    clientId: string,
  ): Promise<{ ok: true } | { ok: false, status: 402 | 503, error: string, message: string }> {
    if (!options.entitlementResolver)
      return { ok: true }
    let resolved = await options.entitlementResolver.resolve(uid, clientId)
    if (resolved.membershipStatus === 'inactive')
      resolved = await options.entitlementResolver.resolve(uid, clientId, { bypassCache: true })
    if (resolved.membershipStatus === 'unavailable') {
      return {
        ok: false,
        status: 503,
        error: 'entitlements_unavailable',
        message: '会员状态服务暂不可用，请稍后重试',
      }
    }
    if (!resolved.features.microsoftAttachmentImport) {
      return {
        ok: false,
        status: 402,
        error: 'membership_required',
        message: '微软 To Do 图片附件转存需要云乐坊会员权益',
      }
    }
    return { ok: true }
  }

  app.get('/status', async (c) => {
    const principalOrResp = await requireAuth(c, 'todos:read')
    if (principalOrResp instanceof Response)
      return principalOrResp

    c.header('Yunle-Todo-Subject', principalOrResp.uid)
    c.header('Cache-Control', 'private, no-store')

    try {
      if (!hasMicrosoftStore(store))
        return c.json(formatStatusResponse(false, null), 200)

      if (!config.msTodoEnabled) {
        const legacyConn = await store.getMicrosoftConnection(principalOrResp.uid)
        return c.json(formatStatusResponse(false, legacyConn), 200)
      }

      const resolvedEntitlement = options.entitlementResolver
        ? await options.entitlementResolver.resolve(principalOrResp.uid, principalOrResp.clientId)
        : null
      const entitlementMeta = resolvedEntitlement && resolvedEntitlement.membershipStatus !== 'not_applicable'
        ? {
            managedSyncAllowed: resolvedEntitlement.features.microsoftManagedSync,
            membershipRequired: resolvedEntitlement.membershipStatus === 'inactive',
            membershipStatus: resolvedEntitlement.membershipStatus,
          }
        : undefined

      const conn = await store.getMicrosoftConnection(principalOrResp.uid)
      return c.json(formatStatusResponse(true, conn, entitlementMeta), 200)
    }
    catch (error) {
      const handled = handleRouteError(c, error)
      if (handled)
        return handled
      throw error
    }
  })

  app.post('/connect', async (c) => {
    const principalOrResp = await requireAuth(c, 'todos:write')
    if (principalOrResp instanceof Response)
      return principalOrResp

    if (!config.msTodoEnabled || !hasMicrosoftStore(store)) {
      return sendJsonError(c, 501, 'microsoft_integration_unavailable', '服务端尚未配置微软 To Do 同步集成')
    }

    const entitlementCheck = await requireManagedSyncEntitlement(principalOrResp.uid, principalOrResp.clientId)
    if (!entitlementCheck.ok)
      return sendJsonError(c, entitlementCheck.status, entitlementCheck.error, entitlementCheck.message)

    const bodyOrResp = await readOptionalJsonBody(c)
    if (bodyOrResp instanceof Response)
      return bodyOrResp

    try {
      const returnTo = validateReturnToUrl(bodyOrResp.returnTo, config)
      const existing = await store.getMicrosoftConnection(principalOrResp.uid)
      const includeCompleted = typeof bodyOrResp.includeCompleted === 'boolean'
        ? bodyOrResp.includeCompleted
        : (existing?.includeCompleted ?? false)
      const autoSync = typeof bodyOrResp.autoSync === 'boolean'
        ? bodyOrResp.autoSync
        : true
      const switchAccount = bodyOrResp.switchAccount === true

      const state = generateToken(32)
      const codeVerifier = generateToken(32)
      const codeChallenge = await sha256Base64Url(codeVerifier)
      const stateHash = await sha256Hex(state)
      const nowMs = nowFn()

      await store.saveMicrosoftOAuthState({
        stateHash,
        uid: principalOrResp.uid,
        codeVerifier,
        returnTo,
        includeCompleted,
        autoSync,
        expiresAt: nowMs + STATE_TTL_MS,
        createdAt: nowMs,
      })

      const authorizeUrl = buildMicrosoftServerAuthorizeUrl(config, {
        state,
        codeChallenge,
        prompt: switchAccount || !existing?.encryptedRefreshToken
          ? 'select_account'
          : null,
      })

      c.header('Yunle-Todo-Subject', principalOrResp.uid)
      c.header('Cache-Control', 'private, no-store')
      return c.json({ authorizeUrl }, 200)
    }
    catch (error) {
      const handled = handleRouteError(c, error)
      if (handled)
        return handled
      throw error
    }
  })

  app.on('HEAD', '/callback', (c) => {
    applyCallbackSecurityHeaders(c)
    return c.body(null, 204)
  })

  app.get('/callback', async (c) => {
    if (c.req.method === 'HEAD' || isPrefetchRequest(c)) {
      applyCallbackSecurityHeaders(c)
      return c.body(null, 204)
    }

    if (!config.msTodoEnabled || !hasMicrosoftStore(store)) {
      return renderCallbackPage(
        c,
        503,
        {
          title: '未启用微软同步',
          detail: '当前服务端尚未配置微软 To Do 集成。',
          tone: 'warning',
          statusLabel: '服务未启用',
          icon: 'alert',
        },
        config,
        false,
      )
    }

    const oauthError = c.req.query('error')?.trim()
    const state = c.req.query('state')?.trim() || ''
    const code = c.req.query('code')?.trim() || ''

    if (!state) {
      return renderCallbackPage(
        c,
        400,
        {
          title: '授权回调无效',
          detail: '缺少状态校验参数，请返回客户端重试。',
          tone: 'danger',
          statusLabel: '参数无效',
          icon: 'alert',
        },
        config,
      )
    }

    const stateHash = await sha256Hex(state)
    const cacheKey = await sha256Hex(`${state}\0${code}\0${oauthError ?? ''}`)
    const nowMs = nowFn()
    const cached = callbackCache.get(cacheKey)
    if (cached) {
      if (nowMs < cached.expiresAt) {
        const outcome = cached.settled ?? await cached.promise
        return renderCallbackOutcome(c, outcome, config)
      }
      callbackCache.delete(cacheKey)
    }

    const expiresAt = nowMs + CALLBACK_CACHE_TTL_MS
    let entry: CallbackCacheEntry

    const setCachedOutcome = (outcome: CallbackOutcome): void => {
      if (callbackCache.get(cacheKey) === entry && nowFn() < entry.expiresAt)
        entry.settled = outcome
    }

    const executeCallbackFlow = async (): Promise<{ cacheable: boolean, outcome: CallbackOutcome }> => {
      let oauthState: StoredMicrosoftOAuthState | null
      try {
        oauthState = await store.consumeMicrosoftOAuthState(stateHash, nowFn())
      }
      catch {
        return {
          cacheable: false,
          outcome: pageOutcome(503, {
            title: '服务暂不可用',
            detail: '读取授权会话失败，请稍后重试。',
            tone: 'danger',
            statusLabel: '服务暂不可用',
            icon: 'alert',
          }),
        }
      }

      if (!oauthState) {
        return {
          cacheable: false,
          outcome: pageOutcome(400, {
            title: '授权会话已过期',
            detail: '本次授权会话已失效或已被使用，请返回客户端重新发起绑定。',
            tone: 'warning',
            statusLabel: '会话已失效',
            icon: 'clock',
            hint: '请在云待办或 Augma 客户端中重新点击「连接微软 To Do」发起绑定；若已完成绑定，可直接返回客户端刷新查看。',
          }),
        }
      }

      if (oauthError) {
        if (oauthState.returnTo) {
          return {
            cacheable: true,
            outcome: redirectOutcome(oauthState.returnTo, {
              ms_sync: oauthError === 'access_denied'
                ? 'cancelled'
                : 'error',
            }),
          }
        }
        const cancelled = oauthError === 'access_denied'
        const message = cancelled
          ? '你已取消微软账号授权，未修改任何待办数据。'
          : `微软授权未完成：${c.req.query('error_description') || oauthError}`
        return {
          cacheable: true,
          outcome: pageOutcome(400, {
            title: cancelled
              ? '已取消微软账号授权'
              : '未能完成绑定',
            detail: message,
            tone: cancelled
              ? 'warning'
              : 'danger',
            statusLabel: cancelled
              ? '已取消授权'
              : '绑定失败',
            icon: cancelled
              ? 'cancel'
              : 'alert',
          }),
        }
      }

      if (!code) {
        if (oauthState.returnTo) {
          return {
            cacheable: true,
            outcome: redirectOutcome(oauthState.returnTo, { ms_sync: 'error' }),
          }
        }
        return {
          cacheable: true,
          outcome: pageOutcome(400, {
            title: '缺少授权码',
            detail: '微软回调未返回有效授权码，请重试。',
            tone: 'danger',
            statusLabel: '缺少授权码',
            icon: 'alert',
          }),
        }
      }

      try {
        const callbackEntitlement = await requireManagedSyncEntitlement(oauthState.uid, 'todo-web', true)
        if (!callbackEntitlement.ok) {
          if (oauthState.returnTo) {
            return {
              cacheable: true,
              outcome: redirectOutcome(oauthState.returnTo, {
                ms_sync: callbackEntitlement.status === 402
                  ? 'membership_required'
                  : 'unavailable',
              }),
            }
          }
          return {
            cacheable: true,
            outcome: pageOutcome(callbackEntitlement.status, {
              title: callbackEntitlement.status === 402
                ? '需要云乐坊会员'
                : '会员状态校验失败',
              detail: callbackEntitlement.message,
              tone: 'warning',
              statusLabel: callbackEntitlement.status === 402
                ? '会员权益受限'
                : '服务暂不可用',
              icon: 'alert',
            }),
          }
        }

        const tokenRes = await exchangeMicrosoftServerCode(
          config,
          { code, codeVerifier: oauthState.codeVerifier },
          options.fetchImpl,
        )
        const refreshToken = tokenRes.refresh_token?.trim()
        if (!refreshToken) {
          throw new MicrosoftIntegrationError(
            502,
            'missing_refresh_token',
            '微软未返回 offline_access 刷新令牌，请确认授权页面勾选了离线访问权限。',
          )
        }

        const encryptedRefreshToken = await encryptSecret(
          refreshToken,
          config.msTodoTokenEncryptionKey,
          oauthState.uid,
        )
        const nowIso = new Date(nowFn()).toISOString()
        const nextConn: StoredMicrosoftConnection = {
          uid: oauthState.uid,
          encryptedRefreshToken,
          includeCompleted: oauthState.includeCompleted,
          listIdMapping: {},
          connectedAt: nowIso,
          lastSyncedAt: null,
          lastSyncSummary: null,
          updatedAt: nowIso,
        }
        const completed = await store.completeMicrosoftOAuthConnection(
          `${MICROSOFT_COMPLETION_LEASE_PREFIX}${stateHash}`,
          nextConn,
          nowFn(),
        )
        if (!completed) {
          throw new MicrosoftIntegrationError(409, 'microsoft_disconnected', '微软授权已在其他操作中断开，请重新发起连接')
        }

        let syncSummary: StoredMicrosoftSyncSummary | null = null
        let syncFailed = false
        let syncTimedOut = false
        const waitUntil = tryGetWaitUntil(c)
        if (oauthState.autoSync) {
          const syncPromise = runServerMicrosoftSync({
            uid: oauthState.uid,
            store,
            config,
            includeCompletedOverride: oauthState.includeCompleted,
            attachmentImporter: callbackEntitlement.allowAttachments
              ? options.attachmentImporter
              : undefined,
            fetchImpl: options.fetchImpl,
            sleep: options.sleep,
            now: options.now,
          })

          let timer: ReturnType<typeof setTimeout> | undefined
          const raceOutcome = await Promise.race([
            syncPromise.then(
              summary => ({ status: 'ok' as const, summary }),
              () => ({ status: 'error' as const }),
            ),
            new Promise<{ status: 'timeout' }>((resolve) => {
              timer = setTimeout(resolve, syncTimeoutMs, { status: 'timeout' })
            }),
          ]).finally(() => {
            if (timer !== undefined)
              clearTimeout(timer)
          })

          if (raceOutcome.status === 'ok') {
            syncSummary = raceOutcome.summary
            if (syncSummary.newTasks > 0 || syncSummary.newLists > 0 || (syncSummary.repairedTasks ?? 0) > 0) {
              options.eventHub?.publish(oauthState.uid, 'import')
              options.onTodosChanged?.(oauthState.uid, waitUntil)
            }
          }
          else if (raceOutcome.status === 'error') {
            syncFailed = true
          }
          else {
            syncTimedOut = true
            const backgroundSync = syncPromise.then(
              (summary) => {
                if (summary.newTasks > 0 || summary.newLists > 0 || (summary.repairedTasks ?? 0) > 0) {
                  options.eventHub?.publish(oauthState.uid, 'import')
                  options.onTodosChanged?.(oauthState.uid, waitUntil)
                }
                setCachedOutcome(buildSuccessOutcome(oauthState, {
                  syncSummary: summary,
                  syncFailed: false,
                  syncTimedOut: false,
                }))
              },
              () => setCachedOutcome(buildSuccessOutcome(oauthState, {
                syncSummary: null,
                syncFailed: true,
                syncTimedOut: false,
              })),
            )
            if (waitUntil)
              waitUntil(backgroundSync)
          }
        }

        return {
          cacheable: true,
          outcome: buildSuccessOutcome(oauthState, {
            syncSummary,
            syncFailed,
            syncTimedOut,
          }),
        }
      }
      catch (error) {
        if (oauthState.returnTo) {
          return {
            cacheable: true,
            outcome: redirectOutcome(oauthState.returnTo, { ms_sync: 'error' }),
          }
        }
        const message = error instanceof Error
          ? error.message
          : '完成微软授权绑定失败，请返回客户端重试。'
        return {
          cacheable: true,
          outcome: pageOutcome(502, {
            title: '微软 To Do 绑定失败',
            detail: message,
            tone: 'danger',
            statusLabel: '绑定失败',
            icon: 'alert',
          }),
        }
      }
    }

    pruneCallbackCache(nowMs)
    const promise = executeCallbackFlow()
      .then((result) => {
        if (result.cacheable)
          setCachedOutcome(result.outcome)
        else if (callbackCache.get(cacheKey) === entry)
          callbackCache.delete(cacheKey)
        return result.outcome
      })
      .catch((error) => {
        if (callbackCache.get(cacheKey) === entry)
          callbackCache.delete(cacheKey)
        throw error
      })
    entry = { expiresAt, promise }
    callbackCache.set(cacheKey, entry)

    const outcome = await promise
    return renderCallbackOutcome(c, outcome, config)
  })

  app.post('/sync', async (c) => {
    const principalOrResp = await requireAuth(c, 'todos:write')
    if (principalOrResp instanceof Response)
      return principalOrResp

    if (!config.msTodoEnabled || !hasMicrosoftStore(store)) {
      return sendJsonError(c, 501, 'microsoft_integration_unavailable', '服务端尚未配置微软 To Do 同步集成')
    }

    const entitlementCheck = await requireManagedSyncEntitlement(principalOrResp.uid, principalOrResp.clientId)
    if (!entitlementCheck.ok)
      return sendJsonError(c, entitlementCheck.status, entitlementCheck.error, entitlementCheck.message)

    const bodyOrResp = await readOptionalJsonBody(c)
    if (bodyOrResp instanceof Response)
      return bodyOrResp

    const includeCompletedOverride = typeof bodyOrResp.includeCompleted === 'boolean'
      ? bodyOrResp.includeCompleted
      : undefined

    try {
      const summary = await runServerMicrosoftSync({
        uid: principalOrResp.uid,
        store,
        config,
        includeCompletedOverride,
        attachmentImporter: entitlementCheck.allowAttachments && options.attachmentImporter
          ? {
              ...options.attachmentImporter,
              clientId: principalOrResp.clientId,
            }
          : undefined,
        fetchImpl: options.fetchImpl,
        sleep: options.sleep,
        now: options.now,
      })
      if (summary.newTasks > 0 || summary.newLists > 0 || (summary.repairedTasks ?? 0) > 0) {
        options.eventHub?.publish(principalOrResp.uid, 'import')
        options.onTodosChanged?.(principalOrResp.uid, tryGetWaitUntil(c))
      }
      c.header('Yunle-Todo-Subject', principalOrResp.uid)
      c.header('Cache-Control', 'private, no-store')
      return c.json(summary, 200)
    }
    catch (error) {
      const handled = handleRouteError(c, error)
      if (handled)
        return handled
      throw error
    }
  })

  app.patch('/preferences', async (c) => {
    const principalOrResp = await requireAuth(c, 'todos:write')
    if (principalOrResp instanceof Response)
      return principalOrResp

    if (!config.msTodoEnabled || !hasMicrosoftStore(store)) {
      return sendJsonError(c, 501, 'microsoft_integration_unavailable', '服务端尚未配置微软 To Do 同步集成')
    }

    const bodyOrResp = await readOptionalJsonBody(c)
    if (bodyOrResp instanceof Response)
      return bodyOrResp

    if (typeof bodyOrResp.includeCompleted !== 'boolean') {
      return sendJsonError(c, 400, 'invalid_preferences', 'includeCompleted 必须是布尔值')
    }

    try {
      const resolvedEntitlement = options.entitlementResolver
        ? await options.entitlementResolver.resolve(principalOrResp.uid, principalOrResp.clientId)
        : null
      const entitlementMeta = resolvedEntitlement && resolvedEntitlement.membershipStatus !== 'not_applicable'
        ? {
            managedSyncAllowed: resolvedEntitlement.features.microsoftManagedSync,
            membershipRequired: resolvedEntitlement.membershipStatus === 'inactive',
            membershipStatus: resolvedEntitlement.membershipStatus,
          }
        : undefined

      const nowIso = new Date(nowFn()).toISOString()
      const existing = await store.getMicrosoftConnection(principalOrResp.uid)
      const next: StoredMicrosoftConnection = {
        uid: principalOrResp.uid,
        encryptedRefreshToken: existing?.encryptedRefreshToken ?? null,
        includeCompleted: bodyOrResp.includeCompleted,
        listIdMapping: existing?.listIdMapping ?? {},
        connectedAt: existing?.connectedAt ?? null,
        lastSyncedAt: existing?.lastSyncedAt ?? null,
        lastSyncSummary: existing?.lastSyncSummary ?? null,
        updatedAt: nowIso,
      }
      if (existing?.encryptedRefreshToken && store.updateMicrosoftConnectionIfConnected) {
        const updated = await store.updateMicrosoftConnectionIfConnected(next, existing.connectedAt)
        if (!updated) {
          c.header('Yunle-Todo-Subject', principalOrResp.uid)
          c.header('Cache-Control', 'private, no-store')
          return c.json(formatStatusResponse(true, null, entitlementMeta), 200)
        }
      }
      else if (existing) {
        await store.upsertMicrosoftConnection(next)
      }
      c.header('Yunle-Todo-Subject', principalOrResp.uid)
      c.header('Cache-Control', 'private, no-store')
      return c.json(formatStatusResponse(true, existing ? next : null, entitlementMeta), 200)
    }
    catch (error) {
      const handled = handleRouteError(c, error)
      if (handled)
        return handled
      throw error
    }
  })

  app.post('/transfer-attachments', async (c) => {
    const principalOrResp = await requireAuth(c, 'todos:write')
    if (principalOrResp instanceof Response)
      return principalOrResp

    if (!options.attachmentImporter) {
      return sendJsonError(c, 501, 'attachments_unavailable', '当前服务端未启用图片附件云端存储')
    }

    const entitlementCheck = await requireAttachmentImportEntitlement(principalOrResp.uid, principalOrResp.clientId)
    if (!entitlementCheck.ok)
      return sendJsonError(c, entitlementCheck.status, entitlementCheck.error, entitlementCheck.message)

    const bodyOrResp = await readOptionalJsonBody(c, MAX_TRANSFER_BODY_BYTES)
    if (bodyOrResp instanceof Response)
      return bodyOrResp

    const rawToken = typeof bodyOrResp.msAccessToken === 'string'
      ? bodyOrResp.msAccessToken.trim()
      : ''
    if (!rawToken || rawToken.length > 8192) {
      return sendJsonError(c, 400, 'invalid_token', '缺少有效的微软 Graph 访问令牌')
    }

    if (!Array.isArray(bodyOrResp.items) || bodyOrResp.items.length === 0 || bodyOrResp.items.length > MAX_TRANSFER_ITEMS) {
      return sendJsonError(c, 400, 'invalid_items', `items 必须为 1-${MAX_TRANSFER_ITEMS} 条附件转存任务数组`)
    }

    const items: MsAttachmentImportTarget[] = []
    for (const rawItem of bodyOrResp.items) {
      if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
        return sendJsonError(c, 400, 'invalid_items', 'items 包含无效的条目对象')
      }
      const record = rawItem as Record<string, unknown>
      const targetTaskId = typeof record.targetTaskId === 'string'
        ? record.targetTaskId.trim().toLowerCase()
        : ''
      const msListId = typeof record.msListId === 'string'
        ? record.msListId.trim()
        : ''
      const msTaskId = typeof record.msTaskId === 'string'
        ? record.msTaskId.trim()
        : ''
      const taskTitle = typeof record.taskTitle === 'string' && record.taskTitle.trim()
        ? record.taskTitle.trim().slice(0, 120)
        : undefined
      if (
        !UUID_RE.test(targetTaskId)
        || !msListId
        || msListId.length > 512
        || !msTaskId
        || msTaskId.length > 512
      ) {
        return sendJsonError(c, 400, 'invalid_items', '附件转存条目缺少有效 targetTaskId / msListId / msTaskId')
      }
      items.push({
        targetTaskId,
        msListId,
        msTaskId,
        ...(taskTitle
          ? { taskTitle }
          : {}),
      })
    }

    try {
      const report = await transferMicrosoftAttachmentsWithToken({
        uid: principalOrResp.uid,
        msAccessToken: rawToken,
        items,
        store,
        config,
        attachmentImporter: {
          ...options.attachmentImporter,
          clientId: principalOrResp.clientId,
        },
        fetchImpl: options.fetchImpl,
        sleep: options.sleep,
        now: options.now,
      })
      if (report.importedCount > 0) {
        options.eventHub?.publish(principalOrResp.uid, 'import')
        options.onTodosChanged?.(principalOrResp.uid, tryGetWaitUntil(c))
      }
      c.header('Yunle-Todo-Subject', principalOrResp.uid)
      c.header('Cache-Control', 'private, no-store')
      return c.json(report, 200)
    }
    catch (error) {
      const handled = handleRouteError(c, error)
      if (handled)
        return handled
      throw error
    }
  })

  app.post('/repair-timestamps', async (c) => {
    const principalOrResp = await requireAuth(c, 'todos:write')
    if (principalOrResp instanceof Response)
      return principalOrResp

    if (!store.repairRecordTimestamps) {
      return sendJsonError(c, 501, 'timestamp_repair_unavailable', '当前存储后端不支持时间戳回填')
    }

    const bodyOrResp = await readOptionalJsonBody(c, MAX_TRANSFER_BODY_BYTES)
    if (bodyOrResp instanceof Response)
      return bodyOrResp

    const rawToken = typeof bodyOrResp.msAccessToken === 'string'
      ? bodyOrResp.msAccessToken.trim()
      : ''
    if (!rawToken || rawToken.length > 8192) {
      return sendJsonError(c, 400, 'invalid_token', '缺少有效的微软 Graph 访问令牌')
    }

    if (!Array.isArray(bodyOrResp.msListIds) || bodyOrResp.msListIds.length === 0 || bodyOrResp.msListIds.length > MAX_REPAIR_LIST_IDS) {
      return sendJsonError(c, 400, 'invalid_list_ids', `msListIds 必须为 1-${MAX_REPAIR_LIST_IDS} 个清单 ID 数组`)
    }

    const msListIds: string[] = []
    for (const rawId of bodyOrResp.msListIds) {
      if (typeof rawId !== 'string' || !rawId.trim() || rawId.trim().length > 512) {
        return sendJsonError(c, 400, 'invalid_list_ids', 'msListIds 包含无效的清单 ID')
      }
      msListIds.push(rawId.trim())
    }

    try {
      const report = await repairMicrosoftTimestampsWithToken({
        uid: principalOrResp.uid,
        msAccessToken: rawToken,
        msListIds,
        store,
        config,
        fetchImpl: options.fetchImpl,
        sleep: options.sleep,
        now: options.now,
      })
      if (report.repairedCount > 0) {
        options.eventHub?.publish(principalOrResp.uid, 'import')
        options.onTodosChanged?.(principalOrResp.uid, tryGetWaitUntil(c))
      }
      c.header('Yunle-Todo-Subject', principalOrResp.uid)
      c.header('Cache-Control', 'private, no-store')
      return c.json(report, 200)
    }
    catch (error) {
      const handled = handleRouteError(c, error)
      if (handled)
        return handled
      throw error
    }
  })

  app.delete('/', async (c) => {
    const principalOrResp = await requireAuth(c, 'todos:write')
    if (principalOrResp instanceof Response)
      return principalOrResp

    if (!hasMicrosoftStore(store)) {
      return sendJsonError(c, 501, 'microsoft_integration_unavailable', '当前存储后端不支持微软 To Do 集成记录清理')
    }

    try {
      await store.deleteMicrosoftConnection(principalOrResp.uid)
      c.header('Yunle-Todo-Subject', principalOrResp.uid)
      c.header('Cache-Control', 'private, no-store')
      return c.json({ ok: true }, 200)
    }
    catch (error) {
      const handled = handleRouteError(c, error)
      if (handled)
        return handled
      throw error
    }
  })

  return app
}
