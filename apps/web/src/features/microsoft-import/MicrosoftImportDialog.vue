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
import { useAuth, useEntitlements } from '@/features/auth'
import { formatRelativeTimestamp } from '@/features/todos/date-utils'
import { useTodoStore } from '@/features/todos/store'
import { useToast } from '@/features/todos/use-toast'
import { MS_IMPORT_CALLBACK_PATH } from './oauth'
import { useMicrosoftSync } from './use-microsoft-sync'

const open = defineModel<boolean>('open', { required: true })

const store = useTodoStore()
const { isAuthenticated, needsReauth, uid, displayName, startLogin } = useAuth()
const { entitlements, refreshEntitlements } = useEntitlements()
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
    return '尚未搬家'
  return formatRelativeTimestamp(ts, store.nowMs).label
})

const lastSummaryText = computed(() => {
  const s = msSync.connection.value.lastSyncSummary
  if (!s)
    return null
  const repaired = s.repairedTasks ?? 0
  if (s.newTasks === 0 && s.newLists === 0) {
    if (repaired > 0)
      return `上次已无损补齐 ${repaired} 条历史待办时间`
    return `上次暂无新增（已自动跳过 ${s.skippedDuplicates} 条已有记录）`
  }
  let text = `上次迁入 ${s.newTasks} 条待办${s.newLists > 0
    ? `、${s.newLists} 个清单`
    : ''}`
  if (repaired > 0)
    text += `、补齐 ${repaired} 条时间`
  if (typeof s.importedAttachments === 'number' && s.importedAttachments > 0)
    text += `、${s.importedAttachments} 张图片`
  return text
})

const supportsAttachmentTransfer = computed(() => {
  if (!isAuthenticated.value || !uid.value)
    return false
  return Boolean(entitlements.value?.attachments.enabled && entitlements.value?.features.microsoftAttachmentImport)
})

onMounted(() => {
  if (isAuthenticated.value) {
    void msSync.refreshServerStatus()
    void refreshEntitlements()
  }
})

watch(open, (isOpen) => {
  if (isOpen && isAuthenticated.value) {
    void msSync.refreshServerStatus({ force: true })
    void refreshEntitlements()
  }
})

const starting = ref(false)
const disconnectingLegacy = ref(false)
const errorMessage = ref<string | null>(null)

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

