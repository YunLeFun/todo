<script setup lang="ts">
import type { TodoStatus } from '@/features/sync'
import {
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogOverlay,
  AlertDialogPortal,
  AlertDialogRoot,
  AlertDialogTitle,
  AlertDialogTrigger,
  CheckboxIndicator,
  CheckboxRoot,
  SelectContent,
  SelectItem,
  SelectItemIndicator,
  SelectItemText,
  SelectPortal,
  SelectRoot,
  SelectTrigger,
  SelectValue,
  SelectViewport,
} from 'reka-ui'
import { computed, ref, watch } from 'vue'
import { extractDueDateInput, extractPlainTextNote, TODO_STATUSES } from '@/features/sync'
import { STATUS_LABELS, useTodoStore } from './store'

const INBOX_SENTINEL = '__inbox__'

const store = useTodoStore()
const task = computed(() => store.selectedTask)

const titleDraft = ref('')
const noteDraft = ref('')
const titleDirty = ref(false)
const noteDirty = ref(false)
const newStepTitle = ref('')
const dueDateDraft = ref('')

watch(
  () => [task.value?.id, task.value?.version, task.value?.updatedAt] as const,
  ([nextId], prev) => {
    const prevId = prev?.[0]
    const current = task.value
    if (!current)
      return
    if (nextId !== prevId) {
      titleDirty.value = false
      noteDirty.value = false
    }
    if (!titleDirty.value)
      titleDraft.value = current.value.title
    if (!noteDirty.value)
      noteDraft.value = extractPlainTextNote(current.value.body)
    dueDateDraft.value = extractDueDateInput(current.value)
  },
  { immediate: true },
)

const selectedListValue = computed(() => task.value?.value.listId || INBOX_SENTINEL)
const isCompleted = computed(() => task.value?.value.status === 'completed')
const isImportant = computed(() => task.value?.value.importance === 'high')

const safeLinkedResources = computed(() => {
  const resources = task.value?.value.linkedResources
  if (!Array.isArray(resources))
    return []
  return resources.flatMap((item, index) => {
    if (!item?.webUrl)
      return []
    try {
      const parsed = new URL(item.webUrl)
      if (parsed.protocol !== 'https:')
        return []
      return [
        {
          key: item.id || String(index),
          href: parsed.href,
          label: item.displayName || item.applicationName || parsed.hostname,
        },
      ]
    }
    catch {
      return []
    }
  })
})

async function commitTitle() {
  if (!task.value || !titleDirty.value)
    return
  titleDirty.value = false
  const trimmed = titleDraft.value.trim()
  if (!trimmed) {
    titleDraft.value = task.value.value.title
    return
  }
  if (trimmed !== task.value.value.title)
    await store.updateTask(task.value.id, { title: trimmed })
}

async function commitNote() {
  if (!task.value || !noteDirty.value)
    return
  noteDirty.value = false
  const original = extractPlainTextNote(task.value.value.body)
  if (noteDraft.value !== original)
    await store.updateTask(task.value.id, { noteText: noteDraft.value })
}

async function commitDueDate(value: string) {
  if (!task.value)
    return
  dueDateDraft.value = value
  await store.updateTask(task.value.id, { dueDate: value || null })
}

async function commitStatus(next: string) {
  if (!task.value)
    return
  await store.updateTask(task.value.id, { status: next as TodoStatus })
}

async function commitList(next: string) {
  if (!task.value)
    return
  await store.updateTask(task.value.id, {
    listId: next === INBOX_SENTINEL
      ? null
      : next,
  })
}

async function handleAddStep() {
  if (!task.value || !newStepTitle.value.trim())
    return
  await store.addChecklistItem(task.value.id, newStepTitle.value)
  newStepTitle.value = ''
}
</script>

