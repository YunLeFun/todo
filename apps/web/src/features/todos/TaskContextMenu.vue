<script setup lang="ts">
import type { TodoTaskItem } from './store'
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { extractDueDateInput } from '@/features/sync'
import { addDaysToKey } from './date-utils'
import { parseListTitle } from './list-title'
import { isTaskInMyDay, useTodoStore } from './store'

export interface TaskContextMenuPosition {
  x: number
  y: number
}

interface Props {
  open: boolean
  task: TodoTaskItem | null
  position: TaskContextMenuPosition
}

const props = defineProps<Props>()

const emit = defineEmits<{
  close: []
  toggleComplete: [taskId: string]
  toggleImportant: [taskId: string]
  toggleMyDay: [taskId: string]
  setDueDate: [taskId: string, dueDate: string | null]
  moveToList: [taskId: string, listId: string | null]
  requestDelete: [taskId: string]
  enterMultiSelect: [taskId: string]
}>()

const store = useTodoStore()
const menuRef = ref<HTMLDivElement | null>(null)
const mode = ref<'root' | 'move-list'>('root')
const menuCoords = ref<{ left: number, top: number }>({ left: 8, top: 8 })

const isCompleted = computed(() => props.task?.value.status === 'completed')
const isImportant = computed(() => props.task?.value.importance === 'high')
const inMyDay = computed(() => (props.task
  ? isTaskInMyDay(props.task.value, store.todayKey)
  : false))
const currentDueDate = computed(() => (props.task
  ? extractDueDateInput(props.task.value)
  : ''))
const currentListId = computed(() => props.task?.value.listId ?? null)

const listOptions = computed(() => store.lists.map((list) => {
  const parsed = parseListTitle(list.title)
  return {
    id: list.id,
    label: parsed.label,
    emoji: parsed.emoji,
  }
}))

const menuStyle = computed(() => ({
  left: `${menuCoords.value.left}px`,
  top: `${menuCoords.value.top}px`,
}))

function updatePosition() {
  if (typeof window === 'undefined')
    return
  const menuWidth = 220
  const estimatedHeight = mode.value === 'move-list'
    ? Math.min(360, (listOptions.value.length + 2) * 36 + 56)
    : 320
  const rect = menuRef.value?.getBoundingClientRect()
  const w = rect?.width && rect.width > 0
    ? rect.width
    : menuWidth
  const h = rect?.height && rect.height > 0
    ? rect.height
    : estimatedHeight
  const left = Math.max(8, Math.min(props.position.x, window.innerWidth - w - 8))
  const top = Math.max(8, Math.min(props.position.y, window.innerHeight - h - 8))
  menuCoords.value = {
    left: Math.round(left),
    top: Math.round(top),
  }
}

function getMenuItems(): HTMLButtonElement[] {
  if (!menuRef.value)
    return []
  return [
    ...menuRef.value.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled), [role="menuitemradio"]:not(:disabled)'),
  ]
}

function handleKeydown(event: KeyboardEvent) {
  if (!props.open)
    return
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    emit('close')
    return
  }
  if (event.key === 'ArrowLeft' && mode.value === 'move-list') {
    event.preventDefault()
    event.stopPropagation()
    mode.value = 'root'
    void nextTick(() => {
      updatePosition()
      getMenuItems()[0]?.focus()
    })
    return
  }
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    const items = getMenuItems()
    if (!items.length)
      return
    event.preventDefault()
    event.stopPropagation()
    const currentIndex = items.indexOf(document.activeElement as HTMLButtonElement)
    const step = event.key === 'ArrowDown'
      ? 1
      : -1
    const nextIndex = currentIndex < 0
      ? (step > 0
          ? 0
          : items.length - 1)
      : (currentIndex + step + items.length) % items.length
    items[nextIndex]?.focus()
  }
}

function handleOutsidePointerDown(event: PointerEvent) {
  const target = event.target as Node | null
  if (!target || menuRef.value?.contains(target))
    return
  emit('close')
}

function handleViewportChange() {
  emit('close')
}

function detachListeners() {
  if (typeof window === 'undefined')
    return
  window.removeEventListener('keydown', handleKeydown, true)
  window.removeEventListener('pointerdown', handleOutsidePointerDown, true)
  window.removeEventListener('scroll', handleViewportChange, true)
  window.removeEventListener('resize', handleViewportChange)
}

