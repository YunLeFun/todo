import type { Context } from 'hono'
import type { AuthPrincipal, AuthVerifier } from '../auth/types.js'
import type { ServerConfig } from '../config.js'
import type { MicrosoftIntegrationStore, StoredMicrosoftConnection, TodoStore } from '../todo/store.js'
import type { MicrosoftAttachmentImporter } from './microsoft-todo.js'
import { Hono } from 'hono'
import { AuthVerificationError } from '../auth/types.js'
import { encryptSecret, generateToken, sha256Base64Url, sha256Hex } from '../crypto.js'
import { BodyTooLargeError, InvalidBodyEncodingError, readTextWithLimit } from '../http-utils.js'
import { StoreBadRequestError, StoreUnavailableError } from '../todo/store.js'
import {
  buildMicrosoftServerAuthorizeUrl,
  exchangeMicrosoftServerCode,
  MicrosoftIntegrationError,
  runServerMicrosoftSync,
} from './microsoft-todo.js'

const MAX_BODY_BYTES = 16 * 1024
const STATE_TTL_MS = 10 * 60 * 1000

export interface CreateMicrosoftTodoRoutesOptions {
  config: ServerConfig
  store: TodoStore & Partial<MicrosoftIntegrationStore>
  authVerifier: AuthVerifier
  attachmentImporter?: MicrosoftAttachmentImporter
  fetchImpl?: typeof fetch
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

function extractBearerToken(headerValue: string | undefined): string | null {
  if (!headerValue)
    return null
  const match = headerValue.match(/^Bearer ([\w.-]{16,8192})$/i)
  return match ? match[1] : null
}

function sendJsonError(
  c: Context,
  status: 400 | 401 | 403 | 409 | 413 | 429 | 501 | 502 | 503,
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

function escapeHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll('\'', '&#39;')
}

function renderCallbackPage(c: Context, status: 200 | 400 | 502 | 503, title: string, detail: string, ok: boolean): Response {
  c.header('Cache-Control', 'no-store')
  c.header('X-Content-Type-Options', 'nosniff')
  c.header('X-Frame-Options', 'DENY')
  c.header('Referrer-Policy', 'no-referrer')
  c.header('Content-Security-Policy', 'default-src \'none\'; style-src \'unsafe-inline\'')

  const badge = ok ? '✓' : '!'
  const badgeColor = ok ? '#15803d' : '#b91c1c'
  const badgeBg = ok ? '#dcfce7' : '#fee2e2'

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${escapeHtml(title)} · 云待办</title>
  <style>
    :root { color-scheme: light dark; }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: #f5f5f7;
      color: #18181b;
      padding: 20px;
    }
    @media (prefers-color-scheme: dark) {
      body { background: #111214; color: #f4f4f5; }
      .card { background: #1b1c1f !important; border-color: #2c2e33 !important; }
      .muted { color: #a1a1aa !important; }
    }
    .card {
      width: min(440px, 100%);
      background: #fff;
      border: 1px solid #e4e4e7;
      border-radius: 16px;
      padding: 28px;
      box-sizing: border-box;
      box-shadow: 0 12px 32px rgba(0,0,0,0.08);
    }
    .badge {
      width: 44px;
      height: 44px;
      border-radius: 12px;
      display: grid;
      place-items: center;
      font-size: 20px;
      font-weight: 700;
      background: ${badgeBg};
      color: ${badgeColor};
      margin-bottom: 16px;
    }
    h1 { margin: 0 0 8px; font-size: 18px; }
    p { margin: 0; font-size: 14px; line-height: 1.6; }
    .muted { color: #52525b; margin-top: 10px; font-size: 13px; }
  </style>
</head>
<body>
  <main class="card">
    <div class="badge">${badge}</div>
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(detail)}</p>
    <p class="muted">现在可以关闭此浏览器标签页，返回云待办 / Augma 客户端继续使用。</p>
  </main>
</body>
</html>`

  return c.html(html, status)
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
  const allowedOrigins = new Set<string>([
    ...config.corsOrigins,
    ...(config.authMode === 'self-hosted'
      ? [config.publicOrigin]
      : []),
  ])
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
    && store.deleteMicrosoftConnection
    && store.saveMicrosoftOAuthState
    && store.consumeMicrosoftOAuthState,
  )
}

function formatStatusResponse(enabled: boolean, conn: StoredMicrosoftConnection | null) {
  return {
    enabled,
    connected: Boolean(enabled && conn?.encryptedRefreshToken),
    includeCompleted: conn?.includeCompleted ?? false,
    connectedAt: conn?.connectedAt ?? null,
    lastSyncedAt: conn?.lastSyncedAt ?? null,
    lastSyncSummary: conn?.lastSyncSummary ?? null,
  }
}

export function createMicrosoftTodoRoutes(options: CreateMicrosoftTodoRoutesOptions): Hono {
  const app = new Hono()
  const { config, store } = options
  const nowFn = options.now ?? (() => Date.now())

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

  async function readOptionalJsonBody(c: Context): Promise<Record<string, unknown> | Response> {
    let rawText: string
    try {
      rawText = await readTextWithLimit(c.req.raw, MAX_BODY_BYTES)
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

  app.get('/status', async (c) => {
    const principalOrResp = await requireAuth(c, 'todos:read')
    if (principalOrResp instanceof Response)
      return principalOrResp

    c.header('Yunle-Todo-Subject', principalOrResp.uid)
    c.header('Cache-Control', 'private, no-store')

    if (!config.msTodoEnabled || !hasMicrosoftStore(store))
      return c.json(formatStatusResponse(false, null), 200)

    try {
      const conn = await store.getMicrosoftConnection(principalOrResp.uid)
      return c.json(formatStatusResponse(true, conn), 200)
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

  app.get('/callback', async (c) => {
    if (!config.msTodoEnabled || !hasMicrosoftStore(store))
      return renderCallbackPage(c, 503, '未启用微软同步', '当前服务端尚未配置微软 To Do 集成。', false)

    const oauthError = c.req.query('error')?.trim()
    const state = c.req.query('state')?.trim() || ''
    const code = c.req.query('code')?.trim() || ''

    if (!state)
      return renderCallbackPage(c, 400, '授权回调无效', '缺少状态校验参数，请返回客户端重试。', false)

    let oauthState
    try {
      oauthState = await store.consumeMicrosoftOAuthState(await sha256Hex(state), nowFn())
    }
    catch {
      return renderCallbackPage(c, 503, '服务暂不可用', '读取授权会话失败，请稍后重试。', false)
    }

    if (!oauthState)
      return renderCallbackPage(c, 400, '授权会话已过期', '本次授权会话已失效或已被使用，请返回客户端重新发起绑定。', false)

    if (oauthError) {
      if (oauthState.returnTo) {
        const redirectUrl = new URL(oauthState.returnTo)
        redirectUrl.searchParams.set('ms_sync', oauthError === 'access_denied'
          ? 'cancelled'
          : 'error')
        return c.redirect(redirectUrl.toString(), 302)
      }
      const message = oauthError === 'access_denied'
        ? '你已取消微软账号授权，未修改任何待办数据。'
        : `微软授权未完成：${c.req.query('error_description') || oauthError}`
      return renderCallbackPage(c, 400, '未能完成绑定', message, false)
    }

    if (!code) {
      if (oauthState.returnTo) {
        const redirectUrl = new URL(oauthState.returnTo)
        redirectUrl.searchParams.set('ms_sync', 'error')
        return c.redirect(redirectUrl.toString(), 302)
      }
      return renderCallbackPage(c, 400, '缺少授权码', '微软回调未返回有效授权码，请重试。', false)
    }

    try {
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
      const existing = await store.getMicrosoftConnection(oauthState.uid)
      await store.upsertMicrosoftConnection({
        uid: oauthState.uid,
        encryptedRefreshToken,
        includeCompleted: oauthState.includeCompleted,
        listIdMapping: existing?.listIdMapping ?? {},
        connectedAt: existing?.connectedAt ?? nowIso,
        lastSyncedAt: existing?.lastSyncedAt ?? null,
        lastSyncSummary: existing?.lastSyncSummary ?? null,
        updatedAt: nowIso,
      })

      let syncSummary = null
      let syncFailed = false
      if (oauthState.autoSync) {
        try {
          syncSummary = await runServerMicrosoftSync({
            uid: oauthState.uid,
            store,
            config,
            includeCompletedOverride: oauthState.includeCompleted,
            attachmentImporter: options.attachmentImporter,
            fetchImpl: options.fetchImpl,
            sleep: options.sleep,
            now: options.now,
          })
        }
        catch {
          syncFailed = true
        }
      }

      if (oauthState.returnTo) {
        const redirectUrl = new URL(oauthState.returnTo)
        if (syncSummary) {
          redirectUrl.searchParams.set('ms_sync', 'ok')
          redirectUrl.searchParams.set('ms_tasks', String(syncSummary.newTasks))
          redirectUrl.searchParams.set('ms_lists', String(syncSummary.newLists))
        }
        else if (syncFailed) {
          redirectUrl.searchParams.set('ms_sync', 'sync_error')
        }
        else {
          redirectUrl.searchParams.set('ms_sync', 'connected')
        }
        return c.redirect(redirectUrl.toString(), 302)
      }

      if (syncSummary) {
        const detail = syncSummary.newTasks > 0
          ? `已连接微软 To Do，并同步了 ${syncSummary.newTasks} 条新增待办${syncSummary.newLists > 0
            ? `（含 ${syncSummary.newLists} 个新清单）`
            : ''}。`
          : '已连接微软 To Do，目前暂无新增待办。'
        return renderCallbackPage(c, 200, '微软 To Do 绑定并同步成功', detail, true)
      }

      const detail = syncFailed
        ? '已成功绑定微软 To Do 账号，但首次拉取待办遇到网络波动；请返回客户端再点击一次「同步微软」。'
        : '已成功绑定微软 To Do 账号，后续可在各客户端一键同步新增待办。'
      return renderCallbackPage(c, 200, '微软 To Do 绑定成功', detail, true)
    }
    catch (error) {
      if (oauthState.returnTo) {
        const redirectUrl = new URL(oauthState.returnTo)
        redirectUrl.searchParams.set('ms_sync', 'error')
        return c.redirect(redirectUrl.toString(), 302)
      }
      const message = error instanceof Error
        ? error.message
        : '完成微软授权绑定失败，请返回客户端重试。'
      return renderCallbackPage(c, 502, '微软 To Do 绑定失败', message, false)
    }
  })

  app.post('/sync', async (c) => {
    const principalOrResp = await requireAuth(c, 'todos:write')
    if (principalOrResp instanceof Response)
      return principalOrResp

    if (!config.msTodoEnabled || !hasMicrosoftStore(store)) {
      return sendJsonError(c, 501, 'microsoft_integration_unavailable', '服务端尚未配置微软 To Do 同步集成')
    }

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
        attachmentImporter: options.attachmentImporter
          ? {
              ...options.attachmentImporter,
              clientId: principalOrResp.clientId,
            }
          : undefined,
        fetchImpl: options.fetchImpl,
        sleep: options.sleep,
        now: options.now,
      })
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
      await store.upsertMicrosoftConnection(next)
      c.header('Yunle-Todo-Subject', principalOrResp.uid)
      c.header('Cache-Control', 'private, no-store')
      return c.json(formatStatusResponse(true, next), 200)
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

    if (!config.msTodoEnabled || !hasMicrosoftStore(store)) {
      return sendJsonError(c, 501, 'microsoft_integration_unavailable', '服务端尚未配置微软 To Do 同步集成')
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
