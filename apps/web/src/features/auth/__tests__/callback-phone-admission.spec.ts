import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDeploymentId, getDeploymentStorageSuffix } from '@/config/env'
import { savePendingAuthFlow } from '../pkce'
import { AccountAccessDeniedError, PhoneVerificationRequiredError, sharedTokenManager, useAuth } from '../use-auth'

describe('auth callback 403 admission handling', () => {
  const originalFetch = globalThis.fetch
  const originalLanguage = navigator.language
  const originalLanguages = navigator.languages

  beforeEach(() => {
    Object.defineProperty(navigator, 'language', { configurable: true, value: 'zh-CN' })
    Object.defineProperty(navigator, 'languages', {
      configurable: true,
      value: ['zh-CN'],
    })
    window.sessionStorage.clear()
    sharedTokenManager.clearSession()
  })

  afterEach(() => {
    Object.defineProperty(navigator, 'language', { configurable: true, value: originalLanguage })
    Object.defineProperty(navigator, 'languages', { configurable: true, value: originalLanguages })
    globalThis.fetch = originalFetch
    vi.restoreAllMocks()
  })

  function seedPendingFlow(state: string, silent = false) {
    const { config } = useAuth()
    savePendingAuthFlow({
      state,
      nonce: 'nonce-1234567890abcdef',
      codeVerifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk',
      redirectUri: 'https://todo.yunle.fun/auth/callback',
      deploymentId: getDeploymentId(config),
      silent,
      returnTo: '/important',
      createdAt: Date.now(),
    }, window.sessionStorage, getDeploymentStorageSuffix(config))
  }

  it('throws PhoneVerificationRequiredError on 403 PHONE_VERIFICATION_REQUIRED', async () => {
    const state = 'phone-required-state-1234'
    seedPendingFlow(state)
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({
      error: 'PHONE_VERIFICATION_REQUIRED',
      error_description: 'Phone verification required',
    }), {
      status: 403,
      headers: { 'Content-Type': 'application/json' },
    })) as unknown as typeof fetch

    const { completeCallback } = useAuth()
    const promise = completeCallback(new URLSearchParams({ code: 'auth-code-1', state }))

    await expect(promise).rejects.toBeInstanceOf(PhoneVerificationRequiredError)
    await expect(promise).rejects.toMatchObject({
      message: '请在云乐坊绑定中国大陆手机号，完成后回到此页重新授权。',
      settingsUrl: 'https://www.yunle.fun/settings?tab=security',
    })
  })

  it('throws friendly access guidance on generic 403 Account unavailable', async () => {
    const state = 'generic-forbidden-state-1234'
    seedPendingFlow(state)
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({
      code: 'FORBIDDEN',
      message: 'Account unavailable',
    }), {
      status: 403,
      headers: { 'Content-Type': 'application/json' },
    })) as unknown as typeof fetch

    const { completeCallback } = useAuth()
    await expect(completeCallback(new URLSearchParams({ code: 'auth-code-2', state })))
      .rejects
      .toBeInstanceOf(AccountAccessDeniedError)
  })

  it.each([
    ['ACCOUNT_DISABLED', '此账号已停用或受限'],
    ['ADMISSION_INCONSISTENT', '账号验证记录异常'],
    ['ACCESS_DENIED', '此账号暂无访问权限'],
    ['unrecognized', '此账号暂无访问权限'],
  ])('uses the trusted code and ignores misleading text for %s', async (error, title) => {
    const state = 'denied-state-12345678'
    seedPendingFlow(state)
    globalThis.fetch = vi.fn(async () => Response.json({
      error,
      error_description: 'Phone verification required',
    }, { status: 403 }))
    await expect(useAuth().completeCallback(new URLSearchParams({ code: 'test-code', state })))
      .rejects
      .toMatchObject({ name: 'AccountAccessDeniedError', title })
    expect(sharedTokenManager.getSnapshot().status).toBe('guest')
  })

  it.each(['token', 'sync'])('returns silently to the original page after %s admission denial', async (step) => {
    const state = 'silent-forbidden-state-1234'
    seedPendingFlow(state, true)
    const request = vi.fn().mockResolvedValue(new Response(JSON.stringify({ code: 'FORBIDDEN' }), { status: 403 }))
    if (step === 'sync') {
      request.mockResolvedValueOnce(new Response(JSON.stringify({
        access_token: 'test-access-token',
        token_type: 'Bearer',
        expires_in: 300,
      }), {
        headers: { 'Content-Type': 'application/json' },
      }))
    }
    globalThis.fetch = request
    await expect(useAuth().completeCallback(new URLSearchParams({ code: 'test-code', state })))
      .resolves
      .toEqual({ outcome: 'silent_ignored', returnTo: '/important' })
    expect(sharedTokenManager.getSnapshot().status).toBe('guest')
    expect(request).toHaveBeenCalledTimes(step === 'sync'
      ? 2
      : 1)
  })

  it('localizes admission and code-exchange errors in en-US without leaking raw text', async () => {
    Object.defineProperty(navigator, 'language', { configurable: true, value: 'en-US' })
    Object.defineProperty(navigator, 'languages', {
      configurable: true,
      value: ['en-US'],
    })

    const state1 = 'en-phone-state-1234'
    seedPendingFlow(state1)
    globalThis.fetch = vi.fn(async () => Response.json({
      error: 'PHONE_VERIFICATION_REQUIRED',
      error_description: 'Phone verification required',
    }, { status: 403 })) as unknown as typeof fetch

    await expect(useAuth().completeCallback(new URLSearchParams({ code: 'auth-code-en-1', state: state1 })))
      .rejects
      .toMatchObject({
        name: 'PhoneVerificationRequiredError',
        message: 'Please link a Mainland China phone number on YunLeFun, then return here to sign in again.',
      })

    const state2 = 'en-ended-state-1234'
    seedPendingFlow(state2)
    globalThis.fetch = vi.fn(async () => Response.json({
      error: 'invalid_grant',
      error_description: 'session not found',
    }, { status: 400 })) as unknown as typeof fetch

    const err = await useAuth().completeCallback(new URLSearchParams({ code: 'auth-code-en-2', state: state2 })).catch(e => e)
    expect(err).toBeInstanceOf(Error)
    expect(err.message.toLowerCase()).toContain('no longer active')
    expect(err.message.toLowerCase()).not.toContain('session not found')
  })
})
