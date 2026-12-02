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

const open = defineModel<boolean>('open', { required: true })
const shortcutsEnabled = defineModel<boolean>('shortcutsEnabled', { required: true })

const shortcutGroups: Array<{ title: string, items: Array<{ keys: string[], label: string }> }> = [
  {
    title: '全局操作',
    items: [
      {
        keys: ['N'],
        label: '快速新建待办',
      },
      {
        keys: ['/'],
        label: '聚焦搜索框',
      },
      {
        keys: ['?'],
        label: '打开 / 关闭快捷键指南',
      },
      {
        keys: ['Esc'],
        label: '关闭面板或取消选中',
      },
    ],
  },
  {
    title: '任务导航',
    items: [
      {
        keys: ['J', '↓'],
        label: '下一条待办',
      },
      {
        keys: ['K', '↑'],
        label: '上一条待办',
      },
      {
        keys: ['Enter'],
        label: '打开当前任务详情',
      },
      {
        keys: ['Space'],
        label: '标记完成 / 恢复未完成',
      },
      {
        keys: ['S'],
        label: '标记重要 / 取消重要',
      },
      {
        keys: ['T'],
        label: '加入 / 移出我的一天',
      },
    ],
  },
  {
    title: '智能视图切换',
    items: [
      {
        keys: ['1'],
        label: '我的一天',
      },
      {
        keys: ['2'],
        label: '重要',
      },
      {
        keys: ['3'],
        label: '计划中',
      },
      {
        keys: ['4'],
        label: '收集箱',
      },
      {
        keys: ['5'],
        label: '全部待办',
      },
      {
        keys: ['6'],
        label: '已完成',
      },
    ],
  },
]
</script>

<template>
  <DialogRoot v-model:open="open">
    <DialogPortal>
      <DialogOverlay class="bg-black/35 inset-0 fixed backdrop-blur-xs z-ylf-overlay" />
      <DialogContent
        class="p-6 border border-border rounded-ylf-lg bg-surface max-w-520px w-[calc(100vw-2rem)] shadow-panel left-1/2 top-1/2 fixed z-ylf-modal focus:outline-none -translate-x-1/2 -translate-y-1/2"
      >
        <div class="flex gap-3 items-start justify-between">
          <div>
            <DialogTitle class="text-base text-fg font-heading font-semibold">
              键盘快捷键
            </DialogTitle>
            <DialogDescription class="text-xs text-fg-muted mt-1">
              不用鼠标也能高效整理和完成每日待办
            </DialogDescription>
          </div>
          <DialogClose as-child>
            <button
              type="button"
              aria-label="关闭快捷键指南"
              class="text-fg-muted rounded-ylf-sm grid h-8 w-8 cursor-pointer transition place-items-center hover:text-fg hover:bg-fg/5"
            >
              <span class="i-lucide-x size-4.5" />
            </button>
          </DialogClose>
        </div>

        <div class="mt-5 gap-4 grid sm:grid-cols-2">
          <div
            v-for="group in shortcutGroups"
            :key="group.title"
            class="p-3.5 border border-border/80 rounded-ylf bg-bg/60 space-y-2.5"
            :class="group.title === '智能视图切换' ? 'sm:col-span-2' : ''"
          >
            <h3 class="text-xs text-fg-muted font-medium">
              {{ group.title }}
            </h3>
            <ul
              class="gap-x-4 gap-y-2 grid"
              :class="group.title === '智能视图切换' ? 'sm:grid-cols-2' : ''"
            >
              <li
                v-for="item in group.items"
                :key="item.label"
                class="text-xs flex gap-2 items-center justify-between"
              >
                <span class="text-fg">{{ item.label }}</span>
                <span class="flex shrink-0 gap-1 items-center">
                  <kbd
                    v-for="key in item.keys"
                    :key="key"
                    class="text-[11px] text-fg-muted font-mono px-1.5 py-0.5 text-center border border-border rounded-ylf-2xs bg-surface min-w-22px shadow-2xs"
                  >
                    {{ key }}
                  </kbd>
                </span>
              </li>
            </ul>
          </div>
        </div>
        <div class="mt-4 pt-3.5 border-t border-border flex gap-3 items-center justify-between">
          <div>
            <p class="text-xs text-fg font-medium">
              启用单键快捷键
            </p>
            <p class="text-[11px] text-fg-muted">
              关闭后仅保留 Esc 退出面板，避免误触发字母快捷键
            </p>
          </div>
          <button
            type="button"
            role="switch"
            :aria-checked="shortcutsEnabled"
            aria-label="启用单键快捷键"
            class="p-0.5 rounded-ylf-pill flex shrink-0 h-6 w-11 cursor-pointer transition-colors items-center"
            :class="shortcutsEnabled ? 'bg-brand justify-end' : 'bg-bg-mute justify-start'"
            @click="shortcutsEnabled = !shortcutsEnabled"
          >
            <span class="rounded-ylf-pill bg-surface h-5 w-5 shadow-2xs" />
          </button>
        </div>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
