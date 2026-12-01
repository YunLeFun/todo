<script setup lang="ts">
import {
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogOverlay,
  DialogPortal,
  DialogRoot,
  DialogTitle,
} from 'reka-ui'
import { nextTick, ref, watch } from 'vue'

interface Props {
  mode: 'create' | 'rename'
  initialName?: string
}

const props = withDefaults(defineProps<Props>(), {
  initialName: '',
})

const emit = defineEmits<{
  submit: [name: string]
}>()

const open = defineModel<boolean>('open', { required: true })
const name = ref('')
const inputRef = ref<HTMLInputElement | null>(null)

watch(open, async (isOpen) => {
  if (isOpen) {
    name.value = props.initialName
    await nextTick()
    inputRef.value?.focus()
    inputRef.value?.select()
  }
}, { immediate: true })

function handleSubmit() {
  const trimmed = name.value.trim()
  if (!trimmed)
    return
  emit('submit', trimmed)
  open.value = false
}
</script>

<template>
  <DialogRoot v-model:open="open">
    <DialogPortal>
      <DialogOverlay class="bg-black/35 inset-0 fixed backdrop-blur-xs z-ylf-overlay" />
      <DialogContent
        class="rounded-ylf-lg p-6 border border-border bg-surface max-w-400px w-[calc(100vw-2rem)] left-1/2 top-1/2 fixed shadow-panel z-ylf-modal focus:outline-none -translate-x-1/2 -translate-y-1/2"
      >
        <DialogTitle class="text-base text-fg font-semibold">
          {{ mode === 'create' ? '新建分组' : '重命名分组' }}
        </DialogTitle>
        <DialogDescription class="text-xs text-fg-muted mt-1">
          用于归类侧边栏中的自定义清单，随所属清单同步到各设备。
        </DialogDescription>

        <form class="mt-4 space-y-4" @submit.prevent="handleSubmit">
          <input
            ref="inputRef"
            v-model="name"
            type="text"
            maxlength="256"
            placeholder="例如：开源社区、工作项目、生活琐事"
            class="rounded-ylf-sm text-sm text-fg px-3.5 py-2.5 outline-none border border-border bg-bg w-full transition focus:border-brand focus:ring-2 focus:ring-brand/20"
          >

          <div class="flex gap-2 items-center justify-end">
            <DialogClose as-child>
              <button
                type="button"
                class="rounded-ylf-sm text-sm text-fg-muted font-medium px-3.5 py-2 border border-border bg-surface cursor-pointer transition hover:text-fg hover:bg-bg-soft"
              >
                取消
              </button>
            </DialogClose>
            <button
              type="submit"
              :disabled="!name.trim()"
              class="rounded-ylf-sm text-sm text-fg-onAccent font-medium px-4 py-2 bg-brand cursor-pointer transition hover:bg-brand-hover disabled:opacity-45 disabled:cursor-not-allowed"
            >
              {{ mode === 'create' ? '创建分组' : '保存名称' }}
            </button>
          </div>
        </form>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
