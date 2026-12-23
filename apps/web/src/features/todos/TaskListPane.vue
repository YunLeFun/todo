<script setup lang="ts">
import type { PlannedHorizonBucket } from './date-utils'
import type { MyDayDisplayStrategy } from './myday-strategy'
import type { PlannedTaskGroup, TodoSortMode, TodoTaskItem } from './store'
import type { TaskContextMenuPosition } from './TaskContextMenu.vue'
import type { TagGroupBucket, TodoStatus } from '@/features/sync'
import { refDebounced, useOnline, useScroll } from '@vueuse/core'
import {
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogOverlay,
  AlertDialogPortal,
  AlertDialogRoot,
  AlertDialogTitle,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogOverlay,
  DialogPortal,
  DialogRoot,
  DialogTitle,
} from 'reka-ui'
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { useAuth } from '@/features/auth'
import {
  extractDueDateInput,
  getTagColorStyle,
  groupTasksByTag,
  isReminderActive,
  normalizeTags,
  parseQuickAddTags,
  parseReminderDate,
  readTaskValueTags,
  tagLookupKey,
} from '@/features/sync'
import { formatHeaderDate } from './date-utils'
import { parseListTitle } from './list-title'
import { getMyDayStrategyMeta, MYDAY_STRATEGY_OPTIONS } from './myday-strategy'
import QuickAddBar from './QuickAddBar.vue'
import { isTaskInMyDay, TASK_DRAG_MIME, TASK_DRAG_TEXT_PREFIX, useTodoStore } from './store'
import TaskContextMenu from './TaskContextMenu.vue'
import TaskItem from './TaskItem.vue'
import { useToast } from './use-toast'
import { ACCENT_STYLES, SMART_VIEW_META } from './view-theme'

withDefaults(defineProps<Props>(), {
  keyboardTaskId: null,
})

const emit = defineEmits<{
  openSmartAdd: [payload?: { text: string, tag?: string, clear: () => void }]
  openSidebar: []
  copyCurrentListToShared: [listId: string]
}>()

const MyDaySuggestionsDialog = defineAsyncComponent(() => import('./MyDaySuggestionsDialog.vue'))
const AddExistingTasksDialog = defineAsyncComponent(() => import('./AddExistingTasksDialog.vue'))

interface Props {
  keyboardTaskId?: string | null
}

const COMPLETE_LINGER_MS = 650

const store = useTodoStore()
const { sessionId, isAuthenticated, needsReauth, startLogin } = useAuth()
const { showToast, dismissToast } = useToast()
const isOnline = useOnline()

const scrollContainerRef = ref<HTMLElement | null>(null)
const { arrivedState } = useScroll(scrollContainerRef)
const isScrolled = computed(() => !arrivedState.top)

const quickAddRef = ref<InstanceType<typeof QuickAddBar> | null>(null)
const searchInputRef = ref<HTMLInputElement | null>(null)
const mobileSearchInputRef = ref<HTMLInputElement | null>(null)
const showCompleted = ref(false)
const mobileSearchOpen = ref(false)
const mobileQuickAddOpen = ref(false)
const suggestionsOpen = ref(false)
const myDayStrategyMenuOpen = ref(false)
const myDayStrategyTriggerRef = ref<HTMLButtonElement | null>(null)
const myDayStrategyMenuRef = ref<HTMLDivElement | null>(null)
const myDayStrategyCoords = ref<{ right: number, top: number }>({ right: 16, top: 64 })
const pendingDeleteTask = shallowRef<TodoTaskItem | null>(null)
const deletingPersonalTask = shallowRef(false)
const pendingBatchClearOverdueIds = shallowRef<string[] | null>(null)
const batchUpdatingOverdue = shallowRef(false)
const isMultiSelectMode = ref(false)
const selectedTaskIds = ref<string[]>([])
const lastMultiSelectAnchorId = ref<string | null>(null)
const batchMoveMenuOpen = ref(false)
const batchDeleteConfirmOpen = ref(false)
const batchActionBusy = ref(false)
const addExistingDialogOpen = ref(false)
const contextMenuOpen = ref(false)
const contextMenuTaskId = ref<string | null>(null)
const contextMenuPos = ref<TaskContextMenuPosition>({ x: 0, y: 0 })
const contextMenuTask = computed(() => (contextMenuTaskId.value
  ? store.tasks.find(t => t.id === contextMenuTaskId.value) ?? null
  : null))
const currentMyDayStrategyMeta = computed(() => getMyDayStrategyMeta(store.myDayDisplayStrategy))
const myDayStrategyMenuStyle = computed(() => ({
  right: `${myDayStrategyCoords.value.right}px`,
  top: `${myDayStrategyCoords.value.top}px`,
}))
const rawSearch = ref(store.searchQuery)
const debouncedSearch = refDebounced(rawSearch, 120)

watch(debouncedSearch, (val) => {
  store.searchQuery = val
})

const sortLabels: Record<TodoSortMode, string> = {
  updated: '最近更新',
  created: '创建时间',
  dueDate: '截止日期',
  importance: '重要优先',
  manual: '自定义排序',
}

function cycleSortMode() {
  const order: TodoSortMode[] = [
    'updated',
    'created',
    'dueDate',
    'importance',
    'manual',
  ]
  const next = order[(order.indexOf(store.sortMode) + 1) % order.length]
  store.sortMode = next
}

const isTodayView = computed(() => store.activeNav.type === 'smart' && store.activeNav.key === 'today')
const isCompletedView = computed(() => store.activeNav.type === 'smart' && store.activeNav.key === 'completed')
const showListBadges = computed(() => store.activeNav.type === 'smart')
const showMyDayBadges = computed(() => !isTodayView.value)

function isTaskReminderOverdue(task: TodoTaskItem): boolean {
  if (!isReminderActive(task.value))
    return false
  const parsed = parseReminderDate(task.value.reminderDateTime)
  return parsed
    ? parsed.getTime() < store.nowMs
    : false
}

const parsedCurrentListTitle = computed(() => {
  if (store.activeNav.type !== 'list')
    return null
  return parseListTitle(store.currentHeading)
})

const currentCustomList = computed(() => {
  const nav = store.activeNav
  if (nav.type !== 'list')
    return null
  return store.lists.find(l => l.id === nav.listId) ?? null
})

const headerTitle = computed(() => {
  return parsedCurrentListTitle.value
    ? parsedCurrentListTitle.value.label
    : store.currentHeading
})

const activeTheme = computed(() => {
  const nav = store.activeNav
  if (nav.type === 'smart') {
    return SMART_VIEW_META[nav.key]
  }
  return {
    icon: 'i-lucide-list',
    canvasClass: ACCENT_STYLES.blue.canvasClass,
    iconBgClass: 'bg-bg-soft',
    iconTextClass: 'text-fg-muted',
    ringStrokeVar: 'var(--ylf-c-brand)',
    emptyTitle: '这个清单还是空的',
    emptyDescription: '在上方写下第一件事，它会自动归类到此清单中',
  }
})

const todaySummary = computed(() => formatHeaderDate(store.todayKey))

const groupTitleClasses: Record<'coral' | 'blue' | 'cyan' | 'neutral', string> = {
  coral: 'text-danger-text',
  blue: 'text-fg-muted',
  cyan: 'text-fg-muted',
  neutral: 'text-fg-muted',
}

interface LingeringCompletionEntry {
  task: TodoTaskItem
  insertAfterId: string | null
  groupKey: PlannedHorizonBucket | null
  seq: number
  previousStatus: TodoStatus
  spawnedChildId?: string
  toastId: string
}

const lingeringEntries = ref<Map<string, LingeringCompletionEntry>>(new Map())
const lingerTimers = new Map<string, ReturnType<typeof setTimeout>>()

const visibleTodayOverdueTasks = computed(() => {
  if (!isTodayView.value || store.myDayDisplayStrategy !== 'includeOverdue')
    return []
  return store.activeTasks.filter((task) => {
    if (lingeringEntries.value.has(task.id))
      return false
    const due = extractDueDateInput(task.value)
    return Boolean(due && due < store.todayKey)
  })
})

function clearAllLingerTimers() {
  for (const timer of lingerTimers.values())
    clearTimeout(timer)
  lingerTimers.clear()
  if (lingeringEntries.value.size > 0)
    lingeringEntries.value = new Map()
}

onBeforeUnmount(() => {
  clearAllLingerTimers()
  detachMyDayStrategyMenuListeners()
  if (store.draggingTaskId)
    store.draggingTaskId = null
})

watch(() => store.activeUid, () => {
  clearAllLingerTimers()
  contextMenuOpen.value = false
  contextMenuTaskId.value = null
  myDayStrategyMenuOpen.value = false
  pendingBatchClearOverdueIds.value = null
})

watch(() => store.activeNav, () => {
  clearAllLingerTimers()
  contextMenuOpen.value = false
  contextMenuTaskId.value = null
  myDayStrategyMenuOpen.value = false
}, { deep: true })

const isPlannedGrouped = computed(() => {
  return store.activeNav.type === 'smart' && store.activeNav.key === 'planned' && store.sortMode !== 'importance'
})

const lingeringSpawnedChildIds = computed(() => {
  const ids = new Set<string>()
  for (const entry of lingeringEntries.value.values()) {
    if (entry.spawnedChildId)
      ids.add(entry.spawnedChildId)
  }
  return ids
})

function insertLingeringTasks(
  baseTasks: TodoTaskItem[],
  groupKey: PlannedHorizonBucket | null,
  includeAnyGroup = false,
): TodoTaskItem[] {
  const next = baseTasks.filter(t => !lingeringSpawnedChildIds.value.has(t.id) && !lingeringEntries.value.has(t.id))
  for (const entry of lingeringEntries.value.values()) {
    if (!includeAnyGroup && entry.groupKey !== groupKey)
      continue
    const latest = store.tasks.find(t => t.id === entry.task.id) ?? entry.task
    if (entry.insertAfterId === null) {
      next.unshift(latest)
      continue
    }
    const afterIndex = next.findIndex(t => t.id === entry.insertAfterId)
    if (afterIndex === -1)
      next.unshift(latest)
    else
      next.splice(afterIndex + 1, 0, latest)
  }
  return next
}

const displayedActiveTasks = computed(() => {
  if (lingeringEntries.value.size === 0)
    return store.activeTasks
  if (isPlannedGrouped.value)
    return []
  return insertLingeringTasks(store.activeTasks, null, true)
})

const draggedTaskId = ref<string | null>(null)
const dragOverTaskId = ref<string | null>(null)
const dragDropPosition = ref<'before' | 'after' | null>(null)

const isTagGrouped = computed(() => {
  return !isCompletedView.value && !isPlannedGrouped.value && store.currentViewMode === 'byTag'
})

const displayedTagGroups = computed(() => {
  if (!isTagGrouped.value)
    return []
  return groupTasksByTag(
    displayedActiveTasks.value,
    task => readTaskValueTags(task.value),
    {
      tagFilter: store.tagFilter,
      searchQuery: store.searchQuery,
    },
  )
})

const canDragReorder = computed(() => {
  return !isCompletedView.value
    && !isPlannedGrouped.value
    && !isTagGrouped.value
    && !store.searchQuery.trim()
    && store.tagFilter.kind === 'all'
    && store.activeTasks.length > 1
    && lingeringEntries.value.size === 0
})

function resetDragState() {
  draggedTaskId.value = null
  dragOverTaskId.value = null
  dragDropPosition.value = null
  store.draggingTaskId = null
}

function handleTaskDragStart(taskId: string, event: DragEvent) {
  if (lingeringEntries.value.has(taskId)) {
    event.preventDefault()
    return
  }
  draggedTaskId.value = taskId
  store.draggingTaskId = taskId
  dragOverTaskId.value = canDragReorder.value
    ? taskId
    : null
  dragDropPosition.value = null
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData(TASK_DRAG_MIME, taskId)
    event.dataTransfer.setData('text/plain', `${TASK_DRAG_TEXT_PREFIX}${taskId}`)
  }
}

