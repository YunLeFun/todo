import type { AuthConfig } from '../types'
import { describe, expect, it, vi } from 'vitest'
import { getDeploymentId } from '@/config/env'
import { formatCodeExchangeError, formatReauthToast } from '../error-messages'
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
      reauthReason: 'session_expired',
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
      reauthReason: 'session_expired',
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

  it('retains rotated refresh token when storage writes fail and flushes on recovery', async () => {
    const rawMap = new Map<string, string>()
    let failWrites = false
    const storage: Storage = {
      get length() {
        return rawMap.size
      },
      clear: () => rawMap.clear(),
      getItem: key => rawMap.get(key) ?? null,
      key: index => [
        ...rawMap.keys(),
      ][index] ?? null,
      removeItem: key => rawMap.delete(key),
      setItem: (key, value) => {
        if (failWrites)
          throw new Error('QuotaExceededError')
        rawMap.set(key, value)
      },
    }

    let currentTime = 1_000_000
    const seenTokens: string[] = []
    let step = 0
    const manager = createTokenManager({
      config,
      storage,
      locks: null,
      fetchImpl: async (_input, init) => {
        const body = new URLSearchParams(String(init?.body))
        seenTokens.push(body.get('refresh_token') ?? '')
        step += 1
        return Response.json({
          access_token: `at-${step + 1}`,
          token_type: 'Bearer',
          refresh_token: `rt-${step + 1}`,
          expires_in: 300,
        })
      },
      now: () => currentTime,
    })

    manager.setSession('uid-persist', {
      access_token: 'at-1',
      refresh_token: 'rt-1',
      expires_in: 300,
    })

    failWrites = true
    currentTime += 300_000
    expect(await manager.getAccessToken()).toBe('at-2')
    expect(rawMap.get('yunlefun.todo.session.v1')).toContain('rt-1')

    currentTime += 300_000
    expect(await manager.getAccessToken()).toBe('at-3')
    expect(seenTokens).toEqual(['rt-1', 'rt-2'])

    failWrites = false
    expect(await manager.getAccessToken()).toBe('at-3')
    expect(rawMap.get('yunlefun.todo.session.v1')).toContain('rt-3')
    manager.dispose()
  })

  it('localizes session_ended errors without leaking raw text, preserves reason, and ignores 503 invalid_grant', async () => {
    const rawMap = new Map<string, string>()
    let failWrites = false
    const listeners = new Set<(event: MessageEvent) => void>()
    const fakeChannel = {
      postMessage: () => {},
      addEventListener: (_type: string, cb: EventListenerOrEventListenerObject) => {
        listeners.add(cb as (event: MessageEvent) => void)
      },
      removeEventListener: (_type: string, cb: EventListenerOrEventListenerObject) => {
        listeners.delete(cb as (event: MessageEvent) => void)
      },
      close: () => listeners.clear(),
    } as unknown as BroadcastChannel

    const storage: Storage = {
      get length() {
        return rawMap.size
      },
      clear: () => rawMap.clear(),
      getItem: key => rawMap.get(key) ?? null,
      key: index => [
        ...rawMap.keys(),
      ][index] ?? null,
      removeItem: key => rawMap.delete(key),
      setItem: (key, value) => {
        if (failWrites)
          throw new Error('QuotaExceededError')
        rawMap.set(key, value)
      },
    }

    const originalLanguage = navigator.language
    const originalLanguages = navigator.languages
    Object.defineProperty(navigator, 'language', { configurable: true, value: 'zh-CN' })
    Object.defineProperty(navigator, 'languages', {
      configurable: true,
      value: ['zh-CN'],
    })

    try {
      let currentTime = 1_000_000
      let mode: '503' | 'rotate' | 'ended' = '503'
      let lastRefreshToken = ''
      const manager = createTokenManager({
        config,
        storage,
        locks: null,
        createChannel: () => fakeChannel,
        fetchImpl: async (_input, init) => {
          lastRefreshToken = new URLSearchParams(String(init?.body)).get('refresh_token') ?? ''
          if (mode === '503')
            return Response.json({ error: 'invalid_grant', error_description: 'session not found' }, { status: 503 })
          if (mode === 'rotate') {
            return Response.json({
              access_token: 'at-2',
              token_type: 'Bearer',
              refresh_token: 'rt-2',
              expires_in: 300,
            })
          }
          return Response.json({ error: 'invalid_grant', error_description: 'session not found' }, { status: 400 })
        },
        now: () => currentTime,
      })

      manager.setSession('uid-loc', {
        access_token: 'at-1',
        refresh_token: 'rt-1',
        expires_in: 300,
      })
      const sid = manager.getSnapshot().sessionId!
      currentTime += 300_000

      // HTTP 503 with invalid_grant must keep authenticated session.
      await expect(manager.getAccessToken()).rejects.toThrow()
      expect(manager.getSnapshot().status).toBe('authenticated')

      // Failed rotated write followed by session not found during ongoing failure.
      mode = 'rotate'
      failWrites = true
      expect(await manager.getAccessToken()).toBe('at-2')

      mode = 'ended'
      currentTime += 300_000
      const zhErr = await manager.getAccessToken().catch(err => err)
      expect(zhErr).toBeInstanceOf(ReauthRequiredError)
      expect(zhErr.reason).toBe('session_ended')
      expect(zhErr.message).toContain('当前登录会话已失效')
      expect(zhErr.message.toLowerCase()).not.toContain('session not found')
      expect(manager.getSnapshot().reauthReason).toBe('session_ended')

      // Recovery flushes reauthRequired instead of resurrecting authenticated rt-2.
      failWrites = false
      await expect(manager.getAccessToken()).rejects.toBeInstanceOf(ReauthRequiredError)
      expect(JSON.parse(rawMap.get('yunlefun.todo.session.v1')!).reauthRequired).toBe(true)

      // Subsequent markReauthRequired without explicit reason preserves session_ended.
      manager.markReauthRequired('uid-loc', sid)
      expect(manager.getSnapshot().reauthReason).toBe('session_ended')

      // Verify en-US localization on subsequent ReauthRequiredError.
      Object.defineProperty(navigator, 'language', { configurable: true, value: 'en-US' })
      Object.defineProperty(navigator, 'languages', {
        configurable: true,
        value: ['en-US'],
      })
      const enErr = await manager.getAccessToken().catch(err => err)
      expect(enErr).toBeInstanceOf(ReauthRequiredError)
      expect(enErr.message.toLowerCase()).toContain('no longer active')
      expect(enErr.message.toLowerCase()).not.toContain('session not found')

      // Failed logout must throw and leave the persisted session intact.
      const prevRemoveItem = storage.removeItem
      let failRemove = true
      storage.removeItem = (key: string) => {
        if (failRemove)
          throw new Error('StorageRemoveError')
        prevRemoveItem(key)
      }
      expect(() => manager.clearSession()).toThrow('StorageRemoveError')
      expect(manager.getSnapshot().status).toBe('reauth_required')
      failRemove = false

      // Failed account switch must throw and leave previous account intact.
      failWrites = true
      expect(() => manager.setSession('uid-loc-2', {
        access_token: 'at-new',
        refresh_token: 'rt-new',
        expires_in: 300,
      })).toThrow('QuotaExceededError')
      expect(manager.getSnapshot().uid).toBe('uid-loc')

      // Recover and seed an authenticated session, then fail a same-session rotation.
      failWrites = false
      mode = 'rotate'
      manager.setSession('uid-cross-tab', {
        access_token: 'at-cross-1',
        refresh_token: 'rt-cross-1',
        expires_in: 300,
      })
      failWrites = true
      currentTime += 300_000
      expect(await manager.getAccessToken()).toBe('at-2')
      expect(rawMap.get('yunlefun.todo.session.v1')).toContain('rt-cross-1')

      // Simulate another tab removing storage before any broadcast arrives.
      rawMap.delete('yunlefun.todo.session.v1')
      failWrites = false
      await expect(manager.getAccessToken()).rejects.toBeInstanceOf(ReauthRequiredError)
      expect(rawMap.has('yunlefun.todo.session.v1')).toBe(false)
      expect(manager.getSnapshot().status).toBe('guest')

      // Verify broadcast with real composite deploymentId clears pending same-session rotation.
      manager.setSession('uid-cross-tab-2', {
        access_token: 'at-cross-2',
        refresh_token: 'rt-cross-2',
        expires_in: 300,
      })
      failWrites = true
      currentTime += 300_000
      expect(await manager.getAccessToken()).toBe('at-2')
      for (const listener of listeners) {
        listener(new MessageEvent('message', {
          data: {
            type: 'session-cleared',
            deploymentId: getDeploymentId(config),
          },
        }))
      }
      failWrites = false
      // Because the broadcast dropped pending rt-2 and cleared memoryToken, next refresh uses stored rt-cross-2.
      expect(await manager.getAccessToken()).toBe('at-2')
      expect(lastRefreshToken).toBe('rt-cross-2')

      // formatReauthToast must surface specific admission guidance instead of generic expired copy.
      expect(formatReauthToast('phone_verification_required', 'zh-CN')).toContain('手机号')
      expect(formatReauthToast('phone_verification_required', 'en-US').toLowerCase()).toContain('phone number')
      expect(formatReauthToast('account_disabled', 'en-US').toLowerCase()).toContain('disabled')
      expect(formatCodeExchangeError(503, 'invalid_grant', 'session not found', 'zh-CN')).toContain('暂时不可用')
      expect(formatCodeExchangeError(503, 'invalid_grant', 'session not found', 'en-US').toLowerCase()).toContain('temporarily unavailable')
      manager.dispose()
    }
    finally {
      Object.defineProperty(navigator, 'language', { configurable: true, value: originalLanguage })
      Object.defineProperty(navigator, 'languages', { configurable: true, value: originalLanguages })
    }
  })

  it('keeps pending reauth on broadcast, isolates oversized profile failures, and blocks peer refresh on uncommitted rotation', async () => {
    const rawMap = new Map<string, string>()
    let failWrites = false
    let maxBytes = Number.POSITIVE_INFINITY
    const peers = new Set<(event: MessageEvent) => void>()

    function makeChannel(): BroadcastChannel {
      const own = new Set<(event: MessageEvent) => void>()
      return {
        postMessage: (data: unknown) => {
          for (const listener of peers) {
            if (!own.has(listener))
              listener(new MessageEvent('message', { data }))
          }
        },
        addEventListener: (_type: string, cb: EventListenerOrEventListenerObject) => {
          const fn = cb as (event: MessageEvent) => void
          own.add(fn)
          peers.add(fn)
        },
        removeEventListener: (_type: string, cb: EventListenerOrEventListenerObject) => {
          const fn = cb as (event: MessageEvent) => void
          own.delete(fn)
          peers.delete(fn)
        },
        close: () => {
          for (const fn of own)
            peers.delete(fn)
          own.clear()
        },
      } as unknown as BroadcastChannel
    }

    const storage: Storage = {
      get length() {
        return rawMap.size
      },
      clear: () => rawMap.clear(),
      getItem: key => rawMap.get(key) ?? null,
      key: index => [
        ...rawMap.keys(),
      ][index] ?? null,
      removeItem: key => rawMap.delete(key),
      setItem: (key, value) => {
        if (failWrites || value.length > maxBytes)
          throw new Error('QuotaExceededError')
        rawMap.set(key, value)
      },
    }

    let currentTime = 1_000_000
    let peerFetchCalls = 0
    let mode: 'rotate' | 'ended' = 'rotate'
    const tabA = createTokenManager({
      config,
      storage,
      locks: null,
      createChannel: makeChannel,
      fetchImpl: async () => {
        if (mode === 'rotate') {
          return Response.json({
            access_token: 'at-2',
            token_type: 'Bearer',
            refresh_token: 'rt-2',
            expires_in: 300,
          })
        }
        return Response.json({ error: 'invalid_grant', error_description: 'session not found' }, { status: 400 })
      },
      now: () => currentTime,
    })
    const tabB = createTokenManager({
      config,
      storage,
      locks: null,
      createChannel: makeChannel,
      fetchImpl: async () => {
        peerFetchCalls += 1
        return Response.json({ error: 'invalid_grant', error_description: 'session not found' }, { status: 400 })
      },
      now: () => currentTime,
    })

    tabA.setSession('uid-multi', {
      access_token: 'at-1',
      refresh_token: 'rt-1',
      expires_in: 300,
    })
    const sid = tabA.getSnapshot().sessionId!

    // Oversized profile update must fail cleanly without poisoning subsequent token rotation persistence.
    maxBytes = rawMap.get('yunlefun.todo.session.v1')!.length + 5
    expect(tabA.updateProfile('uid-multi', sid, {
      name: 'x'.repeat(200),
      updatedAt: currentTime,
    })).toBe(false)
    currentTime += 300_000
    expect(await tabA.getAccessToken()).toBe('at-2')
    expect(rawMap.get('yunlefun.todo.session.v1')).toContain('rt-2')
    maxBytes = Number.POSITIVE_INFINITY

    // Failed rotation write broadcasts refresh-unpersisted so peer tab refuses to refresh obsolete durable rt-2.
    failWrites = true
    currentTime += 300_000
    expect(await tabA.getAccessToken()).toBe('at-2')
    await expect(tabB.getAccessToken()).rejects.toThrow()
    expect(peerFetchCalls).toBe(0)

    // Both tabs encounter terminal reauth while writes still fail; peer broadcast must not revert tabA to authenticated.
    mode = 'ended'
    currentTime += 300_000
    await expect(tabA.getAccessToken()).rejects.toBeInstanceOf(ReauthRequiredError)
    expect(tabA.getSnapshot().status).toBe('reauth_required')
    tabB.markReauthRequired('uid-multi', sid, 'session_ended')
    expect(tabA.getSnapshot().status).toBe('reauth_required')
    expect(tabA.getSnapshot().reauthReason).toBe('session_ended')

    tabA.dispose()
    tabB.dispose()
  })
})
