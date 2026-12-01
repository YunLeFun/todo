<script setup lang="ts">
import type { TodoSortMode } from './store'
import { refDebounced, useOnline } from '@vueuse/core'
import { computed, nextTick, ref, watch } from 'vue'
import { useAuth } from '@/features/auth'
import { formatHeaderDate } from './date-utils'
import QuickAddBar from './QuickAddBar.vue'
import { useTodoStore } from './store'
import TaskItem from './TaskItem.vue'
import { useToast } from './use-toast'
import { ACCENT_STYLES, getListAccentTone, SMART_VIEW_META } from './view-theme'

interface Props {
  keyboardTaskId?: string | null
}

withDefaults(defineProps<Props>(), {
  keyboardTaskId: null,
})

const emit = defineEmits<{
  openSidebar: []
}>()

const RING_RADIUS = 9
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS

const store = useTodoStore()
const { sessionId, isAuthenticated, needsReauth, startLogin } = useAuth()
const { showToast } = useToast()
const isOnline = useOnline()

const quickAddRef = ref<InstanceType<typeof QuickAddBar> | null>(null)
const searchInputRef = ref<HTMLInputElement | null>(null)
const mobileSearchInputRef = ref<HTMLInputElement | null>(null)
const showCompleted = ref(false)
const mobileSearchOpen = ref(false)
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

const isCompletedView = computed(() => store.activeNav.type === 'smart' && store.activeNav.key === 'completed')
const showListBadges = computed(() => store.activeNav.type === 'smart')

const activeTheme = computed(() => {
  const nav = store.activeNav
  if (nav.type === 'smart') {
    const meta = SMART_VIEW_META[nav.key]
    return {
      icon: meta.icon,
      ...ACCENT_STYLES[
        nav.key === 'important'
          ? 'sun'
          : nav.key === 'planned'
            ? 'cyan'
            : nav.key === 'completed'
              ? 'green'
              : 'blue'
      ],
      emptyTitle: meta.emptyTitle,
      emptyDescription: meta.emptyDescription,
    }
  }
  const tone = getListAccentTone(nav.listId)
  return {
    icon: 'i-lucide-list-todo',
    ...ACCENT_STYLES[tone],
    emptyTitle: '这个清单还是空的',
    emptyDescription: '在上方写下第一件事，它会自动归类到此清单中',
  }
})

const visibleActiveCount = computed(() => {
  return isCompletedView.value ? store.completedTasks.length : store.activeTasks.length
})

const ringDashoffset = computed(() => {
  const pct = store.viewProgress.percent
  return RING_CIRCUMFERENCE * (1 - pct / 100)
})

const todaySummary = computed(() => {
  const dateText = formatHeaderDate(store.todayKey)
  if (!isOnline.value)
    return `${dateText} · 当前离线，更改保存在本地`
  if (isAuthenticated.value && store.pendingCount > 0)
    return `${dateText} · 有 ${store.pendingCount} 条待上传更改`
  return dateText
})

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

function getTaskListTone(listId?: string) {
  return listId
    ? getListAccentTone(listId)
    : 'blue'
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

  showToast({
    message: `已完成「${title}」`,
    tone: 'success',
    scopeKey: `${originUid}:${originSessionId ?? ''}`,
    actionLabel: '撤销',
    onAction: async () => {
      if (store.activeUid !== originUid || sessionId.value !== originSessionId)
        return
      await store.undoCompleteTask(taskId, completion.seq, completion.previousStatus)
    },
  })
}

