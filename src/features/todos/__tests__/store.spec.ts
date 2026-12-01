import type { TodoRecord } from '@/features/sync'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it } from 'vitest'
import { createMemoryStorage, createSyncEngine, createTodoApiClient } from '@/features/sync'
import { addDaysToKey } from '../date-utils'
import { useTodoStore } from '../store'

describe('useTodoStore', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('supports full local CRUD, checklist management, list constraints, and partition switching', async () => {
    const storage = createMemoryStorage()
    const apiClient = createTodoApiClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      tokenManager: {
        getAccessToken: async () => 'unused',
      },
      fetchImpl: async () => Response.json({ records: [], cursor: '0', hasMore: false }),
    })
    const syncEngine = createSyncEngine({ storage, apiClient })

    const store = useTodoStore()
    store.configureDeps({
      storage,
      syncEngine,
      getAuthSnapshot: () => ({ status: 'guest', uid: null }),
    })

    await store.switchPartition(null)
    expect(store.activeUid).toBe('guest')

    await store.createList('工作')
    expect(store.lists).toHaveLength(1)
    const listId = store.lists[0].id

    await store.createTask({ title: '发布 Web 客户端', important: true, dueDate: '2026-12-05' })
    expect(store.tasks).toHaveLength(1)
    const taskId = store.tasks[0].id
    expect(store.tasks[0].value.listId).toBe(listId)
    expect(store.smartCounts.important).toBe(1)
    expect(store.smartCounts.planned).toBe(1)

    await store.renameList(listId, '工作与上线')
    expect(store.lists[0].title).toBe('工作与上线')

    await store.addChecklistItem(taskId, '检查 CSP 策略')
    await store.toggleChecklistItem(taskId, 0)
    expect(store.tasks[0].value.checklistItems?.[0].isChecked).toBe(true)

    // Non-empty lists cannot be deleted before moving or deleting their tasks.
    await store.deleteList(listId)
    expect(store.lists).toHaveLength(1)
    expect(store.notices).toHaveLength(1)

    await store.toggleTaskComplete(taskId)
    expect(store.smartCounts.completed).toBe(1)
    expect(store.viewProgress).toEqual({ completed: 1, total: 1, percent: 100 })

    await store.deleteTask(taskId)
    await store.deleteList(listId)
    expect(store.lists).toHaveLength(0)

    // Switching to another UID isolates guest data cleanly.
    await store.createTask({ title: 'Local draft' })
    await store.switchPartition('uid-other')
    expect(store.tasks).toHaveLength(0)

    // Sorting modes reorder active tasks predictably.
    await store.createTask({ title: 'Later normal', dueDate: '2026-12-20', important: false })
    await store.createTask({ title: 'Earlier important', dueDate: '2026-12-03', important: true })
    store.sortMode = 'dueDate'
    expect(store.activeTasks[0].value.title).toBe('Earlier important')
    store.sortMode = 'importance'
    expect(store.activeTasks[0].value.title).toBe('Earlier important')
  })

  it('groups planned tasks by horizon, computes viewProgress, and searches notes', async () => {
    const storage = createMemoryStorage()
    const apiClient = createTodoApiClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      tokenManager: {
        getAccessToken: async () => 'unused',
      },
      fetchImpl: async () => Response.json({ records: [], cursor: '0', hasMore: false }),
    })
    const syncEngine = createSyncEngine({ storage, apiClient })

    const store = useTodoStore()
    store.configureDeps({
      storage,
      syncEngine,
      getAuthSnapshot: () => ({ status: 'guest', uid: null }),
    })

    await store.switchPartition(null)
    const today = store.todayKey
    const yesterday = addDaysToKey(today, -1)
    const tomorrow = addDaysToKey(today, 1)
    const nextWeek = addDaysToKey(today, 7)

    await store.createTask({ title: '逾期任务', dueDate: yesterday })
    await store.createTask({ title: '今日任务', dueDate: today })
    await store.createTask({ title: '明日任务', dueDate: tomorrow })
    await store.createTask({ title: '更晚任务', dueDate: nextWeek })

    const todayTask = store.tasks.find(t => t.value.title === '今日任务')!
    await store.updateTask(todayTask.id, { noteText: '需要检查 Cloudflare CDN 缓存' })

    store.activeNav = { type: 'smart', key: 'planned' }
    store.sortMode = 'updated'
    expect(store.plannedGroups.map(g => g.key)).toEqual([
      'overdue',
      'today',
      'tomorrow',
      'later',
    ])

    await store.toggleTaskComplete(todayTask.id)
    expect(store.viewProgress).toEqual({ completed: 1, total: 4, percent: 25 })

    // Switching to importance sort disables horizon grouping.
    store.sortMode = 'importance'
    expect(store.plannedGroups).toEqual([])

    // Search matches rendered plain-text note content without matching raw HTML tags.
    const htmlId = crypto.randomUUID()
    await storage.putRecords('guest', [
      {
        id: htmlId,
        kind: 'task',
        version: 1,
        value: {
          title: 'HTML Note Task',
          status: 'notStarted',
          body: { content: 'Plan <b>release</b> checklist', contentType: 'html' },
        },
        updatedAt: new Date().toISOString(),
        deletedAt: null,
      },
    ])
    await store.refreshFromStorage()

    store.activeNav = { type: 'smart', key: 'all' }
    store.searchQuery = 'cloudflare'
    expect(store.completedTasks.map(t => t.value.title)).toEqual(['今日任务'])
    expect(store.activeTasks).toEqual([])

    store.searchQuery = 'plan release'
    expect(store.activeTasks.map(t => t.value.title)).toEqual(['HTML Note Task'])

    store.searchQuery = '<b>'
    expect(store.activeTasks).toEqual([])
  })

  it('serializes concurrent updates on the same task and reports explicit sync outcomes and load errors', async () => {
    const baseStorage = createMemoryStorage()
    let failReadOnce = true
    let delayWrites = false
    const storage = {
      ...baseStorage,
      async listRecords(uid: string) {
        if (failReadOnce) {
          failReadOnce = false
          throw new Error('IndexedDB unavailable')
        }
        return baseStorage.listRecords(uid)
      },
      async putRecords(uid: string, records: Parameters<typeof baseStorage.putRecords>[1]) {
        if (delayWrites)
          await new Promise(resolve => setTimeout(resolve, 25))
        return baseStorage.putRecords(uid, records)
      },
    }

    let authStatus: 'guest' | 'authenticated' | 'reauth_required' = 'authenticated'
    let currentUid = 'uid-1'
    let currentSessionId = 'sess-1'
    let online = true
    let delaySyncPull = false
    let onSyncPullStart: (() => void) | null = null
    const remoteRecords = new Map<string, TodoRecord>()

    const apiClient = createTodoApiClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      tokenManager: {
        getAccessToken: async () => 'token-1',
      },
      fetchImpl: async (input, init) => {
        const url = String(input)
        if (url.includes('/v1/todos/sync')) {
          if (delaySyncPull) {
            onSyncPullStart?.()
            await new Promise(resolve => setTimeout(resolve, 35))
          }
          return Response.json(
            {
              records: [
                ...remoteRecords.values(),
              ],
              cursor: '1',
              hasMore: false,
            },
            {
              headers: { 'Yunle-Todo-Subject': 'uid-1' },
            },
          )
        }
        const payload = JSON.parse(String(init?.body))
        const saved: TodoRecord = {
          id: payload.id,
          kind: payload.kind,
          version: payload.version + 1,
          value: payload.value,
          updatedAt: new Date().toISOString(),
          deletedAt: payload.value === null
            ? new Date().toISOString()
            : null,
        }
        remoteRecords.set(saved.id, saved)
        return Response.json({ record: saved })
      },
    })
    const syncEngine = createSyncEngine({ storage, apiClient })

    const store = useTodoStore()
    store.configureDeps({
      storage,
      syncEngine,
      getAuthSnapshot: () => ({ status: authStatus, uid: currentUid, sessionId: currentSessionId }),
      isOnline: () => online,
    })

    // Partition load failure exposes loadError and recovers on retryLoadPartition.
    await store.switchPartition('uid-1')
    expect(store.initialized).toBe(false)
    expect(store.loading).toBe(false)
    expect(store.loadError).toContain('IndexedDB unavailable')

    await store.retryLoadPartition()
    expect(store.initialized).toBe(true)
    expect(store.loadError).toBeNull()

    // Explicit SyncOutcome values reflect offline, reauth_required, unauthenticated, and synced.
    online = false
    expect(await store.syncNow()).toBe('offline')
    online = true
    authStatus = 'reauth_required'
    expect(await store.syncNow()).toBe('reauth_required')
    authStatus = 'guest'
    expect(await store.syncNow()).toBe('unauthenticated')
    authStatus = 'authenticated'
    expect(await store.syncNow()).toBe('synced')

    // Concurrent updates on the same task serialize cleanly without dropping either field.
    await store.createTask({ title: 'Initial title' })
    const taskId = store.tasks[0].id
    delayWrites = true
    await Promise.all([
      store.updateTask(taskId, { title: 'Updated title' }),
      store.updateTask(taskId, { dueDate: '2026-12-15' }),
    ])
    delayWrites = false

    expect(await store.syncNow()).toBe('synced')
    expect(store.pendingCount).toBe(0)
    expect(store.notices).toEqual([])
    const updated = store.tasks.find(t => t.id === taskId)!
    expect(updated.value.title).toBe('Updated title')
    expect(updated.value.dueDateTime?.dateTime).toContain('2026-12-15')

    // Mid-sync partition switch returns 'aborted' rather than 'synced'.
    delaySyncPull = true
    const abortedSync = store.syncNow()
    currentUid = 'uid-2'
    currentSessionId = 'sess-2'
    await store.switchPartition('uid-2')
    expect(await abortedSync).toBe('aborted')
    delaySyncPull = false

    // Return to uid-1 and test mid-pull edits flushing without false 'synced'.
    currentUid = 'uid-1'
    currentSessionId = 'sess-1'
    await store.switchPartition('uid-1')
    await store.syncNow()
    delaySyncPull = true
    let createdDuringPull = false
    onSyncPullStart = () => {
      if (!createdDuringPull) {
        createdDuringPull = true
        void store.createTask({ title: 'Created during sync pull' })
      }
    }
    const syncOutcome = await store.syncNow()
    delaySyncPull = false
    onSyncPullStart = null
    expect(syncOutcome === 'synced' || syncOutcome === 'pending').toBe(true)
    if (syncOutcome === 'synced')
      expect(store.pendingCount).toBe(0)
    expect(store.tasks.some(t => t.value.title === 'Created during sync pull')).toBe(true)
  })

  it('guards Undo against newer completions, deletes checklist items by identity, and aligns stale versions on enqueue', async () => {
    const storage = createMemoryStorage()
    const apiClient = createTodoApiClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      tokenManager: {
        getAccessToken: async () => 'token-1',
      },
      fetchImpl: async () => Response.json({ records: [], cursor: '0', hasMore: false }),
    })
    const syncEngine = createSyncEngine({ storage, apiClient })

    const store = useTodoStore()
    store.configureDeps({
      storage,
      syncEngine,
      getAuthSnapshot: () => ({ status: 'guest', uid: null }),
    })

    await store.switchPartition(null)
    await store.createTask({ title: 'Workflow Task' })
    const taskId = store.tasks[0].id
    await store.updateTask(taskId, { status: 'deferred' })

    // Complete task and verify Undo restores original 'deferred' status.
    const firstCompletion = await store.completeTask(taskId)
    expect(firstCompletion?.previousStatus).toBe('deferred')
    expect(await store.undoCompleteTask(taskId, firstCompletion!.seq, firstCompletion!.previousStatus)).toBe(true)
    expect(store.tasks[0].value.status).toBe('deferred')

    // Complete -> reopen as inProgress -> complete again -> old Undo must be a no-op.
    const staleCompletion = await store.completeTask(taskId)
    await store.updateTask(taskId, { status: 'inProgress' })
    await store.completeTask(taskId)
    expect(await store.undoCompleteTask(taskId, staleCompletion!.seq, staleCompletion!.previousStatus)).toBe(false)
    expect(store.tasks[0].value.status).toBe('completed')

    // Rapid queued checklist deletions by item identity remove exact items.
    await store.addChecklistItem(taskId, 'Step A')
    await store.addChecklistItem(taskId, 'Step B')
    await store.addChecklistItem(taskId, 'Step C')
    const items = store.tasks[0].value.checklistItems!
    await Promise.all([
      store.removeChecklistItem(taskId, { id: items[0].id, displayName: items[0].displayName }),
      store.removeChecklistItem(taskId, { id: items[1].id, displayName: items[1].displayName }),
    ])
    expect(store.tasks[0].value.checklistItems?.map(i => i.displayName)).toEqual(['Step C'])

    // Enqueueing against a stale expectedVersion aligns to persisted record version.
    const staleId = crypto.randomUUID()
    await storage.putRecords('uid-ver', [
      {
        id: staleId,
        kind: 'task',
        version: 2,
        value: { title: 'Confirmed on server', status: 'notStarted' },
        updatedAt: new Date().toISOString(),
        deletedAt: null,
      },
    ])
    const { mutation } = await syncEngine.enqueueMutation('uid-ver', {
      id: staleId,
      kind: 'task',
      expectedVersion: 1,
      value: { title: 'Updated with stale UI cache', status: 'notStarted' },
    })
    expect(mutation.version).toBe(2)
  })
})
