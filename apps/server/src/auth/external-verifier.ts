import type { JWTVerifyGetKey } from 'jose'
import type { AuthPrincipal, AuthVerifier } from './types.js'
import {
  verifyAccessToken as verifyYunleAccessToken,
  AuthVerificationError as YunleAuthVerificationError,
} from '@yunlefun/auth/server'
import { createRemoteJWKSet, errors, jwtVerify } from 'jose'
import { AuthVerificationError } from './types.js'

export type AccountStatusDecision = 'allow' | 'deny' | 'unavailable'

export const DEFAULT_EXTERNAL_ALLOWED_CLIENT_IDS = [
  'augma-todo-macos',
  'life-todo-ios',
  'todo-web',
  'todo-android',
  'todo-ios',
  'todo-macos',
  'todo-windows',
] as const

export interface ExternalAuthVerifierOptions {
  issuer: string
  jwksUrl: string
  todoResource: string
  algorithms?: string[]
  expectedTyp?: string | null
  maxTokenAgeSeconds?: number
  allowedClientIds?: string[]
  requireAzpMatch?: boolean
  allowUserinfoAud?: boolean
  allowedSubjects?: string[]
  requireSubjectAllowlist?: boolean
  requireAccountStatusCheck?: boolean
  jwks?: JWTVerifyGetKey
  checkAccountStatus?: (uid: string, clientId: string) => Promise<AccountStatusDecision>
}

export interface HttpAccountStatusCheckerOptions {
  url: string
  secret: string
  fetchImpl?: typeof fetch
  onStatusResolved?: (uid: string, clientId: string, membershipActive: boolean | undefined) => void
}

/**
 * Create an HTTP client matching the official `YunLeFun/api` account status check endpoint.
 */
