<script setup lang="ts">
import type { TodoSortMode, TodoTaskItem } from './store'
import { refDebounced, useOnline, useScroll } from '@vueuse/core'
import { computed, defineAsyncComponent, nextTick, ref, watch } from 'vue'
import { useAuth } from '@/features/auth'
import { isReminderActive, parseReminderDate } from '@/features/sync'
import { formatHeaderDate } from './date-utils'
import { parseListTitle } from './list-title'
import QuickAddBar from './QuickAddBar.vue'
import { useTodoStore } from './store'
import TaskItem from './TaskItem.vue'
import { useToast } from './use-toast'
import { ACCENT_STYLES, SMART_VIEW_META } from './view-theme'

withDefaults(defineProps<Props>(), {
  keyboardTaskId: null,
})

const emit = defineEmits<{
  openSidebar: []
}>()

const MyDaySuggestionsDialog = defineAsyncComponent(() => import('./MyDaySuggestionsDialog.vue'))

interface Props {
  keyboardTaskId?: string | null
}

const RING_RADIUS = 9
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS

const store = useTodoStore()
const { sessionId, needsReauth, startLogin } = useAuth()
const { showToast } = useToast()
const isOnline = useOnline()

const scrollContainerRef = ref<HTMLElement | null>(null)
const { arrivedState } = useScroll(scrollContainerRef)
const isScrolled = computed(() => !arrivedState.top)

const quickAddRef = ref<InstanceType<typeof QuickAddBar> | null>(null)
const searchInputRef = ref<HTMLInputElement | null>(null)
const mobileSearchInputRef = ref<HTMLInputElement | null>(null)
const showCompleted = ref(false)
const mobileSearchOpen = ref(false)
const suggestionsOpen = ref(false)
const rawSearch = ref(store.searchQuery)
const debouncedSearch = refDebounced(rawSearch, 120)

watch(debouncedSearch, (val) => {
  store.searchQuery = val
})

const sortLabels: Record<TodoSortMode, string> = {
  updated: '最近更新',
  dueDate: '截止日期',
  importance: '重要优先',
}

function cycleSortMode() {
  const order: TodoSortMode[] = ['updated', 'dueDate', 'importance']
  const next = order[(order.indexOf(store.sortMode) + 1) % order.length]
  store.sortMode = next
}

const isTodayView = computed(() => store.activeNav.type === 'smart' && store.activeNav.key === 'today')
const isCompletedView = computed(() => store.activeNav.type === 'smart' && store.activeNav.key === 'completed')
const showListBadges = computed(() => store.activeNav.type === 'smart')
const showMyDayBadges = computed(() => !isTodayView.value)

function isTaskReminderOverdue(task: TodoTaskItem): boolean {
  if (!isReminderActive(task.value))
    return false
  const parsed = parseReminderDate(task.value.reminderDateTime)
  return parsed
    ? parsed.getTime() < store.nowMs
    : false
}

const parsedCurrentListTitle = computed(() => {
  if (store.activeNav.type !== 'list')
    return null
  return parseListTitle(store.currentHeading)
})

const headerTitle = computed(() => {
  return parsedCurrentListTitle.value
    ? parsedCurrentListTitle.value.label
    : store.currentHeading
})

const activeTheme = computed(() => {
  const nav = store.activeNav
  if (nav.type === 'smart') {
    return SMART_VIEW_META[nav.key]
  }
  return {
    icon: 'i-lucide-list',
    canvasClass: ACCENT_STYLES.blue.canvasClass,
    iconBgClass: 'bg-bg-soft',
    iconTextClass: 'text-fg-muted',
    ringStrokeVar: 'var(--ylf-c-brand)',
    emptyTitle: '这个清单还是空的',
    emptyDescription: '在上方写下第一件事，它会自动归类到此清单中',
  }
})

const ringDashoffset = computed(() => {
  const pct = store.viewProgress.percent
  return RING_CIRCUMFERENCE * (1 - pct / 100)
})

const todaySummary = computed(() => formatHeaderDate(store.todayKey))

