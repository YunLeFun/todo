<script setup lang="ts">
import type {
  DotTextApiConfig,
  DotTextTaskType,
  IntegrationRecordView,
  PushIntegrationPayload,
  TodoIntegrationScope,
  UpsertIntegrationPayload,
} from './types'
import type { TodoListItem, TodoTaskItem } from '@/features/todos/store'
import { computed, shallowRef, watch } from 'vue'
import { getTodoClientDownloadsConfig } from '@/config/env'
import { formatRelativeTimestamp } from '@/features/todos/date-utils'
import { buildLocalDotCardPreview } from './preview'

const props = withDefaults(defineProps<{
  initialRecord: IntegrationRecordView | null
  encryptionConfigured: boolean
  autoPushAllowed?: boolean
  manualPushCooldownSeconds?: number
  lists: TodoListItem[]
  tasks: TodoTaskItem[]
  todayKey: string
  nowMs: number
  isOnline: boolean
  saving: boolean
  pushing: boolean
  deleting: boolean
}>(), {
  autoPushAllowed: true,
  manualPushCooldownSeconds: 0,
})

const emit = defineEmits<{
  save: [payload: UpsertIntegrationPayload]
  push: [payload: PushIntegrationPayload]
  delete: []
}>()

const SCOPE_OPTIONS: Array<{ value: TodoIntegrationScope, label: string }> = [
  { value: 'today', label: '我的一天' },
  { value: 'important', label: '重要待办' },
  { value: 'planned', label: '计划中' },
  { value: 'all', label: '全部待办' },
  { value: 'list', label: '指定清单' },
]

function detectBrowserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'
  }
  catch {
    return 'Asia/Shanghai'
  }
}

