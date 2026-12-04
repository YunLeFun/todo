<script setup lang="ts">
import type { TodoTaskItem } from './store'
import type { TodoChecklistItem, TodoRecurrencePreset, TodoStatus } from '@/features/sync'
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
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useAuth } from '@/features/auth'
import {
  buildRecurrence,
  encodeLocalReminderDateTime,
  extractDueDateInput,
  extractPlainTextNote,
  formatReminderDisplay,
  formatReminderInputValue,
  getNotificationPermission,
  getRecurrenceLabel,
  getRecurrencePreset,
  isReminderActive,
  requestNotificationPermission,
  TODO_STATUSES,
} from '@/features/sync'
import { addDaysToKey, formatCustomDueDateLabel, formatRelativeTimestamp, getNextMondayKey } from './date-utils'
import { parseListTitle } from './list-title'
import { isTaskInMyDay, STATUS_LABELS, useTodoStore } from './store'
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
const dueDateDraft = ref('')
const reminderDraft = ref('')
const savedIndicator = ref(false)
const notificationPermission = ref(getNotificationPermission())
let savedTimer: ReturnType<typeof setTimeout> | null = null
let activeDraftTaskId: string | null = null
let activeOriginalTitle = ''
let activeOriginalNote = ''

function markSaved() {
  savedIndicator.value = true
  if (savedTimer !== null)
    clearTimeout(savedTimer)
  savedTimer = setTimeout(() => {
    savedIndicator.value = false
  }, 1800)
}

function flushDirtyDraftsFor(taskId: string | null, originalTitle: string, originalNote: string) {
  if (!taskId)
    return
  const patch: { title?: string, noteText?: string } = {}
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
  if (patch.title !== undefined || patch.noteText !== undefined)
    void store.updateTask(taskId, patch)
}

onBeforeUnmount(() => {
  flushDirtyDraftsFor(activeDraftTaskId, activeOriginalTitle, activeOriginalNote)
  if (savedTimer !== null)
    clearTimeout(savedTimer)
})

function resizeTitleTextarea() {
  const el = titleTextareaRef.value
  if (!el)
    return
  el.style.height = 'auto'
  el.style.height = `${el.scrollHeight}px`
}

watch(
  () => [task.value?.id, task.value?.version, task.value?.updatedAt] as const,
  async ([nextId], prev) => {
    const prevId = prev?.[0]
    const current = task.value
    if (prevId && nextId !== prevId) {
      flushDirtyDraftsFor(prevId, activeOriginalTitle, activeOriginalNote)
      titleDirty.value = false
      noteDirty.value = false
    }
    if (!current) {
      activeDraftTaskId = null
      return
    }
    activeDraftTaskId = current.id
    activeOriginalTitle = current.value.title
    activeOriginalNote = extractPlainTextNote(current.value.body)
    if (!titleDirty.value)
      titleDraft.value = current.value.title
    if (!noteDirty.value)
      noteDraft.value = activeOriginalNote
    dueDateDraft.value = extractDueDateInput(current.value)
    reminderDraft.value = isReminderActive(current.value)
      ? formatReminderInputValue(current.value.reminderDateTime)
      : ''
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
const reminderEnabled = computed(() => task.value
  ? isReminderActive(task.value.value)
  : false)
const reminderDisplayMeta = computed(() => {
  if (!task.value || !isReminderActive(task.value.value))
    return null
  return formatReminderDisplay(task.value.value.reminderDateTime, store.todayKey, store.nowMs)
})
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
  if (recurrencePreset.value === 'custom') {
    base.push({ value: '__custom__', label: `${customRecurrenceLabel.value}（保留规则）` })
  }
  return base
})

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
  reminderDraft.value = inputValue
  if (await store.updateTask(task.value.id, { isReminderOn: true, reminderDateTime: encoded }))
    markSaved()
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
  const encoded = encodeLocalReminderDateTime(target)
  if (!encoded)
    return
  reminderDraft.value = formatReminderInputValue(encoded)
  if (await store.updateTask(task.value.id, { isReminderOn: true, reminderDateTime: encoded }))
    markSaved()
}

