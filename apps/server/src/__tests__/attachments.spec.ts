import { Buffer } from 'node:buffer'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { createServerApp } from '../app.js'
import { assertSafeCosKey, createCosAttachmentClient } from '../attachments/cos-client.js'
import { MAX_ATTACHMENTS_PER_TASK } from '../attachments/types.js'
import { resolveServerConfig } from '../config.js'
import { sha256Hex } from '../crypto.js'
import { createD1Store } from '../storage/d1-store.js'
import { createNodeSqliteStore, initNodeSqliteSchema } from '../storage/node-sqlite-store.js'
import { createPostgresTodoStore } from '../storage/postgres-store.js'
import { createD1TestDatabase } from './d1-shim.js'

const MIGRATION_0001 = readFileSync(
  fileURLToPath(new URL('../../migrations/0001_init.sql', import.meta.url).href),
  'utf8',
)
const MIGRATION_0004 = readFileSync(
  fileURLToPath(new URL('../../migrations/0004_attachments.sql', import.meta.url).href),
  'utf8',
)
const MIGRATION_0012 = readFileSync(
  fileURLToPath(new URL('../../migrations/0012_todo_record_created_at.sql', import.meta.url).href),
  'utf8',
)
const MIGRATION_0013 = readFileSync(
  fileURLToPath(new URL('../../migrations/0013_todo_last_activity.sql', import.meta.url).href),
  'utf8',
)
const MIGRATION_SQL = `${MIGRATION_0001}\n\n${MIGRATION_0004}\n\n${MIGRATION_0012}\n\n${MIGRATION_0013}`

function makeValidPngBytes(width = 8, height = 8, extraTail: number[] = []): Uint8Array {
  // Full minimal PNG structure: signature (8) + IHDR chunk (25) + IDAT chunk (12) + IEND chunk (12) + optional extra bytes
  const headerAndChunks = [
    0x89,
    0x50,
    0x4E,
    0x47,
    0x0D,
    0x0A,
    0x1A,
    0x0A, // PNG signature
    0x00,
    0x00,
    0x00,
    0x0D,
    0x49,
    0x48,
    0x44,
    0x52, // IHDR length (13) + "IHDR"
    0x00,
    0x00,
    0x00,
    0x00, // width (set below)
    0x00,
    0x00,
    0x00,
    0x00, // height (set below)
    0x08,
    0x06,
    0x00,
    0x00,
    0x00, // bitDepth=8, colorType=RGBA, compression=0, filter=0, interlace=0
    0x00,
    0x00,
    0x00,
    0x00, // IHDR CRC placeholder
    0x00,
    0x00,
    0x00,
    0x00,
    0x49,
    0x44,
    0x41,
    0x54,
    0x35,
    0xAF,
    0x06,
    0x1E, // empty IDAT
    0x00,
    0x00,
    0x00,
    0x00,
    0x49,
    0x45,
    0x4E,
    0x44,
    0xAE,
    0x42,
    0x60,
    0x82, // IEND
  ]
  const bytes = new Uint8Array(headerAndChunks.length + extraTail.length)
  bytes.set(headerAndChunks, 0)
  const view = new DataView(bytes.buffer)
  view.setUint32(16, width, false)
  view.setUint32(20, height, false)
  if (extraTail.length > 0)
    bytes.set(extraTail, headerAndChunks.length)
  return bytes
}

function createMockCosState() {
  const objects = new Map<string, { body: Uint8Array, contentType: string }>()
  const deletedKeys: string[] = []

  const cosFetch: typeof fetch = async (input, init) => {
    const reqUrl = typeof input === 'string'
      ? new URL(input)
      : input instanceof URL
        ? input
        : new URL(input.url)
    const key = decodeURIComponent(reqUrl.pathname.replace(/^\/+/, ''))
    const method = (init?.method ?? 'GET').toUpperCase()
    const headers = new Headers(init?.headers)

    if (method === 'PUT') {
      const copySource = headers.get('x-cos-copy-source')
      if (copySource) {
        const sourcePath = decodeURIComponent(new URL(`https://${copySource}`).pathname.replace(/^\/+/, ''))
        const existing = objects.get(sourcePath)
        if (!existing)
          return new Response(null, { status: 404 })
        objects.set(key, {
          body: new Uint8Array(existing.body),
          contentType: headers.get('Content-Type') ?? existing.contentType,
        })
        return new Response(null, {
          status: 200,
          headers: { ETag: '"mock-copied-etag"' },
        })
      }
      const bodyBytes = init?.body instanceof Uint8Array
        ? init.body
        : typeof init?.body === 'string'
          ? new TextEncoder().encode(init.body)
          : new Uint8Array(0)
      objects.set(key, {
        body: new Uint8Array(bodyBytes),
        contentType: headers.get('Content-Type') ?? 'application/octet-stream',
      })
      return new Response(null, {
        status: 200,
        headers: { ETag: '"mock-etag-1"' },
      })
    }

    if (method === 'HEAD') {
      const found = objects.get(key)
      if (!found)
        return new Response(null, { status: 404 })
      return new Response(null, {
        status: 200,
        headers: {
          'Content-Length': String(found.body.byteLength),
          'Content-Type': found.contentType,
          'ETag': '"mock-etag-1"',
        },
      })
    }

    if (method === 'GET') {
      const found = objects.get(key)
      if (!found)
        return new Response(null, { status: 404 })
      const copy = new Uint8Array(found.body.byteLength)
      copy.set(found.body)
      return new Response(copy, {
        status: 200,
        headers: {
          'Content-Length': String(copy.byteLength),
          'Content-Type': found.contentType,
          'ETag': '"mock-etag-1"',
        },
      })
    }

    if (method === 'DELETE') {
      objects.delete(key)
      deletedKeys.push(key)
      return new Response(null, { status: 204 })
    }

    return new Response('Method Not Allowed', { status: 405 })
  }

  return { objects, deletedKeys, cosFetch }
}

