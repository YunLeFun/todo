<script setup lang="ts">
import type { ChecklistRenameOutcome } from './ChecklistStepRow.vue'
import type { ChecklistItemSelector, TodoTaskItem } from './store'
import type {
  CustomRecurrenceEndMode,
  CustomRecurrenceUnit,
  TodoChecklistItem,
  TodoRecurrencePreset,
  TodoStatus,
} from '@/features/sync'
import { useResizeObserver } from '@vueuse/core'
import {
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogOverlay,
  AlertDialogPortal,
  AlertDialogRoot,
  AlertDialogTitle,
  AlertDialogTrigger,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectItemIndicator,
  SelectItemText,
  SelectLabel,
  SelectPortal,
  SelectRoot,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
  SelectViewport,
} from 'reka-ui'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useAuth } from '@/features/auth'
import {
  buildCustomRecurrence,
  buildRecurrence,
  encodeLocalReminderDateTime,
  extractDueDateInput,
  extractPlainTextNote,
  formatReminderDisplay,
  formatReminderInputValue,
  getEffectiveReminders,
  getNotificationPermission,
  getRecurrenceLabel,
  getRecurrencePreset,
  getTagColorStyle,
  MAX_REMINDERS_PER_TASK,
  MAX_TASK_TAGS,
  mergeNewTag,
  parseReminderDate,
  PRESET_TAGS,
  readTaskValueTags,
  requestNotificationPermission,
  tagsEqual,
  TODO_STATUSES,
} from '@/features/sync'
import TagColorMenu from '../todos/TagColorMenu.vue'
import ChecklistStepRow from './ChecklistStepRow.vue'
import { addDaysToKey, formatCustomDueDateLabel, formatRelativeTimestamp, getNextMondayKey } from './date-utils'
import { parseListTitle } from './list-title'
import { isTaskInMyDay, STATUS_LABELS, useTodoStore } from './store'
import TaskAttachmentsCard from './TaskAttachmentsCard.vue'
import { useChecklistReorder } from './use-checklist-reorder'
import { useToast } from './use-toast'

const props = defineProps<{
  task?: TodoTaskItem | null
  onToggleComplete?: (taskId: string) => Promise<void> | void
}>()

const INBOX_SENTINEL = '__inbox__'

const store = useTodoStore()
const { sessionId } = useAuth()
const { showToast } = useToast()
const task = computed(() => (props.task !== undefined
  ? props.task
  : store.selectedTask))
const nonEmptyListGroups = computed(() => store.listGroups.filter(group => group.lists.length > 0))

const titleTextareaRef = ref<HTMLTextAreaElement | null>(null)
const dateInputRef = ref<HTMLInputElement | null>(null)
const reminderInputRef = ref<HTMLInputElement | null>(null)
const titleDraft = ref('')
const noteDraft = ref('')
const titleDirty = ref(false)
const noteDirty = ref(false)
const newStepTitle = ref('')
const newTagInput = ref('')
const dueDateDraft = ref('')
const reminderDraft = ref('')
const savedIndicator = ref(false)
const notificationPermission = ref(getNotificationPermission())
const showCustomRecurrenceEditor = ref(false)
const customRecurrenceUnit = ref<CustomRecurrenceUnit>('weekly')
const customRecurrenceInterval = ref(1)
const customRecurrenceDays = ref<string[]>(['monday'])
const customRecurrenceEndMode = ref<CustomRecurrenceEndMode>('noEnd')
const customRecurrenceEndDate = ref('')
const customRecurrenceCount = ref(5)
let savedTimer: ReturnType<typeof setTimeout> | null = null
let activeDraftTaskId: string | null = null
let activeDraftUid = ''
let activeOriginalTitle = ''
let activeOriginalNote = ''
let activeOriginalTags: string[] = []

function markSaved() {
  savedIndicator.value = true
  if (savedTimer !== null)
    clearTimeout(savedTimer)
  savedTimer = setTimeout(() => {
    savedIndicator.value = false
  }, 1800)
}

function flushDirtyDraftsFor(
  taskId: string | null,
  originalTitle: string,
  originalNote: string,
  originalTags: string[],
  targetUid: string,
) {
  if (!taskId || targetUid !== store.activeUid)
    return
  const patch: { title?: string, noteText?: string, tags?: string[] } = {}
  if (titleDirty.value) {
    titleDirty.value = false
    const trimmed = titleDraft.value.trim()
    if (trimmed && trimmed !== originalTitle)
      patch.title = trimmed
  }
  if (noteDirty.value) {
    noteDirty.value = false
    if (noteDraft.value !== originalNote)
      patch.noteText = noteDraft.value
  }
  const pendingTag = newTagInput.value.trim()
  if (pendingTag) {
    const merged = mergeNewTag(originalTags, pendingTag)
    newTagInput.value = ''
    if (!merged.error && !tagsEqual(merged.next, originalTags))
      patch.tags = merged.next
  }
  if (patch.title !== undefined || patch.noteText !== undefined || patch.tags !== undefined)
    void store.updateTask(taskId, patch)
}

let resizeRafId: number | null = null
let lastObservedTitleWidth = 0

onBeforeUnmount(() => {
  flushDirtyDraftsFor(
    activeDraftTaskId,
    activeOriginalTitle,
    activeOriginalNote,
    activeOriginalTags,
    activeDraftUid,
  )
  if (savedTimer !== null)
    clearTimeout(savedTimer)
  if (resizeRafId !== null && typeof cancelAnimationFrame === 'function')
    cancelAnimationFrame(resizeRafId)
})

function resizeTitleTextarea() {
  const el = titleTextareaRef.value
  if (!el)
    return
  el.style.height = 'auto'
  el.style.height = `${el.scrollHeight}px`
}

useResizeObserver(titleTextareaRef, (entries) => {
  const width = entries[0]?.contentRect.width ?? 0
  if (Math.abs(width - lastObservedTitleWidth) < 0.5)
    return
  lastObservedTitleWidth = width
  if (typeof requestAnimationFrame !== 'function') {
    resizeTitleTextarea()
    return
  }
  if (resizeRafId !== null && typeof cancelAnimationFrame === 'function')
    cancelAnimationFrame(resizeRafId)
  resizeRafId = requestAnimationFrame(() => {
    resizeRafId = null
    resizeTitleTextarea()
  })
})

onMounted(() => {
  void document.fonts?.ready?.then(() => {
    resizeTitleTextarea()
  })
})

watch(
  () => [task.value?.id, task.value?.version, task.value?.updatedAt] as const,
  async ([nextId], prev) => {
    const prevId = prev?.[0]
    const current = task.value
    if (prevId && nextId !== prevId) {
      flushDirtyDraftsFor(
        prevId,
        activeOriginalTitle,
        activeOriginalNote,
        activeOriginalTags,
        activeDraftUid,
      )
      titleDirty.value = false
      noteDirty.value = false
    }
    if (!current) {
      activeDraftTaskId = null
      activeDraftUid = ''
      activeOriginalTags = []
      return
    }
    activeDraftTaskId = current.id
    activeDraftUid = store.activeUid
    activeOriginalTitle = current.value.title
    activeOriginalNote = extractPlainTextNote(current.value.body)
    activeOriginalTags = readTaskValueTags(current.value)
    if (!titleDirty.value)
      titleDraft.value = current.value.title
    if (!noteDirty.value)
      noteDraft.value = activeOriginalNote
    dueDateDraft.value = extractDueDateInput(current.value)
    if (prevId !== current.id) {
      showCustomRecurrenceEditor.value = false
      newTagInput.value = ''
    }
    reminderDraft.value = ''
    await nextTick()
    resizeTitleTextarea()
  },
  { immediate: true },
)

const selectedListValue = computed(() => task.value?.value.listId || INBOX_SENTINEL)
const selectedListDisplay = computed(() => {
  const listId = task.value?.value.listId
  if (!listId)
    return { isInbox: true, emoji: null as string | null, label: '收集箱' }
  const rawTitle = store.listTitleMap.get(listId) ?? ''
  const parsed = parseListTitle(rawTitle)
  return { isInbox: false, emoji: parsed.emoji, label: parsed.label }
})
const isCompleted = computed(() => task.value?.value.status === 'completed')
const isImportant = computed(() => task.value?.value.importance === 'high')
const isInMyDay = computed(() => task.value
  ? isTaskInMyDay(task.value.value, store.todayKey)
  : false)
