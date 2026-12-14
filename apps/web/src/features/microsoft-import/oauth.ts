import type { MsImportFlowMode, MsImportPendingFlow, MsTokenResponse } from './types'
import type { MicrosoftImportConfig } from '@/config/env'
import { computeCodeChallenge, generateRandomToken } from '@/features/auth/pkce'

export const MS_IMPORT_CALLBACK_PATH = '/import/microsoft/callback'
const MS_PENDING_FLOW_KEY = 'yunlefun.todo.ms-import.pending.v1'
const FLOW_TTL_MS = 10 * 60 * 1000
const REAUTH_ERROR_CODES = new Set([
  'invalid_grant',
  'interaction_required',
  'consent_required',
  'login_required',
  'expired_token',
])

export class MicrosoftAuthError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'MicrosoftAuthError'
    this.status = status
    this.code = code
  }
}

export interface MsAuthorizeUrlParams {
  redirectUri: string
  state: string
  codeChallenge: string
  prompt?: 'select_account' | 'none' | 'consent' | null
}

export interface MsCodeExchangeParams {
  code: string
  redirectUri: string
  codeVerifier: string
}

export interface StartMicrosoftAuthOptions {
  mode?: MsImportFlowMode
  includeCompleted?: boolean
  prompt?: 'select_account' | 'none' | 'consent' | null
  targetSessionId?: string | null
}

/**
 * Determine whether an OAuth or Graph error requires interactive Microsoft re-authentication.
 */
export function isMicrosoftReauthError(error: unknown): boolean {
  if (error instanceof MicrosoftAuthError) {
    return (error.status === 400 || error.status === 401) && REAUTH_ERROR_CODES.has(error.code)
  }
  if (error instanceof Error && error.name === 'MicrosoftGraphError') {
    return (error as { status?: unknown }).status === 401
  }
  return false
}

/**
 * Build the Microsoft Entra ID v2.0 OAuth2 PKCE authorization URL.
 */
export function buildMicrosoftAuthorizeUrl(
  config: MicrosoftImportConfig,
  params: MsAuthorizeUrlParams,
): string {
  const query = new URLSearchParams({
    client_id: config.clientId,
    response_type: 'code',
    redirect_uri: params.redirectUri,
    response_mode: 'query',
    scope: config.scopes,
    state: params.state,
    code_challenge: params.codeChallenge,
    code_challenge_method: 'S256',
  })
  if (params.prompt !== null)
    query.set('prompt', params.prompt ?? 'select_account')
  return `${config.authority}/oauth2/v2.0/authorize?${query.toString()}`
}

/**
 * Persist a tab-scoped one-time PKCE transaction before redirecting to Microsoft login.
 */
export function savePendingMsImportFlow(
  flow: MsImportPendingFlow,
  storage: Storage = window.sessionStorage,
): void {
  storage.setItem(MS_PENDING_FLOW_KEY, JSON.stringify(flow))
}

/**
 * Atomically read and remove the pending Microsoft import PKCE state matching `expectedState`.
 */
export function consumePendingMsImportFlow(
  expectedState: string,
  storage: Storage = window.sessionStorage,
  now: number = Date.now(),
): MsImportPendingFlow | null {
  const raw = storage.getItem(MS_PENDING_FLOW_KEY)
  if (!raw || !expectedState)
    return null

  try {
    const parsed = JSON.parse(raw) as Partial<MsImportPendingFlow>
    if (
      typeof parsed.state !== 'string'
      || typeof parsed.codeVerifier !== 'string'
      || typeof parsed.redirectUri !== 'string'
      || typeof parsed.targetUid !== 'string'
      || typeof parsed.createdAt !== 'number'
    ) {
      storage.removeItem(MS_PENDING_FLOW_KEY)
      return null
    }
    if (now - parsed.createdAt > FLOW_TTL_MS) {
      storage.removeItem(MS_PENDING_FLOW_KEY)
      return null
    }
    if (parsed.state !== expectedState)
      return null
    storage.removeItem(MS_PENDING_FLOW_KEY)
    return {
      state: parsed.state,
      codeVerifier: parsed.codeVerifier,
      redirectUri: parsed.redirectUri,
      targetUid: parsed.targetUid,
      createdAt: parsed.createdAt,
      ...(parsed.mode === 'preview' || parsed.mode === 'quick-sync'
        ? { mode: parsed.mode }
        : {}),
      ...(typeof parsed.includeCompleted === 'boolean'
        ? { includeCompleted: parsed.includeCompleted }
        : {}),
    }
  }
  catch {
    storage.removeItem(MS_PENDING_FLOW_KEY)
    return null
  }
}

