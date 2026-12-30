import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { createServerApp } from '../app.js'
import { resolveServerConfig } from '../config.js'
import { buildOpenApiSpec, SCALAR_SCRIPT_URL } from '../openapi.js'
import { createD1Store } from '../storage/d1-store.js'
import { createNodeSqliteStore, initNodeSqliteSchema } from '../storage/node-sqlite-store.js'
import { ExportSnapshotConflictError } from '../todo/store.js'
import { createD1TestDatabase } from './d1-shim.js'
import { verifySidebar } from './sidebar.js'
import { verifyTaskActivity } from './task-activity.js'

const MIGRATION_SQL = `${readFileSync(
  fileURLToPath(new URL('../../migrations/0001_init.sql', import.meta.url).href),
  'utf8',
)}\n\n${readFileSync(
  fileURLToPath(new URL('../../migrations/0011_todo_mutations_retention.sql', import.meta.url).href),
  'utf8',
)}\n\n${readFileSync(
  fileURLToPath(new URL('../../migrations/0012_todo_record_created_at.sql', import.meta.url).href),
  'utf8',
)}\n\n${readFileSync(
  fileURLToPath(new URL('../../migrations/0013_todo_last_activity.sql', import.meta.url).href),
  'utf8',
)}${readFileSync(fileURLToPath(new URL('../../migrations/0015_sidebar.sql', import.meta.url).href), 'utf8')}`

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
        const [uid, clientId = 'todo-web'] = token.split('.')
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

  return { app, store, cleanup }
}

