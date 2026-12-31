<script setup lang="ts">
import type { ChecklistRenameOutcome } from '../todos/ChecklistStepRow.vue'
import type { SharedTaskChecklistItem, SharedTaskLinkedResource, SharedTaskRecord, SharedTaskValue } from './types'
import type { TodoStatus } from '@/features/sync'
import type { ChecklistReorderEvent } from '@/features/todos/use-checklist-reorder'
import { computed, shallowRef, watch } from 'vue'
import { useAuth } from '@/features/auth'
import {
  extractDueDateInput,
  getTagColorStyle,
  MAX_TASK_TAGS,
  mergeNewTag,
  PRESET_TAGS,
  readTaskValueTags,
  tagsEqual,
  TODO_STATUSES,
} from '@/features/sync'
import { STATUS_LABELS } from '@/features/todos/store'
import { useChecklistReorder } from '@/features/todos/use-checklist-reorder'
import { useToast } from '@/features/todos/use-toast'
import ChecklistStepRow from '../todos/ChecklistStepRow.vue'
import TagColorMenu from '../todos/TagColorMenu.vue'
import MemberAvatar from './MemberAvatar.vue'
import { canDeleteSharedTask, useSharedListsStore } from './store'

const sharedStore = useSharedListsStore()
const { uid } = useAuth()
const { showToast } = useToast()

const task = computed(() => sharedStore.selectedTask)
const listId = computed(() => sharedStore.activeSharedListId)
const activeMembers = computed(() => (sharedStore.activeSnapshot?.members ?? []).filter(m => m.active))

const titleDraft = shallowRef('')
const noteDraft = shallowRef('')
const dueDateDraft = shallowRef('')
const tagsDraft = shallowRef<string[]>([])
const editingTaskId = shallowRef<string | null>(null)
const draftBaseVersion = shallowRef<number | null>(null)
const titleDirty = shallowRef(false)
const noteDirty = shallowRef(false)
const dueDateDirty = shallowRef(false)
const tagsDirty = shallowRef(false)
const newStepTitle = shallowRef('')
const newTagInput = shallowRef('')
const newLinkUrl = shallowRef('')
const newLinkTitle = shallowRef('')
const saving = shallowRef(false)
const deleting = shallowRef(false)
let saveQueue: Promise<unknown> = Promise.resolve()
let inFlightSaves = 0
const selfSavedVersionEdges = new Map<string, Map<number, number>>()
const checklistResetToken = shallowRef(0)

function recordSelfSavedVersionEdge(taskKey: string, fromVersion: number, toVersion: number) {
  if (toVersion <= fromVersion)
    return
  let edges = selfSavedVersionEdges.get(taskKey)
  if (!edges) {
    edges = new Map<number, number>()
    selfSavedVersionEdges.set(taskKey, edges)
  }
  edges.set(fromVersion, toVersion)
}

function resolveContinuousDraftVersion(taskKey: string, baseVersion: number, latestVersion: number): number {
  const edges = selfSavedVersionEdges.get(taskKey)
  if (!edges)
    return baseVersion
  let current = baseVersion
  const visited = new Set<number>([current])
  while (edges.has(current)) {
    const next = edges.get(current)!
    if (visited.has(next))
      break
    visited.add(next)
    current = next
    if (current === latestVersion)
      return latestVersion
  }
  return current
}

function captureOriginScope(targetListId: string) {
  const scope = sharedStore.currentSessionScope()
  const sessionScope = scope
    ? { uid: scope.uid, sessionId: scope.sessionId }
    : undefined
  const membershipInstanceId = sharedStore.snapshotsByListId.get(targetListId)?.list.membershipInstanceId
    ?? sharedStore.lists.find(l => l.id === targetListId)?.membershipInstanceId
  return { sessionScope, membershipInstanceId }
}

function flushDirtyTextDraftsFor(
  targetListId: string | null,
  targetTaskId: string | null,
  baseVersion: number | null,
  rawTitle: string,
  rawNote: string,
  wasTitleDirty: boolean,
  wasNoteDirty: boolean,
) {
  if (!targetListId || !targetTaskId || (!wasTitleDirty && !wasNoteDirty))
    return
  const origin = captureOriginScope(targetListId)
  const taskKey = `${targetListId}::${origin.membershipInstanceId ?? ''}::${targetTaskId}`
  const run = async (): Promise<SharedTaskRecord | null> => {
    if (
      sharedStore.conflictState?.listId === targetListId
      && sharedStore.conflictState?.taskId === targetTaskId
    ) {
      return null
    }
    const latestTask = sharedStore.snapshotsByListId.get(targetListId)?.tasks.find(t => t.id === targetTaskId && !t.deletedAt)
    if (!latestTask?.value)
      return null
    const trimmedTitle = rawTitle.trim()
    const titleChanged = wasTitleDirty && Boolean(trimmedTitle) && trimmedTitle !== latestTask.value.title
    const noteChanged = wasNoteDirty && rawNote !== (latestTask.value.body?.content ?? '')
    if (!titleChanged && !noteChanged)
      return null
    const expectedVersion = baseVersion !== null
      ? resolveContinuousDraftVersion(taskKey, baseVersion, latestTask.version)
      : latestTask.version
    const latestTags = readTaskValueTags(latestTask.value as { tags?: unknown, categories?: unknown })
    const overrides: Partial<SharedTaskValue> = {
      tags: latestTags.length ? latestTags : undefined,
    }
    if (titleChanged)
      overrides.title = trimmedTitle
    if (noteChanged) {
      overrides.body = rawNote.trim()
        ? { content: rawNote, contentType: 'text' }
        : undefined
    }
    const value = buildCleanValueFrom(latestTask.value, overrides)
    const saved = await sharedStore.mutateTask(targetListId, {
      taskId: targetTaskId,
      expectedVersion,
      value,
      membershipInstanceId: origin.membershipInstanceId,
      sessionScope: origin.sessionScope,
    })
    if (saved)
      recordSelfSavedVersionEdge(taskKey, expectedVersion, saved.version)
    return saved
  }
  const queued = saveQueue.then(run, run)
  saveQueue = queued.catch(() => null)
}

