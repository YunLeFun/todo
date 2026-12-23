import type { MicrosoftAttachmentTransferReport, MsAttachmentTarget } from './types'
import type { AuthConfig } from '@/features/auth/types'

export interface ServerMsSyncSummary {
  syncedAt: string
  newLists: number
  newTasks: number
  repairedTasks?: number
  skippedDuplicates: number
  filteredCompleted: number
  oversizedTasks: number
  importedAttachments?: number
  skippedAttachments?: number
}

export interface MicrosoftTimestampRepairRequest {
  msAccessToken: string
  msListIds: string[]
}

export interface MicrosoftTimestampRepairReport {
  repairedCount: number
  skippedCount: number
  repairedTaskIds: string[]
}

export interface MicrosoftAttachmentTransferRequest {
  msAccessToken: string
  items: MsAttachmentTarget[]
}

export interface ServerMsStatusResponse {
  enabled: boolean
  connected: boolean
  includeCompleted: boolean
  connectedAt: string | null
  lastSyncedAt: string | null
  lastSyncSummary: ServerMsSyncSummary | null
  managedSyncAllowed?: boolean
  membershipRequired?: boolean
  membershipStatus?: 'not_applicable' | 'active' | 'inactive' | 'unavailable'
}

export interface ServerMsConnectRequest {
  returnTo?: string
  includeCompleted?: boolean
  autoSync?: boolean
  switchAccount?: boolean
}

export class ServerMsSyncError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'ServerMsSyncError'
    this.status = status
    this.code = code
  }
}

async function requestServerMsJson<T>(
  config: Pick<AuthConfig, 'apiOrigin'>,
  path: string,
  accessToken: string,
  init: { method?: string, body?: unknown, signal?: AbortSignal } = {},
  fetchImpl: typeof fetch = fetch,
): Promise<T> {
  const url = `${config.apiOrigin.replace(/\/+$/, '')}/v1/integrations/microsoft-todo${path}`
  const response = await fetchImpl(url, {
    method: init.method ?? 'GET',
    credentials: 'omit',
    ...(init.signal
      ? { signal: init.signal }
      : {}),
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
      ...(init.body !== undefined
        ? { 'Content-Type': 'application/json' }
        : {}),
    },
    ...(init.body !== undefined
      ? {
          body: JSON.stringify(init.body),
        }
      : {}),
  })

  if (!response.ok) {
    let code = `http_${response.status}`
    let message = `微软同步服务请求失败 (HTTP ${response.status})`
    try {
      const payload = (await response.json()) as { error?: string, message?: string }
      if (typeof payload.error === 'string' && payload.error)
        code = payload.error
      if (typeof payload.message === 'string' && payload.message)
        message = payload.message
    }
    catch {
      // Ignore non-JSON error payloads.
    }
    throw new ServerMsSyncError(response.status, code, message)
  }

  return response.json() as Promise<T>
}

export function fetchServerMsStatus(
  config: Pick<AuthConfig, 'apiOrigin'>,
  accessToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ServerMsStatusResponse> {
  return requestServerMsJson<ServerMsStatusResponse>(config, '/status', accessToken, { method: 'GET' }, fetchImpl)
}

export async function startServerMsConnect(
  config: Pick<AuthConfig, 'apiOrigin'>,
  accessToken: string,
  body: ServerMsConnectRequest,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const res = await requestServerMsJson<{ authorizeUrl: string }>(
    config,
    '/connect',
    accessToken,
    { method: 'POST', body },
    fetchImpl,
  )
  if (!res?.authorizeUrl)
    throw new ServerMsSyncError(502, 'invalid_response', '服务端未返回有效的微软授权地址')
  return res.authorizeUrl
}

export function triggerServerMsSync(
  config: Pick<AuthConfig, 'apiOrigin'>,
  accessToken: string,
  body: { includeCompleted?: boolean } = {},
  fetchImpl: typeof fetch = fetch,
): Promise<ServerMsSyncSummary> {
  return requestServerMsJson<ServerMsSyncSummary>(
    config,
    '/sync',
    accessToken,
    { method: 'POST', body },
    fetchImpl,
  )
}

export function updateServerMsPreferences(
  config: Pick<AuthConfig, 'apiOrigin'>,
  accessToken: string,
  includeCompleted: boolean,
  fetchImpl: typeof fetch = fetch,
): Promise<ServerMsStatusResponse> {
  return requestServerMsJson<ServerMsStatusResponse>(
    config,
    '/preferences',
    accessToken,
    {
      method: 'PATCH',
      body: { includeCompleted },
    },
    fetchImpl,
  )
}

export function disconnectServerMs(
  config: Pick<AuthConfig, 'apiOrigin'>,
  accessToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: boolean }> {
  return requestServerMsJson<{ ok: boolean }>(
    config,
    '',
    accessToken,
    { method: 'DELETE' },
    fetchImpl,
  )
}

export function transferMicrosoftAttachments(
  config: Pick<AuthConfig, 'apiOrigin'>,
  accessToken: string,
  body: MicrosoftAttachmentTransferRequest,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<MicrosoftAttachmentTransferReport> {
  return requestServerMsJson<MicrosoftAttachmentTransferReport>(
    config,
    '/transfer-attachments',
    accessToken,
    {
      method: 'POST',
      body,
      signal,
    },
    fetchImpl,
  )
}

export function repairMicrosoftTimestamps(
  config: Pick<AuthConfig, 'apiOrigin'>,
  accessToken: string,
  body: MicrosoftTimestampRepairRequest,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<MicrosoftTimestampRepairReport> {
  return requestServerMsJson<MicrosoftTimestampRepairReport>(
    config,
    '/repair-timestamps',
    accessToken,
    {
      method: 'POST',
      body,
      signal,
    },
    fetchImpl,
  )
}
