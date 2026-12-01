import type { PlannedHorizonBucket } from './date-utils'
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
  extractPlainTextNote,
  TodoApiError,
} from '@/features/sync'
import { formatDueDateMeta } from './date-utils'
import { useToast } from './use-toast'

export type SmartViewKey = 'inbox' | 'important' | 'planned' | 'all' | 'completed'
export type TodoSortMode = 'updated' | 'dueDate' | 'importance'
export type SyncOutcome = 'synced' | 'pending' | 'offline' | 'unauthenticated' | 'reauth_required' | 'conflict' | 'error' | 'aborted'
export type ChecklistItemSelector = number | { id?: string, displayName: string, occurrence?: number }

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

export interface PlannedTaskGroup {
  key: PlannedHorizonBucket
  label: string
  tone: 'coral' | 'blue' | 'cyan' | 'neutral'
  tasks: TodoTaskItem[]
}

export interface ViewProgress {
  completed: number
  total: number
  percent: number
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

function compareAsc(a: string, b: string): number {
  return a < b
    ? -1
    : a > b
      ? 1
      : 0
}

function compareDesc(a: string, b: string): number {
  return a > b
    ? -1
    : a < b
      ? 1
      : 0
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

const plainNoteSearchCache = new WeakMap<TodoTaskValue, string>()

function getSearchableNoteText(taskValue: TodoTaskValue): string {
  if (!taskValue.body)
    return ''
  const cached = plainNoteSearchCache.get(taskValue)
  if (cached !== undefined)
    return cached
  const extracted = extractPlainTextNote(taskValue.body).toLowerCase()
  plainNoteSearchCache.set(taskValue, extracted)
  return extracted
}

export const useTodoStore = defineStore('todo', () => {
  let deps: CreateTodoStoreDeps = {}
  let storage = createDefaultStorage()
  let engine = createDefaultSyncEngine(storage)
  let inFlightSync: Promise<SyncOutcome> | null = null
  let partitionEpoch = 0
  const recordOpQueue = new Map<string, Promise<unknown>>()
  const taskMutationSeq = new Map<string, number>()

  const activeUid = ref<string>(GUEST_PARTITION)
  const recordsMap = shallowRef<Map<string, TodoRecord>>(new Map())
  const pendingCount = ref(0)
  const lastSyncedAt = ref<number | null>(null)
  const syncing = ref(false)
  const loading = ref(false)
  const loadError = ref<string | null>(null)
  const initialized = ref(false)
  const activeNav = ref<ActiveNavTarget>({ type: 'smart', key: 'inbox' })
  const sortMode = ref<TodoSortMode>('updated')
  const todayKey = ref(formatLocalDateKey())
  const nowMs = ref(Date.now())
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

  function getTaskById(taskId: string): TodoTaskItem | null {
    const record = recordsMap.value.get(taskId)
    if (!record || record.kind !== 'task' || record.deletedAt !== null || !record.value)
      return null
    return {
      id: record.id,
      version: record.version,
      value: record.value as TodoTaskValue,
      updatedAt: record.updatedAt,
    }
  }

  function getListById(listId: string): TodoListItem | null {
    const record = recordsMap.value.get(listId)
    if (!record || record.kind !== 'list' || record.deletedAt !== null || !record.value)
      return null
    const value = record.value as TodoListValue
    return {
      id: record.id,
      version: record.version,
      title: value.title,
      updatedAt: record.updatedAt,
    }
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
    return items.sort((a, b) => compareDesc(a.updatedAt, b.updatedAt))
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
        const bodyMatch = getSearchableNoteText(task.value).includes(query)
        if (!titleMatch && !listName.includes(query) && !bodyMatch)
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
          return compareAsc(da, db) || compareDesc(a.updatedAt, b.updatedAt)
        if (da)
          return -1
        if (db)
          return 1
        return compareDesc(a.updatedAt, b.updatedAt)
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
        return ib - ia || compareDesc(a.updatedAt, b.updatedAt)
      })
    }
    return active
  })

  const completedTasks = computed(() => {
    return filteredTasks.value.filter(task => task.value.status === 'completed')
  })

  const plannedGroups = computed<PlannedTaskGroup[]>(() => {
    if (activeNav.value.type !== 'smart' || activeNav.value.key !== 'planned' || sortMode.value === 'importance')
      return []

    const buckets: Record<PlannedHorizonBucket, TodoTaskItem[]> = {
      overdue: [],
      today: [],
      tomorrow: [],
      later: [],
    }

    for (const task of activeTasks.value) {
      const dueDateKey = extractDueDateInput(task.value)
      if (!dueDateKey) {
        buckets.later.push(task)
        continue
      }
      const { bucket } = formatDueDateMeta(dueDateKey, todayKey.value)
      buckets[bucket].push(task)
    }

    const specs: Array<{ key: PlannedHorizonBucket, label: string, tone: PlannedTaskGroup['tone'] }> = [
      { key: 'overdue', label: '已逾期', tone: 'coral' },
      { key: 'today', label: '今天', tone: 'blue' },
      { key: 'tomorrow', label: '明天', tone: 'cyan' },
      { key: 'later', label: '更晚', tone: 'neutral' },
    ]

    return specs
      .filter(spec => buckets[spec.key].length > 0)
      .map(spec => ({
        ...spec,
        tasks: buckets[spec.key],
      }))
  })

  const viewProgress = computed<ViewProgress>(() => {
    const completed = completedTasks.value.length
    if (activeNav.value.type === 'smart' && activeNav.value.key === 'completed') {
      return {
        completed,
        total: completed,
        percent: completed > 0
          ? 100
          : 0,
      }
    }
    const total = activeTasks.value.length + completed
    return {
      completed,
      total,
      percent: total > 0
        ? Math.round((completed / total) * 100)
        : 0,
    }
  })

  const selectedTask = computed<TodoTaskItem | null>(() => {
    if (!selectedTaskId.value)
      return null
    return getTaskById(selectedTaskId.value)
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
    nowMs.value = Date.now()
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
    useToast().dismissToast()
    inFlightSync = null
    syncing.value = false
    loading.value = true
    loadError.value = null
    initialized.value = false
    activeUid.value = nextUid
    recordsMap.value = new Map()
    pendingCount.value = 0
    lastSyncedAt.value = null
    selectedTaskId.value = null
    notices.value = []
    activeNav.value = { type: 'smart', key: 'inbox' }

    try {
      await refreshFromStorage(currentEpoch, nextUid)
      if (partitionEpoch !== currentEpoch || activeUid.value !== nextUid)
        return
      initialized.value = true
      if (canSyncRemotely())
        void syncNow()
    }
    catch (error) {
      if (partitionEpoch !== currentEpoch || activeUid.value !== nextUid)
        return
      loadError.value = error instanceof Error
        ? error.message
        : '读取本地待办存储失败，请稍后重试。'
    }
    finally {
      if (partitionEpoch === currentEpoch && activeUid.value === nextUid)
        loading.value = false
    }
  }

  async function retryLoadPartition() {
    const target = activeUid.value === GUEST_PARTITION
      ? null
      : activeUid.value
    await switchPartition(target)
  }

  function isOnlineNow(): boolean {
    return deps.isOnline
      ? deps.isOnline()
      : (typeof navigator === 'undefined'
          ? true
          : navigator.onLine)
  }

  async function syncNow(): Promise<SyncOutcome> {
    const auth = getAuth()
    if (auth.status === 'reauth_required')
      return 'reauth_required'
    if (!canSyncRemotely())
      return 'unauthenticated'
    if (!isOnlineNow())
      return 'offline'

    if (inFlightSync)
      return inFlightSync

    const targetUid = activeUid.value
    const targetEpoch = partitionEpoch
    const targetSessionId = auth.sessionId ?? undefined

    function isSameSession(): boolean {
      const currentAuth = getAuth()
      return (
        partitionEpoch === targetEpoch
        && activeUid.value === targetUid
        && currentAuth.status === 'authenticated'
        && currentAuth.uid === targetUid
        && (currentAuth.sessionId ?? undefined) === targetSessionId
      )
    }

    let needsFollowUpSync = false
    let run: Promise<SyncOutcome> | null = null
    run = (async (): Promise<SyncOutcome> => {
      syncing.value = true
      try {
        let hasErrorNotice = false
        let hasConflictNotice = false

        for (let pass = 0; pass < 2; pass++) {
          const result = await engine.syncPartition(targetUid, targetSessionId)
          if (!isSameSession())
            return 'aborted'

          await refreshFromStorage(targetEpoch, targetUid)
          if (!isSameSession())
            return 'aborted'

          for (const notice of result.notices) {
            pushNotice(notice)
            if (notice.kind === 'error')
              hasErrorNotice = true
            else if (notice.kind === 'conflict')
              hasConflictNotice = true
          }

          if (pendingCount.value === 0 || hasErrorNotice || hasConflictNotice || !isOnlineNow())
            break
        }

        if (!isSameSession())
          return 'aborted'
        if (hasErrorNotice)
          return 'error'
        if (hasConflictNotice)
          return 'conflict'
        if (pendingCount.value > 0) {
          needsFollowUpSync = true
          return 'pending'
        }
        return 'synced'
      }
      catch (error) {
        if (error instanceof ReauthRequiredError) {
          if (deps.markReauthRequired)
            deps.markReauthRequired(targetUid, targetSessionId)
          else
            sharedTokenManager.markReauthRequired(targetUid, targetSessionId)
          return 'reauth_required'
        }
        if (!isSameSession())
          return 'aborted'
        if (error instanceof TodoApiError && error.status === 403) {
          pushNotice({ kind: 'error', message: '账号权限受限或尚未加入允许名单，本地待发更改已保留。' })
          return 'error'
        }
        pushNotice({
          kind: 'error',
          message: error instanceof Error
            ? error.message
            : '同步失败，本地更改将在恢复连接后自动重试。',
        })
        return 'error'
      }
      finally {
        if (inFlightSync === run) {
          syncing.value = false
          inFlightSync = null
        }
        if (needsFollowUpSync && isSameSession() && isOnlineNow())
          void syncNow()
      }
    })()

    inFlightSync = run
    return run
  }

  function serializeRecordOp<T>(
    recordId: string,
    fn: (targetUid: string, targetEpoch: number) => Promise<T>,
  ): Promise<T | undefined> {
    const targetUid = activeUid.value
    const targetEpoch = partitionEpoch
    const key = `${targetUid}:${recordId}`
    const prev = recordOpQueue.get(key) ?? Promise.resolve()
    const run = prev
      .catch(() => {})
      .then(async () => {
        if (partitionEpoch !== targetEpoch || activeUid.value !== targetUid)
          return undefined
        return await fn(targetUid, targetEpoch)
      })
    const tail = run
      .catch(() => {})
      .finally(() => {
        if (recordOpQueue.get(key) === tail)
          recordOpQueue.delete(key)
      })
    recordOpQueue.set(key, tail)
    return run
  }

  async function commitMutation(
    id: string,
    kind: 'list' | 'task',
    expectedVersion: number,
    value: TodoListValue | TodoTaskValue | null,
    targetUid = activeUid.value,
    targetEpoch = partitionEpoch,
  ): Promise<boolean> {
    const localOnly = targetUid === GUEST_PARTITION
    const { record } = await engine.enqueueMutation(
      targetUid,
      { id, kind, expectedVersion, value },
      { localOnly },
    )
    if (partitionEpoch !== targetEpoch || activeUid.value !== targetUid)
      return false
    if (kind === 'task') {
      const seqKey = `${targetUid}:${record.id}`
      taskMutationSeq.set(seqKey, (taskMutationSeq.get(seqKey) ?? 0) + 1)
    }
    const next = new Map(recordsMap.value)
    next.set(record.id, record)
    recordsMap.value = next
    if (!localOnly)
      pendingCount.value += 1
    if (canSyncRemotely())
      void syncNow()
    return true
  }

  async function createTask(input: {
    title: string
    important?: boolean
    dueDate?: string
    listId?: string
  }): Promise<boolean> {
    const title = input.title.trim()
    if (!title)
      return false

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

    try {
      return await commitMutation(crypto.randomUUID(), 'task', 0, value)
    }
    catch {
      return false
    }
  }

  async function updateTask(taskId: string, patch: TaskUpdatePatch): Promise<boolean> {
    const committed = await serializeRecordOp(taskId, async (targetUid, targetEpoch) => {
      const current = getTaskById(taskId)
      if (!current)
        return false
      if (patch.title !== undefined && !patch.title.trim())
        return false

      const nextValue = buildUpdatedTaskValue(current.value, patch)
      return await commitMutation(current.id, 'task', current.version, nextValue, targetUid, targetEpoch)
    })
    return Boolean(committed)
  }

  async function completeTask(taskId: string): Promise<{ previousStatus: TodoStatus, seq: number } | null> {
    const result = await serializeRecordOp(taskId, async (targetUid, targetEpoch) => {
      const current = getTaskById(taskId)
      if (!current || current.value.status === 'completed')
        return null
      const previousStatus = current.value.status
      const nextValue = buildUpdatedTaskValue(current.value, { status: 'completed' })
      const committed = await commitMutation(current.id, 'task', current.version, nextValue, targetUid, targetEpoch)
      if (!committed)
        return null
      return {
        previousStatus,
        seq: taskMutationSeq.get(`${targetUid}:${current.id}`) ?? 0,
      }
    })
    return result ?? null
  }

  async function undoCompleteTask(taskId: string, expectedSeq: number, previousStatus: TodoStatus): Promise<boolean> {
    const committed = await serializeRecordOp(taskId, async (targetUid, targetEpoch) => {
      if (taskMutationSeq.get(`${targetUid}:${taskId}`) !== expectedSeq)
        return false
      const current = getTaskById(taskId)
      if (!current || current.value.status !== 'completed')
        return false
      const nextValue = buildUpdatedTaskValue(current.value, { status: previousStatus })
      return await commitMutation(current.id, 'task', current.version, nextValue, targetUid, targetEpoch)
    })
    return Boolean(committed)
  }

  async function toggleTaskComplete(taskId: string): Promise<boolean> {
    const committed = await serializeRecordOp(taskId, async (targetUid, targetEpoch) => {
      const current = getTaskById(taskId)
      if (!current)
        return false
      const nextStatus: TodoStatus = current.value.status === 'completed'
        ? 'notStarted'
        : 'completed'
      const nextValue = buildUpdatedTaskValue(current.value, { status: nextStatus })
      return await commitMutation(current.id, 'task', current.version, nextValue, targetUid, targetEpoch)
    })
    return Boolean(committed)
  }

  async function toggleTaskImportant(taskId: string): Promise<boolean> {
    const committed = await serializeRecordOp(taskId, async (targetUid, targetEpoch) => {
      const current = getTaskById(taskId)
      if (!current)
        return false
      const nextValue = buildUpdatedTaskValue(current.value, {
        importance: current.value.importance === 'high'
          ? 'normal'
          : 'high',
      })
      return await commitMutation(current.id, 'task', current.version, nextValue, targetUid, targetEpoch)
    })
    return Boolean(committed)
  }

  async function addChecklistItem(taskId: string, displayName: string): Promise<boolean> {
    const trimmed = displayName.trim()
    if (!trimmed)
      return false
    const committed = await serializeRecordOp(taskId, async (targetUid, targetEpoch) => {
      const current = getTaskById(taskId)
      if (!current)
        return false
      const items: TodoChecklistItem[] = [
        ...(current.value.checklistItems ?? []),
        {
          id: crypto.randomUUID(),
          displayName: trimmed,
          isChecked: false,
        },
      ]
      const nextValue = buildUpdatedTaskValue(current.value, { checklistItems: items })
      return await commitMutation(current.id, 'task', current.version, nextValue, targetUid, targetEpoch)
    })
    return Boolean(committed)
  }

  function resolveChecklistIndex(items: TodoChecklistItem[], selector: ChecklistItemSelector): number {
    if (typeof selector === 'number') {
      return selector >= 0 && selector < items.length
        ? selector
        : -1
    }
    if (selector.id)
      return items.findIndex(item => item.id === selector.id)

    const targetOccurrence = selector.occurrence ?? 0
    let seen = 0
    for (let idx = 0; idx < items.length; idx++) {
      const item = items[idx]
      if (!item.id && item.displayName === selector.displayName) {
        if (seen === targetOccurrence)
          return idx
        seen++
      }
    }
    return -1
  }

  async function toggleChecklistItem(taskId: string, selector: ChecklistItemSelector): Promise<boolean> {
    const committed = await serializeRecordOp(taskId, async (targetUid, targetEpoch) => {
      const current = getTaskById(taskId)
      const list = current?.value.checklistItems
      if (!current || !list)
        return false
      const index = resolveChecklistIndex(list, selector)
      if (index === -1)
        return false
      const items = list.map((item, idx) =>
        idx === index
          ? { ...item, isChecked: !item.isChecked }
          : item,
      )
      const nextValue = buildUpdatedTaskValue(current.value, { checklistItems: items })
      return await commitMutation(current.id, 'task', current.version, nextValue, targetUid, targetEpoch)
    })
    return Boolean(committed)
  }

  async function removeChecklistItem(taskId: string, selector: ChecklistItemSelector): Promise<boolean> {
    const committed = await serializeRecordOp(taskId, async (targetUid, targetEpoch) => {
      const current = getTaskById(taskId)
      const list = current?.value.checklistItems
      if (!current || !list)
        return false
      const index = resolveChecklistIndex(list, selector)
      if (index === -1)
        return false
      const items = list.filter((_, idx) => idx !== index)
      const nextValue = buildUpdatedTaskValue(current.value, { checklistItems: items })
      return await commitMutation(current.id, 'task', current.version, nextValue, targetUid, targetEpoch)
    })
    return Boolean(committed)
  }

  async function deleteTask(taskId: string): Promise<boolean> {
    const committed = await serializeRecordOp(taskId, async (targetUid, targetEpoch) => {
      const current = getTaskById(taskId)
      if (!current)
        return false
      if (selectedTaskId.value === taskId)
        selectedTaskId.value = null
      return await commitMutation(current.id, 'task', current.version, null, targetUid, targetEpoch)
    })
    return Boolean(committed)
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
    if (!trimmed)
      return
    await serializeRecordOp(listId, async (targetUid, targetEpoch) => {
      const current = getListById(listId)
      if (!current)
        return
      await commitMutation(current.id, 'list', current.version, { title: trimmed }, targetUid, targetEpoch)
    })
  }

  async function deleteList(listId: string) {
    await serializeRecordOp(listId, async (targetUid, targetEpoch) => {
      const current = getListById(listId)
      if (!current)
        return
      const hasTasks = tasks.value.some(t => t.value.listId === listId)
      if (hasTasks) {
        pushNotice({ kind: 'conflict', message: '请先移动或删除该清单下的待办，再删除清单。' })
        return
      }
      if (activeNav.value.type === 'list' && activeNav.value.listId === listId)
        activeNav.value = { type: 'smart', key: 'inbox' }
      await commitMutation(current.id, 'list', current.version, null, targetUid, targetEpoch)
    })
  }

  async function exportJson(): Promise<TodoExportSnapshot> {
    const auth = getAuth()
    return engine.exportSnapshot(activeUid.value, canSyncRemotely(), auth.sessionId ?? undefined)
  }

  return {
    activeUid,
    loading,
    loadError,
    initialized,
    syncing,
    pendingCount,
    lastSyncedAt,
    activeNav,
    sortMode,
    todayKey,
    nowMs,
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
    plannedGroups,
    viewProgress,
    selectedTask,
    currentHeading,
    configureDeps,
    refreshFromStorage,
    switchPartition,
    retryLoadPartition,
    syncNow,
    createTask,
    updateTask,
    completeTask,
    undoCompleteTask,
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
