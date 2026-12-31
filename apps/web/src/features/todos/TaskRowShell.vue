<script setup lang="ts">
import { computed } from 'vue'
import { getTagColorStyle } from '@/features/sync'
import TaskCheckbox from './TaskCheckbox.vue'
import TaskStarButton from './TaskStarButton.vue'

interface Props {
  taskId: string
  dataAttr?: 'personal' | 'shared'
  title: string
  completed: boolean
  important: boolean
  selected: boolean
  keyboardFocused?: boolean
  lingeringCompleted?: boolean
  disabled?: boolean
  allowCheckWhileDisabled?: boolean
  canDelete?: boolean
  hasMoreMenu?: boolean
  draggable?: boolean
  showReorderHandle?: boolean
  dragging?: boolean
  dropIndicator?: 'before' | 'after' | null
  checkAriaLabel?: string
  tags?: string[]
  showMeta?: boolean
  selectionMode?: boolean
  multiSelected?: boolean
}

const props = withDefaults(defineProps<Props>(), {
  dataAttr: 'personal',
  keyboardFocused: false,
  lingeringCompleted: false,
  disabled: false,
  allowCheckWhileDisabled: false,
  canDelete: false,
  hasMoreMenu: false,
  draggable: false,
  showReorderHandle: false,
  dragging: false,
  dropIndicator: null,
  checkAriaLabel: '切换待办完成状态',
  tags: () => [],
  showMeta: true,
  selectionMode: false,
  multiSelected: false,
})

const emit = defineEmits<{
  select: [taskId: string]
  toggleSelect: [taskId: string, event: MouseEvent]
  toggleComplete: [taskId: string]
  toggleImportant: [taskId: string]
  selectTag: [tag: string]
  requestDelete: [taskId: string]
  contextMenu: [taskId: string, event: MouseEvent]
  openMoreMenu: [taskId: string, event: MouseEvent]
  dragStart: [taskId: string, event: DragEvent]
  dragOver: [taskId: string, event: DragEvent]
  dropTask: [taskId: string, event: DragEvent]
  dragEnd: []
}>()

function handleRowClick(event: MouseEvent) {
  if (props.selectionMode) {
    emit('toggleSelect', props.taskId, event)
    return
  }
  emit('select', props.taskId)
}

const isVisuallyCompleted = computed(() => props.completed || props.lingeringCompleted)
const visibleTags = computed(() => props.tags.slice(0, 3).map(tag => ({
  tag,
  color: getTagColorStyle(tag),
})))
const overflowTagCount = computed(() => Math.max(0, props.tags.length - 3))
</script>

