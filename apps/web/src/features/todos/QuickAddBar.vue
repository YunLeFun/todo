<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import {
  applyTagAutocomplete,
  detectTrailingTagQuery,
  getTagAutocompleteCandidates,
  getTagColorStyle,
  normalizeTags,
  parseQuickAddTags,
} from '@/features/sync'
import { addDaysToKey, formatCustomDueDateLabel, getNextMondayKey } from './date-utils'
import { useTodoStore } from './store'
import { useToast } from './use-toast'

interface Props {
  disabled?: boolean
}

const props = withDefaults(defineProps<Props>(), {
  disabled: false,
})

const emit = defineEmits<{
  blurEmpty: []
  smart: [payload: { text: string, clear: () => void }]
}>()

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

const hasCustomOverrides = computed(() => {
  const nav = store.activeNav
  const defaultMyDay = nav.type === 'smart' && nav.key === 'today'
  const defaultImportant = nav.type === 'smart' && nav.key === 'important'
  const defaultTodayDue = nav.type === 'smart' && (nav.key === 'today' || nav.key === 'planned')
  const expectedDue = defaultTodayDue
    ? store.todayKey
    : ''
  return myDay.value !== defaultMyDay || important.value !== defaultImportant || dueDate.value !== expectedDue
})

const showOptions = computed(() => {
  return isFocused.value || Boolean(title.value.trim()) || hasCustomOverrides.value
})

const inlineDefaultToken = computed(() => {
  if (showOptions.value)
    return null
  const nav = store.activeNav
  if (nav.type === 'smart' && nav.key === 'today' && myDay.value && dueDate.value === todayStr.value)
    return { icon: 'i-lucide-sun', label: '今天', class: 'bg-fg/5 text-fg-muted dark:bg-white/8' }
  if (nav.type === 'smart' && nav.key === 'important' && important.value)
    return { icon: 'i-lucide-star', label: '重要', class: 'bg-fg/5 text-fg-muted dark:bg-white/8' }
  if (nav.type === 'smart' && nav.key === 'planned' && dueDate.value === todayStr.value)
    return { icon: 'i-lucide-calendar', label: '今天', class: 'bg-fg/5 text-fg-muted dark:bg-white/8' }
  return null
})

let collapseTimer: ReturnType<typeof setTimeout> | null = null

function clearCollapseTimer() {
  if (collapseTimer !== null) {
    clearTimeout(collapseTimer)
    collapseTimer = null
  }
}

