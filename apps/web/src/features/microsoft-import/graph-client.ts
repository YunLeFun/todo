import type {
  MsFetchedWorkspace,
  MsImportFetchProgress,
  MsTodoChecklistItem,
  MsTodoLinkedResource,
  MsTodoListBundle,
  MsTodoTask,
  MsTodoTaskAttachment,
  MsTodoTaskList,
} from './types'
import { MICROSOFT_GRAPH_ORIGIN } from '@/config/env'

const MAX_RETRIES = 2
const MAX_RETRY_AFTER_MS = 30_000
const DETAIL_CONCURRENCY = 4
const EXPAND_FALLBACK_STATUSES = new Set([400, 500, 501])

interface GraphCollectionResponse<T> {
  'value'?: T[]
  '@odata.nextLink'?: string
}

export class MicrosoftGraphError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'MicrosoftGraphError'
    this.status = status
    this.code = code
  }
}

export interface FetchMicrosoftWorkspaceOptions {
  graphOrigin?: string
  fetchImpl?: typeof fetch
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  signal?: AbortSignal
  onProgress?: (progress: MsImportFetchProgress) => void
  shouldFetchTaskDetails?: (list: MsTodoTaskList, task: MsTodoTask) => boolean | Promise<boolean>
}

function createAbortError(): Error {
  const error = new Error('已取消读取微软 To Do 数据。')
  error.name = 'AbortError'
  return error
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted)
    return Promise.reject(createAbortError())

  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout>
    const onAbort = () => {
      clearTimeout(timer)
      reject(createAbortError())
    }
    timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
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

function parseRetryAfterSeconds(headerValue: string | null): number | null {
  if (!headerValue)
    return null
  const trimmed = headerValue.trim()
  const seconds = Number(trimmed)
  if (Number.isFinite(seconds) && seconds > 0)
    return Math.ceil(seconds)
  const dateMs = Date.parse(trimmed)
  if (!Number.isNaN(dateMs) && dateMs > Date.now())
    return Math.ceil((dateMs - Date.now()) / 1000)
  return null
}

async function fetchGraphJson<T>(
  url: string,
  accessToken: string,
  expectedOrigin: string,
  fetchImpl: typeof fetch,
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>,
  signal?: AbortSignal,
): Promise<T> {
  let parsedUrl: URL
  try {
    parsedUrl = new URL(url)
  }
  catch {
    throw new MicrosoftGraphError(400, 'invalid_graph_url', '无效的 Microsoft Graph 请求地址。')
  }

  if (parsedUrl.origin !== expectedOrigin) {
    throw new MicrosoftGraphError(
      400,
      'untrusted_next_link',
      `拒绝向非可信域名 (${parsedUrl.origin}) 发送 Microsoft Graph 令牌。`,
    )
  }

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (signal?.aborted)
      throw createAbortError()

    const response = await fetchImpl(parsedUrl.toString(), {
      method: 'GET',
      credentials: 'omit',
      signal,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      },
    })

    if (response.status === 429 || response.status === 503) {
      const retryHeader = response.headers.get('Retry-After')
      const delayMs = parseRetryAfterMs(retryHeader, attempt)
      if (delayMs === null) {
        const waitSec = parseRetryAfterSeconds(retryHeader)
        throw new MicrosoftGraphError(
          response.status,
          'graph_throttled',
          waitSec
            ? `微软 Graph 请求限流中，请约 ${waitSec} 秒后再试。`
            : '微软 Graph 服务限流中，请稍后再试。',
        )
      }
      if (attempt < MAX_RETRIES) {
        await sleep(delayMs, signal)
        continue
      }
    }

    if (!response.ok) {
      let code = `graph_http_${response.status}`
      let message = `读取微软 To Do 数据失败 (HTTP ${response.status})`
      try {
        const body = (await response.json()) as {
          error?: { code?: string, message?: string }
        }
        if (typeof body.error?.code === 'string' && body.error.code)
          code = body.error.code
        if (typeof body.error?.message === 'string' && body.error.message)
          message = body.error.message
      }
      catch {
        // Ignore non-JSON error payloads.
      }
      throw new MicrosoftGraphError(response.status, code, message)
    }

    return response.json() as Promise<T>
  }

  throw new MicrosoftGraphError(503, 'graph_retry_exhausted', 'Microsoft Graph 请求重试次数已达上限，请稍后再试。')
}

