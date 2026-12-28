import { createServer } from 'node:net'
import { describe, expect, it } from 'vitest'
import { sha256Base64Url } from '../crypto.js'
import { startNodeServer } from '../entry-node.js'

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr
        ? addr.port
        : 0
      srv.close((err) => {
        if (err)
          reject(err)
        else
          resolve(port)
      })
    })
  })
}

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

describe('startNodeServer graceful shutdown', () => {
  it('closes active /v1/todos/events SSE streams and resolves promptly', async () => {
    const port = await getFreePort()
    const expectedOrigin = `http://127.0.0.1:${port}`
    const handle = await startNodeServer({
      PORT: String(port),
      HOST: '127.0.0.1',
      SQLITE_PATH: ':memory:',
      AUTH_MODE: 'self-hosted',
      PUBLIC_ORIGIN: expectedOrigin,
      AUTH_ORIGIN: expectedOrigin,
      TODO_RESOURCE: expectedOrigin,
      ALLOWED_WEB_ORIGINS: expectedOrigin,
      JWT_SECRET: 'test-jwt-secret-that-is-over-32-bytes-long!!',
      ADMIN_USERNAME: 'admin',
      ADMIN_PASSWORD: 'admin-password-123',
    })

    const origin = handle.url
    const redirectUri = `${origin}/auth/callback`
    const codeVerifier = 'shutdown-test-code-verifier-1234567890-abcdef'
    const codeChallenge = await sha256Base64Url(codeVerifier)

    let closed = false
    try {
      const loginPage = await fetch(
        `${origin}/api/auth/oauth2/authorize?response_type=code&client_id=todo-web&redirect_uri=${encodeURIComponent(redirectUri)}&resource=${encodeURIComponent(origin)}&scope=${encodeURIComponent('openid todos:read todos:write')}&state=st-sd&code_challenge=${codeChallenge}&code_challenge_method=S256`,
      )
      expect(loginPage.status).toBe(200)
      const cookieHeader = extractCookieHeader(loginPage.headers.getSetCookie())
      const fields = extractHiddenFields(await loginPage.text())

      const loginPost = await fetch(`${origin}/api/auth/oauth2/authorize`, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'Origin': origin,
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
      const code = new URL(loginPost.headers.get('Location')!).searchParams.get('code')!

      const tokenRes = await fetch(`${origin}/api/auth/oauth2/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: 'todo-web',
          resource: origin,
          redirect_uri: redirectUri,
          code,
          code_verifier: codeVerifier,
        }).toString(),
      })
      expect(tokenRes.status).toBe(200)
      const tokens = await tokenRes.json() as { access_token: string }

      const sseRes = await fetch(`${origin}/v1/todos/events`, {
        headers: { Authorization: `Bearer ${tokens.access_token}` },
      })
      expect(sseRes.status).toBe(200)
      const reader = sseRes.body!.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      while (!buffer.includes('event: connected')) {
        const chunk = await reader.read()
        expect(chunk.done).toBe(false)
        buffer += decoder.decode(chunk.value, { stream: true })
      }

      const start = Date.now()
      await handle.close()
      closed = true
      const elapsedMs = Date.now() - start
      expect(elapsedMs).toBeLessThan(2000)

      // Stream must terminate cleanly after server shutdown.
      let streamEnded = false
      for (let i = 0; i < 5; i++) {
        const next = await reader.read()
        if (next.done) {
          streamEnded = true
          break
        }
      }
      expect(streamEnded).toBe(true)
    }
    finally {
      if (!closed)
        await handle.close().catch(() => undefined)
    }
  })
})