const taskReminders = computed(() => {
  if (!task.value)
    return []
  return getEffectiveReminders(task.value.value).map(entry => ({
    id: entry.id,
    entry,
    inputValue: formatReminderInputValue(entry),
    meta: formatReminderDisplay(entry, store.todayKey, store.nowMs),
  }))
})
const reminderEnabled = computed(() => taskReminders.value.length > 0)
const canAddMoreReminders = computed(() => taskReminders.value.length < MAX_REMINDERS_PER_TASK)
const recurrencePreset = computed(() => getRecurrencePreset(task.value?.value.recurrence))
const customRecurrenceLabel = computed(() => getRecurrenceLabel(task.value?.value.recurrence) ?? '自定义重复')
const selectedRecurrenceValue = computed(() => {
  return recurrencePreset.value === 'custom'
    ? '__custom__'
    : recurrencePreset.value
})
const recurrenceOptions = computed(() => {
  const base = [
    { value: 'none', label: '不重复' },
    { value: 'daily', label: '每天' },
    { value: 'weekdays', label: '工作日' },
    { value: 'weekly', label: '每周' },
    { value: 'monthly', label: '每月' },
    { value: 'yearly', label: '每年' },
  ]
  base.push({
    value: '__custom__',
    label: recurrencePreset.value === 'custom'
      ? `${customRecurrenceLabel.value}（调整）`
      : '自定义重复…',
  })
  return base
})

const taskTags = computed(() => readTaskValueTags(task.value?.value))
const suggestedTags = computed(() => {
  const existingKeys = new Set(taskTags.value.map(c => c.toLowerCase()))
  const merged: string[] = []
  const seen = new Set<string>()
  for (const tag of [
    ...store.availableTags,
    ...PRESET_TAGS,
  ]) {
    const key = tag.toLowerCase()
    if (existingKeys.has(key) || seen.has(key))
      continue
    seen.add(key)
    merged.push(tag)
  }
  return merged.slice(0, 10)
})

const CUSTOM_WEEKDAY_CHOICES = [
  { key: 'monday', label: '一' },
  { key: 'tuesday', label: '二' },
  { key: 'wednesday', label: '三' },
  { key: 'thursday', label: '四' },
  { key: 'friday', label: '五' },
  { key: 'saturday', label: '六' },
  { key: 'sunday', label: '日' },
] as const

function openCustomRecurrenceEditor() {
  const currentRec = task.value?.value.recurrence as Record<string, any> | undefined
  const p = currentRec?.pattern as Record<string, any> | undefined
  const r = currentRec?.range as Record<string, any> | undefined
  const pType = typeof p?.type === 'string'
    ? p.type.toLowerCase()
    : ''
  if (pType === 'daily')
    customRecurrenceUnit.value = 'daily'
  else if (pType === 'absolutemonthly' || pType === 'relativemonthly')
    customRecurrenceUnit.value = 'monthly'
  else if (pType === 'absoluteyearly' || pType === 'relativeyearly')
    customRecurrenceUnit.value = 'yearly'
  else
    customRecurrenceUnit.value = 'weekly'

  const rawInterval = Number(p?.interval)
  customRecurrenceInterval.value = Number.isFinite(rawInterval)
    ? Math.min(99, Math.max(1, Math.trunc(rawInterval)))
    : 1

  const rawDays = Array.isArray(p?.daysOfWeek)
    ? p.daysOfWeek.map((d: unknown) => String(d).trim().toLowerCase()).filter(Boolean)
    : []
  if (rawDays.length > 0) {
    customRecurrenceDays.value = rawDays
  }
  else {
    const fallbackKey = dueDateDraft.value || store.todayKey
    const [yy, mm, dd] = fallbackKey.split('-').map(Number)
    const dayIdx = yy && mm && dd
      ? new Date(Date.UTC(yy, mm - 1, dd)).getUTCDay()
      : 1
    const names = [
      'sunday',
      'monday',
      'tuesday',
      'wednesday',
      'thursday',
      'friday',
      'saturday',
    ]
    customRecurrenceDays.value = [names[dayIdx] ?? 'monday']
  }

  const rType = typeof r?.type === 'string'
    ? r.type.toLowerCase()
    : ''
  if (rType === 'enddate' && typeof r?.endDate === 'string' && r.endDate) {
    customRecurrenceEndMode.value = 'endDate'
    customRecurrenceEndDate.value = r.endDate.slice(0, 10)
  }
  else if (rType === 'numbered' && typeof r?.numberOfOccurrences === 'number') {
    customRecurrenceEndMode.value = 'numbered'
    customRecurrenceCount.value = Math.min(999, Math.max(1, Math.trunc(r.numberOfOccurrences)))
  }
  else {
    customRecurrenceEndMode.value = 'noEnd'
    customRecurrenceEndDate.value = addDaysToKey(dueDateDraft.value || store.todayKey, 30)
    customRecurrenceCount.value = 5
  }

  showCustomRecurrenceEditor.value = true
}

function toggleCustomRecurrenceDay(dayKey: string) {
  if (customRecurrenceDays.value.includes(dayKey)) {
    if (customRecurrenceDays.value.length <= 1)
      return
    customRecurrenceDays.value = customRecurrenceDays.value.filter(d => d !== dayKey)
  }
  else {
    customRecurrenceDays.value = [...customRecurrenceDays.value, dayKey]
  }
}

async function commitCustomRecurrence() {
  if (!task.value)
    return
  const effectiveDueDate = dueDateDraft.value || store.todayKey
  const built = buildCustomRecurrence(
    {
      unit: customRecurrenceUnit.value,
      interval: customRecurrenceInterval.value,
      daysOfWeek: customRecurrenceUnit.value === 'weekly'
        ? customRecurrenceDays.value
        : undefined,
      endMode: customRecurrenceEndMode.value,
      endDate: customRecurrenceEndMode.value === 'endDate'
        ? customRecurrenceEndDate.value
        : null,
      numberOfOccurrences: customRecurrenceEndMode.value === 'numbered'
        ? customRecurrenceCount.value
        : null,
      existing: task.value.value.recurrence,
    },
    effectiveDueDate,
    store.todayKey,
  )
  const needsDueDate = !dueDateDraft.value
  if (needsDueDate)
    dueDateDraft.value = effectiveDueDate
  if (await store.updateTask(task.value.id, {
    recurrence: built,
    ...(needsDueDate
      ? { dueDate: effectiveDueDate }
      : {}),
  })) {
    showCustomRecurrenceEditor.value = false
    markSaved()
  }
}

async function addTaskTag(rawTag?: string) {
  if (!task.value)
    return
  const rawCandidate = rawTag ?? newTagInput.value
  if (!rawCandidate.trim())
    return
  const merged = mergeNewTag(taskTags.value, rawCandidate)
  if (merged.error) {
    showToast({ message: merged.error, tone: 'warning' })
    return
  }
  if (rawTag === undefined)
    newTagInput.value = ''
  if (tagsEqual(merged.next, taskTags.value))
    return
  if (await store.updateTask(task.value.id, { tags: merged.next }))
    markSaved()
}

function handleTagEnter(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229)
    return
  event.preventDefault()
  void addTaskTag()
}

function flushTagOnBlur() {
  if (newTagInput.value.trim())
    void addTaskTag()
}

async function removeTaskTag(tagToRemove: string) {
  if (!task.value)
    return
  const key = tagToRemove.toLowerCase()
  const next = taskTags.value.filter(tag => tag.toLowerCase() !== key)
  if (await store.updateTask(task.value.id, { tags: next }))
    markSaved()
}

const todayStr = computed(() => store.todayKey)
const tomorrowStr = computed(() => addDaysToKey(store.todayKey, 1))
const nextMondayStr = computed(() => getNextMondayKey(store.todayKey))
const tonightPresetLabel = computed(() => {
  const now = new Date(store.nowMs)
  return now.getHours() >= 20
    ? '明晚 20:00'
    : '今晚 20:00'
})
const dueDateLabel = computed(() => {
  if (!dueDateDraft.value)
    return null
  return formatCustomDueDateLabel(dueDateDraft.value, store.todayKey)
})

const checklistProgress = computed(() => {
  const items = task.value?.value.checklistItems
  if (!items?.length)
    return null
  const done = items.filter(item => item.isChecked).length
  return {
    done,
    total: items.length,
    percent: Math.round((done / items.length) * 100),
  }
})

const createdTimeMeta = computed(() => {
  if (!task.value?.createdAt)
    return null
  return formatRelativeTimestamp(task.value.createdAt, store.nowMs)
})

const updatedTimeMeta = computed(() => {
  if (!task.value)
    return { label: '', full: '' }
  return formatRelativeTimestamp(task.value.updatedAt, store.nowMs)
})

const safeLinkedResources = computed(() => {
  const resources = task.value?.value.linkedResources
  if (!Array.isArray(resources))
    return []
  return resources.flatMap((item, index) => {
    if (!item?.webUrl)
      return []
    try {
      const parsed = new URL(item.webUrl)
      if (parsed.protocol !== 'https:')
        return []
      return [
        {
          key: item.id || String(index),
          href: parsed.href,
          label: item.displayName || item.applicationName || parsed.hostname,
        },
      ]
    }
    catch {
      return []
    }
  })
})

function handleTitleInput() {
  titleDirty.value = true
  resizeTitleTextarea()
}

function handleTitleKeydown(event: KeyboardEvent) {
  if (event.key !== 'Enter')
    return
  if (event.isComposing || event.keyCode === 229)
    return
  event.preventDefault()
  ;(event.target as HTMLTextAreaElement).blur()
}

