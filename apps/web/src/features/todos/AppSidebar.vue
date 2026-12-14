<script setup lang="ts">
import type { SmartViewKey, TodoListGroupView, TodoListItem } from './store'
import { useDark, useToggle } from '@vueuse/core'
import {
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuRoot,
  DropdownMenuTrigger,
} from 'reka-ui'
import { computed, defineAsyncComponent, ref } from 'vue'
import { getAppSubtitle } from '@/config/env'
import { useAuth } from '@/features/auth'
import { useSharedListsStore } from '@/features/shared/store'
import AccountMenu from './AccountMenu.vue'
import SidebarListItem from './SidebarListItem.vue'
import { useTodoStore } from './store'
import { SMART_VIEW_LIST } from './view-theme'

const emit = defineEmits<{
  navigate: []
  openShortcuts: []
  openMicrosoftImport: []
  openIntegrations: []
  openDownloads: []
  openCreateSharedList: [sourceListId?: string]
  openSharedHelp: []
}>()

const ListDialog = defineAsyncComponent(() => import('./ListDialog.vue'))
const DeleteListDialog = defineAsyncComponent(() => import('./DeleteListDialog.vue'))
const GroupDialog = defineAsyncComponent(() => import('./GroupDialog.vue'))
const UngroupDialog = defineAsyncComponent(() => import('./UngroupDialog.vue'))

const store = useTodoStore()
const sharedStore = useSharedListsStore()
const { isAuthenticated, needsReauth, startLogin } = useAuth()

const shareListActionLabel = computed(() => {
  if (isAuthenticated.value)
    return '复制为共享清单'
  return needsReauth.value
    ? '重新授权后可复制'
    : '登录后可复制为共享清单'
})

function handleCopyListToShared(list: TodoListItem) {
  if (!isAuthenticated.value) {
    void startLogin()
    return
  }
  emit('openCreateSharedList', list.id)
}

const visibleSubtitle = computed(() => {
  if (!isAuthenticated.value)
    return ''
  const sub = getAppSubtitle().trim()
  if (!sub || /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(sub))
    return ''
  return sub
})

const isDark = useDark({
  selector: 'html',
  attribute: 'class',
  valueDark: 'dark',
  valueLight: 'light',
})
const toggleDark = useToggle(isDark)

const listDialogOpen = ref(false)
const listDialogMode = ref<'create' | 'edit'>('create')
const editingList = ref<TodoListItem | null>(null)
const listDialogGroupId = ref<string | null>(null)
const pendingDeleteList = ref<TodoListItem | null>(null)
const deleteDialogOpen = computed({
  get: () => Boolean(pendingDeleteList.value),
  set: (value: boolean) => {
    if (!value)
      pendingDeleteList.value = null
  },
})

const groupDialogOpen = ref(false)
const groupDialogMode = ref<'create' | 'rename'>('create')
const editingGroup = ref<TodoListGroupView | null>(null)
const pendingUngroup = ref<TodoListGroupView | null>(null)
const ungroupDialogOpen = computed({
  get: () => Boolean(pendingUngroup.value),
  set: (value: boolean) => {
    if (!value)
      pendingUngroup.value = null
  },
})

const draggingListId = ref<string | null>(null)
const dropTargetGroupId = ref<string | null>(null)
const dropTargetUngrouped = ref(false)

