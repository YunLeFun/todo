import type { AuthConfig } from '../types'
import { describe, expect, it, vi } from 'vitest'
import { createTokenManager, ReauthRequiredError } from '../token-manager'

const config: AuthConfig = {
  authOrigin: 'https://auth.yunle.fun',
  apiOrigin: 'https://todo-api.yunle.fun',
  clientId: 'todo-web',
  resource: 'https://todo-api.yunle.fun',
  scopes: 'openid offline_access todos:read todos:write',
}

function createMemoryWebStorage(): Storage {
  const map = new Map<string, string>()
  return {
    get length() {
      return map.size
    },
    clear: () => map.clear(),
    getItem: key => map.get(key) ?? null,
    key: index => [
      ...map.keys(),
    ][index] ?? null,
    removeItem: key => map.delete(key),
    setItem: (key, value) => map.set(key, value),
  }
}

describe('tokenManager', () => {
  it('stores only refresh metadata in storage and serializes concurrent refresh calls', async () => {
    const storage = createMemoryWebStorage()
    let currentTime = 1_000_000
    let refreshCount = 0

    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      refreshCount += 1
      expect(init?.credentials).toBe('omit')
      const body = new URLSearchParams(String(init?.body))
      expect(body.get('grant_type')).toBe('refresh_token')
      expect(body.get('client_id')).toBe('todo-web')
      expect(body.get('resource')).toBe('https://todo-api.yunle.fun')
      expect(body.get('refresh_token')).toBe('rt-initial')

      return Response.json({
        access_token: 'at-rotated',
        refresh_token: 'rt-rotated',
        expires_in: 300,
      })
    })

    const manager = createTokenManager({
      config,
      storage,
      locks: null,
      fetchImpl: fetchMock,
      now: () => currentTime,
    })

    manager.setSession('uid-1', {
      access_token: 'at-initial',
      refresh_token: 'rt-initial',
      expires_in: 300,
    })

    const rawStored = storage.getItem('yunlefun.todo.session.v1')
    expect(rawStored).toContain('rt-initial')
    expect(rawStored).not.toContain('at-initial')

    // Fast-forward near expiration so cached token is invalidated.
    currentTime += 290_000

    const [t1, t2] = await Promise.all([
      manager.getAccessToken({ expectedUid: 'uid-1' }),
      manager.getAccessToken({ expectedUid: 'uid-1' }),
    ])

    expect(t1).toBe('at-rotated')
    expect(t2).toBe('at-rotated')
    expect(refreshCount).toBe(1)
    expect(storage.getItem('yunlefun.todo.session.v1')).toContain('rt-rotated')
    manager.dispose()
  })

  it('rejects mismatched expectedUid and prevents stale refresh responses from clobbering a newer login', async () => {
    const storage = createMemoryWebStorage()
    let currentTime = 1_000_000
    let resolveStaleRefresh!: (value: Response) => void
    let notifyFetchStarted!: () => void
    const fetchStarted = new Promise<void>((resolve) => {
      notifyFetchStarted = resolve
    })

    const manager = createTokenManager({
      config,
      storage,
      locks: null,
      fetchImpl: async () => {
        notifyFetchStarted()
        return new Promise<Response>((resolve) => {
          resolveStaleRefresh = resolve
        })
      },
      now: () => currentTime,
    })

    manager.setSession('uid-1', {
      access_token: 'at-old',
      refresh_token: 'rt-old',
      expires_in: 300,
    })
    const firstSessionId = manager.getSnapshot().sessionId!

    await expect(manager.getAccessToken({ expectedUid: 'uid-2' })).rejects.toBeInstanceOf(ReauthRequiredError)

    currentTime += 300_000
    const pendingAssertion = expect(
      manager.getAccessToken({ expectedUid: 'uid-1', expectedSessionId: firstSessionId }),
    ).rejects.toBeInstanceOf(ReauthRequiredError)

    await fetchStarted

    // User re-logs in as the same UID before the stale refresh finishes.
    manager.setSession('uid-1', {
      access_token: 'at-fresh',
      refresh_token: 'rt-fresh',
      expires_in: 300,
    })
    const freshSessionId = manager.getSnapshot().sessionId!
    expect(freshSessionId).not.toBe(firstSessionId)

    resolveStaleRefresh(Response.json({
      access_token: 'at-stale-winner',
      refresh_token: 'rt-stale-winner',
      expires_in: 300,
    }))

    await pendingAssertion
    expect(await manager.getAccessToken({ expectedUid: 'uid-1', expectedSessionId: freshSessionId })).toBe('at-fresh')
    expect(storage.getItem('yunlefun.todo.session.v1')).toContain('rt-fresh')
    manager.dispose()
  })

  it('preserves uid and marks reauth_required on 400/401/403 while keeping token on 503', async () => {
    const storage = createMemoryWebStorage()
    let currentTime = 1_000_000
    let nextStatus = 503

    const manager = createTokenManager({
      config,
      storage,
      locks: null,
      fetchImpl: async () => Response.json({ error: 'invalid_grant' }, { status: nextStatus }),
      now: () => currentTime,
    })

    manager.setSession('uid-1', {
      access_token: 'at-1',
      refresh_token: 'rt-1',
      expires_in: 300,
    })
    const sessionId = manager.getSnapshot().sessionId!
    currentTime += 300_000

    await expect(manager.getAccessToken()).rejects.toThrow()
    expect(manager.getSnapshot()).toEqual({ status: 'authenticated', uid: 'uid-1', sessionId })

    nextStatus = 400
    await expect(manager.getAccessToken()).rejects.toBeInstanceOf(ReauthRequiredError)
    expect(manager.getSnapshot()).toEqual({ status: 'reauth_required', uid: 'uid-1', sessionId })
    manager.dispose()
  })
})