/**
 * Start OAuth2 PKCE authorization against Microsoft Entra ID to read Microsoft To Do tasks.
 */
export async function startMicrosoftImportAuth(
  config: MicrosoftImportConfig,
  targetUid: string,
  options: StartMicrosoftAuthOptions = {},
): Promise<void> {
  if (!config.clientId) {
    throw new MicrosoftAuthError(
      400,
      'missing_client_id',
      '尚未配置微软应用客户端 ID（VITE_MS_TODO_CLIENT_ID）。',
    )
  }

  const state = generateRandomToken(24)
  const codeVerifier = generateRandomToken(32)
  const codeChallenge = await computeCodeChallenge(codeVerifier)
  const redirectUri = `${window.location.origin}${MS_IMPORT_CALLBACK_PATH}`

  savePendingMsImportFlow({
    state,
    codeVerifier,
    redirectUri,
    targetUid,
    ...(options.targetSessionId !== undefined
      ? { targetSessionId: options.targetSessionId }
      : {}),
    createdAt: Date.now(),
    mode: options.mode ?? 'preview',
    ...(options.includeCompleted !== undefined
      ? { includeCompleted: options.includeCompleted }
      : {}),
  })

  const authorizeUrl = buildMicrosoftAuthorizeUrl(config, {
    redirectUri,
    state,
    codeChallenge,
    prompt: options.prompt,
  })
  window.location.assign(authorizeUrl)
}

async function postMicrosoftTokenEndpoint(
  config: MicrosoftImportConfig,
  formParams: Record<string, string>,
  fetchImpl: typeof fetch,
  fallbackMessage: string,
): Promise<MsTokenResponse> {
  const response = await fetchImpl(`${config.authority}/oauth2/v2.0/token`, {
    method: 'POST',
    credentials: 'omit',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams(formParams).toString(),
  })

  if (!response.ok) {
    let code = 'ms_token_exchange_failed'
    let message = `${fallbackMessage} (HTTP ${response.status})`
    try {
      const body = (await response.json()) as { error?: string, error_description?: string }
      if (typeof body.error === 'string' && body.error)
        code = body.error
      if (typeof body.error_description === 'string' && body.error_description)
        message = body.error_description
    }
    catch {
      // Non-JSON error bodies fall back to status text.
    }
    throw new MicrosoftAuthError(response.status, code, message)
  }

  const data = (await response.json()) as Partial<MsTokenResponse>
  if (typeof data.access_token !== 'string' || !data.access_token) {
    throw new MicrosoftAuthError(502, 'missing_access_token', '微软授权接口未返回有效的访问令牌。')
  }

  return data as MsTokenResponse
}

/**
 * Exchange an authorization code + PKCE verifier at Microsoft Entra ID's SPA token endpoint.
 * Never sends a client_secret (public SPA client).
 */
export async function exchangeMicrosoftCode(
  config: MicrosoftImportConfig,
  params: MsCodeExchangeParams,
  fetchImpl: typeof fetch = fetch,
): Promise<MsTokenResponse> {
  return postMicrosoftTokenEndpoint(
    config,
    {
      client_id: config.clientId,
      grant_type: 'authorization_code',
      code: params.code,
      redirect_uri: params.redirectUri,
      code_verifier: params.codeVerifier,
      scope: config.scopes,
    },
    fetchImpl,
    '微软授权令牌换取失败',
  )
}

/**
 * Refresh a short-lived Microsoft Graph access token using a stored SPA refresh token.
 */
export async function refreshMicrosoftAccessToken(
  config: MicrosoftImportConfig,
  refreshToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<MsTokenResponse> {
  return postMicrosoftTokenEndpoint(
    config,
    {
      client_id: config.clientId,
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      scope: config.scopes,
    },
    fetchImpl,
    '微软授权令牌刷新失败',
  )
}
