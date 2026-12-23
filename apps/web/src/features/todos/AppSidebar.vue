<script setup lang="ts">
import type { SidebarOverflowMenuItem } from './SidebarOverflowMenu.vue'
import type { SmartViewKey, TodoListGroupView, TodoListItem } from './store'
import { useDark, useStorage, useToggle } from '@vueuse/core'
import { computed, defineAsyncComponent, ref, watch } from 'vue'
import { getAppSubtitle } from '@/config/env'
import { useAuth } from '@/features/auth'
import { useSharedListsStore } from '@/features/shared/store'
import AccountMenu from './AccountMenu.vue'
import SidebarListItem from './SidebarListItem.vue'
import SidebarOverflowMenu from './SidebarOverflowMenu.vue'
import SidebarSharedSection from './SidebarSharedSection.vue'
import { TASK_DRAG_MIME, TASK_DRAG_TEXT_PREFIX, useTodoStore } from './store'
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

const draggingListId = ref<string | null>(null)
const draggingGroupId = ref<string | null>(null)
const dropTargetGroupId = ref<string | null>(null)
const dropTargetUngrouped = ref(false)
const dropTargetTaskKey = ref<string | null>(null)
const dropGroupIndicator = ref<{ groupId: string, position: 'before' | 'after' } | null>(null)

const LIST_DRAG_MIME = 'application/x-yunle-list-id'
const GROUP_DRAG_MIME = 'application/x-yunle-group-id'

const draggingListHasGroup = computed(() => {
  if (!draggingListId.value)
    return false
  return Boolean(store.lists.find(list => list.id === draggingListId.value)?.group)
})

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

function resetDragState() {
  draggingListId.value = null
  draggingGroupId.value = null
  dropTargetGroupId.value = null
  dropTargetUngrouped.value = false
  dropTargetTaskKey.value = null
  dropGroupIndicator.value = null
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
  dropTargetGroupId.value = null
  dropTargetUngrouped.value = false
  dropGroupIndicator.value = null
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
  resetDragState()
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

function onListDragStart(event: DragEvent, listId: string) {
  draggingGroupId.value = null
  dropGroupIndicator.value = null
  draggingListId.value = listId
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData(LIST_DRAG_MIME, listId)
    event.dataTransfer.setData('text/plain', `list:${listId}`)
  }
}

function onListDragEnd() {
  resetDragState()
}

function onGroupDragStart(event: DragEvent, groupId: string) {
  draggingListId.value = null
  dropTargetGroupId.value = null
  dropTargetUngrouped.value = false
  draggingGroupId.value = groupId
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData(GROUP_DRAG_MIME, groupId)
    event.dataTransfer.setData('text/plain', `group:${groupId}`)
  }
}

function onGroupDragEnd() {
  resetDragState()
}

function readDraggedListId(event: DragEvent): string | null {
  if (store.draggingTaskId)
    return null
  if (draggingListId.value)
    return draggingListId.value
  if (event.dataTransfer?.getData(TASK_DRAG_MIME))
    return null
  const mimeId = event.dataTransfer?.getData(LIST_DRAG_MIME)
  if (mimeId)
    return mimeId
  const plain = event.dataTransfer?.getData('text/plain') || ''
  if (plain.startsWith(TASK_DRAG_TEXT_PREFIX))
    return null
  if (plain.startsWith('list:'))
    return plain.slice('list:'.length)
  return plain && !plain.startsWith('group:')
    ? plain
    : null
}

function readDraggedGroupId(event: DragEvent): string | null {
  if (draggingGroupId.value)
    return draggingGroupId.value
  const mimeId = event.dataTransfer?.getData(GROUP_DRAG_MIME)
  if (mimeId)
    return mimeId
  const plain = event.dataTransfer?.getData('text/plain') || ''
  if (plain.startsWith('group:'))
    return plain.slice('group:'.length)
  return null
}

function computeGroupDropPosition(event: DragEvent): 'before' | 'after' {
  const el = event.currentTarget as HTMLElement | null
  if (!el)
    return 'before'
  const rect = el.getBoundingClientRect()
  if (rect.height <= 0)
    return 'before'
  return event.clientY < rect.top + rect.height / 2
    ? 'before'
    : 'after'
}

