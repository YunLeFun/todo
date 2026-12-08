import type { Context } from 'hono'
import type { AuthPrincipal, AuthVerifier } from '../auth/types.js'
import type { EntitlementResolver } from '../entitlements/types.js'
import type { IntegrationDispatcher } from './dispatcher.js'
import { Hono } from 'hono'
import { AuthVerificationError } from '../auth/types.js'
import { BodyTooLargeError, InvalidBodyEncodingError, readTextWithLimit } from '../http-utils.js'
import { UnknownIntegrationProviderError } from './dispatcher.js'
import {
  IntegrationEncryptionUnconfiguredError,
  IntegrationStorageNotReadyError,
  IntegrationValidationError,
} from './types.js'

export interface CreateIntegrationRoutesOptions {
  dispatcher: IntegrationDispatcher
  authVerifier: AuthVerifier
  entitlementResolver?: EntitlementResolver
  now?: () => number
}

const MAX_INTEGRATION_BODY_BYTES = 65_536
const MANUAL_PUSH_MAX_TRACKED = 2048

function extractBearerToken(headerValue: string | undefined): string | null {
  if (!headerValue)
    return null
  const match = headerValue.match(/^Bearer ([\w.-]{16,8192})$/i)
  return match ? match[1] : null
}

function sendJsonError(
  c: Context,
  status: 400 | 401 | 403 | 404 | 413 | 429 | 503,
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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Create Hono routes under `/v1/integrations` for configuring and triggering external integrations.
 */
export function createIntegrationRoutes(options: CreateIntegrationRoutesOptions): Hono {
  const app = new Hono()
  const nowFn = options.now ?? (() => Date.now())
  const lastManualPushAt = new Map<string, number>()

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

  async function parseJsonObjectBody(c: Context, allowEmpty = false): Promise<Record<string, unknown> | Response> {
    let rawText: string
    try {
      rawText = await readTextWithLimit(c.req.raw, MAX_INTEGRATION_BODY_BYTES)
    }
    catch (error) {
      if (error instanceof BodyTooLargeError)
        return sendJsonError(c, 413, error.code, error.message)
      if (error instanceof InvalidBodyEncodingError)
        return sendJsonError(c, 400, error.code, error.message)
      throw error
    }

    if (!rawText.trim() && allowEmpty)
      return {}

    let parsed: unknown
    try {
      parsed = JSON.parse(rawText)
    }
    catch {
      return sendJsonError(c, 400, 'invalid_json', '请求体不是有效的 JSON')
    }

    if (!isPlainRecord(parsed))
      return sendJsonError(c, 400, 'invalid_body', '请求体必须是 JSON 对象')

    return parsed
  }

  function handleIntegrationError(c: Context, error: unknown): Response | null {
    if (error instanceof UnknownIntegrationProviderError)
      return sendJsonError(c, 404, 'unknown_provider', error.message)
    if (error instanceof IntegrationValidationError)
      return sendJsonError(c, error.status, error.code, error.message)
    if (error instanceof IntegrationEncryptionUnconfiguredError)
      return sendJsonError(c, 503, 'integration_encryption_unconfigured', error.message)
    if (error instanceof IntegrationStorageNotReadyError)
      return sendJsonError(c, 503, 'integration_storage_not_ready', error.message)
    return null
  }

  app.get('/', async (c) => {
    const principalOrResp = await requireAuth(c, 'todos:read')
    if (principalOrResp instanceof Response)
      return principalOrResp

    try {
      const [payload, entitlements] = await Promise.all([
        options.dispatcher.listForUser(principalOrResp.uid),
        options.entitlementResolver
          ? options.entitlementResolver.resolve(principalOrResp.uid, principalOrResp.clientId)
          : Promise.resolve(null),
      ])
      c.header('Yunle-Todo-Subject', principalOrResp.uid)
      c.header('Cache-Control', 'private, no-store')
      return c.json({
        ...payload,
        autoPushAllowed: entitlements?.features.dotAutoPush ?? true,
        manualPushCooldownSeconds: entitlements?.features.dotManualPushCooldownSeconds ?? 0,
      }, 200)
    }
    catch (error) {
      const handled = handleIntegrationError(c, error)
      if (handled)
        return handled
      throw error
    }
  })

  app.put('/:provider', async (c) => {
    const principalOrResp = await requireAuth(c, 'todos:write')
    if (principalOrResp instanceof Response)
      return principalOrResp

    const bodyOrResp = await parseJsonObjectBody(c, false)
    if (bodyOrResp instanceof Response)
      return bodyOrResp

    const providerId = c.req.param('provider')
    try {
      const integration = await options.dispatcher.upsertForUser(principalOrResp.uid, providerId, {
        enabled: bodyOrResp.enabled as boolean,
        config: bodyOrResp.config,
        ...(typeof bodyOrResp.secret === 'string'
          ? { secret: bodyOrResp.secret }
          : {}),
        ...(bodyOrResp.clearSecret === true
          ? { clearSecret: true }
          : {}),
      })
      c.header('Yunle-Todo-Subject', principalOrResp.uid)
      c.header('Cache-Control', 'private, no-store')
      return c.json({ integration }, 200)
    }
    catch (error) {
      const handled = handleIntegrationError(c, error)
      if (handled)
        return handled
      throw error
    }
  })

  app.delete('/:provider', async (c) => {
    const principalOrResp = await requireAuth(c, 'todos:write')
    if (principalOrResp instanceof Response)
      return principalOrResp

    const providerId = c.req.param('provider')
    try {
      await options.dispatcher.deleteForUser(principalOrResp.uid, providerId)
      c.header('Yunle-Todo-Subject', principalOrResp.uid)
      c.header('Cache-Control', 'private, no-store')
      return c.json({ ok: true }, 200)
    }
    catch (error) {
      const handled = handleIntegrationError(c, error)
      if (handled)
        return handled
      throw error
    }
  })

  app.post('/:provider/push', async (c) => {
    const principalOrResp = await requireAuth(c, 'todos:write')
    if (principalOrResp instanceof Response)
      return principalOrResp

    const bodyOrResp = await parseJsonObjectBody(c, true)
    if (bodyOrResp instanceof Response)
      return bodyOrResp

    if (bodyOrResp.dryRun !== undefined && typeof bodyOrResp.dryRun !== 'boolean')
      return sendJsonError(c, 400, 'invalid_dry_run', 'dryRun 必须是布尔值')

    const providerId = c.req.param('provider')
    try {
      let cooldownKey: string | null = null
      if (bodyOrResp.dryRun !== true && options.entitlementResolver) {
        const entitlements = await options.entitlementResolver.resolve(principalOrResp.uid, principalOrResp.clientId)
        const cooldownSeconds = !entitlements.features.dotAutoPush
          ? entitlements.features.dotManualPushCooldownSeconds
          : 0
        if (cooldownSeconds > 0) {
          cooldownKey = `${principalOrResp.uid}:${providerId}`
          const lastMemoryMs = lastManualPushAt.get(cooldownKey)
          const lastPersistedIso = await options.dispatcher.getLastPushedAtForUser(principalOrResp.uid, providerId).catch(() => null)
          const lastPersistedMs = lastPersistedIso
            ? Date.parse(lastPersistedIso)
            : Number.NaN
          const lastMs = Math.max(
            lastMemoryMs ?? Number.NEGATIVE_INFINITY,
            Number.isFinite(lastPersistedMs)
              ? lastPersistedMs
              : Number.NEGATIVE_INFINITY,
          )
          const nowMs = nowFn()
          if (Number.isFinite(lastMs)) {
            const elapsedMs = nowMs - lastMs
            const cooldownMs = cooldownSeconds * 1000
            if (elapsedMs < cooldownMs) {
              const retryAfterSeconds = Math.max(1, Math.ceil((cooldownMs - elapsedMs) / 1000))
              c.header('Retry-After', String(retryAfterSeconds))
              return sendJsonError(
                c,
                429,
                'manual_push_rate_limited',
                `普通用户手动推送需间隔 ${cooldownSeconds} 秒（请在 ${retryAfterSeconds} 秒后重试）；升级云乐坊会员可解锁待办变更自动推送`,
              )
            }
          }
        }
      }

      const result = await options.dispatcher.pushNowForUser(principalOrResp.uid, providerId, {
        ...(bodyOrResp.config !== undefined
          ? { config: bodyOrResp.config }
          : {}),
        ...(typeof bodyOrResp.secret === 'string'
          ? { secret: bodyOrResp.secret }
          : {}),
        ...(bodyOrResp.dryRun !== undefined
          ? { dryRun: bodyOrResp.dryRun }
          : {}),
      })
      if (cooldownKey) {
        if (!lastManualPushAt.has(cooldownKey) && lastManualPushAt.size >= MANUAL_PUSH_MAX_TRACKED) {
          const oldestKey = lastManualPushAt.keys().next().value
          if (oldestKey)
            lastManualPushAt.delete(oldestKey)
        }
        lastManualPushAt.set(cooldownKey, nowFn())
      }
      c.header('Yunle-Todo-Subject', principalOrResp.uid)
      c.header('Cache-Control', 'private, no-store')
      return c.json(result, 200)
    }
    catch (error) {
      const handled = handleIntegrationError(c, error)
      if (handled)
        return handled
      throw error
    }
  })

  return app
}
