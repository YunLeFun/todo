import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it } from 'vitest'
import { createMemoryStorage, createSyncEngine, createTodoApiClient } from '@/features/sync'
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

    await store.addChecklistItem(taskId, '检查 CSP 策略')
    await store.toggleChecklistItem(taskId, 0)
    expect(store.tasks[0].value.checklistItems?.[0].isChecked).toBe(true)

    // Non-empty lists cannot be deleted before moving or deleting their tasks.
    await store.deleteList(listId)
    expect(store.lists).toHaveLength(1)
    expect(store.notices).toHaveLength(1)

    await store.toggleTaskComplete(taskId)
    expect(store.smartCounts.completed).toBe(1)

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
})
