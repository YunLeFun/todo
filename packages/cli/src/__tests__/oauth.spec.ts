import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildAuthorizeUrl,
  clearSession,
  ensureValidSession,
  loginWithPkce,
  resolveAuthConfig,
  validateOAuthCallback,
} from '../oauth.js'
import { buildProfileKey, FileCredentialStore } from '../storage.js'

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ylf-todo-oauth-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0)
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('oauth', () => {
  it('always requests explicit consent by default and login consent select_account when forced', () => {
    const config = resolveAuthConfig()
    const normal = new URL(buildAuthorizeUrl({ config, state: 'st', codeChallenge: 'cc' }))
    expect(normal.searchParams.get('prompt')).toBe('consent')
    expect(normal.searchParams.get('scope')).toBe('openid offline_access todos:read todos:write')
    expect(normal.searchParams.get('scope')).not.toContain('profile')
    const forced = new URL(buildAuthorizeUrl({
      config,
      state: 'st',
      codeChallenge: 'cc',
      force: true,
    }))
    expect(forced.searchParams.get('prompt')).toBe('login consent select_account')
  })

  it('strictly validates state, iss (RFC 9207), duplicate params, and mutual exclusivity', () => {
    const base = {
      redirectUri: 'http://127.0.0.1:43821/oauth/callback',
      expectedState: 'abc123',
      expectedIssuer: 'https://auth.yunle.fun/api/auth',
    }
    expect(validateOAuthCallback({
      ...base,
      requestUrl: '/oauth/callback?code=c1&state=abc123&iss=https%3A%2F%2Fauth.yunle.fun%2Fapi%2Fauth',
    })).toEqual({ code: 'c1' })
    // Missing iss
    expect(() => validateOAuthCallback({ ...base, requestUrl: '/oauth/callback?code=c1&state=abc123' })).toThrow(/iss/)
    // Wrong iss
    expect(() => validateOAuthCallback({ ...base, requestUrl: '/oauth/callback?code=c1&state=abc123&iss=https%3A%2F%2Fevil.test%2Fapi%2Fauth' })).toThrow(/iss/)
    // Wrong state
    expect(() => validateOAuthCallback({ ...base, requestUrl: '/oauth/callback?code=c1&state=wrong&iss=https%3A%2F%2Fauth.yunle.fun%2Fapi%2Fauth' })).toThrow(/state/)
    // Duplicate param
    expect(() => validateOAuthCallback({ ...base, requestUrl: '/oauth/callback?code=c1&code=c2&state=abc123&iss=https%3A%2F%2Fauth.yunle.fun%2Fapi%2Fauth' })).toThrow(/重复/)
    // Both code and error
    expect(() => validateOAuthCallback({ ...base, requestUrl: '/oauth/callback?code=c1&error=access_denied&state=abc123&iss=https%3A%2F%2Fauth.yunle.fun%2Fapi%2Fauth' })).toThrow(/同时/)
  })

  it('completes full loopback PKCE login and preserves admission 403 codes', async () => {
    const dir = makeTempDir()
    const store = new FileCredentialStore({
      filePath: join(dir, 'creds.json'),
      lockPath: join(dir, 'creds.lock'),
    })
    // Pick a free ephemeral port for test listener.
    const probe = createServer()
    await new Promise<void>(r => probe.listen(0, '127.0.0.1', r))
    const addr = probe.address() as { port: number }
    const redirectUri = `http://127.0.0.1:${addr.port}/oauth/callback`
    await new Promise<void>(r => probe.close(() => r()))

    const config = resolveAuthConfig({
      authOrigin: 'http://127.0.0.1:19999',
      apiOrigin: 'http://127.0.0.1:19998',
      clientId: 'todo-cli',
      redirectUri,
    })

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input)
      if (url.endsWith('/api/auth/oauth2/token')) {
        return new Response(JSON.stringify({
          access_token: 'at-1',
          refresh_token: 'rt-1',
          expires_in: 300,
          scope: 'openid offline_access todos:read todos:write',
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (url.includes('/v1/todos/sync')) {
        return new Response(JSON.stringify({ records: [], cursor: '0', hasMore: false }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Yunle-Todo-Subject': 'uid-verified-1' },
        })
      }
      return new Response('not found', { status: 404 })
    }

    const session = await loginWithPkce({
      config,
      store,
      open: false,
      fetchImpl: mockFetch,
      onAuthorizeUrl: (rawUrl) => {
        const parsed = new URL(rawUrl)
        const state = parsed.searchParams.get('state')!
        const callback = `${redirectUri}?code=test-code&state=${encodeURIComponent(state)}&iss=${encodeURIComponent('http://127.0.0.1:19999/api/auth')}`
        void fetch(callback)
      },
    })

    expect(session.uid).toBe('uid-verified-1')
    expect(session.accessToken).toBe('at-1')
    const key = buildProfileKey(config.authOrigin, config.apiOrigin, config.clientId)
    expect((await store.get(key))?.refreshToken).toBe('rt-1')
  })

  it('serializes concurrent refresh rotations and keeps credentials on 503 or logout mid-flight', async () => {
    const dir = makeTempDir()
    const store = new FileCredentialStore({
      filePath: join(dir, 'creds.json'),
      lockPath: join(dir, 'creds.lock'),
    })
    const config = resolveAuthConfig({
      authOrigin: 'http://127.0.0.1:19999',
      apiOrigin: 'http://127.0.0.1:19998',
      clientId: 'todo-cli',
    })
    const key = buildProfileKey(config.authOrigin, config.apiOrigin, config.clientId)
    const lockPath = join(dir, 'refresh.lock')
    const now = 1_000_000
    await store.set(key, {
      sessionId: 'sess-1',
      uid: 'uid-1',
      accessToken: 'expired-at',
      refreshToken: 'rt-old',
      expiresAt: now - 1_000,
      scope: 'openid offline_access todos:read todos:write',
      issuer: 'http://127.0.0.1:19999/api/auth',
      authOrigin: config.authOrigin,
      apiOrigin: config.apiOrigin,
      clientId: config.clientId,
    })

    // 503 keeps existing session untouched.
    await expect(ensureValidSession({
      config,
      store,
      lockPath,
      now: () => now,
      fetchImpl: async () => new Response(JSON.stringify({ error: 'temporarily_unavailable' }), { status: 503 }),
    })).rejects.toMatchObject({ status: 503 })
    expect((await store.get(key))?.refreshToken).toBe('rt-old')

    // Two concurrent refresh callers only call token endpoint once!
    let tokenCalls = 0
    const [s1, s2] = await Promise.all([
      ensureValidSession({
        config,
        store,
        lockPath,
        now: () => now,
        staleAccessToken: 'expired-at',
        fetchImpl: async () => {
          tokenCalls += 1
          await new Promise(r => setTimeout(r, 40))
          return new Response(JSON.stringify({ access_token: 'at-new', refresh_token: 'rt-new', expires_in: 300 }), { status: 200 })
        },
      }),
      ensureValidSession({
        config,
        store,
        lockPath,
        now: () => now,
        staleAccessToken: 'expired-at',
        fetchImpl: async () => {
          tokenCalls += 1
          return new Response(JSON.stringify({ access_token: 'at-new-2', refresh_token: 'rt-new-2', expires_in: 300 }), { status: 200 })
        },
      }),
    ])
    expect(tokenCalls).toBe(1)
    expect(s1.accessToken).toBe('at-new')
    expect(s2.accessToken).toBe('at-new')

    // If user logs out while refresh is in flight, old refresh result must NOT be persisted.
    await expect(ensureValidSession({
      config,
      store,
      lockPath,
      now: () => now,
      forceRefresh: true,
      fetchImpl: async () => {
        await store.delete(key)
        return new Response(JSON.stringify({ access_token: 'zombie-at', refresh_token: 'zombie-rt', expires_in: 300 }), { status: 200 })
      },
    })).rejects.toMatchObject({ code: 'session_changed' })
    expect(await store.get(key)).toBeNull()
  })

  it('preserves admission error codes on token endpoint 403', async () => {
    const dir = makeTempDir()
    const store = new FileCredentialStore({
      filePath: join(dir, 'creds.json'),
      lockPath: join(dir, 'creds.lock'),
    })
    const config = resolveAuthConfig()
    const key = buildProfileKey(config.authOrigin, config.apiOrigin, config.clientId)
    await store.set(key, {
      sessionId: 'sess-1',
      uid: 'uid-1',
      accessToken: 'at',
      refreshToken: 'rt',
      expiresAt: 1,
      scope: 'openid offline_access todos:read todos:write',
      issuer: 'https://auth.yunle.fun/api/auth',
      authOrigin: config.authOrigin,
      apiOrigin: config.apiOrigin,
      clientId: config.clientId,
    })
    await expect(ensureValidSession({
      config,
      store,
      lockPath: join(dir, 'r.lock'),
      now: () => 500_000,
      fetchImpl: async () => new Response(JSON.stringify({ error: 'PHONE_VERIFICATION_REQUIRED' }), { status: 403 }),
    })).rejects.toMatchObject({ status: 403, code: 'PHONE_VERIFICATION_REQUIRED' })

    // Terminal rejection marks session as requiresReauth so subsequent calls do not replay rejected token.
    const stored = await store.get(key)
    expect(stored?.requiresReauth).toBe(true)
    expect(stored?.refreshToken).toBe('')
    await expect(ensureValidSession({
      config,
      store,
      lockPath: join(dir, 'r.lock'),
      now: () => 500_000,
      fetchImpl: async () => {
        throw new Error('must not call token endpoint after requiresReauth')
      },
    })).rejects.toMatchObject({ status: 401, code: 'reauth_required' })
  })

  it.each(['success', 'failure'])('keeps waiting after stale callbacks and shows the active %s page', async (outcome) => {
    const dir = makeTempDir()
    const store = new FileCredentialStore({
      filePath: join(dir, 'creds.json'),
      lockPath: join(dir, 'creds.lock'),
    })
    const probe = createServer()
    await new Promise<void>(r => probe.listen(0, '127.0.0.1', r))
    const addr = probe.address() as { port: number }
    const redirectUri = `http://127.0.0.1:${addr.port}/oauth/callback`
    await new Promise<void>(r => probe.close(() => r()))

    const config = resolveAuthConfig({
      authOrigin: 'http://127.0.0.1:19999',
      apiOrigin: 'http://127.0.0.1:19998',
      clientId: 'todo-cli',
      redirectUri,
    })

    let onAuthorizeUrl!: (url: string) => void
    const authorizeUrl = new Promise<string>((resolve) => {
      onAuthorizeUrl = resolve
    })
    const login = loginWithPkce({
      config,
      store,
      open: false,
      onAuthorizeUrl,
      lockPath: join(dir, 'refresh.lock'),
      fetchImpl: async (input) => {
        const url = String(input)
        if (url.endsWith('/api/auth/oauth2/token')) {
          return new Response(JSON.stringify({
            access_token: 'at-ok',
            refresh_token: 'rt-ok',
            expires_in: 300,
          }), { status: 200 })
        }
        return new Response(JSON.stringify({ records: [], cursor: '0', hasMore: false }), {
          status: 200,
          headers: { 'Yunle-Todo-Subject': 'uid-ok' },
        })
      },
    })
    const state = new URL(await authorizeUrl).searchParams.get('state')!
    const iss = encodeURIComponent(`${config.authOrigin}/api/auth`)
    const stale = await fetch(`${redirectUri}?code=old&state=stale-state&iss=${iss}`)
    expect(stale.status).toBe(400)
    expect(stale.headers.get('content-security-policy')).toContain('default-src \'none\'')
    const stalePage = await stale.text()
    expect(stalePage).toContain('最新的授权链接')
    expect(stalePage).not.toContain('ylf-todo login')
    // Malformed request without matching state must also be ignored.
    const malformed = await fetch(`${redirectUri}?foo=bar`)
    expect(malformed.status).toBe(400)

    const success = outcome === 'success'
    const params = success ? 'code=mock-auth-code' : 'error=access_denied&error_description=provider-detail'
    const [response] = await Promise.all([
      fetch(`${redirectUri}?${params}&state=${encodeURIComponent(state)}&iss=${iss}`),
      success
        ? expect(login).resolves.toMatchObject({ uid: 'uid-ok' })
        : expect(login).rejects.toMatchObject({ code: 'access_denied', message: 'provider-detail' }),
    ])
    expect(response.status).toBe(success ? 200 : 400)
    expect(response.headers.get('content-security-policy')).toContain('default-src \'none\'')
    expect(response.headers.get('cache-control')).toBe('no-store')
    const html = await response.text()
    expect(html).toContain(success ? '云待办 CLI 授权成功' : '云待办 CLI 授权失败')
    expect(html).toContain(success ? '返回终端查看登录结果' : 'ylf-todo login')
    expect(html).not.toContain(state)
    expect(html).not.toMatch(/mock-auth-code|provider-detail|<script\b/i)
  })

  it('aborts pending login write when logout happens concurrently', async () => {
    const dir = makeTempDir()
    const store = new FileCredentialStore({
      filePath: join(dir, 'creds.json'),
      lockPath: join(dir, 'creds.lock'),
    })
    const probe = createServer()
    await new Promise<void>(r => probe.listen(0, '127.0.0.1', r))
    const addr = probe.address() as { port: number }
    const redirectUri = `http://127.0.0.1:${addr.port}/oauth/callback`
    await new Promise<void>(r => probe.close(() => r()))

    const config = resolveAuthConfig({
      authOrigin: 'http://127.0.0.1:19999',
      apiOrigin: 'http://127.0.0.1:19998',
      clientId: 'todo-cli',
      redirectUri,
    })
    const lockPath = join(dir, 'refresh.lock')
    const key = buildProfileKey(config.authOrigin, config.apiOrigin, config.clientId)

    await expect(loginWithPkce({
      config,
      store,
      env: { YLF_TODO_CONFIG_DIR: dir },
      lockPath,
      open: false,
      fetchImpl: async (input) => {
        const url = String(input)
        if (url.endsWith('/api/auth/oauth2/token')) {
          await clearSession({
            config,
            store,
            env: { YLF_TODO_CONFIG_DIR: dir },
            lockPath,
          })
          return new Response(JSON.stringify({
            access_token: 'at-stale',
            refresh_token: 'rt-stale',
            expires_in: 300,
          }), { status: 200 })
        }
        return new Response(JSON.stringify({ records: [], cursor: '0', hasMore: false }), {
          status: 200,
          headers: { 'Yunle-Todo-Subject': 'uid-stale' },
        })
      },
      onAuthorizeUrl: (rawUrl) => {
        const state = new URL(rawUrl).searchParams.get('state')!
        void fetch(`${redirectUri}?code=ok&state=${encodeURIComponent(state)}&iss=${encodeURIComponent('http://127.0.0.1:19999/api/auth')}`)
      },
    })).rejects.toMatchObject({ status: 409, code: 'session_changed' })
    expect(await store.get(key)).toBeNull()
  })

  it('retries transient transport failures within budget and never retries HTTP errors', async () => {
    const dir = makeTempDir()
    const store = new FileCredentialStore({
      filePath: join(dir, 'creds.json'),
      lockPath: join(dir, 'creds.lock'),
    })
    const config = resolveAuthConfig({
      authOrigin: 'http://127.0.0.1:19999',
      apiOrigin: 'http://127.0.0.1:19998',
      clientId: 'todo-cli',
    })
    const key = buildProfileKey(config.authOrigin, config.apiOrigin, config.clientId)
    const lockPath = join(dir, 'refresh.lock')
    const baseSession = {
      uid: 'uid-cli-1',
      sessionId: 'sess-cli-1',
      issuer: `${config.authOrigin}/api/auth`,
      authOrigin: config.authOrigin,
      apiOrigin: config.apiOrigin,
      clientId: config.clientId,
      accessToken: 'at-old',
      refreshToken: 'rt-1',
      expiresAt: 0,
      scope: 'openid offline_access todos:read todos:write',
    }

    // 1. Network rejection recovers on attempt 2 with identical refresh_token.
    await store.set(key, baseSession)
    const bodies: string[] = []
    let attempt = 0
    const sleeps: number[] = []
    const recovered = await ensureValidSession({
      config,
      store,
      lockPath,
      now: () => 1_000,
      retryDelaysMs: [400, 1200],
      retryBudgetMs: 22_000,
      sleep: async (ms) => {
        sleeps.push(ms)
      },
      fetchImpl: async (_input, init) => {
        bodies.push(String(init?.body))
        attempt += 1
        if (attempt === 1)
          throw new TypeError('fetch failed')
        return new Response(JSON.stringify({
          access_token: 'at-2',
          refresh_token: 'rt-2',
          expires_in: 300,
        }), { status: 200 })
      },
    })
    expect(recovered.refreshToken).toBe('rt-2')
    expect(attempt).toBe(2)
    expect(bodies[0]).toBe(bodies[1])
    expect(new URLSearchParams(bodies[0]).get('refresh_token')).toBe('rt-1')
    expect(sleeps).toEqual([400])
    expect((await store.get(key))?.refreshToken).toBe('rt-2')

    // 2. Persistent network failure preserves credentials and returns 503 auth_unavailable.
    await store.set(key, baseSession)
    let persistAttempts = 0
    await expect(ensureValidSession({
      config,
      store,
      lockPath,
      now: () => 1_000,
      retryDelaysMs: [400, 1200],
      retryBudgetMs: 22_000,
      sleep: async () => {},
      fetchImpl: async () => {
        persistAttempts += 1
        throw new TypeError('fetch failed')
      },
    })).rejects.toMatchObject({ status: 503, code: 'auth_unavailable' })
    expect(persistAttempts).toBe(3)
    expect((await store.get(key))?.refreshToken).toBe('rt-1')
    expect((await store.get(key))?.requiresReauth).toBeFalsy()

    // 3. HTTP 503 does NOT retry.
    let attempts503 = 0
    await expect(ensureValidSession({
      config,
      store,
      lockPath,
      now: () => 1_000,
      sleep: async () => {},
      fetchImpl: async () => {
        attempts503 += 1
        return new Response(JSON.stringify({ error: 'temporarily_unavailable' }), { status: 503 })
      },
    })).rejects.toMatchObject({ status: 503 })
    expect(attempts503).toBe(1)

    // 4. Elapsed time exceeding retryBudgetMs stops retrying.
    let elapsed = 0
    let budgetAttempts = 0
    await expect(ensureValidSession({
      config,
      store,
      lockPath,
      now: () => elapsed,
      retryDelaysMs: [400, 1200],
      retryBudgetMs: 22_000,
      sleep: async () => {},
      fetchImpl: async () => {
        budgetAttempts += 1
        elapsed += 20_000
        throw new TypeError('fetch failed')
      },
    })).rejects.toMatchObject({ status: 503, code: 'auth_unavailable' })
    expect(budgetAttempts).toBe(2)

    // 5. HTTP 400 invalid_grant does NOT retry and marks reauth required.
    let attempts400 = 0
    await expect(ensureValidSession({
      config,
      store,
      lockPath,
      now: () => 1_000,
      sleep: async () => {},
      fetchImpl: async () => {
        attempts400 += 1
        return new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'expired' }), { status: 400 })
      },
    })).rejects.toMatchObject({ status: 400, code: 'invalid_grant' })
    expect(attempts400).toBe(1)
    expect((await store.get(key))?.requiresReauth).toBe(true)
  })
})
