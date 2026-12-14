<script setup lang="ts">
import type { SmartViewKey } from './store'
import { useTodoStore } from './store'

const emit = defineEmits<{
  openLists: []
}>()

const store = useTodoStore()

const tabs: Array<{ key: SmartViewKey, label: string, icon: string }> = [
  { key: 'today', label: '我的一天', icon: 'i-lucide-sun' },
  { key: 'inbox', label: '收集箱', icon: 'i-lucide-inbox' },
  { key: 'planned', label: '计划中', icon: 'i-lucide-calendar-days' },
]

function selectTab(key: SmartViewKey) {
  store.activeNav = { type: 'smart', key }
  store.selectedTaskId = null
}
</script>

<template>
  <nav
    aria-label="移动端快捷导航"
    class="safe-bottom px-2 pt-1.5 border-t border-border border-x-0 border-b-0 flex items-center inset-x-0 bottom-0 justify-around fixed ylf-glass z-ylf-sticky md:hidden"
  >
    <button
      v-for="tab in tabs"
      :key="tab.key"
      type="button"
      class="text-[10px] px-2.5 py-1 rounded-ylf-sm flex flex-col gap-0.5 min-h-44px min-w-60px cursor-pointer transition items-center justify-center"
      :class="store.activeNav.type === 'smart' && store.activeNav.key === tab.key
        ? 'text-brand font-medium'
        : 'text-fg-muted [@media(hover:hover)]:hover:text-fg'"
      @click="selectTab(tab.key)"
    >
      <span class="size-5.5" :class="tab.icon" />
      <span>{{ tab.label }}</span>
    </button>

    <button
      type="button"
      class="text-[10px] px-2.5 py-1 rounded-ylf-sm flex flex-col gap-0.5 min-h-44px min-w-60px cursor-pointer transition items-center justify-center"
      :class="store.activeNav.type === 'list' || store.activeNav.type === 'shared' || (store.activeNav.type === 'smart' && (store.activeNav.key === 'important' || store.activeNav.key === 'all' || store.activeNav.key === 'completed'))
        ? 'text-brand font-medium'
        : 'text-fg-muted [@media(hover:hover)]:hover:text-fg'"
      @click="emit('openLists')"
    >
      <span class="i-lucide-layout-list size-5.5" />
      <span>清单</span>
    </button>
  </nav>
</template>