describe.each(['node-sqlite', 'd1'] as const)('/v1/todos protocol parity (%s)', (driver) => {
  it('resolves simultaneous first-device migrations without replacing the winner', async () => {
    const { app, cleanup } = makeTestApp(driver)
    try {
      const migrate = async (root: string[]) => {
        const response = await app.request('/v1/todos/sync?sidebar=0', {
          method: 'POST',
          headers: { 'Authorization': 'Bearer sidebar-upgrade-tester', 'Content-Type': 'application/json' },
          body: JSON.stringify({
            token: crypto.randomUUID(),
            order: { root },
            moved: [],
          }),
        })
        expect(response.status).toBe(200)
        return response.json()
      }
      const [first, second] = await Promise.all([
        migrate(['list:a', 'group:g']),
        migrate(['group:g', 'list:a']),
      ])
      expect(first).toEqual(second)
      expect(first).toHaveProperty('sidebar.revision', 1)
    }
    finally { cleanup() }
  })
  it('exchanges order only on the first opted-in sync page, keeping legacy payloads intact', async () => {
    const { app, cleanup } = makeTestApp(driver)
    const headers = { 'Authorization': 'Bearer sidebar-test-user.todo-web', 'Content-Type': 'application/json' }
    const url = '/v1/todos/sync?cursor=0'
    try {
      const order = {
        'root': ['group:x', 'list:x'],
        'group:x': ['list:z'],
      }
      const post = (moved: string[]) => app.request(`${url}&sidebar=0`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ order, moved, token: 'request-1' }),
      })
      expect((await post(['list:missing'])).status).toBe(400)
      expect(await (await post([])).json()).toMatchObject({
        sidebar: { revision: 1, order },
        records: [],
        cursor: '0',
      })
      expect(await (await app.request(url, { headers })).json()).not.toHaveProperty('sidebar')
      expect(await (await app.request(`${url}&sidebar=1`, { headers })).json()).not.toHaveProperty('sidebar')
      expect(await (await app.request(`${url}&sidebar=0`, { headers })).json()).toHaveProperty('sidebar.order', order)
    }
    finally { cleanup() }
  })
  it('preserves lastActivityAt through organization, imports, replays and conflict responses', async () => {
    const { store, cleanup } = makeTestApp(driver)
    try {
      await verifySidebar(store)
      await verifyTaskActivity(store)
    }
    finally {
      cleanup()
    }
  })

  it('keeps an idle SSE stream alive through a 15-second proxy timeout and cleans up on abort', async () => {
    const { app, cleanup } = makeTestApp(driver)
    const controller = new AbortController()
    vi.useFakeTimers()
    try {
      const response = await app.request('/v1/todos/events', {
        headers: { Authorization: 'Bearer u-sse.todo-web.token123' },
        signal: controller.signal,
      })
      expect(response.status).toBe(200)
      const reader = response.body!.getReader()
      const decoder = new TextDecoder()
      expect(decoder.decode((await reader.read()).value)).toContain('event: connected')

      // Like the edge proxy, reset the idle deadline only when bytes arrive.
      const frames: string[] = []
      const consume = async () => {
        while (true) {
          const timeout = setTimeout(() => controller.abort(), 15_000)
          const { done, value } = await reader.read()
          clearTimeout(timeout)
          if (done)
            return
          frames.push(decoder.decode(value))
        }
      }
      const finished = consume()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(controller.signal.aborted).toBe(false)
      expect(frames).toEqual(Array.from({ length: 6 }).fill(': ping\n\n'))
      controller.abort()
      await finished
      expect(vi.getTimerCount()).toBe(0)
    }
    finally {
      controller.abort()
      vi.useRealTimers()
      cleanup()
    }
  })

  it('validates optional additionalReminders on personal tasks', async () => {
    const { app, cleanup } = makeTestApp(driver)
    const headers = {
      'Authorization': 'Bearer u-rem.todo-web.token123',
      'Content-Type': 'application/json',
    }
    try {
      const okRes = await app.request('/v1/todos/mutations', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          mutationId: crypto.randomUUID(),
          id: crypto.randomUUID(),
          kind: 'task',
          version: 0,
          value: {
            title: '多提醒任务',
            status: 'notStarted',
            isReminderOn: true,
            reminderDateTime: { dateTime: '2027-01-14T12:30:00', timeZone: 'Asia/Shanghai' },
            additionalReminders: [
              { id: 'rem-2', dateTime: '2027-01-14T18:30:00', timeZone: 'Asia/Shanghai' },
            ],
          },
        }),
      })
      expect(okRes.status).toBe(200)
      const okBody = await okRes.json() as { record: { value: { additionalReminders: unknown[] } } }
      expect(okBody.record.value.additionalReminders).toHaveLength(1)

      const invalidCases = [
        'not-an-array',
        [
          { id: 'r1', dateTime: '2027-01-14T13:00:00' },
          { id: 'r2', dateTime: '2027-01-14T14:00:00' },
          { id: 'r3', dateTime: '2027-01-14T15:00:00' },
          { id: 'r4', dateTime: '2027-01-14T16:00:00' },
          { id: 'r5', dateTime: '2027-01-14T17:00:00' },
        ],
        [
          { id: 'primary', dateTime: '2027-01-14T18:30:00' },
        ],
        [
          { id: '', dateTime: '2027-01-14T18:30:00' },
        ],
        [
          { id: 'rem-bad\0id', dateTime: '2027-01-14T18:30:00' },
        ],
        [
          { id: 'dup', dateTime: '2027-01-14T18:30:00' },
          { id: 'dup', dateTime: '2027-01-14T19:30:00' },
        ],
        [
          { id: 'r1', dateTime: '' },
        ],
        [
          {
            id: 'r1',
            dateTime: '2027-01-14T18:30:00',
            timeZone: 'x'.repeat(129),
          },
        ],
      ]
      for (const bad of invalidCases) {
        const res = await app.request('/v1/todos/mutations', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            mutationId: crypto.randomUUID(),
            id: crypto.randomUUID(),
            kind: 'task',
            version: 0,
            value: {
              title: '非法提醒',
              status: 'notStarted',
              additionalReminders: bad,
            },
          }),
        })
        expect(res.status).toBe(400)
        const body = await res.json() as { error: string }
        expect(body.error).toBe('invalid_reminders')
      }
    }
    finally {
      cleanup()
    }
  })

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
          Authorization: 'Bearer user-1.todo-web.token1234',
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

      const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const unauthErr = await app.request('/v1/todos/sync?cursor=0&limit=1', {
        headers: {
          Origin: 'https://todo.example.com',
        },
      })
      const messages = warning.mock.calls.map(args => args[0])
      warning.mockRestore()
      expect(messages).toHaveLength(1)
      expect(JSON.parse(messages[0])).toEqual({
        service: 'todo-api',
        requestId: unauthErr.headers.get('x-request-id'),
        status: 401,
        method: 'GET',
        durationMs: expect.any(Number),
      })
      expect(unauthErr.status).toBe(401)
      expect(unauthErr.headers.get('x-request-id')).toMatch(/^[a-f0-9-]{36}$/)
      expect(unauthErr.headers.get('x-request-id')).not.toBe(okSync.headers.get('x-request-id'))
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
          'Authorization': 'Bearer u1.todo-web.token123456',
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
          'Authorization': 'Bearer u1.todo-web.token123456',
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
          'Authorization': 'Bearer u1.todo-web.token123456',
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
          'Authorization': 'Bearer u1.todo-web.token123456',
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
          'Authorization': 'Bearer u1.todo-web.token123456',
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
          'Authorization': 'Bearer u1.todo-ios.token123456',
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
          'Authorization': 'Bearer u1.todo-ios.token123456',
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
          'Authorization': 'Bearer u1.todo-web.token123456',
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
          'Authorization': 'Bearer u1.todo-web.token123456',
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
          'Authorization': 'Bearer u1.todo-web.token123456',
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
          'Authorization': 'Bearer u1.todo-web.token123456',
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
          'Authorization': 'Bearer u1.todo-web.token123456',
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
        headers: { Authorization: 'Bearer u1.todo-web.token123456' },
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
          'Authorization': 'Bearer u-big.todo-web.token123',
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
            'Authorization': 'Bearer u-bulk.todo-web.token12',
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
        headers: { Authorization: 'Bearer u-bulk.todo-web.token12' },
      })).json() as { records: unknown[], cursor: string, hasMore: boolean }
      expect(page1.records).toHaveLength(100)
      expect(page1.hasMore).toBe(true)
      expect(page1.cursor).toBe('100')

      const exportBulk = await (await app.request('/v1/todos/export', {
        headers: { Authorization: 'Bearer u-bulk.todo-web.token12' },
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
          'Authorization': 'Bearer u-grp.todo-web.token123',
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
          'Authorization': 'Bearer u-grp.todo-web.token123',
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

      // 3. Explicit `group: null` is rejected with 400 (matching PG), and reusing the same mutationId with `removeGroup: true` triggers 409 mutation_reused.
      const nullGroupRes = await app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer u-grp.todo-web.token123',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          mutationId: '44444444-4444-4444-8444-444444444499',
          id: listId,
          kind: 'list',
          version: 1,
          value: { title: '工作列表 (新名字)', group: null },
        }),
      })
      expect(nullGroupRes.status).toBe(400)

      const reusedClearRes = await app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer u-grp.todo-web.token123',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          mutationId: renameMutationId,
          id: listId,
          kind: 'list',
          version: 1,
          removeGroup: true,
          value: { title: '工作列表 (新名字)' },
        }),
      })
      expect(reusedClearRes.status).toBe(409)
      expect(await reusedClearRes.json()).toEqual({ error: 'mutation_reused' })

      // 4. Reject >128 char group id and >512 char group name with 400
      const overIdRes = await app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer u-grp.todo-web.token123',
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
          'Authorization': 'Bearer u-grp.todo-web.token123',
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
        importBatch: async () => ({ items: [] }),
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
      headers: { Authorization: 'Bearer ok-export-token-123456' },
    })
    expect(res.status).toBe(503)
    expect(res.headers.get('Retry-After')).toBe('1')
    expect(await res.json()).toMatchObject({ error: 'export_conflict' })
  })

  it('supports /v1/todos/import/preview and /v1/todos/import/apply with ready, created, existing, conflict, deleted, and missing_list parity', async () => {
    const { app, store, cleanup } = makeTestApp(driver)
    try {
      const listId = '55555555-5555-4555-8555-555555555501'
      const taskId = '55555555-5555-4555-8555-555555555502'
      const orphanedTaskId = '55555555-5555-4555-8555-555555555503'
      const deletedTaskId = '55555555-5555-4555-8555-555555555504'
      const missingListId = '55555555-5555-4555-8555-555555555599'

      const mList = '66666666-6666-4666-8666-666666666601'
      const mTask = '66666666-6666-4666-8666-666666666602'
      const mOrphan = '66666666-6666-4666-8666-666666666603'
      const mDelCreate = '66666666-6666-4666-8666-666666666604'
      const mDelTomb = '66666666-6666-4666-8666-666666666605'
      const mDelImport = '66666666-6666-4666-8666-666666666606'

      // Seed and tombstone one task beforehand.
      expect((await app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer u-imp.todo-web.token123', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: mDelCreate,
          id: deletedTaskId,
          kind: 'task',
          version: 0,
          value: { title: 'Will delete', status: 'notStarted' },
        }),
      })).status).toBe(200)
      expect((await app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer u-imp.todo-web.token123', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: mDelTomb,
          id: deletedTaskId,
          kind: 'task',
          version: 1,
          value: null,
        }),
      })).status).toBe(200)

      const listMutation = {
        mutationId: mList,
        id: listId,
        kind: 'list',
        version: 0,
        value: {
          title: 'Imported Work',
          group: { id: 'grp-work', name: 'Work Group' },
        },
      }
      const taskMutation = {
        mutationId: mTask,
        id: taskId,
        kind: 'task',
        version: 0,
        createdAt: '2022-02-01T12:00:00Z',
        lastActivityAt: '2022-02-01T20:00:00.123+08:00',
        updatedAt: '2022-02-01T12:00:01Z',
        value: {
          title: 'Imported Task',
          status: 'notStarted',
          listId: listId.toUpperCase(),
        },
      }
      const orphanMutation = {
        mutationId: mOrphan,
        id: orphanedTaskId,
        kind: 'task',
        version: 0,
        value: { title: 'Orphan Task', status: 'notStarted', listId: missingListId },
      }
      const deletedRetryMutation = {
        mutationId: mDelImport,
        id: deletedTaskId,
        kind: 'task',
        version: 0,
        value: { title: 'Will delete', status: 'notStarted' },
      }

      // 1. Preview returns lists-first status (ready for list + child task in same batch, missing_list for orphan, deleted for tombstoned).
      const previewRes = await app.request('/v1/todos/import/preview', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer u-imp.todo-web.token123', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutations: [
            taskMutation,
            listMutation,
            orphanMutation,
            deletedRetryMutation,
          ],
        }),
      })
      expect(previewRes.status).toBe(200)
      expect(previewRes.headers.get('Yunle-Todo-Subject')).toBe('u-imp')
      expect(await previewRes.json()).toEqual({
        items: [
          { id: listId, status: 'ready' },
          { id: taskId, status: 'ready' },
          { id: orphanedTaskId, status: 'missing_list' },
          { id: deletedTaskId, status: 'deleted' },
        ],
      })

      // Preview must not write records.
      const exportBeforeApply = await (await app.request('/v1/todos/export', {
        headers: { Authorization: 'Bearer u-imp.todo-web.token123' },
      })).json() as { records: unknown[] }
      expect(exportBeforeApply.records).toEqual([])

      // 2. Apply inserts ready items and returns 'created', leaving orphan & deleted untouched.
      const applyRes = await app.request('/v1/todos/import/apply', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer u-imp.todo-web.token123', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutations: [
            taskMutation,
            listMutation,
            orphanMutation,
            deletedRetryMutation,
          ],
        }),
      })
      expect(applyRes.status).toBe(200)
      expect(await applyRes.json()).toEqual({
        items: [
          { id: listId, status: 'created' },
          { id: taskId, status: 'created' },
          { id: orphanedTaskId, status: 'missing_list' },
          { id: deletedTaskId, status: 'deleted' },
        ],
      })

      expect((await store.exportLiveRecords('u-imp')).find(record => record.id === taskId)?.lastActivityAt)
        .toBe('2022-02-01T12:00:00.123Z')
      const invalidActivity = await app.request('/v1/todos/import/preview', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer u-imp.todo-web.token123', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutations: [
            { ...taskMutation, lastActivityAt: 'not-a-date' },
          ],
        }),
      })
      expect(invalidActivity.status).toBe(400)
      expect(await invalidActivity.json()).toMatchObject({ error: 'invalid_timestamp' })

      // 3. Re-running import recognizes identical values as 'existing' and changed values as 'conflict'.
      const rerunRes = await app.request('/v1/todos/import/preview', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer u-imp.todo-web.token123', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutations: [
            listMutation,
            {
              ...taskMutation,
              value: { title: 'Changed Title', status: 'completed', listId },
            },
          ],
        }),
      })
      expect(rerunRes.status).toBe(200)
      expect(await rerunRes.json()).toEqual({
        items: [
          { id: listId, status: 'existing' },
          { id: taskId, status: 'conflict' },
        ],
      })

      // 4. Rejects duplicate record IDs (400), extra list keys (400), invalid list group (400), and >60kB record (413).
      const dupRes = await app.request('/v1/todos/import/preview', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer u-imp.todo-web.token123', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutations: [
            listMutation,
            { ...listMutation, mutationId: '66666666-6666-4666-8666-666666666699' },
          ],
        }),
      })
      expect(dupRes.status).toBe(400)

      const extraListKeyRes = await app.request('/v1/todos/import/preview', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer u-imp.todo-web.token123', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutations: [
            {
              ...listMutation,
              value: { title: 'x', extraKey: 'forbidden' },
            },
          ],
        }),
      })
      expect(extraListKeyRes.status).toBe(400)

      const oversizeRes = await app.request('/v1/todos/import/preview', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer u-imp.todo-web.token123', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutations: [
            {
              mutationId: '66666666-6666-4666-8666-666666666688',
              id: '55555555-5555-4555-8555-555555555588',
              kind: 'task',
              version: 0,
              value: {
                title: 'Big',
                status: 'notStarted',
                body: {
                  content: 'a'.repeat(61_000),
                  contentType: 'text',
                },
              },
            },
          ],
        }),
      })
      expect(oversizeRes.status).toBe(413)

      // 5. Importing an ungrouped list as todo-web produces the same idempotency receipt as normal /mutations create replay.
      const replayListId = '55555555-5555-4555-8555-555555555577'
      const replayMutId = '66666666-6666-4666-8666-666666666677'
      const webListMut = {
        mutationId: replayMutId,
        id: replayListId,
        kind: 'list',
        version: 0,
        value: { title: 'Web Imported' },
      }
      expect((await app.request('/v1/todos/import/apply', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer u-imp.todo-web.token123', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutations: [webListMut],
        }),
      })).status).toBe(200)

      const replayMutRes = await app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer u-imp.todo-web.token123', 'Content-Type': 'application/json' },
        body: JSON.stringify(webListMut),
      })
      expect(replayMutRes.status).toBe(200)

      // 6. Enforces int32 version bound (400) while supporting full signed int64 sync cursors (200),
      //    and rejects tasks whose compact JSON <=60kB expands past PG 65536-byte jsonb::text limit (413).
      const overInt32Ver = await app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer u-imp.todo-web.token123', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: '66666666-6666-4666-8666-666666666678',
          id: '55555555-5555-4555-8555-555555555578',
          kind: 'list',
          version: 2_147_483_648,
          value: { title: 'x' },
        }),
      })
      expect(overInt32Ver.status).toBe(400)

      const bigCursorRes = await app.request('/v1/todos/sync?cursor=9223372036854775807&limit=1', {
        headers: { Authorization: 'Bearer u-imp.todo-web.token123' },
      })
      expect(bigCursorRes.status).toBe(200)

      const largeChecklist = Array.from({ length: 1205 }, (_, i) => ({
        id: `c-${i}`,
        displayName: `Item ${i}`,
        isChecked: false,
      }))
      const pgSpacedOverflowRes = await app.request('/v1/todos/import/preview', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer u-imp.todo-web.token123', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutations: [
            {
              mutationId: '66666666-6666-4666-8666-666666666679',
              id: '55555555-5555-4555-8555-555555555579',
              kind: 'task',
              version: 0,
              value: {
                title: '1205 checklist items',
                status: 'notStarted',
                checklistItems: largeChecklist,
              },
            },
          ],
        }),
      })
      expect(pgSpacedOverflowRes.status).toBe(413)

      // 7. Rejects empty/padded/duplicate sync query params and invalid listId, includes statusCode in HTTP errors,
      //    supports gzipped import payloads, and preserves SQLite/D1 replay compatibility (listId: '', padded IDs).
      for (const badQuery of [
        '/v1/todos/sync?cursor=',
        '/v1/todos/sync?cursor=%200',
        '/v1/todos/sync?cursor=0&limit=',
        '/v1/todos/sync?cursor=0&limit=05',
        '/v1/todos/sync?cursor=0&limit=%201',
        '/v1/todos/sync?cursor=0&limit=1&limit=2',
      ]) {
        const badQueryRes = await app.request(badQuery, {
          headers: { Authorization: 'Bearer u-imp.todo-web.token123' },
        })
        expect(badQueryRes.status).toBe(400)
        expect(await badQueryRes.json()).toMatchObject({ statusCode: 400 })
      }

      const badListIdRes = await app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer u-imp.todo-web.token123', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: '66666666-6666-4666-8666-666666666680',
          id: '55555555-5555-4555-8555-555555555580',
          kind: 'task',
          version: 0,
          value: {
            title: 'Bad listId',
            status: 'notStarted',
            listId: 'not-a-uuid',
          },
        }),
      })
      expect(badListIdRes.status).toBe(400)
      expect(await badListIdRes.json()).toMatchObject({ statusCode: 400, error: 'invalid_list_id' })

      const sqliteCompatRes = await app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer u-imp.todo-web.token123', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: ' 66666666-6666-4666-8666-666666666681 ',
          id: ' 55555555-5555-4555-8555-555555555581 ',
          kind: 'task',
          version: 0,
          value: {
            title: 'SQLite/D1 Inbox compat',
            status: 'notStarted',
            listId: '',
          },
        }),
      })
      expect(sqliteCompatRes.status).toBe(200)

      const gzipPayload = new Response(
        JSON.stringify({
          mutations: [listMutation],
        }),
      ).body!.pipeThrough(new CompressionStream('gzip') as unknown as ReadableWritablePair<Uint8Array, Uint8Array>)
      const gzipBytes = await new Response(gzipPayload).arrayBuffer()
      const gzipPreviewRes = await app.request('/v1/todos/import/preview', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer u-imp.todo-web.token123',
          'Content-Type': 'application/json',
          'Content-Encoding': 'gzip',
        },
        body: gzipBytes,
      })
      expect(gzipPreviewRes.status).toBe(200)
      expect(await gzipPreviewRes.json()).toEqual({
        items: [
          { id: listId, status: 'existing' },
        ],
      })

      const bigGzipStream = new Response('x'.repeat(130 * 1024))
        .body!
        .pipeThrough(new CompressionStream('gzip') as unknown as ReadableWritablePair<Uint8Array, Uint8Array>)
      const bigGzipBytes = await new Response(bigGzipStream).arrayBuffer()
      const bigGzipRes = await app.request('/v1/todos/import/preview', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer u-imp.todo-web.token123',
          'Content-Type': 'application/json',
          'Content-Encoding': 'gzip',
        },
        body: bigGzipBytes,
      })
      expect(bigGzipRes.status).toBe(413)

      // Padded top-level IDs on import/preview and import/apply stay replayable on SQLite & D1.
      const paddedImportPayload = JSON.stringify({
        mutations: [
          {
            mutationId: ` ${mList} `,
            id: ` ${listId} `,
            kind: 'list',
            version: 0,
            value: listMutation.value,
          },
        ],
      })
      const paddedPreviewRes = await app.request('/v1/todos/import/preview', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer u-imp.todo-web.token123', 'Content-Type': 'application/json' },
        body: paddedImportPayload,
      })
      expect(paddedPreviewRes.status).toBe(200)
      expect(await paddedPreviewRes.json()).toEqual({
        items: [
          { id: listId, status: 'existing' },
        ],
      })

      const paddedApplyRes = await app.request('/v1/todos/import/apply', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer u-imp.todo-web.token123', 'Content-Type': 'application/json' },
        body: paddedImportPayload,
      })
      expect(paddedApplyRes.status).toBe(200)
      expect(await paddedApplyRes.json()).toEqual({
        items: [
          { id: listId, status: 'existing' },
        ],
      })

      const exportPreflight = await app.request('/v1/todos/export', {
        method: 'OPTIONS',
        headers: {
          'Origin': 'https://todo.example.com',
          'Access-Control-Request-Method': 'GET',
          'Access-Control-Request-Headers': 'Authorization, Content-Type',
        },
      })
      expect(exportPreflight.status).toBe(204)
      const exposedHeaders = exportPreflight.headers.get('Access-Control-Expose-Headers') || ''
      expect(exposedHeaders).toContain('Yunle-Todo-Subject')
      expect(exposedHeaders).toContain('Content-Disposition')
      expect(exposedHeaders).toContain('Retry-After')

      const openApiRes = await app.request('/openapi.json')
      expect(openApiRes.status).toBe(200)
      expect(openApiRes.headers.get('Access-Control-Allow-Origin')).toBe('*')
      const liveSpec = await openApiRes.json() as {
        openapi: string
        servers: Array<{ url: string }>
        externalDocs?: { url: string }
        paths: Record<string, unknown>
      }
      expect(liveSpec.openapi).toBe('3.1.0')
      expect(liveSpec.servers[0]?.url).toBe('https://todo-api.example.com')
      expect(liveSpec.externalDocs?.url).toBe('https://docs.yunle.fun/apps/todo')
      for (const p of [
        '/v1/todos/sync',
        '/v1/todos/events',
        '/v1/todos/mutations',
        '/v1/todos/import/preview',
        '/v1/todos/import/apply',
        '/v1/todos/export',
      ]) {
        expect(liveSpec.paths).toHaveProperty(p)
      }
      const staticSpec = JSON.parse(
        readFileSync(fileURLToPath(new URL('../../../../docs/openapi.json', import.meta.url).href), 'utf8'),
      ) as Record<string, unknown>
      expect(buildOpenApiSpec({
        serverUrl: 'https://todo-api.yunle.fun',
        authOrigin: 'https://auth.yunle.fun',
      })).toEqual(staticSpec)

      const docsRes = await app.request('/docs')
      expect(docsRes.status).toBe(200)
      expect(docsRes.headers.get('Content-Type')).toContain('text/html')
      const docsCsp = docsRes.headers.get('Content-Security-Policy') || ''
      expect(docsCsp).not.toContain('http://localhost:8787')
      expect(docsCsp).toContain(`script-src 'self' ${SCALAR_SCRIPT_URL}`)
      expect(docsCsp).not.toMatch(/script-src[^;]*'unsafe-inline'/)
      expect(docsCsp).toContain('object-src \'none\'')
      const docsHtml = await docsRes.text()
      expect(docsHtml).toContain('type="application/json" data-url="/openapi.json"')
      expect(docsHtml).toContain(`src="${SCALAR_SCRIPT_URL}"`)
      expect(docsHtml).toContain('integrity="sha384-')
      expect(docsHtml).toContain('crossorigin="anonymous"')

      // External deployment without explicit PUBLIC_ORIGIN uses same-origin "/" and omits dev localhost CSP.
      const defaultOriginApp = createServerApp({
        config: resolveServerConfig({ AUTH_MODE: 'external' }),
        store,
      })
      const defaultSpecRes = await defaultOriginApp.request('/openapi.json')
      expect(defaultSpecRes.status).toBe(200)
      const defaultSpec = await defaultSpecRes.json() as { servers: Array<{ url: string }> }
      expect(defaultSpec.servers[0]?.url).toBe('/')
      const defaultDocsRes = await defaultOriginApp.request('/docs')
      expect(defaultDocsRes.status).toBe(200)
      const defaultDocsCsp = defaultDocsRes.headers.get('Content-Security-Policy') || ''
      expect(defaultDocsCsp).not.toContain('http://localhost:8787')
      expect(defaultDocsCsp).toContain('connect-src \'self\' https://auth.yunle.fun')

      const docsSlashRes = await app.request('/docs/')
      expect(docsSlashRes.status).toBe(301)
      expect(docsSlashRes.headers.get('Location')).toBe('/docs')

      // sortOrder round-trips through mutations/sync and rejects non-numeric values
      const sortTaskId = '55555555-5555-4555-8555-555555555501'
      const invalidSortRes = await app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer u-sort.todo-web.token123',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          mutationId: '55555555-5555-4555-8555-555555555599',
          id: sortTaskId,
          kind: 'task',
          version: 0,
          value: {
            title: '排序校验',
            status: 'notStarted',
            sortOrder: 'bad',
          },
        }),
      })
      expect(invalidSortRes.status).toBe(400)
      expect(await invalidSortRes.json()).toMatchObject({ error: 'invalid_sort_order' })

      const validSortRes = await app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer u-sort.todo-web.token123',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          mutationId: '55555555-5555-4555-8555-555555555502',
          id: sortTaskId,
          kind: 'task',
          version: 0,
          value: {
            title: '置顶排序任务',
            status: 'notStarted',
            sortOrder: 512,
          },
        }),
      })
      expect(validSortRes.status).toBe(200)
      const sortSyncRes = await app.request('/v1/todos/sync?cursor=0', {
        headers: { Authorization: 'Bearer u-sort.todo-web.token123' },
      })
      expect(sortSyncRes.status).toBe(200)
      const sortSyncBody = await sortSyncRes.json() as { records: Array<{ id: string, value: { sortOrder?: number } | null }> }
      expect(sortSyncBody.records.find(r => r.id === sortTaskId)?.value?.sortOrder).toBe(512)

      // SSE /v1/todos/events enforces auth and pushes per-UID todos_changed frames
      const unauthEventsRes = await app.request('/v1/todos/events')
      expect(unauthEventsRes.status).toBe(401)

      const sseController = new AbortController()
      const sseRes = await app.request('/v1/todos/events', {
        headers: { Authorization: 'Bearer u-sse.todo-web.token123' },
        signal: sseController.signal,
      })
      expect(sseRes.status).toBe(200)
      expect(sseRes.headers.get('Content-Type')).toContain('text/event-stream')
      expect(sseRes.headers.get('Yunle-Todo-Subject')).toBe('u-sse')

      const reader = sseRes.body!.getReader()
      const decoder = new TextDecoder()
      const readUntil = async (needle: string): Promise<string> => {
        let acc = ''
        for (let i = 0; i < 10; i++) {
          const { done, value } = await reader.read()
          if (done)
            break
          acc += decoder.decode(value, { stream: true })
          if (acc.includes(needle))
            return acc
        }
        return acc
      }

      const connectedChunk = await readUntil('event: connected')
      expect(connectedChunk).toContain('u-sse')

      // Mutation by another user must NOT reach u-sse stream
      const otherMutationRes = await app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer u-other-sse.todo-web.token123',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          mutationId: '66666666-6666-4666-8666-666666666601',
          id: '66666666-6666-4666-8666-666666666602',
          kind: 'task',
          version: 0,
          value: { title: '别人家的任务', status: 'notStarted' },
        }),
      })
      expect(otherMutationRes.status).toBe(200)

      // Mutation by u-sse must emit todos_changed
      const ownMutationRes = await app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer u-sse.todo-web.token123',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          mutationId: '66666666-6666-4666-8666-666666666603',
          id: '66666666-6666-4666-8666-666666666604',
          kind: 'task',
          version: 0,
          value: { title: '触发实时通知', status: 'notStarted' },
        }),
      })
      expect(ownMutationRes.status).toBe(200)

      const changeChunk = await readUntil('event: todos_changed')
      expect(changeChunk).toContain('"uid":"u-sse"')
      expect(changeChunk).not.toContain('u-other-sse')

      sseController.abort()
      await reader.cancel().catch(() => {})
    }
    finally {
      cleanup()
    }
  })

  it('preserves personal tags losslessly across mutations, replay, and import while rejecting malformed values', async () => {
    const { app, cleanup } = makeTestApp(driver)
    try {
      const token = 'Bearer u-cat.todo-web.token1234'
      const taskId = '77777777-7777-4777-8777-777777777701'
      const mutId = '77777777-7777-4777-8777-777777777702'
      const legacyTags = [
        '  #LegacyTag  ',
        'work',
        'WORK',
        '这是一个超过三十二个字符的微软历史导入标签名称需要原样透传保留',
      ]

      const createRes = await app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: { 'Authorization': token, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: mutId,
          id: taskId,
          kind: 'task',
          version: 0,
          value: {
            title: '带历史标签的个人任务',
            status: 'notStarted',
            tags: legacyTags,
          },
        }),
      })
      expect(createRes.status).toBe(200)
      const created = await createRes.json() as { record: { value: { tags?: string[] } } }
      expect(created.record.value.tags).toEqual(legacyTags)

      // Exact pre-upgrade style replay succeeds with identical receipt
      const replayRes = await app.request('/v1/todos/mutations', {
        method: 'POST',
        headers: { 'Authorization': token, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutationId: mutId,
          id: taskId,
          kind: 'task',
          version: 0,
          value: {
            title: '带历史标签的个人任务',
            status: 'notStarted',
            tags: legacyTags,
          },
        }),
      })
      expect(replayRes.status).toBe(200)

      // Rejects non-array, NUL, and unpaired surrogate tags
      for (const badTags of [
        'not-an-array',
        ['ok', 123],
        ['bad\u0000tag'],
        ['bad\uD800tag'],
      ]) {
        const badRes = await app.request('/v1/todos/mutations', {
          method: 'POST',
          headers: { 'Authorization': token, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            mutationId: crypto.randomUUID(),
            id: crypto.randomUUID(),
            kind: 'task',
            version: 0,
            value: {
              title: '非法标签',
              status: 'notStarted',
              tags: badTags,
            },
          }),
        })
        expect(badRes.status).toBe(400)
        expect((await badRes.json() as { error: string }).error).toBe('invalid_tags')
      }

      // Import preserves valid tags and rejects unpaired surrogates
      const badImportRes = await app.request('/v1/todos/import/preview', {
        method: 'POST',
        headers: { 'Authorization': token, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutations: [
            {
              mutationId: crypto.randomUUID(),
              id: crypto.randomUUID(),
              kind: 'task',
              version: 0,
              value: {
                title: '坏代理导入',
                status: 'notStarted',
                tags: ['\uDC00'],
              },
            },
          ],
        }),
      })
      expect(badImportRes.status).toBe(400)

      const importId = '77777777-7777-4777-8777-777777777703'
      const importMutId = '77777777-7777-4777-8777-777777777704'
      const importRes = await app.request('/v1/todos/import/apply', {
        method: 'POST',
        headers: { 'Authorization': token, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mutations: [
            {
              mutationId: importMutId,
              id: importId,
              kind: 'task',
              version: 0,
              value: {
                title: '导入保留标签',
                status: 'notStarted',
                tags: ['工作', '重要'],
              },
            },
          ],
        }),
      })
      expect(importRes.status).toBe(200)

      const syncRes = await app.request('/v1/todos/sync?cursor=0&limit=50', {
        headers: { Authorization: token },
      })
      expect(syncRes.status).toBe(200)
      const syncBody = await syncRes.json() as { records: Array<{ id: string, value: { tags?: string[] } | null }> }
      expect(syncBody.records.find(r => r.id === importId)?.value?.tags).toEqual(['工作', '重要'])
    }
    finally {
      cleanup()
    }
  })

  it('supports completed cleanup preview/pagination and mutations retention', async () => {
    const dbRef: { db: DatabaseSync | null } = { db: null }

    const attachmentsSql = readFileSync(
      fileURLToPath(new URL('../../migrations/0004_attachments.sql', import.meta.url).href),
      'utf8',
    )
    const fullSql = `${MIGRATION_SQL}\n\n${attachmentsSql}`
    const store = (() => {
      if (driver === 'node-sqlite') {
        const db = new DatabaseSync(':memory:')
        initNodeSqliteSchema(db, fullSql)
        dbRef.db = db
        return createNodeSqliteStore(db)
      }
      const { db, d1 } = createD1TestDatabase(fullSql)
      dbRef.db = db
      return createD1Store(d1)
    })()

    let changedEvents = 0
    const cleanedAttachmentCounts: number[] = []

    try {
      const uid = `cleanup-user-token-${driver}`
      const nowIso = '2026-12-22T10:00:00.000Z'
      const oldIso = '2026-08-01T10:00:00.000Z'
      const recentIso = '2026-12-10T10:00:00.000Z'
      const noTzOldIso = '2026-07-01T08:00:00'

      // Insert 1 active, 2 old completed (one UTC without tz, one invalid completedDateTime falling back to old updatedAt), 1 recent completed
      const tasks = [
        {
          id: '11111111-1111-4111-8111-000000000001',
          title: '未完成',
          status: 'notStarted',
          completedDt: null,
          updatedAt: oldIso,
        },
        {
          id: '11111111-1111-4111-8111-000000000002',
          title: '旧已完成-无时区',
          status: 'completed',
          completedDt: noTzOldIso,
          updatedAt: recentIso,
        },
        {
          id: '11111111-1111-4111-8111-000000000003',
          title: '旧已完成-非法回退',
          status: 'completed',
          completedDt: 'not-a-date',
          updatedAt: oldIso,
        },
        {
          id: '11111111-1111-4111-8111-000000000004',
          title: '近期已完成',
          status: 'completed',
          completedDt: recentIso,
          updatedAt: recentIso,
        },
      ]

      for (let i = 0; i < tasks.length; i += 1) {
        const t = tasks[i]
        const res = await store.applyMutation(uid, {
          mutationId: `22222222-2222-4222-8222-${String(i + 1).padStart(12, '0')}`,
          id: t.id,
          kind: 'task',
          version: 0,
          value: {
            title: t.title,
            status: t.status as 'notStarted' | 'completed',
            ...(t.completedDt
              ? {
                  completedDateTime: { dateTime: t.completedDt, timeZone: 'UTC' },
                }
              : {}),
          },
          removeGroup: false,
          listId: null,
          requestHash: `hash-${i + 1}`,
          preserveGroupWhenOmitted: false,
        }, t.updatedAt)
        expect(res.status).toBe('ok')
      }

      // Attach one committed attachment to task 2
      dbRef.db?.prepare(
        `INSERT INTO todo_attachments (uid, id, task_id, mutation_id, status, name, content_type, size_bytes, sha256, object_key, created_at, committed_at, updated_at)
         VALUES (?, ?, ?, ?, 'committed', 'a.jpg', 'image/jpeg', 123, 'sha', 'obj/a.jpg', ?, ?, ?)`,
      ).run(uid, 'att-1', tasks[1].id, 'mut-att-1', oldIso, oldIso, oldIso)

      // Dry-run older_than_days=90 should match only task 2 (valid old completedDt) and 1 attachment.
      // Task 3 (invalid completedDt) must be skipped by age-based cleanup even with old updatedAt.
      const preview = await store.cleanupCompletedTasks!(uid, {
        mode: 'older_than_days',
        olderThanDays: 90,
        dryRun: true,
        limit: 1,
      }, nowIso)
      expect(preview.matchedCount).toBe(1)
      expect(preview.deletedCount).toBe(0)
      expect(preview.remainingCount).toBe(1)
      expect(preview.hasMore).toBe(false)
      expect(preview.affectedAttachmentCount).toBe(1)
      expect(preview.usage).toEqual({ activeTasks: 1, totalLiveTasks: 4, totalLiveLists: 0 })

      const mutCountBeforeCleanup = Number((dbRef.db?.prepare(`SELECT COUNT(*) AS cnt FROM todo_mutations WHERE uid = ?`).get(uid) as { cnt: number }).cnt)

      // First batch deletes task 2 (noTzOldIso) and marks attachment deleted
      const batch1 = await store.cleanupCompletedTasks!(uid, {
        mode: 'older_than_days',
        olderThanDays: 90,
        dryRun: false,
        limit: 1,
      }, nowIso)
      expect(batch1.matchedCount).toBe(1)
      expect(batch1.deletedCount).toBe(1)
      expect(batch1.remainingCount).toBe(0)
      expect(batch1.hasMore).toBe(false)
      expect(batch1.affectedAttachmentCount).toBe(1)

      const attRow = dbRef.db?.prepare(`SELECT status FROM todo_attachments WHERE uid = ? AND id = 'att-1'`).get(uid) as { status: string }
      expect(attRow.status).toBe('deleted')

      // Cleanup must NOT write rows into todo_mutations
      const mutCountAfterCleanup = Number((dbRef.db?.prepare(`SELECT COUNT(*) AS cnt FROM todo_mutations WHERE uid = ?`).get(uid) as { cnt: number }).cnt)
      expect(mutCountAfterCleanup).toBe(mutCountBeforeCleanup)

      // Repeated older_than_days=90 is a no-op (tasks 3 and 4 remain)
      const batch2 = await store.cleanupCompletedTasks!(uid, {
        mode: 'older_than_days',
        olderThanDays: 90,
        dryRun: false,
        limit: 10,
      }, nowIso)
      expect(batch2.deletedCount).toBe(0)
      expect(batch2.remainingCount).toBe(0)
      expect(batch2.hasMore).toBe(false)
      expect(batch2.usage).toEqual({ activeTasks: 1, totalLiveTasks: 3, totalLiveLists: 0 })

      // Mode 'all' deletes both remaining completed tasks (task 3 with invalid completedDt and task 4), leaving active task 1 intact
      const batchAll = await store.cleanupCompletedTasks!(uid, {
        mode: 'all',
        olderThanDays: null,
        dryRun: false,
        limit: 200,
      }, nowIso)
      expect(batchAll.deletedCount).toBe(2)
      expect(batchAll.usage).toEqual({ activeTasks: 1, totalLiveTasks: 1, totalLiveLists: 0 })

      // Verify retention pruning deletes mutations older than 30 days on next write
      dbRef.db?.prepare(
        `UPDATE todo_mutations SET created_at = ? WHERE uid = ?`,
      ).run('2026-10-01T00:00:00.000Z', uid)
      const freshWrite = await store.applyMutation(uid, {
        mutationId: '22222222-2222-4222-8222-000000000099',
        id: '11111111-1111-4111-8111-000000000099',
        kind: 'task',
        version: 0,
        value: { title: '触发裁剪', status: 'notStarted' },
        removeGroup: false,
        listId: null,
        requestHash: 'hash-fresh',
        preserveGroupWhenOmitted: false,
      }, nowIso)
      expect(freshWrite.status).toBe('ok')
      const remainingMuts = Number((dbRef.db?.prepare(`SELECT COUNT(*) AS cnt FROM todo_mutations WHERE uid = ?`).get(uid) as { cnt: number }).cnt)
      expect(remainingMuts).toBe(1)

      // Route-level test for /v1/todos/completed/cleanup validation + single event emission
      const { createTodoRoutes } = await import('../todo/routes.js')
      const routes = createTodoRoutes({
        store,
        authVerifier: {
          async verifyAccessToken(token) {
            return {
              uid: token,
              clientId: 'todo-web',
              scopes: ['todos:read', 'todos:write'],
            }
          },
        },
        onTodosChanged: () => { changedEvents += 1 },
        onTasksCleanedUp: (_u, count) => { cleanedAttachmentCounts.push(count) },
      })
      const badRes = await routes.request('/completed/cleanup', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${uid}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'all', olderThanDays: 30 }),
      })
      expect(badRes.status).toBe(400)
      const unknownFieldRes = await routes.request('/completed/cleanup', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${uid}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'all', extra: true }),
      })
      expect(unknownFieldRes.status).toBe(400)
      const okPreviewRes = await routes.request('/completed/cleanup', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${uid}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'all', dryRun: true }),
      })
      expect(okPreviewRes.status).toBe(200)
      expect(changedEvents).toBe(0)
      expect(cleanedAttachmentCounts).toEqual([])
    }
    finally {
      dbRef.db?.close()
    }
  })

  it('tracks immutable server-owned createdAt, preserves historical import timestamps, and repairs timestamps without bumping version', async () => {
    const dbRef: { db: DatabaseSync | null } = { db: null }
    const store = (() => {
      if (driver === 'node-sqlite') {
        const db = new DatabaseSync(':memory:')
        initNodeSqliteSchema(db, MIGRATION_SQL)
        dbRef.db = db
        return createNodeSqliteStore(db)
      }
      const { db, d1 } = createD1TestDatabase(MIGRATION_SQL)
      dbRef.db = db
      return createD1Store(d1)
    })()
    const uid = 'u-ts-repair'
    const tCreate = '2026-12-20T08:00:00.000Z'
    const tEdit = '2026-12-21T09:00:00.000Z'
    const tBackfillCreated = '2022-03-04T05:06:07.890Z'
    const tBackfillUpdated = '2022-05-06T07:08:09.123Z'
    const idOrdinary = '33333333-3333-4333-8333-000000000001'
    const mutOrdinary = '44444444-4444-4444-8444-000000000001'
    const idImport = '33333333-3333-4333-8333-000000000002'
    const mutImport = '44444444-4444-4444-8444-000000000002'

    try {
      // Ordinary create sets createdAt = now; edit preserves createdAt.
      const created = await store.applyMutation(uid, {
        mutationId: mutOrdinary,
        id: idOrdinary,
        kind: 'task',
        version: 0,
        value: { title: '普通任务', status: 'notStarted' },
        removeGroup: false,
        listId: null,
        requestHash: 'h-create',
        preserveGroupWhenOmitted: false,
      }, tCreate)
      expect(created.status).toBe('ok')
      if (created.status === 'ok') {
        expect(created.record.createdAt).toBe(tCreate)
        expect(created.record.updatedAt).toBe(tCreate)
      }

      const edited = await store.applyMutation(uid, {
        mutationId: '44444444-4444-4444-8444-000000000011',
        id: idOrdinary,
        kind: 'task',
        version: 1,
        value: { title: '普通任务-已改', status: 'notStarted' },
        removeGroup: false,
        listId: null,
        requestHash: 'h-edit',
        preserveGroupWhenOmitted: false,
      }, tEdit)
      expect(edited.status).toBe('ok')
      if (edited.status === 'ok') {
        expect(edited.record.createdAt).toBe(tCreate)
        expect(edited.record.updatedAt).toBe(tEdit)
      }

      // Import preserves historical createdAt/updatedAt while keeping mutation receipt created_at at server now.
      const importNow = '2026-12-24T01:00:00.000Z'
      const imported = await store.importBatch(uid, [
        {
          id: idImport,
          mutationId: mutImport,
          kind: 'task',
          value: { title: '历史导入任务', status: 'notStarted' },
          listId: null,
          requestHash: 'h-import',
          createdAt: tBackfillCreated,
          updatedAt: tBackfillUpdated,
        },
      ], true, importNow)
      expect(imported.items[0].status).toBe('created')

      const pageBefore = await store.syncPage(uid, '0', 50)
      const importedRec = pageBefore.records.find(r => r.id === idImport)!
      expect(importedRec.version).toBe(1)
      expect(importedRec.createdAt).toBe(tBackfillCreated)
      expect(importedRec.updatedAt).toBe(tBackfillUpdated)
      const mutRow = dbRef.db?.prepare(`SELECT created_at FROM todo_mutations WHERE uid = ? AND mutation_id = ?`).get(uid, mutImport) as { created_at: string }
      expect(mutRow.created_at).toBe(importNow)

      // Simulate legacy row with created_at = NULL and version = 1; repair updates created_at & updated_at without bumping version.
      dbRef.db?.prepare(`UPDATE todo_records SET created_at = NULL, updated_at = ? WHERE uid = ? AND id = ?`).run(importNow, uid, idImport)
      const repair1 = await store.repairRecordTimestamps!(uid, [
        {
          id: idImport,
          createdAt: tBackfillCreated,
          updatedAt: tBackfillUpdated,
          updateUpdatedAtOnlyIfVersion: 1,
        },
        {
          // Already edited (version 2) must NOT have updatedAt overwritten.
          id: idOrdinary,
          createdAt: '2020-01-01T00:00:00.000Z',
          updatedAt: '2020-01-02T00:00:00.000Z',
          updateUpdatedAtOnlyIfVersion: 1,
        },
      ], '2026-12-24T02:00:00.000Z')
      expect(repair1.repairedIds).toEqual([idImport])
      expect(repair1.skippedIds).toEqual([idOrdinary])

      const afterRepair = await store.syncPage(uid, pageBefore.cursor, 50)
      expect(afterRepair.records).toHaveLength(1)
      expect(afterRepair.records[0].id).toBe(idImport)
      expect(afterRepair.records[0].version).toBe(1)
      expect(afterRepair.records[0].createdAt).toBe(tBackfillCreated)
      expect(afterRepair.records[0].updatedAt).toBe(tBackfillUpdated)
      expect(afterRepair.records[0].lastActivityAt).toBe(tBackfillUpdated)

      // Replaying same-version mutation receipt returns fresh repaired timestamps (not stale receipt).
      const replay = await store.applyMutation(uid, {
        mutationId: mutImport,
        id: idImport,
        kind: 'task',
        version: 0,
        value: { title: '历史导入任务', status: 'notStarted' },
        removeGroup: false,
        listId: null,
        requestHash: 'h-import',
        preserveGroupWhenOmitted: false,
      }, '2026-12-24T03:00:00.000Z')
      expect(replay.status).toBe('ok')
      if (replay.status === 'ok') {
        expect(replay.record.createdAt).toBe(tBackfillCreated)
        expect(replay.record.updatedAt).toBe(tBackfillUpdated)
      }

      // Repeated repair is a silent no-op and does NOT advance cursor.
      const repair2 = await store.repairRecordTimestamps!(uid, [
        {
          id: idImport,
          createdAt: '2019-01-01T00:00:00.000Z',
          updatedAt: tBackfillUpdated,
          updateUpdatedAtOnlyIfVersion: 1,
        },
      ], '2026-12-24T03:00:00.000Z')
      expect(repair2.repairedIds).toEqual([])
      expect(repair2.skippedIds).toEqual([idImport])
      const noChanges = await store.syncPage(uid, afterRepair.cursor, 50)
      expect(noChanges.records).toHaveLength(0)
      expect(noChanges.cursor).toBe(afterRepair.cursor)
    }
    finally {
      dbRef.db?.close()
    }
  })
})