async function handleManualSync() {
  const originUid = store.activeUid
  const originSessionId = sessionId.value
  const outcome = await store.syncNow()
  if (store.activeUid !== originUid || sessionId.value !== originSessionId)
    return
  if (outcome === 'synced' && store.pendingCount === 0)
    showToast({ message: '已与云端保持同步', tone: 'success' })
  else if (outcome === 'offline')
    showToast({ message: '当前处于离线状态，恢复网络后将自动同步', tone: 'warning' })
  else if (outcome === 'reauth_required')
    showToast({ message: '登录授权已过期，请重新授权后再同步', tone: 'warning' })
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
    <header class="px-4 py-3 border-b border-border bg-surface/85 backdrop-blur-md sm:px-6">
      <div class="mx-auto flex gap-3 max-w-780px items-center justify-between">
        <div class="flex gap-2.5 min-w-0 items-center">
          <button
            type="button"
            aria-label="打开侧边栏"
            class="rounded-ylf-sm text-fg-muted border border-border bg-surface shrink-0 grid h-9 w-9 cursor-pointer place-items-center hover:text-fg hover:bg-bg-soft md:hidden"
            @click="emit('openSidebar')"
          >
            <span class="i-lucide-menu text-base" />
          </button>

          <span
            class="rounded-ylf-sm shrink-0 h-9 w-9 hidden place-items-center sm:grid"
            :class="[activeTheme.iconBgClass, activeTheme.iconTextClass]"
          >
            <span class="text-lg" :class="activeTheme.icon" />
          </span>

          <div class="min-w-0">
            <div class="flex gap-2 items-center">
              <h1 class="text-lg text-fg leading-tight font-semibold truncate font-heading">
                {{ store.currentHeading }}
              </h1>
              <span class="rounded-ylf-pill text-xs text-fg-muted px-2 py-0.5 bg-bg-soft tabular-nums">
                {{ visibleActiveCount }}
              </span>

              <span
                v-if="store.initialized && store.viewProgress.total > 0 && !isCompletedView"
                :title="`当前视图已完成 ${store.viewProgress.completed} / ${store.viewProgress.total} 项 (${store.viewProgress.percent}%)`"
                class="rounded-ylf-pill text-[11px] text-fg-muted px-2 py-0.5 bg-bg-soft/90 gap-1.5 hidden items-center tabular-nums sm:inline-flex"
              >
                <svg viewBox="0 0 24 24" class="h-4 w-4 -rotate-90" aria-hidden="true">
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

        <div class="flex gap-1.5 items-center sm:gap-2">
          <button
            type="button"
            aria-label="搜索待办"
            class="rounded-ylf-sm text-fg-muted border border-border bg-surface grid h-8.5 w-8.5 cursor-pointer place-items-center hover:text-fg hover:bg-bg-soft sm:hidden"
            @click="toggleMobileSearch"
          >
            <span :class="mobileSearchOpen ? 'i-lucide-x text-sm' : 'i-lucide-search text-sm'" />
          </button>

          <label class="hidden relative sm:block">
            <span class="i-lucide-search text-sm text-fg-subtle pointer-events-none left-2.5 top-1/2 absolute -translate-y-1/2" />
            <input
              ref="searchInputRef"
              v-model="rawSearch"
              type="search"
              placeholder="搜索待办 (/)"
              class="rounded-ylf-sm text-xs text-fg pl-8 pr-7 outline-none border border-border bg-bg h-8.5 w-40 transition focus:border-brand focus:w-54"
            >
            <button
              v-if="rawSearch"
              type="button"
              aria-label="清空搜索"
              class="rounded-ylf-2xs text-fg-muted grid h-5 w-5 cursor-pointer right-1.5 top-1/2 place-items-center absolute hover:text-fg hover:bg-bg-soft -translate-y-1/2"
              @click="clearSearch"
            >
              <span class="i-lucide-x text-xs" />
            </button>
          </label>

          <button
            v-if="!isCompletedView"
            type="button"
            title="切换排序方式"
            class="rounded-ylf-sm text-xs text-fg-muted px-2.5 border border-border bg-surface inline-flex gap-1 h-8.5 cursor-pointer transition items-center hover:text-fg hover:bg-bg-soft"
            @click="cycleSortMode"
          >
            <span class="i-lucide-arrow-up-down text-xs" />
            <span class="hidden sm:inline">{{ sortLabels[store.sortMode] }}</span>
          </button>

          <button
            v-if="isAuthenticated"
            type="button"
            :disabled="store.syncing || !isOnline"
            :title="isOnline ? '立即同步' : '当前离线'"
            class="rounded-ylf-sm text-xs text-fg-muted font-medium px-2.5 border border-border bg-surface inline-flex gap-1.5 h-8.5 cursor-pointer transition items-center hover:text-fg hover:bg-bg-soft disabled:opacity-55 disabled:cursor-not-allowed"
            @click="handleManualSync"
          >
            <span
              :class="isOnline
                ? ['i-lucide-refresh-cw text-sm', store.syncing ? 'animate-spin text-brand' : '']
                : 'i-lucide-wifi-off text-sm text-palette-coral'"
            />
            <span class="hidden sm:inline">{{ !isOnline ? '离线' : store.syncing ? '同步中' : '同步' }}</span>
          </button>
        </div>
      </div>

      <div v-if="mobileSearchOpen" class="mx-auto mt-2.5 max-w-780px relative sm:hidden">
        <input
          ref="mobileSearchInputRef"
          v-model="rawSearch"
          type="search"
          placeholder="搜索待办关键词…"
          class="rounded-ylf-sm text-sm text-fg px-3 py-2 pr-8 outline-none border border-border bg-bg w-full focus:border-brand"
        >
        <button
          v-if="rawSearch"
          type="button"
          aria-label="清空搜索"
          class="rounded-ylf-2xs text-fg-muted grid h-6 w-6 cursor-pointer right-2 top-1/2 place-items-center absolute hover:text-fg -translate-y-1/2"
          @click="clearSearch"
        >
          <span class="i-lucide-x text-xs" />
        </button>
      </div>
    </header>

    <div class="px-4 pb-24 pt-5 flex-1 overflow-y-auto sm:px-6 md:pb-8">
      <div class="mx-auto max-w-780px space-y-4">
        <div
          v-if="needsReauth"
          class="rounded-ylf text-sm text-warning-text px-4 py-3 border border-warning/35 bg-warning-soft flex flex-wrap gap-3 items-center justify-between"
        >
          <div class="flex gap-2.5 items-center">
            <span class="i-lucide-key-round text-base shrink-0" />
            <span>云乐坊登录授权已过期。你离线编辑的 {{ store.pendingCount }} 条更改已安全保留，重新登录后继续提交。</span>
          </div>
          <button
            type="button"
            class="rounded-ylf-sm text-xs text-fg-onAccent font-medium px-3 py-1.5 bg-brand cursor-pointer hover:bg-brand-hover"
            @click="startLogin"
          >
            重新授权
          </button>
        </div>

        <div
          v-for="notice in store.notices"
          :key="notice.id"
          class="rounded-ylf text-xs px-3.5 py-2.5 border flex gap-3 items-center justify-between"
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
            <span class="i-lucide-x text-xs" />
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
          class="rounded-ylf border border-border bg-surface overflow-hidden divide-border divide-y"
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
          class="rounded-ylf px-6 py-12 text-center border border-danger/30 bg-surface shadow-soft-sm"
        >
          <span class="i-lucide-alert-triangle text-2xl text-danger-text mx-auto mb-2 block" />
          <p class="text-sm text-fg font-medium">
            读取本地待办数据时出现异常
          </p>
          <p class="text-xs text-fg-muted mt-1">
            {{ store.loadError }}
          </p>
          <button
            type="button"
            class="rounded-ylf-sm text-xs text-fg-onAccent font-medium mt-4 px-4 py-2 bg-brand cursor-pointer transition hover:bg-brand-hover"
            @click="store.retryLoadPartition()"
          >
            重试加载
          </button>
        </div>

        <div
          v-else-if="isCompletedView"
          class="rounded-ylf border border-border bg-surface overflow-hidden divide-border divide-y shadow-soft-sm"
        >
          <div v-if="!store.completedTasks.length" class="px-6 py-12 text-center">
            <span class="i-lucide-check-circle-2 text-2xl text-accent-green-text/75 mx-auto mb-2 block" />
            <p class="text-sm text-fg font-medium">
              {{ store.searchQuery ? '没有匹配的已完成记录' : activeTheme.emptyTitle }}
            </p>
            <p class="text-xs text-fg-muted mt-1">
              {{ store.searchQuery ? '试试调整搜索关键词' : activeTheme.emptyDescription }}
            </p>
            <button
              v-if="store.searchQuery"
              type="button"
              class="rounded-ylf-sm text-xs text-brand font-medium mt-3 px-3 py-1.5 bg-brand-soft cursor-pointer transition hover:text-fg-onAccent hover:bg-brand"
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
              store.todayKey,
            ]"
            :task="task"
            :selected="store.selectedTaskId === task.id"
            :keyboard-focused="keyboardTaskId === task.id"
            :today-key="store.todayKey"
            :list-name="getTaskListName(task.value.listId)"
            :list-tone="getTaskListTone(task.value.listId)"
            :show-list-badge="showListBadges"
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

              <div class="rounded-ylf border border-border bg-surface overflow-hidden divide-border divide-y shadow-soft-sm">
                <TaskItem
                  v-for="task in group.tasks"
                  :key="task.id"
                  :task="task"
                  :selected="store.selectedTaskId === task.id"
                  :keyboard-focused="keyboardTaskId === task.id"
                  :today-key="store.todayKey"
                  :list-name="getTaskListName(task.value.listId)"
                  :list-tone="getTaskListTone(task.value.listId)"
                  :show-list-badge="true"
                  @select="id => store.selectedTaskId = id"
                  @toggle-complete="toggleCompleteWithUndo"
                  @toggle-important="store.toggleTaskImportant"
                />
              </div>
            </div>
          </div>

          <div
            v-else-if="store.activeTasks.length"
            class="rounded-ylf border border-border bg-surface overflow-hidden divide-border divide-y shadow-soft-sm"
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
                store.todayKey,
              ]"
              :task="task"
              :selected="store.selectedTaskId === task.id"
              :keyboard-focused="keyboardTaskId === task.id"
              :today-key="store.todayKey"
              :list-name="getTaskListName(task.value.listId)"
              :list-tone="getTaskListTone(task.value.listId)"
              :show-list-badge="showListBadges"
              @select="id => store.selectedTaskId = id"
              @toggle-complete="toggleCompleteWithUndo"
              @toggle-important="store.toggleTaskImportant"
            />
          </div>

          <div
            v-else
            class="rounded-ylf px-6 py-12 text-center border border-border border-dashed bg-surface/65"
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
                class="rounded-ylf-sm text-xs text-brand font-medium px-3.5 py-1.5 bg-brand-soft cursor-pointer transition hover:text-fg-onAccent hover:bg-brand"
                @click="clearSearch"
              >
                清空搜索
              </button>
              <button
                v-else
                type="button"
                class="rounded-ylf-sm text-xs text-brand font-medium px-3.5 py-1.5 bg-brand-soft inline-flex gap-1.5 cursor-pointer transition items-center hover:text-fg-onAccent hover:bg-brand"
                @click="focusQuickAdd"
              >
                <span class="i-lucide-plus text-xs" />
                新建待办
              </button>
            </div>
          </div>

          <div v-if="store.completedTasks.length" class="pt-2">
            <button
              type="button"
              class="rounded-ylf-sm text-xs text-fg-muted font-medium mb-2 px-2 py-1 inline-flex gap-1.5 cursor-pointer transition items-center hover:text-fg hover:bg-bg-soft"
              @click="showCompleted = !showCompleted"
            >
              <span
                class="i-lucide-chevron-right text-sm transition-transform"
                :class="{ 'rotate-90': showCompleted }"
              />
              <span>已完成</span>
              <span class="tabular-nums">{{ store.completedTasks.length }}</span>
            </button>

            <div
              v-if="showCompleted"
              class="rounded-ylf border border-border bg-surface overflow-hidden divide-border divide-y"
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
                  store.todayKey,
                ]"
                :task="task"
                :selected="store.selectedTaskId === task.id"
                :keyboard-focused="keyboardTaskId === task.id"
                :today-key="store.todayKey"
                :list-name="getTaskListName(task.value.listId)"
                :list-tone="getTaskListTone(task.value.listId)"
                :show-list-badge="showListBadges"
                @select="id => store.selectedTaskId = id"
                @toggle-complete="toggleCompleteWithUndo"
                @toggle-important="store.toggleTaskImportant"
              />
            </div>
          </div>
        </template>
      </div>
    </div>
  </section>
</template>
