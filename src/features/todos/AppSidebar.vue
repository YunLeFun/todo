<script setup lang="ts">
import type { SmartViewKey, TodoListItem } from './store'
import { useDark, useToggle } from '@vueuse/core'
import { computed, defineAsyncComponent, ref } from 'vue'
import { useAuth } from '@/features/auth'
import AccountMenu from './AccountMenu.vue'
import { useTodoStore } from './store'
import { ACCENT_STYLES, getListAccentTone, SMART_VIEW_LIST } from './view-theme'

const emit = defineEmits<{
  navigate: []
  openShortcuts: []
}>()

const ListDialog = defineAsyncComponent(() => import('./ListDialog.vue'))
const DeleteListDialog = defineAsyncComponent(() => import('./DeleteListDialog.vue'))

const store = useTodoStore()
const { isAuthenticated, needsReauth } = useAuth()

const isDark = useDark({
  selector: 'html',
  attribute: 'class',
  valueDark: 'dark',
  valueLight: 'light',
})
const toggleDark = useToggle(isDark)

const listDialogOpen = ref(false)
const listDialogMode = ref<'create' | 'rename'>('create')
const editingList = ref<TodoListItem | null>(null)
const pendingDeleteList = ref<TodoListItem | null>(null)
const deleteDialogOpen = computed({
  get: () => Boolean(pendingDeleteList.value),
  set: (value: boolean) => {
    if (!value)
      pendingDeleteList.value = null
  },
})

function selectSmart(key: SmartViewKey) {
  store.activeNav = { type: 'smart', key }
  store.selectedTaskId = null
  emit('navigate')
}

function selectList(listId: string) {
  store.activeNav = { type: 'list', listId }
  store.selectedTaskId = null
  emit('navigate')
}

function openCreateList() {
  listDialogMode.value = 'create'
  editingList.value = null
  listDialogOpen.value = true
}

function openRenameList(list: TodoListItem) {
  listDialogMode.value = 'rename'
  editingList.value = list
  listDialogOpen.value = true
}

async function handleListDialogSubmit(title: string) {
  if (listDialogMode.value === 'create')
    await store.createList(title)
  else if (editingList.value)
    await store.renameList(editingList.value.id, title)
}

async function confirmDeleteList() {
  if (!pendingDeleteList.value)
    return
  await store.deleteList(pendingDeleteList.value.id)
  pendingDeleteList.value = null
}
</script>

