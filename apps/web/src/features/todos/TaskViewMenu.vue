<script setup lang="ts">
import type { TodoSortMode } from './task-view'
import type { TaskViewMode } from '@/features/sync'
import { PopoverContent, PopoverPortal, PopoverRoot, PopoverTrigger } from 'reka-ui'
import { computed, useId } from 'vue'
import { groupsByDate, sortLabels } from './task-view'

const props = defineProps<{ planned?: boolean, shared?: boolean }>()
const group = defineModel<TaskViewMode>('group', { required: true })
const sort = defineModel<TodoSortMode>('sort', { required: true })
const ignoreOrganizing = defineModel<boolean>('ignoreOrganizing', { required: true })
const hintId = useId()
const manualHintId = useId()
const byDate = computed(() => groupsByDate(props.planned, sort.value))
const grouped = computed(() => !byDate.value && group.value === 'byTag')
const modes = computed(() => (Object.keys(sortLabels) as TodoSortMode[]).filter(mode => !props.shared || mode !== 'manual'))
const groupLabel = computed(() => byDate.value
  ? '按日期'
  : grouped.value ? '按标签' : '平铺')
const summary = computed(() => `${groupLabel.value} · ${sortLabels[sort.value]}`)
const manualHint = computed(() => {
  if (props.planned)
    return '选「重要优先」并平铺，清除搜索和标签筛选后，用鼠标拖拽待办会自动切换为手动排序，恢复按日期分组。'
  return grouped.value
    ? '手动排序时，组内沿用手动顺序。切换到平铺后可用鼠标拖拽调整。'
    : '平铺时，清除搜索和标签筛选后，用鼠标拖拽待办会自动切换为手动排序。'
})
const isUpdatedSort = computed(() => sort.value === 'updated')
const ignoreHint = computed(() => isUpdatedSort.value
  ? (props.shared ? '修改标签、指派或日期不影响排序' : '修改清单、标签或日期不影响排序')
  : '仅「最近更新」排序下生效')
const ignoring = computed(() => isUpdatedSort.value && ignoreOrganizing.value)
</script>

<template>
  <PopoverRoot>
    <PopoverTrigger
      data-testid="task-view-menu"
      :aria-label="`分组与排序，${summary}${ignoring ? '，忽略整理操作' : ''}`"
      :title="`分组与排序 · ${summary}`"
      class="task-view-trigger text-xs px-2.5 rounded-ylf-sm inline-flex shrink-0 gap-1.5 h-8.5 cursor-pointer whitespace-nowrap transition items-center justify-center data-[state=open]:bg-fg/5 hover:bg-fg/5"
      :class="grouped || !isUpdatedSort || !ignoreOrganizing ? 'text-brand font-medium' : 'text-fg-muted hover:text-fg'"
    >
      <span :class="grouped ? 'i-lucide-layers' : 'i-lucide-arrow-up-down'" class="size-3.5" />
      <span>分组与排序</span>
      <span class="i-lucide-chevron-down size-3" />
    </PopoverTrigger>
    <PopoverPortal>
      <PopoverContent
        aria-label="分组与排序"
        align="end"
        :side-offset="6"
        :collision-padding="12"
        class="text-sm text-fg p-2 outline-none border border-border rounded-xl bg-surface w-62 shadow-lg z-80 overflow-y-auto"
        style="max-height: var(--reka-popover-content-available-height)"
      >
        <p class="text-xs text-fg-muted mb-1 px-2 py-1.5">
          当前：{{ summary }}
        </p>
        <fieldset v-if="!byDate" class="mb-2 pb-2 border-b border-border">
          <legend class="text-xs text-fg-muted px-2 py-1">
            分组
          </legend>
          <div class="p-0.5 rounded-lg bg-fg/5 flex">
            <label v-for="mode in (['flat', 'byTag'] as const)" :key="mode" class="flex-1 cursor-pointer relative">
              <input v-model="group" type="radio" name="task-group" :value="mode" :data-testid="`task-group-${mode}`" class="peer sr-only">
              <span
                class="text-xs text-fg-muted font-medium rounded-md flex gap-1.5 h-8 items-center justify-center peer-checked:text-fg peer-checked:bg-surface peer-focus-visible:ring-2 peer-focus-visible:ring-brand peer-checked:shadow-sm"
              >
                <span :class="mode === 'flat' ? 'i-lucide-list' : 'i-lucide-layers'" class="size-3.5" />
                {{ mode === 'flat' ? '平铺' : '按标签' }}
              </span>
            </label>
          </div>
        </fieldset>
        <fieldset>
          <legend class="text-xs text-fg-muted px-2 py-1">
            {{ grouped || byDate ? '组内排序' : '排序方式' }}
          </legend>
          <template v-for="mode in modes" :key="mode">
            <label class="rounded-lg flex cursor-pointer items-center relative hover:bg-fg/5">
              <input v-model="sort" type="radio" name="task-sort" :value="mode" :aria-describedby="mode === 'manual' ? manualHintId : undefined" :data-testid="`task-sort-${mode}`" class="peer sr-only">
              <span class="px-2 rounded-lg flex flex-1 h-9 items-center justify-between peer-checked:text-brand peer-checked:font-medium peer-focus-visible:ring-2 peer-focus-visible:ring-brand">
                {{ sortLabels[mode] }}
                <span v-if="sort === mode" class="i-lucide-check size-4" />
              </span>
            </label>
          </template>
          <p v-if="!shared" :id="manualHintId" class="text-[11px] text-fg-muted leading-relaxed px-2 pb-1">
            {{ manualHint }}
          </p>
        </fieldset>
        <div class="mt-2 pt-2 border-t border-border">
          <label
            class="text-xs px-2 py-2 rounded-lg flex gap-3 transition items-start justify-between"
            :class="isUpdatedSort ? 'cursor-pointer hover:bg-fg/6' : 'opacity-55 cursor-not-allowed'"
          >
            <span class="flex-1 min-w-0">
              <span class="text-fg font-medium block">忽略整理操作</span>
              <span :id="hintId" class="text-[11px] text-fg-muted leading-relaxed mt-0.5 block">{{ ignoreHint }}</span>
            </span>
            <input
              v-model="ignoreOrganizing"
              type="checkbox"
              :disabled="!isUpdatedSort"
              aria-label="忽略整理操作"
              :aria-describedby="hintId"
              class="mt-0.5 accent-brand shrink-0 size-4"
              :class="isUpdatedSort ? 'cursor-pointer' : 'cursor-not-allowed'"
              data-testid="task-ignore-organizing"
            >
          </label>
        </div>
      </PopoverContent>
    </PopoverPortal>
  </PopoverRoot>
</template>

<style scoped>
@container task-toolbar (max-width: 710px) {
  .task-view-trigger {
    padding-inline: 0.25rem;
  }
  .task-view-trigger > span:first-child {
    display: none;
  }
}
@container task-toolbar (max-width: 360px) {
  .task-view-trigger > span:last-child {
    display: none;
  }
}
</style>
