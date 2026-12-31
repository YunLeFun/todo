<script setup lang="ts">
import type { SharedTaskRecord } from './types'
import type { TagGroupBucket, TodoStatus } from '@/features/sync'
import { useOnline } from '@vueuse/core'
import {
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogOverlay,
  DialogPortal,
  DialogRoot,
  DialogTitle,
} from 'reka-ui'
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import {
  applyTagAutocomplete,
  detectTrailingTagQuery,
  getTagAutocompleteCandidates,
  getTagColorStyle,
  groupTasksByTag,
  MAX_SHARED_GROUP_TAGS,
  MAX_TASK_TAG_LENGTH,
  normalizeGroupTags,
  normalizeSingleTag,
  normalizeTags,
  parseQuickAddTags,
  readTaskValueTags,
  tagLookupKey,
} from '@/features/sync'
import { useTodoStore } from '@/features/todos/store'
import { useToast } from '@/features/todos/use-toast'
import TaskViewMenu from '../todos/TaskViewMenu.vue'
import MemberAvatar from './MemberAvatar.vue'
import SharedTaskItem from './SharedTaskItem.vue'
import { useSharedListsStore } from './store'

withDefaults(defineProps<{
  showQuickCopyBanner?: boolean
}>(), {
  showQuickCopyBanner: false,
})

const emit = defineEmits<{
  openSmartAdd: [payload: { text: string, tag?: string, clear: () => void }]
  openSidebar: []
  openShareManage: []
  openSharedHelp: []
  dismissQuickCopyBanner: []
}>()

const COMPLETE_LINGER_MS = 650

const todoStore = useTodoStore()
const sharedStore = useSharedListsStore()
const { showToast } = useToast()
const isOnline = useOnline()

interface LingeringSharedEntry {
  task: SharedTaskRecord
  previousStatus: TodoStatus
  insertAfterId: string | null
  seq: number
}

const newTaskTitle = shallowRef('')
const adding = shallowRef(false)
const showCompleted = shallowRef(true)
const mutatingIds = shallowRef<Set<string>>(new Set())
const lingeringEntries = ref<Map<string, LingeringSharedEntry>>(new Map())
const lingerTimers = new Map<string, ReturnType<typeof setTimeout>>()
const pendingLingerUndoStatus = new Map<string, TodoStatus>()
let lingerSeq = 0
const pendingDeleteTask = shallowRef<SharedTaskRecord | null>(null)
const deletingTask = shallowRef(false)
const activeGroupQuickAddId = shallowRef<string | null>(null)
const groupQuickAddTitle = shallowRef('')
const groupQuickAddSubmitting = shallowRef(false)
const groupTagsDialogOpen = shallowRef(false)
let pendingCreateDraft: {
  listId: string
  sourceKey: string
  rawInput: string
  membershipInstanceId: string
  title: string
  tags: string[]
  taskId: string
  mutationId: string
  uid: string
  sessionId: string
} | null = null

function clearLingerEntry(taskId: string) {
  const timer = lingerTimers.get(taskId)
  if (timer) {
    clearTimeout(timer)
    lingerTimers.delete(taskId)
  }
  if (lingeringEntries.value.has(taskId)) {
    const next = new Map(lingeringEntries.value)
    next.delete(taskId)
    lingeringEntries.value = next
  }
}

function clearAllLingerTimers() {
  for (const timer of lingerTimers.values())
    clearTimeout(timer)
  lingerTimers.clear()
  pendingLingerUndoStatus.clear()
  if (lingeringEntries.value.size > 0)
    lingeringEntries.value = new Map()
}

onBeforeUnmount(() => {
  clearAllLingerTimers()
})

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
      activeGroupQuickAddId.value = null
      groupQuickAddTitle.value = ''
      groupTagsDialogOpen.value = false
      pendingCreateDraft = null
      pendingDeleteTask.value = null
      deletingTask.value = false
      clearAllLingerTimers()
    }
  },
)

const newTaskInputRef = ref<HTMLInputElement | null>(null)
const newTaskFocused = shallowRef(false)
const autocompleteDismissed = shallowRef(false)
const autocompleteIndex = shallowRef(0)

const draftGroupTags = ref<string[]>([])
const newGroupTagInput = shallowRef('')
const savingGroupTags = shallowRef(false)
const renameFromTag = shallowRef('')
const renameToTag = shallowRef('')
const renamingTag = shallowRef(false)
const groupTagsError = shallowRef<string | null>(null)

const listHeader = computed(() => sharedStore.activeSnapshot?.list ?? sharedStore.activeListSummary)
const activeMembers = computed(() => (sharedStore.activeSnapshot?.members ?? []).filter(m => m.active))
const isLoading = computed(() => Boolean(sharedStore.loadingListId && sharedStore.loadingListId === sharedStore.activeSharedListId && !sharedStore.activeSnapshot))
const hasActiveFilterOrSearch = computed(() => Boolean(sharedStore.searchQuery.trim() || sharedStore.tagFilter.kind !== 'all'))
const hasActiveTagOutsideList = computed(() => {
  if (sharedStore.tagFilter.kind !== 'tag')
    return false
  const currentKey = tagLookupKey(sharedStore.tagFilter.tag)
  return !sharedStore.currentListTags.some(item => tagLookupKey(item.label) === currentKey)
})

const displayedActiveTasks = computed(() => {
  const base = sharedStore.activeTasks
  if (lingeringEntries.value.size === 0)
    return base
  const latestById = new Map((sharedStore.activeSnapshot?.tasks ?? []).map(t => [t.id, t]))
  const next = base.filter(t => !lingeringEntries.value.has(t.id))
  const entries = [
    ...lingeringEntries.value.values(),
  ].sort((a, b) => a.seq - b.seq)
  for (const entry of entries) {
    const latest = latestById.get(entry.task.id) ?? entry.task
    if (latest.deletedAt || !latest.value)
      continue
    if (entry.insertAfterId === null) {
      next.unshift(latest)
      continue
    }
    const afterIndex = next.findIndex(t => t.id === entry.insertAfterId)
    if (afterIndex === -1)
      next.unshift(latest)
    else
      next.splice(afterIndex + 1, 0, latest)
  }
  return next
})

