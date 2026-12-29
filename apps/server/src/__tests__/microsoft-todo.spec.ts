import { Buffer } from 'node:buffer'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { createServerApp } from '../app.js'
import { createCosAttachmentClient } from '../attachments/cos-client.js'
import { resolveServerConfig } from '../config.js'
import { decryptSecret, encryptSecret, sha256Hex } from '../crypto.js'
import {
  buildServerIncrementalImportPlan,
  isExistingMicrosoftTask,
  MS_TODO_UUID_NAMESPACE,
  repairMicrosoftTimestampsWithToken,
  resolveMicrosoftTaskSlot,
  sortMicrosoftChecklistItems,
  transferMicrosoftAttachmentsWithToken,
  uuidv5,
} from '../integrations/microsoft-todo.js'
import { createNodeSqliteStore, initNodeSqliteSchema } from '../storage/node-sqlite-store.js'

const MIGRATION_0001 = readFileSync(
  fileURLToPath(new URL('../../migrations/0001_init.sql', import.meta.url).href),
  'utf8',
)
const MIGRATION_0002 = readFileSync(
  fileURLToPath(new URL('../../migrations/0002_integrations.sql', import.meta.url).href),
  'utf8',
)
const MIGRATION_0003 = readFileSync(
  fileURLToPath(new URL('../../migrations/0003_microsoft_todo.sql', import.meta.url).href),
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
const MIGRATION_SQL = `${MIGRATION_0001}\n\n${MIGRATION_0002}\n\n${MIGRATION_0003}\n\n${MIGRATION_0004}\n\n${MIGRATION_0012}\n\n${MIGRATION_0013}`

const TEST_ENCRYPTION_KEY = 'test-ms-todo-encryption-secret-32bytes-minimum!'

function createAuthVerifier() {
  return {
    async verifyAccessToken(token: string) {
      const [uid, clientId = 'augma-todo-macos'] = token.split('.')
      return {
        uid,
        clientId,
        scopes: [
          'openid',
          'profile',
          'todos:read',
          'todos:write',
        ],
      }
    },
  }
}

describe('server Microsoft To Do integration', () => {
  it('encrypts and decrypts refresh tokens with AES-256-GCM bound to user UID AAD', async () => {
    const encrypted = await encryptSecret('ms-refresh-secret-value', TEST_ENCRYPTION_KEY, 'uid-1')
    expect(encrypted.startsWith('v1$')).toBe(true)
    expect(encrypted).not.toContain('ms-refresh-secret-value')

    expect(await decryptSecret(encrypted, TEST_ENCRYPTION_KEY, 'uid-1')).toBe('ms-refresh-secret-value')
    expect(await decryptSecret(encrypted, TEST_ENCRYPTION_KEY, 'uid-2')).toBeNull()
    expect(await decryptSecret(`${encrypted}tamper`, TEST_ENCRYPTION_KEY, 'uid-1')).toBeNull()
  })

  it('derives default Microsoft callback URL from todoResource in external auth mode', () => {
    const defaultExternal = resolveServerConfig({ AUTH_MODE: 'external' })
    expect(defaultExternal.msTodoCallbackUrl).toBe('https://todo-api.yunle.fun/v1/integrations/microsoft-todo/callback')

    const customResource = resolveServerConfig({
      AUTH_MODE: 'external',
      TODO_RESOURCE: 'https://api.example.com',
    })
    expect(customResource.msTodoCallbackUrl).toBe('https://api.example.com/v1/integrations/microsoft-todo/callback')

    const explicitPublicOrigin = resolveServerConfig({
      AUTH_MODE: 'external',
      TODO_RESOURCE: 'https://api.example.com',
      PUBLIC_ORIGIN: 'https://pub.example.com',
    })
    expect(explicitPublicOrigin.msTodoCallbackUrl).toBe('https://pub.example.com/v1/integrations/microsoft-todo/callback')

    const explicitCallback = resolveServerConfig({
      AUTH_MODE: 'external',
      TODO_RESOURCE: 'https://api.example.com',
      PUBLIC_ORIGIN: 'https://pub.example.com',
      MS_TODO_CALLBACK_URL: 'https://override.example.com/ms/cb',
    })
    expect(explicitCallback.msTodoCallbackUrl).toBe('https://override.example.com/ms/cb')
  })

  it('reports enabled=false and returns 501 when Microsoft credentials are not configured', async () => {
    const db = new DatabaseSync(':memory:')
    initNodeSqliteSchema(db, MIGRATION_SQL)
    const store = createNodeSqliteStore(db)
    const config = resolveServerConfig({
      AUTH_MODE: 'external',
      PUBLIC_ORIGIN: 'https://todo-api.example.com',
      CORS_ORIGINS: 'https://todo.example.com',
    })
    const app = createServerApp({
      config,
      store,
      authVerifier: createAuthVerifier(),
    })

    try {
      const statusRes = await app.request('/v1/integrations/microsoft-todo/status', {
        headers: { Authorization: 'Bearer uid_disabled_user.todo-web' },
      })
      expect(statusRes.status).toBe(200)
      expect(await statusRes.json()).toEqual({
        enabled: false,
        connected: false,
        includeCompleted: false,
        connectedAt: null,
        lastSyncedAt: null,
        lastSyncSummary: null,
      })

      const syncRes = await app.request('/v1/integrations/microsoft-todo/sync', {
        method: 'POST',
        headers: { Authorization: 'Bearer uid_disabled_user.todo-web' },
      })
      expect(syncRes.status).toBe(501)
      expect((await syncRes.json() as { error: string }).error).toBe('microsoft_integration_unavailable')
    }
    finally {
      db.close()
    }
  })

  it('supports OAuth connect, callback, incremental sync with rotation, preferences, and disconnect', async () => {
    const db = new DatabaseSync(':memory:')
    initNodeSqliteSchema(db, MIGRATION_SQL)
    const store = createNodeSqliteStore(db)
    const config = resolveServerConfig({
      AUTH_MODE: 'external',
      PUBLIC_ORIGIN: 'https://todo-api.example.com',
      CORS_ORIGINS: 'https://todo.example.com',
      MS_TODO_CLIENT_ID: 'ms-client-id-1',
      MS_TODO_CLIENT_SECRET: 'ms-client-secret-1',
      MS_TODO_TOKEN_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
    })

    const existingTaskId = await uuidv5(MS_TODO_UUID_NAMESPACE, 'ms-todo:task:ms-existing')
    const deletedTaskId = await uuidv5(MS_TODO_UUID_NAMESPACE, 'ms-todo:task:ms-deleted')
    const newTaskId = await uuidv5(MS_TODO_UUID_NAMESPACE, 'ms-todo:task:ms-new-1')
    const secondTaskId = await uuidv5(MS_TODO_UUID_NAMESPACE, 'ms-todo:task:ms-new-2')
    const doneTaskId = await uuidv5(MS_TODO_UUID_NAMESPACE, 'ms-todo:task:ms-done')

    let phase: 'initial' | 'second' | 'with-completed' | 'revoked' = 'initial'

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url === 'https://login.microsoftonline.com/common/oauth2/v2.0/token') {
        const body = new URLSearchParams(String(init?.body ?? ''))
        expect(body.get('client_secret')).toBe('ms-client-secret-1')
        if (phase === 'revoked') {
          return Response.json({ error: 'invalid_grant', error_description: 'Revoked' }, { status: 400 })
        }
        if (body.get('grant_type') === 'authorization_code') {
          return Response.json({
            token_type: 'Bearer',
            access_token: 'ms-access-1',
            refresh_token: 'ms-refresh-1',
            expires_in: 3600,
          })
        }
        if (body.get('grant_type') === 'refresh_token') {
          expect(['ms-refresh-1', 'ms-refresh-2']).toContain(body.get('refresh_token'))
          return Response.json({
            token_type: 'Bearer',
            access_token: 'ms-access-2',
            refresh_token: 'ms-refresh-2',
            expires_in: 3600,
          })
        }
      }
      if (url === 'https://graph.microsoft.com/v1.0/me/todo/lists') {
        return Response.json({
          value: [
            { id: 'ms-inbox', displayName: 'Tasks', wellknownListName: 'defaultList' },
            { id: 'ms-work', displayName: '工作清单' },
          ],
        })
      }
      if (url.includes('/lists/ms-inbox/tasks')) {
        const tasks = [
          {
            id: 'ms-existing',
            title: '已有任务',
            status: 'notStarted',
            checklistItems: [],
            linkedResources: [],
          },
          {
            id: 'ms-deleted',
            title: '已删除任务',
            status: 'notStarted',
            checklistItems: [],
            linkedResources: [],
          },
          {
            id: 'ms-new-1',
            title: '微软第一条新增',
            status: 'notStarted',
            importance: 'high',
            checklistItems: [],
            linkedResources: [],
          },
          {
            id: 'ms-done',
            title: '微软已完成任务',
            status: 'completed',
            checklistItems: [],
            linkedResources: [],
          },
        ]
        if (phase === 'second' || phase === 'with-completed') {
          tasks.push({
            id: 'ms-new-2',
            title: '微软第二条新增',
            status: 'notStarted',
            importance: 'normal',
            checklistItems: [],
            linkedResources: [],
          })
        }
        return Response.json({ value: tasks })
      }
      if (url.includes('/lists/ms-work/tasks')) {
        return Response.json({
          value: [
            {
              id: 'ms-work-done',
              title: '只有已完成任务的清单',
              status: 'completed',
              checklistItems: [],
              linkedResources: [],
            },
          ],
        })
      }
      return Response.json({}, { status: 404 })
    }

    let nowMs = 1_765_000_000_000
    const app = createServerApp({
      config,
      store,
      authVerifier: createAuthVerifier(),
      fetchImpl: mockFetch,
      now: () => nowMs,
    })

    try {
      // Seed 1 existing task + 1 deleted tombstone in uid_test_primary_1
      await store.applyMutation('uid_test_primary_1', {
        mutationId: '10000000-0000-4000-8000-000000000001',
        id: existingTaskId,
        kind: 'task',
        version: 0,
        value: { title: '已有任务', status: 'notStarted' },
        removeGroup: false,
        listId: null,
        requestHash: 'seed-1',
        preserveGroupWhenOmitted: false,
      })
      await store.applyMutation('uid_test_primary_1', {
        mutationId: '10000000-0000-4000-8000-000000000002',
        id: deletedTaskId,
        kind: 'task',
        version: 0,
        value: { title: '待删任务', status: 'notStarted' },
        removeGroup: false,
        listId: null,
        requestHash: 'seed-2',
        preserveGroupWhenOmitted: false,
      })
      await store.applyMutation('uid_test_primary_1', {
        mutationId: '10000000-0000-4000-8000-000000000003',
        id: deletedTaskId,
        kind: 'task',
        version: 1,
        value: null,
        removeGroup: false,
        listId: null,
        requestHash: 'seed-3',
        preserveGroupWhenOmitted: false,
      })

      // Reject untrusted returnTo
      const badConnect = await app.request('/v1/integrations/microsoft-todo/connect', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer uid_test_primary_1.todo-web', 'Content-Type': 'application/json' },
        body: JSON.stringify({ returnTo: 'https://evil.example.com/' }),
      })
      expect(badConnect.status).toBe(400)

      // Connect without returnTo (e.g. Augma native client)
      const connectRes = await app.request('/v1/integrations/microsoft-todo/connect', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer uid_test_primary_1.augma-todo-macos', 'Content-Type': 'application/json' },
        body: JSON.stringify({ includeCompleted: false, autoSync: true }),
      })
      expect(connectRes.status).toBe(200)
      const { authorizeUrl } = await connectRes.json() as { authorizeUrl: string }
      const state = new URL(authorizeUrl).searchParams.get('state')!
      expect(state).toBeTruthy()

      // Callback exchanges code, encrypts refresh token, runs autoSync, renders HTML completion page
      const callbackRes = await app.request(`/v1/integrations/microsoft-todo/callback?code=ms-code-1&state=${encodeURIComponent(state)}`)
      expect(callbackRes.status).toBe(200)
      const html = await callbackRes.text()
      expect(html).toContain('微软 To Do 绑定并同步成功')
      expect(html).toContain('1 条新增待办')

      // Check persisted status
      const statusRes = await app.request('/v1/integrations/microsoft-todo/status', {
        headers: { Authorization: 'Bearer uid_test_primary_1.augma-todo-macos' },
      })
      expect(statusRes.status).toBe(200)
      expect(await statusRes.json()).toMatchObject({
        enabled: true,
        connected: true,
        includeCompleted: false,
        lastSyncSummary: {
          newLists: 0, // empty work list skipped
          newTasks: 1,
          skippedDuplicates: 2,
          filteredCompleted: 2,
        },
      })

      // Second sync from Augma pulls only ms-new-2
      nowMs += 60_000
      phase = 'second'
      const syncRes = await app.request('/v1/integrations/microsoft-todo/sync', {
        method: 'POST',
        headers: { Authorization: 'Bearer uid_test_primary_1.augma-todo-macos' },
      })
      expect(syncRes.status).toBe(200)
      expect(await syncRes.json()).toMatchObject({
        newLists: 0,
        newTasks: 1,
        skippedDuplicates: 3,
      })

      // Client sync pull receives the newly added tasks
      const todoSyncRes = await app.request('/v1/todos/sync?cursor=0&limit=100', {
        headers: { Authorization: 'Bearer uid_test_primary_1.augma-todo-macos' },
      })
      const todoPage = await todoSyncRes.json() as { records: Array<{ id: string }> }
      expect(todoPage.records.some(r => r.id === newTaskId)).toBe(true)
      expect(todoPage.records.some(r => r.id === secondTaskId)).toBe(true)
      expect(todoPage.records.some(r => r.id === doneTaskId)).toBe(false)

      // Update preference to includeCompleted = true -> sync pulls completed tasks
      const prefRes = await app.request('/v1/integrations/microsoft-todo/preferences', {
        method: 'PATCH',
        headers: { 'Authorization': 'Bearer uid_test_primary_1.todo-web', 'Content-Type': 'application/json' },
        body: JSON.stringify({ includeCompleted: true }),
      })
      expect(prefRes.status).toBe(200)
      expect((await prefRes.json() as { includeCompleted: boolean }).includeCompleted).toBe(true)

      phase = 'with-completed'
      const syncWithDone = await app.request('/v1/integrations/microsoft-todo/sync', {
        method: 'POST',
        headers: { Authorization: 'Bearer uid_test_primary_1.augma-todo-macos' },
      })
      expect(syncWithDone.status).toBe(200)
      expect((await syncWithDone.json() as { newLists: number, newTasks: number })).toMatchObject({
        newLists: 1,
        newTasks: 2,
      })

      // Revoked token clears stored refresh token and returns 409 microsoft_reauth_required
      phase = 'revoked'
      const revokedSync = await app.request('/v1/integrations/microsoft-todo/sync', {
        method: 'POST',
        headers: { Authorization: 'Bearer uid_test_primary_1.augma-todo-macos' },
      })
      expect(revokedSync.status).toBe(409)
      expect((await revokedSync.json() as { error: string }).error).toBe('microsoft_reauth_required')

      // Re-connect with returnTo redirects back with ms_sync query params
      phase = 'second'
      const webConnect = await app.request('/v1/integrations/microsoft-todo/connect', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer uid_test_primary_1.todo-web', 'Content-Type': 'application/json' },
        body: JSON.stringify({ returnTo: 'https://todo.example.com/', includeCompleted: false }),
      })
      const { authorizeUrl: webAuthUrl } = await webConnect.json() as { authorizeUrl: string }
      const webState = new URL(webAuthUrl).searchParams.get('state')!
      const webCallback = await app.request(`/v1/integrations/microsoft-todo/callback?code=ms-code-2&state=${encodeURIComponent(webState)}`)
      expect(webCallback.status).toBe(302)
      expect(webCallback.headers.get('location')).toBe('https://todo.example.com/?ms_sync=ok&ms_tasks=0&ms_lists=0')

      // Disconnect deletes connection
      const delRes = await app.request('/v1/integrations/microsoft-todo', {
        method: 'DELETE',
        headers: { Authorization: 'Bearer uid_test_primary_1.augma-todo-macos' },
      })
      expect(delRes.status).toBe(200)
      const afterDelSync = await app.request('/v1/integrations/microsoft-todo/sync', {
        method: 'POST',
        headers: { Authorization: 'Bearer uid_test_primary_1.augma-todo-macos' },
      })
      expect(afterDelSync.status).toBe(409)
      expect((await afterDelSync.json() as { error: string }).error).toBe('microsoft_not_connected')
    }
    finally {
      db.close()
    }
  })

  it('imports Microsoft To Do attachments via Graph $value, enforces quota, and resumes without resurrecting deleted files', async () => {
    const db = new DatabaseSync(':memory:')
    initNodeSqliteSchema(db, MIGRATION_SQL)
    const store = createNodeSqliteStore(db)
    const cosObjects = new Map<string, { body: Uint8Array, contentType: string }>()

    const pngBytes = Buffer.from([
      0x89,
      0x50,
      0x4E,
      0x47,
      0x0D,
      0x0A,
      0x1A,
      0x0A,
      0x00,
      0x00,
      0x00,
      0x0D,
      0x49,
      0x48,
      0x44,
      0x52,
      0x00,
      0x00,
      0x00,
      0x0C,
      0x00,
      0x00,
      0x00,
      0x0A,
      0x08,
      0x06,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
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
      0x82,
    ])
    const expectedSha = await sha256Hex(pngBytes)
    const secondPngBytes = Buffer.concat([
      pngBytes,
      Buffer.alloc(15, 5),
    ]) // 60 bytes
    const secondSha = await sha256Hex(secondPngBytes)
    let dynamicQuotaBytes = 50

    const config = resolveServerConfig({
      AUTH_MODE: 'external',
      PUBLIC_ORIGIN: 'https://todo-api.example.com',
      CORS_ORIGINS: 'https://todo.example.com',
      MS_TODO_CLIENT_ID: 'ms-client-id',
      MS_TODO_CLIENT_SECRET: 'ms-client-secret',
      MS_TODO_TOKEN_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
      TODO_COS_BUCKET: 'yunlefun-todo-prod-1325586649',
      TODO_COS_REGION: 'ap-guangzhou',
      TODO_COS_SECRET_ID: 'cos-id',
      TODO_COS_SECRET_KEY: 'cos-key',
    })

    const cosClient = createCosAttachmentClient({
      bucket: config.attachmentCosBucket,
      region: config.attachmentCosRegion,
      secretId: config.attachmentCosSecretId,
      secretKey: config.attachmentCosSecretKey,
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string'
          ? new URL(input)
          : input instanceof URL
            ? input
            : new URL(input.url)
        const key = decodeURIComponent(url.pathname.replace(/^\/+/, ''))
        const method = (init?.method ?? 'GET').toUpperCase()
        if (method === 'PUT') {
          const raw = init?.body instanceof Uint8Array
            ? init.body
            : new Uint8Array(0)
          cosObjects.set(key, {
            body: new Uint8Array(raw),
            contentType: new Headers(init?.headers).get('Content-Type') ?? 'application/octet-stream',
          })
          return new Response(null, { status: 200 })
        }
        if (method === 'HEAD') {
          const found = cosObjects.get(key)
          return found
            ? new Response(null, {
                status: 200,
                headers: {
                  'Content-Length': String(found.body.byteLength),
                },
              })
            : new Response(null, { status: 404 })
        }
        if (method === 'DELETE') {
          cosObjects.delete(key)
          return new Response(null, { status: 204 })
        }
        return new Response(null, { status: 204 })
      },
    })

    const mockGraphFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url
      if (url === 'https://login.microsoftonline.com/common/oauth2/v2.0/token') {
        return Response.json({
          token_type: 'Bearer',
          expires_in: 3600,
          access_token: 'ms-access-att',
          refresh_token: 'ms-refresh-att',
        })
      }
      if (url === 'https://graph.microsoft.com/v1.0/me/todo/lists') {
        return Response.json({
          value: [
            { id: 'ms-att-list', displayName: '带图清单' },
          ],
        })
      }
      if (url.includes('/lists/ms-att-list/tasks?')) {
        return Response.json({
          value: [
            {
              id: 'ms-att-task',
              title: '带附件的任务',
              status: 'notStarted',
              hasAttachments: true,
              checklistItems: [],
              linkedResources: [],
            },
          ],
        })
      }
      if (url.endsWith('/lists/ms-att-list/tasks/ms-att-task/attachments')) {
        return Response.json({
          value: [
            {
              '@odata.type': '#microsoft.graph.taskFileAttachment',
              'id': 'att-ok',
              'name': 'photo.png',
              'contentType': null,
              'size': pngBytes.byteLength,
            },
            {
              '@odata.type': '#microsoft.graph.taskFileAttachment',
              'id': 'att-pdf',
              'name': 'manual.pdf',
              'contentType': 'application/pdf',
              'size': 8,
            },
            {
              '@odata.type': '#microsoft.graph.taskFileAttachment',
              'id': 'att-over',
              'name': 'too-large-quota.png',
              'contentType': 'image/png',
              'size': secondPngBytes.byteLength,
            },
          ],
        })
      }
      if (url.endsWith('/attachments/att-ok/$value')) {
        return new Response(pngBytes, {
          status: 200,
          headers: { 'Content-Type': 'image/png' },
        })
      }
      if (url.endsWith('/attachments/att-over/$value')) {
        return new Response(secondPngBytes, {
          status: 200,
          headers: { 'Content-Type': 'image/png' },
        })
      }
      return Response.json({}, { status: 404 })
    }

    const app = createServerApp({
      config,
      store,
      cosClient,
      quotaResolver: async () => ({
        quotaBytes: dynamicQuotaBytes,
        externalUsedBytes: 0,
        membershipActive: false,
        source: 'fixed',
      }),
      authVerifier: createAuthVerifier(),
      fetchImpl: mockGraphFetch,
    })

    try {
      const uid = 'uid_ms_att_1'
      await store.upsertMicrosoftConnection({
        uid,
        encryptedRefreshToken: await encryptSecret('seed-refresh', TEST_ENCRYPTION_KEY, uid),
        includeCompleted: false,
        listIdMapping: {},
        connectedAt: '2026-12-07T00:00:00.000Z',
        lastSyncedAt: null,
        lastSyncSummary: null,
        updatedAt: '2026-12-07T00:00:00.000Z',
      })

      const syncRes = await app.request('/v1/integrations/microsoft-todo/sync', {
        method: 'POST',
        headers: { Authorization: `Bearer ${uid}.augma-todo-macos` },
      })
      expect(syncRes.status).toBe(200)
      const summary = await syncRes.json() as {
        newLists: number
        newTasks: number
        importedAttachments?: number
        skippedAttachments?: number
      }
      expect(summary.newLists).toBe(1)
      expect(summary.newTasks).toBe(1)
      expect(summary.importedAttachments).toBe(1)
      expect(summary.skippedAttachments).toBe(2)

      const pullRes = await app.request('/v1/todos/sync?cursor=0&limit=50', {
        headers: { Authorization: `Bearer ${uid}.augma-todo-macos` },
      })
      const pull = await pullRes.json() as {
        records: Array<{ id: string, kind: string, value: { title?: string, attachments?: Array<{ id: string, name: string, contentType: string, sha256: string, size: number, width?: number, height?: number }> } | null }>
      }
      const importedTask = pull.records.find(r => r.kind === 'task' && r.value?.title === '带附件的任务')
      expect(importedTask?.value?.attachments).toHaveLength(1)
      const firstAtt = importedTask!.value!.attachments![0]!
      expect(firstAtt).toMatchObject({
        name: 'photo.png',
        contentType: 'image/png',
        sha256: expectedSha,
        size: pngBytes.byteLength,
        width: 12,
        height: 10,
      })

      // User deletes the imported attachment; then raises quota and re-syncs
      const delRes = await app.request(`/v1/todos/tasks/${importedTask!.id}/attachments/${firstAtt.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${uid}.augma-todo-macos` },
      })
      expect(delRes.status).toBe(200)
      dynamicQuotaBytes = 200

      const sync2Res = await app.request('/v1/integrations/microsoft-todo/sync', {
        method: 'POST',
        headers: { Authorization: `Bearer ${uid}.augma-todo-macos` },
      })
      expect(sync2Res.status).toBe(200)
      const summary2 = await sync2Res.json() as { importedAttachments?: number, skippedAttachments?: number }
      expect(summary2.importedAttachments).toBe(1)
      expect(summary2.skippedAttachments).toBe(1)

      const pull2Res = await app.request('/v1/todos/sync?cursor=0&limit=50', {
        headers: { Authorization: `Bearer ${uid}.augma-todo-macos` },
      })
      const pull2 = await pull2Res.json() as typeof pull
      const taskAfter2 = pull2.records.find(r => r.id === importedTask!.id)
      // Previously user-deleted photo.png stays deleted; only the resumed second image is attached
      expect(taskAfter2?.value?.attachments).toHaveLength(1)
      expect(taskAfter2?.value?.attachments?.[0]).toMatchObject({
        name: 'too-large-quota.png',
        sha256: secondSha,
        size: secondPngBytes.byteLength,
      })
    }
    finally {
      db.close()
    }
  })

  it('ignores HEAD and prefetch callback probes, dedupes concurrent/reloaded callbacks, bounds initial autoSync, and renders YunLeFun UI', async () => {
    const db = new DatabaseSync(':memory:')
    initNodeSqliteSchema(db, MIGRATION_SQL)
    const store = createNodeSqliteStore(db)
    const config = resolveServerConfig({
      AUTH_MODE: 'external',
      PUBLIC_ORIGIN: 'https://todo-api.example.com',
      CORS_ORIGINS: 'https://todo.example.com',
      MS_TODO_CLIENT_ID: 'ms-client-id-resilient',
      MS_TODO_CLIENT_SECRET: 'ms-client-secret-resilient',
      MS_TODO_TOKEN_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
    })

    let tokenExchangeCalls = 0
    let releaseSlowLists: (() => void) | null = null
    let slowMode = false

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url === 'https://login.microsoftonline.com/common/oauth2/v2.0/token') {
        const body = new URLSearchParams(String(init?.body ?? ''))
        if (body.get('grant_type') === 'authorization_code') {
          tokenExchangeCalls += 1
          await new Promise(resolve => setTimeout(resolve, 15))
          return Response.json({
            token_type: 'Bearer',
            access_token: `ms-access-${tokenExchangeCalls}`,
            refresh_token: `ms-refresh-${tokenExchangeCalls}`,
            expires_in: 3600,
          })
        }
        return Response.json({
          token_type: 'Bearer',
          access_token: 'ms-access-refresh',
          refresh_token: 'ms-refresh-next',
          expires_in: 3600,
        })
      }
      if (url === 'https://graph.microsoft.com/v1.0/me/todo/lists') {
        if (slowMode) {
          await new Promise<void>((resolve) => {
            releaseSlowLists = resolve
          })
        }
        return Response.json({
          value: [
            { id: 'ms-list-1', displayName: '默认清单', wellknownListName: 'defaultList' },
          ],
        })
      }
      if (url.includes('/lists/ms-list-1/tasks')) {
        return Response.json({
          value: [
            {
              id: 'ms-task-resilient-1',
              title: '异步同步待办',
              status: 'notStarted',
              checklistItems: [],
              linkedResources: [],
            },
          ],
        })
      }
      return Response.json({}, { status: 404 })
    }

    const app = createServerApp({
      config,
      store,
      authVerifier: createAuthVerifier(),
      fetchImpl: mockFetch,
      callbackSyncTimeoutMs: 150,
    })

    try {
      // 1. HEAD and prefetch/prerender probes do not burn state; concurrent + reloaded GET share one token exchange
      const connect1 = await app.request('/v1/integrations/microsoft-todo/connect', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer uid_resilient_1.augma-todo-macos', 'Content-Type': 'application/json' },
        body: JSON.stringify({ includeCompleted: false, autoSync: true }),
      })
      expect(connect1.status).toBe(200)
      const { authorizeUrl: authUrl1 } = await connect1.json() as { authorizeUrl: string }
      const state1 = new URL(authUrl1).searchParams.get('state')!
      const cbPath1 = `/v1/integrations/microsoft-todo/callback?code=ms-code-once&state=${encodeURIComponent(state1)}`

      const headRes = await app.request(cbPath1, { method: 'HEAD' })
      expect(headRes.status).toBe(204)
      expect(tokenExchangeCalls).toBe(0)

      const secPurposeRes = await app.request(cbPath1, {
        headers: { 'Sec-Purpose': 'prefetch' },
      })
      expect(secPurposeRes.status).toBe(204)
      expect(tokenExchangeCalls).toBe(0)

      const purposeRes = await app.request(cbPath1, {
        headers: { Purpose: 'prefetch' },
      })
      expect(purposeRes.status).toBe(204)
      expect(tokenExchangeCalls).toBe(0)

      const [concurrentA, concurrentB] = await Promise.all([
        app.request(cbPath1),
        app.request(cbPath1),
      ])
      expect(concurrentA.status).toBe(200)
      expect(concurrentB.status).toBe(200)
      expect(tokenExchangeCalls).toBe(1)

      const htmlA = await concurrentA.text()
      const htmlB = await concurrentB.text()
      expect(htmlA).toContain('微软 To Do 绑定并同步成功')
      expect(htmlA).toContain('1 条新增待办')
      expect(htmlA).toContain('--ylf-c-brand')
      expect(htmlA).toContain('<svg viewBox="0 0 100 100"')
      expect(concurrentA.headers.get('content-security-policy')).toBe('default-src \'none\'; style-src \'unsafe-inline\'')
      expect(htmlB).toBe(htmlA)

      // Reloading the exact callback URL replays the cached result without another token exchange
      const reloadRes = await app.request(cbPath1)
      expect(reloadRes.status).toBe(200)
      expect(tokenExchangeCalls).toBe(1)
      expect(await reloadRes.text()).toBe(htmlA)

      // Reusing the same state with a different code still fails as expired/used
      const mismatchRes = await app.request(`/v1/integrations/microsoft-todo/callback?code=different-code&state=${encodeURIComponent(state1)}`)
      expect(mismatchRes.status).toBe(400)
      expect(mismatchRes.headers.get('content-security-policy')).toBe('default-src \'none\'; style-src \'unsafe-inline\'')
      const expiredHtml = await mismatchRes.text()
      expect(expiredHtml).toContain('授权会话已过期')
      expect(expiredHtml).toContain('--ylf-c-brand')
      expect(expiredHtml).toContain('<svg viewBox="0 0 100 100"')

      // 2. Slow initial autoSync exceeds callbackSyncTimeoutMs -> returns 200 promptly while background sync finishes
      slowMode = true
      const connect2 = await app.request('/v1/integrations/microsoft-todo/connect', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer uid_resilient_2.augma-todo-macos', 'Content-Type': 'application/json' },
        body: JSON.stringify({ includeCompleted: false, autoSync: true }),
      })
      const { authorizeUrl: authUrl2 } = await connect2.json() as { authorizeUrl: string }
      const state2 = new URL(authUrl2).searchParams.get('state')!
      const cbPath2 = `/v1/integrations/microsoft-todo/callback?code=ms-code-slow&state=${encodeURIComponent(state2)}`

      const slowCbRes = await app.request(cbPath2)
      expect(slowCbRes.status).toBe(200)
      const slowHtml = await slowCbRes.text()
      expect(slowHtml).toContain('微软 To Do 绑定成功')
      expect(slowHtml).toContain('后台同步中')

      // Release slow Graph fetch and poll status deterministically until background sync finishes
      expect(releaseSlowLists).toBeTruthy()
      releaseSlowLists!()

      await vi.waitFor(async () => {
        const pollRes = await app.request('/v1/integrations/microsoft-todo/status', {
          headers: { Authorization: 'Bearer uid_resilient_2.augma-todo-macos' },
        })
        expect(pollRes.status).toBe(200)
        expect(await pollRes.json()).toMatchObject({
          enabled: true,
          connected: true,
          lastSyncSummary: {
            newTasks: 1,
          },
        })
      }, { timeout: 2000, interval: 10 })
    }
    finally {
      db.close()
    }
  })

  it('prevents in-flight sync from resurrecting disconnected tokens, allows DELETE when disabled, and preserves entitlement metadata on PATCH /preferences', async () => {
    const db = new DatabaseSync(':memory:')
    initNodeSqliteSchema(db, MIGRATION_SQL)
    const store = createNodeSqliteStore(db)
    const config = resolveServerConfig({
      AUTH_MODE: 'external',
      PUBLIC_ORIGIN: 'https://todo-api.example.com',
      CORS_ORIGINS: 'https://todo.example.com',
      MS_TODO_CLIENT_ID: 'ms-client-id-race',
      MS_TODO_CLIENT_SECRET: 'ms-client-secret-race',
      MS_TODO_TOKEN_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
      EXTERNAL_ACCOUNT_STATUS_URL: 'https://auth.example.com/status',
      EXTERNAL_ACCOUNT_STATUS_SECRET: 'status-secret',
    })

    let releaseLists: (() => void) | null = null
    let resolveListsStarted: (() => void) | null = null
    let listsStarted = new Promise<void>((resolve) => {
      resolveListsStarted = resolve
    })
    const resetListsBarrier = () => {
      releaseLists = null
      listsStarted = new Promise<void>((resolve) => {
        resolveListsStarted = resolve
      })
    }
    let releaseTokenRefresh: (() => void) | null = null
    let resolveTokenRefreshStarted: (() => void) | null = null
    const tokenRefreshStarted = new Promise<void>((resolve) => {
      resolveTokenRefreshStarted = resolve
    })
    let delayNextTokenRefresh = false
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.startsWith('https://auth.example.com/status')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { uid?: string, clientId?: string }
        return Response.json({
          uid: body.uid,
          clientId: body.clientId,
          active: true,
          membershipActive: true,
        })
      }
      if (url === 'https://login.microsoftonline.com/common/oauth2/v2.0/token') {
        if (delayNextTokenRefresh) {
          await new Promise<void>((resolve) => {
            releaseTokenRefresh = resolve
            resolveTokenRefreshStarted?.()
          })
        }
        return Response.json({
          token_type: 'Bearer',
          access_token: 'ms-access-race',
          refresh_token: 'ms-refresh-rotated',
          expires_in: 3600,
        })
      }
      if (url === 'https://graph.microsoft.com/v1.0/me/todo/lists') {
        await new Promise<void>((resolve) => {
          releaseLists = resolve
          resolveListsStarted?.()
        })
        return Response.json({
          value: [
            { id: 'ms-list-race', displayName: '默认', wellknownListName: 'defaultList' },
          ],
        })
      }
      if (url.includes('/lists/ms-list-race/tasks')) {
        return Response.json({ value: [] })
      }
      return Response.json({}, { status: 404 })
    }

    const app = createServerApp({
      config,
      store,
      authVerifier: createAuthVerifier(),
      fetchImpl: mockFetch,
    })

    try {
      const uid = 'uid_race_1'
      await store.upsertMicrosoftConnection({
        uid,
        encryptedRefreshToken: await encryptSecret('ms-refresh-initial', TEST_ENCRYPTION_KEY, uid),
        includeCompleted: false,
        listIdMapping: {},
        connectedAt: '2026-12-07T00:00:00.000Z',
        lastSyncedAt: null,
        lastSyncSummary: null,
        updatedAt: '2026-12-07T00:00:00.000Z',
      })

      // PATCH /preferences keeps entitlement metadata
      const prefRes = await app.request('/v1/integrations/microsoft-todo/preferences', {
        method: 'PATCH',
        headers: { 'Authorization': `Bearer ${uid}.todo-web`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ includeCompleted: true }),
      })
      expect(prefRes.status).toBe(200)
      expect(await prefRes.json()).toMatchObject({
        enabled: true,
        connected: true,
        includeCompleted: true,
        managedSyncAllowed: true,
        membershipRequired: false,
        membershipStatus: 'active',
      })

      // Start sync and wait deterministically until Graph lists fetch is in-flight
      const syncPromise = app.request('/v1/integrations/microsoft-todo/sync', {
        method: 'POST',
        headers: { Authorization: `Bearer ${uid}.todo-web` },
      })
      await listsStarted
      expect(releaseLists).toBeTruthy()

      // Disconnect while sync is in flight
      const delRes = await app.request('/v1/integrations/microsoft-todo', {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${uid}.todo-web` },
      })
      expect(delRes.status).toBe(200)

      releaseLists!()
      const syncRes = await syncPromise
      expect(syncRes.status).toBe(200)

      // Connection must remain deleted (no credential resurrection)
      expect(await store.getMicrosoftConnection(uid)).toBeNull()

      // Disconnect while token rotation itself is in flight also does not resurrect
      const uidRotate = 'uid_race_rotate'
      delayNextTokenRefresh = true
      await store.upsertMicrosoftConnection({
        uid: uidRotate,
        encryptedRefreshToken: await encryptSecret('ms-refresh-rotate-race', TEST_ENCRYPTION_KEY, uidRotate),
        includeCompleted: false,
        listIdMapping: {},
        connectedAt: '2026-12-07T00:00:00.000Z',
        lastSyncedAt: null,
        lastSyncSummary: null,
        updatedAt: '2026-12-07T00:00:00.000Z',
      })
      const rotateSyncPromise = app.request('/v1/integrations/microsoft-todo/sync', {
        method: 'POST',
        headers: { Authorization: `Bearer ${uidRotate}.todo-web` },
      })
      await tokenRefreshStarted
      const delRotateRes = await app.request('/v1/integrations/microsoft-todo', {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${uidRotate}.todo-web` },
      })
      expect(delRotateRes.status).toBe(200)
      resetListsBarrier()
      releaseTokenRefresh!()
      // Unblock lists fetch once reached
      await listsStarted
      releaseLists!()
      await rotateSyncPromise
      expect(await store.getMicrosoftConnection(uidRotate)).toBeNull()

      // GET /status surfaces connected=true and DELETE / works when msTodoEnabled=false
      const disabledConfig = resolveServerConfig({
        AUTH_MODE: 'external',
        PUBLIC_ORIGIN: 'https://todo-api.example.com',
        CORS_ORIGINS: 'https://todo.example.com',
      })
      const disabledApp = createServerApp({
        config: disabledConfig,
        store,
        authVerifier: createAuthVerifier(),
      })
      await store.upsertMicrosoftConnection({
        uid: 'uid_cleanup_disabled',
        encryptedRefreshToken: await encryptSecret('legacy', TEST_ENCRYPTION_KEY, 'uid_cleanup_disabled'),
        includeCompleted: false,
        listIdMapping: {},
        connectedAt: '2026-12-07T00:00:00.000Z',
        lastSyncedAt: null,
        lastSyncSummary: null,
        updatedAt: '2026-12-07T00:00:00.000Z',
      })
      const disabledStatusRes = await disabledApp.request('/v1/integrations/microsoft-todo/status', {
        headers: { Authorization: 'Bearer uid_cleanup_disabled.todo-web' },
      })
      expect(disabledStatusRes.status).toBe(200)
      expect(await disabledStatusRes.json()).toMatchObject({
        enabled: false,
        connected: true,
      })
      const cleanupRes = await disabledApp.request('/v1/integrations/microsoft-todo', {
        method: 'DELETE',
        headers: { Authorization: 'Bearer uid_cleanup_disabled.todo-web' },
      })
      expect(cleanupRes.status).toBe(200)
      expect(await store.getMicrosoftConnection('uid_cleanup_disabled')).toBeNull()
      const postCleanupStatusRes = await disabledApp.request('/v1/integrations/microsoft-todo/status', {
        headers: { Authorization: 'Bearer uid_cleanup_disabled.todo-web' },
      })
      expect(await postCleanupStatusRes.json()).toMatchObject({
        enabled: false,
        connected: false,
      })
    }
    finally {
      db.close()
    }
  })

  it('supports stateless POST /transfer-attachments with detailed skip report, zero token storage, and entitlement enforcement', async () => {
    const db = new DatabaseSync(':memory:')
    initNodeSqliteSchema(db, MIGRATION_SQL)
    const store = createNodeSqliteStore(db)

    const pngBytes = Buffer.from([
      0x89,
      0x50,
      0x4E,
      0x47,
      0x0D,
      0x0A,
      0x1A,
      0x0A,
      0x00,
      0x00,
      0x00,
      0x0D,
      0x49,
      0x48,
      0x44,
      0x52,
      0x00,
      0x00,
      0x00,
      0x0C,
      0x00,
      0x00,
      0x00,
      0x0A,
      0x08,
      0x06,
      0x00,
      0x00,
      0x00,
      0x5A,
      0xB2,
      0x89,
      0xF9,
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
      0x82,
    ])
    const secondPngBytes = Buffer.concat([
      pngBytes,
      Buffer.alloc(20, 7),
    ]) // 65 bytes
    const cosObjects = new Map<string, { body: Uint8Array, contentType: string }>()
    let membershipState: 'member' | 'free' | 'unavailable' = 'member'

    const config = resolveServerConfig({
      AUTH_MODE: 'external',
      PUBLIC_ORIGIN: 'https://todo-api.example.com',
      CORS_ORIGINS: 'https://todo.example.com',
      EXTERNAL_ACCOUNT_STATUS_URL: 'https://auth.example.com/status',
      EXTERNAL_ACCOUNT_STATUS_SECRET: 'status-secret',
      TODO_COS_BUCKET: 'yunlefun-todo-prod-1325586649',
      TODO_COS_REGION: 'ap-guangzhou',
      TODO_COS_SECRET_ID: 'cos-id',
      TODO_COS_SECRET_KEY: 'cos-key',
    })

    const cosClient = createCosAttachmentClient({
      bucket: config.attachmentCosBucket,
      region: config.attachmentCosRegion,
      secretId: config.attachmentCosSecretId,
      secretKey: config.attachmentCosSecretKey,
      fetchImpl: async (input, init) => {
        const url = new URL(String(input))
        const key = decodeURIComponent(url.pathname.replace(/^\/+/, ''))
        const method = (init?.method ?? 'GET').toUpperCase()
        if (method === 'PUT') {
          const raw = init?.body instanceof Uint8Array
            ? init.body
            : new Uint8Array(0)
          cosObjects.set(key, {
            body: new Uint8Array(raw),
            contentType: new Headers(init?.headers).get('Content-Type') ?? 'application/octet-stream',
          })
          return new Response(null, { status: 200 })
        }
        if (method === 'DELETE') {
          cosObjects.delete(key)
          return new Response(null, { status: 204 })
        }
        return new Response(null, { status: 204 })
      },
    })

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.startsWith('https://auth.example.com/status')) {
        if (membershipState === 'unavailable')
          return new Response('down', { status: 503 })
        const body = JSON.parse(String(init?.body ?? '{}')) as { uid?: string, clientId?: string }
        return Response.json({
          uid: body.uid,
          clientId: body.clientId,
          active: true,
          membershipActive: membershipState === 'member',
        })
      }
      if (url.endsWith('/lists/ms-l1/tasks/ms-t1/attachments')) {
        return Response.json({
          value: [
            {
              '@odata.type': '#microsoft.graph.taskFileAttachment',
              'id': 'att-img',
              'name': 'cover.png',
              'contentType': 'image/png',
              'size': pngBytes.byteLength,
            },
            {
              '@odata.type': '#microsoft.graph.taskFileAttachment',
              'id': 'att-doc',
              'name': 'contract.pdf',
              'contentType': 'application/pdf',
              'size': 2048,
            },
            {
              '@odata.type': '#microsoft.graph.taskFileAttachment',
              'id': 'att-quota',
              'name': 'overflow.png',
              'contentType': 'image/png',
              'size': secondPngBytes.byteLength,
            },
          ],
        })
      }
      if (url.endsWith('/attachments/att-img/$value'))
        return new Response(pngBytes, { status: 200 })
      if (url.endsWith('/attachments/att-quota/$value'))
        return new Response(secondPngBytes, { status: 200 })
      return Response.json({}, { status: 404 })
    }

    const app = createServerApp({
      config,
      store,
      cosClient,
      quotaResolver: async () => ({
        quotaBytes: 55,
        externalUsedBytes: 0,
        membershipActive: true,
        source: 'fixed',
      }),
      authVerifier: createAuthVerifier(),
      fetchImpl: mockFetch,
    })

    try {
      const uid = 'uid_ephemeral_att_1'
      const taskId = '11111111-1111-4111-8111-111111111111'
      await store.applyMutation(
        uid,
        {
          mutationId: '22222222-2222-4222-8222-222222222222',
          id: taskId,
          kind: 'task',
          version: 0,
          value: { title: '搬家带图任务', status: 'notStarted' },
          rawValue: { title: '搬家带图任务', status: 'notStarted' },
          removeGroup: false,
          listId: null,
          requestHash: 'hash-task-1',
          preserveGroupWhenOmitted: false,
        },
        '2026-12-14T00:00:00.000Z',
      )

      const res = await app.request('/v1/integrations/microsoft-todo/transfer-attachments', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${uid}.todo-web`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          msAccessToken: 'ephemeral-ms-graph-token',
          items: [
            {
              targetTaskId: taskId,
              msListId: 'ms-l1',
              msTaskId: 'ms-t1',
              taskTitle: '搬家带图任务',
            },
          ],
        }),
      })
      expect(res.status).toBe(200)
      const report = await res.json() as {
        importedCount: number
        skippedCount: number
        skippedItems: Array<{ attachmentName: string, reason: string, taskTitle?: string }>
      }
      expect(report.importedCount).toBe(1)
      expect(report.skippedCount).toBe(2)
      expect(report.skippedItems).toEqual([
        {
          taskId,
          taskTitle: '搬家带图任务',
          attachmentName: 'contract.pdf',
          contentType: 'application/pdf',
          size: 2048,
          reason: 'non_image',
        },
        {
          taskId,
          taskTitle: '搬家带图任务',
          attachmentName: 'overflow.png',
          contentType: 'image/png',
          size: secondPngBytes.byteLength,
          reason: 'quota_exceeded',
        },
      ])
      // Ephemeral transfer must NOT persist any Microsoft connection or token
      expect(await store.getMicrosoftConnection(uid)).toBeNull()

      // Free user receives 402
      membershipState = 'free'
      const freeRes = await app.request('/v1/integrations/microsoft-todo/transfer-attachments', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer uid_free_transfer.todo-web', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          msAccessToken: 'ephemeral-token',
          items: [
            { targetTaskId: taskId, msListId: 'ms-l1', msTaskId: 'ms-t1' },
          ],
        }),
      })
      expect(freeRes.status).toBe(402)

      // Unavailable entitlement service fails closed with 503
      membershipState = 'unavailable'
      const unavailRes = await app.request('/v1/integrations/microsoft-todo/transfer-attachments', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer uid_unavail_transfer.todo-web', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          msAccessToken: 'ephemeral-token',
          items: [
            { targetTaskId: taskId, msListId: 'ms-l1', msTaskId: 'ms-t1' },
          ],
        }),
      })
      expect(unavailRes.status).toBe(503)
    }
    finally {
      db.close()
    }
  })

  it('scopes attachment reservation rollback to mutationId and never deletes a committed attachment on retry race', async () => {
    const db = new DatabaseSync(':memory:')
    initNodeSqliteSchema(db, MIGRATION_SQL)
    const store = createNodeSqliteStore(db)
    const deletedKeys: string[] = []
    const uid = 'uid_att_race'
    const taskId = '44444444-4444-4444-8444-444444444444'

    try {
      await store.applyMutation(
        uid,
        {
          mutationId: '55555555-5555-4555-8555-555555555555',
          id: taskId,
          kind: 'task',
          version: 0,
          value: {
            title: '并发附件保护',
            status: 'notStarted',
          },
          rawValue: {
            title: '并发附件保护',
            status: 'notStarted',
          },
          removeGroup: false,
          listId: null,
          requestHash: 'hash-task-race',
          preserveGroupWhenOmitted: false,
        },
        '2026-12-14T00:00:00.000Z',
      )

      const pngBytes = Buffer.from([
        0x89,
        0x50,
        0x4E,
        0x47,
        0x0D,
        0x0A,
        0x1A,
        0x0A,
        0x00,
        0x00,
        0x00,
        0x0D,
        0x49,
        0x48,
        0x44,
        0x52,
        0x00,
        0x00,
        0x00,
        0x0C,
        0x00,
        0x00,
        0x00,
        0x0A,
        0x08,
        0x06,
        0x00,
        0x00,
        0x00,
        0x5A,
        0xB2,
        0x89,
        0xF9,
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
        0x82,
      ])

      let releasePut: (() => void) | null = null
      let resolvePutStarted: (() => void) | null = null
      const putStarted = new Promise<void>((resolve) => {
        resolvePutStarted = resolve
      })

      const config = resolveServerConfig({
        AUTH_MODE: 'external',
        PUBLIC_ORIGIN: 'https://todo-api.example.com',
        CORS_ORIGINS: 'https://todo.example.com',
        EXTERNAL_ACCOUNT_STATUS_URL: 'https://auth.example.com/status',
        EXTERNAL_ACCOUNT_STATUS_SECRET: 'status-secret',
        TODO_COS_BUCKET: 'yunlefun-todo-prod-1325586649',
        TODO_COS_REGION: 'ap-guangzhou',
        TODO_COS_SECRET_ID: 'cos-id',
        TODO_COS_SECRET_KEY: 'cos-key',
      })

      const cosClient = createCosAttachmentClient({
        bucket: config.attachmentCosBucket,
        region: config.attachmentCosRegion,
        secretId: config.attachmentCosSecretId,
        secretKey: config.attachmentCosSecretKey,
        fetchImpl: async (input, init) => {
          const url = new URL(String(input))
          const key = decodeURIComponent(url.pathname.replace(/^\/+/, ''))
          const method = (init?.method ?? 'GET').toUpperCase()
          if (method === 'PUT') {
            await new Promise<void>((resolve) => {
              releasePut = resolve
              resolvePutStarted?.()
            })
            return new Response('simulated slow putObject failure', { status: 500 })
          }
          if (method === 'DELETE') {
            deletedKeys.push(key)
            return new Response(null, { status: 204 })
          }
          return new Response(null, { status: 204 })
        },
      })

      const app = createServerApp({
        config,
        store,
        cosClient,
        quotaResolver: async () => ({
          quotaBytes: 100 * 1024 * 1024,
          externalUsedBytes: 0,
          membershipActive: true,
          source: 'fixed',
        }),
        authVerifier: createAuthVerifier(),
        fetchImpl: async (input, init) => {
          const url = String(input)
          if (url.startsWith('https://auth.example.com/status')) {
            const body = JSON.parse(String(init?.body ?? '{}')) as { uid?: string, clientId?: string }
            return Response.json({
              uid: body.uid,
              clientId: body.clientId,
              active: true,
              membershipActive: true,
            })
          }
          if (url.endsWith('/lists/ms-l1/tasks/ms-t1/attachments')) {
            return Response.json({
              value: [
                {
                  '@odata.type': '#microsoft.graph.taskFileAttachment',
                  'id': 'ms-att-race',
                  'name': 'photo.png',
                  'contentType': 'image/png',
                  'size': pngBytes.byteLength,
                },
              ],
            })
          }
          if (url.endsWith('/attachments/ms-att-race/$value'))
            return new Response(pngBytes, { status: 200 })
          return Response.json({}, { status: 404 })
        },
      })

      const firstAttempt = app.request('/v1/integrations/microsoft-todo/transfer-attachments', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${uid}.todo-web`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          msAccessToken: 'ephemeral-token',
          items: [
            { targetTaskId: taskId, msListId: 'ms-l1', msTaskId: 'ms-t1' },
          ],
        }),
      })
      await putStarted

      // Commit the reserved attachment out-of-band before the slow PUT fails & triggers rollback
      const attIdRes = db.prepare(`SELECT id, mutation_id, object_key FROM todo_attachments WHERE uid = ? AND task_id = ?`).get(uid, taskId) as {
        id: string
        mutation_id: string
        object_key: string
      }
      const commitRes = await store.commitAttachment(uid, taskId, attIdRes.id, attIdRes.mutation_id)
      expect(commitRes.status).toBe('ok')

      releasePut!()
      const firstRes = await firstAttempt
      expect(firstRes.status).toBe(200)

      // The committed attachment row and its COS object must remain intact!
      const storedAtt = await store.getAttachment(uid, attIdRes.id)
      expect(storedAtt?.status).toBe('committed')
      expect(deletedKeys).toEqual([])
    }
    finally {
      db.close()
    }
  })

  it('prevents cross-instance OAuth callback from resurrecting credentials after DELETE disconnect', async () => {
    const db = new DatabaseSync(':memory:')
    initNodeSqliteSchema(db, MIGRATION_SQL)
    const storeA = createNodeSqliteStore(db)
    const storeB = createNodeSqliteStore(db)
    const config = resolveServerConfig({
      AUTH_MODE: 'external',
      PUBLIC_ORIGIN: 'https://todo-api.example.com',
      CORS_ORIGINS: 'https://todo.example.com',
      MS_TODO_CLIENT_ID: 'ms-client-cross',
      MS_TODO_CLIENT_SECRET: 'ms-secret-cross',
      MS_TODO_TOKEN_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
      EXTERNAL_ACCOUNT_STATUS_URL: 'https://auth.example.com/status',
      EXTERNAL_ACCOUNT_STATUS_SECRET: 'status-secret',
    })

    let releaseTokenExchange: (() => void) | null = null
    let resolveTokenExchangeStarted: (() => void) | null = null
    const tokenExchangeStarted = new Promise<void>((resolve) => {
      resolveTokenExchangeStarted = resolve
    })

    const appA = createServerApp({
      config,
      store: storeA,
      authVerifier: createAuthVerifier(),
      fetchImpl: async (input, init) => {
        const url = String(input)
        if (url.startsWith('https://auth.example.com/status')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as { uid?: string, clientId?: string }
          return Response.json({
            uid: body.uid,
            clientId: body.clientId,
            active: true,
            membershipActive: true,
          })
        }
        if (url === 'https://login.microsoftonline.com/common/oauth2/v2.0/token') {
          await new Promise<void>((resolve) => {
            releaseTokenExchange = resolve
            resolveTokenExchangeStarted?.()
          })
          return Response.json({
            token_type: 'Bearer',
            access_token: 'ms-access-cross',
            refresh_token: 'ms-refresh-cross-should-not-persist',
            expires_in: 3600,
          })
        }
        return Response.json({}, { status: 404 })
      },
    })
    const appB = createServerApp({
      config,
      store: storeB,
      authVerifier: createAuthVerifier(),
      fetchImpl: async (input, init) => {
        const url = String(input)
        if (url.startsWith('https://auth.example.com/status')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as { uid?: string, clientId?: string }
          return Response.json({
            uid: body.uid,
            clientId: body.clientId,
            active: true,
            membershipActive: true,
          })
        }
        return Response.json({}, { status: 404 })
      },
    })

    try {
      const uid = 'uid_cross_instance_disconnect'
      const connectRes = await appA.request('/v1/integrations/microsoft-todo/connect', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${uid}.todo-web`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ includeCompleted: false, autoSync: false }),
      })
      expect(connectRes.status).toBe(200)
      const connectBody = await connectRes.json() as { authorizeUrl: string }
      const state = new URL(connectBody.authorizeUrl).searchParams.get('state')!

      // Instance A enters callback and pauses during /token exchange.
      const callbackPromise = appA.request(
        `/v1/integrations/microsoft-todo/callback?code=auth-code-cross&state=${encodeURIComponent(state)}`,
      )
      await tokenExchangeStarted

      // Instance B disconnects before Instance A completes token exchange & persists credentials.
      const disconnectRes = await appB.request('/v1/integrations/microsoft-todo', {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${uid}.todo-web` },
      })
      expect(disconnectRes.status).toBe(200)

      releaseTokenExchange!()
      const callbackRes = await callbackPromise
      expect(callbackRes.status).toBe(502)

      const statusRes = await appB.request('/v1/integrations/microsoft-todo/status', {
        headers: { Authorization: `Bearer ${uid}.todo-web` },
      })
      expect(statusRes.status).toBe(200)
      const statusBody = await statusRes.json() as { connected: boolean }
      expect(statusBody.connected).toBe(false)
      expect(await storeB.getMicrosoftConnection(uid)).toBeNull()
    }
    finally {
      db.close()
    }
  })

  it('sorts Microsoft checklist items chronologically ascending by createdDateTime with sub-ms precision', () => {
    const sorted = sortMicrosoftChecklistItems([
      { id: 'c', displayName: '第三步', createdDateTime: '2026-01-10T08:00:00.1234569Z' },
      { id: 'missing-1', displayName: '无时间1' },
      { id: 'a', displayName: '第一步', createdDateTime: '2026-01-09T23:59:59.0000000Z' },
      { id: 'b', displayName: '第二步', createdDateTime: '2026-01-10T08:00:00.1234561Z' },
      { id: 'missing-2', displayName: '无时间2' },
      { id: 'tie-1', displayName: '同时间A', createdDateTime: '2026-01-10T09:00:00Z' },
      { id: 'tie-2', displayName: '同时间B', createdDateTime: '2026-01-10T09:00:00.0000000Z' },
    ])

    expect(sorted.map(entry => entry.item.displayName)).toEqual([
      '第一步',
      '第二步',
      '第三步',
      '同时间A',
      '同时间B',
      '无时间1',
      '无时间2',
    ])
    expect(sorted.map(entry => entry.originalIndex)).toEqual([2, 3, 0, 5, 6, 1, 4])

    // When all timestamps are absent, exact input order is preserved.
    const noTimestamps = sortMicrosoftChecklistItems([
      { id: '1', displayName: 'A' },
      { id: '2', displayName: 'B' },
      { id: '3', displayName: 'C' },
    ])
    expect(noTimestamps.map(entry => entry.item.displayName)).toEqual(['A', 'B', 'C'])
  })

  it('repairs historical Microsoft timestamps without membership gate, skips tombstones, and preserves updatedAt on version > 1', async () => {
    const db = new DatabaseSync(':memory:')
    initNodeSqliteSchema(db, MIGRATION_SQL)
    const store = createNodeSqliteStore(db)
    const uid = 'free-user-repair'
    const msListId = 'ms-list-1'
    const msTaskV1 = 'ms-task-v1'
    const msTaskV2 = 'ms-task-v2'
    const msTaskDeleted = 'ms-task-del'
    const idV1 = await uuidv5(MS_TODO_UUID_NAMESPACE, `ms-todo:task:${msTaskV1}`)
    const idV2 = await uuidv5(MS_TODO_UUID_NAMESPACE, `ms-todo:task:${msTaskV2}`)
    const idDel = await uuidv5(MS_TODO_UUID_NAMESPACE, `ms-todo:task:${msTaskDeleted}`)
    const importIso = '2026-12-24T00:00:00.000Z'
    const editedIso = '2026-12-24T01:00:00.000Z'

    try {
      await store.applyMutation(uid, {
        mutationId: '11111111-1111-4111-8111-000000000001',
        id: idV1,
        kind: 'task',
        version: 0,
        value: { title: '未编辑历史任务', status: 'notStarted' },
        removeGroup: false,
        listId: null,
        requestHash: 'r1',
        preserveGroupWhenOmitted: false,
      }, importIso)
      await store.applyMutation(uid, {
        mutationId: '11111111-1111-4111-8111-000000000002',
        id: idV2,
        kind: 'task',
        version: 0,
        value: { title: '已编辑历史任务', status: 'notStarted' },
        removeGroup: false,
        listId: null,
        requestHash: 'r2',
        preserveGroupWhenOmitted: false,
      }, importIso)
      await store.applyMutation(uid, {
        mutationId: '11111111-1111-4111-8111-000000000003',
        id: idV2,
        kind: 'task',
        version: 1,
        value: { title: '已编辑历史任务-改', status: 'notStarted' },
        removeGroup: false,
        listId: null,
        requestHash: 'r3',
        preserveGroupWhenOmitted: false,
      }, editedIso)
      await store.applyMutation(uid, {
        mutationId: '11111111-1111-4111-8111-000000000004',
        id: idDel,
        kind: 'task',
        version: 0,
        value: { title: '已删除任务', status: 'notStarted' },
        removeGroup: false,
        listId: null,
        requestHash: 'r4',
        preserveGroupWhenOmitted: false,
      }, importIso)
      await store.applyMutation(uid, {
        mutationId: '11111111-1111-4111-8111-000000000005',
        id: idDel,
        kind: 'task',
        version: 1,
        value: null,
        removeGroup: false,
        listId: null,
        requestHash: 'r5',
        preserveGroupWhenOmitted: false,
      }, editedIso)

      // Simulate pre-migration legacy rows with NULL created_at.
      db.prepare(`UPDATE todo_records SET created_at = NULL WHERE uid = ?`).run(uid)

      const config = resolveServerConfig({
        AUTH_MODE: 'external',
        PUBLIC_ORIGIN: 'https://todo-api.example.com',
        CORS_ORIGINS: 'https://todo.example.com',
        WEB_CLIENT_IDS: 'todo-web',
      })
      const app = createServerApp({
        config,
        store,
        authVerifier: createAuthVerifier(),
        now: () => Date.parse('2026-12-24T02:00:00.000Z'),
        fetchImpl: async (url) => {
          expect(String(url)).toContain('/tasks?$select=id,createdDateTime,lastModifiedDateTime')
          return new Response(JSON.stringify({
            value: [
              { id: msTaskV1, createdDateTime: '2021-01-02T03:04:05.6789012Z', lastModifiedDateTime: '2021-02-03T04:05:06.0000000Z' },
              { id: msTaskV2, createdDateTime: '2020-01-02T03:04:05.0000000Z', lastModifiedDateTime: '2020-02-03T04:05:06.0000000Z' },
              { id: msTaskDeleted, createdDateTime: '2019-01-02T03:04:05.0000000Z', lastModifiedDateTime: '2019-02-03T04:05:06.0000000Z' },
            ],
          }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        },
      })

      const res = await app.request('/v1/integrations/microsoft-todo/repair-timestamps', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${uid}.todo-web`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          msAccessToken: 'ephemeral-ms-read-token-1234',
          msListIds: [msListId],
        }),
      })
      expect(res.status).toBe(200)
      const report = await res.json() as { repairedCount: number, repairedTaskIds: string[] }
      expect(report.repairedCount).toBe(2)
      expect(report.repairedTaskIds.sort()).toEqual([idV1, idV2].sort())

      const live = await store.exportLiveRecords(uid)
      const rV1 = live.find(r => r.id === idV1)!
      const rV2 = live.find(r => r.id === idV2)!
      expect(rV1.version).toBe(1)
      expect(rV1.createdAt).toBe('2021-01-02T03:04:05.678Z')
      expect(rV1.updatedAt).toBe('2021-02-03T04:05:06.000Z')
      expect(rV2.version).toBe(2)
      expect(rV2.createdAt).toBe('2020-01-02T03:04:05.000Z')
      expect(rV2.updatedAt).toBe(editedIso)

      // Repeat is idempotent no-op.
      const res2 = await app.request('/v1/integrations/microsoft-todo/repair-timestamps', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${uid}.todo-web`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          msAccessToken: 'ephemeral-ms-read-token-1234',
          msListIds: [msListId],
        }),
      })
      expect(res2.status).toBe(200)
      const report2 = await res2.json() as { repairedCount: number }
      expect(report2.repairedCount).toBe(0)
    }
    finally {
      db.close()
    }
  })

  it('clamps skewed createdDateTime <= updatedAt and treats equivalent ISO formats as equal during repair', async () => {
    const db = new DatabaseSync(':memory:')
    initNodeSqliteSchema(db, MIGRATION_SQL)
    const store = createNodeSqliteStore(db)
    const uid = 'free-user-repair-clamp'
    const msListId = 'ms-list-clamp'
    const msTaskSkew = 'ms-task-skew'
    const msTaskEquiv = 'ms-task-equiv'
    const idSkew = await uuidv5(MS_TODO_UUID_NAMESPACE, `ms-todo:task:${msTaskSkew}`)
    const idEquiv = await uuidv5(MS_TODO_UUID_NAMESPACE, `ms-todo:task:${msTaskEquiv}`)
    const importIso = '2026-12-24T00:00:00.000Z'

    try {
      await store.applyMutation(uid, {
        mutationId: '22222222-2222-4222-8222-000000000001',
        id: idSkew,
        kind: 'task',
        version: 0,
        value: { title: '时钟偏差任务', status: 'notStarted' },
        removeGroup: false,
        listId: null,
        requestHash: 'c1',
        preserveGroupWhenOmitted: false,
      }, importIso)
      await store.applyMutation(uid, {
        mutationId: '22222222-2222-4222-8222-000000000002',
        id: idEquiv,
        kind: 'task',
        version: 0,
        value: { title: '等价时间格式任务', status: 'notStarted' },
        removeGroup: false,
        listId: null,
        requestHash: 'c2',
        preserveGroupWhenOmitted: false,
      }, '2021-02-03T04:05:06Z')

      // Simulate legacy NULL created_at on skewed task while equiv task already has createdAt and non-.000 updatedAt.
      db.prepare(`UPDATE todo_records SET created_at = NULL WHERE uid = ? AND id = ?`).run(uid, idSkew)
      db.prepare(`UPDATE todo_records SET created_at = '2021-01-02T03:04:05.000Z', updated_at = '2021-02-03T04:05:06Z' WHERE uid = ? AND id = ?`).run(uid, idEquiv)

      const config = resolveServerConfig({
        AUTH_MODE: 'external',
        PUBLIC_ORIGIN: 'https://todo-api.example.com',
        CORS_ORIGINS: 'https://todo.example.com',
        WEB_CLIENT_IDS: 'todo-web',
      })
      const app = createServerApp({
        config,
        store,
        authVerifier: createAuthVerifier(),
        now: () => Date.parse('2026-12-24T02:00:00.000Z'),
        fetchImpl: async () => new Response(JSON.stringify({
          value: [
            // createdDateTime is later than lastModifiedDateTime.
            { id: msTaskSkew, createdDateTime: '2021-05-01T00:00:00.0000000Z', lastModifiedDateTime: '2021-04-01T00:00:00.0000000Z' },
            // Equivalent epoch ms with .000Z vs Z should produce zero repair.
            { id: msTaskEquiv, createdDateTime: '2021-01-02T03:04:05.0000000Z', lastModifiedDateTime: '2021-02-03T04:05:06.0000000Z' },
          ],
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      })

      const res = await app.request('/v1/integrations/microsoft-todo/repair-timestamps', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${uid}.todo-web`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          msAccessToken: 'ephemeral-ms-read-token-1234',
          msListIds: [msListId],
        }),
      })
      expect(res.status).toBe(200)
      const report = await res.json() as { repairedCount: number, skippedCount: number, repairedTaskIds: string[] }
      expect(report.repairedCount).toBe(1)
      expect(report.skippedCount).toBe(1)
      expect(report.repairedTaskIds).toEqual([idSkew])

      const live = await store.exportLiveRecords(uid)
      const rSkew = live.find(r => r.id === idSkew)!
      const rEquiv = live.find(r => r.id === idEquiv)!
      expect(rSkew.createdAt).toBe('2021-04-01T00:00:00.000Z')
      expect(rSkew.updatedAt).toBe('2021-04-01T00:00:00.000Z')
      expect(rSkew.version).toBe(1)
      expect(rEquiv.updatedAt).toBe('2021-02-03T04:05:06Z')
    }
    finally {
      db.close()
    }
  })

  it('preserves full createdDateTime when a version-1 task is concurrently edited during Graph fetch', async () => {
    const db = new DatabaseSync(':memory:')
    initNodeSqliteSchema(db, MIGRATION_SQL)
    const store = createNodeSqliteStore(db)
    const uid = 'free-user-repair-race'
    const msListId = 'ms-list-race'
    const msTaskRace = 'ms-task-race'
    const idRace = await uuidv5(MS_TODO_UUID_NAMESPACE, `ms-todo:task:${msTaskRace}`)
    const importIso = '2026-12-24T00:00:00.000Z'
    const concurrentEditIso = '2026-12-24T01:30:00.000Z'

    try {
      await store.applyMutation(uid, {
        mutationId: '33333333-3333-4333-8333-000000000001',
        id: idRace,
        kind: 'task',
        version: 0,
        value: { title: '并发编辑任务', status: 'notStarted' },
        removeGroup: false,
        listId: null,
        requestHash: 'race-1',
        preserveGroupWhenOmitted: false,
      }, importIso)
      db.prepare(`UPDATE todo_records SET created_at = NULL WHERE uid = ? AND id = ?`).run(uid, idRace)

      const config = resolveServerConfig({
        AUTH_MODE: 'external',
        PUBLIC_ORIGIN: 'https://todo-api.example.com',
        CORS_ORIGINS: 'https://todo.example.com',
        WEB_CLIENT_IDS: 'todo-web',
      })
      const app = createServerApp({
        config,
        store,
        authVerifier: createAuthVerifier(),
        now: () => Date.parse('2026-12-24T02:00:00.000Z'),
        fetchImpl: async () => {
          // Simulate concurrent edit bumping version from 1 -> 2 while Graph fetch is in flight.
          await store.applyMutation(uid, {
            mutationId: '33333333-3333-4333-8333-000000000002',
            id: idRace,
            kind: 'task',
            version: 1,
            value: { title: '并发编辑任务-已改', status: 'notStarted' },
            removeGroup: false,
            listId: null,
            requestHash: 'race-2',
            preserveGroupWhenOmitted: false,
          }, concurrentEditIso)
          return new Response(JSON.stringify({
            value: [
              { id: msTaskRace, createdDateTime: '2021-05-01T00:00:00.0000000Z', lastModifiedDateTime: '2021-04-01T00:00:00.0000000Z' },
            ],
          }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        },
      })

      const res = await app.request('/v1/integrations/microsoft-todo/repair-timestamps', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${uid}.todo-web`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          msAccessToken: 'ephemeral-ms-read-token-1234',
          msListIds: [msListId],
        }),
      })
      expect(res.status).toBe(200)
      const live = await store.exportLiveRecords(uid)
      const repaired = live.find(r => r.id === idRace)!
      expect(repaired.version).toBe(2)
      expect(repaired.updatedAt).toBe(concurrentEditIso)
      expect(repaired.createdAt).toBe('2021-05-01T00:00:00.000Z')
    }
    finally {
      db.close()
    }
  })

  it('transfers attachments without PK collision to re-imported :r1 tasks and deduplicates retries', async () => {
    const db = new DatabaseSync(':memory:')
    initNodeSqliteSchema(db, MIGRATION_SQL)
    const store = createNodeSqliteStore(db)
    const uid = 'member-user-reimport-att'
    const msListId = 'ms-list-att-r1'
    const msTaskId = 'ms-task-att-r1'
    const primaryTaskId = await uuidv5(MS_TODO_UUID_NAMESPACE, `ms-todo:task:${msTaskId}`)
    const r1TaskId = await uuidv5(MS_TODO_UUID_NAMESPACE, `ms-todo:task:${msTaskId}:r1`)
    const cosObjects = new Map<string, Uint8Array>()

    const pngBytes = Buffer.from([
      0x89,
      0x50,
      0x4E,
      0x47,
      0x0D,
      0x0A,
      0x1A,
      0x0A,
      0x00,
      0x00,
      0x00,
      0x0D,
      0x49,
      0x48,
      0x44,
      0x52,
      0x00,
      0x00,
      0x00,
      0x0C,
      0x00,
      0x00,
      0x00,
      0x0A,
      0x08,
      0x06,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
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
      0x82,
    ])

    const config = resolveServerConfig({
      AUTH_MODE: 'external',
      PUBLIC_ORIGIN: 'https://todo-api.example.com',
      CORS_ORIGINS: 'https://todo.example.com',
      TODO_COS_BUCKET: 'yunlefun-todo-prod-1325586649',
      TODO_COS_REGION: 'ap-guangzhou',
      TODO_COS_SECRET_ID: 'cos-id',
      TODO_COS_SECRET_KEY: 'cos-key',
    })
    const cosClient = createCosAttachmentClient({
      bucket: config.attachmentCosBucket,
      region: config.attachmentCosRegion,
      secretId: config.attachmentCosSecretId,
      secretKey: config.attachmentCosSecretKey,
      fetchImpl: async (input, init) => {
        const url = new URL(String(input))
        const key = decodeURIComponent(url.pathname.replace(/^\/+/, ''))
        const method = (init?.method ?? 'GET').toUpperCase()
        if (method === 'PUT') {
          cosObjects.set(key, new Uint8Array(init?.body as Uint8Array))
          return new Response(null, { status: 200 })
        }
        if (method === 'DELETE') {
          cosObjects.delete(key)
          return new Response(null, { status: 204 })
        }
        return new Response(null, { status: 204 })
      },
    })

    const mockGraphFetch: typeof fetch = async (input) => {
      const url = String(input)
      if (url.endsWith(`/lists/${msListId}/tasks/${msTaskId}/attachments`)) {
        return Response.json({
          value: [
            {
              '@odata.type': '#microsoft.graph.taskFileAttachment',
              'id': 'ms-att-1',
              'name': 'photo.png',
              'contentType': 'image/png',
              'size': pngBytes.byteLength,
              'contentBytes': pngBytes.toString('base64'),
            },
          ],
        })
      }
      return Response.json({}, { status: 404 })
    }

    try {
      await store.applyMutation(uid, {
        mutationId: '44444444-4444-4444-8444-000000000001',
        id: primaryTaskId,
        kind: 'task',
        version: 0,
        value: { title: '原始带图任务', status: 'notStarted' },
        removeGroup: false,
        listId: null,
        requestHash: 'att-r1-1',
        preserveGroupWhenOmitted: false,
      })

      const attachmentImporter = {
        store,
        cosClient,
        quotaResolver: async () => ({
          quotaBytes: 1024 * 1024,
          externalUsedBytes: 0,
          membershipActive: true,
          source: 'membership' as const,
        }),
      }

      const firstTransfer = await transferMicrosoftAttachmentsWithToken({
        uid,
        msAccessToken: 'ms-token-1',
        items: [
          {
            targetTaskId: primaryTaskId,
            msListId,
            msTaskId,
            taskTitle: '原始带图任务',
          },
        ],
        store,
        config,
        attachmentImporter,
        fetchImpl: mockGraphFetch,
      })
      expect(firstTransfer.importedCount).toBe(1)

      // Tombstone original slot(0) task (marks its attachment deleted in DB)
      await store.applyMutation(uid, {
        mutationId: '44444444-4444-4444-8444-000000000002',
        id: primaryTaskId,
        kind: 'task',
        version: 1,
        value: null,
        removeGroup: false,
        listId: null,
        requestHash: 'att-r1-2',
        preserveGroupWhenOmitted: false,
      })

      // Re-import task at :r1
      await store.applyMutation(uid, {
        mutationId: '44444444-4444-4444-8444-000000000003',
        id: r1TaskId,
        kind: 'task',
        version: 0,
        value: { title: '重导带图任务', status: 'notStarted' },
        removeGroup: false,
        listId: null,
        requestHash: 'att-r1-3',
        preserveGroupWhenOmitted: false,
      })

      const reimportTransfer = await transferMicrosoftAttachmentsWithToken({
        uid,
        msAccessToken: 'ms-token-2',
        items: [
          {
            targetTaskId: r1TaskId,
            msListId,
            msTaskId,
            taskTitle: '重导带图任务',
          },
        ],
        store,
        config,
        attachmentImporter,
        fetchImpl: mockGraphFetch,
      })
      expect(reimportTransfer.importedCount).toBe(1)
      expect(reimportTransfer.skippedCount).toBe(0)

      const duplicateRetry = await transferMicrosoftAttachmentsWithToken({
        uid,
        msAccessToken: 'ms-token-3',
        items: [
          {
            targetTaskId: r1TaskId,
            msListId,
            msTaskId,
            taskTitle: '重导带图任务',
          },
        ],
        store,
        config,
        attachmentImporter,
        fetchImpl: mockGraphFetch,
      })
      expect(duplicateRetry.importedCount).toBe(0)
      expect(duplicateRetry.skippedItems).toEqual([
        expect.objectContaining({ reason: 'already_exists' }),
      ])
    }
    finally {
      db.close()
    }
  })

  it('repairs timestamps and plans incremental sync against a live :r1 task without resurrecting tombstoned slot(0)', async () => {
    const db = new DatabaseSync(':memory:')
    initNodeSqliteSchema(db, MIGRATION_SQL)
    const store = createNodeSqliteStore(db)
    const uid = 'user-r1-sync-and-repair'
    const msListId = 'ms-list-r1-sync'
    const msLiveR1TaskId = 'ms-task-live-r1'
    const msTombstonedTaskId = 'ms-task-dead-only'
    const livePrimaryId = await uuidv5(MS_TODO_UUID_NAMESPACE, `ms-todo:task:${msLiveR1TaskId}`)
    const liveR1Id = await uuidv5(MS_TODO_UUID_NAMESPACE, `ms-todo:task:${msLiveR1TaskId}:r1`)
    const deadPrimaryId = await uuidv5(MS_TODO_UUID_NAMESPACE, `ms-todo:task:${msTombstonedTaskId}`)

    try {
      // Seed tombstoned slot(0) + live :r1 task (missing createdAt)
      await store.applyMutation(uid, {
        mutationId: '55555555-5555-4555-8555-000000000001',
        id: livePrimaryId,
        kind: 'task',
        version: 0,
        value: { title: '旧版任务', status: 'notStarted' },
        removeGroup: false,
        listId: null,
        requestHash: 'r1-s1',
        preserveGroupWhenOmitted: false,
      }, '2026-12-01T00:00:00.000Z')
      await store.applyMutation(uid, {
        mutationId: '55555555-5555-4555-8555-000000000002',
        id: livePrimaryId,
        kind: 'task',
        version: 1,
        value: null,
        removeGroup: false,
        listId: null,
        requestHash: 'r1-s2',
        preserveGroupWhenOmitted: false,
      }, '2026-12-02T00:00:00.000Z')
      await store.applyMutation(uid, {
        mutationId: '55555555-5555-4555-8555-000000000003',
        id: liveR1Id,
        kind: 'task',
        version: 0,
        value: { title: '重导任务', status: 'notStarted' },
        removeGroup: false,
        listId: null,
        requestHash: 'r1-s3',
        preserveGroupWhenOmitted: false,
      }, '2026-12-10T00:00:00.000Z')
      db.prepare(`UPDATE todo_records SET created_at = NULL WHERE uid = ? AND id = ?`).run(uid, liveR1Id)

      // Seed dead-only tombstoned task
      await store.applyMutation(uid, {
        mutationId: '55555555-5555-4555-8555-000000000004',
        id: deadPrimaryId,
        kind: 'task',
        version: 0,
        value: { title: '仅已删任务', status: 'notStarted' },
        removeGroup: false,
        listId: null,
        requestHash: 'r1-s4',
        preserveGroupWhenOmitted: false,
      }, '2026-12-01T00:00:00.000Z')
      await store.applyMutation(uid, {
        mutationId: '55555555-5555-4555-8555-000000000005',
        id: deadPrimaryId,
        kind: 'task',
        version: 1,
        value: null,
        removeGroup: false,
        listId: null,
        requestHash: 'r1-s5',
        preserveGroupWhenOmitted: false,
      }, '2026-12-02T00:00:00.000Z')

      const allRecords = (await store.syncPage(uid, '0', 100)).records
      const recordMap = new Map(allRecords.map(r => [
        r.id.toLowerCase(),
        r,
      ]))
      expect((await resolveMicrosoftTaskSlot(msListId, msLiveR1TaskId, recordMap)).status).toBe('live')
      expect((await resolveMicrosoftTaskSlot(msListId, msTombstonedTaskId, recordMap)).status).toBe('deleted')

      const plan = await buildServerIncrementalImportPlan(
        {
          fetchedAt: Date.parse('2026-12-24T00:00:00.000Z'),
          lists: [
            {
              list: { id: msListId, displayName: '默认', wellknownListName: 'defaultList' },
              tasks: [
                {
                  id: msLiveR1TaskId,
                  title: '重导任务',
                  status: 'notStarted',
                  hasAttachments: true,
                  createdDateTime: '2023-03-04T05:06:07.000Z',
                  lastModifiedDateTime: '2023-03-05T06:07:08.000Z',
                },
                {
                  id: msTombstonedTaskId,
                  title: '仅已删任务',
                  status: 'notStarted',
                  createdDateTime: '2023-01-01T00:00:00.000Z',
                },
              ],
            },
          ],
        },
        allRecords,
        {
          includeCompleted: false,
          nowMs: Date.parse('2026-12-24T00:00:00.000Z'),
        },
      )
      expect(plan.tasksToCreate).toHaveLength(0)
      expect(plan.skippedDuplicates).toBe(2)
      expect(plan.attachmentTargets).toEqual([
        expect.objectContaining({ targetTaskId: liveR1Id, msListId, msTaskId: msLiveR1TaskId }),
      ])
      expect(plan.timestampRepairs).toEqual([
        {
          id: liveR1Id,
          createdAt: '2023-03-04T05:06:07.000Z',
          updatedAt: '2023-03-05T06:07:08.000Z',
          updateUpdatedAtOnlyIfVersion: 1,
        },
      ])

      const repairReport = await repairMicrosoftTimestampsWithToken({
        uid,
        msAccessToken: 'ms-repair-r1-token',
        msListIds: [msListId],
        store,
        config: { msTodoGraphOrigin: 'https://graph.microsoft.com' },
        now: () => Date.parse('2026-12-24T00:00:00.000Z'),
        fetchImpl: async () => Response.json({
          value: [
            {
              id: msLiveR1TaskId,
              createdDateTime: '2023-03-04T05:06:07.000Z',
              lastModifiedDateTime: '2023-03-05T06:07:08.000Z',
            },
            {
              id: msTombstonedTaskId,
              createdDateTime: '2023-01-01T00:00:00.000Z',
              lastModifiedDateTime: '2023-01-02T00:00:00.000Z',
            },
          ],
        }),
      })
      expect(repairReport.repairedCount).toBe(1)
      expect(repairReport.repairedTaskIds).toEqual([liveR1Id])

      const afterPage = (await store.syncPage(uid, '0', 100)).records
      const liveR1After = afterPage.find(r => r.id === liveR1Id)!
      const deadPrimaryAfter = afterPage.find(r => r.id === livePrimaryId)!
      expect(liveR1After.createdAt).toBe('2023-03-04T05:06:07.000Z')
      expect(liveR1After.updatedAt).toBe('2023-03-05T06:07:08.000Z')
      expect(liveR1After.version).toBe(1)
      expect(deadPrimaryAfter.deletedAt).toBe('2026-12-02T00:00:00.000Z')
      expect(deadPrimaryAfter.createdAt).toBe('2026-12-01T00:00:00.000Z')
    }
    finally {
      db.close()
    }
  })

  it('deduplicates backup-restored :r1 tasks without original tombstones on the server', async () => {
    const msListId = 'ms-list-orphan-server'
    const msTaskId = 'ms-task-orphan-server'
    const r1Id = await uuidv5(MS_TODO_UUID_NAMESPACE, `ms-todo:task:${msTaskId}:r1`)
    const restoredRecords = [
      {
        id: r1Id,
        kind: 'task' as const,
        version: 1,
        value: { title: '恢复的 R1 任务', status: 'notStarted' as const },
        createdAt: null,
        updatedAt: '2026-12-10T00:00:00.000Z',
        deletedAt: null,
      },
    ]
    const byId = new Map(restoredRecords.map(r => [
      r.id.toLowerCase(),
      r,
    ]))
    const idSet = new Set(byId.keys())

    expect(await isExistingMicrosoftTask(msListId, msTaskId, idSet)).toBe(true)
    expect((await resolveMicrosoftTaskSlot(msListId, msTaskId, byId)).status).toBe('live')

    const plan = await buildServerIncrementalImportPlan(
      {
        fetchedAt: Date.parse('2026-12-24T00:00:00.000Z'),
        lists: [
          {
            list: { id: msListId, displayName: '默认', wellknownListName: 'defaultList' },
            tasks: [
              {
                id: msTaskId,
                title: '恢复的 R1 任务',
                status: 'notStarted',
                createdDateTime: '2023-06-01T00:00:00.000Z',
                lastModifiedDateTime: '2023-06-02T00:00:00.000Z',
              },
            ],
          },
        ],
      },
      restoredRecords,
      {
        includeCompleted: false,
        nowMs: Date.parse('2026-12-24T00:00:00.000Z'),
      },
    )
    expect(plan.tasksToCreate).toHaveLength(0)
    expect(plan.skippedDuplicates).toBe(1)
    expect(plan.timestampRepairs).toEqual([
      {
        id: r1Id,
        createdAt: '2023-06-01T00:00:00.000Z',
        updatedAt: '2023-06-02T00:00:00.000Z',
        updateUpdatedAtOnlyIfVersion: 1,
      },
    ])
  })

  it('deduplicates pre-upgrade unscoped legacy attachments (committed and deleted, with or without msAtt.id) on non-primary task UUIDs', async () => {
    const db = new DatabaseSync(':memory:')
    initNodeSqliteSchema(db, MIGRATION_SQL)
    const store = createNodeSqliteStore(db)
    const uid = 'member-user-legacy-att-upgrade'
    const msListId = 'ms-list-custom-att'
    const msTaskId = 'ms-task-custom-att'
    const customTaskId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
    const pngBytes = Buffer.from([
      0x89,
      0x50,
      0x4E,
      0x47,
      0x0D,
      0x0A,
      0x1A,
      0x0A,
      0x00,
      0x00,
      0x00,
      0x0D,
      0x49,
      0x48,
      0x44,
      0x52,
      0x00,
      0x00,
      0x00,
      0x0C,
      0x00,
      0x00,
      0x00,
      0x0A,
      0x08,
      0x06,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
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
      0x82,
    ])
    const sha256 = await sha256Hex(pngBytes)
    const legacyCommittedId = `att_${(await uuidv5(MS_TODO_UUID_NAMESPACE, `ms-todo:att-id:${msListId}:${msTaskId}:ms-att-with-id`)).replace(/-/g, '')}`
    const legacyDeletedNoId = `att_${(await uuidv5(MS_TODO_UUID_NAMESPACE, `ms-todo:att-id:${msListId}:${msTaskId}:1:${sha256}`)).replace(/-/g, '')}`

    const config = resolveServerConfig({
      AUTH_MODE: 'external',
      PUBLIC_ORIGIN: 'https://todo-api.example.com',
      CORS_ORIGINS: 'https://todo.example.com',
      TODO_COS_BUCKET: 'yunlefun-todo-prod-1325586649',
      TODO_COS_REGION: 'ap-guangzhou',
      TODO_COS_SECRET_ID: 'cos-id',
      TODO_COS_SECRET_KEY: 'cos-key',
    })
    let putCalls = 0
    const cosClient = createCosAttachmentClient({
      bucket: config.attachmentCosBucket,
      region: config.attachmentCosRegion,
      secretId: config.attachmentCosSecretId,
      secretKey: config.attachmentCosSecretKey,
      fetchImpl: async (_input, init) => {
        if ((init?.method ?? 'GET').toUpperCase() === 'PUT')
          putCalls += 1
        return new Response(null, { status: 200 })
      },
    })

    try {
      await store.applyMutation(uid, {
        mutationId: '66666666-6666-4666-8666-000000000001',
        id: customTaskId,
        kind: 'task',
        version: 0,
        value: { title: '升级前已绑图任务', status: 'notStarted' },
        removeGroup: false,
        listId: null,
        requestHash: 'legacy-att-1',
        preserveGroupWhenOmitted: false,
      })

      const nowIso = '2026-12-24T00:00:00.000Z'
      // Seed pre-upgrade unscoped committed attachment and deleted fallback-seed attachment on the same customTaskId.
      await store.reserveAttachment(
        uid,
        {
          id: legacyCommittedId,
          taskId: customTaskId,
          mutationId: '66666666-6666-4666-8666-000000000002',
          name: 'existing.png',
          contentType: 'image/png',
          sizeBytes: pngBytes.byteLength,
          sha256,
          width: 12,
          height: 10,
          objectKey: `todo/test/${legacyCommittedId}.png`,
          stagingKey: null,
          reservationExpiresAt: '2026-12-24T01:00:00.000Z',
        },
        1024 * 1024,
        nowIso,
      )
      await store.commitAttachment(
        uid,
        customTaskId,
        legacyCommittedId,
        '66666666-6666-4666-8666-000000000002',
        nowIso,
        { width: 12, height: 10 },
      )
      await store.reserveAttachment(
        uid,
        {
          id: legacyDeletedNoId,
          taskId: customTaskId,
          mutationId: '66666666-6666-4666-8666-000000000003',
          name: 'deleted.png',
          contentType: 'image/png',
          sizeBytes: pngBytes.byteLength,
          sha256,
          width: 12,
          height: 10,
          objectKey: `todo/test/${legacyDeletedNoId}.png`,
          stagingKey: null,
          reservationExpiresAt: '2026-12-24T01:00:00.000Z',
        },
        1024 * 1024,
        nowIso,
      )
      await store.commitAttachment(
        uid,
        customTaskId,
        legacyDeletedNoId,
        '66666666-6666-4666-8666-000000000003',
        nowIso,
        { width: 12, height: 10 },
      )
      await store.deleteAttachment(uid, customTaskId, legacyDeletedNoId, nowIso)

      const report = await transferMicrosoftAttachmentsWithToken({
        uid,
        msAccessToken: 'ms-token-legacy-upgrade',
        items: [
          {
            targetTaskId: customTaskId,
            msListId,
            msTaskId,
            taskTitle: '升级前已绑图任务',
          },
        ],
        store,
        config,
        attachmentImporter: {
          store,
          cosClient,
          quotaResolver: async () => ({
            quotaBytes: 1024 * 1024,
            externalUsedBytes: 0,
            membershipActive: true,
            source: 'membership' as const,
          }),
        },
        fetchImpl: async () => Response.json({
          value: [
            {
              '@odata.type': '#microsoft.graph.taskFileAttachment',
              'id': 'ms-att-with-id',
              'name': 'existing.png',
              'contentType': 'image/png',
              'size': pngBytes.byteLength,
              'contentBytes': pngBytes.toString('base64'),
            },
            {
              '@odata.type': '#microsoft.graph.taskFileAttachment',
              'name': 'deleted.png',
              'contentType': 'image/png',
              'size': pngBytes.byteLength,
              'contentBytes': pngBytes.toString('base64'),
            },
          ],
        }),
      })

      expect(report.importedCount).toBe(0)
      expect(report.skippedCount).toBe(2)
      expect(report.skippedItems.map(item => item.reason)).toEqual([
        'already_exists',
        'already_exists',
      ])
      expect(putCalls).toBe(0)
      const attCount = db.prepare(`SELECT COUNT(*) AS cnt FROM todo_attachments WHERE uid = ? AND task_id = ?`).get(uid, customTaskId) as { cnt: number }
      expect(attCount.cnt).toBe(2)
    }
    finally {
      db.close()
    }
  })

  it('repairs :r1 and :r16 tasks without calling syncPage even when unrelated live tasks remain unmatched', async () => {
    const db = new DatabaseSync(':memory:')
    initNodeSqliteSchema(db, MIGRATION_SQL)
    const baseStore = createNodeSqliteStore(db)
    const uid = 'user-large-account-repair'
    const msListId = 'ms-list-large'
    const msTaskR1 = 'ms-task-large-r1'
    const msTaskR16 = 'ms-task-large-r16'
    const idR1 = await uuidv5(MS_TODO_UUID_NAMESPACE, `ms-todo:task:${msTaskR1}:r1`)
    const idR16 = await uuidv5(MS_TODO_UUID_NAMESPACE, `ms-todo:task:${msTaskR16}:r16`)
    const unrelatedLiveId = '99999999-9999-4999-8999-000000000001'

    try {
      await baseStore.applyMutation(uid, {
        mutationId: '77777777-7777-4777-8777-000000000001',
        id: idR1,
        kind: 'task',
        version: 0,
        value: { title: '大规模账号 R1', status: 'notStarted' },
        removeGroup: false,
        listId: null,
        requestHash: 'large-r1',
        preserveGroupWhenOmitted: false,
      }, '2026-12-10T00:00:00.000Z')
      await baseStore.applyMutation(uid, {
        mutationId: '77777777-7777-4777-8777-000000000002',
        id: idR16,
        kind: 'task',
        version: 0,
        value: { title: '大规模账号 R16', status: 'notStarted' },
        removeGroup: false,
        listId: null,
        requestHash: 'large-r16',
        preserveGroupWhenOmitted: false,
      }, '2026-12-10T00:00:00.000Z')
      await baseStore.applyMutation(uid, {
        mutationId: '77777777-7777-4777-8777-000000000003',
        id: unrelatedLiveId,
        kind: 'task',
        version: 0,
        value: { title: '已完成本地任务', status: 'completed' },
        removeGroup: false,
        listId: null,
        requestHash: 'large-unrelated',
        preserveGroupWhenOmitted: false,
      }, '2026-12-10T00:00:00.000Z')
      db.prepare(`UPDATE todo_records SET created_at = NULL WHERE uid = ? AND id IN (?, ?)`).run(uid, idR1, idR16)

      let syncPageCalls = 0
      const wrappedStore: typeof baseStore = {
        ...baseStore,
        async syncPage() {
          syncPageCalls += 1
          throw new Error('syncPage must not be called during timestamp repair')
        },
      }

      const report = await repairMicrosoftTimestampsWithToken({
        uid,
        msAccessToken: 'ms-token-large',
        msListIds: [msListId],
        store: wrappedStore,
        config: { msTodoGraphOrigin: 'https://graph.microsoft.com' },
        now: () => Date.parse('2026-12-24T00:00:00.000Z'),
        fetchImpl: async () => Response.json({
          value: [
            {
              id: msTaskR1,
              createdDateTime: '2023-07-01T00:00:00.000Z',
              lastModifiedDateTime: '2023-07-02T00:00:00.000Z',
            },
            {
              id: msTaskR16,
              createdDateTime: '2023-08-01T00:00:00.000Z',
              lastModifiedDateTime: '2023-08-02T00:00:00.000Z',
            },
            {
              id: 'ms-unmatched-completed',
              createdDateTime: '2023-09-01T00:00:00.000Z',
              lastModifiedDateTime: '2023-09-02T00:00:00.000Z',
            },
          ],
        }),
      })

      expect(syncPageCalls).toBe(0)
      expect(report.repairedCount).toBe(2)
      expect(report.repairedTaskIds.sort()).toEqual([
        idR1,
        idR16,
      ].sort())

      const live = await baseStore.exportLiveRecords(uid)
      expect(live.find(r => r.id === idR1)?.createdAt).toBe('2023-07-01T00:00:00.000Z')
      expect(live.find(r => r.id === idR16)?.createdAt).toBe('2023-08-01T00:00:00.000Z')
    }
    finally {
      db.close()
    }
  })

  it('fails closed on legacy attachment read errors and respects active legacy reservations', async () => {
    const db = new DatabaseSync(':memory:')
    initNodeSqliteSchema(db, MIGRATION_SQL)
    const baseStore = createNodeSqliteStore(db)
    const uid = 'member-user-legacy-att-safety'
    const msListId = 'ms-list-legacy-safety'
    const msTaskId = 'ms-task-legacy-safety'
    const customTaskId = 'cccccccc-dddd-4eee-8fff-000000000001'
    const pngBytes = Buffer.from([
      0x89,
      0x50,
      0x4E,
      0x47,
      0x0D,
      0x0A,
      0x1A,
      0x0A,
      0x00,
      0x00,
      0x00,
      0x0D,
      0x49,
      0x48,
      0x44,
      0x52,
      0x00,
      0x00,
      0x00,
      0x0C,
      0x00,
      0x00,
      0x00,
      0x0A,
      0x08,
      0x06,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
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
      0x82,
    ])
    const sha256 = await sha256Hex(pngBytes)
    const legacyWithId = `att_${(await uuidv5(MS_TODO_UUID_NAMESPACE, `ms-todo:att-id:${msListId}:${msTaskId}:ms-att-safe-1`)).replace(/-/g, '')}`
    const legacyNoId = `att_${(await uuidv5(MS_TODO_UUID_NAMESPACE, `ms-todo:att-id:${msListId}:${msTaskId}:1:${sha256}`)).replace(/-/g, '')}`
    const config = resolveServerConfig({
      AUTH_MODE: 'external',
      PUBLIC_ORIGIN: 'https://todo-api.example.com',
      CORS_ORIGINS: 'https://todo.example.com',
      TODO_COS_BUCKET: 'yunlefun-todo-prod-1325586649',
      TODO_COS_REGION: 'ap-guangzhou',
      TODO_COS_SECRET_ID: 'cos-id',
      TODO_COS_SECRET_KEY: 'cos-key',
    })
    let putCalls = 0
    const cosClient = createCosAttachmentClient({
      bucket: config.attachmentCosBucket,
      region: config.attachmentCosRegion,
      secretId: config.attachmentCosSecretId,
      secretKey: config.attachmentCosSecretKey,
      fetchImpl: async (_input, init) => {
        if ((init?.method ?? 'GET').toUpperCase() === 'PUT')
          putCalls += 1
        return new Response(null, { status: 200 })
      },
    })
    const graphFetch: typeof fetch = async () => Response.json({
      value: [
        {
          '@odata.type': '#microsoft.graph.taskFileAttachment',
          'id': 'ms-att-safe-1',
          'name': 'with-id.png',
          'contentType': 'image/png',
          'size': pngBytes.byteLength,
          'contentBytes': pngBytes.toString('base64'),
        },
        {
          '@odata.type': '#microsoft.graph.taskFileAttachment',
          'name': 'no-id.png',
          'contentType': 'image/png',
          'size': pngBytes.byteLength,
          'contentBytes': pngBytes.toString('base64'),
        },
      ],
    })

    try {
      await baseStore.applyMutation(uid, {
        mutationId: '88888888-8888-4888-8888-000000000001',
        id: customTaskId,
        kind: 'task',
        version: 0,
        value: { title: '兼容校验任务', status: 'notStarted' },
        removeGroup: false,
        listId: null,
        requestHash: 'legacy-safe-1',
        preserveGroupWhenOmitted: false,
      })

      // 1. Transient read failure on legacy IDs must fail closed without uploading.
      const failingStore: typeof baseStore = {
        ...baseStore,
        async getAttachment(targetUid, attId) {
          if (attId === legacyWithId || attId === legacyNoId)
            throw new Error('transient db timeout')
          return baseStore.getAttachment(targetUid, attId)
        },
      }
      const errReport = await transferMicrosoftAttachmentsWithToken({
        uid,
        msAccessToken: 'ms-token-safe-err',
        items: [
          {
            targetTaskId: customTaskId,
            msListId,
            msTaskId,
            taskTitle: '兼容校验任务',
          },
        ],
        store: baseStore,
        config,
        attachmentImporter: {
          store: failingStore,
          cosClient,
          quotaResolver: async () => ({
            quotaBytes: 1024 * 1024,
            externalUsedBytes: 0,
            membershipActive: true,
            source: 'membership' as const,
          }),
        },
        fetchImpl: graphFetch,
        now: () => Date.parse('2026-12-24T00:00:00.000Z'),
      })
      expect(errReport.importedCount).toBe(0)
      expect(errReport.skippedItems.map(item => item.reason)).toEqual([
        'download_failed',
        'download_failed',
      ])
      expect(putCalls).toBe(0)

      // 2. Active unexpired legacy reservations must block duplicate uploads under scoped keys.
      await baseStore.reserveAttachment(
        uid,
        {
          id: legacyWithId,
          taskId: customTaskId,
          mutationId: '88888888-8888-4888-8888-000000000002',
          name: 'with-id.png',
          contentType: 'image/png',
          sizeBytes: pngBytes.byteLength,
          sha256,
          width: 12,
          height: 10,
          objectKey: `todo/test/${legacyWithId}.png`,
          stagingKey: null,
          reservationExpiresAt: '2026-12-24T01:00:00.000Z',
        },
        1024 * 1024,
        '2026-12-24T00:00:00.000Z',
      )
      await baseStore.reserveAttachment(
        uid,
        {
          id: legacyNoId,
          taskId: customTaskId,
          mutationId: '88888888-8888-4888-8888-000000000003',
          name: 'no-id.png',
          contentType: 'image/png',
          sizeBytes: pngBytes.byteLength,
          sha256,
          width: 12,
          height: 10,
          objectKey: `todo/test/${legacyNoId}.png`,
          stagingKey: null,
          reservationExpiresAt: '2026-12-24T01:00:00.000Z',
        },
        1024 * 1024,
        '2026-12-24T00:00:00.000Z',
      )
      const reservedReport = await transferMicrosoftAttachmentsWithToken({
        uid,
        msAccessToken: 'ms-token-safe-reserved',
        items: [
          {
            targetTaskId: customTaskId,
            msListId,
            msTaskId,
            taskTitle: '兼容校验任务',
          },
        ],
        store: baseStore,
        config,
        attachmentImporter: {
          store: baseStore,
          cosClient,
          quotaResolver: async () => ({
            quotaBytes: 1024 * 1024,
            externalUsedBytes: 0,
            membershipActive: true,
            source: 'membership' as const,
          }),
        },
        fetchImpl: graphFetch,
        now: () => Date.parse('2026-12-24T00:30:00.000Z'),
      })
      expect(reservedReport.importedCount).toBe(0)
      expect(reservedReport.skippedItems.map(item => item.reason)).toEqual([
        'download_failed',
        'download_failed',
      ])
      expect(putCalls).toBe(0)
    }
    finally {
      db.close()
    }
  })

  it('reuses a backup-restored renamed live :v2 list without original tombstone in server incremental planning', async () => {
    const msListId = 'ms-list-server-restored-v2'
    const v2ListId = await uuidv5(MS_TODO_UUID_NAMESPACE, `ms-todo:list:${msListId}:v2`)
    const plan = await buildServerIncrementalImportPlan(
      {
        fetchedAt: Date.parse('2026-12-24T00:00:00.000Z'),
        lists: [
          {
            list: { id: msListId, displayName: '微软旧标题' },
            tasks: [
              { id: 'ms-task-into-v2', title: '新任务', status: 'notStarted' },
            ],
          },
        ],
      },
      [
        {
          id: v2ListId,
          kind: 'list',
          version: 1,
          value: { title: '用户重命名后的 V2 清单' },
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-02T00:00:00.000Z',
          deletedAt: null,
        },
      ],
      {
        includeCompleted: false,
        nowMs: Date.parse('2026-12-24T00:00:00.000Z'),
      },
    )
    expect(plan.listsToCreate).toHaveLength(0)
    expect(plan.tasksToCreate).toHaveLength(1)
    expect((plan.tasksToCreate[0].value as { listId?: string }).listId).toBe(v2ListId)
  })
})
