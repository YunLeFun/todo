<script setup lang="ts">
import type { TodoTaskItem } from './store'
import { computed } from 'vue'
import {
  extractDueDateInput,
  formatReminderDisplay,
  getCategoryColorStyle,
  getRecurrenceLabel,
  isReminderActive,
  readTaskCategories,
} from '@/features/sync'
import { formatDueDateMeta } from './date-utils'
import { parseListTitle } from './list-title'
import { isTaskInMyDay, STATUS_LABELS } from './store'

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
  dragging?: boolean
  dropIndicator?: 'before' | 'after' | null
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
  dragging: false,
  dropIndicator: null,
})

const emit = defineEmits<{
  select: [taskId: string]
  toggleComplete: [taskId: string]
  toggleImportant: [taskId: string]
  selectCategory: [category: string]
  dragStart: [taskId: string, event: DragEvent]
  dragOver: [taskId: string, event: DragEvent]
  dropTask: [taskId: string, event: DragEvent]
  dragEnd: []
}>()

const isCompleted = computed(() => props.task.value.status === 'completed')
const isVisuallyCompleted = computed(() => isCompleted.value || props.lingeringCompleted)
const isImportant = computed(() => props.task.value.importance === 'high')
const inMyDay = computed(() => props.showMyDayBadge && isTaskInMyDay(props.task.value, props.todayKey))

const reminderDisplay = computed(() => {
  if (!isReminderActive(props.task.value))
    return null
  return formatReminderDisplay(props.task.value.reminderDateTime, props.todayKey, props.nowMs)
})

const recurrenceLabel = computed(() => getRecurrenceLabel(props.task.value.recurrence))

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

const categories = computed(() => readTaskCategories(props.task.value.categories))
const visibleCategories = computed(() => categories.value.slice(0, 3))
const overflowCategoryCount = computed(() => Math.max(0, categories.value.length - 3))

const parsedListBadge = computed(() => {
  if (!props.showListBadge || !props.listName)
    return null
  return parseListTitle(props.listName)
})
</script>

<template>
  <div
    role="button"
    tabindex="0"
    :draggable="draggable || undefined"
    :data-task-id="task.id"
    :aria-current="selected ? 'true' : undefined"
    class="todo-task-row todo-row-virtual group px-3 py-2.5 rounded-ylf-sm flex gap-3 min-h-44px cursor-pointer transition-[background-color,opacity] items-start relative"
    :class="[
      selected
        ? 'bg-fg/6 dark:bg-white/9'
        : keyboardFocused
          ? 'bg-fg/4 dark:bg-white/5'
          : '[@media(hover:hover)]:hover:bg-fg/[3.5%] dark:[@media(hover:hover)]:hover:bg-white/4',
      lingeringCompleted ? 'opacity-65' : '',
      dragging ? 'opacity-45' : '',
    ]"
    @click="emit('select', task.id)"
    @keydown.enter.self="emit('select', task.id)"
    @dragstart="draggable && emit('dragStart', task.id, $event)"
    @dragover="draggable && emit('dragOver', task.id, $event)"
    @drop="draggable && emit('dropTask', task.id, $event)"
    @dragend="draggable && emit('dragEnd')"
  >
    <span
      v-if="dropIndicator === 'before'"
      aria-hidden="true"
      class="rounded-full bg-brand h-0.5 pointer-events-none left-2 right-2 top-0 absolute z-1"
    />
    <span
      v-else-if="dropIndicator === 'after'"
      aria-hidden="true"
      class="rounded-full bg-brand h-0.5 pointer-events-none bottom-0 left-2 right-2 absolute z-1"
    />
    <span
      v-if="draggable"
      aria-hidden="true"
      class="i-lucide-grip-vertical text-fg-subtle opacity-0 size-3.5 pointer-events-none transition-opacity left-0.5 top-3.5 absolute [@media(hover:hover)]:group-hover:opacity-70"
    />
    <button
      type="button"
      role="checkbox"
      :aria-checked="isVisuallyCompleted"
      aria-label="切换待办完成状态"
      class="todo-check-btn rounded-ylf-pill shrink-0 grid h-8 w-8 cursor-pointer transition-transform place-items-center -m-1.5 active:scale-90"
      @click.stop="emit('toggleComplete', task.id)"
    >
      <span
        class="border-[1.5px] rounded-ylf-pill grid h-5 w-5 transition-colors place-items-center"
        :class="isVisuallyCompleted
          ? 'border-brand bg-brand text-fg-onAccent todo-check-pop'
          : 'todo-check-circle border-border-strong bg-transparent'"
      >
        <svg
          v-if="isVisuallyCompleted"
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

    <div class="flex-1 min-w-0">
      <p
        class="text-[14.5px] leading-[1.45] font-normal break-words transition-colors"
        :class="isVisuallyCompleted ? 'text-fg-subtle line-through decoration-fg-subtle/50' : 'text-fg'"
      >
        {{ task.value.title }}
      </p>

      <div
        v-if="inMyDay || visibleDueMeta || reminderDisplay || recurrenceLabel || secondaryStatusLabel || checklistProgress || hasNote || attachmentCount > 0 || parsedListBadge"
        class="todo-meta-strip text-xs text-fg-muted mt-1 flex flex-wrap gap-x-2 gap-y-0.5 items-center"
      >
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
      </div>

      <div
        v-if="visibleCategories.length > 0"
        class="mt-1.5 flex flex-wrap gap-1.5 items-center"
      >
        <button
          v-for="tag in visibleCategories"
          :key="tag"
          type="button"
          class="text-[11px] px-2 py-0.5 border rounded-ylf-pill inline-flex shrink-0 gap-1.5 max-w-120px cursor-pointer transition items-center hover:opacity-85"
          :class="getCategoryColorStyle(tag).pill"
          @click.stop="emit('selectCategory', tag)"
        >
          <span class="rounded-full shrink-0 h-1.5 w-1.5" :class="getCategoryColorStyle(tag).dot" aria-hidden="true" />
          <span class="truncate">{{ tag }}</span>
        </button>
        <span
          v-if="overflowCategoryCount > 0"
          class="text-[11px] text-fg-subtle shrink-0 tabular-nums"
        >
          +{{ overflowCategoryCount }}
        </span>
      </div>
    </div>

    <button
      type="button"
      :aria-label="isImportant ? '取消重要标记' : '标为重要'"
      :aria-pressed="isImportant"
      class="touch-visible rounded-ylf-xs shrink-0 grid h-8 w-8 cursor-pointer transition place-items-center"
      :class="isImportant
        ? 'text-palette-sun opacity-100 todo-star-pop [@media(hover:hover)]:hover:bg-warning-soft/50'
        : 'text-fg-subtle opacity-0 [@media(hover:hover)]:group-hover:opacity-100 [@media(hover:hover)]:hover:bg-fg/6 [@media(hover:hover)]:hover:text-fg focus-visible:opacity-100'"
      @click.stop="emit('toggleImportant', task.id)"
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
</template>
