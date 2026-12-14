<script setup lang="ts">
import { useOnline } from '@vueuse/core'
import { computed, shallowRef, watch } from 'vue'
import { getCategoryColorStyle, normalizeCategories, tagLookupKey } from '@/features/sync'
import { useTodoStore } from '@/features/todos/store'
import { useToast } from '@/features/todos/use-toast'
import MemberAvatar from './MemberAvatar.vue'
import SharedTaskItem from './SharedTaskItem.vue'
import { useSharedListsStore } from './store'

withDefaults(defineProps<{
  showQuickCopyBanner?: boolean
}>(), {
  showQuickCopyBanner: false,
})

const emit = defineEmits<{
  openSidebar: []
  openShareManage: []
  openSharedHelp: []
  dismissQuickCopyBanner: []
}>()

const todoStore = useTodoStore()
const sharedStore = useSharedListsStore()
const { showToast } = useToast()
const isOnline = useOnline()

const newTaskTitle = shallowRef('')
const adding = shallowRef(false)
const showCompleted = shallowRef(true)
const mutatingIds = shallowRef<Set<string>>(new Set())
let pendingCreateDraft: {
  listId: string
  membershipInstanceId: string
  title: string
  categories: string[]
  taskId: string
  mutationId: string
  uid: string
  sessionId: string
} | null = null

watch(
  [
    () => sharedStore.activeSharedListId,
    () => sharedStore.currentSessionScope(),
  ],
  ([nextListId, nextScope], [prevListId, prevScope]) => {
    if (
      nextListId !== prevListId
      || nextScope?.uid !== prevScope?.uid
      || nextScope?.sessionId !== prevScope?.sessionId
    ) {
      newTaskTitle.value = ''
      pendingCreateDraft = null
    }
  },
)

const listHeader = computed(() => sharedStore.activeSnapshot?.list ?? sharedStore.activeListSummary)
const activeMembers = computed(() => (sharedStore.activeSnapshot?.members ?? []).filter(m => m.active))
const isLoading = computed(() => Boolean(sharedStore.loadingListId && sharedStore.loadingListId === sharedStore.activeSharedListId && !sharedStore.activeSnapshot))
const hasActiveFilterOrSearch = computed(() => Boolean(sharedStore.searchQuery.trim() || sharedStore.selectedCategory))
const hasActiveTagOutsideList = computed(() => {
  if (!sharedStore.selectedCategory)
    return false
  const currentKey = tagLookupKey(sharedStore.selectedCategory)
  return !sharedStore.currentListCategories.some(item => tagLookupKey(item.label) === currentKey)
})

function toggleCategoryFilter(category: string) {
  const nextKey = tagLookupKey(category)
  const currentKey = sharedStore.selectedCategory
    ? tagLookupKey(sharedStore.selectedCategory)
    : ''
  sharedStore.selectedCategory = currentKey === nextKey
    ? null
    : category
}

function clearAllFilters() {
  sharedStore.searchQuery = ''
  sharedStore.selectedCategory = null
}

function setTaskBusy(taskId: string, busy: boolean) {
  const next = new Set(mutatingIds.value)
  if (busy)
    next.add(taskId)
  else
    next.delete(taskId)
  mutatingIds.value = next
}

async function handleCreateTask() {
  const listId = sharedStore.activeSharedListId
  const sessionScope = sharedStore.currentSessionScope()
  const membershipInstanceId = listHeader.value?.membershipInstanceId ?? ''
  const title = newTaskTitle.value.trim()
  if (!listId || !sessionScope || !title || adding.value)
    return
  const matchingPending = (
    pendingCreateDraft
    && pendingCreateDraft.listId === listId
    && pendingCreateDraft.membershipInstanceId === membershipInstanceId
    && pendingCreateDraft.title === title
    && pendingCreateDraft.uid === sessionScope.uid
    && pendingCreateDraft.sessionId === sessionScope.sessionId
  )
    ? pendingCreateDraft
    : null
  const draft = matchingPending ?? {
    listId,
    membershipInstanceId,
    title,
    categories: sharedStore.selectedCategory
      ? normalizeCategories([sharedStore.selectedCategory])
      : [],
    taskId: crypto.randomUUID(),
    mutationId: crypto.randomUUID(),
    uid: sessionScope.uid,
    sessionId: sessionScope.sessionId,
  }
  pendingCreateDraft = draft
  adding.value = true
  try {
    const created = await sharedStore.mutateTask(listId, {
      taskId: draft.taskId,
      mutationId: draft.mutationId,
      sessionScope,
      expectedVersion: 0,
      value: {
        title: draft.title,
        status: 'notStarted',
        ...(draft.categories.length > 0
          ? { categories: draft.categories }
          : {}),
      },
    })
    if (created) {
      if (pendingCreateDraft === draft)
        pendingCreateDraft = null
      if (sharedStore.activeSharedListId === listId)
        newTaskTitle.value = ''
    }
  }
  catch (error) {
    showToast({
      message: error instanceof Error
        ? error.message
        : '添加待办失败，请检查网络后重试',
      tone: 'warning',
    })
  }
  finally {
    adding.value = false
  }
}

