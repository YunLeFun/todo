<script setup lang="ts">
import { onClickOutside, useOnline } from '@vueuse/core'
import { computed, nextTick, ref } from 'vue'
import { useAuth } from '@/features/auth'
import { formatRelativeTimestamp } from './date-utils'
import { useTodoStore } from './store'
import { useToast } from './use-toast'

const emit = defineEmits<{
  openMicrosoftImport: []
}>()

const store = useTodoStore()
const { status, uid, sessionId, isAuthenticated, needsReauth, startLogin, switchAccount, signOut } = useAuth()
const { showToast } = useToast()
const isOnline = useOnline()

const menuOpen = ref(false)
const rootRef = ref<HTMLElement | null>(null)
const triggerRef = ref<HTMLButtonElement | null>(null)
const menuRef = ref<HTMLDivElement | null>(null)

onClickOutside(rootRef, () => {
  menuOpen.value = false
})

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
    if (store.lastSyncedAt)
      return `同步于 ${formatRelativeTimestamp(store.lastSyncedAt, store.nowMs).label}`
    return '云端已连接'
  }
  if (status.value === 'reauth_required')
    return `待发送 ${store.pendingCount} 条本地保留`
  return '数据仅保存在本机浏览器'
})

function getMenuItems(): HTMLButtonElement[] {
  if (!menuRef.value)
    return []
  return [
    ...menuRef.value.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'),
  ]
}

async function toggleMenu() {
  menuOpen.value = !menuOpen.value
  if (menuOpen.value) {
    await nextTick()
    getMenuItems()[0]?.focus()
  }
}

function closeMenu(restoreFocus = false) {
  menuOpen.value = false
  if (restoreFocus)
    triggerRef.value?.focus()
}

function handleMenuKeydown(event: KeyboardEvent) {
  const items = getMenuItems()
  if (!items.length)
    return
  const currentIndex = items.indexOf(document.activeElement as HTMLButtonElement)

  if (event.key === 'Escape') {
    event.preventDefault()
    closeMenu(true)
  }
  else if (event.key === 'ArrowDown') {
    event.preventDefault()
    items[(currentIndex + 1) % items.length]?.focus()
  }
  else if (event.key === 'ArrowUp') {
    event.preventDefault()
    items[(currentIndex - 1 + items.length) % items.length]?.focus()
  }
  else if (event.key === 'Home') {
    event.preventDefault()
    items[0]?.focus()
  }
  else if (event.key === 'End') {
    event.preventDefault()
    items[items.length - 1]?.focus()
  }
  else if (event.key === 'Tab') {
    closeMenu(false)
  }
}

async function handleSync() {
  closeMenu()
  const originUid = store.activeUid
  const originSessionId = sessionId.value
  const outcome = await store.syncNow()
  if (store.activeUid !== originUid || sessionId.value !== originSessionId)
    return
  if (outcome === 'synced' && store.pendingCount === 0)
    showToast({ message: '已与云端保持同步', tone: 'success' })
  else if (outcome === 'offline')
    showToast({ message: '当前处于离线状态，恢复网络后将自动同步', tone: 'warning' })
  else if (outcome === 'reauth_required')
    showToast({ message: '登录授权已过期，请重新授权后再同步', tone: 'warning' })
}

async function handleExport() {
  closeMenu()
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
  showToast({ message: '已导出 JSON 备份文件', tone: 'success' })
}

async function handleSignOut() {
  closeMenu()
  signOut()
  await store.switchPartition(null)
  showToast({ message: '已退出账号并切换为本地模式' })
}
</script>

