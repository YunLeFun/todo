import type { AuthConfig, CredentialStore, StoredSession } from './types.js'
import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import process from 'node:process'
import {
  buildProfileKey,
  bumpProfileGeneration,
  getProfileGenerationPath,
  getRefreshLockPath,
  readProfileGeneration,
  withFileLock,
} from './storage.js'
import {
  DEFAULT_API_ORIGIN,
  DEFAULT_AUTH_ORIGIN,
  DEFAULT_CLIENT_ID,
  DEFAULT_REDIRECT_URI,
  DEFAULT_SCOPE,
  YunleTodoError,
} from './types.js'
import { normalizeOrigin, validateLoopbackRedirectUri } from './validation.js'

const EXPIRY_SKEW_MS = 30_000
const DEFAULT_LOGIN_TIMEOUT_MS = 180_000

const ADMISSION_ERROR_CODES = new Set([
  'PHONE_VERIFICATION_REQUIRED',
  'ADMISSION_INCONSISTENT',
  'ACCOUNT_DISABLED',
  'ACCESS_DENIED',
])

export function resolveAuthConfig(overrides: Partial<AuthConfig> = {}, env: NodeJS.ProcessEnv = process.env): AuthConfig {
  const authOrigin = normalizeOrigin(
    overrides.authOrigin || env.YLF_TODO_AUTH_ORIGIN || DEFAULT_AUTH_ORIGIN,
    'authOrigin',
  )
  const apiOrigin = normalizeOrigin(
    overrides.apiOrigin || env.YLF_TODO_API_ORIGIN || DEFAULT_API_ORIGIN,
    'apiOrigin',
  )
  const clientId = (overrides.clientId || env.YLF_TODO_CLIENT_ID || DEFAULT_CLIENT_ID).trim()
  if (!clientId)
    throw new YunleTodoError(400, 'invalid_client_id', 'clientId 不能为空')
  const redirectUri = (overrides.redirectUri || env.YLF_TODO_REDIRECT_URI || DEFAULT_REDIRECT_URI).trim()
  validateLoopbackRedirectUri(redirectUri)
  const scope = (overrides.scope || DEFAULT_SCOPE).trim()
  return {
    authOrigin,
    apiOrigin,
    clientId,
    redirectUri,
    scope,
  }
}

export function expectedIssuerForAuthOrigin(authOrigin: string): string {
  return `${normalizeOrigin(authOrigin, 'authOrigin')}/api/auth`
}

export function generatePkcePair(): { codeVerifier: string, codeChallenge: string } {
  const codeVerifier = randomBytes(32).toString('base64url')
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url')
  return { codeVerifier, codeChallenge }
}

export function buildAuthorizeUrl(input: {
  config: AuthConfig
  state: string
  codeChallenge: string
  force?: boolean
}): string {
  const url = new URL('/api/auth/oauth2/authorize', input.config.authOrigin)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', input.config.clientId)
  url.searchParams.set('redirect_uri', input.config.redirectUri)
  url.searchParams.set('resource', input.config.apiOrigin)
  url.searchParams.set('scope', input.config.scope ?? DEFAULT_SCOPE)
  url.searchParams.set('state', input.state)
  url.searchParams.set('code_challenge', input.codeChallenge)
  url.searchParams.set('code_challenge_method', 'S256')
  url.searchParams.set('prompt', input.force ? 'login consent select_account' : 'consent')
  return url.toString()
}

function safeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length)
    return false
  return timingSafeEqual(bufA, bufB)
}

function getUniqueParam(params: URLSearchParams, name: string): string | null {
  const values = params.getAll(name)
  if (values.length === 0)
    return null
  if (values.length > 1)
    throw new YunleTodoError(400, 'invalid_callback', `回调参数 ${name} 重复`)
  return values[0]
}

