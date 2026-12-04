import type { AuthPrincipal, AuthVerifier } from './types.js'
import { decodeProtectedHeader, errors, jwtVerify } from 'jose'
import { AuthVerificationError } from './types.js'

export interface SelfHostedAuthVerifierOptions {
  authOrigin: string
  todoResource: string
  jwtSecret: string
  now?: () => number
  getUserAuthState?: (uid: string) => Promise<{ disabled: boolean, authVersion: number } | null>
}

const textEncoder = new TextEncoder()

/**
 * Verify HS256 Bearer access tokens issued by the built-in self-hosted OAuth2 provider.
 */
export function createSelfHostedAuthVerifier(options: SelfHostedAuthVerifierOptions): AuthVerifier {
  const issuer = `${options.authOrigin.replace(/\/+$/, '')}/api/auth`
  const secretKey = textEncoder.encode(options.jwtSecret)

  return {
    async verifyAccessToken(token: string, requiredScope: string): Promise<AuthPrincipal> {
      let typ: string | undefined
      try {
        const header = decodeProtectedHeader(token)
        typ = typeof header.typ === 'string'
          ? header.typ
          : undefined
      }
      catch {
        throw new AuthVerificationError(401, 'invalid_token', '访问令牌格式无效')
      }
      if (typ?.toLowerCase() !== 'at+jwt')
        throw new AuthVerificationError(401, 'invalid_token', '访问令牌类型无效')

      let payload: Record<string, unknown>
      try {
        const verified = await jwtVerify(token, secretKey, {
          issuer,
          audience: options.todoResource,
          algorithms: ['HS256'],
          ...(options.now
            ? {
                currentDate: new Date(options.now()),
              }
            : {}),
          requiredClaims: [
            'sub',
            'iat',
            'exp',
            'client_id',
            'azp',
            'av',
          ],
        })
        payload = verified.payload as Record<string, unknown>
      }
      catch (error) {
        if (error instanceof errors.JOSEError)
          throw new AuthVerificationError(401, 'invalid_token', '访问令牌已过期或签名无效')
        throw new AuthVerificationError(401, 'invalid_token', '访问令牌校验失败')
      }

      const uid = typeof payload.sub === 'string'
        ? payload.sub.trim()
        : ''
      const clientId = typeof payload.client_id === 'string'
        ? payload.client_id.trim()
        : ''
      const azp = typeof payload.azp === 'string'
        ? payload.azp.trim()
        : ''
      const av = typeof payload.av === 'number' && Number.isInteger(payload.av)
        ? payload.av
        : null
      if (!uid || !clientId || azp !== clientId || av === null)
        throw new AuthVerificationError(401, 'invalid_token', '访问令牌声明无效')

      const scopes = typeof payload.scope === 'string'
        ? payload.scope.split(/\s+/).filter(Boolean)
        : []
      if (!scopes.includes(requiredScope))
        throw new AuthVerificationError(403, 'insufficient_scope', `缺少所需权限范围: ${requiredScope}`)

      if (options.getUserAuthState) {
        const state = await options.getUserAuthState(uid)
        if (!state || state.disabled)
          throw new AuthVerificationError(403, 'account_disabled', '当前账号已被停用或不存在')
        if (state.authVersion !== av)
          throw new AuthVerificationError(401, 'invalid_token', '访问令牌已失效，请重新登录')
      }

      return {
        uid,
        clientId,
        scopes,
      }
    },
  }
}
