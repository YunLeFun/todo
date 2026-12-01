import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick } from 'vue'
import { createMemoryStorage, createSyncEngine, createTodoApiClient } from '@/features/sync'
import { createMemoryGroupStorage } from '../group-storage'
import ListDialog from '../ListDialog.vue'
import { useTodoStore } from '../store'
import TaskDetailDrawer from '../TaskDetailDrawer.vue'

function openRekaSelect(trigger: HTMLElement) {
  trigger.focus()
  trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
}

function pickRekaOption(option: HTMLElement) {
  option.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }))
  option.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, button: 0 }))
  option.click()
}

describe('list group UI components', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('supports selecting and clearing group on ListDialog including moving out of the last group', async () => {
    const submitted: Array<{ title: string, groupId: string | null }> = []
    const container = document.createElement('div')
    document.body.appendChild(container)

    const app = createApp(ListDialog, {
      'open': true,
      'mode': 'edit',
      'initialTitle': 'element-plus',
      'initialGroupId': 'group-1',
      'groups': [
        { id: 'group-1', name: '开源社区' },
      ],
      'onUpdate:open': () => {},
      'onSubmit': (payload: { title: string, groupId: string | null }) => {
        submitted.push(payload)
      },
    })
    app.mount(container)
    await nextTick()

    try {
      const trigger = document.body.querySelector<HTMLButtonElement>('[aria-label="所属分组"]')
      expect(trigger).not.toBeNull()
      expect(trigger?.textContent).toContain('开源社区')

      openRekaSelect(trigger!)
      await nextTick()
      await nextTick()
      const options = [
        ...document.body.querySelectorAll<HTMLElement>('[role="option"]'),
      ]
      const ungroupedOption = options.find(el => el.textContent?.includes('不分组'))
      expect(ungroupedOption).toBeDefined()
      pickRekaOption(ungroupedOption!)
      await nextTick()

      const form = document.body.querySelector('form')!
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      await nextTick()

      expect(submitted).toEqual([
        { title: 'element-plus', groupId: null },
      ])
    }
    finally {
      app.unmount()
      container.remove()
    }
  })

  it('renders Inbox, grouped lists, and ungrouped lists in TaskDetailDrawer list selector', async () => {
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

    const pinia = createPinia()
    setActivePinia(pinia)
    const store = useTodoStore()
    store.configureDeps({
      storage,
      groupStorage,
      syncEngine,
      getAuthSnapshot: () => ({ status: 'guest', uid: null }),
    })
    await store.switchPartition(null)

    const group = store.createGroup('开源社区')!
    await store.createList('element-plus', group.id)
    await store.createList('杂项')
    await store.createTask({ title: '检查分组下拉' })
    store.selectedTaskId = store.tasks[0].id

    const container = document.createElement('div')
    document.body.appendChild(container)
    const app = createApp(TaskDetailDrawer)
    app.use(pinia)
    app.mount(container)
    await nextTick()

    try {
      const listSelectLabel = [
        ...container.querySelectorAll('label'),
      ].find(el => el.textContent?.includes('所属清单'))
      const trigger = listSelectLabel?.querySelector<HTMLButtonElement>('button[role="combobox"]')
      expect(trigger).toBeTruthy()
      openRekaSelect(trigger!)
      await nextTick()
      await nextTick()

      const listbox = document.body.querySelector('[role="listbox"]')
      expect(listbox?.textContent).toContain('收件箱')
      expect(listbox?.textContent).toContain('开源社区')
      expect(listbox?.textContent).toContain('element-plus')
      expect(listbox?.textContent).toContain('杂项')
      vi.restoreAllMocks()
    }
    finally {
      app.unmount()
      container.remove()
    }
  })
})
