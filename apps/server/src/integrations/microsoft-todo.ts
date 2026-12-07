import type { CosAttachmentClient } from '../attachments/cos-client.js'
import type { AttachmentQuotaResolver } from '../attachments/quota.js'
import type { TodoAttachmentStore } from '../attachments/types.js'
import type { ServerConfig } from '../config.js'
import type { MicrosoftIntegrationStore, StoredMicrosoftSyncSummary, TodoStore } from '../todo/store.js'
import type { TodoListValue, TodoRecord, TodoStatus, TodoTaskValue, ValidatedImportRecord } from '../todo/types.js'
import {
  ATTACHMENT_RESERVATION_TTL_MS,
  detectImageContentType,
  detectImageDimensions,
  extensionForAttachmentContentType,
  MAX_ATTACHMENT_IMAGE_DIMENSION,
  MAX_ATTACHMENT_UPLOAD_BYTES,
  MAX_ATTACHMENTS_PER_TASK,
  normalizeAttachmentContentType,
  sanitizeAttachmentFilename,
} from '../attachments/types.js'
import { decryptSecret, encryptSecret, sha256Hex } from '../crypto.js'
import {
  MAX_IMPORT_BATCH_BYTES,
  MAX_IMPORT_RECORD_BYTES,
  MAX_IMPORT_RECORDS,
  validateImportRequest,
} from '../todo/validation.js'

export const MS_TODO_SCOPES = 'https://graph.microsoft.com/Tasks.Read offline_access'
export const MS_TODO_UUID_NAMESPACE = '9e3f7c2a-5b4d-4a1e-8c6b-2d7f9a1c3e50'
export const LEGACY_CLI_BACKUP_FORMAT = 'yunlefun/microsoft-todo-backup'

const MAX_RETRIES = 2
const MAX_RETRY_AFTER_MS = 30_000
const DETAIL_CONCURRENCY = 4
const EXPAND_FALLBACK_STATUSES = new Set([400, 500, 501])
const VALID_STATUSES = new Set<string>([
  'notStarted',
  'inProgress',
  'completed',
  'waitingOnOthers',
  'deferred',
])
const VALID_IMPORTANCES = new Set<string>(['low', 'normal', 'high'])
const ISO_DATETIME_PREFIX_RE = /^(\d{4})-(\d{2})-(\d{2})(?:T\d{2}:\d{2}:\d{2})?/
const REAUTH_ERROR_CODES = new Set([
  'invalid_grant',
  'interaction_required',
  'consent_required',
  'login_required',
  'expired_token',
])
const textEncoder = new TextEncoder()

export type MsIntegrationErrorStatus = 400 | 401 | 403 | 409 | 429 | 501 | 502 | 503

export class MicrosoftIntegrationError extends Error {
  readonly status: MsIntegrationErrorStatus
  readonly code: string

  constructor(status: MsIntegrationErrorStatus, code: string, message: string) {
    super(message)
    this.name = 'MicrosoftIntegrationError'
    this.status = status
    this.code = code
  }
}

export interface MsTodoDateTime {
  dateTime?: string
  timeZone?: string
}

export interface MsTodoBody {
  content?: string
  contentType?: string
}

export interface MsTodoChecklistItem {
  id?: string
  displayName?: string
  isChecked?: boolean
}

export interface MsTodoLinkedResource {
  id?: string
  webUrl?: string
  applicationName?: string
  displayName?: string
  externalId?: string
}

export interface MsTodoTask {
  'id': string
  'title'?: string
  'status'?: string
  'importance'?: string
  'body'?: MsTodoBody | string | null
  'dueDateTime'?: MsTodoDateTime | null
  'completedDateTime'?: MsTodoDateTime | null
  'startDateTime'?: MsTodoDateTime | null
  'reminderDateTime'?: MsTodoDateTime | null
  'isReminderOn'?: boolean
  'categories'?: string[]
  'recurrence'?: unknown
  'checklistItems'?: MsTodoChecklistItem[]
  'checklistItems@odata.nextLink'?: string
  'linkedResources'?: MsTodoLinkedResource[]
  'linkedResources@odata.nextLink'?: string
  'hasAttachments'?: boolean
}

export interface MsTodoTaskAttachment {
  '@odata.type'?: string
  'id'?: string
  'name'?: string
  'contentType'?: string
  'size'?: number
  'contentBytes'?: string
}

export interface MicrosoftAttachmentImporter {
  store: TodoAttachmentStore
  cosClient: CosAttachmentClient
  quotaResolver: AttachmentQuotaResolver
  clientId?: string
}

export interface MsTodoTaskList {
  id: string
  displayName?: string
  wellknownListName?: string
}

export interface MsTodoListBundle {
  list: MsTodoTaskList
  tasks: MsTodoTask[]
}

export interface MsFetchedWorkspace {
  lists: MsTodoListBundle[]
  fetchedAt: number
}

export interface MsTokenResponse {
  token_type?: string
  scope?: string
  expires_in?: number
  access_token: string
  refresh_token?: string
}

interface GraphCollectionResponse<T> {
  'value'?: T[]
  '@odata.nextLink'?: string
}

function parseUuidHex(uuid: string): Uint8Array {
  const hex = uuid.replace(/-/g, '').toLowerCase()
  if (!/^[0-9a-f]{32}$/.test(hex))
    throw new Error(`Invalid UUID namespace: ${uuid}`)
  const bytes = new Uint8Array(16)
  for (let i = 0; i < 16; i += 1)
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return bytes
}

