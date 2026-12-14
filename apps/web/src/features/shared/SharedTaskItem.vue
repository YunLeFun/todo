<script setup lang="ts">
import type { SharedMemberView, SharedTaskRecord } from './types'
import { computed } from 'vue'
import { extractDueDateInput, getCategoryColorStyle, readTaskCategories } from '@/features/sync'
import { formatDueDateMeta } from '@/features/todos/date-utils'
import { STATUS_LABELS } from '@/features/todos/store'
import MemberAvatar from './MemberAvatar.vue'

interface Props {
  task: SharedTaskRecord
  selected: boolean
  todayKey: string
  membersMap: Map<string, SharedMemberView>
  submitting?: boolean
}

const props = withDefaults(defineProps<Props>(), {
  submitting: false,
})

const emit = defineEmits<{
  select: [taskId: string]
  toggleComplete: [taskId: string]
  toggleImportant: [taskId: string]
  selectCategory: [category: string]
}>()

const value = computed(() => props.task.value)
const categories = computed(() => readTaskCategories(value.value?.categories))
const visibleCategories = computed(() => categories.value.slice(0, 3))
const overflowCategoryCount = computed(() => Math.max(0, categories.value.length - 3))
const isCompleted = computed(() => value.value?.status === 'completed')
const isImportant = computed(() => value.value?.importance === 'high')

const secondaryStatusLabel = computed(() => {
  const status = value.value?.status
  if (status === 'inProgress' || status === 'waitingOnOthers' || status === 'deferred')
    return STATUS_LABELS[status]
  return null
})

const dueMeta = computed(() => {
  const due = value.value?.dueDateTime?.dateTime
    ? extractDueDateInput(value.value)
    : null
  if (!due)
    return null
  return formatDueDateMeta(due, props.todayKey)
})

const dueTextClass = computed(() => {
  if (!dueMeta.value)
    return ''
  if (isCompleted.value)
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

const checklistProgress = computed(() => {
  const items = value.value?.checklistItems
  if (!Array.isArray(items) || !items.length)
    return null
  const done = items.filter(i => i.isChecked).length
  return { done, total: items.length }
})

const hasNote = computed(() => Boolean(value.value?.body?.content?.trim()))

const assignee = computed(() => {
  const uid = value.value?.assigneeUid
  if (!uid)
    return null
  return props.membersMap.get(uid) ?? {
    uid,
    displayName: '协作者',
    role: null,
    active: false,
    joinedAt: null,
  }
})

const creatorName = computed(() => {
  return props.membersMap.get(props.task.createdByUid)?.displayName ?? '协作者'
})

const completerName = computed(() => {
  if (!props.task.completedByUid)
    return null
  return props.membersMap.get(props.task.completedByUid)?.displayName ?? '协作者'
})
</script>

<template>
  <div
    v-if="value"
    :data-shared-task-id="task.id"
    role="button"
    tabindex="0"
    class="group px-3 py-2.5 border rounded-ylf-sm flex gap-2.5 cursor-pointer transition-colors items-start focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/40"
    :class="selected
      ? 'border-brand/45 bg-brand-soft/45'
      : 'border-border/75 bg-surface [@media(hover:hover)]:hover:border-border-strong [@media(hover:hover)]:hover:bg-bg-soft/75'"
    @click="emit('select', task.id)"
    @keydown.enter.self="emit('select', task.id)"
  >
    <button
      type="button"
      role="checkbox"
      :aria-checked="isCompleted"
      :aria-label="isCompleted ? `将 ${value.title} 标记为未完成` : `将 ${value.title} 标记为已完成`"
      :disabled="submitting"
      class="mt-0.5 rounded-full shrink-0 grid h-5 w-5 cursor-pointer transition place-items-center disabled:opacity-50"
      :class="isCompleted
        ? 'bg-brand text-fg-onAccent'
        : 'border border-border-strong text-transparent hover:border-brand hover:text-brand/50'"
      @click.stop="emit('toggleComplete', task.id)"
    >
      <span class="i-lucide-check size-3" />
    </button>

    <div class="flex-1 min-w-0">
      <div class="flex flex-wrap gap-1.5 items-center">
        <span
          class="text-sm leading-snug break-words"
          :class="isCompleted ? 'line-through text-fg-muted' : 'text-fg'"
        >
          {{ value.title }}
        </span>
      </div>

      <div class="text-[11px] text-fg-muted mt-1 flex flex-wrap gap-x-2.5 gap-y-1 items-center">
        <span
          v-if="secondaryStatusLabel"
          class="text-[10px] text-brand font-medium px-1.5 py-0.5 rounded-ylf-2xs bg-brand-soft"
        >
          {{ secondaryStatusLabel }}
        </span>

        <span v-if="dueMeta" class="inline-flex gap-1 items-center" :class="dueTextClass">
          <span class="i-lucide-calendar size-3" />
          <span>{{ dueMeta.label }}</span>
        </span>

        <span v-if="checklistProgress" class="inline-flex gap-1 items-center">
          <span class="i-lucide-list-checks size-3" />
          <span>{{ checklistProgress.done }}/{{ checklistProgress.total }}</span>
        </span>

        <span v-if="hasNote" class="inline-flex gap-1 items-center" title="包含备注">
          <span class="i-lucide-sticky-note size-3" />
          <span>备注</span>
        </span>

        <span v-if="assignee" class="px-1.5 py-0.5 rounded-full bg-fg/5 inline-flex gap-1 items-center dark:bg-white/8">
          <MemberAvatar :name="assignee.displayName" :uid="assignee.uid" size="xs" />
          <span>{{ assignee.displayName }}</span>
        </span>

        <span class="text-fg-subtle">
          {{ creatorName }} 提出
          <template v-if="isCompleted && completerName">
            · {{ completerName }} 完成
          </template>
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
      :aria-pressed="isImportant"
      :aria-label="isImportant ? '取消重要标记' : '标记为重要'"
      class="mt-0.5 rounded-ylf-2xs shrink-0 grid h-7 w-7 cursor-pointer transition place-items-center"
      :class="isImportant
        ? 'text-accent-sun-text'
        : 'text-fg-subtle opacity-60 hover:opacity-100 hover:bg-fg/5'"
      @click.stop="emit('toggleImportant', task.id)"
    >
      <span :class="isImportant ? 'i-lucide-star size-4 fill-current' : 'i-lucide-star size-4'" />
    </button>
  </div>
</template>