const groupToneClasses: Record<'coral' | 'blue' | 'cyan' | 'neutral', { badge: string, dot: string }> = {
  coral: { badge: 'text-danger-text', dot: 'bg-palette-coral' },
  blue: { badge: 'text-brand', dot: 'bg-palette-blue' },
  cyan: { badge: 'text-accent-cyan-text', dot: 'bg-palette-cyan' },
  neutral: { badge: 'text-fg-muted', dot: 'bg-fg-subtle' },
}

function getTaskListName(listId?: string): string | undefined {
  return listId
    ? store.listTitleMap.get(listId)
    : undefined
}

function clearSearch() {
  rawSearch.value = ''
  store.searchQuery = ''
}

async function toggleCompleteWithUndo(taskId: string) {
  const originUid = store.activeUid
  const originSessionId = sessionId.value
  const target = store.tasks.find(t => t.id === taskId)
  if (!target)
    return

  if (target.value.status === 'completed') {
    await store.toggleTaskComplete(taskId)
    return
  }

  const title = target.value.title
  const completion = await store.completeTask(taskId)
  if (!completion)
    return
  if (store.activeUid !== originUid || sessionId.value !== originSessionId)
    return

  const extra = completion.spawnedChildId
    ? '，已生成下一次重复任务'
    : ''
  showToast({
    message: `已完成「${title}」${extra}`,
    tone: 'success',
    scopeKey: `${originUid}:${originSessionId ?? ''}`,
    actionLabel: '撤销',
    onAction: async () => {
      if (store.activeUid !== originUid || sessionId.value !== originSessionId)
        return
      await store.undoCompleteTask(taskId, completion.seq, completion.previousStatus, completion.spawnedChildId)
    },
  })
}

function focusQuickAdd() {
  quickAddRef.value?.focus()
}

async function focusSearch() {
  if (window.innerWidth < 640) {
    mobileSearchOpen.value = true
    await nextTick()
    mobileSearchInputRef.value?.focus()
  }
  else {
    searchInputRef.value?.focus()
  }
}

async function toggleMobileSearch() {
  mobileSearchOpen.value = !mobileSearchOpen.value
  if (mobileSearchOpen.value) {
    await nextTick()
    mobileSearchInputRef.value?.focus()
  }
  else {
    clearSearch()
  }
}

defineExpose({ focusQuickAdd, focusSearch, toggleCompleteWithUndo })
</script>