function formatUuidBytes(bytes: Uint8Array): string {
  const hex = [...bytes].map(b => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

export async function uuidv5(namespaceUuid: string, name: string): Promise<string> {
  const nsBytes = parseUuidHex(namespaceUuid)
  const nameBytes = textEncoder.encode(name)
  const payload = new Uint8Array(nsBytes.length + nameBytes.length)
  payload.set(nsBytes, 0)
  payload.set(nameBytes, nsBytes.length)

  const digest = new Uint8Array(await crypto.subtle.digest('SHA-1', payload))
  const out = digest.slice(0, 16)
  out[6] = (out[6] & 0x0F) | 0x50
  out[8] = (out[8] & 0x3F) | 0x80
  return formatUuidBytes(out)
}

export async function legacyCliStableId(input: unknown): Promise<string> {
  const payload = textEncoder.encode(JSON.stringify(input))
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', payload))
  const hex = [...digest].map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 32)
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20)}`
}

export async function isExistingMicrosoftTask(
  msListId: string,
  msTaskId: string,
  existingIds: ReadonlySet<string>,
): Promise<boolean> {
  const taskId = await uuidv5(MS_TODO_UUID_NAMESPACE, `ms-todo:task:${msTaskId}`)
  if (existingIds.has(taskId))
    return true
  const legacyTaskId = await legacyCliStableId([
    LEGACY_CLI_BACKUP_FORMAT,
    'task',
    msListId,
    msTaskId,
  ])
  return existingIds.has(legacyTaskId)
}

export function buildMicrosoftServerAuthorizeUrl(
  config: ServerConfig,
  params: { state: string, codeChallenge: string, prompt?: 'select_account' | 'none' | 'consent' | null },
): string {
  const authority = `${config.msTodoAuthOrigin}/${encodeURIComponent(config.msTodoTenant)}`
  const query = new URLSearchParams({
    client_id: config.msTodoClientId,
    response_type: 'code',
    redirect_uri: config.msTodoCallbackUrl,
    response_mode: 'query',
    scope: MS_TODO_SCOPES,
    state: params.state,
    code_challenge: params.codeChallenge,
    code_challenge_method: 'S256',
  })
  if (params.prompt !== null)
    query.set('prompt', params.prompt ?? 'select_account')
  return `${authority}/oauth2/v2.0/authorize?${query.toString()}`
}

async function postMicrosoftTokenEndpoint(
  config: ServerConfig,
  formParams: Record<string, string>,
  fetchImpl: typeof fetch,
  fallbackMessage: string,
): Promise<MsTokenResponse> {
  const authority = `${config.msTodoAuthOrigin}/${encodeURIComponent(config.msTodoTenant)}`
  let response: Response
  try {
    response = await fetchImpl(`${authority}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Accept': 'application/json',
      },
      body: new URLSearchParams(formParams).toString(),
      redirect: 'error',
      signal: AbortSignal.timeout(20_000),
    })
  }
  catch {
    throw new MicrosoftIntegrationError(503, 'microsoft_auth_unavailable', '无法连接微软授权服务，请稍后重试')
  }

  if (!response.ok) {
    let oauthCode = ''
    let message = `${fallbackMessage} (HTTP ${response.status})`
    try {
      const body = (await response.json()) as { error?: string, error_description?: string }
      if (typeof body.error === 'string' && body.error)
        oauthCode = body.error
      if (typeof body.error_description === 'string' && body.error_description)
        message = body.error_description
    }
    catch {
      // Ignore non-JSON error payloads.
    }
    if (REAUTH_ERROR_CODES.has(oauthCode))
      throw new MicrosoftIntegrationError(409, 'microsoft_reauth_required', '微软 To Do 授权已过期，请重新连接')
    throw new MicrosoftIntegrationError(
      response.status === 429
        ? 429
        : 502,
      oauthCode || 'microsoft_token_error',
      message,
    )
  }

  const data = (await response.json()) as Partial<MsTokenResponse>
  if (typeof data.access_token !== 'string' || !data.access_token)
    throw new MicrosoftIntegrationError(502, 'microsoft_token_error', '微软授权接口未返回有效的访问令牌')

  return data as MsTokenResponse
}

export async function exchangeMicrosoftServerCode(
  config: ServerConfig,
  params: { code: string, codeVerifier: string },
  fetchImpl: typeof fetch = fetch,
): Promise<MsTokenResponse> {
  return postMicrosoftTokenEndpoint(
    config,
    {
      client_id: config.msTodoClientId,
      client_secret: config.msTodoClientSecret,
      grant_type: 'authorization_code',
      code: params.code,
      redirect_uri: config.msTodoCallbackUrl,
      code_verifier: params.codeVerifier,
      scope: MS_TODO_SCOPES,
    },
    fetchImpl,
    '微软授权令牌换取失败',
  )
}

export async function refreshMicrosoftServerToken(
  config: ServerConfig,
  refreshToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<MsTokenResponse> {
  return postMicrosoftTokenEndpoint(
    config,
    {
      client_id: config.msTodoClientId,
      client_secret: config.msTodoClientSecret,
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      scope: MS_TODO_SCOPES,
    },
    fetchImpl,
    '微软授权令牌刷新失败',
  )
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function parseRetryAfterMs(headerValue: string | null, attempt: number): number | null {
  if (headerValue) {
    const trimmed = headerValue.trim()
    const seconds = Number(trimmed)
    if (Number.isFinite(seconds) && seconds >= 0) {
      const ms = Math.max(100, Math.round(seconds * 1000))
      return ms > MAX_RETRY_AFTER_MS
        ? null
        : ms
    }
    const dateMs = Date.parse(trimmed)
    if (!Number.isNaN(dateMs)) {
      const delta = Math.max(100, dateMs - Date.now())
      return delta > MAX_RETRY_AFTER_MS
        ? null
        : delta
    }
  }
  return Math.min(MAX_RETRY_AFTER_MS, 800 * (attempt + 1))
}

async function fetchGraphResponse(
  url: string,
  accessToken: string,
  expectedOrigin: string,
  accept: string,
  fetchImpl: typeof fetch,
  sleep: (ms: number) => Promise<void>,
): Promise<Response> {
  let parsedUrl: URL
  try {
    parsedUrl = new URL(url)
  }
  catch {
    throw new MicrosoftIntegrationError(502, 'microsoft_graph_error', '无效的 Microsoft Graph 请求地址')
  }

  if (parsedUrl.origin !== expectedOrigin)
    throw new MicrosoftIntegrationError(502, 'microsoft_graph_error', '拒绝向非可信域名发送 Microsoft Graph 令牌')

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
    let response: Response
    try {
      response = await fetchImpl(parsedUrl.toString(), {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: accept,
        },
        redirect: 'error',
        signal: AbortSignal.timeout(25_000),
      })
    }
    catch {
      if (attempt < MAX_RETRIES) {
        await sleep(800 * (attempt + 1))
        continue
      }
      throw new MicrosoftIntegrationError(503, 'microsoft_graph_error', '暂时无法连接 Microsoft Graph，请稍后重试')
    }

    if (response.status === 429 || response.status === 503) {
      const delayMs = parseRetryAfterMs(response.headers.get('Retry-After'), attempt)
      if (delayMs === null)
        throw new MicrosoftIntegrationError(429, 'microsoft_throttled', '微软 Graph 请求限流中，请稍后再试')
      if (attempt < MAX_RETRIES) {
        await response.body?.cancel().catch(() => undefined)
        await sleep(delayMs)
        continue
      }
      throw new MicrosoftIntegrationError(429, 'microsoft_throttled', '微软 Graph 请求限流中，请稍后再试')
    }

    if (!response.ok) {
      if (response.status === 401)
        throw new MicrosoftIntegrationError(409, 'microsoft_reauth_required', '微软 To Do 授权已过期，请重新连接')
      let message = `读取微软 To Do 数据失败 (HTTP ${response.status})`
      try {
        const body = (await response.json()) as { error?: { message?: string } }
        if (typeof body.error?.message === 'string' && body.error.message)
          message = body.error.message
      }
      catch {
        // Ignore non-JSON error body.
      }
      throw new MicrosoftIntegrationError(502, 'microsoft_graph_error', message)
    }

    return response
  }

  throw new MicrosoftIntegrationError(503, 'microsoft_graph_error', 'Microsoft Graph 请求重试次数已达上限')
}

