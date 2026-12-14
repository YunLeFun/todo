<script setup lang="ts">
import type { SharedTaskChecklistItem, SharedTaskLinkedResource, SharedTaskRecord, SharedTaskValue } from './types'
import type { TodoStatus } from '@/features/sync'
import { computed, shallowRef, watch } from 'vue'
import { useAuth } from '@/features/auth'
import { extractDueDateInput, TODO_STATUSES } from '@/features/sync'
import { STATUS_LABELS } from '@/features/todos/store'
import MemberAvatar from './MemberAvatar.vue'
import { useSharedListsStore } from './store'

const sharedStore = useSharedListsStore()
const { uid } = useAuth()

const task = computed(() => sharedStore.selectedTask)
const listId = computed(() => sharedStore.activeSharedListId)
const listRole = computed(() => sharedStore.activeSnapshot?.list.role ?? sharedStore.activeListSummary?.role ?? 'editor')
const activeMembers = computed(() => (sharedStore.activeSnapshot?.members ?? []).filter(m => m.active))

const titleDraft = shallowRef('')
const noteDraft = shallowRef('')
const dueDateDraft = shallowRef('')
const editingTaskId = shallowRef<string | null>(null)
const draftBaseVersion = shallowRef<number | null>(null)
const titleDirty = shallowRef(false)
const noteDirty = shallowRef(false)
const dueDateDirty = shallowRef(false)
const newStepTitle = shallowRef('')
const newLinkUrl = shallowRef('')
const newLinkTitle = shallowRef('')
const saving = shallowRef(false)
const deleting = shallowRef(false)

watch(
  task,
  (next) => {
    if (!next?.value) {
      editingTaskId.value = null
      draftBaseVersion.value = null
      titleDirty.value = false
      noteDirty.value = false
      dueDateDirty.value = false
      return
    }
    if (next.id !== editingTaskId.value) {
      editingTaskId.value = next.id
      draftBaseVersion.value = next.version
      titleDirty.value = false
      noteDirty.value = false
      dueDateDirty.value = false
      titleDraft.value = next.value.title
      noteDraft.value = next.value.body?.content ?? ''
      dueDateDraft.value = extractDueDateInput(next.value) ?? ''
      return
    }
    if (!titleDirty.value)
      titleDraft.value = next.value.title
    if (!noteDirty.value)
      noteDraft.value = next.value.body?.content ?? ''
    if (!dueDateDirty.value)
      dueDateDraft.value = extractDueDateInput(next.value) ?? ''
    if (!titleDirty.value && !noteDirty.value && !dueDateDirty.value)
      draftBaseVersion.value = next.version
  },
  { immediate: true },
)

