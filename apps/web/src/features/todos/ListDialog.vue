<script setup lang="ts">
import {
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogOverlay,
  DialogPortal,
  DialogRoot,
  DialogTitle,
  SelectContent,
  SelectItem,
  SelectItemIndicator,
  SelectItemText,
  SelectPortal,
  SelectRoot,
  SelectTrigger,
  SelectValue,
  SelectViewport,
} from 'reka-ui'
import { nextTick, ref, watch } from 'vue'

interface Props {
  mode: 'create' | 'edit'
  initialTitle?: string
  initialGroupId?: string | null
  groups?: Array<{ id: string, name: string }>
}

const props = withDefaults(defineProps<Props>(), {
  initialTitle: '',
  initialGroupId: null,
  groups: () => [],
})

const emit = defineEmits<{
  submit: [payload: { title: string, groupId: string | null }]
}>()

const UNGROUPED_SENTINEL = '__ungrouped__'

const open = defineModel<boolean>('open', { required: true })
const title = ref('')
const selectedGroupValue = ref(UNGROUPED_SENTINEL)
const inputRef = ref<HTMLInputElement | null>(null)

watch(open, async (isOpen) => {
  if (isOpen) {
    title.value = props.initialTitle
    selectedGroupValue.value = props.initialGroupId && props.groups.some(g => g.id === props.initialGroupId)
      ? props.initialGroupId
      : UNGROUPED_SENTINEL
    await nextTick()
    inputRef.value?.focus()
    inputRef.value?.select()
  }
}, { immediate: true })

function handleSubmit() {
  const trimmed = title.value.trim()
  if (!trimmed)
    return
  emit('submit', {
    title: trimmed,
    groupId: selectedGroupValue.value === UNGROUPED_SENTINEL
      ? null
      : selectedGroupValue.value,
  })
  open.value = false
}
</script>

<template>
  <DialogRoot v-model:open="open">
    <DialogPortal>
      <DialogOverlay class="bg-black/35 inset-0 fixed backdrop-blur-xs z-ylf-overlay" />
      <DialogContent
        class="p-6 border border-border rounded-ylf-lg bg-surface max-w-400px w-[calc(100vw-2rem)] shadow-panel left-1/2 top-1/2 fixed z-ylf-modal focus:outline-none -translate-x-1/2 -translate-y-1/2"
      >
        <DialogTitle class="text-base text-fg font-semibold">
          {{ mode === 'create' ? '新建清单' : '编辑清单' }}
        </DialogTitle>
        <DialogDescription class="text-xs text-fg-muted mt-1">
          清单名称与所属分组会同步到所有已连接设备。
        </DialogDescription>

        <form class="mt-4 space-y-4" @submit.prevent="handleSubmit">
          <label class="gap-1.5 grid">
            <span class="text-xs text-fg-muted">清单名称</span>
            <input
              ref="inputRef"
              v-model="title"
              type="text"
              maxlength="512"
              placeholder="例如：工作、阅读书单、周末采购"
              class="text-sm text-fg px-3.5 py-2.5 outline-none border border-border rounded-ylf-sm bg-[var(--todo-well-bg)] w-full transition focus:border-brand focus:bg-surface focus:ring-2 focus:ring-brand/20 dark:focus:bg-surface-raised"
            >
          </label>

          <label v-if="groups.length || initialGroupId" class="gap-1.5 grid">
            <span class="text-xs text-fg-muted">所属分组</span>
            <SelectRoot v-model="selectedGroupValue">
              <SelectTrigger
                aria-label="所属分组"
                class="text-sm text-fg px-3.5 py-2.5 outline-none border border-border rounded-ylf-sm bg-[var(--todo-well-bg)] flex w-full cursor-pointer items-center justify-between focus:border-brand focus:bg-surface dark:focus:bg-surface-raised"
              >
                <SelectValue />
                <span class="i-lucide-chevron-down text-fg-subtle size-4" />
              </SelectTrigger>
              <SelectPortal>
                <SelectContent class="p-1 border border-border rounded-ylf bg-surface shadow-panel z-ylf-popover">
                  <SelectViewport>
                    <SelectItem
                      :value="UNGROUPED_SENTINEL"
                      class="text-sm text-fg px-2.5 py-1.5 outline-none rounded-ylf-xs flex cursor-pointer items-center justify-between data-[highlighted]:text-brand data-[highlighted]:bg-brand-soft"
                    >
                      <SelectItemText>不分组</SelectItemText>
                      <SelectItemIndicator>
                        <span class="i-lucide-check size-3.5" />
                      </SelectItemIndicator>
                    </SelectItem>
                    <SelectItem
                      v-for="group in groups"
                      :key="group.id"
                      :value="group.id"
                      class="text-sm text-fg px-2.5 py-1.5 outline-none rounded-ylf-xs flex cursor-pointer items-center justify-between data-[highlighted]:text-brand data-[highlighted]:bg-brand-soft"
                    >
                      <SelectItemText>{{ group.name }}</SelectItemText>
                      <SelectItemIndicator>
                        <span class="i-lucide-check size-3.5" />
                      </SelectItemIndicator>
                    </SelectItem>
                  </SelectViewport>
                </SelectContent>
              </SelectPortal>
            </SelectRoot>
          </label>

          <div class="flex gap-2 items-center justify-end">
            <DialogClose as-child>
              <button
                type="button"
                class="text-sm text-fg-muted font-medium px-3.5 py-2 border border-border rounded-ylf-sm bg-surface cursor-pointer transition hover:text-fg hover:bg-bg-soft"
              >
                取消
              </button>
            </DialogClose>
            <button
              type="submit"
              :disabled="!title.trim()"
              class="text-sm text-fg-onAccent font-medium px-4 py-2 rounded-ylf-sm bg-brand cursor-pointer transition disabled:text-fg-subtle disabled:bg-bg-soft hover:bg-brand-hover disabled:opacity-100 disabled:cursor-not-allowed disabled:hover:bg-bg-soft"
            >
              {{ mode === 'create' ? '创建清单' : '保存更改' }}
            </button>
          </div>
        </form>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
