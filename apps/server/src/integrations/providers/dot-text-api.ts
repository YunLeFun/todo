import type { TodoIntegrationScope } from '../todo-summary.js'
import type { IntegrationProvider } from '../types.js'
import { buildTodoCardSummary, isValidTimeZone, TODO_INTEGRATION_SCOPES } from '../todo-summary.js'
import { IntegrationValidationError } from '../types.js'

export const DOT_TEXT_API_PROVIDER_ID = 'dot_text_api'

const DEFAULT_DOT_API_BASE_URL = 'https://dot.mindreset.tech'
const DEFAULT_NFC_LINK = 'https://todo.yunle.fun'
const DEVICE_ID_RE = /^[\w-]{4,64}$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const CUSTOM_SCHEME_RE = /^[a-z][a-z0-9+.-]{1,31}:\/\/\S*$/i
const BLOCKED_LINK_SCHEMES = [
  'javascript:',
  'data:',
  'vbscript:',
  'file:',
]

export interface DotTextApiConfig {
  deviceId: string
  taskType: 'loop' | 'fixed'
  taskKey?: string
  taskAlias?: string
  refreshNow: boolean
  scope: TodoIntegrationScope
  listId?: string
  maxItems: number
  titleOverride?: string
  link?: string
  timeZone: string
  secretHint?: string
}

export interface CreateDotTextApiProviderOptions {
  apiBaseUrl?: string
  defaultLink?: string
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function hasWhitespaceOrControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x20 || code === 0x7F)
      return true
  }
  return false
}

function validateLinkValue(raw: unknown, fallbackLink: string): string | undefined {
  if (raw === undefined)
    return fallbackLink || undefined
  if (typeof raw !== 'string')
    throw new IntegrationValidationError('invalid_link', 'NFC 跳转链接格式无效')
  const trimmed = raw.trim()
  if (!trimmed)
    return undefined
  if (trimmed.length > 512)
    throw new IntegrationValidationError('invalid_link', 'NFC 跳转链接长度不能超过 512 个字符')
  if (hasWhitespaceOrControlChar(trimmed) || /\s/.test(trimmed))
    throw new IntegrationValidationError('invalid_link', 'NFC 跳转链接不能包含空白或控制字符')
  const lower = trimmed.toLowerCase()
  if (BLOCKED_LINK_SCHEMES.some(prefix => lower.startsWith(prefix)))
    throw new IntegrationValidationError('invalid_link', '不允许使用该协议的跳转链接')
  if (lower.startsWith('https://') || lower.startsWith('http://')) {
    try {
      const parsed = new URL(trimmed)
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:')
        return trimmed
    }
    catch {
      throw new IntegrationValidationError('invalid_link', 'NFC 跳转链接不是有效的 HTTP(S) URL')
    }
  }
  if (CUSTOM_SCHEME_RE.test(trimmed))
    return trimmed
  throw new IntegrationValidationError('invalid_link', 'NFC 跳转链接须为 HTTP(S) URL 或有效的 App URL Scheme')
}

/**
 * Create the MindReset Dot. Text API (`mindreset.text_api`) integration provider.
 */
