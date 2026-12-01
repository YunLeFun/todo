<script setup lang="ts">
import type { TodoListItem } from './store'
import { computed } from 'vue'
import { parseListTitle } from './list-title'

interface Props {
  list: TodoListItem
  active: boolean
  taskCount?: number
}

const props = defineProps<Props>()

const emit = defineEmits<{
  select: [listId: string]
  edit: [list: TodoListItem]
  delete: [list: TodoListItem]
  dragstart: [event: DragEvent, listId: string]
  dragend: []
}>()

const parsedTitle = computed(() => parseListTitle(props.list.title))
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
      class="text-sm px-2.5 pr-16 rounded-ylf-sm flex gap-2.5 h-9 w-full cursor-pointer transition items-center max-md:min-h-11"
      :class="active
        ? 'bg-surface text-fg font-medium shadow-soft-sm ring-1 ring-border/60 dark:bg-surface-raised dark:ring-border'
        : 'text-fg hover:bg-fg/5'"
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
          :class="active ? 'text-brand' : 'text-fg-muted group-hover:text-fg'"
        />
      </span>
      <span class="text-left flex-1 truncate">{{ parsedTitle.label }}</span>
    </button>

    <div class="flex gap-0.5 items-center right-1.5 absolute">
      <span
        v-if="taskCount"
        class="text-xs pr-1 tabular-nums group-focus-within:hidden group-hover:hidden"
        :class="active ? 'text-fg-muted' : 'text-fg-subtle'"
      >
        {{ taskCount }}
      </span>
      <div class="gap-0.5 hidden items-center [@media(hover:none)]:flex group-focus-within:flex group-hover:flex">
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
    </div>
  </li>
</template>