function handleClose() {
  flushDirtyTextDraftsFor(
    listId.value,
    editingTaskId.value,
    draftBaseVersion.value,
    titleDraft.value,
    noteDraft.value,
    titleDirty.value,
    noteDirty.value,
  )
  titleDirty.value = false
  noteDirty.value = false
  sharedStore.selectedTaskId = null
}

watch(
  task,
  (next) => {
    if (!next?.value) {
      editingTaskId.value = null
      draftBaseVersion.value = null
      titleDirty.value = false
      noteDirty.value = false
      dueDateDirty.value = false
      tagsDirty.value = false
      tagsDraft.value = []
      newTagInput.value = ''
      return
    }
    if (next.id !== editingTaskId.value) {
      if (editingTaskId.value) {
        flushDirtyTextDraftsFor(
          listId.value,
          editingTaskId.value,
          draftBaseVersion.value,
          titleDraft.value,
          noteDraft.value,
          titleDirty.value,
          noteDirty.value,
        )
      }
      editingTaskId.value = next.id
      draftBaseVersion.value = next.version
      titleDirty.value = false
      noteDirty.value = false
      dueDateDirty.value = false
      tagsDirty.value = false
      titleDraft.value = next.value.title
      noteDraft.value = next.value.body?.content ?? ''
      dueDateDraft.value = extractDueDateInput(next.value) ?? ''
      tagsDraft.value = readTaskValueTags(next.value as { tags?: unknown, categories?: unknown })
      newTagInput.value = ''
      return
    }
    if (!titleDirty.value)
      titleDraft.value = next.value.title
    if (!noteDirty.value)
      noteDraft.value = next.value.body?.content ?? ''
    if (!dueDateDirty.value)
      dueDateDraft.value = extractDueDateInput(next.value) ?? ''
    if (!tagsDirty.value)
      tagsDraft.value = readTaskValueTags(next.value as { tags?: unknown, categories?: unknown })
    if (!titleDirty.value && !noteDirty.value && !dueDateDirty.value && !tagsDirty.value)
      draftBaseVersion.value = next.version
  },
  { immediate: true },
)

function markFieldDirty(field: 'title' | 'note' | 'dueDate' | 'tags') {
  if (!titleDirty.value && !noteDirty.value && !dueDateDirty.value && !tagsDirty.value && task.value)
    draftBaseVersion.value = task.value.version
  if (field === 'title')
    titleDirty.value = true
  else if (field === 'note')
    noteDirty.value = true
  else if (field === 'dueDate')
    dueDateDirty.value = true
  else
    tagsDirty.value = true
}

const activeConflict = computed(() => {
  const c = sharedStore.conflictState
  if (!c || (!task.value && !c.isDeletedOnServer))
    return null
  if (task.value && c.taskId !== task.value.id)
    return null
  return c
})

const canDelete = computed(() => {
  const listHeader = sharedStore.activeSnapshot?.list ?? sharedStore.activeListSummary
  return canDeleteSharedTask(listHeader, task.value, uid.value)
})

const creatorMember = computed(() => (
  task.value
    ? sharedStore.activeMembersMap.get(task.value.createdByUid) ?? null
    : null
))
const creatorName = computed(() => creatorMember.value?.displayName ?? '协作者')
const creatorAvatarUrl = computed(() => creatorMember.value?.avatarUrl ?? null)
const updaterName = computed(() => (
  task.value
    ? (sharedStore.activeMembersMap.get(task.value.updatedByUid)?.displayName ?? '协作者')
    : ''
))
const completerName = computed(() => (
  task.value?.completedByUid
    ? (sharedStore.activeMembersMap.get(task.value.completedByUid)?.displayName ?? '协作者')
    : null
))

function buildCleanValueFrom(base: SharedTaskValue, overrides: Partial<SharedTaskValue> = {}): SharedTaskValue {
  const merged: SharedTaskValue = {
    ...base,
    ...overrides,
  }
  if (!merged.body?.content?.trim())
    delete merged.body
  else
    merged.body = { content: merged.body.content, contentType: 'text' }
  if (!merged.dueDateTime?.dateTime)
    delete merged.dueDateTime
  if (!merged.checklistItems?.length)
    delete merged.checklistItems
  if (!merged.linkedResources?.length)
    delete merged.linkedResources
  if (!merged.assigneeUid)
    delete merged.assigneeUid

  const hasExplicitTagsOverride = Object.hasOwn(overrides, 'tags')
  if (hasExplicitTagsOverride) {
    if (overrides.tags === undefined)
      delete merged.tags
    else
      merged.tags = readTaskValueTags({ tags: overrides.tags })
  }
  else if (tagsDirty.value) {
    merged.tags = readTaskValueTags({ tags: tagsDraft.value })
  }
  else {
    const existingTags = readTaskValueTags(merged as { tags?: unknown, categories?: unknown })
    if (existingTags.length)
      merged.tags = existingTags
    else
      delete merged.tags
  }
  delete (merged as unknown as Record<string, unknown>).categories
  return merged
}