function markFieldDirty(field: 'title' | 'note' | 'dueDate') {
  if (!titleDirty.value && !noteDirty.value && !dueDateDirty.value && task.value)
    draftBaseVersion.value = task.value.version
  if (field === 'title')
    titleDirty.value = true
  else if (field === 'note')
    noteDirty.value = true
  else
    dueDateDirty.value = true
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

function buildCleanValue(overrides: Partial<SharedTaskValue> = {}): SharedTaskValue | null {
  if (!task.value?.value)
    return null
  const merged: SharedTaskValue = {
    ...task.value.value,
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
  return merged
}

async function saveMutation(value: SharedTaskValue | null, versionOverride?: number): Promise<SharedTaskRecord | null> {
  if (!listId.value || !task.value || saving.value)
    return null
  saving.value = true
  try {
    return await sharedStore.mutateTask(listId.value, {
      taskId: task.value.id,
      expectedVersion: versionOverride ?? task.value.version,
      value,
    })
  }
  finally {
    saving.value = false
  }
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
  const next = buildCleanValue({ title: trimmed })
  if (next) {
    const saved = await saveMutation(next, draftBaseVersion.value ?? task.value.version)
    if (saved?.value) {
      if (titleDraft.value === submittedRawTitle) {
        titleDirty.value = false
        titleDraft.value = saved.value.title
      }
      draftBaseVersion.value = saved.version
    }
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
  const next = buildCleanValue({
    body: submittedNote.trim()
      ? { content: submittedNote, contentType: 'text' }
      : undefined,
  })
  if (next) {
    const saved = await saveMutation(next, draftBaseVersion.value ?? task.value.version)
    if (saved?.value) {
      if (noteDraft.value === submittedNote) {
        noteDirty.value = false
        noteDraft.value = saved.value.body?.content ?? ''
      }
      draftBaseVersion.value = saved.version
    }
  }
}

async function handleStatusChange(nextStatus: TodoStatus) {
  if (!task.value?.value || task.value.value.status === nextStatus)
    return
  const next = buildCleanValue({ status: nextStatus })
  if (next)
    await saveMutation(next)
}

async function handleAssigneeChange(nextUid: string) {
  const normalized = nextUid || null
  if (!task.value?.value || (task.value.value.assigneeUid ?? null) === normalized)
    return
  const next = buildCleanValue({ assigneeUid: normalized })
  if (next)
    await saveMutation(next)
}

async function handleToggleImportant() {
  if (!task.value?.value)
    return
  const next = buildCleanValue({
    importance: task.value.value.importance === 'high'
      ? 'normal'
      : 'high',
  })
  if (next)
    await saveMutation(next)
}

async function handleDueDateChange(rawDate: string) {
  markFieldDirty('dueDate')
  dueDateDraft.value = rawDate
  if (!task.value?.value)
    return
  const next = buildCleanValue({
    dueDateTime: rawDate
      ? { dateTime: `${rawDate}T00:00:00.000Z` }
      : undefined,
  })
  if (next) {
    const saved = await saveMutation(next, draftBaseVersion.value ?? task.value.version)
    if (saved?.value) {
      if (dueDateDraft.value === rawDate) {
        dueDateDirty.value = false
        dueDateDraft.value = extractDueDateInput(saved.value) ?? ''
      }
      draftBaseVersion.value = saved.version
    }
  }
}

async function handleAddStep() {
  const displayName = newStepTitle.value.trim()
  if (!displayName || !task.value?.value)
    return
  const current = task.value.value.checklistItems ?? []
  const nextItems: SharedTaskChecklistItem[] = [
    ...current,
    {
      id: crypto.randomUUID(),
      displayName,
      isChecked: false,
    },
  ]
  const next = buildCleanValue({ checklistItems: nextItems })
  if (next) {
    const saved = await saveMutation(next)
    if (saved)
      newStepTitle.value = ''
  }
}

async function handleToggleStep(stepId: string) {
  if (!task.value?.value?.checklistItems)
    return
  const nextItems = task.value.value.checklistItems.map(item => (
    item.id === stepId
      ? { ...item, isChecked: !item.isChecked }
      : item
  ))
  const next = buildCleanValue({ checklistItems: nextItems })
  if (next)
    await saveMutation(next)
}

async function handleRemoveStep(stepId: string) {
  if (!task.value?.value?.checklistItems)
    return
  const nextItems = task.value.value.checklistItems.filter(item => item.id !== stepId)
  const next = buildCleanValue({ checklistItems: nextItems })
  if (next)
    await saveMutation(next)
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

  const current = task.value.value.linkedResources ?? []
  const nextLinks: SharedTaskLinkedResource[] = [
    ...current,
    {
      id: crypto.randomUUID(),
      webUrl: parsed.toString(),
      ...(newLinkTitle.value.trim()
        ? {
            displayName: newLinkTitle.value.trim(),
          }
        : {}),
    },
  ]
  const next = buildCleanValue({ linkedResources: nextLinks })
  if (next) {
    const saved = await saveMutation(next)
    if (saved) {
      newLinkUrl.value = ''
      newLinkTitle.value = ''
    }
  }
}

async function handleRemoveLink(idx: number) {
  if (!task.value?.value?.linkedResources)
    return
  const nextLinks = task.value.value.linkedResources.filter((_, i) => i !== idx)
  const next = buildCleanValue({ linkedResources: nextLinks })
  if (next)
    await saveMutation(next)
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
  if (c?.serverTask?.value) {
    draftBaseVersion.value = c.serverTask.version
    titleDraft.value = c.serverTask.value.title
    noteDraft.value = c.serverTask.value.body?.content ?? ''
    dueDateDraft.value = extractDueDateInput(c.serverTask.value) ?? ''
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
    draftBaseVersion.value = saved.version
    titleDraft.value = saved.value.title
    noteDraft.value = saved.value.body?.content ?? ''
    dueDateDraft.value = extractDueDateInput(saved.value) ?? ''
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
              @click="handleRemoveLink(idx)"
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
