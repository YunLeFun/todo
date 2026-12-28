<script setup lang="ts">
import type { TodoTaskItem } from './store'
import { computed } from 'vue'
import {
  extractDueDateInput,
  formatReminderDisplay,
  getRecurrenceLabel,
  isReminderActive,
  readTaskValueTags,
} from '@/features/sync'
import { formatDueDateMeta } from './date-utils'
import { parseListTitle } from './list-title'
import { isTaskInMyDay, STATUS_LABELS } from './store'
import TaskRowShell from './TaskRowShell.vue'

interface Props {
  task: TodoTaskItem
  selected: boolean
  todayKey: string
  nowMs?: number
  listName?: string
  showListBadge?: boolean
  showMyDayBadge?: boolean
  showDueBadge?: boolean
  keyboardFocused?: boolean
  lingeringCompleted?: boolean
  deferredError?: string | null
  draggable?: boolean
  showReorderHandle?: boolean
  dragging?: boolean
  dropIndicator?: 'before' | 'after' | null
  selectionMode?: boolean
  multiSelected?: boolean
}

const props = withDefaults(defineProps<Props>(), {
  nowMs: undefined,
  listName: undefined,
  showListBadge: false,
  showMyDayBadge: true,
  showDueBadge: true,
  keyboardFocused: false,
  lingeringCompleted: false,
  deferredError: null,
  draggable: false,
  showReorderHandle: false,
  dragging: false,
  dropIndicator: null,
  selectionMode: false,
  multiSelected: false,
})

const emit = defineEmits<{
  select: [taskId: string]
  toggleSelect: [taskId: string, event: MouseEvent]
  toggleComplete: [taskId: string]
  toggleImportant: [taskId: string]
  selectTag: [tag: string]
  requestDelete: [taskId: string]
  contextMenu: [taskId: string, event: MouseEvent]
  openMoreMenu: [taskId: string, event: MouseEvent]
  dragStart: [taskId: string, event: DragEvent]
  dragOver: [taskId: string, event: DragEvent]
  dropTask: [taskId: string, event: DragEvent]
  dragEnd: []
}>()

const isCompleted = computed(() => props.task.value.status === 'completed')
const isVisuallyCompleted = computed(() => isCompleted.value || props.lingeringCompleted)
const isImportant = computed(() => props.task.value.importance === 'high')
const inMyDay = computed(() => props.showMyDayBadge && isTaskInMyDay(props.task.value, props.todayKey))

const dueDate = computed(() => extractDueDateInput(props.task.value))
const dueMeta = computed(() => {
  if (!dueDate.value)
    return null
  return formatDueDateMeta(dueDate.value, props.todayKey)
})

const dueTextClass = computed(() => {
  if (!dueMeta.value)
    return ''
  if (isVisuallyCompleted.value)
    return 'text-fg-subtle'
  switch (dueMeta.value.tone) {
    case 'overdue':
      return 'text-danger-text font-medium'
    case 'today':
      return 'text-fg font-medium'
    default:
      return 'text-fg-muted'
  }
})

const visibleDueMeta = computed(() => (props.showDueBadge ? dueMeta.value : null))

const reminderDisplay = computed(() => {
  if (!isReminderActive(props.task.value))
    return null
  return formatReminderDisplay(props.task.value.reminderDateTime, props.todayKey, props.nowMs, {
    omitDateMatchingDueKey: visibleDueMeta.value ? dueDate.value : null,
  })
})

const recurrenceLabel = computed(() => getRecurrenceLabel(props.task.value.recurrence))

const secondaryStatusLabel = computed(() => {
  const status = props.task.value.status
  if (status === 'inProgress' || status === 'waitingOnOthers' || status === 'deferred')
    return STATUS_LABELS[status]
  return null
})

const checklistProgress = computed(() => {
  const items = props.task.value.checklistItems
  if (!Array.isArray(items) || !items.length)
    return null
  const validItems = items.filter(item => typeof item?.displayName === 'string' && item.displayName.trim().length > 0)
  if (!validItems.length)
    return null
  const done = validItems.filter(item => Boolean(item.isChecked)).length
  return {
    done,
    total: validItems.length,
  }
})

const hasNote = computed(() => {
  const body = props.task.value.body
  if (!body)
    return false
  const text = typeof body === 'string'
    ? body
    : body.content
  return Boolean(text?.trim())
})

const attachmentCount = computed(() => {
  const list = props.task.value.attachments
  return Array.isArray(list)
    ? list.length
    : 0
})

const tags = computed(() => readTaskValueTags(props.task.value))

const parsedListBadge = computed(() => {
  if (!props.showListBadge || !props.listName)
    return null
  return parseListTitle(props.listName)
})

