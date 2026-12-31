import type { TodoListValue, TodoRecord } from '@/features/sync'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { createMemoryStorage, createSyncEngine, createTodoApiClient, deterministicLegacyAndroidMigrationId } from '@/features/sync'
import { addDaysToKey } from '../date-utils'
import { createLocalGroupStorage, createMemoryGroupStorage } from '../group-storage'
import { GUEST_PARTITION, useTodoStore } from '../store'
import { sortActiveTasks } from '../task-view'

describe('useTodoStore', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('uses the update time for malformed activity and keeps manual sorting stable without mutating inputs', () => {
    const tasks = [
      {
        id: 'a',
        createdAt: null,
        updatedAt: '2023-01-01T00:00:00Z',
        value: { sortOrder: Number.NaN },
      },
      {
        id: 'b',
        createdAt: null,
        updatedAt: '2024-01-01T00:00:00Z',
        lastActivityAt: 'invalid',
        value: { sortOrder: 1 },
      },
    ]
    expect(sortActiveTasks(tasks, 'updated', true)[0].id).toBe('b')
    expect(sortActiveTasks(tasks, 'manual', false)[0].id).toBe('b')
    expect(tasks[0].id).toBe('a')
  })

  it('clamps activity to the local backup timeline, including different timestamp precisions', async () => {
    const store = useTodoStore()
    store.configureDeps({
      storage: createMemoryStorage(),
      getAuthSnapshot: () => ({ status: 'guest', uid: null }),
    })
    await store.switchPartition(null)
    const createdAt = '2022-01-01T00:00:00Z'
    const updatedAt = '2023-01-01T00:00:00Z'
    const within = '2022-01-01T00:00:00.123Z'
    const records = [
      '2020-01-01T00:00:00Z',
      within,
      '2025-01-01T00:00:00Z',
      'invalid',
    ].map(lastActivityAt => ({
      id: crypto.randomUUID(),
      kind: 'task',
      value: { title: '导入待办', status: 'notStarted' },
      createdAt,
      updatedAt,
      lastActivityAt,
      version: 1,
      deletedAt: null,
    }))
    await store.importBackupJson(JSON.stringify({ format: 'yunlefun/todo-backup', records }))
    expect(records.map(r => store.tasks.find(t => t.id === r.id)?.lastActivityAt)).toEqual([
      createdAt,
      within,
      updatedAt,
      updatedAt,
    ])
  })

  it('keeps organization separate from activity for old records and scopes view choices to each account and list', async () => {
    const storage = createMemoryStorage()
    const old = '2022-11-22T00:00:00.000Z'
    const recent = '2024-01-01T00:00:00.000Z'
    const listId = crypto.randomUUID()
    const taskId = crypto.randomUUID()
    const otherId = crypto.randomUUID()
    await storage.putRecords(GUEST_PARTITION, [
      {
        id: listId,
        kind: 'list',
        value: { title: '清单' },
        version: 1,
        updatedAt: recent,
        deletedAt: null,
      },
      {
        id: taskId,
        kind: 'task',
        value: { title: '旧任务', status: 'notStarted' },
        version: 1,
        updatedAt: old,
        deletedAt: null,
      },
      {
        id: otherId,
        kind: 'task',
        value: { title: '新任务', status: 'notStarted', listId },
        version: 1,
        updatedAt: recent,
        deletedAt: null,
      },
    ])
    const store = useTodoStore()
    store.configureDeps({
      storage,
      getAuthSnapshot: () => ({ status: 'guest', uid: null }),
    })
    await store.switchPartition(null)
    const nav = { type: 'list' as const, listId }
    localStorage.setItem('yunle:todo:view-mode', JSON.stringify({ [`list:${listId}`]: 'byTag' }))
    store.activeNav = nav
    expect(store.currentViewMode).toBe('byTag')
    expect(store.ignoreOrganizing).toBe(true)
    await store.moveTaskToList(taskId, listId)
    await store.updateTask(taskId, {
      tags: ['蓝色'],
      dueDate: '2027-01-01',
      sortOrder: 5,
    })
    expect(store.activeTasks.map(t => t.id)).toEqual([otherId, taskId])
    expect(store.activeTasks[1].lastActivityAt).toBe(old)
    store.ignoreOrganizing = false
    expect(store.activeTasks.map(t => t.id)).toEqual([taskId, otherId])
    store.sortMode = 'dueDate'
    expect(store.activeTasks[0].id).toBe(taskId)
    store.activeNav = {
      type: 'list',
      listId: crypto.randomUUID(),
    }
    expect(store.ignoreOrganizing).toBe(true)
    expect(store.sortMode).toBe('updated')
    store.activeNav = nav
    expect(store.sortMode).toBe('dueDate')
    expect(store.ignoreOrganizing).toBe(false)
    store.sortMode = 'updated'
    store.ignoreOrganizing = true
    expect(store.activeTasks[0].id).toBe(otherId)
    await store.updateTask(taskId, { importance: 'high', tags: [] })
    expect(store.activeTasks[0].id).toBe(taskId)
    expect(store.activeTasks[0].lastActivityAt).toBe(store.activeTasks[0].updatedAt)
    store.ignoreOrganizing = false
    await store.switchPartition('other-user')
    store.activeNav = nav
    expect(store.currentViewMode).toBe('flat')
    expect(store.ignoreOrganizing).toBe(true)
    setActivePinia(createPinia())
    const reloaded = useTodoStore()
    reloaded.activeNav = nav
    expect(reloaded.ignoreOrganizing).toBe(false)
    expect(reloaded.currentViewMode).toBe('byTag')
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

    const origStepId = store.tasks[0].value.checklistItems?.[0].id
    expect(await store.renameChecklistItem(taskId, 0, '   ')).toBe(false)
    expect(await store.renameChecklistItem(taskId, 0, '检查 CSP 策略')).toBe(false)
    expect(await store.renameChecklistItem(taskId, 0, '  检查安全头  ')).toBe(true)
    expect(store.tasks[0].value.checklistItems?.[0].displayName).toBe('检查安全头')
    expect(store.tasks[0].value.checklistItems?.[0].isChecked).toBe(true)
    expect(store.tasks[0].value.checklistItems?.[0].id).toBe(origStepId)

    // Duplicate IDs resolve by occurrence and reject mismatched displayName
    await storage.putRecords(store.activeUid, [
      {
        id: 'task-dup-ids',
        kind: 'task',
        version: 1,
        value: {
          title: '重复步骤 ID',
          status: 'notStarted',
          checklistItems: [
            { id: 'dup', displayName: '第一条', isChecked: false },
            { id: 'dup', displayName: '第二条', isChecked: true },
          ],
        },
        updatedAt: new Date().toISOString(),
        deletedAt: null,
      },
    ])
    await store.switchPartition(null)
    expect(await store.renameChecklistItem('task-dup-ids', { id: 'dup', displayName: '第二条', occurrence: 1 }, '第二条改')).toBe(true)
    expect(store.tasks.find(t => t.id === 'task-dup-ids')?.value.checklistItems).toEqual([
      { id: 'dup', displayName: '第一条', isChecked: false },
      { id: 'dup', displayName: '第二条改', isChecked: true },
    ])
    expect(await store.renameChecklistItem('task-dup-ids', { id: 'dup', displayName: '过期文案', occurrence: 1 }, '不应写入')).toBe(false)
    // 512 code points (including emoji) allowed, 513 rejected
    const exactly512 = '😀'.repeat(512)
    const tooLong513 = '😀'.repeat(513)
    expect(await store.renameChecklistItem('task-dup-ids', { id: 'dup', displayName: '第一条', occurrence: 0 }, tooLong513)).toBe(false)
    expect(await store.renameChecklistItem('task-dup-ids', { id: 'dup', displayName: '第一条', occurrence: 0 }, exactly512)).toBe(true)
    expect(store.tasks.find(t => t.id === 'task-dup-ids')?.value.checklistItems?.[0].displayName).toBe(exactly512)

    // Duplicate ID that becomes unique must NOT mutate the surviving duplicate (M3)
    expect(await store.renameChecklistItem('task-dup-ids', {
      id: 'dup',
      displayName: '被删第二条',
      occurrence: 1,
      wasUniqueId: false,
    }, '不应覆盖幸存项')).toBe(false)
    // Session mismatch rejects rename even with identical uid (S3)
    expect(await store.renameChecklistItem('task-dup-ids', {
      id: 'dup',
      displayName: exactly512,
      occurrence: 0,
      wasUniqueId: false,
    }, '跨会话', store.activeUid, 'stale-session')).toBe(false)
    expect(store.tasks.find(t => t.id === 'task-dup-ids')?.value.checklistItems?.[0].displayName).toBe(exactly512)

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

  it('supports list grouping CRUD, preserves group and unknown fields on rename, and prevents stale-version lost updates', async () => {
    const storage = createMemoryStorage()
    const groupStorage = createMemoryGroupStorage()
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
      groupStorage,
      syncEngine,
      getAuthSnapshot: () => ({ status: 'guest', uid: null }),
    })

    await store.switchPartition(null)

    const groupA = store.createGroup('开源社区')!
    const groupB = store.createGroup('工作项目')!
    expect(store.listGroups).toHaveLength(2)

    await store.createList('element-plus', groupA.id)
    const epId = store.lists[0].id
    await store.createTask({ title: '发布新版', listId: epId })
    await store.createTask({ title: '修 Bug', listId: epId })
    const bugTaskId = store.tasks.find(t => t.value.title === '修 Bug')!.id
    await store.toggleTaskComplete(bugTaskId)

    store.toggleGroupExpanded(groupA.id)
    expect(store.listGroups[0].isExpanded).toBe(false)
    expect(store.listGroups[0].openTaskCount).toBe(1)

    // Creating a list inside a collapsed group automatically expands it.
    await store.createList('advjs', groupA.id)
    expect(store.listGroups[0].isExpanded).toBe(true)

    // Moving list between groups and out of last group works cleanly.
    await store.assignListToGroup(epId, groupB.id)
    expect(store.listGroups.find(g => g.id === groupB.id)?.lists.map(l => l.title)).toEqual(['element-plus'])
    await store.assignListToGroup(epId, null)
    expect(store.ungroupedLists.map(l => l.title)).toEqual(['element-plus'])

    // Rename list preserves group and unknown fields even when storage holds newer v2 snapshot.
    const advId = store.lists.find(l => l.title === 'advjs')!.id
    const persistedAdv = (await storage.getRecord!('guest', advId))!
    await storage.putRecords('guest', [
      {
        ...persistedAdv,
        version: persistedAdv.version + 1,
        value: {
          ...(persistedAdv.value as TodoListValue),
          group: { id: groupB.id, name: groupB.name },
          customMeta: { color: 'blue' },
        },
      },
    ])
    // Do NOT refresh store yet: store still holds stale v1/groupA cache.
    await store.renameList(advId, 'advjs-next')
    const updatedAdv = (await storage.getRecord!('guest', advId))!
    expect(updatedAdv.version).toBe(persistedAdv.version + 2)
    expect((updatedAdv.value as TodoListValue).title).toBe('advjs-next')
    expect((updatedAdv.value as TodoListValue).group).toEqual({ id: groupB.id, name: groupB.name })
    expect((updatedAdv.value as TodoListValue).customMeta).toEqual({ color: 'blue' })

    // Stale task cache also builds from newer persisted storage snapshot without dropping dueDateTime.
    const pubTask = store.tasks.find(t => t.value.title === '发布新版')!
    const persistedPub = (await storage.getRecord!('guest', pubTask.id))!
    await storage.putRecords('guest', [
      {
        ...persistedPub,
        version: persistedPub.version + 1,
        value: {
          ...pubTask.value,
          dueDateTime: { dateTime: '2026-12-24T00:00:00.0000000', timeZone: 'UTC' },
        },
      },
    ])
    await store.updateTask(pubTask.id, { title: '发布新版 v2' })
    const updatedPub = (await storage.getRecord!('guest', pubTask.id))!
    expect(updatedPub.version).toBe(persistedPub.version + 2)
    expect((updatedPub.value as { title: string, dueDateTime?: { dateTime: string } }).title).toBe('发布新版 v2')
    expect((updatedPub.value as { title: string, dueDateTime?: { dateTime: string } }).dueDateTime?.dateTime).toContain('2026-12-24')

    // Rename group updates member lists; ungroup dissolves group while preserving lists & tasks.
    await store.renameGroup(groupB.id, '核心项目')
    expect(store.lists.find(l => l.id === advId)?.group).toEqual({ id: groupB.id, name: '核心项目' })
    await store.ungroupLists(groupB.id)
    expect(store.listGroups.some(g => g.id === groupB.id)).toBe(false)
    expect(store.ungroupedLists.some(l => l.id === advId)).toBe(true)

    // Guest empty group survives reload and is never pruned.
    await store.switchPartition(null)
    expect(store.listGroups.some(g => g.id === groupA.id)).toBe(true)
  })

  it('persists group collapse state and custom order across reload and isolates per UID', async () => {
    const storage = createMemoryStorage()
    const groupStorage = createMemoryGroupStorage()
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
      groupStorage,
      syncEngine,
      getAuthSnapshot: () => ({ status: 'guest', uid: null }),
    })

    await store.switchPartition(null)
    const g1 = store.createGroup('归档分组')!
    const g2 = store.createGroup('常用分组')!
    const g3 = store.createGroup('紧急分组')!

    store.toggleGroupExpanded(g1.id)
    expect(store.moveGroup(g1.id, 'up')).toBe(false)
    expect(store.moveGroup(g3.id, 'down')).toBe(false)
    expect(store.moveGroup(g3.id, 'up')).toBe(true)
    expect(store.listGroups.map(g => g.id)).toEqual([g1.id, g3.id, g2.id])

    expect(store.reorderGroups([g2.id, g1.id])).toBe(true)
    expect(store.listGroups.map(g => g.id)).toEqual([g2.id, g1.id, g3.id])
    expect(store.listGroups.find(g => g.id === g1.id)?.isExpanded).toBe(false)

    // Reload same partition -> collapse state & order persist.
    await store.switchPartition(null)
    expect(store.listGroups.map(g => g.id)).toEqual([g2.id, g1.id, g3.id])
    expect(store.listGroups.find(g => g.id === g1.id)?.isExpanded).toBe(false)
    expect(store.listGroups.find(g => g.id === g2.id)?.isExpanded).toBe(true)

    // Another UID partition has independent group state.
    await store.switchPartition('uid-another')
    expect(store.listGroups).toHaveLength(0)
    const u1 = store.createGroup('其他账号分组')!
    expect(u1.isExpanded).toBe(true)

    await store.switchPartition(null)
    expect(store.listGroups.map(g => g.id)).toEqual([g2.id, g1.id, g3.id])
    expect(store.listGroups.find(g => g.id === g1.id)?.isExpanded).toBe(false)
  })

  it('guards group rename/ungroup against concurrent moves and partition switches, and reconciles remote groups safely', async () => {
    const baseStorage = createMemoryStorage()
    const groupStorage = createMemoryGroupStorage()
    const remoteRecordsByUid = new Map<string, Map<string, TodoRecord>>()
    function getRemoteRecords(uid: string) {
      let map = remoteRecordsByUid.get(uid)
      if (!map) {
        map = new Map()
        remoteRecordsByUid.set(uid, map)
      }
      return map
    }
    const remoteRecords = getRemoteRecords('uid-1')
    const sentListPayloads: Array<{ id: string, title?: string, hasGroup: boolean, removeGroup?: boolean }> = []
    let authUid = 'uid-1'
    let failNextMutationWith400 = false
    let pauseListWrite: (() => void) | null = null

    const storage = {
      ...baseStorage,
      async putRecords(uid: string, records: TodoRecord[]) {
        if (pauseListWrite && records.some(r => r.kind === 'list')) {
          const release = pauseListWrite
          pauseListWrite = null
          await new Promise<void>(resolve => setTimeout(() => {
            release()
            resolve()
          }, 25))
        }
        return baseStorage.putRecords(uid, records)
      },
    }

    const apiClient = createTodoApiClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      tokenManager: {
        getAccessToken: async () => 'tok',
      },
      fetchImpl: async (input, init) => {
        const uidMap = getRemoteRecords(authUid)
        if (String(input).includes('/v1/todos/sync')) {
          return Response.json(
            {
              records: [
                ...uidMap.values(),
              ],
              cursor: '1',
              hasMore: false,
            },
            {
              headers: { 'Yunle-Todo-Subject': authUid },
            },
          )
        }
        if (failNextMutationWith400) {
          failNextMutationWith400 = false
          return Response.json({ error: 'invalid_record', message: 'bad' }, { status: 400 })
        }
        const payload = JSON.parse(String(init?.body))
        if (payload.kind === 'list') {
          sentListPayloads.push({
            id: payload.id,
            title: payload.value?.title,
            hasGroup: Boolean(payload.value && 'group' in payload.value),
            removeGroup: payload.removeGroup,
          })
        }
        const saved: TodoRecord = {
          id: payload.id,
          kind: payload.kind,
          version: payload.version + 1,
          value: payload.value,
          updatedAt: '2026-12-01T16:00:00Z',
          deletedAt: payload.value === null
            ? '2026-12-01T16:00:00Z'
            : null,
        }
        uidMap.set(saved.id, saved)
        return Response.json({ record: saved })
      },
    })
    const syncEngine = createSyncEngine({ storage, apiClient })
    const store = useTodoStore()
    store.configureDeps({
      storage,
      groupStorage,
      syncEngine,
      getAuthSnapshot: () => ({ status: 'authenticated', uid: authUid, sessionId: 's1' }),
      isOnline: () => true,
    })

    // Seed remote records with conflicting group names on the same group id (latest updatedAt wins, tie-broken by id asc).
    const gId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const l1 = '11111111-1111-4111-8111-111111111111'
    const l2 = '22222222-2222-4222-8222-222222222222'
    const l3 = '33333333-3333-4333-8333-333333333333'
    remoteRecords.set(l1, {
      id: l1,
      kind: 'list',
      version: 1,
      value: {
        title: 'L1',
        group: { id: gId, name: 'Older' },
      },
      updatedAt: '2026-12-01T10:00:00Z',
      deletedAt: null,
    })
    remoteRecords.set(l2, {
      id: l2,
      kind: 'list',
      version: 1,
      value: {
        title: 'L2',
        group: { id: gId, name: 'Winner-A' },
      },
      updatedAt: '2026-12-01T12:00:00Z',
      deletedAt: null,
    })
    remoteRecords.set(l3, {
      id: l3,
      kind: 'list',
      version: 1,
      value: {
        title: 'L3',
        group: { id: gId, name: 'Tie-Z' },
      },
      updatedAt: '2026-12-01T12:00:00Z',
      deletedAt: null,
    })

    await store.switchPartition('uid-1')
    await store.syncNow()
    expect(store.listGroups.find(g => g.id === gId)?.name).toBe('Winner-A')

    // Local empty group is retained across syncs until synced, while synced group emptied remotely IS pruned.
    const localEmpty = store.createGroup('本地新建空分组')!
    expect(store.listGroups.some(g => g.id === localEmpty.id)).toBe(true)

    // Simulate remote ungrouping of gId on another device.
    for (const id of [l1, l2, l3]) {
      const rec = remoteRecords.get(id)!
      remoteRecords.set(id, {
        ...rec,
        version: rec.version + 1,
        value: { title: (rec.value as TodoListValue).title },
        updatedAt: '2026-12-01T13:00:00Z',
      })
    }
    await store.syncNow()
    expect(store.listGroups.some(g => g.id === gId)).toBe(false)
    expect(store.listGroups.some(g => g.id === localEmpty.id)).toBe(true)

    // Rejected first assignment (400) after reload does not leave stale synced group; pending mutation defers pruning.
    const g2 = store.createGroup('待验证分组')!
    await store.createList('Rejected List', g2.id)
    failNextMutationWith400 = true
    await store.syncNow()
    expect(store.listGroups.some(g => g.id === g2.id)).toBe(true)

    // Concurrent move beats renameGroup on same list.
    const gOther = store.createGroup('另一分组')!
    await store.createList('Race List', g2.id)
    const raceListId = store.lists.find(l => l.title === 'Race List')!.id
    // Put Race List into gOther before renameGroup reaches its serialized op.
    await Promise.all([
      store.assignListToGroup(raceListId, gOther.id),
      store.renameGroup(g2.id, '不应覆盖的名字'),
    ])
    expect(store.lists.find(l => l.id === raceListId)?.group).toEqual({ id: gOther.id, name: '另一分组' })

    // Rename and assignListToGroup(id, groupId) must NOT emit removeGroup; assignListToGroup(id, null) and ungroupLists MUST emit removeGroup: true.
    sentListPayloads.length = 0
    const gSync = store.createGroup('同步分组')!
    await store.createList('Sync List', gSync.id)
    const syncListId = store.lists.find(l => l.title === 'Sync List')!.id
    await store.renameList(syncListId, 'Sync List Renamed')
    await store.assignListToGroup(syncListId, null)
    await store.assignListToGroup(syncListId, gSync.id)
    await store.syncNow()
    expect(sentListPayloads).toEqual([
      {
        id: syncListId,
        title: 'Sync List',
        hasGroup: true,
        removeGroup: undefined,
      },
      {
        id: syncListId,
        title: 'Sync List Renamed',
        hasGroup: true,
        removeGroup: undefined,
      },
      {
        id: syncListId,
        title: 'Sync List Renamed',
        hasGroup: false,
        removeGroup: true,
      },
      {
        id: syncListId,
        title: 'Sync List Renamed',
        hasGroup: true,
        removeGroup: undefined,
      },
    ])

    sentListPayloads.length = 0
    await store.ungroupLists(gSync.id)
    const pendingUngroupMutations = await storage.listMutations('uid-1')
    expect(pendingUngroupMutations.every(m => m.removeGroup === true)).toBe(true)
    await store.syncNow()
    expect(sentListPayloads).toEqual([
      {
        id: syncListId,
        title: 'Sync List Renamed',
        hasGroup: false,
        removeGroup: true,
      },
    ])

    // Partition switch mid-ungroup aborts cleanly without mutating uid-2's groups.
    // Wait for createList and its background syncNow() to settle before arming pauseListWrite.
    await store.createList('Switch List', gOther.id)
    await store.syncNow()
    const switchTargetId = store.lists.find(l => l.title === 'Switch List')!.id
    expect(store.lists.find(l => l.id === switchTargetId)?.group?.id).toBe(gOther.id)
    pauseListWrite = () => {
      authUid = 'uid-2'
      void store.switchPartition('uid-2')
    }
    const ungroupResult = await store.ungroupLists(gOther.id)
    expect(ungroupResult).toBe(false)
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(store.activeUid).toBe('uid-2')
    expect(store.listGroups).toEqual([])
  })

  it('preserves externally added empty groups across tabs via localStorage updateGroups and storage subscription', async () => {
    const mockMap = new Map<string, string>()
    const mockLocalStorage = {
      getItem: (key: string) => mockMap.get(key) ?? null,
      setItem: (key: string, value: string) => {
        mockMap.set(key, value)
      },
      removeItem: (key: string) => {
        mockMap.delete(key)
      },
      clear: () => {
        mockMap.clear()
      },
      key: (index: number) => [
        ...mockMap.keys(),
      ][index] ?? null,
      get length() {
        return mockMap.size
      },
    } as Storage
    vi.stubGlobal('localStorage', mockLocalStorage)
    Object.defineProperty(window, 'localStorage', {
      value: mockLocalStorage,
      configurable: true,
    })

    const storage = createMemoryStorage()
    const groupStorage = createLocalGroupStorage()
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
      groupStorage,
      syncEngine,
      getAuthSnapshot: () => ({ status: 'guest', uid: null }),
    })
    await store.switchPartition(null)

    const unsubscribe = store.subscribeExternalGroupChanges()
    try {
      const g1 = store.createGroup('标签页 A 分组')!
      // Simulate Tab B writing another empty group directly to localStorage without Tab A seeing it yet.
      const tabBGroup = {
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        name: '标签页 B 空分组',
        order: 1,
        isExpanded: true,
      }
      mockLocalStorage.setItem(
        'yunlefun-todo:groups:guest',
        JSON.stringify([
          {
            id: g1.id,
            name: g1.name,
            order: 0,
            isExpanded: true,
          },
          tabBGroup,
        ]),
      )
      // Tab A creates another group via updateGroups; Tab B's empty group must NOT be overwritten.
      const g3 = store.createGroup('标签页 A 新分组')!
      expect(store.listGroups.map(g => g.id)).toEqual([g1.id, tabBGroup.id, g3.id])

      // Simulate storage event from another tab updating groups.
      mockLocalStorage.setItem(
        'yunlefun-todo:groups:guest',
        JSON.stringify([
          {
            id: tabBGroup.id,
            name: '跨标签同步名称',
            order: 0,
            isExpanded: false,
          },
        ]),
      )
      window.dispatchEvent(new StorageEvent('storage', {
        key: 'yunlefun-todo:groups:guest',
        storageArea: mockLocalStorage,
      }))
      expect(store.listGroups).toHaveLength(1)
      expect(store.listGroups[0].name).toBe('跨标签同步名称')
      expect(store.listGroups[0].isExpanded).toBe(false)
    }
    finally {
      unsubscribe()
      vi.unstubAllGlobals()
    }
  })

  it('supports My Day view filtering, auto-defaults, suggestions, and recurring task completion with undo', async () => {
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
    expect(store.activeNav).toEqual({ type: 'smart', key: 'today' })

    const today = store.todayKey
    const yesterday = addDaysToKey(today, -1)
    const tomorrow = addDaysToKey(today, 1)

    // In Today view, createTask auto-populates myDayDate unless overridden.
    await store.createTask({ title: '今日默认任务' })
    expect(store.tasks[0].value.myDayDate).toBe(today)

    // Switch to Inbox so subsequent creations don't auto-join My Day.
    store.activeNav = { type: 'smart', key: 'inbox' }
    await store.createTask({ title: '逾期任务', dueDate: yesterday })
    await store.createTask({ title: '明日重要任务', dueDate: tomorrow, important: true })
    await store.createTask({ title: '普通无日期任务' })

    store.activeNav = { type: 'smart', key: 'today' }
    expect(store.activeTasks.map(t => t.value.title).sort()).toEqual(['今日默认任务', '逾期任务'].sort())
    expect(store.smartCounts.today).toBe(2)

    // Suggestions exclude tasks already in Today view.
    expect(store.myDaySuggestions.important.map(t => t.value.title)).toEqual(['明日重要任务'])
    expect(store.myDaySuggestions.recent.map(t => t.value.title)).toEqual(['普通无日期任务'])

    // Toggle My Day adds/removes task from Today view.
    const normalTask = store.tasks.find(t => t.value.title === '普通无日期任务')!
    await store.toggleTaskMyDay(normalTask.id)
    expect(store.tasks.find(t => t.id === normalTask.id)?.value.myDayDate).toBe(today)
    expect(store.smartCounts.today).toBe(3)
    await store.toggleTaskMyDay(normalTask.id)
    expect(store.tasks.find(t => t.id === normalTask.id)?.value.myDayDate).toBeUndefined()

    // Recurring task completion spawns deterministic next occurrence, shifts reminder, resets checklist, and supports Undo.
    await store.createTask({
      title: '每日站会',
      dueDate: today,
      myDayDate: today,
      isReminderOn: true,
      reminderDateTime: { dateTime: `${today}T09:30:00`, timeZone: 'Asia/Shanghai' },
      recurrence: {
        pattern: { type: 'daily', interval: 1 },
        range: { type: 'noEnd', startDate: today },
      },
    })
    const recurringParent = store.tasks.find(t => t.value.title === '每日站会')!
    await store.addChecklistItem(recurringParent.id, '同步昨日进度')
    await store.toggleChecklistItem(recurringParent.id, 0)

    const completion = await store.completeTask(recurringParent.id)
    expect(completion?.spawnedChildId).toBeTruthy()
    const firstChild = store.tasks.find(t => t.id === completion!.spawnedChildId)!
    expect(firstChild.value.status).toBe('notStarted')
    expect(firstChild.value.myDayDate).toBeUndefined()
    expect(firstChild.value.dueDateTime?.dateTime).toContain(tomorrow)
    expect(firstChild.value.reminderDateTime?.dateTime).toBe(`${tomorrow}T09:30:00`)
    expect(firstChild.value.isReminderOn).toBe(true)
    expect(firstChild.value.checklistItems?.[0].displayName).toBe('同步昨日进度')
    expect(firstChild.value.checklistItems?.[0].isChecked).toBe(false)

    // Undo restores parent and deletes uncompleted spawned child.
    const undone = await store.undoCompleteTask(
      recurringParent.id,
      completion!.seq,
      completion!.previousStatus,
      completion!.spawnedChildId,
    )
    expect(undone).toBe(true)
    expect(store.tasks.find(t => t.id === recurringParent.id)?.value.status).toBe('notStarted')
    expect(store.tasks.find(t => t.id === firstChild.id)).toBeUndefined()

    // Re-completing skips tombstoned attempt 0 and spawns attempt 1.
    const secondCompletion = await store.completeTask(recurringParent.id)
    expect(secondCompletion?.spawnedChildId).toBeTruthy()
    expect(secondCompletion?.spawnedChildId).not.toBe(firstChild.id)

    // Idempotent addTaskToMyDay never toggles the task back out of My Day on double-click.
    await store.addTaskToMyDay(normalTask.id)
    await store.addTaskToMyDay(normalTask.id)
    expect(store.tasks.find(t => t.id === normalTask.id)?.value.myDayDate).toBe(today)

    // Undo does NOT delete a spawned successor that was already completed in storage (e.g. by another tab).
    const secondChildId = secondCompletion!.spawnedChildId!
    const persistedChild = (await storage.getRecord!('guest', secondChildId))!
    await storage.putRecords('guest', [
      {
        ...persistedChild,
        version: persistedChild.version + 1,
        value: {
          ...(persistedChild.value as { title: string, status: 'notStarted' | 'completed' }),
          status: 'completed',
        },
      },
    ])
    const undoneWithCompletedChild = await store.undoCompleteTask(
      recurringParent.id,
      secondCompletion!.seq,
      secondCompletion!.previousStatus,
      secondChildId,
    )
    expect(undoneWithCompletedChild).toBe(true)
    const childAfterUndo = await storage.getRecord!('guest', secondChildId)
    expect(childAfterUndo?.deletedAt).toBeNull()

    // Malformed synced JSON fields (numeric myDayDate, missing checklist displayName) do not crash store selectors.
    await storage.putRecords('guest', [
      {
        id: crypto.randomUUID(),
        kind: 'task',
        version: 1,
        value: {
          title: 'Malformed Synced Task',
          status: 'notStarted',
          myDayDate: 20261202 as unknown as string,
          checklistItems: [
            {} as unknown as { displayName: string, isChecked: boolean },
          ],
        },
        updatedAt: new Date().toISOString(),
        deletedAt: null,
      },
    ])
    await store.refreshFromStorage()
    store.activeNav = { type: 'smart', key: 'all' }
    store.searchQuery = 'malformed'
    expect(store.activeTasks.map(t => t.value.title)).toEqual(['Malformed Synced Task'])
    store.searchQuery = ''
    store.activeNav = { type: 'smart', key: 'today' }

    // Oversized (> 64 KiB) recurring successor is skipped and completeTask omits spawnedChildId.
    const hugeParentId = crypto.randomUUID()
    await storage.putRecords('guest', [
      {
        id: hugeParentId,
        kind: 'task',
        version: 1,
        value: {
          title: 'Huge Parent',
          status: 'notStarted',
          dueDateTime: { dateTime: `${today}T00:00:00.0000000`, timeZone: 'UTC' },
          body: {
            content: 'a'.repeat(65_400),
            contentType: 'text',
          },
          checklistItems: [
            { displayName: 'Legacy step without id', isChecked: false },
          ],
          recurrence: {
            pattern: { type: 'daily', interval: 1 },
            range: { type: 'noEnd', startDate: today },
          },
        },
        updatedAt: new Date().toISOString(),
        deletedAt: null,
      },
    ])
    await store.refreshFromStorage()
    const hugeCompletion = await store.completeTask(hugeParentId)
    expect(hugeCompletion?.spawnedChildId).toBeUndefined()

    // Cross-tab race: if another tab removes recurrence before batch commit, completion does not create a stale child.
    await store.createTask({
      title: '跨标签竞争任务',
      dueDate: today,
      recurrence: {
        pattern: { type: 'daily', interval: 1 },
        range: { type: 'noEnd', startDate: today },
      },
    })
    const raceParentId = store.tasks.find(t => t.value.title === '跨标签竞争任务')!.id
    const realBatch = syncEngine.enqueueMutationBatch
    let injectedRace = false
    syncEngine.enqueueMutationBatch = async (uid, inputs, opts) => {
      if (!injectedRace && inputs[0]?.id === raceParentId) {
        injectedRace = true
        const currentRec = (await storage.getRecord!(uid, raceParentId))!
        await storage.putRecords(uid, [
          {
            ...currentRec,
            version: currentRec.version + 1,
            value: { title: '跨标签竞争任务', status: 'notStarted' },
            updatedAt: '2026-12-02T23:59:59Z',
          },
        ])
      }
      return realBatch(uid, inputs, opts)
    }
    const raceCountBefore = store.tasks.length
    const raceCompletion = await store.completeTask(raceParentId)
    syncEngine.enqueueMutationBatch = realBatch
    expect(raceCompletion?.spawnedChildId).toBeUndefined()
    expect(store.tasks).toHaveLength(raceCountBefore)

    // Guest mode race: if parent is deleted before batch commit, neither parent nor orphan child is persisted.
    await store.createTask({
      title: '访客模式删除竞争',
      dueDate: today,
      recurrence: {
        pattern: { type: 'daily', interval: 1 },
        range: { type: 'noEnd', startDate: today },
      },
    })
    const guestRaceId = store.tasks.find(t => t.value.title === '访客模式删除竞争')!.id
    let deletedBeforeBatch = false
    syncEngine.enqueueMutationBatch = async (uid, inputs, opts) => {
      if (!deletedBeforeBatch && inputs[0]?.id === guestRaceId) {
        deletedBeforeBatch = true
        await storage.deleteRecord(uid, guestRaceId)
      }
      return realBatch(uid, inputs, opts)
    }
    const guestRaceCountBefore = store.tasks.length
    const guestRecordsBefore = await storage.listRecords('guest')
    const guestRaceCompletion = await store.completeTask(guestRaceId)
    syncEngine.enqueueMutationBatch = realBatch
    expect(guestRaceCompletion).toBeNull()
    expect(await storage.listRecords('guest')).toHaveLength(guestRecordsBefore.length - 1)
    expect((await storage.listRecords('guest')).filter(r => r.kind === 'task' && !r.deletedAt)).toHaveLength(guestRaceCountBefore - 1)
  })

  it('supports offline export fallback, restoreDeletedTask, list move-to-inbox delete, guest migration, and JSON backup import', async () => {
    const storage = createMemoryStorage()
    const groupStorage = createMemoryGroupStorage()
    const pushed: unknown[] = []
    let authedUid: string | null = null
    const remoteRecords = new Map<string, TodoRecord>()
    let remoteSeq = 0
    const apiClient = createTodoApiClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      tokenManager: {
        getAccessToken: async () => 'tok',
      },
      fetchImpl: async (input, init) => {
        const url = String(input)
        if (url.includes('/v1/todos/export'))
          throw new Error('network error')
        if (url.includes('/v1/todos/import/apply')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            mutations: Array<{
              id: string
              kind: 'list' | 'task'
              value: TodoRecord['value']
              createdAt?: string
              updatedAt?: string
            }>
          }
          const items = body.mutations.map((m) => {
            const id = m.id.toLowerCase()
            remoteSeq += 1
            remoteRecords.set(id, {
              id,
              kind: m.kind,
              version: 1,
              value: m.value,
              createdAt: m.createdAt ?? '2026-12-04T09:00:00.000Z',
              updatedAt: m.updatedAt ?? '2026-12-04T09:00:00.000Z',
              deletedAt: null,
            })
            return { id, status: 'created' }
          })
          return new Response(JSON.stringify({ items }), {
            status: 200,
            headers: { 'Content-Type': 'application/json', 'Yunle-Todo-Subject': authedUid ?? 'uid-restore' },
          })
        }
        if (url.includes('/v1/todos/mutations')) {
          pushed.push(url)
          return Response.json({
            record: {
              id: crypto.randomUUID(),
              kind: 'task',
              version: 1,
              value: { title: 'stub', status: 'notStarted' },
              updatedAt: '2026-12-04T09:00:00Z',
              deletedAt: null,
            },
          })
        }
        return new Response(JSON.stringify({
          records: [
            ...remoteRecords.values(),
          ],
          cursor: String(remoteSeq),
          hasMore: false,
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Yunle-Todo-Subject': authedUid ?? 'uid-restore' },
        })
      },
    })
    const syncEngine = createSyncEngine({ storage, apiClient })
    let online = false

    const pinia = createPinia()
    setActivePinia(pinia)
    const store = useTodoStore()
    store.configureDeps({
      storage,
      groupStorage,
      syncEngine,
      getAuthSnapshot: () => ({
        status: authedUid ? 'authenticated' : 'guest',
        uid: authedUid,
        sessionId: authedUid ? 'sess-1' : null,
      }),
      isOnline: () => online,
    })

    await store.switchPartition(null)
    await store.createList('本地清单')
    const localListId = store.lists[0].id
    await store.createTask({ title: '本地待办', listId: localListId })
    const createdTask = store.tasks[0]

    // Delete & restoreDeletedTask
    await store.deleteTask(createdTask.id)
    expect(store.tasks).toHaveLength(0)
    expect(await store.restoreDeletedTask({ value: createdTask.value })).toBe(true)
    expect(store.tasks).toHaveLength(1)
    expect(store.tasks[0].value.title).toBe('本地待办')
    expect(store.tasks[0].value.listId).toBe(localListId)

    // Delete non-empty list with moveTasksToInbox -> moves tasks to Inbox then deletes list
    await store.deleteList(localListId, { moveTasksToInbox: true })
    expect(store.lists).toHaveLength(0)
    expect(store.tasks).toHaveLength(1)
    expect(store.tasks[0].value.listId).toBeUndefined()

    // Re-create a list & task in guest so migration has 2 items
    await store.createList('迁移清单')
    await store.createTask({ title: '迁移待办', listId: store.lists[0].id })

    // Switch to authenticated partition (offline)
    authedUid = 'uid-cloud'
    await store.switchPartition('uid-cloud')
    expect(store.guestMigratableCount).toBe(3) // 1 inbox task + 1 list + 1 list task

    const migrated = await store.migrateGuestDataToActiveAccount()
    expect(migrated).toEqual({ listsMigrated: 1, tasksMigrated: 2 })
    expect(store.guestMigratableCount).toBe(0)
    expect(store.lists).toHaveLength(1)
    expect(store.tasks).toHaveLength(2)

    // Idempotent second run
    expect(await store.migrateGuestDataToActiveAccount()).toEqual({ listsMigrated: 0, tasksMigrated: 0 })

    // Offline / pending exportJson falls back cleanly to local snapshot instead of throwing
    expect(deterministicLegacyAndroidMigrationId('uid-cloud', 'src-1')).toBe('0db6b727-a3a9-36b2-8853-cd28d7a655ac')
    online = true
    const exported = await store.exportJson()
    expect(exported.format).toBe('yunlefun/todo-backup')
    expect(exported.records.length).toBe(3)

    // Import JSON backup into a fresh partition
    authedUid = 'uid-restore'
    await store.switchPartition('uid-restore')
    const imported = await store.importBackupJson(JSON.stringify(exported))
    expect(imported.importedLists).toBe(1)
    expect(imported.importedTasks).toBe(2)
    expect(store.lists).toHaveLength(1)
    expect(store.tasks).toHaveLength(2)

    // Reject malformed backup records (e.g. numeric body.content) before writing anything
    await expect(store.importBackupJson(JSON.stringify({
      format: 'yunlefun/todo-backup',
      records: [
        {
          id: 'bad-task-1',
          kind: 'task',
          version: 1,
          value: {
            title: '坏正文',
            status: 'notStarted',
            body: { content: 123 },
          },
          updatedAt: '2026-12-04T09:00:00Z',
          deletedAt: null,
        },
      ],
    }))).rejects.toThrow('格式无效')

    // List-first ordering + orphan listId stripping + session mismatch abort
    const listBeforeCheck = await store.importBackupJson(JSON.stringify({
      format: 'yunlefun/todo-backup',
      records: [
        {
          id: 't-before-list',
          kind: 'task',
          version: 1,
          value: { title: '先任务后清单', status: 'notStarted', listId: 'l-after' },
          updatedAt: '2026-12-04T09:00:00Z',
          deletedAt: null,
        },
        {
          id: 't-orphan-list',
          kind: 'task',
          version: 1,
          value: { title: '孤立清单引用', status: 'notStarted', listId: 'nonexistent-list' },
          updatedAt: '2026-12-04T09:00:00Z',
          deletedAt: null,
        },
        {
          id: 'l-after',
          kind: 'list',
          version: 1,
          value: { title: '后续清单' },
          updatedAt: '2026-12-04T09:00:00Z',
          deletedAt: null,
        },
      ],
    }), { expectedUid: 'uid-restore', expectedSessionId: 'sess-1' })
    expect(listBeforeCheck.importedLists).toBe(1)
    expect(listBeforeCheck.importedTasks).toBe(2)
    expect(store.tasks.find(t => t.id === 't-orphan-list')?.value.listId).toBeUndefined()
    const restoreMutations = await storage.listMutations('uid-restore')
    const idxList = restoreMutations.findIndex(m => m.id === 'l-after')
    const idxTask = restoreMutations.findIndex(m => m.id === 't-before-list')
    expect(idxList).toBeGreaterThanOrEqual(0)
    expect(idxTask).toBeGreaterThan(idxList)

    // Supports string body, partial linkedResources (Microsoft import shapes), and strips tombstoned listId
    await storage.putRecords('uid-restore', [
      {
        id: 'tombstone-list',
        kind: 'list',
        version: 2,
        value: null,
        updatedAt: '2026-12-04T08:00:00Z',
        deletedAt: '2026-12-04T08:05:00Z',
      },
    ])
    await store.switchPartition('uid-restore')
    const validFlexible = await store.importBackupJson(JSON.stringify({
      format: 'yunlefun/todo-backup',
      records: [
        {
          id: 'tombstone-list',
          kind: 'list',
          version: 1,
          value: { title: '已删除的清单' },
          updatedAt: '2026-12-04T09:00:00Z',
          deletedAt: null,
        },
        {
          id: 't-flexible-1',
          kind: 'task',
          version: 1,
          value: {
            title: '字符串正文与微软链接',
            status: 'notStarted',
            body: '纯文本字符串正文',
            listId: 'tombstone-list',
            linkedResources: [
              { webUrl: 'https://yunle.fun/a' },
              { applicationName: 'Microsoft Outlook' },
            ],
          },
          updatedAt: '2026-12-04T09:00:00Z',
          deletedAt: null,
        },
      ],
    }), { expectedUid: 'uid-restore', expectedSessionId: 'sess-1' })
    expect(validFlexible.importedTasks).toBe(1)
    const flexTask = store.tasks.find(t => t.id === 't-flexible-1')
    expect(flexTask?.value.listId).toBeUndefined()
    expect(flexTask?.value.body).toBe('纯文本字符串正文')

    // exportJson aborts even if a remote export request itself succeeded after an account switch
    let exportSuccessUid = 'uid-export-ok'
    let exportSuccessSession = 'sess-ok'
    const successSwitchPinia = createPinia()
    setActivePinia(successSwitchPinia)
    const store3 = useTodoStore()
    const switchOnSuccessApi = createTodoApiClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      tokenManager: {
        getAccessToken: async () => 'tok',
      },
      fetchImpl: async (input) => {
        if (String(input).includes('/v1/todos/export')) {
          exportSuccessUid = 'uid-switched'
          exportSuccessSession = 'sess-switched'
          await store3.switchPartition('uid-switched')
          return Response.json({ records: [], cursor: '1', exportedAt: '2026-12-04T09:00:00Z' })
        }
        return Response.json({ records: [], cursor: '0', hasMore: false })
      },
    })
    store3.configureDeps({
      storage,
      groupStorage,
      syncEngine: createSyncEngine({ storage, apiClient: switchOnSuccessApi }),
      getAuthSnapshot: () => ({ status: 'authenticated', uid: exportSuccessUid, sessionId: exportSuccessSession }),
      isOnline: () => true,
    })
    await store3.switchPartition('uid-export-ok')
    await expect(store3.exportJson()).rejects.toThrow('当前账号已切换')

    // Mismatched expectedSessionId aborts import cleanly
    const abortedImport = await store.importBackupJson(JSON.stringify({
      format: 'yunlefun/todo-backup',
      records: [
        {
          id: 't-abort',
          kind: 'task',
          version: 1,
          value: { title: '不应写入', status: 'notStarted' },
          updatedAt: '2026-12-04T09:00:00Z',
          deletedAt: null,
        },
      ],
    }), { expectedUid: 'uid-restore', expectedSessionId: 'wrong-session' })
    expect(abortedImport.aborted).toBe(true)

    // exportJson aborts cleanly if account switches while remote export is in flight
    let exportUid = 'uid-export-a'
    let exportSession = 'sess-a'
    const exportStorePinia = createPinia()
    setActivePinia(exportStorePinia)
    const store2 = useTodoStore()
    const switchDuringExportApi = createTodoApiClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      tokenManager: {
        getAccessToken: async () => 'tok',
      },
      fetchImpl: async (input) => {
        if (String(input).includes('/v1/todos/export')) {
          exportUid = 'uid-other'
          exportSession = 'sess-b'
          await store2.switchPartition('uid-other')
          throw new Error('aborted after switch')
        }
        return Response.json({ records: [], cursor: '0', hasMore: false })
      },
    })
    store2.configureDeps({
      storage,
      groupStorage,
      syncEngine: createSyncEngine({ storage, apiClient: switchDuringExportApi }),
      getAuthSnapshot: () => ({ status: 'authenticated', uid: exportUid, sessionId: exportSession }),
      isOnline: () => true,
    })
    await store2.switchPartition('uid-export-a')
    await expect(store2.exportJson()).rejects.toThrow('当前账号已切换')
  })

  it('supports manual task reordering with initial rebalance and midpoint single-mutation updates', async () => {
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
      groupStorage: createMemoryGroupStorage(),
      syncEngine,
      getAuthSnapshot: () => ({ status: 'guest', uid: null }),
    })

    await store.switchPartition(null)
    await store.createTask({ title: '任务 A' })
    await store.createTask({ title: '任务 B' })
    await store.createTask({ title: '任务 C' })

    const initialIds = store.activeTasks.map(t => t.id)
    expect(initialIds).toHaveLength(3)

    // Move index 2 to index 0 -> initial rebalance assigns 1024, 2048, 3072
    const reordered = await store.reorderTasks(initialIds, 2, 0)
    expect(reordered).toBe(true)
    expect(store.sortMode).toBe('manual')
    expect(store.activeTasks.map(t => t.id)).toEqual([initialIds[2], initialIds[0], initialIds[1]])
    expect(store.activeTasks.map(t => t.value.sortOrder)).toEqual([1024, 2048, 3072])

    // Subsequent move into the middle only mutates the moved task (midpoint 2560)
    const beforeVersions = store.activeTasks.map(t => t.version)
    const movedId = store.activeTasks[0].id
    await store.reorderTasks(store.activeTasks.map(t => t.id), 0, 1)
    expect(store.activeTasks.map(t => t.id)).toEqual([initialIds[0], movedId, initialIds[1]])
    expect(store.activeTasks.map(t => t.value.sortOrder)).toEqual([2048, 2560, 3072])
    expect(store.activeTasks[0].version).toBe(beforeVersions[1])
    expect(store.activeTasks[2].version).toBe(beforeVersions[2])
    expect(store.activeTasks[1].version).toBeGreaterThan(beforeVersions[0])
  })

  it('tracks guestMigratableListCount and guestMigratableTaskCount accurately and resets after migration', async () => {
    const storage = createMemoryStorage()
    const apiClient = createTodoApiClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      tokenManager: {
        getAccessToken: async () => 'unused',
      },
      fetchImpl: async () => Response.json({ records: [], cursor: '0', hasMore: false }),
    })
    const syncEngine = createSyncEngine({ storage, apiClient })
    let authStatus: 'guest' | 'authenticated' = 'guest'
    let authUid: string | null = null

    const store = useTodoStore()
    store.configureDeps({
      storage,
      groupStorage: createMemoryGroupStorage(),
      syncEngine,
      getAuthSnapshot: () => ({ status: authStatus, uid: authUid }),
      isOnline: () => false,
    })

    await store.switchPartition(null)
    await store.createList('离线清单')
    const guestList = store.lists[0]!
    await store.createTask({ title: '离线任务 1', listId: guestList.id })
    await store.createTask({ title: '离线任务 2' })
    expect(store.guestMigratableCount).toBe(0)
    expect(store.guestMigratableListCount).toBe(0)
    expect(store.guestMigratableTaskCount).toBe(0)

    authStatus = 'authenticated'
    authUid = 'uid-web-migrate-1'
    await store.switchPartition('uid-web-migrate-1')
    expect(store.guestMigratableListCount).toBe(1)
    expect(store.guestMigratableTaskCount).toBe(2)
    expect(store.guestMigratableCount).toBe(3)

    const outcome = await store.migrateGuestDataToActiveAccount()
    expect(outcome).toEqual({ listsMigrated: 1, tasksMigrated: 2 })
    expect(store.guestMigratableListCount).toBe(0)
    expect(store.guestMigratableTaskCount).toBe(0)
    expect(store.guestMigratableCount).toBe(0)
    expect(store.lists).toHaveLength(1)
    expect(store.tasks).toHaveLength(2)
  })

  it('filters personal tasks by tag, resets filter on navigation, and preserves legacy tags on backup/quick-add', async () => {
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
      groupStorage: createMemoryGroupStorage(),
      syncEngine,
      getAuthSnapshot: () => ({ status: 'guest', uid: null }),
      isOnline: () => false,
    })

    await store.switchPartition(null)
    const legacyLongTag = '微软历史导入超长分类标签名称保持原样超过三十二个字符不会被截断'
    await store.createTask({
      title: '长标签任务',
      tags: [legacyLongTag, '工作'],
    })
    await store.createTask({ title: '无标签任务' })

    store.activeNav = { type: 'smart', key: 'all' }
    await nextTick()
    expect(store.currentViewTags.map(c => c.label)).toEqual(['工作', legacyLongTag])

    // Search with "#" alone does not match tagged tasks; "#工" matches
    store.searchQuery = '#'
    expect(store.activeTasks).toHaveLength(0)
    store.searchQuery = '#工'
    expect(store.activeTasks.map(t => t.value.title)).toEqual(['长标签任务'])
    store.searchQuery = ''

    // Active tag filter keeps exact legacy tag on quick-add
    store.selectedTag = legacyLongTag
    expect(store.activeTasks.map(t => t.value.title)).toEqual(['长标签任务'])
    await store.createTask({
      title: '在筛选下新建',
      tags: [store.selectedTag],
    })
    expect(store.activeTasks.map(t => t.value.title)).toContain('在筛选下新建')

    // Selecting legacy '#Work' vs 'Work' preserves exact distinction matching counts
    await store.createTask({
      title: '带井号任务',
      tags: ['#Work'],
    })
    await store.createTask({
      title: '普通标签任务',
      tags: ['Work'],
    })
    store.activeNav = { type: 'smart', key: 'all' }
    await nextTick()
    store.selectedTag = '#Work'
    expect(store.activeTasks.map(t => t.value.title)).toEqual(['带井号任务'])
    store.selectedTag = 'Work'
    expect(store.activeTasks.map(t => t.value.title)).toEqual(['普通标签任务'])
    store.selectedTag = null

    // Changing navigation resets selectedTag automatically
    store.activeNav = { type: 'smart', key: 'inbox' }
    await nextTick()
    expect(store.selectedTag).toBeNull()

    // Backup import rejects unpaired surrogate tags
    await expect(store.importBackupJson(JSON.stringify({
      format: 'yunlefun/todo-backup',
      records: [
        {
          id: 'bad-surrogate-task',
          kind: 'task',
          version: 1,
          value: {
            title: '坏代理',
            status: 'notStarted',
            tags: ['\uD800'],
          },
          updatedAt: '2026-12-04T09:00:00Z',
          deletedAt: null,
        },
      ],
    }))).rejects.toThrow('格式无效')
  })

  it('supports uncategorized filter and per-view viewMode persistence without conflating string tags', async () => {
    const store = useTodoStore()
    await store.switchPartition(null)
    store.activeNav = { type: 'smart', key: 'inbox' }
    await nextTick()

    await store.createTask({ title: '无标签任务' })
    await store.createTask({
      title: '同名文本标签任务',
      tags: ['未分类'],
    })

    expect(store.uncategorizedCount).toBe(1)

    // Selecting explicit string tag '未分类' MUST NOT match genuinely untagged tasks
    store.tagFilter = { kind: 'tag', tag: '未分类' }
    expect(store.activeTasks.map(t => t.value.title)).toEqual(['同名文本标签任务'])

    // Selecting discriminated 'uncategorized' filter MUST only match untagged tasks
    store.tagFilter = { kind: 'uncategorized' }
    expect(store.activeTasks.map(t => t.value.title)).toEqual(['无标签任务'])

    // Per-view viewMode persists per nav key
    expect(store.currentViewMode).toBe('flat')
    store.setViewMode('byTag')
    expect(store.currentViewMode).toBe('byTag')
    store.activeNav = { type: 'smart', key: 'all' }
    await nextTick()
    expect(store.currentViewMode).toBe('flat')
    expect(store.tagFilter).toEqual({ kind: 'all' })
  })

  it('supports My Day display strategies, moveTaskToList, and batch overdue update with undo', async () => {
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
    const twoDaysAgo = addDaysToKey(today, -2)
    const tomorrow = addDaysToKey(today, 1)

    await store.createList('清单A')
    await store.createList('清单B')
    const listA = store.lists.find(l => l.title === '清单A')!
    const listB = store.lists.find(l => l.title === '清单B')!
    expect(listA).toBeTruthy()
    expect(listB).toBeTruthy()

    store.activeNav = { type: 'smart', key: 'inbox' }
    await store.createTask({ title: '手动任务', myDayDate: today })
    await store.createTask({ title: '今日到期', dueDate: today })
    await store.createTask({ title: '逾期一天', dueDate: yesterday, listId: listA.id })
    await store.createTask({ title: '逾期两天', dueDate: twoDaysAgo, listId: listA.id })
    await store.createTask({ title: '已完成逾期', dueDate: yesterday })
    await store.createTask({ title: '未来任务', dueDate: tomorrow })

    const doneTask = store.tasks.find(t => t.value.title === '已完成逾期')!
    await store.completeTask(doneTask.id)

    await storage.putRecords(GUEST_PARTITION, [
      {
        id: '99999999-9999-4999-8999-999999999991',
        kind: 'task',
        version: 1,
        value: {
          title: '历史已完成逾期',
          status: 'completed',
          dueDateTime: { dateTime: `${yesterday}T00:00:00.0000000`, timeZone: 'UTC' },
          completedDateTime: { dateTime: `${yesterday}T00:00:00.0000000`, timeZone: 'UTC' },
        },
        updatedAt: `${yesterday}T00:00:00.000Z`,
        deletedAt: null,
      },
    ])
    await store.refreshFromStorage()

    store.activeNav = { type: 'smart', key: 'today' }
    store.setMyDayDisplayStrategy('includeOverdue')
    expect(store.activeTasks.map(t => t.value.title).sort()).toEqual(['今日到期', '手动任务', '逾期一天', '逾期两天'].sort())
    expect(store.completedTasks.map(t => t.value.title)).toEqual(['已完成逾期'])
    expect(store.smartCounts.today).toBe(4)

    store.setMyDayDisplayStrategy('todayOnly')
    expect(store.activeTasks.map(t => t.value.title).sort()).toEqual(['今日到期', '手动任务'].sort())
    expect(store.smartCounts.today).toBe(2)
    expect(store.myDaySuggestions.upcoming.map(t => t.value.title)).toContain('逾期一天')

    store.setMyDayDisplayStrategy('manualOnly')
    expect(store.activeTasks.map(t => t.value.title)).toEqual(['手动任务'])
    expect(store.smartCounts.today).toBe(1)
    expect(store.myDaySuggestions.upcoming.map(t => t.value.title)).toContain('今日到期')

    // Move task to another list and no-op when already in target list
    const overdueOne = store.tasks.find(t => t.value.title === '逾期一天')!
    const overdueTwo = store.tasks.find(t => t.value.title === '逾期两天')!
    const sameMove = await store.moveTaskToList(overdueOne.id, listA!.id)
    expect(sameMove.changed).toBe(false)
    const realMove = await store.moveTaskToList(overdueOne.id, listB!.id)
    expect(realMove).toEqual({ changed: true, previousListId: listA!.id })
    expect(store.tasks.find(t => t.id === overdueOne.id)?.value.listId).toBe(listB!.id)
    await store.moveTaskToList(overdueOne.id, null)
    expect(store.tasks.find(t => t.id === overdueOne.id)?.value.listId).toBeUndefined()

    // Batch reschedule overdue skips completed & non-overdue tasks, and restores previous dates on undo
    const futureTask = store.tasks.find(t => t.value.title === '未来任务')!
    const updated = await store.batchUpdateOverdueDueDate(
      [
        overdueOne.id,
        overdueTwo.id,
        doneTask.id,
        futureTask.id,
      ],
      today,
    )
    expect(updated.map(u => u.id).sort()).toEqual([overdueOne.id, overdueTwo.id].sort())
    expect(store.tasks.find(t => t.id === overdueOne.id)?.value.dueDateTime?.dateTime).toContain(today)
    expect(store.tasks.find(t => t.id === overdueTwo.id)?.value.dueDateTime?.dateTime).toContain(today)
    expect(store.tasks.find(t => t.id === doneTask.id)?.value.dueDateTime?.dateTime).toContain(yesterday)
    expect(store.tasks.find(t => t.id === futureTask.id)?.value.dueDateTime?.dateTime).toContain(tomorrow)

    const restored = await store.restoreTaskDueDates(updated)
    expect(restored).toBe(2)
    expect(store.tasks.find(t => t.id === overdueOne.id)?.value.dueDateTime?.dateTime).toContain(yesterday)
    expect(store.tasks.find(t => t.id === overdueTwo.id)?.value.dueDateTime?.dateTime).toContain(twoDaysAgo)

    // Batch actions & deleteList with deleteTasks
    const movedCount = await store.batchMoveTasksToList([overdueOne.id, overdueTwo.id], listB!.id)
    expect(movedCount).toBe(2)
    expect(store.tasks.find(t => t.id === overdueOne.id)?.value.listId).toBe(listB!.id)
    expect(await store.batchMoveTasksToList([overdueOne.id], listB!.id)).toBe(0)

    expect(await store.batchSetTasksImportant([overdueOne.id, overdueTwo.id], true)).toBe(2)
    expect(store.tasks.find(t => t.id === overdueOne.id)?.value.importance).toBe('high')
    expect(await store.batchSetTasksImportant([overdueOne.id, overdueTwo.id], false)).toBe(2)

    expect(await store.batchSetTasksMyDay([overdueOne.id, overdueTwo.id], true)).toBe(2)
    expect(store.tasks.find(t => t.id === overdueOne.id)?.value.myDayDate).toBe(today)
    expect(await store.batchSetTasksMyDay([overdueOne.id, overdueTwo.id], false)).toBe(2)

    expect(await store.batchSetTasksCompleted([overdueOne.id, overdueTwo.id], true)).toBe(2)
    expect(store.tasks.find(t => t.id === overdueOne.id)?.value.status).toBe('completed')
    expect(await store.batchSetTasksCompleted([overdueOne.id], false)).toBe(1)
    expect(store.tasks.find(t => t.id === overdueOne.id)?.value.status).toBe('notStarted')

    // Deleting list with deleteTasks removes member tasks before deleting the list
    const memberCountBefore = store.tasks.filter(t => t.value.listId === listB!.id).length
    expect(memberCountBefore).toBeGreaterThanOrEqual(2)
    await store.deleteList(listB!.id, { deleteTasks: true })
    expect(store.lists.some(l => l.id === listB!.id)).toBe(false)
    expect(store.tasks.some(t => t.value.listId === listB!.id)).toBe(false)

    // Batch delete remaining task
    const futureId = futureTask.id
    expect(await store.batchDeleteTasks([futureId])).toBe(1)
    expect(store.tasks.some(t => t.id === futureId)).toBe(false)

    // Restore default strategy for subsequent tests
    store.setMyDayDisplayStrategy('includeOverdue')
  })

  it('rejects dangling batch move and stale deleteList purge against shared storage', async () => {
    setActivePinia(createPinia())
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
    await store.refreshFromStorage()
    await store.createList('清单A')
    await store.createList('清单B')
    const listA = store.lists.find(l => l.title === '清单A')!
    const listB = store.lists.find(l => l.title === '清单B')!
    await store.createTask({ title: '任务1', listId: listA.id })
    await store.createTask({ title: '任务2', listId: listA.id })
    const task1 = store.tasks.find(t => t.value.title === '任务1')!
    const task2 = store.tasks.find(t => t.value.title === '任务2')!

    // Simulate another tab moving task1 from A -> B in storage before stale store runs deleteList(A, { deleteTasks: true })
    const persistedT1 = (await storage.getRecord?.('guest', task1.id))!
    await storage.putRecords('guest', [
      {
        ...persistedT1,
        version: persistedT1.version + 1,
        value: { ...(persistedT1.value as import('@/features/sync').TodoTaskValue), listId: listB.id },
      },
    ])
    await store.deleteList(listA.id, { deleteTasks: true })
    const afterPurgeT1 = await storage.getRecord?.('guest', task1.id)
    expect(afterPurgeT1?.deletedAt).toBeNull()
    expect((afterPurgeT1?.value as Record<string, unknown>)?.listId).toBe(listB.id)
    expect((await storage.getRecord?.('guest', task2.id))?.deletedAt).not.toBeNull()

    // Simulate another tab deleting destination listB before batchMoveTasksToList
    const persistedB = (await storage.getRecord?.('guest', listB.id))!
    await storage.putRecords('guest', [
      {
        ...persistedB,
        version: persistedB.version + 1,
        value: null,
        deletedAt: new Date().toISOString(),
      },
    ])
    await store.refreshFromStorage()
    await store.createTask({ title: '待移任务' })
    const newTask = store.tasks.find(t => t.value.title === '待移任务')!
    expect(await store.batchMoveTasksToList([newTask.id], listB.id)).toBe(0)
  })

  it('reorders checklist items by selector while preserving checked state and metadata', async () => {
    const store = useTodoStore()
    const storage = createMemoryStorage()
    const apiClient = createTodoApiClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      tokenManager: {
        getAccessToken: async () => 'unused',
      },
      fetchImpl: async () => Response.json({ records: [], cursor: '0', hasMore: false }),
    })
    const syncEngine = createSyncEngine({ storage, apiClient })
    store.configureDeps({
      storage,
      syncEngine,
      getAuthSnapshot: () => ({ status: 'guest', uid: null }),
    })
    await storage.putRecords('guest', [
      {
        id: 'task-reorder-steps',
        kind: 'task',
        version: 1,
        value: {
          title: '步骤重排任务',
          status: 'notStarted',
          checklistItems: [
            {
              id: 's1',
              displayName: '第一步',
              isChecked: true,
              createdDateTime: '2026-01-01T00:00:00Z',
            } as any,
            {
              id: 's2',
              displayName: '第二步',
              isChecked: false,
              createdDateTime: '2026-01-02T00:00:00Z',
            } as any,
            {
              id: 's3',
              displayName: '第三步',
              isChecked: false,
              createdDateTime: '2026-01-03T00:00:00Z',
            } as any,
          ],
        },
        updatedAt: new Date().toISOString(),
        deletedAt: null,
      },
    ])
    await store.switchPartition(null)

    // Move last item to front
    expect(await store.reorderChecklistItems('task-reorder-steps', { id: 's3', displayName: '第三步' }, 0)).toBe(true)
    let task = store.tasks.find(t => t.id === 'task-reorder-steps')!
    expect(task.value.checklistItems?.map(s => s.displayName)).toEqual(['第三步', '第一步', '第二步'])
    expect(task.value.checklistItems?.[1]?.isChecked).toBe(true)
    expect((task.value.checklistItems?.[1] as any)?.createdDateTime).toBe('2026-01-01T00:00:00Z')

    // Move first item to end (clamped past end)
    expect(await store.reorderChecklistItems('task-reorder-steps', { id: 's3', displayName: '第三步' }, 99)).toBe(true)
    task = store.tasks.find(t => t.id === 'task-reorder-steps')!
    expect(task.value.checklistItems?.map(s => s.displayName)).toEqual(['第一步', '第二步', '第三步'])

    // No-op move returns false
    expect(await store.reorderChecklistItems('task-reorder-steps', { id: 's1', displayName: '第一步' }, 0)).toBe(false)
    // Out-of-range/unknown selector returns false
    expect(await store.reorderChecklistItems('task-reorder-steps', { id: 'missing', displayName: '不存在' }, 1)).toBe(false)

    // Also works for legacy checklist items without IDs
    await storage.putRecords('guest', [
      {
        id: 'task-reorder-no-id',
        kind: 'task',
        version: 1,
        value: {
          title: '无ID步骤',
          status: 'notStarted',
          checklistItems: [
            { displayName: '甲', isChecked: false },
            { displayName: '甲', isChecked: true },
            { displayName: '乙', isChecked: false },
          ],
        },
        updatedAt: new Date().toISOString(),
        deletedAt: null,
      },
    ])
    await store.refreshFromStorage()
    expect(await store.reorderChecklistItems('task-reorder-no-id', { displayName: '甲', occurrence: 1 }, 0)).toBe(true)
    const noIdTask = store.tasks.find(t => t.id === 'task-reorder-no-id')!
    expect(noIdTask.value.checklistItems?.map(s => s.isChecked)).toEqual([true, false, false])
  })

  it('guards recurring batch completion, persisted-storage deleteList/batchMove races, deferred publishing, and expectedUid', async () => {
    const storage = createMemoryStorage()
    const apiClient = createTodoApiClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      tokenManager: {
        getAccessToken: async () => 'unused',
      },
      fetchImpl: async () => Response.json({ records: [], cursor: '0', hasMore: false }),
    })
    const syncEngine = createSyncEngine({ storage, apiClient })
    const pinia = createPinia()
    setActivePinia(pinia)
    const store = useTodoStore()
    store.configureDeps({
      storage,
      syncEngine,
      getAuthSnapshot: () => ({ status: 'guest', uid: null }),
    })
    await store.switchPartition(null)

    const today = store.todayKey

    // 1. batchSetTasksCompleted keeps recurring completion atomic when child write fails.
    await store.createTask({
      title: '循环批量任务',
      dueDate: today,
      recurrence: {
        pattern: { type: 'daily', interval: 1 },
        range: { type: 'noEnd', startDate: today },
      },
    })
    const recurringTask = store.tasks.find(t => t.value.title === '循环批量任务')!
    const realBatch = syncEngine.enqueueMutationBatch
    let failOnce = true
    syncEngine.enqueueMutationBatch = async (uid, inputs, opts) => {
      if (failOnce && inputs.length === 2 && inputs[0]?.id === recurringTask.id) {
        failOnce = false
        throw new Error('simulated child write failure')
      }
      return realBatch(uid, inputs, opts)
    }
    await expect(store.batchSetTasksCompleted([recurringTask.id], true)).rejects.toThrow('simulated child write failure')
    syncEngine.enqueueMutationBatch = realBatch
    expect(store.tasks.find(t => t.id === recurringTask.id)?.value.status).toBe('notStarted')
    expect(store.tasks.filter(t => t.value.title === '循环批量任务')).toHaveLength(1)

    const completedCount = await store.batchSetTasksCompleted([recurringTask.id], true)
    expect(completedCount).toBe(1)
    expect(store.tasks.find(t => t.id === recurringTask.id)?.value.status).toBe('completed')
    expect(store.tasks.filter(t => t.value.title === '循环批量任务')).toHaveLength(2)

    // 2a. deleteList trusts persisted storage when another tab moved the last task out.
    await store.createList('已空清单')
    const emptyViaTab = store.lists.find(l => l.title === '已空清单')!
    await store.createTask({ title: '被移出的待办', listId: emptyViaTab.id })
    const movedOutTask = store.tasks.find(t => t.value.title === '被移出的待办')!
    const persistedMovedOut = (await storage.getRecord!('guest', movedOutTask.id))!
    await storage.putRecords('guest', [
      {
        ...persistedMovedOut,
        version: persistedMovedOut.version + 1,
        value: { ...(persistedMovedOut.value as unknown as Record<string, unknown>), listId: null } as unknown as TodoRecord['value'],
      },
    ])
    // Cache is intentionally stale (still thinks movedOutTask is inside emptyViaTab).
    await store.deleteList(emptyViaTab.id)
    expect(store.lists.find(l => l.id === emptyViaTab.id)).toBeUndefined()
    expect(await storage.getRecord!('guest', movedOutTask.id)).toMatchObject({ deletedAt: null })

    // 2b. deleteList without flags refuses when another tab moved a task into storage.
    await store.createList('被迁入清单')
    const filledViaTab = store.lists.find(l => l.title === '被迁入清单')!
    await store.createTask({ title: '外部迁入任务' })
    const movedInTask = store.tasks.find(t => t.value.title === '外部迁入任务')!
    const persistedMovedIn = (await storage.getRecord!('guest', movedInTask.id))!
    await storage.putRecords('guest', [
      {
        ...persistedMovedIn,
        version: persistedMovedIn.version + 1,
        value: { ...(persistedMovedIn.value as unknown as Record<string, unknown>), listId: filledViaTab.id } as unknown as TodoRecord['value'],
      },
    ])
    await store.deleteList(filledViaTab.id)
    expect(store.lists.find(l => l.id === filledViaTab.id)).toBeTruthy()
    expect(await storage.getRecord!('guest', filledViaTab.id)).toMatchObject({ deletedAt: null })

    // 2c. deleteList with deleteTasks skips a task concurrently moved out of the list in storage.
    await store.createList('并发删清单')
    const purgeRaceList = store.lists.find(l => l.title === '并发删清单')!
    await store.createTask({ title: '并发逃逸任务', listId: purgeRaceList.id })
    const escapeTask = store.tasks.find(t => t.value.title === '并发逃逸任务')!
    let movedBeforePurge = false
    syncEngine.enqueueMutationBatch = async (uid, inputs, opts) => {
      if (!movedBeforePurge && inputs.some(i => i.id === purgeRaceList.id)) {
        movedBeforePurge = true
        const rec = (await storage.getRecord!(uid, escapeTask.id))!
        await storage.putRecords(uid, [
          {
            ...rec,
            version: rec.version + 1,
            value: { ...(rec.value as unknown as Record<string, unknown>), listId: null } as unknown as TodoRecord['value'],
          },
        ])
      }
      return realBatch(uid, inputs, opts)
    }
    await store.deleteList(purgeRaceList.id, { deleteTasks: true })
    syncEngine.enqueueMutationBatch = realBatch
    expect(store.lists.find(l => l.id === purgeRaceList.id)).toBeUndefined()
    expect((await storage.getRecord!('guest', escapeTask.id))?.deletedAt).toBeNull()

    // 3. batchMoveTasksToList refuses moving into a list deleted concurrently right before write.
    await store.createList('即将被删目标')
    const dyingTarget = store.lists.find(l => l.title === '即将被删目标')!
    store.activeNav = { type: 'smart', key: 'inbox' }
    await store.createTask({ title: '待移动任务' })
    const movingTask = store.tasks.find(t => t.value.title === '待移动任务')!
    let deletedTargetBeforeMove = false
    syncEngine.enqueueMutationBatch = async (uid, inputs, opts) => {
      if (!deletedTargetBeforeMove && inputs[0]?.id === movingTask.id && inputs[0]?.requireActiveListId === dyingTarget.id) {
        deletedTargetBeforeMove = true
        const rec = (await storage.getRecord!(uid, dyingTarget.id))!
        await storage.putRecords(uid, [
          {
            ...rec,
            version: rec.version + 1,
            value: null,
            deletedAt: new Date().toISOString(),
          },
        ])
      }
      return realBatch(uid, inputs, opts)
    }
    expect(await store.batchMoveTasksToList([movingTask.id], dyingTarget.id)).toBe(0)
    syncEngine.enqueueMutationBatch = realBatch
    expect((await storage.getRecord!('guest', movingTask.id))?.value).toMatchObject({ title: '待移动任务' })
    expect(((await storage.getRecord!('guest', movingTask.id))?.value as { listId?: string | null })?.listId ?? null).toBeNull()

    // 4. publishDeferredBatch does not overwrite newer concurrent edits/deletes on earlier batch item.
    await store.createTask({ title: '任务A' })
    await store.createTask({ title: '任务B' })
    const taskA = store.tasks.find(t => t.value.title === '任务A')!
    const taskB = store.tasks.find(t => t.value.title === '任务B')!
    const realEnqueue = syncEngine.enqueueMutation
    let editedADuringB = false
    syncEngine.enqueueMutation = (async (uid: string, input: Parameters<typeof realEnqueue>[1], opts?: Parameters<typeof realEnqueue>[2]) => {
      if (!editedADuringB && input.id === taskB.id) {
        editedADuringB = true
        await store.updateTask(taskA.id, { title: '任务A新标题' })
      }
      return realEnqueue(uid, input, opts)
    }) as typeof syncEngine.enqueueMutation
    await store.batchSetTasksImportant([taskA.id, taskB.id], true)
    syncEngine.enqueueMutation = realEnqueue
    expect(store.tasks.find(t => t.id === taskA.id)?.value.title).toBe('任务A新标题')
    expect(store.tasks.find(t => t.id === taskA.id)?.value.importance).toBe('high')
    expect(store.tasks.find(t => t.id === taskB.id)?.value.importance).toBe('high')

    // 5. deleteList with mismatched expectedUid aborts cleanly.
    await store.createList('受保护清单')
    const protectedList = store.lists.find(l => l.title === '受保护清单')!
    await store.deleteList(protectedList.id, { deleteTasks: true, expectedUid: 'other-account' })
    expect(store.lists.find(l => l.id === protectedList.id)).toBeTruthy()
  })

  it('shifts additionalReminders on recurring completion and validates additionalReminders in backups', async () => {
    const storage = createMemoryStorage()
    const apiClient = createTodoApiClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      tokenManager: {
        getAccessToken: async () => 'unused',
      },
      fetchImpl: async () => Response.json({ records: [], cursor: '0', hasMore: false }),
    })
    const syncEngine = createSyncEngine({ storage, apiClient })
    const pinia = createPinia()
    setActivePinia(pinia)
    const store = useTodoStore()
    store.configureDeps({
      storage,
      syncEngine,
      getAuthSnapshot: () => ({ status: 'guest', uid: null }),
    })
    await store.switchPartition(null)

    await store.createTask({
      title: '吃药多提醒',
      dueDate: '2027-01-14',
      recurrence: {
        pattern: { type: 'absoluteMonthly', interval: 1, dayOfMonth: 14 },
        range: { type: 'noEnd', startDate: '2027-01-14' },
      },
    })
    const task = store.tasks.find(t => t.value.title === '吃药多提醒')!
    await store.updateTask(task.id, {
      reminders: [
        { id: 'primary', dateTime: '2027-01-14T12:30:00+08:00', timeZone: 'Asia/Shanghai' },
        { id: 'rem-eve', dateTime: '2027-01-14T18:30:00+08:00', timeZone: 'Asia/Shanghai' },
      ],
    })
    const result = await store.completeTask(task.id)
    expect(result?.spawnedChildId).toBeTruthy()
    const child = store.tasks.find(t => t.id === result!.spawnedChildId)!
    expect(child.value.dueDateTime?.dateTime).toContain('2027-02-14')
    expect(child.value.isReminderOn).toBe(true)
    expect(child.value.reminderDateTime?.dateTime).toContain('2027-02-14T12:30')
    expect(child.value.additionalReminders).toHaveLength(1)
    expect(child.value.additionalReminders![0].id).toBe('rem-eve')
    expect(child.value.additionalReminders![0].dateTime).toContain('2027-02-14T18:30')

    // Valid backup with 4 additionalReminders succeeds
    const validRes = await store.importBackupJson(JSON.stringify({
      format: 'yunlefun/todo-backup',
      records: [
        {
          id: 'backup-multi-ok',
          kind: 'task',
          version: 1,
          value: {
            title: '合法多提醒',
            status: 'notStarted',
            isReminderOn: true,
            reminderDateTime: { dateTime: '2027-01-14T08:00:00Z', timeZone: 'UTC' },
            additionalReminders: [
              { id: 'r1', dateTime: '2027-01-14T09:00:00Z', timeZone: 'UTC' },
              { id: 'r2', dateTime: '2027-01-14T10:00:00Z', timeZone: 'UTC' },
              { id: 'r3', dateTime: '2027-01-14T11:00:00Z', timeZone: 'UTC' },
              { id: 'r4', dateTime: '2027-01-14T12:00:00Z', timeZone: 'UTC' },
            ],
          },
          updatedAt: '2027-01-14T00:00:00Z',
          deletedAt: null,
        },
      ],
    }))
    expect(validRes.importedTasks).toBe(1)

    // > 4 additionalReminders rejected
    await expect(store.importBackupJson(JSON.stringify({
      format: 'yunlefun/todo-backup',
      records: [
        {
          id: 'backup-multi-too-many',
          kind: 'task',
          version: 1,
          value: {
            title: '超限多提醒',
            status: 'notStarted',
            additionalReminders: [
              { id: 'r1', dateTime: '2027-01-14T09:00:00Z' },
              { id: 'r2', dateTime: '2027-01-14T10:00:00Z' },
              { id: 'r3', dateTime: '2027-01-14T11:00:00Z' },
              { id: 'r4', dateTime: '2027-01-14T12:00:00Z' },
              { id: 'r5', dateTime: '2027-01-14T13:00:00Z' },
            ],
          },
          updatedAt: '2027-01-14T00:00:00Z',
          deletedAt: null,
        },
      ],
    }))).rejects.toThrow('格式无效')

    // Duplicate IDs rejected
    await expect(store.importBackupJson(JSON.stringify({
      format: 'yunlefun/todo-backup',
      records: [
        {
          id: 'backup-multi-dup-id',
          kind: 'task',
          version: 1,
          value: {
            title: '重复ID',
            status: 'notStarted',
            additionalReminders: [
              { id: 'dup', dateTime: '2027-01-14T09:00:00Z' },
              { id: 'dup', dateTime: '2027-01-14T10:00:00Z' },
            ],
          },
          updatedAt: '2027-01-14T00:00:00Z',
          deletedAt: null,
        },
      ],
    }))).rejects.toThrow('格式无效')

    // Reserved "primary" ID rejected
    await expect(store.importBackupJson(JSON.stringify({
      format: 'yunlefun/todo-backup',
      records: [
        {
          id: 'backup-multi-primary-id',
          kind: 'task',
          version: 1,
          value: {
            title: '保留ID',
            status: 'notStarted',
            additionalReminders: [
              { id: 'primary', dateTime: '2027-01-14T09:00:00Z' },
            ],
          },
          updatedAt: '2027-01-14T00:00:00Z',
          deletedAt: null,
        },
      ],
    }))).rejects.toThrow('格式无效')
  })
})
