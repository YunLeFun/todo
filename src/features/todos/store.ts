import type { AuthStatus } from '@/features/auth'
import type {
  SyncEngine,
  SyncNotice,
  TaskUpdatePatch,
  TodoChecklistItem,
  TodoExportSnapshot,
  TodoListValue,
  TodoRecord,
  TodoStatus,
  TodoStorage,
  TodoTaskValue,
} from '@/features/sync'
import { defineStore } from 'pinia'
import { computed, ref, shallowRef } from 'vue'
import { getTodoConfig } from '@/config/env'
import { ReauthRequiredError, sharedTokenManager } from '@/features/auth'
import {
  buildUpdatedTaskValue,
  createDefaultStorage,
  createSyncEngine,
  createTodoApiClient,
  extractDueDateInput,
  TodoApiError,
} from '@/features/sync'

export type SmartViewKey = 'inbox' | 'important' | 'planned' | 'all' | 'completed'
export type TodoSortMode = 'updated' | 'dueDate' | 'importance'

export interface TodoFilterTarget {
  type: 'smart'
  key: SmartViewKey
}

export interface TodoListTarget {
  type: 'list'
  listId: string
}

export type ActiveNavTarget = TodoFilterTarget | TodoListTarget

export interface TodoListItem {
  id: string
  version: number
  title: string
  updatedAt: string
}

export interface TodoTaskItem {
  id: string
  version: number
  value: TodoTaskValue
  updatedAt: string
}

export const GUEST_PARTITION = 'guest'

export const STATUS_LABELS: Record<TodoStatus, string> = {
  notStarted: '未开始',
  inProgress: '进行中',
  completed: '已完成',
  waitingOnOthers: '等待他人',
  deferred: '已推迟',
}

export interface CreateTodoStoreDeps {
  storage?: TodoStorage
  syncEngine?: SyncEngine
  getAuthSnapshot?: () => { status: AuthStatus, uid: string | null, sessionId?: string | null }
  markReauthRequired?: (uid?: string, expectedSessionId?: string) => void
  isOnline?: () => boolean
}

