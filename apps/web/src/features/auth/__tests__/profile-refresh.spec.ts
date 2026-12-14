import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PROFILE_VERSION_COOKIE, readProfileVersionCookie, sharedTokenManager, useAuth } from '../use-auth'

const envBridge = vi.hoisted(() => {
  const originalFetch = globalThis.fetch
  let handler: typeof fetch | null = null
  const delegatingFetch: typeof fetch = (input, init) => {
    if (handler)
      return handler(input, init)
    return originalFetch(input, init)
  }
  globalThis.fetch = delegatingFetch

  const prevLocalStorageDesc = typeof window !== 'undefined'
    ? Object.getOwnPropertyDescriptor(window, 'localStorage')
    : undefined
  if (typeof window !== 'undefined' && typeof window.localStorage?.getItem !== 'function') {
    const map = new Map<string, string>()
    const memoryStorage: Storage = {
      get length() {
        return map.size
      },
      clear: () => map.clear(),
      getItem: key => map.get(key) ?? null,
      key: index => Array.from(map.keys())[index] ?? null,
      removeItem: key => map.delete(key),
      setItem: (key, value) => {
        map.set(key, value)
      },
    }
    Object.defineProperty(window, 'localStorage', {
      value: memoryStorage,
      configurable: true,
    })
  }

  return {
    originalFetch,
    prevLocalStorageDesc,
    setHandler(next: typeof fetch | null) {
      handler = next
    },
  }
})

