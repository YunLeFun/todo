<script setup lang="ts">
import type { TodoTaskItem } from './store'
import { CheckboxIndicator, CheckboxRoot } from 'reka-ui'
import { computed } from 'vue'
import { extractDueDateInput } from '@/features/sync'
import { useTodoStore } from './store'

interface Props {
  task: TodoTaskItem
  selected: boolean
  listName?: string
  showListBadge?: boolean
}

const props = withDefaults(defineProps<Props>(), {
  listName: undefined,
  showListBadge: false,
})

const emit = defineEmits<{
  select: [taskId: string]
  toggleComplete: [taskId: string]
  toggleImportant: [taskId: string]
}>()

const store = useTodoStore()
const isCompleted = computed(() => props.task.value.status === 'completed')
const isImportant = computed(() => props.task.value.importance === 'high')

const dueDate = computed(() => extractDueDateInput(props.task.value))
const isOverdue = computed(() => {
  if (!dueDate.value || isCompleted.value)
    return false
  return dueDate.value < store.todayKey
})

const checklistProgress = computed(() => {
  const items = props.task.value.checklistItems
  if (!items?.length)
    return null
  const done = items.filter(item => item.isChecked).length
  return `${done}/${items.length}`
})
</script>

<template>
  <div
    role="button"
    tabindex="0"
    class="todo-row-virtual group px-3.5 py-3 flex gap-3 min-h-48px cursor-pointer transition-colors items-start"
    :class="selected ? 'bg-brand-soft/75' : 'hover:bg-bg-soft/75'"
    @click="emit('select', task.id)"
    @keydown.enter.self="emit('select', task.id)"
  >
    <CheckboxRoot
      :model-value="isCompleted"
      aria-label="切换待办完成状态"
      class="rounded-ylf-pill mt-0.5 border shrink-0 grid h-5 w-5 cursor-pointer transition place-items-center active:scale-92"
      :class="isCompleted
        ? 'border-brand bg-brand text-fg-onAccent'
        : 'border-border-strong bg-surface hover:border-brand'"
      @click.stop
      @update:model-value="emit('toggleComplete', task.id)"
    >
      <CheckboxIndicator class="grid place-items-center">
        <span class="i-lucide-check text-xs font-bold" />
      </CheckboxIndicator>
    </CheckboxRoot>

    <div class="flex-1 min-w-0">
      <p
        class="text-sm leading-snug break-words transition-colors"
        :class="isCompleted ? 'text-fg-subtle line-through' : 'text-fg font-medium'"
      >
        {{ task.value.title }}
      </p>

      <div
        v-if="dueDate || checklistProgress || (showListBadge && listName)"
        class="text-xs text-fg-muted mt-1.5 flex flex-wrap gap-2 items-center"
      >
        <span
          v-if="dueDate"
          class="rounded-ylf-2xs px-1.5 py-0.5 inline-flex gap-1 items-center tabular-nums"
          :class="isOverdue ? 'bg-danger-soft text-danger-text font-medium' : 'bg-bg-soft text-fg-muted'"
        >
          <span class="i-lucide-calendar text-xs" />
          {{ dueDate }}
        </span>

        <span
          v-if="checklistProgress"
          class="text-fg-muted inline-flex gap-1 items-center tabular-nums"
        >
          <span class="i-lucide-list-checks text-xs" />
          {{ checklistProgress }}
        </span>

        <span
          v-if="showListBadge && listName"
          class="rounded-ylf-2xs text-fg-muted px-1.5 py-0.5 bg-bg-soft inline-flex gap-1 items-center"
        >
          <span class="i-lucide-folder text-xs" />
          {{ listName }}
        </span>
      </div>
    </div>

    <button
      type="button"
      :aria-label="isImportant ? '取消重要标记' : '标为重要'"
      class="touch-visible rounded-ylf-xs shrink-0 grid h-8 w-8 cursor-pointer transition place-items-center"
      :class="isImportant
        ? 'text-palette-sun opacity-100'
        : 'text-fg-subtle opacity-0 group-hover:opacity-100 hover:bg-surface hover:text-fg'"
      @click.stop="emit('toggleImportant', task.id)"
    >
      <span class="i-lucide-star text-base" />
    </button>
  </div>
</template>
