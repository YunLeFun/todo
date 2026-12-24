import type { CosAttachmentClient } from '../attachments/cos-client.js'
import type { AttachmentQuotaResolver } from '../attachments/quota.js'
import type { TodoAttachmentStore } from '../attachments/types.js'
import type { ServerConfig } from '../config.js'
import type { MicrosoftIntegrationStore, StoredMicrosoftConnection, StoredMicrosoftSyncSummary, TodoStore } from '../todo/store.js'
import type { TodoListValue, TodoRecord, TodoStatus, TodoTaskValue, TodoTimestampRepairItem, ValidatedImportRecord } from '../todo/types.js'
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
  normalizeTagsList,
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
  readonly graphStatus?: number

  constructor(status: MsIntegrationErrorStatus, code: string, message: string, graphStatus?: number) {
    super(message)
    this.name = 'MicrosoftIntegrationError'
    this.status = status
    this.code = code
    this.graphStatus = graphStatus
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
  createdDateTime?: string
  checkedDateTime?: string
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
  'createdDateTime'?: string
  'lastModifiedDateTime'?: string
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

export const ORPHAN_REIMPORT_PROBE_LIMIT = 16
export const ORPHAN_LIST_PROBE_LIMIT = 16

export type ResolvedMicrosoftTaskSlot
  = | { status: 'live', record: TodoRecord }
    | { status: 'new', nextId: string }
    | { status: 'deleted', nextId: string }

export async function resolveMicrosoftTaskSlot(
  msListId: string,
  msTaskId: string,
  existingById: ReadonlyMap<string, TodoRecord>,
): Promise<ResolvedMicrosoftTaskSlot> {
  const primaryId = await uuidv5(MS_TODO_UUID_NAMESPACE, `ms-todo:task:${msTaskId}`)
  const legacyId = await legacyCliStableId([
    LEGACY_CLI_BACKUP_FORMAT,
    'task',
    msListId,
    msTaskId,
  ])
  const existingPrimary = existingById.get(primaryId)
  const existingLegacy = existingById.get(legacyId)

  if (existingPrimary && existingPrimary.kind === 'task' && existingPrimary.deletedAt === null)
    return { status: 'live', record: existingPrimary }
  if (existingLegacy && existingLegacy.kind === 'task' && existingLegacy.deletedAt === null)
    return { status: 'live', record: existingLegacy }
  if (existingById.size === 0)
    return { status: 'new', nextId: primaryId }

  let sawTombstone = Boolean(existingPrimary || existingLegacy)
  let firstFreeId: string | null = null
  let lastOccupiedGen = 0

  for (let generation = 1; ; generation += 1) {
    const candidateId = await uuidv5(MS_TODO_UUID_NAMESPACE, `ms-todo:task:${msTaskId}:r${generation}`)
    const existingCandidate = existingById.get(candidateId)
    if (existingCandidate) {
      if (existingCandidate.kind === 'task' && existingCandidate.deletedAt === null)
        return { status: 'live', record: existingCandidate }
      sawTombstone = true
      lastOccupiedGen = generation
      continue
    }
    if (firstFreeId === null)
      firstFreeId = candidateId
    if (generation >= Math.max(ORPHAN_REIMPORT_PROBE_LIMIT, lastOccupiedGen + 1))
      break
  }

  if (!sawTombstone)
    return { status: 'new', nextId: primaryId }

  const nextId = lastOccupiedGen > 0
    ? await uuidv5(MS_TODO_UUID_NAMESPACE, `ms-todo:task:${msTaskId}:r${lastOccupiedGen + 1}`)
    : firstFreeId!
  return { status: 'deleted', nextId }
}

export async function isExistingMicrosoftTask(
  msListId: string,
  msTaskId: string,
  existingIds: ReadonlySet<string>,
): Promise<boolean> {
  if (existingIds.size === 0)
    return false
  const taskId = await uuidv5(MS_TODO_UUID_NAMESPACE, `ms-todo:task:${msTaskId}`)
  if (existingIds.has(taskId))
    return true
  const legacyTaskId = await legacyCliStableId([
    LEGACY_CLI_BACKUP_FORMAT,
    'task',
    msListId,
    msTaskId,
  ])
  if (existingIds.has(legacyTaskId))
    return true
  for (let generation = 1; generation <= ORPHAN_REIMPORT_PROBE_LIMIT; generation += 1) {
    const replacementId = await uuidv5(MS_TODO_UUID_NAMESPACE, `ms-todo:task:${msTaskId}:r${generation}`)
    if (existingIds.has(replacementId))
      return true
  }
  return false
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
        throw new MicrosoftIntegrationError(409, 'microsoft_reauth_required', '微软 To Do 授权已过期，请重新连接', 401)
      let message = `读取微软 To Do 数据失败 (HTTP ${response.status})`
      try {
        const body = (await response.json()) as { error?: { message?: string } }
        if (typeof body.error?.message === 'string' && body.error.message)
          message = body.error.message
      }
      catch {
        // Ignore non-JSON error body.
      }
      throw new MicrosoftIntegrationError(502, 'microsoft_graph_error', message, response.status)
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

interface ChecklistSortKey {
  epochMs: number
  subMs: number
}

function parseChecklistCreatedSortKey(raw: string | undefined): ChecklistSortKey | null {
  if (typeof raw !== 'string')
    return null
  const trimmed = raw.trim()
  if (!trimmed)
    return null
  const epochMs = Date.parse(trimmed)
  if (!Number.isFinite(epochMs))
    return null
  const fracMatch = /\.(\d+)/.exec(trimmed)
  const frac = fracMatch
    ? fracMatch[1].padEnd(7, '0')
    : '0000000'
  const subMs = Number.parseInt(frac.slice(3, 7), 10)
  return {
    epochMs,
    subMs: Number.isFinite(subMs)
      ? subMs
      : 0,
  }
}

export function sortMicrosoftChecklistItems(
  items: readonly MsTodoChecklistItem[],
): Array<{ item: MsTodoChecklistItem, originalIndex: number }> {
  return items
    .map((item, originalIndex) => ({
      item,
      originalIndex,
      sortKey: parseChecklistCreatedSortKey(item?.createdDateTime),
    }))
    .sort((a, b) => {
      if (a.sortKey && b.sortKey) {
        if (a.sortKey.epochMs !== b.sortKey.epochMs)
          return a.sortKey.epochMs - b.sortKey.epochMs
        if (a.sortKey.subMs !== b.sortKey.subMs)
          return a.sortKey.subMs - b.sortKey.subMs
        return a.originalIndex - b.originalIndex
      }
      if (a.sortKey && !b.sortKey)
        return -1
      if (!a.sortKey && b.sortKey)
        return 1
      return a.originalIndex - b.originalIndex
    })
    .map(({ item, originalIndex }) => ({ item, originalIndex }))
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

  const tags = normalizeTagsList(msTask.categories, { maxItems: 20, maxCodePoints: 64 })
  if (tags.length)
    value.tags = tags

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
    for (const { item, originalIndex } of sortMicrosoftChecklistItems(msTask.checklistItems)) {
      const displayName = (item.displayName ?? '').trim()
      if (!displayName)
        continue
      const stepId = await uuidv5(MS_TODO_UUID_NAMESPACE, `ms-todo:step:${msTask.id}:${item.id || originalIndex}`)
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
  createdAt?: string | null
  updatedAt?: string | null
}

const MS_ISO_TS_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?$/i
const MS_HAS_TZ_RE = /(?:Z|[+-]\d{2}:?\d{2})$/i

/**
 * Normalize a Microsoft Graph timestamp (which may carry up to 7 fractional digits or omit `Z`)
 * into canonical UTC `YYYY-MM-DDTHH:mm:ss.sssZ`, rejecting malformed or future values.
 */
export function normalizeMicrosoftTimestamp(
  raw: string | undefined | null,
  nowMs: number = Date.now(),
): string | null {
  if (typeof raw !== 'string')
    return null
  const trimmed = raw.trim()
  if (!trimmed)
    return null
  const match = MS_ISO_TS_RE.exec(trimmed)
  if (!match)
    return null
  const frac = match[7]
    ? `.${match[7].slice(0, 3).padEnd(3, '0')}`
    : ''
  const tz = MS_HAS_TZ_RE.test(trimmed)
    ? match[8]
    : 'Z'
  const parsedMs = Date.parse(`${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}${frac}${tz}`)
  if (!Number.isFinite(parsedMs))
    return null
  const clampedMs = parsedMs > nowMs
    ? nowMs
    : parsedMs
  return new Date(clampedMs).toISOString()
}

export function timestampsEqual(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  const trimmedA = typeof a === 'string'
    ? a.trim()
    : ''
  const trimmedB = typeof b === 'string'
    ? b.trim()
    : ''
  if (!trimmedA || !trimmedB)
    return trimmedA === trimmedB
  const msA = Date.parse(trimmedA)
  const msB = Date.parse(trimmedB)
  if (Number.isFinite(msA) && Number.isFinite(msB))
    return msA === msB
  return trimmedA === trimmedB
}

export function resolveMicrosoftTaskTimestamps(
  msTask: Pick<MsTodoTask, 'createdDateTime' | 'lastModifiedDateTime'>,
  nowMs: number = Date.now(),
): { createdAt: string | null, updatedAt: string | null } {
  let createdAt = normalizeMicrosoftTimestamp(msTask.createdDateTime, nowMs)
  const updatedAt = normalizeMicrosoftTimestamp(msTask.lastModifiedDateTime, nowMs) ?? createdAt
  if (createdAt !== null && updatedAt !== null && Date.parse(createdAt) > Date.parse(updatedAt))
    createdAt = updatedAt
  return { createdAt, updatedAt }
}

export function planExistingTaskTimestampRepair(
  existing: Pick<TodoRecord, 'id' | 'version' | 'createdAt' | 'updatedAt'>,
  msTask: Pick<MsTodoTask, 'createdDateTime' | 'lastModifiedDateTime'>,
  nowMs: number = Date.now(),
): TodoTimestampRepairItem | null {
  const msCreatedAt = normalizeMicrosoftTimestamp(msTask.createdDateTime, nowMs)
  const msUpdatedAt = normalizeMicrosoftTimestamp(msTask.lastModifiedDateTime, nowMs) ?? msCreatedAt
  const needsCreated = existing.createdAt === null && msCreatedAt !== null
  const needsUpdated = existing.version === 1
    && msUpdatedAt !== null
    && !timestampsEqual(msUpdatedAt, existing.updatedAt)
  if (!needsCreated && !needsUpdated)
    return null
  return {
    id: existing.id.toLowerCase(),
    ...(needsCreated
      ? { createdAt: msCreatedAt }
      : {}),
    ...(needsUpdated
      ? { updatedAt: msUpdatedAt, updateUpdatedAtOnlyIfVersion: 1 }
      : {}),
  }
}

export interface MicrosoftTimestampRepairReport {
  repairedCount: number
  skippedCount: number
  repairedTaskIds: string[]
}

export interface MsAttachmentImportTarget {
  targetTaskId: string
  msListId: string
  msTaskId: string
  taskTitle?: string
}

export type MicrosoftAttachmentSkipReason
  = | 'non_image'
    | 'too_large'
    | 'quota_exceeded'
    | 'max_per_task'
    | 'invalid_image'
    | 'download_failed'
    | 'permission_denied'
    | 'already_exists'

export interface MicrosoftAttachmentSkippedItem {
  taskId: string
  taskTitle?: string
  attachmentName: string
  contentType?: string
  size?: number
  reason: MicrosoftAttachmentSkipReason
}

export interface MicrosoftAttachmentTransferReport {
  importedCount: number
  skippedCount: number
  skippedItems: MicrosoftAttachmentSkippedItem[]
}

export interface BuiltServerIncrementalPlan {
  listsToCreate: ServerImportRecordInput[]
  tasksToCreate: ServerImportRecordInput[]
  attachmentTargets: MsAttachmentImportTarget[]
  timestampRepairs: TodoTimestampRepairItem[]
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
    nowMs?: number
  },
): Promise<BuiltServerIncrementalPlan> {
  const nowMs = options.nowMs ?? Date.now()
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
  const timestampRepairs: TodoTimestampRepairItem[] = []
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

      let sawRestoredListTombstone = false
      let lastOccupiedListVersion = 0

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
      else if (!existingAtDerived && existingById.size > 0) {
        for (let versionOffset = 2; ; versionOffset += 1) {
          const candidateId = await uuidv5(MS_TODO_UUID_NAMESPACE, `ms-todo:list:${msList.id}:v${versionOffset}`)
          const existingCandidate = existingById.get(candidateId)
          if (existingCandidate) {
            if (existingCandidate.deletedAt === null && existingCandidate.kind === 'list') {
              targetListId = candidateId
              reusedExistingList = true
              break
            }
            sawRestoredListTombstone = true
            lastOccupiedListVersion = versionOffset
            continue
          }
          if (versionOffset >= Math.max(ORPHAN_LIST_PROBE_LIMIT, lastOccupiedListVersion + 1))
            break
        }
      }

      if (!reusedExistingList) {
        if (titleMatches.length > 0) {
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
        else if (sawRestoredListTombstone) {
          targetListId = await uuidv5(MS_TODO_UUID_NAMESPACE, `ms-todo:list:${msList.id}:v${lastOccupiedListVersion + 1}`)
          needsCreateList = true
        }
        else {
          targetListId = derivedListId
          needsCreateList = true
        }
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

      const slot = await resolveMicrosoftTaskSlot(msList.id, msTask.id, existingById)
      if (slot.status !== 'new' || scheduledTaskIds.has(slot.nextId)) {
        skippedDuplicates += 1
        if (slot.status === 'live') {
          const existingLive = slot.record
          const repair = planExistingTaskTimestampRepair(existingLive, msTask, nowMs)
          if (repair)
            timestampRepairs.push(repair)
          if (msTask.hasAttachments === true) {
            attachmentTargets.push({
              targetTaskId: existingLive.id.toLowerCase(),
              msListId: msList.id,
              msTaskId: msTask.id,
              ...(msTask.title?.trim()
                ? {
                    taskTitle: msTask.title.trim().slice(0, 120),
                  }
                : {}),
            })
          }
        }
        continue
      }

      const taskId = slot.nextId

      const taskValue = await mapMicrosoftTaskToValue(msTask, targetListId)
      if (textEncoder.encode(JSON.stringify(taskValue)).byteLength > MAX_IMPORT_RECORD_BYTES) {
        oversizedTasks += 1
        continue
      }

      scheduledTaskIds.add(taskId)
      listNewTasks += 1
      const mutationId = await uuidv5(MS_TODO_UUID_NAMESPACE, `ms-todo:server-import:${taskId}`)
      const { createdAt: effectiveCreatedAt, updatedAt: msUpdatedAt } = resolveMicrosoftTaskTimestamps(msTask, nowMs)
      tasksToCreate.push({
        id: taskId,
        mutationId,
        kind: 'task',
        version: 0,
        value: taskValue,
        ...(effectiveCreatedAt !== null
          ? { createdAt: effectiveCreatedAt }
          : {}),
        ...(msUpdatedAt !== null
          ? { updatedAt: msUpdatedAt }
          : {}),
      })
      if (msTask.hasAttachments === true) {
        attachmentTargets.push({
          targetTaskId: taskId,
          msListId: msList.id,
          msTaskId: msTask.id,
          ...(msTask.title?.trim()
            ? {
                taskTitle: msTask.title.trim().slice(0, 120),
              }
            : {}),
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
    timestampRepairs,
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
  while (true) {
    const page = await store.syncPage(uid, cursor, 100)
    all.push(...page.records)
    if (!page.hasMore || page.cursor === cursor)
      break
    try {
      if (BigInt(page.cursor) <= BigInt(cursor))
        break
    }
    catch {
      break
    }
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

/**
 * Transfer image attachments from Microsoft To Do into COS for verified live tasks using an ephemeral in-memory access token.
 */
export async function transferMicrosoftAttachmentsWithToken(options: {
  uid: string
  msAccessToken: string
  items: MsAttachmentImportTarget[]
  store: TodoStore
  config: Pick<ServerConfig, 'msTodoGraphOrigin'>
  attachmentImporter: MicrosoftAttachmentImporter
  knownLiveTaskIds?: ReadonlySet<string>
  fetchImpl?: typeof fetch
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}): Promise<MicrosoftAttachmentTransferReport> {
  const { uid, msAccessToken, items, store, config, attachmentImporter } = options
  if (!items.length) {
    return {
      importedCount: 0,
      skippedCount: 0,
      skippedItems: [],
    }
  }

  const nowFn = options.now ?? (() => Date.now())
  const nowIso = () => new Date(nowFn()).toISOString()
  const fetchImpl = options.fetchImpl ?? fetch
  const sleep = options.sleep ?? defaultSleep
  const expectedOrigin = new URL(config.msTodoGraphOrigin).origin
  const uidHash = await sha256Hex(uid)

  const liveTaskIds: ReadonlySet<string> = options.knownLiveTaskIds
    ?? new Set(
      (await store.exportLiveRecords(uid))
        .filter(r => r.kind === 'task' && r.deletedAt === null)
        .map(r => r.id.toLowerCase()),
    )

  let importedCount = 0
  const skippedItems: MicrosoftAttachmentSkippedItem[] = []

  const pushSkipped = (
    target: MsAttachmentImportTarget,
    attachmentName: string,
    reason: MicrosoftAttachmentSkipReason,
    meta?: { contentType?: string, size?: number },
  ) => {
    skippedItems.push({
      taskId: target.targetTaskId,
      ...(target.taskTitle
        ? { taskTitle: target.taskTitle }
        : {}),
      attachmentName,
      ...(meta?.contentType
        ? { contentType: meta.contentType }
        : {}),
      ...(typeof meta?.size === 'number' && Number.isFinite(meta.size)
        ? { size: meta.size }
        : {}),
      reason,
    })
  }

  for (const target of items) {
    const normalizedTaskId = target.targetTaskId.toLowerCase()
    if (!liveTaskIds.has(normalizedTaskId)) {
      pushSkipped(target, '(任务附件列表)', 'permission_denied')
      continue
    }

    const primaryTaskId = await uuidv5(MS_TODO_UUID_NAMESPACE, `ms-todo:task:${target.msTaskId}`)
    const legacyTaskId = await legacyCliStableId([
      LEGACY_CLI_BACKUP_FORMAT,
      'task',
      target.msListId,
      target.msTaskId,
    ])
    const isReplacementTaskSlot = normalizedTaskId !== primaryTaskId && normalizedTaskId !== legacyTaskId
    const buildLegacyAttachmentId = async (seed: string): Promise<string> => {
      return `att_${(await uuidv5(MS_TODO_UUID_NAMESPACE, `ms-todo:att-id:${target.msListId}:${target.msTaskId}:${seed}`)).replace(/-/g, '')}`
    }
    const buildAttachmentId = async (seed: string): Promise<string> => {
      if (!isReplacementTaskSlot)
        return buildLegacyAttachmentId(seed)
      const idName = `ms-todo:att-id:${normalizedTaskId}:${target.msListId}:${target.msTaskId}:${seed}`
      return `att_${(await uuidv5(MS_TODO_UUID_NAMESPACE, idName)).replace(/-/g, '')}`
    }
    const checkLegacyAttachment = async (
      rawName: string,
      seed: string,
      meta: { contentType?: string, size?: number },
    ): Promise<'proceed' | 'skip'> => {
      let legacyRow
      try {
        legacyRow = await attachmentImporter.store.getAttachment(uid, await buildLegacyAttachmentId(seed))
      }
      catch {
        pushSkipped(target, rawName, 'download_failed', meta)
        return 'skip'
      }
      if (legacyRow && legacyRow.taskId === normalizedTaskId) {
        if (legacyRow.status === 'committed' || legacyRow.status === 'deleted') {
          pushSkipped(target, rawName, 'already_exists', meta)
          return 'skip'
        }
        if (legacyRow.status === 'reserved') {
          const isExpired = legacyRow.reservationExpiresAt !== null
            && Date.parse(legacyRow.reservationExpiresAt) <= nowFn()
          if (!isExpired) {
            pushSkipped(target, rawName, 'download_failed', meta)
            return 'skip'
          }
        }
      }
      return 'proceed'
    }

    let rawAttachments: MsTodoTaskAttachment[] = []
    try {
      const attachmentsUrl = `${config.msTodoGraphOrigin}/v1.0/me/todo/lists/${encodeURIComponent(target.msListId)}/tasks/${encodeURIComponent(target.msTaskId)}/attachments`
      rawAttachments = await fetchAllPages<MsTodoTaskAttachment>(
        attachmentsUrl,
        msAccessToken,
        expectedOrigin,
        fetchImpl,
        sleep,
        100,
      )
    }
    catch (error) {
      const isPerm = error instanceof MicrosoftIntegrationError
        && (error.code === 'microsoft_reauth_required' || error.graphStatus === 401 || error.graphStatus === 403)
      pushSkipped(target, '(任务附件列表)', isPerm ? 'permission_denied' : 'download_failed')
      continue
    }

    let eligibleCount = 0
    for (let idx = 0; idx < rawAttachments.length; idx += 1) {
      const msAtt = rawAttachments[idx]
      const rawName = (msAtt.name || '').trim() || `attachment-${idx + 1}`
      const rawContentType = typeof msAtt.contentType === 'string' && msAtt.contentType.trim()
        ? msAtt.contentType.trim()
        : undefined
      const rawSize = typeof msAtt.size === 'number' && Number.isFinite(msAtt.size)
        ? msAtt.size
        : undefined

      if (msAtt['@odata.type'] && msAtt['@odata.type'] !== '#microsoft.graph.taskFileAttachment') {
        pushSkipped(target, rawName, 'non_image', { contentType: rawContentType, size: rawSize })
        continue
      }
      const declaredType = resolveMicrosoftAttachmentMime(msAtt)
      if (!declaredType) {
        pushSkipped(target, rawName, 'non_image', { contentType: rawContentType, size: rawSize })
        continue
      }
      if (typeof msAtt.size === 'number' && (msAtt.size <= 0 || msAtt.size > MAX_ATTACHMENT_UPLOAD_BYTES)) {
        pushSkipped(target, rawName, msAtt.size <= 0
          ? 'invalid_image'
          : 'too_large', {
          contentType: declaredType,
          size: rawSize,
        })
        continue
      }
      if (eligibleCount >= MAX_ATTACHMENTS_PER_TASK) {
        pushSkipped(target, rawName, 'max_per_task', { contentType: declaredType, size: rawSize })
        continue
      }
      eligibleCount += 1

      const msAttIdSeed = msAtt.id?.trim()
      const precomputedAttachmentId = msAttIdSeed
        ? await buildAttachmentId(msAttIdSeed)
        : null
      if (isReplacementTaskSlot && msAttIdSeed) {
        if (await checkLegacyAttachment(rawName, msAttIdSeed, { contentType: declaredType, size: rawSize }) === 'skip')
          continue
      }
      const preExisting = precomputedAttachmentId
        ? await attachmentImporter.store.getAttachment(uid, precomputedAttachmentId).catch(() => null)
        : null
      if (preExisting && preExisting.taskId === normalizedTaskId && (preExisting.status === 'committed' || preExisting.status === 'deleted')) {
        pushSkipped(target, rawName, 'already_exists', { contentType: declaredType, size: rawSize })
        continue
      }

      let bytes: Uint8Array | null = null
      let fetchFailedReason: MicrosoftAttachmentSkipReason = 'download_failed'
      if (typeof msAtt.contentBytes === 'string' && msAtt.contentBytes.trim()) {
        bytes = decodeBase64ToBytes(msAtt.contentBytes)
      }
      else if (msAttIdSeed) {
        const contentUrl = `${config.msTodoGraphOrigin}/v1.0/me/todo/lists/${encodeURIComponent(target.msListId)}/tasks/${encodeURIComponent(target.msTaskId)}/attachments/${encodeURIComponent(msAttIdSeed)}/$value`
        bytes = await fetchGraphBinary(
          contentUrl,
          msAccessToken,
          expectedOrigin,
          fetchImpl,
          sleep,
          MAX_ATTACHMENT_UPLOAD_BYTES,
        ).catch((error) => {
          if (
            error instanceof MicrosoftIntegrationError
            && (error.code === 'microsoft_reauth_required' || error.graphStatus === 401 || error.graphStatus === 403)
          ) {
            fetchFailedReason = 'permission_denied'
          }
          return null
        })
      }

      if (!bytes) {
        pushSkipped(target, rawName, fetchFailedReason, { contentType: declaredType, size: rawSize })
        continue
      }
      if (bytes.byteLength <= 0 || bytes.byteLength > MAX_ATTACHMENT_UPLOAD_BYTES) {
        pushSkipped(target, rawName, bytes.byteLength <= 0
          ? 'invalid_image'
          : 'too_large', {
          contentType: declaredType,
          size: bytes.byteLength,
        })
        continue
      }

      const detectedMime = detectImageContentType(bytes)
      const ext = detectedMime
        ? extensionForAttachmentContentType(detectedMime)
        : null
      if (!detectedMime || !ext) {
        pushSkipped(target, rawName, 'non_image', { contentType: rawContentType ?? declaredType, size: bytes.byteLength })
        continue
      }
      const dims = detectImageDimensions(bytes, detectedMime)
      if (!dims || dims.width > MAX_ATTACHMENT_IMAGE_DIMENSION || dims.height > MAX_ATTACHMENT_IMAGE_DIMENSION) {
        pushSkipped(target, rawName, 'invalid_image', { contentType: detectedMime, size: bytes.byteLength })
        continue
      }

      try {
        const resolvedQuota = await attachmentImporter.quotaResolver(uid, attachmentImporter.clientId ?? 'todo-web')
        const effectiveQuotaBytes = Math.max(0, resolvedQuota.quotaBytes - resolvedQuota.externalUsedBytes)
        const sha256 = await sha256Hex(bytes)
        const stableAttSeed = msAttIdSeed || `${idx}:${sha256}`
        if (isReplacementTaskSlot && !msAttIdSeed) {
          if (await checkLegacyAttachment(rawName, stableAttSeed, { contentType: detectedMime, size: bytes.byteLength }) === 'skip')
            continue
        }
        const attachmentId = precomputedAttachmentId
          ?? await buildAttachmentId(stableAttSeed)
        const existing = preExisting ?? await attachmentImporter.store.getAttachment(uid, attachmentId).catch(() => null)
        if (existing && existing.taskId === normalizedTaskId && (existing.status === 'committed' || existing.status === 'deleted')) {
          pushSkipped(target, rawName, 'already_exists', { contentType: detectedMime, size: bytes.byteLength })
          continue
        }

        const isExpiredReservation = existing?.status === 'reserved'
          && existing.reservationExpiresAt !== null
          && Date.parse(existing.reservationExpiresAt) <= nowFn()
        if (existing?.status === 'reserved' && !isExpiredReservation) {
          pushSkipped(target, rawName, 'download_failed', { contentType: detectedMime, size: bytes.byteLength })
          continue
        }

        if (isExpiredReservation) {
          if (!attachmentImporter.store.releaseReservedAttachment) {
            pushSkipped(target, rawName, 'download_failed', { contentType: detectedMime, size: bytes.byteLength })
            continue
          }
          const released = await attachmentImporter.store
            .releaseReservedAttachment(uid, normalizedTaskId, existing.id, existing.mutationId, nowIso())
            .catch(() => ({ released: false, objectKey: null }))
          if (!released.released) {
            const latestAtt = await attachmentImporter.store.getAttachment(uid, attachmentId).catch(() => null)
            pushSkipped(
              target,
              rawName,
              latestAtt && (latestAtt.status === 'committed' || latestAtt.status === 'deleted')
                ? 'already_exists'
                : 'download_failed',
              { contentType: detectedMime, size: bytes.byteLength },
            )
            continue
          }
          if (released.objectKey && !existing.cosDeletedAt) {
            try {
              await attachmentImporter.cosClient.deleteObject(released.objectKey)
              await attachmentImporter.store.markAttachmentCosDeleted?.(uid, existing.id, nowIso())
            }
            catch {
              pushSkipped(target, rawName, 'download_failed', { contentType: detectedMime, size: bytes.byteLength })
              continue
            }
          }
        }
        else if (existing?.status === 'expired' && !existing.cosDeletedAt) {
          try {
            await attachmentImporter.cosClient.deleteObject(existing.objectKey)
            await attachmentImporter.store.markAttachmentCosDeleted?.(uid, existing.id, nowIso())
          }
          catch {
            pushSkipped(target, rawName, 'download_failed', { contentType: detectedMime, size: bytes.byteLength })
            continue
          }
        }

        const mutationId = crypto.randomUUID()
        const cleanName = sanitizeAttachmentFilename(msAtt.name, detectedMime)
        const objectKey = `todo/${uidHash}/${normalizedTaskId}/${attachmentId}-${mutationId.slice(0, 8)}.${ext}`
        const currentMs = nowFn()
        const currentIso = new Date(currentMs).toISOString()
        const expiresAtIso = new Date(currentMs + ATTACHMENT_RESERVATION_TTL_MS).toISOString()

        const reserved = await attachmentImporter.store.reserveAttachment(
          uid,
          {
            id: attachmentId,
            taskId: normalizedTaskId,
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
          if (reserved.error === 'already_committed') {
            pushSkipped(target, rawName, 'already_exists', { contentType: detectedMime, size: bytes.byteLength })
          }
          else if (reserved.error === 'quota_exceeded') {
            pushSkipped(target, rawName, 'quota_exceeded', { contentType: detectedMime, size: bytes.byteLength })
          }
          else if (reserved.error === 'attachment_limit_exceeded') {
            pushSkipped(target, rawName, 'max_per_task', { contentType: detectedMime, size: bytes.byteLength })
          }
          else {
            pushSkipped(target, rawName, 'download_failed', { contentType: detectedMime, size: bytes.byteLength })
          }
          continue
        }

        const rollbackReservedAttempt = async (): Promise<void> => {
          if (attachmentImporter.store.releaseReservedAttachment) {
            const released = await attachmentImporter.store
              .releaseReservedAttachment(uid, normalizedTaskId, reserved.attachment.id, mutationId, nowIso())
              .catch(() => ({ released: false, objectKey: null }))
            if (!released.released || !released.objectKey)
              return
            await attachmentImporter.cosClient.deleteObject(released.objectKey).then(
              () => attachmentImporter.store.markAttachmentCosDeleted?.(uid, reserved.attachment.id, nowIso()),
              () => undefined,
            ).catch(() => undefined)
            return
          }
          await attachmentImporter.store.deleteAttachment(uid, normalizedTaskId, reserved.attachment.id, nowIso()).catch(() => undefined)
        }

        try {
          await attachmentImporter.cosClient.putObject({
            key: reserved.attachment.objectKey,
            contentType: detectedMime,
            body: bytes,
          })
        }
        catch {
          await rollbackReservedAttempt()
          pushSkipped(target, rawName, 'download_failed', { contentType: detectedMime, size: bytes.byteLength })
          continue
        }

        const committed = await attachmentImporter.store.commitAttachment(
          uid,
          normalizedTaskId,
          reserved.attachment.id,
          mutationId,
          new Date(nowFn()).toISOString(),
          dims,
          { preserveTaskUpdatedAt: true },
        )
        if (committed.status === 'ok') {
          importedCount += 1
        }
        else {
          await rollbackReservedAttempt()
          pushSkipped(target, rawName, 'download_failed', { contentType: detectedMime, size: bytes.byteLength })
        }
      }
      catch {
        pushSkipped(target, rawName, 'download_failed', { contentType: detectedMime, size: bytes.byteLength })
      }
    }
  }

  return {
    importedCount,
    skippedCount: skippedItems.length,
    skippedItems,
  }
}

/**
 * Repair `createdAt` (and conservatively `updatedAt` for untouched version=1 tasks) on existing
 * live tasks by fetching authoritative timestamps directly from Microsoft Graph using an ephemeral
 * access token. Derives primary and legacy CLI IDs server-side and never modifies task content or version.
 */
export async function repairMicrosoftTimestampsWithToken(options: {
  uid: string
  msAccessToken: string
  msListIds: string[]
  store: TodoStore
  config: Pick<ServerConfig, 'msTodoGraphOrigin'>
  fetchImpl?: typeof fetch
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}): Promise<MicrosoftTimestampRepairReport> {
  const { uid, msAccessToken, msListIds, store, config } = options
  if (!store.repairRecordTimestamps)
    throw new MicrosoftIntegrationError(501, 'timestamp_repair_unavailable', '当前存储后端不支持时间戳回填')

  const uniqueListIds = [
    ...new Set(msListIds.map(id => id.trim()).filter(Boolean)),
  ]
  if (!uniqueListIds.length) {
    return {
      repairedCount: 0,
      skippedCount: 0,
      repairedTaskIds: [],
    }
  }

  const nowFn = options.now ?? (() => Date.now())
  const nowMs = nowFn()
  const nowIso = new Date(nowMs).toISOString()
  const fetchImpl = options.fetchImpl ?? fetch
  const sleep = options.sleep ?? defaultSleep
  const expectedOrigin = new URL(config.msTodoGraphOrigin).origin

  const liveRecords = await store.exportLiveRecords(uid)
  const liveTasksById = new Map<string, TodoRecord>()
  for (const record of liveRecords) {
    if (record.kind === 'task' && record.deletedAt === null)
      liveTasksById.set(record.id.toLowerCase(), record)
  }

  if (liveTasksById.size === 0) {
    return {
      repairedCount: 0,
      skippedCount: 0,
      repairedTaskIds: [],
    }
  }

  const repairs: TodoTimestampRepairItem[] = []
  const seenTaskIds = new Set<string>()
  let skippedCount = 0

  for (const msListId of uniqueListIds) {
    const encodedListId = encodeURIComponent(msListId)
    const selectUrl = `${config.msTodoGraphOrigin}/v1.0/me/todo/lists/${encodedListId}/tasks?$select=id,createdDateTime,lastModifiedDateTime`
    const plainUrl = `${config.msTodoGraphOrigin}/v1.0/me/todo/lists/${encodedListId}/tasks`

    let tasks: MsTodoTask[]
    try {
      tasks = await fetchAllPages<MsTodoTask>(
        selectUrl,
        msAccessToken,
        expectedOrigin,
        fetchImpl,
        sleep,
      )
    }
    catch (error) {
      if (
        error instanceof MicrosoftIntegrationError
        && error.graphStatus !== undefined
        && EXPAND_FALLBACK_STATUSES.has(error.graphStatus)
      ) {
        tasks = await fetchAllPages<MsTodoTask>(
          plainUrl,
          msAccessToken,
          expectedOrigin,
          fetchImpl,
          sleep,
        )
      }
      else {
        throw error
      }
    }

    for (const msTask of tasks) {
      if (!msTask || typeof msTask.id !== 'string' || !msTask.id.trim())
        continue
      const primaryId = await uuidv5(MS_TODO_UUID_NAMESPACE, `ms-todo:task:${msTask.id}`)
      const legacyId = await legacyCliStableId([
        LEGACY_CLI_BACKUP_FORMAT,
        'task',
        msListId,
        msTask.id,
      ])
      let existing = liveTasksById.get(primaryId) ?? liveTasksById.get(legacyId)
      if (!existing && seenTaskIds.size < liveTasksById.size) {
        const liveSlot = await resolveMicrosoftTaskSlot(msListId, msTask.id, liveTasksById)
        if (liveSlot.status === 'live')
          existing = liveSlot.record
      }
      if (!existing)
        continue
      const normalizedId = existing.id.toLowerCase()
      if (seenTaskIds.has(normalizedId))
        continue
      seenTaskIds.add(normalizedId)

      const repair = planExistingTaskTimestampRepair(existing, msTask, nowMs)
      if (!repair) {
        skippedCount += 1
        continue
      }

      repairs.push(repair)
    }
  }

  const repairedTaskIds: string[] = []
  for (let i = 0; i < repairs.length; i += 200) {
    const chunk = repairs.slice(i, i + 200)
    const res = await store.repairRecordTimestamps(uid, chunk, nowIso)
    repairedTaskIds.push(...res.repairedIds)
    skippedCount += res.skippedIds.length
  }

  return {
    repairedCount: repairedTaskIds.length,
    skippedCount,
    repairedTaskIds,
  }
}

async function persistConnectedUpdate(
  store: MicrosoftIntegrationStore,
  conn: StoredMicrosoftConnection,
  expectedConnectedAt: string | null,
): Promise<boolean> {
  if (store.updateMicrosoftConnectionIfConnected) {
    return await store.updateMicrosoftConnectionIfConnected(conn, expectedConnectedAt)
  }
  const latest = await store.getMicrosoftConnection(conn.uid)
  if (!latest?.encryptedRefreshToken || latest.connectedAt !== expectedConnectedAt)
    return false
  await store.upsertMicrosoftConnection(conn)
  return true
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
    await persistConnectedUpdate(store, {
      ...conn,
      encryptedRefreshToken: null,
      updatedAt: nowIso(),
    }, conn.connectedAt)
    throw new MicrosoftIntegrationError(409, 'microsoft_reauth_required', '微软 To Do 授权已失效，请重新连接')
  }

  let tokenRes: MsTokenResponse
  try {
    tokenRes = await refreshMicrosoftServerToken(config, decryptedRefreshToken, options.fetchImpl)
  }
  catch (error) {
    if (error instanceof MicrosoftIntegrationError && error.code === 'microsoft_reauth_required') {
      await persistConnectedUpdate(store, {
        ...conn,
        encryptedRefreshToken: null,
        updatedAt: nowIso(),
      }, conn.connectedAt)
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
    const rotatedConn: StoredMicrosoftConnection = {
      ...conn,
      encryptedRefreshToken: nextEncrypted,
      updatedAt: nowIso(),
    }
    const persisted = await persistConnectedUpdate(store, rotatedConn, conn.connectedAt)
    if (persisted)
      currentConn = rotatedConn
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
      await persistConnectedUpdate(store, {
        ...currentConn,
        encryptedRefreshToken: null,
        updatedAt: nowIso(),
      }, currentConn.connectedAt)
    }
    throw error
  }

  const plan = await buildServerIncrementalImportPlan(fetched, existingRecords, {
    includeCompleted,
    listIdMapping: currentConn.listIdMapping,
    nowMs: nowFn(),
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
      {
        isWebClient: false,
        dialect: store.dialect,
        nowMs: nowFn(),
      },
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

  let repairedTasks = 0
  if (store.repairRecordTimestamps && plan.timestampRepairs.length > 0) {
    const repairIso = nowIso()
    for (let i = 0; i < plan.timestampRepairs.length; i += 200) {
      const res = await store.repairRecordTimestamps(uid, plan.timestampRepairs.slice(i, i + 200), repairIso)
      repairedTasks += res.repairedIds.length
    }
  }

  let importedAttachments = 0
  let skippedAttachments = 0
  const liveTaskIds = new Set<string>([
    ...existingRecords.filter(r => r.kind === 'task' && r.deletedAt === null).map(r => r.id.toLowerCase()),
    ...createdTaskIds,
  ])

  if (options.attachmentImporter && plan.attachmentTargets.length > 0 && liveTaskIds.size > 0) {
    const report = await transferMicrosoftAttachmentsWithToken({
      uid,
      msAccessToken: tokenRes.access_token,
      items: plan.attachmentTargets,
      store,
      config,
      attachmentImporter: options.attachmentImporter,
      knownLiveTaskIds: liveTaskIds,
      fetchImpl: options.fetchImpl,
      sleep: options.sleep,
      now: options.now,
    })
    importedAttachments = report.importedCount
    skippedAttachments = report.skippedItems.filter(item => item.reason !== 'already_exists').length
  }

  const syncedAt = nowIso()
  const summary: StoredMicrosoftSyncSummary = {
    syncedAt,
    newLists,
    newTasks,
    ...(repairedTasks > 0
      ? { repairedTasks }
      : {}),
    skippedDuplicates: plan.skippedDuplicates + extraSkipped,
    filteredCompleted: plan.filteredCompleted,
    oversizedTasks: plan.oversizedTasks,
    ...(importedAttachments > 0 || skippedAttachments > 0
      ? { importedAttachments, skippedAttachments }
      : {}),
  }

  // Update summary/mappings atomically only if the exact connected row still exists.
  const latestConn = await store.getMicrosoftConnection(uid)
  if (latestConn?.encryptedRefreshToken && latestConn.connectedAt === currentConn.connectedAt) {
    await persistConnectedUpdate(store, {
      ...latestConn,
      listIdMapping: {
        ...latestConn.listIdMapping,
        ...plan.resolvedListMappings,
      },
      lastSyncedAt: syncedAt,
      lastSyncSummary: summary,
      updatedAt: syncedAt,
    }, currentConn.connectedAt)
  }

  return summary
}
