import { describe, expect, it } from 'vitest'
import { buildAuthorizeUrl } from '../oauth-client'
import { computeCodeChallenge, consumePendingAuthFlow, generateRandomToken, savePendingAuthFlow } from '../pkce'

describe('pkce and OAuth authorize helpers', () => {
  it('computes RFC 7636 S256 code challenges', async () => {
    // RFC 7636 Appendix B test vector
    const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'
    const challenge = await computeCodeChallenge(verifier)
    expect(challenge).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM')
    expect(generateRandomToken(16).length).toBeGreaterThan(16)
  })

  it('consumes pending auth flows once and rejects mismatched or expired state', () => {
    const flow = {
      state: 'state-123',
      nonce: 'nonce-456',
      codeVerifier: 'verifier-789',
      redirectUri: 'https://todo.yunle.fun/auth/callback',
      createdAt: 1_000_000,
    }

    savePendingAuthFlow(flow)
    expect(consumePendingAuthFlow('wrong-state', window.sessionStorage, 1_005_000)).toBeNull()
    // A mismatched callback must not clobber a valid pending flow for the current tab.
    expect(consumePendingAuthFlow('state-123', window.sessionStorage, 1_005_000)).toEqual(flow)
    expect(consumePendingAuthFlow('state-123', window.sessionStorage, 1_005_000)).toBeNull()

    savePendingAuthFlow(flow)
    expect(consumePendingAuthFlow('state-123', window.sessionStorage, 1_000_000 + 11 * 60 * 1000)).toBeNull()

    savePendingAuthFlow(flow)
    expect(consumePendingAuthFlow('state-123', window.sessionStorage, 1_010_000)).toEqual(flow)
    expect(consumePendingAuthFlow('state-123', window.sessionStorage, 1_010_000)).toBeNull()

    // Deployment-scoped PKCE flows reject mismatched runtime configurations.
    const scopedFlow = {
      ...flow,
      expectedUpgradeUid: 'uid-upgrade-1',
      expectedUpgradeSessionId: 'sess-upgrade-1',
      deploymentId: 'https://todo.home.arpa|https://todo.home.arpa|todo-web|https://todo.home.arpa',
    }
    savePendingAuthFlow(scopedFlow, window.sessionStorage, '-deadbeef')
    expect(consumePendingAuthFlow(
      'state-123',
      window.sessionStorage,
      1_005_000,
      '-deadbeef',
      'https://other.home.arpa|https://other.home.arpa|todo-web|https://other.home.arpa',
    )).toBeNull()
    savePendingAuthFlow(scopedFlow, window.sessionStorage, '-deadbeef')
    expect(consumePendingAuthFlow(
      'state-123',
      window.sessionStorage,
      1_005_000,
      '-deadbeef',
      scopedFlow.deploymentId,
    )).toEqual(scopedFlow)
  })

  it('builds authorize URLs matching todo-auth server validation', () => {
    const url = new URL(buildAuthorizeUrl({
      authOrigin: 'https://auth.yunle.fun',
      apiOrigin: 'https://todo-api.yunle.fun',
      clientId: 'todo-web',
      resource: 'https://todo-api.yunle.fun',
      scopes: 'openid offline_access todos:read todos:write',
    }, {
      redirectUri: 'https://todo.yunle.fun/auth/callback',
      state: 'state-1234567890abcdef',
      nonce: 'nonce-1234567890abcdef',
      codeChallenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    }))

    expect(url.origin).toBe('https://auth.yunle.fun')
    expect(url.pathname).toBe('/api/auth/oauth2/authorize')
    expect(url.searchParams.get('client_id')).toBe('todo-web')
    expect(url.searchParams.get('resource')).toBe('https://todo-api.yunle.fun')
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    expect(url.searchParams.get('prompt')).toBeNull()

    const switchUrl = new URL(buildAuthorizeUrl({
      authOrigin: 'https://auth.yunle.fun',
      apiOrigin: 'https://todo-api.yunle.fun',
      clientId: 'todo-web',
      resource: 'https://todo-api.yunle.fun',
      scopes: 'openid offline_access todos:read todos:write',
    }, {
      redirectUri: 'https://todo.yunle.fun/auth/callback',
      state: 'state-2234567890abcdef',
      nonce: 'nonce-2234567890abcdef',
      codeChallenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
      prompt: 'login select_account',
    }))
    expect(switchUrl.searchParams.get('prompt')).toBe('login select_account')

    const silentUrl = new URL(buildAuthorizeUrl({
      authOrigin: 'https://auth.yunle.fun',
      apiOrigin: 'https://todo-api.yunle.fun',
      clientId: 'todo-web',
      resource: 'https://todo-api.yunle.fun',
      scopes: 'openid offline_access todos:read todos:write',
    }, {
      redirectUri: 'https://todo.yunle.fun/auth/callback',
      state: 'state-3234567890abcdef',
      nonce: 'nonce-3234567890abcdef',
      codeChallenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
      prompt: 'none',
    }))
    expect(silentUrl.searchParams.get('prompt')).toBe('none')
  })
})