export function validateOAuthCallback(input: {
  requestUrl: string
  redirectUri: string
  expectedState: string
  expectedIssuer: string
}): { code: string } {
  const expectedUrl = validateLoopbackRedirectUri(input.redirectUri)
  const incoming = new URL(input.requestUrl, expectedUrl.origin)
  if (incoming.pathname !== expectedUrl.pathname)
    throw new YunleTodoError(404, 'callback_path_mismatch', '回调路径不匹配')

  const params = incoming.searchParams
  // Establish that the callback belongs to this active login BEFORE rejecting malformed payloads.
  const state = getUniqueParam(params, 'state')
  if (!state || !safeEqualStrings(state, input.expectedState))
    throw new YunleTodoError(400, 'invalid_state', 'OAuth state 校验失败')

  const code = getUniqueParam(params, 'code')
  const error = getUniqueParam(params, 'error')
  const errorDescription = getUniqueParam(params, 'error_description')
  const iss = getUniqueParam(params, 'iss')

  if (code !== null && error !== null)
    throw new YunleTodoError(400, 'invalid_callback', '回调不能同时包含 code 与 error')
  if (code === null && error === null)
    throw new YunleTodoError(400, 'invalid_callback', '回调缺少 code 或 error 参数')

  // RFC 9207 §2.4: verify issuer strictly.
  const normalizedExpectedIss = input.expectedIssuer.replace(/\/+$/, '')
  if (!iss || iss.replace(/\/+$/, '') !== normalizedExpectedIss)
    throw new YunleTodoError(400, 'invalid_issuer', 'OAuth 签发方 (iss) 校验失败')

  if (error !== null) {
    const codeName = ADMISSION_ERROR_CODES.has(error)
      ? error
      : error
    throw new YunleTodoError(403, codeName, errorDescription || `授权失败: ${error}`)
  }

  if (!code?.trim())
    throw new YunleTodoError(400, 'invalid_callback', '回调中的授权码为空')

  return {
    code: code.trim(),
  }
}

interface TokenResponseBody {
  access_token?: string
  refresh_token?: string
  expires_in?: number
  scope?: string
  error?: string
  error_description?: string
}

function parseTokenError(status: number, body: TokenResponseBody | null): YunleTodoError {
  const errCode = body?.error || (status === 401
    ? 'invalid_token'
    : status === 403
      ? 'ACCESS_DENIED'
      : 'token_error')
  if (status === 403 && ADMISSION_ERROR_CODES.has(errCode)) {
    const msg = errCode === 'PHONE_VERIFICATION_REQUIRED'
      ? '请先在云乐坊账号中心绑定并验证手机号后再试'
      : errCode === 'ADMISSION_INCONSISTENT'
        ? '账号验证记录异常，请核对账号验证状态'
        : errCode === 'ACCOUNT_DISABLED'
          ? '当前账号已被停用，请查看账号状态'
          : (body?.error_description || '当前账号无权访问云待办，可切换账号或联系管理员')
    return new YunleTodoError(403, errCode, msg)
  }
  return new YunleTodoError(status, errCode, body?.error_description || `令牌请求失败 (${status}: ${errCode})`)
}

export async function exchangeAuthorizationCode(input: {
  config: AuthConfig
  code: string
  codeVerifier: string
  fetchImpl?: typeof fetch
}): Promise<{ accessToken: string, refreshToken: string, expiresAt: number, scope: string }> {
  const fetchFn = input.fetchImpl ?? fetch
  const tokenUrl = new URL('/api/auth/oauth2/token', input.config.authOrigin).toString()
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: input.config.clientId,
    redirect_uri: input.config.redirectUri,
    resource: input.config.apiOrigin,
    code: input.code,
    code_verifier: input.codeVerifier,
  })
  const res = await fetchFn(tokenUrl, {
    method: 'POST',
    redirect: 'error',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Accept': 'application/json',
    },
    body: body.toString(),
    signal: AbortSignal.timeout(15_000),
  })
  const json = await res.json().catch(() => null) as TokenResponseBody | null
  if (!res.ok)
    throw parseTokenError(res.status, json)
  if (!json?.access_token || !json?.refresh_token)
    throw new YunleTodoError(502, 'invalid_token_response', '令牌响应缺少 access_token 或 refresh_token')
  const expiresInSec = typeof json.expires_in === 'number' && Number.isFinite(json.expires_in) && json.expires_in > 0
    ? json.expires_in
    : 300
  return {
    accessToken: json.access_token,
    refreshToken: json.refresh_token,
    expiresAt: Date.now() + expiresInSec * 1000,
    scope: json.scope || input.config.scope || DEFAULT_SCOPE,
  }
}