function onGroupDragOver(event: DragEvent, groupId: string) {
  if (isTaskDragEvent(event))
    return
  const activeGroupId = readDraggedGroupId(event)
  if (activeGroupId) {
    dropTargetGroupId.value = null
    dropTargetUngrouped.value = false
    if (activeGroupId === groupId) {
      dropGroupIndicator.value = null
      return
    }
    dropGroupIndicator.value = {
      groupId,
      position: computeGroupDropPosition(event),
    }
    return
  }

  if (!readDraggedListId(event))
    return
  dropGroupIndicator.value = null
  dropTargetGroupId.value = groupId
  dropTargetUngrouped.value = false
}

function onGroupDragLeave(groupId: string) {
  if (dropTargetGroupId.value === groupId)
    dropTargetGroupId.value = null
  if (dropGroupIndicator.value?.groupId === groupId)
    dropGroupIndicator.value = null
}

async function onGroupDrop(event: DragEvent, groupId: string) {
  if (isTaskDragEvent(event))
    return
  const draggedGroupId = readDraggedGroupId(event)
  if (draggedGroupId) {
    const position = dropGroupIndicator.value?.groupId === groupId
      ? dropGroupIndicator.value.position
      : computeGroupDropPosition(event)
    resetDragState()
    if (draggedGroupId === groupId)
      return
    const currentIds = store.listGroups.map(group => group.id)
    const remaining = currentIds.filter(id => id !== draggedGroupId)
    const targetIndex = remaining.indexOf(groupId)
    if (targetIndex === -1)
      return
    const insertAt = position === 'after'
      ? targetIndex + 1
      : targetIndex
    remaining.splice(insertAt, 0, draggedGroupId)
    store.reorderGroups(remaining)
    return
  }

  const listId = readDraggedListId(event)
  resetDragState()
  if (listId)
    await store.assignListToGroup(listId, groupId)
}

async function onUngroupedDrop(event: DragEvent) {
  const listId = readDraggedListId(event)
  resetDragState()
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

        <div v-else class="space-y-1">
          <ul v-if="store.listGroups.length" class="space-y-0.5">
            <li
              v-for="(group, groupIndex) in store.listGroups"
              :key="group.id"
              class="rounded-ylf-sm transition-colors"
              :class="[
                dropTargetGroupId === group.id ? 'bg-brand-soft/60 ring-1 ring-brand/40' : '',
                dropGroupIndicator?.groupId === group.id && dropGroupIndicator.position === 'before'
                  ? 'shadow-[inset_0_2px_0_0_var(--color-brand)]'
                  : '',
                dropGroupIndicator?.groupId === group.id && dropGroupIndicator.position === 'after'
                  ? 'shadow-[inset_0_-2px_0_0_var(--color-brand)]'
                  : '',
              ]"
              @dragover.prevent="onGroupDragOver($event, group.id)"
              @dragleave="onGroupDragLeave(group.id)"
              @drop.prevent="onGroupDrop($event, group.id)"
            >
              <div
                draggable="true"
                class="group flex items-center relative"
                @dragstart="onGroupDragStart($event, group.id)"
                @dragend="onGroupDragEnd"
              >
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

                  <SidebarOverflowMenu
                    menu-label="分组更多操作"
                    min-width-class="min-w-140px"
                    :items="getGroupOverflowItems(groupIndex, store.listGroups.length)"
                    @select="action => handleGroupOverflowSelect(group, action)"
                  />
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
                    :drop-target-active="dropTargetTaskKey === list.id"
                    @select="selectList"
                    @edit="openEditList"
                    @copy-to-shared="handleCopyListToShared"
                    @delete="openDeleteList"
                    @dragstart="onListDragStart"
                    @dragend="onListDragEnd"
                    @task-dragover="onTaskListTargetDragOver"
                    @task-dragleave="onTaskListTargetDragLeave"
                    @task-drop="onTaskListTargetDrop"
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
              :drop-target-active="dropTargetTaskKey === list.id"
              @select="selectList"
              @edit="openEditList"
              @copy-to-shared="handleCopyListToShared"
              @delete="openDeleteList"
              @dragstart="onListDragStart"
              @dragend="onListDragEnd"
              @task-dragover="onTaskListTargetDragOver"
              @task-dragleave="onTaskListTargetDragLeave"
              @task-drop="onTaskListTargetDrop"
            />
          </ul>
        </div>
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
