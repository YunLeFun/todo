<script setup lang="ts">
import { useOnline } from '@vueuse/core'
import {
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogOverlay,
  DialogPortal,
  DialogRoot,
  DialogTitle,
} from 'reka-ui'
import { computed, onMounted, ref, watch } from 'vue'
import { getTodoClientDownloadsConfig } from '@/config/env'
import { useAuth } from '@/features/auth'
import { formatRelativeTimestamp } from '@/features/todos/date-utils'
import { useTodoStore } from '@/features/todos/store'
import { useToast } from '@/features/todos/use-toast'
import { MS_IMPORT_CALLBACK_PATH } from './oauth'
import { useMicrosoftSync } from './use-microsoft-sync'

const open = defineModel<boolean>('open', { required: true })

const store = useTodoStore()
const downloadsConfig = computed(() => getTodoClientDownloadsConfig())
const { isAuthenticated, needsReauth, uid, displayName, startLogin } = useAuth()
const msSync = useMicrosoftSync()
const accountLabel = computed(() => {
  if (displayName.value && uid.value && displayName.value !== uid.value)
    return `${displayName.value}（${uid.value}）`
  return displayName.value || uid.value || ''
})
const { showToast } = useToast()
const isOnline = useOnline()

const isConfigured = msSync.isConfigured
const callbackUrl = computed(() => {
  if (typeof window === 'undefined')
    return MS_IMPORT_CALLBACK_PATH
  return `${window.location.origin}${MS_IMPORT_CALLBACK_PATH}`
})

const lastSyncedLabel = computed(() => {
  const ts = msSync.connection.value.lastSyncedAt
  if (!ts)
    return '尚未一键同步'
  return formatRelativeTimestamp(ts, store.nowMs).label
})

const lastSummaryText = computed(() => {
  const s = msSync.connection.value.lastSyncSummary
  if (!s)
    return null
  if (s.newTasks === 0 && s.newLists === 0)
    return `上次暂无新增（已自动跳过 ${s.skippedDuplicates} 条已有记录）`
  return `上次新增 ${s.newTasks} 条待办${s.newLists > 0
    ? `、${s.newLists} 个清单`
    : ''}`
})

const includeCompleted = computed({
  get: () => msSync.connection.value.includeCompleted,
  set: (value: boolean) => {
    void msSync.setIncludeCompleted(value)
  },
})

onMounted(() => {
  if (isAuthenticated.value)
    void msSync.refreshServerStatus()
})

watch(open, (isOpen) => {
  if (isOpen && isAuthenticated.value)
    void msSync.refreshServerStatus({ force: true })
})

const starting = ref(false)
const errorMessage = ref<string | null>(null)

async function handlePrimarySync() {
  if (starting.value || msSync.syncing.value || !isConfigured.value)
    return
  errorMessage.value = null
  if (msSync.isConnected.value) {
    open.value = false
    await msSync.syncNewFromMicrosoft({ allowRedirect: true })
    return
  }

  starting.value = true
  try {
    await msSync.connectAndQuickSync()
  }
  catch (error) {
    errorMessage.value = error instanceof Error
      ? error.message
      : '无法启动微软账号授权，请稍后重试。'
    starting.value = false
  }
}

async function handleStartPreviewImport() {
  if (starting.value || msSync.syncing.value || !isConfigured.value)
    return
  errorMessage.value = null
  starting.value = true
  try {
    await msSync.startPreviewImport()
  }
  catch (error) {
    errorMessage.value = error instanceof Error
      ? error.message
      : '无法启动微软账号授权，请稍后重试。'
    starting.value = false
  }
}

async function handleSwitchMicrosoftAccount() {
  if (starting.value || !isConfigured.value)
    return
  errorMessage.value = null
  starting.value = true
  try {
    await msSync.switchMicrosoftAccount()
  }
  catch (error) {
    errorMessage.value = error instanceof Error
      ? error.message
      : '无法切换微软账号，请稍后重试。'
    starting.value = false
  }
}

