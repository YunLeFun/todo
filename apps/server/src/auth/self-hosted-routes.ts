import type { Context } from 'hono'
import type { OAuthClientRegistration, ServerConfig } from '../config.js'
import type { AuthStore } from '../todo/store.js'
import { Hono } from 'hono'
import { getCookie, setCookie } from 'hono/cookie'
import { SignJWT } from 'jose'
import {
  constantTimeEqualString,
  generateToken,
  hashPassword,
  sha256Base64Url,
  sha256Hex,
  verifyPassword,
} from '../crypto.js'
import { BodyTooLargeError, parseUrlEncodedBodyWithLimit } from '../http-utils.js'
import { renderAccountPage, renderAuthErrorPage, renderConsentPage, renderLoginPage } from './html.js'
import { createSelfHostedAuthVerifier } from './self-hosted-verifier.js'
import { AuthVerificationError } from './types.js'

const AUTH_SESSION_COOKIE = 'yunle_todo_auth_sid'
const ACCOUNT_CSRF_COOKIE = 'yunle_todo_acc_csrf'
const PROFILE_VERSION_COOKIE = 'ylf_profile_v'
const PROFILE_VERSION_TTL_SECONDS = 30 * 24 * 3600
const SESSION_TTL_MS = 14 * 24 * 3600 * 1000
const TX_TTL_MS = 10 * 60 * 1000
const CODE_TTL_MS = 120 * 1000
const REFRESH_TTL_MS = 30 * 24 * 3600 * 1000
const ACCESS_TTL_SECONDS = 900
const MAX_FORM_BODY_BYTES = 16 * 1024
const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{1,31}$/

const textEncoder = new TextEncoder()

function resolveFormActionTarget(redirectUri?: string): string | null {
  if (!redirectUri)
    return null
  try {
    const url = new URL(redirectUri)
    if (url.protocol === 'http:' || url.protocol === 'https:')
      return url.origin
    return url.protocol
  }
  catch {
    return null
  }
}

function applyAuthHtmlHeaders(c: Context, allowedRedirectUri?: string): void {
  const extraTarget = resolveFormActionTarget(allowedRedirectUri)
  const formAction = extraTarget
    ? `form-action 'self' ${extraTarget}`
    : 'form-action \'self\''
  c.header('Content-Security-Policy', `default-src 'none'; style-src 'unsafe-inline'; ${formAction}; frame-ancestors 'none'; base-uri 'none'`)
  c.header('X-Frame-Options', 'DENY')
  c.header('X-Content-Type-Options', 'nosniff')
  // Form pages must allow same-origin Origin header on POST submissions (no-referrer yields Origin: null).
  c.header('Referrer-Policy', 'same-origin')
  c.header('Cache-Control', 'no-store')
}

function appendRedirectParams(baseUri: string, params: Record<string, string>): string {
  const url = new URL(baseUri)
  for (const [key, value] of Object.entries(params))
    url.searchParams.set(key, value)
  return url.toString()
}

function getClientIpBucket(c: Context, config: ServerConfig, prefix: string): string {
  if (config.trustProxy) {
    const forwarded = c.req.header('cf-connecting-ip')
      || c.req.header('x-forwarded-for')?.split(',')[0]?.trim()
    if (forwarded)
      return `${prefix}:${forwarded}`
  }
  // Cloudflare Workers edge-injected connecting IP (present only when cf property exists or CF header in Worker runtime)
  const cfHeader = c.req.header('cf-connecting-ip')
  const incomingSocketIp = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket?.remoteAddress
  const ip = incomingSocketIp || cfHeader || 'local'
  return `${prefix}:${ip}`
}

function isSameOriginPost(c: Context, expectedOrigin: string): boolean {
  const origin = c.req.header('Origin')
  if (origin)
    return origin === expectedOrigin
  const secFetchSite = c.req.header('Sec-Fetch-Site')
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none')
    return false
  return true
}

/**
 * Create built-in single-user / family OAuth2 S256 PKCE routes under `/api/auth`.
 */
