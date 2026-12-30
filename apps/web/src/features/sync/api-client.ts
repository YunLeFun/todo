import type {
  AttachmentDownloadUrlResponse,
  CommitAttachmentResponse,
  CompletedCleanupRequest,
  CompletedCleanupResponse,
  ImportMutationItem,
  ImportResponse,
  MutationConflictResponse,
  MutationSuccessResponse,
  PresignAttachmentRequest,
  PresignAttachmentResponse,
  QueuedMutation,
  SidebarSync,
  SyncPageResponse,
  TodoEntitlementsSnapshot,
  TodoExportSnapshot,
  TodoRecord,
} from './types'
import type { TokenManager } from '@/features/auth'

export class SubjectMismatchError extends Error {
  readonly expectedUid: string
  readonly actualUid: string | null

  constructor(expectedUid: string, actualUid: string | null) {
    super(`待办接口返回的主体 UID (${actualUid ?? '无'}) 与当前会话 (${expectedUid}) 不一致`)
    this.name = 'SubjectMismatchError'
    this.expectedUid = expectedUid
    this.actualUid = actualUid
  }
}

export class TodoApiError extends Error {
  readonly status: number
  readonly code: string
  readonly record?: TodoRecord | null

  constructor(status: number, code: string, message: string, record?: TodoRecord | null) {
    super(message)
    this.name = 'TodoApiError'
    this.status = status
    this.code = code
    this.record = record
  }
}

export interface TodoApiClientOptions {
  apiOrigin: string
  tokenManager: Pick<TokenManager, 'getAccessToken'>
  fetchImpl?: typeof fetch
  retryDelaysMs?: number[]
}

export interface TodoApiClient {
  sync: (cursor: string, limit?: number, expectedUid?: string, expectedSessionId?: string, sidebar?: SidebarSync) => Promise<SyncPageResponse>
  applyMutation: (mutation: QueuedMutation, expectedUid?: string, expectedSessionId?: string) => Promise<MutationSuccessResponse>
  importApply: (mutations: ImportMutationItem[], expectedUid?: string, expectedSessionId?: string) => Promise<ImportResponse>
  exportSnapshot: (expectedUid?: string, expectedSessionId?: string) => Promise<TodoExportSnapshot>
  cleanupCompletedTasks: (body: CompletedCleanupRequest, expectedUid?: string, expectedSessionId?: string) => Promise<CompletedCleanupResponse>
  getEntitlements: (options?: { refresh?: boolean, expectedUid?: string, expectedSessionId?: string }) => Promise<TodoEntitlementsSnapshot>
  presignAttachment: (taskId: string, body: PresignAttachmentRequest, expectedUid?: string, expectedSessionId?: string) => Promise<PresignAttachmentResponse>
  commitAttachment: (taskId: string, attachmentId: string, mutationId: string, expectedUid?: string, expectedSessionId?: string) => Promise<CommitAttachmentResponse>
  getAttachmentDownloadUrl: (attachmentId: string, expectedUid?: string, expectedSessionId?: string) => Promise<AttachmentDownloadUrlResponse>
  deleteAttachment: (taskId: string, attachmentId: string, expectedUid?: string, expectedSessionId?: string) => Promise<MutationSuccessResponse>
}

const DEFAULT_RETRY_DELAYS_MS = [300, 800]

function isRetriableNetworkError(error: unknown): boolean {
  if (error instanceof DOMException && error.name === 'AbortError')
    return false
  if (error instanceof Error && error.name === 'AbortError')
    return false
  return true
}

function waitRetryDelay(delayMs: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, delayMs))
}

/**
 * Create an HTTP client for `/v1/todos` with UID/session-bound tokens, 401 refresh-and-retry, and subject verification.
 */