async function saveMutationForOrigin(
  targetListId: string,
  targetTaskId: string,
  origin: ReturnType<typeof captureOriginScope>,
  buildOrValue: SharedTaskValue | null | ((latest: SharedTaskRecord) => SharedTaskValue | null),
  versionOverride?: number,
  options?: { resolvingConflict?: boolean },
): Promise<SharedTaskRecord | null> {
  const taskKey = `${targetListId}::${origin.membershipInstanceId ?? ''}::${targetTaskId}`
  const run = async (): Promise<SharedTaskRecord | null> => {
    if (
      !options?.resolvingConflict
      && sharedStore.conflictState?.listId === targetListId
      && sharedStore.conflictState?.taskId === targetTaskId
    ) {
      return null
    }
    const latest = sharedStore.snapshotsByListId.get(targetListId)?.tasks.find(t => t.id === targetTaskId && !t.deletedAt)
    if (!latest?.value)
      return null
    const value = typeof buildOrValue === 'function'
      ? buildOrValue(latest)
      : buildOrValue
    if (!value)
      return null
    const expectedVersion = options?.resolvingConflict && versionOverride !== undefined
      ? versionOverride
      : (versionOverride !== undefined
          ? resolveContinuousDraftVersion(taskKey, versionOverride, latest.version)
          : latest.version)
    inFlightSaves += 1
    saving.value = true
    try {
      const saved = await sharedStore.mutateTask(targetListId, {
        taskId: targetTaskId,
        expectedVersion,
        value,
        membershipInstanceId: origin.membershipInstanceId,
        sessionScope: origin.sessionScope,
        resolvingConflict: options?.resolvingConflict,
      })
      if (saved)
        recordSelfSavedVersionEdge(taskKey, expectedVersion, saved.version)
      return saved
    }
    finally {
      inFlightSaves -= 1
      saving.value = inFlightSaves > 0
    }
  }
  const queued = saveQueue.then(run, run)
  saveQueue = queued.catch(() => null)
  return queued
}

async function saveMutation(
  buildOrValue: SharedTaskValue | null | ((latest: SharedTaskRecord) => SharedTaskValue | null),
  versionOverride?: number,
  options?: { resolvingConflict?: boolean },
): Promise<SharedTaskRecord | null> {
  const targetListId = listId.value
  const targetTaskId = task.value?.id
  if (!targetListId || !targetTaskId)
    return null
  return await saveMutationForOrigin(
    targetListId,
    targetTaskId,
    captureOriginScope(targetListId),
    buildOrValue,
    versionOverride,
    options,
  )
}

async function handleSaveTitle() {
  const submittedRawTitle = titleDraft.value
  const trimmed = submittedRawTitle.trim()
  if (!task.value?.value)
    return
  if (!trimmed || trimmed === task.value.value.title) {
    if (titleDraft.value === submittedRawTitle) {
      titleDirty.value = false
      titleDraft.value = task.value.value.title
      if (!noteDirty.value && !dueDateDirty.value)
        draftBaseVersion.value = task.value.version
    }
    return
  }
  const saved = await saveMutation(
    latest => buildCleanValueFrom(latest.value!, { title: trimmed }),
    draftBaseVersion.value ?? task.value.version,
  )
  if (saved?.value) {
    if (titleDraft.value === submittedRawTitle) {
      titleDirty.value = false
      titleDraft.value = saved.value.title
    }
    draftBaseVersion.value = saved.version
  }
}

async function handleSaveNote() {
  if (!task.value?.value)
    return
  const submittedNote = noteDraft.value
  const current = task.value.value.body?.content ?? ''
  if (submittedNote === current) {
    if (noteDraft.value === submittedNote) {
      noteDirty.value = false
      if (!titleDirty.value && !dueDateDirty.value)
        draftBaseVersion.value = task.value.version
    }
    return
  }
  const saved = await saveMutation(
    latest => buildCleanValueFrom(latest.value!, {
      body: submittedNote.trim()
        ? { content: submittedNote, contentType: 'text' }
        : undefined,
    }),
    draftBaseVersion.value ?? task.value.version,
  )
  if (saved?.value) {
    if (noteDraft.value === submittedNote) {
      noteDirty.value = false
      noteDraft.value = saved.value.body?.content ?? ''
    }
    draftBaseVersion.value = saved.version
  }
}

async function handleStatusChange(nextStatus: TodoStatus) {
  if (!task.value?.value || task.value.value.status === nextStatus)
    return
  await saveMutation(latest => buildCleanValueFrom(latest.value!, { status: nextStatus }))
}

