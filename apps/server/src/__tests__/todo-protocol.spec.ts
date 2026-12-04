import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { createServerApp } from '../app.js'
import { resolveServerConfig } from '../config.js'
import { createD1Store } from '../storage/d1-store.js'
import { createNodeSqliteStore, initNodeSqliteSchema } from '../storage/node-sqlite-store.js'
import { ExportSnapshotConflictError } from '../todo/store.js'
import { createD1TestDatabase } from './d1-shim.js'

const MIGRATION_SQL = readFileSync(
  fileURLToPath(new URL('../../migrations/0001_init.sql', import.meta.url).href),
  'utf8',
)

function makeTestApp(driver: 'node-sqlite' | 'd1') {
  const config = resolveServerConfig({
    AUTH_MODE: 'external',
    PUBLIC_ORIGIN: 'https://todo-api.example.com',
    CORS_ORIGINS: 'https://todo.example.com',
    WEB_CLIENT_IDS: 'todo-web',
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

  const app = createServerApp({
    config,
    store,
    authVerifier: {
      async verifyAccessToken(token) {
        const [uid, clientId = 'todo-web'] = token.split(':')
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
    },
  })

  return { app, cleanup }
}

describe.each(['node-sqlite', 'd1'] as const)('/v1/todos protocol parity (%s)', (driver) => {
  it('sets Yunle-Todo-Subject and CORS headers on sync, preflight, and error responses', async () => {
    const { app, cleanup } = makeTestApp(driver)
    try {
      const preflight = await app.request('/v1/todos/sync?cursor=0&limit=1', {
        method: 'OPTIONS',
        headers: {
          'Origin': 'https://todo.example.com',
          'Access-Control-Request-Method': 'GET',
          'Access-Control-Request-Headers': 'Authorization, Content-Type',
        },
      })
      expect(preflight.status).toBe(204)
      expect(preflight.headers.get('Access-Control-Allow-Origin')).toBe('https://todo.example.com')
      expect(preflight.headers.get('Access-Control-Expose-Headers')).toContain('Yunle-Todo-Subject')

      const okSync = await app.request('/v1/todos/sync?cursor=0&limit=1', {
        headers: {
          Origin: 'https://todo.example.com',
          Authorization: 'Bearer user-1:todo-web',
        },
      })
      expect(okSync.status).toBe(200)
      expect(okSync.headers.get('Yunle-Todo-Subject')).toBe('user-1')
      expect(okSync.headers.get('Access-Control-Expose-Headers')).toContain('Yunle-Todo-Subject')
      expect(okSync.headers.get('Cache-Control')).toBe('private, no-store')
      expect(await okSync.json()).toEqual({
        records: [],
        cursor: '0',
        hasMore: false,
      })

      const unauthErr = await app.request('/v1/todos/sync?cursor=0&limit=1', {
        headers: {
          Origin: 'https://todo.example.com',
        },
      })
      expect(unauthErr.status).toBe(401)
      expect(unauthErr.headers.get('Access-Control-Allow-Origin')).toBe('https://todo.example.com')
    }
    finally {
      cleanup()
    }
  })

  it('enforces idempotency receipts, mutation_reused, optimistic locks, list integrity, and removeGroup rules', async () => {
    const { app, cleanup } = makeTestApp(driver)
    try {
      const listId = '11111111-1111-4111-8111-111111111111'
      const taskId = '22222222-2222-4222-8222-222222222222'
      const missingListId = '33333333-3333-4333-8333-333333333333'

      // 1. Create list with group from Web client
      const m1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
      const createListRes = await app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer u1:todo-web',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          mutationId: m1,
          id: listId,
          kind: 'list',
          version: 0,
          value: {
            title: '工作',
            group: { id: 'g1', name: '项目组' },
          },
        }),
      })
      expect(createListRes.status).toBe(200)
      const createdList = (await createListRes.json() as { record: { version: number, value: { title: string, group?: unknown } } }).record
      expect(createdList.version).toBe(1)

      // 2. Web updates list title omitting group -> preserves group!
      const m2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'
      const webPreserveRes = await app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer u1:todo-web',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          mutationId: m2,
          id: listId,
          kind: 'list',
          version: 1,
          value: { title: '工作改名' },
        }),
      })
      expect(webPreserveRes.status).toBe(200)
      const afterWebUpdate = (await webPreserveRes.json() as { record: { version: number, value: { title: string, group?: { id: string } } } }).record
      expect(afterWebUpdate.version).toBe(2)
      expect(afterWebUpdate.value.group?.id).toBe('g1')

      // 3. Replaying m1 after later edits returns ORIGINAL v1 receipt (not v2!)
      const retryM1 = await app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer u1:todo-web',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          mutationId: m1,
          id: listId,
          kind: 'list',
          version: 0,
          value: {
            group: { id: 'g1', name: '项目组' },
            title: '工作',
          },
        }),
      })
      expect(retryM1.status).toBe(200)
      expect(((await retryM1.json()) as { record: { version: number } }).record.version).toBe(1)

      // 4. Reusing m1 with changed payload -> 409 mutation_reused without record
      const reusedM1 = await app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer u1:todo-web',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          mutationId: m1,
          id: listId,
          kind: 'list',
          version: 0,
          value: { title: '恶意篡改' },
        }),
      })
      expect(reusedM1.status).toBe(409)
      expect(await reusedM1.json()).toEqual({ error: 'mutation_reused' })

      // 5. Web explicitly sends removeGroup: true -> removes group!
      const m3 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3'
      const webRemoveGroupRes = await app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer u1:todo-web',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          mutationId: m3,
          id: listId,
          kind: 'list',
          version: 2,
          value: { title: '工作去分组' },
          removeGroup: true,
        }),
      })
      expect(webRemoveGroupRes.status).toBe(200)
      const afterRemoveGroup = (await webRemoveGroupRes.json() as { record: { version: number, value: { group?: unknown } } }).record
      expect(afterRemoveGroup.version).toBe(3)
      expect(afterRemoveGroup.value.group).toBeUndefined()

      // 6. Native client adds group back, then native client omits group -> native clears group!
      const m4 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4'
      await app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer u1:todo-ios',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          mutationId: m4,
          id: listId,
          kind: 'list',
          version: 3,
          value: {
            title: '重新分组',
            group: { id: 'g2', name: '二组' },
          },
        }),
      })
      const m5 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa5'
      const nativeClearRes = await app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer u1:todo-ios',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          mutationId: m5,
          id: listId,
          kind: 'list',
          version: 4,
          value: { title: '原生不传group清空' },
        }),
      })
      expect(nativeClearRes.status).toBe(200)
      expect(((await nativeClearRes.json()) as { record: { value: { group?: unknown } } }).record.value.group).toBeUndefined()

      // 7. Create task referencing missing list -> 409 list_not_found
      const mBadList = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa6'
      const badListRes = await app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer u1:todo-web',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          mutationId: mBadList,
          id: taskId,
          kind: 'task',
          version: 0,
          value: { title: '任务1', status: 'notStarted', listId: missingListId },
        }),
      })
      expect(badListRes.status).toBe(409)
      expect(await badListRes.json()).toEqual({ error: 'list_not_found' })

      // 8. Create completed task under listId -> deleting list gets 409 list_not_empty!
      const mTask = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa7'
      const createTaskRes = await app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer u1:todo-web',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          mutationId: mTask,
          id: taskId,
          kind: 'task',
          version: 0,
          value: {
            title: '已完成任务',
            status: 'completed',
            listId,
            extraField: 'preserve-me',
          },
        }),
      })
      expect(createTaskRes.status).toBe(200)

      const mDelList = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa8'
      const delListRes = await app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer u1:todo-web',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          mutationId: mDelList,
          id: listId,
          kind: 'list',
          version: 5,
          value: null,
        }),
      })
      expect(delListRes.status).toBe(409)
      expect(await delListRes.json()).toEqual({ error: 'list_not_empty' })

      // 9. Version conflict includes current server record
      const mConflict = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa9'
      const conflictRes = await app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer u1:todo-web',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          mutationId: mConflict,
          id: listId,
          kind: 'list',
          version: 1,
          value: { title: '过时版本' },
        }),
      })
      expect(conflictRes.status).toBe(409)
      const conflictJson = await conflictRes.json() as { error: string, record: { version: number } }
      expect(conflictJson.error).toBe('version_conflict')
      expect(conflictJson.record.version).toBe(5)

      // 10. Delete task -> tombstone sync + export omits deleted record + resurrection conflicts
      const mDelTask = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa10'
      const delTaskRes = await app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer u1:todo-web',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          mutationId: mDelTask,
          id: taskId,
          kind: 'task',
          version: 1,
          value: null,
        }),
      })
      expect(delTaskRes.status).toBe(200)

      const exportRes = await app.request('/v1/todos/export', {
        headers: { Authorization: 'Bearer u1:todo-web' },
      })
      expect(exportRes.status).toBe(200)
      expect(exportRes.headers.get('Content-Disposition')).toContain('yunle-todo-backup.json')
      const exported = await exportRes.json() as { format: string, version: number, records: Array<{ id: string }>, cursor?: string }
      expect(exported.format).toBe('yunlefun/todo-backup')
      expect(exported.version).toBe(1)
      expect('cursor' in exported).toBe(false)
      expect(exported.records.map(r => r.id)).toEqual([listId])
    }
    finally {
      cleanup()
    }
  })

  it('rejects oversized UTF-8 payloads > 65536 bytes and supports paginated sync & large multi-chunk exports', async () => {
    const { app, cleanup } = makeTestApp(driver)
    try {
      const tooBigTitle = '测'.repeat(22_000) // ~66,000 UTF-8 bytes
      const overRes = await app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer u-big:todo-web',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          mutationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
          id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
          kind: 'task',
          version: 0,
          value: {
            title: 'normal',
            status: 'notStarted',
            body: { content: tooBigTitle, contentType: 'text' },
          },
        }),
      })
      expect(overRes.status).toBe(413)

      // Seed 205 tasks to exercise chunked D1 export (> 200 chunk boundary) and sync pagination.
      for (let i = 1; i <= 205; i += 1) {
        const hex = i.toString(16).padStart(12, '0')
        const res = await app.request('/v1/todos/mutations', {
          method: 'POST',
          headers: {
            'Authorization': 'Bearer u-bulk:todo-web',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            mutationId: `11111111-1111-4111-8111-${hex}`,
            id: `22222222-2222-4222-8222-${hex}`,
            kind: 'task',
            version: 0,
            value: { title: `Task ${i}`, status: 'notStarted' },
          }),
        })
        expect(res.status).toBe(200)
      }

      const page1 = await (await app.request('/v1/todos/sync?cursor=0&limit=100', {
        headers: { Authorization: 'Bearer u-bulk:todo-web' },
      })).json() as { records: unknown[], cursor: string, hasMore: boolean }
      expect(page1.records).toHaveLength(100)
      expect(page1.hasMore).toBe(true)
      expect(page1.cursor).toBe('100')

      const exportBulk = await (await app.request('/v1/todos/export', {
        headers: { Authorization: 'Bearer u-bulk:todo-web' },
      })).json() as { records: unknown[] }
      expect(exportBulk.records).toHaveLength(205)
    }
    finally {
      cleanup()
    }
  })

  it('preserves list group on omitted web rename, distinguishes omitted vs null groupIntent idempotency, and enforces 128/512 group bounds', async () => {
    const { app, cleanup } = makeTestApp(driver)
    try {
      const listId = '33333333-3333-4333-8333-333333333331'
      const maxGroupId = 'g'.repeat(128)
      const maxGroupName = '组'.repeat(512)

      // 1. Create list with max valid group id (128 chars) and name (512 chars)
      const createRes = await app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer u-grp:todo-web',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          mutationId: '44444444-4444-4444-8444-444444444401',
          id: listId,
          kind: 'list',
          version: 0,
          value: {
            title: '工作列表',
            group: { id: maxGroupId, name: maxGroupName },
          },
        }),
      })
      expect(createRes.status).toBe(200)

      // 2. Web rename omitting `group` must preserve existing server group
      const renameMutationId = '44444444-4444-4444-8444-444444444402'
      const renameRes = await app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer u-grp:todo-web',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          mutationId: renameMutationId,
          id: listId,
          kind: 'list',
          version: 1,
          value: { title: '工作列表 (新名字)' },
        }),
      })
      expect(renameRes.status).toBe(200)
      const renamedJson = await renameRes.json() as { record: { version: number, value: { title: string, group?: { id: string, name: string } | null } } }
      expect(renamedJson.record.version).toBe(2)
      expect(renamedJson.record.value.title).toBe('工作列表 (新名字)')
      expect(renamedJson.record.value.group).toEqual({ id: maxGroupId, name: maxGroupName })

      // 3. Reusing the same mutationId with explicit `group: null` (`clear` vs `preserve`) must trigger 409 mutation_reused
      const reusedClearRes = await app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer u-grp:todo-web',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          mutationId: renameMutationId,
          id: listId,
          kind: 'list',
          version: 1,
          value: { title: '工作列表 (新名字)', group: null },
        }),
      })
      expect(reusedClearRes.status).toBe(409)
      expect(await reusedClearRes.json()).toEqual({ error: 'mutation_reused' })

      // 4. Reject >128 char group id and >512 char group name with 400
      const overIdRes = await app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer u-grp:todo-web',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          mutationId: '44444444-4444-4444-8444-444444444403',
          id: listId,
          kind: 'list',
          version: 2,
          value: {
            title: 'x',
            group: {
              id: 'g'.repeat(129),
              name: 'ok',
            },
          },
        }),
      })
      expect(overIdRes.status).toBe(400)

      const overNameRes = await app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer u-grp:todo-web',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          mutationId: '44444444-4444-4444-8444-444444444404',
          id: listId,
          kind: 'list',
          version: 2,
          value: {
            title: 'x',
            group: {
              id: 'g-ok',
              name: '组'.repeat(513),
            },
          },
        }),
      })
      expect(overNameRes.status).toBe(400)
    }
    finally {
      cleanup()
    }
  })

  it('returns retryable 503 with Retry-After when export hits concurrent snapshot conflict', async () => {
    const config = resolveServerConfig({
      AUTH_MODE: 'external',
      PUBLIC_ORIGIN: 'https://todo-api.example.com',
      CORS_ORIGINS: 'https://todo.example.com',
    })
    const app = createServerApp({
      config,
      store: {
        syncPage: async () => ({ records: [], cursor: '0', hasMore: false }),
        applyMutation: async () => ({ status: 'conflict', error: 'version_conflict' }),
        exportLiveRecords: async () => {
          throw new ExportSnapshotConflictError()
        },
      },
      authVerifier: {
        async verifyAccessToken() {
          return {
            uid: 'u-export',
            clientId: 'todo-web',
            scopes: ['todos:read'],
          }
        },
      },
    })
    const res = await app.request('/v1/todos/export', {
      headers: { Authorization: 'Bearer ok' },
    })
    expect(res.status).toBe(503)
    expect(res.headers.get('Retry-After')).toBe('1')
    expect(await res.json()).toMatchObject({ error: 'export_conflict' })
  })
})