export function createHttpAccountStatusChecker(
  options: HttpAccountStatusCheckerOptions,
): (uid: string, clientId: string) => Promise<AccountStatusDecision> {
  const fetchImpl = options.fetchImpl ?? fetch
  let pending = 0
  let retryAfter = 0

  return async (uid: string, clientId: string): Promise<AccountStatusDecision> => {
    if (pending >= 16 || Date.now() < retryAfter)
      return 'unavailable'
    pending += 1
    try {
      const response = await fetchImpl(options.url, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(8500),
        headers: {
          'Authorization': `Bearer ${options.secret}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ uid, clientId }),
      })
      if (!response.ok)
        throw new Error('Status service unavailable')
      const result = await response.json() as {
        uid?: unknown
        clientId?: unknown
        active?: unknown
        membershipActive?: unknown
      } | null
      // Status services predating the iOS client only handled Augma.
      const statusClient = result?.clientId ?? 'augma-todo-macos'
      if (statusClient !== clientId)
        return 'unavailable'
      if (result?.uid !== uid || typeof result.active !== 'boolean')
        throw new Error('Invalid status response')
      options.onStatusResolved?.(
        uid,
        clientId,
        typeof result.membershipActive === 'boolean'
          ? result.membershipActive
          : undefined,
      )
      return result.active
        ? 'allow'
        : 'deny'
    }
    catch {
      retryAfter = Date.now() + 1000
      return 'unavailable'
    }
    finally {
      pending -= 1
    }
  }
}

const OFFICIAL_UID_RE = /^[\w#@~=*(){}[\]:.,<>+-]{4,64}$/
const LOOPBACK_HOSTS = new Set([
  'localhost',
  '127.0.0.1',
  '[::1]',
  '::1',
])

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase()
    return LOOPBACK_HOSTS.has(host) || host.endsWith('.localhost')
  }
  catch {
    return false
  }
}

function validateAudienceClaim(
  aud: unknown,
  todoResource: string,
  allowedExtraAud: string | null,
): boolean {
  if (!todoResource)
    return false
  let values: unknown[]
  if (typeof aud === 'string') {
    values = [aud]
  }
  else if (Array.isArray(aud) && aud.length > 0) {
    values = aud
  }
  else {
    return false
  }
  for (const entry of values) {
    if (typeof entry !== 'string')
      return false
    if (entry === todoResource)
      continue
    if (allowedExtraAud && entry === allowedExtraAud)
      continue
    return false
  }
  return values.includes(todoResource)
}

/**
 * Create an external OIDC/OAuth2 Bearer JWT verifier (aligned with official YunLeFun EdDSA at+jwt policy).
 */
export function createExternalAuthVerifier(options: ExternalAuthVerifierOptions): AuthVerifier {
  const issuer = options.issuer.replace(/\/+$/, '')
  const algs = (options.algorithms?.length
    ? options.algorithms
    : ['EdDSA']).filter((alg) => {
    if (alg.toUpperCase().startsWith('HS'))
      throw new Error('External verifier cannot accept symmetric HS* algorithms')
    return true
  })
  const expectedTyp = options.expectedTyp === undefined
    ? 'at+jwt'
    : options.expectedTyp
  const maxTokenAgeSeconds = options.maxTokenAgeSeconds ?? 300
  const requireAzpMatch = options.requireAzpMatch ?? true
  const allowUserinfoAud = options.allowUserinfoAud ?? true
  const rawClientIds = options.allowedClientIds?.length
    ? options.allowedClientIds
    : [...DEFAULT_EXTERNAL_ALLOWED_CLIENT_IDS]
  const allowsAllClients = rawClientIds.includes('*')
  const allowedClients = allowsAllClients
    ? null
    : new Set(rawClientIds)
  const allowedSubjects = options.allowedSubjects?.length
    ? new Set(options.allowedSubjects)
    : null
  const allowsAllSubjects = allowedSubjects?.has('*') ?? false
  const requireSubjectAllowlist = options.requireSubjectAllowlist ?? false
  const requireAccountStatusCheck = options.requireAccountStatusCheck ?? false
  const allowedExtraAud = allowUserinfoAud
    ? `${issuer}/oauth2/userinfo`
    : null

  const jwks = options.jwks ?? createRemoteJWKSet(new URL(options.jwksUrl), {
    timeoutDuration: 2_000,
  })
  const usesYunleAuthSdk
    = algs.length === 1
      && algs[0] === 'EdDSA'
      && expectedTyp === 'at+jwt'
      && requireAzpMatch
  const allowLocalhostHttp
    = isLoopbackUrl(issuer) || isLoopbackUrl(options.todoResource) || isLoopbackUrl(options.jwksUrl)

  return {
    async verifyAccessToken(token: string, requiredScope: string): Promise<AuthPrincipal> {
      if (requireSubjectAllowlist && !allowedSubjects)
        throw new AuthVerificationError(503, 'service_unavailable', '服务端尚未配置访问白名单')
      if (requireAccountStatusCheck && !options.checkAccountStatus)
        throw new AuthVerificationError(503, 'status_unavailable', '账号状态服务尚未配置')

      let payload: Record<string, unknown>
      if (usesYunleAuthSdk) {
        try {
          const verified = await verifyYunleAccessToken(token, {
            resource: options.todoResource,
            issuer,
            jwksUri: options.jwksUrl,
            ...(maxTokenAgeSeconds > 0
              ? { maxTokenAgeSeconds }
              : {}),
            allowLocalhostHttp,
          }, {
            ...(options.jwks
              ? { key: options.jwks }
              : {}),
          })
          payload = verified.claims as Record<string, unknown>
        }
        catch (error) {
          if (error instanceof YunleAuthVerificationError && error.statusCode === 503)
            throw new AuthVerificationError(503, 'auth_unavailable', '无法验证外部认证密钥，请稍后重试')
          throw new AuthVerificationError(401, 'invalid_token', '访问令牌已过期或签名无效')
        }
      }
      else {
        try {
          const verified = await jwtVerify(token, jwks, {
            issuer,
            algorithms: algs,
            ...(expectedTyp
              ? { typ: expectedTyp }
              : {}),
            ...(maxTokenAgeSeconds > 0
              ? { maxTokenAge: `${maxTokenAgeSeconds}s` }
              : {}),
            requiredClaims: requireAzpMatch
              ? [
                  'sub',
                  'iat',
                  'exp',
                  'azp',
                  'client_id',
                ]
              : ['sub', 'iat', 'exp'],
          })
          payload = verified.payload as Record<string, unknown>
        }
        catch (error) {
          if (
            error instanceof errors.JWKSInvalid
            || error instanceof errors.JWKSTimeout
            || error instanceof TypeError
            || (error instanceof errors.JOSEError && error.code === 'ERR_JOSE_GENERIC')
          ) {
            throw new AuthVerificationError(503, 'auth_unavailable', '无法验证外部认证密钥，请稍后重试')
          }
          throw new AuthVerificationError(401, 'invalid_token', '访问令牌已过期或签名无效')
        }
      }

      if (!validateAudienceClaim(payload.aud, options.todoResource, allowedExtraAud))
        throw new AuthVerificationError(401, 'invalid_token', '访问令牌受众与当前服务不匹配')

      const uid = typeof payload.sub === 'string'
        ? payload.sub
        : ''
      if (!uid || !OFFICIAL_UID_RE.test(uid))
        throw new AuthVerificationError(401, 'invalid_token', '访问令牌主体标识无效')

      const clientId = typeof payload.client_id === 'string'
        ? payload.client_id
        : ''
      const azp = typeof payload.azp === 'string'
        ? payload.azp
        : ''
      if (requireAzpMatch) {
        if (!clientId || !azp || azp !== clientId)
          throw new AuthVerificationError(401, 'invalid_token', '访问令牌客户端声明不匹配')
      }
      const effectiveClientId = clientId || azp || 'unknown'

      if (allowedClients && !allowedClients.has(effectiveClientId))
        throw new AuthVerificationError(401, 'invalid_token', '当前客户端未授权访问待办服务')

      const scopes = typeof payload.scope === 'string'
        ? payload.scope.split(' ')
        : []
      if (!scopes.includes(requiredScope))
        throw new AuthVerificationError(403, 'insufficient_scope', `缺少所需权限范围: ${requiredScope}`)

      if (allowedSubjects && !allowsAllSubjects && !allowedSubjects.has(uid))
        throw new AuthVerificationError(403, 'forbidden', '当前账号未在待办服务白名单中')

      if (options.checkAccountStatus) {
        let decision: AccountStatusDecision
        try {
          decision = await options.checkAccountStatus(uid, effectiveClientId)
        }
        catch {
          throw new AuthVerificationError(503, 'status_unavailable', '账号状态服务暂不可用')
        }
        if (decision === 'unavailable')
          throw new AuthVerificationError(503, 'status_unavailable', '账号状态服务暂不可用')
        if (decision === 'deny')
          throw new AuthVerificationError(403, 'forbidden', '当前账号尚未开通或已停用云待办权限')
      }

      return {
        uid,
        clientId: effectiveClientId,
        scopes,
      }
    },
  }
}