export async function verifyAuthoritativeSubject(input: {
  apiOrigin: string
  accessToken: string
  fetchImpl?: typeof fetch
}): Promise<string> {
  const fetchFn = input.fetchImpl ?? fetch
  const url = new URL('/v1/todos/sync?cursor=0&limit=1', input.apiOrigin).toString()
  const res = await fetchFn(url, {
    method: 'GET',
    redirect: 'error',
    headers: {
      Authorization: `Bearer ${input.accessToken}`,
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(15_000),
  })
  if (!res.ok) {
    const body = await res.json().catch(() => null) as { error?: string, message?: string } | null
    throw new YunleTodoError(
      res.status,
      body?.error || 'subject_verification_failed',
      body?.message || `主体校验失败 (${res.status})`,
    )
  }
  const uid = res.headers.get('Yunle-Todo-Subject')?.trim()
  if (!uid)
    throw new YunleTodoError(502, 'missing_subject_header', '同步服务未返回 Yunle-Todo-Subject 响应头')
  return uid
}

export function openBrowser(url: string): void {
  const platform = process.platform
  const cmd = platform === 'darwin'
    ? 'open'
    : platform === 'win32'
      ? 'rundll32'
      : 'xdg-open'
  // On Windows, rundll32 url.dll,FileProtocolHandler passes the URL literally without cmd.exe parsing `&`.
  const args = platform === 'win32'
    ? ['url.dll,FileProtocolHandler', url]
    : [url]
  execFile(cmd, args, () => {
    // Best effort; the URL is always printed to stderr/stdout as fallback.
  })
}

function escapeHtml(text: string): string {
  return text.replace(/[<>&"']/g, c => ({
    '<': '&lt;',
    '>': '&gt;',
    '&': '&amp;',
    '"': '&quot;',
    '\'': '&#39;',
  }[c]!))
}