async function fetchGraphJson<T>(
  url: string,
  accessToken: string,
  expectedOrigin: string,
  fetchImpl: typeof fetch,
  sleep: (ms: number) => Promise<void>,
): Promise<T> {
  const response = await fetchGraphResponse(url, accessToken, expectedOrigin, 'application/json', fetchImpl, sleep)
  return response.json() as Promise<T>
}

async function fetchGraphBinary(
  url: string,
  accessToken: string,
  expectedOrigin: string,
  fetchImpl: typeof fetch,
  sleep: (ms: number) => Promise<void>,
  maxBytes: number,
): Promise<Uint8Array | null> {
  const response = await fetchGraphResponse(url, accessToken, expectedOrigin, '*/*', fetchImpl, sleep)
  const declaredLen = response.headers.get('content-length')
  if (declaredLen) {
    const n = Number.parseInt(declaredLen, 10)
    if (Number.isFinite(n) && n > maxBytes) {
      await response.body?.cancel().catch(() => undefined)
      return null
    }
  }
  if (!response.body) {
    const buf = await response.arrayBuffer()
    if (buf.byteLength <= 0 || buf.byteLength > maxBytes)
      return null
    return new Uint8Array(buf)
  }

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done)
        break
      if (!value || value.byteLength === 0)
        continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        return null
      }
      chunks.push(value)
    }
  }
  finally {
    reader.releaseLock()
  }
  if (total <= 0)
    return null
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

async function fetchAllPages<T>(
  initialUrl: string,
  accessToken: string,
  expectedOrigin: string,
  fetchImpl: typeof fetch,
  sleep: (ms: number) => Promise<void>,
  maxItems = Number.POSITIVE_INFINITY,
): Promise<T[]> {
  const results: T[] = []
  const seen = new Set<string>()
  let nextUrl: string | undefined = initialUrl

  while (nextUrl) {
    if (seen.has(nextUrl))
      throw new MicrosoftIntegrationError(502, 'microsoft_graph_error', 'Microsoft Graph 返回了重复分页链接')
    seen.add(nextUrl)
    const page: GraphCollectionResponse<T> = await fetchGraphJson<GraphCollectionResponse<T>>(
      nextUrl,
      accessToken,
      expectedOrigin,
      fetchImpl,
      sleep,
    )
    if (!page || typeof page !== 'object' || !Array.isArray(page.value))
      throw new MicrosoftIntegrationError(502, 'microsoft_graph_error', 'Microsoft Graph 返回了无效的列表结构')
    results.push(...page.value)
    if (results.length >= maxItems)
      break
    const rawNextLink = page['@odata.nextLink']
    if (rawNextLink === undefined || rawNextLink === null) {
      nextUrl = undefined
    }
    else if (typeof rawNextLink === 'string' && rawNextLink.trim()) {
      nextUrl = rawNextLink
    }
    else {
      throw new MicrosoftIntegrationError(502, 'microsoft_graph_error', 'Microsoft Graph 返回了无效的分页链接')
    }
  }

  return results.slice(0, maxItems)
}

async function runWithConcurrency<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (!items.length)
    return
  let cursor = 0
  let firstError: unknown = null
  const workerCount = Math.min(concurrency, items.length)

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (!firstError) {
        const index = cursor++
        if (index >= items.length)
          break
        try {
          await worker(items[index])
        }
        catch (error) {
          if (!firstError)
            firstError = error
          break
        }
      }
    }),
  )

  if (firstError)
    throw firstError
}