function handleTaskDragOver(taskId: string, event: DragEvent) {
  if (!canDragReorder.value || !draggedTaskId.value || draggedTaskId.value === taskId)
    return
  event.preventDefault()
  if (event.dataTransfer)
    event.dataTransfer.dropEffect = 'move'
  const currentTarget = event.currentTarget as HTMLElement | null
  if (currentTarget) {
    const rect = currentTarget.getBoundingClientRect()
    dragDropPosition.value = event.clientY < rect.top + rect.height / 2
      ? 'before'
      : 'after'
  }
  else {
    dragDropPosition.value = 'after'
  }
  dragOverTaskId.value = taskId
}

function handleTaskDrop(targetTaskId: string, event: DragEvent) {
  event.preventDefault()
  const sourceId = draggedTaskId.value
  const position = dragDropPosition.value ?? 'after'
  resetDragState()
  if (!canDragReorder.value || !sourceId || sourceId === targetTaskId)
    return

  const orderedIds = displayedActiveTasks.value.map(t => t.id)
  const fromIndex = orderedIds.indexOf(sourceId)
  const rawTargetIndex = orderedIds.indexOf(targetTaskId)
  if (fromIndex === -1 || rawTargetIndex === -1)
    return

  let toIndex = position === 'before'
    ? rawTargetIndex
    : rawTargetIndex + 1
  if (fromIndex < toIndex)
    toIndex -= 1
  if (fromIndex === toIndex || toIndex < 0 || toIndex >= orderedIds.length)
    return

  void store.reorderTasks(orderedIds, fromIndex, toIndex)
}

const displayedCompletedTasks = computed(() => {
  if (lingeringEntries.value.size === 0)
    return store.completedTasks
  return store.completedTasks.filter(t => !lingeringEntries.value.has(t.id))
})

const displayedPlannedGroups = computed<PlannedTaskGroup[]>(() => {
  if (!isPlannedGrouped.value)
    return []
  if (lingeringEntries.value.size === 0)
    return store.plannedGroups

  const groupMeta: Record<PlannedHorizonBucket, { label: string, tone: PlannedTaskGroup['tone'] }> = {
    overdue: { label: '已逾期', tone: 'coral' },
    today: { label: '今天', tone: 'blue' },
    tomorrow: { label: '明天', tone: 'cyan' },
    later: { label: '更晚', tone: 'neutral' },
  }
  const order: PlannedHorizonBucket[] = [
    'overdue',
    'today',
    'tomorrow',
    'later',
  ]
  const byKey = new Map(store.plannedGroups.map(g => [g.key, g]))
  const result: PlannedTaskGroup[] = []

  for (const key of order) {
    const existing = byKey.get(key)
    const tasks = insertLingeringTasks(existing?.tasks ?? [], key)
    if (tasks.length > 0) {
      result.push({
        key,
        label: existing?.label ?? groupMeta[key].label,
        tone: existing?.tone ?? groupMeta[key].tone,
        tasks,
      })
    }
  }
  return result
})

const displayedNavigableTasks = computed(() => {
  if (isCompletedView.value)
    return displayedCompletedTasks.value
  if (displayedPlannedGroups.value.length > 0)
    return displayedPlannedGroups.value.flatMap(group => group.tasks)
  return displayedActiveTasks.value
})

function findTaskLingerPlacement(taskId: string): { insertAfterId: string | null, groupKey: PlannedHorizonBucket | null } {
  if (displayedPlannedGroups.value.length > 0) {
    for (const group of displayedPlannedGroups.value) {
      const idx = group.tasks.findIndex(t => t.id === taskId)
      if (idx !== -1) {
        return {
          insertAfterId: idx > 0
            ? group.tasks[idx - 1].id
            : null,
          groupKey: group.key,
        }
      }
    }
  }
  const idx = displayedActiveTasks.value.findIndex(t => t.id === taskId)
  return {
    insertAfterId: idx > 0
      ? displayedActiveTasks.value[idx - 1].id
      : null,
    groupKey: null,
  }
}

function getTaskListName(listId?: string): string | undefined {
  return listId
    ? store.listTitleMap.get(listId)
    : undefined
}

function clearSearch() {
  rawSearch.value = ''
  store.searchQuery = ''
}

async function toggleCompleteWithUndo(taskId: string, options?: { immediate?: boolean }) {
  const originUid = store.activeUid
  const originSessionId = sessionId.value

  const existingLinger = lingeringEntries.value.get(taskId)
  if (existingLinger) {
    const existingTimer = lingerTimers.get(taskId)
    if (existingTimer !== undefined) {
      clearTimeout(existingTimer)
      lingerTimers.delete(taskId)
    }
    const next = new Map(lingeringEntries.value)
    next.delete(taskId)
    lingeringEntries.value = next
    dismissToast(existingLinger.toastId)
    const undone = await store.undoCompleteTask(
      taskId,
      existingLinger.seq,
      existingLinger.previousStatus,
      existingLinger.spawnedChildId,
    )
    if (!undone)
      await store.toggleTaskComplete(taskId)
    return
  }

  const target = store.tasks.find(t => t.id === taskId)
  if (!target)
    return

  if (target.value.status === 'completed') {
    await store.toggleTaskComplete(taskId)
    return
  }

  const originNavKey = JSON.stringify(store.activeNav)
  const placement = findTaskLingerPlacement(taskId)
  const title = target.value.title

  // Persist completion immediately so reload/navigation/account switch never loses it.
  const completion = await store.completeTask(taskId)
  if (!completion)
    return
  if (store.activeUid !== originUid || sessionId.value !== originSessionId)
    return

  const extra = completion.spawnedChildId
    ? '，已生成下一次重复任务'
    : ''
  const toastId = showToast({
    message: `已完成「${title}」${extra}`,
    tone: 'success',
    scopeKey: `${originUid}:${originSessionId ?? ''}`,
    actionLabel: '撤销',
    onAction: async () => {
      if (store.activeUid !== originUid || sessionId.value !== originSessionId)
        return
      const activeTimer = lingerTimers.get(taskId)
      if (activeTimer !== undefined) {
        clearTimeout(activeTimer)
        lingerTimers.delete(taskId)
      }
      if (lingeringEntries.value.has(taskId)) {
        const next = new Map(lingeringEntries.value)
        next.delete(taskId)
        lingeringEntries.value = next
      }
      await store.undoCompleteTask(taskId, completion.seq, completion.previousStatus, completion.spawnedChildId)
    },
  })

  if (JSON.stringify(store.activeNav) !== originNavKey)
    return

  const prefersReduced = typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches

  if (!options?.immediate && !prefersReduced) {
    const completedSnapshot = store.tasks.find(t => t.id === taskId) ?? target
    const next = new Map(lingeringEntries.value)
    next.set(taskId, {
      task: completedSnapshot,
      insertAfterId: placement.insertAfterId,
      groupKey: placement.groupKey,
      seq: completion.seq,
      previousStatus: completion.previousStatus,
      spawnedChildId: completion.spawnedChildId,
      toastId,
    })
    lingeringEntries.value = next

    const timer = setTimeout(() => {
      lingerTimers.delete(taskId)
      const updated = new Map(lingeringEntries.value)
      updated.delete(taskId)
      lingeringEntries.value = updated
    }, COMPLETE_LINGER_MS)
    lingerTimers.set(taskId, timer)
  }
}

async function handleMobileAddClick() {
  mobileQuickAddOpen.value = true
  await nextTick()
  scrollContainerRef.value?.scrollTo({ top: 0, behavior: 'smooth' })
  quickAddRef.value?.focus()
}

function handleQuickAddBlurEmpty() {
  mobileQuickAddOpen.value = false
}

async function confirmDeletePersonalTask() {
  const target = pendingDeleteTask.value
  if (!target || deletingPersonalTask.value)
    return
  deletingPersonalTask.value = true
  try {
    const deleted = await store.deleteTask(target.id)
    pendingDeleteTask.value = null
    if (deleted)
      showToast({ message: `已删除「${target.value.title}」`, tone: 'default' })
  }
  finally {
    deletingPersonalTask.value = false
  }
}

function requestDeletePersonalTask(taskId: string) {
  const task = store.tasks.find(t => t.id === taskId)
  if (!task)
    return
  pendingDeleteTask.value = task
}

function updateMyDayStrategyMenuPosition() {
  const trigger = myDayStrategyTriggerRef.value
  if (!trigger || typeof window === 'undefined')
    return
  const rect = trigger.getBoundingClientRect()
  myDayStrategyCoords.value = {
    right: Math.max(8, Math.round(window.innerWidth - rect.right)),
    top: Math.max(8, Math.round(rect.bottom + 6)),
  }
}

function closeMyDayStrategyMenu(restoreFocus = false) {
  if (!myDayStrategyMenuOpen.value)
    return
  myDayStrategyMenuOpen.value = false
  if (restoreFocus)
    myDayStrategyTriggerRef.value?.focus()
}

function handleMyDayStrategyMenuKeydown(event: KeyboardEvent) {
  if (!myDayStrategyMenuOpen.value)
    return
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    closeMyDayStrategyMenu(true)
    return
  }
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    const items = myDayStrategyMenuRef.value
      ? [
          ...myDayStrategyMenuRef.value.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'),
        ]
      : []
    if (!items.length)
      return
    event.preventDefault()
    const currentIndex = items.indexOf(document.activeElement as HTMLButtonElement)
    const step = event.key === 'ArrowDown'
      ? 1
      : -1
    const nextIndex = currentIndex < 0
      ? (step > 0
          ? 0
          : items.length - 1)
      : (currentIndex + step + items.length) % items.length
    items[nextIndex]?.focus()
  }
}

function handleMyDayStrategyOutsidePointerDown(event: PointerEvent) {
  const target = event.target as Node | null
  if (!target)
    return
  if (myDayStrategyMenuRef.value?.contains(target) || myDayStrategyTriggerRef.value?.contains(target))
    return
  closeMyDayStrategyMenu(false)
}

function detachMyDayStrategyMenuListeners() {
  if (typeof window === 'undefined')
    return
  window.removeEventListener('keydown', handleMyDayStrategyMenuKeydown, true)
  window.removeEventListener('pointerdown', handleMyDayStrategyOutsidePointerDown, true)
  window.removeEventListener('resize', handleMyDayStrategyViewportChange)
  window.removeEventListener('scroll', handleMyDayStrategyViewportChange, true)
}

function handleMyDayStrategyViewportChange() {
  closeMyDayStrategyMenu(false)
}

watch(myDayStrategyMenuOpen, async (isOpen) => {
  if (typeof window === 'undefined')
    return
  if (isOpen) {
    updateMyDayStrategyMenuPosition()
    window.addEventListener('keydown', handleMyDayStrategyMenuKeydown, true)
    window.addEventListener('pointerdown', handleMyDayStrategyOutsidePointerDown, true)
    window.addEventListener('resize', handleMyDayStrategyViewportChange)
    window.addEventListener('scroll', handleMyDayStrategyViewportChange, true)
    await nextTick()
    updateMyDayStrategyMenuPosition()
    myDayStrategyMenuRef.value?.querySelector<HTMLButtonElement>('[role="menuitemradio"][aria-checked="true"]')?.focus()
  }
  else {
    detachMyDayStrategyMenuListeners()
  }
}, { flush: 'post' })

function toggleMyDayStrategyMenu() {
  if (myDayStrategyMenuOpen.value) {
    closeMyDayStrategyMenu()
    return
  }
  updateMyDayStrategyMenuPosition()
  myDayStrategyMenuOpen.value = true
}

function selectMyDayStrategy(strategy: MyDayDisplayStrategy) {
  store.setMyDayDisplayStrategy(strategy)
  closeMyDayStrategyMenu(true)
}

function openTaskContextMenu(taskId: string, event: MouseEvent) {
  event.preventDefault()
  event.stopPropagation()
  contextMenuTaskId.value = taskId
  contextMenuPos.value = { x: event.clientX, y: event.clientY }
  contextMenuOpen.value = true
}

