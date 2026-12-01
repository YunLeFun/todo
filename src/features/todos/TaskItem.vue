<script setup lang="ts">
import type { TodoTaskItem } from './store'
import type { AccentTone } from './view-theme'
import { computed } from 'vue'
import { extractDueDateInput } from '@/features/sync'
import { formatDueDateMeta } from './date-utils'
import { STATUS_LABELS } from './store'
import { ACCENT_STYLES } from './view-theme'

interface Props {
  task: TodoTaskItem
  selected: boolean
  todayKey: string
  listName?: string
  listTone?: AccentTone
  showListBadge?: boolean
  keyboardFocused?: boolean
}

const props = withDefaults(defineProps<Props>(), {
  listName: undefined,
  listTone: 'blue',
  showListBadge: false,
  keyboardFocused: false,
})

const emit = defineEmits<{
  select: [taskId: string]
  toggleComplete: [taskId: string]
  toggleImportant: [taskId: string]
}>()

const isCompleted = computed(() => props.task.value.status === 'completed')
const isImportant = computed(() => props.task.value.importance === 'high')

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
  if (!items?.length)
    return null
  const done = items.filter(item => item.isChecked).length
  return {
    done,
    total: items.length,
    percent: Math.round((done / items.length) * 100),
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
</script>

<template>
  <div
    role="button"
    tabindex="0"
    :data-task-id="task.id"
    :aria-current="selected ? 'true' : undefined"
    class="todo-row-virtual group px-3.5 py-3 flex gap-3 min-h-48px cursor-pointer transition-colors items-start relative"
    :class="selected
      ? 'bg-brand-soft/70'
      : keyboardFocused
        ? 'bg-bg-soft/90'
        : 'hover:bg-bg-soft/65'"
    @click="emit('select', task.id)"
    @keydown.enter.self="emit('select', task.id)"
  >
    <span
      v-if="selected || keyboardFocused"
      aria-hidden="true"
      class="w-3px inset-y-2 left-0 absolute rounded-r-ylf-pill"
      :class="selected ? 'bg-brand' : 'bg-brand/55'"
    />

    <button
      type="button"
      role="checkbox"
      :aria-checked="isCompleted"
      aria-label="切换待办完成状态"
      class="rounded-ylf-pill mt-0.5 border shrink-0 grid h-5 w-5 cursor-pointer transition-all place-items-center active:scale-90"
      :class="isCompleted
        ? 'border-brand bg-brand text-fg-onAccent todo-check-pop'
        : 'border-border-strong bg-surface hover:border-brand hover:bg-brand-soft/40'"
      @click.stop="emit('toggleComplete', task.id)"
    >
      <svg
        v-if="isCompleted"
        viewBox="0 0 16 16"
        class="h-3.5 w-3.5"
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
    </button>

    <div class="flex-1 min-w-0">
      <p
        class="text-sm leading-snug break-words transition-colors"
        :class="isCompleted ? 'text-fg-subtle line-through' : 'text-fg font-medium'"
      >
        {{ task.value.title }}
      </p>

      <div
        v-if="dueMeta || secondaryStatusLabel || checklistProgress || hasNote || (showListBadge && listName)"
        class="text-xs text-fg-muted mt-1.5 flex flex-wrap gap-1.5 items-center"
      >
        <span
          v-if="dueMeta"
          :title="dueDate"
          class="rounded-ylf-2xs px-1.5 py-0.5 inline-flex gap-1 items-center tabular-nums"
          :class="duePillClass"
        >
          <span class="i-lucide-calendar text-[11px]" />
          {{ dueMeta.label }}
        </span>

        <span
          v-if="secondaryStatusLabel"
          class="rounded-ylf-2xs text-accent-cyan-text px-1.5 py-0.5 bg-accent-cyan-soft/75 inline-flex gap-1 items-center"
        >
          <span class="i-lucide-clock text-[11px]" />
          {{ secondaryStatusLabel }}
        </span>

        <span
          v-if="checklistProgress"
          class="rounded-ylf-2xs text-fg-muted px-1.5 py-0.5 bg-bg-soft inline-flex gap-1.5 items-center tabular-nums"
        >
          <span class="i-lucide-list-checks text-[11px]" />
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
          <span class="i-lucide-file-text text-xs" />
        </span>

        <span
          v-if="showListBadge && listName"
          class="rounded-ylf-2xs text-fg-muted px-1.5 py-0.5 bg-bg-soft inline-flex gap-1.5 items-center"
        >
          <span class="rounded-ylf-pill shrink-0 h-1.5 w-1.5" :class="ACCENT_STYLES[listTone].dotClass" />
          <span class="max-w-120px truncate">{{ listName }}</span>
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
        : 'text-fg-subtle opacity-0 group-hover:opacity-100 hover:bg-surface hover:text-fg focus-visible:opacity-100'"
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
