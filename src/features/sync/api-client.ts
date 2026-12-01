import type {
  MutationConflictResponse,
  MutationSuccessResponse,
  QueuedMutation,
  SyncPageResponse,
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
}

export interface TodoApiClient {
  sync: (cursor: string, limit?: number, expectedUid?: string, expectedSessionId?: string) => Promise<SyncPageResponse>
  applyMutation: (mutation: QueuedMutation, expectedUid?: string, expectedSessionId?: string) => Promise<MutationSuccessResponse>
  exportSnapshot: (expectedUid?: string, expectedSessionId?: string) => Promise<TodoExportSnapshot>
}

/**
 * Create an HTTP client for `/v1/todos` with UID/session-bound tokens, 401 refresh-and-retry, and subject verification.
 */
export function createTodoApiClient(options: TodoApiClientOptions): TodoApiClient {
  const fetchImpl = options.fetchImpl ?? fetch

  async function requestWithAuth(
    path: string,
    init: RequestInit,
    expectedUid?: string,
    expectedSessionId?: string,
  ): Promise<Response> {
    const token = await options.tokenManager.getAccessToken({ expectedUid, expectedSessionId })
    let response = await fetchImpl(`${options.apiOrigin}${path}`, {
      ...init,
      credentials: 'omit',
      headers: {
        ...init.headers,
        Authorization: `Bearer ${token}`,
      },
    })

    if (response.status === 401) {
      const refreshed = await options.tokenManager.getAccessToken({
        forceRefresh: true,
        expectedUid,
        expectedSessionId,
      })
      response = await fetchImpl(`${options.apiOrigin}${path}`, {
        ...init,
        credentials: 'omit',
        headers: {
          ...init.headers,
          Authorization: `Bearer ${refreshed}`,
        },
      })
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
    async sync(cursor, limit = 100, expectedUid, expectedSessionId) {
      const query = new URLSearchParams({
        cursor,
        limit: String(limit),
      })
      const response = await requestWithAuth(`/v1/todos/sync?${query.toString()}`, { method: 'GET' }, expectedUid, expectedSessionId)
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

    async exportSnapshot(expectedUid, expectedSessionId) {
      const response = await requestWithAuth('/v1/todos/export', { method: 'GET' }, expectedUid, expectedSessionId)
      if (!response.ok)
        throw await parseError(response)

      return response.json() as Promise<TodoExportSnapshot>
    },
  }
}