async function handleToggleComplete(taskId: string) {
  const listId = sharedStore.activeSharedListId
  const task = sharedStore.activeSnapshot?.tasks.find(t => t.id === taskId)
  if (!listId || !task || !task.value || mutatingIds.value.has(taskId))
    return
  setTaskBusy(taskId, true)
  try {
    await sharedStore.mutateTask(listId, {
      taskId: task.id,
      expectedVersion: task.version,
      value: {
        ...task.value,
        status: task.value.status === 'completed'
          ? 'notStarted'
          : 'completed',
      },
      isQuickCompleteToggle: true,
    })
  }
  catch (error) {
    showToast({
      message: error instanceof Error
        ? error.message
        : '更新待办状态失败，请稍后重试',
      tone: 'warning',
    })
  }
  finally {
    setTaskBusy(taskId, false)
  }
}

async function handleToggleImportant(taskId: string) {
  const listId = sharedStore.activeSharedListId
  const task = sharedStore.activeSnapshot?.tasks.find(t => t.id === taskId)
  if (!listId || !task || !task.value || mutatingIds.value.has(taskId))
    return
  setTaskBusy(taskId, true)
  try {
    await sharedStore.mutateTask(listId, {
      taskId: task.id,
      expectedVersion: task.version,
      value: {
        ...task.value,
        importance: task.value.importance === 'high'
          ? 'normal'
          : 'high',
      },
    })
  }
  catch (error) {
    showToast({
      message: error instanceof Error
        ? error.message
        : '更新重要状态失败，请稍后重试',
      tone: 'warning',
    })
  }
  finally {
    setTaskBusy(taskId, false)
  }
}

async function handleManualRefresh() {
  const listId = sharedStore.activeSharedListId
  if (!listId)
    return
  await Promise.all([
    sharedStore.refreshInventory(),
    sharedStore.refreshSnapshot(listId),
  ]).catch(() => {})
}
</script>