export async function fetchMicrosoftTodoWorkspaceServer(
  accessToken: string,
  options: {
    graphOrigin: string
    fetchImpl?: typeof fetch
    sleep?: (ms: number) => Promise<void>
    shouldFetchTaskDetails?: (list: MsTodoTaskList, task: MsTodoTask) => boolean | Promise<boolean>
  },
): Promise<MsFetchedWorkspace> {
  const graphOrigin = options.graphOrigin.replace(/\/+$/, '')
  const expectedOrigin = new URL(graphOrigin).origin
  const fetchImpl = options.fetchImpl ?? fetch
  const sleep = options.sleep ?? defaultSleep

  const lists = await fetchAllPages<MsTodoTaskList>(
    `${graphOrigin}/v1.0/me/todo/lists`,
    accessToken,
    expectedOrigin,
    fetchImpl,
    sleep,
  )

  for (const list of lists) {
    if (!list || typeof list.id !== 'string' || !list.id.trim())
      throw new MicrosoftIntegrationError(502, 'microsoft_graph_error', 'Microsoft Graph 返回了缺少 ID 的清单')
  }

  interface DetailJob {
    task: MsTodoTask
    checklistUrl?: string
    linkedResourcesUrl?: string
  }

  const bundles: MsTodoListBundle[] = []
  const detailJobs: DetailJob[] = []

  for (const list of lists) {
    const encodedList = encodeURIComponent(list.id)
    const expandedUrl = `${graphOrigin}/v1.0/me/todo/lists/${encodedList}/tasks?$expand=checklistItems,linkedResources`
    const plainUrl = `${graphOrigin}/v1.0/me/todo/lists/${encodedList}/tasks`

    let tasks: MsTodoTask[]
    try {
      tasks = await fetchAllPages<MsTodoTask>(expandedUrl, accessToken, expectedOrigin, fetchImpl, sleep)
    }
    catch (error) {
      if (
        error instanceof MicrosoftIntegrationError
        && error.code === 'microsoft_graph_error'
        && [...EXPAND_FALLBACK_STATUSES].some(status => error.message.includes(`HTTP ${status}`))
      ) {
        tasks = await fetchAllPages<MsTodoTask>(plainUrl, accessToken, expectedOrigin, fetchImpl, sleep)
      }
      else {
        throw error
      }
    }

    for (const task of tasks) {
      if (!task || typeof task.id !== 'string' || !task.id.trim())
        throw new MicrosoftIntegrationError(502, 'microsoft_graph_error', 'Microsoft Graph 返回了缺少 ID 的待办')

      const baseTaskUrl = `${graphOrigin}/v1.0/me/todo/lists/${encodedList}/tasks/${encodeURIComponent(task.id)}`
      const checklistNext = typeof task['checklistItems@odata.nextLink'] === 'string' && task['checklistItems@odata.nextLink'].trim()
        ? task['checklistItems@odata.nextLink']
        : undefined
      const linkedNext = typeof task['linkedResources@odata.nextLink'] === 'string' && task['linkedResources@odata.nextLink'].trim()
        ? task['linkedResources@odata.nextLink']
        : undefined

      const checklistUrl = !Array.isArray(task.checklistItems)
        ? `${baseTaskUrl}/checklistItems`
        : checklistNext
      const linkedResourcesUrl = !Array.isArray(task.linkedResources)
        ? `${baseTaskUrl}/linkedResources`
        : linkedNext

      if (checklistUrl || linkedResourcesUrl) {
        const shouldFetch = options.shouldFetchTaskDetails
          ? await options.shouldFetchTaskDetails(list, task)
          : true
        if (shouldFetch) {
          detailJobs.push({ task, checklistUrl, linkedResourcesUrl })
        }
      }
    }

    bundles.push({ list, tasks })
  }

  await runWithConcurrency(detailJobs, DETAIL_CONCURRENCY, async (job) => {
    if (job.checklistUrl) {
      const extraChecklist = await fetchAllPages<MsTodoChecklistItem>(
        job.checklistUrl,
        accessToken,
        expectedOrigin,
        fetchImpl,
        sleep,
      )
      job.task.checklistItems = Array.isArray(job.task.checklistItems)
        ? [
            ...job.task.checklistItems,
            ...extraChecklist,
          ]
        : extraChecklist
    }

    if (job.linkedResourcesUrl) {
      const extraLinks = await fetchAllPages<MsTodoLinkedResource>(
        job.linkedResourcesUrl,
        accessToken,
        expectedOrigin,
        fetchImpl,
        sleep,
      )
      job.task.linkedResources = Array.isArray(job.task.linkedResources)
        ? [
            ...job.task.linkedResources,
            ...extraLinks,
          ]
        : extraLinks
    }
  })

  return {
    lists: bundles,
    fetchedAt: Date.now(),
  }
}

function clampTitle(raw: string | undefined, fallback: string): string {
  const trimmed = (raw ?? '').trim()
  if (!trimmed)
    return fallback
  return trimmed.length > 512
    ? trimmed.slice(0, 512)
    : trimmed
}

function normalizeMicrosoftDueDate(dt: MsTodoDateTime | null | undefined): { dateTime: string, timeZone: string } | undefined {
  const raw = dt?.dateTime?.trim()
  if (!raw)
    return undefined
  const match = ISO_DATETIME_PREFIX_RE.exec(raw)
  if (!match)
    return undefined
  return {
    dateTime: `${match[1]}-${match[2]}-${match[3]}T00:00:00.0000000`,
    timeZone: 'UTC',
  }
}

function normalizeOptionalDateTime(dt: MsTodoDateTime | null | undefined): { dateTime: string, timeZone?: string } | undefined {
  if (!dt?.dateTime)
    return undefined
  return {
    dateTime: dt.dateTime,
    ...(dt.timeZone
      ? { timeZone: dt.timeZone }
      : {}),
  }
}

function extractPlainTextNoteServer(rawBody: string, contentType: 'text' | 'html'): string {
  if (!rawBody)
    return ''
  if (contentType !== 'html')
    return rawBody.trim()
  return rawBody
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|h[1-6]|tr|blockquote)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function fitBodyWithinRecordLimit(value: TodoTaskValue, plainNote: string): void {
  const byteLength = (candidate: TodoTaskValue) => textEncoder.encode(JSON.stringify(candidate)).byteLength
  if (byteLength(value) <= MAX_IMPORT_RECORD_BYTES)
    return

  if (value.body) {
    value.body = { content: plainNote, contentType: 'text' }
    if (byteLength(value) <= MAX_IMPORT_RECORD_BYTES)
      return

    const suffix = '\n…（备注过长已截断）'
    let end = plainNote.length
    while (end > 0 && byteLength(value) > MAX_IMPORT_RECORD_BYTES) {
      end = Math.floor(end * 0.7)
      if (end === 0) {
        delete value.body
        break
      }
      value.body = { content: `${plainNote.slice(0, end)}${suffix}`, contentType: 'text' }
    }
  }
}

