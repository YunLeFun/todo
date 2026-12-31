<script setup lang="ts">
import { useResizeObserver } from '@vueuse/core'
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'

export type ChecklistRenameOutcome = 'saved' | 'unchanged' | 'conflict' | 'failed'

type CommitRenameFn = (
  nextName: string,
  baseVersion: number | null,
  expectedPrevDisplayName: string,
) => Promise<ChecklistRenameOutcome> | ChecklistRenameOutcome

interface Props {
  displayName: string
  isChecked: boolean
  canReorder: boolean
  canMoveUp?: boolean
  canMoveDown?: boolean
  itemTestId?: string
  handleTestId?: string
  inputTestId?: string
  variant?: 'personal' | 'shared'
  maxLength?: number
  resetToken?: number
  rowClass?: string | string[]
  setItemRef?: (el: unknown) => void
  onCommitRename: CommitRenameFn
  onStartEdit?: () => number | null | void
  onCancelEdit?: () => void
}

const props = withDefaults(defineProps<Props>(), {
  canMoveUp: false,
  canMoveDown: false,
  itemTestId: 'checklist-item',
  handleTestId: 'checklist-drag-handle',
  inputTestId: 'checklist-step-input',
  variant: 'personal',
  maxLength: 512,
  resetToken: 0,
  rowClass: '',
  setItemRef: undefined,
  onStartEdit: undefined,
  onCancelEdit: undefined,
})

const emit = defineEmits<{
  toggle: []
  moveUp: []
  moveDown: []
  remove: []
  dragStart: [event: DragEvent]
  dragOver: [event: DragEvent]
  drop: [event: DragEvent]
  dragEnd: []
  rowPointerDown: [event: PointerEvent]
  handlePointerDown: [event: PointerEvent]
  handleKeydown: [event: KeyboardEvent]
}>()

const draft = ref(props.displayName)
const isFocused = ref(false)
const isDirty = ref(false)
const isComposing = ref(false)
const validationError = ref<string | null>(null)
const contextMenu = ref<{ x: number, y: number } | null>(null)
const textareaEl = ref<HTMLTextAreaElement | null>(null)

let sessionHandled = false
let latestCommitRev = 0
let lastSubmittedRev = 0
let inFlightCount = 0
let lastSubmittedName: string | null = null
let activeCommitFn: CommitRenameFn | null = null
let activeCancelFn: (() => void) | null = null
let activeEditBaseVersion: number | null = null
let menuListenersAttached = false

function resizeTextarea() {
  const el = textareaEl.value
  if (!el)
    return
  el.style.height = 'auto'
  el.style.height = `${el.scrollHeight}px`
}

useResizeObserver(textareaEl, () => {
  resizeTextarea()
})

function closeContextMenu() {
  contextMenu.value = null
  detachMenuListeners()
}

function handleGlobalPointerDown(event: PointerEvent) {
  const target = event.target as HTMLElement | null
  if (target?.closest('[data-testid="checklist-context-menu"]'))
    return
  closeContextMenu()
}

function handleGlobalKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape')
    closeContextMenu()
}

function handleGlobalScroll() {
  closeContextMenu()
}

function attachMenuListeners() {
  if (menuListenersAttached || typeof window === 'undefined')
    return
  window.addEventListener('pointerdown', handleGlobalPointerDown, true)
  window.addEventListener('keydown', handleGlobalKeydown, true)
  window.addEventListener('scroll', handleGlobalScroll, true)
  menuListenersAttached = true
}

function detachMenuListeners() {
  if (!menuListenersAttached || typeof window === 'undefined')
    return
  window.removeEventListener('pointerdown', handleGlobalPointerDown, true)
  window.removeEventListener('keydown', handleGlobalKeydown, true)
  window.removeEventListener('scroll', handleGlobalScroll, true)
  menuListenersAttached = false
}

function handleContextMenu(event: MouseEvent) {
  const target = event.target as HTMLElement | null
  if (isFocused.value && target === textareaEl.value)
    return
  event.preventDefault()
  contextMenu.value = { x: event.clientX, y: event.clientY }
  attachMenuListeners()
}

function triggerMenuAction(action: 'moveUp' | 'moveDown' | 'remove') {
  closeContextMenu()
  if (action === 'moveUp')
    emit('moveUp')
  else if (action === 'moveDown')
    emit('moveDown')
  else
    emit('remove')
}

onMounted(() => {
  resizeTextarea()
})

