import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { createServerApp } from '../app.js'
import { resolveServerConfig } from '../config.js'
import { decryptSecret, encryptSecret } from '../crypto.js'
import { MS_TODO_UUID_NAMESPACE, uuidv5 } from '../integrations/microsoft-todo.js'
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
const MIGRATION_SQL = `${MIGRATION_0001}\n\n${MIGRATION_0002}\n\n${MIGRATION_0003}`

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
})
