import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDeploymentId, getDeploymentStorageSuffix } from '@/config/env'
import { savePendingAuthFlow } from '../pkce'
import {
  clearPendingGuestMigrationPrompt,
  consumePendingGuestMigrationPrompt,
  sharedTokenManager,
  useAuth,
} from '../use-auth'

const envBridge = vi.hoisted(() => {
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
  return { prevLocalStorageDesc }
})

describe('guest migration prompt tracking on auth transitions', () => {
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    window.sessionStorage.clear()
    if (typeof window.localStorage?.clear === 'function')
      window.localStorage.clear()
    clearPendingGuestMigrationPrompt()
    sharedTokenManager.clearSession()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  afterAll(() => {
    if (typeof window !== 'undefined' && envBridge.prevLocalStorageDesc)
      Object.defineProperty(window, 'localStorage', envBridge.prevLocalStorageDesc)
  })

  function seedPendingFlow(state: string, expectedUpgradeUid?: string) {
    const { config } = useAuth()
    savePendingAuthFlow({
      state,
      nonce: `nonce-${state}`,
      codeVerifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk',
      redirectUri: 'https://todo.yunle.fun/auth/callback',
      deploymentId: getDeploymentId(config),
      ...(expectedUpgradeUid
        ? { expectedUpgradeUid }
        : {}),
      returnTo: '/',
      createdAt: Date.now(),
    }, window.sessionStorage, getDeploymentStorageSuffix(config))
  }

  function mockOAuthFetch(subject: string) {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/oauth2/token')) {
        return new Response(JSON.stringify({
          access_token: 'acc-web-1',
          refresh_token: 'ref-web-1',
          token_type: 'Bearer',
          expires_in: 300,
        }), { status: 200 })
      }
      if (url.includes('/v1/todos/sync')) {
        return new Response(JSON.stringify({ records: [], cursor: '0', hasMore: false }), {
          status: 200,
          headers: { 'Yunle-Todo-Subject': subject },
        })
      }
      if (url.includes('/oauth2/userinfo')) {
        return new Response(JSON.stringify({ sub: subject, name: 'Web 测试用户' }), { status: 200 })
      }
      throw new Error(`Unexpected URL: ${url}`)
    }) as typeof fetch
  }

  it('marks prompt only on guest -> authenticated and consumes once for matching session', async () => {
    mockOAuthFetch('uid-web-1')
    const { completeCallback, uid, sessionId, signOut } = useAuth()

    seedPendingFlow('state-guest-login')
    const res = await completeCallback(new URLSearchParams({
      code: 'code-1',
      state: 'state-guest-login',
    }))
    expect(res.outcome).toBe('authenticated')
    expect(uid.value).toBe('uid-web-1')

    expect(consumePendingGuestMigrationPrompt('uid-wrong', sessionId.value)).toBe(false)
    signOut()
    seedPendingFlow('state-guest-login-2')
    await completeCallback(new URLSearchParams({
      code: 'code-2',
      state: 'state-guest-login-2',
    }))
    expect(consumePendingGuestMigrationPrompt('uid-web-1', sessionId.value)).toBe(true)
    expect(consumePendingGuestMigrationPrompt('uid-web-1', sessionId.value)).toBe(false)
  })

  it('does not mark prompt on authenticated -> authenticated switch or reauth_required -> authenticated', async () => {
    mockOAuthFetch('uid-web-a')
    const { completeCallback, uid, sessionId } = useAuth()

    sharedTokenManager.setSession('uid-web-a', {
      access_token: 'acc-0',
      refresh_token: 'ref-0',
      token_type: 'Bearer',
      expires_in: 300,
    }, null)

    // Account switch while authenticated
    mockOAuthFetch('uid-web-b')
    seedPendingFlow('state-switch-1')
    await completeCallback(new URLSearchParams({
      code: 'code-switch',
      state: 'state-switch-1',
    }))
    expect(uid.value).toBe('uid-web-b')
    expect(consumePendingGuestMigrationPrompt('uid-web-b', sessionId.value)).toBe(false)

    // Reauth recovery from reauth_required
    sharedTokenManager.markReauthRequired('uid-web-b', sessionId.value ?? undefined)
    expect(sharedTokenManager.getSnapshot().status).toBe('reauth_required')
    seedPendingFlow('state-reauth-1')
    await completeCallback(new URLSearchParams({
      code: 'code-reauth',
      state: 'state-reauth-1',
    }))
    expect(sharedTokenManager.getSnapshot().status).toBe('authenticated')
    expect(consumePendingGuestMigrationPrompt('uid-web-b', sessionId.value)).toBe(false)
  })

  it('clears pending prompt on signOut', async () => {
    mockOAuthFetch('uid-web-signout')
    const { completeCallback, uid, sessionId, signOut } = useAuth()

    seedPendingFlow('state-signout-1')
    await completeCallback(new URLSearchParams({
      code: 'code-so',
      state: 'state-signout-1',
    }))
    const loggedUid = uid.value!
    const loggedSess = sessionId.value
    signOut()
    expect(consumePendingGuestMigrationPrompt(loggedUid, loggedSess)).toBe(false)
  })
})
