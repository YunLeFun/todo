<script setup lang="ts">
import type { SharedMemberView, SharedTaskRecord } from './types'
import { computed } from 'vue'
import { extractDueDateInput, readTaskValueTags } from '@/features/sync'
import { formatDueDateMeta } from '@/features/todos/date-utils'
import { STATUS_LABELS } from '@/features/todos/store'
import TaskRowShell from '@/features/todos/TaskRowShell.vue'
import MemberAvatar from './MemberAvatar.vue'

interface Props {
  task: SharedTaskRecord
  selected: boolean
  todayKey: string
  membersMap: Map<string, SharedMemberView>
  submitting?: boolean
  canDelete?: boolean
  lingeringCompleted?: boolean
}

const props = withDefaults(defineProps<Props>(), {
  submitting: false,
  canDelete: false,
  lingeringCompleted: false,
})

const emit = defineEmits<{
  select: [taskId: string]
  toggleComplete: [taskId: string]
  toggleImportant: [taskId: string]
  selectTag: [tag: string]
  requestDelete: [taskId: string]
}>()

const value = computed(() => props.task.value)
const tags = computed(() => readTaskValueTags(value.value as { tags?: unknown, categories?: unknown }))
const isCompleted = computed(() => value.value?.status === 'completed')
const isVisuallyCompleted = computed(() => isCompleted.value || props.lingeringCompleted)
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

const checkAriaLabel = computed(() => {
  if (!value.value)
    return '切换共享待办完成状态'
  return isVisuallyCompleted.value
    ? `将 ${value.value.title} 标记为未完成`
    : `将 ${value.value.title} 标记为已完成`
})
</script>

<template>
  <TaskRowShell
    v-if="value"
    :task-id="task.id"
    data-attr="shared"
    :title="value.title"
    :completed="isCompleted"
    :important="isImportant"
    :selected="selected"
    :lingering-completed="lingeringCompleted"
    :disabled="submitting"
    :allow-check-while-disabled="lingeringCompleted"
    :can-delete="canDelete"
    :check-aria-label="checkAriaLabel"
    :tags="tags"
    @select="emit('select', $event)"
    @toggle-complete="emit('toggleComplete', $event)"
    @toggle-important="emit('toggleImportant', $event)"
    @select-tag="emit('selectTag', $event)"
    @request-delete="emit('requestDelete', $event)"
  >
    <template #meta>
      <span
        v-if="secondaryStatusLabel"
        class="text-fg-muted inline-flex shrink-0 gap-1 items-center"
      >
        <span class="i-lucide-clock size-3" />
        <span>{{ secondaryStatusLabel }}</span>
      </span>

      <span
        v-if="dueMeta"
        class="inline-flex shrink-0 gap-1 items-center tabular-nums"
        :class="dueTextClass"
      >
        <span class="i-lucide-calendar size-3" />
        <span>{{ dueMeta.label }}</span>
      </span>

      <span v-if="checklistProgress" class="inline-flex shrink-0 gap-1 items-center tabular-nums">
        <span class="i-lucide-list-checks size-3" />
        <span>{{ checklistProgress.done }}/{{ checklistProgress.total }}</span>
      </span>

      <span
        v-if="hasNote"
        title="包含备注"
        aria-label="包含备注"
        class="i-lucide-file-text text-fg-subtle size-3"
      />

      <span v-if="assignee" class="px-1.5 py-0.5 rounded-full bg-fg/5 inline-flex shrink-0 gap-1 items-center dark:bg-white/8">
        <MemberAvatar :name="assignee.displayName" :uid="assignee.uid" :avatar-url="assignee.avatarUrl" size="xs" />
        <span>{{ assignee.displayName }}</span>
      </span>

      <span class="text-fg-subtle">
        {{ creatorName }} 提出
        <template v-if="isCompleted && completerName">
          · {{ completerName }} 完成
        </template>
      </span>
    </template>
  </TaskRowShell>
</template>
