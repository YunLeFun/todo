<script setup lang="ts">
import type { SidebarOverflowMenuItem } from './SidebarOverflowMenu.vue'
import type { TodoListItem } from './store'
import { computed } from 'vue'
import { parseListTitle } from './list-title'
import SidebarOverflowMenu from './SidebarOverflowMenu.vue'

interface Props {
  list: TodoListItem
  active: boolean
  taskCount?: number
  shareActionLabel?: string
  dropTargetActive?: boolean
  canMoveUp?: boolean
  canMoveDown?: boolean
}

const props = withDefaults(defineProps<Props>(), {
  shareActionLabel: '复制为共享清单',
  dropTargetActive: false,
})

const emit = defineEmits<{
  move: [direction: 'up' | 'down']
  moveOut: [list: TodoListItem]
  select: [listId: string]
  edit: [list: TodoListItem]
  copyToShared: [list: TodoListItem]
  delete: [list: TodoListItem]
  dragstart: [event: DragEvent, listId: string]
  dragend: []
  taskDragover: [event: DragEvent, listId: string]
  taskDragleave: [listId: string]
  taskDrop: [event: DragEvent, listId: string]
}>()

const parsedTitle = computed(() => parseListTitle(props.list.title))
const overflowItems = computed<SidebarOverflowMenuItem[]>(() => [
  ...(props.canMoveUp
    ? [
        { id: 'up', label: '上移清单', icon: 'i-lucide-arrow-up' },
      ]
    : []),
  ...(props.canMoveDown
    ? [
        { id: 'down', label: '下移清单', icon: 'i-lucide-arrow-down' },
      ]
    : []),
  ...(props.list.group
    ? [
        { id: 'out', label: '移出分组', icon: 'i-lucide-folder-output' },
      ]
    : []),
  { id: 'copyToShared', label: props.shareActionLabel, icon: 'i-lucide-users' },
  { id: 'edit', label: '编辑清单', icon: 'i-lucide-pencil' },
  {
    id: 'delete',
    label: '删除清单',
    icon: 'i-lucide-trash-2',
    danger: true,
  },
])

function handleOverflowSelect(actionId: string) {
  if (actionId === 'up' || actionId === 'down')
    emit('move', actionId)
  else if (actionId === 'out')
    emit('moveOut', props.list)
  else if (actionId === 'copyToShared')
    emit('copyToShared', props.list)
  else if (actionId === 'edit')
    emit('edit', props.list)
  else if (actionId === 'delete')
    emit('delete', props.list)
}
</script>

<template>
  <li
    draggable="true"
    :data-list-drop-target="list.id"
    class="group rounded-ylf-sm flex transition-colors items-center relative"
    :class="dropTargetActive ? 'bg-brand-soft/75 ring-1 ring-brand/50' : ''"
    @dragstart="emit('dragstart', $event, list.id)"
    @dragend="emit('dragend')"
    @dragover="emit('taskDragover', $event, list.id)"
    @dragleave="emit('taskDragleave', list.id)"
    @drop="emit('taskDrop', $event, list.id)"
  >
    <span data-reorder-handle aria-hidden="true" @click.stop>
      <span class="i-lucide-grip-vertical size-4" />
    </span>
    <button
      type="button"
      class="text-sm px-2.5 pr-10 rounded-ylf-sm flex gap-2.5 h-9 w-full cursor-pointer transition items-center [@media(hover:none)]:pr-14 group-has-[:focus-visible]:pr-16 max-md:min-h-11 [@media(hover:hover)]:group-hover:pr-16"
      :class="active
        ? 'bg-fg/7 text-fg font-medium dark:bg-white/9'
        : 'text-fg [@media(hover:hover)]:hover:bg-fg/[4.5%] dark:[@media(hover:hover)]:hover:bg-white/5'"
      aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown Alt+ArrowLeft"
      @click="emit('select', list.id)"
    >
      <span class="shrink-0 grid h-5 w-5 place-items-center">
        <span
          v-if="parsedTitle.emoji"
          class="text-[15px] leading-none"
          aria-hidden="true"
        >
          {{ parsedTitle.emoji }}
        </span>
        <span
          v-else
          class="i-lucide-list size-4 transition-colors"
          :class="active ? 'text-brand' : 'text-fg-muted [@media(hover:hover)]:group-hover:text-fg'"
        />
      </span>
      <span class="text-left flex-1 truncate">{{ parsedTitle.label }}</span>
    </button>

    <div class="flex gap-0.5 items-center right-1.5 absolute">
      <span
        v-if="taskCount"
        class="text-xs pr-1 tabular-nums group-has-[:focus-visible]:hidden [@media(hover:hover)]:group-hover:hidden"
        :class="active ? 'text-fg-muted' : 'text-fg-subtle'"
      >
        {{ taskCount }}
      </span>
      <div class="gap-0.5 hidden items-center group-has-[:focus-visible]:flex [@media(hover:hover)]:group-hover:flex">
        <button
          type="button"
          aria-label="编辑清单"
          class="text-fg-muted rounded-ylf-2xs grid h-7 w-7 cursor-pointer transition place-items-center hover:text-fg hover:bg-fg/5"
          @click.stop="emit('edit', list)"
        >
          <span class="i-lucide-pencil size-3.5" />
        </button>
        <button
          type="button"
          aria-label="删除清单"
          class="text-fg-muted rounded-ylf-2xs grid h-7 w-7 cursor-pointer transition place-items-center hover:text-danger-text hover:bg-danger-soft"
          @click.stop="emit('delete', list)"
        >
          <span class="i-lucide-trash-2 size-3.5" />
        </button>
      </div>

      <SidebarOverflowMenu
        menu-label="清单更多操作"
        :items="overflowItems"
        @select="handleOverflowSelect"
      />
    </div>
  </li>
</template>
