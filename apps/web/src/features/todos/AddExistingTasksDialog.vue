<script setup lang="ts">
import type { TodoTaskItem } from './store'
import {
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogOverlay,
  DialogPortal,
  DialogRoot,
  DialogTitle,
} from 'reka-ui'
import { computed, ref, watch } from 'vue'
import { extractDueDateInput, matchesTagSearch } from '@/features/sync'
import { formatDueDateMeta } from './date-utils'
import { useTodoStore } from './store'

interface Props {
  targetListId: string
  targetListTitle: string
}

const props = defineProps<Props>()

const emit = defineEmits<{
  moved: [count: number]
}>()

const open = defineModel<boolean>('open', { required: true })

const store = useTodoStore()
const searchQuery = ref('')
const includeCompleted = ref(false)
const selectedIds = ref<string[]>([])
const submitting = ref(false)

watch(
  () => [open.value, props.targetListId, store.activeUid] as const,
  ([isOpen], prev) => {
    if (!isOpen)
      return
    if (prev && prev[2] !== store.activeUid) {
      open.value = false
      return
    }
    searchQuery.value = ''
    includeCompleted.value = false
    selectedIds.value = []
    submitting.value = false
  },
)

const selectedSet = computed(() => new Set(selectedIds.value))

const candidates = computed<TodoTaskItem[]>(() => {
  const q = searchQuery.value.trim().toLowerCase()
  return store.tasks
    .filter((task) => {
      if (task.value.listId === props.targetListId)
        return false
      if (!includeCompleted.value && task.value.status === 'completed')
        return false
      if (!q)
        return true
      if (task.value.title.toLowerCase().includes(q))
        return true
      const sourceLabel = (task.value.listId
        ? store.listTitleMap.get(task.value.listId)
        : '收集箱') ?? '收集箱'
      if (sourceLabel.toLowerCase().includes(q))
        return true
      return matchesTagSearch(task.value.tags, q)
    })
    .sort((a, b) => {
      const aDone = a.value.status === 'completed'
        ? 1
        : 0
      const bDone = b.value.status === 'completed'
        ? 1
        : 0
      if (aDone !== bDone)
        return aDone - bDone
      return b.updatedAt.localeCompare(a.updatedAt)
    })
})

const filteredIds = computed(() => candidates.value.map(t => t.id))

const allFilteredSelected = computed(() => {
  if (!filteredIds.value.length)
    return false
  return filteredIds.value.every(id => selectedSet.value.has(id))
})

function toggleTask(taskId: string) {
  if (selectedSet.value.has(taskId))
    selectedIds.value = selectedIds.value.filter(id => id !== taskId)
  else
    selectedIds.value = [...selectedIds.value, taskId]
}

function toggleSelectAllFiltered() {
  if (allFilteredSelected.value) {
    const filteredSet = new Set(filteredIds.value)
    selectedIds.value = selectedIds.value.filter(id => !filteredSet.has(id))
  }
  else {
    selectedIds.value = [
      ...new Set([
        ...selectedIds.value,
        ...filteredIds.value,
      ]),
    ]
  }
}

function getSourceLabel(task: TodoTaskItem): string {
  if (!task.value.listId)
    return '收集箱'
  return store.listTitleMap.get(task.value.listId) ?? '其他清单'
}

function getDueLabel(task: TodoTaskItem): string | null {
  const due = extractDueDateInput(task.value)
  if (!due)
    return null
  return formatDueDateMeta(due, store.todayKey)?.label ?? null
}

async function handleConfirmMove() {
  if (!selectedIds.value.length || submitting.value)
    return
  submitting.value = true
  try {
    const count = await store.batchMoveTasksToList(selectedIds.value, props.targetListId)
    open.value = false
    emit('moved', count)
  }
  finally {
    submitting.value = false
  }
}
</script>

