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
  if (s.newTasks === 0 && s.newLists === 0)
    return `上次暂无新增（已自动跳过 ${s.skippedDuplicates} 条已有记录）`
  let text = `上次迁入 ${s.newTasks} 条待办${s.newLists > 0
    ? `、${s.newLists} 个清单`
    : ''}`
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
        class="p-6 border border-border rounded-ylf-lg bg-surface max-w-480px w-[calc(100vw-2rem)] shadow-panel left-1/2 top-1/2 fixed z-ylf-modal focus:outline-none -translate-x-1/2 -translate-y-1/2"
      >
        <div class="flex gap-3 items-start justify-between">
          <div class="flex gap-3 items-center">
            <span class="text-brand rounded-ylf bg-brand-soft shrink-0 grid h-10 w-10 place-items-center">
              <span class="i-lucide-cloud-download size-5" />
            </span>
            <div>
              <DialogTitle class="text-base text-fg font-heading font-semibold">
                从微软 To Do 单向搬家
              </DialogTitle>
              <DialogDescription class="text-xs text-fg-muted mt-0.5">
                微软 To Do 将于 2027 年 6 月 30 日停服，支持短时只读授权、按清单预览并可随时重复补录
              </DialogDescription>
            </div>
          </div>

          <DialogClose as-child>
            <button
              type="button"
              aria-label="关闭搬家弹窗"
              class="text-fg-muted rounded-ylf-sm grid h-8 w-8 cursor-pointer transition place-items-center hover:text-fg hover:bg-fg/5"
            >
              <span class="i-lucide-x size-4.5" />
            </button>
          </DialogClose>
        </div>

        <div class="mt-4 space-y-3">
          <div
            v-if="msSync.hasServerConnection.value"
            class="p-3.5 border border-warning/35 rounded-ylf bg-warning-soft/55 space-y-2"
          >
            <div class="flex gap-2 items-center justify-between">
              <div class="flex gap-2 items-center">
                <span class="i-lucide-shield-alert text-warning-text shrink-0 size-4" />
                <span class="text-xs text-fg font-semibold">检测到旧版微软 To Do 云端长期授权</span>
              </div>
              <button
                type="button"
                :disabled="disconnectingLegacy || starting"
                class="text-[11px] text-danger-text px-2.5 py-1 border border-danger/25 rounded-ylf-xs bg-surface cursor-pointer transition hover:bg-danger-soft disabled:opacity-50"
                @click="handleDisconnectLegacy"
              >
                {{ disconnectingLegacy ? '正在清理…' : '断开并清理旧版云端授权' }}
              </button>
            </div>
            <p class="text-[11px] text-fg-muted leading-relaxed">
              新版已收口为短时只读单向搬家，不再保存长期刷新令牌；点击上方按钮即可立即销毁服务端残留授权凭据（不影响已迁入的待办）。
            </p>
          </div>

          <div
            v-else-if="msSync.connection.value.lastSyncedAt && lastSummaryText"
            class="p-3 border border-border rounded-ylf bg-bg/60 flex gap-2 items-center justify-between"
          >
            <div class="min-w-0">
              <p class="text-xs text-fg font-medium truncate">
                {{ lastSummaryText }}
              </p>
              <p class="text-[11px] text-fg-muted mt-0.5 tabular-nums">
                最近搬家：{{ lastSyncedLabel }}
              </p>
            </div>
            <span class="text-[10px] text-accent-green-text px-2 py-0.5 rounded-ylf-pill bg-accent-green-soft shrink-0">
              支持重复搬家
            </span>
          </div>

          <div class="p-3.5 border border-border rounded-ylf bg-bg/70 space-y-2">
            <div class="text-xs text-fg flex gap-2 items-start">
              <span class="i-lucide-shield-check text-accent-green-text mt-0.5 shrink-0 size-4" />
              <span>
                仅申请短时只读权限（<code class="text-[11px] font-mono px-1 py-0.5 border border-border rounded-ylf-2xs bg-surface">Tasks.Read</code>），不申请 <code class="text-[11px] font-mono px-1 py-0.5 border border-border rounded-ylf-2xs bg-surface">offline_access</code>，也不保存刷新令牌；搬家完成后立即销毁临时令牌，绝不回写或删除微软原数据。
              </span>
            </div>
            <div class="text-xs text-fg flex gap-2 items-start">
              <span class="i-lucide-layers text-brand mt-0.5 shrink-0 size-4" />
              <span>
                <strong>可重复安全补录</strong>：按任务 ID 自动去重，保留你在云待办已修改或已删除的记录；微软侧后续改动不会回溯覆盖。
              </span>
            </div>
            <div class="text-[11px] text-fg-muted leading-relaxed pl-6">
              支持迁入：清单、待办、子步骤、截止日期、提醒、重复规则、纯文本备注、标签、参考链接{{ supportsAttachmentTransfer ? '、图片附件（自动转存云端）' : '' }}。微软接口不提供「我的一天」状态、清单分组、共享成员/指派及非图片文件，完成后可下载详细迁移报告。
            </div>
          </div>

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
              将迁入当前云乐坊账号（<strong class="text-fg font-medium">{{ accountLabel }}</strong>）并自动同步到各端。
            </span>
            <span v-else-if="needsReauth && uid">
              当前云乐坊账号（<strong class="text-fg font-medium">{{ accountLabel }}</strong>）授权已过期，请先重新登录后再搬家，以免云端同步中断。
            </span>
            <span v-else>
              当前处于本地离线模式，数据将保存在本机浏览器，后续登录云乐坊账号时可合并同步。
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
              请在 Microsoft Entra 管理中心注册 SPA 应用、添加 Microsoft Graph 委派权限 <code class="text-[11px] font-mono px-1 rounded-ylf-2xs bg-surface">Tasks.Read</code>，并配置如下回调地址：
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

          <button
            v-if="isConfigured"
            type="button"
            :disabled="starting || msSync.syncing.value || !isOnline || (needsReauth && Boolean(uid))"
            class="text-sm text-fg-onAccent font-medium px-4 py-2 rounded-ylf-sm bg-brand inline-flex gap-2 cursor-pointer transition items-center hover:bg-brand-hover disabled:opacity-50 disabled:cursor-not-allowed"
            @click="handleStartPreviewImport"
          >
            <span v-if="starting || msSync.syncing.value" class="i-lucide-loader-2 size-4.5 animate-spin" />
            <span v-else class="i-lucide-arrow-right-circle size-4.5" />
            <span>
              {{
                !isOnline
                  ? '当前离线，无法连接微软'
                  : starting
                    ? '正在跳转微软授权…'
                    : '授权微软账号并预览搬家内容'
              }}
            </span>
          </button>
        </div>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