const draggingListHasGroup = computed(() => {
  if (!draggingListId.value)
    return false
  return Boolean(store.lists.find(list => list.id === draggingListId.value)?.group)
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

async function selectSharedList(listId: string) {
  await sharedStore.selectSharedList(listId)
  emit('navigate')
}

function openCreateList(groupId: string | null = null) {
  listDialogMode.value = 'create'
  editingList.value = null
  listDialogGroupId.value = groupId
  listDialogOpen.value = true
}

function openEditList(list: TodoListItem) {
  listDialogMode.value = 'edit'
  editingList.value = list
  listDialogGroupId.value = list.group?.id ?? null
  listDialogOpen.value = true
}

async function handleListDialogSubmit(payload: { title: string, groupId: string | null }) {
  if (listDialogMode.value === 'create')
    await store.createList(payload.title, payload.groupId)
  else if (editingList.value)
    await store.updateList(editingList.value.id, { title: payload.title, groupId: payload.groupId })
}

const pendingDeleteTaskCount = computed(() => {
  const listId = pendingDeleteList.value?.id
  if (!listId)
    return 0
  return store.tasks.filter(t => t.value.listId === listId).length
})

async function confirmDeleteList() {
  if (!pendingDeleteList.value)
    return
  await store.deleteList(pendingDeleteList.value.id, { moveTasksToInbox: true })
  pendingDeleteList.value = null
}

function openCreateGroup() {
  groupDialogMode.value = 'create'
  editingGroup.value = null
  groupDialogOpen.value = true
}

function openRenameGroup(group: TodoListGroupView) {
  groupDialogMode.value = 'rename'
  editingGroup.value = group
  groupDialogOpen.value = true
}

async function handleGroupDialogSubmit(name: string) {
  if (groupDialogMode.value === 'create')
    store.createGroup(name)
  else if (editingGroup.value)
    await store.renameGroup(editingGroup.value.id, name)
}

async function confirmUngroup() {
  if (!pendingUngroup.value)
    return
  await store.ungroupLists(pendingUngroup.value.id)
  pendingUngroup.value = null
}

function onListDragStart(event: DragEvent, listId: string) {
  draggingListId.value = listId
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', listId)
  }
}

function onListDragEnd() {
  draggingListId.value = null
  dropTargetGroupId.value = null
  dropTargetUngrouped.value = false
}

function readDraggedListId(event: DragEvent): string | null {
  return draggingListId.value || event.dataTransfer?.getData('text/plain') || null
}

function onGroupDragOver(groupId: string) {
  if (!draggingListId.value)
    return
  dropTargetGroupId.value = groupId
  dropTargetUngrouped.value = false
}

function onGroupDragLeave(groupId: string) {
  if (dropTargetGroupId.value === groupId)
    dropTargetGroupId.value = null
}

async function onGroupDrop(event: DragEvent, groupId: string) {
  const listId = readDraggedListId(event)
  onListDragEnd()
  if (listId)
    await store.assignListToGroup(listId, groupId)
}

async function onUngroupedDrop(event: DragEvent) {
  const listId = readDraggedListId(event)
  onListDragEnd()
  if (listId)
    await store.assignListToGroup(listId, null)
}
</script>

<template>
  <aside class="border-r border-border bg-bg-soft flex flex-col h-full w-272px select-none">
    <div class="px-4 pb-3 pt-4 flex items-center justify-between">
      <div class="flex gap-2.5 items-center">
        <span class="rounded-ylf-sm shrink-0 h-8.5 w-8.5 block shadow-soft-sm">
          <img
            src="/todo-app-icon.svg"
            alt=""
            aria-hidden="true"
            class="rounded-ylf-sm h-full w-full block"
          >
        </span>
        <div>
          <span class="text-sm text-fg leading-tight font-heading font-semibold block">云待办</span>
          <span v-if="visibleSubtitle" class="text-[11px] text-fg-muted block">{{ visibleSubtitle }}</span>
        </div>
      </div>

      <div class="flex gap-1 items-center">
        <button
          type="button"
          aria-label="查看键盘快捷键"
          title="键盘快捷键 (?)"
          class="text-fg-muted rounded-ylf-sm grid h-8 w-8 cursor-pointer transition place-items-center hover:text-fg hover:bg-fg/5"
          @click="emit('openShortcuts')"
        >
          <span class="i-lucide-keyboard size-4" />
        </button>

        <button
          type="button"
          :aria-label="isDark ? '切换亮色模式' : '切换暗色模式'"
          :title="isDark ? '切换亮色模式' : '切换暗色模式'"
          class="text-fg-muted rounded-ylf-sm grid h-8 w-8 cursor-pointer transition place-items-center hover:text-fg hover:bg-fg/5"
          @click="toggleDark()"
        >
          <span :class="isDark ? 'i-lucide-sun size-4' : 'i-lucide-moon size-4'" />
        </button>
      </div>
    </div>

    <nav aria-label="待办视图" class="px-2.5 py-2 flex-1 overflow-y-auto space-y-5">
      <ul class="space-y-0.5">
        <li v-for="view in SMART_VIEW_LIST" :key="view.key">
          <button
            type="button"
            class="group text-sm px-2.5 rounded-ylf-sm flex gap-2.5 h-9 w-full cursor-pointer transition items-center max-md:min-h-11"
            :class="store.activeNav.type === 'smart' && store.activeNav.key === view.key
              ? 'bg-fg/7 text-fg font-medium dark:bg-white/10'
              : 'text-fg [@media(hover:hover)]:hover:bg-fg/[4.5%] dark:[@media(hover:hover)]:hover:bg-white/5'"
            @click="selectSmart(view.key)"
          >
            <span
              class="shrink-0 grid h-5 w-5 transition-colors place-items-center"
              :class="store.activeNav.type === 'smart' && store.activeNav.key === view.key ? 'text-brand' : 'text-fg-muted [@media(hover:hover)]:group-hover:text-fg'"
            >
              <span class="size-4" :class="view.icon" />
            </span>
            <span class="text-left flex-1 truncate">{{ view.label }}</span>
            <span
              v-if="store.smartCounts[view.key] > 0"
              class="text-xs ml-auto tabular-nums"
              :class="store.activeNav.type === 'smart' && store.activeNav.key === view.key ? 'text-fg-muted' : 'text-fg-subtle'"
            >
              {{ store.smartCounts[view.key] }}
            </span>
          </button>
        </li>
      </ul>

      <div>
        <div class="mb-1.5 px-2.5 flex items-center justify-between">
          <span class="text-xs text-fg-muted font-medium">自定义清单</span>
          <div class="flex gap-0.5 items-center">
            <button
              type="button"
              aria-label="新建分组"
              title="新建分组"
              class="text-fg-muted rounded-ylf-2xs grid h-7 w-7 cursor-pointer transition place-items-center hover:text-fg hover:bg-fg/5"
              @click="openCreateGroup"
            >
              <span class="i-lucide-folder-plus size-4" />
            </button>
            <button
              type="button"
              aria-label="新建清单"
              title="新建清单"
              class="text-fg-muted rounded-ylf-2xs grid h-7 w-7 cursor-pointer transition place-items-center hover:text-fg hover:bg-fg/5"
              @click="openCreateList()"
            >
              <span class="i-lucide-plus size-4" />
            </button>
          </div>
        </div>

        <p v-if="!store.lists.length && !store.listGroups.length" class="text-xs text-fg-subtle px-2.5 py-2">
          暂无清单，点击右上角创建
        </p>

        <div v-else class="space-y-1">
          <ul v-if="store.listGroups.length" class="space-y-0.5">
            <li
              v-for="group in store.listGroups"
              :key="group.id"
              class="rounded-ylf-sm transition-colors"
              :class="dropTargetGroupId === group.id ? 'bg-brand-soft/60 ring-1 ring-brand/40' : ''"
              @dragover.prevent="onGroupDragOver(group.id)"
              @dragleave="onGroupDragLeave(group.id)"
              @drop.prevent="onGroupDrop($event, group.id)"
            >
              <div class="group flex items-center relative">
                <button
                  type="button"
                  :aria-expanded="group.isExpanded"
                  class="text-sm text-fg px-2.5 pr-12 rounded-ylf-sm flex gap-2.5 h-9 w-full cursor-pointer transition items-center [@media(hover:none)]:pr-14 group-has-[:focus-visible]:pr-22 max-md:min-h-11 [@media(hover:hover)]:group-hover:pr-22 [@media(hover:hover)]:hover:bg-fg/[4.5%] dark:[@media(hover:hover)]:hover:bg-white/5"
                  @click="store.toggleGroupExpanded(group.id)"
                >
                  <span class="shrink-0 grid h-5 w-5 place-items-center">
                    <span
                      class="i-lucide-chevron-right text-fg-subtle size-3.5 transition-transform duration-150"
                      :class="group.isExpanded ? 'rotate-90' : ''"
                    />
                  </span>
                  <span class="font-medium text-left flex-1 truncate">{{ group.name }}</span>
                </button>

                <div class="flex gap-0.5 items-center right-1.5 absolute">
                  <span
                    v-if="!group.isExpanded && group.openTaskCount > 0"
                    class="text-xs text-fg-subtle pr-1 tabular-nums group-has-[:focus-visible]:hidden [@media(hover:hover)]:group-hover:hidden"
                  >
                    {{ group.openTaskCount }}
                  </span>
                  <div class="gap-0.5 hidden items-center group-has-[:focus-visible]:flex [@media(hover:hover)]:group-hover:flex">
                    <button
                      type="button"
                      aria-label="在此分组新建清单"
                      title="在此分组新建清单"
                      class="text-fg-muted rounded-ylf-2xs grid h-6.5 w-6.5 cursor-pointer transition place-items-center hover:text-fg hover:bg-fg/5"
                      @click.stop="openCreateList(group.id)"
                    >
                      <span class="i-lucide-plus size-3.5" />
                    </button>
                    <button
                      type="button"
                      aria-label="重命名分组"
                      title="重命名分组"
                      class="text-fg-muted rounded-ylf-2xs grid h-6.5 w-6.5 cursor-pointer transition place-items-center hover:text-fg hover:bg-fg/5"
                      @click.stop="openRenameGroup(group)"
                    >
                      <span class="i-lucide-pencil size-3.5" />
                    </button>
                    <button
                      type="button"
                      aria-label="解散分组"
                      title="解散分组"
                      class="text-fg-muted rounded-ylf-2xs grid h-6.5 w-6.5 cursor-pointer transition place-items-center hover:text-danger-text hover:bg-danger-soft"
                      @click.stop="pendingUngroup = group"
                    >
                      <span class="i-lucide-folder-x size-3.5" />
                    </button>
                  </div>

                  <DropdownMenuRoot>
                    <DropdownMenuTrigger as-child>
                      <button
                        type="button"
                        aria-label="分组更多操作"
                        class="text-fg-muted rounded-ylf-2xs h-7 w-7 hidden cursor-pointer transition place-items-center active:bg-fg/8 [@media(hover:none)]:grid"
                        @click.stop
                      >
                        <span class="i-lucide-more-horizontal size-4" />
                      </button>
                    </DropdownMenuTrigger>
                    <DropdownMenuPortal>
                      <DropdownMenuContent
                        align="end"
                        :side-offset="4"
                        class="p-1 border border-border rounded-ylf bg-surface min-w-140px shadow-panel z-ylf-popover"
                      >
                        <DropdownMenuItem
                          class="text-xs text-fg px-2.5 py-2 outline-none rounded-ylf-xs flex gap-2 cursor-pointer items-center data-[highlighted]:text-brand data-[highlighted]:bg-brand-soft"
                          @select="openCreateList(group.id)"
                        >
                          <span class="i-lucide-plus size-3.5" />
                          <span>在此分组新建清单</span>
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          class="text-xs text-fg px-2.5 py-2 outline-none rounded-ylf-xs flex gap-2 cursor-pointer items-center data-[highlighted]:text-brand data-[highlighted]:bg-brand-soft"
                          @select="openRenameGroup(group)"
                        >
                          <span class="i-lucide-pencil size-3.5" />
                          <span>重命名分组</span>
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          class="text-xs text-danger-text px-2.5 py-2 outline-none rounded-ylf-xs flex gap-2 cursor-pointer items-center data-[highlighted]:bg-danger-soft"
                          @select="pendingUngroup = group"
                        >
                          <span class="i-lucide-folder-x size-3.5" />
                          <span>解散分组</span>
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenuPortal>
                  </DropdownMenuRoot>
                </div>
              </div>

              <div v-if="group.isExpanded" class="ml-5 mt-0.5 pl-9px border-l border-border/50">
                <p v-if="!group.lists.length" class="text-[11px] text-fg-subtle px-2.5 py-1.5">
                  暂无清单
                </p>
                <ul v-else class="space-y-0.5">
                  <SidebarListItem
                    v-for="list in group.lists"
                    :key="list.id"
                    :list="list"
                    :active="store.activeNav.type === 'list' && store.activeNav.listId === list.id"
                    :task-count="store.listTaskCounts.get(list.id)"
                    :share-action-label="shareListActionLabel"
                    @select="selectList"
                    @edit="openEditList"
                    @copy-to-shared="handleCopyListToShared"
                    @delete="pendingDeleteList = $event"
                    @dragstart="onListDragStart"
                    @dragend="onListDragEnd"
                  />
                </ul>
              </div>
            </li>
          </ul>

          <div
            v-if="draggingListHasGroup"
            class="text-xs text-fg-muted px-3 py-2 border rounded-ylf-sm border-dashed flex gap-1.5 transition-colors items-center justify-center"
            :class="dropTargetUngrouped ? 'border-brand text-brand bg-brand-soft/60' : 'border-border-strong bg-surface/60'"
            @dragover.prevent="dropTargetUngrouped = true; dropTargetGroupId = null"
            @dragleave="dropTargetUngrouped = false"
            @drop.prevent="onUngroupedDrop($event)"
          >
            <span class="i-lucide-folder-output size-3.5" />
            <span>拖到此处移出分组</span>
          </div>

          <ul v-if="store.ungroupedLists.length" class="space-y-0.5">
            <SidebarListItem
              v-for="list in store.ungroupedLists"
              :key="list.id"
              :list="list"
              :active="store.activeNav.type === 'list' && store.activeNav.listId === list.id"
              :task-count="store.listTaskCounts.get(list.id)"
              :share-action-label="shareListActionLabel"
              @select="selectList"
              @edit="openEditList"
              @copy-to-shared="handleCopyListToShared"
              @delete="pendingDeleteList = $event"
              @dragstart="onListDragStart"
              @dragend="onListDragEnd"
            />
          </ul>
        </div>
      </div>

      <div>
        <div class="mb-1.5 px-2.5 flex items-center justify-between">
          <span class="text-xs text-fg-muted font-medium">共享项目清单</span>
          <div class="flex gap-0.5 items-center">
            <button
              type="button"
              aria-label="共享清单使用说明"
              title="共享项目清单使用说明"
              class="text-fg-muted rounded-ylf-2xs grid h-7 w-7 cursor-pointer transition place-items-center hover:text-fg hover:bg-fg/5"
              @click="emit('openSharedHelp')"
            >
              <span class="i-lucide-circle-help size-3.5" />
            </button>
            <button
              v-if="isAuthenticated"
              type="button"
              aria-label="新建共享清单"
              title="新建共享项目清单"
              class="text-fg-muted rounded-ylf-2xs grid h-7 w-7 cursor-pointer transition place-items-center hover:text-fg hover:bg-fg/5"
              @click="emit('openCreateSharedList')"
            >
              <span class="i-lucide-plus size-4" />
            </button>
          </div>
        </div>

        <div v-if="!isAuthenticated" class="mx-2 p-2.5 border border-border/70 rounded-ylf-sm bg-bg-soft/45 space-y-1.5">
          <p class="text-[11px] text-fg-muted leading-relaxed">
            登录后可创建共享清单并生成邀请链接，与协作者一起推进项目待办。
          </p>
          <button
            type="button"
            class="text-[11px] text-brand font-medium cursor-pointer hover:underline"
            @click="emit('openSharedHelp')"
          >
            查看如何共享或粘贴链接 →
          </button>
        </div>

        <div v-else-if="!sharedStore.lists.length" class="mx-2 p-2.5 border border-border/70 rounded-ylf-sm bg-bg-soft/45 space-y-2">
          <p class="text-[11px] text-fg-muted leading-relaxed">
            创建清单并发链接给朋友或同事，打开即可一起记录、指派与勾选待办。
          </p>
          <div class="flex flex-wrap gap-2">
            <button
              type="button"
              class="text-[11px] text-brand font-medium cursor-pointer hover:underline"
              @click="emit('openCreateSharedList')"
            >
              + 新建清单
            </button>
            <button
              type="button"
              class="text-[11px] text-fg-muted font-medium cursor-pointer hover:text-fg hover:underline"
              @click="emit('openSharedHelp')"
            >
              使用指南 / 粘贴链接
            </button>
          </div>
        </div>

        <ul v-else class="space-y-0.5">
          <li v-for="sList in sharedStore.lists" :key="sList.id">
            <button
              type="button"
              class="group text-sm px-2.5 rounded-ylf-sm flex gap-2.5 h-9 w-full cursor-pointer transition items-center max-md:min-h-11"
              :class="store.activeNav.type === 'shared' && store.activeNav.listId === sList.id
                ? 'bg-fg/7 text-fg font-medium dark:bg-white/10'
                : 'text-fg [@media(hover:hover)]:hover:bg-fg/[4.5%] dark:[@media(hover:hover)]:hover:bg-white/5'"
              @click="selectSharedList(sList.id)"
            >
              <span
                class="shrink-0 grid h-5 w-5 transition-colors place-items-center"
                :class="store.activeNav.type === 'shared' && store.activeNav.listId === sList.id ? 'text-brand' : 'text-fg-muted [@media(hover:hover)]:group-hover:text-fg'"
              >
                <span class="i-lucide-users size-4" />
              </span>
              <span class="text-left flex-1 truncate">{{ sList.title }}</span>
              <span class="text-[11px] text-fg-subtle shrink-0 tabular-nums">
                {{ sList.memberCount }}人<template v-if="sList.activeTaskCount > 0"> · {{ sList.activeTaskCount }}</template>
              </span>
            </button>
          </li>
        </ul>
      </div>
    </nav>

    <div class="safe-bottom p-3 border-t border-border/70">
      <AccountMenu
        @open-microsoft-import="emit('openMicrosoftImport')"
        @open-integrations="emit('openIntegrations')"
        @open-downloads="emit('openDownloads')"
      />
    </div>

    <ListDialog
      v-if="listDialogOpen"
      v-model:open="listDialogOpen"
      :mode="listDialogMode"
      :initial-title="editingList?.title ?? ''"
      :initial-group-id="listDialogGroupId"
      :groups="store.listGroups.map(g => ({ id: g.id, name: g.name }))"
      @submit="handleListDialogSubmit"
    />

    <DeleteListDialog
      v-if="pendingDeleteList"
      v-model:open="deleteDialogOpen"
      :list-title="pendingDeleteList.title"
      :task-count="pendingDeleteTaskCount"
      @confirm="confirmDeleteList"
    />

    <GroupDialog
      v-if="groupDialogOpen"
      v-model:open="groupDialogOpen"
      :mode="groupDialogMode"
      :initial-name="editingGroup?.name ?? ''"
      @submit="handleGroupDialogSubmit"
    />

    <UngroupDialog
      v-if="pendingUngroup"
      v-model:open="ungroupDialogOpen"
      :group-name="pendingUngroup.name"
      :member-count="pendingUngroup.lists.length"
      @confirm="confirmUngroup"
    />
  </aside>
</template>