function toBase64Url(value: string): string {
  const bytes = new TextEncoder().encode(value)
  let binary = ''
  for (const byte of bytes)
    binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function makeFakeJwt(sub = 'uid-profile-1', scope = 'openid profile offline_access todos:read todos:write'): string {
  const header = toBase64Url(JSON.stringify({ alg: 'EdDSA', typ: 'at+jwt' }))
  const payload = toBase64Url(JSON.stringify({ sub, scope }))
  return `${header}.${payload}.signature1234567890`
}

function clearProfileVersionCookie(): void {
  document.cookie = `${PROFILE_VERSION_COOKIE}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`
}

function setProfileVersionCookie(value: string): void {
  document.cookie = `${PROFILE_VERSION_COOKIE}=${encodeURIComponent(value)}; path=/`
}

describe('profile refresh & versioned cookie signal', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-14T12:00:00.000Z'))
    envBridge.setHandler(null)
    clearProfileVersionCookie()
    window.sessionStorage.clear()
    if (typeof window.localStorage?.clear === 'function')
      window.localStorage.clear()
    sharedTokenManager.clearSession()
  })

  afterEach(() => {
    envBridge.setHandler(null)
    clearProfileVersionCookie()
    sharedTokenManager.clearSession()
    vi.useRealTimers()
  })

  afterAll(() => {
    globalThis.fetch = envBridge.originalFetch
    if (typeof window !== 'undefined') {
      if (envBridge.prevLocalStorageDesc)
        Object.defineProperty(window, 'localStorage', envBridge.prevLocalStorageDesc)
    }
  })

  it('parses ylf_profile_v cookie and rejects invalid or overlong values', () => {
    expect(readProfileVersionCookie('')).toBeNull()
    expect(readProfileVersionCookie('other=1; ylf_auth_hint=1')).toBeNull()
    expect(readProfileVersionCookie('other=foo; ylf_profile_v=v123.45-6_7; trailing=bar')).toBe('v123.45-6_7')
    expect(readProfileVersionCookie(`ylf_profile_v=${encodeURIComponent('v2_999')}`)).toBe('v2_999')
    expect(readProfileVersionCookie('ylf_profile_v=bad%20space')).toBeNull()
    expect(readProfileVersionCookie(`ylf_profile_v=${'a'.repeat(65)}`)).toBeNull()
  })

  it('respects 15m TTL when ylf_profile_v cookie is absent', async () => {
    let userInfoCalls = 0
    let currentName = '初始昵称'
    envBridge.setHandler(async (input) => {
      const url = String(input)
      if (url.endsWith('/oauth2/userinfo')) {
        userInfoCalls += 1
        return Response.json({ sub: 'uid-profile-1', name: currentName })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    sharedTokenManager.setSession('uid-profile-1', {
      access_token: makeFakeJwt(),
      refresh_token: 'rt-1234567890abcdef',
      expires_in: 86_400,
    }, {
      name: '初始昵称',
      updatedAt: Date.now(),
    })

    const { refreshProfile, displayName } = useAuth()

    // Within 15m without cookie -> skipped.
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000)
    await refreshProfile()
    expect(userInfoCalls).toBe(0)

    // Past 15m -> refetches userinfo.
    currentName = '15分钟后昵称'
    await vi.advanceTimersByTimeAsync(6 * 60 * 1000)
    await refreshProfile()
    expect(userInfoCalls).toBe(1)
    expect(displayName.value).toBe('15分钟后昵称')
  })

  it('immediately refetches on ylf_profile_v mismatch and extends steady-state TTL to 6h', async () => {
    let userInfoCalls = 0
    let remoteName = '改名后'
    envBridge.setHandler(async (input) => {
      const url = String(input)
      if (url.endsWith('/oauth2/userinfo')) {
        userInfoCalls += 1
        return Response.json({ sub: 'uid-profile-1', name: remoteName })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    sharedTokenManager.setSession('uid-profile-1', {
      access_token: makeFakeJwt(),
      refresh_token: 'rt-1234567890abcdef',
      expires_in: 86_400,
    }, {
      name: '旧昵称',
      hintVersion: 'v1',
      updatedAt: Date.now(),
    })

    const { refreshProfile, profile, displayName } = useAuth()

    // Same version within 6h (even past 15m) -> zero requests.
    setProfileVersionCookie('v1')
    await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000)
    await refreshProfile()
    expect(userInfoCalls).toBe(0)

    // Version bumps -> immediately refetches even 1s later.
    setProfileVersionCookie('v2')
    await vi.advanceTimersByTimeAsync(1_000)
    await refreshProfile()
    expect(userInfoCalls).toBe(1)
    expect(displayName.value).toBe('改名后')
    expect(profile.value?.hintVersion).toBe('v2')

    // Still v2 at 5h59m -> skipped.
    remoteName = '跨设备修改'
    await vi.advanceTimersByTimeAsync(5 * 60 * 60 * 1000 + 59 * 60 * 1000)
    await refreshProfile()
    expect(userInfoCalls).toBe(1)

    // Past 6h fallback TTL -> refetches cross-device changes.
    await vi.advanceTimersByTimeAsync(2 * 60 * 1000)
    await refreshProfile()
    expect(userInfoCalls).toBe(2)
    expect(displayName.value).toBe('跨设备修改')
  })

  it('does not swallow mid-flight cookie changes while userinfo request is pending', async () => {
    let userInfoCalls = 0
    let resolveFirst!: (res: Response) => void
    envBridge.setHandler(async (input) => {
      const url = String(input)
      if (url.endsWith('/oauth2/userinfo')) {
        userInfoCalls += 1
        if (userInfoCalls === 1) {
          return new Promise<Response>((resolve) => {
            resolveFirst = resolve
          })
        }
        return Response.json({ sub: 'uid-profile-1', name: '第三次昵称' })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    sharedTokenManager.setSession('uid-profile-1', {
      access_token: makeFakeJwt(),
      refresh_token: 'rt-1234567890abcdef',
      expires_in: 86_400,
    }, {
      name: '第一次昵称',
      hintVersion: 'v1',
      updatedAt: Date.now(),
    })

    const { refreshProfile, profile, displayName } = useAuth()
    setProfileVersionCookie('v2')
    const pending = refreshProfile()

    // While v2 fetch is in-flight, user updates profile again to v3.
    await Promise.resolve()
    setProfileVersionCookie('v3')
    resolveFirst(Response.json({ sub: 'uid-profile-1', name: '第二次昵称' }))
    await pending

    expect(profile.value?.hintVersion).toBe('v2')
    expect(displayName.value).toBe('第二次昵称')

    // Next refresh sees v3 !== v2 and fetches again.
    await refreshProfile()
    expect(userInfoCalls).toBe(2)
    expect(profile.value?.hintVersion).toBe('v3')
    expect(displayName.value).toBe('第三次昵称')
  })

  it('applies 30s failure cooldown without updating hintVersion and allows force retry', async () => {
    let userInfoCalls = 0
    let shouldFail = true
    envBridge.setHandler(async (input) => {
      const url = String(input)
      if (url.endsWith('/oauth2/userinfo')) {
        userInfoCalls += 1
        if (shouldFail)
          return new Response('Upstream error', { status: 503 })
        return Response.json({ sub: 'uid-profile-1', name: '恢复后昵称' })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    sharedTokenManager.setSession('uid-profile-1', {
      access_token: makeFakeJwt(),
      refresh_token: 'rt-1234567890abcdef',
      expires_in: 86_400,
    }, {
      name: '旧昵称',
      hintVersion: 'v1',
      updatedAt: Date.now(),
    })

    const { refreshProfile, profile, displayName } = useAuth()
    setProfileVersionCookie('v2')

    // First mismatch fails -> hintVersion remains v1.
    await refreshProfile()
    expect(userInfoCalls).toBe(1)
    expect(profile.value?.hintVersion).toBe('v1')

    // Immediate non-force retry within 30s is suppressed by cooldown.
    shouldFail = false
    await vi.advanceTimersByTimeAsync(10_000)
    await refreshProfile()
    expect(userInfoCalls).toBe(1)

    // Force retry bypasses cooldown and succeeds.
    await refreshProfile({ force: true })
    expect(userInfoCalls).toBe(2)
    expect(profile.value?.hintVersion).toBe('v2')
    expect(displayName.value).toBe('恢复后昵称')
  })

  it('retries userinfo once after rotating access token on 401', async () => {
    let userInfoCalls = 0
    let tokenCalls = 0
    const staleAccessToken = makeFakeJwt('uid-profile-1', 'openid profile todos:read todos:write')
    const freshAccessToken = `${makeFakeJwt('uid-profile-1', 'openid profile todos:read todos:write')}2`

    envBridge.setHandler(async (input, init) => {
      const url = String(input)
      if (url.endsWith('/oauth2/token')) {
        tokenCalls += 1
        return Response.json({
          access_token: freshAccessToken,
          token_type: 'Bearer',
          refresh_token: 'rt-rotated-1234567890',
          expires_in: 3600,
        })
      }
      if (url.endsWith('/oauth2/userinfo')) {
        userInfoCalls += 1
        const headers = new Headers(init?.headers)
        if (headers.get('Authorization') === `Bearer ${staleAccessToken}`)
          return new Response(JSON.stringify({ error: 'invalid_token' }), { status: 401 })
        expect(headers.get('Authorization')).toBe(`Bearer ${freshAccessToken}`)
        return Response.json({ sub: 'uid-profile-1', name: '续期后昵称' })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    sharedTokenManager.setSession('uid-profile-1', {
      access_token: staleAccessToken,
      refresh_token: 'rt-initial-1234567890',
      expires_in: 3600,
    }, {
      name: '旧昵称',
      hintVersion: 'v1',
      updatedAt: Date.now(),
    })

    const { refreshProfile, displayName } = useAuth()
    setProfileVersionCookie('v2')
    await refreshProfile()

    expect(tokenCalls).toBe(1)
    expect(userInfoCalls).toBe(2)
    expect(displayName.value).toBe('续期后昵称')
  })

  it('bypasses matching hintVersion on force refresh and toggles refreshingProfile', async () => {
    let resolveFetch!: (res: Response) => void
    let userInfoCalls = 0
    envBridge.setHandler(async (input) => {
      const url = String(input)
      if (url.endsWith('/oauth2/userinfo')) {
        userInfoCalls += 1
        return new Promise<Response>((resolve) => {
          resolveFetch = resolve
        })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    sharedTokenManager.setSession('uid-profile-1', {
      access_token: makeFakeJwt(),
      refresh_token: 'rt-1234567890abcdef',
      expires_in: 86_400,
    }, {
      name: '旧昵称',
      hintVersion: 'v1',
      updatedAt: Date.now(),
    })

    const { refreshProfile, refreshingProfile, displayName } = useAuth()
    setProfileVersionCookie('v1')

    expect(refreshingProfile.value).toBe(false)
    const pending = refreshProfile({ force: true })
    expect(refreshingProfile.value).toBe(true)

    await vi.waitFor(() => expect(typeof resolveFetch).toBe('function'))
    resolveFetch(Response.json({ sub: 'uid-profile-1', name: '手动刷新昵称' }))
    await pending

    expect(refreshingProfile.value).toBe(false)
    expect(userInfoCalls).toBe(1)
    expect(displayName.value).toBe('手动刷新昵称')
  })
})
