import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h } from 'vue'
import { getDeploymentId, getDeploymentStorageSuffix } from '@/config/env'
import { consumePendingAuthFlow, savePendingAuthFlow } from '../pkce'
import { sharedTokenManager, useAuth } from '../use-auth'

describe('hint-based silent auto-login', () => {
  const assignSpy = vi.fn()
  const originalLocation = window.location
  const originalLanguage = navigator.language
  const originalLanguages = navigator.languages

  beforeEach(() => {
    Object.defineProperty(navigator, 'language', { configurable: true, value: 'zh-CN' })
    Object.defineProperty(navigator, 'languages', {
      configurable: true,
      value: ['zh-CN'],
    })
    assignSpy.mockReset()
    window.sessionStorage.clear()
    if (typeof window.localStorage?.clear === 'function')
      window.localStorage.clear()
    sharedTokenManager.clearSession()
    document.cookie = 'ylf_auth_hint=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/'
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: {
        origin: 'https://todo.yunle.fun',
        pathname: '/',
        search: '',
        hash: '',
        assign: assignSpy,
      },
    })
  })

  afterEach(() => {
    Object.defineProperty(navigator, 'language', { configurable: true, value: originalLanguage })
    Object.defineProperty(navigator, 'languages', { configurable: true, value: originalLanguages })
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: originalLocation,
    })
  })

  it.each(['manual', 'silent'])('keeps a workspace task link through %s login after query cleanup', async (mode) => {
    const target = '/?scope=personal&taskId=abcd1234-1234-4123-8123-123456789abc'
    let login!: Promise<unknown>
    const button = {
      setup() {
        if (mode === 'manual')
          login = useAuth().startLogin()
        return () => null
      },
    }
    const app = createApp({
      setup() {
        const auth = useAuth(() => target)
        if (mode === 'silent')
          login = auth.trySilentLogin({ force: true })
        return () => h(button)
      },
    })
    app.mount(document.createElement('div'))
    try {
      await login
      const state = new URL(assignSpy.mock.calls[0]![0]).searchParams.get('state')!
      const suffix = getDeploymentStorageSuffix(useAuth().config)
      expect(consumePendingAuthFlow(state, window.sessionStorage, Date.now(), suffix)?.returnTo).toBe(target)
    }
    finally {
      app.unmount()
    }
  })

  it('skips silent login when ylf_auth_hint cookie is absent', async () => {
    const { trySilentLogin } = useAuth()
    const triggered = await trySilentLogin()

    expect(triggered).toBe(false)
    expect(assignSpy).not.toHaveBeenCalled()
  })

  it('triggers prompt=none once when ylf_auth_hint=1 is present and respects signOut flag', async () => {
    document.cookie = 'ylf_auth_hint=1; path=/'
    const { trySilentLogin, signOut } = useAuth()

    const first = await trySilentLogin({ returnTo: '/today?view=1' })
    expect(first).toBe(true)
    expect(assignSpy).toHaveBeenCalledTimes(1)

    const authUrl = new URL(String(assignSpy.mock.calls[0]![0]))
    expect(authUrl.searchParams.get('prompt')).toBe('none')
    expect(authUrl.searchParams.get('client_id')).toBe('todo-web')

    // Loop protection prevents firing a second silent login in the same tab.
    const second = await trySilentLogin()
    expect(second).toBe(false)
    expect(assignSpy).toHaveBeenCalledTimes(1)

    // Explicit sign-out also suppresses automatic silent login.
    signOut()
    const afterSignOut = await trySilentLogin()
    expect(afterSignOut).toBe(false)
    expect(assignSpy).toHaveBeenCalledTimes(1)
  })

  it('does not restart silent login when returning from a failed manual login', async () => {
    document.cookie = 'ylf_auth_hint=1; path=/'
    const { startLogin, trySilentLogin } = useAuth()
    await startLogin()
    expect(await trySilentLogin()).toBe(false)
    expect(assignSpy).toHaveBeenCalledTimes(1)
  })

  it.each(['login_required', 'access_denied'])('ignores silent %s once for the matching callback', async (error) => {
    const { config, completeCallback } = useAuth()
    const state = 'silent-state-1234567890'
    savePendingAuthFlow({
      state,
      nonce: 'silent-nonce-1234567890',
      codeVerifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk',
      redirectUri: 'https://todo.yunle.fun/auth/callback',
      deploymentId: getDeploymentId(config),
      silent: true,
      returnTo: '/important',
      createdAt: Date.now(),
    }, window.sessionStorage, getDeploymentStorageSuffix(config))

    const result = await completeCallback(new URLSearchParams({
      error,
      state,
    }))

    expect(result).toEqual({
      outcome: 'silent_ignored',
      returnTo: '/important',
    })
    await expect(completeCallback(new URLSearchParams({ error, state }))).rejects.toThrow('授权会话已过期')
  })

  it('retains sanitized callback returnTo after a retryable callback failure and clears it on signOut', async () => {
    const { config, completeCallback, callbackRetryReturnTo, signOut } = useAuth()
    const target = '/?scope=personal&taskId=abcd1234-1234-4123-8123-123456789abc'
    const state = 'retry-state-1234567890'
    savePendingAuthFlow({
      state,
      nonce: 'retry-nonce-1234567890',
      codeVerifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk',
      redirectUri: 'https://todo.yunle.fun/auth/callback',
      deploymentId: getDeploymentId(config),
      returnTo: target,
      createdAt: Date.now(),
    }, window.sessionStorage, getDeploymentStorageSuffix(config))

    await expect(completeCallback(new URLSearchParams({
      error: 'access_denied',
      state,
    }))).rejects.toThrow('此次授权已取消')
    expect(callbackRetryReturnTo.value).toBe(target)

    signOut()
    expect(callbackRetryReturnTo.value).toBeUndefined()
  })

  it('clears callbackRetryReturnTo on cross-tab session change or logout', async () => {
    const { config, completeCallback, callbackRetryReturnTo } = useAuth()
    const target = '/?scope=personal&taskId=abcd1234-1234-4123-8123-123456789abc'
    const state = 'cross-tab-retry-state'
    savePendingAuthFlow({
      state,
      nonce: 'cross-tab-retry-nonce',
      codeVerifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk',
      redirectUri: 'https://todo.yunle.fun/auth/callback',
      deploymentId: getDeploymentId(config),
      returnTo: target,
      createdAt: Date.now(),
    }, window.sessionStorage, getDeploymentStorageSuffix(config))

    await expect(completeCallback(new URLSearchParams({
      error: 'access_denied',
      state,
    }))).rejects.toThrow('此次授权已取消')
    expect(callbackRetryReturnTo.value).toBe(target)

    sharedTokenManager.setSession('other-user', {
      access_token: 'other-access-token-123456',
      token_type: 'Bearer',
      expires_in: 300,
    }, null)
    expect(callbackRetryReturnTo.value).toBeUndefined()
  })

  it('clears local session, sets logged_out flag, and redirects to authOrigin logout on signOutGlobal', async () => {
    document.cookie = 'ylf_auth_hint=1; path=/'
    const { config, canGlobalSignOut, signOutGlobal, trySilentLogin } = useAuth()
    expect(canGlobalSignOut.value).toBe(true)

    sharedTokenManager.setSession('user-global-1', {
      access_token: 'access-token-1234567890',
      token_type: 'Bearer',
      expires_in: 300,
    }, null)

    signOutGlobal()

    expect(sharedTokenManager.getSnapshot().status).toBe('guest')
    expect(assignSpy).toHaveBeenCalledTimes(1)
    const logoutUrl = new URL(String(assignSpy.mock.calls[0]![0]))
    expect(logoutUrl.origin).toBe(config.authOrigin)
    expect(logoutUrl.pathname).toBe('/logout')
    expect(logoutUrl.searchParams.get('client_id')).toBe(config.clientId)
    expect(logoutUrl.searchParams.get('post_logout_redirect_uri')).toBe('https://todo.yunle.fun/')

    const retried = await trySilentLogin()
    expect(retried).toBe(false)
  })

  it('localizes callback cancellation in en-US', async () => {
    Object.defineProperty(navigator, 'language', { configurable: true, value: 'en-US' })
    Object.defineProperty(navigator, 'languages', {
      configurable: true,
      value: ['en-US'],
    })
    const { config, completeCallback } = useAuth()
    const state = 'en-cancel-state-123456'
    savePendingAuthFlow({
      state,
      nonce: 'en-cancel-nonce-123456',
      codeVerifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk',
      redirectUri: 'https://todo.yunle.fun/auth/callback',
      deploymentId: getDeploymentId(config),
      returnTo: '/',
      createdAt: Date.now(),
    }, window.sessionStorage, getDeploymentStorageSuffix(config))

    await expect(completeCallback(new URLSearchParams({
      error: 'access_denied',
      error_description: 'Raw provider text',
      state,
    }))).rejects.toThrow('Authorization was cancelled.')
  })
})
