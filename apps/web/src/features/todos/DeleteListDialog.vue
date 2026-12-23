<script setup lang="ts">
import {
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogOverlay,
  AlertDialogPortal,
  AlertDialogRoot,
  AlertDialogTitle,
} from 'reka-ui'
import { ref, watch } from 'vue'

interface Props {
  listTitle: string
  taskCount?: number
}

defineProps<Props>()

const emit = defineEmits<{
  confirm: [mode: 'move' | 'delete']
}>()

const open = defineModel<boolean>('open', { required: true })
const mode = ref<'move' | 'delete'>('move')

watch(open, (val) => {
  if (val)
    mode.value = 'move'
})
</script>

<template>
  <AlertDialogRoot v-model:open="open">
    <AlertDialogPortal>
      <AlertDialogOverlay class="bg-black/35 inset-0 fixed backdrop-blur-xs z-ylf-overlay" />
      <AlertDialogContent
        data-testid="delete-list-dialog"
        class="p-6 border border-border rounded-ylf-lg bg-surface max-w-440px w-[calc(100vw-2rem)] shadow-panel left-1/2 top-1/2 fixed z-ylf-modal focus:outline-none -translate-x-1/2 -translate-y-1/2"
      >
        <AlertDialogTitle class="text-base text-fg font-semibold">
          删除清单「{{ listTitle }}」？
        </AlertDialogTitle>
        <AlertDialogDescription class="text-sm text-fg-muted mt-1.5">
          {{ (taskCount ?? 0) > 0
            ? `该清单下还有 ${taskCount} 条待办（含已完成），请选择处理方式：`
            : '删除操作会同步到云端，确认后无法恢复该清单。' }}
        </AlertDialogDescription>

        <div v-if="(taskCount ?? 0) > 0" class="mt-4 space-y-2.5">
          <label
            data-testid="delete-list-option-move"
            class="p-3 border rounded-ylf-sm flex gap-3 cursor-pointer transition items-start"
            :class="mode === 'move' ? 'border-brand/55 bg-brand-soft/45' : 'border-border bg-surface hover:bg-bg-soft'"
          >
            <input
              v-model="mode"
              type="radio"
              value="move"
              class="mt-0.5 accent-brand"
            >
            <span class="flex-1 min-w-0">
              <span class="text-sm text-fg font-medium block">仅删除清单（待办移至收集箱）</span>
              <span class="text-xs text-fg-muted mt-0.5 block">保留所有待办，自动移回「收集箱」并同步到云端。</span>
            </span>
          </label>

          <label
            data-testid="delete-list-option-delete"
            class="p-3 border rounded-ylf-sm flex gap-3 cursor-pointer transition items-start"
            :class="mode === 'delete' ? 'border-danger/60 bg-danger-soft/55' : 'border-border bg-surface hover:bg-bg-soft'"
          >
            <input
              v-model="mode"
              type="radio"
              value="delete"
              class="mt-0.5 accent-danger"
            >
            <span class="flex-1 min-w-0">
              <span class="text-sm text-danger-text font-medium block">同时删除清单与这 {{ taskCount }} 条待办</span>
              <span class="text-xs text-fg-muted mt-0.5 block">清单内的所有待办（含已完成）将被永久删除并同步到云端，无法恢复。</span>
            </span>
          </label>
        </div>

        <div class="mt-5 flex gap-2 justify-end">
          <AlertDialogCancel as-child>
            <button
              type="button"
              class="text-sm text-fg-muted px-3.5 py-2 border border-border rounded-ylf-sm bg-surface cursor-pointer transition hover:bg-bg-soft"
            >
              取消
            </button>
          </AlertDialogCancel>
          <AlertDialogAction as-child>
            <button
              type="button"
              data-testid="delete-list-confirm"
              class="text-sm text-fg-onAccent font-medium px-4 py-2 rounded-ylf-sm bg-danger cursor-pointer transition hover:bg-danger-hover"
              @click.capture="emit('confirm', (taskCount ?? 0) > 0 ? mode : 'move')"
            >
              {{ (taskCount ?? 0) > 0 && mode === 'delete' ? '确认删除全部' : '确认删除' }}
            </button>
          </AlertDialogAction>
        </div>
      </AlertDialogContent>
    </AlertDialogPortal>
  </AlertDialogRoot>
</template>
