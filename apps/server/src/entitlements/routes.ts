import type { Context } from 'hono'
import type { AttachmentQuotaResolver } from '../attachments/quota.js'
import type { TodoAttachmentStore } from '../attachments/types.js'
import type { AuthPrincipal, AuthVerifier } from '../auth/types.js'
import type { TodoStore } from '../todo/store.js'
import type { TodoTaskValue } from '../todo/types.js'
import type { EntitlementResolver, TodoEntitlementsSnapshot, TodoUsageSummary } from './types.js'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { AttachmentQuotaUnavailableError } from '../attachments/quota.js'
import { MAX_ATTACHMENT_UPLOAD_BYTES, MAX_ATTACHMENTS_PER_TASK } from '../attachments/types.js'
import { AuthVerificationError } from '../auth/types.js'
import { StoreUnavailableError } from '../todo/store.js'
import { suggestTasks, validDay } from './smart-add.js'

export interface CreateEntitlementRoutesOptions {
  deepSeekApiKey?: string
  fetchImpl?: typeof fetch
  store: TodoStore
  authVerifier: AuthVerifier
  entitlementResolver: EntitlementResolver
  quotaResolver?: AttachmentQuotaResolver
  attachmentStore?: TodoAttachmentStore
  attachmentsEnabled: boolean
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
  status: 401 | 403 | 503,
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

async function computeTodoUsage(store: TodoStore, uid: string): Promise<TodoUsageSummary> {
  if (store.getUsageSummary)
    return store.getUsageSummary(uid)

  const records = await store.exportLiveRecords(uid)
  let activeTasks = 0
  let totalLiveTasks = 0
  let totalLiveLists = 0
  for (const record of records) {
    if (record.deletedAt !== null || record.value === null)
      continue
    if (record.kind === 'list') {
      totalLiveLists += 1
    }
    else if (record.kind === 'task') {
      totalLiveTasks += 1
      if ((record.value as TodoTaskValue).status !== 'completed')
        activeTasks += 1
    }
  }
  return {
    activeTasks,
    totalLiveTasks,
    totalLiveLists,
  }
}

/**
 * Create `/v1/todos/entitlements` routes returning the unified user tier, feature flags, task usage, and shared drive quota.
 */
export function createEntitlementRoutes(options: CreateEntitlementRoutesOptions): Hono {
  const app = new Hono()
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

  const cooldown = new Map<string, number>()
  app.post('/smart-add', bodyLimit({ maxSize: 16384 }), async (c) => {
    c.header('Cache-Control', 'private, no-store')
    const principal = await requireAuth(c, 'todos:write')
    if (principal instanceof Response)
      return principal
    const { uid, clientId } = principal
    const access = await options.entitlementResolver.resolve(uid, clientId, { bypassCache: true }).catch(() => null)
    if (!access || access.membershipStatus === 'unavailable')
      return sendJsonError(c, 503, 'entitlements_unavailable', '暂时无法验证会员身份')
    if (access.tier !== 'member' || !access.membershipActive)
      return sendJsonError(c, 403, 'membership_required', '智能添加仅限会员使用')
    if (!options.deepSeekApiKey)
      return sendJsonError(c, 503, 'ai_unavailable', '服务端暂未配置 DeepSeek')
    const input = await c.req.json<{ today?: unknown, text?: unknown }>().catch(() => null)
    if (!input || !validDay(input.today) || typeof input.text !== 'string' || !input.text.trim() || input.text.length > 2000)
      return c.json({ message: '请输入 1 到 2000 个字符和有效日期' }, 400)
    const now = nowFn()
    for (const [id, until] of cooldown) {
      if (until <= now)
        cooldown.delete(id)
    }
    if (cooldown.has(uid))
      return c.json({ message: '请稍后再试' }, 429)
    cooldown.set(uid, now + 10000)
    try {
      const tasks = await suggestTasks(options.fetchImpl ?? fetch, options.deepSeekApiKey, input.text, input.today)
      c.header('Yunle-Todo-Subject', uid)
      return c.json({ tasks })
    }
    catch {
      return c.json({ message: '未能识别有效待办，请缩短内容或稍后重试' }, 502)
    }
  })

  app.get('/entitlements', async (c) => {
    const principalOrResp = await requireAuth(c, 'todos:read')
    if (principalOrResp instanceof Response)
      return principalOrResp

    const refreshParam = c.req.query('refresh')?.trim().toLowerCase()
    const bypassCache = refreshParam === '1' || refreshParam === 'true'

    try {
      const [entitlements, usage] = await Promise.all([
        options.entitlementResolver.resolve(principalOrResp.uid, principalOrResp.clientId, { bypassCache }),
        computeTodoUsage(options.store, principalOrResp.uid),
      ])

      let attachments: TodoEntitlementsSnapshot['attachments'] = {
        enabled: false,
        maxUploadBytes: MAX_ATTACHMENT_UPLOAD_BYTES,
        maxPerTask: MAX_ATTACHMENTS_PER_TASK,
        quota: null,
      }

      if (options.attachmentsEnabled && options.attachmentStore && options.quotaResolver) {
        const nowIso = new Date(nowFn()).toISOString()
        try {
          const [resolvedQuota, attachmentUsage] = await Promise.all([
            options.quotaResolver(principalOrResp.uid, principalOrResp.clientId),
            options.attachmentStore.getAttachmentUsage(principalOrResp.uid, nowIso),
          ])
          const usedBytes = attachmentUsage.usedBytes + resolvedQuota.externalUsedBytes
          const availableBytes = Math.max(0, resolvedQuota.quotaBytes - usedBytes - attachmentUsage.reservedBytes)
          attachments = {
            enabled: true,
            maxUploadBytes: MAX_ATTACHMENT_UPLOAD_BYTES,
            maxPerTask: MAX_ATTACHMENTS_PER_TASK,
            quota: {
              quotaBytes: resolvedQuota.quotaBytes,
              usedBytes,
              todoUsedBytes: attachmentUsage.usedBytes,
              externalUsedBytes: resolvedQuota.externalUsedBytes,
              reservedBytes: attachmentUsage.reservedBytes,
              availableBytes,
              isOverQuota: (usedBytes + attachmentUsage.reservedBytes) > resolvedQuota.quotaBytes,
            },
          }
        }
        catch (error) {
          if (error instanceof AttachmentQuotaUnavailableError) {
            attachments = {
              enabled: true,
              maxUploadBytes: MAX_ATTACHMENT_UPLOAD_BYTES,
              maxPerTask: MAX_ATTACHMENTS_PER_TASK,
              quotaUnavailable: true,
              quota: null,
            }
          }
          else {
            const msg = error instanceof Error
              ? error.message
              : String(error)
            if (/no such table:\s*todo_attachments|42P01|42501/i.test(msg)) {
              attachments = {
                enabled: true,
                maxUploadBytes: MAX_ATTACHMENT_UPLOAD_BYTES,
                maxPerTask: MAX_ATTACHMENTS_PER_TASK,
                quotaUnavailable: true,
                quota: null,
              }
            }
            else {
              throw error
            }
          }
        }
      }

      const payload: TodoEntitlementsSnapshot = {
        ...entitlements,
        usage,
        attachments,
      }

      c.header('Yunle-Todo-Subject', principalOrResp.uid)
      c.header('Cache-Control', 'private, no-store')
      return c.json(payload, 200)
    }
    catch (error) {
      if (error instanceof StoreUnavailableError)
        return sendJsonError(c, 503, 'service_unavailable', error.message)
      throw error
    }
  })

  return app
}