export function createTodoApiClient(options: TodoApiClientOptions): TodoApiClient {
  const fetchImpl = options.fetchImpl ?? fetch
  const retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS

  async function fetchWithRetry(
    url: string,
    init: RequestInit,
    retryable: boolean,
  ): Promise<Response> {
    let attempt = 0
    while (true) {
      try {
        return await fetchImpl(url, init)
      }
      catch (error) {
        if (!retryable || attempt >= retryDelaysMs.length || !isRetriableNetworkError(error))
          throw error
        const delayMs = retryDelaysMs[attempt] ?? 0
        attempt += 1
        if (delayMs > 0)
          await waitRetryDelay(delayMs)
      }
    }
  }

  async function requestWithAuth(
    path: string,
    init: RequestInit,
    expectedUid?: string,
    expectedSessionId?: string,
    retryable = true,
  ): Promise<Response> {
    const token = await options.tokenManager.getAccessToken({ expectedUid, expectedSessionId })
    let response = await fetchWithRetry(`${options.apiOrigin}${path}`, {
      ...init,
      credentials: 'omit',
      headers: {
        ...init.headers,
        Authorization: `Bearer ${token}`,
      },
    }, retryable)

    if (response.status === 401) {
      const refreshed = await options.tokenManager.getAccessToken({
        forceRefresh: true,
        expectedUid,
        expectedSessionId,
      })
      response = await fetchWithRetry(`${options.apiOrigin}${path}`, {
        ...init,
        credentials: 'omit',
        headers: {
          ...init.headers,
          Authorization: `Bearer ${refreshed}`,
        },
      }, retryable)
    }

    return response
  }

  async function parseError(response: Response): Promise<TodoApiError> {
    try {
      const body = (await response.json()) as Partial<MutationConflictResponse> & { message?: string }
      const code = body.error || `http_${response.status}`
      return new TodoApiError(response.status, code, body.message || code, body.record)
    }
    catch {
      return new TodoApiError(response.status, `http_${response.status}`, `请求失败 (HTTP ${response.status})`)
    }
  }

  return {
    async sync(cursor, limit = 100, expectedUid, expectedSessionId, sidebar) {
      const query = new URLSearchParams({
        cursor,
        limit: String(limit),
      })
      if (sidebar)
        query.set('sidebar', String(sidebar.revision))
      const url = `/v1/todos/sync?${query.toString()}`
      let response = await requestWithAuth(url, sidebar?.edit
        ? {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(sidebar.edit),
          }
        : { method: 'GET' }, expectedUid, expectedSessionId)
      if (sidebar?.edit && [404, 405].includes(response.status))
        response = await requestWithAuth(url, { method: 'GET' }, expectedUid, expectedSessionId)
      if (!response.ok)
        throw await parseError(response)

      const subject = response.headers.get('Yunle-Todo-Subject')?.trim() ?? null
      if (expectedUid && subject !== expectedUid)
        throw new SubjectMismatchError(expectedUid, subject)

      return response.json() as Promise<SyncPageResponse>
    },

    async applyMutation(mutation, expectedUid = mutation.uid, expectedSessionId) {
      const response = await requestWithAuth('/v1/todos/mutations', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          mutationId: mutation.mutationId,
          id: mutation.id,
          kind: mutation.kind,
          version: mutation.version,
          value: mutation.value,
          ...(mutation.removeGroup === true
            ? { removeGroup: true }
            : {}),
        }),
      }, expectedUid, expectedSessionId)

      if (!response.ok)
        throw await parseError(response)

      return response.json() as Promise<MutationSuccessResponse>
    },

    async importApply(mutations, expectedUid, expectedSessionId) {
      const response = await requestWithAuth('/v1/todos/import/apply', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ mutations }),
      }, expectedUid, expectedSessionId)

      if (!response.ok)
        throw await parseError(response)

      const subject = response.headers.get('Yunle-Todo-Subject')?.trim() ?? null
      if (expectedUid && subject !== expectedUid)
        throw new SubjectMismatchError(expectedUid, subject)

      return response.json() as Promise<ImportResponse>
    },

    async exportSnapshot(expectedUid, expectedSessionId) {
      const response = await requestWithAuth('/v1/todos/export', { method: 'GET' }, expectedUid, expectedSessionId)
      if (!response.ok)
        throw await parseError(response)

      return response.json() as Promise<TodoExportSnapshot>
    },

    async cleanupCompletedTasks(body, expectedUid, expectedSessionId) {
      const response = await requestWithAuth(
        '/v1/todos/completed/cleanup',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        },
        expectedUid,
        expectedSessionId,
      )
      if (!response.ok)
        throw await parseError(response)

      const subject = response.headers.get('Yunle-Todo-Subject')?.trim() ?? null
      if (expectedUid && subject !== expectedUid)
        throw new SubjectMismatchError(expectedUid, subject)

      return response.json() as Promise<CompletedCleanupResponse>
    },

    async getEntitlements(opts = {}) {
      const path = opts.refresh
        ? '/v1/todos/entitlements?refresh=1'
        : '/v1/todos/entitlements'
      const response = await requestWithAuth(path, { method: 'GET' }, opts.expectedUid, opts.expectedSessionId)
      if (!response.ok)
        throw await parseError(response)

      const subject = response.headers.get('Yunle-Todo-Subject')?.trim() ?? null
      if (opts.expectedUid && subject !== opts.expectedUid)
        throw new SubjectMismatchError(opts.expectedUid, subject)

      return response.json() as Promise<TodoEntitlementsSnapshot>
    },

    async presignAttachment(taskId, body, expectedUid, expectedSessionId) {
      const response = await requestWithAuth(
        `/v1/todos/tasks/${encodeURIComponent(taskId)}/attachments/presign`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        },
        expectedUid,
        expectedSessionId,
        false,
      )
      if (!response.ok)
        throw await parseError(response)

      const subject = response.headers.get('Yunle-Todo-Subject')?.trim() ?? null
      if (expectedUid && subject !== expectedUid)
        throw new SubjectMismatchError(expectedUid, subject)

      return response.json() as Promise<PresignAttachmentResponse>
    },

    async commitAttachment(taskId, attachmentId, mutationId, expectedUid, expectedSessionId) {
      const response = await requestWithAuth(
        `/v1/todos/tasks/${encodeURIComponent(taskId)}/attachments/${encodeURIComponent(attachmentId)}/commit`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ mutationId }),
        },
        expectedUid,
        expectedSessionId,
      )
      if (!response.ok)
        throw await parseError(response)

      const subject = response.headers.get('Yunle-Todo-Subject')?.trim() ?? null
      if (expectedUid && subject !== expectedUid)
        throw new SubjectMismatchError(expectedUid, subject)

      return response.json() as Promise<CommitAttachmentResponse>
    },

    async getAttachmentDownloadUrl(attachmentId, expectedUid, expectedSessionId) {
      const response = await requestWithAuth(
        `/v1/todos/attachments/${encodeURIComponent(attachmentId)}/download-url`,
        { method: 'GET' },
        expectedUid,
        expectedSessionId,
      )
      if (!response.ok)
        throw await parseError(response)

      const subject = response.headers.get('Yunle-Todo-Subject')?.trim() ?? null
      if (expectedUid && subject !== expectedUid)
        throw new SubjectMismatchError(expectedUid, subject)

      return response.json() as Promise<AttachmentDownloadUrlResponse>
    },

    async deleteAttachment(taskId, attachmentId, expectedUid, expectedSessionId) {
      const response = await requestWithAuth(
        `/v1/todos/tasks/${encodeURIComponent(taskId)}/attachments/${encodeURIComponent(attachmentId)}`,
        { method: 'DELETE' },
        expectedUid,
        expectedSessionId,
      )
      if (!response.ok)
        throw await parseError(response)

      const subject = response.headers.get('Yunle-Todo-Subject')?.trim() ?? null
      if (expectedUid && subject !== expectedUid)
        throw new SubjectMismatchError(expectedUid, subject)

      return response.json() as Promise<MutationSuccessResponse>
    },
  }
}
