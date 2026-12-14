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
import { computed } from 'vue'

interface Props {
  listCount: number
  taskCount: number
}

const props = defineProps<Props>()

const emit = defineEmits<{
  confirm: []
}>()

const open = defineModel<boolean>('open', { required: true })

const summaryText = computed(() => {
  if (props.listCount > 0 && props.taskCount > 0)
    return `${props.listCount} 个清单和 ${props.taskCount} 条待办`
  if (props.taskCount > 0)
    return `${props.taskCount} 条待办`
  if (props.listCount > 0)
    return `${props.listCount} 个清单`
  return '离线数据'
})
</script>

<template>
  <AlertDialogRoot v-model:open="open">
    <AlertDialogPortal>
      <AlertDialogOverlay class="bg-black/35 inset-0 fixed backdrop-blur-xs z-ylf-overlay" />
      <AlertDialogContent
        class="p-6 border border-border rounded-ylf-lg bg-surface max-w-420px w-[calc(100vw-2rem)] shadow-panel left-1/2 top-1/2 fixed z-ylf-modal focus:outline-none -translate-x-1/2 -translate-y-1/2"
      >
        <AlertDialogTitle class="text-base text-fg font-semibold">
          导入本机离线数据？
        </AlertDialogTitle>
        <AlertDialogDescription class="text-sm text-fg-muted leading-relaxed mt-1.5">
          检测到本机离线模式中有 {{ summaryText }}（自动去重）。是否合并并同步到当前账号？选择暂不导入也会安全保留在本机，后续可随时在账号菜单中导入。
        </AlertDialogDescription>
        <div class="mt-5 flex gap-2 justify-end">
          <AlertDialogCancel as-child>
            <button
              type="button"
              class="text-sm text-fg-muted px-3.5 py-2 border border-border rounded-ylf-sm bg-surface cursor-pointer transition hover:bg-bg-soft"
            >
              暂不导入
            </button>
          </AlertDialogCancel>
          <AlertDialogAction as-child>
            <button
              type="button"
              class="text-sm text-fg-onAccent font-medium px-4 py-2 rounded-ylf-sm bg-brand cursor-pointer transition hover:bg-brand-hover"
              @click.capture="emit('confirm')"
            >
              合并并同步
            </button>
          </AlertDialogAction>
        </div>
      </AlertDialogContent>
    </AlertDialogPortal>
  </AlertDialogRoot>
</template>