async function fetchAllPages<T>(
  initialUrl: string,
  accessToken: string,
  expectedOrigin: string,
  fetchImpl: typeof fetch,
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>,
  signal?: AbortSignal,
): Promise<T[]> {
  const results: T[] = []
  let nextUrl: string | undefined = initialUrl

  while (nextUrl) {
    const page: GraphCollectionResponse<T> = await fetchGraphJson<GraphCollectionResponse<T>>(
      nextUrl,
      accessToken,
      expectedOrigin,
      fetchImpl,
      sleep,
      signal,
    )
    if (!page || typeof page !== 'object' || !Array.isArray(page.value)) {
      throw new MicrosoftGraphError(502, 'invalid_graph_response', 'Microsoft Graph 返回了无效的列表数据结构。')
    }
    results.push(...page.value)
    const rawNextLink = page['@odata.nextLink']
    if (rawNextLink === undefined || rawNextLink === null) {
      nextUrl = undefined
    }
    else if (typeof rawNextLink === 'string' && rawNextLink.trim().length > 0) {
      nextUrl = rawNextLink
    }
    else {
      throw new MicrosoftGraphError(502, 'invalid_graph_response', 'Microsoft Graph 返回了无效的分页链接。')
    }
  }

  return results
}

function validateNonEmptyId(record: { id?: unknown } | null | undefined, label: string): string {
  if (!record || typeof record.id !== 'string' || !record.id.trim()) {
    throw new MicrosoftGraphError(502, 'invalid_graph_record', `Microsoft Graph 返回了缺少有效 ID 的${label}。`)
  }
  return record.id
}

async function runWithConcurrency<T>(
  items: T[],
  concurrency: number,
  parentSignal: AbortSignal | undefined,
  worker: (item: T, signal: AbortSignal) => Promise<void>,
): Promise<void> {
  if (parentSignal?.aborted)
    throw createAbortError()
  if (!items.length)
    return

  const controller = new AbortController()
  const onParentAbort = () => controller.abort()
  parentSignal?.addEventListener('abort', onParentAbort, { once: true })

  let cursor = 0
  let firstError: unknown = null
  const workerCount = Math.min(concurrency, items.length)

  try {
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (!controller.signal.aborted) {
          const index = cursor++
          if (index >= items.length)
            break
          try {
            await worker(items[index], controller.signal)
          }
          catch (error) {
            if (!firstError)
              firstError = error
            controller.abort()
            break
          }
        }
      }),
    )
  }
  finally {
    parentSignal?.removeEventListener('abort', onParentAbort)
  }

  if (firstError)
    throw firstError
  if (parentSignal?.aborted)
    throw createAbortError()
}

/**
 * Fetch all Microsoft To Do lists, tasks, checklist items, and linked resources via Graph API.
 * Attempts `$expand=checklistItems,linkedResources`, follows OData `@odata.nextLink` on both root
 * and expanded child collections, and falls back to per-task sub-resource requests when personal
 * Microsoft accounts reject `$expand`.
 */