async function mapMicrosoftTaskToValue(
  msTask: MsTodoTask,
  targetListId: string | undefined,
): Promise<TodoTaskValue> {
  const status: TodoStatus = msTask.status && VALID_STATUSES.has(msTask.status)
    ? (msTask.status as TodoStatus)
    : 'notStarted'
  const importance = msTask.importance && VALID_IMPORTANCES.has(msTask.importance)
    ? msTask.importance
    : 'normal'

  const value: TodoTaskValue = {
    title: clampTitle(msTask.title, '未命名待办'),
    status,
    importance,
  }

  if (targetListId)
    value.listId = targetListId

  const dueDateTime = normalizeMicrosoftDueDate(msTask.dueDateTime)
  if (dueDateTime)
    value.dueDateTime = dueDateTime

  const completedDateTime = normalizeOptionalDateTime(msTask.completedDateTime)
  if (status === 'completed' && completedDateTime)
    value.completedDateTime = completedDateTime

  const startDateTime = normalizeOptionalDateTime(msTask.startDateTime)
  if (startDateTime)
    value.startDateTime = startDateTime

  const reminderDateTime = normalizeOptionalDateTime(msTask.reminderDateTime)
  if (reminderDateTime)
    value.reminderDateTime = reminderDateTime

  if (typeof msTask.isReminderOn === 'boolean')
    value.isReminderOn = msTask.isReminderOn

  if (Array.isArray(msTask.categories) && msTask.categories.length) {
    const categories = msTask.categories.map(item => item.trim()).filter(Boolean)
    if (categories.length)
      value.categories = categories
  }

  if (msTask.recurrence !== undefined && msTask.recurrence !== null && typeof msTask.recurrence === 'object' && !Array.isArray(msTask.recurrence))
    value.recurrence = msTask.recurrence as Record<string, unknown>

  let plainNote = ''
  if (msTask.body) {
    const rawBody = typeof msTask.body === 'string'
      ? msTask.body
      : (msTask.body.content ?? '')
    const contentType: 'html' | 'text' = typeof msTask.body === 'string'
      ? (/<[a-z][\s\S]*>/i.test(rawBody)
          ? 'html'
          : 'text')
      : (msTask.body.contentType?.toLowerCase() === 'html'
          ? 'html'
          : 'text')

    plainNote = extractPlainTextNoteServer(rawBody, contentType)
    if (plainNote) {
      value.body = {
        content: rawBody,
        contentType,
      }
    }
  }

  if (Array.isArray(msTask.checklistItems) && msTask.checklistItems.length) {
    const checklistItems: Array<{ id: string, displayName: string, isChecked: boolean }> = []
    for (let idx = 0; idx < msTask.checklistItems.length; idx += 1) {
      const item = msTask.checklistItems[idx]
      const displayName = (item.displayName ?? '').trim()
      if (!displayName)
        continue
      const stepId = await uuidv5(MS_TODO_UUID_NAMESPACE, `ms-todo:step:${msTask.id}:${item.id || idx}`)
      checklistItems.push({
        id: stepId,
        displayName,
        isChecked: Boolean(item.isChecked),
      })
    }
    if (checklistItems.length)
      value.checklistItems = checklistItems
  }

  if (Array.isArray(msTask.linkedResources) && msTask.linkedResources.length) {
    const linkedResources: Array<Record<string, string>> = []
    for (const resource of msTask.linkedResources) {
      const entry: Record<string, string> = {}
      if (resource.id)
        entry.id = resource.id
      if (resource.webUrl)
        entry.webUrl = resource.webUrl
      if (resource.applicationName)
        entry.applicationName = resource.applicationName
      if (resource.displayName)
        entry.displayName = resource.displayName
      if (resource.externalId)
        entry.externalId = resource.externalId
      if (entry.webUrl || entry.displayName || entry.applicationName || entry.externalId)
        linkedResources.push(entry)
    }
    if (linkedResources.length)
      value.linkedResources = linkedResources
  }

  fitBodyWithinRecordLimit(value, plainNote)
  return value
}

export interface ServerImportRecordInput {
  id: string
  mutationId: string
  kind: 'list' | 'task'
  version: 0
  value: TodoListValue | TodoTaskValue
}

export interface MsAttachmentImportTarget {
  targetTaskId: string
  msListId: string
  msTaskId: string
}

export interface BuiltServerIncrementalPlan {
  listsToCreate: ServerImportRecordInput[]
  tasksToCreate: ServerImportRecordInput[]
  attachmentTargets: MsAttachmentImportTarget[]
  skippedDuplicates: number
  filteredCompleted: number
  oversizedTasks: number
  resolvedListMappings: Record<string, string>
}

