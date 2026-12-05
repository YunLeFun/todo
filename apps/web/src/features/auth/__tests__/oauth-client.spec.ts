import type { AuthConfig } from '../types'
import { describe, expect, it, vi } from 'vitest'
import { buildAuthorizeUrl, extractJwtScopes, fetchUserInfo } from '../oauth-client'

const config: AuthConfig = {
  authOrigin: 'https://auth.yunle.fun',
  apiOrigin: 'https://todo-api.yunle.fun',
  clientId: 'todo-web',
  resource: 'https://todo-api.yunle.fun',
  scopes: 'openid profile offline_access todos:read todos:write',
}

describe('oauthClient', () => {
  it('includes profile scope in authorization URL', () => {
    const url = new URL(buildAuthorizeUrl(config, {
      redirectUri: 'https://todo.yunle.fun/auth/callback',
      state: 'state-123',
      nonce: 'nonce-123',
      codeChallenge: 'challenge-123',
    }))
    expect(url.searchParams.get('scope')?.split(' ')).toContain('profile')
  })

  it('fetches userinfo, validates sub, and sanitizes unsafe picture URLs', async () => {
    const valid = await fetchUserInfo(config, 'at-123', async (input, init) => {
      expect(input).toBe('https://auth.yunle.fun/api/auth/oauth2/userinfo')
      expect(init?.credentials).toBe('omit')
      expect(init?.redirect).toBe('error')
      return Response.json({
        sub: 'uid-1',
        name: '云游君',
        preferred_username: 'YunYouJun',
        picture: 'https://api.yunle.fun/v1/avatars/a.webp',
      })
    }, () => 12345)

    expect(valid).toEqual({
      sub: 'uid-1',
      profile: {
        name: '云游君',
        preferredUsername: 'YunYouJun',
        avatarUrl: 'https://api.yunle.fun/v1/avatars/a.webp',
        updatedAt: 12345,
      },
    })

    const unsafePicture = await fetchUserInfo(config, 'at-123', async () => Response.json({
      sub: 'uid-1',
      nickname: '备用昵称',
      picture: 'cloud://env.bucket/avatars/a.png',
    }), () => 12345)

    expect(unsafePicture).toEqual({
      sub: 'uid-1',
      profile: {
        name: '备用昵称',
        updatedAt: 12345,
      },
    })

    await expect(fetchUserInfo(config, 'at-123', async () => Response.json({
      name: 'NoSub',
    }))).rejects.toThrow('Userinfo payload missing sub')
  })

  it('aborts userinfo requests on timeout with AbortController fallback', async () => {
    vi.useFakeTimers()
    try {
      const pending = fetchUserInfo(config, 'at-123', async (_input, init) => {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'))
          }, { once: true })
        })
      })
      const assertion = expect(pending).rejects.toThrow('Aborted')
      await vi.advanceTimersByTimeAsync(5_000)
      await assertion
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('extracts JWT scopes cleanly and returns null on malformed or opaque tokens', () => {
    const encodePart = (obj: unknown) => {
      const json = JSON.stringify(obj)
      return btoa(String.fromCharCode(...new TextEncoder().encode(json)))
        .replaceAll('+', '-')
        .replaceAll('/', '_')
        .replaceAll('=', '')
    }
    const withProfile = `${encodePart({ alg: 'EdDSA' })}.${encodePart({ sub: 'u1', scope: 'openid profile todos:read' })}.sig`
    const legacy = `${encodePart({ alg: 'EdDSA' })}.${encodePart({ sub: 'u1', scope: 'openid offline_access todos:read' })}.sig`

    expect(extractJwtScopes(withProfile)).toEqual(['openid', 'profile', 'todos:read'])
    expect(extractJwtScopes(legacy)).toEqual(['openid', 'offline_access', 'todos:read'])
    expect(extractJwtScopes('opaque-token')).toBeNull()
    expect(extractJwtScopes('a.not-valid-base64!.c')).toBeNull()
  })
})