const displayedCompletedTasks = computed(() => {
  if (lingeringEntries.value.size === 0)
    return sharedStore.completedTasks
  return sharedStore.completedTasks.filter(t => !lingeringEntries.value.has(t.id))
})

const displayedTagGroups = computed(() => {
  if (sharedStore.currentViewMode !== 'byTag')
    return []
  return groupTasksByTag(
    displayedActiveTasks.value,
    task => readTaskValueTags(task.value as { tags?: unknown, categories?: unknown }),
    {
      groupTags: sharedStore.currentGroupTags,
      tagFilter: sharedStore.tagFilter,
      searchQuery: sharedStore.searchQuery,
    },
  )
})

const trailingTagQuery = computed(() => detectTrailingTagQuery(newTaskTitle.value))
const committedInlineTags = computed(() => {
  const prefix = trailingTagQuery.value
    ? newTaskTitle.value.slice(0, trailingTagQuery.value.rangeStart)
    : newTaskTitle.value
  return parseQuickAddTags(prefix).tags
})

const parsedQuickAddPreview = computed(() => {
  return parseQuickAddTags(
    newTaskTitle.value,
    sharedStore.selectedTag
      ? [sharedStore.selectedTag]
      : [],
  )
})

const autocompleteCandidates = computed(() => {
  const trailing = trailingTagQuery.value
  if (!trailing)
    return []
  return getTagAutocompleteCandidates({
    query: trailing.query,
    groupTags: sharedStore.currentGroupTags,
    existingTags: sharedStore.currentListTags.map(item => item.label),
    excludeTags: committedInlineTags.value,
  })
})

const showAutocomplete = computed(() => (
  newTaskFocused.value
  && !autocompleteDismissed.value
  && autocompleteCandidates.value.length > 0
))

watch(newTaskTitle, () => {
  autocompleteDismissed.value = false
  autocompleteIndex.value = 0
})

function acceptAutocomplete(tag: string) {
  newTaskTitle.value = applyTagAutocomplete(newTaskTitle.value, tag)
  autocompleteDismissed.value = true
  autocompleteIndex.value = 0
  newTaskInputRef.value?.focus()
}