export function createDotTextApiProvider(
  options: CreateDotTextApiProviderOptions = {},
): IntegrationProvider<DotTextApiConfig> {
  const apiBaseUrl = (options.apiBaseUrl?.trim() || DEFAULT_DOT_API_BASE_URL).replace(/\/+$/, '')
  const defaultLink = (options.defaultLink ?? DEFAULT_NFC_LINK).trim()

  return {
    id: DOT_TEXT_API_PROVIDER_ID,
    displayName: 'Dot. 墨水屏（Text API）',
    description: '将待办摘要自动推送到 MindReset Dot. / Quote/0 墨水屏文本卡片，支持 NFC 碰一碰直达待办。',
    requiresSecret: true,

    validateConfig(raw: unknown, existing?: DotTextApiConfig | null): DotTextApiConfig {
      if (!isPlainRecord(raw))
        throw new IntegrationValidationError('invalid_config', '集成配置必须是 JSON 对象')

      const deviceId = typeof raw.deviceId === 'string'
        ? raw.deviceId.trim()
        : ''
      if (!DEVICE_ID_RE.test(deviceId))
        throw new IntegrationValidationError('invalid_device_id', '设备序列号须为 4~64 位字母、数字、下划线或短横线')

      const taskType = raw.taskType === undefined
        ? 'loop'
        : raw.taskType
      if (taskType !== 'loop' && taskType !== 'fixed')
        throw new IntegrationValidationError('invalid_task_type', 'taskType 仅支持 loop 或 fixed')

      let taskKey: string | undefined
      if (raw.taskKey !== undefined) {
        if (typeof raw.taskKey !== 'string')
          throw new IntegrationValidationError('invalid_task_key', 'taskKey 必须是字符串')
        const trimmed = raw.taskKey.trim()
        if (trimmed.length > 128)
          throw new IntegrationValidationError('invalid_task_key', 'taskKey 长度不能超过 128 个字符')
        if (trimmed)
          taskKey = trimmed
      }

      let taskAlias: string | undefined
      if (raw.taskAlias === undefined) {
        taskAlias = '云待办'
      }
      else {
        if (typeof raw.taskAlias !== 'string')
          throw new IntegrationValidationError('invalid_task_alias', 'taskAlias 必须是字符串')
        const trimmed = raw.taskAlias.trim()
        if (trimmed.length > 100)
          throw new IntegrationValidationError('invalid_task_alias', 'taskAlias 长度不能超过 100 个字符')
        if (trimmed)
          taskAlias = trimmed
      }

      const refreshNow = raw.refreshNow === undefined
        ? true
        : raw.refreshNow
      if (typeof refreshNow !== 'boolean')
        throw new IntegrationValidationError('invalid_refresh_now', 'refreshNow 必须是布尔值')

      const scope = raw.scope === undefined
        ? 'today'
        : raw.scope
      if (typeof scope !== 'string' || !TODO_INTEGRATION_SCOPES.includes(scope as TodoIntegrationScope))
        throw new IntegrationValidationError('invalid_scope', '同步范围仅支持 today、important、planned、all 或 list')

      let listId: string | undefined
      if (scope === 'list') {
        const candidate = typeof raw.listId === 'string'
          ? raw.listId.trim()
          : ''
        if (!UUID_RE.test(candidate))
          throw new IntegrationValidationError('invalid_list_id', '选择指定清单时必须提供有效的清单 UUID')
        listId = candidate.toLowerCase()
      }

      const maxItemsRaw = raw.maxItems === undefined
        ? 5
        : raw.maxItems
      if (typeof maxItemsRaw !== 'number' || !Number.isInteger(maxItemsRaw) || maxItemsRaw < 1 || maxItemsRaw > 10)
        throw new IntegrationValidationError('invalid_max_items', '显示条数须为 1~10 的整数')

      let titleOverride: string | undefined
      if (raw.titleOverride !== undefined) {
        if (typeof raw.titleOverride !== 'string')
          throw new IntegrationValidationError('invalid_title_override', '自定义标题必须是字符串')
        const trimmed = raw.titleOverride.trim()
        if (trimmed.length > 64)
          throw new IntegrationValidationError('invalid_title_override', '自定义标题长度不能超过 64 个字符')
        if (trimmed)
          titleOverride = trimmed
      }

      const link = validateLinkValue(raw.link, defaultLink)

      const timeZoneRaw = raw.timeZone === undefined
        ? 'Asia/Shanghai'
        : raw.timeZone
      if (typeof timeZoneRaw !== 'string' || !isValidTimeZone(timeZoneRaw))
        throw new IntegrationValidationError('invalid_time_zone', '无效的 IANA 时区标识')
      const timeZone = timeZoneRaw.trim()

      return {
        deviceId,
        taskType,
        ...(taskKey
          ? { taskKey }
          : {}),
        ...(taskAlias
          ? { taskAlias }
          : {}),
        refreshNow,
        scope: scope as TodoIntegrationScope,
        ...(listId
          ? { listId }
          : {}),
        maxItems: maxItemsRaw,
        ...(titleOverride
          ? { titleOverride }
          : {}),
        ...(link
          ? { link }
          : {}),
        timeZone,
        ...(existing?.secretHint
          ? { secretHint: existing.secretHint }
          : {}),
      }
    },

    buildPreview(records, config, now) {
      return buildTodoCardSummary(records, {
        scope: config.scope,
        listId: config.listId,
        maxItems: config.maxItems,
        titleOverride: config.titleOverride,
        timeZone: config.timeZone,
      }, now)
    },

    async push(ctx) {
      const preview = this.buildPreview(ctx.records, ctx.config, ctx.now)
      const apiKey = ctx.secret?.trim()
      if (!apiKey) {
        return {
          ok: false,
          statusCode: 400,
          message: '缺少 Dot. API Key',
          preview,
        }
      }

      const payload: Record<string, unknown> = {
        taskType: ctx.config.taskType,
        refreshNow: ctx.config.taskType === 'loop'
          ? (ctx.forceRefresh ?? ctx.config.refreshNow)
          : false,
        title: preview.title,
        message: preview.message,
        signature: preview.signature,
      }
      if (ctx.config.taskKey)
        payload.taskKey = ctx.config.taskKey
      if (ctx.config.taskAlias)
        payload.taskAlias = ctx.config.taskAlias
      if (ctx.config.link)
        payload.link = ctx.config.link

      const endpoint = `${apiBaseUrl}/api/authV2/open/device/${encodeURIComponent(ctx.config.deviceId)}/text`
      let response: Response
      try {
        response = await ctx.fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(10_000),
        })
      }
      catch (error) {
        const msg = error instanceof Error && error.name === 'TimeoutError'
          ? '请求 Dot. 接口超时，请检查设备与网络状态'
          : `请求 Dot. 接口失败：${error instanceof Error
            ? error.message
            : String(error)}`
        return {
          ok: false,
          message: msg,
          preview,
        }
      }

      let bodyMessage = ''
      try {
        const json = (await response.json()) as { message?: unknown }
        if (typeof json?.message === 'string')
          bodyMessage = json.message.trim()
      }
      catch {
        // Ignore non-JSON body from upstream
      }

      if (response.ok) {
        return {
          ok: true,
          statusCode: response.status,
          message: bodyMessage || '已推送到 Dot. 墨水屏',
          preview,
        }
      }

      if (response.status === 401 || response.status === 403) {
        return {
          ok: false,
          statusCode: response.status,
          message: 'Dot. API Key 无效或无权操作该设备',
          preview,
        }
      }

      if (response.status === 404) {
        return {
          ok: false,
          statusCode: 404,
          message: '未找到设备或对应列表中的 Text API 内容项，请确认设备序列号并先在 Dot. App 添加 Text API',
          preview,
        }
      }

      if (response.status === 429) {
        const retryAfterRaw = response.headers.get('Retry-After')?.trim()
        const parsedRetry = retryAfterRaw
          ? Number.parseInt(retryAfterRaw, 10)
          : Number.NaN
        const retryAfterSeconds = Number.isFinite(parsedRetry) && parsedRetry > 0
          ? parsedRetry
          : undefined
        return {
          ok: false,
          statusCode: 429,
          ...(retryAfterSeconds
            ? { retryAfterSeconds }
            : {}),
          message: retryAfterSeconds
            ? `刷新过于频繁，请在 ${retryAfterSeconds} 秒后再试`
            : '刷新过于频繁，请稍后再试',
          preview,
        }
      }

      return {
        ok: false,
        statusCode: response.status,
        message: bodyMessage || `Dot. 接口返回异常（HTTP ${response.status}）`,
        preview,
      }
    },
  }
}