async function commitRecurrence(next: string) {
  if (!task.value || next === '__custom__')
    return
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

function getChecklistSelector(items: TodoChecklistItem[], index: number) {
  const item = items[index]
  if (item.id)
    return { id: item.id, displayName: item.displayName }
  let occurrence = 0
  for (let i = 0; i < index; i++) {
    if (!items[i].id && items[i].displayName === item.displayName)
      occurrence++
  }
  return { displayName: item.displayName, occurrence }
}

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
    class="border-border bg-surface flex flex-col h-full w-full lg:border-l lg:shrink-0 lg:w-372px"
  >
    <div class="px-4 py-3 border-b border-border/60 flex items-center justify-between">
      <div class="flex gap-2 items-center">
        <button
          type="button"
          class="text-xs text-fg-muted font-medium px-2 rounded-ylf-sm inline-flex gap-1 h-8 cursor-pointer transition items-center hover:text-fg hover:bg-fg/5 lg:hidden"
          @click="store.selectedTaskId = null"
        >
          <span class="i-lucide-arrow-left size-4" />
          返回列表
        </button>
        <span class="text-xs text-fg-muted font-medium hidden lg:inline">任务详情</span>
        <span
          v-if="savedIndicator"
          class="text-[11px] text-accent-green-text px-2 py-0.5 rounded-ylf-pill bg-accent-green-soft inline-flex gap-1 items-center"
        >
          <span class="i-lucide-check size-2.5" />
          已保存
        </span>
      </div>

      <div class="flex gap-2 items-center">
        <kbd class="text-[10px] text-fg-subtle font-mono px-1.5 py-0.5 rounded-ylf-2xs bg-bg-soft hidden lg:inline">Esc</kbd>
        <button
          type="button"
          aria-label="关闭详情面板"
          class="text-fg-muted rounded-ylf-sm h-8 w-8 hidden cursor-pointer transition place-items-center hover:text-fg hover:bg-fg/5 lg:grid"
          @click="store.selectedTaskId = null"
        >
          <span class="i-lucide-x size-4.5" />
        </button>
      </div>
    </div>

    <div class="p-4 flex-1 overflow-y-auto space-y-5">
      <div class="space-y-2.5">
        <textarea
          ref="titleTextareaRef"
          v-model="titleDraft"
          rows="1"
          maxlength="512"
          aria-label="待办标题"
          class="text-base text-fg leading-snug font-heading font-semibold px-1.5 py-1 outline-none rounded-ylf-sm bg-transparent w-full resize-none transition overflow-hidden focus:bg-bg-soft focus:ring-2 focus:ring-brand/20"
          @input="handleTitleInput"
          @blur="commitTitle"
          @keydown="handleTitleKeydown"
        />

        <div class="flex flex-wrap gap-2">
          <button
            type="button"
            class="text-xs font-medium px-2.5 py-1.5 border rounded-ylf-sm inline-flex gap-1.5 cursor-pointer transition items-center"
            :class="isCompleted
              ? 'border-brand/25 bg-brand-soft text-brand'
              : 'border-transparent bg-bg-soft/80 text-fg-muted hover:bg-fg/6 hover:text-fg'"
            @click="handleToggleCompleteClick"
          >
            <span class="i-lucide-check-circle-2 size-4" />
            {{ isCompleted ? '已完成' : '标记完成' }}
          </button>

          <button
            type="button"
            class="text-xs font-medium px-2.5 py-1.5 border rounded-ylf-sm inline-flex gap-1.5 cursor-pointer transition items-center"
            :class="isImportant
              ? 'border-warning/30 bg-warning-soft text-warning-text'
              : 'border-transparent bg-bg-soft/80 text-fg-muted hover:bg-fg/6 hover:text-fg'"
            @click="store.toggleTaskImportant(task.id)"
          >
            <span class="i-lucide-star size-4" />
            {{ isImportant ? '已标为重要' : '标为重要' }}
          </button>

          <button
            type="button"
            :aria-pressed="isInMyDay"
            class="text-xs font-medium px-2.5 py-1.5 border rounded-ylf-sm inline-flex gap-1.5 cursor-pointer transition items-center"
            :class="isInMyDay
              ? 'border-brand/25 bg-accent-blue-soft text-accent-blue-text'
              : 'border-transparent bg-bg-soft/80 text-fg-muted hover:bg-fg/6 hover:text-fg'"
            @click="toggleMyDay"
          >
            <span class="i-lucide-sun size-4" />
            {{ isInMyDay ? '已加入我的一天' : '添加到我的一天' }}
          </button>
        </div>
      </div>

      <div class="pt-4 border-t border-border/60 gap-3.5 grid">
        <label class="gap-1.5 grid">
          <span class="text-[11px] text-fg-muted font-medium">状态</span>
          <SelectRoot :model-value="task.value.status" @update:model-value="commitStatus">
            <SelectTrigger class="text-sm text-fg px-3 py-2 outline-none border border-transparent rounded-ylf-sm bg-bg-soft/75 flex w-full cursor-pointer transition items-center justify-between data-[state=open]:border-brand focus:border-brand data-[state=open]:bg-surface focus:bg-surface hover:bg-bg-soft">
              <SelectValue />
              <span class="i-lucide-chevron-down text-fg-subtle size-4" />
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

        <label class="gap-1.5 grid">
          <span class="text-[11px] text-fg-muted font-medium">所属清单</span>
          <SelectRoot :model-value="selectedListValue" @update:model-value="commitList">
            <SelectTrigger class="text-sm text-fg px-3 py-2 outline-none border border-transparent rounded-ylf-sm bg-bg-soft/75 flex gap-2 w-full cursor-pointer transition items-center justify-between data-[state=open]:border-brand focus:border-brand data-[state=open]:bg-surface focus:bg-surface hover:bg-bg-soft">
              <span class="flex flex-1 gap-2 min-w-0 items-center">
                <span class="shrink-0 grid size-4.5 place-items-center">
                  <span
                    v-if="selectedListDisplay.emoji"
                    class="text-sm leading-none"
                    aria-hidden="true"
                  >{{ selectedListDisplay.emoji }}</span>
                  <span
                    v-else
                    class="text-fg-muted size-3.5"
                    :class="selectedListDisplay.isInbox ? 'i-lucide-inbox' : 'i-lucide-list'"
                  />
                </span>
                <SelectValue class="truncate" />
              </span>
              <span class="i-lucide-chevron-down text-fg-subtle shrink-0 size-4" />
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

        <div class="gap-1.5 grid">
          <span class="text-[11px] text-fg-muted font-medium">截止日期</span>
          <div class="flex flex-wrap gap-1.5 items-center">
            <button
              type="button"
              :aria-pressed="dueDateDraft === todayStr"
              class="text-xs px-2.5 rounded-ylf-xs h-7 cursor-pointer transition"
              :class="dueDateDraft === todayStr ? 'bg-brand-soft text-brand font-medium' : 'bg-bg-soft/80 text-fg-muted hover:bg-fg/6 hover:text-fg'"
              @click="commitDueDate(dueDateDraft === todayStr ? '' : todayStr)"
            >
              今天
            </button>
            <button
              type="button"
              :aria-pressed="dueDateDraft === tomorrowStr"
              class="text-xs px-2.5 rounded-ylf-xs h-7 cursor-pointer transition"
              :class="dueDateDraft === tomorrowStr ? 'bg-accent-cyan-soft text-accent-cyan-text font-medium' : 'bg-bg-soft/80 text-fg-muted hover:bg-fg/6 hover:text-fg'"
              @click="commitDueDate(dueDateDraft === tomorrowStr ? '' : tomorrowStr)"
            >
              明天
            </button>
            <button
              type="button"
              :aria-pressed="dueDateDraft === nextMondayStr"
              class="text-xs px-2.5 rounded-ylf-xs h-7 cursor-pointer transition"
              :class="dueDateDraft === nextMondayStr ? 'bg-brand-soft text-brand font-medium' : 'bg-bg-soft/80 text-fg-muted hover:bg-fg/6 hover:text-fg'"
              @click="commitDueDate(dueDateDraft === nextMondayStr ? '' : nextMondayStr)"
            >
              下周一
            </button>
          </div>
          <div
            class="border border-transparent rounded-ylf-sm bg-bg-soft/75 flex h-9 transition items-center focus-within:border-brand focus-within:bg-surface hover:bg-bg-soft"
          >
            <div class="flex-1 h-full min-w-0 relative">
              <button
                type="button"
                title="选择具体截止日期"
                class="text-sm px-3 text-left rounded-ylf-sm flex gap-2 h-full w-full cursor-pointer items-center"
                @click="openDatePicker()"
              >
                <span
                  class="i-lucide-calendar shrink-0 size-4"
                  :class="dueDateDraft ? 'text-brand' : 'text-fg-subtle'"
                />
                <span
                  class="truncate"
                  :class="dueDateDraft ? 'text-fg font-medium tabular-nums' : 'text-fg-muted'"
                >
                  {{ dueDateLabel ?? '选择具体日期' }}
                </span>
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
              class="text-fg-muted mr-1 rounded-ylf-xs shrink-0 grid h-7 w-7 cursor-pointer transition place-items-center hover:text-danger-text hover:bg-danger-soft"
              @click="commitDueDate('')"
            >
              <span class="i-lucide-x size-3.5" />
            </button>
          </div>
        </div>

        <div class="gap-1.5 grid">
          <span class="text-[11px] text-fg-muted font-medium">提醒我</span>
          <div class="flex flex-wrap gap-1.5 items-center">
            <button
              type="button"
              class="text-xs text-fg-muted px-2.5 rounded-ylf-xs bg-bg-soft/80 h-7 cursor-pointer transition hover:text-fg hover:bg-fg/6"
              @click="applyReminderPreset('1h')"
            >
              1 小时后
            </button>
            <button
              type="button"
              class="text-xs text-fg-muted px-2.5 rounded-ylf-xs bg-bg-soft/80 h-7 cursor-pointer transition hover:text-fg hover:bg-fg/6"
              @click="applyReminderPreset('tonight')"
            >
              {{ tonightPresetLabel }}
            </button>
            <button
              type="button"
              class="text-xs text-fg-muted px-2.5 rounded-ylf-xs bg-bg-soft/80 h-7 cursor-pointer transition hover:text-fg hover:bg-fg/6"
              @click="applyReminderPreset('tomorrowMorning')"
            >
              明早 09:00
            </button>
          </div>
          <div
            class="border border-transparent rounded-ylf-sm bg-bg-soft/75 flex h-9 transition items-center focus-within:border-brand focus-within:bg-surface hover:bg-bg-soft"
          >
            <div class="flex-1 h-full min-w-0 relative">
              <button
                type="button"
                title="设置提醒时间"
                class="text-sm px-3 text-left rounded-ylf-sm flex gap-2 h-full w-full cursor-pointer items-center"
                @click="openReminderPicker()"
              >
                <span
                  class="i-lucide-bell shrink-0 size-4"
                  :class="reminderEnabled ? 'text-brand' : 'text-fg-subtle'"
                />
                <span
                  class="truncate"
                  :class="reminderEnabled ? 'text-fg font-medium tabular-nums' : 'text-fg-muted'"
                >
                  {{ reminderDisplayMeta?.label ?? '设置提醒时间' }}
                </span>
              </button>
              <input
                ref="reminderInputRef"
                :value="reminderDraft"
                type="datetime-local"
                tabindex="-1"
                aria-label="选择提醒时间"
                class="opacity-0 cursor-pointer inset-0 absolute"
                @click="openReminderPicker($event)"
                @input="commitReminderValue(($event.target as HTMLInputElement).value)"
              >
            </div>
            <button
              v-if="reminderEnabled"
              type="button"
              aria-label="清除提醒"
              title="清除提醒"
              class="text-fg-muted mr-1 rounded-ylf-xs shrink-0 grid h-7 w-7 cursor-pointer transition place-items-center hover:text-danger-text hover:bg-danger-soft"
              @click="commitReminderValue('')"
            >
              <span class="i-lucide-x size-3.5" />
            </button>
          </div>
          <div class="text-[11px] text-fg-subtle flex flex-wrap gap-2 items-center justify-between">
            <span>网页端提醒仅在标签页开启时触发</span>
            <button
              v-if="notificationPermission === 'default'"
              type="button"
              class="text-brand font-medium cursor-pointer hover:underline"
              @click="handleEnableBrowserNotifications"
            >
              开启浏览器通知
            </button>
          </div>
        </div>

        <label class="gap-1.5 grid">
          <span class="text-[11px] text-fg-muted font-medium">重复</span>
          <SelectRoot :model-value="selectedRecurrenceValue" @update:model-value="commitRecurrence">
            <SelectTrigger
              aria-label="重复规则"
              class="text-sm text-fg px-3 py-2 outline-none border border-transparent rounded-ylf-sm bg-bg-soft/75 flex gap-2 w-full cursor-pointer transition items-center justify-between data-[state=open]:border-brand focus:border-brand data-[state=open]:bg-surface focus:bg-surface hover:bg-bg-soft"
            >
              <span class="flex flex-1 gap-2 min-w-0 items-center">
                <span
                  class="i-lucide-repeat shrink-0 size-4"
                  :class="selectedRecurrenceValue !== 'none' ? 'text-brand' : 'text-fg-subtle'"
                />
                <SelectValue class="truncate" />
              </span>
              <span class="i-lucide-chevron-down text-fg-subtle shrink-0 size-4" />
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
        </label>
      </div>

      <div class="pt-4 border-t border-border/60">
        <div class="mb-2 flex items-center justify-between">
          <span class="text-[11px] text-fg-muted font-medium">子步骤</span>
          <span v-if="checklistProgress" class="text-[11px] text-fg-subtle tabular-nums">
            {{ checklistProgress.done }}/{{ checklistProgress.total }} 已完成
          </span>
        </div>

        <div v-if="checklistProgress" class="mb-2.5 rounded-ylf-pill bg-bg-soft h-1.5 w-full overflow-hidden">
          <div
            class="rounded-ylf-pill bg-brand h-full transition-all duration-300"
            :style="{ width: `${checklistProgress.percent}%` }"
          />
        </div>

        <ul v-if="task.value.checklistItems?.length" class="mb-2.5 space-y-1">
          <li
            v-for="(item, index) in task.value.checklistItems"
            :key="item.id ?? index"
            class="group px-1.5 py-1 rounded-ylf-xs flex gap-2 items-center hover:bg-bg-soft/75"
          >
            <button
              type="button"
              role="checkbox"
              :aria-checked="item.isChecked"
              :aria-label="`切换子步骤 ${item.displayName}`"
              class="group/check rounded-ylf-xs shrink-0 grid h-7 w-7 cursor-pointer transition-transform place-items-center -m-[5px] active:scale-90"
              @click="store.toggleChecklistItem(task.id, getChecklistSelector(task.value.checklistItems, index))"
            >
              <span
                class="border-[1.5px] rounded-ylf-2xs grid size-4.5 transition-colors place-items-center"
                :class="item.isChecked
                  ? 'border-brand bg-brand text-fg-onAccent'
                  : 'border-border-strong bg-surface group-hover/check:border-brand'"
              >
                <span v-if="item.isChecked" class="i-lucide-check size-2.5" />
              </span>
            </button>
            <span
              class="text-sm flex-1 break-words transition-colors"
              :class="item.isChecked ? 'text-fg-subtle line-through decoration-fg-subtle/50' : 'text-fg'"
            >
              {{ item.displayName }}
            </span>
            <button
              type="button"
              aria-label="删除子步骤"
              class="touch-visible text-fg-subtle rounded-ylf-2xs opacity-0 grid h-7 w-7 cursor-pointer transition place-items-center hover:text-danger-text hover:bg-danger-soft focus-visible:opacity-100 group-hover:opacity-100"
              @click="store.removeChecklistItem(task.id, getChecklistSelector(task.value.checklistItems, index))"
            >
              <span class="i-lucide-x size-3.5" />
            </button>
          </li>
        </ul>

        <form class="flex gap-2 items-center" @submit.prevent="handleAddStep">
          <input
            v-model="newStepTitle"
            type="text"
            placeholder="添加下一步…"
            class="text-sm text-fg px-3 py-1.5 outline-none border border-transparent rounded-ylf-sm bg-bg-soft/75 flex-1 transition placeholder:text-fg-subtle focus:border-brand focus:bg-surface hover:bg-bg-soft"
          >
          <button
            type="submit"
            :disabled="!newStepTitle.trim()"
            class="text-xs text-fg-onAccent font-medium px-3 py-1.5 rounded-ylf-sm bg-brand cursor-pointer transition disabled:text-fg-subtle disabled:bg-bg-soft hover:bg-brand-hover disabled:opacity-100 disabled:cursor-not-allowed disabled:hover:bg-bg-soft"
          >
            添加
          </button>
        </form>
      </div>

      <div class="pt-4 border-t border-border/60">
        <label class="gap-1.5 grid">
          <span class="text-[11px] text-fg-muted font-medium">备注</span>
          <textarea
            v-model="noteDraft"
            rows="5"
            placeholder="补充任务背景、链接或备忘…"
            class="text-sm text-fg leading-relaxed p-3 outline-none border border-transparent rounded-ylf-sm bg-bg-soft/75 w-full resize-y transition placeholder:text-fg-subtle focus:border-brand focus:bg-surface hover:bg-bg-soft"
            @input="noteDirty = true"
            @blur="commitNote"
          />
        </label>
      </div>

      <div v-if="safeLinkedResources.length" class="pt-4 border-t border-border/60">
        <span class="text-[11px] text-fg-muted font-medium mb-2 block">关联链接</span>
        <ul class="space-y-1.5">
          <li v-for="link in safeLinkedResources" :key="link.key">
            <a
              :href="link.href"
              target="_blank"
              rel="noopener noreferrer"
              class="text-xs text-brand px-3 py-2 border border-transparent rounded-ylf-sm bg-bg-soft/75 flex gap-2 transition items-center hover:border-brand/30 hover:bg-brand-soft/45"
            >
              <span class="i-lucide-external-link shrink-0 size-3.5" />
              <span class="truncate">{{ link.label }}</span>
            </a>
          </li>
        </ul>
      </div>
    </div>

    <div class="safe-bottom text-xs text-fg-muted px-4 py-3 border-t border-border/60 flex items-center justify-between">
      <span :title="updatedTimeMeta.full" class="tabular-nums">更新于 {{ updatedTimeMeta.label }}</span>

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
