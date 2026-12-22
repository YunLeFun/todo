<script setup lang="ts">
import type { CompletedCleanupSummary } from './store'
import type { CompletedCleanupMode } from '@/features/sync'
import { DialogClose, DialogContent, DialogOverlay, DialogPortal, DialogRoot, DialogTitle } from 'reka-ui'
import { computed, ref, watch } from 'vue'
import { useAuth, useEntitlements } from '@/features/auth'
import { useTodoStore } from './store'

interface PresetOption {
  key: '30d' | '90d' | '365d' | 'all'
  label: string
  description: string
  mode: CompletedCleanupMode
  olderThanDays: number | null
}

const props = defineProps<{
  open: boolean
}>()

const emit = defineEmits<{
  'update:open': [value: boolean]
  'cleaned': [summary: CompletedCleanupSummary]
  'exportBackup': []
}>()

const PRESETS: PresetOption[] = [
  {
    key: '30d',
    label: '30 天前已完成',
    description: '保留近一个月的完成记录',
    mode: 'older_than_days',
    olderThanDays: 30,
  },
  {
    key: '90d',
    label: '90 天前已完成',
    description: '推荐：保留近一季度的完成记录',
    mode: 'older_than_days',
    olderThanDays: 90,
  },
  {
    key: '365d',
    label: '1 年前已完成',
    description: '保留近一年的完成记录',
    mode: 'older_than_days',
    olderThanDays: 365,
  },
  {
    key: 'all',
    label: '全部已完成',
    description: '清空所有已勾选完成的待办',
    mode: 'all',
    olderThanDays: null,
  },
]

const store = useTodoStore()
const { uid, sessionId, isAuthenticated } = useAuth()
const { entitlements } = useEntitlements()

const selectedKey = ref<PresetOption['key']>('90d')
const previewLoading = ref(false)
const previewError = ref<string | null>(null)
const previewSummary = ref<CompletedCleanupSummary | null>(null)
const cleaning = ref(false)
const executeError = ref<string | null>(null)
let requestSeq = 0

const activePreset = computed(() => PRESETS.find(item => item.key === selectedKey.value) ?? PRESETS[1])
const totalCompletedLocal = computed(() => store.tasks.filter(t => t.value.status === 'completed').length)
const quotaSummary = computed(() => {
  const ent = entitlements.value
  if (!isAuthenticated.value || !ent)
    return null
  return {
    used: ent.usage.totalLiveTasks,
    max: ent.limits.maxTasks,
    completed: Math.max(0, ent.usage.totalLiveTasks - ent.usage.activeTasks),
  }
})

const canConfirm = computed(() => (
  !cleaning.value
  && !previewLoading.value
  && !previewError.value
  && (previewSummary.value?.matchedCount ?? 0) > 0
))

async function loadPreview() {
  if (!props.open)
    return
  const seq = ++requestSeq
  previewLoading.value = true
  previewError.value = null
  executeError.value = null
  try {
    const preset = activePreset.value
    const summary = await store.previewCompletedCleanup(preset.mode, preset.olderThanDays)
    if (seq !== requestSeq)
      return
    previewSummary.value = summary
  }
  catch (error) {
    if (seq !== requestSeq)
      return
    previewSummary.value = null
    previewError.value = error instanceof Error
      ? error.message
      : '无法获取预计清理数量，请稍后重试'
  }
  finally {
    if (seq === requestSeq)
      previewLoading.value = false
  }
}

watch(
  [
    () => props.open,
    selectedKey,
    uid,
    sessionId,
    isAuthenticated,
  ],
  ([isOpen]) => {
    if (isOpen)
      void loadPreview()
    else
      requestSeq += 1
  },
  { immediate: true },
)

async function handleConfirm() {
  if (!canConfirm.value)
    return
  cleaning.value = true
  executeError.value = null
  try {
    const preset = activePreset.value
    const summary = await store.executeCompletedCleanup(preset.mode, preset.olderThanDays)
    emit('cleaned', summary)
    emit('update:open', false)
  }
  catch (error) {
    executeError.value = error instanceof Error
      ? error.message
      : '清理已完成待办失败，请稍后重试'
  }
  finally {
    cleaning.value = false
  }
}
</script>

