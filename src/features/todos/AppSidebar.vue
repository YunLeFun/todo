<script setup lang="ts">
import type { SmartViewKey, TodoListGroupView, TodoListItem } from './store'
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
const GroupDialog = defineAsyncComponent(() => import('./GroupDialog.vue'))
const UngroupDialog = defineAsyncComponent(() => import('./UngroupDialog.vue'))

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

async function confirmDeleteList() {
  if (!pendingDeleteList.value)
    return
  await store.deleteList(pendingDeleteList.value.id)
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
          <div class="flex gap-0.5 items-center">
            <button
              type="button"
              aria-label="新建分组"
              title="新建分组"
              class="rounded-ylf-2xs text-fg-muted grid h-7 w-7 cursor-pointer transition place-items-center hover:text-fg hover:bg-bg-soft"
              @click="openCreateGroup"
            >
              <span class="i-lucide-folder-plus text-sm" />
            </button>
            <button
              type="button"
              aria-label="新建清单"
              title="新建清单"
              class="rounded-ylf-2xs text-fg-muted grid h-7 w-7 cursor-pointer transition place-items-center hover:text-fg hover:bg-bg-soft"
              @click="openCreateList()"
            >
              <span class="i-lucide-plus text-sm" />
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
                  class="rounded-ylf-sm text-sm text-fg px-2 py-1.5 pr-22 flex gap-2 min-h-36px w-full cursor-pointer transition items-center hover:bg-bg-soft"
                  @click="store.toggleGroupExpanded(group.id)"
                >
                  <span
                    class="i-lucide-chevron-right text-xs text-fg-subtle shrink-0 transition-transform duration-150"
                    :class="group.isExpanded ? 'rotate-90' : ''"
                  />
                  <span
                    class="text-sm text-fg-muted shrink-0"
                    :class="group.isExpanded ? 'i-lucide-folder-open' : 'i-lucide-folder'"
                  />
                  <span class="font-medium text-left flex-1 truncate">{{ group.name }}</span>
                </button>

                <div class="flex gap-0.5 items-center right-1.5 absolute">
                  <span
                    v-if="!group.isExpanded && group.openTaskCount > 0"
                    class="text-xs text-fg-muted px-1.5 tabular-nums group-hover:hidden"
                  >
                    {{ group.openTaskCount }}
                  </span>
                  <button
                    type="button"
                    aria-label="在此分组新建清单"
                    title="在此分组新建清单"
                    class="touch-visible rounded-ylf-2xs text-fg-muted opacity-0 grid h-6.5 w-6.5 cursor-pointer transition place-items-center hover:text-fg hover:bg-surface focus-visible:opacity-100 group-hover:opacity-100"
                    @click.stop="openCreateList(group.id)"
                  >
                    <span class="i-lucide-plus text-xs" />
                  </button>
                  <button
                    type="button"
                    aria-label="重命名分组"
                    title="重命名分组"
                    class="touch-visible rounded-ylf-2xs text-fg-muted opacity-0 grid h-6.5 w-6.5 cursor-pointer transition place-items-center hover:text-fg hover:bg-surface focus-visible:opacity-100 group-hover:opacity-100"
                    @click.stop="openRenameGroup(group)"
                  >
                    <span class="i-lucide-pencil text-xs" />
                  </button>
                  <button
                    type="button"
                    aria-label="解散分组"
                    title="解散分组"
                    class="touch-visible rounded-ylf-2xs text-fg-muted opacity-0 grid h-6.5 w-6.5 cursor-pointer transition place-items-center hover:text-danger-text hover:bg-danger-soft focus-visible:opacity-100 group-hover:opacity-100"
                    @click.stop="pendingUngroup = group"
                  >
                    <span class="i-lucide-folder-x text-xs" />
                  </button>
                </div>
              </div>

              <div v-if="group.isExpanded" class="ml-3 mt-0.5 pl-3 border-l border-border/60">
                <p v-if="!group.lists.length" class="text-[11px] text-fg-subtle px-2.5 py-1.5">
                  暂无清单
                </p>
                <ul v-else class="space-y-0.5">
                  <li
                    v-for="list in group.lists"
                    :key="list.id"
                    draggable="true"
                    class="group flex items-center relative"
                    @dragstart="onListDragStart($event, list.id)"
                    @dragend="onListDragEnd"
                  >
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
                        aria-label="编辑清单"
                        class="touch-visible rounded-ylf-2xs text-fg-muted opacity-0 grid h-7 w-7 cursor-pointer transition place-items-center hover:text-fg hover:bg-surface focus-visible:opacity-100 group-hover:opacity-100"
                        @click.stop="openEditList(list)"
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
            </li>
          </ul>

          <div
            v-if="draggingListHasGroup"
            class="rounded-ylf-sm text-xs text-fg-muted px-3 py-2 border border-dashed flex gap-1.5 transition-colors items-center justify-center"
            :class="dropTargetUngrouped ? 'border-brand text-brand bg-brand-soft/60' : 'border-border-strong bg-bg-soft/40'"
            @dragover.prevent="dropTargetUngrouped = true; dropTargetGroupId = null"
            @dragleave="dropTargetUngrouped = false"
            @drop.prevent="onUngroupedDrop($event)"
          >
            <span class="i-lucide-folder-output text-xs" />
            <span>拖到此处移出分组</span>
          </div>

          <ul v-if="store.ungroupedLists.length" class="space-y-0.5">
            <li
              v-for="list in store.ungroupedLists"
              :key="list.id"
              draggable="true"
              class="group flex items-center relative"
              @dragstart="onListDragStart($event, list.id)"
              @dragend="onListDragEnd"
            >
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
                  aria-label="编辑清单"
                  class="touch-visible rounded-ylf-2xs text-fg-muted opacity-0 grid h-7 w-7 cursor-pointer transition place-items-center hover:text-fg hover:bg-surface focus-visible:opacity-100 group-hover:opacity-100"
                  @click.stop="openEditList(list)"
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
      :initial-group-id="listDialogGroupId"
      :groups="store.listGroups.map(g => ({ id: g.id, name: g.name }))"
      @submit="handleListDialogSubmit"
    />

    <DeleteListDialog
      v-if="pendingDeleteList"
      v-model:open="deleteDialogOpen"
      :list-title="pendingDeleteList.title"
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
