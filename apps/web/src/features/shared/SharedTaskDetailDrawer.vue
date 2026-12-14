<script setup lang="ts">
import type { SharedTaskChecklistItem, SharedTaskLinkedResource, SharedTaskRecord, SharedTaskValue } from './types'
import type { TodoStatus } from '@/features/sync'
import { computed, shallowRef, watch } from 'vue'
import { useAuth } from '@/features/auth'
import {
  categoriesEqual,
  extractDueDateInput,
  getCategoryColorStyle,
  MAX_TASK_CATEGORIES,
  mergeNewCategory,
  PRESET_CATEGORIES,
  readTaskCategories,
  TODO_STATUSES,
} from '@/features/sync'
import { STATUS_LABELS } from '@/features/todos/store'
import { useToast } from '@/features/todos/use-toast'
import MemberAvatar from './MemberAvatar.vue'
import { useSharedListsStore } from './store'

const sharedStore = useSharedListsStore()
const { uid } = useAuth()
const { showToast } = useToast()

const task = computed(() => sharedStore.selectedTask)
const listId = computed(() => sharedStore.activeSharedListId)
const listRole = computed(() => sharedStore.activeSnapshot?.list.role ?? sharedStore.activeListSummary?.role ?? 'editor')
const activeMembers = computed(() => (sharedStore.activeSnapshot?.members ?? []).filter(m => m.active))

const titleDraft = shallowRef('')
const noteDraft = shallowRef('')
const dueDateDraft = shallowRef('')
const categoriesDraft = shallowRef<string[]>([])
const editingTaskId = shallowRef<string | null>(null)
const draftBaseVersion = shallowRef<number | null>(null)
const titleDirty = shallowRef(false)
const noteDirty = shallowRef(false)
const dueDateDirty = shallowRef(false)
const categoriesDirty = shallowRef(false)
const newStepTitle = shallowRef('')
const newCategoryInput = shallowRef('')
const newLinkUrl = shallowRef('')
const newLinkTitle = shallowRef('')
const saving = shallowRef(false)
const deleting = shallowRef(false)
let saveQueue: Promise<unknown> = Promise.resolve()
let inFlightSaves = 0

watch(
  task,
  (next) => {
    if (!next?.value) {
      editingTaskId.value = null
      draftBaseVersion.value = null
      titleDirty.value = false
      noteDirty.value = false
      dueDateDirty.value = false
      categoriesDirty.value = false
      categoriesDraft.value = []
      newCategoryInput.value = ''
      return
    }
    if (next.id !== editingTaskId.value) {
      editingTaskId.value = next.id
      draftBaseVersion.value = next.version
      titleDirty.value = false
      noteDirty.value = false
      dueDateDirty.value = false
      categoriesDirty.value = false
      titleDraft.value = next.value.title
      noteDraft.value = next.value.body?.content ?? ''
      dueDateDraft.value = extractDueDateInput(next.value) ?? ''
      categoriesDraft.value = readTaskCategories(next.value.categories)
      newCategoryInput.value = ''
      return
    }
    if (!titleDirty.value)
      titleDraft.value = next.value.title
    if (!noteDirty.value)
      noteDraft.value = next.value.body?.content ?? ''
    if (!dueDateDirty.value)
      dueDateDraft.value = extractDueDateInput(next.value) ?? ''
    if (!categoriesDirty.value)
      categoriesDraft.value = readTaskCategories(next.value.categories)
    if (!titleDirty.value && !noteDirty.value && !dueDateDirty.value && !categoriesDirty.value)
      draftBaseVersion.value = next.version
  },
  { immediate: true },
)

function markFieldDirty(field: 'title' | 'note' | 'dueDate' | 'categories') {
  if (!titleDirty.value && !noteDirty.value && !dueDateDirty.value && !categoriesDirty.value && task.value)
    draftBaseVersion.value = task.value.version
  if (field === 'title')
    titleDirty.value = true
  else if (field === 'note')
    noteDirty.value = true
  else if (field === 'dueDate')
    dueDateDirty.value = true
  else
    categoriesDirty.value = true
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
  if (!task.value)
    return false
  if (listRole.value === 'owner')
    return true
  return task.value.createdByUid === uid.value
})

const creatorName = computed(() => (
  task.value
    ? (sharedStore.activeMembersMap.get(task.value.createdByUid)?.displayName ?? '协作者')
    : ''
))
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

  const hasExplicitCategoriesOverride = Object.hasOwn(overrides, 'categories')
  if (hasExplicitCategoriesOverride) {
    if (overrides.categories === undefined)
      delete merged.categories
    else
      merged.categories = readTaskCategories(overrides.categories)
  }
  else if (categoriesDirty.value) {
    merged.categories = readTaskCategories(categoriesDraft.value)
  }
  else if (merged.categories?.length) {
    merged.categories = readTaskCategories(merged.categories)
  }
  else {
    delete merged.categories
  }
  return merged
}

