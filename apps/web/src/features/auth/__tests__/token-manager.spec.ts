import type { AuthConfig } from '../types'
import { describe, expect, it, vi } from 'vitest'
import { createTokenManager, ReauthRequiredError } from '../token-manager'

const config: AuthConfig = {
  authOrigin: 'https://auth.yunle.fun',
  apiOrigin: 'https://todo-api.yunle.fun',
  clientId: 'todo-web',
  resource: 'https://todo-api.yunle.fun',
  scopes: 'openid profile offline_access todos:read todos:write',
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

function toBase64Url(value: string): string {
  const bytes = new TextEncoder().encode(value)
  let binary = ''
  for (const byte of bytes)
    binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function makeFakeJwt(scope: string): string {
  const header = toBase64Url(JSON.stringify({ alg: 'EdDSA', typ: 'at+jwt' }))
  const payload = toBase64Url(JSON.stringify({ sub: 'uid-1', scope }))
  return `${header}.${payload}.sig`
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
        token_type: 'Bearer',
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
      token_type: 'Bearer',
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
    expect(manager.getSnapshot()).toEqual({
      status: 'authenticated',
      uid: 'uid-1',
      sessionId,
      profile: null,
      profileScopeGranted: null,
    })

    nextStatus = 400
    await expect(manager.getAccessToken()).rejects.toBeInstanceOf(ReauthRequiredError)
    expect(manager.getSnapshot()).toEqual({
      status: 'reauth_required',
      uid: 'uid-1',
      sessionId,
      profile: null,
      profileScopeGranted: null,
    })
    manager.dispose()
  })

  it('persists profile across refresh/reauth and blocks stale updateProfile writes across account switches', async () => {
    const storage = createMemoryWebStorage()
    let currentTime = 1_000_000

    const manager = createTokenManager({
      config,
      storage,
      locks: null,
      fetchImpl: async () => Response.json({
        access_token: 'at-rotated',
        token_type: 'Bearer',
        refresh_token: 'rt-rotated',
        expires_in: 300,
      }),
      now: () => currentTime,
    })

    manager.setSession('uid-1', {
      access_token: 'at-1',
      refresh_token: 'rt-1',
      expires_in: 300,
    }, {
      name: '云游君',
      preferredUsername: 'YunYouJun',
      avatarUrl: 'https://api.yunle.fun/v1/avatars/a.webp',
      updatedAt: currentTime,
    })

    const sessionId1 = manager.getSnapshot().sessionId!
    expect(manager.getSnapshot().profile).toEqual({
      name: '云游君',
      preferredUsername: 'YunYouJun',
      avatarUrl: 'https://api.yunle.fun/v1/avatars/a.webp',
      updatedAt: currentTime,
    })

    // Refresh keeps existing profile.
    currentTime += 300_000
    await manager.getAccessToken()
    expect(manager.getSnapshot().profile?.name).toBe('云游君')

    // markReauthRequired keeps cached profile for UI continuity.
    manager.markReauthRequired('uid-1', sessionId1)
    expect(manager.getSnapshot()).toEqual({
      status: 'reauth_required',
      uid: 'uid-1',
      sessionId: sessionId1,
      profile: {
        name: '云游君',
        preferredUsername: 'YunYouJun',
        avatarUrl: 'https://api.yunle.fun/v1/avatars/a.webp',
        updatedAt: 1_000_000,
      },
      profileScopeGranted: null,
    })

    // Switching account must reject stale profile updates from the previous session.
    manager.setSession('uid-2', {
      access_token: 'at-2',
      refresh_token: 'rt-2',
      expires_in: 300,
    })
    const sessionId2 = manager.getSnapshot().sessionId!
    expect(manager.updateProfile('uid-1', sessionId1, { name: 'Stale', updatedAt: currentTime })).toBe(false)
    expect(manager.updateProfile('uid-2', sessionId1, { name: 'WrongSession', updatedAt: currentTime })).toBe(false)
    expect(manager.updateProfile('uid-2', sessionId2, { name: '新账号', updatedAt: currentTime })).toBe(true)
    expect(manager.getSnapshot().profile?.name).toBe('新账号')

    manager.dispose()
  })

  it('strips unsafe avatar URLs from persisted storage', () => {
    const storage = createMemoryWebStorage()
    storage.setItem('yunlefun.todo.session.v1', JSON.stringify({
      uid: 'uid-stored',
      sessionId: 'sess-stored',
      refreshToken: 'rt-stored',
      reauthRequired: false,
      updatedAt: 1000,
      profile: {
        name: '已保存用户',
        avatarUrl: 'javascript:alert(1)',
        updatedAt: 1000,
      },
    }))

    const manager = createTokenManager({ config, storage })
    expect(manager.getSnapshot().profile).toEqual({
      name: '已保存用户',
      updatedAt: 1000,
    })

    storage.setItem('yunlefun.todo.session.v1', JSON.stringify({
      uid: 'uid-stored',
      sessionId: 'sess-stored',
      refreshToken: 'rt-stored',
      reauthRequired: false,
      updatedAt: 1000,
      profile: {
        name: '已保存用户',
        avatarUrl: 'http://127.0.0.1:8787/avatar.png',
        updatedAt: 1000,
      },
    }))
    expect(manager.getSnapshot().profile).toEqual({
      name: '已保存用户',
      updatedAt: 1000,
    })

    manager.dispose()
  })

  it('ignores persisted sessions bound to a different deployment while migrating legacy official sessions', () => {
    const storage = createMemoryWebStorage()
    storage.setItem('yunlefun.todo.session.v1', JSON.stringify({
      uid: 'uid-legacy',
      sessionId: 'sess-legacy',
      refreshToken: 'rt-legacy',
      reauthRequired: false,
      updatedAt: 1000,
    }))

    // Official deployment seamlessly accepts legacy session lacking deploymentId.
    const officialManager = createTokenManager({ config, storage })
    expect(officialManager.getSnapshot().status).toBe('authenticated')
    expect(officialManager.getSnapshot().uid).toBe('uid-legacy')
    officialManager.dispose()

    // A self-hosted deployment must NOT reuse or clobber the official refresh token.
    const customConfig: AuthConfig = {
      ...config,
      authOrigin: 'https://todo.home.arpa',
      apiOrigin: 'https://todo.home.arpa',
      resource: 'https://todo.home.arpa',
    }
    const selfHostedManager = createTokenManager({
      config: customConfig,
      storage,
    })
    expect(selfHostedManager.getSnapshot()).toEqual({
      status: 'guest',
      uid: null,
      sessionId: null,
      profile: null,
      profileScopeGranted: null,
    })
    selfHostedManager.setSession('uid-custom', {
      access_token: 'at-custom',
      refresh_token: 'rt-custom',
      expires_in: 300,
    })
    // Official session key remains intact and distinct from the self-hosted storage key.
    expect(storage.getItem('yunlefun.todo.session.v1')).toContain('rt-legacy')
    expect(selfHostedManager.getSnapshot().uid).toBe('uid-custom')
    selfHostedManager.dispose()
  })

  it('tracks profileScopeGranted per session, on rotation, and blocks stale updates across sessions', async () => {
    const storage = createMemoryWebStorage()
    let currentTime = 1_000_000
    let rotatedScope = 'openid profile todos:read todos:write'

    const manager = createTokenManager({
      config,
      storage,
      locks: null,
      fetchImpl: async () => Response.json({
        access_token: makeFakeJwt(rotatedScope),
        token_type: 'Bearer',
        refresh_token: 'rt-rotated',
        expires_in: 300,
      }),
      now: () => currentTime,
    })

    // Legacy token missing `profile` persists profileScopeGranted=false.
    manager.setSession('uid-1', {
      access_token: makeFakeJwt('openid offline_access todos:read todos:write'),
      refresh_token: 'rt-1',
      expires_in: 300,
    })
    const sess1 = manager.getSnapshot().sessionId!
    expect(manager.getSnapshot().profileScopeGranted).toBe(false)

    // Token rotation recomputes profileScopeGranted from the new JWT.
    currentTime += 300_000
    await manager.getAccessToken()
    expect(manager.getSnapshot().profileScopeGranted).toBe(true)

    // New session with missing profile stops trusting old session grant; stale writes fail.
    rotatedScope = 'openid todos:read todos:write'
    manager.setSession('uid-2', {
      access_token: makeFakeJwt('openid todos:read todos:write'),
      refresh_token: 'rt-2',
      expires_in: 300,
    })
    const sess2 = manager.getSnapshot().sessionId!
    expect(manager.getSnapshot().profileScopeGranted).toBe(false)
    expect(manager.updateProfileScopeGranted('uid-1', sess1, true)).toBe(false)
    expect(manager.updateProfileScopeGranted('uid-2', sess2, true)).toBe(true)
    expect(manager.getSnapshot().profileScopeGranted).toBe(true)
    // Legacy-only backfill (onlyIfUnknown) must NOT overwrite an already-known grant.
    expect(manager.updateProfileScopeGranted('uid-2', sess2, false, { onlyIfUnknown: true })).toBe(false)
    expect(manager.getSnapshot().profileScopeGranted).toBe(true)

    manager.dispose()
  })

  it('persists valid hintVersion on AuthProfile and strips invalid values', () => {
    const storage = createMemoryWebStorage()
    const manager = createTokenManager({ config, storage, locks: null })

    manager.setSession('uid-hint', {
      access_token: 'at-hint-1234567890',
      refresh_token: 'rt-hint-1234567890',
      expires_in: 300,
    }, {
      name: '云游君',
      hintVersion: '  v2_1734150000  ',
      updatedAt: 1_000,
    })

    expect(manager.getSnapshot().profile?.hintVersion).toBe('v2_1734150000')
    const sessionId = manager.getSnapshot().sessionId!

    expect(manager.updateProfile('uid-hint', sessionId, {
      name: '云游君',
      hintVersion: 'bad value with spaces!',
      updatedAt: 2_000,
    })).toBe(true)
    expect(manager.getSnapshot().profile?.hintVersion).toBeUndefined()

    expect(manager.updateProfile('uid-hint', sessionId, {
      name: '新昵称',
      hintVersion: '1734150001.2',
      updatedAt: 3_000,
    })).toBe(true)
    expect(manager.getSnapshot().profile?.hintVersion).toBe('1734150001.2')

    manager.dispose()
  })
})
