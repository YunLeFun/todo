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

interface Props {
  listTitle: string
}

defineProps<Props>()

const emit = defineEmits<{
  confirm: []
}>()

const open = defineModel<boolean>('open', { required: true })
</script>

<template>
  <AlertDialogRoot v-model:open="open">
    <AlertDialogPortal>
      <AlertDialogOverlay class="bg-black/35 inset-0 fixed backdrop-blur-xs z-ylf-overlay" />
      <AlertDialogContent
        class="p-6 border border-border rounded-ylf-lg bg-surface max-w-400px w-[calc(100vw-2rem)] shadow-panel left-1/2 top-1/2 fixed z-ylf-modal focus:outline-none -translate-x-1/2 -translate-y-1/2"
      >
        <AlertDialogTitle class="text-base text-fg font-semibold">
          删除清单「{{ listTitle }}」？
        </AlertDialogTitle>
        <AlertDialogDescription class="text-sm text-fg-muted mt-1.5">
          删除操作会同步到云端（要求清单下暂无未删除的待办）。
        </AlertDialogDescription>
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
              class="text-sm text-fg-onAccent font-medium px-4 py-2 rounded-ylf-sm bg-danger cursor-pointer transition hover:bg-danger-hover"
              @click.capture="emit('confirm')"
            >
              确认删除
            </button>
          </AlertDialogAction>
        </div>
      </AlertDialogContent>
    </AlertDialogPortal>
  </AlertDialogRoot>
</template>