async function handleAssigneeChange(nextUid: string) {
  const normalized = nextUid || null
  if (!task.value?.value || (task.value.value.assigneeUid ?? null) === normalized)
    return
  await saveMutation(latest => buildCleanValueFrom(latest.value!, { assigneeUid: normalized }))
}

async function handleToggleImportant() {
  if (!task.value?.value)
    return
  await saveMutation(latest => buildCleanValueFrom(latest.value!, {
    importance: latest.value!.importance === 'high'
      ? 'normal'
      : 'high',
  }))
}

async function handleDueDateChange(rawDate: string) {
  markFieldDirty('dueDate')
  dueDateDraft.value = rawDate
  if (!task.value?.value)
    return
  const saved = await saveMutation(
    latest => buildCleanValueFrom(latest.value!, {
      dueDateTime: rawDate
        ? { dateTime: `${rawDate}T00:00:00.000Z` }
        : undefined,
    }),
    draftBaseVersion.value ?? task.value.version,
  )
  if (saved?.value) {
    if (dueDateDraft.value === rawDate) {
      dueDateDirty.value = false
      dueDateDraft.value = extractDueDateInput(saved.value) ?? ''
    }
    draftBaseVersion.value = saved.version
  }
}

async function handleAddStep() {
  const displayName = newStepTitle.value.trim()
  if (!displayName || !task.value?.value)
    return
  const stepId = crypto.randomUUID()
  const saved = await saveMutation((latest) => {
    const current = latest.value!.checklistItems ?? []
    const nextItems: SharedTaskChecklistItem[] = [
      ...current,
      {
        id: stepId,
        displayName,
        isChecked: false,
      },
    ]
    return buildCleanValueFrom(latest.value!, { checklistItems: nextItems })
  })
  if (saved)
    newStepTitle.value = ''
}

async function handleToggleStep(stepId: string) {
  if (!task.value?.value?.checklistItems)
    return
  await saveMutation((latest) => {
    const nextItems = (latest.value!.checklistItems ?? []).map(item => (
      item.id === stepId
        ? { ...item, isChecked: !item.isChecked }
        : item
    ))
    return buildCleanValueFrom(latest.value!, { checklistItems: nextItems })
  })
}

function makeSharedStepRenameCommit(originListId: string, originTaskId: string, originStepId: string) {
  const origin = captureOriginScope(originListId)
  return async (nextName: string, baseVersion: number | null): Promise<ChecklistRenameOutcome> => {
    const trimmed = nextName.trim()
    if (!trimmed || Array.from(trimmed).length > 512)
      return 'failed'

    let skippedUnchanged = false
    const saved = await saveMutationForOrigin(
      originListId,
      originTaskId,
      origin,
      (latest) => {
        const current = latest.value!.checklistItems ?? []
        const idx = current.findIndex(item => item.id === originStepId)
        if (idx === -1)
          return null
        if (current[idx]!.displayName === trimmed) {
          skippedUnchanged = true
          return null
        }
        const nextItems = current.map((item, i) => (
          i === idx
            ? { ...item, displayName: trimmed }
            : item
        ))
        return buildCleanValueFrom(latest.value!, { checklistItems: nextItems })
      },
      baseVersion ?? undefined,
    )
    if (saved)
      return 'saved'
    if (skippedUnchanged)
      return 'unchanged'
    if (sharedStore.conflictState?.listId === originListId && sharedStore.conflictState?.taskId === originTaskId)
      return 'conflict'
    return 'failed'
  }
}

async function moveSharedStep(stepId: string, delta: number) {
  const current = task.value?.value?.checklistItems
  if (!current || current.length <= 1)
    return
  await saveMutation((latest) => {
    const items = latest.value!.checklistItems ?? []
    const idx = items.findIndex(item => item.id === stepId)
    const toIdx = idx + delta
    if (idx < 0 || toIdx < 0 || toIdx >= items.length)
      return null
    const nextItems = [...items]
    const [moved] = nextItems.splice(idx, 1)
    nextItems.splice(toIdx, 0, moved!)
    return buildCleanValueFrom(latest.value!, { checklistItems: nextItems })
  })
}

async function handleRemoveStep(stepId: string) {
  if (!task.value?.value?.checklistItems)
    return
  await saveMutation((latest) => {
    const nextItems = (latest.value!.checklistItems ?? []).filter(item => item.id !== stepId)
    return buildCleanValueFrom(latest.value!, { checklistItems: nextItems })
  })
}

async function handleReorderStep(payload: ChecklistReorderEvent) {
  if (!task.value || task.value.id !== payload.scopeKey)
    return
  const currentSteps = task.value.value?.checklistItems
  if (!currentSteps || currentSteps.length <= 1)
    return
  if (!payload.itemKey || !payload.targetItemKey || payload.itemKey === payload.targetItemKey)
    return
  await saveMutation((latest) => {
    const current = latest.value!.checklistItems ?? []
    if (current.length <= 1)
      return null
    const sourceIdx = current.findIndex(item => item.id === payload.itemKey)
    const anchorIdx = current.findIndex(item => item.id === payload.targetItemKey)
    if (sourceIdx < 0 || anchorIdx < 0 || sourceIdx === anchorIdx)
      return null
    let insertIdx = payload.placement === 'before'
      ? anchorIdx
      : anchorIdx + 1
    if (sourceIdx < insertIdx)
      insertIdx -= 1
    if (insertIdx === sourceIdx || insertIdx < 0 || insertIdx >= current.length)
      return null
    const nextItems = [...current]
    const [moved] = nextItems.splice(sourceIdx, 1)
    nextItems.splice(insertIdx, 0, moved)
    return buildCleanValueFrom(latest.value!, { checklistItems: nextItems })
  })
}