<template>
  <main class="bg-bg flex flex-1 flex-col min-w-0 overflow-hidden">
    <header class="px-4 py-3.5 border-b border-border/75 bg-bg/90 shrink-0 backdrop-blur-xs sm:px-6">
      <div class="mx-auto flex gap-3 max-w-780px items-center justify-between">
        <div class="flex gap-2.5 min-w-0 items-center">
          <button
            type="button"
            aria-label="打开清单导航"
            class="text-fg-muted rounded-ylf-sm shrink-0 grid h-9 w-9 cursor-pointer transition place-items-center hover:text-fg hover:bg-fg/5 md:hidden"
            @click="emit('openSidebar')"
          >
            <span class="i-lucide-menu size-5" />
          </button>

          <div class="min-w-0">
            <div class="flex gap-2 items-center">
              <span class="i-lucide-users text-brand shrink-0 size-4.5" />
              <h1 class="text-lg text-fg font-heading font-semibold truncate sm:text-xl">
                {{ listHeader?.title ?? '共享项目清单' }}
              </h1>
              <span class="text-[11px] text-brand font-medium px-2 py-0.5 rounded-ylf-pill bg-brand-soft shrink-0">
                共享清单
              </span>
            </div>
            <p class="text-xs text-fg-muted mt-0.5 truncate">
              共 {{ activeMembers.length || sharedStore.activeListSummary?.memberCount || 1 }} 位协作者 · 待办 {{ sharedStore.activeTasks.length }} 项
            </p>
          </div>
        </div>

        <div class="flex shrink-0 gap-2 items-center">
          <div v-if="activeMembers.length" class="hidden items-center sm:flex -space-x-1.5">
            <MemberAvatar
              v-for="member in activeMembers.slice(0, 4)"
              :key="member.uid"
              :name="member.displayName"
              :uid="member.uid"
              size="sm"
            />
            <span
              v-if="activeMembers.length > 4"
              class="text-[10px] text-fg-muted font-medium rounded-full bg-fg/8 inline-flex h-6 w-6 items-center justify-center"
            >
              +{{ activeMembers.length - 4 }}
            </span>
          </div>

          <button
            type="button"
            title="刷新共享清单"
            aria-label="刷新共享清单"
            class="text-fg-muted border border-border rounded-ylf-sm bg-surface grid h-8 w-8 cursor-pointer transition place-items-center hover:text-fg hover:bg-bg-soft"
            @click="handleManualRefresh"
          >
            <span
              class="i-lucide-refresh-cw size-3.5"
              :class="sharedStore.loadingListId === sharedStore.activeSharedListId ? 'animate-spin' : ''"
            />
          </button>

          <button
            type="button"
            title="共享清单使用指南"
            aria-label="共享清单使用指南"
            class="text-fg-muted border border-border rounded-ylf-sm bg-surface grid h-8 w-8 cursor-pointer transition place-items-center hover:text-fg hover:bg-bg-soft"
            @click="emit('openSharedHelp')"
          >
            <span class="i-lucide-circle-help size-3.5" />
          </button>

          <button
            type="button"
            class="text-xs text-fg font-medium px-3 border border-border rounded-ylf-sm bg-surface inline-flex gap-1.5 h-8 cursor-pointer transition items-center hover:bg-bg-soft"
            @click="emit('openShareManage')"
          >
            <span class="i-lucide-user-plus size-3.5" />
            <span>分享与成员</span>
          </button>
        </div>
      </div>

      <div class="mx-auto mt-2.5 flex gap-2 max-w-780px items-center">
        <div class="flex-1 relative">
          <span class="i-lucide-search text-fg-subtle size-3.5 pointer-events-none left-3 top-1/2 absolute -translate-y-1/2" />
          <input
            v-model="sharedStore.searchQuery"
            type="search"
            placeholder="搜索共享待办、备注、标签或子步骤…"
            class="text-xs text-fg py-1.5 pl-8 pr-3 outline-none border border-border/75 rounded-ylf-sm bg-[var(--todo-well-bg)] w-full transition focus:border-brand focus:bg-surface"
          >
        </div>
      </div>
    </header>

    <div class="px-4 pb-24 pt-5 flex-1 overflow-y-auto sm:px-6 md:pb-8">
      <div class="mx-auto max-w-780px space-y-4">
        <div
          v-if="showQuickCopyBanner"
          class="px-3.5 py-2.5 border border-brand/25 rounded-ylf bg-brand-soft/65 flex flex-wrap gap-2.5 items-center justify-between"
        >
          <p class="text-xs text-fg leading-relaxed flex-1 min-w-180px">
            已从个人清单复制创建 · 原个人清单保持不变，两份清单各自更新
          </p>
          <div class="flex shrink-0 gap-1.5 items-center">
            <button
              type="button"
              class="text-xs text-fg-onAccent font-medium px-3 rounded-ylf-xs bg-brand inline-flex gap-1.5 h-7 cursor-pointer transition items-center hover:bg-brand-hover"
              @click="emit('dismissQuickCopyBanner'); emit('openShareManage')"
            >
              <span class="i-lucide-user-plus size-3.5" />
              <span>邀请成员</span>
            </button>
            <button
              type="button"
              aria-label="关闭提示"
              class="text-fg-muted rounded-ylf-xs grid h-7 w-7 cursor-pointer transition place-items-center hover:text-fg hover:bg-fg/8"
              @click="emit('dismissQuickCopyBanner')"
            >
              <span class="i-lucide-x size-3.5" />
            </button>
          </div>
        </div>

        <div
          v-if="!isOnline"
          class="text-xs text-warning-text px-3.5 py-2.5 border border-warning/35 rounded-ylf bg-warning-soft flex gap-2 items-center"
        >
          <span class="i-lucide-wifi-off shrink-0 size-4" />
          <span>当前处于离线状态：共享清单可浏览已加载内容，新增或修改待办需要联网保存。</span>
        </div>

        <form
          class="px-3 py-2 border border-transparent rounded-ylf-sm bg-[var(--todo-well-bg)] flex gap-2.5 transition-colors items-center focus-within:border-brand/35 focus-within:bg-[var(--todo-well-hover)]"
          @submit.prevent="handleCreateTask"
        >
          <span class="i-lucide-plus text-brand shrink-0 size-4" />
          <input
            v-model="newTaskTitle"
            type="text"
            maxlength="512"
            :disabled="!isOnline || adding"
            placeholder="输入项目待办，按 Enter 立即共享给所有成员…"
            class="text-sm text-fg outline-none bg-transparent flex-1 min-w-0 placeholder:text-fg-subtle disabled:opacity-55"
          >
          <span
            v-if="sharedStore.selectedCategory"
            class="text-[11px] px-2 py-0.5 border rounded-ylf-pill inline-flex shrink-0 gap-1 max-w-110px items-center"
            :class="getCategoryColorStyle(sharedStore.selectedCategory).pill"
          >
            <span class="rounded-full shrink-0 h-1.5 w-1.5" :class="getCategoryColorStyle(sharedStore.selectedCategory).dot" aria-hidden="true" />
            <span class="truncate">{{ sharedStore.selectedCategory }}</span>
          </span>
          <button
            v-if="newTaskTitle.trim()"
            type="submit"
            :disabled="!isOnline || adding"
            class="text-xs text-fg-onAccent font-medium px-3 rounded-ylf-xs bg-brand shrink-0 h-7 cursor-pointer transition hover:bg-brand-hover disabled:opacity-55"
          >
            {{ adding ? '提交中…' : '添加' }}
          </button>
        </form>

        <div
          v-if="sharedStore.currentListCategories.length > 0 || sharedStore.selectedCategory"
          role="region"
          aria-label="共享清单标签筛选"
          class="flex flex-wrap gap-1.5 items-center"
        >
          <button
            type="button"
            class="text-xs px-2.5 py-1 border rounded-ylf-pill cursor-pointer transition"
            :class="!sharedStore.selectedCategory
              ? 'border-brand/40 bg-brand-soft text-brand font-medium'
              : 'border-border/70 bg-surface text-fg-muted hover:text-fg hover:bg-fg/4'"
            @click="sharedStore.selectedCategory = null"
          >
            全部
          </button>
          <button
            v-if="hasActiveTagOutsideList && sharedStore.selectedCategory"
            type="button"
            class="text-xs px-2.5 py-1 border rounded-ylf-pill inline-flex gap-1.5 max-w-180px cursor-pointer transition items-center"
            :class="getCategoryColorStyle(sharedStore.selectedCategory).activePill"
            @click="sharedStore.selectedCategory = null"
          >
            <span class="rounded-full shrink-0 h-1.5 w-1.5" :class="getCategoryColorStyle(sharedStore.selectedCategory).dot" aria-hidden="true" />
            <span class="truncate">{{ sharedStore.selectedCategory }}</span>
            <span class="i-lucide-x shrink-0 size-3" />
          </button>
          <button
            v-for="item in sharedStore.currentListCategories"
            :key="item.label"
            type="button"
            class="text-xs px-2.5 py-1 border rounded-ylf-pill inline-flex gap-1.5 max-w-180px cursor-pointer transition items-center"
            :class="sharedStore.selectedCategory && tagLookupKey(sharedStore.selectedCategory) === tagLookupKey(item.label)
              ? getCategoryColorStyle(item.label).activePill
              : 'border-border/70 bg-surface text-fg-muted hover:text-fg hover:bg-fg/4'"
            @click="toggleCategoryFilter(item.label)"
          >
            <span class="rounded-full shrink-0 h-1.5 w-1.5" :class="getCategoryColorStyle(item.label).dot" aria-hidden="true" />
            <span class="truncate">{{ item.label }}</span>
            <span class="text-[11px] opacity-70 shrink-0 tabular-nums">{{ item.count }}</span>
          </button>
        </div>

        <div v-if="isLoading" class="text-xs text-fg-muted py-10 text-center">
          正在加载共享项目待办…
        </div>

        <template v-else>
          <div v-if="sharedStore.activeTasks.length === 0 && sharedStore.completedTasks.length === 0" class="py-10">
            <div v-if="hasActiveFilterOrSearch" class="mx-auto p-5 text-center border border-border/75 rounded-ylf bg-surface/70 max-w-520px space-y-3">
              <p class="text-sm text-fg font-medium">
                没有匹配的共享待办
              </p>
              <p class="text-xs text-fg-muted leading-relaxed">
                试试调整搜索关键词或清除当前标签筛选。
              </p>
              <button
                type="button"
                class="text-xs text-brand font-medium px-3.5 py-1.5 rounded-ylf-sm bg-brand-soft cursor-pointer transition hover:text-fg-onAccent hover:bg-brand"
                @click="clearAllFilters"
              >
                {{ sharedStore.selectedCategory && !sharedStore.searchQuery ? '清除标签筛选' : '清空筛选条件' }}
              </button>
            </div>
            <div v-else class="mx-auto p-5 text-center border border-border/75 rounded-ylf bg-surface/70 max-w-520px space-y-3">
              <p class="text-sm text-fg font-medium">
                共享项目清单已就绪，开始一起推进待办
              </p>
              <p class="text-xs text-fg-muted leading-relaxed">
                ① 上方直接添加项目待办 · ② 点击「分享与成员」复制链接发给协作者 · ③ 伙伴打开链接即可加入并互相指派、完成待办。
              </p>
              <div class="pt-1 flex flex-wrap gap-2 items-center justify-center">
                <button
                  type="button"
                  class="text-xs text-fg-onAccent font-medium px-3.5 rounded-ylf-sm bg-brand inline-flex gap-1.5 h-8 cursor-pointer transition items-center hover:bg-brand-hover"
                  @click="emit('openShareManage')"
                >
                  <span class="i-lucide-user-plus size-3.5" />
                  <span>生成邀请链接</span>
                </button>
                <button
                  type="button"
                  class="text-xs text-fg font-medium px-3 border border-border rounded-ylf-sm bg-surface inline-flex gap-1.5 h-8 cursor-pointer transition items-center hover:bg-bg-soft"
                  @click="emit('openSharedHelp')"
                >
                  <span class="i-lucide-circle-help size-3.5" />
                  <span>使用说明</span>
                </button>
              </div>
            </div>
          </div>

          <div v-if="sharedStore.activeTasks.length > 0" class="space-y-2">
            <SharedTaskItem
              v-for="task in sharedStore.activeTasks"
              :key="task.id"
              :task="task"
              :selected="sharedStore.selectedTaskId === task.id"
              :today-key="todoStore.todayKey"
              :members-map="sharedStore.activeMembersMap"
              :submitting="mutatingIds.has(task.id)"
              @select="sharedStore.selectedTaskId = $event"
              @toggle-complete="handleToggleComplete"
              @toggle-important="handleToggleImportant"
              @select-category="toggleCategoryFilter"
            />
          </div>

          <div v-if="sharedStore.completedTasks.length > 0" class="pt-2">
            <button
              type="button"
              class="text-xs text-fg-muted font-medium px-2 py-1 rounded-ylf-xs inline-flex gap-1.5 cursor-pointer transition items-center hover:text-fg hover:bg-fg/5"
              @click="showCompleted = !showCompleted"
            >
              <span :class="showCompleted ? 'i-lucide-chevron-down size-3.5' : 'i-lucide-chevron-right size-3.5'" />
              <span>已完成（{{ sharedStore.completedTasks.length }}）</span>
            </button>

            <div v-if="showCompleted" class="mt-2 space-y-2">
              <SharedTaskItem
                v-for="task in sharedStore.completedTasks"
                :key="task.id"
                :task="task"
                :selected="sharedStore.selectedTaskId === task.id"
                :today-key="todoStore.todayKey"
                :members-map="sharedStore.activeMembersMap"
                :submitting="mutatingIds.has(task.id)"
                @select="sharedStore.selectedTaskId = $event"
                @toggle-complete="handleToggleComplete"
                @toggle-important="handleToggleImportant"
                @select-category="toggleCategoryFilter"
              />
            </div>
          </div>
        </template>
      </div>
    </div>
  </main>
</template>