<template>
  <div
    role="button"
    tabindex="0"
    :draggable="(!selectionMode && draggable) || undefined"
    :data-task-id="dataAttr === 'personal' ? taskId : undefined"
    :data-shared-task-id="dataAttr === 'shared' ? taskId : undefined"
    :aria-current="selectionMode ? (multiSelected ? 'true' : undefined) : (selected ? 'true' : undefined)"
    :aria-pressed="selectionMode ? multiSelected : undefined"
    class="todo-task-row todo-row-virtual group px-3 py-2.5 rounded-ylf-sm flex gap-3 min-h-44px cursor-pointer transition-[background-color,opacity] items-start relative"
    :class="[
      selectionMode && multiSelected
        ? 'bg-brand-soft/65 ring-1 ring-brand/40'
        : selected && !selectionMode
          ? 'bg-fg/6 dark:bg-white/9'
          : keyboardFocused
            ? 'bg-fg/4 dark:bg-white/5'
            : '[@media(hover:hover)]:hover:bg-fg/[3.5%] dark:[@media(hover:hover)]:hover:bg-white/4',
      lingeringCompleted ? 'opacity-65' : '',
      dragging ? 'opacity-45' : '',
    ]"
    @click="handleRowClick"
    @keydown.enter.self="selectionMode ? emit('toggleSelect', taskId, $event as unknown as MouseEvent) : emit('select', taskId)"
    @keydown.space.self="selectionMode && ($event.preventDefault(), emit('toggleSelect', taskId, $event as unknown as MouseEvent))"
    @contextmenu="!selectionMode && hasMoreMenu && emit('contextMenu', taskId, $event)"
    @dragstart="!selectionMode && draggable && emit('dragStart', taskId, $event)"
    @dragover="!selectionMode && draggable && emit('dragOver', taskId, $event)"
    @drop="!selectionMode && draggable && emit('dropTask', taskId, $event)"
    @dragend="!selectionMode && draggable && emit('dragEnd')"
  >
    <span
      v-if="dropIndicator === 'before'"
      aria-hidden="true"
      class="rounded-full bg-brand h-0.5 pointer-events-none left-2 right-2 top-0 absolute z-1"
    />
    <span
      v-else-if="dropIndicator === 'after'"
      aria-hidden="true"
      class="rounded-full bg-brand h-0.5 pointer-events-none bottom-0 left-2 right-2 absolute z-1"
    />
    <span
      v-if="!selectionMode && showReorderHandle"
      aria-hidden="true"
      class="i-lucide-grip-vertical text-fg-subtle opacity-0 size-3.5 pointer-events-none transition-opacity left-0.5 top-3.5 absolute [@media(hover:hover)]:group-hover:opacity-70"
    />

    <span
      v-if="selectionMode"
      data-testid="task-multiselect-checkbox"
      aria-hidden="true"
      class="mt-0.5 rounded-full shrink-0 grid h-5 w-5 transition place-items-center"
      :class="multiSelected
        ? 'bg-brand text-fg-onAccent'
        : 'border border-border-strong bg-surface'"
    >
      <span v-if="multiSelected" class="i-lucide-check size-3" />
    </span>

    <TaskCheckbox
      v-else
      :checked="isVisuallyCompleted"
      :disabled="disabled && !allowCheckWhileDisabled"
      :label="checkAriaLabel"
      @toggle="emit('toggleComplete', taskId)"
    />

    <div class="flex-1 min-w-0">
      <p
        class="text-[14.5px] leading-[1.45] font-normal break-words transition-colors"
        :class="isVisuallyCompleted ? 'text-fg-subtle line-through decoration-fg-subtle/50' : 'text-fg'"
      >
        {{ title }}
      </p>

      <div
        v-if="showMeta && $slots.meta"
        class="todo-meta-strip text-xs text-fg-muted mt-1 flex flex-wrap gap-x-2 gap-y-0.5 items-center"
      >
        <slot name="meta" />
      </div>

      <div
        v-if="visibleTags.length > 0"
        class="mt-1.5 flex flex-wrap gap-1.5 items-center"
      >
        <button
          v-for="{ tag, color } in visibleTags"
          :key="tag"
          type="button"
          class="text-[11px] px-2 py-0.5 border rounded-ylf-pill inline-flex shrink-0 gap-1.5 max-w-120px cursor-pointer transition items-center hover:opacity-85"
          :class="color.pill"
          @click.stop="emit('selectTag', tag)"
        >
          <span class="rounded-full shrink-0 h-1.5 w-1.5" :class="color.dot" aria-hidden="true" />
          <span class="truncate">{{ tag }}</span>
        </button>
        <span
          v-if="overflowTagCount > 0"
          class="text-[11px] text-fg-subtle shrink-0 tabular-nums"
        >
          +{{ overflowTagCount }}
        </span>
      </div>

      <slot name="extra" />
    </div>

    <div v-if="!selectionMode" class="flex shrink-0 gap-0.5 items-center">
      <button
        v-if="hasMoreMenu"
        type="button"
        data-testid="task-more-button"
        aria-label="更多操作"
        title="更多操作"
        aria-haspopup="menu"
        :disabled="disabled"
        class="touch-visible text-fg-subtle rounded-ylf-xs opacity-0 shrink-0 grid h-8 w-8 cursor-pointer transition place-items-center disabled:opacity-40 focus-visible:opacity-100 [@media(hover:hover)]:hover:text-fg [@media(hover:hover)]:hover:bg-fg/6 [@media(hover:hover)]:group-hover:opacity-100"
        @click.stop="emit('openMoreMenu', taskId, $event)"
      >
        <span class="i-lucide-more-horizontal size-3.5" />
      </button>

      <button
        v-if="canDelete"
        type="button"
        aria-label="删除待办"
        title="删除待办"
        :disabled="disabled"
        class="touch-visible text-fg-subtle rounded-ylf-xs opacity-0 shrink-0 grid h-8 w-8 cursor-pointer transition place-items-center disabled:opacity-40 focus-visible:opacity-100 [@media(hover:hover)]:hover:text-danger-text [@media(hover:hover)]:hover:bg-danger-soft/75 [@media(hover:hover)]:group-hover:opacity-100"
        @click.stop="emit('requestDelete', taskId)"
      >
        <span class="i-lucide-trash-2 size-3.5" />
      </button>

      <TaskStarButton
        :important="important"
        :disabled="disabled"
        @toggle="emit('toggleImportant', taskId)"
      />
    </div>
  </div>
</template>
