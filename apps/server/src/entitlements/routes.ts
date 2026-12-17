import type { Context } from 'hono'
import type { AiPointsConfig } from '../ai-runtime.js'
import type { AttachmentQuotaResolver } from '../attachments/quota.js'
import type { TodoAttachmentStore } from '../attachments/types.js'
import type { AuthPrincipal, AuthVerifier } from '../auth/types.js'
import type { TodoStore } from '../todo/store.js'
import type { TodoTaskValue } from '../todo/types.js'
import type { EntitlementResolver, TodoEntitlementsSnapshot, TodoUsageSummary } from './types.js'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { generate } from '../ai-runtime.js'
import { AttachmentQuotaUnavailableError } from '../attachments/quota.js'
import { MAX_ATTACHMENT_UPLOAD_BYTES, MAX_ATTACHMENTS_PER_TASK } from '../attachments/types.js'
import { AuthVerificationError } from '../auth/types.js'
import { BodyTooLargeError, InvalidBodyEncodingError, readTextWithLimit } from '../http-utils.js'
import { StoreUnavailableError } from '../todo/store.js'
import {
  MAX_SMART_ADD_IMAGE_BODY_BYTES,
  MAX_SMART_ADD_IMAGE_BYTES,
  MAX_SMART_ADD_TEXT_BODY_BYTES,
  parseDrafts,
  suggestTasks,
  suggestTasksFromImage,
  TODO_VISION_APP_ID,
  validateSmartAddImage,
  validDay,
} from './smart-add.js'

export interface SmartAddVisionOptions {
  apiKey: string
  baseUrl: string
  model: string
}

export interface CreateEntitlementRoutesOptions {
  deepSeekApiKey?: string
  todoPoints?: AiPointsConfig
  todoVisionPoints?: AiPointsConfig
  smartAddVision?: SmartAddVisionOptions
  fetchImpl?: typeof fetch
  store: TodoStore
  authVerifier: AuthVerifier
  entitlementResolver: EntitlementResolver
  quotaResolver?: AttachmentQuotaResolver
  attachmentStore?: TodoAttachmentStore
  attachmentsEnabled: boolean
  now?: () => number
}

const SMART_ADD_OFFICIAL_CLIENTS = new Set([
  'todo-web',
  'todo-ios',
  'todo-macos',
  'todo-android',
  'todo-windows',
])

const LOWERCASE_UUID_RE = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/

function extractBearerToken(headerValue: string | undefined): string | null {
  if (!headerValue)
    return null
  const match = headerValue.match(/^Bearer ([\w.-]{16,8192})$/i)
  return match ? match[1] : null
}