function renderCallbackPage(input: {
  ok: boolean
  title: string
  message: string
  detail?: string
}): string {
  const title = escapeHtml(input.title)
  const message = escapeHtml(input.message)
  const detailHtml = input.detail
    ? `<p class="detail">${escapeHtml(input.detail)}</p>`
    : ''
  const iconSvg = input.ok
    ? '<svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>'
    : '<svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>'
  const badgeClass = input.ok
    ? 'badge ok'
    : 'badge err'
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>
:root{color-scheme:light dark;--bg:#f5f7fb;--card:#ffffff;--border:rgba(15,23,42,.08);--text:#0f172a;--muted:#475569;--subtle:#64748b;--ok-bg:#dcfce7;--ok-fg:#15803d;--err-bg:#fee2e2;--err-fg:#b91c1c;--shadow:0 20px 45px -24px rgba(15,23,42,.22),0 4px 12px -4px rgba(15,23,42,.06)}
@media (prefers-color-scheme:dark){:root{--bg:#0b1120;--card:#111827;--border:rgba(255,255,255,.1);--text:#f1f5f9;--muted:#cbd5e1;--subtle:#94a3b8;--ok-bg:rgba(22,163,74,.2);--ok-fg:#4ade80;--err-bg:rgba(220,38,38,.2);--err-fg:#f87171;--shadow:0 24px 54px -20px rgba(0,0,0,.65)}}
*{box-sizing:border-box}
html,body{margin:0;height:100%}
body{display:grid;place-items:center;padding:24px;background:var(--bg);color:var(--text);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",system-ui,sans-serif;-webkit-font-smoothing:antialiased}
.card{width:min(100%,420px);padding:36px 32px;border-radius:20px;border:1px solid var(--border);background:var(--card);box-shadow:var(--shadow);text-align:center}
.badge{display:inline-flex;align-items:center;justify-content:center;width:56px;height:56px;margin-bottom:20px;border-radius:999px}
.badge.ok{background:var(--ok-bg);color:var(--ok-fg)}
.badge.err{background:var(--err-bg);color:var(--err-fg)}
h1{margin:0 0 10px;font-size:20px;font-weight:650;letter-spacing:-.01em}
p{margin:0;font-size:14px;line-height:1.6;color:var(--muted)}
.detail{margin-top:14px;padding:10px 12px;border-radius:10px;background:rgba(100,116,139,.1);font-size:12.5px;color:var(--subtle);word-break:break-word}
.brand{margin-top:24px;font-size:12px;color:var(--subtle)}
</style>
</head>
<body>
<main class="card" role="status">
  <div class="${badgeClass}">${iconSvg}</div>
  <h1>${title}</h1>
  <p>${message}</p>
  ${detailHtml}
  <div class="brand">云待办 CLI · ylf-todo</div>
</main>
</body>
</html>`
}

export async function loginWithPkce(options: {
  config: AuthConfig
  store: CredentialStore
  env?: NodeJS.ProcessEnv
  lockPath?: string
  force?: boolean
  open?: boolean
  timeoutMs?: number
  onAuthorizeUrl?: (url: string) => void
  fetchImpl?: typeof fetch
  now?: () => number
}): Promise<StoredSession> {
  const redirectUrl = validateLoopbackRedirectUri(options.config.redirectUri)
  const expectedIssuer = expectedIssuerForAuthOrigin(options.config.authOrigin)
  const profileKey = buildProfileKey(options.config.authOrigin, options.config.apiOrigin, options.config.clientId)
  const lockPath = options.lockPath ?? getRefreshLockPath(profileKey, options.env, options.store)
  const genPath = getProfileGenerationPath(profileKey, options.env, options.store)
  const startGeneration = await withFileLock(lockPath, () => readProfileGeneration(genPath))
  const state = randomBytes(24).toString('base64url')
  const { codeVerifier, codeChallenge } = generatePkcePair()
  const authorizeUrl = buildAuthorizeUrl({
    config: options.config,
    state,
    codeChallenge,
    force: options.force,
  })
  const port = Number(redirectUrl.port)
  const listenHost = redirectUrl.hostname.startsWith('[') && redirectUrl.hostname.endsWith(']')
    ? redirectUrl.hostname.slice(1, -1)
    : redirectUrl.hostname

  const code = await new Promise<string>((resolve, reject) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let cleanup = () => {}
    const server = createServer((req, res) => {
      if (settled) {
        res.statusCode = 409
        res.end('Already handled')
        return
      }
      const reqUrl = new URL(req.url || '/', redirectUrl.origin)
      if (reqUrl.pathname !== redirectUrl.pathname) {
        res.statusCode = 404
        res.setHeader('Content-Type', 'text/plain; charset=utf-8')
        res.end('Not found')
        return
      }
      try {
        const result = validateOAuthCallback({
          requestUrl: req.url || '/',
          redirectUri: options.config.redirectUri,
          expectedState: state,
          expectedIssuer,
        })
        settled = true
        res.statusCode = 200
        res.setHeader('Content-Type', 'text/html; charset=utf-8')
        res.setHeader('Cache-Control', 'no-store')
        res.setHeader('Content-Security-Policy', 'default-src \'none\'; style-src \'unsafe-inline\'')
        res.end(renderCallbackPage({
          ok: true,
          title: '云待办 CLI 授权成功',
          message: '你可以关闭此标签页并返回终端。',
        }))
        cleanup()
        resolve(result.code)
      }
      catch (error) {
        const isUnrelated = error instanceof YunleTodoError
          && (error.code === 'invalid_state' || error.code === 'callback_path_mismatch')
        res.statusCode = 400
        res.setHeader('Content-Type', 'text/html; charset=utf-8')
        res.setHeader('Cache-Control', 'no-store')
        res.setHeader('Content-Security-Policy', 'default-src \'none\'; style-src \'unsafe-inline\'')
        const msg = error instanceof Error
          ? error.message
          : '授权失败'
        res.end(renderCallbackPage({
          ok: false,
          title: isUnrelated
            ? '回调已过期或不匹配'
            : '授权失败',
          message: isUnrelated
            ? '可关闭此旧标签页，当前终端仍在等待最新的授权回调。'
            : '请返回终端查看详情，或重新执行 ylf-todo login。',
          detail: msg,
        }))
        if (isUnrelated) {
          // Keep waiting for the active authorization callback rather than letting a stale tab kill login.
          return
        }
        settled = true
        cleanup()
        reject(error)
      }
    })

    cleanup = () => {
      if (timer)
        clearTimeout(timer)
      server.close()
    }

    timer = setTimeout(() => {
      if (settled)
        return
      settled = true
      cleanup()
      reject(new YunleTodoError(408, 'login_timeout', '等待浏览器授权回调超时，请重新执行 ylf-todo login'))
    }, options.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS)

    server.on('error', (error) => {
      if (settled)
        return
      settled = true
      cleanup()
      const errCode = (error as NodeJS.ErrnoException)?.code
      if (errCode === 'EADDRINUSE') {
        reject(new YunleTodoError(409, 'port_in_use', `回调端口 ${port} 已被占用，请关闭占用进程后重试`))
        return
      }
      reject(error)
    })

    server.listen(port, listenHost, () => {
      options.onAuthorizeUrl?.(authorizeUrl)
      if (options.open !== false)
        openBrowser(authorizeUrl)
    })
  })

  const tokens = await exchangeAuthorizationCode({
    config: options.config,
    code,
    codeVerifier,
    fetchImpl: options.fetchImpl,
  })
  const uid = await verifyAuthoritativeSubject({
    apiOrigin: options.config.apiOrigin,
    accessToken: tokens.accessToken,
    fetchImpl: options.fetchImpl,
  })
  const nowFn = options.now ?? Date.now
  const expiresInMs = Math.max(1_000, tokens.expiresAt - Date.now())
  const session: StoredSession = {
    sessionId: randomUUID(),
    uid,
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    expiresAt: nowFn() + expiresInMs,
    scope: tokens.scope,
    issuer: expectedIssuer,
    authOrigin: options.config.authOrigin,
    apiOrigin: options.config.apiOrigin,
    clientId: options.config.clientId,
  }
  // Serialize login writes with refresh/logout on the same profile lock and reject stale completions.
  await withFileLock(lockPath, async () => {
    const currentGeneration = readProfileGeneration(genPath)
    if (currentGeneration !== startGeneration) {
      throw new YunleTodoError(
        409,
        'session_changed',
        '登录期间已退出或发起新的登录，已放弃写入旧会话',
      )
    }
    bumpProfileGeneration(genPath)
    await options.store.set(profileKey, session)
  })
  return session
}

export async function clearSession(options: {
  config: AuthConfig
  store: CredentialStore
  env?: NodeJS.ProcessEnv
  lockPath?: string
}): Promise<void> {
  const profileKey = buildProfileKey(options.config.authOrigin, options.config.apiOrigin, options.config.clientId)
  const lockPath = options.lockPath ?? getRefreshLockPath(profileKey, options.env, options.store)
  const genPath = getProfileGenerationPath(profileKey, options.env, options.store)
  await withFileLock(lockPath, async () => {
    bumpProfileGeneration(genPath)
    await options.store.delete(profileKey)
  })
}

export interface RefreshOptions {
  config: AuthConfig
  store: CredentialStore
  env?: NodeJS.ProcessEnv
  lockPath?: string
  staleAccessToken?: string
  fetchImpl?: typeof fetch
  now?: () => number
  forceRefresh?: boolean
}

function isTerminalRefreshError(status: number, code: string): boolean {
  if (status === 401 || status === 403)
    return true
  if (status === 400 && code === 'invalid_grant')
    return true
  return false
}

/**
 * Cross-process serialized refresh-token rotation.
 * Re-reads credentials inside the file lock to prevent concurrent CLI invocations from
 * replaying an already-rotated refresh token and revoking the token family.
 */
export async function ensureValidSession(options: RefreshOptions): Promise<StoredSession> {
  const profileKey = buildProfileKey(options.config.authOrigin, options.config.apiOrigin, options.config.clientId)
  const lockPath = options.lockPath ?? getRefreshLockPath(profileKey, options.env, options.store)
  const fetchFn = options.fetchImpl ?? fetch
  const nowFn = options.now ?? Date.now

  return withFileLock(lockPath, async () => {
    const current = await options.store.get(profileKey)
    if (!current)
      throw new YunleTodoError(401, 'not_logged_in', '尚未登录云待办，请先执行 ylf-todo login')
    if (current.requiresReauth || !current.refreshToken) {
      throw new YunleTodoError(
        401,
        'reauth_required',
        current.reauthReason || '登录态已失效，请重新执行 ylf-todo login',
      )
    }

    // If another process rotated the token after the caller saw a 401, reuse it directly.
    if (options.staleAccessToken && current.accessToken !== options.staleAccessToken && current.expiresAt - EXPIRY_SKEW_MS > nowFn())
      return current

    if (!options.forceRefresh && current.expiresAt - EXPIRY_SKEW_MS > nowFn())
      return current

    const sessionIdBefore = current.sessionId
    const tokenUrl = new URL('/api/auth/oauth2/token', options.config.authOrigin).toString()
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: options.config.clientId,
      resource: options.config.apiOrigin,
      refresh_token: current.refreshToken,
    })

    let res: Response
    try {
      res = await fetchFn(tokenUrl, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Accept': 'application/json',
        },
        body: body.toString(),
        signal: AbortSignal.timeout(15_000),
      })
    }
    catch {
      // Transient network error MUST NOT wipe stored credentials.
      throw new YunleTodoError(503, 'auth_unavailable', '刷新访问令牌时网络不可用，已保留现有登录状态，请稍后重试')
    }

    const json = await res.json().catch(() => null) as TokenResponseBody | null
    if (!res.ok) {
      // Never wipe credentials on 5xx / transient failures.
      if (res.status >= 500 || res.status === 429)
        throw new YunleTodoError(res.status, json?.error || 'auth_unavailable', '认证服务暂不可用，已保留现有登录状态，请稍后重试')
      const parsedError = parseTokenError(res.status, json)
      if (isTerminalRefreshError(res.status, parsedError.code)) {
        const latest = await options.store.get(profileKey)
        if (latest && latest.sessionId === sessionIdBefore) {
          await options.store.set(profileKey, {
            ...latest,
            accessToken: '',
            refreshToken: '',
            expiresAt: 0,
            requiresReauth: true,
            reauthReason: parsedError.message,
          })
        }
      }
      throw parsedError
    }

    if (!json?.access_token || !json?.refresh_token)
      throw new YunleTodoError(502, 'invalid_token_response', '刷新令牌响应无效')

    // Guard against logout or account switch occurring while refresh was in flight.
    const latest = await options.store.get(profileKey)
    if (!latest || latest.sessionId !== sessionIdBefore)
      throw new YunleTodoError(409, 'session_changed', '刷新期间登录状态已变更（已退出或切换账号），已放弃写入旧会话')

    const expiresInSec = typeof json.expires_in === 'number' && Number.isFinite(json.expires_in) && json.expires_in > 0
      ? json.expires_in
      : 300
    const next: StoredSession = {
      ...latest,
      accessToken: json.access_token,
      refreshToken: json.refresh_token,
      expiresAt: nowFn() + expiresInSec * 1000,
      scope: json.scope || latest.scope,
      requiresReauth: false,
      reauthReason: undefined,
    }
    await options.store.set(profileKey, next)
    return next
  })
}