<template>
  <aside class="border-r border-border bg-surface flex flex-col h-full w-272px select-none">
    <div class="px-4 pb-3 pt-4 flex items-center justify-between">
      <div class="flex gap-2.5 items-center">
        <span class="rounded-ylf-sm text-fg-onAccent grid h-8.5 w-8.5 place-items-center relative bg-hero shadow-soft-sm">
          <span class="i-lucide-check text-base font-bold" />
          <span
            v-if="isAuthenticated || needsReauth"
            class="rounded-ylf-pill h-2.5 w-2.5 ring-2 ring-surface absolute -bottom-0.5 -right-0.5"
            :class="needsReauth ? 'bg-palette-sun' : store.syncing ? 'bg-palette-cyan animate-pulse' : 'bg-palette-green'"
          />
        </span>
        <div>
          <span class="text-sm text-fg leading-tight font-semibold block font-heading">云乐坊待办</span>
          <span class="text-[11px] text-fg-muted block">todo.yunle.fun</span>
        </div>
      </div>

      <div class="flex gap-1 items-center">
        <button
          type="button"
          aria-label="查看键盘快捷键"
          title="键盘快捷键 (?)"
          class="rounded-ylf-sm text-fg-muted border border-border bg-bg-soft/60 grid h-8 w-8 cursor-pointer transition place-items-center hover:text-fg hover:border-border-strong hover:bg-bg-soft"
          @click="emit('openShortcuts')"
        >
          <span class="i-lucide-keyboard text-sm" />
        </button>

        <button
          type="button"
          :aria-label="isDark ? '切换亮色模式' : '切换暗色模式'"
          :title="isDark ? '切换亮色模式' : '切换暗色模式'"
          class="rounded-ylf-sm text-fg-muted border border-border bg-bg-soft/60 grid h-8 w-8 cursor-pointer transition place-items-center hover:text-fg hover:border-border-strong hover:bg-bg-soft"
          @click="toggleDark()"
        >
          <span :class="isDark ? 'i-lucide-sun text-sm text-palette-sun' : 'i-lucide-moon text-sm'" />
        </button>
      </div>
    </div>

    <nav aria-label="待办视图" class="px-2.5 py-2 flex-1 overflow-y-auto space-y-5">
      <ul class="space-y-0.5">
        <li v-for="view in SMART_VIEW_LIST" :key="view.key">
          <button
            type="button"
            class="rounded-ylf-sm text-sm px-2.5 py-1.5 flex gap-2.5 min-h-40px w-full cursor-pointer transition items-center relative"
            :class="store.activeNav.type === 'smart' && store.activeNav.key === view.key
              ? view.activeNavClass
              : 'text-fg hover:bg-bg-soft'"
            @click="selectSmart(view.key)"
          >
            <span
              class="rounded-ylf-xs shrink-0 grid h-6.5 w-6.5 transition-colors place-items-center"
              :class="store.activeNav.type === 'smart' && store.activeNav.key === view.key
                ? [view.iconBgClass, view.iconTextClass]
                : 'bg-bg-soft/80 text-fg-muted'"
            >
              <span class="text-sm" :class="view.icon" />
            </span>
            <span class="text-left flex-1 truncate">{{ view.label }}</span>
            <span
              v-if="store.smartCounts[view.key] > 0"
              class="text-xs px-1.5 py-0.5 tabular-nums"
              :class="store.activeNav.type === 'smart' && store.activeNav.key === view.key ? 'opacity-90 font-semibold' : 'text-fg-muted'"
            >
              {{ store.smartCounts[view.key] }}
            </span>
          </button>
        </li>
      </ul>

      <div>
        <div class="mb-1.5 px-2.5 flex items-center justify-between">
          <span class="text-xs text-fg-muted font-medium">自定义清单</span>
          <button
            type="button"
            aria-label="新建清单"
            title="新建清单"
            class="rounded-ylf-2xs text-fg-muted grid h-7 w-7 cursor-pointer transition place-items-center hover:text-fg hover:bg-bg-soft"
            @click="openCreateList"
          >
            <span class="i-lucide-plus text-sm" />
          </button>
        </div>

        <p v-if="!store.lists.length" class="text-xs text-fg-subtle px-2.5 py-2">
          暂无清单，点击右上角创建
        </p>

        <ul v-else class="space-y-0.5">
          <li v-for="list in store.lists" :key="list.id" class="group flex items-center relative">
            <button
              type="button"
              class="rounded-ylf-sm text-sm px-2.5 py-2 pr-16 flex gap-2.5 min-h-40px w-full cursor-pointer transition items-center"
              :class="store.activeNav.type === 'list' && store.activeNav.listId === list.id
                ? ACCENT_STYLES[getListAccentTone(list.id)].activeNavClass
                : 'text-fg hover:bg-bg-soft'"
              @click="selectList(list.id)"
            >
              <span
                class="rounded-ylf-pill shrink-0 h-2 w-2"
                :class="ACCENT_STYLES[getListAccentTone(list.id)].dotClass"
              />
              <span class="text-left flex-1 truncate">{{ list.title }}</span>
            </button>

            <div class="flex gap-0.5 items-center right-1.5 absolute">
              <span
                v-if="store.listTaskCounts.get(list.id)"
                class="text-xs text-fg-muted px-1.5 tabular-nums group-hover:hidden"
              >
                {{ store.listTaskCounts.get(list.id) }}
              </span>
              <button
                type="button"
                aria-label="重命名清单"
                class="touch-visible rounded-ylf-2xs text-fg-muted opacity-0 grid h-7 w-7 cursor-pointer transition place-items-center hover:text-fg hover:bg-surface focus-visible:opacity-100 group-hover:opacity-100"
                @click.stop="openRenameList(list)"
              >
                <span class="i-lucide-pencil text-xs" />
              </button>
              <button
                type="button"
                aria-label="删除清单"
                class="touch-visible rounded-ylf-2xs text-fg-muted opacity-0 grid h-7 w-7 cursor-pointer transition place-items-center hover:text-danger-text hover:bg-danger-soft focus-visible:opacity-100 group-hover:opacity-100"
                @click.stop="pendingDeleteList = list"
              >
                <span class="i-lucide-trash-2 text-xs" />
              </button>
            </div>
          </li>
        </ul>
      </div>
    </nav>

    <div class="safe-bottom p-3 border-t border-border">
      <AccountMenu />
    </div>

    <ListDialog
      v-if="listDialogOpen"
      v-model:open="listDialogOpen"
      :mode="listDialogMode"
      :initial-title="editingList?.title ?? ''"
      @submit="handleListDialogSubmit"
    />

    <DeleteListDialog
      v-if="pendingDeleteList"
      v-model:open="deleteDialogOpen"
      :list-title="pendingDeleteList.title"
      @confirm="confirmDeleteList"
    />
  </aside>
</template>