export function createSelfHostedAuthRoutes(options: {
  config: ServerConfig
  store: AuthStore
  now?: () => number
}): Hono {
  const { config, store } = options
  const now = options.now ?? (() => Date.now())
  const issuer = `${config.authOrigin}/api/auth`
  const secretKey = textEncoder.encode(config.jwtSecret)
  const verifier = createSelfHostedAuthVerifier({
    authOrigin: config.authOrigin,
    todoResource: config.todoResource,
    jwtSecret: config.jwtSecret,
    now: options.now,
    getUserAuthState: async (uid) => {
      const user = await store.findUserById(uid)
      return user
        ? { disabled: user.disabledAt !== null, authVersion: user.authVersion }
        : null
    },
  })

  const clientsById = new Map<string, OAuthClientRegistration>(
    config.registeredClients.map(client => [client.clientId, client]),
  )

  let adminReadyPromise: Promise<void> | null = null
  async function ensureAdminBootstrapped(): Promise<void> {
    if (!adminReadyPromise) {
      adminReadyPromise = (async () => {
        if (!config.adminPasswordHash && !config.adminPassword)
          return
        await store.ensureAdminUser({
          username: config.adminUsername,
          resolveInitialHash: async () => config.adminPasswordHash || hashPassword(config.adminPassword),
          resetToken: config.adminPasswordResetToken || undefined,
          resolveResetHash: config.adminPasswordResetToken
            ? async () => config.adminPasswordHash || hashPassword(config.adminPassword)
            : undefined,
          nowMs: now(),
        })
      })().catch((err) => {
        adminReadyPromise = null
        throw err
      })
    }
    return adminReadyPromise
  }

  function setHttpOnlySessionCookie(c: Context, rawSessionId: string): void {
    const isSecure = config.authOrigin.startsWith('https://')
    setCookie(c, AUTH_SESSION_COOKIE, rawSessionId, {
      httpOnly: true,
      sameSite: 'Lax',
      secure: isSecure,
      path: '/api/auth',
      maxAge: Math.floor(SESSION_TTL_MS / 1000),
    })
  }

  function clearSessionCookie(c: Context): void {
    const isSecure = config.authOrigin.startsWith('https://')
    setCookie(c, AUTH_SESSION_COOKIE, '', {
      httpOnly: true,
      sameSite: 'Lax',
      secure: isSecure,
      path: '/api/auth',
      maxAge: 0,
    })
  }

  function setProfileVersionCookie(c: Context, versionMs: number): void {
    const isSecure = config.authOrigin.startsWith('https://')
    setCookie(c, PROFILE_VERSION_COOKIE, String(versionMs), {
      httpOnly: false,
      sameSite: 'Lax',
      secure: isSecure,
      path: '/',
      maxAge: PROFILE_VERSION_TTL_SECONDS,
    })
  }

  async function resolveCurrentSession(c: Context): Promise<{ sessionHash: string, uid: string } | null> {
    const rawSid = getCookie(c, AUTH_SESSION_COOKIE)
    if (!rawSid)
      return null
    const sessionHash = await sha256Hex(rawSid)
    const session = await store.getAuthSession(sessionHash, now())
    if (!session)
      return null
    return { sessionHash, uid: session.uid }
  }

  async function issueCodeRedirect(c: Context, params: {
    uid: string
    authVersion: number
    clientId: string
    redirectUri: string
    resource: string
    scope: string
    state: string
    nonce: string
    codeChallenge: string
  }): Promise<Response> {
    const rawCode = generateToken(32)
    const codeHash = await sha256Hex(rawCode)
    const ts = now()
    const saved = await store.saveOAuthCode({
      codeHash,
      uid: params.uid,
      clientId: params.clientId,
      redirectUri: params.redirectUri,
      resource: params.resource,
      scope: params.scope,
      codeChallenge: params.codeChallenge,
      nonce: params.nonce,
      expiresAt: ts + CODE_TTL_MS,
      usedAt: null,
      createdAt: ts,
    }, params.authVersion)
    if (!saved) {
      clearSessionCookie(c)
      return c.html(renderAuthErrorPage('凭证已变更', '账号安全状态已变更，请返回应用重新发起登录。'), 401)
    }

    const target = appendRedirectParams(params.redirectUri, {
      code: rawCode,
      state: params.state,
      iss: issuer,
    })
    c.header('Cache-Control', 'no-store')
    c.header('Referrer-Policy', 'no-referrer')
    return c.redirect(target, 302)
  }

  async function issueAccessToken(input: {
    uid: string
    clientId: string
    resource: string
    scope: string
    authVersion: number
  }): Promise<string> {
    const nowSec = Math.floor(now() / 1000)
    return new SignJWT({
      client_id: input.clientId,
      azp: input.clientId,
      scope: input.scope,
      av: input.authVersion,
    })
      .setProtectedHeader({ alg: 'HS256', typ: 'at+jwt' })
      .setIssuer(issuer)
      .setAudience(input.resource)
      .setSubject(input.uid)
      .setIssuedAt(nowSec)
      .setExpirationTime(nowSec + ACCESS_TTL_SECONDS)
      .sign(secretKey)
  }

  async function issueIdToken(input: {
    uid: string
    clientId: string
    nonce: string
    name: string
    username: string
    includeProfile: boolean
  }): Promise<string> {
    const nowSec = Math.floor(now() / 1000)
    return new SignJWT({
      nonce: input.nonce,
      ...(input.includeProfile
        ? {
            name: input.name,
            preferred_username: input.username,
          }
        : {}),
    })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setIssuer(issuer)
      .setAudience(input.clientId)
      .setSubject(input.uid)
      .setIssuedAt(nowSec)
      .setExpirationTime(nowSec + ACCESS_TTL_SECONDS)
      .sign(secretKey)
  }

  const app = new Hono()

  app.get('/oauth2/authorize', async (c) => {
    await ensureAdminBootstrapped()

    const responseType = c.req.query('response_type') || ''
    const clientId = c.req.query('client_id') || ''
    const redirectUri = c.req.query('redirect_uri') || ''
    const resource = (c.req.query('resource') || config.todoResource).trim().replace(/\/+$/, '')
    const scope = (c.req.query('scope') || 'openid profile offline_access todos:read todos:write').trim()
    const state = c.req.query('state') || ''
    const nonce = c.req.query('nonce') || generateToken(16)
    const codeChallenge = c.req.query('code_challenge') || ''
    const codeChallengeMethod = c.req.query('code_challenge_method') || ''
    const prompt = c.req.query('prompt')?.trim() || null

    const client = clientsById.get(clientId)
    if (!client || !redirectUri || !client.redirectUris.includes(redirectUri)) {
      applyAuthHtmlHeaders(c)
      return c.html(renderAuthErrorPage('授权请求无效', '未注册的客户端或不被允许的 redirect_uri，请检查服务端配置。'), 400)
    }

    applyAuthHtmlHeaders(c, redirectUri)

    const sendOAuthError = (errorCode: string, description: string) => {
      const target = appendRedirectParams(redirectUri, {
        error: errorCode,
        error_description: description,
        ...(state
          ? { state }
          : {}),
        iss: issuer,
      })
      return c.redirect(target, 302)
    }

    if (responseType !== 'code')
      return sendOAuthError('unsupported_response_type', '仅支持 authorization_code 模式')
    if (!state)
      return sendOAuthError('invalid_request', '缺少 state 参数')
    if (codeChallengeMethod !== 'S256' || !codeChallenge)
      return sendOAuthError('invalid_request', '必须提供 S256 code_challenge')
    if (resource !== config.todoResource)
      return sendOAuthError('invalid_target', '请求的 resource 与当前服务不匹配')

    const ts = now()
    let rawSid = getCookie(c, AUTH_SESSION_COOKIE) || ''
    const existingSession = rawSid
      ? await resolveCurrentSession(c)
      : null
    if (!existingSession) {
      rawSid = generateToken(32)
      setHttpOnlySessionCookie(c, rawSid)
    }
    const sessionHash = existingSession?.sessionHash ?? await sha256Hex(rawSid)
    const txId = generateToken(24)
    const csrfToken = generateToken(24)

    await store.createAuthorizeTx({
      id: txId,
      sessionHash,
      clientId,
      redirectUri,
      resource,
      scope,
      state,
      nonce,
      codeChallenge,
      prompt,
      csrfToken,
      expiresAt: ts + TX_TTL_MS,
      createdAt: ts,
    })

    const promptTokens = new Set((prompt || '').split(/\s+/).filter(Boolean))
    const forceLogin = promptTokens.has('login') || promptTokens.has('select_account')
    const currentUser = existingSession && !forceLogin
      ? await store.findUserById(existingSession.uid)
      : null

    if (currentUser && !currentUser.disabledAt) {
      return c.html(renderConsentPage({
        txId,
        csrfToken,
        clientDisplayName: client.displayName,
        username: currentUser.username,
        displayName: currentUser.displayName,
        scopes: scope,
        actionPath: '/api/auth/oauth2/authorize',
      }), 200)
    }

    return c.html(renderLoginPage({
      txId,
      csrfToken,
      clientDisplayName: client.displayName,
      registrationEnabled: Boolean(config.inviteCode),
      actionPath: '/api/auth/oauth2/authorize',
    }), 200)
  })

  app.post('/oauth2/authorize', async (c) => {
    await ensureAdminBootstrapped()
    applyAuthHtmlHeaders(c)

    if (!isSameOriginPost(c, config.authOrigin))
      return c.html(renderAuthErrorPage('请求来源无效', 'CSRF 来源校验失败，请重新发起授权。'), 403)

    let body: Record<string, string>
    try {
      body = await parseUrlEncodedBodyWithLimit(c.req.raw, MAX_FORM_BODY_BYTES)
    }
    catch (error) {
      if (error instanceof BodyTooLargeError)
        return c.html(renderAuthErrorPage('请求过大', '表单内容超出大小限制。'), 413)
      throw error
    }

    const txId = (body.tx_id || '').trim()
    const csrfToken = (body.csrf_token || '').trim()
    const action = (body.action || '').trim()

    if (!txId || !csrfToken)
      return c.html(renderAuthErrorPage('授权会话失效', '缺少交易凭证，请返回应用重新发起登录。'), 400)

    const rawSid = getCookie(c, AUTH_SESSION_COOKIE) || ''
    const cookieSessionHash = rawSid
      ? await sha256Hex(rawSid)
      : ''
    const tx = await store.consumeAuthorizeTx(txId, now())
    if (
      !tx
      || !cookieSessionHash
      || !constantTimeEqualString(tx.sessionHash, cookieSessionHash)
      || !constantTimeEqualString(tx.csrfToken, csrfToken)
    ) {
      return c.html(renderAuthErrorPage('授权会话已过期', '请返回应用重新发起登录授权。'), 400)
    }

    applyAuthHtmlHeaders(c, tx.redirectUri)
    const client = clientsById.get(tx.clientId)
    const clientDisplayName = client?.displayName ?? tx.clientId

    async function reissueTx(newSessionHash: string): Promise<{ txId: string, csrfToken: string }> {
      const nextTxId = generateToken(24)
      const nextCsrf = generateToken(24)
      await store.createAuthorizeTx({
        ...tx!,
        id: nextTxId,
        sessionHash: newSessionHash,
        csrfToken: nextCsrf,
        expiresAt: now() + TX_TTL_MS,
        createdAt: now(),
      })
      return { txId: nextTxId, csrfToken: nextCsrf }
    }

    if (action === 'consent_deny') {
      const deniedUrl = appendRedirectParams(tx.redirectUri, {
        error: 'access_denied',
        error_description: '用户取消授权',
        state: tx.state,
        iss: issuer,
      })
      return c.redirect(deniedUrl, 302)
    }

    if (action === 'switch_account') {
      await store.deleteAuthSession(cookieSessionHash)
      const nextRawSid = generateToken(32)
      setHttpOnlySessionCookie(c, nextRawSid)
      const nextSessionHash = await sha256Hex(nextRawSid)
      const nextTx = await reissueTx(nextSessionHash)
      return c.html(renderLoginPage({
        txId: nextTx.txId,
        csrfToken: nextTx.csrfToken,
        clientDisplayName,
        registrationEnabled: Boolean(config.inviteCode),
        actionPath: '/api/auth/oauth2/authorize',
      }), 200)
    }

    if (action === 'consent_approve') {
      const session = await resolveCurrentSession(c)
      const user = session
        ? await store.findUserById(session.uid)
        : null
      if (!user || user.disabledAt) {
        const nextTx = await reissueTx(cookieSessionHash)
        return c.html(renderLoginPage({
          txId: nextTx.txId,
          csrfToken: nextTx.csrfToken,
          clientDisplayName,
          registrationEnabled: Boolean(config.inviteCode),
          actionPath: '/api/auth/oauth2/authorize',
          error: '登录状态已失效，请重新登录',
        }), 401)
      }
      return issueCodeRedirect(c, {
        uid: user.id,
        authVersion: user.authVersion,
        clientId: tx.clientId,
        redirectUri: tx.redirectUri,
        resource: tx.resource,
        scope: tx.scope,
        state: tx.state,
        nonce: tx.nonce,
        codeChallenge: tx.codeChallenge,
      })
    }

    if (action === 'login') {
      const username = (body.username || '').trim().toLowerCase()
      const password = body.password || ''

      const allowedIp = await store.checkAndConsumeRateLimit(getClientIpBucket(c, config, 'login_ip'), 20, 15 * 60_000, now())
      const allowedUser = await store.checkAndConsumeRateLimit(`login_user:${username || 'empty'}`, 10, 15 * 60_000, now())
      if (!allowedIp || !allowedUser) {
        const nextTx = await reissueTx(cookieSessionHash)
        return c.html(renderLoginPage({
          txId: nextTx.txId,
          csrfToken: nextTx.csrfToken,
          clientDisplayName,
          registrationEnabled: Boolean(config.inviteCode),
          actionPath: '/api/auth/oauth2/authorize',
          error: '登录尝试过于频繁，请 15 分钟后再试',
          defaultUsername: username,
        }), 429)
      }

      const user = username
        ? await store.findUserByUsername(username)
        : null
      const valid = Boolean(user && !user.disabledAt && await verifyPassword(password, user.passwordHash))
      if (!valid || !user) {
        const nextTx = await reissueTx(cookieSessionHash)
        return c.html(renderLoginPage({
          txId: nextTx.txId,
          csrfToken: nextTx.csrfToken,
          clientDisplayName,
          registrationEnabled: Boolean(config.inviteCode),
          actionPath: '/api/auth/oauth2/authorize',
          error: '用户名或密码错误',
          defaultUsername: username,
        }), 401)
      }

      const freshSid = generateToken(32)
      const freshSidHash = await sha256Hex(freshSid)
      const ts = now()
      const sessionCreated = await store.createAuthSession({
        idHash: freshSidHash,
        uid: user.id,
        expiresAt: ts + SESSION_TTL_MS,
        createdAt: ts,
      }, user.authVersion)
      if (!sessionCreated) {
        const nextTx = await reissueTx(cookieSessionHash)
        return c.html(renderLoginPage({
          txId: nextTx.txId,
          csrfToken: nextTx.csrfToken,
          clientDisplayName,
          registrationEnabled: Boolean(config.inviteCode),
          actionPath: '/api/auth/oauth2/authorize',
          error: '登录期间账号凭证已变更，请重新输入密码登录',
          defaultUsername: username,
        }), 401)
      }
      setHttpOnlySessionCookie(c, freshSid)

      const promptTokens = new Set((tx.prompt || '').split(/\s+/).filter(Boolean))
      if (promptTokens.has('consent') || tx.clientId === 'todo-cli') {
        const nextTx = await reissueTx(freshSidHash)
        return c.html(renderConsentPage({
          txId: nextTx.txId,
          csrfToken: nextTx.csrfToken,
          clientDisplayName,
          username: user.username,
          displayName: user.displayName,
          scopes: tx.scope,
          actionPath: '/api/auth/oauth2/authorize',
        }), 200)
      }

      return issueCodeRedirect(c, {
        uid: user.id,
        authVersion: user.authVersion,
        clientId: tx.clientId,
        redirectUri: tx.redirectUri,
        resource: tx.resource,
        scope: tx.scope,
        state: tx.state,
        nonce: tx.nonce,
        codeChallenge: tx.codeChallenge,
      })
    }

    if (action === 'register') {
      if (!config.inviteCode) {
        const nextTx = await reissueTx(cookieSessionHash)
        return c.html(renderLoginPage({
          txId: nextTx.txId,
          csrfToken: nextTx.csrfToken,
          clientDisplayName,
          registrationEnabled: false,
          actionPath: '/api/auth/oauth2/authorize',
          error: '当前站点未开启邀请码注册',
        }), 403)
      }

      const allowedIp = await store.checkAndConsumeRateLimit(getClientIpBucket(c, config, 'reg_ip'), 10, 15 * 60_000, now())
      if (!allowedIp) {
        const nextTx = await reissueTx(cookieSessionHash)
        return c.html(renderLoginPage({
          txId: nextTx.txId,
          csrfToken: nextTx.csrfToken,
          clientDisplayName,
          registrationEnabled: true,
          actionPath: '/api/auth/oauth2/authorize',
          error: '注册请求过于频繁，请稍后再试',
        }), 429)
      }

      const inviteInput = (body.invite_code || '').trim()
      if (!constantTimeEqualString(inviteInput, config.inviteCode)) {
        const nextTx = await reissueTx(cookieSessionHash)
        return c.html(renderLoginPage({
          txId: nextTx.txId,
          csrfToken: nextTx.csrfToken,
          clientDisplayName,
          registrationEnabled: true,
          actionPath: '/api/auth/oauth2/authorize',
          error: '家庭邀请码无效',
        }), 403)
      }

      const username = (body.username || '').trim().toLowerCase()
      const displayName = ((body.display_name || '').trim() || username).slice(0, 64)
      const password = body.password || ''

      if (!USERNAME_RE.test(username) || username === 'local' || username === 'guest') {
        const nextTx = await reissueTx(cookieSessionHash)
        return c.html(renderLoginPage({
          txId: nextTx.txId,
          csrfToken: nextTx.csrfToken,
          clientDisplayName,
          registrationEnabled: true,
          actionPath: '/api/auth/oauth2/authorize',
          error: '用户名仅支持 2-32 位字母、数字及 . _ - 字符，且不可使用保留名称',
        }), 400)
      }

      if (password.length < 8 || password.length > 256) {
        const nextTx = await reissueTx(cookieSessionHash)
        return c.html(renderLoginPage({
          txId: nextTx.txId,
          csrfToken: nextTx.csrfToken,
          clientDisplayName,
          registrationEnabled: true,
          actionPath: '/api/auth/oauth2/authorize',
          error: '密码长度需在 8 到 256 个字符之间',
          defaultUsername: username,
        }), 400)
      }

      const pwHash = await hashPassword(password)
      const created = await store.createUserWithLimit({
        id: crypto.randomUUID(),
        username,
        displayName,
        passwordHash: pwHash,
        maxUsers: config.maxUsers,
      })

      if (created.status !== 'created') {
        const nextTx = await reissueTx(cookieSessionHash)
        return c.html(renderLoginPage({
          txId: nextTx.txId,
          csrfToken: nextTx.csrfToken,
          clientDisplayName,
          registrationEnabled: true,
          actionPath: '/api/auth/oauth2/authorize',
          error: created.status === 'username_taken'
            ? '该用户名已被占用'
            : '家庭成员数量已达到上限',
        }), 409)
      }

      const freshSid = generateToken(32)
      const freshSidHash = await sha256Hex(freshSid)
      const ts = now()
      const sessionCreated = await store.createAuthSession({
        idHash: freshSidHash,
        uid: created.user.id,
        expiresAt: ts + SESSION_TTL_MS,
        createdAt: ts,
      }, created.user.authVersion)
      if (!sessionCreated) {
        const nextTx = await reissueTx(cookieSessionHash)
        return c.html(renderLoginPage({
          txId: nextTx.txId,
          csrfToken: nextTx.csrfToken,
          clientDisplayName,
          registrationEnabled: Boolean(config.inviteCode),
          actionPath: '/api/auth/oauth2/authorize',
          error: '注册后账号状态发生变更，请重新登录',
          defaultUsername: created.user.username,
        }), 401)
      }
      setHttpOnlySessionCookie(c, freshSid)

      if (tx.clientId === 'todo-cli') {
        const nextTx = await reissueTx(freshSidHash)
        return c.html(renderConsentPage({
          txId: nextTx.txId,
          csrfToken: nextTx.csrfToken,
          clientDisplayName,
          username: created.user.username,
          displayName: created.user.displayName,
          scopes: tx.scope,
          actionPath: '/api/auth/oauth2/authorize',
        }), 200)
      }

      return issueCodeRedirect(c, {
        uid: created.user.id,
        authVersion: created.user.authVersion,
        clientId: tx.clientId,
        redirectUri: tx.redirectUri,
        resource: tx.resource,
        scope: tx.scope,
        state: tx.state,
        nonce: tx.nonce,
        codeChallenge: tx.codeChallenge,
      })
    }

    return c.html(renderAuthErrorPage('无效操作', '未识别的表单操作。'), 400)
  })

  app.post('/oauth2/token', async (c) => {
    await ensureAdminBootstrapped()
    c.header('Cache-Control', 'no-store')

    let body: Record<string, string>
    try {
      body = await parseUrlEncodedBodyWithLimit(c.req.raw, MAX_FORM_BODY_BYTES)
    }
    catch (error) {
      if (error instanceof BodyTooLargeError)
        return c.json({ error: 'invalid_request', error_description: '请求体过大' }, 413)
      throw error
    }

    const grantType = (body.grant_type || '').trim()
    const clientId = (body.client_id || '').trim()
    const resource = (body.resource || config.todoResource).trim().replace(/\/+$/, '')

    if (!clientsById.has(clientId))
      return c.json({ error: 'invalid_client', error_description: '未注册的客户端' }, 400)
    if (resource !== config.todoResource)
      return c.json({ error: 'invalid_target', error_description: 'resource 不匹配' }, 400)

    if (grantType === 'authorization_code') {
      const code = (body.code || '').trim()
      const redirectUri = (body.redirect_uri || '').trim()
      const codeVerifier = (body.code_verifier || '').trim()
      if (
        !code
        || !redirectUri
        || codeVerifier.length < 43
        || codeVerifier.length > 128
        || !/^[\w\-.~]+$/.test(codeVerifier)
      ) {
        return c.json({ error: 'invalid_request', error_description: '授权码交换参数格式无效' }, 400)
      }

      // Compute expected PKCE challenge first and atomically consume code + mint refresh token + read user authVersion.
      const expectedChallenge = await sha256Base64Url(codeVerifier)
      const rawRefreshToken = generateToken(32)
      const ts = now()
      const exchanged = await store.exchangeOAuthCodeForRefreshToken({
        codeHash: await sha256Hex(code),
        clientId,
        redirectUri,
        resource,
        expectedChallenge,
        nowMs: ts,
        refreshToken: {
          tokenHash: await sha256Hex(rawRefreshToken),
          familyId: crypto.randomUUID(),
          expiresAt: ts + REFRESH_TTL_MS,
        },
      })
      if (!exchanged)
        return c.json({ error: 'invalid_grant', error_description: '授权码无效、已使用或账号已停用' }, 400)

      const { code: consumed, user } = exchanged
      const accessToken = await issueAccessToken({
        uid: user.id,
        clientId,
        resource,
        scope: consumed.scope,
        authVersion: user.authVersion,
      })
      const grantedScopes = consumed.scope.split(/\s+/).filter(Boolean)
      const idToken = grantedScopes.includes('openid')
        ? await issueIdToken({
            uid: user.id,
            clientId,
            nonce: consumed.nonce,
            name: user.displayName,
            username: user.username,
            includeProfile: grantedScopes.includes('profile'),
          })
        : undefined

      return c.json({
        access_token: accessToken,
        refresh_token: rawRefreshToken,
        token_type: 'Bearer',
        expires_in: ACCESS_TTL_SECONDS,
        scope: consumed.scope,
        ...(idToken
          ? { id_token: idToken }
          : {}),
      }, 200)
    }

    if (grantType === 'refresh_token') {
      const refreshToken = (body.refresh_token || '').trim()
      if (!refreshToken)
        return c.json({ error: 'invalid_request', error_description: '缺少 refresh_token' }, 400)

      const nextRawRefresh = generateToken(32)
      const ts = now()
      const outcome = await store.rotateRefreshToken({
        tokenHash: await sha256Hex(refreshToken),
        clientId,
        resource,
        nextRecord: {
          tokenHash: await sha256Hex(nextRawRefresh),
          familyId: '',
          uid: '',
          clientId,
          resource,
          scope: '',
          expiresAt: ts + REFRESH_TTL_MS,
          revokedAt: null,
          replacedByHash: null,
          createdAt: ts,
        },
        nowMs: ts,
      })

      if (outcome.status !== 'rotated') {
        return c.json({
          error: 'invalid_grant',
          error_description: outcome.status === 'reused_revoked'
            ? '检测到刷新令牌重放，已吊销整条授权会话，请重新登录'
            : '刷新令牌无效或已过期',
        }, 400)
      }

      const accessToken = await issueAccessToken({
        uid: outcome.next.uid,
        clientId: outcome.next.clientId,
        resource: outcome.next.resource,
        scope: outcome.next.scope,
        authVersion: outcome.authVersion,
      })

      return c.json({
        access_token: accessToken,
        refresh_token: nextRawRefresh,
        token_type: 'Bearer',
        expires_in: ACCESS_TTL_SECONDS,
        scope: outcome.next.scope,
      }, 200)
    }

    return c.json({ error: 'unsupported_grant_type', error_description: '不支持的 grant_type' }, 400)
  })

  app.get('/oauth2/userinfo', async (c) => {
    c.header('Cache-Control', 'private, no-store')
    const authHeader = c.req.header('Authorization') || ''
    const match = authHeader.match(/^Bearer\s+(\S+)$/i)
    if (!match)
      return c.json({ error: 'unauthorized' }, 401)

    try {
      const principal = await verifier.verifyAccessToken(match[1], 'openid')
      const user = await store.findUserById(principal.uid)
      if (!user || user.disabledAt)
        return c.json({ error: 'unauthorized' }, 401)
      const includeProfile = principal.scopes.includes('profile')
      return c.json({
        sub: user.id,
        ...(includeProfile
          ? {
              name: user.displayName,
              preferred_username: user.username,
            }
          : {}),
      }, 200)
    }
    catch (error) {
      if (error instanceof AuthVerificationError)
        return c.json({ error: error.code, error_description: error.message }, error.status)
      return c.json({ error: 'invalid_token' }, 401)
    }
  })

  function ensureAccountCsrfCookie(c: Context): string {
    const existing = getCookie(c, ACCOUNT_CSRF_COOKIE)
    if (existing)
      return existing
    const created = generateToken(24)
    setCookie(c, ACCOUNT_CSRF_COOKIE, created, {
      httpOnly: true,
      sameSite: 'Lax',
      secure: config.authOrigin.startsWith('https://'),
      path: '/api/auth',
      maxAge: 3600,
    })
    return created
  }

  app.get('/account', async (c) => {
    await ensureAdminBootstrapped()
    applyAuthHtmlHeaders(c)
    const csrf = ensureAccountCsrfCookie(c)
    const session = await resolveCurrentSession(c)
    const user = session
      ? await store.findUserById(session.uid)
      : null
    return c.html(renderAccountPage({
      user: user && !user.disabledAt
        ? user
        : null,
      csrfToken: csrf,
      actionPath: '/api/auth/account',
    }), 200)
  })

  app.post('/account', async (c) => {
    await ensureAdminBootstrapped()
    applyAuthHtmlHeaders(c)

    if (!isSameOriginPost(c, config.authOrigin))
      return c.html(renderAuthErrorPage('请求来源无效', 'CSRF 来源校验失败。'), 403)

    let body: Record<string, string>
    try {
      body = await parseUrlEncodedBodyWithLimit(c.req.raw, MAX_FORM_BODY_BYTES)
    }
    catch (error) {
      if (error instanceof BodyTooLargeError)
        return c.html(renderAuthErrorPage('请求过大', '表单内容超出大小限制。'), 413)
      throw error
    }

    const action = (body.action || '').trim()
    const csrfCookie = getCookie(c, ACCOUNT_CSRF_COOKIE) || ''
    const csrfForm = (body.csrf_token || '').trim()
    if (!csrfCookie || !csrfForm || !constantTimeEqualString(csrfCookie, csrfForm)) {
      const freshCsrf = ensureAccountCsrfCookie(c)
      return c.html(renderAccountPage({
        user: null,
        csrfToken: freshCsrf,
        actionPath: '/api/auth/account',
        error: '页面会话已过期，请重新提交',
      }), 403)
    }

    if (action === 'account_login') {
      const username = (body.username || '').trim().toLowerCase()
      const password = body.password || ''
      const allowedIp = await store.checkAndConsumeRateLimit(getClientIpBucket(c, config, 'acc_login_ip'), 20, 15 * 60_000, now())
      const allowedUser = await store.checkAndConsumeRateLimit(`login_user:${username || 'empty'}`, 10, 15 * 60_000, now())
      if (!allowedIp || !allowedUser) {
        return c.html(renderAccountPage({
          user: null,
          csrfToken: csrfCookie,
          actionPath: '/api/auth/account',
          error: '尝试过于频繁，请稍后再试',
        }), 429)
      }
      const user = username
        ? await store.findUserByUsername(username)
        : null
      if (!user || user.disabledAt || !(await verifyPassword(password, user.passwordHash))) {
        return c.html(renderAccountPage({
          user: null,
          csrfToken: csrfCookie,
          actionPath: '/api/auth/account',
          error: '用户名或密码错误',
        }), 401)
      }
      const rawSid = generateToken(32)
      const ts = now()
      const sessionCreated = await store.createAuthSession({
        idHash: await sha256Hex(rawSid),
        uid: user.id,
        expiresAt: ts + SESSION_TTL_MS,
        createdAt: ts,
      }, user.authVersion)
      if (!sessionCreated) {
        return c.html(renderAccountPage({
          user: null,
          csrfToken: csrfCookie,
          actionPath: '/api/auth/account',
          error: '登录期间账号凭证已变更，请重新登录',
        }), 401)
      }
      setHttpOnlySessionCookie(c, rawSid)
      return c.html(renderAccountPage({
        user,
        csrfToken: csrfCookie,
        actionPath: '/api/auth/account',
        notice: '已登录账号中心',
      }), 200)
    }

    const session = await resolveCurrentSession(c)
    const user = session
      ? await store.findUserById(session.uid)
      : null
    if (!session || !user || user.disabledAt) {
      return c.html(renderAccountPage({
        user: null,
        csrfToken: csrfCookie,
        actionPath: '/api/auth/account',
        error: '请先登录',
      }), 401)
    }

    if (action === 'logout') {
      await store.deleteAuthSession(session.sessionHash)
      clearSessionCookie(c)
      return c.html(renderAccountPage({
        user: null,
        csrfToken: csrfCookie,
        actionPath: '/api/auth/account',
        notice: '已退出账号中心',
      }), 200)
    }

    if (action === 'update_profile') {
      const displayName = (body.display_name || '').trim().slice(0, 64)
      if (!displayName) {
        return c.html(renderAccountPage({
          user,
          csrfToken: csrfCookie,
          actionPath: '/api/auth/account',
          error: '显示名称不能为空',
        }), 400)
      }
      const ts = now()
      const updated = await store.updateUserProfileAndPassword({
        uid: user.id,
        displayName,
        nowIso: new Date(ts).toISOString(),
        nowMs: ts,
      })
      setProfileVersionCookie(c, ts)
      return c.html(renderAccountPage({
        user: updated ?? user,
        csrfToken: csrfCookie,
        actionPath: '/api/auth/account',
        notice: '显示名称已更新',
      }), 200)
    }

    if (action === 'change_password') {
      const currentPw = body.current_password || ''
      const newPw = body.new_password || ''
      if (!(await verifyPassword(currentPw, user.passwordHash))) {
        return c.html(renderAccountPage({
          user,
          csrfToken: csrfCookie,
          actionPath: '/api/auth/account',
          error: '当前密码不正确',
        }), 400)
      }
      if (newPw.length < 8 || newPw.length > 256) {
        return c.html(renderAccountPage({
          user,
          csrfToken: csrfCookie,
          actionPath: '/api/auth/account',
          error: '新密码长度需在 8 到 256 个字符之间',
        }), 400)
      }
      // Rotate current session and atomically revoke all prior sessions, unused codes, refresh families, and bump auth_version.
      const rotatedSid = generateToken(32)
      const rotatedSidHash = await sha256Hex(rotatedSid)
      const ts = now()
      const updated = await store.updateUserProfileAndPassword({
        uid: user.id,
        passwordHash: await hashPassword(newPw),
        revokeAllAuth: true,
        newSession: {
          idHash: rotatedSidHash,
          uid: user.id,
          expiresAt: ts + SESSION_TTL_MS,
          createdAt: ts,
        },
        nowIso: new Date(ts).toISOString(),
        nowMs: ts,
      })
      setHttpOnlySessionCookie(c, rotatedSid)
      return c.html(renderAccountPage({
        user: updated ?? user,
        csrfToken: csrfCookie,
        actionPath: '/api/auth/account',
        notice: '密码已更新，所有其他会话与客户端已下线',
      }), 200)
    }

    if (action === 'revoke_sessions') {
      await store.revokeAllUserAuth(user.id, now(), session.sessionHash)
      return c.html(renderAccountPage({
        user,
        csrfToken: csrfCookie,
        actionPath: '/api/auth/account',
        notice: '已撤销所有客户端令牌与历史会话',
      }), 200)
    }

    return c.html(renderAccountPage({
      user,
      csrfToken: csrfCookie,
      actionPath: '/api/auth/account',
      error: '未知操作',
    }), 400)
  })

  return app
}