const hasAnyMeta = computed(() => {
  return Boolean(
    inMyDay.value
    || visibleDueMeta.value
    || reminderDisplay.value
    || recurrenceLabel.value
    || secondaryStatusLabel.value
    || checklistProgress.value
    || hasNote.value
    || attachmentCount.value > 0
    || props.deferredError
    || parsedListBadge.value,
  )
})
</script>

<template>
  <TaskRowShell
    :task-id="task.id"
    data-attr="personal"
    :title="task.value.title"
    :completed="isCompleted"
    :important="isImportant"
    :selected="selected"
    :keyboard-focused="keyboardFocused"
    :lingering-completed="lingeringCompleted"
    :can-delete="true"
    :draggable="draggable"
    :show-reorder-handle="showReorderHandle"
    :has-more-menu="true"
    :dragging="dragging"
    :drop-indicator="dropIndicator"
    :selection-mode="selectionMode"
    :multi-selected="multiSelected"
    :tags="tags"
    :show-meta="hasAnyMeta"
    @select="emit('select', $event)"
    @toggle-select="(id, event) => emit('toggleSelect', id, event)"
    @toggle-complete="emit('toggleComplete', $event)"
    @toggle-important="emit('toggleImportant', $event)"
    @select-tag="emit('selectTag', $event)"
    @request-delete="emit('requestDelete', $event)"
    @context-menu="(id, event) => emit('contextMenu', id, event)"
    @open-more-menu="(id, event) => emit('openMoreMenu', id, event)"
    @drag-start="(id, event) => emit('dragStart', id, event)"
    @drag-over="(id, event) => emit('dragOver', id, event)"
    @drop-task="(id, event) => emit('dropTask', id, event)"
    @drag-end="emit('dragEnd')"
  >
    <template #meta>
      <span
        v-if="inMyDay"
        title="我的一天"
        aria-label="我的一天"
        class="todo-meta-icon-only text-fg-muted inline-flex shrink-0 items-center"
      >
        <span class="i-lucide-sun size-3.5" />
      </span>

      <span
        v-if="visibleDueMeta"
        :title="dueDate"
        class="inline-flex shrink-0 gap-1 items-center tabular-nums"
        :class="dueTextClass"
      >
        <span class="i-lucide-calendar size-3" />
        <span>{{ visibleDueMeta.label }}</span>
      </span>

      <span
        v-if="reminderDisplay"
        class="inline-flex shrink-0 gap-1 items-center tabular-nums"
        :class="reminderDisplay.isPast && !isVisuallyCompleted
          ? 'text-warning-text font-medium'
          : 'text-fg-muted'"
      >
        <span class="i-lucide-bell size-3" />
        <span>{{ reminderDisplay.label }}</span>
      </span>

      <span
        v-if="recurrenceLabel"
        class="text-fg-muted inline-flex shrink-0 gap-1 items-center"
      >
        <span class="i-lucide-repeat size-3" />
        <span>{{ recurrenceLabel }}</span>
      </span>

      <span
        v-if="secondaryStatusLabel"
        class="text-fg-muted inline-flex shrink-0 gap-1 items-center"
      >
        <span class="i-lucide-clock size-3" />
        <span>{{ secondaryStatusLabel }}</span>
      </span>

      <span
        v-if="checklistProgress || hasNote || attachmentCount > 0"
        class="text-fg-muted inline-flex shrink-0 gap-1.5 items-center tabular-nums"
      >
        <span v-if="checklistProgress" class="inline-flex gap-1 items-center">
          <span class="i-lucide-list-checks size-3" />
          <span>{{ checklistProgress.done }}/{{ checklistProgress.total }}</span>
        </span>
        <span
          v-if="hasNote"
          title="包含备注"
          aria-label="包含备注"
          class="i-lucide-file-text text-fg-subtle size-3"
        />
        <span
          v-if="attachmentCount > 0"
          :title="`包含 ${attachmentCount} 个图片附件`"
          class="inline-flex gap-0.5 items-center"
        >
          <span class="i-lucide-paperclip text-fg-subtle size-3" />
          <span>{{ attachmentCount }}</span>
        </span>
      </span>

      <span
        v-if="deferredError"
        :title="deferredError"
        class="text-[10px] text-warning-text font-medium px-1.5 py-0.25 rounded-ylf-xs bg-warning-soft inline-flex shrink-0 gap-1 items-center"
      >
        <span class="i-lucide-cloud-off size-2.5" />
        <span>仅本地暂存</span>
      </span>

      <span
        v-if="parsedListBadge"
        class="text-fg-muted inline-flex gap-1 min-w-0 items-center"
      >
        <span v-if="parsedListBadge.emoji" class="leading-none shrink-0" aria-hidden="true">{{ parsedListBadge.emoji }}</span>
        <span class="max-w-120px truncate">{{ parsedListBadge.label }}</span>
      </span>
    </template>
  </TaskRowShell>
</template>
