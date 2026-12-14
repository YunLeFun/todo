import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDeploymentId, getDeploymentStorageSuffix } from '@/config/env'
import { savePendingAuthFlow } from '../pkce'
import { PhoneVerificationRequiredError, sharedTokenManager, useAuth } from '../use-auth'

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

  function seedPendingFlow(state: string) {
    const { config } = useAuth()
    savePendingAuthFlow({
      state,
      nonce: 'nonce-1234567890abcdef',
      codeVerifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk',
      redirectUri: 'https://todo.yunle.fun/auth/callback',
      deploymentId: getDeploymentId(config),
      returnTo: '/',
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
      message: '当前云乐坊账号尚未绑定中国大陆手机号，云待办同步需先完成手机号验证后方可使用。',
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
      .toThrow('当前账号暂未开通云待办访问权限，请确认已在云乐坊绑定中国大陆手机号且账号状态正常。')
  })
})
