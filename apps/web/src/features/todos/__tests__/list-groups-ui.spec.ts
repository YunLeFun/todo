import type { TodoTaskItem } from '../store'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, nextTick, ref } from 'vue'
import { sharedTokenManager } from '@/features/auth'
import { useSharedListsStore } from '@/features/shared/store'
import { createMemoryStorage, createSyncEngine, createTodoApiClient } from '@/features/sync'
import AppSidebar from '../AppSidebar.vue'
import { addDaysToKey } from '../date-utils'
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

  it('explains manual sorting and keeps activity preferences scoped to each view', async () => {
    const savePreference = vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => {})
    const pinia = createPinia()
    const store = useTodoStore(pinia)
    store.activeNav = { type: 'smart', key: 'today' }
    const host = document.body.appendChild(document.createElement('div'))
    const app = createApp(TaskListPane)
    app.use(pinia)
    app.mount(host)
    const input = (id: string) => document.body.querySelector<HTMLInputElement>(`[data-testid="task-${id}"]`)!
    try {
      const trigger = host.querySelector<HTMLButtonElement>('[data-testid="task-view-menu"]')!
      expect(trigger.textContent).toContain('分组与排序')
      expect(trigger.title).toContain('平铺 · 最近更新')
      trigger.click()
      await nextTick()
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(input('ignore-organizing').checked).toBe(true)
      expect(input('ignore-organizing').disabled).toBe(false)
      input('ignore-organizing').click()
      await nextTick()
      expect(store.ignoreOrganizing).toBe(false)
      expect(document.body.textContent).toContain('拖拽待办会自动切换为手动排序')
      input('sort-manual').click()
      await nextTick()
      expect(store.sortMode).toBe('manual')
      expect(trigger.title).toContain('平铺 · 手动排序')
      expect(input('ignore-organizing').disabled).toBe(true)
      input('group-byTag').click()
      await nextTick()
      expect(document.body.textContent).toContain('当前：按标签 · 手动排序')
      expect(document.body.textContent).toContain('组内沿用手动顺序')
      input('sort-updated').click()
      await nextTick()
      expect(input('ignore-organizing').disabled).toBe(false)
      expect(input('ignore-organizing').checked).toBe(false)

      store.activeNav = { type: 'list', listId: 'menu-list' }
      await nextTick()
      expect(trigger.title).toContain('平铺 · 最近更新')
      expect(input('ignore-organizing').checked).toBe(true)
      store.activeNav = { type: 'smart', key: 'planned' }
      await nextTick()
      expect(document.body.textContent).toContain('当前：按日期 · 最近更新')
      expect(document.body.textContent).toContain('组内排序')
      expect(input('group-byTag')).toBeNull()
      expect(input('ignore-organizing').disabled).toBe(false)
      input('sort-importance').click()
      await nextTick()
      expect(trigger.title).toContain('平铺 · 重要优先')
      expect(input('group-byTag')).toBeTruthy()
      expect(input('ignore-organizing').disabled).toBe(true)
      expect(document.body.textContent).toContain('恢复按日期分组')
      input('sort-manual').click()
      await nextTick()
      expect(trigger.title).toContain('按日期 · 手动排序')
      expect(input('group-byTag')).toBeNull()
      store.activeNav = { type: 'smart', key: 'completed' }
      await nextTick()
      expect(host.querySelector('[data-testid="task-view-menu"]')).toBeNull()
    }
    finally {
      savePreference.mockRestore()
      app.unmount()
      host.remove()
    }
  })

  it('clears task details only when the navigation target changes', () => {
    setActivePinia(createPinia())
    const store = useTodoStore()
    store.activeNav = { type: 'list', listId: 'a' }
    store.selectedTaskId = 'task'
    store.activeNav = { type: 'list', listId: 'a' }
    expect(store.selectedTaskId).toBe('task')
    store.activeNav = { type: 'list', listId: 'b' }
    expect(store.selectedTaskId).toBeNull()
    store.selectedTaskId = 'other'
    store.activeNav = { type: 'smart', key: 'today' }
    expect(store.selectedTaskId).toBeNull()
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
      expect(findReminderBadge()?.className).toContain('text-fg-muted')

      // Advance clock 10 seconds inside the exact same minute (12:00:10 -> 12:00:20 > 12:00:15).
      store.nowMs = reminderDate.getTime() + 5000
      await nextTick()
      expect(findReminderBadge()?.className).toContain('text-warning-text')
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

  it('starts QuickAddBar collapsed in Today view with inline token and delays collapse on focusout', async () => {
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
      const optionsWrapper = container.querySelector('.quick-add-options')
      expect(optionsWrapper?.getAttribute('aria-hidden')).toBe('true')
      expect(container.textContent).toContain('今天')

      const input = container.querySelector<HTMLInputElement>('input[type="text"]')!
      input.focus()
      input.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
      await nextTick()
      expect(optionsWrapper?.getAttribute('aria-hidden')).toBe('false')

      // Blur to outside element -> remains expanded briefly so task-row click targets don't shift mid-click
      input.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: document.body }))
      await nextTick()
      expect(optionsWrapper?.getAttribute('aria-hidden')).toBe('false')

      await new Promise(resolve => setTimeout(resolve, 210))
      await nextTick()
      expect(optionsWrapper?.getAttribute('aria-hidden')).toBe('true')
    }
    finally {
      app.unmount()
      container.remove()
    }
  })

  it('persists completion immediately while lingering row removal for 650ms and opens mobile quick add via focusQuickAdd', async () => {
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
    await store.createTask({ title: '立即持久化测试' })
    store.activeNav = { type: 'smart', key: 'inbox' }

    const prevMatchMedia = window.matchMedia
    Object.defineProperty(window, 'matchMedia', {
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
      configurable: true,
    })

    const prevInnerWidth = window.innerWidth
    Object.defineProperty(window, 'innerWidth', {
      value: 390,
      configurable: true,
    })

    const container = document.createElement('div')
    document.body.appendChild(container)
    const paneRef = ref<InstanceType<typeof TaskListPane> | null>(null)
    const Host = defineComponent({
      components: { TaskListPane },
      setup() {
        return { paneRef }
      },
      template: '<TaskListPane ref="paneRef" />',
    })
    const app = createApp(Host)
    app.use(pinia)
    app.mount(container)
    await nextTick()

    try {
      const quickAddWrapper = container.querySelector('form')?.parentElement
      expect(quickAddWrapper?.className).toContain('hidden')

      await paneRef.value?.focusQuickAdd()
      await nextTick()
      expect(quickAddWrapper?.className).not.toContain('hidden')

      const task = store.tasks[0]
      const checkbox = container.querySelector<HTMLButtonElement>(`[data-task-id="${task.id}"] [role="checkbox"]`)!
      checkbox.click()
      await nextTick()
      await new Promise(resolve => setTimeout(resolve, 20))

      // Persisted immediately in store before linger finishes
      expect(store.tasks.find(t => t.id === task.id)?.value.status).toBe('completed')
      // Row still lingers visually in the active list
      expect(container.querySelector(`[data-task-id="${task.id}"]`)).not.toBeNull()

      // After 650ms linger, row is removed from active list
      await new Promise(resolve => setTimeout(resolve, 680))
      await nextTick()
      expect(container.querySelector(`[data-task-id="${task.id}"]`)).toBeNull()

      // Fallback reopen when lingering task receives another mutation before unchecking
      await store.createTask({ title: '重开回退测试' })
      await nextTick()
      const task2 = store.tasks.find(t => t.value.title === '重开回退测试')!
      container.querySelector<HTMLButtonElement>(`[data-task-id="${task2.id}"] [role="checkbox"]`)!.click()
      await nextTick()
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(store.tasks.find(t => t.id === task2.id)?.value.status).toBe('completed')

      // Advance mutation seq via star toggle so undoCompleteTask rejects and toggleTaskComplete reopens it
      await store.toggleTaskImportant(task2.id)
      await nextTick()
      container.querySelector<HTMLButtonElement>(`[data-task-id="${task2.id}"] [role="checkbox"]`)!.click()
      await nextTick()
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(store.tasks.find(t => t.id === task2.id)?.value.status).toBe('notStarted')
    }
    finally {
      app.unmount()
      container.remove()
      Object.defineProperty(window, 'matchMedia', {
        value: prevMatchMedia,
        configurable: true,
      })
      Object.defineProperty(window, 'innerWidth', {
        value: prevInnerWidth,
        configurable: true,
      })
    }
  })

  it('supports personal tag pills, progressive filter recovery, QuickAddBar tag attachment, and IME-guarded TaskDetailDrawer editing', async () => {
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
    const activeStore = useTodoStore()
    activeStore.configureDeps({
      storage,
      groupStorage: createMemoryGroupStorage(),
      syncEngine,
      getAuthSnapshot: () => ({ status: 'guest', uid: null }),
      isOnline: () => false,
    })

    await activeStore.switchPartition(null)
    await activeStore.createTask({
      title: '带标签待办',
      tags: ['工作'],
    })
    await activeStore.createTask({ title: '普通待办' })
    const taggedTask = activeStore.tasks.find(t => t.value.title === '带标签待办')!

    const container = document.body.appendChild(document.createElement('div'))
    activeStore.selectedTaskId = taggedTask.id

    const Host2 = defineComponent({
      components: { TaskListPane, TaskDetailDrawer },
      setup() {
        return { store: activeStore }
      },
      template: `
        <div>
          <TaskListPane />
          <TaskDetailDrawer :task="store.selectedTask" />
        </div>
      `,
    })
    const app2 = createApp(Host2)
    app2.use(pinia)
    app2.mount(container)
    await nextTick()

    try {
      // Filter bar visible with "工作"
      const filterRegion = container.querySelector('[aria-label="标签筛选"]')!
      expect(filterRegion).not.toBeNull()
      expect(filterRegion.textContent).toContain('工作')

      // Click pill on TaskItem to filter
      const row = container.querySelector(`[data-task-id="${taggedTask.id}"]`)!
      const tagBtn = [
        ...row.querySelectorAll('button'),
      ].find(b => b.textContent?.trim() === '工作')!
      tagBtn.click()
      await nextTick()
      expect(activeStore.selectedTag).toBe('工作')
      expect(activeStore.activeTasks).toHaveLength(1)

      // QuickAddBar creates task with active selectedTag
      const quickInput = container.querySelector<HTMLInputElement>('input[placeholder*="添加待办"]')!
      quickInput.value = '筛选下新建待办'
      quickInput.dispatchEvent(new Event('input'))
      quickInput.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      await nextTick()
      await new Promise(resolve => setTimeout(resolve, 20))
      const created = activeStore.tasks.find(t => t.value.title === '筛选下新建待办')!
      expect(created.value.tags).toEqual(['工作'])

      // Removing the tag from both tasks leaves 0 matches, yet clear button recovers cleanly
      await activeStore.updateTask(taggedTask.id, { tags: [] })
      await activeStore.updateTask(created.id, { tags: [] })
      await nextTick()
      expect(container.textContent).toContain('清除标签筛选')
      const clearBtn = [
        ...container.querySelectorAll('button'),
      ].find(b => b.textContent?.includes('清除标签筛选'))!
      clearBtn.click()
      await nextTick()
      expect(activeStore.selectedTag).toBeNull()

      // TaskDetailDrawer: IME composition Enter must NOT submit; normal Enter adds tag
      activeStore.selectedTaskId = taggedTask.id
      await nextTick()
      const tagInput = container.querySelector<HTMLInputElement>('input[placeholder*="添加标签"]')!
      tagInput.value = 'gongzuo'
      tagInput.dispatchEvent(new Event('input'))
      tagInput.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Enter',
        isComposing: true,
        bubbles: true,
        cancelable: true,
      }))
      await nextTick()
      expect(activeStore.tasks.find(t => t.id === taggedTask.id)?.value.tags ?? []).toEqual([])

      tagInput.value = '#紧急'
      tagInput.dispatchEvent(new Event('input'))
      tagInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      await nextTick()
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(activeStore.tasks.find(t => t.id === taggedTask.id)?.value.tags).toEqual(['紧急'])
    }
    finally {
      app2.unmount()
      container.remove()
    }
  })

  it('supports persisting collapsed groups, overflow move up/down, and drag-and-drop group vs list separation in AppSidebar', async () => {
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

    const g1 = store.createGroup('第一组')!
    const g2 = store.createGroup('第二组')!
    await store.createList('清单甲', g1.id)
    await store.createList('未分组清单')

    const container = document.body.appendChild(document.createElement('div'))
    const app = createApp(AppSidebar)
    app.use(pinia)
    app.mount(container)
    await nextTick()

    function createMockDragEvent(type: string, clientY = 0, dataMap = new Map<string, string>()): DragEvent {
      const event = new Event(type, { bubbles: true, cancelable: true }) as DragEvent
      Object.defineProperty(event, 'clientY', { value: clientY })
      Object.defineProperty(event, 'dataTransfer', {
        value: {
          effectAllowed: 'move',
          setData: (mime: string, val: string) => {
            dataMap.set(mime, val)
          },
          getData: (mime: string) => dataMap.get(mime) ?? '',
        },
      })
      return event
    }

    try {
      // Collapse 第一组 and verify it stays collapsed after partition reload.
      const firstGroupBtn = [
        ...container.querySelectorAll('button'),
      ].find(btn => btn.textContent?.includes('第一组'))!
      expect(firstGroupBtn.getAttribute('aria-expanded')).toBe('true')
      firstGroupBtn.click()
      await nextTick()
      expect(firstGroupBtn.getAttribute('aria-expanded')).toBe('false')

      await store.switchPartition(null)
      await nextTick()
      expect(store.listGroups.find(g => g.id === g1.id)?.isExpanded).toBe(false)

      // Overflow menu on 第二组 moves it up before 第一组.
      const overflowTriggers = [
        ...container.querySelectorAll<HTMLButtonElement>('button[aria-label="分组更多操作"]'),
      ]
      expect(overflowTriggers).toHaveLength(2)
      overflowTriggers[1].click()
      await nextTick()
      const moveUpMenuItem = [
        ...document.body.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
      ].find(item => item.textContent?.includes('上移分组'))
      expect(moveUpMenuItem).toBeDefined()
      moveUpMenuItem!.click()
      await nextTick()
      expect(store.listGroups.map(g => g.id)).toEqual([g2.id, g1.id])

      // Dragging 第一组 header onto 第二组 drops it before 第二组.
      const groupHeaders = [
        ...container.querySelectorAll<HTMLElement>('div[draggable="true"]'),
      ]
      const g1Header = groupHeaders.find(el => el.textContent?.includes('第一组'))!
      const g2Li = [
        ...container.querySelectorAll<HTMLLIElement>('li'),
      ].find(li => li.textContent?.includes('第二组'))!
      vi.spyOn(g2Li, 'getBoundingClientRect').mockReturnValue({
        top: 100,
        bottom: 140,
        height: 40,
        left: 0,
        right: 200,
        width: 200,
        x: 0,
        y: 100,
        toJSON: () => ({}),
      })

      const dragData = new Map<string, string>()
      g1Header.dispatchEvent(createMockDragEvent('dragstart', 0, dragData))
      g2Li.dispatchEvent(createMockDragEvent('dragover', 105, dragData))
      g2Li.dispatchEvent(createMockDragEvent('drop', 105, dragData))
      await nextTick()
      expect(store.listGroups.map(g => g.id)).toEqual([g1.id, g2.id])

      // Dragging an ungrouped list onto 第二组 still assigns it to 第二组.
      const ungroupedLi = [
        ...container.querySelectorAll<HTMLLIElement>('li[draggable="true"]'),
      ].find(li => li.textContent?.includes('未分组清单'))!
      const listDragData = new Map<string, string>()
      ungroupedLi.dispatchEvent(createMockDragEvent('dragstart', 0, listDragData))
      g2Li.dispatchEvent(createMockDragEvent('dragover', 120, listDragData))
      g2Li.dispatchEvent(createMockDragEvent('drop', 120, listDragData))
      await nextTick()
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(store.lists.find(l => l.title === '未分组清单')?.group?.id).toBe(g2.id)
    }
    finally {
      vi.restoreAllMocks()
      app.unmount()
      container.remove()
    }
  })

  it('promotes shared lists above personal lists when authenticated with shared lists and persists collapse state', async () => {
    window.localStorage.removeItem('yunle:todo:sidebar:shared-collapsed')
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
    await store.createList('个人清单A')

    const sharedStore = useSharedListsStore()
    sharedStore.configureDeps({
      getAuthSnapshot: () => sharedTokenManager.getSnapshot(),
      apiClient: {
        listSharedLists: async () => [
          {
            id: 'shared-1',
            title: '产品发布协作',
            ownerUid: 'u1',
            role: 'owner',
            membershipInstanceId: 'm1',
            listRevision: '1',
            activeTaskCount: 3,
            completedTaskCount: 0,
            memberCount: 2,
            membersPreview: [],
            updatedAt: '2026-12-15T00:00:00Z',
          },
        ],
      } as never,
    })

    const container = document.body.appendChild(document.createElement('div'))
    const app = createApp(AppSidebar)
    app.use(pinia)
    app.mount(container)
    await nextTick()

    try {
      const getOrder = () => {
        const nav = container.querySelector('nav[aria-label="待办视图"]')!
        return [...nav.children].map(el => el.getAttribute('data-testid')).filter(Boolean)
      }

      // Guest without shared lists: personal section appears before shared section.
      expect(getOrder()).toEqual(['sidebar-personal-section', 'sidebar-shared-section'])

      // Authenticated with shared lists: shared section is promoted above personal section.
      sharedTokenManager.setSession('u1', {
        access_token: 'access-1',
        refresh_token: 'refresh-1',
        token_type: 'Bearer',
        expires_in: 3600,
      })
      await sharedStore.refreshInventory()
      await nextTick()

      expect(getOrder()).toEqual(['sidebar-shared-section', 'sidebar-personal-section'])
      expect(container.textContent).toContain('产品发布协作')

      // Collapsing shared section hides list items and persists to localStorage.
      const toggleBtn = container.querySelector<HTMLButtonElement>('[data-testid="sidebar-shared-section"] button[aria-expanded]')!
      expect(toggleBtn.getAttribute('aria-expanded')).toBe('true')
      toggleBtn.click()
      await nextTick()

      expect(toggleBtn.getAttribute('aria-expanded')).toBe('false')
      expect(container.textContent).not.toContain('产品发布协作')
      expect(window.localStorage.getItem('yunle:todo:sidebar:shared-collapsed')).toBe('true')
    }
    finally {
      sharedTokenManager.clearSession()
      window.localStorage.removeItem('yunle:todo:sidebar:shared-collapsed')
      app.unmount()
      container.remove()
    }
  })

  it('drops personal task onto grouped custom list and Inbox without triggering group assignment, and shows context menu / overdue actions', async () => {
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

    const g1 = store.createGroup('工作组')!
    await store.createList('研发清单', g1.id)
    await store.createList('阅读清单')
    const groupedList = store.lists.find(l => l.title === '研发清单')!
    const otherList = store.lists.find(l => l.title === '阅读清单')!
    store.activeNav = { type: 'smart', key: 'inbox' }
    const yesterday = addDaysToKey(store.todayKey, -1)
    await store.createTask({ title: '待移动逾期任务', dueDate: yesterday })
    const task = store.tasks.find(t => t.value.title === '待移动逾期任务')!
    store.activeNav = { type: 'smart', key: 'today' }

    const root = document.body.appendChild(document.createElement('div'))
    const sidebarHost = root.appendChild(document.createElement('div'))
    const paneHost = root.appendChild(document.createElement('div'))
    const sidebarApp = createApp(AppSidebar)
    sidebarApp.use(pinia)
    sidebarApp.mount(sidebarHost)
    const paneApp = createApp(TaskListPane)
    paneApp.use(pinia)
    paneApp.mount(paneHost)
    await nextTick()

    function mockDragEvent(type: string, dataMap = new Map<string, string>()): DragEvent {
      const event = new Event(type, { bubbles: true, cancelable: true }) as DragEvent
      Object.defineProperty(event, 'dataTransfer', {
        value: {
          effectAllowed: 'move',
          dropEffect: 'move',
          types: [
            ...dataMap.keys(),
          ],
          setData: (mime: string, val: string) => {
            dataMap.set(mime, val)
          },
          getData: (mime: string) => dataMap.get(mime) ?? '',
        },
      })
      return event
    }

    try {
      // Drag task onto grouped list in sidebar
      const dataMap = new Map<string, string>([
        ['application/x-yunle-task-id', task.id],
        ['text/plain', `task:${task.id}`],
      ])
      const listLi = sidebarHost.querySelector<HTMLLIElement>(`[data-list-drop-target="${groupedList.id}"]`)!
      expect(listLi).not.toBeNull()
      store.draggingTaskId = task.id
      listLi.dispatchEvent(mockDragEvent('dragover', dataMap))
      await nextTick()
      listLi.dispatchEvent(mockDragEvent('drop', dataMap))
      await nextTick()
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(store.tasks.find(t => t.id === task.id)?.value.listId).toBe(groupedList.id)
      // Group should remain unchanged
      expect(store.lists.find(l => l.id === groupedList.id)?.group?.id).toBe(g1.id)

      // Open task more menu and move to 阅读清单 then clear due date
      const moreBtn = paneHost.querySelector<HTMLButtonElement>('[data-testid="task-more-button"]')!
      expect(moreBtn).not.toBeNull()
      moreBtn.click()
      await nextTick()
      const menu = document.body.querySelector<HTMLElement>('[data-testid="task-context-menu"]')!
      expect(menu).not.toBeNull()
      menu.querySelector<HTMLButtonElement>('[data-testid="task-menu-move-list-trigger"]')!.click()
      await nextTick()
      menu.querySelector<HTMLButtonElement>(`[data-testid="task-menu-move-target-${otherList.id}"]`)!.click()
      await nextTick()
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(store.tasks.find(t => t.id === task.id)?.value.listId).toBe(otherList.id)

      // Today overdue banner is visible when strategy is includeOverdue
      expect(paneHost.querySelector('[data-testid="today-overdue-banner"]')).not.toBeNull()

      // Switch strategy via toolbar menu
      paneHost.querySelector<HTMLButtonElement>('[data-testid="myday-strategy-trigger"]')!.click()
      await nextTick()
      document.body.querySelector<HTMLButtonElement>('[data-testid="myday-strategy-toolbar-option-todayOnly"]')!.click()
      await nextTick()
      expect(store.myDayDisplayStrategy).toBe('todayOnly')
      expect(paneHost.querySelector('[data-testid="today-overdue-banner"]')).toBeNull()

      // Reset default
      store.setMyDayDisplayStrategy('includeOverdue')
      await nextTick()
      // Overdue clear button clears single overdue task immediately
      paneHost.querySelector<HTMLButtonElement>('[data-testid="overdue-clear-due-date"]')!.click()
      await nextTick()
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(store.tasks.find(t => t.id === task.id)?.value.dueDateTime).toBeUndefined()
    }
    finally {
      sidebarApp.unmount()
      paneApp.unmount()
      root.remove()
    }
  })
})
