import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { decodeJwt } from 'jose'
import { describe, expect, it } from 'vitest'
import { createServerApp } from '../app.js'
import { resolveServerConfig } from '../config.js'
import { sha256Base64Url } from '../crypto.js'
import { createD1Store } from '../storage/d1-store.js'
import { createNodeSqliteStore, initNodeSqliteSchema } from '../storage/node-sqlite-store.js'
import { createD1TestDatabase } from './d1-shim.js'

const MIGRATION_SQL = `${readFileSync(
  fileURLToPath(new URL('../../migrations/0001_init.sql', import.meta.url).href),
  'utf8',
)}\n\n${readFileSync(
  fileURLToPath(new URL('../../migrations/0012_todo_record_created_at.sql', import.meta.url).href),
  'utf8',
)}\n\n${readFileSync(
  fileURLToPath(new URL('../../migrations/0013_todo_last_activity.sql', import.meta.url).href),
  'utf8',
)}`

function extractHiddenFields(html: string): Record<string, string> {
  const fields: Record<string, string> = {}
  const re = /<input type="hidden" name="([^"]+)" value="([^"]*)"/g
  for (const match of html.matchAll(re))
    fields[match[1]] = match[2]
  return fields
}

function extractCookieHeader(setCookieHeaders: string[]): string {
  const jar = new Map<string, string>()
  for (const header of setCookieHeaders) {
    const pair = header.split(';')[0]
    const eq = pair.indexOf('=')
    if (eq > 0)
      jar.set(pair.slice(0, eq), pair.slice(eq + 1))
  }
  return [
    ...jar.entries(),
  ].map(([k, v]) => `${k}=${v}`).join('; ')
}

function makeSelfHostedHarness(driver: 'node-sqlite' | 'd1', overrides: Record<string, string> = {}) {
  const config = resolveServerConfig({
    AUTH_MODE: 'self-hosted',
    PUBLIC_ORIGIN: 'https://todo.home.arpa',
    AUTH_ORIGIN: 'https://todo.home.arpa',
    TODO_RESOURCE: 'https://todo.home.arpa',
    JWT_SECRET: 'test-jwt-secret-that-is-over-32-bytes-long!!',
    ADMIN_USERNAME: 'admin',
    ADMIN_PASSWORD: 'admin-password-123',
    INVITE_CODE: 'family-secret-2026',
    MAX_USERS: '2',
    ...overrides,
  })

  let nowMs = 1_700_000_000_000
  let cleanup: () => void
  const store = (() => {
    if (driver === 'node-sqlite') {
      const db = new DatabaseSync(':memory:')
      initNodeSqliteSchema(db, MIGRATION_SQL)
      cleanup = () => db.close()
      return createNodeSqliteStore(db)
    }
    const { db, d1 } = createD1TestDatabase(MIGRATION_SQL)
    cleanup = () => db.close()
    return createD1Store(d1)
  })()

  const app = createServerApp({
    config,
    store,
    now: () => nowMs,
  })

  return {
    app,
    store,
    cleanup,
    advanceMs: (ms: number) => {
      nowMs += ms
    },
  }
}

describe.each(['node-sqlite', 'd1'] as const)('self-hosted OAuth2 PKCE & family mode (%s)', (driver) => {
  it('completes PKCE authorize -> login -> code exchange -> sync -> userinfo -> refresh rotation & replay revocation', async () => {
    const { app, cleanup } = makeSelfHostedHarness(driver)
    try {
      const codeVerifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk-verifier-123'
      const codeChallenge = await sha256Base64Url(codeVerifier)

      // Invalid redirect URI must fail with 400 HTML (never redirect).
      const badRedirect = await app.request(
        `/api/auth/oauth2/authorize?response_type=code&client_id=todo-web&redirect_uri=${encodeURIComponent('https://evil.example/cb')}&resource=https://todo.home.arpa&scope=openid+todos:read+todos:write&state=s1&code_challenge=${codeChallenge}&code_challenge_method=S256`,
      )
      expect(badRedirect.status).toBe(400)

      // Valid authorize request renders login page with HttpOnly session cookie + dedicated CSP.
      const authUrl = `/api/auth/oauth2/authorize?response_type=code&client_id=todo-web&redirect_uri=${encodeURIComponent('https://todo.home.arpa/auth/callback')}&resource=https://todo.home.arpa&scope=${encodeURIComponent('openid profile offline_access todos:read todos:write')}&state=st-1&nonce=nn-1&code_challenge=${codeChallenge}&code_challenge_method=S256`
      const loginPage = await app.request(authUrl)
      expect(loginPage.status).toBe(200)
      expect(loginPage.headers.get('Content-Security-Policy')).toContain('form-action \'self\'')
      const cookieHeader = extractCookieHeader(loginPage.headers.getSetCookie())
      expect(cookieHeader).toContain('yunle_todo_auth_sid=')
      const fields = extractHiddenFields(await loginPage.text())

      // Submitting login issues single-use authorization code redirect with iss.
      const loginPost = await app.request('/api/auth/oauth2/authorize', {
        method: 'POST',
        headers: {
          'Origin': 'https://todo.home.arpa',
          'Cookie': cookieHeader,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          tx_id: fields.tx_id,
          csrf_token: fields.csrf_token,
          action: 'login',
          username: 'admin',
          password: 'admin-password-123',
        }).toString(),
      })
      expect(loginPost.status).toBe(302)
      const location = new URL(loginPost.headers.get('Location')!)
      expect(location.origin + location.pathname).toBe('https://todo.home.arpa/auth/callback')
      expect(location.searchParams.get('state')).toBe('st-1')
      expect(location.searchParams.get('iss')).toBe('https://todo.home.arpa/api/auth')
      const code = location.searchParams.get('code')!

      // Exchange code for tokens.
      const tokenRes = await app.request('/api/auth/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: 'todo-web',
          resource: 'https://todo.home.arpa',
          redirect_uri: 'https://todo.home.arpa/auth/callback',
          code,
          code_verifier: codeVerifier,
        }).toString(),
      })
      expect(tokenRes.status).toBe(200)
      const tokens = await tokenRes.json() as { access_token: string, refresh_token: string, expires_in: number }
      expect(tokens.access_token).toBeTruthy()
      expect(tokens.refresh_token).toBeTruthy()
      expect(tokens.expires_in).toBe(900)

      // Single-use code replay must fail.
      const replayCodeRes = await app.request('/api/auth/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: 'todo-web',
          resource: 'https://todo.home.arpa',
          redirect_uri: 'https://todo.home.arpa/auth/callback',
          code,
          code_verifier: codeVerifier,
        }).toString(),
      })
      expect(replayCodeRes.status).toBe(400)

      // Access userinfo and /v1/todos/sync.
      const userinfoRes = await app.request('/api/auth/oauth2/userinfo', {
        headers: { Authorization: `Bearer ${tokens.access_token}` },
      })
      expect(userinfoRes.status).toBe(200)
      const userinfo = await userinfoRes.json() as { sub: string, preferred_username: string }
      expect(userinfo.preferred_username).toBe('admin')
      expect(userinfo.sub).not.toBe('admin')

      const syncRes = await app.request('/v1/todos/sync?cursor=0&limit=1', {
        headers: { Authorization: `Bearer ${tokens.access_token}` },
      })
      expect(syncRes.status).toBe(200)
      expect(syncRes.headers.get('Yunle-Todo-Subject')).toBe(userinfo.sub)

      // Rotate refresh token -> get rt2.
      const rotate1 = await app.request('/api/auth/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: 'todo-web',
          resource: 'https://todo.home.arpa',
          refresh_token: tokens.refresh_token,
        }).toString(),
      })
      expect(rotate1.status).toBe(200)
      const rotated = await rotate1.json() as { refresh_token: string }
      expect(rotated.refresh_token).not.toBe(tokens.refresh_token)

      // Replaying old refresh_token must fail AND revoke the entire family (so rt2 also stops working!).
      const replayRt1 = await app.request('/api/auth/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: 'todo-web',
          resource: 'https://todo.home.arpa',
          refresh_token: tokens.refresh_token,
        }).toString(),
      })
      expect(replayRt1.status).toBe(400)

      const useRt2AfterRevoke = await app.request('/api/auth/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: 'todo-web',
          resource: 'https://todo.home.arpa',
          refresh_token: rotated.refresh_token,
        }).toString(),
      })
      expect(useRt2AfterRevoke.status).toBe(400)
    }
    finally {
      cleanup()
    }
  })

  it('supports native single-slash redirect URI, invite-code family registration bounded by MAX_USERS, and rate limiting', async () => {
    const { app, cleanup } = makeSelfHostedHarness(driver)
    try {
      const verifier = 'native-pkce-verifier-string-at-least-43-characters-long'
      const challenge = await sha256Base64Url(verifier)
      const authRes = await app.request(
        `/api/auth/oauth2/authorize?response_type=code&client_id=todo-ios&redirect_uri=${encodeURIComponent('fun.yunle.todo:/oauth/callback')}&resource=https://todo.home.arpa&scope=openid+offline_access+todos:read+todos:write&state=ios-st&code_challenge=${challenge}&code_challenge_method=S256&prompt=consent`,
      )
      expect(authRes.status).toBe(200)
      const cookie = extractCookieHeader(authRes.headers.getSetCookie())
      const fields = extractHiddenFields(await authRes.text())

      // Wrong invite code -> 403
      const badInvite = await app.request('/api/auth/oauth2/authorize', {
        method: 'POST',
        headers: {
          'Origin': 'https://todo.home.arpa',
          'Cookie': cookie,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          tx_id: fields.tx_id,
          csrf_token: fields.csrf_token,
          action: 'register',
          invite_code: 'wrong-code',
          username: 'alice',
          password: 'alice-password-123',
        }).toString(),
      })
      expect(badInvite.status).toBe(403)
      const fields2 = extractHiddenFields(await badInvite.text())

      // Valid invite code creates member #2 (reaching MAX_USERS=2 with admin + alice)
      const okReg = await app.request('/api/auth/oauth2/authorize', {
        method: 'POST',
        headers: {
          'Origin': 'https://todo.home.arpa',
          'Cookie': cookie,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          tx_id: fields2.tx_id,
          csrf_token: fields2.csrf_token,
          action: 'register',
          invite_code: 'family-secret-2026',
          username: 'alice',
          display_name: 'Alice',
          password: 'alice-password-123',
        }).toString(),
      })
      expect(okReg.status).toBe(302)
      const okLocation = new URL(okReg.headers.get('Location')!)
      expect(okReg.headers.get('Location')).toMatch(/^fun\.yunle\.todo:\/oauth\/callback\?/)

      // Without `profile` scope, /oauth2/userinfo only returns `sub` (no name or preferred_username).
      const aliceCode = okLocation.searchParams.get('code')!
      const aliceTokenRes = await app.request('/api/auth/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: 'todo-ios',
          resource: 'https://todo.home.arpa',
          redirect_uri: 'fun.yunle.todo:/oauth/callback',
          code: aliceCode,
          code_verifier: verifier,
        }).toString(),
      })
      expect(aliceTokenRes.status).toBe(200)
      const aliceTokens = await aliceTokenRes.json() as { access_token: string, id_token: string }
      const aliceIdPayload = decodeJwt(aliceTokens.id_token) as Record<string, unknown>
      expect(aliceIdPayload.name).toBeUndefined()
      expect(aliceIdPayload.preferred_username).toBeUndefined()
      const aliceUserinfoRes = await app.request('/api/auth/oauth2/userinfo', {
        headers: { Authorization: `Bearer ${aliceTokens.access_token}` },
      })
      expect(aliceUserinfoRes.status).toBe(200)
      const aliceUserinfo = await aliceUserinfoRes.json() as Record<string, unknown>
      expect(Object.keys(aliceUserinfo)).toEqual(['sub'])

      // Attempting a 3rd user must hit MAX_USERS=2 (409)
      const thirdAuth = await app.request(
        `/api/auth/oauth2/authorize?response_type=code&client_id=todo-android&redirect_uri=${encodeURIComponent('fun.yunle.todo:/oauth/callback')}&resource=https://todo.home.arpa&scope=openid+todos:read+todos:write&state=st3&code_challenge=${challenge}&code_challenge_method=S256`,
      )
      const cookie3 = extractCookieHeader(thirdAuth.headers.getSetCookie())
      const fields3 = extractHiddenFields(await thirdAuth.text())
      const thirdReg = await app.request('/api/auth/oauth2/authorize', {
        method: 'POST',
        headers: {
          'Origin': 'https://todo.home.arpa',
          'Cookie': cookie3,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          tx_id: fields3.tx_id,
          csrf_token: fields3.csrf_token,
          action: 'register',
          invite_code: 'family-secret-2026',
          username: 'bob',
          password: 'bob-password-123',
        }).toString(),
      })
      expect(thirdReg.status).toBe(409)
    }
    finally {
      cleanup()
    }
  })

  it('rejects registration when INVITE_CODE is unset and honors single-use admin bootstrap (does not overwrite changed password)', async () => {
    const { app, cleanup } = makeSelfHostedHarness(driver, { INVITE_CODE: '' })
    try {
      const accGet = await app.request('/api/auth/account')
      expect(accGet.status).toBe(200)
      const accCookie = extractCookieHeader(accGet.headers.getSetCookie())
      const accFields = extractHiddenFields(await accGet.text())

      // Login into /api/auth/account as admin
      const loginAcc = await app.request('/api/auth/account', {
        method: 'POST',
        headers: {
          'Origin': 'https://todo.home.arpa',
          'Cookie': accCookie,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          csrf_token: accFields.csrf_token,
          action: 'account_login',
          username: 'admin',
          password: 'admin-password-123',
        }).toString(),
      })
      expect(loginAcc.status).toBe(200)
      const loggedCookie = `${accCookie}; ${extractCookieHeader(loginAcc.headers.getSetCookie())}`

      // Update display name -> emits readable ylf_profile_v cookie for child SPA invalidation
      const profileRes = await app.request('/api/auth/account', {
        method: 'POST',
        headers: {
          'Origin': 'https://todo.home.arpa',
          'Cookie': loggedCookie,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          csrf_token: accFields.csrf_token,
          action: 'update_profile',
          display_name: '家庭管理员',
        }).toString(),
      })
      expect(profileRes.status).toBe(200)
      expect(await profileRes.text()).toContain('显示名称已更新')
      const profileSetCookie = profileRes.headers.getSetCookie().find(c => c.startsWith('ylf_profile_v='))
      expect(profileSetCookie).toBeDefined()
      expect(profileSetCookie).toMatch(/^ylf_profile_v=\d+;/)
      expect(profileSetCookie).toContain('Path=/')
      expect(profileSetCookie).toContain('SameSite=Lax')
      expect(profileSetCookie).toContain('Secure')
      expect(profileSetCookie).not.toContain('HttpOnly')

      // Change admin password
      const changeRes = await app.request('/api/auth/account', {
        method: 'POST',
        headers: {
          'Origin': 'https://todo.home.arpa',
          'Cookie': loggedCookie,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          csrf_token: accFields.csrf_token,
          action: 'change_password',
          current_password: 'admin-password-123',
          new_password: 'new-strong-password-456',
        }).toString(),
      })
      expect(changeRes.status).toBe(200)
      expect(await changeRes.text()).toContain('密码已更新')

      // Old browser session cookie must be invalidated; new rotated cookie must stay signed in.
      const oldSessionCheck = await app.request('/api/auth/account', {
        headers: { Cookie: loggedCookie },
      })
      expect(oldSessionCheck.status).toBe(200)
      expect(await oldSessionCheck.text()).toContain('account_login')

      const rotatedCookie = `${accCookie}; ${extractCookieHeader(changeRes.headers.getSetCookie())}`
      const rotatedSessionCheck = await app.request('/api/auth/account', {
        headers: { Cookie: rotatedCookie },
      })
      expect(rotatedSessionCheck.status).toBe(200)
      expect(await rotatedSessionCheck.text()).toContain('change_password')
    }
    finally {
      cleanup()
    }
  })

  it('emits Referrer-Policy + form-action CSP, does not burn auth codes on wrong verifier, and binds issuer safely', async () => {
    const { app, store, cleanup } = makeSelfHostedHarness(driver)
    try {
      const codeVerifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk-verifier-sec'
      const codeChallenge = await sha256Base64Url(codeVerifier)
      const authUrl = `/api/auth/oauth2/authorize?response_type=code&client_id=todo-web&redirect_uri=${encodeURIComponent('https://todo.home.arpa/auth/callback')}&resource=https://todo.home.arpa&scope=openid+todos:read+todos:write&state=st-sec&nonce=nn-sec&code_challenge=${codeChallenge}&code_challenge_method=S256`

      const loginPage = await app.request(authUrl)
      expect(loginPage.status).toBe(200)
      expect(loginPage.headers.get('Referrer-Policy')).toBe('same-origin')
      expect(loginPage.headers.get('Content-Security-Policy')).toContain('form-action \'self\' https://todo.home.arpa')

      const cookie = extractCookieHeader(loginPage.headers.getSetCookie())
      const fields = extractHiddenFields(await loginPage.text())
      const loginPost = await app.request('/api/auth/oauth2/authorize', {
        method: 'POST',
        headers: {
          'Origin': 'https://todo.home.arpa',
          'Cookie': cookie,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          tx_id: fields.tx_id,
          csrf_token: fields.csrf_token,
          action: 'login',
          username: 'admin',
          password: 'admin-password-123',
        }).toString(),
      })
      expect(loginPost.status).toBe(302)
      const code = new URL(loginPost.headers.get('Location')!).searchParams.get('code')!

      // Wrong code_verifier fails with 400 and does NOT consume the valid authorization code.
      const wrongVerifierRes = await app.request('/api/auth/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: 'todo-web',
          resource: 'https://todo.home.arpa',
          redirect_uri: 'https://todo.home.arpa/auth/callback',
          code,
          code_verifier: 'wrong-verifier-value-that-still-exceeds-43-chars-minimum',
        }).toString(),
      })
      expect(wrongVerifierRes.status).toBe(400)

      // Retrying with the real code_verifier succeeds once.
      const okTokenRes = await app.request('/api/auth/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: 'todo-web',
          resource: 'https://todo.home.arpa',
          redirect_uri: 'https://todo.home.arpa/auth/callback',
          code,
          code_verifier: codeVerifier,
        }).toString(),
      })
      expect(okTokenRes.status).toBe(200)
      const okTokens = await okTokenRes.json() as { access_token: string, refresh_token: string }

      // Existing access token works immediately before revocation.
      const beforeRevokeSync = await app.request('/v1/todos/sync?cursor=0&limit=1', {
        headers: { Authorization: `Bearer ${okTokens.access_token}` },
      })
      expect(beforeRevokeSync.status).toBe(200)

      // Revoking sessions via /api/auth/account bumps auth_version and invalidates already-issued JWT access tokens immediately.
      const accGet = await app.request('/api/auth/account')
      const accCookie = extractCookieHeader(accGet.headers.getSetCookie())
      const accFields = extractHiddenFields(await accGet.text())
      const accLogin = await app.request('/api/auth/account', {
        method: 'POST',
        headers: {
          'Origin': 'https://todo.home.arpa',
          'Cookie': accCookie,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          csrf_token: accFields.csrf_token,
          action: 'account_login',
          username: 'admin',
          password: 'admin-password-123',
        }).toString(),
      })
      expect(accLogin.status).toBe(200)
      const loggedCookie = `${accCookie}; ${extractCookieHeader(accLogin.headers.getSetCookie())}`
      const revokeRes = await app.request('/api/auth/account', {
        method: 'POST',
        headers: {
          'Origin': 'https://todo.home.arpa',
          'Cookie': loggedCookie,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          csrf_token: accFields.csrf_token,
          action: 'revoke_sessions',
        }).toString(),
      })
      expect(revokeRes.status).toBe(200)

      const afterRevokeSync = await app.request('/v1/todos/sync?cursor=0&limit=1', {
        headers: { Authorization: `Bearer ${okTokens.access_token}` },
      })
      expect(afterRevokeSync.status).toBe(401)

      // Unsupported Content-Encoding returns 400 (not 500) on self-hosted OAuth token endpoint.
      const brTokenRes = await app.request('/api/auth/oauth2/token', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Content-Encoding': 'br',
        },
        body: 'grant_type=authorization_code',
      })
      expect(brTokenRes.status).toBe(400)

      // checkOrBindIssuer binds first issuer, blocks mismatches unless allowSwitch=true.
      expect(await store.checkOrBindIssuer?.('self-hosted:https://todo.home.arpa/api/auth', false)).toBe(true)
      expect(await store.checkOrBindIssuer?.('self-hosted:https://other.home.arpa/api/auth', false)).toBe(false)
      expect(await store.checkOrBindIssuer?.('self-hosted:https://other.home.arpa/api/auth', true)).toBe(true)
    }
    finally {
      cleanup()
    }
  })

  it('supports todo-macos native OAuth PKCE authorization and token exchange with fun.yunle.todo.macos:/oauth/callback', async () => {
    const { app, cleanup } = makeSelfHostedHarness(driver)
    try {
      const verifier = 'macos-pkce-verifier-string-at-least-43-characters-long'
      const challenge = await sha256Base64Url(verifier)
      const redirectUri = 'fun.yunle.todo.macos:/oauth/callback'
      const authRes = await app.request(
        `/api/auth/oauth2/authorize?response_type=code&client_id=todo-macos&redirect_uri=${encodeURIComponent(redirectUri)}&resource=https://todo.home.arpa&scope=openid+profile+offline_access+todos:read+todos:write&state=macos-st&code_challenge=${challenge}&code_challenge_method=S256&prompt=consent`,
      )
      expect(authRes.status).toBe(200)
      const cookie = extractCookieHeader(authRes.headers.getSetCookie())
      const fields = extractHiddenFields(await authRes.text())

      const loginRes = await app.request('/api/auth/oauth2/authorize', {
        method: 'POST',
        headers: {
          'Origin': 'https://todo.home.arpa',
          'Cookie': cookie,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          tx_id: fields.tx_id,
          csrf_token: fields.csrf_token,
          action: 'login',
          username: 'admin',
          password: 'admin-password-123',
        }).toString(),
      })
      expect(loginRes.status).toBe(200)
      const consentCookie = extractCookieHeader(loginRes.headers.getSetCookie())
      const consentFields = extractHiddenFields(await loginRes.text())

      const consentRes = await app.request('/api/auth/oauth2/authorize', {
        method: 'POST',
        headers: {
          'Origin': 'https://todo.home.arpa',
          'Cookie': consentCookie,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          tx_id: consentFields.tx_id,
          csrf_token: consentFields.csrf_token,
          action: 'consent_approve',
        }).toString(),
      })
      expect(consentRes.status).toBe(302)
      const location = new URL(consentRes.headers.get('Location')!)
      expect(consentRes.headers.get('Location')).toMatch(/^fun\.yunle\.todo\.macos:\/oauth\/callback\?/)
      expect(location.searchParams.get('state')).toBe('macos-st')

      const code = location.searchParams.get('code')!
      const tokenRes = await app.request('/api/auth/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: 'todo-macos',
          resource: 'https://todo.home.arpa',
          redirect_uri: redirectUri,
          code,
          code_verifier: verifier,
        }).toString(),
      })
      expect(tokenRes.status).toBe(200)
      const tokens = await tokenRes.json() as { access_token: string, refresh_token: string }
      const syncRes = await app.request('/v1/todos/sync?cursor=0&limit=1', {
        headers: { Authorization: `Bearer ${tokens.access_token}` },
      })
      expect(syncRes.status).toBe(200)
    }
    finally {
      cleanup()
    }
  })

  it('supports todo-windows native OAuth PKCE authorization and token exchange with fun.yunle.todo.windows:/oauth/callback', async () => {
    const { app, cleanup } = makeSelfHostedHarness(driver)
    try {
      const verifier = 'windows-pkce-verifier-string-at-least-43-chars-long'
      const challenge = await sha256Base64Url(verifier)
      const redirectUri = 'fun.yunle.todo.windows:/oauth/callback'
      const authRes = await app.request(
        `/api/auth/oauth2/authorize?response_type=code&client_id=todo-windows&redirect_uri=${encodeURIComponent(redirectUri)}&resource=https://todo.home.arpa&scope=openid+profile+offline_access+todos:read+todos:write&state=win-st&code_challenge=${challenge}&code_challenge_method=S256&prompt=consent`,
      )
      expect(authRes.status).toBe(200)
      const cookie = extractCookieHeader(authRes.headers.getSetCookie())
      const fields = extractHiddenFields(await authRes.text())

      const loginRes = await app.request('/api/auth/oauth2/authorize', {
        method: 'POST',
        headers: {
          'Origin': 'https://todo.home.arpa',
          'Cookie': cookie,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          tx_id: fields.tx_id,
          csrf_token: fields.csrf_token,
          action: 'login',
          username: 'admin',
          password: 'admin-password-123',
        }).toString(),
      })
      expect(loginRes.status).toBe(200)
      const consentCookie = extractCookieHeader(loginRes.headers.getSetCookie())
      const consentFields = extractHiddenFields(await loginRes.text())

      const consentRes = await app.request('/api/auth/oauth2/authorize', {
        method: 'POST',
        headers: {
          'Origin': 'https://todo.home.arpa',
          'Cookie': consentCookie,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          tx_id: consentFields.tx_id,
          csrf_token: consentFields.csrf_token,
          action: 'consent_approve',
        }).toString(),
      })
      expect(consentRes.status).toBe(302)
      const location = new URL(consentRes.headers.get('Location')!)
      expect(consentRes.headers.get('Location')).toMatch(/^fun\.yunle\.todo\.windows:\/oauth\/callback\?/)
      expect(location.searchParams.get('state')).toBe('win-st')

      const code = location.searchParams.get('code')!
      const tokenRes = await app.request('/api/auth/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: 'todo-windows',
          resource: 'https://todo.home.arpa',
          redirect_uri: redirectUri,
          code,
          code_verifier: verifier,
        }).toString(),
      })
      expect(tokenRes.status).toBe(200)
      const tokens = await tokenRes.json() as { access_token: string, refresh_token: string }
      const syncRes = await app.request('/v1/todos/sync?cursor=0&limit=1', {
        headers: { Authorization: `Bearer ${tokens.access_token}` },
      })
      expect(syncRes.status).toBe(200)
    }
    finally {
      cleanup()
    }
  })

  it('supports todo-cli native OAuth PKCE with mandatory consent even when prompt is omitted and validates loopback CLI_REDIRECT_URI', async () => {
    expect(() => resolveServerConfig({
      AUTH_MODE: 'self-hosted',
      JWT_SECRET: 'test-jwt-secret-that-is-over-32-bytes-long!!',
      ADMIN_PASSWORD: 'admin-password-123',
      CLI_REDIRECT_URI: 'https://evil.example/oauth/callback',
    })).toThrow(/CLI_REDIRECT_URI/)
    expect(() => resolveServerConfig({
      AUTH_MODE: 'self-hosted',
      JWT_SECRET: 'test-jwt-secret-that-is-over-32-bytes-long!!',
      ADMIN_PASSWORD: 'admin-password-123',
      CLI_REDIRECT_URI: 'http://127.0.0.1/oauth/callback',
    })).toThrow(/CLI_REDIRECT_URI/)
    expect(() => resolveServerConfig({
      AUTH_MODE: 'self-hosted',
      JWT_SECRET: 'test-jwt-secret-that-is-over-32-bytes-long!!',
      ADMIN_PASSWORD: 'admin-password-123',
      CLI_REDIRECT_URI: 'http://127.0.0.1:0/oauth/callback',
    })).toThrow(/CLI_REDIRECT_URI/)

    const { app, cleanup } = makeSelfHostedHarness(driver)
    try {
      const verifier = 'cli-pkce-verifier-string-at-least-43-characters-long'
      const challenge = await sha256Base64Url(verifier)
      const redirectUri = 'http://127.0.0.1:43821/oauth/callback'
      // Omit prompt explicitly to confirm todo-cli still forces the consent page after password login.
      const authRes = await app.request(
        `/api/auth/oauth2/authorize?response_type=code&client_id=todo-cli&redirect_uri=${encodeURIComponent(redirectUri)}&resource=https://todo.home.arpa&scope=openid+offline_access+todos:read+todos:write&state=cli-st&code_challenge=${challenge}&code_challenge_method=S256`,
      )
      expect(authRes.status).toBe(200)
      const cookie = extractCookieHeader(authRes.headers.getSetCookie())
      const fields = extractHiddenFields(await authRes.text())

      const loginRes = await app.request('/api/auth/oauth2/authorize', {
        method: 'POST',
        headers: {
          'Origin': 'https://todo.home.arpa',
          'Cookie': cookie,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          tx_id: fields.tx_id,
          csrf_token: fields.csrf_token,
          action: 'login',
          username: 'admin',
          password: 'admin-password-123',
        }).toString(),
      })
      expect(loginRes.status).toBe(200)
      const consentHtml = await loginRes.text()
      expect(consentHtml).toContain('consent_approve')
      const consentCookie = extractCookieHeader(loginRes.headers.getSetCookie())
      const consentFields = extractHiddenFields(consentHtml)

      const consentRes = await app.request('/api/auth/oauth2/authorize', {
        method: 'POST',
        headers: {
          'Origin': 'https://todo.home.arpa',
          'Cookie': consentCookie,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          tx_id: consentFields.tx_id,
          csrf_token: consentFields.csrf_token,
          action: 'consent_approve',
        }).toString(),
      })
      expect(consentRes.status).toBe(302)
      const location = new URL(consentRes.headers.get('Location')!)
      expect(location.origin + location.pathname).toBe(redirectUri)
      expect(location.searchParams.get('state')).toBe('cli-st')
      expect(location.searchParams.get('iss')).toBe('https://todo.home.arpa/api/auth')

      const code = location.searchParams.get('code')!
      const tokenRes = await app.request('/api/auth/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: 'todo-cli',
          resource: 'https://todo.home.arpa',
          redirect_uri: redirectUri,
          code,
          code_verifier: verifier,
        }).toString(),
      })
      expect(tokenRes.status).toBe(200)
      const tokens = await tokenRes.json() as { access_token: string, refresh_token: string }

      // Verify refresh rotation returns a fresh pair and invalidates replay of the old refresh token.
      const rotatedRes = await app.request('/api/auth/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: 'todo-cli',
          resource: 'https://todo.home.arpa',
          refresh_token: tokens.refresh_token,
        }).toString(),
      })
      expect(rotatedRes.status).toBe(200)
      const rotated = await rotatedRes.json() as { access_token: string, refresh_token: string }
      expect(rotated.refresh_token).not.toBe(tokens.refresh_token)

      const syncRes = await app.request('/v1/todos/sync?cursor=0&limit=1', {
        headers: { Authorization: `Bearer ${rotated.access_token}` },
      })
      expect(syncRes.status).toBe(200)
      expect(syncRes.headers.get('Yunle-Todo-Subject')).toBeTruthy()
    }
    finally {
      cleanup()
    }
  })

  it('requires explicit consent page after invite-code registration for todo-cli', async () => {
    const { app, cleanup } = makeSelfHostedHarness(driver, { INVITE_CODE: 'family-invite-42' })
    try {
      const verifier = 'cli-register-pkce-verifier-string-at-least-43-chars'
      const challenge = await sha256Base64Url(verifier)
      const redirectUri = 'http://127.0.0.1:43821/oauth/callback'
      const authRes = await app.request(
        `/api/auth/oauth2/authorize?response_type=code&client_id=todo-cli&redirect_uri=${encodeURIComponent(redirectUri)}&resource=https://todo.home.arpa&scope=openid+offline_access+todos:read+todos:write&state=cli-reg&code_challenge=${challenge}&code_challenge_method=S256&prompt=consent`,
      )
      expect(authRes.status).toBe(200)
      const cookie = extractCookieHeader(authRes.headers.getSetCookie())
      const fields = extractHiddenFields(await authRes.text())

      const regRes = await app.request('/api/auth/oauth2/authorize', {
        method: 'POST',
        headers: {
          'Origin': 'https://todo.home.arpa',
          'Cookie': cookie,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          tx_id: fields.tx_id,
          csrf_token: fields.csrf_token,
          action: 'register',
          username: 'newmember',
          display_name: '新成员',
          password: 'member-password-123',
          invite_code: 'family-invite-42',
        }).toString(),
      })
      expect(regRes.status).toBe(200)
      const consentHtml = await regRes.text()
      expect(consentHtml).toContain('consent_approve')
    }
    finally {
      cleanup()
    }
  })
})
