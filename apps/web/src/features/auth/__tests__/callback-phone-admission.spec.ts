import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDeploymentId, getDeploymentStorageSuffix } from '@/config/env'
import { savePendingAuthFlow } from '../pkce'
import { AccountAccessDeniedError, PhoneVerificationRequiredError, sharedTokenManager, useAuth } from '../use-auth'

describe('auth callback 403 admission handling', () => {
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    window.sessionStorage.clear()
    sharedTokenManager.clearSession()
  })

  afterEach(() => {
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
})