export async function buildServerIncrementalImportPlan(
  workspace: MsFetchedWorkspace,
  existingRecords: TodoRecord[],
  options: {
    includeCompleted: boolean
    listIdMapping?: Record<string, string>
  },
): Promise<BuiltServerIncrementalPlan> {
  const existingById = new Map<string, TodoRecord>()
  const activeListsByTitle = new Map<string, TodoRecord[]>()

  for (const record of existingRecords) {
    const lowerId = record.id.toLowerCase()
    existingById.set(lowerId, record)
    if (
      record.kind === 'list'
      && record.deletedAt === null
      && record.value
      && 'title' in record.value
      && typeof record.value.title === 'string'
    ) {
      const titleKey = record.value.title.trim()
      if (titleKey) {
        const group = activeListsByTitle.get(titleKey) ?? []
        group.push(record)
        activeListsByTitle.set(titleKey, group)
      }
    }
  }

  const listsToCreate: ServerImportRecordInput[] = []
  const tasksToCreate: ServerImportRecordInput[] = []
  const attachmentTargets: MsAttachmentImportTarget[] = []
  const scheduledTaskIds = new Set<string>()
  const resolvedListMappings: Record<string, string> = {}

  let skippedDuplicates = 0
  let filteredCompleted = 0
  let oversizedTasks = 0

  for (const bundle of workspace.lists) {
    const msList = bundle.list
    const isDefaultInbox = msList.wellknownListName === 'defaultList'
    const listTitle = clampTitle(msList.displayName, isDefaultInbox ? '收集箱' : '未命名清单')

    let targetListId: string | undefined
    let reusedExistingList = false
    let needsCreateList = false

    if (!isDefaultInbox) {
      const derivedListId = await uuidv5(MS_TODO_UUID_NAMESPACE, `ms-todo:list:${msList.id}`)
      const legacyListId = await legacyCliStableId([LEGACY_CLI_BACKUP_FORMAT, 'list', msList.id])
      const mappedListId = options.listIdMapping?.[msList.id]?.toLowerCase()

      const existingAtMapped = mappedListId
        ? existingById.get(mappedListId)
        : undefined
      const existingAtDerived = existingById.get(derivedListId)
      const existingAtLegacy = existingById.get(legacyListId)
      const titleMatches = activeListsByTitle.get(listTitle) ?? []

      if (existingAtMapped && existingAtMapped.deletedAt === null && existingAtMapped.kind === 'list') {
        targetListId = mappedListId
        reusedExistingList = true
      }
      else if (existingAtDerived && existingAtDerived.deletedAt === null && existingAtDerived.kind === 'list') {
        targetListId = derivedListId
        reusedExistingList = true
      }
      else if (existingAtLegacy && existingAtLegacy.deletedAt === null && existingAtLegacy.kind === 'list') {
        targetListId = legacyListId
        reusedExistingList = true
      }
      else if (titleMatches.length > 0) {
        targetListId = titleMatches[0].id.toLowerCase()
        reusedExistingList = true
      }
      else if (existingAtDerived) {
        let versionOffset = existingAtDerived.version
        let candidateId = await uuidv5(MS_TODO_UUID_NAMESPACE, `ms-todo:list:${msList.id}:v${versionOffset}`)
        while (existingById.has(candidateId)) {
          const existingCandidate = existingById.get(candidateId)
          if (existingCandidate && existingCandidate.deletedAt === null && existingCandidate.kind === 'list') {
            reusedExistingList = true
            break
          }
          versionOffset += 1
          candidateId = await uuidv5(MS_TODO_UUID_NAMESPACE, `ms-todo:list:${msList.id}:v${versionOffset}`)
        }
        targetListId = candidateId
        needsCreateList = !reusedExistingList
      }
      else {
        targetListId = derivedListId
        needsCreateList = true
      }

      if (reusedExistingList && targetListId)
        resolvedListMappings[msList.id] = targetListId
    }

    let listNewTasks = 0
    for (const msTask of bundle.tasks) {
      const isDone = msTask.status === 'completed'
      if (isDone && !options.includeCompleted) {
        filteredCompleted += 1
        continue
      }

      const taskId = await uuidv5(MS_TODO_UUID_NAMESPACE, `ms-todo:task:${msTask.id}`)
      const legacyTaskId = await legacyCliStableId([
        LEGACY_CLI_BACKUP_FORMAT,
        'task',
        msList.id,
        msTask.id,
      ])
      const existingPrimary = existingById.get(taskId)
      const existingLegacy = existingById.get(legacyTaskId)
      if (existingPrimary || existingLegacy || scheduledTaskIds.has(taskId)) {
        skippedDuplicates += 1
        const existingLive = existingPrimary && existingPrimary.kind === 'task' && existingPrimary.deletedAt === null
          ? existingPrimary
          : (existingLegacy && existingLegacy.kind === 'task' && existingLegacy.deletedAt === null
              ? existingLegacy
              : null)
        if (existingLive && msTask.hasAttachments === true) {
          attachmentTargets.push({
            targetTaskId: existingLive.id.toLowerCase(),
            msListId: msList.id,
            msTaskId: msTask.id,
          })
        }
        continue
      }

      const taskValue = await mapMicrosoftTaskToValue(msTask, targetListId)
      if (textEncoder.encode(JSON.stringify(taskValue)).byteLength > MAX_IMPORT_RECORD_BYTES) {
        oversizedTasks += 1
        continue
      }

      scheduledTaskIds.add(taskId)
      listNewTasks += 1
      const mutationId = await uuidv5(MS_TODO_UUID_NAMESPACE, `ms-todo:server-import:${taskId}`)
      tasksToCreate.push({
        id: taskId,
        mutationId,
        kind: 'task',
        version: 0,
        value: taskValue,
      })
      if (msTask.hasAttachments === true) {
        attachmentTargets.push({
          targetTaskId: taskId,
          msListId: msList.id,
          msTaskId: msTask.id,
        })
      }
    }

    if (needsCreateList && targetListId && listNewTasks > 0) {
      resolvedListMappings[msList.id] = targetListId
      const mutationId = await uuidv5(MS_TODO_UUID_NAMESPACE, `ms-todo:server-import:${targetListId}`)
      listsToCreate.push({
        id: targetListId,
        mutationId,
        kind: 'list',
        version: 0,
        value: { title: listTitle },
      })
    }
  }

  return {
    listsToCreate,
    tasksToCreate,
    attachmentTargets,
    skippedDuplicates,
    filteredCompleted,
    oversizedTasks,
    resolvedListMappings,
  }
}

function* chunkImportRecords(records: ServerImportRecordInput[]): Generator<ServerImportRecordInput[]> {
  let batch: ServerImportRecordInput[] = []
  let batchBytes = 2 // []
  for (const item of records) {
    const wireBytes = textEncoder.encode(JSON.stringify({
      id: item.id,
      mutationId: item.mutationId,
      kind: item.kind,
      value: item.value,
    })).byteLength + 1
    if (batch.length >= MAX_IMPORT_RECORDS || (batch.length > 0 && batchBytes + wireBytes > MAX_IMPORT_BATCH_BYTES - 5_000)) {
      yield batch
      batch = []
      batchBytes = 2
    }
    batch.push(item)
    batchBytes += wireBytes
  }
  if (batch.length > 0)
    yield batch
}

async function pullAllExistingRecords(uid: string, store: TodoStore): Promise<TodoRecord[]> {
  const all: TodoRecord[] = []
  let cursor = '0'
  for (let pageIndex = 0; pageIndex < 200; pageIndex += 1) {
    const page = await store.syncPage(uid, cursor, 100)
    all.push(...page.records)
    if (!page.hasMore)
      break
    if (page.cursor === cursor)
      break
    cursor = page.cursor
  }
  return all
}

function decodeBase64ToBytes(raw: string): Uint8Array | null {
  try {
    const clean = raw.replace(/\s+/g, '')
    if (!clean)
      return null
    const maxEncodedLength = Math.ceil(MAX_ATTACHMENT_UPLOAD_BYTES / 3) * 4 + 8
    if (clean.length > maxEncodedLength)
      return null
    const binary = atob(clean)
    if (binary.length <= 0 || binary.length > MAX_ATTACHMENT_UPLOAD_BYTES)
      return null
    const out = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1)
      out[i] = binary.charCodeAt(i)
    return out
  }
  catch {
    return null
  }
}

function resolveMicrosoftAttachmentMime(attachment: MsTodoTaskAttachment): string | null {
  const fromDeclared = normalizeAttachmentContentType(attachment.contentType)
  if (fromDeclared)
    return fromDeclared
  const name = typeof attachment.name === 'string'
    ? attachment.name.toLowerCase()
    : ''
  const extMatch = /\.([a-z0-9]{2,8})$/.exec(name)
  switch (extMatch?.[1]) {
    case 'png': return 'image/png'
    case 'jpg':
    case 'jpeg': return 'image/jpeg'
    case 'webp': return 'image/webp'
    case 'heic': return 'image/heic'
    case 'gif': return 'image/gif'
    default: return null
  }
}

