<script setup lang="ts">
import type { TodoSortMode } from './store'
import { refDebounced, useOnline } from '@vueuse/core'
import { computed, nextTick, ref, watch } from 'vue'
import { useAuth } from '@/features/auth'
import QuickAddBar from './QuickAddBar.vue'
import { useTodoStore } from './store'
import TaskItem from './TaskItem.vue'

const emit = defineEmits<{
  openSidebar: []
}>()

const store = useTodoStore()
const { isAuthenticated, needsReauth, startLogin } = useAuth()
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

const visibleActiveCount = computed(() => {
  return isCompletedView.value ? store.completedTasks.length : store.activeTasks.length
})

const todaySummary = computed(() => {
  const dateText = new Intl.DateTimeFormat('zh-CN', {
    month: 'long',
    day: 'numeric',
    weekday: 'short',
  }).format(new Date())
  if (!isOnline.value)
    return `${dateText} · 当前离线，更改保存在本地`
  if (isAuthenticated.value && store.pendingCount > 0)
    return `${dateText} · 有 ${store.pendingCount} 条待上传更改`
  return dateText
})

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
    rawSearch.value = ''
    store.searchQuery = ''
  }
}

defineExpose({ focusQuickAdd, focusSearch })
</script>

<template>
  <section class="todo-canvas-bg flex flex-1 flex-col min-w-0">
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

          <div class="min-w-0">
            <div class="flex gap-2 items-center">
              <h1 class="text-lg text-fg leading-tight font-semibold truncate">
                {{ store.currentHeading }}
              </h1>
              <span class="rounded-ylf-pill text-xs text-fg-muted px-2 py-0.5 bg-bg-soft tabular-nums">
                {{ visibleActiveCount }}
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
              class="rounded-ylf-sm text-xs text-fg pl-8 pr-3 outline-none border border-border bg-bg h-8.5 w-40 transition focus:border-brand focus:w-52"
            >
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
            @click="store.syncNow()"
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

      <div v-if="mobileSearchOpen" class="mx-auto mt-2.5 max-w-780px sm:hidden">
        <input
          ref="mobileSearchInputRef"
          v-model="rawSearch"
          type="search"
          placeholder="搜索待办关键词…"
          class="rounded-ylf-sm text-sm text-fg px-3 py-2 outline-none border border-border bg-bg w-full focus:border-brand"
        >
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
          @create="store.createTask"
        />

        <div
          v-if="isCompletedView"
          class="rounded-ylf border border-border bg-surface overflow-hidden divide-border divide-y"
        >
          <p v-if="!store.completedTasks.length" class="text-sm text-fg-muted px-4 py-12 text-center">
            还没有已完成的待办记录。
          </p>
          <TaskItem
            v-for="task in store.completedTasks"
            :key="task.id"
            :task="task"
            :selected="store.selectedTaskId === task.id"
            :list-name="task.value.listId ? store.listTitleMap.get(task.value.listId) : undefined"
            :show-list-badge="showListBadges"
            @select="id => store.selectedTaskId = id"
            @toggle-complete="store.toggleTaskComplete"
            @toggle-important="store.toggleTaskImportant"
          />
        </div>

        <template v-else>
          <div
            v-if="store.activeTasks.length"
            class="rounded-ylf border border-border bg-surface overflow-hidden divide-border divide-y shadow-soft-sm"
          >
            <TaskItem
              v-for="task in store.activeTasks"
              :key="task.id"
              :task="task"
              :selected="store.selectedTaskId === task.id"
              :list-name="task.value.listId ? store.listTitleMap.get(task.value.listId) : undefined"
              :show-list-badge="showListBadges"
              @select="id => store.selectedTaskId = id"
              @toggle-complete="store.toggleTaskComplete"
              @toggle-important="store.toggleTaskImportant"
            />
          </div>

          <div
            v-else
            class="rounded-ylf px-6 py-12 text-center border border-border border-dashed bg-surface/65"
          >
            <span class="i-lucide-sparkles text-2xl text-brand/75 mx-auto mb-2 block" />
            <p class="text-sm text-fg font-medium">
              {{ store.searchQuery ? '没有匹配的待办事项' : '当前视图暂无待办' }}
            </p>
            <p class="text-xs text-fg-muted mt-1">
              {{ store.searchQuery ? '试试清空搜索关键词或切换其他清单' : '在上方输入框写下第一件事，支持断网编辑与多端同步' }}
            </p>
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
                :task="task"
                :selected="store.selectedTaskId === task.id"
                :list-name="task.value.listId ? store.listTitleMap.get(task.value.listId) : undefined"
                :show-list-badge="showListBadges"
                @select="id => store.selectedTaskId = id"
                @toggle-complete="store.toggleTaskComplete"
                @toggle-important="store.toggleTaskImportant"
              />
            </div>
          </div>
        </template>
      </div>
    </div>
  </section>
</template>
