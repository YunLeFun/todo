import type {
  SharedInviteMeta,
  SharedInvitePreview,
  SharedListSnapshot,
  SharedListSummary,
  SharedTaskRecord,
  SharedTaskValue,
} from './types'
import type { TokenManager } from '@/features/auth'
import { SubjectMismatchError } from '@/features/sync'

export class SharedApiError extends Error {
  readonly status: number
  readonly code: string
  readonly task?: SharedTaskRecord | null
  readonly listRevision?: string
  readonly retryAfter?: string | null

  constructor(
    status: number,
    code: string,
    message: string,
    extra?: {
      task?: SharedTaskRecord | null
      listRevision?: string
      retryAfter?: string | null
    },
  ) {
    super(message)
    this.name = 'SharedApiError'
    this.status = status
    this.code = code
    this.task = extra?.task
    this.listRevision = extra?.listRevision
    this.retryAfter = extra?.retryAfter
  }
}

export interface SharedApiClientOptions {
  apiOrigin: string
  tokenManager: Pick<TokenManager, 'getAccessToken'>
  fetchImpl?: typeof fetch
}

export interface SessionScope {
  expectedUid?: string
  expectedSessionId?: string
}

export interface ProfileSyncScope extends SessionScope {
  avatarUrl?: string | null
}

export interface SharedApiClient {
  upsertProfile: (displayName: string, scope?: ProfileSyncScope) => Promise<{ displayName: string, avatarUrl?: string | null }>
  listSharedLists: (scope?: SessionScope) => Promise<SharedListSummary[]>
  createSharedList: (input: { id?: string, title: string, displayName?: string, avatarUrl?: string | null }, scope?: SessionScope) => Promise<SharedListSummary>
  updateSharedList: (
    listId: string,
    patch: { title?: string, allowCollaboratorDelete?: boolean, groupTags?: string[] },
    scope?: SessionScope,
  ) => Promise<SharedListSummary>
  renameSharedList: (listId: string, title: string, scope?: SessionScope) => Promise<SharedListSummary>
  renameSharedListTag: (
    listId: string,
    input: { fromTag: string, toTag: string },
    scope?: SessionScope,
  ) => Promise<{ list: SharedListSummary, fromTag: string, toTag: string, updatedTaskCount: number }>
  deleteSharedList: (listId: string, scope?: SessionScope) => Promise<void>
  getSnapshot: (
    listId: string,
    options?: SessionScope & { knownRevision?: string | null },
  ) => Promise<{ status: 'not_modified', listRevision: string | null } | { status: 'ok', snapshot: SharedListSnapshot }>
  mutateTask: (
    listId: string,
    body: {
      mutationId: string
      taskId: string
      membershipInstanceId: string
      expectedVersion: number
      value: SharedTaskValue | null
    },
    scope?: SessionScope,
  ) => Promise<{ task: SharedTaskRecord, listRevision: string }>
  createInvite: (
    listId: string,
    input?: { expiresInHours?: number, maxUses?: number },
    scope?: SessionScope,
  ) => Promise<{ invite: SharedInviteMeta, token: string }>
  listInvites: (listId: string, scope?: SessionScope) => Promise<SharedInviteMeta[]>
  revokeInvite: (listId: string, inviteId: string, scope?: SessionScope) => Promise<void>
  previewInvite: (token: string, scope?: SessionScope) => Promise<SharedInvitePreview>
  joinInvite: (token: string, displayName?: string, scope?: ProfileSyncScope) => Promise<{ status: 'joined' | 'already_member', list: SharedListSummary }>
  setAdmin: (listId: string, targetUid: string, isAdmin: boolean, listRevision: string, scope?: SessionScope) => Promise<void>
  removeMember: (listId: string, targetUid: string, scope?: SessionScope) => Promise<void>
}