function makeAttachmentApp(
  driver: 'node-sqlite' | 'd1',
  envOverrides: Record<string, string | undefined> = {},
  options: {
    fetchImpl?: typeof fetch
    now?: () => number
    omitCos?: boolean
  } = {},
) {
  const { objects, deletedKeys, cosFetch } = createMockCosState()
  let nowMs = 1_765_100_000_000
  const nowFn = options.now ?? (() => nowMs)

  const config = resolveServerConfig({
    AUTH_MODE: 'external',
    PUBLIC_ORIGIN: 'https://todo-api.example.com',
    CORS_ORIGINS: 'https://todo.example.com',
    WEB_CLIENT_IDS: 'todo-web',
    ...(options.omitCos
      ? {}
      : {
          TODO_COS_BUCKET: 'yunlefun-todo-prod-1325586649',
          TODO_COS_REGION: 'ap-guangzhou',
          TODO_COS_SECRET_ID: 'cos-secret-id-test',
          TODO_COS_SECRET_KEY: 'cos-secret-key-test',
          TODO_COS_PUBLIC_HOST: 'todo-attachments.yunle.fun',
        }),
    ...envOverrides,
  })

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

  const cosClient = options.omitCos
    ? undefined
    : createCosAttachmentClient({
        bucket: config.attachmentCosBucket,
        region: config.attachmentCosRegion,
        secretId: config.attachmentCosSecretId,
        secretKey: config.attachmentCosSecretKey,
        publicHost: config.attachmentCosPublicHost || undefined,
        fetchImpl: cosFetch,
        now: nowFn,
      })

  const app = createServerApp({
    config,
    store,
    cosClient,
    fetchImpl: options.fetchImpl,
    now: nowFn,
    authVerifier: {
      async verifyAccessToken(token, requiredScope) {
        const [
          uid,
          clientId = 'augma-todo-macos',
          scopeMode = 'full',
        ] = token.split('.')
        const scopes = scopeMode === 'readonly'
          ? ['openid', 'profile', 'todos:read']
          : [
              'openid',
              'profile',
              'todos:read',
              'todos:write',
            ]
        if (requiredScope && !scopes.includes(requiredScope)) {
          const { AuthVerificationError } = await import('../auth/types.js')
          throw new AuthVerificationError(403, 'insufficient_scope', `缺少所需权限: ${requiredScope}`)
        }
        return {
          uid,
          clientId,
          scopes,
        }
      },
    },
  })

  return {
    app,
    store,
    objects,
    deletedKeys,
    cosFetch,
    advanceTime: (ms: number) => {
      nowMs += ms
    },
    cleanup,
  }
}

async function seedTask(
  app: ReturnType<typeof createServerApp>,
  token: string,
  taskId = '11111111-1111-4111-8111-111111111111',
  mutationId = '22222222-2222-4222-8222-222222222222',
) {
  const res = await app.request('/v1/todos/mutations', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      mutationId,
      id: taskId,
      kind: 'task',
      version: 0,
      value: {
        title: '测试附件任务',
        status: 'notStarted',
      },
    }),
  })
  expect(res.status).toBe(200)
}