watch(
  () => props.displayName,
  (next) => {
    if (!isDirty.value && inFlightCount === 0) {
      draft.value = next
      lastSubmittedName = null
      validationError.value = null
      void nextTick(resizeTextarea)
    }
  },
)

watch(
  () => props.resetToken,
  () => {
    isDirty.value = false
    lastSubmittedName = null
    lastSubmittedRev = 0
    validationError.value = null
    activeEditBaseVersion = null
    activeCommitFn = null
    activeCancelFn = null
    draft.value = props.displayName
    void nextTick(resizeTextarea)
  },
)

watch(draft, () => {
  void nextTick(resizeTextarea)
})

function isImeEvent(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229 || isComposing.value
}

function validateDraftLength(trimmed: string): boolean {
  const len = Array.from(trimmed).length
  if (len > props.maxLength) {
    validationError.value = `子步骤最多 ${props.maxLength} 个字符（当前 ${len}）`
    return false
  }
  validationError.value = null
  return true
}

function handleFocus() {
  isFocused.value = true
  sessionHandled = false
  closeContextMenu()
}

function handleInput() {
  if (!isDirty.value) {
    isDirty.value = true
    activeCommitFn = props.onCommitRename
    activeCancelFn = props.onCancelEdit ?? null
    const captured = props.onStartEdit?.()
    activeEditBaseVersion = typeof captured === 'number'
      ? captured
      : null
  }
  const len = Array.from(draft.value.trim()).length
  if (validationError.value && len <= props.maxLength)
    validationError.value = null
  resizeTextarea()
}

function commitDraft(): boolean {
  if (!isDirty.value)
    return true

  const trimmed = draft.value.trim()
  const cancelFn = activeCancelFn ?? props.onCancelEdit
  const commitFn = activeCommitFn ?? props.onCommitRename
  const baseVersion = activeEditBaseVersion

  if (!trimmed) {
    isDirty.value = false
    validationError.value = null
    draft.value = lastSubmittedName ?? props.displayName
    activeCommitFn = null
    activeCancelFn = null
    activeEditBaseVersion = null
    cancelFn?.()
    void nextTick(resizeTextarea)
    return true
  }

  if (!validateDraftLength(trimmed))
    return false

  const baseline = lastSubmittedName ?? props.displayName
  if (trimmed === baseline) {
    isDirty.value = false
    validationError.value = null
    draft.value = trimmed
    activeCommitFn = null
    activeCancelFn = null
    activeEditBaseVersion = null
    cancelFn?.()
    void nextTick(resizeTextarea)
    return true
  }

  isDirty.value = false
  validationError.value = null
  draft.value = trimmed
  activeCommitFn = null
  activeCancelFn = null
  activeEditBaseVersion = null
  const rev = ++latestCommitRev
  lastSubmittedRev = rev
  inFlightCount += 1
  lastSubmittedName = trimmed

  void (async () => {
    let outcome: ChecklistRenameOutcome = 'failed'
    try {
      outcome = await commitFn(trimmed, baseVersion, baseline)
    }
    catch {
      outcome = 'failed'
    }
    finally {
      inFlightCount = Math.max(0, inFlightCount - 1)
    }

    if (outcome === 'failed') {
      if (rev === lastSubmittedRev)
        lastSubmittedName = null
      if (rev === latestCommitRev && !isDirty.value) {
        draft.value = props.displayName
        void nextTick(resizeTextarea)
      }
      return
    }
    if (outcome === 'conflict') {
      if (rev === lastSubmittedRev)
        lastSubmittedName = null
      return
    }
    if (rev === lastSubmittedRev)
      lastSubmittedName = null
    if (inFlightCount === 0 && !isDirty.value) {
      draft.value = props.displayName
      void nextTick(resizeTextarea)
    }
  })()

  return true
}

function handleBlur() {
  isFocused.value = false
  if (sessionHandled) {
    sessionHandled = false
    return
  }
  commitDraft()
}

function handleKeydown(event: KeyboardEvent) {
  if (event.key === 'Enter') {
    if (isImeEvent(event))
      return
    event.preventDefault()
    if (commitDraft()) {
      sessionHandled = true
      textareaEl.value?.blur()
    }
    return
  }
  if (event.key === 'Escape') {
    if (isImeEvent(event)) {
      event.stopPropagation()
      return
    }
    event.stopPropagation()
    event.preventDefault()
    sessionHandled = true
    const cancelFn = activeCancelFn ?? props.onCancelEdit
    isDirty.value = false
    validationError.value = null
    activeCommitFn = null
    activeCancelFn = null
    activeEditBaseVersion = null
    draft.value = lastSubmittedName ?? props.displayName
    cancelFn?.()
    textareaEl.value?.blur()
    void nextTick(resizeTextarea)
  }
}