onBeforeUnmount(() => {
  clearCollapseTimer()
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

function handleFocusIn() {
  clearCollapseTimer()
  isFocused.value = true
}

function handleFocusOut(event: FocusEvent) {
  const nextTarget = event.relatedTarget as Node | null
  if (nextTarget && formRef.value?.contains(nextTarget))
    return
  clearCollapseTimer()
  // Delay collapse slightly so clicking a task row directly below QuickAdd never misses its target.
  collapseTimer = setTimeout(() => {
    isFocused.value = false
    collapseTimer = null
    if (!title.value.trim())
      emit('blurEmpty')
  }, 180)
}

const trailingTagQuery = computed(() => detectTrailingTagQuery(title.value))
const autocompleteDismissed = ref(false)
const autocompleteIndex = ref(0)

const committedInlineTags = computed(() => {
  const prefix = trailingTagQuery.value
    ? title.value.slice(0, trailingTagQuery.value.rangeStart)
    : title.value
  return parseQuickAddTags(prefix).tags
})

const parsedPreview = computed(() => {
  return parseQuickAddTags(
    title.value,
    store.selectedTag
      ? [store.selectedTag]
      : [],
  )
})

const autocompleteCandidates = computed(() => {
  const trailing = trailingTagQuery.value
  if (!trailing)
    return []
  return getTagAutocompleteCandidates({
    query: trailing.query,
    existingTags: store.availableTags,
    excludeTags: committedInlineTags.value,
  })
})

const showAutocomplete = computed(() => (
  isFocused.value
  && !autocompleteDismissed.value
  && autocompleteCandidates.value.length > 0
))

watch(title, () => {
  autocompleteDismissed.value = false
  autocompleteIndex.value = 0
})

function acceptAutocomplete(tag: string) {
  title.value = applyTagAutocomplete(title.value, tag)
  autocompleteDismissed.value = true
  autocompleteIndex.value = 0
  inputRef.value?.focus()
}

function handleInputKeydown(event: KeyboardEvent) {
  if (!showAutocomplete.value)
    return
  const list = autocompleteCandidates.value
  if (list.length === 0)
    return
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    autocompleteIndex.value = (autocompleteIndex.value + 1) % list.length
  }
  else if (event.key === 'ArrowUp') {
    event.preventDefault()
    autocompleteIndex.value = (autocompleteIndex.value - 1 + list.length) % list.length
  }
  else if (event.key === 'Tab' || (event.key === 'Enter' && trailingTagQuery.value && list[autocompleteIndex.value])) {
    event.preventDefault()
    acceptAutocomplete(list[autocompleteIndex.value]!)
  }
  else if (event.key === 'Escape') {
    event.preventDefault()
    autocompleteDismissed.value = true
  }
}

async function submit() {
  if (props.disabled || submitting.value)
    return
  const trimmed = title.value.trim()
  if (!trimmed)
    return
  const parsed = parseQuickAddTags(
    trimmed,
    store.selectedTag
      ? [store.selectedTag]
      : [],
  )
  const finalTags = normalizeTags(parsed.tags)
  if (!parsed.title)
    return
  submitting.value = true
  try {
    store.refreshTodayKey()
    const resolvedDue = isAutoDueDate.value
      ? store.todayKey
      : (dueDate.value || undefined)
    const created = await store.createTask({
      title: parsed.title,
      important: important.value,
      dueDate: resolvedDue,
      myDayDate: myDay.value
        ? store.todayKey
        : null,
      ...(finalTags.length > 0
        ? {
            tags: finalTags,
          }
        : {}),
    })
    if (!created) {
      showToast({ message: '保存待办失败，已为你保留输入内容', tone: 'warning' })
      return
    }
    title.value = ''
    autocompleteDismissed.value = false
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
    class="px-3 py-2 border border-transparent rounded-ylf-sm bg-[var(--todo-well-bg)] transition-colors relative focus-within:border-brand/35 focus-within:bg-[var(--todo-well-hover)]"
    @focusin="handleFocusIn"
    @focusout="handleFocusOut"
    @submit.prevent="submit"
  >
    <div class="flex gap-2.5 min-h-7 items-center">
      <span
        class="i-lucide-plus shrink-0 size-4 transition-colors"
        :class="isFocused || title.trim() ? 'text-brand' : 'text-fg-subtle'"
      />
      <input
        ref="inputRef"
        v-model="title"
        type="text"
        maxlength="512"
        :disabled="disabled"
        placeholder="添加待办（支持 #标签），按 Enter 创建"
        class="text-sm text-fg outline-none bg-transparent flex-1 min-w-0 placeholder:text-fg-subtle disabled:opacity-55 disabled:cursor-not-allowed"
        @keydown="handleInputKeydown"
      >
      <button
        type="button"
        aria-label="智能添加"
        title="智能添加"
        :disabled="disabled"
        class="text-brand p-1 rounded-ylf-xs shrink-0 cursor-pointer transition hover:bg-brand-soft/60 disabled:opacity-45 disabled:cursor-not-allowed"
        @click="emit('smart', { text: title, clear: () => { title = '' } })"
      >
        <span class="i-lucide-sparkles size-4 block" />
      </button>
      <span
        v-for="tag in parsedPreview.tags.slice(0, 3)"
        :key="tag"
        class="text-[11px] px-2 py-0.5 border rounded-ylf-pill inline-flex shrink-0 gap-1 max-w-110px items-center"
        :class="getTagColorStyle(tag).pill"
      >
        <span class="rounded-full shrink-0 h-1.5 w-1.5" :class="getTagColorStyle(tag).dot" aria-hidden="true" />
        <span class="truncate">{{ tag }}</span>
      </span>
      <span
        v-if="parsedPreview.tags.length > 3"
        class="text-[11px] text-fg-muted px-1.5 py-0.5 rounded-ylf-pill bg-fg/6 shrink-0 tabular-nums"
      >
        +{{ parsedPreview.tags.length - 3 }}
      </span>
      <button
        v-if="inlineDefaultToken"
        type="button"
        tabindex="-1"
        class="text-[11px] font-medium px-2 py-0.5 rounded-ylf-pill inline-flex shrink-0 gap-1 cursor-pointer items-center"
        :class="inlineDefaultToken.class"
        @click="focus()"
      >
        <span class="size-3" :class="inlineDefaultToken.icon" />
        <span>{{ inlineDefaultToken.label }}</span>
      </button>
      <button
        v-if="title.trim()"
        type="submit"
        :disabled="disabled || submitting"
        class="text-xs text-fg-onAccent font-medium px-3 rounded-ylf-xs bg-brand shrink-0 h-7 cursor-pointer transition disabled:opacity-55 disabled:cursor-not-allowed [@media(hover:hover)]:hover:bg-brand-hover"
      >
        添加
      </button>
    </div>

    <div
      class="quick-add-options grid transition-[grid-template-rows,opacity] duration-180 ease-out"
      :class="showOptions ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0 pointer-events-none'"
      :aria-hidden="!showOptions"
    >
      <div class="overflow-hidden">
        <div class="mt-2 pt-2 border-t border-border/60 flex flex-wrap gap-1.5 items-center justify-between">
          <div class="flex flex-wrap gap-1.5 items-center">
            <button
              type="button"
              :tabindex="showOptions ? 0 : -1"
              :aria-pressed="myDay"
              class="text-xs px-2 rounded-ylf-xs inline-flex gap-1 h-7 cursor-pointer transition items-center"
              :class="myDay ? 'bg-brand-soft text-brand font-medium' : 'text-fg-muted [@media(hover:hover)]:hover:bg-fg/5 [@media(hover:hover)]:hover:text-fg'"
              @click="myDay = !myDay"
            >
              <span class="i-lucide-sun size-3.5" />
              <span>我的一天</span>
            </button>

            <button
              type="button"
              :tabindex="showOptions ? 0 : -1"
              :aria-pressed="important"
              class="text-xs px-2 rounded-ylf-xs inline-flex gap-1 h-7 cursor-pointer transition items-center"
              :class="important ? 'bg-accent-sun-soft text-accent-sun-text font-medium' : 'text-fg-muted [@media(hover:hover)]:hover:bg-fg/5 [@media(hover:hover)]:hover:text-fg'"
              @click="important = !important"
            >
              <span class="i-lucide-star size-3.5" />
              <span>重要</span>
            </button>

            <button
              type="button"
              :tabindex="showOptions ? 0 : -1"
              :aria-pressed="dueDate === todayStr"
              class="text-xs px-2 rounded-ylf-xs inline-flex gap-1 h-7 cursor-pointer transition items-center"
              :class="dueDate === todayStr ? 'bg-brand-soft text-brand font-medium' : 'text-fg-muted [@media(hover:hover)]:hover:bg-fg/5 [@media(hover:hover)]:hover:text-fg'"
              @click="togglePreset(todayStr)"
            >
              <span>今天</span>
            </button>

            <button
              type="button"
              :tabindex="showOptions ? 0 : -1"
              :aria-pressed="dueDate === tomorrowStr"
              class="text-xs px-2 rounded-ylf-xs inline-flex gap-1 h-7 cursor-pointer transition items-center"
              :class="dueDate === tomorrowStr ? 'bg-brand-soft text-brand font-medium' : 'text-fg-muted [@media(hover:hover)]:hover:bg-fg/5 [@media(hover:hover)]:hover:text-fg'"
              @click="togglePreset(tomorrowStr)"
            >
              <span>明天</span>
            </button>

            <button
              type="button"
              :tabindex="showOptions ? 0 : -1"
              :aria-pressed="dueDate === nextMondayStr"
              class="text-xs px-2 rounded-ylf-xs h-7 hidden cursor-pointer transition items-center sm:inline-flex"
              :class="dueDate === nextMondayStr ? 'bg-brand-soft text-brand font-medium' : 'text-fg-muted [@media(hover:hover)]:hover:bg-fg/5 [@media(hover:hover)]:hover:text-fg'"
              @click="togglePreset(nextMondayStr)"
            >
              <span>下周一</span>
            </button>

            <div
              class="text-xs rounded-ylf-xs inline-flex h-7 transition items-center"
              :class="isCustomDate
                ? 'bg-brand-soft text-brand font-medium'
                : 'text-fg-muted [@media(hover:hover)]:hover:bg-[var(--todo-well-bg)] [@media(hover:hover)]:hover:text-fg'"
            >
              <div class="h-full relative">
                <button
                  type="button"
                  :tabindex="showOptions ? 0 : -1"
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
                :tabindex="showOptions ? 0 : -1"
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
            存入 {{ destinationLabel }}<template v-if="store.selectedTag"> · #{{ store.selectedTag }}</template>
          </span>
        </div>
      </div>
    </div>

    <div
      v-if="showAutocomplete"
      role="listbox"
      aria-label="标签自动补全"
      class="mt-1.5 p-1.5 border border-border rounded-ylf-sm bg-surface shadow-panel left-0 right-0 top-full absolute z-30 space-y-0.5"
    >
      <button
        v-for="(candidate, idx) in autocompleteCandidates"
        :key="candidate"
        type="button"
        role="option"
        :aria-selected="idx === autocompleteIndex"
        class="text-xs px-2.5 py-1.5 rounded-ylf-xs flex gap-2 w-full cursor-pointer transition items-center justify-between"
        :class="idx === autocompleteIndex
          ? 'bg-brand-soft text-brand font-medium'
          : 'text-fg hover:bg-fg/5'"
        @mousedown.prevent="acceptAutocomplete(candidate)"
      >
        <span class="flex gap-2 min-w-0 items-center">
          <span class="rounded-full shrink-0 h-2 w-2" :class="getTagColorStyle(candidate).dot" />
          <span class="truncate">#{{ candidate }}</span>
        </span>
        <span v-if="idx === autocompleteIndex" class="text-[10px] text-fg-subtle shrink-0">Enter / Tab</span>
      </button>
    </div>
  </form>
</template>