async function commitTitle() {
  if (!task.value || !titleDirty.value)
    return
  titleDirty.value = false
  const trimmed = titleDraft.value.trim()
  if (!trimmed) {
    titleDraft.value = task.value.value.title
    await nextTick()
    resizeTitleTextarea()
    return
  }
  if (trimmed !== task.value.value.title) {
    if (await store.updateTask(task.value.id, { title: trimmed }))
      markSaved()
  }
}

async function commitNote() {
  if (!task.value || !noteDirty.value)
    return
  noteDirty.value = false
  const original = extractPlainTextNote(task.value.value.body)
  if (noteDraft.value !== original) {
    if (await store.updateTask(task.value.id, { noteText: noteDraft.value }))
      markSaved()
  }
}

async function commitDueDate(value: string) {
  if (!task.value)
    return
  dueDateDraft.value = value
  if (await store.updateTask(task.value.id, { dueDate: value || null }))
    markSaved()
}

function openDatePicker(event?: MouseEvent) {
  const el = dateInputRef.value
  if (!el)
    return
  if (typeof el.showPicker === 'function') {
    event?.preventDefault()
    try {
      el.showPicker()
      return
    }
    catch {
      // Fall through to focus if browser rejects showPicker()
    }
  }
  el.focus()
}

async function commitStatus(next: string) {
  if (!task.value)
    return
  if (next === 'completed' && task.value.value.status !== 'completed' && props.onToggleComplete) {
    await props.onToggleComplete(task.value.id)
    markSaved()
    return
  }
  if (await store.updateTask(task.value.id, { status: next as TodoStatus }))
    markSaved()
}

async function handleToggleCompleteClick() {
  if (!task.value)
    return
  if (props.onToggleComplete) {
    await props.onToggleComplete(task.value.id)
    return
  }
  await store.toggleTaskComplete(task.value.id)
}

async function handleEnableBrowserNotifications() {
  notificationPermission.value = await requestNotificationPermission()
  if (notificationPermission.value === 'granted')
    showToast({ message: '已开启浏览器提醒通知', tone: 'success' })
  else if (notificationPermission.value === 'denied')
    showToast({ message: '浏览器通知权限已被拒绝，可在地址栏权限设置中重新允许', tone: 'warning' })
}

async function toggleMyDay() {
  if (!task.value)
    return
  if (await store.toggleTaskMyDay(task.value.id))
    markSaved()
}

function openReminderPicker(event?: MouseEvent) {
  const el = reminderInputRef.value
  if (!el)
    return
  if (typeof el.showPicker === 'function') {
    event?.preventDefault()
    try {
      el.showPicker()
      return
    }
    catch {
      // Fall through to focus if browser rejects showPicker()
    }
  }
  el.focus()
}

async function addReminderEntry(date: Date) {
  if (!task.value)
    return
  const existing = getEffectiveReminders(task.value.value)
  if (existing.length >= MAX_REMINDERS_PER_TASK)
    return
  const encoded = encodeLocalReminderDateTime(date)
  if (!encoded)
    return
  const nextList = [
    ...existing,
    {
      dateTime: encoded.dateTime,
      timeZone: encoded.timeZone,
    },
  ]
  if (await store.updateTask(task.value.id, { reminders: nextList }))
    markSaved()
}

async function handleAddDefaultReminder() {
  if (!task.value)
    return
  const existing = getEffectiveReminders(task.value.value)
  if (existing.length >= MAX_REMINDERS_PER_TASK)
    return
  const last = existing[existing.length - 1]
  const lastDate = last
    ? parseReminderDate(last)
    : null
  const base = lastDate && lastDate.getTime() > Date.now()
    ? new Date(lastDate.getTime() + 3_600_000)
    : new Date(Date.now() + 3_600_000)
  await addReminderEntry(base)
}

async function updateReminderAt(reminderId: string, inputValue: string) {
  if (!task.value)
    return
  if (!inputValue) {
    await removeReminderAt(reminderId)
    return
  }
  const encoded = encodeLocalReminderDateTime(inputValue)
  if (!encoded)
    return
  const existing = getEffectiveReminders(task.value.value)
  const nextList = existing.map(item => (
    item.id === reminderId
      ? {
          id: item.id,
          dateTime: encoded.dateTime,
          timeZone: encoded.timeZone,
        }
      : item
  ))
  if (await store.updateTask(task.value.id, { reminders: nextList }))
    markSaved()
}

async function removeReminderAt(reminderId: string) {
  if (!task.value)
    return
  const existing = getEffectiveReminders(task.value.value)
  const nextList = existing.filter(item => item.id !== reminderId)
  if (await store.updateTask(task.value.id, { reminders: nextList }))
    markSaved()
}

async function commitReminderValue(inputValue: string) {
  if (!task.value)
    return
  if (!inputValue) {
    reminderDraft.value = ''
    if (await store.updateTask(task.value.id, { isReminderOn: false }))
      markSaved()
    return
  }
  const encoded = encodeLocalReminderDateTime(inputValue)
  if (!encoded)
    return
  reminderDraft.value = ''
  await addReminderEntry(parseReminderDate(encoded) ?? new Date(inputValue))
}

async function applyReminderPreset(preset: '1h' | 'tonight' | 'tomorrowMorning') {
  if (!task.value)
    return
  let target: Date
  const now = new Date()
  if (preset === '1h') {
    target = new Date(now.getTime() + 3_600_000)
  }
  else if (preset === 'tonight') {
    const dayOffset = now.getHours() >= 20
      ? 1
      : 0
    target = new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset, 20, 0, 0)
  }
  else {
    target = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 9, 0, 0)
  }
  const existing = getEffectiveReminders(task.value.value)
  if (existing.length === 0) {
    await addReminderEntry(target)
    return
  }
  if (existing.length < MAX_REMINDERS_PER_TASK) {
    await addReminderEntry(target)
    return
  }
  const encoded = encodeLocalReminderDateTime(target)
  if (!encoded)
    return
  const nextList = [
    ...existing.slice(0, MAX_REMINDERS_PER_TASK - 1),
    {
      id: existing[existing.length - 1].id,
      dateTime: encoded.dateTime,
      timeZone: encoded.timeZone,
    },
  ]
  if (await store.updateTask(task.value.id, { reminders: nextList }))
    markSaved()
}

async function commitRecurrence(next: string) {
  if (!task.value)
    return
  if (next === '__custom__') {
    openCustomRecurrenceEditor()
    return
  }
  showCustomRecurrenceEditor.value = false
  if (next === 'none') {
    if (await store.updateTask(task.value.id, { recurrence: null }))
      markSaved()
    return
  }
  const effectiveDueDate = dueDateDraft.value || store.todayKey
  const built = buildRecurrence(next as TodoRecurrencePreset, effectiveDueDate, store.todayKey)
  if (!built)
    return
  const needsDueDate = !dueDateDraft.value
  if (needsDueDate)
    dueDateDraft.value = effectiveDueDate
  if (await store.updateTask(task.value.id, {
    recurrence: built,
    ...(needsDueDate
      ? { dueDate: effectiveDueDate }
      : {}),
  })) {
    markSaved()
  }
}

async function commitList(next: string) {
  if (!task.value)
    return
  const ok = await store.updateTask(task.value.id, {
    listId: next === INBOX_SENTINEL
      ? null
      : next,
  })
  if (ok)
    markSaved()
}

async function handleAddStep() {
  if (!task.value || !newStepTitle.value.trim())
    return
  const ok = await store.addChecklistItem(task.value.id, newStepTitle.value)
  if (ok) {
    newStepTitle.value = ''
    markSaved()
  }
}

const pendingIdlessNames = new Map<string, string>()

function getChecklistSelector(items: TodoChecklistItem[], index: number): ChecklistItemSelector {
  const item = items[index]
  if (!item)
    return { displayName: '', occurrence: 0, wasUniqueId: false }
  if (item.id) {
    let totalSameId = 0
    let occurrence = 0
    for (let i = 0; i < items.length; i++) {
      if (items[i]?.id === item.id) {
        if (i < index)
          occurrence++
        totalSameId++
      }
    }
    return {
      id: item.id,
      displayName: item.displayName,
      occurrence,
      wasUniqueId: totalSameId === 1,
    }
  }
  let occurrence = 0
  for (let i = 0; i < index; i++) {
    if (!items[i]?.id && items[i]?.displayName === item.displayName)
      occurrence++
  }
  return { displayName: item.displayName, occurrence, wasUniqueId: false }
}

function resolveLiveRowSelector(
  targetTaskId: string,
  rowKey: string,
  items: TodoChecklistItem[],
  index: number,
  overrideDisplayName?: string,
): ChecklistItemSelector {
  const base = getChecklistSelector(items, index)
  if (typeof base === 'number' || base.id)
    return base
  const effectiveName = overrideDisplayName
    ?? pendingIdlessNames.get(`${targetTaskId}::${rowKey}`)
    ?? base.displayName
  let occurrence = 0
  for (let i = 0; i < index; i++) {
    const candidate = items[i]
    if (!candidate || candidate.id)
      continue
    const candidateKey = `${targetTaskId}::${getChecklistStableKey(items, i)}`
    const candidateEffectiveName = pendingIdlessNames.get(candidateKey) ?? candidate.displayName
    if (candidateEffectiveName === effectiveName)
      occurrence++
  }
  return { displayName: effectiveName, occurrence, wasUniqueId: false }
}