export async function runServerMicrosoftSync(options: {
  uid: string
  store: TodoStore & MicrosoftIntegrationStore
  config: ServerConfig
  includeCompletedOverride?: boolean
  attachmentImporter?: MicrosoftAttachmentImporter
  fetchImpl?: typeof fetch
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}): Promise<StoredMicrosoftSyncSummary> {
  const { uid, store, config } = options
  const nowFn = options.now ?? (() => Date.now())
  const nowIso = () => new Date(nowFn()).toISOString()

  const conn = await store.getMicrosoftConnection(uid)
  if (!conn?.encryptedRefreshToken) {
    throw new MicrosoftIntegrationError(409, 'microsoft_not_connected', '尚未连接微软 To Do 账号')
  }

  const decryptedRefreshToken = await decryptSecret(
    conn.encryptedRefreshToken,
    config.msTodoTokenEncryptionKey,
    uid,
  )
  if (!decryptedRefreshToken) {
    await store.upsertMicrosoftConnection({
      ...conn,
      encryptedRefreshToken: null,
      updatedAt: nowIso(),
    })
    throw new MicrosoftIntegrationError(409, 'microsoft_reauth_required', '微软 To Do 授权已失效，请重新连接')
  }

  let tokenRes: MsTokenResponse
  try {
    tokenRes = await refreshMicrosoftServerToken(config, decryptedRefreshToken, options.fetchImpl)
  }
  catch (error) {
    if (error instanceof MicrosoftIntegrationError && error.code === 'microsoft_reauth_required') {
      await store.upsertMicrosoftConnection({
        ...conn,
        encryptedRefreshToken: null,
        updatedAt: nowIso(),
      })
    }
    throw error
  }

  let currentConn = conn
  if (tokenRes.refresh_token && tokenRes.refresh_token.trim() && tokenRes.refresh_token.trim() !== decryptedRefreshToken) {
    const nextEncrypted = await encryptSecret(
      tokenRes.refresh_token.trim(),
      config.msTodoTokenEncryptionKey,
      uid,
    )
    currentConn = {
      ...currentConn,
      encryptedRefreshToken: nextEncrypted,
      updatedAt: nowIso(),
    }
    await store.upsertMicrosoftConnection(currentConn)
  }

  const includeCompleted = options.includeCompletedOverride ?? currentConn.includeCompleted
  const existingRecords = await pullAllExistingRecords(uid, store)
  const existingIds = new Set(existingRecords.map(r => r.id.toLowerCase()))

  let fetched: MsFetchedWorkspace
  try {
    fetched = await fetchMicrosoftTodoWorkspaceServer(tokenRes.access_token, {
      graphOrigin: config.msTodoGraphOrigin,
      fetchImpl: options.fetchImpl,
      sleep: options.sleep,
      shouldFetchTaskDetails: async (list, task) => {
        if (task.status === 'completed' && !includeCompleted)
          return false
        return !(await isExistingMicrosoftTask(list.id, task.id, existingIds))
      },
    })
  }
  catch (error) {
    if (error instanceof MicrosoftIntegrationError && error.code === 'microsoft_reauth_required') {
      await store.upsertMicrosoftConnection({
        ...currentConn,
        encryptedRefreshToken: null,
        updatedAt: nowIso(),
      })
    }
    throw error
  }

  const plan = await buildServerIncrementalImportPlan(fetched, existingRecords, {
    includeCompleted,
    listIdMapping: currentConn.listIdMapping,
  })

  const orderedRecords = [
    ...plan.listsToCreate,
    ...plan.tasksToCreate,
  ]
  const recordKindById = new Map<string, 'list' | 'task'>(orderedRecords.map(item => [item.id, item.kind]))

  let newLists = 0
  let newTasks = 0
  let extraSkipped = 0
  const createdTaskIds = new Set<string>()

  for (const batch of chunkImportRecords(orderedRecords)) {
    const validated: ValidatedImportRecord[] = await validateImportRequest(
      { mutations: batch },
      { isWebClient: false, dialect: store.dialect },
    )
    const result = await store.importBatch(uid, validated, true, nowIso())
    for (const item of result.items) {
      if (item.status === 'created') {
        if (recordKindById.get(item.id) === 'list') {
          newLists += 1
        }
        else {
          newTasks += 1
          createdTaskIds.add(item.id)
        }
      }
      else if (item.status === 'existing' || item.status === 'deleted') {
        extraSkipped += 1
      }
    }
  }

  let importedAttachments = 0
  let skippedAttachments = 0
  const liveTaskIds = new Set<string>([
    ...existingRecords.filter(r => r.kind === 'task' && r.deletedAt === null).map(r => r.id.toLowerCase()),
    ...createdTaskIds,
  ])

  if (options.attachmentImporter && plan.attachmentTargets.length > 0 && liveTaskIds.size > 0) {
    const importer = options.attachmentImporter
    const fetchImpl = options.fetchImpl ?? fetch
    const sleep = options.sleep ?? defaultSleep
    const expectedOrigin = new URL(config.msTodoGraphOrigin).origin
    const uidHash = await sha256Hex(uid)
    for (const target of plan.attachmentTargets) {
      if (!liveTaskIds.has(target.targetTaskId))
        continue
      let rawAttachments: MsTodoTaskAttachment[] = []
      try {
        const attachmentsUrl = `${config.msTodoGraphOrigin}/v1.0/me/todo/lists/${encodeURIComponent(target.msListId)}/tasks/${encodeURIComponent(target.msTaskId)}/attachments`
        rawAttachments = await fetchAllPages<MsTodoTaskAttachment>(
          attachmentsUrl,
          tokenRes.access_token,
          expectedOrigin,
          fetchImpl,
          sleep,
          100,
        )
      }
      catch {
        skippedAttachments += 1
        continue
      }

      let eligibleCount = 0
      for (let idx = 0; idx < rawAttachments.length; idx += 1) {
        const msAtt = rawAttachments[idx]
        if (msAtt['@odata.type'] && msAtt['@odata.type'] !== '#microsoft.graph.taskFileAttachment') {
          skippedAttachments += 1
          continue
        }
        const declaredType = resolveMicrosoftAttachmentMime(msAtt)
        if (!declaredType) {
          skippedAttachments += 1
          continue
        }
        if (typeof msAtt.size === 'number' && (msAtt.size <= 0 || msAtt.size > MAX_ATTACHMENT_UPLOAD_BYTES)) {
          skippedAttachments += 1
          continue
        }
        if (eligibleCount >= MAX_ATTACHMENTS_PER_TASK) {
          skippedAttachments += 1
          continue
        }
        eligibleCount += 1

        const msAttIdSeed = msAtt.id?.trim()
        const precomputedAttachmentId = msAttIdSeed
          ? `att_${(await uuidv5(MS_TODO_UUID_NAMESPACE, `ms-todo:att-id:${target.msListId}:${target.msTaskId}:${msAttIdSeed}`)).replace(/-/g, '')}`
          : null
        const preExisting = precomputedAttachmentId
          ? await importer.store.getAttachment(uid, precomputedAttachmentId).catch(() => null)
          : null
        if (preExisting && preExisting.taskId === target.targetTaskId && (preExisting.status === 'committed' || preExisting.status === 'deleted'))
          continue

        let bytes: Uint8Array | null = null
        if (typeof msAtt.contentBytes === 'string' && msAtt.contentBytes.trim()) {
          bytes = decodeBase64ToBytes(msAtt.contentBytes)
        }
        else if (msAttIdSeed) {
          const contentUrl = `${config.msTodoGraphOrigin}/v1.0/me/todo/lists/${encodeURIComponent(target.msListId)}/tasks/${encodeURIComponent(target.msTaskId)}/attachments/${encodeURIComponent(msAttIdSeed)}/$value`
          bytes = await fetchGraphBinary(
            contentUrl,
            tokenRes.access_token,
            expectedOrigin,
            fetchImpl,
            sleep,
            MAX_ATTACHMENT_UPLOAD_BYTES,
          ).catch(() => null)
        }

        if (!bytes || bytes.byteLength <= 0 || bytes.byteLength > MAX_ATTACHMENT_UPLOAD_BYTES) {
          skippedAttachments += 1
          continue
        }

        const detectedMime = detectImageContentType(bytes)
        const ext = detectedMime
          ? extensionForAttachmentContentType(detectedMime)
          : null
        if (!detectedMime || !ext) {
          skippedAttachments += 1
          continue
        }
        const dims = detectImageDimensions(bytes, detectedMime)
        if (!dims || dims.width > MAX_ATTACHMENT_IMAGE_DIMENSION || dims.height > MAX_ATTACHMENT_IMAGE_DIMENSION) {
          skippedAttachments += 1
          continue
        }

        try {
          const resolvedQuota = await importer.quotaResolver(uid, importer.clientId ?? 'todo-web')
          const effectiveQuotaBytes = Math.max(0, resolvedQuota.quotaBytes - resolvedQuota.externalUsedBytes)
          const sha256 = await sha256Hex(bytes)
          const stableAttSeed = msAttIdSeed || `${idx}:${sha256}`
          const attachmentId = precomputedAttachmentId
            ?? `att_${(await uuidv5(MS_TODO_UUID_NAMESPACE, `ms-todo:att-id:${target.msListId}:${target.msTaskId}:${stableAttSeed}`)).replace(/-/g, '')}`
          const existing = preExisting ?? await importer.store.getAttachment(uid, attachmentId).catch(() => null)
          if (existing && existing.taskId === target.targetTaskId && (existing.status === 'committed' || existing.status === 'deleted'))
            continue

          if (existing?.status === 'expired' && !existing.cosDeletedAt) {
            try {
              await importer.cosClient.deleteObject(existing.objectKey)
              await importer.store.markAttachmentCosDeleted?.(uid, existing.id, nowIso())
            }
            catch {
              skippedAttachments += 1
              continue
            }
          }

          const mutationId = existing?.status === 'reserved'
            ? existing.mutationId
            : crypto.randomUUID()
          const cleanName = sanitizeAttachmentFilename(msAtt.name, detectedMime)
          const objectKey = `todo/${uidHash}/${target.targetTaskId}/${attachmentId}-${mutationId.slice(0, 8)}.${ext}`
          const currentMs = nowFn()
          const currentIso = new Date(currentMs).toISOString()
          const expiresAtIso = new Date(currentMs + ATTACHMENT_RESERVATION_TTL_MS).toISOString()

          const reserved = await importer.store.reserveAttachment(
            uid,
            {
              id: attachmentId,
              taskId: target.targetTaskId,
              mutationId,
              name: cleanName,
              contentType: detectedMime,
              sizeBytes: bytes.byteLength,
              sha256,
              width: dims.width,
              height: dims.height,
              objectKey,
              stagingKey: null,
              reservationExpiresAt: expiresAtIso,
            },
            effectiveQuotaBytes,
            currentIso,
          )
          if (reserved.status !== 'reserved') {
            if (reserved.error !== 'already_committed')
              skippedAttachments += 1
            continue
          }

          try {
            await importer.cosClient.putObject({
              key: reserved.attachment.objectKey,
              contentType: detectedMime,
              body: bytes,
            })
          }
          catch {
            await importer.store.deleteAttachment(uid, target.targetTaskId, reserved.attachment.id, nowIso()).catch(() => undefined)
            await importer.cosClient.deleteObject(reserved.attachment.objectKey).then(
              () => importer.store.markAttachmentCosDeleted?.(uid, reserved.attachment.id, nowIso()),
              () => undefined,
            ).catch(() => undefined)
            skippedAttachments += 1
            continue
          }

          const committed = await importer.store.commitAttachment(
            uid,
            target.targetTaskId,
            reserved.attachment.id,
            mutationId,
            new Date(nowFn()).toISOString(),
            dims,
          )
          if (committed.status === 'ok') {
            importedAttachments += 1
          }
          else {
            await importer.store.deleteAttachment(uid, target.targetTaskId, reserved.attachment.id, nowIso()).catch(() => undefined)
            await importer.cosClient.deleteObject(reserved.attachment.objectKey).then(
              () => importer.store.markAttachmentCosDeleted?.(uid, reserved.attachment.id, nowIso()),
              () => undefined,
            ).catch(() => undefined)
            skippedAttachments += 1
          }
        }
        catch {
          skippedAttachments += 1
        }
      }
    }
  }

  const syncedAt = nowIso()
  const summary: StoredMicrosoftSyncSummary = {
    syncedAt,
    newLists,
    newTasks,
    skippedDuplicates: plan.skippedDuplicates + extraSkipped,
    filteredCompleted: plan.filteredCompleted,
    oversizedTasks: plan.oversizedTasks,
    ...(importedAttachments > 0 || skippedAttachments > 0
      ? { importedAttachments, skippedAttachments }
      : {}),
  }

  await store.upsertMicrosoftConnection({
    ...currentConn,
    listIdMapping: {
      ...currentConn.listIdMapping,
      ...plan.resolvedListMappings,
    },
    lastSyncedAt: syncedAt,
    lastSyncSummary: summary,
    updatedAt: syncedAt,
  })

  return summary
}
