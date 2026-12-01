import type {
  MsFetchedWorkspace,
  MsImportFetchProgress,
  MsTodoChecklistItem,
  MsTodoLinkedResource,
  MsTodoListBundle,
  MsTodoTask,
  MsTodoTaskList,
} from './types'
import { MICROSOFT_GRAPH_ORIGIN } from '@/config/env'

const MAX_RETRIES = 2
const MAX_RETRY_AFTER_MS = 5000
const DETAIL_CONCURRENCY = 4
const EXPAND_FALLBACK_STATUSES = new Set([400, 500, 501, 503])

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
  sleep?: (ms: number) => Promise<void>
  onProgress?: (progress: MsImportFetchProgress) => void
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function parseRetryAfterMs(headerValue: string | null, attempt: number): number {
  if (headerValue) {
    const seconds = Number(headerValue.trim())
    if (Number.isFinite(seconds) && seconds >= 0)
      return Math.min(MAX_RETRY_AFTER_MS, Math.max(100, Math.round(seconds * 1000)))
  }
  return Math.min(MAX_RETRY_AFTER_MS, 800 * (attempt + 1))
}

async function fetchGraphJson<T>(
  url: string,
  accessToken: string,
  expectedOrigin: string,
  fetchImpl: typeof fetch,
  sleep: (ms: number) => Promise<void>,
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
    const response = await fetchImpl(parsedUrl.toString(), {
      method: 'GET',
      credentials: 'omit',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      },
    })

    if ((response.status === 429 || response.status === 503) && attempt < MAX_RETRIES) {
      await sleep(parseRetryAfterMs(response.headers.get('Retry-After'), attempt))
      continue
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
  sleep: (ms: number) => Promise<void>,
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
    )
    if (Array.isArray(page.value))
      results.push(...page.value)
    nextUrl = typeof page['@odata.nextLink'] === 'string' && page['@odata.nextLink']
      ? page['@odata.nextLink']
      : undefined
  }

  return results
}

async function runWithConcurrency<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (!items.length)
    return
  let cursor = 0
  const workerCount = Math.min(concurrency, items.length)
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const index = cursor++
        if (index >= items.length)
          break
        await worker(items[index])
      }
    }),
  )
}

/**
 * Fetch all Microsoft To Do lists, tasks, checklist items, and linked resources via Graph API.
 * Attempts `$expand=checklistItems,linkedResources` first and falls back to per-task sub-resource
 * requests when personal Microsoft accounts reject `$expand`.
 */
export async function fetchMicrosoftTodoWorkspace(
  accessToken: string,
  options: FetchMicrosoftWorkspaceOptions = {},
): Promise<MsFetchedWorkspace> {
  const graphOrigin = (options.graphOrigin || MICROSOFT_GRAPH_ORIGIN).replace(/\/+$/, '')
  const expectedOrigin = new URL(graphOrigin).origin
  const fetchImpl = options.fetchImpl ?? fetch
  const sleep = options.sleep ?? defaultSleep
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
  )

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
    needChecklist: boolean
    needLinkedResources: boolean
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
      )
    }
    catch (error) {
      if (error instanceof MicrosoftGraphError && EXPAND_FALLBACK_STATUSES.has(error.status)) {
        tasks = await fetchAllPages<MsTodoTask>(
          plainUrl,
          accessToken,
          expectedOrigin,
          fetchImpl,
          sleep,
        )
      }
      else {
        throw error
      }
    }

    for (const task of tasks) {
      const needChecklist = !Array.isArray(task.checklistItems)
      const needLinkedResources = !Array.isArray(task.linkedResources)
      if (needChecklist || needLinkedResources) {
        detailJobs.push({
          listId: list.id,
          task,
          needChecklist,
          needLinkedResources,
        })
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

    await runWithConcurrency(detailJobs, DETAIL_CONCURRENCY, async (job) => {
      const encodedListId = encodeURIComponent(job.listId)
      const encodedTaskId = encodeURIComponent(job.task.id)
      const baseTaskUrl = `${graphOrigin}/v1.0/me/todo/lists/${encodedListId}/tasks/${encodedTaskId}`

      if (job.needChecklist) {
        job.task.checklistItems = await fetchAllPages<MsTodoChecklistItem>(
          `${baseTaskUrl}/checklistItems`,
          accessToken,
          expectedOrigin,
          fetchImpl,
          sleep,
        )
      }

      if (job.needLinkedResources) {
        job.task.linkedResources = await fetchAllPages<MsTodoLinkedResource>(
          `${baseTaskUrl}/linkedResources`,
          accessToken,
          expectedOrigin,
          fetchImpl,
          sleep,
        )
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

  return {
    lists: bundles,
    fetchedAt: Date.now(),
  }
}
