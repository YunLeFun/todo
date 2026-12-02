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
    class="safe-bottom px-2 pt-1.5 border-t border-border flex items-center inset-x-0 bottom-0 justify-around fixed ylf-glass z-ylf-sticky md:hidden"
  >
    <button
      v-for="tab in tabs"
      :key="tab.key"
      type="button"
      class="text-[11px] px-2.5 py-1 rounded-ylf-sm flex flex-col gap-0.5 min-h-44px min-w-60px cursor-pointer transition items-center justify-center relative"
      :class="store.activeNav.type === 'smart' && store.activeNav.key === tab.key
        ? 'text-brand font-semibold'
        : 'text-fg-muted hover:text-fg'"
      @click="selectTab(tab.key)"
    >
      <span
        v-if="store.activeNav.type === 'smart' && store.activeNav.key === tab.key"
        aria-hidden="true"
        class="rounded-ylf-pill bg-brand h-0.5 w-5 left-1/2 top-0 absolute -translate-x-1/2"
      />
      <span class="grid place-items-center relative">
        <span class="size-5" :class="tab.icon" />
        <span
          v-if="store.smartCounts[tab.key] > 0"
          class="text-[10px] text-fg-onAccent leading-none px-1 rounded-ylf-pill bg-brand flex h-4 min-w-4 items-center justify-center absolute tabular-nums -right-2.5 -top-1.5"
        >
          {{ store.smartCounts[tab.key] > 99 ? '99+' : store.smartCounts[tab.key] }}
        </span>
      </span>
      <span>{{ tab.label }}</span>
    </button>

    <button
      type="button"
      class="text-[11px] px-2.5 py-1 rounded-ylf-sm flex flex-col gap-0.5 min-h-44px min-w-60px cursor-pointer transition items-center justify-center relative"
      :class="store.activeNav.type === 'list' || (store.activeNav.type === 'smart' && (store.activeNav.key === 'important' || store.activeNav.key === 'all' || store.activeNav.key === 'completed'))
        ? 'text-brand font-semibold'
        : 'text-fg-muted hover:text-fg'"
      @click="emit('openLists')"
    >
      <span
        v-if="store.activeNav.type === 'list' || (store.activeNav.type === 'smart' && (store.activeNav.key === 'important' || store.activeNav.key === 'all' || store.activeNav.key === 'completed'))"
        aria-hidden="true"
        class="rounded-ylf-pill bg-brand h-0.5 w-5 left-1/2 top-0 absolute -translate-x-1/2"
      />
      <span class="i-lucide-layout-list size-5" />
      <span>清单</span>
    </button>
  </nav>
</template>