<template>
  <DialogRoot :open="open" @update:open="val => { if (!cleaning) emit('update:open', val) }">
    <DialogPortal>
      <DialogOverlay class="bg-black/35 inset-0 fixed z-ylf-modal" />
      <DialogContent
        data-testid="cleanup-completed-dialog"
        :aria-describedby="undefined"
        class="text-sm text-fg p-5 border border-border rounded-ylf-lg bg-surface max-h-[88dvh] max-w-460px w-[calc(100vw-2rem)] shadow-panel left-1/2 top-1/2 fixed overflow-y-auto space-y-4 z-ylf-modal -translate-x-1/2 -translate-y-1/2"
      >
        <div class="flex gap-2 items-center justify-between">
          <DialogTitle class="text-base font-semibold">
            清理已完成待办
          </DialogTitle>
          <DialogClose
            :disabled="cleaning"
            aria-label="关闭"
            class="i-lucide-x text-fg-muted size-5 cursor-pointer hover:text-fg disabled:opacity-50"
          />
        </div>

        <div class="text-xs text-fg-muted px-3 py-2 rounded-ylf bg-bg-soft flex flex-wrap gap-x-3 gap-y-1 items-center tabular-nums">
          <template v-if="quotaSummary">
            <span>
              云端已用
              <strong class="text-fg">{{ quotaSummary.used }}</strong>
              <template v-if="quotaSummary.max !== null"> / {{ quotaSummary.max }}</template>
              条
            </span>
            <span>其中已完成 <strong class="text-fg">{{ quotaSummary.completed }}</strong> 条</span>
          </template>
          <template v-else>
            <span>当前本地分区共有 <strong class="text-fg">{{ totalCompletedLocal }}</strong> 条已完成待办</span>
          </template>
        </div>

        <fieldset class="space-y-2" :disabled="cleaning">
          <legend class="text-xs text-fg-muted font-medium mb-1">
            选择清理范围
          </legend>
          <label
            v-for="preset in PRESETS"
            :key="preset.key"
            :data-testid="`cleanup-preset-${preset.key}`"
            class="px-3 py-2.5 border rounded-ylf flex gap-2.5 cursor-pointer transition items-start"
            :class="selectedKey === preset.key ? 'border-brand bg-brand-soft/60' : 'border-border hover:bg-bg-soft'"
          >
            <input
              v-model="selectedKey"
              type="radio"
              name="cleanup-preset"
              :value="preset.key"
              class="mt-0.5 accent-brand"
            >
            <span class="flex-1 min-w-0">
              <span class="text-sm font-medium block">{{ preset.label }}</span>
              <span class="text-xs text-fg-muted block">{{ preset.description }}</span>
            </span>
          </label>
        </fieldset>

        <div
          data-testid="cleanup-completed-preview"
          class="text-xs px-3 py-2.5 border border-border rounded-ylf bg-bg-soft/70 space-y-1"
        >
          <div v-if="previewLoading" class="text-fg-muted flex gap-2 items-center">
            <span class="i-lucide-loader-2 size-3.5 animate-spin" />
            <span>正在统计预计清理数量…</span>
          </div>
          <div v-else-if="previewError" class="text-danger-text flex gap-2 items-center">
            <span class="i-lucide-alert-circle shrink-0 size-3.5" />
            <span>{{ previewError }}</span>
          </div>
          <template v-else-if="previewSummary">
            <p class="text-fg tabular-nums">
              预计清理 <strong>{{ previewSummary.matchedCount }}</strong> 条已完成待办
              <template v-if="previewSummary.affectedAttachmentCount > 0">
                ，以及 <strong>{{ previewSummary.affectedAttachmentCount }}</strong> 个关联云盘图片附件
              </template>
            </p>
            <p v-if="previewSummary.matchedCount === 0" class="text-fg-muted">
              当前时间范围内没有可清理的已完成待办。
            </p>
          </template>
        </div>

        <div class="text-xs text-warning-text px-3 py-2.5 rounded-ylf bg-warning-soft space-y-1.5">
          <p class="font-medium flex gap-1.5 items-center">
            <span class="i-lucide-triangle-alert shrink-0 size-3.5" />
            <span>删除前请确认</span>
          </p>
          <ul class="pl-4 list-disc space-y-0.5">
            <li v-if="isAuthenticated">
              清理结果会同步删除所有设备上的对应记录，且无法撤销。
            </li>
            <li v-else>
              将永久删除当前本地分区中符合条件的已完成待办，且无法撤销。
            </li>
            <li>关联图片附件将同步删除并释放共享云盘空间。</li>
            <li>如需留档，建议先导出备份（<strong>JSON 备份仅包含任务文本与附件元数据，不包含图片文件本身</strong>）。</li>
          </ul>
          <button
            type="button"
            class="text-xs text-warning-text font-medium pt-0.5 underline inline-flex gap-1 cursor-pointer items-center hover:opacity-80"
            @click="emit('exportBackup')"
          >
            <span class="i-lucide-download size-3.5" />
            <span>先导出 JSON 备份</span>
          </button>
        </div>

        <p v-if="executeError" class="text-xs text-danger-text">
          {{ executeError }}
        </p>

        <div class="pt-1 flex gap-2 justify-end">
          <button
            type="button"
            :disabled="cleaning"
            class="text-xs px-3 py-1.5 border border-border rounded-ylf cursor-pointer hover:bg-bg-soft disabled:opacity-50"
            @click="emit('update:open', false)"
          >
            取消
          </button>
          <button
            type="button"
            data-testid="cleanup-completed-confirm"
            :disabled="!canConfirm"
            class="text-xs text-white font-medium px-3.5 py-1.5 rounded-ylf bg-danger cursor-pointer transition disabled:opacity-50 hover:opacity-90 disabled:cursor-not-allowed"
            @click="handleConfirm"
          >
            <span v-if="cleaning" class="inline-flex gap-1.5 items-center">
              <span class="i-lucide-loader-2 size-3.5 animate-spin" />
              <span>正在清理…</span>
            </span>
            <span v-else>确认清理</span>
          </button>
        </div>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