function makePersonalStepRenameCommit(
  originTaskId: string,
  originUid: string,
  originSessionId: string | null,
  originRowKey: string,
  originSelector: ChecklistItemSelector,
) {
  return async (nextName: string, _baseVersion: number | null, expectedPrevDisplayName: string): Promise<ChecklistRenameOutcome> => {
    if (store.activeUid !== originUid || (sessionId.value ?? null) !== originSessionId)
      return 'failed'
    const originTask = store.tasks.find(t => t.id === originTaskId)
    if (!originTask)
      return 'failed'
    const trimmed = nextName.trim()
    const isIdless = typeof originSelector !== 'number' && !originSelector.id
    const effectiveSelector: ChecklistItemSelector = isIdless
      ? {
          ...originSelector,
          displayName: expectedPrevDisplayName,
        }
      : originSelector
    const mapKey = `${originTaskId}::${originRowKey}`
    if (isIdless)
      pendingIdlessNames.set(mapKey, trimmed)
    try {
      const ok = await store.renameChecklistItem(originTaskId, effectiveSelector, trimmed, originUid, originSessionId)
      if (ok) {
        markSaved()
        return 'saved'
      }
      if (store.activeUid !== originUid || (sessionId.value ?? null) !== originSessionId)
        return 'failed'
      const afterTask = store.tasks.find(t => t.id === originTaskId)
      const afterItems = afterTask?.value.checklistItems ?? []
      if (typeof originSelector !== 'number') {
        if (originSelector.id) {
          const matches = afterItems.filter(item => item.id === originSelector.id)
          if (originSelector.wasUniqueId !== false && matches.length === 1) {
            return matches[0]?.displayName === trimmed
              ? 'unchanged'
              : 'failed'
          }
          const target = matches[originSelector.occurrence ?? 0]
          if (target?.displayName === trimmed)
            return 'unchanged'
        }
        else {
          const matches = afterItems.filter(item => !item.id && item.displayName === trimmed)
          if (matches[originSelector.occurrence ?? 0]?.displayName === trimmed)
            return 'unchanged'
        }
      }
      return 'failed'
    }
    finally {
      if (isIdless && pendingIdlessNames.get(mapKey) === trimmed)
        pendingIdlessNames.delete(mapKey)
    }
  }
}

async function movePersonalStep(index: number, delta: number) {
  const current = task.value
  const items = current?.value.checklistItems
  if (!current || !items)
    return
  const toIndex = index + delta
  if (toIndex < 0 || toIndex >= items.length)
    return
  const ok = await store.reorderChecklistItems(
    current.id,
    getChecklistSelector(items, index),
    toIndex,
  )
  if (ok)
    markSaved()
}

const canReorderChecklist = computed(() => (task.value?.value.checklistItems?.length ?? 0) > 1)
function getChecklistStableKey(items: TodoChecklistItem[], index: number): string {
  const item = items[index]
  if (!item)
    return `pos:${index}:missing`
  const rawId = item.id
  if (typeof rawId === 'string' && rawId.length > 0) {
    let count = 0
    for (let i = 0; i < items.length; i++) {
      if (items[i]?.id === rawId)
        count++
    }
    if (count === 1)
      return `id:${rawId}`
  }
  return `pos:${index}:${typeof rawId === 'string' || typeof rawId === 'number'
    ? String(rawId)
    : ''}:${item.displayName}`
}

const checklistReorder = useChecklistReorder({
  getScopeKey: () => task.value?.id ?? '',
  getItemKeys: () => {
    const items = task.value?.value.checklistItems ?? []
    return items.map((_item, idx) => getChecklistStableKey(items, idx))
  },
  getItemCount: () => task.value?.value.checklistItems?.length ?? 0,
  onReorder: async (payload) => {
    const current = task.value
    const items = current?.value.checklistItems
    if (!current || current.id !== payload.scopeKey || !items)
      return
    const liveIndex = items.findIndex((_item, idx) => getChecklistStableKey(items, idx) === payload.itemKey)
    if (liveIndex === -1 || liveIndex === payload.toIndex || !items[liveIndex])
      return
    const ok = await store.reorderChecklistItems(
      current.id,
      getChecklistSelector(items, liveIndex),
      payload.toIndex,
    )
    if (ok)
      markSaved()
  },
})

watch(
  () => task.value?.id,
  () => {
    checklistReorder.resetState()
    pendingIdlessNames.clear()
  },
)

async function handleDeleteTask() {
  if (!task.value)
    return
  const originUid = store.activeUid
  const originSessionId = sessionId.value
  const targetId = task.value.id
  const title = task.value.value.title
  const snapshot = {
    value: JSON.parse(JSON.stringify(task.value.value)),
  }
  const deleted = await store.deleteTask(targetId)
  if (deleted && store.activeUid === originUid && sessionId.value === originSessionId) {
    showToast({
      message: `已删除「${title}」`,
      scopeKey: `${originUid}:${originSessionId ?? ''}`,
      durationMs: 5000,
      actionLabel: '撤销',
      onAction: async () => {
        if (store.activeUid !== originUid || sessionId.value !== originSessionId)
          return
        await store.restoreDeletedTask(snapshot)
      },
    })
  }
}
</script>

