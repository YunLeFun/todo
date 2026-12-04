import type { TodoTaskItem } from '../store'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, nextTick, ref } from 'vue'
import { createMemoryStorage, createSyncEngine, createTodoApiClient } from '@/features/sync'
import { createMemoryGroupStorage } from '../group-storage'
import ListDialog from '../ListDialog.vue'
import QuickAddBar from '../QuickAddBar.vue'
import { useTodoStore } from '../store'
import TaskDetailDrawer from '../TaskDetailDrawer.vue'
import TaskListPane from '../TaskListPane.vue'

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
      expect(listbox?.textContent).toContain('收集箱')
      expect(listbox?.textContent).toContain('开源社区')
      expect(listbox?.textContent).toContain('element-plus')
      expect(listbox?.textContent).toContain('杂项')
      expect(container.textContent).toContain('添加到我的一天')
      expect(container.textContent).toContain('提醒我')
      expect(container.textContent).toContain('重复')
      const recurrenceTrigger = container.querySelector<HTMLButtonElement>('[aria-label="重复规则"]')
      expect(recurrenceTrigger?.textContent).toContain('不重复')
      vi.restoreAllMocks()
    }
    finally {
      app.unmount()
      container.remove()
    }
  })

  it('aligns QuickAddBar Today defaults/hint with iOS and updates reminder overdue styling across same-minute seconds', async () => {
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
    store.activeNav = { type: 'smart', key: 'today' }

    const container = document.createElement('div')
    document.body.appendChild(container)
    const app = createApp(QuickAddBar)
    app.use(pinia)
    app.mount(container)
    await nextTick()

    try {
      const input = container.querySelector<HTMLInputElement>('input[type="text"]')!
      input.focus()
      input.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
      input.value = '今天创建的任务'
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await nextTick()

      expect(container.textContent).toContain('存入 我的一天 · 收集箱')
      const myDayBtn = [
        ...container.querySelectorAll('button'),
      ].find(el => el.textContent?.includes('我的一天'))!
      expect(myDayBtn.getAttribute('aria-pressed')).toBe('true')

      // Turning My Day off updates the destination hint immediately.
      myDayBtn.click()
      await nextTick()
      expect(container.textContent).toContain('存入 收集箱')

      // Turn My Day back on and submit -> sets both myDayDate and dueDateTime to today.
      myDayBtn.click()
      await nextTick()
      container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      await nextTick()
      await new Promise(resolve => setTimeout(resolve, 20))

      const created = store.tasks.find(t => t.value.title === '今天创建的任务')!
      expect(created.value.myDayDate).toBe(store.todayKey)
      expect(created.value.dueDateTime?.dateTime).toContain(store.todayKey)
    }
    finally {
      app.unmount()
      container.remove()
    }

    // Same-minute reminder overdue transition (nonzero seconds :15) updates TaskItem warning styling in TaskListPane.
    const today = store.todayKey
    const [y, m, d] = today.split('-').map(Number)
    const reminderDate = new Date(y, m - 1, d, 12, 0, 15)
    await store.createTask({
      title: '精确到秒的提醒',
      myDayDate: today,
      isReminderOn: true,
      reminderDateTime: {
        dateTime: `${today}T12:00:15`,
        timeZone: new Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
      },
    })
    store.nowMs = new Date(y, m - 1, d, 12, 0, 10).getTime()

    const paneContainer = document.createElement('div')
    document.body.appendChild(paneContainer)
    const paneApp = createApp(TaskListPane)
    paneApp.use(pinia)
    paneApp.mount(paneContainer)
    await nextTick()

    try {
      const findReminderBadge = () => [
        ...paneContainer.querySelectorAll('span'),
      ].find(el => el.textContent?.includes('12:00'))
      expect(findReminderBadge()?.className).toContain('bg-bg-soft')

      // Advance clock 10 seconds inside the exact same minute (12:00:10 -> 12:00:20 > 12:00:15).
      store.nowMs = reminderDate.getTime() + 5000
      await nextTick()
      expect(findReminderBadge()?.className).toContain('bg-warning-soft')
    }
    finally {
      paneApp.unmount()
      paneContainer.remove()
    }
  })

  it('keeps TaskDetailDrawer rendered via task prop snapshot while selectedTaskId is cleared during leave transition', async () => {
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
    await store.createTask({ title: '保留关闭过渡快照' })

    const createdTask = store.tasks[0]
    store.selectedTaskId = createdTask.id
    const snapshotTask = ref<TodoTaskItem | null>(createdTask)

    const Host = defineComponent({
      components: { TaskDetailDrawer },
      setup() {
        return { snapshotTask }
      },
      template: '<TaskDetailDrawer :task="snapshotTask" />',
    })

    const container = document.createElement('div')
    document.body.appendChild(container)
    const app = createApp(Host)
    app.use(pinia)
    app.mount(container)
    await nextTick()

    try {
      const titleInput = () => container.querySelector<HTMLTextAreaElement>('textarea[aria-label="待办标题"]')
      expect(container.querySelector('aside[aria-label="待办详情"]')).not.toBeNull()
      expect(titleInput()?.value).toBe('保留关闭过渡快照')

      // Simulate store clearing selectedTaskId before leave animation finishes.
      store.selectedTaskId = null
      await nextTick()
      expect(container.querySelector('aside[aria-label="待办详情"]')).not.toBeNull()
      expect(titleInput()?.value).toBe('保留关闭过渡快照')

      // Once transition finishes and snapshot is cleared, aside unmounts.
      snapshotTask.value = null
      await nextTick()
      expect(container.querySelector('aside[aria-label="待办详情"]')).toBeNull()
    }
    finally {
      app.unmount()
      container.remove()
    }
  })

  it('flushes dirty TaskDetailDrawer title and note drafts on unmount and task switch', async () => {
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
    await store.createTask({ title: '原始标题 A' })
    await store.createTask({ title: '原始标题 B' })
    const taskA = store.tasks.find(t => t.value.title === '原始标题 A')!
    const taskB = store.tasks.find(t => t.value.title === '原始标题 B')!

    const activeTask = ref<TodoTaskItem | null>(taskA)
    const Host = defineComponent({
      components: { TaskDetailDrawer },
      setup() {
        return { activeTask }
      },
      template: '<TaskDetailDrawer :task="activeTask" />',
    })

    const container = document.createElement('div')
    document.body.appendChild(container)
    const app = createApp(Host)
    app.use(pinia)
    app.mount(container)
    await nextTick()

    try {
      const titleInput = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="待办标题"]')!
      titleInput.value = '已修改标题 A'
      titleInput.dispatchEvent(new Event('input'))
      await nextTick()

      // Switch to task B without blurring titleInput -> flushes task A
      activeTask.value = taskB
      await nextTick()
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(store.tasks.find(t => t.id === taskA.id)?.value.title).toBe('已修改标题 A')

      // Edit task B note without blurring and unmount -> flushes task B
      const noteInput = container.querySelector<HTMLTextAreaElement>('textarea[placeholder*="补充任务背景"]')!
      noteInput.value = '未失焦备注 B'
      noteInput.dispatchEvent(new Event('input'))
      await nextTick()
    }
    finally {
      app.unmount()
      container.remove()
    }

    await new Promise(resolve => setTimeout(resolve, 10))
    expect(store.tasks.find(t => t.id === taskB.id)?.value.body).toEqual({
      content: '未失焦备注 B',
      contentType: 'text',
    })
  })
})