async function saveMutation(
  buildOrValue: SharedTaskValue | null | ((latest: SharedTaskRecord) => SharedTaskValue | null),
  versionOverride?: number,
): Promise<SharedTaskRecord | null> {
  const targetListId = listId.value
  const targetTaskId = task.value?.id
  if (!targetListId || !targetTaskId)
    return null
  const run = async (): Promise<SharedTaskRecord | null> => {
    const latest = sharedStore.activeSnapshot?.tasks.find(t => t.id === targetTaskId && !t.deletedAt)
    if (!latest?.value)
      return null
    const value = typeof buildOrValue === 'function'
      ? buildOrValue(latest)
      : buildOrValue
    if (!value)
      return null
    const expectedVersion = versionOverride ?? latest.version
    inFlightSaves += 1
    saving.value = true
    try {
      return await sharedStore.mutateTask(targetListId, {
        taskId: targetTaskId,
        expectedVersion,
        value,
      })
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

async function handleRemoveStep(stepId: string) {
  if (!task.value?.value?.checklistItems)
    return
  await saveMutation((latest) => {
    const nextItems = (latest.value!.checklistItems ?? []).filter(item => item.id !== stepId)
    return buildCleanValueFrom(latest.value!, { checklistItems: nextItems })
  })
}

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

const suggestedCategories = computed(() => {
  const existingKeys = new Set(categoriesDraft.value.map(c => c.toLowerCase()))
  const merged: string[] = []
  const seen = new Set<string>()
  const pool = [
    ...sharedStore.currentListCategories.map(c => c.label),
    ...PRESET_CATEGORIES,
  ]
  for (const cat of pool) {
    const key = cat.toLowerCase()
    if (existingKeys.has(key) || seen.has(key))
      continue
    seen.add(key)
    merged.push(cat)
  }
  return merged.slice(0, 10)
})

async function commitSharedCategories(nextCategories: string[], baseVersion: number) {
  const saved = await saveMutation((latest) => {
    const base = {
      ...latest.value!,
      categories: nextCategories,
    }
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
    if (categoriesEqual(categoriesDraft.value, nextCategories)) {
      categoriesDirty.value = false
      categoriesDraft.value = readTaskCategories(saved.value.categories)
    }
    draftBaseVersion.value = saved.version
  }
}

async function handleAddCategory(rawTag?: string) {
  if (!task.value?.value)
    return
  const rawCandidate = rawTag ?? newCategoryInput.value
  if (!rawCandidate.trim())
    return
  const merged = mergeNewCategory(categoriesDraft.value, rawCandidate)
  if (merged.error) {
    showToast({ message: merged.error, tone: 'warning' })
    return
  }
  if (rawTag === undefined)
    newCategoryInput.value = ''
  if (categoriesEqual(merged.next, categoriesDraft.value))
    return
  markFieldDirty('categories')
  const baseVersion = draftBaseVersion.value ?? task.value.version
  categoriesDraft.value = merged.next
  await commitSharedCategories(merged.next, baseVersion)
}

function handleCategoryEnter(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229)
    return
  event.preventDefault()
  void handleAddCategory()
}

async function handleRemoveCategory(tagToRemove: string) {
  if (!task.value?.value)
    return
  const key = tagToRemove.toLowerCase()
  const next = categoriesDraft.value.filter(tag => tag.toLowerCase() !== key)
  markFieldDirty('categories')
  const baseVersion = draftBaseVersion.value ?? task.value.version
  categoriesDraft.value = next
  await commitSharedCategories(next, baseVersion)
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
  categoriesDirty.value = false
  if (c?.serverTask?.value) {
    draftBaseVersion.value = c.serverTask.version
    titleDraft.value = c.serverTask.value.title
    noteDraft.value = c.serverTask.value.body?.content ?? ''
    dueDateDraft.value = extractDueDateInput(c.serverTask.value) ?? ''
    categoriesDraft.value = readTaskCategories(c.serverTask.value.categories)
  }
  if (listId.value)
    await sharedStore.refreshSnapshot(listId.value, { force: true }).catch(() => null)
}

async function handleOverwriteFromConflict() {
  const c = activeConflict.value
  if (!c || c.isDeletedOnServer || !c.serverTask)
    return
  const saved = await saveMutation(c.draftValue, c.serverTask.version)
  if (saved?.value) {
    sharedStore.dismissConflict()
    titleDirty.value = false
    noteDirty.value = false
    dueDateDirty.value = false
    categoriesDirty.value = false
    draftBaseVersion.value = saved.version
    titleDraft.value = saved.value.title
    noteDraft.value = saved.value.body?.content ?? ''
    dueDateDraft.value = extractDueDateInput(saved.value) ?? ''
    categoriesDraft.value = readTaskCategories(saved.value.categories)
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
        @click="sharedStore.selectedTaskId = null"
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
            {{ categoriesDraft.length }}/{{ MAX_TASK_CATEGORIES }}
          </span>
        </div>

        <div v-if="categoriesDraft.length" class="flex flex-wrap gap-1.5">
          <span
            v-for="tag in categoriesDraft"
            :key="tag"
            class="text-xs px-2 py-0.5 border rounded-ylf-pill inline-flex gap-1.5 max-w-full items-center"
            :class="getCategoryColorStyle(tag).pill"
          >
            <span class="rounded-full shrink-0 h-1.5 w-1.5" :class="getCategoryColorStyle(tag).dot" aria-hidden="true" />
            <span class="truncate">{{ tag }}</span>
            <button
              type="button"
              :aria-label="`移除标签 ${tag}`"
              class="rounded-ylf-pill opacity-75 shrink-0 grid h-4 w-4 cursor-pointer transition place-items-center hover:text-danger-text hover:bg-danger-soft/80 hover:opacity-100"
              @click="handleRemoveCategory(tag)"
            >
              <span class="i-lucide-x size-3" />
            </button>
          </span>
        </div>

        <form class="flex gap-1.5" @submit.prevent="handleAddCategory()">
          <input
            v-model="newCategoryInput"
            type="text"
            maxlength="64"
            :disabled="categoriesDraft.length >= MAX_TASK_CATEGORIES"
            :placeholder="categoriesDraft.length >= MAX_TASK_CATEGORIES ? `已达 ${MAX_TASK_CATEGORIES} 个标签上限` : '添加标签（如 工作、红色类别）…'"
            class="text-xs text-fg px-2.5 py-1.5 outline-none border border-border rounded-ylf-xs bg-[var(--todo-well-bg)] flex-1 min-w-0 focus:border-brand focus:bg-surface disabled:opacity-55"
            @keydown.enter="handleCategoryEnter"
          >
          <button
            type="submit"
            :disabled="!newCategoryInput.trim() || categoriesDraft.length >= MAX_TASK_CATEGORIES"
            class="text-xs text-brand font-medium px-2.5 rounded-ylf-xs bg-brand-soft cursor-pointer disabled:opacity-45"
          >
            添加
          </button>
        </form>

        <div v-if="suggestedCategories.length && categoriesDraft.length < MAX_TASK_CATEGORIES" class="pt-1 flex flex-wrap gap-1.5 items-center">
          <span class="text-[11px] text-fg-subtle">推荐：</span>
          <button
            v-for="tag in suggestedCategories"
            :key="tag"
            type="button"
            class="text-[11px] px-2 py-0.5 border rounded-ylf-pill inline-flex gap-1 cursor-pointer transition items-center hover:opacity-85"
            :class="getCategoryColorStyle(tag).pill"
            @click="handleAddCategory(tag)"
          >
            <span class="rounded-full shrink-0 h-1.5 w-1.5" :class="getCategoryColorStyle(tag).dot" aria-hidden="true" />
            <span>+ {{ tag }}</span>
          </button>
        </div>
      </section>

      <section class="p-3 border border-border/75 rounded-ylf-sm bg-surface space-y-2.5">
        <span class="text-xs text-fg-muted font-medium block">子步骤</span>
        <ul v-if="task.value.checklistItems?.length" class="space-y-1.5">
          <li
            v-for="step in task.value.checklistItems"
            :key="step.id"
            class="text-xs flex gap-2 items-center"
          >
            <input
              type="checkbox"
              :checked="step.isChecked"
              class="accent-brand cursor-pointer"
              @change="handleToggleStep(step.id)"
            >
            <span class="flex-1 break-words" :class="step.isChecked ? 'line-through text-fg-muted' : 'text-fg'">
              {{ step.displayName }}
            </span>
            <button
              type="button"
              aria-label="删除子步骤"
              class="text-fg-subtle p-1 cursor-pointer hover:text-danger-text"
              @click="handleRemoveStep(step.id)"
            >
              <span class="i-lucide-x size-3" />
            </button>
          </li>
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
          <MemberAvatar :name="creatorName" :uid="task.createdByUid" size="xs" />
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
        :title="canDelete ? '删除此待办' : '仅清单主人或该待办的提出人可删除'"
        class="text-xs px-3 py-1.5 rounded-ylf-sm inline-flex gap-1.5 cursor-pointer transition items-center disabled:opacity-50 disabled:cursor-not-allowed"
        :class="canDelete ? 'text-danger-text bg-danger-soft hover:bg-danger/15' : 'text-fg-subtle bg-fg/5'"
        @click="handleDeleteTask"
      >
        <span class="i-lucide-trash-2 size-3.5" />
        <span>{{ canDelete ? (deleting ? '删除中…' : '删除待办') : '仅主人/提出人可删' }}</span>
      </button>
      <span class="text-[11px] text-fg-subtle">v{{ task.version }}</span>
    </footer>
  </aside>
</template>
