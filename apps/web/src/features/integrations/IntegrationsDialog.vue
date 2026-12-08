<script setup lang="ts">
import type {
  IntegrationRecordView,
  PushIntegrationPayload,
  UpsertIntegrationPayload,
} from './types'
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
import { computed, ref, shallowRef, watch } from 'vue'
import { getTodoConfig } from '@/config/env'
import { sharedTokenManager, useAuth } from '@/features/auth'
import { useTodoStore } from '@/features/todos/store'
import { useToast } from '@/features/todos/use-toast'
import { createIntegrationsApiClient } from './api'
import DotTextApiPanel from './DotTextApiPanel.vue'

const DOT_PROVIDER_ID = 'dot_text_api'

const open = defineModel<boolean>('open', { required: true })

const store = useTodoStore()
const { isAuthenticated, needsReauth, uid, sessionId, startLogin } = useAuth()
const { showToast } = useToast()
const isOnline = useOnline()

const apiClient = createIntegrationsApiClient({
  apiOrigin: getTodoConfig().apiOrigin,
  tokenManager: sharedTokenManager,
})

const loading = shallowRef(false)
const saving = shallowRef(false)
const pushing = shallowRef(false)
const deleting = shallowRef(false)
const encryptionConfigured = shallowRef(true)
const autoPushAllowed = shallowRef(true)
const manualPushCooldownSeconds = shallowRef(0)
const loadError = shallowRef<string | null>(null)
const integrationRecord = ref<IntegrationRecordView | null>(null)

const canAccessCloudIntegrations = computed(() => isAuthenticated.value && Boolean(uid.value))

async function loadIntegrations() {
  if (!canAccessCloudIntegrations.value || !uid.value)
    return
  loading.value = true
  loadError.value = null
  try {
    const res = await apiClient.list(uid.value, sessionId.value ?? undefined)
    encryptionConfigured.value = res.encryptionConfigured
    autoPushAllowed.value = res.autoPushAllowed ?? true
    manualPushCooldownSeconds.value = res.manualPushCooldownSeconds ?? 0
    integrationRecord.value = res.integrations.find(item => item.provider === DOT_PROVIDER_ID) ?? null
  }
  catch (error) {
    loadError.value = error instanceof Error
      ? error.message
      : '无法加载外部集成配置，请稍后重试'
  }
  finally {
    loading.value = false
  }
}

watch(
  [open, canAccessCloudIntegrations, uid],
  ([isOpen, canAccess]) => {
    if (isOpen && canAccess)
      void loadIntegrations()
  },
  { immediate: true },
)

async function handleSave(payload: UpsertIntegrationPayload) {
  if (!uid.value || saving.value)
    return
  saving.value = true
  try {
    const res = await apiClient.upsert(
      DOT_PROVIDER_ID,
      payload,
      uid.value,
      sessionId.value ?? undefined,
    )
    integrationRecord.value = res.integration
    showToast({
      message: !autoPushAllowed.value
        ? '已保存 Dot. 墨水屏配置（当前支持预览与手动推送）'
        : res.integration.enabled
          ? '已保存并启用 Dot. 墨水屏自动推送'
          : '已保存 Dot. 墨水屏配置（当前已暂停）',
      tone: 'success',
    })
  }
  catch (error) {
    showToast({
      message: error instanceof Error
        ? error.message
        : '保存失败',
      tone: 'warning',
    })
  }
  finally {
    saving.value = false
  }
}

async function handlePush(payload: PushIntegrationPayload) {
  if (!uid.value || pushing.value)
    return
  pushing.value = true
  try {
    const res = await apiClient.push(
      DOT_PROVIDER_ID,
      payload,
      uid.value,
      sessionId.value ?? undefined,
    )
    if (res.ok) {
      if (integrationRecord.value && res.pushedAt) {
        integrationRecord.value = {
          ...integrationRecord.value,
          lastPushedAt: res.pushedAt,
          lastError: null,
        }
      }
      showToast({
        message: '测试推送成功，请查看墨水屏显示效果',
        tone: 'success',
      })
    }
    else {
      showToast({
        message: res.message || '推送失败',
        tone: 'warning',
      })
    }
  }
  catch (error) {
    showToast({
      message: error instanceof Error
        ? error.message
        : '测试推送失败',
      tone: 'warning',
    })
  }
  finally {
    pushing.value = false
  }
}

