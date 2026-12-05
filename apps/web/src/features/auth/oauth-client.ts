import type { AuthConfig, AuthProfile, OAuthTokenResponse } from './types'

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
  prompt?: 'login select_account'
}

export interface CodeExchangeParams {
  code: string
  redirectUri: string
  codeVerifier: string
}

/**
 * Build the Better Auth OAuth2 authorization URL matching server validation constraints.
 */
export function buildAuthorizeUrl(config: AuthConfig, params: AuthorizeUrlParams): string {
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: config.clientId,
    redirect_uri: params.redirectUri,
    resource: config.resource,
    scope: config.scopes,
    state: params.state,
    nonce: params.nonce,
    code_challenge_method: 'S256',
    code_challenge: params.codeChallenge,
  })
  if (params.prompt)
    query.set('prompt', params.prompt)
  return `${config.authOrigin}/api/auth/oauth2/authorize?${query.toString()}`
}

async function postTokenForm(
  config: AuthConfig,
  params: Record<string, string>,
  fetchImpl: typeof fetch,
): Promise<OAuthTokenResponse> {
  const response = await fetchImpl(`${config.authOrigin}/api/auth/oauth2/token`, {
    method: 'POST',
    credentials: 'omit',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams(params).toString(),
  })

  if (!response.ok) {
    let code = 'token_request_failed'
    let description = `HTTP ${response.status}`
    try {
      const data = (await response.json()) as { error?: string, error_description?: string }
      if (typeof data.error === 'string' && data.error)
        code = data.error
      if (typeof data.error_description === 'string' && data.error_description)
        description = data.error_description
    }
    catch {
      // Non-JSON error bodies still map cleanly to status + default code.
    }
    throw new OAuthTokenError(response.status, code, description)
  }

  return response.json() as Promise<OAuthTokenResponse>
}

/**
 * Exchange an authorization code + PKCE verifier for access and refresh tokens.
 */
export function exchangeAuthorizationCode(
  config: AuthConfig,
  params: CodeExchangeParams,
  fetchImpl: typeof fetch = fetch,
): Promise<OAuthTokenResponse> {
  return postTokenForm(config, {
    grant_type: 'authorization_code',
    client_id: config.clientId,
    resource: config.resource,
    redirect_uri: params.redirectUri,
    code: params.code,
    code_verifier: params.codeVerifier,
  }, fetchImpl)
}

export interface UserInfoResult {
  sub: string
  profile: AuthProfile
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
 * Fetch and sanitize OIDC userinfo claims (display name, handle, and avatar URL).
 */
export async function fetchUserInfo(
  config: AuthConfig,
  accessToken: string,
  fetchImpl: typeof fetch = fetch,
  now: () => number = () => Date.now(),
): Promise<UserInfoResult> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 5_000)
  let raw: Record<string, unknown>
  try {
    const response = await fetchImpl(`${config.authOrigin}/api/auth/oauth2/userinfo`, {
      method: 'GET',
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      },
    })

    if (!response.ok)
      throw new OAuthTokenError(response.status, 'userinfo_failed', `HTTP ${response.status}`)

    raw = (await response.json()) as Record<string, unknown>
  }
  finally {
    clearTimeout(timer)
  }
  const sub = typeof raw?.sub === 'string'
    ? raw.sub.trim()
    : ''
  if (!sub)
    throw new OAuthTokenError(502, 'invalid_userinfo', 'Userinfo payload missing sub')

  const rawName = typeof raw.name === 'string' && raw.name.trim()
    ? raw.name.trim()
    : typeof raw.nickname === 'string' && raw.nickname.trim()
      ? raw.nickname.trim()
      : ''
  const preferredUsername = typeof raw.preferred_username === 'string' && raw.preferred_username.trim()
    ? raw.preferred_username.trim()
    : ''
  const avatarUrl = sanitizeAvatarUrl(raw.picture, config.authOrigin)

  return {
    sub,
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

/**
 * Rotate a refresh token to obtain a fresh short-lived access token.
 */
export function refreshAccessToken(
  config: AuthConfig,
  refreshToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<OAuthTokenResponse> {
  return postTokenForm(config, {
    grant_type: 'refresh_token',
    client_id: config.clientId,
    resource: config.resource,
    refresh_token: refreshToken,
  }, fetchImpl)
}
