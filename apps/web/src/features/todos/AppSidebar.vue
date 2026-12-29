<script setup lang="ts">
import type { SidebarItem } from './sidebar-order'
import type { SidebarOverflowMenuItem } from './SidebarOverflowMenu.vue'
import type { SmartViewKey, TodoListGroupView, TodoListItem } from './store'
import { useDark, useStorage, useToggle } from '@vueuse/core'
import { computed, defineAsyncComponent, ref, watch } from 'vue'
import { getAppSubtitle } from '@/config/env'
import { useAuth } from '@/features/auth'
import { useSharedListsStore } from '@/features/shared/store'
import AccountMenu from './AccountMenu.vue'
import { groupKey, listKey } from './sidebar-order'
import SidebarListItem from './SidebarListItem.vue'
import SidebarOverflowMenu from './SidebarOverflowMenu.vue'
import SidebarSharedSection from './SidebarSharedSection.vue'
import { TASK_DRAG_MIME, TASK_DRAG_TEXT_PREFIX, useTodoStore } from './store'
import { useSidebarDrag } from './use-sidebar-drag'
import { useToast } from './use-toast'
import { SMART_VIEW_LIST } from './view-theme'

const emit = defineEmits<{
  navigate: []
  openShortcuts: []
  openMicrosoftImport: []
  openIntegrations: []
  openDownloads: []
  openAbout: []
  openCreateSharedList: [sourceListId?: string]
  openSharedHelp: []
}>()

const ListDialog = defineAsyncComponent(() => import('./ListDialog.vue'))
const DeleteListDialog = defineAsyncComponent(() => import('./DeleteListDialog.vue'))
const GroupDialog = defineAsyncComponent(() => import('./GroupDialog.vue'))
const UngroupDialog = defineAsyncComponent(() => import('./UngroupDialog.vue'))

const store = useTodoStore()
const sharedStore = useSharedListsStore()
const { sessionId, isAuthenticated, needsReauth, startLogin } = useAuth()
const { showToast } = useToast()

const isSharedCollapsed = useStorage('yunle:todo:sidebar:shared-collapsed', false)
const hasSharedLists = computed(() => isAuthenticated.value && sharedStore.lists.length > 0)
const activeSharedListId = computed(() => (store.activeNav.type === 'shared'
  ? store.activeNav.listId
  : null))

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
const pendingDeleteListOriginUid = ref<string | null>(null)
const deleteDialogOpen = computed({
  get: () => Boolean(pendingDeleteList.value),
  set: (value: boolean) => {
    if (!value) {
      pendingDeleteList.value = null
      pendingDeleteListOriginUid.value = null
    }
  },
})

function openDeleteList(list: TodoListItem) {
  pendingDeleteList.value = list
  pendingDeleteListOriginUid.value = store.activeUid
}

watch(
  () => store.activeUid,
  () => {
    pendingDeleteList.value = null
    pendingDeleteListOriginUid.value = null
  },
)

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

const dropTargetTaskKey = ref<string | null>(null)
const drag = useSidebarDrag(store)
const sidebarRows = computed(() => {
  type Row = SidebarItem & { index: number, count: number, parent: string | null }
  const rows: Row[] = []
  store.sidebarItems.forEach((item, index) => {
    rows.push({
      ...item,
      index,
      count: store.sidebarItems.length,
      parent: null,
    })
    const group = item.group
    if (group?.isExpanded) {
      group.lists.forEach((list, i) => {
        rows.push({
          key: listKey(list.id),
          list,
          index: i,
          count: group.lists.length,
          parent: group.id,
        })
      })
    }
  })
  return rows
})

function moveOut(list: TodoListItem) {
  const parent = list.group?.id
  if (!parent)
    return
  const index = store.sidebarItems.findIndex(item => item.key === groupKey(parent))
  if (index >= 0)
    void store.moveSidebarItem(listKey(list.id), { groupId: null, before: store.sidebarItems[index + 1]?.key ?? null }, store.activeUid)
}

function selectSmart(key: SmartViewKey) {
  store.activeNav = { type: 'smart', key }
  emit('navigate')
}