<template>
  <aside
    v-if="task"
    aria-label="待办详情"
    class="border-l border-border bg-surface flex flex-col h-full w-full lg:w-360px"
  >
    <div class="px-4 py-3 border-b border-border flex items-center justify-between">
      <div class="flex gap-2 items-center">
        <button
          type="button"
          class="rounded-ylf-xs text-xs text-fg-muted font-medium px-2 py-1 inline-flex gap-1 cursor-pointer items-center hover:text-fg hover:bg-bg-soft lg:hidden"
          @click="store.selectedTaskId = null"
        >
          <span class="i-lucide-arrow-left text-sm" />
          返回列表
        </button>
        <span class="text-xs text-fg-muted font-medium hidden lg:inline">任务详情 · v{{ task.version }}</span>
      </div>

      <div class="flex gap-2 items-center">
        <span class="rounded-ylf-2xs text-[10px] text-fg-subtle px-1.5 py-0.5 bg-bg-soft hidden lg:inline">Esc</span>
        <button
          type="button"
          aria-label="关闭详情面板"
          class="rounded-ylf-xs text-fg-muted h-7 w-7 hidden cursor-pointer transition place-items-center hover:text-fg hover:bg-bg-soft lg:grid"
          @click="store.selectedTaskId = null"
        >
          <span class="i-lucide-x text-base" />
        </button>
      </div>
    </div>

    <div class="p-4 flex-1 overflow-y-auto space-y-5">
      <div class="space-y-2.5">
        <input
          v-model="titleDraft"
          type="text"
          maxlength="512"
          aria-label="待办标题"
          class="rounded-ylf-sm text-base text-fg font-semibold px-1 py-1 outline-none bg-transparent w-full transition focus:bg-bg-soft focus:ring-2 focus:ring-brand/20"
          @input="titleDirty = true"
          @blur="commitTitle"
          @keydown.enter="($event.target as HTMLInputElement).blur()"
        >

        <div class="flex flex-wrap gap-2">
          <button
            type="button"
            class="rounded-ylf-sm text-xs font-medium px-2.5 py-1.5 border inline-flex gap-1.5 cursor-pointer transition items-center"
            :class="isCompleted
              ? 'border-brand/30 bg-brand-soft text-brand'
              : 'border-border bg-surface text-fg-muted hover:bg-bg-soft hover:text-fg'"
            @click="store.toggleTaskComplete(task.id)"
          >
            <span class="i-lucide-check-circle-2 text-sm" />
            {{ isCompleted ? '已完成' : '标记完成' }}
          </button>

          <button
            type="button"
            class="rounded-ylf-sm text-xs font-medium px-2.5 py-1.5 border inline-flex gap-1.5 cursor-pointer transition items-center"
            :class="isImportant
              ? 'border-warning/35 bg-warning-soft text-warning-text'
              : 'border-border bg-surface text-fg-muted hover:bg-bg-soft hover:text-fg'"
            @click="store.toggleTaskImportant(task.id)"
          >
            <span class="i-lucide-star text-sm" />
            {{ isImportant ? '已标为重要' : '标为重要' }}
          </button>
        </div>
      </div>

      <div class="pt-4 border-t border-border gap-3 grid">
        <label class="gap-1 grid">
          <span class="text-xs text-fg-muted">状态</span>
          <SelectRoot :model-value="task.value.status" @update:model-value="commitStatus">
            <SelectTrigger class="rounded-ylf-sm text-sm text-fg px-3 py-2 outline-none border border-border bg-bg flex w-full cursor-pointer items-center justify-between focus:border-brand">
              <SelectValue />
              <span class="i-lucide-chevron-down text-sm text-fg-subtle" />
            </SelectTrigger>
            <SelectPortal>
              <SelectContent class="rounded-ylf p-1 border border-border bg-surface shadow-panel z-ylf-popover">
                <SelectViewport>
                  <SelectItem
                    v-for="status in TODO_STATUSES"
                    :key="status"
                    :value="status"
                    class="rounded-ylf-xs text-sm text-fg px-2.5 py-1.5 outline-none flex cursor-pointer items-center justify-between data-[highlighted]:text-brand data-[highlighted]:bg-brand-soft"
                  >
                    <SelectItemText>{{ STATUS_LABELS[status] }}</SelectItemText>
                    <SelectItemIndicator>
                      <span class="i-lucide-check text-xs" />
                    </SelectItemIndicator>
                  </SelectItem>
                </SelectViewport>
              </SelectContent>
            </SelectPortal>
          </SelectRoot>
        </label>

        <label class="gap-1 grid">
          <span class="text-xs text-fg-muted">所属清单</span>
          <SelectRoot :model-value="selectedListValue" @update:model-value="commitList">
            <SelectTrigger class="rounded-ylf-sm text-sm text-fg px-3 py-2 outline-none border border-border bg-bg flex w-full cursor-pointer items-center justify-between focus:border-brand">
              <SelectValue />
              <span class="i-lucide-chevron-down text-sm text-fg-subtle" />
            </SelectTrigger>
            <SelectPortal>
              <SelectContent class="rounded-ylf p-1 border border-border bg-surface shadow-panel z-ylf-popover">
                <SelectViewport>
                  <SelectItem
                    :value="INBOX_SENTINEL"
                    class="rounded-ylf-xs text-sm text-fg px-2.5 py-1.5 outline-none flex cursor-pointer items-center justify-between data-[highlighted]:text-brand data-[highlighted]:bg-brand-soft"
                  >
                    <SelectItemText>收件箱</SelectItemText>
                    <SelectItemIndicator>
                      <span class="i-lucide-check text-xs" />
                    </SelectItemIndicator>
                  </SelectItem>
                  <SelectItem
                    v-for="list in store.lists"
                    :key="list.id"
                    :value="list.id"
                    class="rounded-ylf-xs text-sm text-fg px-2.5 py-1.5 outline-none flex cursor-pointer items-center justify-between data-[highlighted]:text-brand data-[highlighted]:bg-brand-soft"
                  >
                    <SelectItemText>{{ list.title }}</SelectItemText>
                    <SelectItemIndicator>
                      <span class="i-lucide-check text-xs" />
                    </SelectItemIndicator>
                  </SelectItem>
                </SelectViewport>
              </SelectContent>
            </SelectPortal>
          </SelectRoot>
        </label>

        <label class="gap-1 grid">
          <span class="text-xs text-fg-muted">截止日期</span>
          <div class="flex gap-2 items-center">
            <input
              :value="dueDateDraft"
              type="date"
              class="rounded-ylf-sm text-sm text-fg px-3 py-1.5 outline-none border border-border bg-bg flex-1 focus:border-brand"
              @change="commitDueDate(($event.target as HTMLInputElement).value)"
            >
            <button
              v-if="dueDateDraft"
              type="button"
              class="rounded-ylf-sm text-xs text-fg-muted px-2.5 py-1.5 border border-border cursor-pointer hover:bg-bg-soft"
              @click="commitDueDate('')"
            >
              清除
            </button>
          </div>
        </label>
      </div>

      <div class="pt-4 border-t border-border">
        <span class="text-xs text-fg-muted mb-2 block">子步骤</span>
        <ul v-if="task.value.checklistItems?.length" class="mb-2.5 space-y-1.5">
          <li
            v-for="(item, index) in task.value.checklistItems"
            :key="item.id ?? index"
            class="group rounded-ylf-xs px-1.5 py-1 flex gap-2 items-center hover:bg-bg-soft"
          >
            <CheckboxRoot
              :model-value="item.isChecked"
              class="rounded-ylf-2xs border shrink-0 grid h-4.5 w-4.5 cursor-pointer transition place-items-center"
              :class="item.isChecked ? 'border-brand bg-brand text-fg-onAccent' : 'border-border-strong bg-surface'"
              @update:model-value="store.toggleChecklistItem(task.id, index)"
            >
              <CheckboxIndicator class="grid place-items-center">
                <span class="i-lucide-check text-[10px]" />
              </CheckboxIndicator>
            </CheckboxRoot>
            <span
              class="text-sm flex-1"
              :class="item.isChecked ? 'text-fg-subtle line-through' : 'text-fg'"
            >
              {{ item.displayName }}
            </span>
            <button
              type="button"
              aria-label="删除子步骤"
              class="touch-visible rounded-ylf-2xs text-fg-subtle opacity-0 grid h-6 w-6 cursor-pointer place-items-center hover:text-danger-text hover:bg-danger-soft group-hover:opacity-100"
              @click="store.removeChecklistItem(task.id, index)"
            >
              <span class="i-lucide-x text-xs" />
            </button>
          </li>
        </ul>

        <form class="flex gap-2 items-center" @submit.prevent="handleAddStep">
          <input
            v-model="newStepTitle"
            type="text"
            placeholder="添加下一步…"
            class="rounded-ylf-sm text-sm text-fg px-3 py-1.5 outline-none border border-border bg-bg flex-1 focus:border-brand"
          >
          <button
            type="submit"
            :disabled="!newStepTitle.trim()"
            class="rounded-ylf-sm text-xs text-fg font-medium px-3 py-1.5 border border-border bg-surface cursor-pointer transition hover:bg-bg-soft disabled:opacity-40 disabled:cursor-not-allowed"
          >
            添加
          </button>
        </form>
      </div>

      <div class="pt-4 border-t border-border">
        <label class="gap-1.5 grid">
          <span class="text-xs text-fg-muted">备注（纯文本安全展示）</span>
          <textarea
            v-model="noteDraft"
            rows="5"
            placeholder="补充任务背景、链接或备忘…"
            class="rounded-ylf-sm text-sm text-fg leading-relaxed p-3 outline-none border border-border bg-bg w-full resize-y focus:border-brand"
            @input="noteDirty = true"
            @blur="commitNote"
          />
        </label>
      </div>

      <div v-if="safeLinkedResources.length" class="pt-4 border-t border-border">
        <span class="text-xs text-fg-muted mb-2 block">关联链接</span>
        <ul class="space-y-1.5">
          <li v-for="link in safeLinkedResources" :key="link.key">
            <a
              :href="link.href"
              target="_blank"
              rel="noopener noreferrer"
              class="rounded-ylf-sm text-xs text-brand px-3 py-2 border border-border bg-bg flex gap-2 transition items-center hover:border-brand/40 hover:bg-brand-soft/40"
            >
              <span class="i-lucide-external-link text-xs shrink-0" />
              <span class="truncate">{{ link.label }}</span>
            </a>
          </li>
        </ul>
      </div>
    </div>

    <div class="safe-bottom text-xs text-fg-muted px-4 py-3 border-t border-border flex items-center justify-between">
      <span class="tabular-nums">更新于 {{ task.updatedAt.slice(0, 16).replace('T', ' ') }}</span>

      <AlertDialogRoot>
        <AlertDialogTrigger as-child>
          <button
            type="button"
            class="rounded-ylf-xs text-danger-text px-2 py-1 inline-flex gap-1 cursor-pointer transition items-center hover:bg-danger-soft"
          >
            <span class="i-lucide-trash-2 text-sm" />
            删除待办
          </button>
        </AlertDialogTrigger>
        <AlertDialogPortal>
          <AlertDialogOverlay class="bg-black/35 inset-0 fixed backdrop-blur-xs z-ylf-overlay" />
          <AlertDialogContent
            class="rounded-ylf-lg p-6 border border-border bg-surface max-w-400px w-[calc(100vw-2rem)] left-1/2 top-1/2 fixed shadow-panel z-ylf-modal focus:outline-none -translate-x-1/2 -translate-y-1/2"
          >
            <AlertDialogTitle class="text-base text-fg font-semibold">
              确认删除这条待办？
            </AlertDialogTitle>
            <AlertDialogDescription class="text-sm text-fg-muted mt-1.5">
              「{{ task.value.title }}」将被标记为已删除并同步到其他设备。
            </AlertDialogDescription>
            <div class="mt-5 flex gap-2 justify-end">
              <AlertDialogCancel as-child>
                <button
                  type="button"
                  class="rounded-ylf-sm text-sm text-fg-muted px-3.5 py-2 border border-border bg-surface cursor-pointer hover:bg-bg-soft"
                >
                  取消
                </button>
              </AlertDialogCancel>
              <AlertDialogAction as-child>
                <button
                  type="button"
                  class="rounded-ylf-sm text-sm text-fg-onAccent font-medium px-4 py-2 bg-danger cursor-pointer hover:bg-danger-hover"
                  @click="store.deleteTask(task.id)"
                >
                  删除
                </button>
              </AlertDialogAction>
            </div>
          </AlertDialogContent>
        </AlertDialogPortal>
      </AlertDialogRoot>
    </div>
  </aside>
</template>