async function handleDisconnectLegacy() {
  if (disconnectingLegacy.value)
    return
  disconnectingLegacy.value = true
  try {
    await msSync.disconnectMicrosoft()
  }
  finally {
    disconnectingLegacy.value = false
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
        class="border border-border rounded-ylf-lg bg-surface max-w-480px w-[calc(100vw-2rem)] shadow-panel left-1/2 top-1/2 fixed overflow-hidden z-ylf-modal focus:outline-none -translate-x-1/2 -translate-y-1/2"
      >
        <div class="px-6 pb-4 pt-6 flex gap-3 items-start justify-between">
          <div>
            <div class="text-xs text-fg-muted mb-2 flex gap-1.5 items-center">
              <span class="font-medium inline-flex gap-1 items-center">
                <span class="i-lucide-cloud-download text-brand size-3.5" />
                <span>Microsoft To Do</span>
              </span>
              <span class="i-lucide-arrow-right text-fg-subtle size-3" />
              <span class="text-fg font-medium">云待办</span>
            </div>
            <DialogTitle class="text-lg text-fg tracking-tight font-heading font-semibold">
              单向搬家与补录
            </DialogTitle>
            <DialogDescription class="text-[13px] text-fg-muted leading-relaxed mt-1">
              微软 To Do 将于 2027 年 6 月 30 日停服，支持短时只读授权与按清单预览
            </DialogDescription>
          </div>

          <DialogClose as-child>
            <button
              type="button"
              aria-label="关闭搬家弹窗"
              class="text-fg-muted rounded-ylf-sm grid h-8 w-8 cursor-pointer transition-colors place-items-center hover:text-fg hover:bg-fg/5"
            >
              <span class="i-lucide-x size-4.5" />
            </button>
          </DialogClose>
        </div>

        <div class="px-6 pb-5 pt-4 border-t border-border space-y-4">
          <div
            v-if="msSync.hasServerConnection.value"
            class="pl-3 border-warning/70 border-l-2 space-y-1.5"
          >
            <div class="flex flex-wrap gap-2 items-center justify-between">
              <span class="text-[13px] text-fg font-medium">检测到旧版微软云端长期授权</span>
              <button
                type="button"
                :disabled="disconnectingLegacy || starting"
                class="text-xs text-danger-text font-medium cursor-pointer transition-colors disabled:opacity-50 hover:underline"
                @click="handleDisconnectLegacy"
              >
                {{ disconnectingLegacy ? '正在清理…' : '断开并清理' }}
              </button>
            </div>
            <p class="text-xs text-fg-muted leading-relaxed">
              新版不再保存长期刷新令牌；点击清理即可销毁服务端残留授权，不影响已迁入待办。
            </p>
          </div>

          <div
            v-else-if="msSync.connection.value.lastSyncedAt && lastSummaryText"
            class="pb-3.5 border-b border-border flex gap-3 items-baseline justify-between"
          >
            <p class="text-[13px] text-fg font-medium truncate">
              {{ lastSummaryText }}
            </p>
            <span class="text-xs text-fg-muted shrink-0 tabular-nums">
              {{ lastSyncedLabel }}
            </span>
          </div>

          <div class="space-y-2.5">
            <div class="text-[13px] text-fg flex gap-2.5 items-start">
              <span class="i-lucide-shield-check text-accent-green-text mt-0.5 shrink-0 size-4" />
              <span class="leading-relaxed">
                仅申请短时只读权限（<code class="text-xs font-mono px-1 rounded-ylf-2xs bg-bg-soft">Tasks.Read</code>），不保存刷新令牌，搬家后立即销毁，绝不修改微软原数据。
              </span>
            </div>
            <div class="text-[13px] text-fg flex gap-2.5 items-start">
              <span class="i-lucide-layers text-brand mt-0.5 shrink-0 size-4" />
              <span class="leading-relaxed">
                按任务 ID 自动去重，保留云待办侧已有修改或删除，也支持在预览页重新导入已删除待办。
              </span>
            </div>
            <p class="text-xs text-fg-muted leading-relaxed pl-6.5">
              包含清单、待办、子步骤、截止日期、提醒、重复规则、文本备注、标签与链接{{ supportsAttachmentTransfer ? '，并支持图片附件转存云端' : '' }}。不含「我的一天」、清单分组、共享成员及非图片文件。
            </p>
          </div>

          <div class="text-[13px] pt-3.5 border-t border-border flex gap-2 items-start">
            <span
              class="mt-0.5 shrink-0 size-4"
              :class="isAuthenticated && uid
                ? 'i-lucide-cloud text-brand'
                : needsReauth && uid
                  ? 'i-lucide-key-round text-warning-text'
                  : 'i-lucide-hard-drive text-fg-muted'"
            />
            <span v-if="isAuthenticated && uid" class="text-fg-muted leading-relaxed">
              将迁入 <strong class="text-fg font-medium">{{ accountLabel }}</strong> 并同步至各端。
            </span>
            <span v-else-if="needsReauth && uid" class="text-warning-text leading-relaxed">
              账号 <strong class="font-medium">{{ accountLabel }}</strong> 授权已过期，请先重新登录后再搬家。
            </span>
            <span v-else class="text-fg-muted leading-relaxed">
              当前处于离线模式，将先写入本机浏览器，登录后可合并同步。
            </span>
          </div>

          <div
            v-if="!isConfigured"
            class="pl-3 border-warning/70 border-l-2 space-y-2"
          >
            <p class="text-[13px] text-warning-text font-medium">
              尚未配置微软应用客户端 ID（VITE_MS_TODO_CLIENT_ID）
            </p>
            <p class="text-xs text-fg-muted leading-relaxed">
              请在 Microsoft Entra 管理中心注册 SPA 应用、添加委派权限 <code class="font-mono px-1 rounded-ylf-2xs bg-bg-soft">Tasks.Read</code>，并配置回调地址：
            </p>
            <div class="flex gap-1.5 items-center">
              <code class="text-xs text-fg font-mono px-2.5 py-1.5 border border-border rounded-ylf-xs bg-bg-soft flex-1 truncate">
                {{ callbackUrl }}
              </code>
              <button
                type="button"
                class="text-xs text-fg px-2.5 py-1.5 border border-border rounded-ylf-xs bg-surface shrink-0 cursor-pointer transition-colors hover:bg-bg-soft"
                @click="copyCallbackUrl"
              >
                复制
              </button>
            </div>
          </div>

          <p
            v-if="errorMessage"
            class="text-xs text-danger-text leading-relaxed pl-3 border-danger/60 border-l-2"
          >
            {{ errorMessage }}
          </p>
        </div>

        <footer class="px-6 py-4 border-t border-border bg-bg-soft/50 flex flex-wrap gap-2.5 items-center justify-end">
          <DialogClose as-child>
            <button
              type="button"
              class="text-[13px] text-fg-muted font-medium px-4 py-2 border border-border rounded-ylf-sm bg-surface cursor-pointer transition-colors hover:text-fg hover:bg-bg-soft"
            >
              取消
            </button>
          </DialogClose>

          <button
            v-if="needsReauth && uid"
            type="button"
            class="text-[13px] text-fg-onAccent font-medium px-4.5 py-2 rounded-ylf-sm bg-brand inline-flex gap-1.5 cursor-pointer transition-colors items-center hover:bg-brand-hover"
            @click="startLogin()"
          >
            <span class="i-lucide-key-round size-4" />
            <span>重新授权云乐坊账号</span>
          </button>

          <button
            v-if="isConfigured"
            type="button"
            :disabled="starting || msSync.syncing.value || !isOnline || (needsReauth && Boolean(uid))"
            class="text-[13px] text-fg-onAccent font-medium px-4.5 py-2 rounded-ylf-sm bg-brand inline-flex gap-1.5 cursor-pointer transition-colors items-center hover:bg-brand-hover disabled:opacity-50 disabled:cursor-not-allowed"
            @click="handleStartPreviewImport"
          >
            <span v-if="starting || msSync.syncing.value" class="i-lucide-loader-2 size-4 animate-spin" />
            <span>
              {{
                !isOnline
                  ? '当前离线，无法连接微软'
                  : starting
                    ? '正在跳转微软授权…'
                    : '授权微软账号并预览'
              }}
            </span>
          </button>
        </footer>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