const canReorderSharedChecklist = computed(() => (task.value?.value?.checklistItems?.length ?? 0) > 1)
const sharedChecklistReorder = useChecklistReorder({
  getScopeKey: () => task.value?.id ?? '',
  getItemKeys: () => (task.value?.value?.checklistItems ?? []).map(item => item.id),
  getItemCount: () => task.value?.value?.checklistItems?.length ?? 0,
  dragMime: 'application/x-yunle-todo-shared-step',
  onReorder: handleReorderStep,
})

watch(
  () => task.value?.id,
  () => {
    sharedChecklistReorder.resetState()
  },
)

async function handleAddLink() {
  const rawUrl = newLinkUrl.value.trim()
  if (!rawUrl || !task.value?.value)
    return
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  }
  catch {
    return
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    return

  const linkId = crypto.randomUUID()
  const displayName = newLinkTitle.value.trim()
  const saved = await saveMutation((latest) => {
    const current = latest.value!.linkedResources ?? []
    const nextLinks: SharedTaskLinkedResource[] = [
      ...current,
      {
        id: linkId,
        webUrl: parsed.toString(),
        ...(displayName
          ? { displayName }
          : {}),
      },
    ]
    return buildCleanValueFrom(latest.value!, { linkedResources: nextLinks })
  })
  if (saved) {
    newLinkUrl.value = ''
    newLinkTitle.value = ''
  }
}

const suggestedTags = computed(() => {
  const existingKeys = new Set(tagsDraft.value.map(c => c.toLowerCase()))
  const merged: string[] = []
  const seen = new Set<string>()
  const pool = [
    ...sharedStore.currentListTags.map(c => c.label),
    ...PRESET_TAGS,
  ]
  for (const tag of pool) {
    const key = tag.toLowerCase()
    if (existingKeys.has(key) || seen.has(key))
      continue
    seen.add(key)
    merged.push(tag)
  }
  return merged.slice(0, 10)
})

async function commitSharedTags(nextTags: string[], baseVersion: number) {
  const saved = await saveMutation((latest) => {
    const base = {
      ...latest.value!,
      tags: nextTags,
    }
    delete (base as unknown as Record<string, unknown>).categories
    if (!base.body?.content?.trim())
      delete base.body
    if (!base.dueDateTime?.dateTime)
      delete base.dueDateTime
    if (!base.checklistItems?.length)
      delete base.checklistItems
    if (!base.linkedResources?.length)
      delete base.linkedResources
    if (!base.assigneeUid)
      delete base.assigneeUid
    return base
  }, baseVersion)
  if (saved?.value) {
    if (tagsEqual(tagsDraft.value, nextTags)) {
      tagsDirty.value = false
      tagsDraft.value = readTaskValueTags(saved.value as { tags?: unknown, categories?: unknown })
    }
    draftBaseVersion.value = saved.version
  }
}

async function handleAddTag(rawTag?: string) {
  if (!task.value?.value)
    return
  const rawCandidate = rawTag ?? newTagInput.value
  if (!rawCandidate.trim())
    return
  const merged = mergeNewTag(tagsDraft.value, rawCandidate)
  if (merged.error) {
    showToast({ message: merged.error, tone: 'warning' })
    return
  }
  if (rawTag === undefined)
    newTagInput.value = ''
  if (tagsEqual(merged.next, tagsDraft.value))
    return
  markFieldDirty('tags')
  const baseVersion = draftBaseVersion.value ?? task.value.version
  tagsDraft.value = merged.next
  await commitSharedTags(merged.next, baseVersion)
}

function handleTagEnter(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229)
    return
  event.preventDefault()
  void handleAddTag()
}

async function handleRemoveTag(tagToRemove: string) {
  if (!task.value?.value)
    return
  const key = tagToRemove.toLowerCase()
  const next = tagsDraft.value.filter(tag => tag.toLowerCase() !== key)
  markFieldDirty('tags')
  const baseVersion = draftBaseVersion.value ?? task.value.version
  tagsDraft.value = next
  await commitSharedTags(next, baseVersion)
}

async function handleRemoveLink(targetLink: SharedTaskLinkedResource) {
  if (!task.value?.value?.linkedResources)
    return
  await saveMutation((latest) => {
    const current = latest.value!.linkedResources ?? []
    let nextLinks: SharedTaskLinkedResource[]
    if (targetLink.id) {
      nextLinks = current.filter(item => item.id !== targetLink.id)
    }
    else {
      let removed = false
      nextLinks = current.filter((item) => {
        if (!removed && item.webUrl === targetLink.webUrl && (item.displayName ?? '') === (targetLink.displayName ?? '')) {
          removed = true
          return false
        }
        return true
      })
    }
    return buildCleanValueFrom(latest.value!, { linkedResources: nextLinks })
  })
}