<template>
  <aside
    v-if="task"
    aria-label="待办详情"
    class="border-border bg-[var(--todo-inspector-bg)] flex flex-col h-full w-full lg:border-l lg:shrink-0 lg:w-372px"
  >
    <div class="px-4 py-2.5 border-b border-border/60 flex min-h-48px items-center justify-between lg:pb-1 lg:pt-3 lg:border-b-0 lg:min-h-0">
      <div class="flex gap-2 items-center">
        <button
          type="button"
          class="text-xs text-fg-muted font-medium px-2 rounded-ylf-sm inline-flex gap-1 h-8 cursor-pointer transition items-center lg:hidden [@media(hover:hover)]:hover:text-fg [@media(hover:hover)]:hover:bg-fg/5"
          @click="store.selectedTaskId = null"
        >
          <span class="i-lucide-arrow-left size-4" />
          返回列表
        </button>
        <span
          v-if="savedIndicator"
          class="text-[11px] text-fg-muted px-2 py-0.5 rounded-ylf-pill bg-[var(--todo-well-bg)] inline-flex gap-1 items-center"
        >
          <span class="i-lucide-check text-brand size-2.5" />
          已保存
        </span>
      </div>

      <button
        type="button"
        title="关闭详情 (Esc)"
        aria-label="关闭详情面板"
        class="text-fg-muted rounded-ylf-sm h-8 w-8 hidden cursor-pointer transition place-items-center lg:grid [@media(hover:hover)]:hover:text-fg [@media(hover:hover)]:hover:bg-fg/5"
        @click="store.selectedTaskId = null"
      >
        <span class="i-lucide-x size-4.5" />
      </button>
    </div>

    <div class="p-3.5 flex-1 overflow-y-auto space-y-3">
      <!-- Card 1: Title + Star + Notes -->
      <div class="p-3.5 border border-border/60 rounded-ylf bg-[var(--todo-inspector-card)] shadow-[0_0.5px_1px_rgba(0,0,0,0.03)] dark:shadow-none">
        <div class="flex gap-2 items-start">
          <button
            type="button"
            role="checkbox"
            :aria-checked="isCompleted"
            :aria-label="isCompleted ? '取消完成标记' : '标记完成'"
            class="todo-check-btn mt-0.5 rounded-ylf-pill shrink-0 grid h-7 w-7 cursor-pointer transition-transform place-items-center -ml-1 active:scale-90"
            @click="handleToggleCompleteClick"
          >
            <span
              class="border-[1.5px] rounded-ylf-pill grid h-5 w-5 transition-colors place-items-center"
              :class="isCompleted
                ? 'border-brand bg-brand text-fg-onAccent todo-check-pop'
                : 'todo-check-circle border-border-strong bg-transparent'"
            >
              <svg
                v-if="isCompleted"
                viewBox="0 0 16 16"
                class="size-3.5"
                fill="none"
                aria-hidden="true"
              >
                <path
                  d="M3.5 8.5L6.5 11.5L12.5 4.5"
                  stroke="currentColor"
                  stroke-width="2.2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  class="todo-check-stroke"
                />
              </svg>
              <svg
                v-else
                viewBox="0 0 16 16"
                class="todo-check-preview text-brand size-3.5"
                fill="none"
                aria-hidden="true"
              >
                <path
                  d="M3.5 8.5L6.5 11.5L12.5 4.5"
                  stroke="currentColor"
                  stroke-width="2.2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                />
              </svg>
            </span>
          </button>

          <textarea
            ref="titleTextareaRef"
            v-model="titleDraft"
            rows="1"
            maxlength="512"
            aria-label="待办标题"
            class="text-[18px] leading-snug tracking-tight font-heading font-semibold px-1 py-0.5 outline-none rounded-ylf-sm bg-transparent flex-1 min-w-0 resize-none transition overflow-hidden focus:bg-[var(--todo-well-bg)]"
            :class="isCompleted ? 'text-fg-subtle line-through decoration-fg-subtle/50' : 'text-fg'"
            @input="handleTitleInput"
            @blur="commitTitle"
            @keydown="handleTitleKeydown"
          />

          <button
            type="button"
            :aria-label="isImportant ? '取消重要标记' : '标为重要'"
            :aria-pressed="isImportant"
            class="mt-0.5 rounded-ylf-xs shrink-0 grid h-7 w-7 cursor-pointer transition place-items-center -mr-1"
            :class="isImportant
              ? 'text-palette-sun todo-star-pop [@media(hover:hover)]:hover:bg-accent-sun-soft'
              : 'text-fg-subtle [@media(hover:hover)]:hover:bg-fg/5 [@media(hover:hover)]:hover:text-fg'"
            @click="store.toggleTaskImportant(task.id)"
          >
            <svg viewBox="0 0 24 24" class="h-4.5 w-4.5" aria-hidden="true">
              <path
                d="M12 2.5L14.95 8.48L21.55 9.44L16.77 14.1L17.9 20.68L12 17.57L6.1 20.68L7.23 14.1L2.45 9.44L9.05 8.48L12 2.5Z"
                :fill="isImportant ? 'currentColor' : 'none'"
                stroke="currentColor"
                stroke-width="1.8"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
            </svg>
          </button>
        </div>

        <div class="my-2.5 bg-border/60 h-px" />

        <textarea
          v-model="noteDraft"
          rows="3"
          aria-label="备注"
          placeholder="补充任务背景、链接或备忘…"
          class="text-sm text-fg leading-relaxed px-1.5 py-1 outline-none rounded-ylf-xs bg-transparent w-[calc(100%+0.75rem)] resize-none transition-colors placeholder:text-fg-subtle -mx-1.5 -my-1 focus-visible:bg-[var(--todo-well-bg)] focus-visible:ring-2 focus-visible:ring-brand/30"
          @input="noteDirty = true"
          @blur="commitNote"
        />
      </div>

      <!-- Card 2: Subtasks -->
      <div class="p-3.5 border border-border/60 rounded-ylf bg-[var(--todo-inspector-card)] shadow-[0_0.5px_1px_rgba(0,0,0,0.03)] dark:shadow-none">
        <div class="mb-2 flex items-center justify-between">
          <span class="text-xs text-fg-muted font-medium">子步骤</span>
          <span v-if="checklistProgress" class="text-[11px] text-fg-subtle tabular-nums">
            {{ checklistProgress.done }}/{{ checklistProgress.total }}
          </span>
        </div>

        <div v-if="checklistProgress" class="mb-2.5 rounded-ylf-pill bg-[var(--todo-well-bg)] h-[3px] w-full overflow-hidden">
          <div
            class="rounded-ylf-pill bg-brand h-full transition-all duration-300"
            :style="{ width: `${checklistProgress.percent}%` }"
          />
        </div>

        <ul v-if="task.value.checklistItems?.length" class="mb-2 divide-border/50 divide-y">
          <ChecklistStepRow
            v-for="(item, index) in task.value.checklistItems"
            :key="`${task.id}::${getChecklistStableKey(task.value.checklistItems ?? [], index)}`"
            :set-item-ref="(el) => checklistReorder.setItemRef(index, el)"
            :display-name="item.displayName"
            :is-checked="item.isChecked"
            :can-reorder="canReorderChecklist"
            :can-move-up="index > 0"
            :can-move-down="index < (task.value.checklistItems?.length ?? 0) - 1"
            :row-class="checklistReorder.rowIndicatorClass(index)"
            :on-commit-rename="makePersonalStepRenameCommit(task.id, store.activeUid, sessionId ?? null, getChecklistStableKey(task.value.checklistItems ?? [], index), resolveLiveRowSelector(task.id, getChecklistStableKey(task.value.checklistItems ?? [], index), task.value.checklistItems ?? [], index))"
            variant="personal"
            item-test-id="checklist-item"
            handle-test-id="checklist-drag-handle"
            input-test-id="checklist-step-input"
            @toggle="store.toggleChecklistItem(task.id, resolveLiveRowSelector(task.id, getChecklistStableKey(task.value.checklistItems ?? [], index), task.value.checklistItems ?? [], index))"
            @move-up="movePersonalStep(index, -1)"
            @move-down="movePersonalStep(index, 1)"
            @remove="store.removeChecklistItem(task.id, resolveLiveRowSelector(task.id, getChecklistStableKey(task.value.checklistItems ?? [], index), task.value.checklistItems ?? [], index))"
            @drag-start="(event) => checklistReorder.onDragStart(index, event)"
            @drag-over="(event) => checklistReorder.onDragOver(index, event)"
            @drop="(event) => checklistReorder.onDrop(index, event)"
            @drag-end="checklistReorder.onDragEnd()"
            @row-pointer-down="(event) => checklistReorder.onRowPointerDown(index, event)"
            @handle-pointer-down="(event) => checklistReorder.onHandlePointerDown(index, event)"
            @handle-keydown="(event) => checklistReorder.onHandleKeydown(index, event)"
          />
        </ul>

        <form class="flex gap-2 items-center" @submit.prevent="handleAddStep">
          <div class="flex flex-1 gap-2 min-w-0 items-center">
            <span class="i-lucide-plus text-fg-subtle shrink-0 size-3.5" />
            <input
              v-model="newStepTitle"
              type="text"
              placeholder="添加下一步…"
              class="text-[13.5px] text-fg px-1.5 py-1 outline-none rounded-ylf-xs bg-transparent flex-1 min-w-0 transition-colors placeholder:text-fg-subtle focus-visible:bg-[var(--todo-well-bg)] focus-visible:ring-2 focus-visible:ring-brand/30"
            >
          </div>
          <button
            v-if="newStepTitle.trim()"
            type="submit"
            class="text-xs text-fg-onAccent font-medium px-2.5 py-1 rounded-ylf-xs bg-brand shrink-0 cursor-pointer transition hover:bg-brand-hover"
          >
            添加
          </button>
        </form>
      </div>

      <!-- Card 2.5: Tags -->
      <div class="p-3.5 border border-border/60 rounded-ylf bg-[var(--todo-inspector-card)] shadow-[0_0.5px_1px_rgba(0,0,0,0.03)] dark:shadow-none">
        <div class="mb-2 flex items-center justify-between">
          <span class="text-xs text-fg-muted font-medium">标签</span>
          <span class="text-[11px] text-fg-subtle tabular-nums">
            {{ taskTags.length }}/{{ MAX_TASK_TAGS }}
          </span>
        </div>

        <div v-if="taskTags.length" class="mb-2.5 flex flex-wrap gap-1.5">
          <TagColorMenu
            v-for="tag in taskTags"
            :key="tag"
            :tag="tag"
            @remove="removeTaskTag"
          />
        </div>

        <form class="flex gap-2 items-center" @submit.prevent="addTaskTag()">
          <div class="flex flex-1 gap-2 min-w-0 items-center">
            <span class="i-lucide-tag text-fg-subtle shrink-0 size-3.5" />
            <input
              v-model="newTagInput"
              type="text"
              maxlength="64"
              :disabled="taskTags.length >= MAX_TASK_TAGS"
              :placeholder="taskTags.length >= MAX_TASK_TAGS ? `已达 ${MAX_TASK_TAGS} 个标签上限` : '添加标签（如 工作、红色类别）…'"
              class="text-[13px] text-fg px-1.5 py-1 outline-none rounded-ylf-xs bg-transparent flex-1 min-w-0 transition-colors placeholder:text-fg-subtle focus-visible:bg-[var(--todo-well-bg)] focus-visible:ring-2 focus-visible:ring-brand/30"
              @keydown.enter="handleTagEnter"
              @blur="flushTagOnBlur"
            >
          </div>
          <button
            v-if="newTagInput.trim() && taskTags.length < MAX_TASK_TAGS"
            type="submit"
            class="text-xs text-fg-onAccent font-medium px-2.5 py-1 rounded-ylf-xs bg-brand shrink-0 cursor-pointer transition hover:bg-brand-hover"
          >
            添加
          </button>
        </form>

        <div v-if="suggestedTags.length && taskTags.length < MAX_TASK_TAGS" class="mt-2.5 pt-2 border-t border-border/50 flex flex-wrap gap-1.5 items-center">
          <span class="text-[11px] text-fg-subtle">推荐：</span>
          <button
            v-for="tag in suggestedTags"
            :key="tag"
            type="button"
            class="text-[11px] px-2 py-0.5 border rounded-ylf-pill inline-flex gap-1 cursor-pointer transition items-center hover:opacity-85"
            :class="getTagColorStyle(tag).pill"
            @click="addTaskTag(tag)"
          >
            <span class="rounded-full shrink-0 h-1.5 w-1.5" :class="getTagColorStyle(tag).dot" aria-hidden="true" />
            <span>+ {{ tag }}</span>
          </button>
        </div>
      </div>

      <!-- Card 3: Apple Inset Grouped Properties -->
      <div class="border border-border/60 rounded-ylf bg-[var(--todo-inspector-card)] shadow-[0_0.5px_1px_rgba(0,0,0,0.03)] overflow-hidden divide-border/60 divide-y dark:shadow-none">
        <!-- Row 1: Add to My Day Switch -->
        <div class="px-3.5 py-2.5 flex gap-3 items-center justify-between">
          <span class="text-[13px] text-fg flex gap-2.5 items-center">
            <span class="i-lucide-sun text-fg-subtle size-4" />
            <span>添加到我的一天</span>
          </span>
          <button
            type="button"
            role="switch"
            :aria-checked="isInMyDay"
            aria-label="添加到我的一天"
            class="p-0.5 rounded-ylf-pill flex shrink-0 h-[22px] w-[38px] cursor-pointer transition-colors items-center"
            :class="isInMyDay ? 'bg-brand justify-end' : 'bg-fg/18 dark:bg-white/20 justify-start'"
            @click="toggleMyDay"
          >
            <span class="rounded-ylf-pill bg-white h-[18px] w-[18px] shadow-xs" />
          </button>
        </div>

        <!-- Row 2: List Selector -->
        <label class="px-3.5 py-2.5 flex gap-3 cursor-pointer transition-colors items-center justify-between [@media(hover:hover)]:hover:bg-fg/[2.5%] dark:[@media(hover:hover)]:hover:bg-white/[3%]">
          <span class="text-[13px] text-fg flex shrink-0 gap-2.5 items-center">
            <span class="i-lucide-folder text-fg-subtle size-4" />
            <span>所属清单</span>
          </span>
          <SelectRoot :model-value="selectedListValue" @update:model-value="commitList">
            <SelectTrigger class="text-[13px] text-fg-muted outline-none flex flex-1 gap-1.5 min-w-0 cursor-pointer items-center justify-end">
              <span class="flex gap-1.5 min-w-0 items-center">
                <span class="shrink-0 grid size-4 place-items-center">
                  <span
                    v-if="selectedListDisplay.emoji"
                    class="text-sm leading-none"
                    aria-hidden="true"
                  >{{ selectedListDisplay.emoji }}</span>
                  <span
                    v-else
                    class="text-fg-subtle size-3.5"
                    :class="selectedListDisplay.isInbox ? 'i-lucide-inbox' : 'i-lucide-list'"
                  />
                </span>
                <SelectValue class="truncate" />
              </span>
              <span class="i-lucide-chevron-down text-fg-subtle shrink-0 size-3.5" />
            </SelectTrigger>
            <SelectPortal>
              <SelectContent class="p-1 border border-border rounded-ylf bg-surface shadow-panel z-ylf-popover">
                <SelectViewport>
                  <SelectItem
                    :value="INBOX_SENTINEL"
                    class="text-sm text-fg px-2.5 py-1.5 outline-none rounded-ylf-xs flex gap-2 cursor-pointer items-center justify-between data-[highlighted]:text-brand data-[highlighted]:bg-brand-soft"
                  >
                    <span class="flex gap-2 min-w-0 items-center">
                      <span class="shrink-0 grid size-4.5 place-items-center">
                        <span class="i-lucide-inbox text-fg-muted size-3.5" />
                      </span>
                      <SelectItemText class="truncate">收集箱</SelectItemText>
                    </span>
                    <SelectItemIndicator>
                      <span class="i-lucide-check size-3.5" />
                    </SelectItemIndicator>
                  </SelectItem>
                  <SelectGroup v-for="group in nonEmptyListGroups" :key="group.id">
                    <SelectLabel class="text-[11px] text-fg-subtle font-medium px-2.5 py-1">
                      {{ group.name }}
                    </SelectLabel>
                    <SelectItem
                      v-for="list in group.lists"
                      :key="list.id"
                      :value="list.id"
                      class="text-sm text-fg px-2.5 py-1.5 pl-4 outline-none rounded-ylf-xs flex gap-2 cursor-pointer items-center justify-between data-[highlighted]:text-brand data-[highlighted]:bg-brand-soft"
                    >
                      <span class="flex gap-2 min-w-0 items-center">
                        <span class="shrink-0 grid size-4.5 place-items-center">
                          <span
                            v-if="parseListTitle(list.title).emoji"
                            class="text-sm leading-none"
                            aria-hidden="true"
                          >{{ parseListTitle(list.title).emoji }}</span>
                          <span v-else class="i-lucide-list text-fg-muted size-3.5" />
                        </span>
                        <SelectItemText class="truncate">{{ parseListTitle(list.title).label }}</SelectItemText>
                      </span>
                      <SelectItemIndicator>
                        <span class="i-lucide-check size-3.5" />
                      </SelectItemIndicator>
                    </SelectItem>
                  </SelectGroup>
                  <SelectSeparator
                    v-if="nonEmptyListGroups.length && store.ungroupedLists.length"
                    class="my-1 bg-border h-px"
                  />
                  <SelectItem
                    v-for="list in store.ungroupedLists"
                    :key="list.id"
                    :value="list.id"
                    class="text-sm text-fg px-2.5 py-1.5 outline-none rounded-ylf-xs flex gap-2 cursor-pointer items-center justify-between data-[highlighted]:text-brand data-[highlighted]:bg-brand-soft"
                  >
                    <span class="flex gap-2 min-w-0 items-center">
                      <span class="shrink-0 grid size-4.5 place-items-center">
                        <span
                          v-if="parseListTitle(list.title).emoji"
                          class="text-sm leading-none"
                          aria-hidden="true"
                        >{{ parseListTitle(list.title).emoji }}</span>
                        <span v-else class="i-lucide-list text-fg-muted size-3.5" />
                      </span>
                      <SelectItemText class="truncate">{{ parseListTitle(list.title).label }}</SelectItemText>
                    </span>
                    <SelectItemIndicator>
                      <span class="i-lucide-check size-3.5" />
                    </SelectItemIndicator>
                  </SelectItem>
                </SelectViewport>
              </SelectContent>
            </SelectPortal>
          </SelectRoot>
        </label>

        <!-- Row 3: Due Date + Apple Segmented Control -->
        <div class="px-3.5 py-2.5 space-y-2">
          <div class="flex gap-3 items-center justify-between">
            <span class="text-[13px] text-fg flex shrink-0 gap-2.5 items-center">
              <span class="i-lucide-calendar size-4" :class="dueDateDraft ? 'text-brand' : 'text-fg-subtle'" />
              <span>截止日期</span>
            </span>

            <div class="flex flex-1 gap-1 min-w-0 items-center justify-end">
              <div class="min-w-0 relative">
                <button
                  type="button"
                  title="选择具体截止日期"
                  class="text-[13px] text-right rounded-ylf-xs cursor-pointer truncate tabular-nums"
                  :class="dueDateDraft ? 'text-fg font-medium' : 'text-fg-subtle'"
                  @click="openDatePicker()"
                >
                  {{ dueDateLabel ?? '无' }}
                </button>
                <input
                  ref="dateInputRef"
                  :value="dueDateDraft"
                  type="date"
                  tabindex="-1"
                  aria-label="选择截止日期"
                  class="opacity-0 cursor-pointer inset-0 absolute"
                  @click="openDatePicker($event)"
                  @input="commitDueDate(($event.target as HTMLInputElement).value)"
                >
              </div>
              <button
                v-if="dueDateDraft"
                type="button"
                aria-label="清除截止日期"
                title="清除截止日期"
                class="text-fg-subtle rounded-ylf-2xs shrink-0 grid h-5.5 w-5.5 cursor-pointer transition place-items-center [@media(hover:hover)]:hover:text-danger-text [@media(hover:hover)]:hover:bg-danger-soft"
                @click="commitDueDate('')"
              >
                <span class="i-lucide-x size-3" />
              </button>
            </div>
          </div>

          <div class="p-0.5 rounded-ylf-sm bg-[var(--todo-segment-bg)] gap-0.5 grid grid-cols-3">
            <button
              type="button"
              :aria-pressed="dueDateDraft === todayStr"
              class="text-xs rounded-ylf-xs h-[26px] cursor-pointer transition"
              :class="dueDateDraft === todayStr
                ? 'bg-[var(--todo-segment-active)] text-fg font-medium shadow-[0_1px_2px_rgba(0,0,0,0.08)] dark:shadow-none'
                : 'text-fg-muted [@media(hover:hover)]:hover:text-fg'"
              @click="commitDueDate(dueDateDraft === todayStr ? '' : todayStr)"
            >
              今天
            </button>
            <button
              type="button"
              :aria-pressed="dueDateDraft === tomorrowStr"
              class="text-xs rounded-ylf-xs h-[26px] cursor-pointer transition"
              :class="dueDateDraft === tomorrowStr
                ? 'bg-[var(--todo-segment-active)] text-fg font-medium shadow-[0_1px_2px_rgba(0,0,0,0.08)] dark:shadow-none'
                : 'text-fg-muted [@media(hover:hover)]:hover:text-fg'"
              @click="commitDueDate(dueDateDraft === tomorrowStr ? '' : tomorrowStr)"
            >
              明天
            </button>
            <button
              type="button"
              :aria-pressed="dueDateDraft === nextMondayStr"
              class="text-xs rounded-ylf-xs h-[26px] cursor-pointer transition"
              :class="dueDateDraft === nextMondayStr
                ? 'bg-[var(--todo-segment-active)] text-fg font-medium shadow-[0_1px_2px_rgba(0,0,0,0.08)] dark:shadow-none'
                : 'text-fg-muted [@media(hover:hover)]:hover:text-fg'"
              @click="commitDueDate(dueDateDraft === nextMondayStr ? '' : nextMondayStr)"
            >
              下周一
            </button>
          </div>
        </div>

        <!-- Row 4: Reminder + Apple Segmented Control -->
        <div class="px-3.5 py-2.5 space-y-2">
          <div class="flex gap-3 items-center justify-between">
            <span class="text-[13px] text-fg flex shrink-0 gap-2.5 items-center">
              <span class="i-lucide-bell size-4" :class="reminderEnabled ? 'text-brand' : 'text-fg-subtle'" />
              <span>提醒我</span>
              <button
                v-if="notificationPermission === 'default'"
                type="button"
                class="text-[11px] text-brand font-medium cursor-pointer hover:underline"
                @click="handleEnableBrowserNotifications"
              >
                开启通知
              </button>
            </span>

            <div class="flex flex-1 gap-1.5 min-w-0 items-center justify-end">
              <div v-if="canAddMoreReminders" class="min-w-0 relative">
                <button
                  type="button"
                  data-testid="add-reminder-btn"
                  title="添加提醒时间"
                  class="text-[12px] text-brand font-medium px-2 py-0.5 rounded-ylf-xs bg-brand/10 cursor-pointer transition hover:bg-brand/16"
                  @click="openReminderPicker($event)"
                >
                  + 添加提醒
                </button>
                <input
                  ref="reminderInputRef"
                  :value="reminderDraft"
                  type="datetime-local"
                  tabindex="-1"
                  aria-label="添加提醒时间"
                  class="opacity-0 cursor-pointer inset-0 absolute"
                  @click="openReminderPicker($event)"
                  @input="commitReminderValue(($event.target as HTMLInputElement).value)"
                >
              </div>
              <span v-else class="text-[11px] text-fg-subtle">
                最多 {{ MAX_REMINDERS_PER_TASK }} 个提醒
              </span>
              <button
                v-if="reminderEnabled"
                type="button"
                aria-label="清空全部提醒"
                title="清空全部提醒"
                class="text-fg-subtle rounded-ylf-2xs shrink-0 grid h-5.5 w-5.5 cursor-pointer transition place-items-center [@media(hover:hover)]:hover:text-danger-text [@media(hover:hover)]:hover:bg-danger-soft"
                @click="commitReminderValue('')"
              >
                <span class="i-lucide-trash-2 size-3" />
              </button>
            </div>
          </div>

          <div v-if="taskReminders.length > 0" class="space-y-1.5">
            <div
              v-for="rem in taskReminders"
              :key="rem.id"
              data-testid="reminder-item"
              class="px-2.5 py-1 rounded-ylf-xs bg-[var(--todo-well-bg)] flex gap-2 items-center justify-between"
            >
              <div class="flex flex-1 gap-1.5 min-w-0 items-center relative">
                <span class="i-lucide-clock text-fg-subtle shrink-0 size-3" />
                <span
                  class="text-[12px] truncate tabular-nums"
                  :class="rem.meta?.isPast ? 'text-warning-text font-medium' : 'text-fg'"
                >
                  {{ rem.meta?.label ?? rem.entry.dateTime }}
                </span>
                <input
                  :value="rem.inputValue"
                  type="datetime-local"
                  :aria-label="`修改提醒时间 ${rem.meta?.label ?? rem.entry.dateTime}`"
                  class="opacity-0 cursor-pointer inset-0 absolute"
                  @input="updateReminderAt(rem.id, ($event.target as HTMLInputElement).value)"
                >
              </div>
              <button
                type="button"
                data-testid="remove-reminder-btn"
                aria-label="删除此提醒"
                title="删除此提醒"
                class="text-fg-subtle rounded-ylf-2xs shrink-0 grid h-5 w-5 cursor-pointer transition place-items-center [@media(hover:hover)]:hover:text-danger-text [@media(hover:hover)]:hover:bg-danger-soft"
                @click="removeReminderAt(rem.id)"
              >
                <span class="i-lucide-x size-3" />
              </button>
            </div>
            <button
              v-if="canAddMoreReminders"
              type="button"
              class="text-[11px] text-fg-muted flex gap-1 cursor-pointer transition items-center hover:text-brand"
              @click="handleAddDefaultReminder"
            >
              <span class="i-lucide-plus size-3" />
              <span>再加一小时提醒（{{ taskReminders.length }}/{{ MAX_REMINDERS_PER_TASK }}）</span>
            </button>
          </div>

          <div class="gap-1.5 grid grid-cols-3">
            <button
              type="button"
              class="text-xs text-fg-muted rounded-ylf-xs bg-[var(--todo-well-bg)] h-[26px] cursor-pointer transition [@media(hover:hover)]:hover:text-fg [@media(hover:hover)]:hover:bg-fg/8 dark:[@media(hover:hover)]:hover:bg-white/10"
              @click="applyReminderPreset('1h')"
            >
              1 小时后
            </button>
            <button
              type="button"
              class="text-xs text-fg-muted rounded-ylf-xs bg-[var(--todo-well-bg)] h-[26px] cursor-pointer transition [@media(hover:hover)]:hover:text-fg [@media(hover:hover)]:hover:bg-fg/8 dark:[@media(hover:hover)]:hover:bg-white/10"
              @click="applyReminderPreset('tonight')"
            >
              {{ tonightPresetLabel }}
            </button>
            <button
              type="button"
              class="text-xs text-fg-muted rounded-ylf-xs bg-[var(--todo-well-bg)] h-[26px] cursor-pointer transition [@media(hover:hover)]:hover:text-fg [@media(hover:hover)]:hover:bg-fg/8 dark:[@media(hover:hover)]:hover:bg-white/10"
              @click="applyReminderPreset('tomorrowMorning')"
            >
              明早 09:00
            </button>
          </div>
          <p class="text-[11px] text-fg-subtle">
            网页端提醒仅在标签页开启时触发
          </p>
        </div>

        <!-- Row 5: Recurrence -->
        <div class="px-3.5 py-2.5 space-y-2.5">
          <div class="flex gap-3 items-center justify-between">
            <span class="text-[13px] text-fg flex shrink-0 gap-2.5 items-center">
              <span class="i-lucide-repeat size-4" :class="selectedRecurrenceValue !== 'none' ? 'text-brand' : 'text-fg-subtle'" />
              <span>重复</span>
            </span>
            <div class="flex flex-1 gap-1.5 min-w-0 items-center justify-end">
              <SelectRoot :model-value="selectedRecurrenceValue" @update:model-value="commitRecurrence">
                <SelectTrigger
                  aria-label="重复规则"
                  class="text-[13px] text-fg-muted outline-none flex flex-1 gap-1.5 min-w-0 cursor-pointer items-center justify-end"
                >
                  <SelectValue class="truncate" />
                  <span class="i-lucide-chevron-down text-fg-subtle shrink-0 size-3.5" />
                </SelectTrigger>
                <SelectPortal>
                  <SelectContent class="p-1 border border-border rounded-ylf bg-surface shadow-panel z-ylf-popover">
                    <SelectViewport>
                      <SelectItem
                        v-for="option in recurrenceOptions"
                        :key="option.value"
                        :value="option.value"
                        class="text-sm text-fg px-2.5 py-1.5 outline-none rounded-ylf-xs flex cursor-pointer items-center justify-between data-[highlighted]:text-brand data-[highlighted]:bg-brand-soft"
                      >
                        <SelectItemText>{{ option.label }}</SelectItemText>
                        <SelectItemIndicator>
                          <span class="i-lucide-check size-3.5" />
                        </SelectItemIndicator>
                      </SelectItem>
                    </SelectViewport>
                  </SelectContent>
                </SelectPortal>
              </SelectRoot>
              <button
                type="button"
                aria-label="自定义重复规则"
                class="text-[11px] text-brand font-medium px-2 py-0.5 rounded-ylf-xs bg-brand-soft/75 shrink-0 cursor-pointer transition hover:bg-brand-soft"
                @click="showCustomRecurrenceEditor ? (showCustomRecurrenceEditor = false) : openCustomRecurrenceEditor()"
              >
                {{ showCustomRecurrenceEditor ? '收起' : '自定义' }}
              </button>
            </div>
          </div>

          <div
            v-if="showCustomRecurrenceEditor"
            class="p-2.5 border border-border/70 rounded-ylf-sm bg-[var(--todo-well-bg)] space-y-2.5"
          >
            <div class="flex flex-wrap gap-2 items-center">
              <span class="text-xs text-fg-muted">每</span>
              <input
                v-model.number="customRecurrenceInterval"
                type="number"
                min="1"
                max="99"
                aria-label="重复间隔"
                class="text-xs text-fg px-2 py-1 text-center border border-border rounded-ylf-xs bg-surface w-14 tabular-nums"
              >
              <div class="flex flex-wrap gap-1">
                <button
                  v-for="unitOpt in [
                    { value: 'daily', label: '天' },
                    { value: 'weekly', label: '周' },
                    { value: 'monthly', label: '月' },
                    { value: 'yearly', label: '年' },
                  ] as const"
                  :key="unitOpt.value"
                  type="button"
                  class="text-xs px-2.5 py-1 rounded-ylf-xs cursor-pointer transition"
                  :class="customRecurrenceUnit === unitOpt.value
                    ? 'bg-brand text-fg-onAccent font-medium'
                    : 'bg-surface text-fg-muted hover:text-fg'"
                  @click="customRecurrenceUnit = unitOpt.value"
                >
                  {{ unitOpt.label }}
                </button>
              </div>
            </div>

            <div v-if="customRecurrenceUnit === 'weekly'" class="flex flex-wrap gap-1 items-center">
              <span class="text-xs text-fg-muted mr-1">周几：</span>
              <button
                v-for="dayOpt in CUSTOM_WEEKDAY_CHOICES"
                :key="dayOpt.key"
                type="button"
                class="text-xs rounded-ylf-xs h-7 w-7 cursor-pointer transition"
                :class="customRecurrenceDays.includes(dayOpt.key)
                  ? 'bg-brand text-fg-onAccent font-medium'
                  : 'bg-surface text-fg-muted hover:text-fg'"
                @click="toggleCustomRecurrenceDay(dayOpt.key)"
              >
                {{ dayOpt.label }}
              </button>
            </div>

            <div class="space-y-1.5">
              <div class="flex flex-wrap gap-1 items-center">
                <span class="text-xs text-fg-muted mr-1">结束：</span>
                <button
                  v-for="endOpt in [
                    { value: 'noEnd', label: '永不' },
                    { value: 'endDate', label: '指定日期' },
                    { value: 'numbered', label: '固定次数' },
                  ] as const"
                  :key="endOpt.value"
                  type="button"
                  class="text-xs px-2 py-1 rounded-ylf-xs cursor-pointer transition"
                  :class="customRecurrenceEndMode === endOpt.value
                    ? 'bg-brand text-fg-onAccent font-medium'
                    : 'bg-surface text-fg-muted hover:text-fg'"
                  @click="customRecurrenceEndMode = endOpt.value"
                >
                  {{ endOpt.label }}
                </button>
              </div>

              <div v-if="customRecurrenceEndMode === 'endDate'" class="flex gap-2 items-center">
                <input
                  v-model="customRecurrenceEndDate"
                  type="date"
                  aria-label="重复结束日期"
                  class="text-xs text-fg px-2 py-1 border border-border rounded-ylf-xs bg-surface"
                >
              </div>
              <div v-else-if="customRecurrenceEndMode === 'numbered'" class="flex gap-1.5 items-center">
                <span class="text-xs text-fg-muted">共</span>
                <input
                  v-model.number="customRecurrenceCount"
                  type="number"
                  min="1"
                  max="999"
                  aria-label="重复总次数"
                  class="text-xs text-fg px-2 py-1 text-center border border-border rounded-ylf-xs bg-surface w-18 tabular-nums"
                >
                <span class="text-xs text-fg-muted">次</span>
              </div>
            </div>

            <div class="flex gap-2 justify-end">
              <button
                type="button"
                class="text-xs text-fg-muted px-2.5 py-1 rounded-ylf-xs bg-surface cursor-pointer hover:text-fg"
                @click="showCustomRecurrenceEditor = false"
              >
                取消
              </button>
              <button
                type="button"
                class="text-xs text-fg-onAccent font-medium px-3 py-1 rounded-ylf-xs bg-brand cursor-pointer hover:bg-brand-hover"
                @click="commitCustomRecurrence"
              >
                应用规则
              </button>
            </div>
          </div>
        </div>

        <!-- Row 6: Status -->
        <label class="px-3.5 py-2.5 flex gap-3 cursor-pointer transition-colors items-center justify-between [@media(hover:hover)]:hover:bg-fg/[2.5%] dark:[@media(hover:hover)]:hover:bg-white/[3%]">
          <span class="text-[13px] text-fg flex shrink-0 gap-2.5 items-center">
            <span class="i-lucide-circle-dot text-fg-subtle size-4" />
            <span>状态</span>
          </span>
          <SelectRoot :model-value="task.value.status" @update:model-value="commitStatus">
            <SelectTrigger class="text-[13px] text-fg-muted outline-none flex flex-1 gap-1.5 min-w-0 cursor-pointer items-center justify-end">
              <SelectValue class="truncate" />
              <span class="i-lucide-chevron-down text-fg-subtle shrink-0 size-3.5" />
            </SelectTrigger>
            <SelectPortal>
              <SelectContent class="p-1 border border-border rounded-ylf bg-surface shadow-panel z-ylf-popover">
                <SelectViewport>
                  <SelectItem
                    v-for="status in TODO_STATUSES"
                    :key="status"
                    :value="status"
                    class="text-sm text-fg px-2.5 py-1.5 outline-none rounded-ylf-xs flex cursor-pointer items-center justify-between data-[highlighted]:text-brand data-[highlighted]:bg-brand-soft"
                  >
                    <SelectItemText>{{ STATUS_LABELS[status] }}</SelectItemText>
                    <SelectItemIndicator>
                      <span class="i-lucide-check size-3.5" />
                    </SelectItemIndicator>
                  </SelectItem>
                </SelectViewport>
              </SelectContent>
            </SelectPortal>
          </SelectRoot>
        </label>
      </div>

      <!-- Card 4: Linked Resources -->
      <div
        v-if="safeLinkedResources.length"
        class="border border-border/60 rounded-ylf bg-[var(--todo-inspector-card)] shadow-[0_0.5px_1px_rgba(0,0,0,0.03)] overflow-hidden divide-border/60 divide-y dark:shadow-none"
      >
        <div v-for="link in safeLinkedResources" :key="link.key">
          <a
            :href="link.href"
            target="_blank"
            rel="noopener noreferrer"
            class="text-xs text-brand px-3.5 py-2.5 flex gap-2 transition items-center [@media(hover:hover)]:hover:bg-brand-soft/45"
          >
            <span class="i-lucide-external-link shrink-0 size-3.5" />
            <span class="truncate">{{ link.label }}</span>
          </a>
        </div>
      </div>

      <!-- Card 5: Cloud Image Attachments -->
      <TaskAttachmentsCard :task="task" />
    </div>

    <div class="safe-bottom text-xs text-fg-muted px-4 py-3 border-t border-border/60 flex items-center justify-between">
      <div class="flex flex-col gap-0.5 tabular-nums">
        <span v-if="createdTimeMeta" :title="createdTimeMeta.full">创建于 {{ createdTimeMeta.label }}</span>
        <span :title="updatedTimeMeta.full">更新于 {{ updatedTimeMeta.label }}</span>
      </div>

      <AlertDialogRoot>
        <AlertDialogTrigger as-child>
          <button
            type="button"
            class="text-danger-text px-2.5 rounded-ylf-sm inline-flex gap-1.5 h-8 cursor-pointer transition items-center hover:bg-danger-soft"
          >
            <span class="i-lucide-trash-2 size-4" />
            删除待办
          </button>
        </AlertDialogTrigger>
        <AlertDialogPortal>
          <AlertDialogOverlay class="bg-black/35 inset-0 fixed backdrop-blur-xs z-ylf-overlay" />
          <AlertDialogContent
            class="p-6 border border-border rounded-ylf-lg bg-surface max-w-400px w-[calc(100vw-2rem)] shadow-panel left-1/2 top-1/2 fixed z-ylf-modal focus:outline-none -translate-x-1/2 -translate-y-1/2"
          >
            <AlertDialogTitle class="text-base text-fg font-semibold">
              确认删除这条待办？
            </AlertDialogTitle>
            <AlertDialogDescription class="text-sm text-fg-muted mt-1.5">
              「{{ task.value.title }}」将被标记为已删除并同步到其他设备。
            </AlertDialogDescription>
            <div class="mt-5 flex gap-2 justify-end">
              <AlertDialogCancel as-child>
                <button
                  type="button"
                  class="text-sm text-fg-muted px-3.5 py-2 border border-border rounded-ylf-sm bg-surface cursor-pointer hover:bg-bg-soft"
                >
                  取消
                </button>
              </AlertDialogCancel>
              <AlertDialogAction as-child>
                <button
                  type="button"
                  class="text-sm text-fg-onAccent font-medium px-4 py-2 rounded-ylf-sm bg-danger cursor-pointer hover:bg-danger-hover"
                  @click="handleDeleteTask"
                >
                  删除
                </button>
              </AlertDialogAction>
            </div>
          </AlertDialogContent>
        </AlertDialogPortal>
      </AlertDialogRoot>
    </div>
  </aside>
</template>
