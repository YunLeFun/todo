<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { addDaysToKey, formatCustomDueDateLabel, getNextMondayKey } from './date-utils'
import { useTodoStore } from './store'
import { useToast } from './use-toast'

interface Props {
  disabled?: boolean
}

const props = withDefaults(defineProps<Props>(), {
  disabled: false,
})

const store = useTodoStore()
const { showToast } = useToast()
const title = ref('')
const myDay = ref(false)
const important = ref(false)
const dueDate = ref('')
const isAutoDueDate = ref(false)
const isFocused = ref(false)
const submitting = ref(false)
const formRef = ref<HTMLFormElement | null>(null)
const inputRef = ref<HTMLInputElement | null>(null)
const dateInputRef = ref<HTMLInputElement | null>(null)

const todayStr = computed(() => store.todayKey)
const tomorrowStr = computed(() => addDaysToKey(store.todayKey, 1))
const nextMondayStr = computed(() => getNextMondayKey(store.todayKey))

const isPresetDate = computed(() => {
  return Boolean(dueDate.value) && (
    dueDate.value === todayStr.value
    || dueDate.value === tomorrowStr.value
    || dueDate.value === nextMondayStr.value
  )
})

const isCustomDate = computed(() => Boolean(dueDate.value) && !isPresetDate.value)

const customDateLabel = computed(() => {
  if (!isCustomDate.value)
    return null
  return formatCustomDueDateLabel(dueDate.value, store.todayKey)
})

function applyViewDefaults() {
  const nav = store.activeNav
  myDay.value = nav.type === 'smart' && nav.key === 'today'
  important.value = nav.type === 'smart' && nav.key === 'important'
  if (nav.type === 'smart' && (nav.key === 'today' || nav.key === 'planned')) {
    dueDate.value = store.todayKey
    isAutoDueDate.value = true
  }
  else {
    dueDate.value = ''
    isAutoDueDate.value = false
  }
}

watch(
  () => store.activeNav,
  () => {
    applyViewDefaults()
  },
  { immediate: true, deep: true },
)

watch(
  () => store.todayKey,
  (nextToday) => {
    if (
      isAutoDueDate.value
      && store.activeNav.type === 'smart'
      && (store.activeNav.key === 'today' || store.activeNav.key === 'planned')
    ) {
      dueDate.value = nextToday
    }
  },
)

const destinationLabel = computed(() => {
  const nav = store.activeNav
  const parts: string[] = []
  if (myDay.value)
    parts.push('我的一天')
  if (important.value)
    parts.push('重要')
  if (nav.type === 'list') {
    parts.push(store.listTitleMap.get(nav.listId) ?? '当前清单')
    return parts.join(' · ')
  }
  if (parts.length === 0 && nav.type === 'smart' && nav.key === 'planned' && dueDate.value)
    parts.push('计划中')
  parts.push('收集箱')
  return parts.join(' · ')
})

const showOptions = computed(() => {
  return isFocused.value || Boolean(title.value.trim()) || myDay.value || important.value || Boolean(dueDate.value)
})

function focus() {
  inputRef.value?.focus()
}

function togglePreset(target: string) {
  isAutoDueDate.value = false
  dueDate.value = dueDate.value === target
    ? ''
    : target
}

function handleDateInput(value: string) {
  isAutoDueDate.value = false
  dueDate.value = value
}

function clearDueDate() {
  isAutoDueDate.value = false
  dueDate.value = ''
}

function openDatePicker(event?: MouseEvent) {
  const el = dateInputRef.value
  if (!el)
    return
  if (typeof el.showPicker === 'function') {
    event?.preventDefault()
    try {
      el.showPicker()
      return
    }
    catch {
      // Fall through to focus if browser rejects showPicker()
    }
  }
  el.focus()
}

function handleFocusOut(event: FocusEvent) {
  const nextTarget = event.relatedTarget as Node | null
  if (nextTarget && formRef.value?.contains(nextTarget))
    return
  isFocused.value = false
}

async function submit() {
  if (props.disabled || submitting.value)
    return
  const trimmed = title.value.trim()
  if (!trimmed)
    return
  submitting.value = true
  try {
    store.refreshTodayKey()
    const resolvedDue = isAutoDueDate.value
      ? store.todayKey
      : (dueDate.value || undefined)
    const created = await store.createTask({
      title: trimmed,
      important: important.value,
      dueDate: resolvedDue,
      myDayDate: myDay.value
        ? store.todayKey
        : null,
    })
    if (!created) {
      showToast({ message: '保存待办失败，已为你保留输入内容', tone: 'warning' })
      return
    }
    title.value = ''
    applyViewDefaults()
    inputRef.value?.focus()
  }
  finally {
    submitting.value = false
  }
}

defineExpose({ focus })
</script>