<template>
  <DialogRoot v-model:open="open">
    <DialogPortal>
      <DialogOverlay class="bg-black/35 inset-0 fixed backdrop-blur-xs z-ylf-overlay" />
      <DialogContent
        data-testid="add-existing-tasks-dialog"
        class="p-5 border border-border rounded-ylf-lg bg-surface flex flex-col max-h-[82vh] max-w-480px w-[calc(100vw-2rem)] shadow-panel left-1/2 top-1/2 fixed z-ylf-modal focus:outline-none -translate-x-1/2 -translate-y-1/2"
      >
        <div class="flex gap-3 items-start justify-between">
          <div class="min-w-0">
            <DialogTitle class="text-base text-fg font-semibold truncate">
              添加已有待办到「{{ targetListTitle }}」
            </DialogTitle>
            <DialogDescription class="text-xs text-fg-muted mt-1">
              勾选收集箱或其他清单中的待办，批量移入当前清单。
            </DialogDescription>
          </div>
          <DialogClose as-child>
            <button
              type="button"
              aria-label="关闭"
              class="text-fg-muted rounded-ylf-xs shrink-0 grid h-7 w-7 cursor-pointer place-items-center hover:text-fg hover:bg-bg-soft"
            >
              <span class="i-lucide-x size-4" />
            </button>
          </DialogClose>
        </div>

        <div class="mt-3 relative">
          <span class="i-lucide-search text-fg-subtle size-4 pointer-events-none left-2.5 top-1/2 absolute -translate-y-1/2" />
          <input
            v-model="searchQuery"
            type="search"
            data-testid="add-existing-search-input"
            placeholder="搜索待办标题、来源清单或 #标签…"
            class="text-xs text-fg pl-8 pr-3 outline-none border border-border rounded-ylf-sm bg-bg/50 h-9 w-full transition focus:border-brand focus:bg-surface"
          >
        </div>

        <div class="mt-2.5 flex gap-2 items-center justify-between">
          <label class="text-xs text-fg-muted inline-flex gap-1.5 cursor-pointer select-none items-center">
            <input
              v-model="includeCompleted"
              type="checkbox"
              data-testid="add-existing-include-completed"
              class="accent-brand"
            >
            <span>显示已完成</span>
          </label>

          <button
            type="button"
            data-testid="add-existing-select-all"
            :disabled="!filteredIds.length"
            class="text-xs text-brand font-medium px-2 py-1 rounded-ylf-xs cursor-pointer transition hover:bg-brand-soft disabled:opacity-45 disabled:cursor-not-allowed"
            @click="toggleSelectAllFiltered"
          >
            {{ allFilteredSelected ? '取消全选' : `全选当前筛选 (${filteredIds.length})` }}
          </button>
        </div>

        <div class="mt-2 pr-1 flex-1 max-h-340px min-h-140px overflow-y-auto space-y-1">
          <div
            v-if="!candidates.length"
            class="text-xs text-fg-muted py-10 text-center"
          >
            {{ searchQuery.trim() ? '没有匹配的待办' : '没有可移入的已有待办' }}
          </div>

          <button
            v-for="task in candidates"
            :key="task.id"
            type="button"
            :data-testid="`add-existing-row-${task.id}`"
            class="px-2.5 py-2 text-left border rounded-ylf-sm flex gap-2.5 w-full cursor-pointer transition items-center"
            :class="selectedSet.has(task.id)
              ? 'border-brand/50 bg-brand-soft/45'
              : 'border-border/70 bg-surface hover:bg-bg-soft'"
            @click="toggleTask(task.id)"
          >
            <span
              class="rounded-full shrink-0 grid h-4.5 w-4.5 transition place-items-center"
              :class="selectedSet.has(task.id)
                ? 'bg-brand text-fg-onAccent'
                : 'border border-border-strong bg-surface'"
              aria-hidden="true"
            >
              <span v-if="selectedSet.has(task.id)" class="i-lucide-check size-3" />
            </span>
            <span class="flex-1 min-w-0">
              <span
                class="text-xs block truncate"
                :class="task.value.status === 'completed' ? 'text-fg-subtle line-through' : 'text-fg font-medium'"
              >
                {{ task.value.title }}
              </span>
              <span class="text-[11px] text-fg-muted mt-0.5 flex gap-1.5 truncate items-center">
                <span>{{ getSourceLabel(task) }}</span>
                <span v-if="getDueLabel(task)">· {{ getDueLabel(task) }}</span>
              </span>
            </span>
          </button>
        </div>

        <div class="mt-4 pt-3 border-t border-border/60 flex gap-2 items-center justify-end">
          <DialogClose as-child>
            <button
              type="button"
              :disabled="submitting"
              class="text-xs text-fg-muted px-3.5 py-1.5 border border-border rounded-ylf-sm cursor-pointer transition hover:text-fg hover:bg-bg-soft disabled:opacity-50"
            >
              取消
            </button>
          </DialogClose>
          <button
            type="button"
            data-testid="add-existing-confirm"
            :disabled="!selectedIds.length || submitting"
            class="text-xs text-fg-onAccent font-medium px-4 py-1.5 rounded-ylf-sm bg-brand cursor-pointer transition hover:bg-brand-hover disabled:opacity-45 disabled:cursor-not-allowed"
            @click="handleConfirmMove"
          >
            {{ submitting ? '移入中…' : `移入清单 (${selectedIds.length})` }}
          </button>
        </div>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