function openTaskMoreMenu(taskId: string, event: MouseEvent) {
  event.preventDefault()
  event.stopPropagation()
  const target = event.currentTarget as HTMLElement | null
  if (target) {
    const rect = target.getBoundingClientRect()
    contextMenuPos.value = { x: rect.left - 180, y: rect.bottom + 4 }
  }
  else {
    contextMenuPos.value = { x: event.clientX, y: event.clientY }
  }
  contextMenuTaskId.value = taskId
  contextMenuOpen.value = true
}

async function handleContextMenuSetDueDate(taskId: string, dueDate: string | null) {
  const originUid = store.activeUid
  const originSessionId = sessionId.value
  const target = store.tasks.find(t => t.id === taskId)
  if (!target)
    return
  const previousDueDate = extractDueDateInput(target.value) || null
  if (previousDueDate === dueDate)
    return
  const ok = await store.updateTask(taskId, { dueDate })
  if (!ok || store.activeUid !== originUid || sessionId.value !== originSessionId)
    return
  if (dueDate === null) {
    showToast({
      message: `已清除「${target.value.title}」的截止日期`,
      scopeKey: `${originUid}:${originSessionId ?? ''}`,
      actionLabel: '撤销',
      onAction: async () => {
        if (store.activeUid !== originUid || sessionId.value !== originSessionId)
          return
        await store.updateTask(taskId, { dueDate: previousDueDate })
      },
    })
  }
}

async function handleContextMenuMoveToList(taskId: string, listId: string | null) {
  const originUid = store.activeUid
  const originSessionId = sessionId.value
  const target = store.tasks.find(t => t.id === taskId)
  const result = await store.moveTaskToList(taskId, listId)
  if (!result.changed || store.activeUid !== originUid || sessionId.value !== originSessionId)
    return
  const targetLabel = listId
    ? (store.listTitleMap.get(listId) ?? '目标清单')
    : '收集箱'
  showToast({
    message: `已将「${target?.value.title ?? '待办'}」移至「${targetLabel}」`,
    scopeKey: `${originUid}:${originSessionId ?? ''}`,
    actionLabel: '撤销',
    onAction: async () => {
      if (store.activeUid !== originUid || sessionId.value !== originSessionId)
        return
      await store.moveTaskToList(taskId, result.previousListId)
    },
  })
}

function getOverdueActionTargets(tasks: TodoTaskItem[]): TodoTaskItem[] {
  return tasks.filter(task => task.value.status !== 'completed' && !lingeringEntries.value.has(task.id))
}

async function rescheduleOverdueToToday(tasks: TodoTaskItem[]) {
  const targets = getOverdueActionTargets(tasks)
  if (!targets.length || batchUpdatingOverdue.value)
    return
  const originUid = store.activeUid
  const originSessionId = sessionId.value
  batchUpdatingOverdue.value = true
  try {
    const updated = await store.batchUpdateOverdueDueDate(targets.map(t => t.id), store.todayKey)
    if (!updated.length || store.activeUid !== originUid || sessionId.value !== originSessionId)
      return
    showToast({
      message: `已将 ${updated.length} 项已逾期任务顺延到今天`,
      scopeKey: `${originUid}:${originSessionId ?? ''}`,
      actionLabel: '撤销',
      onAction: async () => {
        if (store.activeUid !== originUid || sessionId.value !== originSessionId)
          return
        await store.restoreTaskDueDates(updated)
      },
    })
  }
  finally {
    batchUpdatingOverdue.value = false
  }
}

async function executeClearOverdueDueDates(taskIds: string[]) {
  if (!taskIds.length || batchUpdatingOverdue.value)
    return
  const originUid = store.activeUid
  const originSessionId = sessionId.value
  batchUpdatingOverdue.value = true
  try {
    const updated = await store.batchUpdateOverdueDueDate(taskIds, null)
    pendingBatchClearOverdueIds.value = null
    if (!updated.length || store.activeUid !== originUid || sessionId.value !== originSessionId)
      return
    showToast({
      message: `已清除 ${updated.length} 项已逾期任务的截止日期`,
      scopeKey: `${originUid}:${originSessionId ?? ''}`,
      actionLabel: '撤销',
      onAction: async () => {
        if (store.activeUid !== originUid || sessionId.value !== originSessionId)
          return
        await store.restoreTaskDueDates(updated)
      },
    })
  }
  finally {
    batchUpdatingOverdue.value = false
  }
}

function requestClearOverdueDueDates(tasks: TodoTaskItem[]) {
  const targets = getOverdueActionTargets(tasks)
  if (!targets.length || batchUpdatingOverdue.value)
    return
  if (targets.length === 1) {
    void executeClearOverdueDueDates([targets[0].id])
    return
  }
  pendingBatchClearOverdueIds.value = targets.map(t => t.id)
}

async function focusQuickAdd() {
  if (typeof window !== 'undefined' && window.innerWidth < 768 && !mobileQuickAddOpen.value) {
    mobileQuickAddOpen.value = true
    await nextTick()
  }
  quickAddRef.value?.focus()
}

async function focusSearch() {
  if (window.innerWidth < 640) {
    mobileSearchOpen.value = true
    await nextTick()
    mobileSearchInputRef.value?.focus()
  }
  else {
    searchInputRef.value?.focus()
  }
}

function toggleTagFilter(tag: string) {
  const nextKey = tagLookupKey(tag)
  const currentKey = store.tagFilter.kind === 'tag'
    ? tagLookupKey(store.tagFilter.tag)
    : ''
  store.tagFilter = currentKey === nextKey
    ? { kind: 'all' }
    : { kind: 'tag', tag }
}

function toggleUncategorizedFilter() {
  store.tagFilter = store.tagFilter.kind === 'uncategorized'
    ? { kind: 'all' }
    : { kind: 'uncategorized' }
}

function toggleViewMode() {
  store.setViewMode(store.currentViewMode === 'byTag'
    ? 'flat'
    : 'byTag')
}

const activeGroupQuickAddId = ref<string | null>(null)
const groupQuickAddTitle = ref('')
const groupQuickAddSubmitting = ref(false)

watch(
  () => JSON.stringify(store.activeNav),
  () => {
    activeGroupQuickAddId.value = null
    groupQuickAddTitle.value = ''
  },
)

function openGroupQuickAdd(groupId: string) {
  if (activeGroupQuickAddId.value === groupId) {
    activeGroupQuickAddId.value = null
    groupQuickAddTitle.value = ''
    return
  }
  activeGroupQuickAddId.value = groupId
  groupQuickAddTitle.value = ''
}

async function submitGroupQuickAdd(group: TagGroupBucket<TodoTaskItem>) {
  if (groupQuickAddSubmitting.value)
    return
  const raw = groupQuickAddTitle.value.trim()
  if (!raw)
    return
  const parsed = parseQuickAddTags(raw, group.tag
    ? [group.tag]
    : [])
  const finalTags = normalizeTags(parsed.tags)
  if (!parsed.title)
    return
  groupQuickAddSubmitting.value = true
  try {
    store.refreshTodayKey()
    const nav = store.activeNav
    const created = await store.createTask({
      title: parsed.title,
      important: nav.type === 'smart' && nav.key === 'important',
      myDayDate: nav.type === 'smart' && nav.key === 'today'
        ? store.todayKey
        : null,
      dueDate: nav.type === 'smart' && (nav.key === 'today' || nav.key === 'planned')
        ? store.todayKey
        : undefined,
      ...(finalTags.length > 0
        ? { tags: finalTags }
        : {}),
    })
    if (created) {
      groupQuickAddTitle.value = ''
    }
    else {
      showToast({ message: '保存待办失败，请重试', tone: 'warning' })
    }
  }
  finally {
    groupQuickAddSubmitting.value = false
  }
}

const hasActiveFilterOrSearch = computed(() => {
  return Boolean(store.searchQuery.trim() || store.tagFilter.kind !== 'all')
})

const hasActiveTagOutsideList = computed(() => {
  if (store.tagFilter.kind !== 'tag')
    return false
  const currentKey = tagLookupKey(store.tagFilter.tag)
  return !store.currentViewTags.some(item => tagLookupKey(item.label) === currentKey)
})

function exitMultiSelect() {
  isMultiSelectMode.value = false
  selectedTaskIds.value = []
  lastMultiSelectAnchorId.value = null
  batchMoveMenuOpen.value = false
  batchDeleteConfirmOpen.value = false
}

function enterMultiSelect(preselectedTaskId?: string) {
  isMultiSelectMode.value = true
  selectedTaskIds.value = preselectedTaskId
    ? [preselectedTaskId]
    : []
  lastMultiSelectAnchorId.value = preselectedTaskId ?? null
  batchMoveMenuOpen.value = false
  batchDeleteConfirmOpen.value = false
}

const selectedTaskIdSet = computed(() => new Set(selectedTaskIds.value))

const visibleSelectableTaskIds = computed<string[]>(() => {
  const ids: string[] = []
  if (isCompletedView.value) {
    for (const task of displayedCompletedTasks.value)
      ids.push(task.id)
    return ids
  }
  if (displayedPlannedGroups.value.length) {
    for (const group of displayedPlannedGroups.value) {
      for (const task of group.tasks)
        ids.push(task.id)
    }
  }
  else if (isTagGrouped.value && displayedTagGroups.value.length) {
    for (const group of displayedTagGroups.value) {
      for (const task of group.items)
        ids.push(task.id)
    }
  }
  else {
    for (const task of displayedActiveTasks.value)
      ids.push(task.id)
  }
  if (showCompleted.value) {
    for (const task of displayedCompletedTasks.value)
      ids.push(task.id)
  }
  return [
    ...new Set(ids),
  ]
})

watch(visibleSelectableTaskIds, (allowed) => {
  if (!isMultiSelectMode.value)
    return
  const allowedSet = new Set(allowed)
  const next = selectedTaskIds.value.filter(id => allowedSet.has(id))
  if (next.length !== selectedTaskIds.value.length)
    selectedTaskIds.value = next
})

watch(
  () => [
    JSON.stringify(store.activeNav),
    store.activeUid,
  ] as const,
  () => {
    exitMultiSelect()
    addExistingDialogOpen.value = false
  },
)

const allVisibleSelected = computed(() => {
  const ids = visibleSelectableTaskIds.value
  return ids.length > 0 && ids.every(id => selectedTaskIdSet.value.has(id))
})

const selectedTaskItems = computed<TodoTaskItem[]>(() => {
  if (!selectedTaskIds.value.length)
    return []
  return store.tasks.filter(t => selectedTaskIdSet.value.has(t.id))
})

const batchWillComplete = computed(() => selectedTaskItems.value.some(t => t.value.status !== 'completed'))
const batchWillAddMyDay = computed(() => selectedTaskItems.value.some(t => !isTaskInMyDay(t.value, store.todayKey)))
const batchWillMarkImportant = computed(() => selectedTaskItems.value.some(t => t.value.importance !== 'high'))

function toggleTaskSelection(taskId: string, event?: MouseEvent) {
  const ids = visibleSelectableTaskIds.value
  if (!ids.includes(taskId))
    return
  if (event?.shiftKey && lastMultiSelectAnchorId.value && ids.includes(lastMultiSelectAnchorId.value) && ids.includes(taskId)) {
    const start = ids.indexOf(lastMultiSelectAnchorId.value)
    const end = ids.indexOf(taskId)
    const [from, to] = start <= end
      ? [start, end]
      : [end, start]
    const range = ids.slice(from, to + 1)
    selectedTaskIds.value = [
      ...new Set([
        ...selectedTaskIds.value,
        ...range,
      ]),
    ]
    lastMultiSelectAnchorId.value = taskId
    return
  }
  if (selectedTaskIdSet.value.has(taskId))
    selectedTaskIds.value = selectedTaskIds.value.filter(id => id !== taskId)
  else
    selectedTaskIds.value = [...selectedTaskIds.value, taskId]
  lastMultiSelectAnchorId.value = taskId
}

function toggleSelectAllVisible() {
  if (allVisibleSelected.value)
    selectedTaskIds.value = []
  else
    selectedTaskIds.value = [...visibleSelectableTaskIds.value]
}

