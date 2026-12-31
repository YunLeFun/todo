import type { AuthPrompt, AuthTokenResponse } from '@yunlefun/auth'
import type { AuthConfig, AuthProfile, OAuthTokenResponse } from './types'
import {
  AuthTokenError,
  AuthVerificationError,
  buildAuthorizationUrl,
  exchangeAuthCode,
  fetchUserInfo as fetchYunleUserInfo,
  refreshAuthToken,
} from '@yunlefun/auth'

export class OAuthTokenError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'OAuthTokenError'
    this.status = status
    this.code = code
  }
}

export interface AuthorizeUrlParams {
  redirectUri: string
  state: string
  nonce: string
  codeChallenge: string
  prompt?: AuthPrompt
}

export interface CodeExchangeParams {
  code: string
  redirectUri: string
  codeVerifier: string
}

const LOOPBACK_HOSTS = new Set([
  'localhost',
  '127.0.0.1',
  '[::1]',
  '::1',
])

function isLoopbackOrigin(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase()
    return LOOPBACK_HOSTS.has(host) || host.endsWith('.localhost')
  }
  catch {
    return false
  }
}

function resolveIssuer(config: AuthConfig): string {
  return `${config.authOrigin.replace(/\/+$/, '')}/api/auth`
}

function toLegacyTokenResponse(tokens: AuthTokenResponse): OAuthTokenResponse {
  return {
    access_token: tokens.accessToken,
    token_type: tokens.tokenType,
    ...(tokens.expiresIn !== undefined
      ? { expires_in: tokens.expiresIn }
      : {}),
    ...(tokens.refreshToken !== undefined
      ? { refresh_token: tokens.refreshToken }
      : {}),
    ...(tokens.scope !== undefined
      ? { scope: tokens.scope }
      : {}),
    ...(tokens.idToken !== undefined
      ? { id_token: tokens.idToken }
      : {}),
  }
}

function mapTokenError(error: unknown): never {
  if (error instanceof AuthTokenError)
    throw new OAuthTokenError(error.statusCode, error.code, error.description || error.message)
  throw error
}

/**
 * Build the Better Auth OAuth2 authorization URL matching server validation constraints via `@yunlefun/auth`.
 */
export function buildAuthorizeUrl(config: AuthConfig, params: AuthorizeUrlParams): string {
  return buildAuthorizationUrl({
    issuer: resolveIssuer(config),
    clientId: config.clientId,
    redirectUri: params.redirectUri,
    resource: config.resource,
    scope: config.scopes,
    state: params.state,
    nonce: params.nonce,
    codeChallenge: params.codeChallenge,
    prompt: params.prompt,
    allowLocalhostHttp: isLoopbackOrigin(config.authOrigin),
  })
}

/**
 * Exchange an authorization code + PKCE verifier for access and refresh tokens via `@yunlefun/auth`.
 */
export async function exchangeAuthorizationCode(
  config: AuthConfig,
  params: CodeExchangeParams,
  fetchImpl: typeof fetch = fetch,
): Promise<OAuthTokenResponse> {
  try {
    const tokens = await exchangeAuthCode({
      issuer: resolveIssuer(config),
      clientId: config.clientId,
      resource: config.resource,
      redirectUri: params.redirectUri,
      code: params.code,
      codeVerifier: params.codeVerifier,
    }, {
      allowLocalhostHttp: isLoopbackOrigin(config.authOrigin),
      fetch: fetchImpl,
    })
    return toLegacyTokenResponse(tokens)
  }
  catch (error) {
    return mapTokenError(error)
  }
}

export interface UserInfoResult {
  sub: string
  profile: AuthProfile
}

export function sanitizeAvatarUrl(raw: unknown, authOrigin: string): string | undefined {
  if (typeof raw !== 'string')
    return undefined
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 512)
    return undefined
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  }
  catch {
    return undefined
  }
  if (parsed.username || parsed.password)
    return undefined
  if (parsed.protocol === 'https:')
    return parsed.href
  if (parsed.protocol === 'http:' && isLoopbackOrigin(authOrigin) && isLoopbackOrigin(trimmed))
    return parsed.href
  return undefined
}

/**
 * Fetch and sanitize OIDC userinfo claims (display name, handle, and avatar URL) via `@yunlefun/auth`.
 */