function getDefaultWebLink(): string {
  if (typeof window !== 'undefined' && /^https?:\/\//i.test(window.location.origin))
    return window.location.origin
  return 'https://todo.yunle.fun'
}

const downloadsConfig = computed(() => getTodoClientDownloadsConfig())
const enabled = shallowRef(false)
const secretInput = shallowRef('')
const showSecret = shallowRef(false)
const deviceId = shallowRef('')
const scope = shallowRef<TodoIntegrationScope>('today')
const listId = shallowRef('')
const maxItems = shallowRef(5)
const taskType = shallowRef<DotTextTaskType>('loop')
const refreshNow = shallowRef(true)
const taskKey = shallowRef('')
const titleOverride = shallowRef('')
const link = shallowRef(getDefaultWebLink())
const timeZone = shallowRef(detectBrowserTimeZone())
const advancedOpen = shallowRef(false)
const validationError = shallowRef<string | null>(null)

watch(
  () => props.initialRecord,
  (record) => {
    const cfg = record?.config ?? {}
    enabled.value = record ? record.enabled : true
    secretInput.value = ''
    deviceId.value = typeof cfg.deviceId === 'string'
      ? cfg.deviceId
      : ''
    scope.value = cfg.scope ?? 'today'
    listId.value = typeof cfg.listId === 'string'
      ? cfg.listId
      : (props.lists[0]?.id ?? '')
    maxItems.value = typeof cfg.maxItems === 'number'
      ? cfg.maxItems
      : 5
    taskType.value = cfg.taskType === 'fixed'
      ? 'fixed'
      : 'loop'
    refreshNow.value = typeof cfg.refreshNow === 'boolean'
      ? cfg.refreshNow
      : true
    taskKey.value = typeof cfg.taskKey === 'string'
      ? cfg.taskKey
      : ''
    titleOverride.value = typeof cfg.titleOverride === 'string'
      ? cfg.titleOverride
      : ''
    link.value = record
      ? (typeof cfg.link === 'string'
          ? cfg.link
          : '')
      : getDefaultWebLink()
    timeZone.value = typeof cfg.timeZone === 'string' && cfg.timeZone
      ? cfg.timeZone
      : detectBrowserTimeZone()
    validationError.value = null
  },
  { immediate: true },
)

watch(scope, (nextScope) => {
  if (nextScope === 'list' && !listId.value && props.lists.length > 0)
    listId.value = props.lists[0].id
})

const hasStoredSecret = computed(() => Boolean(props.initialRecord?.hasSecret))
const isConfigured = computed(() => Boolean(props.initialRecord))
const busy = computed(() => props.saving || props.pushing || props.deleting)

const statusBadge = computed(() => {
  if (!props.initialRecord) {
    return {
      label: '未配置',
      cls: 'bg-fg/8 text-fg-muted',
    }
  }
  if (!props.autoPushAllowed) {
    return {
      label: '已保存配置（手动推送）',
      cls: 'bg-warning-soft text-warning-text',
    }
  }
  if (props.initialRecord.enabled) {
    return {
      label: '已启用自动推送',
      cls: 'bg-brand-soft text-brand',
    }
  }
  return {
    label: '已暂停自动推送',
    cls: 'bg-warning-soft text-warning-text',
  }
})

const lastPushedLabel = computed(() => {
  const ts = props.initialRecord?.lastPushedAt
  if (!ts)
    return null
  return formatRelativeTimestamp(ts, props.nowMs)
})

const cardPreview = computed(() =>
  buildLocalDotCardPreview({
    lists: props.lists,
    tasks: props.tasks,
    todayKey: props.todayKey,
    scope: scope.value,
    listId: scope.value === 'list'
      ? listId.value
      : undefined,
    maxItems: maxItems.value,
    titleOverride: titleOverride.value,
    now: new Date(props.nowMs),
  }),
)

const previewLines = computed(() => cardPreview.value.message.split('\n'))

function buildConfigPayload(): DotTextApiConfig | null {
  validationError.value = null
  const trimmedDeviceId = deviceId.value.trim()
  if (!/^[\w-]{4,64}$/.test(trimmedDeviceId)) {
    validationError.value = '请填写有效的 Dot. 设备序列号（4~64 位字母、数字、下划线或短横线）'
    return null
  }
  if (scope.value === 'list' && !listId.value) {
    validationError.value = '请选择要同步的待办清单'
    return null
  }

  return {
    deviceId: trimmedDeviceId,
    taskType: taskType.value,
    ...(taskKey.value.trim()
      ? {
          taskKey: taskKey.value.trim(),
        }
      : {}),
    taskAlias: '云待办',
    refreshNow: taskType.value === 'loop'
      ? refreshNow.value
      : false,
    scope: scope.value,
    ...(scope.value === 'list'
      ? { listId: listId.value }
      : {}),
    maxItems: Math.min(10, Math.max(1, Number(maxItems.value) || 5)),
    ...(titleOverride.value.trim()
      ? {
          titleOverride: titleOverride.value.trim(),
        }
      : {}),
    link: link.value.trim(),
    timeZone: timeZone.value.trim() || 'Asia/Shanghai',
  }
}

function handleSave() {
  const config = buildConfigPayload()
  if (!config)
    return

  const trimmedSecret = secretInput.value.trim()
  if (enabled.value && !hasStoredSecret.value && !trimmedSecret) {
    validationError.value = '启用前请填写 Dot. API Key'
    return
  }

  emit('save', {
    enabled: enabled.value,
    config,
    ...(trimmedSecret
      ? { secret: trimmedSecret }
      : {}),
  })
}

function handleTestPush() {
  const config = buildConfigPayload()
  if (!config)
    return

  const trimmedSecret = secretInput.value.trim()
  if (!hasStoredSecret.value && !trimmedSecret) {
    validationError.value = '测试推送前请先填写 Dot. API Key'
    return
  }

  emit('push', {
    config,
    ...(trimmedSecret
      ? { secret: trimmedSecret }
      : {}),
  })
}
</script>

<template>
  <div class="space-y-4">
    <div class="flex flex-wrap gap-2 items-center justify-between">
      <div class="flex gap-2 items-center">
        <span
          class="text-xs font-medium px-2.5 py-1 rounded-ylf-pill"
          :class="statusBadge.cls"
        >
          {{ statusBadge.label }}
        </span>
        <span
          v-if="lastPushedLabel"
          :title="lastPushedLabel.full"
          class="text-xs text-fg-muted"
        >
          上次推送：{{ lastPushedLabel.label }}
        </span>
      </div>

      <a
        href="https://dot.mindreset.tech/docs/service/open/personal/manage-device/content/settings/text_api"
        target="_blank"
        rel="noopener noreferrer"
        class="text-xs text-brand inline-flex gap-1 items-center hover:underline"
      >
        <span>Dot. Text API 文档</span>
        <span class="i-lucide-external-link size-3.5" />
      </a>
    </div>

    <div
      v-if="!encryptionConfigured"
      class="text-xs text-warning-text px-3.5 py-2.5 border border-warning/35 rounded-ylf-sm bg-warning-soft/60 flex gap-2 items-start"
    >
      <span class="i-lucide-alert-triangle mt-0.5 shrink-0 size-4" />
      <span>
        当前服务端尚未配置 <code class="text-[11px] font-mono px-1 rounded-ylf-2xs bg-surface">INTEGRATION_ENCRYPTION_KEY</code>，暂不能持久化保存 API Key；你仍可填写密钥后直接点击「测试推送」。
      </span>
    </div>

    <div
      v-if="!autoPushAllowed"
      class="text-xs text-warning-text px-3.5 py-2.5 border border-warning/35 rounded-ylf-sm bg-warning-soft/55 flex gap-2 items-start"
    >
      <span class="i-lucide-sparkles mt-0.5 shrink-0 size-4" />
      <span>
        普通用户免费支持保存配置、实时预览与手动推送{{ manualPushCooldownSeconds > 0 ? `（间隔 ${manualPushCooldownSeconds} 秒）` : '' }}；待办变更自动推送为云乐坊会员权益。
        <a
          v-if="downloadsConfig.membershipUrl"
          :href="downloadsConfig.membershipUrl"
          target="_blank"
          rel="noopener noreferrer"
          class="text-brand font-medium ml-1 inline-flex gap-0.5 items-center hover:underline"
        >
          <span>升级云乐坊会员</span>
          <span class="i-lucide-external-link size-3" />
        </a>
      </span>
    </div>

    <div
      v-if="initialRecord?.lastError"
      class="text-xs text-danger-text px-3.5 py-2.5 border border-danger/25 rounded-ylf-sm bg-danger-soft flex gap-2 items-start"
    >
      <span class="i-lucide-circle-alert mt-0.5 shrink-0 size-4" />
      <span>最近一次自动推送失败：{{ initialRecord.lastError }}</span>
    </div>

    <!-- Live E-Ink Card Preview -->
    <div class="text-[#18181b] p-3.5 border border-border rounded-ylf bg-[#f5f5f1] dark:text-[#ecece7] dark:bg-[#1e2024]">
      <div class="mb-2 flex items-center justify-between">
        <span class="text-[11px] tracking-wide opacity-65 uppercase">墨水屏实时预览</span>
        <span class="text-[11px] font-mono opacity-60">mindreset.text_api</span>
      </div>
      <div class="text-sm font-semibold">
        {{ cardPreview.title }}
      </div>
      <div class="text-xs leading-relaxed mt-1.5 space-y-0.5">
        <p v-for="(line, idx) in previewLines" :key="idx" class="truncate">
          {{ line }}
        </p>
      </div>
      <div class="text-[11px] mt-2.5 pt-2 border-t border-current/12 opacity-70 flex items-center justify-between">
        <span>{{ cardPreview.signature }}</span>
        <span v-if="link.trim()" class="i-lucide-nfc size-3.5" title="已配置 NFC 碰一碰跳转" />
      </div>
    </div>

    <!-- Form -->
    <div class="space-y-3">
      <label
        class="px-3.5 py-2.5 border border-border rounded-ylf-sm bg-bg/60 flex items-center justify-between"
        :class="autoPushAllowed ? 'cursor-pointer' : 'opacity-75 cursor-not-allowed'"
      >
        <div>
          <div class="text-sm text-fg font-medium flex gap-2 items-center">
            <span>启用待办变更自动推送</span>
            <span
              v-if="!autoPushAllowed"
              class="text-[10px] text-warning-text font-medium px-1.5 py-0.5 rounded-ylf-pill bg-warning-soft"
            >
              云乐坊会员
            </span>
          </div>
          <div class="text-xs text-fg-muted">
            Web / iOS / Android 同步待办后，由服务端自动刷新墨水屏
          </div>
        </div>
        <input
          v-model="enabled"
          type="checkbox"
          :disabled="!autoPushAllowed"
          class="accent-[var(--todo-accent)] h-4.5 w-4.5 cursor-pointer disabled:cursor-not-allowed"
        >
      </label>

      <div>
        <label for="dot-api-key" class="text-xs text-fg-muted font-medium mb-1 block">
          Dot. API Key
        </label>
        <div class="flex gap-1.5 items-center">
          <input
            id="dot-api-key"
            v-model="secretInput"
            :type="showSecret ? 'text' : 'password'"
            autocomplete="off"
            :placeholder="hasStoredSecret
              ? `已加密保存（${initialRecord?.secretHint ?? '••••'}），留空则保持不变`
              : '在 Dot. App → 更多 → API Keys 中获取'"
            class="text-sm text-fg px-3 py-2 border border-border rounded-ylf-sm bg-surface flex-1 focus:outline-none focus:border-brand"
          >
          <button
            type="button"
            :aria-label="showSecret ? '隐藏 API Key' : '显示 API Key'"
            class="text-fg-muted border border-border rounded-ylf-sm bg-surface shrink-0 grid h-9.5 w-9.5 cursor-pointer transition place-items-center hover:text-fg hover:bg-bg-soft"
            @click="showSecret = !showSecret"
          >
            <span :class="showSecret ? 'i-lucide-eye-off size-4' : 'i-lucide-eye size-4'" />
          </button>
        </div>
      </div>

      <div class="gap-3 grid grid-cols-1 sm:grid-cols-2">
        <div>
          <label for="dot-device-id" class="text-xs text-fg-muted font-medium mb-1 block">
            设备序列号（deviceId）
          </label>
          <input
            id="dot-device-id"
            v-model="deviceId"
            type="text"
            placeholder="例如 ABCD1234ABCD"
            class="text-sm text-fg font-mono px-3 py-2 border border-border rounded-ylf-sm bg-surface w-full focus:outline-none focus:border-brand"
          >
        </div>

        <div>
          <label for="dot-max-items" class="text-xs text-fg-muted font-medium mb-1 block">
            显示待办条数（1~10）
          </label>
          <select
            id="dot-max-items"
            v-model.number="maxItems"
            class="text-sm text-fg px-3 py-2 border border-border rounded-ylf-sm bg-surface w-full focus:outline-none focus:border-brand"
          >
            <option v-for="n in [3, 4, 5, 6, 8, 10]" :key="n" :value="n">
              最多 {{ n }} 条
            </option>
          </select>
        </div>
      </div>

      <div class="gap-3 grid grid-cols-1 sm:grid-cols-2">
        <div>
          <label for="dot-scope" class="text-xs text-fg-muted font-medium mb-1 block">
            同步内容范围
          </label>
          <select
            id="dot-scope"
            v-model="scope"
            class="text-sm text-fg px-3 py-2 border border-border rounded-ylf-sm bg-surface w-full focus:outline-none focus:border-brand"
          >
            <option v-for="opt in SCOPE_OPTIONS" :key="opt.value" :value="opt.value">
              {{ opt.label }}
            </option>
          </select>
        </div>

        <div v-if="scope === 'list'">
          <label for="dot-list-id" class="text-xs text-fg-muted font-medium mb-1 block">
            目标清单
          </label>
          <select
            id="dot-list-id"
            v-model="listId"
            class="text-sm text-fg px-3 py-2 border border-border rounded-ylf-sm bg-surface w-full focus:outline-none focus:border-brand"
          >
            <option v-if="!lists.length" value="" disabled>
              暂无自定义清单
            </option>
            <option v-for="item in lists" :key="item.id" :value="item.id">
              {{ item.title }}
            </option>
          </select>
        </div>
      </div>

      <div>
        <button
          type="button"
          class="text-xs text-fg-muted font-medium inline-flex gap-1 cursor-pointer items-center hover:text-fg"
          @click="advancedOpen = !advancedOpen"
        >
          <span
            class="i-lucide-chevron-right size-3.5 transition-transform"
            :class="{ 'rotate-90': advancedOpen }"
          />
          <span>高级选项（列表模式、Task Key、NFC 跳转）</span>
        </button>

        <div
          v-if="advancedOpen"
          class="mt-2.5 p-3.5 border border-border rounded-ylf bg-bg/50 space-y-3"
        >
          <div class="gap-3 grid grid-cols-1 sm:grid-cols-2">
            <div>
              <label for="dot-task-type" class="text-xs text-fg-muted font-medium mb-1 block">
                内容列表类型
              </label>
              <select
                id="dot-task-type"
                v-model="taskType"
                class="text-sm text-fg px-3 py-2 border border-border rounded-ylf-sm bg-surface w-full focus:outline-none focus:border-brand"
              >
                <option value="loop">
                  轮播列表（loop，支持立即刷屏）
                </option>
                <option value="fixed">
                  固定列表（fixed，按 Dot 定时刷新）
                </option>
              </select>
            </div>

            <div>
              <label for="dot-task-key" class="text-xs text-fg-muted font-medium mb-1 block">
                Task Key（可选）
              </label>
              <input
                id="dot-task-key"
                v-model="taskKey"
                type="text"
                placeholder="留空更新首个 Text API 项"
                class="text-sm text-fg font-mono px-3 py-2 border border-border rounded-ylf-sm bg-surface w-full focus:outline-none focus:border-brand"
              >
            </div>
          </div>

          <label
            class="flex gap-2 items-center"
            :class="taskType === 'fixed' ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'"
          >
            <input
              v-model="refreshNow"
              type="checkbox"
              :disabled="taskType === 'fixed'"
              class="accent-[var(--todo-accent)] h-4 w-4"
            >
            <span class="text-xs text-fg">
              内容变化时请求立即刷屏（`refreshNow`，仅 loop 列表生效）
            </span>
          </label>

          <div class="gap-3 grid grid-cols-1 sm:grid-cols-2">
            <div>
              <label for="dot-title-override" class="text-xs text-fg-muted font-medium mb-1 block">
                自定义卡片标题（可选）
              </label>
              <input
                id="dot-title-override"
                v-model="titleOverride"
                type="text"
                maxlength="64"
                placeholder="留空自动显示视图与待办数"
                class="text-sm text-fg px-3 py-2 border border-border rounded-ylf-sm bg-surface w-full focus:outline-none focus:border-brand"
              >
            </div>

            <div>
              <label for="dot-timezone" class="text-xs text-fg-muted font-medium mb-1 block">
                时区
              </label>
              <input
                id="dot-timezone"
                v-model="timeZone"
                type="text"
                placeholder="Asia/Shanghai"
                class="text-sm text-fg font-mono px-3 py-2 border border-border rounded-ylf-sm bg-surface w-full focus:outline-none focus:border-brand"
              >
            </div>
          </div>

          <div>
            <div class="mb-1 flex items-center justify-between">
              <label for="dot-link" class="text-xs text-fg-muted font-medium">
                NFC 碰一碰跳转链接（可选）
              </label>
              <div class="flex gap-2">
                <button
                  type="button"
                  class="text-[11px] text-brand cursor-pointer hover:underline"
                  @click="link = getDefaultWebLink()"
                >
                  网页端
                </button>
                <button
                  type="button"
                  class="text-[11px] text-brand cursor-pointer hover:underline"
                  @click="link = 'fun.yunle.todo://'"
                >
                  App Scheme
                </button>
              </div>
            </div>
            <input
              id="dot-link"
              v-model="link"
              type="text"
              placeholder="https://todo.yunle.fun 或 fun.yunle.todo://"
              class="text-sm text-fg font-mono px-3 py-2 border border-border rounded-ylf-sm bg-surface w-full focus:outline-none focus:border-brand"
            >
          </div>
        </div>
      </div>
    </div>

    <p
      v-if="validationError"
      class="text-xs text-danger-text px-3 py-2 border border-danger/25 rounded-ylf-sm bg-danger-soft"
    >
      {{ validationError }}
    </p>

    <div class="pt-2 flex flex-wrap gap-2 items-center justify-between">
      <button
        v-if="isConfigured"
        type="button"
        :disabled="busy || !isOnline"
        class="text-xs text-danger-text font-medium px-3 py-2 border border-danger/25 rounded-ylf-sm bg-danger-soft/50 inline-flex gap-1.5 cursor-pointer transition items-center hover:bg-danger-soft disabled:opacity-50 disabled:cursor-not-allowed"
        @click="emit('delete')"
      >
        <span v-if="deleting" class="i-lucide-loader-2 size-3.5 animate-spin" />
        <span v-else class="i-lucide-trash-2 size-3.5" />
        <span>移除集成</span>
      </button>
      <span v-else />

      <div class="flex gap-2 items-center">
        <button
          type="button"
          :disabled="busy || !isOnline"
          class="text-sm text-fg font-medium px-3.5 py-2 border border-border rounded-ylf-sm bg-surface inline-flex gap-1.5 cursor-pointer transition items-center hover:bg-bg-soft disabled:opacity-50 disabled:cursor-not-allowed"
          @click="handleTestPush"
        >
          <span v-if="pushing" class="i-lucide-loader-2 size-4 animate-spin" />
          <span v-else class="i-lucide-send size-4" />
          <span>{{ pushing ? '推送中…' : '测试推送' }}</span>
        </button>

        <button
          type="button"
          :disabled="busy || !isOnline || !encryptionConfigured"
          class="text-sm text-fg-onAccent font-medium px-4 py-2 rounded-ylf-sm bg-brand inline-flex gap-1.5 cursor-pointer transition items-center hover:bg-brand-hover disabled:opacity-50 disabled:cursor-not-allowed"
          @click="handleSave"
        >
          <span v-if="saving" class="i-lucide-loader-2 size-4 animate-spin" />
          <span v-else class="i-lucide-check size-4" />
          <span>{{ saving ? '保存中…' : '保存配置' }}</span>
        </button>
      </div>
    </div>
  </div>
</template>
