import { sharedTokenManager } from '@/features/auth'

// Share one refresh across concurrent reads, only for this account and request lifetime.
export async function accountReadOptions(expectedUid: string, expectedSessionId: string, signal: AbortSignal) {
  const session = { expectedUid, expectedSessionId }
  const accessToken = await sharedTokenManager.getAccessToken(session)
  signal.throwIfAborted()
  let refreshed: Promise<string> | null = null
  return {
    accessToken,
    expectedUid,
    signal,
    business: 'todo' as const,
    async fetchImpl(input: RequestInfo | URL, init?: RequestInit) {
      const response = await fetch(input, init)
      if (response.status !== 401 || signal.aborted)
        return response
      refreshed ??= sharedTokenManager.getAccessToken({ ...session, forceRefresh: true })
      const token = await refreshed
      if (signal.aborted)
        return response
      const headers = new Headers(init?.headers)
      headers.set('Authorization', `Bearer ${token}`)
      return fetch(input, { ...init, headers })
    },
  }
}