function stripEtagQuotes(raw: string | null): string | null {
  if (!raw)
    return null
  const cleaned = raw.trim().replace(/^W\//i, '').replace(/^"+|"+$/g, '').trim()
  return cleaned || null
}

export function createSharedApiClient(options: SharedApiClientOptions): SharedApiClient {
  const fetchImpl = options.fetchImpl ?? fetch
  const apiOrigin = options.apiOrigin.trim().replace(/\/+$/, '')

  async function requestWithAuth(path: string, init: RequestInit, scope?: SessionScope): Promise<Response> {
    let refreshed = false
    let forceRefresh = false
    let retriedGateway = false
    while (true) {
      const token = await options.tokenManager.getAccessToken({
        forceRefresh,
        expectedUid: scope?.expectedUid,
        expectedSessionId: scope?.expectedSessionId,
      })
      const response = await fetchImpl(`${apiOrigin}${path}`, {
        ...init,
        credentials: 'omit',
        headers: {
          ...init.headers,
          Authorization: `Bearer ${token}`,
        },
      })
      forceRefresh = false
      if (response.status === 401 && !refreshed) {
        refreshed = true
        forceRefresh = true
        continue
      }
      if (init.method === 'GET' && response.status === 502 && !retriedGateway) {
        assertSubject(response, scope)
        retriedGateway = true
        await new Promise(resolve => setTimeout(resolve, 750))
        continue
      }
      return response
    }
  }

  function assertSubject(response: Response, scope?: SessionScope): void {
    const subject = response.headers.get('Yunle-Todo-Subject')?.trim() ?? null
    if (scope?.expectedUid && subject && subject !== scope.expectedUid)
      throw new SubjectMismatchError(scope.expectedUid, subject)
  }

  async function parseError(response: Response, scope?: SessionScope): Promise<SharedApiError> {
    assertSubject(response, scope)
    const retryAfter = response.headers.get('Retry-After')
    try {
      const body = (await response.json()) as {
        error?: string
        message?: string
        task?: SharedTaskRecord | null
        listRevision?: string
      }
      const code = body.error || `http_${response.status}`
      return new SharedApiError(response.status, code, body.message || code, {
        task: body.task,
        listRevision: body.listRevision,
        retryAfter,
      })
    }
    catch {
      return new SharedApiError(response.status, `http_${response.status}`, `请求失败 (HTTP ${response.status})`, {
        retryAfter,
      })
    }
  }

  async function jsonRequest<T>(path: string, init: RequestInit, scope?: SessionScope): Promise<T> {
    const response = await requestWithAuth(path, init, scope)
    if (!response.ok)
      throw await parseError(response, scope)
    assertSubject(response, scope)
    return (await response.json()) as T
  }

  return {
    async upsertProfile(displayName, scope) {
      const payload: { displayName: string, avatarUrl?: string | null } = { displayName }
      if (scope && Object.hasOwn(scope, 'avatarUrl') && scope.avatarUrl !== undefined)
        payload.avatarUrl = scope.avatarUrl
      return jsonRequest<{ displayName: string, avatarUrl?: string | null }>('/v1/shared-lists/me/profile', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }, scope)
    },

    async listSharedLists(scope) {
      const data = await jsonRequest<{ lists: SharedListSummary[] }>('/v1/shared-lists', { method: 'GET' }, scope)
      return data.lists
    },

    async createSharedList(input, scope) {
      const data = await jsonRequest<{ list: SharedListSummary }>('/v1/shared-lists', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      }, scope)
      return data.list
    },

    async updateSharedList(listId, patch, scope) {
      const data = await jsonRequest<{ list: SharedListSummary }>(`/v1/shared-lists/${encodeURIComponent(listId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      }, scope)
      return data.list
    },

    async renameSharedList(listId, title, scope) {
      return this.updateSharedList(listId, { title }, scope)
    },

    async renameSharedListTag(listId, input, scope) {
      return jsonRequest<{ list: SharedListSummary, fromTag: string, toTag: string, updatedTaskCount: number }>(
        `/v1/shared-lists/${encodeURIComponent(listId)}/tags/rename`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(input),
        },
        scope,
      )
    },

    async deleteSharedList(listId, scope) {
      await jsonRequest(`/v1/shared-lists/${encodeURIComponent(listId)}`, { method: 'DELETE' }, scope)
    },

    async getSnapshot(listId, opts) {
      const headers: Record<string, string> = {}
      if (opts?.knownRevision)
        headers['If-None-Match'] = `"${opts.knownRevision}"`

      const response = await requestWithAuth(
        `/v1/shared-lists/${encodeURIComponent(listId)}/snapshot`,
        { method: 'GET', headers },
        opts,
      )
      if (response.status === 304) {
        assertSubject(response, opts)
        return {
          status: 'not_modified',
          listRevision: stripEtagQuotes(response.headers.get('ETag')),
        }
      }
      if (!response.ok)
        throw await parseError(response, opts)
      assertSubject(response, opts)
      const snapshot = (await response.json()) as SharedListSnapshot
      return { status: 'ok', snapshot }
    },

    async mutateTask(listId, body, scope) {
      return jsonRequest<{ task: SharedTaskRecord, listRevision: string }>(
        `/v1/shared-lists/${encodeURIComponent(listId)}/mutations`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
        scope,
      )
    },

    async createInvite(listId, input, scope) {
      return jsonRequest<{ invite: SharedInviteMeta, token: string }>(
        `/v1/shared-lists/${encodeURIComponent(listId)}/invites`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(input ?? {}),
        },
        scope,
      )
    },

    async listInvites(listId, scope) {
      const data = await jsonRequest<{ invites: SharedInviteMeta[] }>(
        `/v1/shared-lists/${encodeURIComponent(listId)}/invites`,
        { method: 'GET' },
        scope,
      )
      return data.invites
    },

    async revokeInvite(listId, inviteId, scope) {
      await jsonRequest(
        `/v1/shared-lists/${encodeURIComponent(listId)}/invites/${encodeURIComponent(inviteId)}`,
        { method: 'DELETE' },
        scope,
      )
    },

    async previewInvite(token, scope) {
      return jsonRequest<SharedInvitePreview>('/v1/shared-invites/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      }, scope)
    },

    async joinInvite(token, displayName, scope) {
      return jsonRequest<{ status: 'joined' | 'already_member', list: SharedListSummary }>('/v1/shared-invites/join', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token,
          ...(displayName?.trim()
            ? {
                displayName: displayName.trim(),
              }
            : {}),
          ...(scope && Object.hasOwn(scope, 'avatarUrl') && scope.avatarUrl
            ? {
                avatarUrl: scope.avatarUrl,
              }
            : {}),
        }),
      }, scope)
    },

    async setAdmin(listId, targetUid, isAdmin, listRevision, scope) {
      await jsonRequest(
        `/v1/shared-lists/${encodeURIComponent(listId)}/members/${encodeURIComponent(targetUid)}`,
        {
          method: 'PATCH',
          body: JSON.stringify({ isAdmin, listRevision }),
        },
        scope,
      )
    },
    async removeMember(listId, targetUid, scope) {
      await jsonRequest(
        `/v1/shared-lists/${encodeURIComponent(listId)}/members/${encodeURIComponent(targetUid)}`,
        { method: 'DELETE' },
        scope,
      )
    },
  }
}
