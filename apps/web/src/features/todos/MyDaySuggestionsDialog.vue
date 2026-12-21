<script setup lang="ts">
import {
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogOverlay,
  DialogPortal,
  DialogRoot,
  DialogTitle,
} from 'reka-ui'
import { computed } from 'vue'
import { formatDueDateMeta } from './date-utils'
import { parseListTitle } from './list-title'
import { useTodoStore } from './store'

const open = defineModel<boolean>('open', { required: true })
const store = useTodoStore()

const emptyHint = computed(() => {
  switch (store.myDayDisplayStrategy) {
    case 'manualOnly':
      return '其余未完成的待办都已经在你的「我的一天」中。'
    case 'todayOnly':
      return '其余未完成的待办都已经在你的「我的一天」或今日到期清单中。'
    case 'includeOverdue':
    default:
      return '其余未完成的待办都已经在你的「我的一天」或今日到期清单中。'
  }
})

function getDueLabel(dueDate?: string): string | null {
  if (!dueDate)
    return null
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(dueDate)
  if (!match)
    return null
  return formatDueDateMeta(match[1], store.todayKey).label
}

function getListLabel(listId?: string): string | null {
  if (!listId)
    return null
  const title = store.listTitleMap.get(listId)
  if (!title)
    return null
  const parsed = parseListTitle(title)
  return parsed.emoji
    ? `${parsed.emoji} ${parsed.label}`
    : parsed.label
}

async function addToMyDay(taskId: string) {
  await store.addTaskToMyDay(taskId)
}
</script>

<template>
  <DialogRoot v-model:open="open">
    <DialogPortal>
      <DialogOverlay class="bg-black/35 inset-0 fixed backdrop-blur-xs z-ylf-overlay" />
      <DialogContent
        class="p-6 border border-border rounded-ylf-lg bg-surface flex flex-col max-h-[82vh] max-w-520px w-[calc(100vw-2rem)] shadow-panel left-1/2 top-1/2 fixed z-ylf-modal focus:outline-none -translate-x-1/2 -translate-y-1/2"
      >
        <div class="flex shrink-0 gap-3 items-start justify-between">
          <div class="flex gap-2.5 items-center">
            <span class="text-brand rounded-ylf-sm bg-brand-soft shrink-0 grid h-8 w-8 place-items-center">
              <span class="i-lucide-sparkles size-4" />
            </span>
            <div>
              <DialogTitle class="text-base text-fg font-heading font-semibold">
                今日建议
              </DialogTitle>
              <DialogDescription class="text-xs text-fg-muted mt-0.5">
                挑选还没加入「我的一天」的待办事项
              </DialogDescription>
            </div>
          </div>
          <DialogClose as-child>
            <button
              type="button"
              aria-label="关闭今日建议"
              class="text-fg-muted rounded-ylf-sm grid h-8 w-8 cursor-pointer transition place-items-center hover:text-fg hover:bg-fg/5"
            >
              <span class="i-lucide-x size-4.5" />
            </button>
          </DialogClose>
        </div>

        <div class="mt-4 pr-1 flex-1 overflow-y-auto space-y-4">
          <div
            v-if="store.myDaySuggestions.total === 0"
            class="px-4 py-10 text-center border border-border rounded-ylf border-dashed bg-bg/60"
          >
            <span class="i-lucide-sun text-fg-subtle mx-auto mb-2 size-6 block" />
            <p class="text-sm text-fg font-medium">
              暂时没有更多建议
            </p>
            <p class="text-xs text-fg-muted mt-1">
              {{ emptyHint }}
            </p>
          </div>

          <template v-else>
            <section
              v-for="section in [
                { key: 'important', title: '重要待办', tasks: store.myDaySuggestions.important },
                { key: 'upcoming', title: '即将到期', tasks: store.myDaySuggestions.upcoming },
                { key: 'recent', title: '最近添加', tasks: store.myDaySuggestions.recent },
              ].filter(s => s.tasks.length > 0)"
              :key="section.key"
              class="space-y-1.5"
            >
              <h3 class="text-xs text-fg-muted font-medium px-1">
                {{ section.title }}
              </h3>
              <ul class="border border-border rounded-ylf bg-bg/50 overflow-hidden divide-border divide-y">
                <li
                  v-for="task in section.tasks"
                  :key="task.id"
                  class="px-3.5 py-2.5 flex gap-3 items-center justify-between"
                >
                  <div class="flex-1 min-w-0">
                    <p class="text-sm text-fg font-medium truncate">
                      {{ task.value.title }}
                    </p>
                    <div
                      v-if="getDueLabel(task.value.dueDateTime?.dateTime) || getListLabel(task.value.listId)"
                      class="text-xs text-fg-muted mt-0.5 flex flex-wrap gap-2 items-center"
                    >
                      <span v-if="getDueLabel(task.value.dueDateTime?.dateTime)">
                        {{ getDueLabel(task.value.dueDateTime?.dateTime) }}
                      </span>
                      <span v-if="getListLabel(task.value.listId)" class="truncate">
                        {{ getListLabel(task.value.listId) }}
                      </span>
                    </div>
                  </div>
                  <button
                    type="button"
                    :aria-label="`将「${task.value.title}」加入我的一天`"
                    class="text-xs text-brand font-medium px-2.5 py-1.5 rounded-ylf-sm bg-brand-soft inline-flex shrink-0 gap-1 cursor-pointer transition items-center hover:text-fg-onAccent hover:bg-brand"
                    @click="addToMyDay(task.id)"
                  >
                    <span class="i-lucide-plus size-3.5" />
                    <span>加入</span>
                  </button>
                </li>
              </ul>
            </section>
          </template>
        </div>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
