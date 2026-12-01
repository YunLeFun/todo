<script setup lang="ts">
import type { TodoListItem } from './store'
import { ACCENT_STYLES, getListAccentTone } from './view-theme'

interface Props {
  list: TodoListItem
  active: boolean
  taskCount?: number
}

defineProps<Props>()

const emit = defineEmits<{
  select: [listId: string]
  edit: [list: TodoListItem]
  delete: [list: TodoListItem]
  dragstart: [event: DragEvent, listId: string]
  dragend: []
}>()
</script>

<template>
  <li
    draggable="true"
    class="group flex items-center relative"
    @dragstart="emit('dragstart', $event, list.id)"
    @dragend="emit('dragend')"
  >
    <button
      type="button"
      class="rounded-ylf-sm text-sm px-2.5 py-2 pr-16 flex gap-2.5 min-h-40px w-full cursor-pointer transition items-center"
      :class="active
        ? ACCENT_STYLES[getListAccentTone(list.id)].activeNavClass
        : 'text-fg hover:bg-bg-soft'"
      @click="emit('select', list.id)"
    >
      <span
        class="rounded-ylf-pill shrink-0 h-2 w-2"
        :class="ACCENT_STYLES[getListAccentTone(list.id)].dotClass"
      />
      <span class="text-left flex-1 truncate">{{ list.title }}</span>
    </button>

    <div class="flex gap-0.5 items-center right-1.5 absolute">
      <span
        v-if="taskCount"
        class="text-xs text-fg-muted px-1.5 tabular-nums group-hover:hidden"
      >
        {{ taskCount }}
      </span>
      <button
        type="button"
        aria-label="编辑清单"
        class="touch-visible rounded-ylf-2xs text-fg-muted opacity-0 grid h-7 w-7 cursor-pointer transition place-items-center hover:text-fg hover:bg-surface focus-visible:opacity-100 group-hover:opacity-100"
        @click.stop="emit('edit', list)"
      >
        <span class="i-lucide-pencil text-xs" />
      </button>
      <button
        type="button"
        aria-label="删除清单"
        class="touch-visible rounded-ylf-2xs text-fg-muted opacity-0 grid h-7 w-7 cursor-pointer transition place-items-center hover:text-danger-text hover:bg-danger-soft focus-visible:opacity-100 group-hover:opacity-100"
        @click.stop="emit('delete', list)"
      >
        <span class="i-lucide-trash-2 text-xs" />
      </button>
    </div>
  </li>
</template>