function handleQuickAddKeydown(event: KeyboardEvent) {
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

const allKnownSharedTags = computed(() => {
  return normalizeGroupTags([
    ...sharedStore.currentGroupTags,
    ...sharedStore.currentListTags.map(item => item.label),
  ])
})

const suggestedUnpinnedTags = computed(() => {
  const pinnedKeys = new Set(draftGroupTags.value.map(tag => tagLookupKey(tag)))
  return sharedStore.currentListTags
    .map(item => item.label)
    .filter(label => !pinnedKeys.has(tagLookupKey(label)))
})

const normalizedRenameTarget = computed(() => normalizeSingleTag(renameToTag.value, { maxCodePoints: MAX_TASK_TAG_LENGTH }))
const renameWillMerge = computed(() => {
  const from = renameFromTag.value
  const to = normalizedRenameTarget.value
  if (!from || !to || from === to)
    return false
  const toKey = tagLookupKey(to)
  const fromKey = tagLookupKey(from)
  if (toKey === fromKey)
    return false
  return allKnownSharedTags.value.some(tag => tagLookupKey(tag) === toKey)
})

function openGroupTagsDialog() {
  draftGroupTags.value = [...sharedStore.currentGroupTags]
  newGroupTagInput.value = ''
  renameFromTag.value = allKnownSharedTags.value[0] ?? ''
  renameToTag.value = ''
  groupTagsError.value = null
  groupTagsDialogOpen.value = true
}

function addDraftGroupTag(rawTag = newGroupTagInput.value) {
  const clean = normalizeSingleTag(rawTag, { maxCodePoints: MAX_TASK_TAG_LENGTH })
  if (!clean)
    return
  if (draftGroupTags.value.some(item => tagLookupKey(item) === tagLookupKey(clean))) {
    newGroupTagInput.value = ''
    return
  }
  if (draftGroupTags.value.length >= MAX_SHARED_GROUP_TAGS) {
    groupTagsError.value = `最多支持置顶 ${MAX_SHARED_GROUP_TAGS} 个分组标签`
    return
  }
  draftGroupTags.value = [...draftGroupTags.value, clean]
  if (rawTag === newGroupTagInput.value)
    newGroupTagInput.value = ''
  groupTagsError.value = null
}

function moveDraftGroupTag(index: number, delta: -1 | 1) {
  const nextIndex = index + delta
  if (nextIndex < 0 || nextIndex >= draftGroupTags.value.length)
    return
  const next = [...draftGroupTags.value]
  const [item] = next.splice(index, 1)
  next.splice(nextIndex, 0, item!)
  draftGroupTags.value = next
}

function removeDraftGroupTag(index: number) {
  draftGroupTags.value = draftGroupTags.value.filter((_, idx) => idx !== index)
}

async function saveDraftGroupTags() {
  const listId = sharedStore.activeSharedListId
  if (!listId || savingGroupTags.value)
    return
  savingGroupTags.value = true
  groupTagsError.value = null
  try {
    const updated = await sharedStore.updateSharedListGroupTags(listId, draftGroupTags.value)
    if (updated) {
      draftGroupTags.value = [
        ...(updated.groupTags ?? draftGroupTags.value),
      ]
      showToast({ message: '已更新共享分组标签', tone: 'default' })
    }
  }
  catch (error) {
    groupTagsError.value = error instanceof Error
      ? error.message
      : '保存分组标签失败'
  }
  finally {
    savingGroupTags.value = false
  }
}

async function handleRenameTag() {
  const listId = sharedStore.activeSharedListId
  const fromTag = renameFromTag.value.trim()
  const toTag = normalizedRenameTarget.value
  if (!listId || !fromTag || !toTag || renamingTag.value)
    return
  if (fromTag === toTag) {
    groupTagsError.value = '新标签名称与原名称完全一致'
    return
  }
  renamingTag.value = true
  groupTagsError.value = null
  try {
    const res = await sharedStore.renameSharedListTag(listId, { fromTag, toTag })
    if (res) {
      draftGroupTags.value = [...sharedStore.currentGroupTags]
      renameFromTag.value = res.toTag
      renameToTag.value = ''
      showToast({
        message: `已将「${res.fromTag}」${renameWillMerge.value ? '合并' : '重命名'}为「${res.toTag}」（更新 ${res.updatedTaskCount} 项）`,
        tone: 'default',
      })
    }
  }
  catch (error) {
    groupTagsError.value = error instanceof Error
      ? error.message
      : '重命名标签失败'
  }
  finally {
    renamingTag.value = false
  }
}

function toggleTagFilter(tag: string) {
  const nextKey = tagLookupKey(tag)
  const currentKey = sharedStore.tagFilter.kind === 'tag'
    ? tagLookupKey(sharedStore.tagFilter.tag)
    : ''
  sharedStore.tagFilter = currentKey === nextKey
    ? { kind: 'all' }
    : { kind: 'tag', tag }
}

function toggleUncategorizedFilter() {
  sharedStore.tagFilter = sharedStore.tagFilter.kind === 'uncategorized'
    ? { kind: 'all' }
    : { kind: 'uncategorized' }
}

function openGroupQuickAdd(groupId: string) {
  if (activeGroupQuickAddId.value === groupId) {
    activeGroupQuickAddId.value = null
    groupQuickAddTitle.value = ''
    return
  }
  activeGroupQuickAddId.value = groupId
  groupQuickAddTitle.value = ''
}

function clearAllFilters() {
  sharedStore.searchQuery = ''
  sharedStore.tagFilter = { kind: 'all' }
}

function setTaskBusy(taskId: string, busy: boolean) {
  const next = new Set(mutatingIds.value)
  if (busy)
    next.add(taskId)
  else
    next.delete(taskId)
  mutatingIds.value = next
}

async function createSharedTaskFromInput(
  rawInput: string,
  presetTags: string[],
  sourceKey: string,
): Promise<boolean> {
  const listId = sharedStore.activeSharedListId
  const sessionScope = sharedStore.currentSessionScope()
  const membershipInstanceId = listHeader.value?.membershipInstanceId ?? ''
  const parsed = parseQuickAddTags(rawInput, presetTags)
  const title = parsed.title
  const tags = normalizeTags(parsed.tags)
  if (!listId || !sessionScope || !title)
    return false
  const matchingPending = (
    pendingCreateDraft
    && pendingCreateDraft.listId === listId
    && pendingCreateDraft.sourceKey === sourceKey
    && pendingCreateDraft.rawInput === rawInput
    && pendingCreateDraft.membershipInstanceId === membershipInstanceId
    && pendingCreateDraft.title === title
    && pendingCreateDraft.uid === sessionScope.uid
    && pendingCreateDraft.sessionId === sessionScope.sessionId
  )
    ? pendingCreateDraft
    : null
  const draft = matchingPending ?? {
    listId,
    sourceKey,
    rawInput,
    membershipInstanceId,
    title,
    tags,
    taskId: crypto.randomUUID(),
    mutationId: crypto.randomUUID(),
    uid: sessionScope.uid,
    sessionId: sessionScope.sessionId,
  }
  pendingCreateDraft = draft
  const created = await sharedStore.mutateTask(listId, {
    taskId: draft.taskId,
    mutationId: draft.mutationId,
    sessionScope,
    expectedVersion: 0,
    value: {
      title: draft.title,
      status: 'notStarted',
      ...(draft.tags.length > 0
        ? { tags: draft.tags }
        : {}),
    },
  })
  if (created) {
    if (pendingCreateDraft === draft)
      pendingCreateDraft = null
    return true
  }
  return false
}

async function handleCreateTask() {
  const listId = sharedStore.activeSharedListId
  const rawInput = newTaskTitle.value.trim()
  if (!listId || !rawInput || adding.value)
    return
  adding.value = true
  try {
    const ok = await createSharedTaskFromInput(
      rawInput,
      sharedStore.selectedTag
        ? [sharedStore.selectedTag]
        : [],
      'main',
    )
    if (ok && sharedStore.activeSharedListId === listId) {
      newTaskTitle.value = ''
      autocompleteDismissed.value = false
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

async function handleGroupQuickAdd(group: TagGroupBucket<SharedTaskRecord>) {
  const rawInput = groupQuickAddTitle.value.trim()
  if (!rawInput || groupQuickAddSubmitting.value)
    return
  groupQuickAddSubmitting.value = true
  try {
    const ok = await createSharedTaskFromInput(
      rawInput,
      group.tag
        ? [group.tag]
        : [],
      `group:${group.id}`,
    )
    if (ok)
      groupQuickAddTitle.value = ''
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
    groupQuickAddSubmitting.value = false
  }
}

async function handleToggleComplete(taskId: string) {
  const listId = sharedStore.activeSharedListId
  const task = sharedStore.activeSnapshot?.tasks.find(t => t.id === taskId)
  if (!listId || !task || !task.value)
    return

  const lingerEntry = lingeringEntries.value.get(taskId)
  if (lingerEntry) {
    const restoreStatus: TodoStatus = lingerEntry.previousStatus !== 'completed'
      ? lingerEntry.previousStatus
      : 'notStarted'
    clearLingerEntry(taskId)
    if (mutatingIds.value.has(taskId)) {
      pendingLingerUndoStatus.set(taskId, restoreStatus)
      return
    }
    const latestTask = sharedStore.activeSnapshot?.tasks.find(t => t.id === taskId) ?? task
    if (latestTask.value?.status !== 'completed')
      return
    setTaskBusy(taskId, true)
    try {
      await sharedStore.mutateTask(listId, {
        taskId: latestTask.id,
        expectedVersion: latestTask.version,
        value: {
          ...latestTask.value,
          status: restoreStatus,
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
    return
  }

  if (mutatingIds.value.has(taskId))
    return

  const previousStatus = task.value.status
  const isCompleting = previousStatus !== 'completed'
  if (isCompleting) {
    const idx = displayedActiveTasks.value.findIndex(t => t.id === taskId)
    const insertAfterId = idx > 0
      ? (displayedActiveTasks.value[idx - 1]?.id ?? null)
      : null
    const nextMap = new Map(lingeringEntries.value)
    nextMap.set(taskId, {
      task,
      previousStatus,
      insertAfterId,
      seq: lingerSeq++,
    })
    lingeringEntries.value = nextMap
    const existingTimer = lingerTimers.get(taskId)
    if (existingTimer)
      clearTimeout(existingTimer)
    lingerTimers.set(taskId, setTimeout(() => {
      clearLingerEntry(taskId)
    }, COMPLETE_LINGER_MS))
  }

  setTaskBusy(taskId, true)
  try {
    const updated = await sharedStore.mutateTask(listId, {
      taskId: task.id,
      expectedVersion: task.version,
      value: {
        ...task.value,
        status: isCompleting
          ? 'completed'
          : 'notStarted',
      },
      isQuickCompleteToggle: true,
    })
    const queuedUndoStatus = pendingLingerUndoStatus.get(taskId)
    if (queuedUndoStatus !== undefined) {
      pendingLingerUndoStatus.delete(taskId)
      if (updated?.value?.status === 'completed') {
        await sharedStore.mutateTask(listId, {
          taskId: updated.id,
          expectedVersion: updated.version,
          value: {
            ...updated.value,
            status: queuedUndoStatus,
          },
          isQuickCompleteToggle: true,
        })
      }
      return
    }
    if (!updated && isCompleting)
      clearLingerEntry(taskId)
  }
  catch (error) {
    pendingLingerUndoStatus.delete(taskId)
    if (isCompleting)
      clearLingerEntry(taskId)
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

function requestDeleteTask(taskId: string) {
  const task = sharedStore.activeSnapshot?.tasks.find(t => t.id === taskId && !t.deletedAt && t.value)
  if (!task || !sharedStore.canDeleteTask(task))
    return
  pendingDeleteTask.value = task
}

async function confirmDeleteTask() {
  const listId = sharedStore.activeSharedListId
  const target = pendingDeleteTask.value
  if (!listId || !target || deletingTask.value)
    return
  const title = target.value?.title ?? '共享待办'
  deletingTask.value = true
  setTaskBusy(target.id, true)
  try {
    const res = await sharedStore.mutateTask(listId, {
      taskId: target.id,
      expectedVersion: target.version,
      value: null,
    })
    if (res) {
      clearLingerEntry(target.id)
      if (sharedStore.selectedTaskId === target.id)
        sharedStore.selectedTaskId = null
      pendingDeleteTask.value = null
      showToast({ message: `已删除「${title}」`, tone: 'default' })
    }
    else {
      pendingDeleteTask.value = null
    }
  }
  catch (error) {
    showToast({
      message: error instanceof Error
        ? error.message
        : '删除共享待办失败，请稍后重试',
      tone: 'warning',
    })
    pendingDeleteTask.value = null
  }
  finally {
    setTaskBusy(target.id, false)
    deletingTask.value = false
  }
}
</script>

<template>
  <main class="bg-bg flex flex-1 flex-col min-w-0 overflow-hidden">
    <header class="px-4 py-3.5 border-b border-border/75 bg-bg/90 shrink-0 backdrop-blur-xs sm:px-6">
      <div class="shared-toolbar mx-auto flex flex-wrap gap-x-3 gap-y-1 max-w-780px items-center justify-between">
        <div class="flex flex-1 gap-2.5 min-w-48 items-center">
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

        <div class="flex flex-wrap gap-2 max-w-full items-center">
          <div v-if="activeMembers.length" class="hidden items-center sm:flex -space-x-1.5">
            <MemberAvatar
              v-for="member in activeMembers.slice(0, 4)"
              :key="member.uid"
              :name="member.displayName"
              :uid="member.uid"
              :avatar-url="member.avatarUrl"
              size="sm"
            />
            <span
              v-if="activeMembers.length > 4"
              class="text-[10px] text-fg-muted font-medium rounded-full bg-fg/8 inline-flex h-6 w-6 items-center justify-center"
            >
              +{{ activeMembers.length - 4 }}
            </span>
          </div>

          <TaskViewMenu
            v-model:sort="sharedStore.sortMode"
            v-model:ignore-organizing="sharedStore.ignoreOrganizing"
            shared
            :group="sharedStore.currentViewMode"
            @update:group="sharedStore.setCurrentViewMode"
          />

          <button
            type="button"
            data-testid="manage-group-tags-button"
            title="管理分组标签"
            aria-label="管理分组标签"
            class="text-xs text-fg px-2.5 border border-border rounded-ylf-sm bg-surface inline-flex gap-1.5 h-8 cursor-pointer transition items-center hover:bg-bg-soft"
            @click="openGroupTagsDialog"
          >
            <span class="i-lucide-tags size-3.5" />
            <span class="hidden sm:inline">管理分组标签</span>
          </button>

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
          class="px-3 py-2 border border-transparent rounded-ylf-sm bg-[var(--todo-well-bg)] transition-colors relative focus-within:border-brand/35 focus-within:bg-[var(--todo-well-hover)]"
          @focusin="newTaskFocused = true"
          @focusout="newTaskFocused = false"
          @submit.prevent="handleCreateTask"
        >
          <div class="flex gap-2.5 items-center">
            <span class="i-lucide-plus text-brand shrink-0 size-4" />
            <input
              ref="newTaskInputRef"
              v-model="newTaskTitle"
              type="text"
              maxlength="512"
              :disabled="!isOnline || adding"
              placeholder="输入项目待办（支持 #标签），按 Enter 立即共享给所有成员…"
              class="text-sm text-fg outline-none bg-transparent flex-1 min-w-0 placeholder:text-fg-subtle disabled:opacity-55"
              @keydown="handleQuickAddKeydown"
            >
            <span
              v-for="tag in parsedQuickAddPreview.tags.slice(0, 3)"
              :key="tag"
              class="text-[11px] px-2 py-0.5 border rounded-ylf-pill inline-flex shrink-0 gap-1 max-w-110px items-center"
              :class="getTagColorStyle(tag).pill"
            >
              <span class="rounded-full shrink-0 h-1.5 w-1.5" :class="getTagColorStyle(tag).dot" aria-hidden="true" />
              <span class="truncate">{{ tag }}</span>
            </span>
            <span
              v-if="parsedQuickAddPreview.tags.length > 3"
              class="text-[11px] text-fg-muted px-1.5 py-0.5 rounded-ylf-pill bg-fg/6 shrink-0 tabular-nums"
            >
              +{{ parsedQuickAddPreview.tags.length - 3 }}
            </span>
            <button
              type="button"
              aria-label="智能添加"
              title="智能添加"
              :disabled="!isOnline || adding"
              class="text-brand p-1 rounded-ylf-xs shrink-0 cursor-pointer transition hover:bg-brand-soft/60 disabled:opacity-45 disabled:cursor-not-allowed"
              @click="emit('openSmartAdd', { text: newTaskTitle, tag: sharedStore.selectedTag ?? undefined, clear: () => { newTaskTitle = '' } })"
            >
              <span class="i-lucide-sparkles size-4 block" />
            </button>
            <button
              v-if="newTaskTitle.trim()"
              type="submit"
              :disabled="!isOnline || adding"
              class="text-xs text-fg-onAccent font-medium px-3 rounded-ylf-xs bg-brand shrink-0 h-7 cursor-pointer transition hover:bg-brand-hover disabled:opacity-55"
            >
              {{ adding ? '提交中…' : '添加' }}
            </button>
          </div>

          <div
            v-if="showAutocomplete"
            role="listbox"
            aria-label="共享清单标签自动补全"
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

        <div
          v-if="sharedStore.currentListTags.length > 0 || sharedStore.currentGroupTags.length > 0 || sharedStore.tagFilter.kind !== 'all'"
          role="region"
          aria-label="共享清单标签筛选"
          class="flex flex-wrap gap-1.5 items-center"
        >
          <button
            type="button"
            class="text-xs px-2.5 py-1 border rounded-ylf-pill cursor-pointer transition"
            :class="sharedStore.tagFilter.kind === 'all'
              ? 'border-brand/40 bg-brand-soft text-brand font-medium'
              : 'border-border/70 bg-surface text-fg-muted hover:text-fg hover:bg-fg/4'"
            @click="sharedStore.tagFilter = { kind: 'all' }"
          >
            全部
          </button>
          <button
            v-if="sharedStore.uncategorizedCount > 0 || sharedStore.tagFilter.kind === 'uncategorized'"
            type="button"
            data-testid="shared-uncategorized-filter-chip"
            class="text-xs px-2.5 py-1 border rounded-ylf-pill inline-flex gap-1.5 cursor-pointer transition items-center"
            :class="sharedStore.tagFilter.kind === 'uncategorized'
              ? 'border-brand/40 bg-brand-soft text-brand font-medium'
              : 'border-border/70 bg-surface text-fg-muted hover:text-fg hover:bg-fg/4'"
            @click="toggleUncategorizedFilter"
          >
            <span>未分类</span>
            <span class="text-[11px] opacity-70 shrink-0 tabular-nums">{{ sharedStore.uncategorizedCount }}</span>
          </button>
          <button
            v-if="hasActiveTagOutsideList && sharedStore.tagFilter.kind === 'tag'"
            type="button"
            class="text-xs px-2.5 py-1 border rounded-ylf-pill inline-flex gap-1.5 max-w-180px cursor-pointer transition items-center"
            :class="getTagColorStyle(sharedStore.tagFilter.tag).activePill"
            @click="sharedStore.tagFilter = { kind: 'all' }"
          >
            <span class="rounded-full shrink-0 h-1.5 w-1.5" :class="getTagColorStyle(sharedStore.tagFilter.tag).dot" aria-hidden="true" />
            <span class="truncate">{{ sharedStore.tagFilter.tag }}</span>
            <span class="i-lucide-x shrink-0 size-3" />
          </button>
          <button
            v-for="item in sharedStore.currentListTags"
            :key="item.label"
            type="button"
            class="text-xs px-2.5 py-1 border rounded-ylf-pill inline-flex gap-1.5 max-w-180px cursor-pointer transition items-center"
            :class="sharedStore.tagFilter.kind === 'tag' && tagLookupKey(sharedStore.tagFilter.tag) === tagLookupKey(item.label)
              ? getTagColorStyle(item.label).activePill
              : 'border-border/70 bg-surface text-fg-muted hover:text-fg hover:bg-fg/4'"
            @click="toggleTagFilter(item.label)"
          >
            <span class="rounded-full shrink-0 h-1.5 w-1.5" :class="getTagColorStyle(item.label).dot" aria-hidden="true" />
            <span class="truncate">{{ item.label }}</span>
            <span class="text-[11px] opacity-70 shrink-0 tabular-nums">{{ item.count }}</span>
          </button>
        </div>

        <div v-if="isLoading" class="text-xs text-fg-muted py-10 text-center">
          正在加载共享项目待办…
        </div>

        <template v-else>
          <div
            v-if="displayedTagGroups.length === 0 && displayedActiveTasks.length === 0 && displayedCompletedTasks.length === 0"
            class="py-10"
          >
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
                {{ sharedStore.tagFilter.kind !== 'all' && !sharedStore.searchQuery ? '清除标签筛选' : '清空筛选条件' }}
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

          <div v-if="sharedStore.currentViewMode === 'byTag' && displayedTagGroups.length > 0" class="space-y-5">
            <section v-for="group in displayedTagGroups" :key="group.id" class="space-y-1.5">
              <div class="px-3 pb-1.5 border-b border-border/50 flex gap-2 items-center justify-between">
                <div class="flex gap-2 min-w-0 items-center">
                  <span
                    v-if="group.tag"
                    class="rounded-full shrink-0 h-2 w-2"
                    :class="getTagColorStyle(group.tag).dot"
                    aria-hidden="true"
                  />
                  <span v-else class="i-lucide-tag text-fg-subtle shrink-0 size-3.5" aria-hidden="true" />
                  <h2 class="text-xs text-fg font-semibold truncate">
                    {{ group.label }}
                  </h2>
                  <span class="text-[11px] text-fg-subtle shrink-0 tabular-nums">{{ group.items.length }}</span>
                  <span
                    v-if="group.isPinned"
                    class="text-[10px] text-brand px-1.5 py-0.5 rounded-ylf-pill bg-brand-soft shrink-0"
                  >
                    置顶
                  </span>
                </div>
                <button
                  type="button"
                  :disabled="!isOnline"
                  class="text-[11px] text-fg-muted px-2 py-0.5 rounded-ylf-xs inline-flex shrink-0 gap-1 cursor-pointer transition items-center hover:text-brand hover:bg-brand-soft disabled:opacity-45"
                  @click="openGroupQuickAdd(group.id)"
                >
                  <span class="i-lucide-plus size-3" />
                  <span>在此分组新建</span>
                </button>
              </div>

              <form
                v-if="activeGroupQuickAddId === group.id"
                class="mx-1 px-2.5 py-1.5 border border-brand/35 rounded-ylf-sm bg-surface flex gap-2 items-center"
                @submit.prevent="handleGroupQuickAdd(group)"
              >
                <span class="i-lucide-plus text-brand shrink-0 size-3.5" />
                <input
                  v-model="groupQuickAddTitle"
                  type="text"
                  maxlength="512"
                  :disabled="!isOnline || groupQuickAddSubmitting"
                  :placeholder="group.tag ? `添加到 #${group.tag}…` : '添加未分类共享待办…'"
                  class="text-xs text-fg outline-none bg-transparent flex-1 min-w-0 placeholder:text-fg-subtle"
                >
                <button
                  type="button"
                  aria-label="智能添加"
                  title="智能添加"
                  :disabled="!isOnline || groupQuickAddSubmitting"
                  class="text-brand p-1 rounded-ylf-xs shrink-0 cursor-pointer transition hover:bg-brand-soft/60 disabled:opacity-45 disabled:cursor-not-allowed"
                  @click="emit('openSmartAdd', { text: groupQuickAddTitle, tag: group.tag ?? undefined, clear: () => { groupQuickAddTitle = '' } })"
                >
                  <span class="i-lucide-sparkles size-4 block" />
                </button>
                <button
                  v-if="groupQuickAddTitle.trim()"
                  type="submit"
                  :disabled="!isOnline || groupQuickAddSubmitting"
                  class="text-[11px] text-fg-onAccent font-medium px-2.5 rounded-ylf-xs bg-brand shrink-0 h-6 cursor-pointer hover:bg-brand-hover"
                >
                  添加
                </button>
                <button
                  type="button"
                  aria-label="取消新建"
                  class="text-fg-muted rounded-ylf-xs grid h-6 w-6 cursor-pointer place-items-center hover:text-fg hover:bg-fg/6"
                  @click="activeGroupQuickAddId = null; groupQuickAddTitle = ''"
                >
                  <span class="i-lucide-x size-3" />
                </button>
              </form>

              <div v-if="group.items.length > 0" class="todo-task-list">
                <SharedTaskItem
                  v-for="task in group.items"
                  :key="task.id"
                  :task="task"
                  :selected="sharedStore.selectedTaskId === task.id"
                  :lingering-completed="lingeringEntries.has(task.id)"
                  :today-key="todoStore.todayKey"
                  :members-map="sharedStore.activeMembersMap"
                  :submitting="mutatingIds.has(task.id)"
                  :can-delete="sharedStore.canDeleteTask(task)"
                  @select="sharedStore.selectedTaskId = $event"
                  @toggle-complete="handleToggleComplete"
                  @toggle-important="handleToggleImportant"
                  @select-tag="toggleTagFilter"
                  @request-delete="requestDeleteTask"
                />
              </div>
              <p v-else class="text-xs text-fg-subtle px-3 py-2">
                暂无未完成待办，点击右侧「在此分组新建」可直接归档到此分组。
              </p>
            </section>
          </div>

          <div v-else-if="displayedActiveTasks.length > 0" class="todo-task-list">
            <SharedTaskItem
              v-for="task in displayedActiveTasks"
              :key="task.id"
              :task="task"
              :selected="sharedStore.selectedTaskId === task.id"
              :lingering-completed="lingeringEntries.has(task.id)"
              :today-key="todoStore.todayKey"
              :members-map="sharedStore.activeMembersMap"
              :submitting="mutatingIds.has(task.id)"
              :can-delete="sharedStore.canDeleteTask(task)"
              @select="sharedStore.selectedTaskId = $event"
              @toggle-complete="handleToggleComplete"
              @toggle-important="handleToggleImportant"
              @select-tag="toggleTagFilter"
              @request-delete="requestDeleteTask"
            />
          </div>

          <div v-if="displayedCompletedTasks.length > 0" class="pt-3">
            <button
              type="button"
              class="text-xs text-fg-muted font-medium mb-1.5 px-2.5 py-1 rounded-ylf-sm inline-flex gap-1.5 cursor-pointer transition items-center [@media(hover:hover)]:hover:text-fg [@media(hover:hover)]:hover:bg-[var(--todo-well-bg)]"
              @click="showCompleted = !showCompleted"
            >
              <span
                class="i-lucide-chevron-right size-4 transition-transform"
                :class="{ 'rotate-90': showCompleted }"
              />
              <span>已完成</span>
              <span class="tabular-nums">{{ displayedCompletedTasks.length }}</span>
            </button>

            <div v-if="showCompleted" class="todo-task-list">
              <SharedTaskItem
                v-for="task in displayedCompletedTasks"
                :key="task.id"
                :task="task"
                :selected="sharedStore.selectedTaskId === task.id"
                :today-key="todoStore.todayKey"
                :members-map="sharedStore.activeMembersMap"
                :submitting="mutatingIds.has(task.id)"
                :can-delete="sharedStore.canDeleteTask(task)"
                @select="sharedStore.selectedTaskId = $event"
                @toggle-complete="handleToggleComplete"
                @toggle-important="handleToggleImportant"
                @select-tag="toggleTagFilter"
                @request-delete="requestDeleteTask"
              />
            </div>
          </div>
        </template>
      </div>
    </div>

    <DialogRoot
      :open="groupTagsDialogOpen"
      @update:open="val => { if (!val && !savingGroupTags && !renamingTag) groupTagsDialogOpen = false }"
    >
      <DialogPortal>
        <DialogOverlay class="bg-black/35 inset-0 fixed backdrop-blur-xs z-ylf-overlay" />
        <DialogContent
          class="p-5 border border-border rounded-ylf-lg bg-surface max-h-[85vh] max-w-500px w-[calc(100vw-2rem)] shadow-panel left-1/2 top-1/2 fixed overflow-y-auto space-y-5 z-ylf-modal focus:outline-none -translate-x-1/2 -translate-y-1/2"
        >
          <div>
            <DialogTitle class="text-base text-fg font-semibold">
              管理共享清单分组标签
            </DialogTitle>
            <DialogDescription class="text-xs text-fg-muted leading-relaxed mt-1">
              所有成员均可调整置顶分组顺序或原子重命名/合并标签；「平铺 / 按标签分组」视图偏好仅保存在各自本地设备。
            </DialogDescription>
          </div>

          <p
            v-if="groupTagsError"
            class="text-xs text-danger-text px-3 py-2 border border-danger/30 rounded-ylf-sm bg-danger-soft/50"
          >
            {{ groupTagsError }}
          </p>

          <section class="space-y-2.5">
            <div class="flex items-center justify-between">
              <h3 class="text-xs text-fg font-semibold">
                置顶分组标签（按此顺序分组展示）
              </h3>
              <span class="text-[11px] text-fg-subtle tabular-nums">{{ draftGroupTags.length }} / {{ MAX_SHARED_GROUP_TAGS }}</span>
            </div>

            <form class="flex gap-2" @submit.prevent="addDraftGroupTag()">
              <input
                v-model="newGroupTagInput"
                type="text"
                maxlength="32"
                placeholder="输入标签名，如：前端、iOS、P0…"
                class="text-xs text-fg px-2.5 py-1.5 outline-none border border-border rounded-ylf-sm bg-bg flex-1 min-w-0 focus:border-brand"
              >
              <button
                type="submit"
                :disabled="!newGroupTagInput.trim() || savingGroupTags"
                class="text-xs text-fg-onAccent font-medium px-3 rounded-ylf-sm bg-brand shrink-0 cursor-pointer hover:bg-brand-hover disabled:opacity-45"
              >
                添加分组
              </button>
            </form>

            <div v-if="suggestedUnpinnedTags.length > 0" class="flex flex-wrap gap-1.5 items-center">
              <span class="text-[11px] text-fg-subtle">已有标签：</span>
              <button
                v-for="tag in suggestedUnpinnedTags"
                :key="tag"
                type="button"
                class="text-[11px] text-fg-muted px-2 py-0.5 border border-border/75 rounded-ylf-pill bg-bg cursor-pointer transition hover:text-brand hover:border-brand/40"
                @click="addDraftGroupTag(tag)"
              >
                + {{ tag }}
              </button>
            </div>

            <div v-if="draftGroupTags.length > 0" class="border border-border/75 rounded-ylf-sm divide-border/60 divide-y">
              <div
                v-for="(tag, idx) in draftGroupTags"
                :key="tag"
                class="px-3 py-2 flex gap-2 items-center justify-between"
              >
                <div class="flex gap-2 min-w-0 items-center">
                  <span class="rounded-full shrink-0 h-2 w-2" :class="getTagColorStyle(tag).dot" />
                  <span class="text-xs text-fg font-medium truncate">{{ tag }}</span>
                </div>
                <div class="flex shrink-0 gap-1 items-center">
                  <button
                    type="button"
                    aria-label="上移"
                    :disabled="idx === 0"
                    class="text-fg-muted rounded-ylf-xs grid h-6 w-6 cursor-pointer place-items-center hover:bg-fg/6 disabled:opacity-30"
                    @click="moveDraftGroupTag(idx, -1)"
                  >
                    <span class="i-lucide-chevron-up size-3.5" />
                  </button>
                  <button
                    type="button"
                    aria-label="下移"
                    :disabled="idx === draftGroupTags.length - 1"
                    class="text-fg-muted rounded-ylf-xs grid h-6 w-6 cursor-pointer place-items-center hover:bg-fg/6 disabled:opacity-30"
                    @click="moveDraftGroupTag(idx, 1)"
                  >
                    <span class="i-lucide-chevron-down size-3.5" />
                  </button>
                  <button
                    type="button"
                    aria-label="移除置顶"
                    class="text-fg-muted rounded-ylf-xs grid h-6 w-6 cursor-pointer place-items-center hover:text-danger-text hover:bg-danger-soft/60"
                    @click="removeDraftGroupTag(idx)"
                  >
                    <span class="i-lucide-x size-3.5" />
                  </button>
                </div>
              </div>
            </div>
            <p v-else class="text-xs text-fg-subtle py-2">
              暂无置顶分组；切换到「按标签分组」时将按待办自身首个标签自动归组。
            </p>

            <div class="flex justify-end">
              <button
                type="button"
                data-testid="save-group-tags-button"
                :disabled="!isOnline || savingGroupTags"
                class="text-xs text-fg-onAccent font-medium px-3.5 py-1.5 rounded-ylf-sm bg-brand cursor-pointer transition hover:bg-brand-hover disabled:opacity-50"
                @click="saveDraftGroupTags"
              >
                {{ savingGroupTags ? '保存中…' : '保存分组顺序' }}
              </button>
            </div>
          </section>

          <section v-if="allKnownSharedTags.length > 0" class="pt-4 border-t border-border/75 space-y-2.5">
            <h3 class="text-xs text-fg font-semibold">
              重命名 / 合并标签（全清单原子更新）
            </h3>
            <div class="gap-2 grid sm:grid-cols-2">
              <label class="space-y-1">
                <span class="text-[11px] text-fg-muted block">原标签</span>
                <select
                  v-model="renameFromTag"
                  class="text-xs text-fg px-2.5 py-1.5 outline-none border border-border rounded-ylf-sm bg-bg w-full focus:border-brand"
                >
                  <option v-for="tag in allKnownSharedTags" :key="tag" :value="tag">
                    {{ tag }}
                  </option>
                </select>
              </label>
              <label class="space-y-1">
                <span class="text-[11px] text-fg-muted block">新标签名</span>
                <input
                  v-model="renameToTag"
                  type="text"
                  maxlength="32"
                  placeholder="输入目标标签名…"
                  class="text-xs text-fg px-2.5 py-1.5 outline-none border border-border rounded-ylf-sm bg-bg w-full focus:border-brand"
                >
              </label>
            </div>
            <p v-if="renameWillMerge" class="text-[11px] text-brand">
              将合并到已有标签「{{ normalizedRenameTarget }}」并自动去重。
            </p>
            <div class="flex justify-end">
              <button
                type="button"
                data-testid="rename-shared-tag-button"
                :disabled="!isOnline || renamingTag || !renameFromTag || !normalizedRenameTarget || renameFromTag === normalizedRenameTarget"
                class="text-xs text-fg font-medium px-3.5 py-1.5 border border-border rounded-ylf-sm bg-bg cursor-pointer transition hover:bg-bg-soft disabled:opacity-45"
                @click="handleRenameTag"
              >
                {{ renamingTag ? '应用中…' : '应用重命名 / 合并' }}
              </button>
            </div>
          </section>

          <div class="pt-2 border-t border-border/60 flex justify-end">
            <DialogClose as-child>
              <button
                type="button"
                class="text-xs text-fg-muted px-3.5 py-1.5 border border-border rounded-ylf-sm cursor-pointer transition hover:text-fg hover:bg-bg-soft"
              >
                关闭
              </button>
            </DialogClose>
          </div>
        </DialogContent>
      </DialogPortal>
    </DialogRoot>

    <DialogRoot
      :open="Boolean(pendingDeleteTask)"
      @update:open="val => { if (!val && !deletingTask) pendingDeleteTask = null }"
    >
      <DialogPortal>
        <DialogOverlay class="bg-black/35 inset-0 fixed backdrop-blur-xs z-ylf-overlay" />
        <DialogContent
          class="p-5 border border-border rounded-ylf-lg bg-surface max-w-400px w-[calc(100vw-2rem)] shadow-panel left-1/2 top-1/2 fixed z-ylf-modal focus:outline-none -translate-x-1/2 -translate-y-1/2"
        >
          <DialogTitle class="text-base text-fg font-semibold">
            删除这条共享待办？
          </DialogTitle>
          <DialogDescription class="text-xs text-fg-muted leading-relaxed mt-1.5">
            删除「{{ pendingDeleteTask?.value?.title }}」后，所有成员都将同步移除且无法撤销。
          </DialogDescription>
          <div class="mt-4 flex gap-2 justify-end">
            <DialogClose as-child>
              <button
                type="button"
                :disabled="deletingTask"
                class="text-xs text-fg-muted px-3.5 py-1.5 border border-border rounded-ylf-sm cursor-pointer transition hover:text-fg hover:bg-bg-soft disabled:opacity-50"
              >
                取消
              </button>
            </DialogClose>
            <button
              type="button"
              :disabled="deletingTask"
              class="text-xs text-white font-medium px-3.5 py-1.5 rounded-ylf-sm bg-danger cursor-pointer transition disabled:opacity-50 hover:opacity-90"
              @click="confirmDeleteTask"
            >
              {{ deletingTask ? '删除中…' : '删除' }}
            </button>
          </div>
        </DialogContent>
      </DialogPortal>
    </DialogRoot>
  </main>
</template>

<style scoped>
.shared-toolbar {
  container: task-toolbar / inline-size;
}
</style>
