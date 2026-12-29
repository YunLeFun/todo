import { createLocalJWKSet, errors, exportJWK, generateKeyPair, SignJWT } from 'jose'
import { describe, expect, it, vi } from 'vitest'
import { createExternalAuthVerifier, createHttpAccountStatusChecker, DEFAULT_EXTERNAL_ALLOWED_CLIENT_IDS } from '../auth/external-verifier.js'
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

    // 1. Valid official EdDSA token with [resource, userinfo] aud (or application/at+jwt typ and valid UID like 'local') passes.
    const goodToken = await signOfficialToken({})
    const principal = await verifier.verifyAccessToken(goodToken, 'todos:write')
    expect(principal.uid).toBe('uid-yunle-1')
    expect(principal.clientId).toBe('todo-web')

    const appTypToken = await signOfficialToken({ typ: 'application/at+jwt' })
    expect((await verifier.verifyAccessToken(appTypToken, 'todos:read')).uid).toBe('uid-yunle-1')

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

    const localUidToken = await signOfficialToken({ sub: 'local' })
    expect((await wildcardVerifier.verifyAccessToken(localUidToken, 'todos:read')).uid).toBe('local')

    const paddedSubToken = await signOfficialToken({ sub: ' uid-yunle-1 ' })
    await expect(wildcardVerifier.verifyAccessToken(paddedSubToken, 'todos:read')).rejects.toMatchObject({ status: 401 })

    const rogueClientToken = await signOfficialToken({ clientId: 'rogue-client', azp: 'rogue-client' })
    await expect(wildcardVerifier.verifyAccessToken(rogueClientToken, 'todos:read')).rejects.toMatchObject({ status: 401 })

    // 8b. Exact claim parity: untrimmed client_id/azp -> 401, non-space scope separator -> 403,
    // JWKSNoMatchingKey -> 401, ERR_JOSE_GENERIC -> 503.
    const paddedClientToken = await signOfficialToken({ clientId: ' todo-web ', azp: ' todo-web ' })
    await expect(wildcardVerifier.verifyAccessToken(paddedClientToken, 'todos:read')).rejects.toMatchObject({ status: 401 })

    const tabScopeToken = await signOfficialToken({ scope: 'openid\ttodos:read' })
    await expect(wildcardVerifier.verifyAccessToken(tabScopeToken, 'todos:read')).rejects.toMatchObject({ status: 403 })

    const noMatchVerifier = createExternalAuthVerifier({
      issuer,
      jwksUrl: `${issuer}/jwks`,
      todoResource: resource,
      allowedSubjects: ['*'],
      jwks: async () => {
        throw new errors.JWKSNoMatchingKey()
      },
    })
    await expect(noMatchVerifier.verifyAccessToken(goodToken, 'todos:read')).rejects.toMatchObject({ status: 401 })

    const genericJwksErrorVerifier = createExternalAuthVerifier({
      issuer,
      jwksUrl: `${issuer}/jwks`,
      todoResource: resource,
      allowedSubjects: ['*'],
      jwks: async () => {
        throw Object.assign(new errors.JOSEError('Upstream JWKS returned 502'), {
          code: 'ERR_JOSE_GENERIC' as const,
        })
      },
    })
    await expect(genericJwksErrorVerifier.verifyAccessToken(goodToken, 'todos:read')).rejects.toMatchObject({ status: 503 })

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

    // Malformed non-string clientId must fail closed (never fall back to augma-todo-macos), while omitted clientId keeps legacy Augma fallback.
    const malformedClientChecker = createHttpAccountStatusChecker({
      url: 'https://status.example/check',
      secret: 's3cret',
      fetchImpl: async () => Response.json({ uid: 'uid-yunle-1', clientId: 123, active: true }),
    })
    expect(await malformedClientChecker('uid-yunle-1', 'augma-todo-macos')).toBe('unavailable')

    const legacyAugmaChecker = createHttpAccountStatusChecker({
      url: 'https://status.example/check',
      secret: 's3cret',
      fetchImpl: async () => Response.json({ uid: 'uid-yunle-1', active: true }),
    })
    expect(await legacyAugmaChecker('uid-yunle-1', 'augma-todo-macos')).toBe('allow')

    // Non-2xx status responses (except HTTP 400 client rejection) activate 1-second cooldown and stop hammering immediately.
    let statusCalls = 0
    const cooldownChecker = createHttpAccountStatusChecker({
      url: 'https://status.example/check',
      secret: 's3cret',
      fetchImpl: async () => {
        statusCalls += 1
        return new Response('bad gateway', { status: 502 })
      },
    })
    expect(await cooldownChecker('uid-yunle-1', 'todo-web')).toBe('unavailable')
    expect(await cooldownChecker('uid-yunle-1', 'todo-web')).toBe('unavailable')
    expect(statusCalls).toBe(1)

    // 10. Server config defaults external authOrigin from issuer, fail-closed allowlist, and guards ambiguous reset flags.
    const extCfg = resolveServerConfig({
      AUTH_MODE: 'external',
      PUBLIC_ORIGIN: 'https://todo-api.example.com',
    })
    expect(extCfg.authOrigin).toBe('https://auth.yunle.fun')
    expect(extCfg.requireSubjectAllowlist).toBe(true)
    expect(extCfg.externalRequireStatusCheck).toBe(true)
    expect(extCfg.externalAllowedClientIds).toContain('todo-macos')
    expect(extCfg.externalAllowedClientIds).toContain('augma-todo-macos')
    expect(DEFAULT_EXTERNAL_ALLOWED_CLIENT_IDS).toContain('todo-macos')
    expect(DEFAULT_EXTERNAL_ALLOWED_CLIENT_IDS).toContain('todo-cli')
    expect(DEFAULT_EXTERNAL_ALLOWED_CLIENT_IDS).toContain('bot-server')
    expect(DEFAULT_EXTERNAL_ALLOWED_CLIENT_IDS).toContain('augma-todo-macos')
    expect(() => resolveServerConfig({
      AUTH_MODE: 'self-hosted',
      JWT_SECRET: 'test-jwt-secret-that-is-over-32-bytes-long!!',
      ADMIN_PASSWORD: 'pw1',
      ADMIN_PASSWORD_HASH: '$scrypt$dummy',
      ADMIN_PASSWORD_RESET_TOKEN: 'reset-1',
    })).toThrow(/ADMIN_PASSWORD_RESET_TOKEN/)
  })

  it('delegates dynamic client admission to the auth status authority only when explicitly opted in', async () => {
    // Official issuer + resource + live status check WITHOUT explicit opt-in retains the 7-client static allowlist.
    const implicitStatusCfg = resolveServerConfig({
      AUTH_MODE: 'external',
      PUBLIC_ORIGIN: 'https://todo-api.yunle.fun',
      EXTERNAL_ACCOUNT_STATUS_URL: 'http://127.0.0.1:3001/internal/account-status',
      EXTERNAL_ACCOUNT_STATUS_SECRET: 'status-secret-over-32-bytes-long-value',
    })
    expect(implicitStatusCfg.externalDelegateClientAdmission).toBe(false)
    expect(implicitStatusCfg.externalAllowedClientIds).toEqual([...DEFAULT_EXTERNAL_ALLOWED_CLIENT_IDS])

    // Explicit opt-in with official issuer + official resource + status + azp delegates client admission (`['*']`).
    const liveStatusCfg = resolveServerConfig({
      AUTH_MODE: 'external',
      PUBLIC_ORIGIN: 'https://todo-api.yunle.fun',
      EXTERNAL_ACCOUNT_STATUS_URL: 'http://127.0.0.1:3001/internal/account-status',
      EXTERNAL_ACCOUNT_STATUS_SECRET: 'status-secret-over-32-bytes-long-value',
      EXTERNAL_DELEGATE_CLIENT_ADMISSION: 'true',
    })
    expect(liveStatusCfg.externalRequireStatusCheck).toBe(true)
    expect(liveStatusCfg.externalDelegateClientAdmission).toBe(true)
    expect(liveStatusCfg.externalAllowedClientIds).toEqual(['*'])

    // Custom account-only status authority with custom resource or third-party issuer keeps static allowlist even with opt-in.
    const nonOfficialResourceCfg = resolveServerConfig({
      AUTH_MODE: 'external',
      PUBLIC_ORIGIN: 'https://custom.example',
      TODO_RESOURCE: 'https://custom.example',
      EXTERNAL_ACCOUNT_STATUS_URL: 'https://status.example',
      EXTERNAL_ACCOUNT_STATUS_SECRET: 'status-secret-over-32-bytes-long-value',
      EXTERNAL_DELEGATE_CLIENT_ADMISSION: 'true',
    })
    expect(nonOfficialResourceCfg.externalAllowedClientIds).toEqual([...DEFAULT_EXTERNAL_ALLOWED_CLIENT_IDS])

    const thirdPartyCfg = resolveServerConfig({
      AUTH_MODE: 'external',
      PUBLIC_ORIGIN: 'https://todo-api.yunle.fun',
      EXTERNAL_AUTH_ISSUER: 'https://sso.thirdparty.example/oauth',
      EXTERNAL_ACCOUNT_STATUS_URL: 'http://127.0.0.1:3001/internal/account-status',
      EXTERNAL_ACCOUNT_STATUS_SECRET: 'status-secret-over-32-bytes-long-value',
      EXTERNAL_DELEGATE_CLIENT_ADMISSION: 'true',
    })
    expect(thirdPartyCfg.externalAllowedClientIds).toEqual([...DEFAULT_EXTERNAL_ALLOWED_CLIENT_IDS])

    const relaxedAzpCfg = resolveServerConfig({
      AUTH_MODE: 'external',
      PUBLIC_ORIGIN: 'https://todo-api.yunle.fun',
      EXTERNAL_ACCOUNT_STATUS_URL: 'http://127.0.0.1:3001/internal/account-status',
      EXTERNAL_ACCOUNT_STATUS_SECRET: 'status-secret-over-32-bytes-long-value',
      EXTERNAL_REQUIRE_AZP_MATCH: 'false',
      EXTERNAL_DELEGATE_CLIENT_ADMISSION: 'true',
    })
    expect(relaxedAzpCfg.externalAllowedClientIds).toEqual([...DEFAULT_EXTERNAL_ALLOWED_CLIENT_IDS])

    const disabledStatusCfg = resolveServerConfig({
      AUTH_MODE: 'external',
      PUBLIC_ORIGIN: 'https://todo-api.yunle.fun',
      EXTERNAL_ACCOUNT_STATUS_URL: 'http://127.0.0.1:3001/internal/account-status',
      EXTERNAL_ACCOUNT_STATUS_SECRET: 'status-secret-over-32-bytes-long-value',
      EXTERNAL_REQUIRE_STATUS_CHECK: 'false',
      EXTERNAL_DELEGATE_CLIENT_ADMISSION: 'true',
    })
    expect(disabledStatusCfg.externalAllowedClientIds).toEqual([...DEFAULT_EXTERNAL_ALLOWED_CLIENT_IDS])

    const explicitAllowCfg = resolveServerConfig({
      AUTH_MODE: 'external',
      PUBLIC_ORIGIN: 'https://todo-api.yunle.fun',
      EXTERNAL_ACCOUNT_STATUS_URL: 'http://127.0.0.1:3001/internal/account-status',
      EXTERNAL_ACCOUNT_STATUS_SECRET: 'status-secret-over-32-bytes-long-value',
      EXTERNAL_DELEGATE_CLIENT_ADMISSION: 'true',
      EXTERNAL_ALLOWED_CLIENT_IDS: 'craft-hub-macos,todo-web',
    })
    expect(explicitAllowCfg.externalAllowedClientIds).toEqual(['craft-hub-macos', 'todo-web'])

    const { publicKey, privateKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519' })
    const jwk = await exportJWK(publicKey)
    jwk.kid = 'k-dynamic-1'
    jwk.alg = 'EdDSA'
    const jwks = createLocalJWKSet({
      keys: [jwk],
    })

    let mode: 'allow' | 'inactive' | 'wrong_client' | 'wrong_uid' = 'allow'
    const seenClientIds: string[] = []
    const statusChecker = createHttpAccountStatusChecker({
      url: liveStatusCfg.externalAccountStatusUrl,
      secret: liveStatusCfg.externalAccountStatusSecret,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { uid?: string, clientId?: string }
        seenClientIds.push(body.clientId ?? '')
        if (body.clientId === 'revoked-client') {
          return new Response(JSON.stringify({ error: 'client_not_allowed' }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        if (mode === 'wrong_client') {
          return new Response(JSON.stringify({ uid: body.uid, clientId: 'other-client', active: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        if (mode === 'wrong_uid') {
          return new Response(JSON.stringify({ uid: 'wrong-uid', clientId: body.clientId, active: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        return new Response(
          JSON.stringify({ uid: body.uid, clientId: body.clientId, active: mode === 'allow' }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          },
        )
      },
    })

    const verifier = createExternalAuthVerifier({
      issuer: liveStatusCfg.externalAuthIssuer,
      jwksUrl: liveStatusCfg.externalJwksUrl,
      todoResource: liveStatusCfg.todoResource,
      allowedClientIds: liveStatusCfg.externalAllowedClientIds,
      requireAccountStatusCheck: liveStatusCfg.externalRequireStatusCheck,
      allowedSubjects: ['uid-craft-1'],
      requireSubjectAllowlist: true,
      jwks,
      checkAccountStatus: statusChecker,
    })

    const signDynamicToken = (clientId = 'craft-hub-macos', sub = 'uid-craft-1') => new SignJWT({
      azp: clientId,
      client_id: clientId,
      scope: 'openid profile offline_access todos:read todos:write',
    })
      .setProtectedHeader({ alg: 'EdDSA', kid: 'k-dynamic-1', typ: 'at+jwt' })
      .setIssuer(liveStatusCfg.externalAuthIssuer)
      .setAudience(liveStatusCfg.todoResource)
      .setSubject(sub)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey)

    const token = await signDynamicToken()
    const revokedToken = await signDynamicToken('revoked-client')
    const verified = await verifier.verifyAccessToken(token, 'todos:read')
    expect(verified.uid).toBe('uid-craft-1')
    expect(verified.clientId).toBe('craft-hub-macos')
    expect(seenClientIds).toEqual(['craft-hub-macos'])

    // Revoked/unregistered client returning HTTP 400 fails with 403 and NEVER triggers shared cooldown.
    await expect(verifier.verifyAccessToken(revokedToken, 'todos:read')).rejects.toMatchObject({ status: 403 })
    const immediatelyAfterRevoked = await verifier.verifyAccessToken(token, 'todos:read')
    expect(immediatelyAfterRevoked.clientId).toBe('craft-hub-macos')

    mode = 'inactive'
    await expect(verifier.verifyAccessToken(token, 'todos:read')).rejects.toMatchObject({ status: 403 })

    // Mismatched clientId or UID returns 503 without arming shared cooldown (next valid check executes and passes).
    mode = 'wrong_client'
    const callsBeforeClientMismatch = seenClientIds.length
    await expect(verifier.verifyAccessToken(token, 'todos:read')).rejects.toMatchObject({ status: 503 })
    expect(seenClientIds.length).toBe(callsBeforeClientMismatch + 1)
    mode = 'allow'
    expect((await verifier.verifyAccessToken(token, 'todos:read')).uid).toBe('uid-craft-1')
    expect(seenClientIds.length).toBe(callsBeforeClientMismatch + 2)

    mode = 'wrong_uid'
    const callsBeforeUidMismatch = seenClientIds.length
    await expect(verifier.verifyAccessToken(token, 'todos:read')).rejects.toMatchObject({ status: 503 })
    expect(seenClientIds.length).toBe(callsBeforeUidMismatch + 1)
    mode = 'allow'
    expect((await verifier.verifyAccessToken(token, 'todos:read')).uid).toBe('uid-craft-1')
    expect(seenClientIds.length).toBe(callsBeforeUidMismatch + 2)

    // Subject outside allowlist -> 403; missing required allowlist -> 503.
    const excludedSubjectToken = await signDynamicToken('craft-hub-macos', 'uid-not-allowed')
    await expect(verifier.verifyAccessToken(excludedSubjectToken, 'todos:read')).rejects.toMatchObject({ status: 403 })

    const explicitAllowVerifier = createExternalAuthVerifier({
      issuer: explicitAllowCfg.externalAuthIssuer,
      jwksUrl: explicitAllowCfg.externalJwksUrl,
      todoResource: explicitAllowCfg.todoResource,
      allowedClientIds: ['todo-web'],
      requireAccountStatusCheck: false,
      jwks,
    })
    await expect(explicitAllowVerifier.verifyAccessToken(token, 'todos:read')).rejects.toMatchObject({ status: 401 })

    const missingSubjectsVerifier = createExternalAuthVerifier({
      issuer: liveStatusCfg.externalAuthIssuer,
      jwksUrl: liveStatusCfg.externalJwksUrl,
      todoResource: liveStatusCfg.todoResource,
      allowedClientIds: ['*'],
      requireSubjectAllowlist: true,
      requireAccountStatusCheck: false,
      jwks,
    })
    await expect(missingSubjectsVerifier.verifyAccessToken(token, 'todos:read')).rejects.toMatchObject({ status: 503 })

    // Isolated checks for non-2xx HTTP statuses (401/403/404/429/503) and timeout with outbound call counts & cooldown recovery.
    const makeIsolatedVerifier = (handler: () => Promise<Response>) => {
      let outboundCount = 0
      const isolatedVerifier = createExternalAuthVerifier({
        issuer: liveStatusCfg.externalAuthIssuer,
        jwksUrl: liveStatusCfg.externalJwksUrl,
        todoResource: liveStatusCfg.todoResource,
        allowedClientIds: ['*'],
        requireAccountStatusCheck: true,
        allowedSubjects: ['uid-craft-1'],
        requireSubjectAllowlist: true,
        jwks,
        checkAccountStatus: createHttpAccountStatusChecker({
          url: liveStatusCfg.externalAccountStatusUrl,
          secret: liveStatusCfg.externalAccountStatusSecret,
          fetchImpl: async () => {
            outboundCount += 1
            return handler()
          },
        }),
      })
      return {
        isolatedVerifier,
        getOutboundCount: () => outboundCount,
      }
    }

    vi.useFakeTimers()
    try {
      vi.setSystemTime(Date.now())
      const timedToken = await signDynamicToken()
      for (const failureStatus of [401, 403, 404, 429, 503] as const) {
        let shouldFail = true
        const srv = makeIsolatedVerifier(async () =>
          shouldFail
            ? new Response('unavailable', { status: failureStatus })
            : new Response(JSON.stringify({ uid: 'uid-craft-1', clientId: 'craft-hub-macos', active: true }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              }),
        )
        await expect(srv.isolatedVerifier.verifyAccessToken(timedToken, 'todos:read')).rejects.toMatchObject({ status: 503 })
        expect(srv.getOutboundCount()).toBe(1)
        shouldFail = false
        await expect(srv.isolatedVerifier.verifyAccessToken(timedToken, 'todos:read')).rejects.toMatchObject({ status: 503 })
        expect(srv.getOutboundCount()).toBe(1)
        vi.advanceTimersByTime(1001)
        expect((await srv.isolatedVerifier.verifyAccessToken(timedToken, 'todos:read')).uid).toBe('uid-craft-1')
        expect(srv.getOutboundCount()).toBe(2)
      }

      let shouldTimeout = true
      const timeoutCase = makeIsolatedVerifier(async () => {
        if (shouldTimeout) {
          const err = new Error('timed out')
          err.name = 'TimeoutError'
          throw err
        }
        return new Response(JSON.stringify({ uid: 'uid-craft-1', clientId: 'craft-hub-macos', active: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      })
      await expect(timeoutCase.isolatedVerifier.verifyAccessToken(timedToken, 'todos:read')).rejects.toMatchObject({ status: 503 })
      expect(timeoutCase.getOutboundCount()).toBe(1)
      shouldTimeout = false
      await expect(timeoutCase.isolatedVerifier.verifyAccessToken(timedToken, 'todos:read')).rejects.toMatchObject({ status: 503 })
      expect(timeoutCase.getOutboundCount()).toBe(1)
      vi.advanceTimersByTime(1001)
      expect((await timeoutCase.isolatedVerifier.verifyAccessToken(timedToken, 'todos:read')).uid).toBe('uid-craft-1')
      expect(timeoutCase.getOutboundCount()).toBe(2)
    }
    finally {
      vi.useRealTimers()
    }
  })
})