export async function fetchMicrosoftTodoWorkspace(
  accessToken: string,
  options: FetchMicrosoftWorkspaceOptions = {},
): Promise<MsFetchedWorkspace> {
  const graphOrigin = (options.graphOrigin || MICROSOFT_GRAPH_ORIGIN).replace(/\/+$/, '')
  const expectedOrigin = new URL(graphOrigin).origin
  const fetchImpl = options.fetchImpl ?? fetch
  const sleep = options.sleep ?? defaultSleep
  const signal = options.signal
  const onProgress = options.onProgress

  onProgress?.({
    phase: 'lists',
    completedLists: 0,
    totalLists: 0,
    completedDetails: 0,
    totalDetails: 0,
  })

  const lists = await fetchAllPages<MsTodoTaskList>(
    `${graphOrigin}/v1.0/me/todo/lists`,
    accessToken,
    expectedOrigin,
    fetchImpl,
    sleep,
    signal,
  )

  for (const list of lists)
    validateNonEmptyId(list, '清单')

  const bundles: MsTodoListBundle[] = []
  let completedLists = 0

  onProgress?.({
    phase: 'tasks',
    completedLists: 0,
    totalLists: lists.length,
    completedDetails: 0,
    totalDetails: 0,
  })

  interface DetailJob {
    listId: string
    task: MsTodoTask
    checklistUrl?: string
    linkedResourcesUrl?: string
  }

  const detailJobs: DetailJob[] = []

  for (const list of lists) {
    const encodedListId = encodeURIComponent(list.id)
    const expandedUrl = `${graphOrigin}/v1.0/me/todo/lists/${encodedListId}/tasks?$expand=checklistItems,linkedResources`
    const plainUrl = `${graphOrigin}/v1.0/me/todo/lists/${encodedListId}/tasks`

    let tasks: MsTodoTask[]
    try {
      tasks = await fetchAllPages<MsTodoTask>(
        expandedUrl,
        accessToken,
        expectedOrigin,
        fetchImpl,
        sleep,
        signal,
      )
    }
    catch (error) {
      if (
        error instanceof MicrosoftGraphError
        && EXPAND_FALLBACK_STATUSES.has(error.status)
        && error.code !== 'graph_throttled'
        && error.code !== 'graph_retry_exhausted'
      ) {
        tasks = await fetchAllPages<MsTodoTask>(
          plainUrl,
          accessToken,
          expectedOrigin,
          fetchImpl,
          sleep,
          signal,
        )
      }
      else {
        throw error
      }
    }

    const encodedList = encodeURIComponent(list.id)
    for (const task of tasks) {
      validateNonEmptyId(task, '待办')
      const baseTaskUrl = `${graphOrigin}/v1.0/me/todo/lists/${encodedList}/tasks/${encodeURIComponent(task.id)}`
      const rawChecklistNext = task['checklistItems@odata.nextLink']
      let checklistNext: string | undefined
      if (rawChecklistNext !== undefined && rawChecklistNext !== null) {
        if (typeof rawChecklistNext !== 'string' || !rawChecklistNext.trim())
          throw new MicrosoftGraphError(502, 'invalid_graph_response', 'Microsoft Graph 返回了无效的子步骤分页链接。')
        checklistNext = rawChecklistNext
      }

      const rawLinkedNext = task['linkedResources@odata.nextLink']
      let linkedNext: string | undefined
      if (rawLinkedNext !== undefined && rawLinkedNext !== null) {
        if (typeof rawLinkedNext !== 'string' || !rawLinkedNext.trim())
          throw new MicrosoftGraphError(502, 'invalid_graph_response', 'Microsoft Graph 返回了无效的关联链接分页地址。')
        linkedNext = rawLinkedNext
      }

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
          detailJobs.push({
            listId: list.id,
            task,
            checklistUrl,
            linkedResourcesUrl,
          })
        }
      }
    }

    bundles.push({ list, tasks })
    completedLists += 1
    onProgress?.({
      phase: 'tasks',
      completedLists,
      totalLists: lists.length,
      completedDetails: 0,
      totalDetails: detailJobs.length,
    })
  }

  if (detailJobs.length) {
    let completedDetails = 0
    onProgress?.({
      phase: 'details',
      completedLists: lists.length,
      totalLists: lists.length,
      completedDetails: 0,
      totalDetails: detailJobs.length,
    })

    await runWithConcurrency(detailJobs, DETAIL_CONCURRENCY, signal, async (job, workerSignal) => {
      if (job.checklistUrl) {
        const extraChecklist = await fetchAllPages<MsTodoChecklistItem>(
          job.checklistUrl,
          accessToken,
          expectedOrigin,
          fetchImpl,
          sleep,
          workerSignal,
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
          workerSignal,
        )
        job.task.linkedResources = Array.isArray(job.task.linkedResources)
          ? [
              ...job.task.linkedResources,
              ...extraLinks,
            ]
          : extraLinks
      }

      completedDetails += 1
      onProgress?.({
        phase: 'details',
        completedLists: lists.length,
        totalLists: lists.length,
        completedDetails,
        totalDetails: detailJobs.length,
      })
    })
  }

  if (signal?.aborted)
    throw createAbortError()

  return {
    lists: bundles,
    fetchedAt: Date.now(),
  }
}

/**
 * Fetch attachment metadata for a single Microsoft To Do task (read-only) for migration reporting.
 */
export async function fetchMicrosoftTaskAttachmentsMeta(
  accessToken: string,
  msListId: string,
  msTaskId: string,
  options: {
    graphOrigin?: string
    fetchImpl?: typeof fetch
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
    signal?: AbortSignal
  } = {},
): Promise<MsTodoTaskAttachment[]> {
  const graphOrigin = (options.graphOrigin || MICROSOFT_GRAPH_ORIGIN).replace(/\/+$/, '')
  const expectedOrigin = new URL(graphOrigin).origin
  const fetchImpl = options.fetchImpl ?? fetch
  const sleep = options.sleep ?? defaultSleep
  const url = `${graphOrigin}/v1.0/me/todo/lists/${encodeURIComponent(msListId)}/tasks/${encodeURIComponent(msTaskId)}/attachments`
  return fetchAllPages<MsTodoTaskAttachment>(url, accessToken, expectedOrigin, fetchImpl, sleep, options.signal)
}