async function copyCallbackUrl() {
  try {
    await navigator.clipboard.writeText(callbackUrl.value)
    showToast({ message: '已复制回调地址', tone: 'success' })
  }
  catch {
    showToast({ message: '复制失败，请手动选中复制', tone: 'warning' })
  }
}
</script>

<template>
  <DialogRoot v-model:open="open">
    <DialogPortal>
      <DialogOverlay class="bg-black/35 inset-0 fixed backdrop-blur-xs z-ylf-overlay" />
      <DialogContent
        class="p-6 border border-border rounded-ylf-lg bg-surface max-w-460px w-[calc(100vw-2rem)] shadow-panel left-1/2 top-1/2 fixed z-ylf-modal focus:outline-none -translate-x-1/2 -translate-y-1/2"
      >
        <div class="flex gap-3 items-start justify-between">
          <div class="flex gap-3 items-center">
            <span class="text-brand rounded-ylf bg-brand-soft shrink-0 grid h-10 w-10 place-items-center">
              <span class="i-lucide-cloud-download size-5" />
            </span>
            <div>
              <DialogTitle class="text-base text-fg font-heading font-semibold">
                微软 To Do 同步与导入
              </DialogTitle>
              <DialogDescription class="text-xs text-fg-muted mt-0.5">
                连接一次后，可随时一键将微软 To Do 新增待办同步过来
              </DialogDescription>
            </div>
          </div>

          <DialogClose as-child>
            <button
              type="button"
              aria-label="关闭导入弹窗"
              class="text-fg-muted rounded-ylf-sm grid h-8 w-8 cursor-pointer transition place-items-center hover:text-fg hover:bg-fg/5"
            >
              <span class="i-lucide-x size-4.5" />
            </button>
          </DialogClose>
        </div>

        <div class="mt-4 space-y-3">
          <div
            v-if="msSync.serverMembershipRequired.value"
            class="p-3.5 border border-warning/35 rounded-ylf bg-warning-soft/55 space-y-2"
          >
            <div class="flex gap-2 items-center justify-between">
              <div class="flex gap-2 items-center">
                <span class="i-lucide-sparkles text-warning-text shrink-0 size-4" />
                <span class="text-xs text-fg font-semibold">服务端云托管同步为云乐坊会员权益</span>
              </div>
              <button
                v-if="msSync.hasServerConnection.value"
                type="button"
                :disabled="starting"
                class="text-[11px] text-danger-text px-2 py-0.5 border border-danger/25 rounded-ylf-xs bg-surface cursor-pointer transition hover:bg-danger-soft disabled:opacity-50"
                @click="msSync.disconnectMicrosoft()"
              >
                断开云端授权
              </button>
            </div>
            <p class="text-[11px] text-fg-muted leading-relaxed">
              普通用户可继续在网页端免费使用「手动预览导入（免费）」按需导入并自动去重；升级云乐坊会员后可解锁服务端持续托管授权与图片附件转存。
              <a
                v-if="downloadsConfig.membershipUrl"
                :href="downloadsConfig.membershipUrl"
                target="_blank"
                rel="noopener noreferrer"
                class="text-brand font-medium ml-1 inline-flex gap-0.5 items-center hover:underline"
              >
                <span>了解云乐坊会员</span>
                <span class="i-lucide-external-link size-3" />
              </a>
            </p>
          </div>

          <div
            v-if="msSync.isConnected.value"
            class="p-3.5 border border-brand/25 rounded-ylf bg-brand-soft/45 space-y-2"
          >
            <div class="flex gap-2 items-center justify-between">
              <div class="flex gap-2 items-center">
                <span class="i-lucide-check-circle-2 text-accent-green-text shrink-0 size-4" />
                <span class="text-xs text-fg font-semibold">已连接微软 To Do</span>
              </div>
              <span class="text-[11px] text-fg-muted tabular-nums">
                最近同步：{{ lastSyncedLabel }}
              </span>
            </div>

            <p v-if="lastSummaryText" class="text-[11px] text-fg-muted">
              {{ lastSummaryText }}
            </p>

            <div class="pt-0.5 flex gap-2 items-center">
              <button
                type="button"
                :disabled="starting || !isOnline"
                class="text-[11px] text-fg px-2.5 py-1 border border-border rounded-ylf-xs bg-surface cursor-pointer transition hover:bg-bg-soft disabled:opacity-50"
                @click="handleSwitchMicrosoftAccount"
              >
                切换微软账号
              </button>
              <button
                type="button"
                :disabled="starting"
                class="text-[11px] text-danger-text px-2.5 py-1 border border-danger/25 rounded-ylf-xs bg-surface cursor-pointer transition hover:bg-danger-soft disabled:opacity-50"
                @click="msSync.disconnectMicrosoft()"
              >
                断开连接
              </button>
            </div>
          </div>

          <div class="p-3.5 border border-border rounded-ylf bg-bg/70 space-y-2">
            <div class="text-xs text-fg flex gap-2 items-start">
              <span class="i-lucide-shield-check text-accent-green-text mt-0.5 shrink-0 size-4" />
              <span v-if="msSync.isServerUnified.value">
                仅申请只读权限（<code class="text-[11px] font-mono px-1 py-0.5 border border-border rounded bg-surface">Tasks.Read</code> 与 <code class="text-[11px] font-mono px-1 py-0.5 border border-border rounded bg-surface">offline_access</code>），由云乐坊服务端加密托管持续授权（失效时重新连接），支持多端按需补录与图片附件转存，可随时断开。
              </span>
              <span v-else>
                仅申请只读权限（<code class="text-[11px] font-mono px-1 py-0.5 border border-border rounded bg-surface">Tasks.Read</code> 与 <code class="text-[11px] font-mono px-1 py-0.5 border border-border rounded bg-surface">offline_access</code>），不会修改或删除你在微软 To Do 中的任何数据；刷新令牌仅保存在本机浏览器以便一键同步，可随时断开。
              </span>
            </div>
            <div class="text-xs text-fg flex gap-2 items-start">
              <span class="i-lucide-layers text-brand mt-0.5 shrink-0 size-4" />
              <span>每次同步仅拉取微软 To Do 新增的待办与清单，按记录 ID 自动跳过已导入或已删除项，不会覆盖你在云待办的修改。</span>
            </div>
          </div>

          <label class="px-3.5 py-2.5 border border-border rounded-ylf-sm bg-bg/50 flex gap-2.5 cursor-pointer select-none items-start">
            <input
              v-model="includeCompleted"
              type="checkbox"
              class="mt-0.5 accent-brand rounded shrink-0 h-4 w-4 cursor-pointer"
            >
            <span class="text-xs leading-relaxed">
              <span class="text-fg font-medium block">一键同步时包含已完成待办</span>
              <span class="text-[11px] text-fg-muted block">开启后将同时拉取微软 To Do 中新增的已完成待办</span>
            </span>
          </label>

          <div
            class="text-xs px-3.5 py-2.5 border rounded-ylf-sm flex gap-2 items-center"
            :class="isAuthenticated && uid
              ? 'border-brand/25 bg-brand-soft/60 text-fg'
              : needsReauth && uid
                ? 'border-warning/35 bg-warning-soft/60 text-fg'
                : 'border-border bg-bg-soft/70 text-fg-muted'"
          >
            <span
              class="shrink-0 size-4"
              :class="isAuthenticated && uid
                ? 'i-lucide-cloud text-brand'
                : needsReauth && uid
                  ? 'i-lucide-key-round text-warning-text'
                  : 'i-lucide-hard-drive text-fg-muted'"
            />
            <span v-if="isAuthenticated && uid">
              将同步到当前云乐坊账号（<strong class="text-fg font-medium">{{ accountLabel }}</strong>）并自动同步到各端。
            </span>
            <span v-else-if="needsReauth && uid">
              当前云乐坊账号（<strong class="text-fg font-medium">{{ accountLabel }}</strong>）授权已过期，请先重新授权后再同步，以免云端同步中断。
            </span>
            <span v-else>
              当前处于本地离线模式，数据将保存在本机浏览器，后续登录云乐坊账号时可继续保留或单独迁移。
            </span>
          </div>

          <div
            v-if="!isConfigured"
            class="p-3.5 border border-warning/35 rounded-ylf bg-warning-soft/60 space-y-2"
          >
            <p class="text-xs text-warning-text font-semibold flex gap-1.5 items-center">
              <span class="i-lucide-wrench shrink-0 size-4" />
              尚未配置微软应用客户端 ID（VITE_MS_TODO_CLIENT_ID）
            </p>
            <p class="text-xs text-fg-muted leading-relaxed">
              请在 Microsoft Entra 管理中心注册 SPA 应用、添加 Microsoft Graph 委派权限 <code class="text-[11px] font-mono px-1 rounded bg-surface">Tasks.Read</code>，并配置如下回调地址：
            </p>
            <div class="flex gap-1.5 items-center">
              <code class="text-[11px] text-fg font-mono px-2.5 py-1.5 border border-border rounded-ylf-xs bg-surface flex-1 truncate">
                {{ callbackUrl }}
              </code>
              <button
                type="button"
                class="text-xs text-fg px-2.5 py-1.5 border border-border rounded-ylf-xs bg-surface shrink-0 cursor-pointer transition hover:bg-bg-soft"
                @click="copyCallbackUrl"
              >
                复制
              </button>
            </div>
          </div>

          <p
            v-if="errorMessage"
            class="text-xs text-danger-text px-3 py-2 border border-danger/25 rounded-ylf-sm bg-danger-soft"
          >
            {{ errorMessage }}
          </p>
        </div>

        <div class="mt-5 flex flex-wrap gap-2 items-center justify-end">
          <DialogClose as-child>
            <button
              type="button"
              class="text-sm text-fg-muted font-medium px-3.5 py-2 border border-border rounded-ylf-sm bg-surface cursor-pointer transition hover:text-fg hover:bg-bg-soft"
            >
              取消
            </button>
          </DialogClose>

          <button
            v-if="needsReauth && uid"
            type="button"
            class="text-sm text-fg-onAccent font-medium px-4 py-2 rounded-ylf-sm bg-brand inline-flex gap-2 cursor-pointer transition items-center hover:bg-brand-hover"
            @click="startLogin()"
          >
            <span class="i-lucide-key-round size-4.5" />
            <span>重新授权云乐坊账号</span>
          </button>

          <template v-if="isConfigured">
            <button
              v-if="msSync.config.clientId"
              type="button"
              :disabled="starting || msSync.syncing.value || !isOnline || (needsReauth && Boolean(uid))"
              class="text-sm text-fg font-medium px-3.5 py-2 border border-border rounded-ylf-sm bg-surface inline-flex gap-1.5 cursor-pointer transition items-center hover:bg-bg-soft disabled:opacity-50 disabled:cursor-not-allowed"
              @click="handleStartPreviewImport"
            >
              <span>{{ msSync.isServerUnified.value ? '选择清单导入…' : '手动预览导入（免费）' }}</span>
            </button>

            <button
              type="button"
              :disabled="starting || msSync.syncing.value || !isOnline || (needsReauth && Boolean(uid))"
              class="text-sm text-fg-onAccent font-medium px-4 py-2 rounded-ylf-sm bg-brand inline-flex gap-2 cursor-pointer transition items-center hover:bg-brand-hover disabled:opacity-50 disabled:cursor-not-allowed"
              @click="handlePrimarySync"
            >
              <span v-if="starting || msSync.syncing.value" class="i-lucide-loader-2 size-4.5 animate-spin" />
              <span v-else class="i-lucide-refresh-cw size-4.5" />
              <span>
                {{
                  !isOnline
                    ? '当前离线，无法连接微软'
                    : starting
                      ? '正在跳转微软授权…'
                      : msSync.isConnected.value
                        ? '一键同步新增待办'
                        : '连接并一键同步新增待办'
                }}
              </span>
            </button>
          </template>
        </div>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