async function handleDeleteTask() {
  if (!canDelete.value || !listId.value || !task.value || deleting.value)
    return
  deleting.value = true
  try {
    const deleted = await sharedStore.mutateTask(listId.value, {
      taskId: task.value.id,
      expectedVersion: task.value.version,
      value: null,
    })
    if (deleted)
      sharedStore.selectedTaskId = null
  }
  finally {
    deleting.value = false
  }
}

async function handleUseLatestFromConflict() {
  const c = activeConflict.value
  sharedStore.dismissConflict()
  titleDirty.value = false
  noteDirty.value = false
  dueDateDirty.value = false
  tagsDirty.value = false
  if (c?.serverTask?.value) {
    draftBaseVersion.value = c.serverTask.version
    titleDraft.value = c.serverTask.value.title
    noteDraft.value = c.serverTask.value.body?.content ?? ''
    dueDateDraft.value = extractDueDateInput(c.serverTask.value) ?? ''
    tagsDraft.value = readTaskValueTags(c.serverTask.value as { tags?: unknown, categories?: unknown })
  }
  checklistResetToken.value += 1
  if (listId.value)
    await sharedStore.refreshSnapshot(listId.value, { force: true }).catch(() => null)
}

async function handleOverwriteFromConflict() {
  const c = activeConflict.value
  if (!c || c.isDeletedOnServer || !c.serverTask)
    return
  const saved = await saveMutation(c.draftValue, c.serverTask.version, { resolvingConflict: true })
  if (saved?.value) {
    sharedStore.dismissConflict()
    titleDirty.value = false
    noteDirty.value = false
    dueDateDirty.value = false
    tagsDirty.value = false
    draftBaseVersion.value = saved.version
    titleDraft.value = saved.value.title
    noteDraft.value = saved.value.body?.content ?? ''
    dueDateDraft.value = extractDueDateInput(saved.value) ?? ''
    tagsDraft.value = readTaskValueTags(saved.value as { tags?: unknown, categories?: unknown })
  }
}
</script>