<template>
  <div ref="rootRef" class="relative">
    <Transition name="popover-pop">
      <div
        v-if="menuOpen"
        ref="menuRef"
        role="menu"
        aria-label="账号与数据操作"
        class="rounded-ylf text-sm text-fg mb-2 p-1.5 border border-border bg-surface min-w-232px w-full bottom-full left-0 absolute shadow-panel z-ylf-popover"
        @keydown="handleMenuKeydown"
      >
        <button
          v-if="!isAuthenticated"
          type="button"
          role="menuitem"
          class="rounded-ylf-sm text-fg px-2.5 py-2 text-left outline-none flex gap-2 w-full cursor-pointer transition items-center focus-visible:text-brand hover:text-brand focus-visible:bg-brand-soft hover:bg-brand-soft"
          @click="closeMenu(); startLogin()"
        >
          <span class="i-lucide-log-in text-base shrink-0" />
          <span>{{ needsReauth ? '重新授权云乐坊账号' : '登录云乐坊账号同步' }}</span>
        </button>

        <button
          v-if="isAuthenticated"
          type="button"
          role="menuitem"
          :disabled="store.syncing || !isOnline"
          class="rounded-ylf-sm text-fg px-2.5 py-2 text-left outline-none flex gap-2 w-full cursor-pointer transition items-center focus-visible:bg-bg-soft hover:bg-bg-soft disabled:opacity-55 disabled:cursor-not-allowed"
          @click="handleSync"
        >
          <span
            class="text-base shrink-0"
            :class="!isOnline
              ? 'i-lucide-wifi-off text-palette-coral'
              : ['i-lucide-refresh-cw', store.syncing ? 'animate-spin' : '']"
          />
          <span>{{ !isOnline ? '当前离线，无法同步' : store.syncing ? '正在同步…' : '立即同步云端' }}</span>
        </button>

        <button
          type="button"
          role="menuitem"
          class="rounded-ylf-sm text-fg px-2.5 py-2 text-left outline-none flex gap-2 w-full cursor-pointer transition items-center focus-visible:bg-bg-soft hover:bg-bg-soft"
          @click="closeMenu(); emit('openMicrosoftImport')"
        >
          <span class="i-lucide-cloud-download text-base shrink-0" />
          <span>从微软 To Do 导入</span>
        </button>

        <button
          type="button"
          role="menuitem"
          class="rounded-ylf-sm text-fg px-2.5 py-2 text-left outline-none flex gap-2 w-full cursor-pointer transition items-center focus-visible:bg-bg-soft hover:bg-bg-soft"
          @click="handleExport"
        >
          <span class="i-lucide-download text-base shrink-0" />
          <span>导出 JSON 备份</span>
        </button>

        <button
          v-if="isAuthenticated"
          type="button"
          role="menuitem"
          class="rounded-ylf-sm text-fg px-2.5 py-2 text-left outline-none flex gap-2 w-full cursor-pointer transition items-center focus-visible:text-brand hover:text-brand focus-visible:bg-brand-soft hover:bg-brand-soft"
          @click="closeMenu(); switchAccount()"
        >
          <span class="i-lucide-arrow-left-right text-base shrink-0" />
          <span>切换云乐坊账号</span>
        </button>

        <template v-if="isAuthenticated || needsReauth">
          <div class="my-1 bg-border h-px" role="separator" />
          <button
            type="button"
            role="menuitem"
            class="rounded-ylf-sm text-danger-text px-2.5 py-2 text-left outline-none flex gap-2 w-full cursor-pointer transition items-center focus-visible:bg-danger-soft hover:bg-danger-soft"
            @click="handleSignOut"
          >
            <span class="i-lucide-log-out text-base shrink-0" />
            <span>退出账号（切回本地）</span>
          </button>
        </template>
      </div>
    </Transition>

    <button
      ref="triggerRef"
      type="button"
      aria-haspopup="menu"
      :aria-expanded="menuOpen"
      class="rounded-ylf px-3 py-2 text-left border border-border bg-surface flex gap-2.5 w-full cursor-pointer transition items-center hover:border-border-strong hover:bg-surface-raised"
      @click="toggleMenu"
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

      <span
        class="i-lucide-chevrons-up-down text-sm text-fg-subtle shrink-0 transition-transform"
        :class="{ 'rotate-180 text-fg': menuOpen }"
      />
    </button>
  </div>
</template>
