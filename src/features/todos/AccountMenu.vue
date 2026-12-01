<script setup lang="ts">
import {
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuRoot,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from 'reka-ui'
import { computed } from 'vue'
import { useAuth } from '@/features/auth'
import { useTodoStore } from './store'

const store = useTodoStore()
const { status, uid, isAuthenticated, needsReauth, startLogin, signOut } = useAuth()

const accountTitle = computed(() => {
  if (isAuthenticated.value && uid.value)
    return uid.value
  if (needsReauth.value)
    return '授权已过期'
  return '本地离线模式'
})

const accountSubtitle = computed(() => {
  if (status.value === 'authenticated') {
    if (store.syncing)
      return '正在同步云端…'
    if (store.pendingCount > 0)
      return `待发送 ${store.pendingCount} 条更改`
    return '云端已连接'
  }
  if (status.value === 'reauth_required')
    return `待发送 ${store.pendingCount} 条本地保留`
  return '数据仅保存在本机浏览器'
})

async function handleExport() {
  const snapshot = await store.exportJson()
  const blob = new Blob([
    JSON.stringify(snapshot, null, 2),
  ], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = `yunlefun-todos-${new Date().toISOString().slice(0, 10)}.json`
  link.click()
  URL.revokeObjectURL(url)
}

async function handleSignOut() {
  signOut()
  await store.switchPartition(null)
}
</script>

<template>
  <DropdownMenuRoot>
    <DropdownMenuTrigger as-child>
      <button
        type="button"
        class="rounded-ylf px-3 py-2 text-left border border-border bg-surface flex gap-2.5 w-full cursor-pointer transition items-center hover:border-border-strong hover:bg-surface-raised"
      >
        <span
          class="rounded-ylf-pill text-sm font-semibold shrink-0 grid h-8 w-8 place-items-center"
          :class="isAuthenticated ? 'bg-brand-soft text-brand' : needsReauth ? 'bg-warning-soft text-warning-text' : 'bg-bg-soft text-fg-muted'"
        >
          <span v-if="isAuthenticated" class="i-lucide-cloud text-base" />
          <span v-else-if="needsReauth" class="i-lucide-key-round text-base" />
          <span v-else class="i-lucide-hard-drive text-base" />
        </span>

        <span class="flex-1 min-w-0">
          <span class="text-xs text-fg font-semibold block truncate">{{ accountTitle }}</span>
          <span class="text-[11px] text-fg-muted block truncate">{{ accountSubtitle }}</span>
        </span>

        <span class="i-lucide-chevrons-up-down text-sm text-fg-subtle shrink-0" />
      </button>
    </DropdownMenuTrigger>

    <DropdownMenuPortal>
      <DropdownMenuContent
        align="start"
        :side-offset="8"
        class="rounded-ylf text-sm text-fg p-1.5 border border-border bg-surface min-w-232px shadow-panel z-ylf-popover"
      >
        <DropdownMenuItem
          v-if="!isAuthenticated"
          class="rounded-ylf-sm text-fg px-2.5 py-2 outline-none flex gap-2 cursor-pointer items-center data-[highlighted]:text-brand data-[highlighted]:bg-brand-soft"
          @select="startLogin"
        >
          <span class="i-lucide-log-in text-base" />
          <span>{{ needsReauth ? '重新授权云乐坊账号' : '登录云乐坊账号同步' }}</span>
        </DropdownMenuItem>

        <DropdownMenuItem
          v-if="isAuthenticated"
          class="rounded-ylf-sm text-fg px-2.5 py-2 outline-none flex gap-2 cursor-pointer items-center data-[highlighted]:bg-bg-soft"
          @select="store.syncNow()"
        >
          <span class="i-lucide-refresh-cw text-base" :class="{ 'animate-spin': store.syncing }" />
          <span>立即同步云端</span>
        </DropdownMenuItem>

        <DropdownMenuItem
          class="rounded-ylf-sm text-fg px-2.5 py-2 outline-none flex gap-2 cursor-pointer items-center data-[highlighted]:bg-bg-soft"
          @select="handleExport"
        >
          <span class="i-lucide-download text-base" />
          <span>导出 JSON 备份</span>
        </DropdownMenuItem>

        <template v-if="isAuthenticated || needsReauth">
          <DropdownMenuSeparator class="my-1 bg-border h-px" />
          <DropdownMenuItem
            class="rounded-ylf-sm text-danger-text px-2.5 py-2 outline-none flex gap-2 cursor-pointer items-center data-[highlighted]:bg-danger-soft"
            @select="handleSignOut"
          >
            <span class="i-lucide-log-out text-base" />
            <span>退出账号（切回本地）</span>
          </DropdownMenuItem>
        </template>
      </DropdownMenuContent>
    </DropdownMenuPortal>
  </DropdownMenuRoot>
</template>