<template>
  <aside v-if="task?.value" class="border-l border-border bg-[var(--todo-inspector-bg)] flex flex-col h-full">
    <header class="px-4 py-3 border-b border-border/75 flex items-center justify-between">
      <span class="text-xs text-fg-muted font-medium">共享待办详情</span>
      <button
        type="button"
        aria-label="关闭详情"
        class="text-fg-muted rounded-ylf-2xs grid h-7 w-7 cursor-pointer transition place-items-center hover:text-fg hover:bg-fg/5"
        @click="handleClose"
      >
        <span class="i-lucide-x size-4" />
      </button>
    </header>

    <div class="p-4 flex-1 overflow-y-auto space-y-4">
      <div
        v-if="activeConflict"
        class="text-xs text-warning-text p-3 border border-warning/40 rounded-ylf-sm bg-warning-soft space-y-2"
      >
        <p class="font-medium">
          {{ activeConflict.isDeletedOnServer ? '该待办已被协作者删除，无法覆盖保存。' : '协作者刚刚修改了这条待办：' }}
        </p>
        <div class="flex flex-wrap gap-2">
          <button
            type="button"
            class="px-2.5 py-1 border border-border rounded-ylf-xs bg-surface cursor-pointer hover:bg-bg-soft"
            @click="handleUseLatestFromConflict"
          >
            采用最新版本
          </button>
          <button
            v-if="!activeConflict.isDeletedOnServer && activeConflict.serverTask"
            type="button"
            class="text-fg-onAccent px-2.5 py-1 rounded-ylf-xs bg-brand cursor-pointer hover:bg-brand-hover"
            @click="handleOverwriteFromConflict"
          >
            覆盖保存我的修改
          </button>
        </div>
      </div>

      <div class="space-y-1.5">
        <label class="text-[11px] text-fg-muted block">待办标题</label>
        <textarea
          v-model="titleDraft"
          rows="2"
          maxlength="512"
          class="text-sm text-fg p-2.5 outline-none border border-border rounded-ylf-sm bg-surface w-full resize-none focus:border-brand"
          @input="markFieldDirty('title')"
          @blur="handleSaveTitle"
          @keydown.enter.exact.prevent="handleSaveTitle"
        />
      </div>

      <div class="gap-2.5 grid grid-cols-2">
        <label class="space-y-1">
          <span class="text-[11px] text-fg-muted block">状态</span>
          <select
            :value="task.value.status"
            class="text-xs text-fg px-2.5 py-2 outline-none border border-border rounded-ylf-sm bg-surface w-full focus:border-brand"
            @change="handleStatusChange(($event.target as HTMLSelectElement).value as TodoStatus)"
          >
            <option v-for="st in TODO_STATUSES" :key="st" :value="st">
              {{ STATUS_LABELS[st] }}
            </option>
          </select>
        </label>

        <label class="space-y-1">
          <span class="text-[11px] text-fg-muted block">负责人</span>
          <select
            :value="task.value.assigneeUid ?? ''"
            class="text-xs text-fg px-2.5 py-2 outline-none border border-border rounded-ylf-sm bg-surface w-full focus:border-brand"
            @change="handleAssigneeChange(($event.target as HTMLSelectElement).value)"
          >
            <option value="">未指派</option>
            <option v-for="m in activeMembers" :key="m.uid" :value="m.uid">
              {{ m.displayName }}
            </option>
          </select>
        </label>
      </div>

      <div class="gap-2.5 grid grid-cols-2">
        <label class="space-y-1">
          <span class="text-[11px] text-fg-muted block">截止日期</span>
          <input
            :value="dueDateDraft"
            type="date"
            class="text-xs text-fg px-2.5 py-1.5 outline-none border border-border rounded-ylf-sm bg-surface w-full focus:border-brand"
            @change="handleDueDateChange(($event.target as HTMLInputElement).value)"
          >
        </label>

        <div class="space-y-1">
          <span class="text-[11px] text-fg-muted block">优先级</span>
          <button
            type="button"
            class="text-xs px-2.5 border border-border rounded-ylf-sm bg-surface flex gap-1.5 h-8 w-full cursor-pointer transition items-center hover:bg-bg-soft"
            :class="task.value.importance === 'high' ? 'text-accent-sun-text font-medium border-accent-sun/50' : 'text-fg-muted'"
            @click="handleToggleImportant"
          >
            <span class="i-lucide-star size-3.5" :class="task.value.importance === 'high' ? 'fill-current' : ''" />
            <span>{{ task.value.importance === 'high' ? '重要' : '普通' }}</span>
          </button>
        </div>
      </div>

      <section class="p-3 border border-border/75 rounded-ylf-sm bg-surface space-y-2.5">
        <div class="flex items-center justify-between">
          <span class="text-xs text-fg-muted font-medium">标签</span>
          <span class="text-[11px] text-fg-subtle tabular-nums">
            {{ tagsDraft.length }}/{{ MAX_TASK_TAGS }}
          </span>
        </div>

        <div v-if="tagsDraft.length" class="flex flex-wrap gap-1.5">
          <TagColorMenu
            v-for="tag in tagsDraft"
            :key="tag"
            :tag="tag"
            @remove="handleRemoveTag"
          />
        </div>

        <form class="flex gap-1.5" @submit.prevent="handleAddTag()">
          <input
            v-model="newTagInput"
            type="text"
            maxlength="64"
            :disabled="tagsDraft.length >= MAX_TASK_TAGS"
            :placeholder="tagsDraft.length >= MAX_TASK_TAGS ? `已达 ${MAX_TASK_TAGS} 个标签上限` : '添加标签（如 工作、红色类别）…'"
            class="text-xs text-fg px-2.5 py-1.5 outline-none border border-border rounded-ylf-xs bg-[var(--todo-well-bg)] flex-1 min-w-0 focus:border-brand focus:bg-surface disabled:opacity-55"
            @keydown.enter="handleTagEnter"
          >
          <button
            type="submit"
            :disabled="!newTagInput.trim() || tagsDraft.length >= MAX_TASK_TAGS"
            class="text-xs text-brand font-medium px-2.5 rounded-ylf-xs bg-brand-soft cursor-pointer disabled:opacity-45"
          >
            添加
          </button>
        </form>

        <div v-if="suggestedTags.length && tagsDraft.length < MAX_TASK_TAGS" class="pt-1 flex flex-wrap gap-1.5 items-center">
          <span class="text-[11px] text-fg-subtle">推荐：</span>
          <button
            v-for="tag in suggestedTags"
            :key="tag"
            type="button"
            class="text-[11px] px-2 py-0.5 border rounded-ylf-pill inline-flex gap-1 cursor-pointer transition items-center hover:opacity-85"
            :class="getTagColorStyle(tag).pill"
            @click="handleAddTag(tag)"
          >
            <span class="rounded-full shrink-0 h-1.5 w-1.5" :class="getTagColorStyle(tag).dot" aria-hidden="true" />
            <span>+ {{ tag }}</span>
          </button>
        </div>
      </section>

      <section class="p-3 border border-border/75 rounded-ylf-sm bg-surface space-y-2.5">
        <span class="text-xs text-fg-muted font-medium block">子步骤</span>
        <ul v-if="task.value.checklistItems?.length" class="space-y-1.5">
          <ChecklistStepRow
            v-for="(step, idx) in task.value.checklistItems"
            :key="`${listId ?? ''}::${task.id}::${step.id}`"
            :set-item-ref="(el) => sharedChecklistReorder.setItemRef(idx, el)"
            :display-name="step.displayName"
            :is-checked="step.isChecked"
            :can-reorder="canReorderSharedChecklist"
            :can-move-up="idx > 0"
            :can-move-down="idx < (task.value.checklistItems?.length ?? 0) - 1"
            :row-class="sharedChecklistReorder.rowIndicatorClass(idx)"
            :reset-token="checklistResetToken"
            :on-commit-rename="makeSharedStepRenameCommit(listId ?? '', task.id, step.id)"
            :on-start-edit="() => task?.version ?? null"
            variant="shared"
            item-test-id="shared-checklist-item"
            handle-test-id="shared-checklist-drag-handle"
            input-test-id="shared-checklist-step-input"
            @toggle="handleToggleStep(step.id)"
            @move-up="moveSharedStep(step.id, -1)"
            @move-down="moveSharedStep(step.id, 1)"
            @remove="handleRemoveStep(step.id)"
            @drag-start="(event) => sharedChecklistReorder.onDragStart(idx, event)"
            @drag-over="(event) => sharedChecklistReorder.onDragOver(idx, event)"
            @drop="(event) => sharedChecklistReorder.onDrop(idx, event)"
            @drag-end="sharedChecklistReorder.onDragEnd()"
            @row-pointer-down="(event) => sharedChecklistReorder.onRowPointerDown(idx, event)"
            @handle-pointer-down="(event) => sharedChecklistReorder.onHandlePointerDown(idx, event)"
            @handle-keydown="(event) => sharedChecklistReorder.onHandleKeydown(idx, event)"
          />
        </ul>
        <form class="flex gap-1.5" @submit.prevent="handleAddStep">
          <input
            v-model="newStepTitle"
            type="text"
            maxlength="512"
            placeholder="添加子步骤…"
            class="text-xs text-fg px-2.5 py-1.5 outline-none border border-border rounded-ylf-xs bg-[var(--todo-well-bg)] flex-1 focus:border-brand focus:bg-surface"
          >
          <button
            type="submit"
            :disabled="!newStepTitle.trim()"
            class="text-xs text-brand font-medium px-2.5 rounded-ylf-xs bg-brand-soft cursor-pointer disabled:opacity-45"
          >
            添加
          </button>
        </form>
      </section>

      <section class="space-y-1.5">
        <label class="text-[11px] text-fg-muted block">纯文本备注</label>
        <textarea
          v-model="noteDraft"
          rows="4"
          maxlength="20000"
          placeholder="记录背景信息、交付说明或验收要点…"
          class="text-xs text-fg p-2.5 outline-none border border-border rounded-ylf-sm bg-surface w-full resize-y focus:border-brand"
          @input="markFieldDirty('note')"
          @blur="handleSaveNote"
        />
      </section>

      <section class="p-3 border border-border/75 rounded-ylf-sm bg-surface space-y-2">
        <span class="text-xs text-fg-muted font-medium block">参考链接</span>
        <ul v-if="task.value.linkedResources?.length" class="space-y-1.5">
          <li
            v-for="(link, idx) in task.value.linkedResources"
            :key="link.id ?? `${link.webUrl}-${idx}`"
            class="text-xs flex gap-2 items-center"
          >
            <a
              :href="link.webUrl"
              target="_blank"
              rel="noopener noreferrer"
              class="text-brand flex-1 truncate hover:underline"
            >
              {{ link.displayName || link.webUrl }}
            </a>
            <button
              type="button"
              aria-label="移除链接"
              class="text-fg-subtle p-1 cursor-pointer hover:text-danger-text"
              @click="handleRemoveLink(link)"
            >
              <span class="i-lucide-x size-3" />
            </button>
          </li>
        </ul>
        <form class="space-y-1.5" @submit.prevent="handleAddLink">
          <input
            v-model="newLinkUrl"
            type="url"
            placeholder="https://..."
            class="text-xs text-fg px-2.5 py-1.5 outline-none border border-border rounded-ylf-xs bg-[var(--todo-well-bg)] w-full focus:border-brand focus:bg-surface"
          >
          <div class="flex gap-1.5">
            <input
              v-model="newLinkTitle"
              type="text"
              maxlength="256"
              placeholder="链接说明（可选）"
              class="text-xs text-fg px-2.5 py-1.5 outline-none border border-border rounded-ylf-xs bg-[var(--todo-well-bg)] flex-1 focus:border-brand focus:bg-surface"
            >
            <button
              type="submit"
              :disabled="!newLinkUrl.trim()"
              class="text-xs text-brand font-medium px-2.5 rounded-ylf-xs bg-brand-soft cursor-pointer disabled:opacity-45"
            >
              添加
            </button>
          </div>
        </form>
      </section>

      <div class="text-[11px] text-fg-muted p-3 border border-border/60 rounded-ylf-sm bg-surface/70 space-y-1.5">
        <div class="flex gap-2 items-center">
          <MemberAvatar :name="creatorName" :uid="task.createdByUid" :avatar-url="creatorAvatarUrl" size="xs" />
          <span>由 {{ creatorName }} 提出</span>
        </div>
        <div>最近由 {{ updaterName }} 更新</div>
        <div v-if="completerName">
          由 {{ completerName }} 完成
        </div>
      </div>
    </div>

    <footer class="px-4 py-3 border-t border-border/75 flex items-center justify-between">
      <button
        type="button"
        :disabled="!canDelete || deleting"
        :title="canDelete ? '删除此待办' : '仅清单主人、管理员或该待办的提出人可删除（拥有者可在共享设置中开启协作者删除）'"
        class="text-xs px-3 py-1.5 rounded-ylf-sm inline-flex gap-1.5 cursor-pointer transition items-center disabled:opacity-50 disabled:cursor-not-allowed"
        :class="canDelete ? 'text-danger-text bg-danger-soft hover:bg-danger/15' : 'text-fg-subtle bg-fg/5'"
        @click="handleDeleteTask"
      >
        <span class="i-lucide-trash-2 size-3.5" />
        <span>{{ canDelete ? (deleting ? '删除中…' : '删除待办') : '暂无删除权限' }}</span>
      </button>
      <span class="text-[11px] text-fg-subtle">v{{ task.version }}</span>
    </footer>
  </aside>
</template>