onBeforeUnmount(() => {
  detachMenuListeners()
  if (isDirty.value && !sessionHandled) {
    sessionHandled = true
    commitDraft()
  }
})
</script>

<template>
  <li
    :ref="(el) => setItemRef?.(el)"
    :data-testid="itemTestId"
    :draggable="(canReorder && !isFocused) || undefined"
    class="group flex flex-col transition-opacity"
    :class="[
      variant === 'shared'
        ? 'text-xs'
        : 'py-1.5',
      rowClass,
    ]"
    @dragstart="canReorder && !isFocused && emit('dragStart', $event)"
    @dragover="canReorder && emit('dragOver', $event)"
    @drop="canReorder && emit('drop', $event)"
    @dragend="emit('dragEnd')"
    @pointerdown="canReorder && !isFocused && emit('rowPointerDown', $event)"
    @contextmenu="handleContextMenu"
  >
    <div
      class="flex items-start relative"
      :class="variant === 'shared' ? 'gap-1.5' : 'gap-2'"
    >
      <button
        v-if="canReorder"
        type="button"
        :data-testid="handleTestId"
        aria-label="拖动调整步骤顺序，或按上下方向键移动"
        title="拖动排序（或按 ↑/↓ 移动）"
        class="text-fg-subtle/70 mt-0.5 rounded-ylf-2xs shrink-0 grid cursor-grab transition place-items-center sr-only touch-none focus-visible:text-brand hover:text-fg focus-visible:outline-none hover:bg-fg/5 active:cursor-grabbing focus-visible:ring-2 focus-visible:ring-brand/30 focus-visible:not-sr-only"
        :class="variant === 'shared' ? 'h-5 w-4' : 'h-6 w-4.5'"
        @pointerdown="emit('handlePointerDown', $event)"
        @keydown="emit('handleKeydown', $event)"
      >
        <span class="i-lucide-grip-vertical" :class="variant === 'shared' ? 'size-3' : 'size-3.5'" />
      </button>

      <button
        v-if="variant === 'personal'"
        type="button"
        role="checkbox"
        :aria-checked="isChecked"
        :aria-label="`切换子步骤 ${displayName}`"
        class="group/check mt-0.5 rounded-ylf-pill shrink-0 grid h-6.5 w-6.5 cursor-pointer transition-transform place-items-center -m-1 active:scale-90"
        @click="emit('toggle')"
      >
        <span
          class="border-[1.5px] rounded-ylf-pill grid size-4.5 transition-colors place-items-center"
          :class="isChecked
            ? 'border-brand bg-brand text-fg-onAccent'
            : 'border-border-strong bg-transparent group-hover/check:border-brand'"
        >
          <span v-if="isChecked" class="i-lucide-check size-2.5" />
        </span>
      </button>
      <input
        v-else
        type="checkbox"
        :checked="isChecked"
        :aria-label="`切换子步骤 ${displayName}`"
        class="mt-0.5 accent-brand shrink-0 cursor-pointer"
        @change="emit('toggle')"
      >

      <textarea
        ref="textareaEl"
        v-model="draft"
        rows="1"
        :data-testid="inputTestId"
        aria-label="子步骤名称"
        class="leading-snug px-1 py-0.5 outline-none rounded-ylf-2xs bg-transparent flex-1 min-w-0 resize-none break-words transition-colors overflow-hidden focus-visible:bg-[var(--todo-well-bg)] focus-visible:ring-2 focus-visible:ring-brand/30"
        :class="[
          variant === 'shared' ? 'text-xs' : 'text-[13.5px]',
          isChecked && !isFocused
            ? 'text-fg-subtle line-through decoration-fg-subtle/50'
            : 'text-fg',
        ]"
        @focus="handleFocus"
        @input="handleInput"
        @blur="handleBlur"
        @compositionstart="isComposing = true"
        @compositionend="isComposing = false"
        @keydown="handleKeydown"
      />

      <div
        class="flex shrink-0 transition-opacity duration-120 items-center [@media(hover:hover)]:px-1 [@media(hover:hover)]:py-0.5 [@media(hover:hover)]:border [@media(hover:hover)]:border-border/70 [@media(hover:hover)]:rounded-ylf-pill [@media(hover:hover)]:bg-surface/95 [@media(hover:hover)]:shadow-xs [@media(hover:hover)]:right-0 [@media(hover:hover)]:top-0 [@media(hover:hover)]:absolute [@media(hover:hover)]:z-10 [@media(hover:hover)]:backdrop-blur-xs"
        :class="[
          isFocused
            ? '[@media(hover:hover)]:hidden'
            : '[@media(hover:hover)]:opacity-0 [@media(hover:hover)]:pointer-events-none [@media(hover:hover)]:group-hover:opacity-100 [@media(hover:hover)]:group-hover:pointer-events-auto [@media(hover:hover)]:focus-within:opacity-100 [@media(hover:hover)]:focus-within:pointer-events-auto',
        ]"
      >
        <button
          v-if="canReorder"
          type="button"
          aria-label="上移子步骤"
          title="上移子步骤"
          :disabled="!canMoveUp"
          class="text-fg-subtle rounded-ylf-2xs shrink-0 grid cursor-pointer transition place-items-center hover:text-fg hover:bg-fg/5 disabled:opacity-30 disabled:cursor-default"
          :class="variant === 'shared' ? 'h-5 w-5' : 'h-6 w-6'"
          @click="emit('moveUp')"
        >
          <span class="i-lucide-chevron-up" :class="variant === 'shared' ? 'size-3' : 'size-3.5'" />
        </button>
        <button
          v-if="canReorder"
          type="button"
          aria-label="下移子步骤"
          title="下移子步骤"
          :disabled="!canMoveDown"
          class="text-fg-subtle rounded-ylf-2xs shrink-0 grid cursor-pointer transition place-items-center hover:text-fg hover:bg-fg/5 disabled:opacity-30 disabled:cursor-default"
          :class="variant === 'shared' ? 'h-5 w-5' : 'h-6 w-6'"
          @click="emit('moveDown')"
        >
          <span class="i-lucide-chevron-down" :class="variant === 'shared' ? 'size-3' : 'size-3.5'" />
        </button>
        <button
          type="button"
          aria-label="删除子步骤"
          title="删除子步骤"
          class="text-fg-subtle rounded-ylf-2xs shrink-0 grid cursor-pointer transition place-items-center [@media(hover:hover)]:hover:text-danger-text [@media(hover:hover)]:hover:bg-danger-soft"
          :class="variant === 'shared' ? 'h-5 w-5' : 'h-6 w-6'"
          @click="emit('remove')"
        >
          <span class="i-lucide-x" :class="variant === 'shared' ? 'size-3' : 'size-3.5'" />
        </button>
      </div>
    </div>

    <p
      v-if="validationError"
      role="alert"
      class="text-[11px] text-danger-text pl-7 pt-0.5"
    >
      {{ validationError }}
    </p>

    <Teleport to="body">
      <div
        v-if="contextMenu"
        role="menu"
        data-testid="checklist-context-menu"
        class="p-1 border border-border rounded-ylf-sm bg-surface min-w-32 shadow-lg fixed z-50"
        :style="{ left: `${contextMenu.x}px`, top: `${contextMenu.y}px` }"
        @click.stop
      >
        <button
          v-if="canReorder"
          type="button"
          role="menuitem"
          :disabled="!canMoveUp"
          class="text-xs text-fg px-2.5 py-1.5 rounded-ylf-2xs flex gap-2 w-full cursor-pointer items-center hover:bg-fg/5 disabled:opacity-40 disabled:cursor-default"
          @click="triggerMenuAction('moveUp')"
        >
          <span class="i-lucide-arrow-up size-3.5" />
          <span>上移步骤</span>
        </button>
        <button
          v-if="canReorder"
          type="button"
          role="menuitem"
          :disabled="!canMoveDown"
          class="text-xs text-fg px-2.5 py-1.5 rounded-ylf-2xs flex gap-2 w-full cursor-pointer items-center hover:bg-fg/5 disabled:opacity-40 disabled:cursor-default"
          @click="triggerMenuAction('moveDown')"
        >
          <span class="i-lucide-arrow-down size-3.5" />
          <span>下移步骤</span>
        </button>
        <div v-if="canReorder" class="my-1 bg-border/60 h-px" />
        <button
          type="button"
          role="menuitem"
          class="text-xs text-danger-text px-2.5 py-1.5 rounded-ylf-2xs flex gap-2 w-full cursor-pointer items-center hover:bg-danger-soft"
          @click="triggerMenuAction('remove')"
        >
          <span class="i-lucide-trash-2 size-3.5" />
          <span>删除子步骤</span>
        </button>
      </div>
    </Teleport>
  </li>
</template>