<template>
  <form
    ref="formRef"
    class="px-3.5 py-2.5 border border-border rounded-ylf bg-surface transition-all focus-within:border-brand focus-within:ring-2 focus-within:ring-brand/15 focus-within:shadow-control"
    @focusin="isFocused = true"
    @focusout="handleFocusOut"
    @submit.prevent="submit"
  >
    <div class="flex gap-3 items-center">
      <span
        class="rounded-ylf-pill shrink-0 grid h-5 w-5 transition-colors place-items-center"
        :class="isFocused || title.trim() ? 'bg-brand text-fg-onAccent' : 'bg-brand-soft text-brand'"
      >
        <span class="i-lucide-plus size-3.5" />
      </span>
      <input
        ref="inputRef"
        v-model="title"
        type="text"
        maxlength="512"
        :disabled="disabled"
        placeholder="添加待办，按 Enter 创建"
        class="text-sm text-fg outline-none bg-transparent flex-1 min-w-0 placeholder:text-fg-subtle disabled:opacity-55 disabled:cursor-not-allowed"
      >
      <button
        type="submit"
        :disabled="disabled || submitting || !title.trim()"
        class="text-xs text-fg-onAccent font-medium px-3.5 rounded-ylf-sm bg-brand shrink-0 h-8 cursor-pointer transition disabled:text-fg-subtle disabled:bg-bg-soft hover:bg-brand-hover disabled:opacity-100 disabled:cursor-not-allowed disabled:hover:bg-bg-soft"
      >
        添加
      </button>
    </div>

    <div
      v-if="showOptions"
      class="mt-2.5 pt-2 border-t border-border/60 flex flex-wrap gap-1.5 items-center justify-between"
    >
      <div class="flex flex-wrap gap-1.5 items-center">
        <button
          type="button"
          :aria-pressed="myDay"
          class="text-xs px-2 rounded-ylf-xs inline-flex gap-1 h-7 cursor-pointer transition items-center"
          :class="myDay ? 'bg-accent-blue-soft text-accent-blue-text font-medium' : 'text-fg-muted hover:bg-bg-soft hover:text-fg'"
          @click="myDay = !myDay"
        >
          <span class="i-lucide-sun size-3.5" />
          <span>我的一天</span>
        </button>

        <button
          type="button"
          :aria-pressed="important"
          class="text-xs px-2 rounded-ylf-xs inline-flex gap-1 h-7 cursor-pointer transition items-center"
          :class="important ? 'bg-warning-soft text-warning-text font-medium' : 'text-fg-muted hover:bg-bg-soft hover:text-fg'"
          @click="important = !important"
        >
          <span class="i-lucide-star size-3.5" />
          <span>重要</span>
        </button>

        <button
          type="button"
          :aria-pressed="dueDate === todayStr"
          class="text-xs px-2 rounded-ylf-xs inline-flex gap-1 h-7 cursor-pointer transition items-center"
          :class="dueDate === todayStr ? 'bg-brand-soft text-brand font-medium' : 'text-fg-muted hover:bg-bg-soft hover:text-fg'"
          @click="togglePreset(todayStr)"
        >
          <span>今天</span>
        </button>

        <button
          type="button"
          :aria-pressed="dueDate === tomorrowStr"
          class="text-xs px-2 rounded-ylf-xs inline-flex gap-1 h-7 cursor-pointer transition items-center"
          :class="dueDate === tomorrowStr ? 'bg-accent-cyan-soft text-accent-cyan-text font-medium' : 'text-fg-muted hover:bg-bg-soft hover:text-fg'"
          @click="togglePreset(tomorrowStr)"
        >
          <span>明天</span>
        </button>

        <button
          type="button"
          :aria-pressed="dueDate === nextMondayStr"
          class="text-xs px-2 rounded-ylf-xs h-7 hidden cursor-pointer transition items-center sm:inline-flex"
          :class="dueDate === nextMondayStr ? 'bg-brand-soft text-brand font-medium' : 'text-fg-muted hover:bg-bg-soft hover:text-fg'"
          @click="togglePreset(nextMondayStr)"
        >
          <span>下周一</span>
        </button>

        <div
          class="text-xs rounded-ylf-xs inline-flex h-7 transition items-center"
          :class="isCustomDate
            ? 'bg-brand-soft text-brand font-medium'
            : 'text-fg-muted hover:bg-bg-soft hover:text-fg'"
        >
          <div class="h-full relative">
            <button
              type="button"
              title="选择自定义日期"
              :aria-pressed="isCustomDate"
              class="px-2 rounded-ylf-xs inline-flex gap-1 h-full cursor-pointer items-center"
              @click="openDatePicker()"
            >
              <span class="i-lucide-calendar shrink-0 size-3.5" />
              <span>{{ customDateLabel ?? '日期' }}</span>
            </button>
            <input
              ref="dateInputRef"
              :value="dueDate"
              type="date"
              tabindex="-1"
              aria-label="截止日期"
              class="opacity-0 cursor-pointer inset-0 absolute"
              @click="openDatePicker($event)"
              @input="handleDateInput(($event.target as HTMLInputElement).value)"
            >
          </div>
          <button
            v-if="isCustomDate"
            type="button"
            aria-label="清除自定义日期"
            title="清除日期"
            class="mr-1 rounded-ylf-2xs grid h-5 w-5 cursor-pointer transition place-items-center hover:bg-brand/15"
            @click="clearDueDate"
          >
            <span class="i-lucide-x size-3" />
          </button>
        </div>
      </div>

      <span class="text-[11px] text-fg-subtle hidden truncate sm:inline">
        存入 {{ destinationLabel }}
      </span>
    </div>
  </form>
</template>