async function handleBatchToggleCompleted() {
  if (!selectedTaskIds.value.length || batchActionBusy.value)
    return
  const originUid = store.activeUid
  const originSessionId = sessionId.value
  const markCompleted = batchWillComplete.value
  batchActionBusy.value = true
  try {
    const count = await store.batchSetTasksCompleted(selectedTaskIds.value, markCompleted)
    exitMultiSelect()
    if (count > 0 && store.activeUid === originUid && sessionId.value === originSessionId) {
      showToast({
        message: markCompleted
          ? `已标记完成 ${count} 条待办`
          : `已将 ${count} 条待办标为未完成`,
        scopeKey: `${originUid}:${originSessionId ?? ''}`,
      })
    }
  }
  finally {
    batchActionBusy.value = false
  }
}

async function handleBatchMoveToList(targetListId: string | null) {
  if (!selectedTaskIds.value.length || batchActionBusy.value)
    return
  const originUid = store.activeUid
  const originSessionId = sessionId.value
  batchMoveMenuOpen.value = false
  batchActionBusy.value = true
  try {
    const count = await store.batchMoveTasksToList(selectedTaskIds.value, targetListId)
    exitMultiSelect()
    if (count > 0 && store.activeUid === originUid && sessionId.value === originSessionId) {
      const targetName = targetListId
        ? (store.listTitleMap.get(targetListId) ?? '目标清单')
        : '收集箱'
      showToast({
        message: `已将 ${count} 条待办移至「${targetName}」`,
        scopeKey: `${originUid}:${originSessionId ?? ''}`,
      })
    }
  }
  finally {
    batchActionBusy.value = false
  }
}

async function handleBatchToggleMyDay() {
  if (!selectedTaskIds.value.length || batchActionBusy.value)
    return
  const originUid = store.activeUid
  const originSessionId = sessionId.value
  const addToMyDay = batchWillAddMyDay.value
  batchActionBusy.value = true
  try {
    const count = await store.batchSetTasksMyDay(selectedTaskIds.value, addToMyDay)
    exitMultiSelect()
    if (count > 0 && store.activeUid === originUid && sessionId.value === originSessionId) {
      showToast({
        message: addToMyDay
          ? `已将 ${count} 条待办加入「我的一天」`
          : `已将 ${count} 条待办移出「我的一天」`,
        scopeKey: `${originUid}:${originSessionId ?? ''}`,
      })
    }
  }
  finally {
    batchActionBusy.value = false
  }
}

async function handleBatchToggleImportant() {
  if (!selectedTaskIds.value.length || batchActionBusy.value)
    return
  const originUid = store.activeUid
  const originSessionId = sessionId.value
  const markImportant = batchWillMarkImportant.value
  batchActionBusy.value = true
  try {
    const count = await store.batchSetTasksImportant(selectedTaskIds.value, markImportant)
    exitMultiSelect()
    if (count > 0 && store.activeUid === originUid && sessionId.value === originSessionId) {
      showToast({
        message: markImportant
          ? `已将 ${count} 条待办标为重要`
          : `已取消 ${count} 条待办的重要标记`,
        scopeKey: `${originUid}:${originSessionId ?? ''}`,
      })
    }
  }
  finally {
    batchActionBusy.value = false
  }
}

async function confirmBatchDelete() {
  if (!selectedTaskIds.value.length || batchActionBusy.value)
    return
  const originUid = store.activeUid
  const originSessionId = sessionId.value
  batchActionBusy.value = true
  try {
    const count = await store.batchDeleteTasks(selectedTaskIds.value)
    exitMultiSelect()
    if (count > 0 && store.activeUid === originUid && sessionId.value === originSessionId) {
      showToast({
        message: `已删除 ${count} 条待办`,
        scopeKey: `${originUid}:${originSessionId ?? ''}`,
      })
    }
  }
  finally {
    batchActionBusy.value = false
  }
}

function handleAddExistingMoved(count: number) {
  if (!currentCustomList.value || count <= 0)
    return
  showToast({
    message: `已将 ${count} 条待办移入「${currentCustomList.value.title}」`,
    scopeKey: `${store.activeUid}:${sessionId.value ?? ''}`,
  })
}

function handleMultiSelectEscape(event: KeyboardEvent) {
  if (event.key !== 'Escape' || !isMultiSelectMode.value)
    return
  if (batchDeleteConfirmOpen.value || batchMoveMenuOpen.value)
    return
  event.preventDefault()
  exitMultiSelect()
}

watch(isMultiSelectMode, (active) => {
  if (typeof window === 'undefined')
    return
  if (active)
    window.addEventListener('keydown', handleMultiSelectEscape)
  else
    window.removeEventListener('keydown', handleMultiSelectEscape)
})

onBeforeUnmount(() => {
  if (typeof window !== 'undefined')
    window.removeEventListener('keydown', handleMultiSelectEscape)
})

function clearAllFilters() {
  clearSearch()
  store.tagFilter = { kind: 'all' }
}

async function toggleMobileSearch() {
  mobileSearchOpen.value = !mobileSearchOpen.value
  if (mobileSearchOpen.value) {
    await nextTick()
    mobileSearchInputRef.value?.focus()
  }
  else {
    clearSearch()
  }
}

defineExpose({
  focusQuickAdd,
  focusSearch,
  toggleCompleteWithUndo,
  isMultiSelectMode,
  toggleTaskSelection,
  navigableTasks: displayedNavigableTasks,
})
</script>

