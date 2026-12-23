import type { TodoRecord } from '@/features/sync'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it } from 'vitest'
import { createMemoryStorage, createSyncEngine, createTodoApiClient } from '@/features/sync'
import { createMemoryGroupStorage } from '../group-storage'
import { GUEST_PARTITION, useTodoStore } from '../store'

describe('importBackupJson timestamp preservation', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('routes authenticated online UUID backup imports through /v1/todos/import/apply and preserves historical createdAt/updatedAt', async () => {
    const storage = createMemoryStorage()
    const groupStorage = createMemoryGroupStorage()
    const serverRecords = new Map<string, TodoRecord>()
    let importCalls: Array<{ mutations: Array<Record<string, unknown>> }> = []
    let seq = 0

    const apiClient = createTodoApiClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      tokenManager: {
        getAccessToken: async () => 'tok-backup',
      },
      retryDelaysMs: [0],
      fetchImpl: async (input, init) => {
        const url = String(input)
        if (url.includes('/v1/todos/import/apply')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as { mutations: Array<Record<string, unknown>> }
          importCalls.push(body)
          const items = body.mutations.map((m) => {
            const id = String(m.id).toLowerCase()
            seq += 1
            serverRecords.set(id, {
              id,
              kind: m.kind as 'list' | 'task',
              version: 1,
              value: m.value as TodoRecord['value'],
              createdAt: (m.createdAt as string | undefined) ?? '2026-12-24T00:00:00.000Z',
              updatedAt: (m.updatedAt as string | undefined) ?? '2026-12-24T00:00:00.000Z',
              deletedAt: null,
            })
            return { id, status: 'created' }
          })
          return new Response(JSON.stringify({ items }), {
            status: 200,
            headers: { 'Content-Type': 'application/json', 'Yunle-Todo-Subject': 'uid-cloud-1' },
          })
        }
        if (url.includes('/v1/todos/sync')) {
          return new Response(JSON.stringify({
            records: [
              ...serverRecords.values(),
            ],
            cursor: String(seq),
            hasMore: false,
          }), {
            status: 200,
            headers: { 'Content-Type': 'application/json', 'Yunle-Todo-Subject': 'uid-cloud-1' },
          })
        }
        return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 })
      },
    })

    const store = useTodoStore()
    store.configureDeps({
      storage,
      groupStorage,
      syncEngine: createSyncEngine({ storage, apiClient }),
      getAuthSnapshot: () => ({ status: 'authenticated', uid: 'uid-cloud-1', sessionId: 'sess-1' }),
      isOnline: () => true,
    })
    await store.switchPartition('uid-cloud-1')

    const listId = '11111111-1111-4111-8111-111111111101'
    const taskId = '22222222-2222-4222-8222-222222222202'
    const histCreated = '2024-02-01T08:00:00.000Z'
    const histUpdated = '2024-02-05T12:30:00.000Z'
    const farFuture = new Date(Date.now() + 60 * 60 * 1000).toISOString()

    const outcome = await store.importBackupJson(JSON.stringify({
      format: 'yunlefun/todo-backup',
      records: [
        {
          id: taskId,
          kind: 'task',
          version: 1,
          value: { title: '历史任务', status: 'notStarted', listId },
          createdAt: histCreated,
          updatedAt: histUpdated,
          deletedAt: null,
        },
        {
          id: listId,
          kind: 'list',
          version: 1,
          value: { title: '历史清单' },
          createdAt: farFuture,
          updatedAt: histUpdated,
          deletedAt: null,
        },
      ],
    }), { expectedUid: 'uid-cloud-1', expectedSessionId: 'sess-1' })

    expect(outcome.aborted).toBe(false)
    expect(outcome.importedLists).toBe(1)
    expect(outcome.importedTasks).toBe(1)
    expect(importCalls).toHaveLength(1)
    // Lists are ordered before tasks.
    expect(importCalls[0]?.mutations[0]?.kind).toBe('list')
    expect(importCalls[0]?.mutations[0]?.createdAt).toBeUndefined()
    expect(importCalls[0]?.mutations[0]?.updatedAt).toBe(histUpdated)
    expect(importCalls[0]?.mutations[1]?.kind).toBe('task')
    expect(importCalls[0]?.mutations[1]?.createdAt).toBe(histCreated)
    expect(importCalls[0]?.mutations[1]?.updatedAt).toBe(histUpdated)

    const hydratedTask = store.tasks.find(t => t.id === taskId)
    expect(hydratedTask?.createdAt).toBe(histCreated)
    expect(hydratedTask?.updatedAt).toBe(histUpdated)
    expect(store.lists.find(l => l.id === listId)).toBeDefined()

    // Re-importing the same backup skips existing records without calling importApply again.
    importCalls = []
    const secondOutcome = await store.importBackupJson(JSON.stringify({
      format: 'yunlefun/todo-backup',
      records: [
        {
          id: taskId,
          kind: 'task',
          version: 1,
          value: { title: '历史任务', status: 'notStarted', listId },
          createdAt: histCreated,
          updatedAt: histUpdated,
          deletedAt: null,
        },
      ],
    }), { expectedUid: 'uid-cloud-1', expectedSessionId: 'sess-1' })
    expect(secondOutcome.skipped).toBe(1)
    expect(secondOutcome.importedTasks).toBe(0)
    expect(importCalls).toHaveLength(0)
  })

  it('falls back to local queue on first-batch network error and preserves timestamps in guest mode', async () => {
    const storage = createMemoryStorage()
    const groupStorage = createMemoryGroupStorage()
    let importAttempts = 0

    const apiClient = createTodoApiClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      tokenManager: {
        getAccessToken: async () => 'tok-net',
      },
      retryDelaysMs: [],
      fetchImpl: async (input) => {
        if (String(input).includes('/v1/todos/import/apply')) {
          importAttempts += 1
          throw new TypeError('Failed to fetch')
        }
        return new Response(JSON.stringify({ records: [], cursor: '0', hasMore: false }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Yunle-Todo-Subject': 'uid-net-1' },
        })
      },
    })

    const store = useTodoStore()
    store.configureDeps({
      storage,
      groupStorage,
      syncEngine: createSyncEngine({ storage, apiClient }),
      getAuthSnapshot: () => ({ status: 'authenticated', uid: 'uid-net-1', sessionId: 'sess-net' }),
      isOnline: () => true,
    })
    await store.switchPartition('uid-net-1')

    const netTaskId = '33333333-3333-4333-8333-333333333303'
    const fallbackOutcome = await store.importBackupJson(JSON.stringify({
      format: 'yunlefun/todo-backup',
      records: [
        {
          id: netTaskId,
          kind: 'task',
          version: 1,
          value: { title: '断网回退任务', status: 'notStarted' },
          createdAt: '2024-01-10T00:00:00.000Z',
          updatedAt: '2024-01-11T00:00:00.000Z',
          deletedAt: null,
        },
      ],
    }))
    expect(importAttempts).toBe(1)
    expect(fallbackOutcome.aborted).toBe(false)
    expect(fallbackOutcome.importedTasks).toBe(1)
    expect(store.tasks.find(t => t.id === netTaskId)).toBeDefined()

    // Guest partition writes locally and preserves historical timestamps
    const guestStorePinia = createPinia()
    setActivePinia(guestStorePinia)
    const guestStorage = createMemoryStorage()
    const guestStore = useTodoStore()
    guestStore.configureDeps({
      storage: guestStorage,
      groupStorage: createMemoryGroupStorage(),
      syncEngine: createSyncEngine({ storage: guestStorage, apiClient }),
      getAuthSnapshot: () => ({ status: 'guest', uid: null, sessionId: null }),
      isOnline: () => false,
    })
    await guestStore.switchPartition(GUEST_PARTITION)

    const guestTaskId = '44444444-4444-4444-8444-444444444404'
    const guestOutcome = await guestStore.importBackupJson(JSON.stringify({
      format: 'yunlefun/todo-backup',
      records: [
        {
          id: guestTaskId,
          kind: 'task',
          version: 1,
          value: { title: '访客历史任务', status: 'notStarted' },
          createdAt: '2023-08-01T09:00:00.000Z',
          updatedAt: '2023-08-02T10:00:00.000Z',
          deletedAt: null,
        },
      ],
    }))
    expect(guestOutcome.importedTasks).toBe(1)
    expect(guestStore.tasks.find(t => t.id === guestTaskId)?.createdAt).toBe('2023-08-01T09:00:00.000Z')
    expect(guestStore.tasks.find(t => t.id === guestTaskId)?.updatedAt).toBe('2023-08-02T10:00:00.000Z')
  })
})