function sendJsonError(
  c: Context,
  status: 400 | 401 | 402 | 403 | 409 | 413 | 422 | 429 | 502 | 503,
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

const textEncoder = new TextEncoder()
const ALLOWED_SMART_ADD_KEYS = new Set([
  'text',
  'image',
  'today',
  'requestId',
  'maxMicroPoints',
])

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
  app.post(
    '/smart-add',
    bodyLimit({
      maxSize: MAX_SMART_ADD_IMAGE_BODY_BYTES,
      onError: c => sendJsonError(c, 413, 'payload_too_large', '请求体超出大小限制'),
    }),
    async (c) => {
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

      let rawBody: string
      try {
        rawBody = await readTextWithLimit(c.req.raw, MAX_SMART_ADD_IMAGE_BODY_BYTES)
      }
      catch (error) {
        if (error instanceof BodyTooLargeError)
          return sendJsonError(c, 413, error.code, error.message)
        if (error instanceof InvalidBodyEncodingError)
          return sendJsonError(c, 400, error.code, error.message)
        return sendJsonError(c, 400, 'invalid_input', '无法读取请求内容')
      }

      let parsedInput: unknown
      try {
        parsedInput = JSON.parse(rawBody)
      }
      catch {
        return sendJsonError(c, 400, 'invalid_input', '请求体必须是有效 JSON')
      }
      if (!parsedInput || typeof parsedInput !== 'object' || Array.isArray(parsedInput))
        return sendJsonError(c, 400, 'invalid_input', '请求体必须是 JSON 对象')

      const input = parsedInput as Record<string, unknown>
      if (Object.keys(input).some(key => !ALLOWED_SMART_ADD_KEYS.has(key)))
        return sendJsonError(c, 400, 'invalid_input', '请求包含不支持的字段')

      const hasImage = input.image !== undefined
      if (!hasImage && textEncoder.encode(rawBody).byteLength > MAX_SMART_ADD_TEXT_BODY_BYTES)
        return sendJsonError(c, 413, 'payload_too_large', '文本请求体超出大小限制')

      if (!validDay(input.today))
        return sendJsonError(c, 400, 'invalid_input', '请输入 1 到 2000 个字符和有效日期')
      const today = input.today

      if (input.requestId !== undefined && (typeof input.requestId !== 'string' || !LOWERCASE_UUID_RE.test(input.requestId)))
        return sendJsonError(c, 400, 'invalid_request_id', '请求标识格式无效')

      const points = hasImage ? options.todoVisionPoints : options.todoPoints
      const directTextKey = !hasImage
        ? options.deepSeekApiKey
        : undefined
      const directVision = hasImage ? options.smartAddVision : undefined

      if (points && !SMART_ADD_OFFICIAL_CLIENTS.has(clientId))
        return sendJsonError(c, 403, 'ai_authorization_required', '请使用云待办官方客户端使用智能添加')

      if (hasImage && !points && !directVision)
        return sendJsonError(c, 503, 'smart_add_image_unavailable', '服务端暂未开启云端识图功能')
      if (!hasImage && !points && !directTextKey)
        return sendJsonError(c, 503, 'ai_unavailable', '服务端暂未配置 DeepSeek')

      if (points && typeof input.requestId !== 'string')
        return sendJsonError(c, 400, 'invalid_request_id', '点数模式下请提供有效的请求标识')
      const requestId = typeof input.requestId === 'string'
        ? input.requestId
        : ''

      if (points && input.maxMicroPoints !== undefined && input.maxMicroPoints !== points.maxMicroPoints)
        return sendJsonError(c, 400, 'billing_policy_changed', '计费配置已更新，请重试')
      if (!points && input.maxMicroPoints !== undefined)
        return sendJsonError(c, 409, 'channel_changed', '识别渠道已变化，请重新尝试')

      let trimmedText = ''
      if (hasImage) {
        if (input.text !== undefined) {
          if (typeof input.text !== 'string' || input.text.length > 2000)
            return sendJsonError(c, 400, 'invalid_input', '补充说明长度不能超过 2000 个字符')
          trimmedText = input.text.trim()
        }
      }
      else {
        if (typeof input.text !== 'string' || !input.text.trim() || input.text.length > 2000)
          return sendJsonError(c, 400, 'invalid_input', '请输入 1 到 2000 个字符和有效日期')
        trimmedText = input.text.trim()
      }

      const now = nowFn()
      for (const [id, until] of cooldown) {
        if (until <= now)
          cooldown.delete(id)
      }
      if (cooldown.has(uid))
        return sendJsonError(c, 429, 'rate_limited', '请稍后再试')

      let validatedImageDataUrl: string | undefined
      if (hasImage) {
        try {
          validateSmartAddImage(input.image)
          validatedImageDataUrl = input.image as string
        }
        catch {
          return sendJsonError(c, 400, 'invalid_image', '请上传不超过 1 MB 的有效 JPEG 图片')
        }
      }

      // Keep one in-flight request per account across text and image modes.
      cooldown.set(uid, Number.POSITIVE_INFINITY)
      try {
        if (points) {
          const response = await generate(options.fetchImpl ?? fetch, points, {
            appId: hasImage ? TODO_VISION_APP_ID : 'todo',
            capability: hasImage ? 'smart-add-image' : 'smart-add',
            uid,
            requestId,
            input: hasImage
              ? {
                  image: validatedImageDataUrl!,
                  ...(trimmedText
                    ? { text: trimmedText }
                    : {}),
                  today,
                }
              : {
                  text: trimmedText,
                  today,
                },
            ...(hasImage
              ? { timeoutMs: 55_000 }
              : {}),
          })
          if (response.status !== 200) {
            const mapped = {
              402: { error: 'ai_points_insufficient', message: '当前账号 AI 点数不足，暂无法使用智能添加' },
              409: { error: 'idempotency_conflict', message: '本次识别请求已处理，请稍后重试' },
              422: { error: 'invalid_tasks', message: '未能识别到有效待办，请补充描述后重试' },
              429: { error: 'rate_limited', message: '操作过于频繁，请稍后再试' },
            } as const
            const entry = mapped[response.status]
            return sendJsonError(c, response.status, entry.error, entry.message)
          }
          const tasks = parseDrafts(JSON.stringify(response.result))
          c.header('Yunle-Todo-Subject', uid)
          return c.json({ tasks, chargedMicroPoints: response.chargedMicroPoints, operationId: response.operationId })
        }

        const tasks = hasImage
          ? await suggestTasksFromImage(options.fetchImpl ?? fetch, directVision!, {
              image: validatedImageDataUrl!,
              text: trimmedText || undefined,
              today,
            })
          : await suggestTasks(options.fetchImpl ?? fetch, directTextKey!, trimmedText, today)
        c.header('Yunle-Todo-Subject', uid)
        return c.json({ tasks })
      }
      catch {
        if (points)
          return sendJsonError(c, 503, 'runtime_unavailable', '云端识别超时或暂不可用，请稍后重试')
        return sendJsonError(c, 502, 'provider_failed', hasImage ? '图片识别失败，请更换更清晰的图片或稍后重试' : '未能识别有效待办，请缩短内容或稍后重试')
      }
      finally {
        cooldown.set(uid, now + 10000)
      }
    },
  )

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

      const visionEnabled = Boolean(
        (options.todoVisionPoints && SMART_ADD_OFFICIAL_CLIENTS.has(principalOrResp.clientId))
        || options.smartAddVision,
      )

      const payload: TodoEntitlementsSnapshot = {
        ...entitlements,
        ...(options.todoPoints
          ? {
              smartAddPoints: {
                maxMicroPoints: options.todoPoints.maxMicroPoints,
                authorized: SMART_ADD_OFFICIAL_CLIENTS.has(principalOrResp.clientId),
              },
            }
          : {}),
        smartAddImage: {
          enabled: visionEnabled,
          maxImageBytes: MAX_SMART_ADD_IMAGE_BYTES,
        },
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