<template>
  <section class="todo-canvas-bg flex flex-1 flex-col min-w-0 relative" :class="activeTheme.canvasClass">
    <header
      class="px-4 pb-3 pt-5 border-b transition-colors duration-150 sm:px-6 sm:pb-4 sm:pt-8"
      :class="isScrolled
        ? 'border-border/60 bg-bg/85 backdrop-blur-md'
        : 'border-transparent bg-transparent'"
    >
      <div class="mx-auto flex gap-3 max-w-780px items-center justify-between">
        <div class="flex flex-1 gap-2.5 min-w-0 items-center sm:gap-3">
          <button
            type="button"
            aria-label="打开侧边栏"
            class="text-fg-muted rounded-ylf-sm shrink-0 grid h-9 w-9 cursor-pointer transition place-items-center md:hidden [@media(hover:hover)]:hover:text-fg [@media(hover:hover)]:hover:bg-fg/5"
            @click="emit('openSidebar')"
          >
            <span class="i-lucide-menu size-4.5" />
          </button>

          <span
            v-if="parsedCurrentListTitle?.emoji"
            class="text-2xl leading-none shrink-0 hidden sm:inline"
            aria-hidden="true"
          >
            {{ parsedCurrentListTitle.emoji }}
          </span>

          <div class="flex-col min-h-12 min-w-0 hidden justify-center sm:flex">
            <div class="flex gap-2.5 items-baseline">
              <h1 class="text-[28px] text-fg leading-tight tracking-[-0.025em] font-bold font-heading truncate">
                {{ headerTitle }}
              </h1>

              <span
                v-if="store.initialized && !isCompletedView && store.activeTasks.length > 0"
                class="text-xs text-fg-subtle font-normal shrink-0 tabular-nums"
              >
                剩 {{ store.activeTasks.length }} 项
              </span>
              <span
                v-else-if="store.initialized && isCompletedView && store.completedTasks.length > 0"
                class="text-xs text-fg-subtle font-normal shrink-0 tabular-nums"
              >
                共 {{ store.completedTasks.length }} 项
              </span>
            </div>
            <p v-if="isTodayView" class="text-xs text-fg-muted mt-0.5 truncate">
              {{ todaySummary }}
            </p>
          </div>
        </div>

        <div class="flex shrink-0 gap-1.5 items-center sm:gap-2">
          <button
            type="button"
            title="智能添加"
            aria-label="智能添加"
            class="text-fg-muted rounded-ylf-sm grid h-8.5 w-8.5 cursor-pointer transition place-items-center hover:text-brand hover:bg-brand-soft/60"
            @click="emit('openSmartAdd')"
          >
            <span class="i-lucide-sparkles size-4.5" />
          </button>
          <button
            type="button"
            aria-label="搜索待办"
            class="text-fg-muted rounded-ylf-sm grid h-8.5 w-8.5 cursor-pointer transition place-items-center sm:hidden [@media(hover:hover)]:hover:text-fg [@media(hover:hover)]:hover:bg-fg/5"
            @click="toggleMobileSearch"
          >
            <span :class="mobileSearchOpen ? 'i-lucide-x size-4' : 'i-lucide-search size-4'" />
          </button>

          <label class="hidden relative sm:block">
            <span class="i-lucide-search text-fg-subtle size-4 pointer-events-none left-2.5 top-1/2 absolute -translate-y-1/2" />
            <input
              ref="searchInputRef"
              v-model="rawSearch"
              type="search"
              placeholder="搜索标题、备注、标签 (/)"
              class="text-xs text-fg pl-8 pr-7 outline-none border border-transparent rounded-ylf-sm bg-[var(--todo-well-bg)] h-8.5 w-40 transition focus:border-brand/70 focus:bg-surface focus:w-54 dark:focus:bg-surface-raised"
            >
            <button
              v-if="rawSearch"
              type="button"
              aria-label="清空搜索"
              class="text-fg-muted rounded-ylf-2xs grid h-5 w-5 cursor-pointer right-1.5 top-1/2 place-items-center absolute -translate-y-1/2 [@media(hover:hover)]:hover:text-fg [@media(hover:hover)]:hover:bg-fg/5"
              @click="clearSearch"
            >
              <span class="i-lucide-x size-3.5" />
            </button>
          </label>

          <button
            v-if="isTodayView"
            type="button"
            title="今日建议"
            aria-label="打开今日建议"
            class="text-xs text-fg-muted rounded-ylf-sm inline-flex gap-1.5 h-8.5 w-8.5 cursor-pointer transition items-center justify-center sm:px-2.5 sm:w-auto [@media(hover:hover)]:hover:text-brand [@media(hover:hover)]:hover:bg-brand-soft"
            @click="suggestionsOpen = true"
          >
            <span class="i-lucide-sparkles size-3.5" />
            <span class="hidden sm:inline">今日建议</span>
          </button>

          <button
            v-if="isTodayView"
            ref="myDayStrategyTriggerRef"
            type="button"
            data-testid="myday-strategy-trigger"
            title="我的一天展示规则"
            aria-label="切换我的一天展示规则"
            aria-haspopup="menu"
            :aria-expanded="myDayStrategyMenuOpen"
            class="text-xs rounded-ylf-sm inline-flex gap-1.5 h-8.5 w-8.5 cursor-pointer transition items-center justify-center sm:px-2.5 sm:w-auto"
            :class="store.myDayDisplayStrategy !== 'includeOverdue'
              ? 'bg-brand-soft text-brand font-medium'
              : 'text-fg-muted [@media(hover:hover)]:hover:text-fg [@media(hover:hover)]:hover:bg-fg/5'"
            @click="toggleMyDayStrategyMenu"
          >
            <span class="i-lucide-sliders-horizontal size-3.5" />
            <span class="hidden sm:inline">{{ currentMyDayStrategyMeta.shortLabel }}</span>
          </button>

          <button
            v-if="!isCompletedView && !isPlannedGrouped"
            type="button"
            data-testid="toggle-view-mode-button"
            :title="store.currentViewMode === 'byTag' ? '切换为平铺视图' : '切换为按标签分组'"
            class="text-xs rounded-ylf-sm inline-flex gap-1.5 h-8.5 w-8.5 cursor-pointer transition items-center justify-center sm:px-2.5 sm:w-auto"
            :class="store.currentViewMode === 'byTag'
              ? 'bg-brand-soft text-brand font-medium'
              : 'text-fg-muted [@media(hover:hover)]:hover:text-fg [@media(hover:hover)]:hover:bg-fg/5'"
            @click="toggleViewMode"
          >
            <span :class="store.currentViewMode === 'byTag' ? 'i-lucide-layers size-3.5' : 'i-lucide-list size-3.5'" />
            <span class="hidden sm:inline">{{ store.currentViewMode === 'byTag' ? '按标签分组' : '平铺' }}</span>
          </button>

          <button
            v-if="!isCompletedView"
            type="button"
            title="切换排序方式"
            class="text-xs text-fg-muted rounded-ylf-sm inline-flex gap-1.5 h-8.5 w-8.5 cursor-pointer transition items-center justify-center sm:px-2.5 sm:w-auto [@media(hover:hover)]:hover:text-fg [@media(hover:hover)]:hover:bg-fg/5"
            @click="cycleSortMode"
          >
            <span class="i-lucide-arrow-up-down size-3.5" />
            <span class="hidden sm:inline">{{ sortLabels[store.sortMode] }}</span>
          </button>

          <button
            v-if="visibleSelectableTaskIds.length > 0 || isMultiSelectMode"
            type="button"
            data-testid="toggle-multiselect-button"
            :title="isMultiSelectMode ? '退出多选' : '多选待办'"
            :aria-label="isMultiSelectMode ? '退出多选' : '多选待办'"
            class="text-xs rounded-ylf-sm inline-flex gap-1.5 h-8.5 w-8.5 cursor-pointer transition items-center justify-center sm:px-2.5 sm:w-auto"
            :class="isMultiSelectMode
              ? 'bg-brand-soft text-brand font-medium'
              : 'text-fg-muted [@media(hover:hover)]:hover:text-fg [@media(hover:hover)]:hover:bg-fg/5'"
            @click="isMultiSelectMode ? exitMultiSelect() : enterMultiSelect()"
          >
            <span class="i-lucide-check-square size-3.5" />
            <span class="hidden sm:inline">{{ isMultiSelectMode ? '取消多选' : '多选' }}</span>
          </button>

          <button
            v-if="currentCustomList"
            type="button"
            data-testid="add-existing-tasks-button"
            title="添加已有待办"
            aria-label="添加已有待办"
            class="text-xs text-fg-muted rounded-ylf-sm inline-flex gap-1.5 h-8.5 w-8.5 cursor-pointer transition items-center justify-center sm:px-2.5 sm:w-auto [@media(hover:hover)]:hover:text-brand [@media(hover:hover)]:hover:bg-brand-soft"
            @click="addExistingDialogOpen = true"
          >
            <span class="i-lucide-list-plus size-3.5" />
            <span class="hidden sm:inline">添加已有</span>
          </button>

          <button
            v-if="currentCustomList"
            type="button"
            data-testid="copy-list-to-shared-button"
            :title="isAuthenticated ? '复制为共享清单' : needsReauth ? '重新授权后可复制' : '登录后可复制为共享清单'"
            :aria-label="isAuthenticated ? '复制为共享清单' : needsReauth ? '重新授权后可复制' : '登录后可复制为共享清单'"
            class="text-xs text-fg-muted rounded-ylf-sm inline-flex gap-1.5 h-8.5 w-8.5 cursor-pointer transition items-center justify-center sm:px-2.5 sm:w-auto [@media(hover:hover)]:hover:text-brand [@media(hover:hover)]:hover:bg-brand-soft"
            @click="isAuthenticated ? emit('copyCurrentListToShared', currentCustomList.id) : startLogin()"
          >
            <span class="i-lucide-users size-3.5" />
            <span class="hidden sm:inline">{{ isAuthenticated ? '复制为共享清单' : needsReauth ? '重新授权后可复制' : '登录后可复制为共享清单' }}</span>
          </button>

          <button
            v-if="!isCompletedView && !store.loading && !store.loadError"
            type="button"
            aria-label="新建待办"
            title="新建待办"
            class="text-brand rounded-ylf-sm grid h-8.5 w-8.5 cursor-pointer transition place-items-center active:bg-brand-soft md:hidden"
            @click="handleMobileAddClick"
          >
            <span class="i-lucide-plus size-5" />
          </button>

          <span
            v-if="!isOnline"
            title="当前离线，更改保存在本地"
            class="text-xs text-warning-text px-2 rounded-ylf-pill bg-warning-soft/60 inline-flex shrink-0 gap-1 h-7 items-center"
          >
            <span class="i-lucide-cloud-off size-3.5" />
            <span>离线</span>
          </span>

          <button
            v-else-if="needsReauth"
            type="button"
            title="登录授权已过期，点击重新授权"
            class="text-xs text-warning-text px-2 rounded-ylf-pill bg-warning-soft/60 inline-flex shrink-0 gap-1 h-7 cursor-pointer transition items-center hover:bg-warning-soft"
            @click="startLogin()"
          >
            <span class="i-lucide-cloud-off size-3.5" />
            <span>需重新授权</span>
          </button>
        </div>
      </div>

      <div class="mt-1.5 flex flex-col min-w-0 sm:hidden">
        <div class="flex gap-2 items-baseline">
          <span
            v-if="parsedCurrentListTitle?.emoji"
            class="text-2xl leading-none shrink-0"
            aria-hidden="true"
          >
            {{ parsedCurrentListTitle.emoji }}
          </span>
          <h1 class="text-[28px] text-fg leading-tight tracking-[-0.025em] font-bold font-heading truncate">
            {{ headerTitle }}
          </h1>
          <span
            v-if="store.initialized && !isCompletedView && store.activeTasks.length > 0"
            class="text-xs text-fg-subtle font-normal shrink-0 tabular-nums"
          >
            剩 {{ store.activeTasks.length }} 项
          </span>
          <span
            v-else-if="store.initialized && isCompletedView && store.completedTasks.length > 0"
            class="text-xs text-fg-subtle font-normal shrink-0 tabular-nums"
          >
            共 {{ store.completedTasks.length }} 项
          </span>
        </div>
        <p v-if="isTodayView" class="text-xs text-fg-muted mt-0.5 truncate">
          {{ todaySummary }}
        </p>
      </div>

      <div v-if="mobileSearchOpen" class="mx-auto mt-2.5 max-w-780px relative sm:hidden">
        <input
          ref="mobileSearchInputRef"
          v-model="rawSearch"
          type="search"
          placeholder="搜索待办、备注或标签…"
          class="text-sm text-fg px-3 py-2 pr-8 outline-none border border-transparent rounded-ylf-sm bg-fg/5 w-full transition focus:border-brand focus:bg-surface"
        >
        <button
          v-if="rawSearch"
          type="button"
          aria-label="清空搜索"
          class="text-fg-muted rounded-ylf-2xs grid h-6 w-6 cursor-pointer right-2 top-1/2 place-items-center absolute hover:text-fg -translate-y-1/2"
          @click="clearSearch"
        >
          <span class="i-lucide-x size-3.5" />
        </button>
      </div>
    </header>

    <div ref="scrollContainerRef" class="px-4 pb-24 pt-5 flex-1 overflow-y-auto sm:px-6 md:pb-8">
      <div class="mx-auto max-w-780px space-y-4">
        <div
          v-if="needsReauth"
          class="text-sm text-warning-text px-4 py-3 border border-warning/35 rounded-ylf bg-warning-soft flex flex-wrap gap-3 items-center justify-between"
        >
          <div class="flex gap-2.5 items-center">
            <span class="i-lucide-key-round shrink-0 size-4.5" />
            <span>云乐坊登录授权已过期。你离线编辑的 {{ store.pendingCount }} 条更改已安全保留，重新登录后继续提交。</span>
          </div>
          <button
            type="button"
            class="text-xs text-fg-onAccent font-medium px-3 py-1.5 rounded-ylf-sm bg-brand cursor-pointer hover:bg-brand-hover"
            @click="startLogin()"
          >
            重新授权
          </button>
        </div>

        <div
          v-for="notice in store.notices"
          :key="notice.id"
          class="text-xs px-3.5 py-2.5 border rounded-ylf flex gap-3 items-center justify-between"
          :class="notice.kind === 'conflict'
            ? 'border-warning/35 bg-warning-soft text-warning-text'
            : 'border-danger/30 bg-danger-soft text-danger-text'"
        >
          <span>{{ notice.message }}</span>
          <button
            type="button"
            aria-label="关闭提示"
            class="rounded-ylf-2xs grid h-6 w-6 cursor-pointer place-items-center hover:bg-black/5"
            @click="store.dismissNotice(notice.id)"
          >
            <span class="i-lucide-x size-3.5" />
          </button>
        </div>

        <div
          v-if="isMultiSelectMode"
          data-testid="multiselect-action-bar"
          class="px-3.5 py-2.5 border border-brand/35 rounded-ylf bg-surface flex flex-wrap gap-2 shadow-sm items-center justify-between"
        >
          <div class="flex gap-2 items-center">
            <span class="text-xs text-fg font-semibold tabular-nums">
              已选 {{ selectedTaskIds.length }} 项
            </span>
            <button
              type="button"
              data-testid="multiselect-select-all"
              :disabled="!visibleSelectableTaskIds.length || batchActionBusy"
              class="text-xs text-brand font-medium px-2 py-1 rounded-ylf-xs cursor-pointer transition hover:bg-brand-soft disabled:opacity-45"
              @click="toggleSelectAllVisible"
            >
              {{ allVisibleSelected ? '取消全选' : `全选 (${visibleSelectableTaskIds.length})` }}
            </button>
          </div>

          <div class="flex flex-wrap gap-1.5 items-center">
            <button
              type="button"
              data-testid="batch-complete-button"
              :disabled="!selectedTaskIds.length || batchActionBusy"
              class="text-xs text-fg px-2.5 py-1 border border-border rounded-ylf-xs bg-surface inline-flex gap-1 cursor-pointer transition items-center hover:bg-bg-soft disabled:opacity-45 disabled:cursor-not-allowed"
              @click="handleBatchToggleCompleted"
            >
              <span :class="batchWillComplete ? 'i-lucide-check-circle-2' : 'i-lucide-rotate-ccw'" class="size-3.5" />
              <span>{{ batchWillComplete ? '标记完成' : '标为未完成' }}</span>
            </button>

            <button
              type="button"
              data-testid="batch-move-button"
              :disabled="!selectedTaskIds.length || batchActionBusy"
              class="text-xs text-fg px-2.5 py-1 border border-border rounded-ylf-xs bg-surface inline-flex gap-1 cursor-pointer transition items-center hover:bg-bg-soft disabled:opacity-45 disabled:cursor-not-allowed"
              @click="batchMoveMenuOpen = true"
            >
              <span class="i-lucide-folder-input size-3.5" />
              <span>移动</span>
            </button>

            <button
              type="button"
              data-testid="batch-myday-button"
              :disabled="!selectedTaskIds.length || batchActionBusy"
              class="text-xs text-fg px-2.5 py-1 border border-border rounded-ylf-xs bg-surface inline-flex gap-1 cursor-pointer transition items-center hover:bg-bg-soft disabled:opacity-45 disabled:cursor-not-allowed"
              @click="handleBatchToggleMyDay"
            >
              <span class="i-lucide-sun size-3.5" />
              <span>{{ batchWillAddMyDay ? '加入今天' : '移出今天' }}</span>
            </button>

            <button
              type="button"
              data-testid="batch-important-button"
              :disabled="!selectedTaskIds.length || batchActionBusy"
              class="text-xs text-fg px-2.5 py-1 border border-border rounded-ylf-xs bg-surface inline-flex gap-1 cursor-pointer transition items-center hover:bg-bg-soft disabled:opacity-45 disabled:cursor-not-allowed"
              @click="handleBatchToggleImportant"
            >
              <span :class="batchWillMarkImportant ? 'i-lucide-star' : 'i-lucide-star-off'" class="size-3.5" />
              <span>{{ batchWillMarkImportant ? '标为重要' : '取消重要' }}</span>
            </button>

            <button
              type="button"
              data-testid="batch-delete-button"
              :disabled="!selectedTaskIds.length || batchActionBusy"
              class="text-xs text-danger-text px-2.5 py-1 border border-danger/35 rounded-ylf-xs bg-danger-soft/45 inline-flex gap-1 cursor-pointer transition items-center hover:bg-danger-soft disabled:opacity-45 disabled:cursor-not-allowed"
              @click="batchDeleteConfirmOpen = true"
            >
              <span class="i-lucide-trash-2 size-3.5" />
              <span>删除</span>
            </button>

            <button
              type="button"
              data-testid="multiselect-exit-button"
              class="text-xs text-fg-muted px-2 py-1 rounded-ylf-xs cursor-pointer transition hover:text-fg hover:bg-bg-soft"
              @click="exitMultiSelect"
            >
              取消
            </button>
          </div>
        </div>

        <div
          v-if="!isCompletedView"
          v-show="!isMultiSelectMode"
          :class="mobileQuickAddOpen ? 'block' : 'hidden md:block'"
        >
          <QuickAddBar
            ref="quickAddRef"
            :disabled="store.loading || Boolean(store.loadError)"
            @blur-empty="handleQuickAddBlurEmpty"
            @smart="emit('openSmartAdd', $event)"
          />
        </div>

        <div
          v-if="store.currentViewTags.length > 0 || store.tagFilter.kind !== 'all'"
          role="region"
          aria-label="标签筛选"
          class="pb-0.5 flex flex-wrap gap-1.5 items-center"
        >
          <button
            type="button"
            class="text-xs px-2.5 py-1 border rounded-ylf-pill cursor-pointer transition"
            :class="store.tagFilter.kind === 'all'
              ? 'border-brand/40 bg-brand-soft text-brand font-medium'
              : 'border-border/70 bg-surface text-fg-muted hover:text-fg hover:bg-fg/4'"
            @click="store.tagFilter = { kind: 'all' }"
          >
            全部
          </button>
          <button
            v-if="store.uncategorizedCount > 0 || store.tagFilter.kind === 'uncategorized'"
            type="button"
            data-testid="uncategorized-filter-chip"
            class="text-xs px-2.5 py-1 border rounded-ylf-pill inline-flex gap-1.5 cursor-pointer transition items-center"
            :class="store.tagFilter.kind === 'uncategorized'
              ? 'border-brand/40 bg-brand-soft text-brand font-medium'
              : 'border-border/70 bg-surface text-fg-muted hover:text-fg hover:bg-fg/4'"
            @click="toggleUncategorizedFilter"
          >
            <span>未分类</span>
            <span class="text-[11px] opacity-70 shrink-0 tabular-nums">{{ store.uncategorizedCount }}</span>
          </button>
          <button
            v-if="hasActiveTagOutsideList && store.tagFilter.kind === 'tag'"
            type="button"
            class="text-xs px-2.5 py-1 border rounded-ylf-pill inline-flex gap-1.5 max-w-180px cursor-pointer transition items-center"
            :class="getTagColorStyle(store.tagFilter.tag).activePill"
            @click="store.tagFilter = { kind: 'all' }"
          >
            <span class="rounded-full shrink-0 h-1.5 w-1.5" :class="getTagColorStyle(store.tagFilter.tag).dot" aria-hidden="true" />
            <span class="truncate">{{ store.tagFilter.tag }}</span>
            <span class="i-lucide-x shrink-0 size-3" />
          </button>
          <button
            v-for="item in store.currentViewTags"
            :key="item.label"
            type="button"
            class="text-xs px-2.5 py-1 border rounded-ylf-pill inline-flex gap-1.5 max-w-180px cursor-pointer transition items-center"
            :class="store.tagFilter.kind === 'tag' && tagLookupKey(store.tagFilter.tag) === tagLookupKey(item.label)
              ? getTagColorStyle(item.label).activePill
              : 'border-border/70 bg-surface text-fg-muted hover:text-fg hover:bg-fg/4'"
            @click="toggleTagFilter(item.label)"
          >
            <span class="rounded-full shrink-0 h-1.5 w-1.5" :class="getTagColorStyle(item.label).dot" aria-hidden="true" />
            <span class="truncate">{{ item.label }}</span>
            <span class="text-[11px] opacity-70 shrink-0 tabular-nums">{{ item.count }}</span>
          </button>
        </div>

        <div
          v-if="store.loading"
          aria-hidden="true"
          class="todo-task-list"
        >
          <div v-for="n in 4" :key="n" class="px-3 py-3 flex gap-3 items-center animate-pulse">
            <span class="rounded-ylf-pill bg-[var(--todo-well-bg)] shrink-0 h-5 w-5" />
            <div class="flex-1 space-y-2">
              <div class="rounded-ylf-2xs bg-[var(--todo-well-bg)] h-3.5" :style="{ width: `${42 + n * 12}%` }" />
              <div class="rounded-ylf-2xs bg-[var(--todo-well-bg)] opacity-70 h-2.5 w-24" />
            </div>
          </div>
        </div>

        <div
          v-else-if="store.loadError"
          class="px-6 py-12 text-center border border-danger/30 rounded-ylf bg-surface"
        >
          <span class="i-lucide-alert-triangle text-danger-text mx-auto mb-2 size-6 block" />
          <p class="text-sm text-fg font-medium">
            读取本地待办数据时出现异常
          </p>
          <p class="text-xs text-fg-muted mt-1">
            {{ store.loadError }}
          </p>
          <button
            type="button"
            class="text-xs text-fg-onAccent font-medium mt-4 px-4 py-2 rounded-ylf-sm bg-brand cursor-pointer transition hover:bg-brand-hover"
            @click="store.retryLoadPartition()"
          >
            重试加载
          </button>
        </div>

        <div v-else-if="isCompletedView">
          <div v-if="!displayedCompletedTasks.length" class="px-6 py-14 text-center">
            <span class="i-lucide-check-circle-2 text-accent-green-text/75 mx-auto mb-2 size-7 block" />
            <p class="text-sm text-fg font-medium">
              {{ hasActiveFilterOrSearch ? '没有匹配的已完成记录' : activeTheme.emptyTitle }}
            </p>
            <p class="text-xs text-fg-muted mt-1">
              {{ hasActiveFilterOrSearch ? '试试调整搜索关键词或清除标签筛选' : activeTheme.emptyDescription }}
            </p>
            <button
              v-if="hasActiveFilterOrSearch"
              type="button"
              class="text-xs text-brand font-medium mt-3 px-3 py-1.5 rounded-ylf-sm bg-brand-soft cursor-pointer transition hover:text-fg-onAccent hover:bg-brand"
              @click="clearAllFilters"
            >
              {{ store.tagFilter.kind !== 'all' && !store.searchQuery ? '清除标签筛选' : '清空筛选条件' }}
            </button>
          </div>

          <div v-else class="todo-task-list">
            <TaskItem
              v-for="task in displayedCompletedTasks"
              :key="task.id"
              v-memo="[
                task.version,
                task.updatedAt,
                task.value,
                store.selectedTaskId === task.id,
                isMultiSelectMode,
                selectedTaskIdSet.has(task.id),
                keyboardTaskId === task.id,
                lingeringEntries.has(task.id),
                store.deferredTaskErrors.get(task.id) ?? '',
                showListBadges ? (task.value.listId ?? '') : '',
                showListBadges ? (getTaskListName(task.value.listId) ?? '') : '',
                showMyDayBadges,
                store.todayKey,
                isTaskReminderOverdue(task),
                !isMultiSelectMode && !lingeringEntries.has(task.id),
                canDragReorder,
                draggedTaskId === task.id,
                dragOverTaskId === task.id ? dragDropPosition : null,
              ]"
              :task="task"
              :selected="store.selectedTaskId === task.id"
              :selection-mode="isMultiSelectMode"
              :multi-selected="selectedTaskIdSet.has(task.id)"
              :keyboard-focused="keyboardTaskId === task.id"
              :lingering-completed="lingeringEntries.has(task.id)"
              :deferred-error="store.deferredTaskErrors.get(task.id) ?? null"
              :draggable="!isMultiSelectMode && !lingeringEntries.has(task.id)"
              :show-reorder-handle="!isMultiSelectMode && canDragReorder"
              :dragging="draggedTaskId === task.id"
              :drop-indicator="dragOverTaskId === task.id && draggedTaskId !== task.id ? dragDropPosition : null"
              :today-key="store.todayKey"
              :now-ms="store.nowMs"
              :list-name="getTaskListName(task.value.listId)"
              :show-list-badge="showListBadges"
              :show-my-day-badge="showMyDayBadges"
              @select="id => store.selectedTaskId = id"
              @toggle-select="toggleTaskSelection"
              @toggle-complete="toggleCompleteWithUndo"
              @toggle-important="store.toggleTaskImportant"
              @select-tag="toggleTagFilter"
              @request-delete="requestDeletePersonalTask"
              @context-menu="openTaskContextMenu"
              @open-more-menu="openTaskMoreMenu"
              @drag-start="handleTaskDragStart"
              @drag-over="handleTaskDragOver"
              @drop-task="handleTaskDrop"
              @drag-end="resetDragState"
            />
          </div>
        </div>

        <template v-else>
          <div
            v-if="visibleTodayOverdueTasks.length > 0"
            data-testid="today-overdue-banner"
            class="mb-3 px-3 py-2 border border-danger/25 rounded-ylf-sm bg-danger-soft/55 flex flex-wrap gap-2 items-center justify-between"
          >
            <div class="text-xs text-danger-text font-medium inline-flex gap-1.5 items-center">
              <span class="i-lucide-calendar-clock size-3.5" />
              <span>有 {{ visibleTodayOverdueTasks.length }} 项已逾期</span>
            </div>
            <div class="flex flex-wrap gap-1.5 items-center">
              <button
                type="button"
                data-testid="overdue-reschedule-today"
                :disabled="batchUpdatingOverdue"
                class="text-[11px] text-danger-text font-medium px-2 py-1 rounded-ylf-xs bg-surface/80 cursor-pointer transition hover:bg-surface disabled:opacity-50"
                @click="rescheduleOverdueToToday(visibleTodayOverdueTasks)"
              >
                全部顺延到今天
              </button>
              <button
                type="button"
                data-testid="overdue-clear-due-date"
                :disabled="batchUpdatingOverdue"
                class="text-[11px] text-fg-muted px-2 py-1 rounded-ylf-xs cursor-pointer transition hover:text-fg hover:bg-surface/80 disabled:opacity-50"
                @click="requestClearOverdueDueDates(visibleTodayOverdueTasks)"
              >
                全部清除截止日期
              </button>
            </div>
          </div>

          <!-- Planned view horizon groups (continuous flat list with light section headers) -->
          <div v-if="displayedPlannedGroups.length" class="space-y-5">
            <section v-for="group in displayedPlannedGroups" :key="group.key" class="space-y-1">
              <div class="px-3 pb-1.5 border-b border-border/50 flex flex-wrap gap-2 items-center justify-between">
                <div class="flex gap-2 items-center">
                  <h2 class="text-xs font-semibold" :class="groupTitleClasses[group.tone]">
                    {{ group.label }}
                  </h2>
                  <span class="text-[11px] text-fg-subtle tabular-nums">{{ group.tasks.length }}</span>
                </div>
                <div
                  v-if="group.key === 'overdue' && getOverdueActionTargets(group.tasks).length > 0"
                  class="flex gap-1.5 items-center"
                >
                  <button
                    type="button"
                    data-testid="overdue-reschedule-today"
                    :disabled="batchUpdatingOverdue"
                    class="text-[11px] text-danger-text font-medium px-2 py-0.5 rounded-ylf-xs cursor-pointer transition hover:bg-danger-soft disabled:opacity-50"
                    @click="rescheduleOverdueToToday(group.tasks)"
                  >
                    全部顺延到今天
                  </button>
                  <button
                    type="button"
                    data-testid="overdue-clear-due-date"
                    :disabled="batchUpdatingOverdue"
                    class="text-[11px] text-fg-muted px-2 py-0.5 rounded-ylf-xs cursor-pointer transition hover:text-fg hover:bg-fg/5 disabled:opacity-50"
                    @click="requestClearOverdueDueDates(group.tasks)"
                  >
                    全部清除截止日期
                  </button>
                </div>
              </div>

              <div class="todo-task-list">
                <TaskItem
                  v-for="task in group.tasks"
                  :key="task.id"
                  :task="task"
                  :selected="store.selectedTaskId === task.id"
                  :selection-mode="isMultiSelectMode"
                  :multi-selected="selectedTaskIdSet.has(task.id)"
                  :keyboard-focused="keyboardTaskId === task.id"
                  :lingering-completed="lingeringEntries.has(task.id)"
                  :deferred-error="store.deferredTaskErrors.get(task.id) ?? null"
                  :draggable="!isMultiSelectMode && !lingeringEntries.has(task.id)"
                  :dragging="draggedTaskId === task.id"
                  :today-key="store.todayKey"
                  :now-ms="store.nowMs"
                  :list-name="getTaskListName(task.value.listId)"
                  :show-list-badge="true"
                  :show-my-day-badge="showMyDayBadges"
                  :show-due-badge="group.key === 'overdue' || group.key === 'later'"
                  @select="id => store.selectedTaskId = id"
                  @toggle-select="toggleTaskSelection"
                  @toggle-complete="toggleCompleteWithUndo"
                  @toggle-important="store.toggleTaskImportant"
                  @select-tag="toggleTagFilter"
                  @request-delete="requestDeletePersonalTask"
                  @context-menu="openTaskContextMenu"
                  @open-more-menu="openTaskMoreMenu"
                  @drag-start="handleTaskDragStart"
                  @drag-end="resetDragState"
                />
              </div>
            </section>
          </div>

          <div
            v-else-if="isTagGrouped && displayedTagGroups.length"
            class="space-y-5"
          >
            <section v-for="group in displayedTagGroups" :key="group.id" class="space-y-1.5">
              <div class="px-3 pb-1.5 border-b border-border/50 flex gap-2 items-center justify-between">
                <div class="flex gap-2 min-w-0 items-center">
                  <span
                    v-if="group.tag"
                    class="rounded-full shrink-0 h-2 w-2"
                    :class="getTagColorStyle(group.tag).dot"
                    aria-hidden="true"
                  />
                  <span v-else class="i-lucide-tag text-fg-subtle shrink-0 size-3.5" aria-hidden="true" />
                  <h2 class="text-xs text-fg font-semibold truncate">
                    {{ group.label }}
                  </h2>
                  <span class="text-[11px] text-fg-subtle shrink-0 tabular-nums">{{ group.items.length }}</span>
                </div>
                <button
                  type="button"
                  class="text-[11px] text-fg-muted px-2 py-0.5 rounded-ylf-xs inline-flex shrink-0 gap-1 cursor-pointer transition items-center hover:text-brand hover:bg-brand-soft"
                  @click="openGroupQuickAdd(group.id)"
                >
                  <span class="i-lucide-plus size-3" />
                  <span>在此分组新建</span>
                </button>
              </div>

              <form
                v-if="activeGroupQuickAddId === group.id"
                class="mx-1 px-2.5 py-1.5 border border-brand/35 rounded-ylf-sm bg-surface flex gap-2 items-center"
                @submit.prevent="submitGroupQuickAdd(group)"
              >
                <span class="i-lucide-plus text-brand shrink-0 size-3.5" />
                <input
                  v-model="groupQuickAddTitle"
                  type="text"
                  maxlength="512"
                  :disabled="groupQuickAddSubmitting"
                  :placeholder="group.tag ? `添加到 #${group.tag}…` : '添加未分类待办…'"
                  class="text-xs text-fg outline-none bg-transparent flex-1 min-w-0 placeholder:text-fg-subtle"
                >
                <button
                  type="button"
                  aria-label="智能添加"
                  title="智能添加"
                  :disabled="groupQuickAddSubmitting"
                  class="text-brand p-1 rounded-ylf-xs shrink-0 cursor-pointer transition hover:bg-brand-soft/60 disabled:opacity-45 disabled:cursor-not-allowed"
                  @click="emit('openSmartAdd', { text: groupQuickAddTitle, tag: group.tag ?? undefined, clear: () => { groupQuickAddTitle = '' } })"
                >
                  <span class="i-lucide-sparkles size-4 block" />
                </button>
                <button
                  v-if="groupQuickAddTitle.trim()"
                  type="submit"
                  :disabled="groupQuickAddSubmitting"
                  class="text-[11px] text-fg-onAccent font-medium px-2.5 rounded-ylf-xs bg-brand shrink-0 h-6 cursor-pointer hover:bg-brand-hover"
                >
                  添加
                </button>
                <button
                  type="button"
                  aria-label="取消新建"
                  class="text-fg-muted rounded-ylf-xs grid h-6 w-6 cursor-pointer place-items-center hover:text-fg hover:bg-fg/6"
                  @click="activeGroupQuickAddId = null; groupQuickAddTitle = ''"
                >
                  <span class="i-lucide-x size-3" />
                </button>
              </form>

              <div v-if="group.items.length" class="todo-task-list">
                <TaskItem
                  v-for="task in group.items"
                  :key="task.id"
                  :task="task"
                  :selected="store.selectedTaskId === task.id"
                  :selection-mode="isMultiSelectMode"
                  :multi-selected="selectedTaskIdSet.has(task.id)"
                  :keyboard-focused="keyboardTaskId === task.id"
                  :lingering-completed="lingeringEntries.has(task.id)"
                  :deferred-error="store.deferredTaskErrors.get(task.id) ?? null"
                  :draggable="!isMultiSelectMode && !lingeringEntries.has(task.id)"
                  :dragging="draggedTaskId === task.id"
                  :today-key="store.todayKey"
                  :now-ms="store.nowMs"
                  :list-name="getTaskListName(task.value.listId)"
                  :show-list-badge="showListBadges"
                  :show-my-day-badge="showMyDayBadges"
                  @select="id => store.selectedTaskId = id"
                  @toggle-select="toggleTaskSelection"
                  @toggle-complete="toggleCompleteWithUndo"
                  @toggle-important="store.toggleTaskImportant"
                  @select-tag="toggleTagFilter"
                  @request-delete="requestDeletePersonalTask"
                  @context-menu="openTaskContextMenu"
                  @open-more-menu="openTaskMoreMenu"
                  @drag-start="handleTaskDragStart"
                  @drag-end="resetDragState"
                />
              </div>
            </section>
          </div>

          <div
            v-else-if="displayedActiveTasks.length"
            class="todo-task-list"
          >
            <TaskItem
              v-for="task in displayedActiveTasks"
              :key="task.id"
              v-memo="[
                task.version,
                task.updatedAt,
                task.value,
                store.selectedTaskId === task.id,
                isMultiSelectMode,
                selectedTaskIdSet.has(task.id),
                keyboardTaskId === task.id,
                lingeringEntries.has(task.id),
                store.deferredTaskErrors.get(task.id) ?? '',
                showListBadges ? (task.value.listId ?? '') : '',
                showListBadges ? (getTaskListName(task.value.listId) ?? '') : '',
                showMyDayBadges,
                store.todayKey,
                isTaskReminderOverdue(task),
                !isMultiSelectMode && !lingeringEntries.has(task.id),
                canDragReorder,
                draggedTaskId === task.id,
                dragOverTaskId === task.id ? dragDropPosition : null,
              ]"
              :task="task"
              :selected="store.selectedTaskId === task.id"
              :selection-mode="isMultiSelectMode"
              :multi-selected="selectedTaskIdSet.has(task.id)"
              :keyboard-focused="keyboardTaskId === task.id"
              :lingering-completed="lingeringEntries.has(task.id)"
              :deferred-error="store.deferredTaskErrors.get(task.id) ?? null"
              :draggable="!isMultiSelectMode && !lingeringEntries.has(task.id)"
              :show-reorder-handle="!isMultiSelectMode && canDragReorder"
              :dragging="draggedTaskId === task.id"
              :drop-indicator="dragOverTaskId === task.id && draggedTaskId !== task.id ? dragDropPosition : null"
              :today-key="store.todayKey"
              :now-ms="store.nowMs"
              :list-name="getTaskListName(task.value.listId)"
              :show-list-badge="showListBadges"
              :show-my-day-badge="showMyDayBadges"
              @select="id => store.selectedTaskId = id"
              @toggle-select="toggleTaskSelection"
              @toggle-complete="toggleCompleteWithUndo"
              @toggle-important="store.toggleTaskImportant"
              @select-tag="toggleTagFilter"
              @request-delete="requestDeletePersonalTask"
              @context-menu="openTaskContextMenu"
              @open-more-menu="openTaskMoreMenu"
              @drag-start="handleTaskDragStart"
              @drag-over="handleTaskDragOver"
              @drop-task="handleTaskDrop"
              @drag-end="resetDragState"
            />
          </div>

          <div
            v-else
            class="px-6 py-14 text-center border border-border/60 rounded-ylf border-dashed"
          >
            <svg viewBox="0 0 64 48" class="text-brand/55 mx-auto mb-3 h-11 w-14" fill="none" aria-hidden="true">
              <rect x="6" y="8" width="52" height="32" rx="8" stroke="currentColor" stroke-width="2" stroke-dasharray="4 3" />
              <path d="M22 24.5L28 30.5L42 17.5" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
            <p class="text-sm text-fg font-medium">
              {{ hasActiveFilterOrSearch ? '没有匹配的待办事项' : activeTheme.emptyTitle }}
            </p>
            <p class="text-xs text-fg-muted mx-auto mt-1 max-w-360px">
              {{ hasActiveFilterOrSearch ? '试试清除标签筛选、清空搜索关键词或切换其他清单' : activeTheme.emptyDescription }}
            </p>
            <div class="mt-4 flex flex-wrap gap-2 justify-center">
              <button
                v-if="hasActiveFilterOrSearch"
                type="button"
                class="text-xs text-brand font-medium px-3.5 py-1.5 rounded-ylf-sm bg-brand-soft cursor-pointer transition hover:text-fg-onAccent hover:bg-brand"
                @click="clearAllFilters"
              >
                {{ store.tagFilter.kind !== 'all' && !store.searchQuery ? '清除标签筛选' : '清空筛选条件' }}
              </button>
              <template v-else>
                <button
                  type="button"
                  class="text-xs text-brand font-medium px-3.5 py-1.5 rounded-ylf-sm bg-brand-soft inline-flex gap-1.5 cursor-pointer transition items-center hover:text-fg-onAccent hover:bg-brand"
                  @click="focusQuickAdd"
                >
                  <span class="i-lucide-plus size-3.5" />
                  新建待办
                </button>
                <button
                  v-if="currentCustomList"
                  type="button"
                  data-testid="empty-add-existing-tasks-button"
                  class="text-xs text-fg px-3.5 py-1.5 border border-border rounded-ylf-sm bg-surface inline-flex gap-1.5 cursor-pointer transition items-center hover:bg-bg-soft"
                  @click="addExistingDialogOpen = true"
                >
                  <span class="i-lucide-list-plus size-3.5" />
                  添加已有待办
                </button>
              </template>
            </div>
          </div>

          <div v-if="displayedCompletedTasks.length" class="pt-3">
            <button
              type="button"
              class="text-xs text-fg-muted font-medium mb-1.5 px-2.5 py-1 rounded-ylf-sm inline-flex gap-1.5 cursor-pointer transition items-center [@media(hover:hover)]:hover:text-fg [@media(hover:hover)]:hover:bg-[var(--todo-well-bg)]"
              @click="showCompleted = !showCompleted"
            >
              <span
                class="i-lucide-chevron-right size-4 transition-transform"
                :class="{ 'rotate-90': showCompleted }"
              />
              <span>已完成</span>
              <span class="tabular-nums">{{ displayedCompletedTasks.length }}</span>
            </button>

            <div
              v-if="showCompleted"
              class="todo-task-list"
            >
              <TaskItem
                v-for="task in displayedCompletedTasks"
                :key="task.id"
                v-memo="[
                  task.version,
                  task.updatedAt,
                  task.value,
                  store.selectedTaskId === task.id,
                  isMultiSelectMode,
                  selectedTaskIdSet.has(task.id),
                  keyboardTaskId === task.id,
                  lingeringEntries.has(task.id),
                  store.deferredTaskErrors.get(task.id) ?? '',
                  showListBadges ? (task.value.listId ?? '') : '',
                  showListBadges ? (getTaskListName(task.value.listId) ?? '') : '',
                  showMyDayBadges,
                  store.todayKey,
                  isTaskReminderOverdue(task),
                  !isMultiSelectMode && !lingeringEntries.has(task.id),
                  draggedTaskId === task.id,
                ]"
                :task="task"
                :selected="store.selectedTaskId === task.id"
                :selection-mode="isMultiSelectMode"
                :multi-selected="selectedTaskIdSet.has(task.id)"
                :keyboard-focused="keyboardTaskId === task.id"
                :lingering-completed="lingeringEntries.has(task.id)"
                :deferred-error="store.deferredTaskErrors.get(task.id) ?? null"
                :draggable="!isMultiSelectMode && !lingeringEntries.has(task.id)"
                :dragging="draggedTaskId === task.id"
                :today-key="store.todayKey"
                :now-ms="store.nowMs"
                :list-name="getTaskListName(task.value.listId)"
                :show-list-badge="showListBadges"
                :show-my-day-badge="showMyDayBadges"
                @select="id => store.selectedTaskId = id"
                @toggle-select="toggleTaskSelection"
                @toggle-complete="toggleCompleteWithUndo"
                @toggle-important="store.toggleTaskImportant"
                @select-tag="toggleTagFilter"
                @request-delete="requestDeletePersonalTask"
                @context-menu="openTaskContextMenu"
                @open-more-menu="openTaskMoreMenu"
                @drag-start="handleTaskDragStart"
                @drag-end="resetDragState"
              />
            </div>
          </div>
        </template>
      </div>
    </div>

    <Teleport to="body">
      <div
        v-if="myDayStrategyMenuOpen && isTodayView"
        ref="myDayStrategyMenuRef"
        role="menu"
        aria-label="我的一天展示规则"
        data-testid="myday-strategy-menu"
        :style="myDayStrategyMenuStyle"
        class="text-sm text-fg p-1.5 border border-border rounded-ylf bg-surface max-w-[calc(100vw-1rem)] w-260px shadow-panel fixed z-ylf-popover"
        @click.stop
      >
        <div class="text-[11px] text-fg-muted font-medium px-2.5 pb-1 pt-1">
          我的一天展示规则
        </div>
        <button
          v-for="opt in MYDAY_STRATEGY_OPTIONS"
          :key="opt.key"
          type="button"
          role="menuitemradio"
          :data-testid="`myday-strategy-toolbar-option-${opt.key}`"
          :aria-checked="store.myDayDisplayStrategy === opt.key"
          class="px-2.5 py-2 text-left outline-none rounded-ylf-xs flex gap-2 w-full cursor-pointer transition items-start focus-visible:bg-bg-soft hover:bg-bg-soft"
          @click="selectMyDayStrategy(opt.key)"
        >
          <span
            class="mt-0.5 shrink-0 size-3.5"
            :class="store.myDayDisplayStrategy === opt.key ? 'i-lucide-check text-brand' : 'opacity-0'"
          />
          <span class="flex-1 min-w-0">
            <span class="text-xs text-fg font-medium block">{{ opt.label }}</span>
            <span class="text-[11px] text-fg-muted leading-snug block">{{ opt.description }}</span>
          </span>
        </button>
      </div>
    </Teleport>

    <TaskContextMenu
      :open="contextMenuOpen"
      :task="contextMenuTask"
      :position="contextMenuPos"
      @close="contextMenuOpen = false"
      @toggle-complete="toggleCompleteWithUndo"
      @toggle-important="store.toggleTaskImportant"
      @toggle-my-day="store.toggleTaskMyDay"
      @set-due-date="handleContextMenuSetDueDate"
      @move-to-list="handleContextMenuMoveToList"
      @request-delete="requestDeletePersonalTask"
      @enter-multi-select="enterMultiSelect"
    />

    <DialogRoot v-model:open="batchMoveMenuOpen">
      <DialogPortal>
        <DialogOverlay class="bg-black/35 inset-0 fixed backdrop-blur-xs z-ylf-overlay" />
        <DialogContent
          data-testid="batch-move-dialog"
          class="p-5 border border-border rounded-ylf-lg bg-surface max-w-360px w-[calc(100vw-2rem)] shadow-panel left-1/2 top-1/2 fixed z-ylf-modal focus:outline-none -translate-x-1/2 -translate-y-1/2"
        >
          <DialogTitle class="text-base text-fg font-semibold">
            将选中的 {{ selectedTaskIds.length }} 项移至…
          </DialogTitle>
          <div class="mt-3 max-h-300px overflow-y-auto space-y-1">
            <button
              type="button"
              data-testid="batch-move-target-inbox"
              class="text-sm text-fg px-3 py-2 text-left rounded-ylf-sm flex gap-2 w-full cursor-pointer transition items-center hover:bg-bg-soft"
              @click="handleBatchMoveToList(null)"
            >
              <span class="i-lucide-inbox text-fg-muted shrink-0 size-4" />
              <span>收集箱</span>
            </button>
            <button
              v-for="list in store.lists"
              :key="list.id"
              type="button"
              :data-testid="`batch-move-target-${list.id}`"
              class="text-sm text-fg px-3 py-2 text-left rounded-ylf-sm flex gap-2 w-full cursor-pointer transition items-center hover:bg-bg-soft"
              @click="handleBatchMoveToList(list.id)"
            >
              <span class="i-lucide-list text-fg-muted shrink-0 size-4" />
              <span class="truncate">{{ list.title }}</span>
            </button>
          </div>
          <div class="mt-4 flex justify-end">
            <DialogClose as-child>
              <button
                type="button"
                class="text-xs text-fg-muted px-3.5 py-1.5 border border-border rounded-ylf-sm cursor-pointer transition hover:text-fg hover:bg-bg-soft"
              >
                取消
              </button>
            </DialogClose>
          </div>
        </DialogContent>
      </DialogPortal>
    </DialogRoot>

    <AlertDialogRoot v-model:open="batchDeleteConfirmOpen">
      <AlertDialogPortal>
        <AlertDialogOverlay class="bg-black/35 inset-0 fixed backdrop-blur-xs z-ylf-overlay" />
        <AlertDialogContent
          data-testid="batch-delete-dialog"
          class="p-5 border border-border rounded-ylf-lg bg-surface max-w-400px w-[calc(100vw-2rem)] shadow-panel left-1/2 top-1/2 fixed z-ylf-modal focus:outline-none -translate-x-1/2 -translate-y-1/2"
        >
          <AlertDialogTitle class="text-base text-fg font-semibold">
            删除选中的 {{ selectedTaskIds.length }} 条待办？
          </AlertDialogTitle>
          <AlertDialogDescription class="text-xs text-fg-muted leading-relaxed mt-1.5">
            删除后将同步到其他设备，无法恢复。
          </AlertDialogDescription>
          <div class="mt-4 flex gap-2 justify-end">
            <AlertDialogCancel as-child>
              <button
                type="button"
                :disabled="batchActionBusy"
                class="text-xs text-fg-muted px-3.5 py-1.5 border border-border rounded-ylf-sm cursor-pointer transition hover:text-fg hover:bg-bg-soft disabled:opacity-50"
              >
                取消
              </button>
            </AlertDialogCancel>
            <AlertDialogAction as-child>
              <button
                type="button"
                data-testid="batch-delete-confirm"
                :disabled="batchActionBusy"
                class="text-xs text-fg-onAccent font-medium px-3.5 py-1.5 rounded-ylf-sm bg-danger cursor-pointer transition hover:bg-danger-hover disabled:opacity-50"
                @click="confirmBatchDelete"
              >
                {{ batchActionBusy ? '删除中…' : '确认删除' }}
              </button>
            </AlertDialogAction>
          </div>
        </AlertDialogContent>
      </AlertDialogPortal>
    </AlertDialogRoot>

    <AddExistingTasksDialog
      v-if="currentCustomList && addExistingDialogOpen"
      v-model:open="addExistingDialogOpen"
      :target-list-id="currentCustomList.id"
      :target-list-title="currentCustomList.title"
      @moved="handleAddExistingMoved"
    />

    <AlertDialogRoot
      :open="Boolean(pendingBatchClearOverdueIds)"
      @update:open="val => { if (!val && !batchUpdatingOverdue) pendingBatchClearOverdueIds = null }"
    >
      <AlertDialogPortal>
        <AlertDialogOverlay class="bg-black/35 inset-0 fixed backdrop-blur-xs z-ylf-overlay" />
        <AlertDialogContent
          class="p-5 border border-border rounded-ylf-lg bg-surface max-w-400px w-[calc(100vw-2rem)] shadow-panel left-1/2 top-1/2 fixed z-ylf-modal focus:outline-none -translate-x-1/2 -translate-y-1/2"
        >
          <AlertDialogTitle class="text-base text-fg font-semibold">
            清除这 {{ pendingBatchClearOverdueIds?.length ?? 0 }} 项已逾期任务的截止日期？
          </AlertDialogTitle>
          <AlertDialogDescription class="text-xs text-fg-muted leading-relaxed mt-1.5">
            清除后待办仍保留在原清单中，不会删除，也可撤销。
          </AlertDialogDescription>
          <div class="mt-4 flex gap-2 justify-end">
            <AlertDialogCancel as-child>
              <button
                type="button"
                :disabled="batchUpdatingOverdue"
                class="text-xs text-fg-muted px-3.5 py-1.5 border border-border rounded-ylf-sm cursor-pointer transition hover:text-fg hover:bg-bg-soft disabled:opacity-50"
              >
                取消
              </button>
            </AlertDialogCancel>
            <AlertDialogAction as-child>
              <button
                type="button"
                data-testid="confirm-clear-overdue-due-date"
                :disabled="batchUpdatingOverdue"
                class="text-xs text-fg-onAccent font-medium px-3.5 py-1.5 rounded-ylf-sm bg-brand cursor-pointer transition hover:bg-brand-hover disabled:opacity-50"
                @click="pendingBatchClearOverdueIds && executeClearOverdueDueDates(pendingBatchClearOverdueIds)"
              >
                {{ batchUpdatingOverdue ? '清除中…' : '确认清除' }}
              </button>
            </AlertDialogAction>
          </div>
        </AlertDialogContent>
      </AlertDialogPortal>
    </AlertDialogRoot>

    <MyDaySuggestionsDialog
      v-if="suggestionsOpen"
      v-model:open="suggestionsOpen"
    />

    <DialogRoot
      :open="Boolean(pendingDeleteTask)"
      @update:open="val => { if (!val && !deletingPersonalTask) pendingDeleteTask = null }"
    >
      <DialogPortal>
        <DialogOverlay class="bg-black/35 inset-0 fixed backdrop-blur-xs z-ylf-overlay" />
        <DialogContent
          class="p-5 border border-border rounded-ylf-lg bg-surface max-w-400px w-[calc(100vw-2rem)] shadow-panel left-1/2 top-1/2 fixed z-ylf-modal focus:outline-none -translate-x-1/2 -translate-y-1/2"
        >
          <DialogTitle class="text-base text-fg font-semibold">
            删除这条待办？
          </DialogTitle>
          <DialogDescription class="text-xs text-fg-muted leading-relaxed mt-1.5">
            「{{ pendingDeleteTask?.value.title }}」将被标记为已删除并同步到其他设备。
          </DialogDescription>
          <div class="mt-4 flex gap-2 justify-end">
            <DialogClose as-child>
              <button
                type="button"
                :disabled="deletingPersonalTask"
                class="text-xs text-fg-muted px-3.5 py-1.5 border border-border rounded-ylf-sm cursor-pointer transition hover:text-fg hover:bg-bg-soft disabled:opacity-50"
              >
                取消
              </button>
            </DialogClose>
            <button
              type="button"
              :disabled="deletingPersonalTask"
              class="text-xs text-white font-medium px-3.5 py-1.5 rounded-ylf-sm bg-danger cursor-pointer transition disabled:opacity-50 hover:opacity-90"
              @click="confirmDeletePersonalTask"
            >
              {{ deletingPersonalTask ? '删除中…' : '删除' }}
            </button>
          </div>
        </DialogContent>
      </DialogPortal>
    </DialogRoot>
  </section>
</template>