async function handleDelete() {
  if (!uid.value || deleting.value)
    return
  deleting.value = true
  try {
    await apiClient.remove(DOT_PROVIDER_ID, uid.value, sessionId.value ?? undefined)
    integrationRecord.value = null
    showToast({ message: '已移除 Dot. 墨水屏集成', tone: 'default' })
  }
  catch (error) {
    showToast({
      message: error instanceof Error
        ? error.message
        : '移除集成失败',
      tone: 'warning',
    })
  }
  finally {
    deleting.value = false
  }
}
</script>

<template>
  <DialogRoot v-model:open="open">
    <DialogPortal>
      <DialogOverlay class="bg-black/35 inset-0 fixed backdrop-blur-xs z-ylf-overlay" />
      <DialogContent
        class="p-6 border border-border rounded-ylf-lg bg-surface max-h-[calc(100svh-2rem)] max-w-540px w-[calc(100vw-2rem)] shadow-panel left-1/2 top-1/2 fixed overflow-y-auto z-ylf-modal focus:outline-none -translate-x-1/2 -translate-y-1/2"
      >
        <div class="flex gap-3 items-start justify-between">
          <div class="flex gap-3 items-center">
            <span class="text-brand rounded-ylf bg-brand-soft shrink-0 grid h-10 w-10 place-items-center">
              <span class="i-lucide-monitor-smartphone size-5" />
            </span>
            <div>
              <DialogTitle class="text-base text-fg font-heading font-semibold">
                外部集成 · Dot. 墨水屏
              </DialogTitle>
              <DialogDescription class="text-xs text-fg-muted mt-0.5">
                通过 Text API 将待办摘要自动同步到 MindReset Dot. / Quote/0 桌搭屏
              </DialogDescription>
            </div>
          </div>

          <DialogClose as-child>
            <button
              type="button"
              aria-label="关闭外部集成弹窗"
              class="text-fg-muted rounded-ylf-sm shrink-0 grid h-8 w-8 cursor-pointer transition place-items-center hover:text-fg hover:bg-fg/5"
            >
              <span class="i-lucide-x size-4.5" />
            </button>
          </DialogClose>
        </div>

        <div class="mt-4">
          <div
            v-if="!canAccessCloudIntegrations"
            class="p-4 border border-border rounded-ylf bg-bg/70 space-y-3"
          >
            <p class="text-xs text-fg leading-relaxed">
              墨水屏自动推送需要登录云乐坊账号。配置后会由云端在你任意设备（Web / iOS / Android）变更待办后自动刷新屏幕，无需保持浏览器打开。
            </p>
            <div class="flex justify-end">
              <button
                type="button"
                class="text-sm text-fg-onAccent font-medium px-4 py-2 rounded-ylf-sm bg-brand inline-flex gap-2 cursor-pointer transition items-center hover:bg-brand-hover"
                @click="startLogin()"
              >
                <span class="i-lucide-log-in size-4" />
                <span>{{ needsReauth ? '重新授权云乐坊账号' : '登录云乐坊账号' }}</span>
              </button>
            </div>
          </div>

          <div
            v-else-if="loading"
            class="text-xs text-fg-muted py-10 flex gap-2 items-center justify-center"
          >
            <span class="i-lucide-loader-2 size-4 animate-spin" />
            <span>正在读取集成配置…</span>
          </div>

          <div
            v-else-if="loadError"
            class="p-3.5 border border-danger/25 rounded-ylf-sm bg-danger-soft space-y-2.5"
          >
            <p class="text-xs text-danger-text">
              {{ loadError }}
            </p>
            <button
              type="button"
              class="text-xs text-fg font-medium px-3 py-1.5 border border-border rounded-ylf-xs bg-surface cursor-pointer transition hover:bg-bg-soft"
              @click="loadIntegrations"
            >
              重试
            </button>
          </div>

          <DotTextApiPanel
            v-else
            :initial-record="integrationRecord"
            :encryption-configured="encryptionConfigured"
            :auto-push-allowed="autoPushAllowed"
            :manual-push-cooldown-seconds="manualPushCooldownSeconds"
            :lists="store.lists"
            :tasks="store.tasks"
            :today-key="store.todayKey"
            :now-ms="store.nowMs"
            :is-online="isOnline"
            :saving="saving"
            :pushing="pushing"
            :deleting="deleting"
            @save="handleSave"
            @push="handlePush"
            @delete="handleDelete"
          />
        </div>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
