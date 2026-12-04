<script setup lang="ts">
import type { TodoTaskItem } from './store'
import { computed } from 'vue'
import { extractDueDateInput, formatReminderDisplay, getRecurrenceLabel, isReminderActive } from '@/features/sync'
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
  keyboardFocused?: boolean
}

const props = withDefaults(defineProps<Props>(), {
  nowMs: undefined,
  listName: undefined,
  showListBadge: false,
  showMyDayBadge: true,
  keyboardFocused: false,
})

const emit = defineEmits<{
  select: [taskId: string]
  toggleComplete: [taskId: string]
  toggleImportant: [taskId: string]
}>()

const isCompleted = computed(() => props.task.value.status === 'completed')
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

const duePillClass = computed(() => {
  if (!dueMeta.value)
    return ''
  if (isCompleted.value)
    return 'bg-bg-soft text-fg-subtle'
  switch (dueMeta.value.tone) {
    case 'overdue':
      return 'bg-danger-soft text-danger-text font-medium'
    case 'today':
      return 'bg-brand-soft text-brand font-medium'
    case 'tomorrow':
      return 'bg-accent-cyan-soft text-accent-cyan-text font-medium'
    default:
      return 'bg-bg-soft text-fg-muted'
  }
})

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
    percent: Math.round((done / validItems.length) * 100),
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
    :data-task-id="task.id"
    :aria-current="selected ? 'true' : undefined"
    class="todo-row-virtual group px-3.5 py-3 flex gap-3 min-h-48px cursor-pointer transition-colors items-start relative"
    :class="selected
      ? 'bg-brand-soft'
      : keyboardFocused
        ? 'bg-bg-soft/90 dark:bg-surface-raised/80'
        : 'hover:bg-bg-soft/65 dark:hover:bg-surface-raised/60'"
    @click="emit('select', task.id)"
    @keydown.enter.self="emit('select', task.id)"
  >
    <span
      v-if="selected"
      aria-hidden="true"
      class="bg-brand w-2px inset-y-0 left-0 absolute"
    />

    <button
      type="button"
      role="checkbox"
      :aria-checked="isCompleted"
      aria-label="切换待办完成状态"
      class="todo-check-btn rounded-ylf-pill shrink-0 grid h-8 w-8 cursor-pointer transition-transform place-items-center -m-1.5 active:scale-90"
      @click.stop="emit('toggleComplete', task.id)"
    >
      <span
        class="border-[1.5px] rounded-ylf-pill grid h-5 w-5 transition-colors place-items-center"
        :class="isCompleted
          ? 'border-brand bg-brand text-fg-onAccent todo-check-pop'
          : 'todo-check-circle border-border-strong bg-surface'"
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

    <div class="flex-1 min-w-0">
      <p
        class="text-sm leading-snug break-words transition-colors"
        :class="isCompleted ? 'text-fg-subtle line-through decoration-fg-subtle/50' : 'text-fg font-medium'"
      >
        {{ task.value.title }}
      </p>

      <div
        v-if="inMyDay || dueMeta || reminderDisplay || recurrenceLabel || secondaryStatusLabel || checklistProgress || hasNote || parsedListBadge"
        class="text-xs text-fg-muted mt-1.5 flex flex-wrap gap-1.5 items-center"
      >
        <span
          v-if="inMyDay"
          class="text-accent-blue-text px-1.5 py-0.5 rounded-ylf-2xs bg-accent-blue-soft inline-flex gap-1 items-center"
        >
          <span class="i-lucide-sun size-3" />
          我的一天
        </span>

        <span
          v-if="dueMeta"
          :title="dueDate"
          class="px-1.5 py-0.5 rounded-ylf-2xs inline-flex gap-1 items-center tabular-nums"
          :class="duePillClass"
        >
          <span class="i-lucide-calendar size-3" />
          {{ dueMeta.label }}
        </span>

        <span
          v-if="reminderDisplay"
          class="px-1.5 py-0.5 rounded-ylf-2xs inline-flex gap-1 items-center tabular-nums"
          :class="reminderDisplay.isPast && !isCompleted
            ? 'bg-warning-soft text-warning-text font-medium'
            : 'bg-bg-soft text-fg-muted'"
        >
          <span class="i-lucide-bell size-3" />
          {{ reminderDisplay.label }}
        </span>

        <span
          v-if="recurrenceLabel"
          class="text-fg-muted px-1.5 py-0.5 rounded-ylf-2xs bg-bg-soft inline-flex gap-1 items-center"
        >
          <span class="i-lucide-repeat size-3" />
          {{ recurrenceLabel }}
        </span>

        <span
          v-if="secondaryStatusLabel"
          class="text-accent-cyan-text px-1.5 py-0.5 rounded-ylf-2xs bg-accent-cyan-soft/75 inline-flex gap-1 items-center"
        >
          <span class="i-lucide-clock size-3" />
          {{ secondaryStatusLabel }}
        </span>

        <span
          v-if="checklistProgress"
          class="text-fg-muted px-1.5 py-0.5 rounded-ylf-2xs bg-bg-soft inline-flex gap-1.5 items-center tabular-nums"
        >
          <span class="i-lucide-list-checks size-3" />
          <span>{{ checklistProgress.done }}/{{ checklistProgress.total }}</span>
          <span class="rounded-ylf-pill bg-border-strong/60 h-1 w-7 overflow-hidden">
            <span
              class="rounded-ylf-pill bg-brand h-full block transition-all"
              :style="{ width: `${checklistProgress.percent}%` }"
            />
          </span>
        </span>

        <span
          v-if="hasNote"
          title="包含备注"
          class="text-fg-subtle inline-flex items-center"
        >
          <span class="i-lucide-file-text size-3.5" />
        </span>

        <span
          v-if="parsedListBadge"
          class="text-fg-muted px-1.5 py-0.5 rounded-ylf-2xs bg-bg-soft inline-flex gap-1 items-center"
        >
          <span v-if="parsedListBadge.emoji" class="leading-none" aria-hidden="true">{{ parsedListBadge.emoji }}</span>
          <span class="max-w-120px truncate">{{ parsedListBadge.label }}</span>
        </span>
      </div>
    </div>

    <button
      type="button"
      :aria-label="isImportant ? '取消重要标记' : '标为重要'"
      :aria-pressed="isImportant"
      class="touch-visible rounded-ylf-xs shrink-0 grid h-8 w-8 cursor-pointer transition place-items-center"
      :class="isImportant
        ? 'text-palette-sun opacity-100 todo-star-pop hover:bg-warning-soft/50'
        : 'text-fg-subtle opacity-0 group-hover:opacity-100 hover:bg-fg/6 hover:text-fg focus-visible:opacity-100'"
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
