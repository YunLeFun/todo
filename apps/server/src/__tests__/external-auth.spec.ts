import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose'
import { describe, expect, it } from 'vitest'
import { createExternalAuthVerifier, createHttpAccountStatusChecker } from '../auth/external-verifier.js'
import { AuthVerificationError } from '../auth/types.js'
import { resolveServerConfig } from '../config.js'

describe('external OIDC/YunLeFun JWKS verifier', () => {
  it('accepts valid official EdDSA at+jwt and enforces iss, typ, azp, maxTokenAge, aud, scope, and fail-closed allowlists', async () => {
    const { publicKey, privateKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519' })
    const jwk = await exportJWK(publicKey)
    jwk.kid = 'k-eddsa-1'
    jwk.alg = 'EdDSA'
    const jwks = createLocalJWKSet({
      keys: [jwk],
    })

    const issuer = 'https://auth.yunle.fun/api/auth'
    const resource = 'https://todo-api.yunle.fun'

    const signOfficialToken = async (opts: {
      typ?: string
      iss?: string
      aud?: string | string[]
      sub?: string
      clientId?: string
      azp?: string
      scope?: string
      iatOffsetSec?: number
    }) => {
      const nowSec = Math.floor(Date.now() / 1000) + (opts.iatOffsetSec ?? 0)
      return new SignJWT({
        client_id: opts.clientId ?? 'todo-web',
        azp: opts.azp ?? 'todo-web',
        scope: opts.scope ?? 'openid profile todos:read todos:write',
      })
        .setProtectedHeader({ alg: 'EdDSA', typ: opts.typ ?? 'at+jwt', kid: 'k-eddsa-1' })
        .setIssuer(opts.iss ?? issuer)
        .setAudience(opts.aud ?? [resource, `${issuer}/oauth2/userinfo`])
        .setSubject(opts.sub ?? 'uid-yunle-1')
        .setIssuedAt(nowSec)
        .setExpirationTime(nowSec + 300)
        .sign(privateKey)
    }

    let accountStatus: 'allow' | 'deny' | 'unavailable' = 'allow'
    const verifier = createExternalAuthVerifier({
      issuer,
      jwksUrl: `${issuer}/jwks`,
      todoResource: resource,
      algorithms: ['EdDSA'],
      expectedTyp: 'at+jwt',
      maxTokenAgeSeconds: 300,
      allowedClientIds: ['todo-web', 'todo-ios', 'todo-android'],
      requireAzpMatch: true,
      allowUserinfoAud: true,
      jwks,
      checkAccountStatus: async () => accountStatus,
    })

    // 1. Valid official EdDSA token with [resource, userinfo] aud passes.
    const goodToken = await signOfficialToken({})
    const principal = await verifier.verifyAccessToken(goodToken, 'todos:write')
    expect(principal.uid).toBe('uid-yunle-1')
    expect(principal.clientId).toBe('todo-web')

    // 2. Wrong typ rejected with 401.
    const wrongTyp = await signOfficialToken({ typ: 'JWT' })
    await expect(verifier.verifyAccessToken(wrongTyp, 'todos:read')).rejects.toMatchObject({ status: 401 })

    // 3. Mismatched azp/client_id rejected with 401.
    const badAzp = await signOfficialToken({ clientId: 'todo-web', azp: 'other-client' })
    await expect(verifier.verifyAccessToken(badAzp, 'todos:read')).rejects.toMatchObject({ status: 401 })

    // 4. Extra unauthorized audience rejected with 401.
    const extraAud = await signOfficialToken({
      aud: [resource, 'https://other-api.example'],
    })
    await expect(verifier.verifyAccessToken(extraAud, 'todos:read')).rejects.toMatchObject({ status: 401 })

    // 5. Missing scope rejected with 403.
    const readOnlyToken = await signOfficialToken({ scope: 'openid todos:read' })
    await expect(verifier.verifyAccessToken(readOnlyToken, 'todos:write')).rejects.toMatchObject({ status: 403 })

    // 6. Status denied -> 403; status unavailable -> 503.
    accountStatus = 'deny'
    await expect(verifier.verifyAccessToken(goodToken, 'todos:read')).rejects.toMatchObject({ status: 403 })

    accountStatus = 'unavailable'
    await expect(verifier.verifyAccessToken(goodToken, 'todos:read')).rejects.toMatchObject({ status: 503 })

    // 7. Empty allowlist with requireSubjectAllowlist=true fails closed with 503.
    const failClosedVerifier = createExternalAuthVerifier({
      issuer,
      jwksUrl: `${issuer}/jwks`,
      todoResource: resource,
      jwks,
      requireSubjectAllowlist: true,
      allowedSubjects: [],
    })
    await expect(failClosedVerifier.verifyAccessToken(goodToken, 'todos:read')).rejects.toBeInstanceOf(AuthVerificationError)
    await expect(failClosedVerifier.verifyAccessToken(goodToken, 'todos:read')).rejects.toMatchObject({ status: 503 })

    // 8. Official UID chars (#) accepted without trimming; padded whitespace rejected; unknown client rejected by default allowlist.
    const hashUidToken = await signOfficialToken({ sub: 'uid#member-1' })
    const wildcardVerifier = createExternalAuthVerifier({
      issuer,
      jwksUrl: `${issuer}/jwks`,
      todoResource: resource,
      jwks,
      requireSubjectAllowlist: true,
      allowedSubjects: ['*'],
    })
    expect((await wildcardVerifier.verifyAccessToken(hashUidToken, 'todos:read')).uid).toBe('uid#member-1')

    const paddedSubToken = await signOfficialToken({ sub: ' uid-yunle-1 ' })
    await expect(wildcardVerifier.verifyAccessToken(paddedSubToken, 'todos:read')).rejects.toMatchObject({ status: 401 })

    const rogueClientToken = await signOfficialToken({ clientId: 'rogue-client', azp: 'rogue-client' })
    await expect(wildcardVerifier.verifyAccessToken(rogueClientToken, 'todos:read')).rejects.toMatchObject({ status: 403 })

    // 9. requireAccountStatusCheck without checker fails closed (503); createHttpAccountStatusChecker validates uid/clientId.
    const missingStatusVerifier = createExternalAuthVerifier({
      issuer,
      jwksUrl: `${issuer}/jwks`,
      todoResource: resource,
      jwks,
      requireAccountStatusCheck: true,
    })
    await expect(missingStatusVerifier.verifyAccessToken(goodToken, 'todos:read')).rejects.toMatchObject({ status: 503 })

    const httpChecker = createHttpAccountStatusChecker({
      url: 'https://status.example/check',
      secret: 's3cret',
      fetchImpl: async () => Response.json({ uid: 'uid-yunle-1', clientId: 'todo-web', active: true }),
    })
    expect(await httpChecker('uid-yunle-1', 'todo-web')).toBe('allow')

    // 10. Server config defaults external authOrigin from issuer, fail-closed allowlist, and guards ambiguous reset flags.
    const extCfg = resolveServerConfig({
      AUTH_MODE: 'external',
      PUBLIC_ORIGIN: 'https://todo-api.example.com',
    })
    expect(extCfg.authOrigin).toBe('https://auth.yunle.fun')
    expect(extCfg.requireSubjectAllowlist).toBe(true)
    expect(extCfg.externalRequireStatusCheck).toBe(true)
    expect(() => resolveServerConfig({
      AUTH_MODE: 'self-hosted',
      JWT_SECRET: 'test-jwt-secret-that-is-over-32-bytes-long!!',
      ADMIN_PASSWORD: 'pw1',
      ADMIN_PASSWORD_HASH: '$scrypt$dummy',
      ADMIN_PASSWORD_RESET_TOKEN: 'reset-1',
    })).toThrow(/ADMIN_PASSWORD_RESET_TOKEN/)
  })
})
