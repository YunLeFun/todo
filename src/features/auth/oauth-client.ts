import type { AuthConfig, OAuthTokenResponse } from './types'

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