function formatLocalDateKey(date: Date = new Date()): string {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function createDefaultSyncEngine(storage: TodoStorage): SyncEngine {
  const config = getTodoConfig()
  const apiClient = createTodoApiClient({
    apiOrigin: config.apiOrigin,
    tokenManager: sharedTokenManager,
  })
  return createSyncEngine({ storage, apiClient })
}

export const useTodoStore = defineStore('todo', () => {
  let deps: CreateTodoStoreDeps = {}
  let storage = createDefaultStorage()
  let engine = createDefaultSyncEngine(storage)
  let inFlightSync: Promise<void> | null = null
  let partitionEpoch = 0

  const activeUid = ref<string>(GUEST_PARTITION)
  const recordsMap = shallowRef<Map<string, TodoRecord>>(new Map())
  const pendingCount = ref(0)
  const lastSyncedAt = ref<number | null>(null)
  const syncing = ref(false)
  const initialized = ref(false)
  const activeNav = ref<ActiveNavTarget>({ type: 'smart', key: 'inbox' })
  const sortMode = ref<TodoSortMode>('updated')
  const todayKey = ref(formatLocalDateKey())
  const selectedTaskId = ref<string | null>(null)
  const searchQuery = ref('')
  const notices = ref<SyncNotice[]>([])

  function getAuth() {
    return deps.getAuthSnapshot
      ? deps.getAuthSnapshot()
      : sharedTokenManager.getSnapshot()
  }

  function isLocalOnlyMode() {
    return activeUid.value === GUEST_PARTITION
  }

  function canSyncRemotely() {
    const auth = getAuth()
    return !isLocalOnlyMode() && auth.status === 'authenticated' && auth.uid === activeUid.value
  }

  function configureDeps(custom: CreateTodoStoreDeps) {
    deps = custom
    if (custom.storage)
      storage = custom.storage
    engine = custom.syncEngine ?? createDefaultSyncEngine(storage)
  }

  const lists = computed<TodoListItem[]>(() => {
    const items: TodoListItem[] = []
    for (const record of recordsMap.value.values()) {
      if (record.kind === 'list' && record.deletedAt === null && record.value) {
        const value = record.value as TodoListValue
        items.push({
          id: record.id,
          version: record.version,
          title: value.title,
          updatedAt: record.updatedAt,
        })
      }
    }
    return items.sort((a, b) => a.title.localeCompare(b.title, 'zh-CN'))
  })

  const tasks = computed<TodoTaskItem[]>(() => {
    const items: TodoTaskItem[] = []
    for (const record of recordsMap.value.values()) {
      if (record.kind === 'task' && record.deletedAt === null && record.value) {
        items.push({
          id: record.id,
          version: record.version,
          value: record.value as TodoTaskValue,
          updatedAt: record.updatedAt,
        })
      }
    }
    return items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  })

  const listTitleMap = computed(() => new Map(lists.value.map(item => [item.id, item.title])))

  const smartCounts = computed<Record<SmartViewKey, number>>(() => {
    let inbox = 0
    let important = 0
    let planned = 0
    let all = 0
    let completed = 0

    for (const task of tasks.value) {
      const done = task.value.status === 'completed'
      if (done) {
        completed++
        continue
      }
      all++
      if (!task.value.listId)
        inbox++
      if (task.value.importance === 'high')
        important++
      if (task.value.dueDateTime?.dateTime)
        planned++
    }

    return {
      inbox,
      important,
      planned,
      all,
      completed,
    }
  })

  const listTaskCounts = computed(() => {
    const counts = new Map<string, number>()
    for (const task of tasks.value) {
      if (task.value.status === 'completed' || !task.value.listId)
        continue
      counts.set(task.value.listId, (counts.get(task.value.listId) ?? 0) + 1)
    }
    return counts
  })

  const filteredTasks = computed(() => {
    const query = searchQuery.value.trim().toLowerCase()
    const nav = activeNav.value

    return tasks.value.filter((task) => {
      if (query) {
        const titleMatch = task.value.title.toLowerCase().includes(query)
        const listName = task.value.listId
          ? (listTitleMap.value.get(task.value.listId) ?? '').toLowerCase()
          : ''
        if (!titleMatch && !listName.includes(query))
          return false
      }

      if (nav.type === 'list')
        return task.value.listId === nav.listId

      switch (nav.key) {
        case 'inbox':
          return !task.value.listId
        case 'important':
          return task.value.importance === 'high'
        case 'planned':
          return Boolean(task.value.dueDateTime?.dateTime)
        case 'completed':
          return task.value.status === 'completed'
        case 'all':
          return true
        default:
          return true
      }
    })
  })

  const activeTasks = computed(() => {
    if (activeNav.value.type === 'smart' && activeNav.value.key === 'completed')
      return []
    const active = filteredTasks.value.filter(task => task.value.status !== 'completed')
    if (sortMode.value === 'dueDate') {
      return [...active].sort((a, b) => {
        const da = extractDueDateInput(a.value)
        const db = extractDueDateInput(b.value)
        if (da && db)
          return da.localeCompare(db) || b.updatedAt.localeCompare(a.updatedAt)
        if (da)
          return -1
        if (db)
          return 1
        return b.updatedAt.localeCompare(a.updatedAt)
      })
    }
    if (sortMode.value === 'importance') {
      return [...active].sort((a, b) => {
        const ia = a.value.importance === 'high'
          ? 1
          : 0
        const ib = b.value.importance === 'high'
          ? 1
          : 0
        return ib - ia || b.updatedAt.localeCompare(a.updatedAt)
      })
    }
    return active
  })

  const completedTasks = computed(() => {
    return filteredTasks.value.filter(task => task.value.status === 'completed')
  })

  const selectedTask = computed<TodoTaskItem | null>(() => {
    if (!selectedTaskId.value)
      return null
    return tasks.value.find(t => t.id === selectedTaskId.value) ?? null
  })

  const currentHeading = computed(() => {
    const nav = activeNav.value
    if (nav.type === 'list')
      return listTitleMap.value.get(nav.listId) ?? '清单'
    switch (nav.key) {
      case 'inbox':
        return '收件箱'
      case 'important':
        return '重要'
      case 'planned':
        return '计划中'
      case 'all':
        return '全部待办'
      case 'completed':
        return '已完成'
    }
  })

  function pushNotice(notice: Omit<SyncNotice, 'id'>) {
    notices.value = [
      ...notices.value.slice(-3),
      {
        id: crypto.randomUUID(),
        ...notice,
      },
    ]
  }

  function refreshTodayKey() {
    todayKey.value = formatLocalDateKey()
  }

  function dismissNotice(id: string) {
    notices.value = notices.value.filter(item => item.id !== id)
  }

  async function refreshFromStorage(expectedEpoch = partitionEpoch, expectedUid = activeUid.value) {
    const loaded = await engine.loadPartition(expectedUid)
    if (partitionEpoch !== expectedEpoch || activeUid.value !== expectedUid)
      return
    recordsMap.value = new Map(loaded.records.map(record => [record.id, record]))
    pendingCount.value = loaded.mutations.length
    lastSyncedAt.value = loaded.meta.lastSyncedAt
  }

  async function switchPartition(uid: string | null) {
    const nextUid = uid || GUEST_PARTITION
    const currentEpoch = ++partitionEpoch
    inFlightSync = null
    syncing.value = false
    activeUid.value = nextUid
    recordsMap.value = new Map()
    pendingCount.value = 0
    lastSyncedAt.value = null
    selectedTaskId.value = null
    notices.value = []
    activeNav.value = { type: 'smart', key: 'inbox' }
    await refreshFromStorage(currentEpoch, nextUid)
    if (partitionEpoch !== currentEpoch || activeUid.value !== nextUid)
      return
    initialized.value = true
    if (canSyncRemotely())
      void syncNow()
  }

  async function syncNow() {
    if (!canSyncRemotely())
      return
    const online = deps.isOnline
      ? deps.isOnline()
      : (typeof navigator === 'undefined'
          ? true
          : navigator.onLine)
    if (!online)
      return

    if (inFlightSync)
      return inFlightSync

    const targetUid = activeUid.value
    const targetEpoch = partitionEpoch
    const authSnapshot = getAuth()
    const targetSessionId = authSnapshot.sessionId ?? undefined

    let run: Promise<void> | null = null
    run = (async () => {
      syncing.value = true
      try {
        const result = await engine.syncPartition(targetUid, targetSessionId)
        if (partitionEpoch === targetEpoch && activeUid.value === targetUid) {
          await refreshFromStorage(targetEpoch, targetUid)
          for (const notice of result.notices)
            pushNotice(notice)
        }
      }
      catch (error) {
        if (error instanceof ReauthRequiredError) {
          if (deps.markReauthRequired)
            deps.markReauthRequired(targetUid, targetSessionId)
          else
            sharedTokenManager.markReauthRequired(targetUid, targetSessionId)
          return
        }
        if (partitionEpoch !== targetEpoch || activeUid.value !== targetUid)
          return
        if (error instanceof TodoApiError && error.status === 403) {
          pushNotice({ kind: 'error', message: '账号权限受限或尚未加入允许名单，本地待发更改已保留。' })
          return
        }
        pushNotice({
          kind: 'error',
          message: error instanceof Error
            ? error.message
            : '同步失败，本地更改将在恢复连接后自动重试。',
        })
      }
      finally {
        if (inFlightSync === run) {
          syncing.value = false
          inFlightSync = null
        }
      }
    })()

    inFlightSync = run
    return run
  }

  async function commitMutation(
    id: string,
    kind: 'list' | 'task',
    expectedVersion: number,
    value: TodoListValue | TodoTaskValue | null,
  ) {
    const targetUid = activeUid.value
    const targetEpoch = partitionEpoch
    const localOnly = targetUid === GUEST_PARTITION
    const { record } = await engine.enqueueMutation(
      targetUid,
      { id, kind, expectedVersion, value },
      { localOnly },
    )
    if (partitionEpoch !== targetEpoch || activeUid.value !== targetUid)
      return
    const next = new Map(recordsMap.value)
    next.set(record.id, record)
    recordsMap.value = next
    if (!localOnly)
      pendingCount.value += 1
    if (canSyncRemotely())
      void syncNow()
  }

  async function createTask(input: {
    title: string
    important?: boolean
    dueDate?: string
    listId?: string
  }) {
    const title = input.title.trim()
    if (!title)
      return

    const listId = input.listId !== undefined
      ? input.listId
      : (activeNav.value.type === 'list'
          ? activeNav.value.listId
          : undefined)

    const importance = input.important !== undefined
      ? (input.important ? 'high' : 'normal')
      : (activeNav.value.type === 'smart' && activeNav.value.key === 'important'
          ? 'high'
          : 'normal')

    const value: TodoTaskValue = {
      title,
      status: 'notStarted',
      importance,
      ...(listId
        ? { listId }
        : {}),
      ...(input.dueDate
        ? {
            dueDateTime: { dateTime: `${input.dueDate}T00:00:00.0000000`, timeZone: 'UTC' },
          }
        : {}),
    }

    await commitMutation(crypto.randomUUID(), 'task', 0, value)
  }

  async function updateTask(taskId: string, patch: TaskUpdatePatch) {
    const current = tasks.value.find(item => item.id === taskId)
    if (!current)
      return
    if (patch.title !== undefined && !patch.title.trim())
      return

    const nextValue = buildUpdatedTaskValue(current.value, patch)
    await commitMutation(current.id, 'task', current.version, nextValue)
  }

  async function toggleTaskComplete(taskId: string) {
    const current = tasks.value.find(item => item.id === taskId)
    if (!current)
      return
    const nextStatus: TodoStatus = current.value.status === 'completed'
      ? 'notStarted'
      : 'completed'
    await updateTask(taskId, { status: nextStatus })
  }

  async function toggleTaskImportant(taskId: string) {
    const current = tasks.value.find(item => item.id === taskId)
    if (!current)
      return
    await updateTask(taskId, {
      importance: current.value.importance === 'high'
        ? 'normal'
        : 'high',
    })
  }

  async function addChecklistItem(taskId: string, displayName: string) {
    const current = tasks.value.find(item => item.id === taskId)
    const trimmed = displayName.trim()
    if (!current || !trimmed)
      return
    const items: TodoChecklistItem[] = [
      ...(current.value.checklistItems ?? []),
      {
        id: crypto.randomUUID(),
        displayName: trimmed,
        isChecked: false,
      },
    ]
    await updateTask(taskId, { checklistItems: items })
  }

  async function toggleChecklistItem(taskId: string, index: number) {
    const current = tasks.value.find(item => item.id === taskId)
    if (!current || !current.value.checklistItems?.[index])
      return
    const items = current.value.checklistItems.map((item, idx) =>
      idx === index
        ? { ...item, isChecked: !item.isChecked }
        : item,
    )
    await updateTask(taskId, { checklistItems: items })
  }

  async function removeChecklistItem(taskId: string, index: number) {
    const current = tasks.value.find(item => item.id === taskId)
    if (!current || !current.value.checklistItems)
      return
    const items = current.value.checklistItems.filter((_, idx) => idx !== index)
    await updateTask(taskId, { checklistItems: items })
  }

  async function deleteTask(taskId: string) {
    const current = tasks.value.find(item => item.id === taskId)
    if (!current)
      return
    if (selectedTaskId.value === taskId)
      selectedTaskId.value = null
    await commitMutation(current.id, 'task', current.version, null)
  }

  async function createList(title: string) {
    const trimmed = title.trim()
    if (!trimmed)
      return
    const id = crypto.randomUUID()
    await commitMutation(id, 'list', 0, { title: trimmed })
    activeNav.value = { type: 'list', listId: id }
  }

  async function renameList(listId: string, title: string) {
    const trimmed = title.trim()
    const current = lists.value.find(item => item.id === listId)
    if (!current || !trimmed)
      return
    await commitMutation(current.id, 'list', current.version, { title: trimmed })
  }

  async function deleteList(listId: string) {
    const current = lists.value.find(item => item.id === listId)
    if (!current)
      return
    const hasTasks = tasks.value.some(t => t.value.listId === listId)
    if (hasTasks) {
      pushNotice({ kind: 'conflict', message: '请先移动或删除该清单下的待办，再删除清单。' })
      return
    }
    if (activeNav.value.type === 'list' && activeNav.value.listId === listId)
      activeNav.value = { type: 'smart', key: 'inbox' }
    await commitMutation(current.id, 'list', current.version, null)
  }

  async function exportJson(): Promise<TodoExportSnapshot> {
    const auth = getAuth()
    return engine.exportSnapshot(activeUid.value, canSyncRemotely(), auth.sessionId ?? undefined)
  }

  return {
    activeUid,
    initialized,
    syncing,
    pendingCount,
    lastSyncedAt,
    activeNav,
    sortMode,
    todayKey,
    selectedTaskId,
    searchQuery,
    notices,
    lists,
    tasks,
    listTitleMap,
    smartCounts,
    listTaskCounts,
    activeTasks,
    completedTasks,
    selectedTask,
    currentHeading,
    configureDeps,
    refreshFromStorage,
    switchPartition,
    syncNow,
    createTask,
    updateTask,
    toggleTaskComplete,
    toggleTaskImportant,
    addChecklistItem,
    toggleChecklistItem,
    removeChecklistItem,
    deleteTask,
    createList,
    renameList,
    deleteList,
    exportJson,
    refreshTodayKey,
    dismissNotice,
  }
})
