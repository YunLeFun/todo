import { createPinia, setActivePinia } from 'pinia'
import { describe, expect, it } from 'vitest'
import { createApp, nextTick } from 'vue'
import { createMemoryStorage, createSyncEngine, createTodoApiClient } from '@/features/sync'
import AddExistingTasksDialog from '../AddExistingTasksDialog.vue'
import DeleteListDialog from '../DeleteListDialog.vue'
import { useTodoStore } from '../store'

async function setupStore() {
  const pinia = createPinia()
  setActivePinia(pinia)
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
  await store.refreshFromStorage()
  return { pinia, store }
}

describe('DeleteListDialog', () => {
  it('defaults to moving tasks to inbox and emits delete when chosen', async () => {
    const confirmed: string[] = []
    const container = document.body.appendChild(document.createElement('div'))
    const app = createApp(DeleteListDialog, {
      open: true,
      listTitle: '工作',
      taskCount: 3,
      onConfirm: (mode: 'move' | 'delete') => confirmed.push(mode),
    })
    try {
      app.mount(container)
      await nextTick()

      expect(document.body.textContent).toContain('3 条待办')
      const confirmBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="delete-list-confirm"]')!
      confirmBtn.click()
      await nextTick()
      expect(confirmed[0]).toBe('move')

      const deleteRadio = document.body.querySelector<HTMLInputElement>('[data-testid="delete-list-option-delete"] input')!
      deleteRadio.checked = true
      deleteRadio.dispatchEvent(new Event('change'))
      await nextTick()

      confirmBtn.click()
      await nextTick()
      expect(confirmed[1]).toBe('delete')
    }
    finally {
      app.unmount()
      container.remove()
    }
  })
})

describe('AddExistingTasksDialog', () => {
  it('filters candidates outside target list and moves selected tasks', async () => {
    const { pinia, store } = await setupStore()
    await store.createList('目标清单')
    const targetList = store.lists.find(l => l.title === '目标清单')!
    await store.createList('其他清单')
    const otherList = store.lists.find(l => l.title === '其他清单')!

    await store.createTask({ title: '已在目标内', listId: targetList.id })
    await store.createTask({ title: '来自其他清单', listId: otherList.id })
    const otherTask = store.tasks.find(t => t.value.title === '来自其他清单')!
    store.activeNav = { type: 'smart', key: 'inbox' }
    await store.createTask({ title: '收集箱任务' })
    const inboxTask = store.tasks.find(t => t.value.title === '收集箱任务')!
    await store.createTask({ title: '已完成任务' })
    const doneTask = store.tasks.find(t => t.value.title === '已完成任务')!
    await store.toggleTaskComplete(doneTask.id)
    await store.updateTask(otherTask.id, {
      tags: ['工作'],
    })

    const container = document.body.appendChild(document.createElement('div'))
    const app = createApp(AddExistingTasksDialog, {
      open: true,
      targetListId: targetList.id,
      targetListTitle: targetList.title,
    })
    app.use(pinia)
    try {
      app.mount(container)
      await nextTick()

      expect(document.body.textContent).not.toContain('已在目标内')
      expect(document.body.textContent).toContain('收集箱任务')
      expect(document.body.textContent).toContain('来自其他清单')
      expect(document.body.textContent).not.toContain('已完成任务')

      const includeDone = document.body.querySelector<HTMLInputElement>('[data-testid="add-existing-include-completed"]')!
      includeDone.checked = true
      includeDone.dispatchEvent(new Event('change'))
      await nextTick()
      expect(document.body.textContent).toContain('已完成任务')

      const searchInput = document.body.querySelector<HTMLInputElement>('[data-testid="add-existing-search-input"]')!
      searchInput.value = '#工作'
      searchInput.dispatchEvent(new Event('input'))
      await nextTick()
      expect(document.body.textContent).not.toContain('收集箱任务')
      expect(document.body.textContent).toContain('来自其他清单')

      document.body.querySelector<HTMLButtonElement>('[data-testid="add-existing-select-all"]')!.click()
      await nextTick()
      document.body.querySelector<HTMLButtonElement>('[data-testid="add-existing-confirm"]')!.click()
      await nextTick()
      await new Promise(resolve => setTimeout(resolve, 20))

      expect(store.tasks.find(t => t.id === otherTask.id)?.value.listId).toBe(targetList.id)
      expect(store.tasks.find(t => t.id === inboxTask.id)?.value.listId).toBeUndefined()
    }
    finally {
      app.unmount()
      container.remove()
    }
  })
})
