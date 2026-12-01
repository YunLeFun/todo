<script setup lang="ts">
import { computed, ref } from 'vue'
import { useTodoStore } from './store'

const emit = defineEmits<{
  create: [payload: { title: string, important: boolean, dueDate?: string }]
}>()

const store = useTodoStore()
const title = ref('')
const important = ref(false)
const dueDate = ref('')
const inputRef = ref<HTMLInputElement | null>(null)

function addDays(baseKey: string, days: number): string {
  const [y, m, d] = baseKey.split('-').map(Number)
  const date = new Date(y, m - 1, d + days)
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

const todayStr = computed(() => store.todayKey)
const tomorrowStr = computed(() => addDays(store.todayKey, 1))

function focus() {
  inputRef.value?.focus()
}

function togglePreset(target: string) {
  dueDate.value = dueDate.value === target
    ? ''
    : target
}

function submit() {
  const trimmed = title.value.trim()
  if (!trimmed)
    return
  emit('create', {
    title: trimmed,
    important: important.value,
    dueDate: dueDate.value || undefined,
  })
  title.value = ''
  important.value = false
  dueDate.value = ''
}

defineExpose({ focus })
</script>

<template>
  <form
    class="rounded-ylf px-3.5 py-2.5 border border-border bg-surface transition-all shadow-soft-sm focus-within:border-brand focus-within:ring-2 focus-within:ring-brand/15"
    @submit.prevent="submit"
  >
    <div class="flex gap-2.5 items-center">
      <span class="i-lucide-plus text-lg text-brand shrink-0" />
      <input
        ref="inputRef"
        v-model="title"
        type="text"
        maxlength="512"
        placeholder="添加待办，按 Enter 创建（快捷键 N）"
        class="text-sm text-fg outline-none bg-transparent flex-1 min-w-0 placeholder:text-fg-subtle"
      >
      <button
        type="submit"
        :disabled="!title.trim()"
        class="rounded-ylf-sm text-xs text-fg-onAccent font-medium px-3.5 bg-brand shrink-0 h-8 cursor-pointer transition hover:bg-brand-hover disabled:opacity-40 disabled:cursor-not-allowed"
      >
        添加
      </button>
    </div>

    <div class="mt-2 pt-2 border-t border-border/60 flex flex-wrap gap-1.5 items-center">
      <button
        type="button"
        :aria-pressed="important"
        class="rounded-ylf-xs text-xs px-2 inline-flex gap-1 h-7 cursor-pointer transition items-center"
        :class="important ? 'bg-warning-soft text-warning-text font-medium' : 'text-fg-muted hover:bg-bg-soft hover:text-fg'"
        @click="important = !important"
      >
        <span class="i-lucide-star text-xs" />
        <span>重要</span>
      </button>

      <button
        type="button"
        :aria-pressed="dueDate === todayStr"
        class="rounded-ylf-xs text-xs px-2 inline-flex gap-1 h-7 cursor-pointer transition items-center"
        :class="dueDate === todayStr ? 'bg-brand-soft text-brand font-medium' : 'text-fg-muted hover:bg-bg-soft hover:text-fg'"
        @click="togglePreset(todayStr)"
      >
        <span>今天</span>
      </button>

      <button
        type="button"
        :aria-pressed="dueDate === tomorrowStr"
        class="rounded-ylf-xs text-xs px-2 inline-flex gap-1 h-7 cursor-pointer transition items-center"
        :class="dueDate === tomorrowStr ? 'bg-brand-soft text-brand font-medium' : 'text-fg-muted hover:bg-bg-soft hover:text-fg'"
        @click="togglePreset(tomorrowStr)"
      >
        <span>明天</span>
      </button>

      <label
        title="选择自定义日期"
        class="rounded-ylf-xs text-xs text-fg-muted px-2 inline-flex gap-1 h-7 cursor-pointer transition items-center hover:text-fg hover:bg-bg-soft"
      >
        <span class="i-lucide-calendar text-xs" />
        <input
          v-model="dueDate"
          type="date"
          aria-label="截止日期"
          class="text-xs text-fg outline-none bg-transparent w-25 cursor-pointer"
        >
      </label>
    </div>
  </form>
</template>