export async function fetchUserInfo(
  config: AuthConfig,
  accessToken: string,
  fetchImpl: typeof fetch = fetch,
  now: () => number = () => Date.now(),
): Promise<UserInfoResult> {
  const controller = new AbortController()
  let timedOut = false
  let timeoutReason: unknown = null
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, 5_000)

  const wrappedFetch: typeof fetch = async (input, init) => {
    const signal = init?.signal && typeof AbortSignal.any === 'function'
      ? AbortSignal.any([init.signal, controller.signal])
      : controller.signal
    try {
      return await fetchImpl(input, {
        ...init,
        signal,
      })
    }
    catch (err) {
      if (timedOut)
        timeoutReason = err
      throw err
    }
  }

  try {
    const info = await fetchYunleUserInfo(accessToken, {
      issuer: resolveIssuer(config),
      allowLocalhostHttp: isLoopbackOrigin(config.authOrigin),
      fetch: wrappedFetch,
      stripPlaceholderEmail: true,
    })

    const rawName = info.name ?? info.nickname ?? ''
    const preferredUsername = info.preferredUsername ?? ''
    const avatarUrl = sanitizeAvatarUrl(info.picture, config.authOrigin)

    return {
      sub: info.userId,
      profile: {
        ...(rawName
          ? { name: rawName }
          : {}),
        ...(preferredUsername
          ? { preferredUsername }
          : {}),
        ...(avatarUrl
          ? { avatarUrl }
          : {}),
        updatedAt: now(),
      },
    }
  }
  catch (error) {
    if (timedOut) {
      throw timeoutReason instanceof Error
        ? timeoutReason
        : new DOMException('Aborted', 'AbortError')
    }
    if (error instanceof AuthVerificationError) {
      const code = error.statusCode === 401 && error.message.includes('missing sub')
        ? 'invalid_userinfo'
        : 'userinfo_failed'
      const status = code === 'invalid_userinfo'
        ? 502
        : error.statusCode
      throw new OAuthTokenError(status, code, error.message)
    }
    throw error
  }
  finally {
    clearTimeout(timer)
  }
}

/**
 * Extract space-separated OAuth scopes from a JWT payload without throwing on opaque or malformed tokens.
 */
export function extractJwtScopes(accessToken: string): string[] | null {
  const parts = accessToken.split('.')
  if (parts.length !== 3 || !parts[1])
    return null
  try {
    const base64 = parts[1].replaceAll('-', '+').replaceAll('_', '/')
    const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=')
    const binary = atob(padded)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++)
      bytes[i] = binary.charCodeAt(i)
    const payload = JSON.parse(new TextDecoder().decode(bytes)) as { scope?: unknown } | null
    if (typeof payload?.scope !== 'string')
      return null
    return payload.scope.split(/\s+/).filter(Boolean)
  }
  catch {
    return null
  }
}

export interface RefreshRetryOptions {
  delaysMs?: readonly number[]
  maxElapsedMs?: number
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

const DEFAULT_REFRESH_RETRY_DELAYS_MS: readonly number[] = [400, 1200]
const DEFAULT_REFRESH_RETRY_BUDGET_MS = 10_000

function defaultSleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * Rotate a refresh token to obtain a fresh short-lived access token via `@yunlefun/auth`.
 * Retries only uncertain transport failures within the server's 15s reuse window.
 */
export async function refreshAccessToken(
  config: AuthConfig,
  refreshToken: string,
  fetchImpl: typeof fetch = fetch,
  retryOptions: RefreshRetryOptions = {},
): Promise<OAuthTokenResponse> {
  const delaysMs = retryOptions.delaysMs ?? DEFAULT_REFRESH_RETRY_DELAYS_MS
  const maxElapsedMs = retryOptions.maxElapsedMs ?? DEFAULT_REFRESH_RETRY_BUDGET_MS
  const now = retryOptions.now ?? (() => Date.now())
  const sleep = retryOptions.sleep ?? defaultSleep
  const startedAt = now()
  let attempt = 0

  while (true) {
    let transportFailed = false
    const wrappedFetch: typeof fetch = async (input, init) => {
      try {
        return await fetchImpl(input, init)
      }
      catch (err) {
        transportFailed = true
        throw err
      }
    }

    try {
      const tokens = await refreshAuthToken({
        refreshToken,
        clientId: config.clientId,
        resource: config.resource,
        issuer: resolveIssuer(config),
        allowLocalhostHttp: isLoopbackOrigin(config.authOrigin),
        fetch: wrappedFetch,
      })
      return toLegacyTokenResponse(tokens)
    }
    catch (error) {
      if (transportFailed && attempt < delaysMs.length) {
        const delayMs = delaysMs[attempt]!
        const elapsedMs = Math.max(0, now() - startedAt)
        if (elapsedMs <= maxElapsedMs && delayMs <= maxElapsedMs - elapsedMs) {
          attempt += 1
          if (delayMs > 0)
            await sleep(delayMs)
          continue
        }
      }
      return mapTokenError(error)
    }
  }
}
