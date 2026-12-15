<script setup lang="ts">
import type { SharedListSummary } from '@/features/shared/types'
import { computed } from 'vue'

const props = defineProps<{
  isAuthenticated: boolean
  lists: readonly SharedListSummary[]
  activeSharedId: string | null
  collapsed: boolean
}>()

const emit = defineEmits<{
  toggleCollapse: []
  select: [listId: string]
  openCreate: []
  openHelp: []
}>()

const hasSharedLists = computed(() => props.isAuthenticated && props.lists.length > 0)
</script>

<template>
  <div data-testid="sidebar-shared-section">
    <div class="mb-1.5 px-2.5 flex items-center justify-between">
      <button
        v-if="hasSharedLists"
        type="button"
        :aria-expanded="!collapsed"
        class="text-xs text-fg-muted font-medium flex gap-1.5 cursor-pointer transition items-center hover:text-fg"
        @click="emit('toggleCollapse')"
      >
        <span
          class="i-lucide-chevron-right text-fg-subtle size-3.5 transition-transform duration-150"
          :class="!collapsed ? 'rotate-90' : ''"
        />
        <span>共享项目清单</span>
        <span v-if="collapsed" class="text-[11px] text-fg-subtle tabular-nums">
          {{ lists.length }}
        </span>
      </button>
      <span v-else class="text-xs text-fg-muted font-medium">共享项目清单</span>

      <div class="flex gap-0.5 items-center">
        <button
          type="button"
          aria-label="共享清单使用说明"
          title="共享项目清单使用说明"
          class="text-fg-muted rounded-ylf-2xs grid h-7 w-7 cursor-pointer transition place-items-center hover:text-fg hover:bg-fg/5"
          @click="emit('openHelp')"
        >
          <span class="i-lucide-circle-help size-3.5" />
        </button>
        <button
          v-if="isAuthenticated"
          type="button"
          aria-label="新建共享清单"
          title="新建共享项目清单"
          class="text-fg-muted rounded-ylf-2xs grid h-7 w-7 cursor-pointer transition place-items-center hover:text-fg hover:bg-fg/5"
          @click="emit('openCreate')"
        >
          <span class="i-lucide-plus size-4" />
        </button>
      </div>
    </div>

    <div v-if="!isAuthenticated" class="mx-2 p-2.5 border border-border/70 rounded-ylf-sm bg-bg-soft/45 space-y-1.5">
      <p class="text-[11px] text-fg-muted leading-relaxed">
        登录后可创建共享清单并生成邀请链接，与协作者一起推进项目待办。
      </p>
      <button
        type="button"
        class="text-[11px] text-brand font-medium cursor-pointer hover:underline"
        @click="emit('openHelp')"
      >
        查看如何共享或粘贴链接 →
      </button>
    </div>

    <div v-else-if="!lists.length" class="mx-2 p-2.5 border border-border/70 rounded-ylf-sm bg-bg-soft/45 space-y-2">
      <p class="text-[11px] text-fg-muted leading-relaxed">
        创建清单并发链接给朋友或同事，打开即可一起记录、指派与勾选待办。
      </p>
      <div class="flex flex-wrap gap-2">
        <button
          type="button"
          class="text-[11px] text-brand font-medium cursor-pointer hover:underline"
          @click="emit('openCreate')"
        >
          + 新建清单
        </button>
        <button
          type="button"
          class="text-[11px] text-fg-muted font-medium cursor-pointer hover:text-fg hover:underline"
          @click="emit('openHelp')"
        >
          使用指南 / 粘贴链接
        </button>
      </div>
    </div>

    <ul v-else-if="!collapsed" class="space-y-0.5">
      <li v-for="sList in lists" :key="sList.id">
        <button
          type="button"
          class="group text-sm px-2.5 rounded-ylf-sm flex gap-2.5 h-9 w-full cursor-pointer transition items-center max-md:min-h-11"
          :class="activeSharedId === sList.id
            ? 'bg-fg/7 text-fg font-medium dark:bg-white/10'
            : 'text-fg [@media(hover:hover)]:hover:bg-fg/[4.5%] dark:[@media(hover:hover)]:hover:bg-white/5'"
          @click="emit('select', sList.id)"
        >
          <span
            class="shrink-0 grid h-5 w-5 transition-colors place-items-center"
            :class="activeSharedId === sList.id ? 'text-brand' : 'text-fg-muted [@media(hover:hover)]:group-hover:text-fg'"
          >
            <span class="i-lucide-users size-4" />
          </span>
          <span class="text-left flex-1 truncate">{{ sList.title }}</span>
          <span class="text-[11px] text-fg-subtle shrink-0 tabular-nums">
            {{ sList.memberCount }}人<template v-if="sList.activeTaskCount > 0"> · {{ sList.activeTaskCount }}</template>
          </span>
        </button>
      </li>
    </ul>
  </div>
</template>