<template>
  <section class="todo-canvas-bg flex flex-1 flex-col min-w-0" :class="activeTheme.canvasClass">
    <header
      class="px-4 py-3 border-b transition-colors duration-150 sm:px-6"
      :class="isScrolled
        ? 'border-border/70 bg-bg/75 backdrop-blur-md'
        : 'border-transparent bg-transparent'"
    >
      <div class="mx-auto flex gap-3 max-w-780px items-center justify-between">
        <div class="flex flex-1 gap-2.5 min-w-0 items-center">
          <button
            type="button"
            aria-label="打开侧边栏"
            class="text-fg-muted rounded-ylf-sm shrink-0 grid h-9 w-9 cursor-pointer transition place-items-center hover:text-fg hover:bg-fg/5 md:hidden"
            @click="emit('openSidebar')"
          >
            <span class="i-lucide-menu size-4.5" />
          </button>

          <span
            class="rounded-ylf-sm shrink-0 h-9 w-9 hidden place-items-center sm:grid"
            :class="[activeTheme.iconBgClass, activeTheme.iconTextClass]"
          >
            <span
              v-if="parsedCurrentListTitle?.emoji"
              class="text-lg leading-none"
              aria-hidden="true"
            >
              {{ parsedCurrentListTitle.emoji }}
            </span>
            <span v-else class="size-5" :class="activeTheme.icon" />
          </span>

          <div class="min-w-0">
            <div class="flex gap-2 items-center">
              <h1 class="text-lg text-fg leading-tight font-heading font-semibold truncate">
                {{ headerTitle }}
              </h1>

              <span
                v-if="store.initialized && store.viewProgress.total > 0 && !isCompletedView"
                :title="`当前视图已完成 ${store.viewProgress.completed} / ${store.viewProgress.total} 项 (${store.viewProgress.percent}%)`"
                class="text-xs text-fg-subtle gap-1.5 hidden items-center tabular-nums sm:inline-flex"
              >
                <svg viewBox="0 0 24 24" class="size-4.5 -rotate-90" aria-hidden="true">
                  <circle
                    cx="12"
                    cy="12"
                    :r="RING_RADIUS"
                    fill="none"
                    stroke="var(--ylf-c-border-strong)"
                    stroke-width="2.5"
                  />
                  <circle
                    cx="12"
                    cy="12"
                    :r="RING_RADIUS"
                    fill="none"
                    :stroke="activeTheme.ringStrokeVar"
                    stroke-width="2.5"
                    stroke-linecap="round"
                    :stroke-dasharray="RING_CIRCUMFERENCE"
                    :stroke-dashoffset="ringDashoffset"
                    class="transition-[stroke-dashoffset] duration-300"
                  />
                </svg>
                <span>{{ store.viewProgress.completed }}/{{ store.viewProgress.total }}</span>
              </span>
            </div>
            <p class="text-[11px] text-fg-muted truncate">
              {{ todaySummary }}
            </p>
          </div>
        </div>

        <div class="flex shrink-0 gap-1.5 items-center sm:gap-2">
          <button
            type="button"
            aria-label="搜索待办"
            class="text-fg-muted rounded-ylf-sm grid h-8.5 w-8.5 cursor-pointer transition place-items-center hover:text-fg hover:bg-fg/5 sm:hidden"
            @click="toggleMobileSearch"
          >
            <span :class="mobileSearchOpen ? 'i-lucide-x size-4' : 'i-lucide-search size-4'" />
          </button>

          <label class="hidden relative sm:block">
            <span class="i-lucide-search text-fg-subtle size-4 pointer-events-none left-2.5 top-1/2 absolute -translate-y-1/2" />
            <input
              ref="searchInputRef"
              v-model="rawSearch"
              type="search"
              placeholder="搜索待办 (/)"
              class="text-xs text-fg pl-8 pr-7 outline-none border border-transparent rounded-ylf-sm bg-fg/5 h-8.5 w-40 transition focus:border-brand focus:bg-surface focus:w-54"
            >
            <button
              v-if="rawSearch"
              type="button"
              aria-label="清空搜索"
              class="text-fg-muted rounded-ylf-2xs grid h-5 w-5 cursor-pointer right-1.5 top-1/2 place-items-center absolute hover:text-fg hover:bg-fg/5 -translate-y-1/2"
              @click="clearSearch"
            >
              <span class="i-lucide-x size-3.5" />
            </button>
          </label>

          <button
            v-if="isTodayView"
            type="button"
            title="今日建议"
            aria-label="打开今日建议"
            class="text-xs text-fg-muted rounded-ylf-sm inline-flex gap-1.5 h-8.5 w-8.5 cursor-pointer transition items-center justify-center hover:text-brand sm:px-2.5 hover:bg-brand-soft/60 sm:w-auto"
            @click="suggestionsOpen = true"
          >
            <span class="i-lucide-sparkles size-3.5" />
            <span class="hidden sm:inline">今日建议</span>
          </button>

          <button
            v-if="!isCompletedView"
            type="button"
            title="切换排序方式"
            class="text-xs text-fg-muted rounded-ylf-sm inline-flex gap-1.5 h-8.5 w-8.5 cursor-pointer transition items-center justify-center hover:text-fg sm:px-2.5 hover:bg-fg/5 sm:w-auto"
            @click="cycleSortMode"
          >
            <span class="i-lucide-arrow-up-down size-3.5" />
            <span class="hidden sm:inline">{{ sortLabels[store.sortMode] }}</span>
          </button>

          <span
            v-if="!isOnline"
            title="当前离线，更改保存在本地"
            class="text-xs text-warning-text px-2 rounded-ylf-pill bg-warning-soft/60 inline-flex shrink-0 gap-1 h-7 items-center"
          >
            <span class="i-lucide-cloud-off size-3.5" />
            <span>离线</span>
          </span>

          <button
            v-else-if="needsReauth"
            type="button"
            title="登录授权已过期，点击重新授权"
            class="text-xs text-warning-text px-2 rounded-ylf-pill bg-warning-soft/60 inline-flex shrink-0 gap-1 h-7 cursor-pointer transition items-center hover:bg-warning-soft"
            @click="startLogin"
          >
            <span class="i-lucide-cloud-off size-3.5" />
            <span>需重新授权</span>
          </button>
        </div>
      </div>

      <div v-if="mobileSearchOpen" class="mx-auto mt-2.5 max-w-780px relative sm:hidden">
        <input
          ref="mobileSearchInputRef"
          v-model="rawSearch"
          type="search"
          placeholder="搜索待办关键词…"
          class="text-sm text-fg px-3 py-2 pr-8 outline-none border border-transparent rounded-ylf-sm bg-fg/5 w-full transition focus:border-brand focus:bg-surface"
        >
        <button
          v-if="rawSearch"
          type="button"
          aria-label="清空搜索"
          class="text-fg-muted rounded-ylf-2xs grid h-6 w-6 cursor-pointer right-2 top-1/2 place-items-center absolute hover:text-fg -translate-y-1/2"
          @click="clearSearch"
        >
          <span class="i-lucide-x size-3.5" />
        </button>
      </div>
    </header>

    <div ref="scrollContainerRef" class="px-4 pb-24 pt-5 flex-1 overflow-y-auto sm:px-6 md:pb-8">
      <div class="mx-auto max-w-780px space-y-4">
        <div
          v-if="needsReauth"
          class="text-sm text-warning-text px-4 py-3 border border-warning/35 rounded-ylf bg-warning-soft flex flex-wrap gap-3 items-center justify-between"
        >
          <div class="flex gap-2.5 items-center">
            <span class="i-lucide-key-round shrink-0 size-4.5" />
            <span>云乐坊登录授权已过期。你离线编辑的 {{ store.pendingCount }} 条更改已安全保留，重新登录后继续提交。</span>
          </div>
          <button
            type="button"
            class="text-xs text-fg-onAccent font-medium px-3 py-1.5 rounded-ylf-sm bg-brand cursor-pointer hover:bg-brand-hover"
            @click="startLogin"
          >
            重新授权
          </button>
        </div>

        <div
          v-for="notice in store.notices"
          :key="notice.id"
          class="text-xs px-3.5 py-2.5 border rounded-ylf flex gap-3 items-center justify-between"
          :class="notice.kind === 'conflict'
            ? 'border-warning/35 bg-warning-soft text-warning-text'
            : 'border-danger/30 bg-danger-soft text-danger-text'"
        >
          <span>{{ notice.message }}</span>
          <button
            type="button"
            aria-label="关闭提示"
            class="rounded-ylf-2xs grid h-6 w-6 cursor-pointer place-items-center hover:bg-black/5"
            @click="store.dismissNotice(notice.id)"
          >
            <span class="i-lucide-x size-3.5" />
          </button>
        </div>

        <QuickAddBar
          v-if="!isCompletedView"
          ref="quickAddRef"
          :disabled="store.loading || Boolean(store.loadError)"
        />

        <!-- Loading skeleton for active partition load -->
        <div
          v-if="store.loading"
          aria-hidden="true"
          class="border border-border rounded-ylf bg-surface overflow-hidden divide-border divide-y"
        >
          <div v-for="n in 4" :key="n" class="px-3.5 py-3.5 flex gap-3 items-center animate-pulse">
            <span class="rounded-ylf-pill bg-bg-soft shrink-0 h-5 w-5" />
            <div class="flex-1 space-y-2">
              <div class="rounded-ylf-2xs bg-bg-soft h-3.5" :style="{ width: `${42 + n * 12}%` }" />
              <div class="rounded-ylf-2xs bg-bg-soft/70 h-2.5 w-24" />
            </div>
          </div>
        </div>

        <div
          v-else-if="store.loadError"
          class="px-6 py-12 text-center border border-danger/30 rounded-ylf bg-surface"
        >
          <span class="i-lucide-alert-triangle text-danger-text mx-auto mb-2 size-6 block" />
          <p class="text-sm text-fg font-medium">
            读取本地待办数据时出现异常
          </p>
          <p class="text-xs text-fg-muted mt-1">
            {{ store.loadError }}
          </p>
          <button
            type="button"
            class="text-xs text-fg-onAccent font-medium mt-4 px-4 py-2 rounded-ylf-sm bg-brand cursor-pointer transition hover:bg-brand-hover"
            @click="store.retryLoadPartition()"
          >
            重试加载
          </button>
        </div>

        <div
          v-else-if="isCompletedView"
          class="border border-border rounded-ylf bg-surface overflow-hidden divide-border divide-y"
        >
          <div v-if="!store.completedTasks.length" class="px-6 py-12 text-center">
            <span class="i-lucide-check-circle-2 text-accent-green-text/75 mx-auto mb-2 size-6 block" />
            <p class="text-sm text-fg font-medium">
              {{ store.searchQuery ? '没有匹配的已完成记录' : activeTheme.emptyTitle }}
            </p>
            <p class="text-xs text-fg-muted mt-1">
              {{ store.searchQuery ? '试试调整搜索关键词' : activeTheme.emptyDescription }}
            </p>
            <button
              v-if="store.searchQuery"
              type="button"
              class="text-xs text-brand font-medium mt-3 px-3 py-1.5 rounded-ylf-sm bg-brand-soft cursor-pointer transition hover:text-fg-onAccent hover:bg-brand"
              @click="clearSearch"
            >
              清空搜索
            </button>
          </div>

          <TaskItem
            v-for="task in store.completedTasks"
            :key="task.id"
            v-memo="[
              task.version,
              task.updatedAt,
              task.value,
              store.selectedTaskId === task.id,
              keyboardTaskId === task.id,
              showListBadges ? (task.value.listId ?? '') : '',
              showListBadges ? (getTaskListName(task.value.listId) ?? '') : '',
              showMyDayBadges,
              store.todayKey,
              isTaskReminderOverdue(task),
            ]"
            :task="task"
            :selected="store.selectedTaskId === task.id"
            :keyboard-focused="keyboardTaskId === task.id"
            :today-key="store.todayKey"
            :now-ms="store.nowMs"
            :list-name="getTaskListName(task.value.listId)"
            :show-list-badge="showListBadges"
            :show-my-day-badge="showMyDayBadges"
            @select="id => store.selectedTaskId = id"
            @toggle-complete="toggleCompleteWithUndo"
            @toggle-important="store.toggleTaskImportant"
          />
        </div>

        <template v-else>
          <!-- Planned view horizon groups -->
          <div v-if="store.plannedGroups.length" class="space-y-4">
            <div v-for="group in store.plannedGroups" :key="group.key" class="space-y-1.5">
              <div class="px-1 flex gap-2 items-center">
                <span class="rounded-ylf-pill h-2 w-2" :class="groupToneClasses[group.tone].dot" />
                <h2 class="text-xs font-semibold" :class="groupToneClasses[group.tone].badge">
                  {{ group.label }}
                </h2>
                <span class="text-[11px] text-fg-subtle tabular-nums">{{ group.tasks.length }}</span>
              </div>

              <div class="border border-border rounded-ylf bg-surface overflow-hidden divide-border divide-y">
                <TaskItem
                  v-for="task in group.tasks"
                  :key="task.id"
                  :task="task"
                  :selected="store.selectedTaskId === task.id"
                  :keyboard-focused="keyboardTaskId === task.id"
                  :today-key="store.todayKey"
                  :now-ms="store.nowMs"
                  :list-name="getTaskListName(task.value.listId)"
                  :show-list-badge="true"
                  :show-my-day-badge="showMyDayBadges"
                  @select="id => store.selectedTaskId = id"
                  @toggle-complete="toggleCompleteWithUndo"
                  @toggle-important="store.toggleTaskImportant"
                />
              </div>
            </div>
          </div>

          <div
            v-else-if="store.activeTasks.length"
            class="border border-border rounded-ylf bg-surface overflow-hidden divide-border divide-y"
          >
            <TaskItem
              v-for="task in store.activeTasks"
              :key="task.id"
              v-memo="[
                task.version,
                task.updatedAt,
                task.value,
                store.selectedTaskId === task.id,
                keyboardTaskId === task.id,
                showListBadges ? (task.value.listId ?? '') : '',
                showListBadges ? (getTaskListName(task.value.listId) ?? '') : '',
                showMyDayBadges,
                store.todayKey,
                isTaskReminderOverdue(task),
              ]"
              :task="task"
              :selected="store.selectedTaskId === task.id"
              :keyboard-focused="keyboardTaskId === task.id"
              :today-key="store.todayKey"
              :now-ms="store.nowMs"
              :list-name="getTaskListName(task.value.listId)"
              :show-list-badge="showListBadges"
              :show-my-day-badge="showMyDayBadges"
              @select="id => store.selectedTaskId = id"
              @toggle-complete="toggleCompleteWithUndo"
              @toggle-important="store.toggleTaskImportant"
            />
          </div>

          <div
            v-else
            class="px-6 py-12 text-center border border-border rounded-ylf border-dashed bg-surface/65"
          >
            <svg viewBox="0 0 64 48" class="text-brand/60 mx-auto mb-3 h-11 w-14" fill="none" aria-hidden="true">
              <rect x="6" y="8" width="52" height="32" rx="8" stroke="currentColor" stroke-width="2" stroke-dasharray="4 3" />
              <path d="M22 24.5L28 30.5L42 17.5" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
            <p class="text-sm text-fg font-medium">
              {{ store.searchQuery ? '没有匹配的待办事项' : activeTheme.emptyTitle }}
            </p>
            <p class="text-xs text-fg-muted mx-auto mt-1 max-w-360px">
              {{ store.searchQuery ? '试试清空搜索关键词或切换其他清单' : activeTheme.emptyDescription }}
            </p>
            <div class="mt-4">
              <button
                v-if="store.searchQuery"
                type="button"
                class="text-xs text-brand font-medium px-3.5 py-1.5 rounded-ylf-sm bg-brand-soft cursor-pointer transition hover:text-fg-onAccent hover:bg-brand"
                @click="clearSearch"
              >
                清空搜索
              </button>
              <button
                v-else
                type="button"
                class="text-xs text-brand font-medium px-3.5 py-1.5 rounded-ylf-sm bg-brand-soft inline-flex gap-1.5 cursor-pointer transition items-center hover:text-fg-onAccent hover:bg-brand"
                @click="focusQuickAdd"
              >
                <span class="i-lucide-plus size-3.5" />
                新建待办
              </button>
            </div>
          </div>

          <div v-if="store.completedTasks.length" class="pt-2">
            <button
              type="button"
              class="text-xs text-fg-muted font-medium mb-2 px-2 py-1 rounded-ylf-sm inline-flex gap-1.5 cursor-pointer transition items-center hover:text-fg hover:bg-bg-soft"
              @click="showCompleted = !showCompleted"
            >
              <span
                class="i-lucide-chevron-right size-4 transition-transform"
                :class="{ 'rotate-90': showCompleted }"
              />
              <span>已完成</span>
              <span class="tabular-nums">{{ store.completedTasks.length }}</span>
            </button>

            <div
              v-if="showCompleted"
              class="border border-border/80 rounded-ylf bg-surface/80 overflow-hidden divide-border divide-y"
            >
              <TaskItem
                v-for="task in store.completedTasks"
                :key="task.id"
                v-memo="[
                  task.version,
                  task.updatedAt,
                  task.value,
                  store.selectedTaskId === task.id,
                  keyboardTaskId === task.id,
                  showListBadges ? (task.value.listId ?? '') : '',
                  showListBadges ? (getTaskListName(task.value.listId) ?? '') : '',
                  showMyDayBadges,
                  store.todayKey,
                  isTaskReminderOverdue(task),
                ]"
                :task="task"
                :selected="store.selectedTaskId === task.id"
                :keyboard-focused="keyboardTaskId === task.id"
                :today-key="store.todayKey"
                :now-ms="store.nowMs"
                :list-name="getTaskListName(task.value.listId)"
                :show-list-badge="showListBadges"
                :show-my-day-badge="showMyDayBadges"
                @select="id => store.selectedTaskId = id"
                @toggle-complete="toggleCompleteWithUndo"
                @toggle-important="store.toggleTaskImportant"
              />
            </div>
          </div>
        </template>
      </div>
    </div>

    <MyDaySuggestionsDialog
      v-if="suggestionsOpen"
      v-model:open="suggestionsOpen"
    />
  </section>
</template>
