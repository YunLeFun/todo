import type {
  IntegrationPushResponse,
  IntegrationsListResponse,
  PushIntegrationPayload,
  UpsertIntegrationPayload,
  UpsertIntegrationResponse,
} from './types'
import type { TokenManager } from '@/features/auth'
import { SubjectMismatchError, TodoApiError } from '@/features/sync'

export interface IntegrationsApiClientOptions {
  apiOrigin: string
  tokenManager: Pick<TokenManager, 'getAccessToken'>
  fetchImpl?: typeof fetch
}

export interface IntegrationsApiClient {
  list: (expectedUid?: string, expectedSessionId?: string) => Promise<IntegrationsListResponse>
  upsert: (
    provider: string,
    payload: UpsertIntegrationPayload,
    expectedUid?: string,
    expectedSessionId?: string,
  ) => Promise<UpsertIntegrationResponse>
  remove: (provider: string, expectedUid?: string, expectedSessionId?: string) => Promise<{ ok: boolean }>
  push: (
    provider: string,
    payload?: PushIntegrationPayload,
    expectedUid?: string,
    expectedSessionId?: string,
  ) => Promise<IntegrationPushResponse>
}

/**
 * Create an HTTP client for `/v1/integrations` with UID/session-bound tokens, 401 refresh-and-retry, and subject verification.
 */
export function createIntegrationsApiClient(options: IntegrationsApiClientOptions): IntegrationsApiClient {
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

  function assertSubjectMatches(response: Response, expectedUid?: string): void {
    const subject = response.headers.get('Yunle-Todo-Subject')?.trim() ?? null
    if (expectedUid && subject !== expectedUid)
      throw new SubjectMismatchError(expectedUid, subject)
  }

  async function parseError(response: Response): Promise<TodoApiError> {
    try {
      const body = (await response.json()) as { error?: string, message?: string }
      const code = body.error || `http_${response.status}`
      return new TodoApiError(response.status, code, body.message || code)
    }
    catch {
      return new TodoApiError(response.status, `http_${response.status}`, `请求失败 (HTTP ${response.status})`)
    }
  }

  return {
    async list(expectedUid, expectedSessionId) {
      const response = await requestWithAuth('/v1/integrations', { method: 'GET' }, expectedUid, expectedSessionId)
      if (!response.ok)
        throw await parseError(response)
      assertSubjectMatches(response, expectedUid)
      return response.json() as Promise<IntegrationsListResponse>
    },

    async upsert(provider, payload, expectedUid, expectedSessionId) {
      const response = await requestWithAuth(
        `/v1/integrations/${encodeURIComponent(provider)}`,
        {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
        },
        expectedUid,
        expectedSessionId,
      )
      if (!response.ok)
        throw await parseError(response)
      assertSubjectMatches(response, expectedUid)
      return response.json() as Promise<UpsertIntegrationResponse>
    },

    async remove(provider, expectedUid, expectedSessionId) {
      const response = await requestWithAuth(
        `/v1/integrations/${encodeURIComponent(provider)}`,
        { method: 'DELETE' },
        expectedUid,
        expectedSessionId,
      )
      if (!response.ok)
        throw await parseError(response)
      assertSubjectMatches(response, expectedUid)
      return response.json() as Promise<{ ok: boolean }>
    },

    async push(provider, payload = {}, expectedUid, expectedSessionId) {
      const response = await requestWithAuth(
        `/v1/integrations/${encodeURIComponent(provider)}/push`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
        },
        expectedUid,
        expectedSessionId,
      )
      if (!response.ok)
        throw await parseError(response)
      assertSubjectMatches(response, expectedUid)
      return response.json() as Promise<IntegrationPushResponse>
    },
  }
}