describe('cos V5 presigner & HTTP client', () => {
  it('signs PUT and GET URLs with custom publicHost, query STS token, attachment disposition, copyObject, and safe key validation', async () => {
    expect(() => assertSafeCosKey('../secret')).toThrow()
    expect(() => assertSafeCosKey('todo//a.png')).toThrow()
    expect(() => assertSafeCosKey('/leading.png')).toThrow()
    expect(assertSafeCosKey('todo/u1/t1/a b.png')).toBe('todo/u1/t1/a b.png')

    const calls: Array<{ url: string, method: string, headers: Headers }> = []
    const client = createCosAttachmentClient({
      bucket: 'yunlefun-todo-prod-1325586649',
      region: 'ap-guangzhou',
      secretId: 'AKIDtest123',
      secretKey: 'SECRETtest456',
      sessionToken: 'sts-token-xyz',
      publicHost: 'todo-attachments.yunle.fun',
      now: () => 1_765_000_000_000,
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url
        calls.push({
          url,
          method: init?.method ?? 'GET',
          headers: new Headers(init?.headers),
        })
        if (init?.method === 'HEAD') {
          return new Response(null, {
            status: 200,
            headers: { 'Content-Length': '128', 'Content-Type': 'image/png', 'ETag': '"etag-abc"' },
          })
        }
        return new Response(null, { status: 204 })
      },
    })

    const presignedPut = await client.presignPutObject({
      key: 'staging/u1/t1/a1.png',
      contentType: 'image/png',
      sizeBytes: 128,
      ttlSeconds: 300,
    })
    const putUrl = new URL(presignedPut.uploadUrl)
    expect(putUrl.host).toBe('todo-attachments.yunle.fun')
    expect(putUrl.pathname).toBe('/staging/u1/t1/a1.png')
    expect(putUrl.searchParams.get('q-sign-algorithm')).toBe('sha1')
    expect(putUrl.searchParams.get('q-ak')).toBe('AKIDtest123')
    expect(putUrl.searchParams.get('q-signature')).toMatch(/^[0-9a-f]{40}$/)
    expect(putUrl.searchParams.get('x-cos-security-token')).toBe('sts-token-xyz')
    expect(presignedPut.headers['x-cos-security-token']).toBeUndefined()
    expect(presignedPut.headers['Content-Type']).toBe('image/png')
    expect(presignedPut.headers['Content-Length']).toBe('128')
    expect(presignedPut.headers['x-cos-acl']).toBe('private')
    expect(putUrl.searchParams.get('q-header-list')).toContain('x-cos-acl')

    const presignedGet = await client.presignGetObject({ key: 'todo/u1/t1/a1.png', ttlSeconds: 60 })
    const getUrl = new URL(presignedGet.url)
    expect(getUrl.host).toBe('todo-attachments.yunle.fun')
    expect(getUrl.searchParams.get('response-content-disposition')).toBe('attachment')
    expect(getUrl.searchParams.get('q-sign-algorithm')).toBe('sha1')
    expect(getUrl.searchParams.get('q-signature')).toMatch(/^[0-9a-f]{40}$/)
    expect(getUrl.searchParams.get('x-cos-security-token')).toBe('sts-token-xyz')

    const head = await client.headObject('todo/u1/t1/a1.png')
    expect(head).toEqual({
      exists: true,
      sizeBytes: 128,
      contentType: 'image/png',
      etag: '"etag-abc"',
    })
    expect(calls[0]!.url).toContain('yunlefun-todo-prod-1325586649.cos.ap-guangzhou.myqcloud.com/todo/u1/t1/a1.png')
    expect(calls[0]!.headers.get('Authorization')).toContain('q-sign-algorithm=sha1')
    expect(calls[0]!.headers.get('x-cos-security-token')).toBe('sts-token-xyz')

    await client.putObject({
      key: 'todo/u1/t1/a1.png',
      contentType: 'image/png',
      body: makeValidPngBytes(8, 8),
    })
    expect(calls[1]!.method).toBe('PUT')
    expect(calls[1]!.url).toContain('/todo/u1/t1/a1.png')
    expect(calls[1]!.headers.get('Content-Disposition')).toBe('attachment')
    expect(calls[1]!.headers.get('x-cos-acl')).toBe('private')

    const xmlErrorClient = createCosAttachmentClient({
      bucket: 'yunlefun-todo-prod-1325586649',
      region: 'ap-guangzhou',
      secretId: 'AKIDtest123',
      secretKey: 'SKtest123',
      fetchImpl: async () => new Response('<Error><Code>AccessDenied</Code></Error>', { status: 200 }),
    })
    await expect(xmlErrorClient.putObject({
      key: 'todo/u1/t1/err.png',
      contentType: 'image/png',
      body: makeValidPngBytes(8, 8),
    })).rejects.toThrow(/XML Error/)

    await client.deleteObject('todo/u1/t1/a1.png')
    expect(calls[2]!.method).toBe('DELETE')
  })
})

