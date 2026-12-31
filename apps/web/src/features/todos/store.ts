import type { PlannedHorizonBucket } from './date-utils'
import type { GroupStorage } from './group-storage'
import type { MyDayDisplayStrategy } from './myday-strategy'
import type { SidebarItem, SidebarKey, SidebarOrder, SidebarTarget } from './sidebar-order'
import type { StartupViewOption } from './startup-view'
import type { AuthReauthReason, AuthStatus } from '@/features/auth'
import type {
  CompletedCleanupMode,
  CompletedCleanupResponse,
  EnqueueMutationInput,
  ImportMutationItem,
  LocalListGroup,
  SyncEngine,
  SyncNotice,
  TagFilter,
  TaskUpdatePatch,
  TodoChecklistItem,
  TodoDateTime,
  TodoExportSnapshot,
  TodoListGroupRef,
  TodoListValue,
  TodoRecord,
  TodoRecurrence,
  TodoStatus,
  TodoStorage,
  TodoTaskValue,
} from '@/features/sync'
import { defineStore } from 'pinia'
import { computed, ref, shallowRef, watch } from 'vue'
import { getDeploymentStorageSuffix, getTodoConfig } from '@/config/env'
import { formatReauthReasonMessage, ReauthRequiredError, sharedTokenManager } from '@/features/auth'
import { playCompletionSound, unlockCompletionSound } from '@/features/completion-sound'
import {
  buildUpdatedTaskValue,
  computeNextOccurrence,
  createDefaultStorage,
  createSyncEngine,
  createTodoApiClient,
  deterministicChecklistStepId,
  deterministicChildMutationId,
  deterministicLegacyAndroidMigrationId,
  deterministicMigrationId,
  deterministicNextTaskId,
  extractDueDateInput,
  extractPlainTextNote,
  extractTagCounts,
  fitsMutationPayloadLimit,
  hasUnpairedSurrogate,
  matchesTagSearch,
  parseReminderDate,
  readTaskTags,
  readTaskValueTags,
  shiftTaskReminders,
  tagLookupKey,
  TodoApiError,
} from '@/features/sync'
import { importedActivity } from '@/features/sync/task-activity'
import { formatDueDateMeta } from './date-utils'
import { createDefaultGroupStorage } from './group-storage'
import {
  loadMyDayDisplayStrategy,
  saveMyDayDisplayStrategy,
} from './myday-strategy'
import { groupKey, listKey, movedSiblings, normalizeSidebarOrder, orderedItems, sidebarSiblings } from './sidebar-order'
import {
  loadLastNavTarget,
  loadStartupViewOption,
  resolveStartupNav,
  saveLastNavTarget,
  saveStartupViewOption,
} from './startup-view'
import { compareAsc, compareTaskByTimestampDesc, parseTimestampMs, sortActiveTasks, useTaskViewPreferences } from './task-view'
import { useToast } from './use-toast'

export type SmartViewKey = 'today' | 'important' | 'planned' | 'inbox' | 'all' | 'completed'
export type { TodoSortMode } from './task-view'
export type SyncOutcome = 'synced' | 'pending' | 'offline' | 'unauthenticated' | 'reauth_required' | 'conflict' | 'error' | 'aborted'
export type ChecklistItemSelector = number | { id?: string, displayName: string, occurrence?: number, wasUniqueId?: boolean }

export interface TodoFilterTarget {
  type: 'smart'
  key: SmartViewKey
}

export interface TodoListTarget {
  type: 'list'
  listId: string
}

export interface TodoSharedListTarget {
  type: 'shared'
  listId: string
}

export type ActiveNavTarget = TodoFilterTarget | TodoListTarget | TodoSharedListTarget

export interface TodoListItem {
  id: string
  version: number
  title: string
  group: TodoListGroupRef | null
  value: TodoListValue
  createdAt: string | null
  updatedAt: string
}

export interface TodoListGroupView {
  id: string
  name: string
  order: number
  isExpanded: boolean
  lists: TodoListItem[]
  openTaskCount: number
}

export interface TodoTaskItem {
  id: string
  version: number
  value: TodoTaskValue
  createdAt: string | null
  updatedAt: string
  lastActivityAt?: string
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

export type ImportRecordInput
  = | { id: string, kind: 'list', value: TodoListValue, createdAt?: string | null, updatedAt?: string | null }
    | { id: string, kind: 'task', value: TodoTaskValue, createdAt?: string | null, updatedAt?: string | null, lastActivityAt?: string | null }

export interface ImportCommitResult {
  importedLists: number
  importedTasks: number
  skipped: number
  aborted: boolean
  error?: string
  importedIds: string[]
  syncPromise?: Promise<SyncOutcome> | null
}

export interface ImportRecordsOptions {
  expectedUid?: string
  expectedSessionId?: string | null
  signal?: AbortSignal
  onProgress?: (done: number, total: number) => void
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
  groupStorage?: GroupStorage
  syncEngine?: SyncEngine
  cleanupCompletedTasks?: (body: { mode: CompletedCleanupMode, olderThanDays?: number | null, dryRun?: boolean, limit?: number }, expectedUid?: string, expectedSessionId?: string) => Promise<CompletedCleanupResponse>
  getAuthSnapshot?: () => { status: AuthStatus, uid: string | null, sessionId?: string | null }
  markReauthRequired?: (uid?: string, expectedSessionId?: string, reason?: AuthReauthReason) => void
  isOnline?: () => boolean
}

export interface CompletedCleanupSummary {
  matchedCount: number
  deletedCount: number
  affectedAttachmentCount: number
  isCloud: boolean
}

export function normalizeListGroup(raw: unknown): TodoListGroupRef | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    return null
  const record = raw as { id?: unknown, name?: unknown }
  if (typeof record.id !== 'string' || typeof record.name !== 'string')
    return null
  const id = record.id.trim()
  const name = record.name.trim()
  const idLen = [...id].length
  const nameLen = [...name].length
  if (idLen < 1 || idLen > 128 || nameLen < 1 || nameLen > 512)
    return null
  return { id, name }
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

export const TASK_DRAG_MIME = 'application/x-yunle-task-id'
export const TASK_DRAG_TEXT_PREFIX = 'task:'

export function isTaskInMyDay(task: Pick<TodoTaskValue, 'myDayDate'>, today: string): boolean {
  return typeof task.myDayDate === 'string' && task.myDayDate.trim() === today
}

export function isTaskCompletedOnDate(
  task: Partial<Pick<TodoTaskValue, 'status' | 'completedDateTime'>>,
  today: string,
): boolean {
  if (task.status !== 'completed')
    return false
  const rawDt = task.completedDateTime?.dateTime?.trim()
  if (!rawDt)
    return false
  const normalizedTz = task.completedDateTime?.timeZone?.trim() || 'UTC'
  const parsed = parseReminderDate({ dateTime: rawDt, timeZone: normalizedTz })
  if (!parsed)
    return false
  return formatLocalDateKey(parsed) === today
}

export function isTaskInTodayView(
  task: Pick<TodoTaskValue, 'myDayDate' | 'dueDateTime'> & Partial<Pick<TodoTaskValue, 'status' | 'completedDateTime'>>,
  today: string,
  strategy: MyDayDisplayStrategy = 'includeOverdue',
): boolean {
  if (isTaskInMyDay(task, today))
    return true
  if (strategy === 'manualOnly')
    return false
  const dueDateKey = extractDueDateInput(task as TodoTaskValue)
  if (!dueDateKey)
    return false
  if (dueDateKey === today)
    return true
  if (strategy === 'todayOnly')
    return false
  if (dueDateKey < today)
    return task.status !== 'completed' || isTaskCompletedOnDate(task, today)
  return false
}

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
  const storageSuffix = getDeploymentStorageSuffix(getTodoConfig())
  let storage = createDefaultStorage(`yunlefun-todo-v1${storageSuffix}`)
  let groupStorage = createDefaultGroupStorage(`yunlefun-todo${storageSuffix}:groups:`)
  let engine = createDefaultSyncEngine(storage)
  let inFlightSync: Promise<SyncOutcome> | null = null
  let partitionEpoch = 0
  const recordOpQueue = new Map<string, Promise<unknown>>()
  const taskMutationSeq = new Map<string, number>()

  const activeUid = ref<string>(GUEST_PARTITION)
  const recordsMap = shallowRef<Map<string, TodoRecord>>(new Map())
  const localGroups = ref<LocalListGroup[]>([])
  const sidebarOrder = shallowRef<SidebarOrder>({})
  const pendingCount = ref(0)
  const guestMigratableCount = ref(0)
  const guestMigratableListCount = ref(0)
  const guestMigratableTaskCount = ref(0)
  const lastSyncedAt = ref<number | null>(null)
  const syncing = ref(false)
  const loading = ref(false)
  const loadError = ref<string | null>(null)
  const initialized = ref(false)
  const startupView = ref<StartupViewOption>(loadStartupViewOption())
  const myDayDisplayStrategy = ref<MyDayDisplayStrategy>(loadMyDayDisplayStrategy())
  const draggingTaskId = ref<string | null>(null)
  const pendingStartupSharedListId = ref<string | null>(null)
  const navigationRevision = ref(0)
  let restoringStartupNav = false
  let navTouchedSinceSwitch = false

  function lastViewScopeKey(uid: string): string {
    return `${storageSuffix || ':official'}:${uid}`
  }

  function setStartupView(option: StartupViewOption) {
    startupView.value = option
    saveStartupViewOption(option)
  }

  function setMyDayDisplayStrategy(strategy: MyDayDisplayStrategy) {
    myDayDisplayStrategy.value = strategy
    saveMyDayDisplayStrategy(strategy)
  }

  function clearPendingStartupSharedList() {
    pendingStartupSharedListId.value = null
  }

  const activeNav = ref<ActiveNavTarget>(
    startupView.value === 'last'
      ? { type: 'smart', key: 'today' }
      : { type: 'smart', key: startupView.value },
  )
  const todayKey = ref(formatLocalDateKey())
  const nowMs = ref(Date.now())
  const selectedTaskId = ref<string | null>(null)
  const searchQuery = ref('')
  const tagFilter = ref<TagFilter>({ kind: 'all' })
  const selectedTag = computed<string | null>({
    get: () => (tagFilter.value.kind === 'tag'
      ? tagFilter.value.tag
      : null),
    set: (val) => {
      const clean = val?.trim() ?? ''
      tagFilter.value = clean
        ? { kind: 'tag', tag: clean }
        : { kind: 'all' }
    },
  })
  watch(
    [
      () => JSON.stringify(activeNav.value),
      activeUid,
    ],
    () => {
      tagFilter.value = { kind: 'all' }
    },
  )

  watch(
    () => JSON.stringify(activeNav.value),
    () => {
      if (restoringStartupNav)
        return
      navigationRevision.value++
      if (!initialized.value) {
        navTouchedSinceSwitch = true
        return
      }
      if (
        pendingStartupSharedListId.value
        && !(activeNav.value.type === 'shared' && activeNav.value.listId === pendingStartupSharedListId.value)
      ) {
        pendingStartupSharedListId.value = null
      }
      saveLastNavTarget(lastViewScopeKey(activeUid.value), activeNav.value)
    },
    { flush: 'sync' },
  )
  const notices = ref<SyncNotice[]>([])
  const lastSyncNotices = shallowRef<SyncNotice[]>([])
  const lastSyncOutcomes = shallowRef<Map<string, 'confirmed' | 'rejected' | 'conflict'>>(new Map())
  const deferredTaskErrors = shallowRef<Map<string, string>>(new Map())

  function getAuth() {
    return deps.getAuthSnapshot
      ? deps.getAuthSnapshot()
      : sharedTokenManager.getSnapshot()
  }

  function isLocalOnlyMode(uid = activeUid.value) {
    return uid === GUEST_PARTITION
  }

  function canSyncRemotely() {
    const auth = getAuth()
    return !isLocalOnlyMode() && auth.status === 'authenticated' && auth.uid === activeUid.value
  }

