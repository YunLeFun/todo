<script setup lang="ts">
import type { TodoListItem } from './store'
import {
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuRoot,
  DropdownMenuTrigger,
} from 'reka-ui'
import { computed } from 'vue'
import { parseListTitle } from './list-title'

interface Props {
  list: TodoListItem
  active: boolean
  taskCount?: number
  shareActionLabel?: string
}

const props = withDefaults(defineProps<Props>(), {
  shareActionLabel: '复制为共享清单',
})

const emit = defineEmits<{
  select: [listId: string]
  edit: [list: TodoListItem]
  copyToShared: [list: TodoListItem]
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
      class="text-sm px-2.5 pr-10 rounded-ylf-sm flex gap-2.5 h-9 w-full cursor-pointer transition items-center [@media(hover:none)]:pr-14 group-has-[:focus-visible]:pr-16 max-md:min-h-11 [@media(hover:hover)]:group-hover:pr-16"
      :class="active
        ? 'bg-fg/7 text-fg font-medium dark:bg-white/9'
        : 'text-fg [@media(hover:hover)]:hover:bg-fg/[4.5%] dark:[@media(hover:hover)]:hover:bg-white/5'"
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

      <DropdownMenuRoot>
        <DropdownMenuTrigger as-child>
          <button
            type="button"
            aria-label="清单更多操作"
            class="text-fg-muted rounded-ylf-2xs h-7 w-7 hidden cursor-pointer transition place-items-center active:bg-fg/8 [@media(hover:none)]:grid"
            @click.stop
          >
            <span class="i-lucide-more-horizontal size-4" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuPortal>
          <DropdownMenuContent
            align="end"
            :side-offset="4"
            class="p-1 border border-border rounded-ylf bg-surface min-w-128px shadow-panel z-ylf-popover"
          >
            <DropdownMenuItem
              class="text-xs text-fg px-2.5 py-2 outline-none rounded-ylf-xs flex gap-2 cursor-pointer items-center data-[highlighted]:text-brand data-[highlighted]:bg-brand-soft"
              @select="emit('copyToShared', list)"
            >
              <span class="i-lucide-users size-3.5" />
              <span>{{ shareActionLabel }}</span>
            </DropdownMenuItem>
            <DropdownMenuItem
              class="text-xs text-fg px-2.5 py-2 outline-none rounded-ylf-xs flex gap-2 cursor-pointer items-center data-[highlighted]:text-brand data-[highlighted]:bg-brand-soft"
              @select="emit('edit', list)"
            >
              <span class="i-lucide-pencil size-3.5" />
              <span>编辑清单</span>
            </DropdownMenuItem>
            <DropdownMenuItem
              class="text-xs text-danger-text px-2.5 py-2 outline-none rounded-ylf-xs flex gap-2 cursor-pointer items-center data-[highlighted]:bg-danger-soft"
              @select="emit('delete', list)"
            >
              <span class="i-lucide-trash-2 size-3.5" />
              <span>删除清单</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenuPortal>
      </DropdownMenuRoot>
    </div>
  </li>
</template>