watch(
  () => [
    props.open,
    props.task?.id,
    props.position.x,
    props.position.y,
  ] as const,
  async ([isOpen]) => {
    if (typeof window === 'undefined')
      return
    if (isOpen && props.task) {
      mode.value = 'root'
      updatePosition()
      window.addEventListener('keydown', handleKeydown, true)
      window.addEventListener('pointerdown', handleOutsidePointerDown, true)
      window.addEventListener('scroll', handleViewportChange, true)
      window.addEventListener('resize', handleViewportChange)
      await nextTick()
      updatePosition()
      getMenuItems()[0]?.focus()
    }
    else {
      detachListeners()
    }
  },
  { flush: 'post' },
)

onBeforeUnmount(() => {
  detachListeners()
})

async function openMoveList() {
  mode.value = 'move-list'
  await nextTick()
  updatePosition()
  getMenuItems()[0]?.focus()
}

async function backToRoot() {
  mode.value = 'root'
  await nextTick()
  updatePosition()
  getMenuItems()[0]?.focus()
}

function act(fn: (taskId: string) => void) {
  const id = props.task?.id
  emit('close')
  if (id)
    fn(id)
}
</script>

<template>
  <Teleport to="body">
    <div
      v-if="open && task"
      ref="menuRef"
      role="menu"
      :aria-label="mode === 'move-list' ? '移动到清单' : '待办操作'"
      data-testid="task-context-menu"
      :style="menuStyle"
      class="text-sm text-fg p-1.5 border border-border rounded-ylf bg-surface max-h-[75vh] min-w-212px shadow-panel fixed overflow-y-auto z-ylf-popover"
      @click.stop
      @contextmenu.prevent
    >
      <template v-if="mode === 'root'">
        <button
          type="button"
          role="menuitem"
          data-testid="task-menu-toggle-complete"
          class="text-xs px-2.5 py-2 text-left outline-none rounded-ylf-xs flex gap-2 w-full cursor-pointer items-center focus-visible:bg-bg-soft hover:bg-bg-soft"
          @click="act(id => emit('toggleComplete', id))"
        >
          <span :class="isCompleted ? 'i-lucide-rotate-ccw' : 'i-lucide-check-circle-2'" class="text-fg-muted shrink-0 size-4" />
          <span>{{ isCompleted ? '标为未完成' : '标记完成' }}</span>
        </button>

        <button
          type="button"
          role="menuitem"
          data-testid="task-menu-toggle-important"
          class="text-xs px-2.5 py-2 text-left outline-none rounded-ylf-xs flex gap-2 w-full cursor-pointer items-center focus-visible:bg-bg-soft hover:bg-bg-soft"
          @click="act(id => emit('toggleImportant', id))"
        >
          <span :class="isImportant ? 'i-lucide-star-off' : 'i-lucide-star'" class="text-fg-muted shrink-0 size-4" />
          <span>{{ isImportant ? '取消重要' : '标为重要' }}</span>
        </button>

        <button
          type="button"
          role="menuitem"
          data-testid="task-menu-toggle-myday"
          class="text-xs px-2.5 py-2 text-left outline-none rounded-ylf-xs flex gap-2 w-full cursor-pointer items-center focus-visible:bg-bg-soft hover:bg-bg-soft"
          @click="act(id => emit('toggleMyDay', id))"
        >
          <span class="i-lucide-sun text-fg-muted shrink-0 size-4" />
          <span>{{ inMyDay ? '移出「我的一天」' : '加入「我的一天」' }}</span>
        </button>

        <div class="my-1 bg-border h-px" role="separator" />

        <button
          type="button"
          role="menuitem"
          data-testid="task-menu-due-today"
          class="text-xs px-2.5 py-2 text-left outline-none rounded-ylf-xs flex gap-2 w-full cursor-pointer items-center focus-visible:bg-bg-soft hover:bg-bg-soft"
          @click="act(id => emit('setDueDate', id, store.todayKey))"
        >
          <span class="i-lucide-calendar text-fg-muted shrink-0 size-4" />
          <span>设为今天到期</span>
        </button>

        <button
          type="button"
          role="menuitem"
          data-testid="task-menu-due-tomorrow"
          class="text-xs px-2.5 py-2 text-left outline-none rounded-ylf-xs flex gap-2 w-full cursor-pointer items-center focus-visible:bg-bg-soft hover:bg-bg-soft"
          @click="act(id => emit('setDueDate', id, addDaysToKey(store.todayKey, 1)))"
        >
          <span class="i-lucide-calendar-plus text-fg-muted shrink-0 size-4" />
          <span>设为明天到期</span>
        </button>

        <button
          v-if="currentDueDate"
          type="button"
          role="menuitem"
          data-testid="task-menu-clear-due-date"
          class="text-xs px-2.5 py-2 text-left outline-none rounded-ylf-xs flex gap-2 w-full cursor-pointer items-center focus-visible:bg-bg-soft hover:bg-bg-soft"
          @click="act(id => emit('setDueDate', id, null))"
        >
          <span class="i-lucide-calendar-x text-fg-muted shrink-0 size-4" />
          <span>清除截止日期</span>
        </button>

        <div class="my-1 bg-border h-px" role="separator" />

        <button
          type="button"
          role="menuitem"
          data-testid="task-menu-move-list-trigger"
          aria-haspopup="menu"
          class="text-xs px-2.5 py-2 text-left outline-none rounded-ylf-xs flex gap-2 w-full cursor-pointer items-center focus-visible:bg-bg-soft hover:bg-bg-soft"
          @click="openMoveList"
        >
          <span class="i-lucide-folder-input text-fg-muted shrink-0 size-4" />
          <span class="flex-1">移动到清单</span>
          <span class="i-lucide-chevron-right text-fg-muted shrink-0 size-3.5" />
        </button>

        <div class="my-1 bg-border h-px" role="separator" />

        <button
          type="button"
          role="menuitem"
          data-testid="task-menu-multiselect"
          class="text-xs px-2.5 py-2 text-left outline-none rounded-ylf-xs flex gap-2 w-full cursor-pointer items-center focus-visible:bg-bg-soft hover:bg-bg-soft"
          @click="act(id => emit('enterMultiSelect', id))"
        >
          <span class="i-lucide-list-checks text-fg-muted shrink-0 size-4" />
          <span>多选待办</span>
        </button>

        <div class="my-1 bg-border h-px" role="separator" />

        <button
          type="button"
          role="menuitem"
          data-testid="task-menu-delete"
          class="text-xs text-danger-text px-2.5 py-2 text-left outline-none rounded-ylf-xs flex gap-2 w-full cursor-pointer items-center focus-visible:bg-danger-soft hover:bg-danger-soft"
          @click="act(id => emit('requestDelete', id))"
        >
          <span class="i-lucide-trash-2 shrink-0 size-4" />
          <span>删除待办</span>
        </button>
      </template>

      <template v-else>
        <button
          type="button"
          role="menuitem"
          class="text-xs px-2.5 py-2 text-left outline-none rounded-ylf-xs flex gap-2 w-full cursor-pointer items-center focus-visible:bg-bg-soft hover:bg-bg-soft"
          @click="backToRoot"
        >
          <span class="i-lucide-chevron-left text-fg-muted shrink-0 size-3.5" />
          <span class="font-medium">移动到清单</span>
        </button>

        <div class="my-1 bg-border h-px" role="separator" />

        <button
          type="button"
          role="menuitemradio"
          data-testid="task-menu-move-target-inbox"
          :aria-checked="currentListId === null"
          class="text-xs px-2.5 py-2 text-left outline-none rounded-ylf-xs flex gap-2 w-full cursor-pointer items-center focus-visible:bg-bg-soft hover:bg-bg-soft"
          @click="act(id => emit('moveToList', id, null))"
        >
          <span
            class="shrink-0 size-3.5"
            :class="currentListId === null ? 'i-lucide-check text-brand' : 'opacity-0'"
          />
          <span class="i-lucide-inbox text-fg-muted shrink-0 size-3.5" />
          <span class="flex-1 truncate">收集箱</span>
        </button>

        <button
          v-for="list in listOptions"
          :key="list.id"
          type="button"
          role="menuitemradio"
          :data-testid="`task-menu-move-target-${list.id}`"
          :aria-checked="currentListId === list.id"
          class="text-xs px-2.5 py-2 text-left outline-none rounded-ylf-xs flex gap-2 w-full cursor-pointer items-center focus-visible:bg-bg-soft hover:bg-bg-soft"
          @click="act(id => emit('moveToList', id, list.id))"
        >
          <span
            class="shrink-0 size-3.5"
            :class="currentListId === list.id ? 'i-lucide-check text-brand' : 'opacity-0'"
          />
          <span v-if="list.emoji" class="text-[13px] leading-none shrink-0" aria-hidden="true">{{ list.emoji }}</span>
          <span v-else class="i-lucide-list text-fg-muted shrink-0 size-3.5" />
          <span class="flex-1 truncate">{{ list.label }}</span>
        </button>
      </template>
    </div>
  </Teleport>
</template>