  function configureDeps(custom: CreateTodoStoreDeps) {
    deps = custom
    if (custom.storage)
      storage = custom.storage
    if (custom.groupStorage)
      groupStorage = custom.groupStorage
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
      lastActivityAt: record.lastActivityAt,
      createdAt: record.createdAt ?? null,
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
      group: normalizeListGroup(value.group),
      value,
      createdAt: record.createdAt ?? null,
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
          group: normalizeListGroup(value.group),
          value,
          createdAt: record.createdAt ?? null,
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
          lastActivityAt: record.lastActivityAt,
          createdAt: record.createdAt ?? null,
          updatedAt: record.updatedAt,
        })
      }
    }
    return items.sort((a, b) => compareTaskByTimestampDesc(a, b, a.updatedAt, b.updatedAt))
  })

  const listTitleMap = computed(() => new Map(lists.value.map(item => [item.id, item.title])))

  const smartCounts = computed<Record<SmartViewKey, number>>(() => {
    let today = 0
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
      if (isTaskInTodayView(task.value, todayKey.value, myDayDisplayStrategy.value))
        today++
      if (!task.value.listId)
        inbox++
      if (task.value.importance === 'high')
        important++
      if (task.value.dueDateTime?.dateTime)
        planned++
    }

    return {
      today,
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

  const sidebarItems = computed<SidebarItem[]>(() => {
    const groupedLists = new Map<string, TodoListItem[]>()
    for (const list of lists.value) {
      if (!list.group)
        continue
      const members = groupedLists.get(list.group.id)
      if (members)
        members.push(list)
      else
        groupedLists.set(list.group.id, [list])
    }

    const groups = [...localGroups.value]
      .sort((a, b) => a.order - b.order)
      .map((group) => {
        const members = groupedLists.get(group.id) ?? []
        let openTaskCount = 0
        for (const list of members)
          openTaskCount += listTaskCounts.value.get(list.id) ?? 0
        return {
          id: group.id,
          name: group.name,
          order: group.order,
          isExpanded: group.isExpanded,
          lists: orderedItems(members, sidebarOrder.value[groupKey(group.id)], list => listKey(list.id)),
          openTaskCount,
        }
      })
    const knownGroupIds = new Set(groups.map(group => group.id))
    const roots: SidebarItem[] = groups.map(group => ({
      key: groupKey(group.id),
      group,
    }))
    for (const list of lists.value) {
      if (!list.group || !knownGroupIds.has(list.group.id)) {
        roots.push({
          key: listKey(list.id),
          list,
        })
      }
    }
    return orderedItems(roots, sidebarOrder.value.root, item => item.key)
  })

  const listGroups = computed<TodoListGroupView[]>(() => sidebarItems.value.flatMap(item => item.group
    ? [item.group]
    : []))
  const ungroupedLists = computed<TodoListItem[]>(() => sidebarItems.value.flatMap(item => item.list
    ? [item.list]
    : []))

  const availableTags = computed(() => {
    return extractTagCounts(tasks.value.map(task => task.value)).map(entry => entry.label)
  })

  const currentViewTasksBeforeTag = computed(() => {
    const query = searchQuery.value.trim().toLowerCase()
    const nav = activeNav.value

    return tasks.value.filter((task) => {
      if (query) {
        const titleMatch = task.value.title.toLowerCase().includes(query)
        const listName = task.value.listId
          ? (listTitleMap.value.get(task.value.listId) ?? '').toLowerCase()
          : ''
        const bodyMatch = getSearchableNoteText(task.value).includes(query)
        const checklistMatch = Array.isArray(task.value.checklistItems)
          && task.value.checklistItems.some(
            item => typeof item?.displayName === 'string' && item.displayName.toLowerCase().includes(query),
          )
        const tagMatch = matchesTagSearch(readTaskValueTags(task.value), query)
        if (!titleMatch && !listName.includes(query) && !bodyMatch && !checklistMatch && !tagMatch)
          return false
      }

      if (nav.type === 'list')
        return task.value.listId === nav.listId
      if (nav.type !== 'smart')
        return false

      switch (nav.key) {
        case 'today':
          return isTaskInTodayView(task.value, todayKey.value, myDayDisplayStrategy.value)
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

  const currentViewTags = computed(() => {
    return extractTagCounts(currentViewTasksBeforeTag.value.map(task => task.value))
  })

  const uncategorizedCount = computed(() => {
    return currentViewTasksBeforeTag.value.filter(task => (
      task.value.status !== 'completed'
      && readTaskValueTags(task.value).length === 0
    )).length
  })

  const currentNavViewKey = computed(() => {
    const nav = activeNav.value
    if (nav.type === 'list')
      return `list:${nav.listId}`
    if (nav.type === 'shared')
      return `shared:${nav.listId}`
    return `smart:${nav.key}`
  })

  watch(currentNavViewKey, () => {
    selectedTaskId.value = null
  }, { flush: 'sync' })

  const { sortMode, ignoreOrganizing, currentViewMode, setViewMode } = useTaskViewPreferences(
    () => lastViewScopeKey(activeUid.value),
    () => currentNavViewKey.value,
    false,
  )

  const filteredTasks = computed(() => {
    const filter = tagFilter.value
    if (filter.kind === 'all')
      return currentViewTasksBeforeTag.value
    if (filter.kind === 'uncategorized') {
      return currentViewTasksBeforeTag.value.filter(task => readTaskValueTags(task.value).length === 0)
    }
    const tagKey = tagLookupKey(filter.tag)
    if (!tagKey)
      return currentViewTasksBeforeTag.value
    return currentViewTasksBeforeTag.value.filter((task) => {
      const taskTags = readTaskValueTags(task.value)
      return taskTags.some(tag => tagLookupKey(tag) === tagKey)
    })
  })

  const activeTasks = computed(() => {
    if (activeNav.value.type === 'smart' && activeNav.value.key === 'completed')
      return []
    const active = filteredTasks.value.filter(task => task.value.status !== 'completed')
    if (sortMode.value === 'updated' && !ignoreOrganizing.value)
      return active
    return sortActiveTasks(active, sortMode.value, ignoreOrganizing.value)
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

  const myDaySuggestions = computed(() => {
    const candidates = tasks.value.filter(
      task => task.value.status !== 'completed' && !isTaskInTodayView(task.value, todayKey.value, myDayDisplayStrategy.value),
    )
    const important = candidates.filter(task => task.value.importance === 'high')
    const upcoming = candidates
      .filter(task => task.value.importance !== 'high' && Boolean(extractDueDateInput(task.value)))
      .sort((a, b) => compareAsc(extractDueDateInput(a.value), extractDueDateInput(b.value)))
    const recent = candidates
      .filter(task => task.value.importance !== 'high' && !extractDueDateInput(task.value))
      .slice(0, 15)

    return {
      important,
      upcoming,
      recent,
      total: candidates.length,
    }
  })

  const currentHeading = computed(() => {
    const nav = activeNav.value
    if (nav.type === 'list')
      return listTitleMap.value.get(nav.listId) ?? '清单'
    if (nav.type !== 'smart')
      return '共享清单'
    switch (nav.key) {
      case 'today':
        return '我的一天'
      case 'inbox':
        return '收集箱'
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

  function getLiveTodayKey(): string {
    const live = formatLocalDateKey()
    if (live !== todayKey.value)
      todayKey.value = live
    nowMs.value = Date.now()
    return live
  }

  function refreshTodayKey() {
    getLiveTodayKey()
  }

  function dismissNotice(id: string) {
    notices.value = notices.value.filter(item => item.id !== id)
  }

  function resolveGroupMembersFromRecords(records: Iterable<TodoRecord>): Map<string, { name: string, updatedAt: string, listId: string }> {
    const observed = new Map<string, { name: string, updatedAt: string, listId: string }>()
    for (const record of records) {
      if (record.kind !== 'list' || record.deletedAt !== null || !record.value)
        continue
      const group = normalizeListGroup((record.value as TodoListValue).group)
      if (!group)
        continue

      const existing = observed.get(group.id)
      if (!existing
        || record.updatedAt > existing.updatedAt
        || (record.updatedAt === existing.updatedAt && record.id < existing.listId)) {
        observed.set(group.id, {
          name: group.name,
          updatedAt: record.updatedAt,
          listId: record.id,
        })
      }
    }
    return observed
  }

  function reconcileGroupsFromLists(options: { authoritative: boolean, uid?: string, epoch?: number }) {
    const targetUid = options.uid ?? activeUid.value
    if (options.epoch !== undefined && (partitionEpoch !== options.epoch || activeUid.value !== targetUid))
      return

    const observed = resolveGroupMembersFromRecords(recordsMap.value.values())
    const isRemoteUid = !isLocalOnlyMode(targetUid)
    const canPrune = options.authoritative && isRemoteUid && pendingCount.value === 0

    localGroups.value = groupStorage.updateGroups(targetUid, (current) => {
      const next: LocalListGroup[] = []
      const seen = new Set<string>()

      for (const existing of current) {
        const remote = observed.get(existing.id)
        if (remote) {
          seen.add(existing.id)
          next.push({
            ...existing,
            name: remote.name,
            synced: existing.synced || (options.authoritative && isRemoteUid),
          })
        }
        else if (!canPrune || existing.synced !== true) {
          seen.add(existing.id)
          next.push(existing)
        }
      }

      const added = [
        ...observed.entries(),
      ]
        .filter(([id]) => !seen.has(id))
        .sort((a, b) => a[1].name.localeCompare(b[1].name, 'zh-CN') || a[0].localeCompare(b[0]))

      for (const [id, info] of added) {
        next.push({
          id,
          name: info.name,
          order: next.length,
          isExpanded: true,
          ...(options.authoritative && isRemoteUid
            ? { synced: true }
            : {}),
        })
      }

      return next.map((group, index) => ({
        ...group,
        order: index,
      }))
    })
  }

  function subscribeExternalGroupChanges(): () => void {
    if (!groupStorage.subscribe)
      return () => {}
    return groupStorage.subscribe((uid) => {
      if (uid !== activeUid.value)
        return
      localGroups.value = groupStorage.loadGroups(uid)
      sidebarOrder.value = groupStorage.loadOrder(uid)
      reconcileGroupsFromLists({ authoritative: false, uid, epoch: partitionEpoch })
    })
  }

  const migrationIdCache = new Map<string, Promise<string>>()
  const MAX_MIGRATION_ID_CACHE = 2000

  function getCachedMigrationId(expectedUid: string, sourceId: string): Promise<string> {
    const cacheKey = `${expectedUid}\0${sourceId}`
    const existing = migrationIdCache.get(cacheKey)
    if (existing)
      return existing
    if (migrationIdCache.size >= MAX_MIGRATION_ID_CACHE) {
      const oldestKey = migrationIdCache.keys().next().value
      if (oldestKey !== undefined)
        migrationIdCache.delete(oldestKey)
    }
    const promise = deterministicMigrationId(expectedUid, sourceId).catch((error) => {
      migrationIdCache.delete(cacheKey)
      throw error
    })
    migrationIdCache.set(cacheKey, promise)
    return promise
  }

  async function refreshGuestMigratableCount(expectedUid = activeUid.value, expectedEpoch = partitionEpoch) {
    if (expectedUid === GUEST_PARTITION) {
      if (activeUid.value === expectedUid && partitionEpoch === expectedEpoch) {
        guestMigratableListCount.value = 0
        guestMigratableTaskCount.value = 0
        guestMigratableCount.value = 0
      }
      return
    }
    try {
      const guestRecords = await storage.listRecords(GUEST_PARTITION)
      if (activeUid.value !== expectedUid || partitionEpoch !== expectedEpoch)
        return
      const eligible = guestRecords.filter(
        rec => rec.deletedAt === null && Boolean(rec.value) && (rec.kind === 'list' || rec.kind === 'task'),
      )
      if (!eligible.length) {
        guestMigratableListCount.value = 0
        guestMigratableTaskCount.value = 0
        guestMigratableCount.value = 0
        return
      }
      const destIds = await Promise.all(
        eligible.map(rec => getCachedMigrationId(expectedUid, rec.id)),
      )
      if (activeUid.value !== expectedUid || partitionEpoch !== expectedEpoch)
        return
      let listCount = 0
      let taskCount = 0
      for (let i = 0; i < eligible.length; i += 1) {
        const rec = eligible[i]
        const destId = destIds[i]
        const legacyAndroidId = deterministicLegacyAndroidMigrationId(expectedUid, rec.id)
        if (!recordsMap.value.has(destId) && !recordsMap.value.has(legacyAndroidId)) {
          if (rec.kind === 'list')
            listCount += 1
          else
            taskCount += 1
        }
      }
      guestMigratableListCount.value = listCount
      guestMigratableTaskCount.value = taskCount
      guestMigratableCount.value = listCount + taskCount
    }
    catch {
      // Ignore transient guest storage read errors when computing badge count.
    }
  }

  async function refreshFromStorage(expectedEpoch = partitionEpoch, expectedUid = activeUid.value) {
    const loaded = await engine.loadPartition(expectedUid)
    if (partitionEpoch !== expectedEpoch || activeUid.value !== expectedUid)
      return
    recordsMap.value = new Map(loaded.records.map(record => [record.id, record]))
    const nextDeferred = new Map<string, string>()
    for (const mutation of loaded.mutations) {
      if (mutation.kind === 'task' && mutation.version === 0 && mutation.lastError?.trim())
        nextDeferred.set(mutation.id, mutation.lastError.trim())
    }
    deferredTaskErrors.value = nextDeferred
    pendingCount.value = loaded.mutations.length
    lastSyncedAt.value = loaded.meta.lastSyncedAt
    reconcileGroupsFromLists({ authoritative: false, uid: expectedUid, epoch: expectedEpoch })
    await refreshGuestMigratableCount(expectedUid, expectedEpoch)
  }

  async function applyServerRecord(record: TodoRecord, expectedUid = activeUid.value) {
    if (activeUid.value !== expectedUid)
      return
    await storage.putRecords(expectedUid, [record])
    if (activeUid.value !== expectedUid)
      return
    const next = new Map(recordsMap.value)
    next.set(record.id, record)
    recordsMap.value = next
    reconcileGroupsFromLists({ authoritative: false, uid: expectedUid })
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
    localGroups.value = groupStorage.loadGroups(nextUid)
    sidebarOrder.value = groupStorage.loadOrder(nextUid)
    pendingCount.value = 0
    guestMigratableListCount.value = 0
    guestMigratableTaskCount.value = 0
    guestMigratableCount.value = 0
    lastSyncedAt.value = null
    selectedTaskId.value = null
    tagFilter.value = { kind: 'all' }
    notices.value = []
    lastSyncNotices.value = []
    lastSyncOutcomes.value = new Map()
    deferredTaskErrors.value = new Map()
    restoringStartupNav = true
    navTouchedSinceSwitch = false
    pendingStartupSharedListId.value = null
    const option = startupView.value
    const savedLast = loadLastNavTarget(lastViewScopeKey(nextUid))
    if (option !== 'last') {
      activeNav.value = { type: 'smart', key: option }
    }
    else if (savedLast?.type === 'smart') {
      activeNav.value = savedLast
    }
    else {
      activeNav.value = { type: 'smart', key: 'today' }
    }
    restoringStartupNav = false

    try {
      await refreshFromStorage(currentEpoch, nextUid)
      if (partitionEpoch !== currentEpoch || activeUid.value !== nextUid)
        return
      if (!navTouchedSinceSwitch) {
        const resolved = resolveStartupNav({
          option,
          lastNav: savedLast,
          validListIds: new Set(lists.value.map(item => item.id)),
          isAuthenticated: canSyncRemotely(),
        })
        restoringStartupNav = true
        activeNav.value = resolved.nav
        pendingStartupSharedListId.value = resolved.pendingSharedListId
        restoringStartupNav = false
      }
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
      const runNotices: SyncNotice[] = []
      const runOutcomes = new Map<string, 'confirmed' | 'rejected' | 'conflict'>()
      const seenNoticeIds = new Set<string>()
      lastSyncNotices.value = []
      lastSyncOutcomes.value = new Map()

      function recordRunNotice(notice: SyncNotice) {
        if (seenNoticeIds.has(notice.id))
          return
        seenNoticeIds.add(notice.id)
        runNotices.push(notice)
        lastSyncNotices.value = [
          ...runNotices,
        ]
        if (isSameSession())
          pushNotice(notice)
      }

      try {
        let hasErrorNotice = false
        let hasConflictNotice = false

        for (let pass = 0; pass < 2; pass++) {
          const sent = groupStorage.loadMeta(targetUid)
          const order = sent.token || sent.revision === undefined
            ? groupStorage.loadOrder(targetUid)
            : {}
          if (!order.root?.length && sent.revision === undefined && localGroups.value.length > 1)
            order.root = localGroups.value.map(g => groupKey(g.id))
          const live = new Set<string>(Object.values(order).flat())
          const moved = new Set((sent.moved ?? []).filter(key => live.has(key)))
          const edit = live.size && (sent.token || sent.revision === undefined)
            ? {
                order: sent.revision && moved.size
                  ? Object.fromEntries(Object.entries(order).filter(([,items]) => items.some(key => moved.has(key))))
                  : order,
                token: sent.token ?? crypto.randomUUID(),
                moved: [...moved],
              }
            : undefined
          const result = await engine.syncPartition(targetUid, targetSessionId, {
            sidebar: { revision: sent.revision ?? 0, edit },
            onSidebar(remote) {
              if (!isSameSession())
                return
              const current = groupStorage.loadMeta(targetUid)
              if (current.token !== sent.token || current.revision !== sent.revision)
                return
              sidebarOrder.value = normalizeSidebarOrder(remote.order)
              groupStorage.saveOrder(targetUid, sidebarOrder.value, { revision: remote.revision })
            },
            onNotice(notice) {
              recordRunNotice(notice)
              if (notice.kind === 'error')
                hasErrorNotice = true
              else if (notice.kind === 'conflict')
                hasConflictNotice = true
            },
            onMutationOutcome(outcome) {
              runOutcomes.set(outcome.id, outcome.status)
              lastSyncOutcomes.value = new Map(runOutcomes)
            },
          })
          if (!isSameSession())
            return 'aborted'

          await refreshFromStorage(targetEpoch, targetUid)
          if (!isSameSession())
            return 'aborted'

          for (const notice of result.notices) {
            recordRunNotice(notice)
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
        reconcileGroupsFromLists({ authoritative: true, uid: targetUid, epoch: targetEpoch })
        return 'synced'
      }
      catch (error) {
        if (partitionEpoch === targetEpoch && activeUid.value === targetUid)
          await refreshFromStorage(targetEpoch, targetUid).catch(() => {})

        if (error instanceof ReauthRequiredError) {
          if (deps.markReauthRequired)
            deps.markReauthRequired(targetUid, targetSessionId, error.reason)
          else
            sharedTokenManager.markReauthRequired(targetUid, targetSessionId, error.reason)
          return 'reauth_required'
        }
        if (!isSameSession())
          return 'aborted'
        if (error instanceof TodoApiError && error.status === 403) {
          recordRunNotice({
            id: crypto.randomUUID(),
            kind: 'error',
            message: '账号权限受限或尚未加入允许名单，本地待发更改已保留。',
          })
          return 'error'
        }
        recordRunNotice({
          id: crypto.randomUUID(),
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

  function withActiveTask<T>(
    persisted: TodoRecord | null,
    fn: (task: TodoTaskValue) => T | undefined,
  ): T | undefined {
    if (!persisted || persisted.kind !== 'task' || persisted.deletedAt !== null || !persisted.value)
      return undefined
    return fn(persisted.value as TodoTaskValue)
  }

  function withActiveList<T>(
    persisted: TodoRecord | null,
    fn: (list: TodoListValue) => T | undefined,
  ): T | undefined {
    if (!persisted || persisted.kind !== 'list' || persisted.deletedAt !== null || !persisted.value)
      return undefined
    return fn(persisted.value as TodoListValue)
  }

  async function commitMutationDetailed(
    id: string,
    kind: 'list' | 'task',
    expectedVersion: number,
    value: TodoListValue | TodoTaskValue | null,
    targetUid = activeUid.value,
    targetEpoch = partitionEpoch,
    buildValue?: (persisted: TodoRecord | null) => TodoListValue | TodoTaskValue | null | undefined,
    options?: {
      removeGroup?: boolean
      deferSync?: boolean
      deferPublish?: boolean
      dependsOnMutationId?: string
      requireActiveListId?: string
    },
  ): Promise<{ ok: boolean, record?: TodoRecord, mutationId?: string, localOnly?: boolean, seq?: number }> {
    const localOnly = targetUid === GUEST_PARTITION
    const removeGroupFlag = options?.removeGroup === true
      ? { removeGroup: true }
      : {}
    const dependsOnFlag = options?.dependsOnMutationId && !localOnly
      ? { dependsOnMutationId: options.dependsOnMutationId }
      : {}
    const requireActiveListFlag = options?.requireActiveListId
      ? { requireActiveListId: options.requireActiveListId }
      : {}
    const input = buildValue
      ? {
          id,
          kind,
          expectedVersion,
          buildValue,
          ...removeGroupFlag,
          ...dependsOnFlag,
          ...requireActiveListFlag,
        }
      : {
          id,
          kind,
          expectedVersion,
          value,
          ...removeGroupFlag,
          ...dependsOnFlag,
          ...requireActiveListFlag,
        }
    const res = options?.requireActiveListId
      ? (await engine.enqueueMutationBatch(targetUid, [input], { localOnly }))[0] ?? { record: null, mutation: null, skipped: true as const }
      : await engine.enqueueMutation(targetUid, input, { localOnly })
    if (res.skipped)
      return { ok: false }
    const { record, mutation } = res
    if (partitionEpoch !== targetEpoch || activeUid.value !== targetUid)
      return { ok: false }
    let seq: number | undefined
    if (kind === 'task') {
      const seqKey = `${targetUid}:${record.id}`
      seq = (taskMutationSeq.get(seqKey) ?? 0) + 1
      taskMutationSeq.set(seqKey, seq)
    }
    if (!options?.deferPublish) {
      const next = new Map(recordsMap.value)
      next.set(record.id, record)
      recordsMap.value = next
      if (!localOnly)
        pendingCount.value += 1
      if (kind === 'list')
        reconcileGroupsFromLists({ authoritative: false, uid: targetUid, epoch: targetEpoch })
    }
    if (!options?.deferSync && !options?.deferPublish && canSyncRemotely())
      void syncNow()
    return {
      ok: true,
      record,
      localOnly,
      ...(seq !== undefined
        ? { seq }
        : {}),
      mutationId: localOnly
        ? undefined
        : mutation.mutationId,
    }
  }

  function publishDeferredBatch(
    stagedRecords: Map<string, { record: TodoRecord, seq: number }>,
    pendingDelta: number,
    targetUid: string,
    targetEpoch: number,
  ) {
    if (!stagedRecords.size)
      return
    if (partitionEpoch !== targetEpoch || activeUid.value !== targetUid)
      return
    const next = new Map(recordsMap.value)
    let hasListChange = false
    for (const [id, entry] of stagedRecords) {
      if (entry.record.kind === 'task' && (taskMutationSeq.get(`${targetUid}:${id}`) ?? 0) !== entry.seq)
        continue
      next.set(id, entry.record)
      if (entry.record.kind === 'list')
        hasListChange = true
    }
    recordsMap.value = next
    if (pendingDelta > 0)
      pendingCount.value += pendingDelta
    if (hasListChange)
      reconcileGroupsFromLists({ authoritative: false, uid: targetUid, epoch: targetEpoch })
    if (canSyncRemotely())
      void syncNow()
  }

  async function commitMutation(
    id: string,
    kind: 'list' | 'task',
    expectedVersion: number,
    value: TodoListValue | TodoTaskValue | null,
    targetUid = activeUid.value,
    targetEpoch = partitionEpoch,
    buildValue?: (persisted: TodoRecord | null) => TodoListValue | TodoTaskValue | null | undefined,
    options?: { removeGroup?: boolean, deferSync?: boolean, dependsOnMutationId?: string },
  ): Promise<boolean> {
    const res = await commitMutationDetailed(id, kind, expectedVersion, value, targetUid, targetEpoch, buildValue, options)
    return res.ok
  }

  async function prepareRecurringChild(
    parentId: string,
    completedParentValue: TodoTaskValue,
    targetUid: string,
    targetEpoch: number,
    liveToday: string,
  ): Promise<{ id: string, mutationId: string, value: TodoTaskValue } | null> {
    if (!completedParentValue.recurrence)
      return null

    const currentDueKey = extractDueDateInput(completedParentValue) || null
    const nextOcc = computeNextOccurrence(currentDueKey, completedParentValue.recurrence, liveToday)
    if (!nextOcc)
      return null

    let chosenId: string | null = null
    let chosenAttempt = 0
    for (let attempt = 0; attempt < 64; attempt++) {
      if (partitionEpoch !== targetEpoch || activeUid.value !== targetUid)
        return null
      const candidateId = await deterministicNextTaskId(parentId, nextOcc.dueDateKey, attempt)
      const existing = (await storage.getRecord?.(targetUid, candidateId)) ?? recordsMap.value.get(candidateId) ?? null
      if (!existing) {
        chosenId = candidateId
        chosenAttempt = attempt
        break
      }
      if (existing.deletedAt === null && existing.value !== null)
        break
    }

    if (!chosenId || partitionEpoch !== targetEpoch || activeUid.value !== targetUid)
      return null

    const childValue = JSON.parse(JSON.stringify(completedParentValue)) as TodoTaskValue
    if ('categories' in childValue) {
      if (childValue.tags === undefined) {
        const legacyTags = readTaskValueTags(childValue)
        if (legacyTags.length > 0)
          childValue.tags = legacyTags
      }
      delete (childValue as Record<string, unknown>).categories
    }
    childValue.status = 'notStarted'
    delete childValue.completedDateTime
    delete childValue.myDayDate
    childValue.dueDateTime = {
      dateTime: `${nextOcc.dueDateKey}T00:00:00.0000000`,
      timeZone: 'UTC',
    }
    childValue.recurrence = nextOcc.nextRecurrence

    const shiftedReminders = shiftTaskReminders(completedParentValue, currentDueKey, nextOcc.dueDateKey)
    if (shiftedReminders.isReminderOn && shiftedReminders.reminderDateTime) {
      childValue.reminderDateTime = shiftedReminders.reminderDateTime
      childValue.isReminderOn = true
      if (shiftedReminders.additionalReminders && shiftedReminders.additionalReminders.length > 0)
        childValue.additionalReminders = shiftedReminders.additionalReminders
      else
        delete childValue.additionalReminders
    }
    else {
      delete childValue.reminderDateTime
      delete childValue.isReminderOn
      delete childValue.additionalReminders
    }

    if (Array.isArray(completedParentValue.checklistItems) && completedParentValue.checklistItems.length) {
      const validSteps = completedParentValue.checklistItems.filter(
        item => typeof item?.displayName === 'string' && item.displayName.trim().length > 0,
      )
      if (validSteps.length) {
        childValue.checklistItems = await Promise.all(
          validSteps.map(async (item, idx) => ({
            id: await deterministicChecklistStepId(parentId, nextOcc.dueDateKey, idx),
            displayName: item.displayName.trim(),
            isChecked: false,
          })),
        )
      }
      else {
        delete childValue.checklistItems
      }
    }

    if (!fitsMutationPayloadLimit(childValue))
      return null

    const childMutationId = await deterministicChildMutationId(targetUid, parentId, nextOcc.dueDateKey, chosenAttempt)
    if (partitionEpoch !== targetEpoch || activeUid.value !== targetUid)
      return null

    return {
      id: chosenId,
      mutationId: childMutationId,
      value: childValue,
    }
  }

  function playForCurrentSession(uid: string, sessionId?: string | null) {
    const expectedEpoch = partitionEpoch
    const isCurrent = () => {
      const auth = getAuth()
      return partitionEpoch === expectedEpoch
        && activeUid.value === uid
        && (auth.uid ?? GUEST_PARTITION) === uid
        && auth.sessionId === sessionId
    }
    if (isCurrent())
      playCompletionSound(undefined, { isCurrent })
  }

  async function commitTaskMutationWithRecurrence(
    current: TodoTaskItem,
    targetUid: string,
    targetEpoch: number,
    applyPatch: (task: TodoTaskValue) => TodoTaskValue | undefined,
    options?: { deferPublish?: boolean, deferSync?: boolean, sessionId?: string | null },
  ): Promise<{
    ok: boolean
    record?: TodoRecord
    mutationId?: string
    spawnedChildId?: string
    spawnedChildRecord?: TodoRecord
    localOnly?: boolean
    addedPending?: number
    parentSeq?: number
    childSeq?: number
  }> {
    const sessionId = options?.sessionId !== undefined
      ? options.sessionId
      : getAuth().sessionId
    const localOnly = targetUid === GUEST_PARTITION

    for (let attempt = 0; attempt < 2; attempt++) {
      const persistedParent = (await storage.getRecord?.(targetUid, current.id)) ?? recordsMap.value.get(current.id) ?? null
      if (!persistedParent || persistedParent.kind !== 'task' || persistedParent.deletedAt !== null || !persistedParent.value)
        return { ok: false }

      const parentSnap = persistedParent.value as TodoTaskValue
      const expectedVersion = persistedParent.version
      const expectedUpdatedAt = persistedParent.updatedAt
      const previewNext = applyPatch(parentSnap)
      if (!previewNext)
        return { ok: false }

      const liveToday = getLiveTodayKey()
      const childSpec = parentSnap.status !== 'completed' && previewNext.status === 'completed' && previewNext.recurrence
        ? await prepareRecurringChild(current.id, previewNext, targetUid, targetEpoch, liveToday)
        : null

      if (partitionEpoch !== targetEpoch || activeUid.value !== targetUid)
        return { ok: false }

      let staleRace = false
      const parentMutationId = crypto.randomUUID()
      const batchInputs: EnqueueMutationInput[] = [
        {
          id: current.id,
          kind: 'task',
          expectedVersion,
          mutationId: parentMutationId,
          buildValue: (persisted) => {
            if (!persisted || persisted.kind !== 'task' || persisted.deletedAt !== null || !persisted.value)
              return undefined
            if (persisted.version !== expectedVersion || persisted.updatedAt !== expectedUpdatedAt) {
              staleRace = true
              return undefined
            }
            return applyPatch(persisted.value as TodoTaskValue)
          },
        },
      ]
      if (childSpec) {
        batchInputs.push({
          id: childSpec.id,
          kind: 'task',
          expectedVersion: 0,
          value: childSpec.value,
          createOnly: true,
          mutationId: childSpec.mutationId,
          dependsOnMutationId: parentMutationId,
        })
      }

      const results = await engine.enqueueMutationBatch(targetUid, batchInputs, { localOnly })
      if (partitionEpoch !== targetEpoch || activeUid.value !== targetUid)
        return { ok: false }

      const parentResult = results[0]
      if (!parentResult || parentResult.skipped) {
        if (staleRace && attempt === 0)
          continue
        return { ok: false }
      }

      const childResult = results[1]
      const parentSeq = (taskMutationSeq.get(`${targetUid}:${parentResult.record.id}`) ?? 0) + 1
      taskMutationSeq.set(`${targetUid}:${parentResult.record.id}`, parentSeq)
      let addedPending = localOnly ? 0 : 1
      let spawnedChildId: string | undefined
      let spawnedChildRecord: TodoRecord | undefined
      let childSeq: number | undefined

      if (childResult && !childResult.skipped) {
        childSeq = (taskMutationSeq.get(`${targetUid}:${childResult.record.id}`) ?? 0) + 1
        taskMutationSeq.set(`${targetUid}:${childResult.record.id}`, childSeq)
        if (!localOnly)
          addedPending += 1
        spawnedChildId = childResult.record.id
        spawnedChildRecord = childResult.record
      }

      if (!options?.deferPublish) {
        const nextRecords = new Map(recordsMap.value)
        nextRecords.set(parentResult.record.id, parentResult.record)
        if (spawnedChildRecord)
          nextRecords.set(spawnedChildRecord.id, spawnedChildRecord)
        recordsMap.value = nextRecords
        if (addedPending > 0)
          pendingCount.value += addedPending
        if (parentSnap.status !== 'completed' && previewNext.status === 'completed')
          playForCurrentSession(targetUid, sessionId)
        if (!options?.deferSync && canSyncRemotely())
          void syncNow()
      }

      return {
        ok: true,
        record: parentResult.record,
        localOnly,
        addedPending,
        parentSeq,
        mutationId: localOnly ? undefined : parentResult.mutation.mutationId,
        ...(spawnedChildId
          ? { spawnedChildId, spawnedChildRecord, childSeq }
          : {}),
      }
    }

    return { ok: false }
  }

  async function createTask(input: {
    title: string
    important?: boolean
    dueDate?: string
    listId?: string
    myDayDate?: string | null
    reminderDateTime?: TodoDateTime | null
    isReminderOn?: boolean
    recurrence?: TodoRecurrence | null
    tags?: string[]
  }): Promise<boolean> {
    const title = input.title.trim()
    if (!title)
      return false

    const normalizedTags = input.tags
      ? readTaskTags(input.tags)
      : []

    const liveToday = getLiveTodayKey()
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

    const resolvedMyDay = input.myDayDate !== undefined
      ? (input.myDayDate?.trim() || undefined)
      : (activeNav.value.type === 'smart' && activeNav.value.key === 'today'
          ? liveToday
          : undefined)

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
      ...(resolvedMyDay
        ? { myDayDate: resolvedMyDay }
        : {}),
      ...(input.isReminderOn && input.reminderDateTime
        ? {
            isReminderOn: true,
            reminderDateTime: { ...input.reminderDateTime },
          }
        : {}),
      ...(input.recurrence
        ? {
            recurrence: JSON.parse(JSON.stringify(input.recurrence)) as TodoRecurrence,
          }
        : {}),
      ...(normalizedTags.length > 0
        ? {
            tags: normalizedTags,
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
    const initiatingSessionId = getAuth().sessionId
    if (patch.status === 'completed')
      unlockCompletionSound()
    const committed = await serializeRecordOp(taskId, async (targetUid, targetEpoch) => {
      const current = getTaskById(taskId)
      if (!current)
        return false
      if (patch.title !== undefined && !patch.title.trim())
        return false

      const res = await commitTaskMutationWithRecurrence(
        current,
        targetUid,
        targetEpoch,
        task => buildUpdatedTaskValue(task, patch),
        { sessionId: initiatingSessionId },
      )
      return res.ok
    })
    return Boolean(committed)
  }

  async function moveTaskToList(
    taskId: string,
    listId: string | null,
  ): Promise<{ changed: boolean, previousListId: string | null }> {
    const normalizedTarget = typeof listId === 'string' && listId.trim()
      ? listId.trim()
      : null
    const outcome = await serializeRecordOp(taskId, async (targetUid, targetEpoch) => {
      const current = getTaskById(taskId)
      if (!current)
        return { changed: false, previousListId: null }
      const previousListId = current.value.listId ?? null
      if (previousListId === normalizedTarget)
        return { changed: false, previousListId }
      const committed = await commitMutation(
        current.id,
        'task',
        current.version,
        null,
        targetUid,
        targetEpoch,
        persisted => withActiveTask(persisted, (task) => {
          if ((task.listId ?? null) === normalizedTarget)
            return undefined
          return buildUpdatedTaskValue(task, { listId: normalizedTarget })
        }),
      )
      return {
        changed: committed,
        previousListId,
      }
    })
    return outcome ?? { changed: false, previousListId: null }
  }

  async function batchUpdateOverdueDueDate(
    taskIds: string[],
    nextDueDate: string | null,
  ): Promise<Array<{ id: string, previousDueDate: string | null, seq: number }>> {
    const uniqueIds = [
      ...new Set(taskIds.filter(Boolean)),
    ]
    if (uniqueIds.length === 0)
      return []
    const targetUid = activeUid.value
    const targetEpoch = partitionEpoch
    const liveToday = getLiveTodayKey()
    const normalizedNext = nextDueDate && nextDueDate.trim()
      ? nextDueDate.trim()
      : null
    const updated: Array<{ id: string, previousDueDate: string | null, seq: number }> = []

    for (const taskId of uniqueIds) {
      if (partitionEpoch !== targetEpoch || activeUid.value !== targetUid)
        break
      const entry = await serializeRecordOp(taskId, async (opUid, opEpoch) => {
        if (partitionEpoch !== opEpoch || activeUid.value !== opUid)
          return null
        const current = getTaskById(taskId)
        if (!current || current.value.status === 'completed')
          return null
        const currentDue = extractDueDateInput(current.value) || null
        if (!currentDue || currentDue >= liveToday)
          return null
        let capturedPrev: string | null = null
        const res = await commitMutationDetailed(
          current.id,
          'task',
          current.version,
          null,
          opUid,
          opEpoch,
          persisted => withActiveTask(persisted, (task) => {
            if (task.status === 'completed')
              return undefined
            const due = extractDueDateInput(task) || null
            if (!due || due >= liveToday)
              return undefined
            capturedPrev = due
            return buildUpdatedTaskValue(task, { dueDate: normalizedNext })
          }),
          { deferSync: true },
        )
        if (!res.ok || !res.record)
          return null
        return {
          id: res.record.id,
          previousDueDate: capturedPrev ?? currentDue,
          seq: taskMutationSeq.get(`${opUid}:${res.record.id}`) ?? 0,
        }
      })
      if (entry)
        updated.push(entry)
    }

    if (updated.length > 0 && partitionEpoch === targetEpoch && activeUid.value === targetUid && canSyncRemotely())
      void syncNow()
    return updated
  }

  async function restoreTaskDueDates(
    entries: Array<{ id: string, previousDueDate: string | null, seq?: number }>,
  ): Promise<number> {
    if (!entries.length)
      return 0
    const targetUid = activeUid.value
    const targetEpoch = partitionEpoch
    let restored = 0

    for (const item of entries) {
      if (partitionEpoch !== targetEpoch || activeUid.value !== targetUid)
        break
      const ok = await serializeRecordOp(item.id, async (opUid, opEpoch) => {
        if (partitionEpoch !== opEpoch || activeUid.value !== opUid)
          return false
        if (item.seq !== undefined && taskMutationSeq.get(`${opUid}:${item.id}`) !== item.seq)
          return false
        const current = getTaskById(item.id)
        if (!current)
          return false
        return await commitMutation(
          current.id,
          'task',
          current.version,
          null,
          opUid,
          opEpoch,
          persisted => withActiveTask(persisted, (task) => {
            return buildUpdatedTaskValue(task, { dueDate: item.previousDueDate })
          }),
          { deferSync: true },
        )
      })
      if (ok)
        restored += 1
    }

    if (restored > 0 && partitionEpoch === targetEpoch && activeUid.value === targetUid && canSyncRemotely())
      void syncNow()
    return restored
  }

  function computeReorderSortOrders(
    orderedTasks: TodoTaskItem[],
    fromIndex: number,
    toIndex: number,
  ): Array<{ id: string, sortOrder: number }> {
    if (
      fromIndex < 0
      || toIndex < 0
      || fromIndex >= orderedTasks.length
      || toIndex >= orderedTasks.length
      || fromIndex === toIndex
    ) {
      return []
    }

    const reordered = [...orderedTasks]
    const [moved] = reordered.splice(fromIndex, 1)
    reordered.splice(toIndex, 0, moved)

    const prev = toIndex > 0
      ? reordered[toIndex - 1]
      : undefined
    const next = toIndex < reordered.length - 1
      ? reordered[toIndex + 1]
      : undefined
    const prevOrder = prev && typeof prev.value.sortOrder === 'number' && Number.isFinite(prev.value.sortOrder)
      ? prev.value.sortOrder
      : undefined
    const nextOrder = next && typeof next.value.sortOrder === 'number' && Number.isFinite(next.value.sortOrder)
      ? next.value.sortOrder
      : undefined

    const STEP = 1024
    const MIN_GAP = 1e-4

    if (prev && next && prevOrder !== undefined && nextOrder !== undefined && nextOrder - prevOrder >= MIN_GAP) {
      return [
        { id: moved.id, sortOrder: (prevOrder + nextOrder) / 2 },
      ]
    }
    if (!prev && next && nextOrder !== undefined) {
      return [
        { id: moved.id, sortOrder: nextOrder - STEP },
      ]
    }
    if (!next && prev && prevOrder !== undefined) {
      return [
        { id: moved.id, sortOrder: prevOrder + STEP },
      ]
    }

    const updates: Array<{ id: string, sortOrder: number }> = []
    for (let i = 0; i < reordered.length; i++) {
      const item = reordered[i]
      const targetOrder = (i + 1) * STEP
      if (item.value.sortOrder !== targetOrder)
        updates.push({ id: item.id, sortOrder: targetOrder })
    }
    return updates
  }

  async function reorderTasks(orderedTaskIds: string[], fromIndex: number, toIndex: number): Promise<boolean> {
    if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || fromIndex >= orderedTaskIds.length || toIndex >= orderedTaskIds.length)
      return false
    const resolvedTasks: TodoTaskItem[] = []
    for (const id of orderedTaskIds) {
      const task = getTaskById(id)
      if (!task)
        return false
      resolvedTasks.push(task)
    }

    sortMode.value = 'manual'
    const updates = computeReorderSortOrders(resolvedTasks, fromIndex, toIndex)
    if (!updates.length)
      return false

    let allOk = true
    for (const update of updates) {
      const ok = await updateTask(update.id, { sortOrder: update.sortOrder })
      if (!ok)
        allOk = false
    }
    return allOk
  }

  async function completeTask(taskId: string): Promise<{ previousStatus: TodoStatus, seq: number, spawnedChildId?: string } | null> {
    const initiatingSessionId = getAuth().sessionId
    unlockCompletionSound()
    const result = await serializeRecordOp(taskId, async (targetUid, targetEpoch) => {
      const current = getTaskById(taskId)
      if (!current || current.value.status === 'completed')
        return null
      let previousStatus: TodoStatus = current.value.status
      const res = await commitTaskMutationWithRecurrence(
        current,
        targetUid,
        targetEpoch,
        (task) => {
          if (task.status === 'completed')
            return undefined
          previousStatus = task.status
          return buildUpdatedTaskValue(task, { status: 'completed' })
        },
        { sessionId: initiatingSessionId },
      )
      if (!res.ok || !res.record)
        return null
      return {
        previousStatus,
        seq: taskMutationSeq.get(`${targetUid}:${current.id}`) ?? 0,
        ...(res.spawnedChildId
          ? { spawnedChildId: res.spawnedChildId }
          : {}),
      }
    })
    return result ?? null
  }

  async function undoCompleteTask(
    taskId: string,
    expectedSeq: number,
    previousStatus: TodoStatus,
    spawnedChildId?: string,
  ): Promise<boolean> {
    const normalizedChildId = spawnedChildId && previousStatus !== 'completed'
      ? spawnedChildId.toLowerCase()
      : undefined

    const committed = await serializeRecordOp(taskId, async (targetUid, targetEpoch) => {
      const runBatch = async () => {
        if (partitionEpoch !== targetEpoch || activeUid.value !== targetUid)
          return false
        if (taskMutationSeq.get(`${targetUid}:${taskId}`) !== expectedSeq)
          return false
        const current = getTaskById(taskId)
        if (!current || current.value.status !== 'completed')
          return false

        const localOnly = targetUid === GUEST_PARTITION
        const parentRestoreMutationId = crypto.randomUUID()
        const batchInputs: EnqueueMutationInput[] = [
          {
            id: current.id,
            kind: 'task',
            expectedVersion: current.version,
            mutationId: parentRestoreMutationId,
            buildValue: persisted => withActiveTask(persisted, (task) => {
              if (task.status !== 'completed')
                return undefined
              return buildUpdatedTaskValue(task, { status: previousStatus })
            }),
          },
        ]
        if (normalizedChildId) {
          batchInputs.push({
            id: normalizedChildId,
            kind: 'task',
            expectedVersion: 0,
            dependsOnMutationId: parentRestoreMutationId,
            buildValue: (persisted) => {
              if (!persisted || persisted.kind !== 'task' || persisted.deletedAt !== null || !persisted.value)
                return undefined
              const persistedTask = persisted.value as TodoTaskValue
              if (persistedTask.status === 'completed')
                return undefined
              return null
            },
          })
        }

        const results = await engine.enqueueMutationBatch(targetUid, batchInputs, { localOnly })
        if (partitionEpoch !== targetEpoch || activeUid.value !== targetUid)
          return false
        const parentResult = results[0]
        if (!parentResult || parentResult.skipped)
          return false

        const nextRecords = new Map(recordsMap.value)
        nextRecords.set(parentResult.record.id, parentResult.record)
        taskMutationSeq.set(`${targetUid}:${parentResult.record.id}`, (taskMutationSeq.get(`${targetUid}:${parentResult.record.id}`) ?? 0) + 1)
        let addedPending = localOnly ? 0 : 1

        const childResult = results[1]
        if (childResult && !childResult.skipped) {
          nextRecords.set(childResult.record.id, childResult.record)
          taskMutationSeq.set(`${targetUid}:${childResult.record.id}`, (taskMutationSeq.get(`${targetUid}:${childResult.record.id}`) ?? 0) + 1)
          if (!localOnly)
            addedPending += 1
          if (selectedTaskId.value === childResult.record.id)
            selectedTaskId.value = null
        }

        recordsMap.value = nextRecords
        if (addedPending > 0)
          pendingCount.value += addedPending
        if (canSyncRemotely())
          void syncNow()
        return true
      }

      if (normalizedChildId && normalizedChildId !== taskId.toLowerCase())
        return Boolean(await serializeRecordOp(normalizedChildId, () => runBatch()))
      return await runBatch()
    })

    return Boolean(committed)
  }

  async function toggleTaskComplete(taskId: string): Promise<boolean> {
    const initiatingSessionId = getAuth().sessionId
    const wasCompleted = getTaskById(taskId)?.value.status === 'completed'
    if (!wasCompleted)
      unlockCompletionSound()
    const committed = await serializeRecordOp(taskId, async (targetUid, targetEpoch) => {
      const current = getTaskById(taskId)
      if (!current)
        return false
      const res = await commitTaskMutationWithRecurrence(
        current,
        targetUid,
        targetEpoch,
        (task) => {
          // Ignore queued duplicate clicks and stale reopen actions.
          if ((task.status === 'completed') !== wasCompleted)
            return undefined
          const nextStatus: TodoStatus = task.status === 'completed'
            ? 'notStarted'
            : 'completed'
          return buildUpdatedTaskValue(task, { status: nextStatus })
        },
        { sessionId: initiatingSessionId },
      )
      return res.ok
    })
    return Boolean(committed)
  }

  async function toggleTaskImportant(taskId: string): Promise<boolean> {
    const committed = await serializeRecordOp(taskId, async (targetUid, targetEpoch) => {
      const current = getTaskById(taskId)
      if (!current)
        return false
      return await commitMutation(
        current.id,
        'task',
        current.version,
        null,
        targetUid,
        targetEpoch,
        persisted => withActiveTask(persisted, task => buildUpdatedTaskValue(task, {
          importance: task.importance === 'high'
            ? 'normal'
            : 'high',
        })),
      )
    })
    return Boolean(committed)
  }

  async function toggleTaskMyDay(taskId: string): Promise<boolean> {
    const committed = await serializeRecordOp(taskId, async (targetUid, targetEpoch) => {
      const current = getTaskById(taskId)
      if (!current)
        return false
      const liveToday = getLiveTodayKey()
      return await commitMutation(
        current.id,
        'task',
        current.version,
        null,
        targetUid,
        targetEpoch,
        persisted => withActiveTask(persisted, task => buildUpdatedTaskValue(task, {
          myDayDate: isTaskInMyDay(task, liveToday)
            ? null
            : liveToday,
        })),
      )
    })
    return Boolean(committed)
  }

  async function addTaskToMyDay(taskId: string): Promise<boolean> {
    const committed = await serializeRecordOp(taskId, async (targetUid, targetEpoch) => {
      const current = getTaskById(taskId)
      if (!current)
        return false
      const liveToday = getLiveTodayKey()
      return await commitMutation(
        current.id,
        'task',
        current.version,
        null,
        targetUid,
        targetEpoch,
        persisted => withActiveTask(persisted, (task) => {
          if (isTaskInMyDay(task, liveToday))
            return undefined
          return buildUpdatedTaskValue(task, { myDayDate: liveToday })
        }),
      )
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
      return await commitMutation(
        current.id,
        'task',
        current.version,
        null,
        targetUid,
        targetEpoch,
        persisted => withActiveTask(persisted, (task) => {
          const items: TodoChecklistItem[] = [
            ...(task.checklistItems ?? []),
            {
              id: crypto.randomUUID(),
              displayName: trimmed,
              isChecked: false,
            },
          ]
          return buildUpdatedTaskValue(task, { checklistItems: items })
        }),
      )
    })
    return Boolean(committed)
  }

  function resolveChecklistIndex(items: TodoChecklistItem[], selector: ChecklistItemSelector): number {
    if (typeof selector === 'number') {
      return selector >= 0 && selector < items.length
        ? selector
        : -1
    }
    if (selector.id) {
      const matches: number[] = []
      for (let idx = 0; idx < items.length; idx++) {
        if (items[idx]!.id === selector.id)
          matches.push(idx)
      }
      if (selector.wasUniqueId !== false && matches.length === 1)
        return matches[0]!
      if (selector.wasUniqueId === false || matches.length > 1) {
        const targetOccurrence = selector.occurrence ?? 0
        const candidateIdx = matches[targetOccurrence]
        if (candidateIdx === undefined)
          return -1
        if (items[candidateIdx]!.displayName !== selector.displayName)
          return -1
        return candidateIdx
      }
      return -1
    }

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

  async function renameChecklistItem(
    taskId: string,
    selector: ChecklistItemSelector,
    rawDisplayName: string,
    expectedUid?: string,
    expectedSessionId?: string | null,
  ): Promise<boolean> {
    const trimmed = rawDisplayName.trim()
    if (!trimmed || Array.from(trimmed).length > 512)
      return false
    if (expectedUid !== undefined && activeUid.value !== expectedUid)
      return false
    if (expectedSessionId !== undefined && (getAuth().sessionId ?? null) !== (expectedSessionId ?? null))
      return false
    const committed = await serializeRecordOp(taskId, async (targetUid, targetEpoch) => {
      if (expectedUid !== undefined && targetUid !== expectedUid)
        return false
      if (expectedSessionId !== undefined && (getAuth().sessionId ?? null) !== (expectedSessionId ?? null))
        return false
      const current = getTaskById(taskId)
      const list = current?.value.checklistItems
      if (!current || !list)
        return false
      return await commitMutation(
        current.id,
        'task',
        current.version,
        null,
        targetUid,
        targetEpoch,
        persisted => withActiveTask(persisted, (task) => {
          const persistedList = task.checklistItems
          if (!persistedList)
            return undefined
          const index = resolveChecklistIndex(persistedList, selector)
          if (index === -1 || persistedList[index]!.displayName === trimmed)
            return undefined
          const items = persistedList.map((item, idx) =>
            idx === index
              ? { ...item, displayName: trimmed }
              : item,
          )
          return buildUpdatedTaskValue(task, { checklistItems: items })
        }),
      )
    })
    return Boolean(committed)
  }

  async function toggleChecklistItem(taskId: string, selector: ChecklistItemSelector): Promise<boolean> {
    unlockCompletionSound()
    const sessionId = getAuth().sessionId
    const result = await serializeRecordOp(taskId, async (targetUid, targetEpoch) => {
      const current = getTaskById(taskId)
      const list = current?.value.checklistItems
      if (!current || !list)
        return false
      let checked = false
      const committed = await commitMutation(
        current.id,
        'task',
        current.version,
        null,
        targetUid,
        targetEpoch,
        persisted => withActiveTask(persisted, (task) => {
          const persistedList = task.checklistItems
          if (!persistedList)
            return undefined
          const index = resolveChecklistIndex(persistedList, selector)
          if (index === -1)
            return undefined
          checked = !persistedList[index]!.isChecked
          const items = persistedList.map((item, idx) =>
            idx === index
              ? { ...item, isChecked: !item.isChecked }
              : item,
          )
          return buildUpdatedTaskValue(task, { checklistItems: items })
        }),
      )
      if (committed && checked && partitionEpoch === targetEpoch)
        playForCurrentSession(targetUid, sessionId)
      return committed
    })
    return Boolean(result)
  }

  async function removeChecklistItem(taskId: string, selector: ChecklistItemSelector): Promise<boolean> {
    const committed = await serializeRecordOp(taskId, async (targetUid, targetEpoch) => {
      const current = getTaskById(taskId)
      const list = current?.value.checklistItems
      if (!current || !list)
        return false
      return await commitMutation(
        current.id,
        'task',
        current.version,
        null,
        targetUid,
        targetEpoch,
        persisted => withActiveTask(persisted, (task) => {
          const persistedList = task.checklistItems
          if (!persistedList)
            return undefined
          const index = resolveChecklistIndex(persistedList, selector)
          if (index === -1)
            return undefined
          const items = persistedList.filter((_, idx) => idx !== index)
          return buildUpdatedTaskValue(task, { checklistItems: items })
        }),
      )
    })
    return Boolean(committed)
  }

  async function reorderChecklistItems(
    taskId: string,
    fromSelector: ChecklistItemSelector,
    toIndex: number,
  ): Promise<boolean> {
    const committed = await serializeRecordOp(taskId, async (targetUid, targetEpoch) => {
      const current = getTaskById(taskId)
      const list = current?.value.checklistItems
      if (!current || !list || list.length <= 1)
        return false
      return await commitMutation(
        current.id,
        'task',
        current.version,
        null,
        targetUid,
        targetEpoch,
        persisted => withActiveTask(persisted, (task) => {
          const persistedList = task.checklistItems
          if (!persistedList || persistedList.length <= 1)
            return undefined
          const fromIdx = resolveChecklistIndex(persistedList, fromSelector)
          if (fromIdx === -1)
            return undefined
          const targetIdx = Math.max(0, Math.min(persistedList.length - 1, Math.trunc(toIndex)))
          if (fromIdx === targetIdx)
            return undefined
          const items = [...persistedList]
          const [moved] = items.splice(fromIdx, 1)
          items.splice(targetIdx, 0, moved)
          return buildUpdatedTaskValue(task, { checklistItems: items })
        }),
      )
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
      return await commitMutation(
        current.id,
        'task',
        current.version,
        null,
        targetUid,
        targetEpoch,
        (persisted) => {
          if (!persisted || persisted.kind !== 'task' || persisted.deletedAt !== null)
            return undefined
          return null
        },
      )
    })
    return Boolean(committed)
  }

  async function restoreDeletedTask(snapshot: Pick<TodoTaskItem, 'value'>): Promise<boolean> {
    const clonedValue = JSON.parse(JSON.stringify(snapshot.value)) as TodoTaskValue
    if (!clonedValue.title?.trim())
      return false
    if (clonedValue.listId && !getListById(clonedValue.listId))
      delete clonedValue.listId
    try {
      return await commitMutation(crypto.randomUUID(), 'task', 0, clonedValue)
    }
    catch {
      return false
    }
  }

  function ensureGroupExpanded(uid: string, groupId: string) {
    let changed = false
    const updated = groupStorage.updateGroups(uid, current =>
      current.map((group) => {
        if (group.id === groupId && !group.isExpanded) {
          changed = true
          return { ...group, isExpanded: true }
        }
        return group
      }))
    if (changed && activeUid.value === uid)
      localGroups.value = updated
  }

  async function createList(title: string, groupId?: string | null) {
    const trimmed = title.trim()
    if (!trimmed)
      return
    const targetUid = activeUid.value
    const targetEpoch = partitionEpoch
    const targetGroup = groupId
      ? localGroups.value.find(group => group.id === groupId) ?? null
      : null
    if (groupId && !targetGroup)
      return

    const id = crypto.randomUUID()
    const value: TodoListValue = targetGroup
      ? {
          title: trimmed,
          group: { id: targetGroup.id, name: targetGroup.name },
        }
      : { title: trimmed }
    const committed = await commitMutation(id, 'list', 0, value, targetUid, targetEpoch)
    if (!committed)
      return
    if (targetGroup)
      ensureGroupExpanded(targetUid, targetGroup.id)
    activeNav.value = { type: 'list', listId: id }
  }

  async function updateList(
    listId: string,
    patch: { title?: string, groupId?: string | null },
    deferSync = false,
  ): Promise<boolean> {
    const trimmedTitle = patch.title !== undefined
      ? patch.title.trim()
      : undefined
    if (trimmedTitle !== undefined && !trimmedTitle)
      return false

    const committed = await serializeRecordOp(listId, async (targetUid, targetEpoch) => {
      const current = getListById(listId)
      if (!current)
        return false

      const targetGroup = typeof patch.groupId === 'string'
        ? localGroups.value.find(group => group.id === patch.groupId) ?? null
        : null
      if (typeof patch.groupId === 'string' && !targetGroup)
        return false

      const ok = await commitMutation(
        current.id,
        'list',
        current.version,
        null,
        targetUid,
        targetEpoch,
        persisted => withActiveList(persisted, (list) => {
          const nextValue: TodoListValue = { ...list }
          if (trimmedTitle !== undefined)
            nextValue.title = trimmedTitle
          if (patch.groupId !== undefined) {
            if (patch.groupId === null)
              delete nextValue.group
            else if (targetGroup)
              nextValue.group = { id: targetGroup.id, name: targetGroup.name }
          }
          return nextValue
        }),
        { removeGroup: patch.groupId === null, deferSync },
      )
      if (ok && targetGroup)
        ensureGroupExpanded(targetUid, targetGroup.id)
      return ok
    })
    return Boolean(committed)
  }

  async function renameList(listId: string, title: string): Promise<boolean> {
    return await updateList(listId, { title })
  }

  async function assignListToGroup(listId: string, groupId: string | null): Promise<boolean> {
    return await updateList(listId, { groupId })
  }

  function createGroup(name: string): LocalListGroup | null {
    const trimmed = name.trim()
    const nameLen = [...trimmed].length
    if (nameLen < 1 || nameLen > 512)
      return null

    const targetUid = activeUid.value
    const id = crypto.randomUUID()
    let created: LocalListGroup | null = null
    localGroups.value = groupStorage.updateGroups(targetUid, (current) => {
      const item: LocalListGroup = {
        id,
        name: trimmed,
        order: current.length,
        isExpanded: true,
      }
      created = item
      return [...current, item]
    })
    return created
  }

  async function renameGroup(groupId: string, name: string): Promise<boolean> {
    const trimmed = name.trim()
    const nameLen = [...trimmed].length
    if (nameLen < 1 || nameLen > 512)
      return false

    const targetUid = activeUid.value
    const targetEpoch = partitionEpoch
    if (!localGroups.value.some(group => group.id === groupId))
      return false

    localGroups.value = groupStorage.updateGroups(targetUid, current =>
      current.map(group =>
        group.id === groupId
          ? { ...group, name: trimmed }
          : group,
      ))

    const memberIds = lists.value
      .filter(list => list.group?.id === groupId)
      .map(list => list.id)

    for (const listId of memberIds) {
      if (partitionEpoch !== targetEpoch || activeUid.value !== targetUid)
        return false
      await serializeRecordOp(listId, async (opUid, opEpoch) => {
        if (opEpoch !== targetEpoch || opUid !== targetUid)
          return false
        const current = getListById(listId)
        if (!current || current.group?.id !== groupId)
          return false
        return await commitMutation(
          current.id,
          'list',
          current.version,
          null,
          opUid,
          opEpoch,
          persisted => withActiveList(persisted, (list) => {
            const persistedGroup = normalizeListGroup(list.group)
            if (persistedGroup?.id !== groupId)
              return undefined
            return {
              ...list,
              group: { id: groupId, name: trimmed },
            }
          }),
        )
      })
    }

    return partitionEpoch === targetEpoch && activeUid.value === targetUid
  }

  async function ungroupLists(groupId: string): Promise<boolean> {
    const targetUid = activeUid.value
    const targetEpoch = partitionEpoch
    const memberIds = lists.value
      .filter(list => list.group?.id === groupId)
      .map(list => list.id)

    for (const listId of memberIds) {
      if (partitionEpoch !== targetEpoch || activeUid.value !== targetUid)
        return false
      await serializeRecordOp(listId, async (opUid, opEpoch) => {
        if (opEpoch !== targetEpoch || opUid !== targetUid)
          return false
        const current = getListById(listId)
        if (!current || current.group?.id !== groupId)
          return false
        return await commitMutation(
          current.id,
          'list',
          current.version,
          null,
          opUid,
          opEpoch,
          persisted => withActiveList(persisted, (list) => {
            const persistedGroup = normalizeListGroup(list.group)
            if (persistedGroup?.id !== groupId)
              return undefined
            const nextValue: TodoListValue = { ...list }
            delete nextValue.group
            return nextValue
          }),
          { removeGroup: true },
        )
      })
    }

    if (partitionEpoch !== targetEpoch || activeUid.value !== targetUid)
      return false

    const stillHasMembers = lists.value.some(list => list.group?.id === groupId)
    if (!stillHasMembers) {
      localGroups.value = groupStorage.updateGroups(targetUid, current =>
        current.filter(group => group.id !== groupId))
    }
    return true
  }

  function toggleGroupExpanded(groupId: string) {
    const targetUid = activeUid.value
    localGroups.value = groupStorage.updateGroups(targetUid, current =>
      current.map(group =>
        group.id === groupId
          ? { ...group, isExpanded: !group.isExpanded }
          : group,
      ))
  }

  let sidebarTimer: ReturnType<typeof setTimeout> | undefined
  function saveSidebarOrder(siblings: SidebarKey[], groupId: string | null, moved: SidebarKey[]) {
    const order: SidebarOrder = {}
    if (groupId === null) {
      order.root = siblings
    }
    else if (sidebarOrder.value.root) {
      const live = new Set(sidebarItems.value.map(item => item.key))
      order.root = sidebarOrder.value.root.filter(key => live.has(key))
    }
    for (const group of listGroups.value) {
      const key = groupKey(group.id)
      if (group.id === groupId) {
        order[key] = siblings
      }
      else if (sidebarOrder.value[key]) {
        const live = new Set(group.lists.map(list => listKey(list.id)))
        order[key] = sidebarOrder.value[key].filter(id => live.has(id))
      }
    }
    const uid = activeUid.value
    const meta = groupStorage.loadMeta(uid)
    groupStorage.saveOrder(uid, order, {
      revision: meta.revision,
      token: crypto.randomUUID(),
      moved: [
        ...new Set([
          ...(meta.moved ?? []),
          ...moved,
        ]),
      ],
    })
    sidebarOrder.value = order
    if (uid === GUEST_PARTITION)
      return
    clearTimeout(sidebarTimer)
    const epoch = partitionEpoch
    sidebarTimer = setTimeout(async () => {
      if (inFlightSync)
        await inFlightSync
      if (epoch === partitionEpoch && groupStorage.loadMeta(uid).token)
        void syncNow()
    }, 250)
  }

  async function moveSidebarItem(key: SidebarKey, target: SidebarTarget, expectedUid: string): Promise<boolean> {
    const epoch = partitionEpoch
    if (expectedUid !== activeUid.value)
      return false
    const list = key.startsWith('list:')
      ? getListById(key.slice(5))
      : null
    if (!list && !sidebarItems.value.some(item => item.key === key && item.group))
      return false
    const next = movedSiblings(sidebarItems.value, key, target)
    if (!next)
      return false

    // Only a change of membership belongs in the offline mutation queue.
    if (list && (list.group?.id ?? null) !== target.groupId) {
      if (!await updateList(list.id, { groupId: target.groupId }, true))
        return false
      if (expectedUid !== activeUid.value || epoch !== partitionEpoch)
        return false
      const current = sidebarSiblings(sidebarItems.value, target.groupId)
      if (!current?.includes(key) || (target.before && !current.includes(target.before))) {
        void syncNow()
        return false
      }
      saveSidebarOrder(movedSiblings(sidebarItems.value, key, target) ?? current, target.groupId, [key])
    }
    else {
      saveSidebarOrder(next, target.groupId, [key])
    }
    return true
  }

  function nudgeSidebarItem(key: SidebarKey, groupId: string | null, direction: 'up' | 'down'): boolean {
    const siblings = sidebarSiblings(sidebarItems.value, groupId)
    const index = siblings?.indexOf(key) ?? -1
    const other = direction === 'up'
      ? index - 1
      : index + 1
    if (!siblings || index < 0 || !siblings[other])
      return false
    siblings.splice(index, 1)
    siblings.splice(other, 0, key)
    saveSidebarOrder(siblings, groupId, [key])
    return true
  }

  function moveGroup(groupId: string, direction: 'up' | 'down'): boolean {
    return nudgeSidebarItem(groupKey(groupId), null, direction)
  }

  function reorderGroups(orderedIds: string[]): boolean {
    const current = listGroups.value
    const groups = orderedItems(current, orderedIds.map(groupKey), group => groupKey(group.id))
    if (groups.every((group, i) => group.id === current[i].id))
      return false
    let index = 0
    saveSidebarOrder(sidebarItems.value.map(item => item.group
      ? groupKey(groups[index++].id)
      : item.key), null, groups.map(g => groupKey(g.id)))
    return true
  }

  async function deleteList(listId: string, options?: { moveTasksToInbox?: boolean, deleteTasks?: boolean, expectedUid?: string }) {
    if (options?.expectedUid && options.expectedUid !== activeUid.value)
      return
    const originatingUid = activeUid.value
    const originatingEpoch = partitionEpoch
    const localOnly = originatingUid === GUEST_PARTITION

    await serializeRecordOp(listId, async (targetUid, targetEpoch) => {
      if (targetEpoch !== originatingEpoch || targetUid !== originatingUid)
        return
      for (let attempt = 0; attempt < 2; attempt++) {
        const persistedRecords = await storage.listRecords(targetUid)
        if (partitionEpoch !== originatingEpoch || activeUid.value !== originatingUid)
          return
        const persistedList = persistedRecords.find(
          r => r.id === listId && r.kind === 'list' && r.deletedAt === null,
        )
        if (!persistedList)
          return
        const memberTasks = persistedRecords.filter(
          r => r.kind === 'task'
            && r.deletedAt === null
            && r.value !== null
            && (r.value as TodoTaskValue).listId === listId,
        )
        if (memberTasks.length > 0 && !options?.moveTasksToInbox && !options?.deleteTasks) {
          pushNotice({ kind: 'conflict', message: '请先移动或删除该清单下的待办，再删除清单。' })
          return
        }

        const batchInputs: EnqueueMutationInput[] = []
        if (memberTasks.length > 0 && options?.deleteTasks) {
          for (const member of memberTasks) {
            batchInputs.push({
              id: member.id,
              kind: 'task',
              expectedVersion: member.version,
              buildValue: (persisted) => {
                if (!persisted || persisted.kind !== 'task' || persisted.deletedAt !== null)
                  return undefined
                if ((persisted.value as TodoTaskValue | null)?.listId !== listId)
                  return undefined
                return null
              },
            })
          }
        }
        else if (memberTasks.length > 0 && options?.moveTasksToInbox) {
          for (const member of memberTasks) {
            batchInputs.push({
              id: member.id,
              kind: 'task',
              expectedVersion: member.version,
              buildValue: persisted => withActiveTask(persisted, (task) => {
                if (task.listId !== listId)
                  return undefined
                return buildUpdatedTaskValue(task, { listId: null })
              }),
            })
          }
        }

        batchInputs.push({
          id: persistedList.id,
          kind: 'list',
          expectedVersion: persistedList.version,
          requireEmptyList: true,
          buildValue: (persisted) => {
            if (!persisted || persisted.kind !== 'list' || persisted.deletedAt !== null)
              return undefined
            return null
          },
        })

        let results: Awaited<ReturnType<typeof engine.enqueueMutationBatch>>
        try {
          results = await engine.enqueueMutationBatch(targetUid, batchInputs, { localOnly })
        }
        catch {
          if (partitionEpoch !== originatingEpoch || activeUid.value !== originatingUid)
            return
          pushNotice({
            kind: 'error',
            message: options?.deleteTasks
              ? '删除部分待办失败，已中止删除清单，请重试。'
              : '移动部分待办到收集箱失败，请重试。',
          })
          return
        }
        if (partitionEpoch !== originatingEpoch || activeUid.value !== originatingUid)
          return

        const staged = new Map<string, { record: TodoRecord, seq: number }>()
        let pendingDelta = 0
        for (const res of results) {
          if (!res || res.skipped || !res.record)
            continue
          let seq = 0
          if (res.record.kind === 'task') {
            const seqKey = `${targetUid}:${res.record.id}`
            seq = (taskMutationSeq.get(seqKey) ?? 0) + 1
            taskMutationSeq.set(seqKey, seq)
            if (options?.deleteTasks && selectedTaskId.value === res.record.id)
              selectedTaskId.value = null
          }
          staged.set(res.record.id, { record: res.record, seq })
          if (!localOnly)
            pendingDelta += 1
        }
        publishDeferredBatch(staged, pendingDelta, targetUid, targetEpoch)

        const listResult = results[results.length - 1]
        if (listResult && !listResult.skipped) {
          if (activeNav.value.type === 'list' && activeNav.value.listId === listId)
            activeNav.value = { type: 'smart', key: 'inbox' }
          return
        }

        const persistedListAfter = (await storage.getRecord?.(targetUid, listId)) ?? null
        if (partitionEpoch !== originatingEpoch || activeUid.value !== originatingUid)
          return
        if (!persistedListAfter || persistedListAfter.kind !== 'list' || persistedListAfter.deletedAt !== null)
          return
        if ((options?.deleteTasks || options?.moveTasksToInbox) && attempt === 0)
          continue
        pushNotice({ kind: 'conflict', message: '请先移动或删除该清单下的待办，再删除清单。' })
        return
      }
    })
  }

  async function batchDeleteTasks(taskIds: string[]): Promise<number> {
    const uniqueIds = [
      ...new Set(taskIds.filter(Boolean)),
    ]
    if (!uniqueIds.length)
      return 0
    const targetUid = activeUid.value
    const targetEpoch = partitionEpoch
    const staged = new Map<string, { record: TodoRecord, seq: number }>()
    let pendingDelta = 0
    let count = 0
    try {
      for (const taskId of uniqueIds) {
        if (partitionEpoch !== targetEpoch || activeUid.value !== targetUid)
          break
        const deleted = await serializeRecordOp(taskId, async (opUid, opEpoch) => {
          if (opEpoch !== targetEpoch || opUid !== targetUid)
            return false
          const current = getTaskById(taskId)
          if (!current)
            return false
          const res = await commitMutationDetailed(
            current.id,
            'task',
            current.version,
            null,
            opUid,
            opEpoch,
            (persisted) => {
              if (!persisted || persisted.kind !== 'task' || persisted.deletedAt !== null)
                return undefined
              return null
            },
            { deferPublish: true, deferSync: true },
          )
          if (res.ok && res.record) {
            staged.set(res.record.id, { record: res.record, seq: res.seq ?? 0 })
            if (!res.localOnly)
              pendingDelta += 1
            if (selectedTaskId.value === taskId)
              selectedTaskId.value = null
            return true
          }
          return false
        })
        if (deleted)
          count += 1
      }
    }
    finally {
      publishDeferredBatch(staged, pendingDelta, targetUid, targetEpoch)
    }
    return count
  }

  async function batchMoveTasksToList(taskIds: string[], targetListId: string | null): Promise<number> {
    const uniqueIds = [
      ...new Set(taskIds.filter(Boolean)),
    ]
    if (!uniqueIds.length)
      return 0
    const normalizedTarget = targetListId?.trim() || null
    const targetUid = activeUid.value
    const targetEpoch = partitionEpoch
    const staged = new Map<string, { record: TodoRecord, seq: number }>()
    let pendingDelta = 0
    let count = 0
    try {
      for (const taskId of uniqueIds) {
        if (partitionEpoch !== targetEpoch || activeUid.value !== targetUid)
          break
        const moved = await serializeRecordOp(taskId, async (opUid, opEpoch) => {
          if (opEpoch !== targetEpoch || opUid !== targetUid)
            return false
          const current = getTaskById(taskId)
          if (!current)
            return false
          const res = await commitMutationDetailed(
            current.id,
            'task',
            current.version,
            null,
            opUid,
            opEpoch,
            persisted => withActiveTask(persisted, (task) => {
              const currentListId = task.listId ?? null
              if (currentListId === normalizedTarget)
                return undefined
              return buildUpdatedTaskValue(task, { listId: normalizedTarget })
            }),
            {
              deferPublish: true,
              deferSync: true,
              ...(normalizedTarget
                ? { requireActiveListId: normalizedTarget }
                : {}),
            },
          )
          if (res.ok && res.record) {
            staged.set(res.record.id, { record: res.record, seq: res.seq ?? 0 })
            if (!res.localOnly)
              pendingDelta += 1
            return true
          }
          return false
        })
        if (moved)
          count += 1
      }
    }
    finally {
      publishDeferredBatch(staged, pendingDelta, targetUid, targetEpoch)
    }
    return count
  }

  async function batchSetTasksCompleted(taskIds: string[], completed: boolean): Promise<number> {
    const uniqueIds = [
      ...new Set(taskIds.filter(Boolean)),
    ]
    if (!uniqueIds.length)
      return 0
    if (completed)
      unlockCompletionSound()
    const targetUid = activeUid.value
    const sessionId = getAuth().sessionId
    const targetEpoch = partitionEpoch
    const staged = new Map<string, { record: TodoRecord, seq: number }>()
    let pendingDelta = 0
    let count = 0
    try {
      for (const taskId of uniqueIds) {
        if (partitionEpoch !== targetEpoch || activeUid.value !== targetUid)
          break
        const task = getTaskById(taskId)
        if (!task)
          continue
        const isCompleted = task.value.status === 'completed'
        if (isCompleted === completed)
          continue
        if (completed) {
          const outcome = await serializeRecordOp(taskId, async (opUid, opEpoch) => {
            if (opEpoch !== targetEpoch || opUid !== targetUid)
              return false
            const current = getTaskById(taskId)
            if (!current || current.value.status === 'completed')
              return false
            const res = await commitTaskMutationWithRecurrence(
              current,
              opUid,
              opEpoch,
              t => t.status === 'completed'
                ? undefined
                : buildUpdatedTaskValue(t, { status: 'completed' }),
              { deferPublish: true, deferSync: true },
            )
            if (!res.ok || !res.record)
              return false
            staged.set(res.record.id, { record: res.record, seq: res.parentSeq ?? 0 })
            if (res.spawnedChildRecord)
              staged.set(res.spawnedChildRecord.id, { record: res.spawnedChildRecord, seq: res.childSeq ?? 0 })
            pendingDelta += res.addedPending ?? 0
            return true
          })
          if (outcome)
            count += 1
        }
        else {
          const reopened = await serializeRecordOp(taskId, async (opUid, opEpoch) => {
            if (opEpoch !== targetEpoch || opUid !== targetUid)
              return false
            const current = getTaskById(taskId)
            if (!current || current.value.status !== 'completed')
              return false
            const res = await commitMutationDetailed(
              current.id,
              'task',
              current.version,
              null,
              opUid,
              opEpoch,
              persisted => withActiveTask(persisted, (t) => {
                if (t.status !== 'completed')
                  return undefined
                return buildUpdatedTaskValue(t, { status: 'notStarted' })
              }),
              { deferPublish: true, deferSync: true },
            )
            if (res.ok && res.record) {
              staged.set(res.record.id, { record: res.record, seq: res.seq ?? 0 })
              if (!res.localOnly)
                pendingDelta += 1
              return true
            }
            return false
          })
          if (reopened)
            count += 1
        }
      }
    }
    finally {
      publishDeferredBatch(staged, pendingDelta, targetUid, targetEpoch)
    }
    if (completed && count > 0 && partitionEpoch === targetEpoch && activeUid.value === targetUid)
      playForCurrentSession(targetUid, sessionId)
    return count
  }

  async function batchSetTasksImportant(taskIds: string[], important: boolean): Promise<number> {
    const uniqueIds = [
      ...new Set(taskIds.filter(Boolean)),
    ]
    if (!uniqueIds.length)
      return 0
    const targetUid = activeUid.value
    const targetEpoch = partitionEpoch
    const staged = new Map<string, { record: TodoRecord, seq: number }>()
    let pendingDelta = 0
    let count = 0
    try {
      for (const taskId of uniqueIds) {
        if (partitionEpoch !== targetEpoch || activeUid.value !== targetUid)
          break
        const updated = await serializeRecordOp(taskId, async (opUid, opEpoch) => {
          if (opEpoch !== targetEpoch || opUid !== targetUid)
            return false
          const current = getTaskById(taskId)
          if (!current)
            return false
          const res = await commitMutationDetailed(
            current.id,
            'task',
            current.version,
            null,
            opUid,
            opEpoch,
            persisted => withActiveTask(persisted, (task) => {
              const isImportant = task.importance === 'high'
              if (isImportant === important)
                return undefined
              return buildUpdatedTaskValue(task, {
                importance: important ? 'high' : 'normal',
              })
            }),
            { deferPublish: true, deferSync: true },
          )
          if (res.ok && res.record) {
            staged.set(res.record.id, { record: res.record, seq: res.seq ?? 0 })
            if (!res.localOnly)
              pendingDelta += 1
            return true
          }
          return false
        })
        if (updated)
          count += 1
      }
    }
    finally {
      publishDeferredBatch(staged, pendingDelta, targetUid, targetEpoch)
    }
    return count
  }

  async function batchSetTasksMyDay(taskIds: string[], inMyDay: boolean): Promise<number> {
    const uniqueIds = [
      ...new Set(taskIds.filter(Boolean)),
    ]
    if (!uniqueIds.length)
      return 0
    const targetUid = activeUid.value
    const targetEpoch = partitionEpoch
    const liveToday = getLiveTodayKey()
    const staged = new Map<string, { record: TodoRecord, seq: number }>()
    let pendingDelta = 0
    let count = 0
    try {
      for (const taskId of uniqueIds) {
        if (partitionEpoch !== targetEpoch || activeUid.value !== targetUid)
          break
        const updated = await serializeRecordOp(taskId, async (opUid, opEpoch) => {
          if (opEpoch !== targetEpoch || opUid !== targetUid)
            return false
          const current = getTaskById(taskId)
          if (!current)
            return false
          const res = await commitMutationDetailed(
            current.id,
            'task',
            current.version,
            null,
            opUid,
            opEpoch,
            persisted => withActiveTask(persisted, (task) => {
              const currentlyInMyDay = isTaskInMyDay(task, liveToday)
              if (currentlyInMyDay === inMyDay)
                return undefined
              return buildUpdatedTaskValue(task, {
                myDayDate: inMyDay ? liveToday : null,
              })
            }),
            { deferPublish: true, deferSync: true },
          )
          if (res.ok && res.record) {
            staged.set(res.record.id, { record: res.record, seq: res.seq ?? 0 })
            if (!res.localOnly)
              pendingDelta += 1
            return true
          }
          return false
        })
        if (updated)
          count += 1
      }
    }
    finally {
      publishDeferredBatch(staged, pendingDelta, targetUid, targetEpoch)
    }
    return count
  }

  async function exportJson(): Promise<TodoExportSnapshot> {
    const auth = getAuth()
    const targetUid = activeUid.value
    const targetEpoch = partitionEpoch
    const sessionId = auth.sessionId ?? undefined
    const expectedSessionId = auth.sessionId ?? null

    function assertExportContext() {
      const latestAuth = getAuth()
      if (
        partitionEpoch !== targetEpoch
        || activeUid.value !== targetUid
        || (targetUid !== GUEST_PARTITION && (latestAuth.sessionId ?? null) !== expectedSessionId)
      ) {
        throw new Error('当前账号已切换，已取消导出')
      }
    }

    const shouldFetchRemote = canSyncRemotely() && isOnlineNow() && pendingCount.value === 0
    if (shouldFetchRemote) {
      try {
        const remote = await engine.exportSnapshot(targetUid, true, sessionId)
        assertExportContext()
        return remote
      }
      catch (err) {
        if (err instanceof Error && err.message.includes('当前账号已切换'))
          throw err
        // Fall back to local partition snapshot when remote export fails transiently.
      }
    }
    assertExportContext()
    const local = await engine.exportSnapshot(targetUid, false, sessionId)
    assertExportContext()
    return local
  }

  async function migrateGuestDataToActiveAccount(): Promise<{ listsMigrated: number, tasksMigrated: number }> {
    const targetUid = activeUid.value
    const targetEpoch = partitionEpoch
    if (targetUid === GUEST_PARTITION)
      return { listsMigrated: 0, tasksMigrated: 0 }

    const guestRecords = await storage.listRecords(GUEST_PARTITION)
    if (partitionEpoch !== targetEpoch || activeUid.value !== targetUid)
      return { listsMigrated: 0, tasksMigrated: 0 }

    const guestLists = guestRecords.filter(
      (r): r is TodoRecord & { value: TodoListValue } => r.kind === 'list' && r.deletedAt === null && r.value !== null,
    )
    const guestTasks = guestRecords.filter(
      (r): r is TodoRecord & { value: TodoTaskValue } => r.kind === 'task' && r.deletedAt === null && r.value !== null,
    )
    if (!guestLists.length && !guestTasks.length) {
      guestMigratableListCount.value = 0
      guestMigratableTaskCount.value = 0
      guestMigratableCount.value = 0
      return { listsMigrated: 0, tasksMigrated: 0 }
    }

    const existingRecords = new Map(recordsMap.value)
    const liveListIdMap = new Map<string, string>()
    let listsMigrated = 0
    let tasksMigrated = 0

    try {
      for (const list of guestLists) {
        if (partitionEpoch !== targetEpoch || activeUid.value !== targetUid)
          return { listsMigrated, tasksMigrated }
        const destListId = await deterministicMigrationId(targetUid, list.id)
        const legacyListId = deterministicLegacyAndroidMigrationId(targetUid, list.id)
        const existing = existingRecords.get(destListId) ?? existingRecords.get(legacyListId)
        if (!existing) {
          const mutId = await deterministicMigrationId(`${targetUid}:mut`, list.id)
          const res = await engine.enqueueMutation(
            targetUid,
            {
              id: destListId,
              kind: 'list',
              expectedVersion: 0,
              mutationId: mutId,
              createOnly: true,
              value: JSON.parse(JSON.stringify(list.value)) as TodoListValue,
            },
            { localOnly: false },
          )
          if (!res.skipped) {
            existingRecords.set(res.record.id, res.record)
            listsMigrated += 1
          }
          liveListIdMap.set(list.id, destListId)
        }
        else if (existing.deletedAt === null && existing.value !== null) {
          liveListIdMap.set(list.id, existing.id)
        }
      }

      for (const task of guestTasks) {
        if (partitionEpoch !== targetEpoch || activeUid.value !== targetUid)
          return { listsMigrated, tasksMigrated }
        const destTaskId = await deterministicMigrationId(targetUid, task.id)
        const legacyTaskId = deterministicLegacyAndroidMigrationId(targetUid, task.id)
        if (existingRecords.has(destTaskId) || existingRecords.has(legacyTaskId))
          continue
        const cloned = JSON.parse(JSON.stringify(task.value)) as TodoTaskValue
        if ('categories' in cloned) {
          if (cloned.tags === undefined) {
            const legacyTags = readTaskValueTags(cloned)
            if (legacyTags.length > 0)
              cloned.tags = legacyTags
          }
          delete (cloned as Record<string, unknown>).categories
        }
        if (cloned.listId) {
          const mappedListId = liveListIdMap.get(cloned.listId)
          if (mappedListId)
            cloned.listId = mappedListId
          else
            delete cloned.listId
        }
        const mutId = await deterministicMigrationId(`${targetUid}:mut`, task.id)
        const res = await engine.enqueueMutation(
          targetUid,
          {
            id: destTaskId,
            kind: 'task',
            expectedVersion: 0,
            mutationId: mutId,
            createOnly: true,
            value: cloned,
          },
          { localOnly: false },
        )
        if (!res.skipped) {
          existingRecords.set(res.record.id, res.record)
          tasksMigrated += 1
        }
      }
    }
    finally {
      if (partitionEpoch === targetEpoch && activeUid.value === targetUid) {
        if (listsMigrated + tasksMigrated > 0) {
          await refreshFromStorage(targetEpoch, targetUid)
          if (canSyncRemotely())
            void syncNow()
        }
        else {
          await refreshGuestMigratableCount(targetUid, targetEpoch)
        }
      }
    }

    return { listsMigrated, tasksMigrated }
  }

  function isPlainRecord(val: unknown): val is Record<string, unknown> {
    return Boolean(val) && typeof val === 'object' && !Array.isArray(val)
  }

  function isValidBackupDateTime(val: unknown): boolean {
    if (!isPlainRecord(val))
      return false
    if (typeof val.dateTime !== 'string' || !val.dateTime.trim())
      return false
    if (val.timeZone !== undefined && typeof val.timeZone !== 'string')
      return false
    return true
  }

  function validateBackupTaskValue(val: Record<string, unknown>): boolean {
    if (typeof val.title !== 'string' || !val.title.trim())
      return false
    if (
      val.status !== undefined
      && val.status !== 'notStarted'
      && val.status !== 'inProgress'
      && val.status !== 'completed'
      && val.status !== 'waitingOnOthers'
      && val.status !== 'deferred'
    ) {
      return false
    }
    if (val.importance !== undefined && val.importance !== 'low' && val.importance !== 'normal' && val.importance !== 'high')
      return false
    if (val.listId !== undefined && typeof val.listId !== 'string')
      return false
    if (val.myDayDate !== undefined && typeof val.myDayDate !== 'string')
      return false
    if (val.isReminderOn !== undefined && typeof val.isReminderOn !== 'boolean')
      return false
    if (val.body !== undefined) {
      if (typeof val.body === 'string') {
        // Plain string body is valid in TodoTaskValue.
      }
      else if (isPlainRecord(val.body) && typeof val.body.content === 'string') {
        if (val.body.contentType !== undefined && typeof val.body.contentType !== 'string')
          return false
      }
      else {
        return false
      }
    }
    if (val.dueDateTime !== undefined && !isValidBackupDateTime(val.dueDateTime))
      return false
    if (val.completedDateTime !== undefined && !isValidBackupDateTime(val.completedDateTime))
      return false
    if (val.reminderDateTime !== undefined && !isValidBackupDateTime(val.reminderDateTime))
      return false
    if (val.additionalReminders !== undefined) {
      if (!Array.isArray(val.additionalReminders) || val.additionalReminders.length > 4)
        return false
      const seenRemIds = new Set<string>()
      for (const rem of val.additionalReminders) {
        if (!isPlainRecord(rem))
          return false
        if (typeof rem.id !== 'string' || !rem.id.trim() || rem.id.trim().toLowerCase() === 'primary' || seenRemIds.has(rem.id.trim()))
          return false
        seenRemIds.add(rem.id.trim())
        if (!isValidBackupDateTime(rem))
          return false
      }
    }
    if (val.checklistItems !== undefined) {
      if (!Array.isArray(val.checklistItems))
        return false
      for (const step of val.checklistItems) {
        if (!isPlainRecord(step) || typeof step.displayName !== 'string' || typeof step.isChecked !== 'boolean')
          return false
      }
    }
    if (val.linkedResources !== undefined) {
      if (!Array.isArray(val.linkedResources))
        return false
      for (const link of val.linkedResources) {
        if (!isPlainRecord(link))
          return false
        if (link.webUrl !== undefined && typeof link.webUrl !== 'string')
          return false
        if (link.displayName !== undefined && typeof link.displayName !== 'string')
          return false
        if (link.applicationName !== undefined && typeof link.applicationName !== 'string')
          return false
      }
    }
    const rawTags = val.tags !== undefined
      ? val.tags
      : val.categories
    if (rawTags !== undefined && rawTags !== null) {
      if (
        !Array.isArray(rawTags)
        || rawTags.some(item => typeof item !== 'string' || item.includes('\0') || hasUnpairedSurrogate(item))
      ) {
        return false
      }
    }
    return true
  }

  async function importBackupJson(
    rawText: string,
    options?: Pick<ImportRecordsOptions, 'expectedUid' | 'expectedSessionId'>,
  ): Promise<ImportCommitResult> {
    let parsed: unknown
    try {
      parsed = JSON.parse(rawText)
    }
    catch {
      throw new Error('备份文件不是有效的 JSON 格式')
    }

    if (!isPlainRecord(parsed))
      throw new Error('备份文件格式无效')

    const candidate = parsed as { format?: unknown, records?: unknown }
    if (candidate.format !== 'yunlefun/todo-backup' || !Array.isArray(candidate.records))
      throw new Error('不支持的备份格式（需为 yunlefun/todo-backup）')

    const listInputs: Array<ImportRecordInput & { kind: 'list', value: TodoListValue }> = []
    const taskInputs: Array<ImportRecordInput & { kind: 'task', value: TodoTaskValue }> = []
    let invalidCount = 0

    for (const rawRecord of candidate.records) {
      if (!isPlainRecord(rawRecord)) {
        invalidCount += 1
        continue
      }
      const rec = rawRecord as Partial<TodoRecord>
      if (rec.deletedAt !== null && rec.deletedAt !== undefined)
        continue
      if (typeof rec.id !== 'string' || !rec.id.trim() || !isPlainRecord(rec.value)) {
        invalidCount += 1
        continue
      }
      const normalizedId = rec.id.trim().toLowerCase()
      if (rec.kind === 'list') {
        const listVal = rec.value as Record<string, unknown>
        if (typeof listVal.title !== 'string' || !listVal.title.trim()) {
          invalidCount += 1
          continue
        }
        const cloned = JSON.parse(JSON.stringify(listVal)) as TodoListValue
        if (listVal.group !== undefined) {
          const normalizedGroup = normalizeListGroup(listVal.group)
          if (normalizedGroup)
            cloned.group = normalizedGroup
          else
            delete cloned.group
        }
        if (!fitsMutationPayloadLimit(cloned)) {
          invalidCount += 1
          continue
        }
        listInputs.push({
          id: normalizedId,
          kind: 'list',
          value: cloned,
          ...(typeof rec.createdAt === 'string' && rec.createdAt.trim()
            ? {
                createdAt: rec.createdAt.trim(),
              }
            : {}),
          ...(typeof rec.updatedAt === 'string' && rec.updatedAt.trim()
            ? {
                updatedAt: rec.updatedAt.trim(),
              }
            : {}),
        })
      }
      else if (rec.kind === 'task') {
        const taskVal = rec.value as Record<string, unknown>
        if (!validateBackupTaskValue(taskVal)) {
          invalidCount += 1
          continue
        }
        const cloned = JSON.parse(JSON.stringify(taskVal)) as TodoTaskValue
        if (!cloned.status)
          cloned.status = 'notStarted'
        if ('categories' in cloned) {
          const legacyCats = (cloned as Record<string, unknown>).categories
          delete (cloned as Record<string, unknown>).categories
          if (cloned.tags === undefined && Array.isArray(legacyCats))
            cloned.tags = legacyCats as string[]
        }
        if (cloned.tags === null)
          delete cloned.tags
        if (!fitsMutationPayloadLimit(cloned)) {
          invalidCount += 1
          continue
        }
        taskInputs.push({
          id: normalizedId,
          kind: 'task',
          value: cloned,
          ...(typeof rec.lastActivityAt === 'string' && rec.lastActivityAt.trim()
            ? {
                lastActivityAt: rec.lastActivityAt.trim(),
              }
            : {}),
          ...(typeof rec.createdAt === 'string' && rec.createdAt.trim()
            ? {
                createdAt: rec.createdAt.trim(),
              }
            : {}),
          ...(typeof rec.updatedAt === 'string' && rec.updatedAt.trim()
            ? {
                updatedAt: rec.updatedAt.trim(),
              }
            : {}),
        })
      }
      else {
        invalidCount += 1
      }
    }

    if (invalidCount > 0)
      throw new Error(`备份文件中包含 ${invalidCount} 条格式无效或超出大小限制的记录`)

    if (listInputs.length === 0 && taskInputs.length === 0) {
      return {
        importedLists: 0,
        importedTasks: 0,
        skipped: 0,
        aborted: false,
        importedIds: [],
      }
    }

    const validListIds = new Set<string>()
    for (const existing of recordsMap.value.values()) {
      if (existing.kind === 'list' && existing.deletedAt === null)
        validListIds.add(existing.id.toLowerCase())
    }
    for (const list of listInputs) {
      if (!recordsMap.value.has(list.id))
        validListIds.add(list.id)
    }

    for (const task of taskInputs) {
      const refListId = task.value.listId?.trim().toLowerCase()
      if (refListId && validListIds.has(refListId))
        task.value.listId = refListId
      else
        delete task.value.listId
    }

    const allInputs: ImportRecordInput[] = [
      ...listInputs,
      ...taskInputs,
    ]

    const targetUid = activeUid.value
    const targetEpoch = partitionEpoch
    const initialAuth = getAuth()
    const targetSessionId = initialAuth.sessionId ?? null
    const BACKUP_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

    function hasBackupContextChanged(): boolean {
      if (options?.expectedUid && activeUid.value !== options.expectedUid)
        return true
      if (partitionEpoch !== targetEpoch || activeUid.value !== targetUid)
        return true
      const currentAuth = getAuth()
      const currentUid = currentAuth.uid ?? GUEST_PARTITION
      if (currentUid !== targetUid)
        return true
      if (
        targetUid !== GUEST_PARTITION
        && options?.expectedSessionId !== undefined
        && (currentAuth.sessionId ?? null) !== options.expectedSessionId
      ) {
        return true
      }
      if (
        targetUid !== GUEST_PARTITION
        && options?.expectedSessionId === undefined
        && (currentAuth.sessionId ?? null) !== targetSessionId
      ) {
        return true
      }
      return false
    }

    if (
      targetUid !== GUEST_PARTITION
      && isOnlineNow()
      && typeof engine.importApply === 'function'
    ) {
      if (hasBackupContextChanged()) {
        return {
          importedLists: 0,
          importedTasks: 0,
          skipped: 0,
          aborted: true,
          importedIds: [],
        }
      }

      const pendingItems: ImportRecordInput[] = []
      let preSkipped = 0
      for (const item of allInputs) {
        if (recordsMap.value.has(item.id.toLowerCase()))
          preSkipped += 1
        else
          pendingItems.push(item)
      }

      if (pendingItems.length === 0) {
        return {
          importedLists: 0,
          importedTasks: 0,
          skipped: preSkipped,
          aborted: false,
          importedIds: [],
        }
      }

      if (pendingItems.every(item => BACKUP_UUID_RE.test(item.id))) {
        const nowMs = Date.now()
        const maxSkewMs = 5 * 60 * 1000
        const normalizeTs = (raw: string | null | undefined): string | null => {
          if (typeof raw !== 'string' || !raw.trim())
            return null
          const ms = Date.parse(raw)
          if (!Number.isFinite(ms) || ms > nowMs + maxSkewMs)
            return null
          return new Date(Math.min(ms, nowMs)).toISOString()
        }

        const itemById = new Map<string, ImportRecordInput>()
        const wireItems: ImportMutationItem[] = []
        for (const item of pendingItems) {
          const normalizedId = item.id.toLowerCase()
          itemById.set(normalizedId, item)
          let createdAt = normalizeTs(item.createdAt)
          const updatedAt = normalizeTs(item.updatedAt)
          const lastActivityAt = item.kind === 'task' && normalizeTs(item.lastActivityAt)
          if (createdAt && updatedAt && Date.parse(createdAt) > Date.parse(updatedAt))
            createdAt = updatedAt
          const mutationId = await deterministicMigrationId(targetUid, `backup-import:${normalizedId}`)
          wireItems.push({
            mutationId,
            id: normalizedId,
            kind: item.kind,
            version: 0,
            value: item.value,
            ...(createdAt
              ? { createdAt }
              : {}),
            ...(lastActivityAt
              ? { lastActivityAt }
              : {}),
            ...(updatedAt
              ? { updatedAt }
              : {}),
          })
        }

        let importedLists = 0
        let importedTasks = 0
        let skipped = preSkipped
        let limitError: string | undefined
        const importedIds: string[] = []
        const BATCH_SIZE = 50
        let sentAnyBatch = false

        try {
          for (let offset = 0; offset < wireItems.length; offset += BATCH_SIZE) {
            if (hasBackupContextChanged()) {
              return {
                importedLists,
                importedTasks,
                skipped,
                aborted: true,
                importedIds,
              }
            }

            const batch = wireItems.slice(offset, offset + BATCH_SIZE)
            const res = await engine.importApply(
              batch,
              targetUid,
              targetSessionId ?? undefined,
            )
            sentAnyBatch = true

            if (hasBackupContextChanged()) {
              return {
                importedLists,
                importedTasks,
                skipped,
                aborted: true,
                importedIds,
              }
            }

            for (const entry of res.items) {
              const orig = itemById.get(entry.id.toLowerCase())
              if (entry.status === 'created') {
                importedIds.push(entry.id.toLowerCase())
                if (orig?.kind === 'list')
                  importedLists += 1
                else
                  importedTasks += 1
              }
              else if (entry.status === 'limit_exceeded') {
                limitError = '已达到当前账号待办数量上限，部分记录未导入'
              }
              else {
                skipped += 1
              }
            }

            if (limitError)
              break
          }
        }
        catch (error) {
          if (
            !sentAnyBatch
            && importedIds.length === 0
            && (error instanceof TypeError || (error instanceof Error && error.name === 'AbortError'))
          ) {
            return await importRecords(allInputs, options)
          }
          if (error instanceof ReauthRequiredError) {
            if (deps.markReauthRequired)
              deps.markReauthRequired(targetUid, targetSessionId ?? undefined, error.reason)
            else
              sharedTokenManager.markReauthRequired(targetUid, targetSessionId ?? undefined, error.reason)
            return {
              importedLists,
              importedTasks,
              skipped,
              aborted: true,
              error: error.message || formatReauthReasonMessage(error.reason ?? 'session_expired'),
              importedIds,
            }
          }
          const message = error instanceof Error
            ? error.message
            : '云端导入备份失败，请稍后重试'
          if (importedIds.length > 0 && !hasBackupContextChanged())
            await syncNow().catch(() => {})
          return {
            importedLists,
            importedTasks,
            skipped,
            aborted: true,
            error: message,
            importedIds,
          }
        }

        if (importedIds.length > 0 && !hasBackupContextChanged())
          await syncNow()

        return {
          importedLists,
          importedTasks,
          skipped,
          aborted: false,
          ...(limitError
            ? { error: limitError }
            : {}),
          importedIds,
        }
      }
    }

    return await importRecords(allInputs, options)
  }

  function getAllRecords(): TodoRecord[] {
    return [
      ...recordsMap.value.values(),
    ]
  }

  async function importRecords(
    items: ImportRecordInput[],
    onProgressOrOptions?: ((done: number, total: number) => void) | ImportRecordsOptions,
  ): Promise<ImportCommitResult> {
    const resolvedOptions = typeof onProgressOrOptions === 'function'
      ? { onProgress: onProgressOrOptions }
      : (onProgressOrOptions ?? {})
    const onProgress = resolvedOptions.onProgress
    const targetUid = activeUid.value
    const targetEpoch = partitionEpoch
    const localOnly = targetUid === GUEST_PARTITION

    if (
      resolvedOptions.signal?.aborted
      || (resolvedOptions.expectedUid && resolvedOptions.expectedUid !== targetUid)
      || (
        targetUid !== GUEST_PARTITION
        && resolvedOptions.expectedSessionId !== undefined
        && (getAuth().sessionId ?? null) !== resolvedOptions.expectedSessionId
      )
    ) {
      return {
        importedLists: 0,
        importedTasks: 0,
        skipped: 0,
        aborted: true,
        importedIds: [],
      }
    }

    const nextRecords = new Map(recordsMap.value)
    const importedIds: string[] = []
    let importedLists = 0
    let importedTasks = 0
    let skipped = 0
    let aborted = false

    function hasContextChanged(): boolean {
      if (resolvedOptions.signal?.aborted)
        return true
      if (partitionEpoch !== targetEpoch || activeUid.value !== targetUid)
        return true
      if (resolvedOptions.expectedUid && activeUid.value !== resolvedOptions.expectedUid)
        return true
      const auth = getAuth()
      const authUid = auth.uid ?? GUEST_PARTITION
      if (authUid !== targetUid)
        return true
      if (
        targetUid !== GUEST_PARTITION
        && resolvedOptions.expectedSessionId !== undefined
        && (auth.sessionId ?? null) !== resolvedOptions.expectedSessionId
      ) {
        return true
      }
      return false
    }

    let writeError: string | undefined
    try {
      for (let i = 0; i < items.length; i++) {
        if (hasContextChanged()) {
          aborted = true
          break
        }

        const item = items[i]
        const normalizedId = item.id.toLowerCase()
        if (nextRecords.has(normalizedId)) {
          skipped += 1
          onProgress?.(i + 1, items.length)
          continue
        }

        const res = await engine.enqueueMutation(
          targetUid,
          {
            id: normalizedId,
            kind: item.kind,
            expectedVersion: 0,
            value: item.value,
            createOnly: true,
          },
          { localOnly },
        )

        if (res.skipped) {
          skipped += 1
        }
        else {
          let finalRecord = res.record
          if (localOnly && (item.createdAt !== undefined || item.updatedAt !== undefined)) {
            const patchedRecord: TodoRecord = {
              ...finalRecord,
              ...(item.createdAt !== undefined
                ? { createdAt: item.createdAt }
                : {}),
              ...(item.updatedAt !== undefined && item.updatedAt !== null
                ? { updatedAt: item.updatedAt }
                : {}),
            }
            if (item.kind === 'task' && item.lastActivityAt) {
              patchedRecord.lastActivityAt = importedActivity(
                item.lastActivityAt,
                patchedRecord.createdAt,
                patchedRecord.updatedAt,
              )
            }
            await storage.putRecords(targetUid, [patchedRecord])
            finalRecord = patchedRecord
          }
          nextRecords.set(finalRecord.id, finalRecord)
          importedIds.push(finalRecord.id)
          if (item.kind === 'list')
            importedLists += 1
          else
            importedTasks += 1
        }

        onProgress?.(i + 1, items.length)

        if (hasContextChanged()) {
          aborted = true
          break
        }

        if ((i + 1) % 20 === 0 && i + 1 < items.length)
          await new Promise(resolve => setTimeout(resolve, 0))
      }
    }
    catch (error) {
      writeError = error instanceof Error
        ? error.message
        : '写入本地待办失败，请稍后重试。'
      if (partitionEpoch === targetEpoch && activeUid.value === targetUid) {
        await refreshFromStorage(targetEpoch, targetUid).catch(() => {})
        if (importedLists > 0)
          reconcileGroupsFromLists({ authoritative: false, uid: targetUid, epoch: targetEpoch })
      }
      return {
        importedLists,
        importedTasks,
        skipped,
        aborted: true,
        error: writeError,
        importedIds,
      }
    }

    if (aborted || hasContextChanged()) {
      if (partitionEpoch === targetEpoch && activeUid.value === targetUid) {
        await refreshFromStorage(targetEpoch, targetUid).catch(() => {})
        if (importedLists > 0)
          reconcileGroupsFromLists({ authoritative: false, uid: targetUid, epoch: targetEpoch })
      }
      return {
        importedLists,
        importedTasks,
        skipped,
        aborted: true,
        importedIds,
      }
    }

    const totalImported = importedLists + importedTasks
    let syncPromise: Promise<SyncOutcome> | null = null
    if (totalImported > 0) {
      recordsMap.value = nextRecords
      if (!localOnly)
        pendingCount.value += totalImported
      if (importedLists > 0)
        reconcileGroupsFromLists({ authoritative: false, uid: targetUid, epoch: targetEpoch })
      if (canSyncRemotely())
        syncPromise = syncNow()
    }

    return {
      importedLists,
      importedTasks,
      skipped,
      aborted: false,
      importedIds,
      syncPromise,
    }
  }

  async function repairLocalRecordTimestamps(
    repairs: Array<{ id: string, createdAt?: string | null, updatedAt?: string | null, repairUpdatedAt?: boolean }>,
  ): Promise<number> {
    if (!repairs.length)
      return 0
    const targetUid = activeUid.value
    const targetEpoch = partitionEpoch
    const toPersist: TodoRecord[] = []
    const nowMsVal = Date.now()
    for (const item of repairs) {
      const id = item.id.toLowerCase()
      const existing = recordsMap.value.get(id)
      if (!existing || existing.deletedAt !== null)
        continue
      let nextCreatedAt: string | null = existing.createdAt ?? null
      if (nextCreatedAt === null && item.createdAt) {
        const ms = Date.parse(item.createdAt)
        if (Number.isFinite(ms) && ms <= nowMsVal)
          nextCreatedAt = new Date(ms).toISOString()
      }
      let nextUpdatedAt = existing.updatedAt
      if (item.repairUpdatedAt && existing.version === 1 && item.updatedAt) {
        const ms = Date.parse(item.updatedAt)
        if (Number.isFinite(ms) && ms <= nowMsVal)
          nextUpdatedAt = new Date(ms).toISOString()
      }
      if (nextCreatedAt !== null && Date.parse(nextCreatedAt) > Date.parse(nextUpdatedAt))
        nextCreatedAt = nextUpdatedAt
      if (nextCreatedAt === (existing.createdAt ?? null) && nextUpdatedAt === existing.updatedAt)
        continue
      toPersist.push({
        ...existing,
        createdAt: nextCreatedAt,
        updatedAt: nextUpdatedAt,
      })
    }
    if (!toPersist.length)
      return 0
    if (partitionEpoch !== targetEpoch || activeUid.value !== targetUid)
      return 0
    await storage.putRecords(targetUid, toPersist)
    const nextMap = new Map(recordsMap.value)
    for (const rec of toPersist)
      nextMap.set(rec.id, rec)
    recordsMap.value = nextMap
    return toPersist.length
  }

  function resolveLocalCompletedTimestampMs(task: TodoTaskItem): number | null {
    const rawDt = task.value.completedDateTime?.dateTime
    if (typeof rawDt !== 'string')
      return null
    const trimmed = rawDt.trim()
    if (!/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?$/i.test(trimmed))
      return null
    const normalized = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)
      ? trimmed.replace(' ', 'T')
      : `${trimmed.replace(' ', 'T')}Z`
    const parsed = Date.parse(normalized)
    return Number.isFinite(parsed)
      ? parsed
      : null
  }

  function filterLocalCompletedTasks(mode: CompletedCleanupMode, olderThanDays: number | null, nowMsVal = Date.now()): TodoTaskItem[] {
    const cutoffMs = mode === 'older_than_days' && olderThanDays !== null
      ? nowMsVal - olderThanDays * 86_400_000
      : null
    return tasks.value
      .filter((task) => {
        if (task.value.status !== 'completed')
          return false
        if (cutoffMs === null)
          return true
        const completedMs = resolveLocalCompletedTimestampMs(task)
        return completedMs !== null && completedMs <= cutoffMs
      })
      .sort((a, b) => {
        const ma = resolveLocalCompletedTimestampMs(a) ?? parseTimestampMs(a.updatedAt)
        const mb = resolveLocalCompletedTimestampMs(b) ?? parseTimestampMs(b.updatedAt)
        return (ma - mb) || a.id.localeCompare(b.id)
      })
  }

  function getCleanupApiFn() {
    if (deps.cleanupCompletedTasks)
      return deps.cleanupCompletedTasks
    const config = getTodoConfig()
    const client = createTodoApiClient({
      apiOrigin: config.apiOrigin,
      tokenManager: sharedTokenManager,
    })
    return client.cleanupCompletedTasks.bind(client)
  }

  async function previewCompletedCleanup(
    mode: CompletedCleanupMode,
    olderThanDays: number | null = null,
  ): Promise<CompletedCleanupSummary> {
    if (canSyncRemotely()) {
      const auth = getAuth()
      if (!isOnlineNow())
        throw new Error('当前处于离线状态，恢复网络后再清理云端已完成待办')
      const res = await getCleanupApiFn()(
        {
          mode,
          ...(mode === 'older_than_days'
            ? { olderThanDays }
            : {}),
          dryRun: true,
        },
        activeUid.value,
        auth.sessionId ?? undefined,
      )
      return {
        matchedCount: res.matchedCount,
        deletedCount: 0,
        affectedAttachmentCount: res.affectedAttachmentCount,
        isCloud: true,
      }
    }
    const matched = filterLocalCompletedTasks(mode, olderThanDays)
    return {
      matchedCount: matched.length,
      deletedCount: 0,
      affectedAttachmentCount: 0,
      isCloud: false,
    }
  }

  async function executeCompletedCleanup(
    mode: CompletedCleanupMode,
    olderThanDays: number | null = null,
  ): Promise<CompletedCleanupSummary> {
    if (canSyncRemotely()) {
      if (!isOnlineNow())
        throw new Error('当前处于离线状态，恢复网络后再清理云端已完成待办')
      const auth = getAuth()
      const targetUid = activeUid.value
      const targetSessionId = auth.sessionId ?? undefined
      const cleanupFn = getCleanupApiFn()

      // Best-effort pre-sync so tasks just reopened locally are pushed before server cleanup.
      try {
        await syncNow()
      }
      catch {
        // Proceed if pre-sync fails non-fatally; server checks status='completed'.
      }

      let matchedCount = 0
      let deletedCount = 0
      let affectedAttachmentCount = 0
      const maxRounds = 100
      for (let round = 0; round < maxRounds; round += 1) {
        if (activeUid.value !== targetUid)
          throw new Error('账号已切换，已停止清理')
        const res = await cleanupFn(
          {
            mode,
            ...(mode === 'older_than_days'
              ? { olderThanDays }
              : {}),
            dryRun: false,
            limit: 200,
          },
          targetUid,
          targetSessionId,
        )
        if (round === 0)
          matchedCount = res.matchedCount
        deletedCount += res.deletedCount
        affectedAttachmentCount += res.affectedAttachmentCount
        if (!res.hasMore || res.deletedCount === 0)
          break
      }

      // Pull tombstones and automatically retry any locally deferred 402 tasks into freed slots.
      try {
        await syncNow()
      }
      catch {
        await refreshFromStorage()
      }

      return {
        matchedCount,
        deletedCount,
        affectedAttachmentCount,
        isCloud: true,
      }
    }

    const targets = filterLocalCompletedTasks(mode, olderThanDays)
    let deletedCount = 0
    for (const target of targets) {
      const ok = await deleteTask(target.id)
      if (ok)
        deletedCount += 1
    }
    return {
      matchedCount: targets.length,
      deletedCount,
      affectedAttachmentCount: 0,
      isCloud: false,
    }
  }

  return {
    activeUid,
    loading,
    loadError,
    initialized,
    syncing,
    pendingCount,
    guestMigratableCount,
    guestMigratableListCount,
    guestMigratableTaskCount,
    lastSyncedAt,
    startupView,
    setStartupView,
    myDayDisplayStrategy,
    setMyDayDisplayStrategy,
    draggingTaskId,
    pendingStartupSharedListId,
    clearPendingStartupSharedList,
    activeNav,
    navigationRevision,
    sortMode,
    ignoreOrganizing,
    todayKey,
    nowMs,
    selectedTaskId,
    searchQuery,
    tagFilter,
    selectedTag,
    availableTags,
    currentViewTags,
    uncategorizedCount,
    currentViewMode,
    setViewMode,
    notices,
    lastSyncNotices,
    lastSyncOutcomes,
    deferredTaskErrors,
    lists,
    listGroups,
    sidebarItems,
    ungroupedLists,
    tasks,
    listTitleMap,
    smartCounts,
    listTaskCounts,
    activeTasks,
    completedTasks,
    plannedGroups,
    viewProgress,
    selectedTask,
    myDaySuggestions,
    currentHeading,
    configureDeps,
    refreshFromStorage,
    applyServerRecord,
    getTaskById,
    subscribeExternalGroupChanges,
    switchPartition,
    retryLoadPartition,
    syncNow,
    createTask,
    updateTask,
    moveTaskToList,
    batchUpdateOverdueDueDate,
    batchDeleteTasks,
    batchMoveTasksToList,
    batchSetTasksCompleted,
    batchSetTasksImportant,
    batchSetTasksMyDay,
    restoreTaskDueDates,
    reorderTasks,
    completeTask,
    undoCompleteTask,
    toggleTaskComplete,
    toggleTaskImportant,
    toggleTaskMyDay,
    addTaskToMyDay,
    addChecklistItem,
    renameChecklistItem,
    toggleChecklistItem,
    removeChecklistItem,
    reorderChecklistItems,
    deleteTask,
    previewCompletedCleanup,
    executeCompletedCleanup,
    restoreDeletedTask,
    createList,
    updateList,
    renameList,
    assignListToGroup,
    createGroup,
    renameGroup,
    ungroupLists,
    toggleGroupExpanded,
    moveGroup,
    async syncSidebarRevision(revision: number) {
      const epoch = partitionEpoch
      if (inFlightSync)
        await inFlightSync
      if (epoch === partitionEpoch && revision > (groupStorage.loadMeta(activeUid.value).revision ?? 0))
        await syncNow()
    },
    moveSidebarItem,
    nudgeSidebarItem,
    reorderGroups,
    deleteList,
    exportJson,
    migrateGuestDataToActiveAccount,
    importBackupJson,
    getAllRecords,
    importRecords,
    repairLocalRecordTimestamps,
    refreshTodayKey,
    dismissNotice,
  }
})