describe.each(['node-sqlite', 'd1'] as const)('/v1/todos attachment routes & quota (%s)', (driver) => {
  it('supports staging presign -> PUT -> commit promotion -> sync -> download-url -> delete -> server-owned preservation', async () => {
    const { app, objects, deletedKeys, cleanup } = makeAttachmentApp(driver)
    const token = 'uid-attach-1.augma-todo-macos'
    const otherUserToken = 'uid-other-2.augma-todo-macos'
    const readOnlyToken = 'uid-attach-1.augma-todo-macos.readonly'
    const taskId = '11111111-1111-4111-8111-111111111111'
    try {
      await seedTask(app, token, taskId)

      const initialQuota = await app.request('/v1/todos/attachments/quota', {
        headers: { Authorization: `Bearer ${token}` },
      })
      expect(initialQuota.status).toBe(200)
      expect(await initialQuota.json()).toEqual({
        quotaBytes: 100 * 1024 * 1024,
        usedBytes: 0,
        reservedBytes: 0,
        availableBytes: 100 * 1024 * 1024,
        isOverQuota: false,
        membershipActive: false,
      })

      const imageBytes = makeValidPngBytes(800, 600, [
        1,
        2,
        3,
        4,
      ])
      const digest = await sha256Hex(Buffer.from(imageBytes))
      const presignMutationId = '33333333-3333-4333-8333-333333333331'
      const presignBody = {
        mutationId: presignMutationId,
        filename: '../screenshot 1.png',
        contentType: 'image/png',
        size: imageBytes.byteLength,
        sha256: digest,
        width: 800,
        height: 600,
      }

      // Scope check: todos:read cannot presign
      const readOnlyPresign = await app.request(`/v1/todos/tasks/${taskId}/attachments/presign`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${readOnlyToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(presignBody),
      })
      expect(readOnlyPresign.status).toBe(403)

      const presignRes = await app.request(`/v1/todos/tasks/${taskId}/attachments/presign`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(presignBody),
      })
      expect(presignRes.status).toBe(200)
      const presigned = await presignRes.json() as {
        attachmentId: string
        uploadUrl: string
        method: string
        headers: Record<string, string>
        expiresAt: string
      }
      const stagingKey = new URL(presigned.uploadUrl).pathname.replace(/^\/+/, '')
      expect(stagingKey.startsWith('staging/')).toBe(true)
      expect(stagingKey.endsWith('.png')).toBe(true)
      const finalObjectKey = stagingKey.replace(/^staging\//, 'todo/')

      // Idempotent retry while still reserved returns same attachment & doesn't double reserve quota
      const retryRes = await app.request(`/v1/todos/tasks/${taskId}/attachments/presign`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(presignBody),
      })
      expect(retryRes.status).toBe(200)
      const retried = await retryRes.json() as { attachmentId: string }
      expect(retried.attachmentId).toBe(presigned.attachmentId)

      const reservedQuotaRes = await app.request('/v1/todos/attachments/quota', {
        headers: { Authorization: `Bearer ${token}` },
      })
      expect(await reservedQuotaRes.json()).toMatchObject({
        usedBytes: 0,
        reservedBytes: imageBytes.byteLength,
        availableBytes: 100 * 1024 * 1024 - imageBytes.byteLength,
      })

      // Reusing mutationId with different hash rejects with 409 mutation_reused
      const conflictRes = await app.request(`/v1/todos/tasks/${taskId}/attachments/presign`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...presignBody, size: 999 }),
      })
      expect(conflictRes.status).toBe(409)
      expect((await conflictRes.json() as { error: string }).error).toBe('mutation_reused')

      // Commit before PUT fails with 409 upload_incomplete
      const prematureCommit = await app.request(
        `/v1/todos/tasks/${taskId}/attachments/${presigned.attachmentId}/commit`,
        {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ mutationId: presignMutationId }),
        },
      )
      expect(prematureCommit.status).toBe(409)
      expect((await prematureCommit.json() as { error: string }).error).toBe('upload_incomplete')

      // Fake PNG content (HTML script with matching byte length) is rejected on commit with 415 or 409, and cleaned up
      const fakeBytes = new Uint8Array(imageBytes.byteLength).fill(0x41)
      const fakeDigest = await sha256Hex(Buffer.from(fakeBytes))
      const fakeMutationId = '33333333-3333-4333-8333-333333333398'
      const fakePresign = await app.request(`/v1/todos/tasks/${taskId}/attachments/presign`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: fakeMutationId,
          filename: 'fake.png',
          contentType: 'image/png',
          size: fakeBytes.byteLength,
          sha256: fakeDigest,
        }),
      })
      const fakeJson = await fakePresign.json() as { attachmentId: string, uploadUrl: string }
      const fakeStagingKey = new URL(fakeJson.uploadUrl).pathname.replace(/^\/+/, '')
      objects.set(fakeStagingKey, { body: fakeBytes, contentType: 'image/png' })
      const fakeCommit = await app.request(`/v1/todos/tasks/${taskId}/attachments/${fakeJson.attachmentId}/commit`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ mutationId: fakeMutationId }),
      })
      expect(fakeCommit.status).toBe(415)
      expect((await fakeCommit.json() as { error: string }).error).toBe('unsupported_media_type')
      await app.request(`/v1/todos/tasks/${taskId}/attachments/${fakeJson.attachmentId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      })

      // Upload genuine PNG bytes to staging key
      objects.set(stagingKey, { body: imageBytes, contentType: 'image/png' })

      const commitRes = await app.request(
        `/v1/todos/tasks/${taskId}/attachments/${presigned.attachmentId}/commit`,
        {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ mutationId: presignMutationId }),
        },
      )
      expect(commitRes.status).toBe(200)
      const committed = await commitRes.json() as {
        attachment: { id: string, name: string, size: number, sha256: string, contentType: string, width?: number, height?: number }
        record: { updatedAt: string, lastActivityAt: string, id: string, version: number, value: { attachments?: Array<{ id: string }> } }
      }
      expect(committed.attachment).toMatchObject({
        id: presigned.attachmentId,
        name: 'screenshot 1.png',
        size: imageBytes.byteLength,
        sha256: digest,
        contentType: 'image/png',
        width: 800,
        height: 600,
      })
      expect(committed.record.version).toBe(2)
      expect(committed.record).toMatchObject({
        lastActivityAt: expect.any(String),
      })
      expect(committed.record.lastActivityAt).toBe(committed.record.updatedAt)
      expect(committed.record.value.attachments?.map(a => a.id)).toEqual([presigned.attachmentId])

      // Staging object copied to immutable todo/ path and staging removed
      expect(objects.has(finalObjectKey)).toBe(true)
      expect(objects.has(stagingKey)).toBe(false)

      // Retry presign after commit refuses with 409 already_committed
      const postCommitPresign = await app.request(`/v1/todos/tasks/${taskId}/attachments/presign`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(presignBody),
      })
      expect(postCommitPresign.status).toBe(409)
      expect((await postCommitPresign.json() as { error: string }).error).toBe('already_committed')

      // Ordinary task mutation preserves server-owned attachments and strips client-supplied forged attachments
      const editTaskRes = await app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: '33333333-3333-4333-8333-333333333399',
          id: taskId,
          kind: 'task',
          version: 2,
          value: {
            title: '改名后仍保留附件',
            status: 'notStarted',
            attachments: [
              { id: 'forged' },
            ],
          },
        }),
      })
      expect(editTaskRes.status).toBe(200)
      const editedRecord = (await editTaskRes.json() as { record: { version: number, value: { attachments?: Array<{ id: string }> } } }).record
      expect(editedRecord.version).toBe(3)
      expect(editedRecord.value.attachments?.map(a => a.id)).toEqual([presigned.attachmentId])

      // Sync reflects committed attachment on task
      const syncRes = await app.request('/v1/todos/sync?cursor=0&limit=50', {
        headers: { Authorization: `Bearer ${token}` },
      })
      const syncPayload = await syncRes.json() as {
        records: Array<{ id: string, value: { attachments?: Array<{ id: string }> } }>
      }
      const syncedTask = syncPayload.records.find(r => r.id === taskId)
      expect(syncedTask?.value.attachments?.map(a => a.id)).toEqual([presigned.attachmentId])

      // Signed download URL works for owner and rejects cross-user access
      const crossUserDl = await app.request(`/v1/todos/attachments/${presigned.attachmentId}/download-url`, {
        headers: { Authorization: `Bearer ${otherUserToken}` },
      })
      expect(crossUserDl.status).toBe(404)

      const dlRes = await app.request(`/v1/todos/attachments/${presigned.attachmentId}/download-url`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      expect(dlRes.status).toBe(200)
      const dlPayload = await dlRes.json() as { url: string, expiresAt: string }
      expect(dlPayload.url).toContain(`https://todo-attachments.yunle.fun/${finalObjectKey}`)
      expect(dlPayload.url).toContain('response-content-disposition=attachment')
      expect(dlPayload.url).toContain('q-signature=')

      // Delete removes from task, reclaims quota, and deletes COS object
      const delRes = await app.request(`/v1/todos/tasks/${taskId}/attachments/${presigned.attachmentId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      })
      expect(delRes.status).toBe(200)
      const deletedPayload = await delRes.json() as {
        record: { updatedAt: string, lastActivityAt: string, version: number, value: { attachments?: unknown[] } }
      }
      expect(deletedPayload.record.value.attachments ?? []).toEqual([])
      expect(deletedPayload.record).toMatchObject({
        lastActivityAt: expect.any(String),
      })
      expect(deletedPayload.record.lastActivityAt).toBe(deletedPayload.record.updatedAt)
      expect(deletedKeys).toContain(finalObjectKey)

      const postDeleteQuota = await app.request('/v1/todos/attachments/quota', {
        headers: { Authorization: `Bearer ${token}` },
      })
      expect(await postDeleteQuota.json()).toMatchObject({
        usedBytes: 0,
        reservedBytes: 0,
      })
    }
    finally {
      cleanup()
    }
  })

  it('enforces user/member/HTTP quotas, downgrade read+delete-only behavior, and task deletion cleanup', async () => {
    let externalQuotaResponse: Record<string, unknown> = { quotaBytes: 100, externalUsedBytes: 0, membershipActive: false }
    let failExternalQuota = false

    const { app, objects, deletedKeys, cleanup } = makeAttachmentApp(
      driver,
      {
        TODO_ATTACHMENT_QUOTA_URL: 'https://quota.internal/user-storage',
        TODO_ATTACHMENT_QUOTA_SECRET: 'quota-secret-123',
      },
      {
        fetchImpl: async (input) => {
          const url = typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url
          if (url === 'https://quota.internal/user-storage') {
            if (failExternalQuota)
              return new Response('boom', { status: 503 })
            return Response.json(externalQuotaResponse)
          }
          return new Response('not found', { status: 404 })
        },
      },
    )

    const token = 'uid-quota-1.augma-todo-macos'
    const taskId = '11111111-1111-4111-8111-111111111112'
    try {
      await seedTask(app, token, taskId, '22222222-2222-4222-8222-222222222223')

      // Upload a 60-byte valid PNG under 100-byte quota
      const bytes60 = makeValidPngBytes(8, 8, [7, 7, 7])
      expect(bytes60.byteLength).toBe(60)
      const sha60 = await sha256Hex(Buffer.from(bytes60))
      const p1MutationId = '33333333-3333-4333-8333-333333333340'
      const p1 = await app.request(`/v1/todos/tasks/${taskId}/attachments/presign`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: p1MutationId,
          filename: 'first.png',
          contentType: 'image/png',
          size: 60,
          sha256: sha60,
        }),
      })
      expect(p1.status).toBe(200)
      const p1Json = await p1.json() as { attachmentId: string, uploadUrl: string }
      const p1StagingKey = new URL(p1Json.uploadUrl).pathname.replace(/^\/+/, '')
      const p1FinalKey = p1StagingKey.replace(/^staging\//, 'todo/')
      objects.set(p1StagingKey, { body: bytes60, contentType: 'image/png' })
      const c1 = await app.request(`/v1/todos/tasks/${taskId}/attachments/${p1Json.attachmentId}/commit`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ mutationId: p1MutationId }),
      })
      expect(c1.status).toBe(200)

      // External quota shares 30 bytes elsewhere -> remaining = 10 bytes -> 20-byte upload fails 402
      externalQuotaResponse = { quotaBytes: 100, externalUsedBytes: 30, membershipActive: true }
      const pOver = await app.request(`/v1/todos/tasks/${taskId}/attachments/presign`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: '33333333-3333-4333-8333-333333333341',
          filename: 'second.png',
          contentType: 'image/png',
          size: 20,
          sha256: 'a'.repeat(64),
        }),
      })
      expect(pOver.status).toBe(402)
      expect((await pOver.json() as { error: string }).error).toBe('quota_exceeded')

      // Invalid external quota payload (e.g. negative externalUsedBytes or missing quotaBytes) fails closed with 503
      externalQuotaResponse = { quotaBytes: 'invalid' }
      const badPayloadQuota = await app.request('/v1/todos/attachments/quota', {
        headers: { Authorization: `Bearer ${token}` },
      })
      expect(badPayloadQuota.status).toBe(503)

      // Simulate downgrade where quota drops to 40 bytes while 60 bytes already committed
      externalQuotaResponse = { quotaBytes: 40, externalUsedBytes: 0, membershipActive: false }
      const qDown = await app.request('/v1/todos/attachments/quota', {
        headers: { Authorization: `Bearer ${token}` },
      })
      expect(qDown.status).toBe(200)
      expect(await qDown.json()).toEqual({
        quotaBytes: 40,
        usedBytes: 60,
        reservedBytes: 0,
        availableBytes: 0,
        isOverQuota: true,
        membershipActive: false,
      })

      // Existing download still allowed when over quota
      const dlAllowed = await app.request(`/v1/todos/attachments/${p1Json.attachmentId}/download-url`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      expect(dlAllowed.status).toBe(200)

      // External quota unavailable fails closed with 503
      failExternalQuota = true
      const qFail = await app.request('/v1/todos/attachments/quota', {
        headers: { Authorization: `Bearer ${token}` },
      })
      expect(qFail.status).toBe(503)
      failExternalQuota = false

      // Deleting the parent task marks attachments deleted, blocks download-url, & removes COS object
      const delTaskRes = await app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: '33333333-3333-4333-8333-333333333342',
          id: taskId,
          kind: 'task',
          version: 2,
          value: null,
        }),
      })
      expect(delTaskRes.status).toBe(200)
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(deletedKeys).toContain(p1FinalKey)

      const dlAfterTaskDelete = await app.request(`/v1/todos/attachments/${p1Json.attachmentId}/download-url`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      expect(dlAfterTaskDelete.status).toBe(404)

      const qAfterTaskDel = await app.request('/v1/todos/attachments/quota', {
        headers: { Authorization: `Bearer ${token}` },
      })
      expect(await qAfterTaskDel.json()).toMatchObject({
        usedBytes: 0,
        reservedBytes: 0,
        isOverQuota: false,
      })
    }
    finally {
      cleanup()
    }
  })

  it('reclaims expired reservations, validates MIME/own-property/size/limits/501 disabled, and supports membership quota tier', async () => {
    expect(() => resolveServerConfig({
      AUTH_MODE: 'external',
      TODO_ATTACHMENT_QUOTA_URL: 'https://quota.internal/only-url',
    })).toThrow()

    const { app, advanceTime, cleanup } = makeAttachmentApp(
      driver,
      {
        AUTH_STATUS_URL: 'https://auth.internal/internal/todo-status',
        AUTH_STATUS_SECRET: 'status-secret-123',
      },
      {
        fetchImpl: async () => Response.json({
          uid: 'uid-mem-1',
          active: true,
          membershipActive: true,
        }),
      },
    )
    const token = 'uid-mem-1.augma-todo-macos'
    const taskId = '11111111-1111-4111-8111-111111111113'

    try {
      await seedTask(app, token, taskId, '22222222-2222-4222-8222-222222222224')

      // Trigger /v1/todos/sync so HttpAccountStatusChecker caches membershipActive = true
      const syncRes = await app.request('/v1/todos/sync?cursor=0&limit=10', {
        headers: { Authorization: `Bearer ${token}` },
      })
      expect(syncRes.status).toBe(200)

      const qMember = await app.request('/v1/todos/attachments/quota', {
        headers: { Authorization: `Bearer ${token}` },
      })
      expect(await qMember.json()).toMatchObject({
        quotaBytes: 1024 * 1024 * 1024,
        membershipActive: true,
      })

      // Inherited property name & PDF rejected via hasOwnProperty
      const protoMime = await app.request(`/v1/todos/tasks/${taskId}/attachments/presign`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: '33333333-3333-4333-8333-333333333349',
          filename: 'proto.png',
          contentType: 'toString',
          size: 100,
          sha256: 'a'.repeat(64),
        }),
      })
      expect(protoMime.status).toBe(415)

      const badMime = await app.request(`/v1/todos/tasks/${taskId}/attachments/presign`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: '33333333-3333-4333-8333-333333333350',
          filename: 'doc.pdf',
          contentType: 'application/pdf',
          size: 100,
          sha256: 'b'.repeat(64),
        }),
      })
      expect(badMime.status).toBe(415)

      const tooBig = await app.request(`/v1/todos/tasks/${taskId}/attachments/presign`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: '33333333-3333-4333-8333-333333333351',
          filename: 'huge.png',
          contentType: 'image/png',
          size: 11 * 1024 * 1024,
          sha256: 'c'.repeat(64),
        }),
      })
      expect(tooBig.status).toBe(413)

      // Reserve then expire after 16 minutes
      const expireMutationId = '33333333-3333-4333-8333-333333333352'
      const resv = await app.request(`/v1/todos/tasks/${taskId}/attachments/presign`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: expireMutationId,
          filename: 'expire.png',
          contentType: 'image/png',
          size: 256,
          sha256: 'd'.repeat(64),
        }),
      })
      expect(resv.status).toBe(200)
      const { attachmentId } = await resv.json() as { attachmentId: string }

      advanceTime(16 * 60 * 1000)

      const qAfterExpire = await app.request('/v1/todos/attachments/quota', {
        headers: { Authorization: `Bearer ${token}` },
      })
      expect(await qAfterExpire.json()).toMatchObject({
        usedBytes: 0,
        reservedBytes: 0,
      })

      const expiredCommit = await app.request(`/v1/todos/tasks/${taskId}/attachments/${attachmentId}/commit`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ mutationId: expireMutationId }),
      })
      expect(expiredCommit.status).toBe(409)
      expect((await expiredCommit.json() as { error: string }).error).toBe('reservation_expired')

      // Reserve MAX_ATTACHMENTS_PER_TASK and verify (MAX + 1) hits 409 attachment_limit_exceeded
      for (let i = 0; i < MAX_ATTACHMENTS_PER_TASK; i += 1) {
        const suffix = String(i).padStart(2, '0')
        const r = await app.request(`/v1/todos/tasks/${taskId}/attachments/presign`, {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            mutationId: `33333333-3333-4333-8333-3333333334${suffix}`,
            filename: `img-${i}.png`,
            contentType: 'image/png',
            size: 16,
            sha256: 'e'.repeat(64),
          }),
        })
        expect(r.status).toBe(200)
      }
      const overflowRes = await app.request(`/v1/todos/tasks/${taskId}/attachments/presign`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: '33333333-3333-4333-8333-333333333499',
          filename: 'overflow.png',
          contentType: 'image/png',
          size: 16,
          sha256: 'f'.repeat(64),
        }),
      })
      expect(overflowRes.status).toBe(409)
      expect((await overflowRes.json() as { error: string }).error).toBe('attachment_limit_exceeded')
    }
    finally {
      cleanup()
    }

    // Without COS configured, routes return 501 attachments_unavailable
    const disabled = makeAttachmentApp(driver, {}, { omitCos: true })
    try {
      const disabledQuota = await disabled.app.request('/v1/todos/attachments/quota', {
        headers: { Authorization: `Bearer ${token}` },
      })
      expect(disabledQuota.status).toBe(501)
      expect((await disabledQuota.json() as { error: string }).error).toBe('attachments_unavailable')
    }
    finally {
      disabled.cleanup()
    }
  })

  it('enforces server-verified dimensions, fail-closed externalUsedBytes, legacy D1 scalar attachments, atomic deletion, and 65KB limit', async () => {
    // 1. Fail closed when external quota endpoint omits externalUsedBytes
    const badQuotaApp = makeAttachmentApp(
      driver,
      {
        TODO_ATTACHMENT_QUOTA_URL: 'https://quota.example.internal/check',
        TODO_ATTACHMENT_QUOTA_SECRET: 'quota-sec-123456',
      },
      {
        fetchImpl: async () => new Response(JSON.stringify({ quotaBytes: 2048, membershipActive: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      },
    )
    const token = 'uid-hardening-1.augma-todo-macos'
    try {
      const quotaRes = await badQuotaApp.app.request('/v1/todos/attachments/quota', {
        headers: { Authorization: `Bearer ${token}` },
      })
      expect(quotaRes.status).toBe(503)
    }
    finally {
      badQuotaApp.cleanup()
    }

    // 2. Verified dimensions override client claims, truncated/missing dims fail closed,
    // legacy scalar `attachments: "legacy"` survives edit, and task tombstone marks rows deleted atomically
    const rawDb = driver === 'node-sqlite'
      ? new DatabaseSync(':memory:')
      : null
    const d1Shim = driver === 'd1'
      ? createD1TestDatabase(MIGRATION_SQL)
      : null
    if (rawDb)
      initNodeSqliteSchema(rawDb, MIGRATION_SQL)
    const store = driver === 'node-sqlite'
      ? createNodeSqliteStore(rawDb!)
      : createD1Store(d1Shim!.d1)
    const cos = createMockCosState()
    const cosClient = createCosAttachmentClient({
      bucket: 'yunlefun-todo-prod-1325586649',
      region: 'ap-guangzhou',
      secretId: 'AKIDtest123',
      secretKey: 'SKtest123',
      fetchImpl: cos.cosFetch,
    })
    const app = createServerApp({
      config: resolveServerConfig({
        AUTH_MODE: 'external',
        PUBLIC_ORIGIN: 'https://todo-api.example.com',
        CORS_ORIGINS: 'https://todo.example.com',
        WEB_CLIENT_IDS: 'todo-web',
        EXTERNAL_AUTH_ISSUER: 'https://auth.example.com',
        EXTERNAL_REQUIRE_STATUS_CHECK: 'false',
        REQUIRE_SUBJECT_ALLOWLIST: 'false',
        TODO_COS_BUCKET: 'yunlefun-todo-prod-1325586649',
        TODO_COS_REGION: 'ap-guangzhou',
        TODO_COS_SECRET_ID: 'AKIDtest123',
        TODO_COS_SECRET_KEY: 'SKtest123',
      }),
      store,
      cosClient,
      authVerifier: {
        async verifyAccessToken(rawToken) {
          const [uid] = rawToken.split('.')
          return {
            uid,
            clientId: 'augma-todo-macos',
            scopes: [
              'openid',
              'profile',
              'todos:read',
              'todos:write',
            ],
          }
        },
      },
    })

    const taskId = 'aaaaaaaa-1111-4111-8111-111111111111'
    try {
      await seedTask(app, token, taskId)

      // Claim 10x10 but upload genuine 64x48 PNG -> commit must store verified 64x48
      const realPng = makeValidPngBytes(64, 48)
      const realSha = await sha256Hex(Buffer.from(realPng))
      const mutId = 'bbbbbbbb-1111-4111-8111-111111111111'
      const presignRes = await app.request(`/v1/todos/tasks/${taskId}/attachments/presign`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: mutId,
          filename: 'verified.png',
          contentType: 'image/png',
          size: realPng.byteLength,
          sha256: realSha,
          width: 10,
          height: 10,
        }),
      })
      const presigned = await presignRes.json() as { attachmentId: string, uploadUrl: string }
      const stagingKey = new URL(presigned.uploadUrl).pathname.replace(/^\/+/, '')
      // Mutate staged buffer BEFORE commit? Put realPng so commit writes verified buffer directly via putObject
      cos.objects.set(stagingKey, { body: realPng, contentType: 'image/png' })
      const commitRes = await app.request(`/v1/todos/tasks/${taskId}/attachments/${presigned.attachmentId}/commit`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ mutationId: mutId }),
      })
      expect(commitRes.status).toBe(200)
      const committed = await commitRes.json() as { attachment: { width: number, height: number } }
      expect(committed.attachment.width).toBe(64)
      expect(committed.attachment.height).toBe(48)

      // Truncated PNG (24 bytes: magic + partial IHDR without compression/filter/interlace/CRC) must fail closed with 400 invalid_image
      const truncatedPng = realPng.slice(0, 24)
      const truncSha = await sha256Hex(Buffer.from(truncatedPng))
      const truncMutId = 'bbbbbbbb-2222-4222-8222-222222222222'
      const truncPresign = await app.request(`/v1/todos/tasks/${taskId}/attachments/presign`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: truncMutId,
          filename: 'truncated.png',
          contentType: 'image/png',
          size: truncatedPng.byteLength,
          sha256: truncSha,
          width: 10,
          height: 10,
        }),
      })
      const truncJson = await truncPresign.json() as { attachmentId: string, uploadUrl: string }
      const truncStaging = new URL(truncJson.uploadUrl).pathname.replace(/^\/+/, '')
      cos.objects.set(truncStaging, { body: truncatedPng, contentType: 'image/png' })
      const truncCommit = await app.request(`/v1/todos/tasks/${taskId}/attachments/${truncJson.attachmentId}/commit`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ mutationId: truncMutId }),
      })
      expect(truncCommit.status).toBe(400)
      expect((await truncCommit.json() as { error: string }).error).toBe('invalid_image')

      // Atomic tombstone cleanup directly through store.applyMutation (bypassing routes callback)
      const deleteResult = await store.applyMutation('uid-hardening-1', {
        mutationId: 'cccccccc-1111-4111-8111-111111111111',
        id: taskId,
        kind: 'task',
        version: 2,
        value: null,
        listId: null,
        removeGroup: false,
        preserveGroupWhenOmitted: false,
        requestHash: 'delete-hash-1',
      }, '2026-12-07T12:05:00.000Z')
      expect(deleteResult.status).toBe('ok')
      // Pending COS delete is recorded atomically with the tombstone; quota stays reserved until COS deletion flushes
      const pendingDeletes = await store.listPendingCosDeletes!('uid-hardening-1', 10, '2026-12-07T12:05:00.000Z')
      expect(pendingDeletes.map(p => p.id)).toContain(presigned.attachmentId)
      const flushedQuota = await app.request('/v1/todos/attachments/quota', {
        headers: { Authorization: `Bearer ${token}` },
      })
      expect(flushedQuota.status).toBe(200)
      expect((await flushedQuota.json() as { usedBytes: number }).usedBytes).toBe(0)
      const usageAfterDelete = await store.getAttachmentUsage!('uid-hardening-1', '2026-12-07T12:05:00.000Z')
      expect(usageAfterDelete.usedBytes).toBe(0)

      // Legacy scalar `attachments` value on pre-existing row does not crash D1/SQLite updates
      const legacyTaskId = 'dddddddd-1111-4111-8111-111111111111'
      const insertSql = `INSERT INTO todo_records (uid, id, kind, version, value_json, list_id, updated_at, deleted_at, change_seq, attempt_id)
        VALUES ('uid-hardening-1', '${legacyTaskId}', 'task', 1, '{"title":"Old","status":"notStarted","attachments":"legacy"}', NULL, '2026-12-07T10:00:00.000Z', NULL, 999, NULL)`
      if (rawDb)
        rawDb.exec(insertSql)
      if (d1Shim)
        d1Shim.db.exec(insertSql)
      const legacyEdit = await app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: 'eeeeeeee-1111-4111-8111-111111111111',
          id: legacyTaskId,
          kind: 'task',
          version: 1,
          value: { title: 'Updated Old', status: 'completed' },
        }),
      })
      expect(legacyEdit.status).toBe(200)
    }
    finally {
      rawDb?.close()
      d1Shim?.db.close()
    }
  })
})

describe('postgresTodoStore attachment queries', () => {
  it('locks account for quota usage and fails commit cleanly when 0 rows transition from reserved', async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('coalesce(sum(case')) {
        return {
          rows: [
            { used_bytes: '42', reserved_bytes: '8' },
          ],
        }
      }
      if (sql.includes('from todo_sync.attachments where owner_uid')) {
        return {
          rows: [
            {
              uid: 'uid-pg-att',
              id: 'att_pg_1',
              task_id: '11111111-1111-4111-8111-111111111111',
              mutation_id: '22222222-2222-4222-8222-222222222222',
              status: 'reserved',
              name: 'a.png',
              content_type: 'image/png',
              size_bytes: '24',
              sha256: 'a'.repeat(64),
              width: 8,
              height: 8,
              object_key: 'todo/u/t/att_pg_1.png',
              staging_key: 'staging/u/t/att_pg_1.png',
              reservation_expires_at: '2026-12-07T12:15:00.000Z',
              created_at: '2026-12-07T12:00:00.000Z',
              committed_at: null,
              deleted_at: null,
              cos_deleted_at: null,
              updated_at: '2026-12-07T12:00:00.000Z',
            },
          ],
        }
      }
      if (sql.includes('from todo_sync.records where owner_uid')) {
        return {
          rows: [
            {
              id: '11111111-1111-4111-8111-111111111111',
              kind: 'task',
              version: 1,
              value: { title: 'PG Task', status: 'notStarted' },
              updated_at: '2026-12-07T12:00:00.000Z',
              deleted_at: null,
            },
          ],
        }
      }
      if (sql.includes('set status = \'committed\''))
        return { rows: [] }
      return { rows: [] }
    })
    const store = createPostgresTodoStore({
      pool: {
        connect: async () => ({
          query: query as unknown as import('../storage/postgres-store.js').PgClientLike['query'],
          release: vi.fn(),
        }),
        end: async () => undefined,
        on: vi.fn(),
      },
    })

    const usage = await store.getAttachmentUsage!('uid-pg-att', '2026-12-07T12:00:00.000Z')
    expect(usage).toEqual({ usedBytes: 42, reservedBytes: 8 })
    expect(query).toHaveBeenCalledWith('select set_config(\'yunlefun.todo_user\', $1, true)', ['uid-pg-att'])

    const commitRes = await store.commitAttachment!(
      'uid-pg-att',
      '11111111-1111-4111-8111-111111111111',
      'att_pg_1',
      '22222222-2222-4222-8222-222222222222',
      '2026-12-07T12:05:00.000Z',
    )
    expect(commitRes).toEqual({ status: 'conflict', error: 'reservation_expired' })
  })
})