function selectList(listId: string) {
  store.activeNav = { type: 'list', listId }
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

async function confirmDeleteList(mode: 'move' | 'delete' = 'move') {
  const target = pendingDeleteList.value
  const originUid = pendingDeleteListOriginUid.value
  pendingDeleteList.value = null
  pendingDeleteListOriginUid.value = null
  if (!target || !originUid || originUid !== store.activeUid)
    return
  await store.deleteList(
    target.id,
    mode === 'delete'
      ? { deleteTasks: true, expectedUid: originUid }
      : { moveTasksToInbox: true, expectedUid: originUid },
  )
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

function getGroupOverflowItems(index: number, total: number): SidebarOverflowMenuItem[] {
  const items: SidebarOverflowMenuItem[] = [
    { id: 'createList', label: '在此分组新建清单', icon: 'i-lucide-plus' },
  ]
  if (index > 0)
    items.push({ id: 'moveUp', label: '上移分组', icon: 'i-lucide-arrow-up' })
  if (index < total - 1)
    items.push({ id: 'moveDown', label: '下移分组', icon: 'i-lucide-arrow-down' })
  items.push(
    { id: 'rename', label: '重命名分组', icon: 'i-lucide-pencil' },
    {
      id: 'ungroup',
      label: '解散分组',
      icon: 'i-lucide-folder-x',
      danger: true,
    },
  )
  return items
}

function handleGroupOverflowSelect(group: TodoListGroupView, actionId: string) {
  if (actionId === 'createList')
    openCreateList(group.id)
  else if (actionId === 'moveUp')
    store.moveGroup(group.id, 'up')
  else if (actionId === 'moveDown')
    store.moveGroup(group.id, 'down')
  else if (actionId === 'rename')
    openRenameGroup(group)
  else if (actionId === 'ungroup')
    pendingUngroup.value = group
}

function isTaskDragEvent(event: DragEvent): boolean {
  if (store.draggingTaskId)
    return true
  const types = event.dataTransfer?.types
  if (types && [...types].includes(TASK_DRAG_MIME))
    return true
  const mime = event.dataTransfer?.getData(TASK_DRAG_MIME)
  if (mime)
    return true
  const plain = event.dataTransfer?.getData('text/plain') || ''
  return plain.startsWith(TASK_DRAG_TEXT_PREFIX)
}

function readDraggedTaskId(event: DragEvent): string | null {
  if (store.draggingTaskId)
    return store.draggingTaskId
  const mime = event.dataTransfer?.getData(TASK_DRAG_MIME)
  if (mime)
    return mime
  const plain = event.dataTransfer?.getData('text/plain') || ''
  if (plain.startsWith(TASK_DRAG_TEXT_PREFIX))
    return plain.slice(TASK_DRAG_TEXT_PREFIX.length) || null
  return null
}

function onTaskListTargetDragOver(event: DragEvent, targetListId: string | null) {
  if (!isTaskDragEvent(event))
    return
  event.preventDefault()
  event.stopPropagation()
  if (event.dataTransfer)
    event.dataTransfer.dropEffect = 'move'
  dropTargetTaskKey.value = targetListId ?? 'inbox'
}

function onTaskListTargetDragLeave(targetListId: string | null) {
  const key = targetListId ?? 'inbox'
  if (dropTargetTaskKey.value === key)
    dropTargetTaskKey.value = null
}

async function onTaskListTargetDrop(event: DragEvent, targetListId: string | null) {
  if (!isTaskDragEvent(event))
    return
  event.preventDefault()
  event.stopPropagation()
  const taskId = readDraggedTaskId(event)
  store.draggingTaskId = null
  dropTargetTaskKey.value = null
  if (!taskId)
    return
  const originUid = store.activeUid
  const originSessionId = sessionId.value
  const targetTask = store.tasks.find(t => t.id === taskId)
  const result = await store.moveTaskToList(taskId, targetListId)
  if (!result.changed)
    return
  if (store.activeUid !== originUid || sessionId.value !== originSessionId)
    return
  const targetLabel = targetListId
    ? (store.listTitleMap.get(targetListId) ?? '目标清单')
    : '收集箱'
  const taskTitle = targetTask?.value.title ?? '待办'
  showToast({
    message: `已将「${taskTitle}」移至「${targetLabel}」`,
    scopeKey: `${originUid}:${originSessionId ?? ''}`,
    actionLabel: '撤销',
    onAction: async () => {
      if (store.activeUid !== originUid || sessionId.value !== originSessionId)
        return
      await store.moveTaskToList(taskId, result.previousListId)
    },
  })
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
        <li
          v-for="view in SMART_VIEW_LIST"
          :key="view.key"
          :data-smart-drop-target="view.key === 'inbox' ? 'inbox' : undefined"
          class="rounded-ylf-sm transition-colors"
          :class="view.key === 'inbox' && dropTargetTaskKey === 'inbox' ? 'bg-brand-soft/75 ring-1 ring-brand/50' : ''"
          @dragover="view.key === 'inbox' && onTaskListTargetDragOver($event, null)"
          @dragleave="view.key === 'inbox' && onTaskListTargetDragLeave(null)"
          @drop="view.key === 'inbox' && onTaskListTargetDrop($event, null)"
        >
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

      <SidebarSharedSection
        v-if="hasSharedLists"
        :is-authenticated="isAuthenticated"
        :lists="sharedStore.lists"
        :active-shared-id="activeSharedListId"
        :collapsed="isSharedCollapsed"
        @toggle-collapse="isSharedCollapsed = !isSharedCollapsed"
        @select="selectSharedList"
        @open-create="emit('openCreateSharedList')"
        @open-help="emit('openSharedHelp')"
      />

      <div data-testid="sidebar-personal-section">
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

        <ul
          v-else
          data-testid="sidebar-personal-items"
          class="sidebar-items"
          @dragover="drag.onDragOver"
          @dragleave="drag.onDragLeave"
          @drop="drag.onDrop"
          @pointerdown="drag.onPointerDown"
          @pointermove="drag.onPointerMove"
          @pointerup="drag.onPointerUp"
          @pointercancel="drag.cancelPointer"
          @lostpointercapture="drag.cancelPointer"
        >
          <template v-for="row in sidebarRows" :key="row.key">
            <li
              v-if="row.group"
              :data-sidebar-key="row.key"
              :data-testid="`sidebar-group-${row.group.id}`"
              :data-drop="drag.edge(row.key)"
              class="rounded-ylf-sm relative"
              :class="{ 'opacity-50': drag.source.value?.key === row.key }"
              @keydown.alt.up.prevent="store.nudgeSidebarItem(row.key, null, 'up')"
              @keydown.alt.down.prevent="store.nudgeSidebarItem(row.key, null, 'down')"
            >
              <div
                draggable="true"
                class="group flex items-center relative"
                @dragstart="drag.startGroup($event, row.group.id)"
                @dragend="drag.reset"
              >
                <span data-reorder-handle aria-hidden="true" @click.stop>
                  <span class="i-lucide-grip-vertical size-4" />
                </span>
                <button
                  type="button"
                  :aria-expanded="row.group.isExpanded"
                  aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
                  class="text-sm text-fg px-2.5 pr-12 rounded-ylf-sm flex gap-2.5 h-9 w-full cursor-pointer transition items-center [@media(hover:none)]:pr-14 group-has-[:focus-visible]:pr-22 max-md:min-h-11 [@media(hover:hover)]:group-hover:pr-22 [@media(hover:hover)]:hover:bg-fg/[4.5%] dark:[@media(hover:hover)]:hover:bg-white/5"
                  @click="store.toggleGroupExpanded(row.group.id)"
                >
                  <span class="shrink-0 grid h-5 w-5 place-items-center">
                    <span
                      class="i-lucide-chevron-right text-fg-subtle size-3.5 transition-transform duration-150"
                      :class="row.group.isExpanded ? 'rotate-90' : ''"
                    />
                  </span>
                  <span class="font-medium text-left flex-1 truncate">{{ row.group.name }}</span>
                  <span v-if="row.group.isExpanded && !row.group.lists.length" class="text-[11px] text-fg-subtle">暂无清单</span>
                </button>

                <span v-if="drag.edge(row.key) === 'inside'" class="text-xs text-brand font-medium right-3 absolute">移入</span>
                <div v-else class="flex gap-0.5 items-center right-1.5 absolute">
                  <span
                    v-if="!row.group.isExpanded && row.group.openTaskCount > 0"
                    class="text-xs text-fg-subtle pr-1 tabular-nums group-has-[:focus-visible]:hidden [@media(hover:hover)]:group-hover:hidden"
                  >
                    {{ row.group.openTaskCount }}
                  </span>
                  <div class="gap-0.5 hidden items-center group-has-[:focus-visible]:flex [@media(hover:hover)]:group-hover:flex">
                    <button
                      type="button"
                      aria-label="在此分组新建清单"
                      title="在此分组新建清单"
                      class="text-fg-muted rounded-ylf-2xs grid h-6.5 w-6.5 cursor-pointer transition place-items-center hover:text-fg hover:bg-fg/5"
                      @click.stop="openCreateList(row.group.id)"
                    >
                      <span class="i-lucide-plus size-3.5" />
                    </button>
                    <button
                      type="button"
                      aria-label="重命名分组"
                      title="重命名分组"
                      class="text-fg-muted rounded-ylf-2xs grid h-6.5 w-6.5 cursor-pointer transition place-items-center hover:text-fg hover:bg-fg/5"
                      @click.stop="openRenameGroup(row.group)"
                    >
                      <span class="i-lucide-pencil size-3.5" />
                    </button>
                    <button
                      type="button"
                      aria-label="解散分组"
                      title="解散分组"
                      class="text-fg-muted rounded-ylf-2xs grid h-6.5 w-6.5 cursor-pointer transition place-items-center hover:text-danger-text hover:bg-danger-soft"
                      @click.stop="pendingUngroup = row.group"
                    >
                      <span class="i-lucide-folder-x size-3.5" />
                    </button>
                  </div>

                  <SidebarOverflowMenu
                    menu-label="分组更多操作"
                    min-width-class="min-w-140px"
                    :items="getGroupOverflowItems(row.index, row.count)"
                    @select="action => handleGroupOverflowSelect(row.group!, action)"
                  />
                </div>
              </div>
            </li>
            <SidebarListItem
              v-else
              :data-sidebar-key="row.key"
              :data-testid="`sidebar-list-${row.list.id}`"
              :data-parent="row.parent"
              :data-drop="drag.edge(row.key)"
              :class="{ 'opacity-50': drag.source.value?.key === row.key || (row.parent && drag.source.value?.key === groupKey(row.parent)) }"
              :list="row.list"
              :active="store.activeNav.type === 'list' && store.activeNav.listId === row.list.id"
              :task-count="store.listTaskCounts.get(row.list.id)"
              :share-action-label="shareListActionLabel"
              :drop-target-active="dropTargetTaskKey === row.list.id"
              :can-move-up="row.index > 0"
              :can-move-down="row.index < row.count - 1"
              @keydown.alt.up.prevent="store.nudgeSidebarItem(row.key, row.parent, 'up')"
              @keydown.alt.down.prevent="store.nudgeSidebarItem(row.key, row.parent, 'down')"
              @keydown.alt.left.prevent="moveOut(row.list!)"
              @move="direction => store.nudgeSidebarItem(row.key, row.parent, direction)"
              @move-out="moveOut"
              @select="selectList"
              @edit="openEditList"
              @copy-to-shared="handleCopyListToShared"
              @delete="openDeleteList"
              @dragstart="drag.startList"
              @dragend="drag.reset"
              @task-dragover="onTaskListTargetDragOver"
              @task-dragleave="onTaskListTargetDragLeave"
              @task-drop="onTaskListTargetDrop"
            />
          </template>
        </ul>
      </div>

      <SidebarSharedSection
        v-if="!hasSharedLists"
        :is-authenticated="isAuthenticated"
        :lists="sharedStore.lists"
        :active-shared-id="activeSharedListId"
        :collapsed="isSharedCollapsed"
        @toggle-collapse="isSharedCollapsed = !isSharedCollapsed"
        @select="selectSharedList"
        @open-create="emit('openCreateSharedList')"
        @open-help="emit('openSharedHelp')"
      />
    </nav>

    <div class="safe-bottom p-3 border-t border-border/70">
      <AccountMenu
        @open-microsoft-import="emit('openMicrosoftImport')"
        @open-integrations="emit('openIntegrations')"
        @open-downloads="emit('openDownloads')"
        @open-about="emit('openAbout')"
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

<style scoped>
.sidebar-items > li {
  padding-block: 1px;
}
.sidebar-items > [data-parent] {
  padding-left: 30px;
  background-image: linear-gradient(var(--ylf-c-border), var(--ylf-c-border));
  background-size: 1px 100%;
  background-position: 20px center;
  background-repeat: no-repeat;
}
.sidebar-items > [data-drop="inside"] {
  background-color: var(--ylf-c-brand-soft);
  box-shadow: inset 0 0 0 1px var(--ylf-c-brand);
}
.sidebar-items > [data-drop]:not([data-drop="inside"])::after {
  content: '';
  position: absolute;
  inset-inline: 0;
  height: 2px;
  border-radius: 2px;
  background: var(--ylf-c-brand);
  pointer-events: none;
  z-index: 1;
}
.sidebar-items > [data-drop^="child-"]::after { left: 30px; }
.sidebar-items > [data-drop$="-before"]::after { top: 0; }
.sidebar-items > [data-drop$="-after"]::after { bottom: 0; }
.sidebar-items :deep([data-reorder-handle]) { display: none; }
@media (any-pointer: coarse) {
  .sidebar-items :deep([data-reorder-handle]) {
    display: grid;
    flex-shrink: 0;
    width: 28px;
    height: 44px;
    place-items: center;
    color: var(--ylf-c-text-3);
    touch-action: none;
    -webkit-touch-callout: none;
  }
  .sidebar-items :deep([data-reorder-handle] + button) { min-width: 0; }
}
</style>
