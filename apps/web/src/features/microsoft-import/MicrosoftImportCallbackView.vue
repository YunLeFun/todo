<script setup lang="ts">
import type { BuiltMicrosoftImportPlan } from './mapper'
import type { MsFetchedWorkspace, MsImportFetchProgress, MsImportFlowMode } from './types'
import type { ImportCommitResult, SyncOutcome } from '@/features/todos/store'
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { useRouter } from 'vue-router'
import { getMicrosoftImportConfig } from '@/config/env'
import { useAuth } from '@/features/auth'
import { GUEST_PARTITION, useTodoStore } from '@/features/todos/store'
import { fetchMicrosoftTodoWorkspace } from './graph-client'
import {
  buildMicrosoftImportPlan,
  loadPersistedListMapping,
  savePersistedListMapping,
} from './mapper'
import {
  consumePendingMsImportFlow,
  exchangeMicrosoftCode,
  MS_IMPORT_CALLBACK_PATH,
  startMicrosoftImportAuth,
} from './oauth'
import {
  getMsConnectionMetadata,
  recordMsSyncResult,
  saveMsFlashToast,
  saveMsTokens,
} from './session'
import { executeIncrementalSyncWithToken, notifyMsConnectionChanged } from './use-microsoft-sync'

type WizardPhase = 'loading' | 'preview' | 'importing' | 'done' | 'error'

const router = useRouter()
const store = useTodoStore()
const { uid, sessionId, displayName, isAuthenticated, needsReauth } = useAuth()
const config = getMicrosoftImportConfig()

const phase = ref<WizardPhase>('loading')
const flowMode = ref<MsImportFlowMode>('preview')
const errorMessage = ref<string | null>(null)
const loadingStep = ref('正在核对授权并准备本地分区…')
const fetchProgress = ref<MsImportFetchProgress>({
  phase: 'lists',
  completedLists: 0,
  totalLists: 0,
  completedDetails: 0,
  totalDetails: 0,
})

const expectedTargetUid = ref<string | null>(null)
const workspace = shallowRef<MsFetchedWorkspace | null>(null)
const selectedListIds = ref<Set<string>>(new Set())
const includeCompleted = ref(true)
const plan = shallowRef<BuiltMicrosoftImportPlan | null>(null)
const planToken = ref(0)
const confirming = ref(false)

const importProgress = ref({ done: 0, total: 0 })
const commitResult = ref<ImportCommitResult | null>(null)
const syncOutcome = ref<SyncOutcome | null>(null)
const syncingCloud = ref(false)
const rejectedCount = ref(0)
const syncErrorMessages = ref<string[]>([])

let fetchController: AbortController | null = null

function getCurrentPartitionUid(): string {
  return uid.value || GUEST_PARTITION
}

function isTargetAccountMatched(targetUid: string | null): boolean {
  if (!targetUid)
    return false
  return getCurrentPartitionUid() === targetUid
}

watch(uid, () => {
  const targetUid = expectedTargetUid.value
  if (!targetUid)
    return
  if (phase.value === 'loading' || phase.value === 'preview' || phase.value === 'importing') {
    if (!isTargetAccountMatched(targetUid)) {
      fetchController?.abort()
      errorMessage.value = '检测到云乐坊账号登录状态已变更，为避免串号已中止本次导入，请重新发起。'
      phase.value = 'error'
    }
  }
})

onBeforeUnmount(() => {
  fetchController?.abort()
  fetchController = null
})

const loadingProgressText = computed(() => {
  const p = fetchProgress.value
  if (p.phase === 'tasks' && p.totalLists > 0)
    return `正在拉取清单任务（${p.completedLists}/${p.totalLists}）…`
  if (p.phase === 'details' && p.totalDetails > 0)
    return `正在补充子步骤与关联链接（${p.completedDetails}/${p.totalDetails}）…`
  return loadingStep.value
})

const importProgressPercent = computed(() => {
  if (!importProgress.value.total)
    return 0
  return Math.round((importProgress.value.done / importProgress.value.total) * 100)
})

const selectedListCount = computed(() => selectedListIds.value.size)

const destinationSummary = computed(() => {
  const target = expectedTargetUid.value
  if (!target || target === GUEST_PARTITION)
    return '本地离线模式（本机浏览器）'
  const label = (uid.value === target && displayName.value)
    ? displayName.value
    : target
  if (needsReauth.value)
    return `云乐坊账号 ${label}（授权已过期，将先入本地队列）`
  return `云乐坊账号 ${label}`
})

async function recomputePlan() {
  const currentWorkspace = workspace.value
  const targetUid = expectedTargetUid.value ?? store.activeUid
  if (!currentWorkspace)
    return
  const token = ++planToken.value
  const nextPlan = await buildMicrosoftImportPlan(currentWorkspace, store.getAllRecords(), {
    selectedListIds: selectedListIds.value,
    includeCompleted: includeCompleted.value,
    listIdMapping: loadPersistedListMapping(targetUid),
  })
  if (token === planToken.value)
    plan.value = nextPlan
}

watch([selectedListIds, includeCompleted], () => {
  if (phase.value === 'preview')
    void recomputePlan()
})

function toggleListSelection(listId: string) {
  const next = new Set(selectedListIds.value)
  if (next.has(listId))
    next.delete(listId)
  else
    next.add(listId)
  selectedListIds.value = next
}

function toggleSelectAllLists() {
  const currentWorkspace = workspace.value
  if (!currentWorkspace)
    return
  if (selectedListIds.value.size === currentWorkspace.lists.length)
    selectedListIds.value = new Set()
  else
    selectedListIds.value = new Set(currentWorkspace.lists.map(item => item.list.id))
}

async function handleConfirmImport() {
  const currentWorkspace = workspace.value
  const targetUid = expectedTargetUid.value
  if (confirming.value || !currentWorkspace || !targetUid || phase.value !== 'preview')
    return

  if (!isTargetAccountMatched(targetUid) || store.activeUid !== targetUid) {
    errorMessage.value = '当前云乐坊账号与发起导入时的目标账号不一致，已中止导入。'
    phase.value = 'error'
    return
  }

  confirming.value = true
  try {
    const latestPlan = await buildMicrosoftImportPlan(currentWorkspace, store.getAllRecords(), {
      selectedListIds: selectedListIds.value,
      includeCompleted: includeCompleted.value,
      listIdMapping: loadPersistedListMapping(targetUid),
    })
    plan.value = latestPlan
    if (!latestPlan.items.length)
      return

    phase.value = 'importing'
    importProgress.value = { done: 0, total: latestPlan.items.length }
    rejectedCount.value = 0
    syncOutcome.value = null
    syncErrorMessages.value = []

    const result = await store.importRecords(latestPlan.items, {
      expectedUid: targetUid,
      onProgress: (done, total) => {
        importProgress.value = { done, total }
      },
    })
    commitResult.value = result

    if (result.importedLists > 0 || result.importedTasks > 0)
      savePersistedListMapping(targetUid, latestPlan.resolvedListMappings)

    if (result.aborted) {
      const savedTotal = result.importedLists + result.importedTasks
      if (result.error) {
        errorMessage.value = savedTotal > 0
          ? `${result.error}（此前已有 ${savedTotal} 条记录写入目标分区，重新发起将继续导入剩余记录）`
          : result.error
      }
      else {
        errorMessage.value = savedTotal > 0
          ? `导入过程中检测到账号切换，已中止。此前已有 ${savedTotal} 条记录写入目标分区，未写入的数据可重新发起继续导入。`
          : '导入过程中检测到账号切换，已中止本次导入。'
      }
      phase.value = 'error'
      return
    }

    phase.value = 'done'

    if (result.syncPromise) {
      syncingCloud.value = true
      try {
        const outcome = await result.syncPromise
        syncOutcome.value = outcome
        const currentIds = new Set(store.getAllRecords().filter(r => r.deletedAt === null).map(r => r.id))
        const outcomeRejected = result.importedIds.filter((id) => {
          const status = store.lastSyncOutcomes.get(id)
          return status === 'rejected' || status === 'conflict' || !currentIds.has(id)
        }).length
        rejectedCount.value = outcomeRejected
        syncErrorMessages.value = store.lastSyncNotices.map(item => item.message)
      }
      finally {
        syncingCloud.value = false
      }
    }

    recordMsSyncResult(targetUid, {
      syncedAt: Date.now(),
      newLists: result.importedLists,
      newTasks: result.importedTasks,
      skippedDuplicates: latestPlan.skippedTasksCount + result.skipped,
      filteredCompleted: latestPlan.filteredCompletedCount,
      oversizedTasks: latestPlan.oversizedTasksCount,
      cloudSynced: targetUid === GUEST_PARTITION || (syncOutcome.value === 'synced' && rejectedCount.value === 0),
    })
    notifyMsConnectionChanged()
  }
  catch (error) {
    errorMessage.value = error instanceof Error
      ? error.message
      : '写入本地待办失败，请稍后重试（已写入部分已保留，可重新发起继续）。'
    phase.value = 'error'
  }
  finally {
    confirming.value = false
  }
}

async function handleRetryAuth() {
  try {
    await startMicrosoftImportAuth(config, getCurrentPartitionUid(), {
      mode: flowMode.value,
      includeCompleted: includeCompleted.value,
    })
  }
  catch (error) {
    errorMessage.value = error instanceof Error
      ? error.message
      : '无法重新发起微软授权。'
  }
}

onMounted(async () => {
  const params = new URLSearchParams(window.location.search)
  window.history.replaceState({}, '', MS_IMPORT_CALLBACK_PATH)

  try {
    const oauthError = params.get('error')
    if (oauthError) {
      if (oauthError === 'access_denied')
        throw new Error('已取消微软账号授权，未修改任何待办数据。')
      const description = params.get('error_description') || oauthError
      throw new Error(`微软授权未完成：${description}`)
    }

    const code = params.get('code') || ''
    const state = params.get('state') || ''
    if (!code || !state)
      throw new Error('微软回调缺少授权码或状态校验参数，请重新发起导入。')

    if (!config.clientId)
      throw new Error('尚未配置微软应用客户端 ID（VITE_MS_TODO_CLIENT_ID）。')

    const pendingFlow = consumePendingMsImportFlow(state)
    if (!pendingFlow)
      throw new Error('微软导入授权会话已过期或与当前页面不匹配，请重新发起导入。')

    const resolvedMode: MsImportFlowMode = pendingFlow.mode ?? 'preview'
    flowMode.value = resolvedMode
    includeCompleted.value = pendingFlow.includeCompleted ?? (resolvedMode === 'preview')

    if (!isTargetAccountMatched(pendingFlow.targetUid)) {
      throw new Error('当前云乐坊账号与发起授权时不一致，已取消导入以防止数据写入错误账号。')
    }
    expectedTargetUid.value = pendingFlow.targetUid

    const preparePartition = (async () => {
      await store.switchPartition(pendingFlow.targetUid)
      if (pendingFlow.targetUid !== GUEST_PARTITION) {
        if (!isAuthenticated.value || uid.value !== pendingFlow.targetUid) {
          throw new Error('云乐坊账号登录授权已过期或不可用，请先完成云乐坊账号登录后再导入，以避免与云端历史记录重复。')
        }
        if (!navigator.onLine) {
          throw new Error('当前处于离线状态，无法拉取云端最新数据以完成去重校验，请恢复网络后重试。')
        }
        const initialSync = await store.syncNow()
        if (initialSync !== 'synced') {
          throw new Error('无法同步云乐坊云端最新数据以完成去重校验，为避免重复导入已暂停，请稍后重试。')
        }
      }
    })()

    loadingStep.value = '正在向微软换取授权凭证…'
    const tokenRes = await exchangeMicrosoftCode(config, {
      code,
      redirectUri: pendingFlow.redirectUri,
      codeVerifier: pendingFlow.codeVerifier,
    })

    if (!isTargetAccountMatched(pendingFlow.targetUid))
      throw new Error('检测到云乐坊账号状态已变更，已中止本次导入。')

    saveMsTokens(pendingFlow.targetUid, tokenRes)
    notifyMsConnectionChanged()

    fetchController = new AbortController()

    if (resolvedMode === 'quick-sync') {
      loadingStep.value = '正在同步云乐坊数据以完成增量去重…'
      await preparePartition

      if (!isTargetAccountMatched(pendingFlow.targetUid) || store.activeUid !== pendingFlow.targetUid)
        throw new Error('检测到云乐坊账号状态已变更，已中止本次同步。')

      const syncIncludeCompleted = pendingFlow.includeCompleted
        ?? getMsConnectionMetadata(pendingFlow.targetUid).includeCompleted
      const executed = await executeIncrementalSyncWithToken(tokenRes.access_token, {
        targetUid: pendingFlow.targetUid,
        expectedSessionId: pendingFlow.targetUid === GUEST_PARTITION
          ? undefined
          : sessionId.value,
        includeCompleted: syncIncludeCompleted,
        skipInitialCloudSync: true,
        graphOrigin: config.graphOrigin,
        signal: fetchController.signal,
        onProgress: (text) => {
          loadingStep.value = text
        },
      })

      saveMsFlashToast({
        ...executed.toast,
        createdAt: Date.now(),
        targetUid: pendingFlow.targetUid,
      })
      await router.replace('/')
      return
    }

    loadingStep.value = '正在读取微软 To Do 清单与任务…'
    const fetched = await fetchMicrosoftTodoWorkspace(tokenRes.access_token, {
      graphOrigin: config.graphOrigin,
      signal: fetchController.signal,
      onProgress: (progress) => {
        fetchProgress.value = progress
      },
    })

    await preparePartition

    if (!isTargetAccountMatched(pendingFlow.targetUid) || store.activeUid !== pendingFlow.targetUid)
      throw new Error('检测到云乐坊账号状态已变更，已中止本次导入。')

    workspace.value = fetched
    selectedListIds.value = new Set(fetched.lists.map(bundle => bundle.list.id))
    await recomputePlan()
    phase.value = 'preview'
  }
  catch (error) {
    if (error instanceof Error && error.name === 'AbortError' && errorMessage.value)
      return
    errorMessage.value = error instanceof Error
      ? error.message
      : '读取微软 To Do 数据失败，请稍后重试。'
    phase.value = 'error'
  }
  finally {
    fetchController = null
  }
})
</script>

<template>
  <main class="text-fg px-4 py-8 bg-bg grid place-items-center min-h-svh">
    <section class="p-6 border border-border rounded-ylf-lg bg-surface max-w-600px w-full shadow-panel sm:p-7">
      <div class="mb-5 flex gap-3 items-center">
        <span class="text-brand rounded-ylf bg-brand-soft shrink-0 grid h-10 w-10 place-items-center">
          <span v-if="phase === 'loading' || phase === 'importing'" class="i-lucide-loader-2 size-5 animate-spin" />
          <span v-else-if="phase === 'error'" class="i-lucide-alert-circle text-danger size-5" />
          <span v-else-if="phase === 'done'" class="i-lucide-check text-accent-green-text size-5" />
          <span v-else class="i-lucide-cloud-download size-5" />
        </span>

        <div class="min-w-0">
          <h1 class="text-base text-fg font-heading font-semibold">
            <template v-if="phase === 'loading'">
              正在读取微软 To Do…
            </template>
            <template v-else-if="phase === 'preview'">
              确认导入微软 To Do 数据
            </template>
            <template v-else-if="phase === 'importing'">
              正在写入待办…
            </template>
            <template v-else-if="phase === 'done'">
              微软 To Do 迁移已处理
            </template>
            <template v-else>
              未能完成微软 To Do 导入
            </template>
          </h1>
          <p class="text-xs text-fg-muted mt-0.5">
            <template v-if="phase === 'loading'">
              {{ loadingProgressText }}
            </template>
            <template v-else-if="phase === 'preview'">
              目标空间：{{ destinationSummary }}
            </template>
            <template v-else-if="phase === 'importing'">
              正在写入本地数据库（{{ importProgress.done }}/{{ importProgress.total }}），请勿关闭页面
            </template>
            <template v-else-if="phase === 'done'">
              目标空间：{{ destinationSummary }}
            </template>
            <template v-else>
              你可以重新发起微软授权或直接返回待办工作台
            </template>
          </p>
        </div>
      </div>

      <template v-if="phase === 'loading'">
        <div class="p-4 border border-border rounded-ylf bg-bg/60 space-y-2">
          <div class="text-xs text-fg-muted flex items-center justify-between">
            <span>{{ loadingProgressText }}</span>
            <span v-if="fetchProgress.totalLists > 0" class="tabular-nums">
              {{ fetchProgress.completedLists }}/{{ fetchProgress.totalLists }} 清单
            </span>
          </div>
          <div class="rounded-ylf-pill bg-bg-soft h-1.5 w-full overflow-hidden">
            <div
              class="rounded-ylf-pill bg-brand h-full transition-all duration-200"
              :style="{
                width: fetchProgress.phase === 'details' && fetchProgress.totalDetails > 0
                  ? `${Math.round((fetchProgress.completedDetails / fetchProgress.totalDetails) * 100)}%`
                  : fetchProgress.totalLists > 0
                    ? `${Math.round((fetchProgress.completedLists / fetchProgress.totalLists) * 100)}%`
                    : '25%',
              }"
            />
          </div>
        </div>
      </template>

      <template v-else-if="phase === 'preview' && plan">
        <div class="space-y-4">
          <div class="gap-2.5 grid grid-cols-3">
            <div class="px-3 py-2.5 border border-border rounded-ylf bg-bg/60">
              <span class="text-[11px] text-fg-muted block">新增清单</span>
              <span class="text-lg text-fg font-semibold tabular-nums">{{ plan.newListsCount }}</span>
            </div>
            <div class="px-3 py-2.5 border border-border rounded-ylf bg-bg/60">
              <span class="text-[11px] text-fg-muted block">新增待办</span>
              <span class="text-lg text-brand font-semibold tabular-nums">{{ plan.newTasksCount }}</span>
            </div>
            <div class="px-3 py-2.5 border border-border rounded-ylf bg-bg/60">
              <span class="text-[11px] text-fg-muted block">自动跳过重复</span>
              <span class="text-lg text-fg-muted font-semibold tabular-nums">{{ plan.skippedTasksCount }}</span>
            </div>
          </div>

          <div class="flex items-center justify-between">
            <label class="text-xs text-fg flex gap-2 cursor-pointer select-none items-center">
              <input
                v-model="includeCompleted"
                type="checkbox"
                class="accent-brand rounded h-4 w-4 cursor-pointer"
              >
              <span>包含已完成待办</span>
              <span v-if="!includeCompleted && plan.filteredCompletedCount > 0" class="text-fg-muted">
                （已过滤 {{ plan.filteredCompletedCount }} 条）
              </span>
            </label>

            <button
              type="button"
              class="text-xs text-brand font-medium cursor-pointer hover:underline"
              @click="toggleSelectAllLists"
            >
              {{ workspace && selectedListCount === workspace.lists.length ? '取消全选' : '全选清单' }}
            </button>
          </div>

          <div class="border border-border rounded-ylf bg-bg/50 max-h-280px overflow-y-auto divide-border divide-y">
            <label
              v-for="item in plan.listSummaries"
              :key="item.msListId"
              class="px-3.5 py-2.5 flex gap-3 cursor-pointer transition items-center hover:bg-bg-soft/60"
            >
              <input
                type="checkbox"
                :checked="selectedListIds.has(item.msListId)"
                class="accent-brand rounded shrink-0 h-4 w-4 cursor-pointer"
                @change="toggleListSelection(item.msListId)"
              >
              <div class="flex-1 min-w-0">
                <div class="flex flex-wrap gap-1.5 items-center">
                  <span class="text-sm text-fg font-medium truncate">{{ item.title }}</span>
                  <span
                    v-if="item.isDefaultInbox"
                    class="text-[10px] text-brand px-1.5 py-0.5 rounded-ylf-pill bg-brand-soft shrink-0"
                  >
                    并入收集箱
                  </span>
                  <span
                    v-else-if="item.reusedExistingList"
                    class="text-[10px] text-fg-muted px-1.5 py-0.5 rounded-ylf-pill bg-bg-soft shrink-0"
                  >
                    复用已有清单
                  </span>
                  <span
                    v-if="item.ambiguousTitleMatch"
                    class="text-[10px] text-warning-text px-1.5 py-0.5 rounded-ylf-pill bg-warning-soft shrink-0"
                  >
                    存在同名清单，已选首条
                  </span>
                </div>
                <p class="text-[11px] text-fg-muted mt-0.5 tabular-nums">
                  未完成 {{ item.activeTasks }} · 已完成 {{ item.completedTasks }}
                  <template v-if="item.skippedDuplicates > 0">
                    · 已跳过 {{ item.skippedDuplicates }} 条重复
                  </template>
                </p>
              </div>
              <span class="text-xs text-fg-muted font-medium shrink-0 tabular-nums">
                +{{ selectedListIds.has(item.msListId) ? item.newTasks : 0 }}
              </span>
            </label>

            <p v-if="!plan.listSummaries.length" class="text-xs text-fg-muted p-4 text-center">
              该微软账号下暂未读取到任何待办清单。
            </p>
          </div>

          <div
            v-if="plan.oversizedTasksCount > 0"
            class="text-xs text-warning-text p-3 border border-warning/35 rounded-ylf-sm bg-warning-soft/60 space-y-1"
          >
            <p class="font-medium flex gap-1.5 items-center">
              <span class="i-lucide-alert-triangle shrink-0 size-4" />
              <span>有 {{ plan.oversizedTasksCount }} 条待办元数据体积超过云端单条 64KB 限制，已自动排除：</span>
            </p>
            <p class="text-fg-muted truncate">
              {{ plan.oversizedTaskTitles.slice(0, 3).join('、') }}{{ plan.oversizedTaskTitles.length > 3 ? ' 等' : '' }}
            </p>
          </div>

          <div class="pt-1 flex gap-2.5 items-center justify-end">
            <button
              type="button"
              :disabled="confirming"
              class="text-sm text-fg-muted font-medium px-4 py-2 border border-border rounded-ylf-sm bg-surface cursor-pointer transition hover:text-fg hover:bg-bg-soft disabled:opacity-45"
              @click="router.replace('/')"
            >
              取消并返回
            </button>
            <button
              type="button"
              :disabled="!plan.items.length || confirming"
              class="text-sm text-fg-onAccent font-medium px-4 py-2 rounded-ylf-sm bg-brand inline-flex gap-1.5 cursor-pointer transition items-center hover:bg-brand-hover disabled:opacity-45 disabled:cursor-not-allowed"
              @click="handleConfirmImport"
            >
              <span class="i-lucide-check size-4.5" />
              <span>{{ plan.items.length ? `确认导入 ${plan.items.length} 条记录` : '没有需要导入的新记录' }}</span>
            </button>
          </div>
        </div>
      </template>

      <template v-else-if="phase === 'importing'">
        <div class="p-4 border border-border rounded-ylf bg-bg/60 space-y-2">
          <div class="text-xs text-fg-muted flex items-center justify-between tabular-nums">
            <span>正在写入本地待办…</span>
            <span>{{ importProgress.done }} / {{ importProgress.total }}（{{ importProgressPercent }}%）</span>
          </div>
          <div class="rounded-ylf-pill bg-bg-soft h-2 w-full overflow-hidden">
            <div
              class="rounded-ylf-pill bg-brand h-full transition-all duration-150"
              :style="{ width: `${importProgressPercent}%` }"
            />
          </div>
        </div>
      </template>

      <template v-else-if="phase === 'done' && commitResult">
        <div class="space-y-4">
          <div class="text-sm p-4 border border-border rounded-ylf bg-bg/60 space-y-2.5">
            <p class="text-fg">
              本地已保存 <strong class="font-semibold">{{ commitResult.importedLists }}</strong> 个清单与
              <strong class="text-brand font-semibold">{{ commitResult.importedTasks }}</strong> 条待办。
            </p>
            <p v-if="commitResult.skipped > 0" class="text-xs text-fg-muted">
              另有 {{ commitResult.skipped }} 条已存在的记录被自动跳过。
            </p>

            <template v-if="expectedTargetUid && expectedTargetUid !== GUEST_PARTITION">
              <p v-if="syncingCloud || store.syncing" class="text-xs text-fg-muted flex gap-1.5 items-center">
                <span class="i-lucide-refresh-cw text-brand shrink-0 size-4 animate-spin" />
                <span>正在上传到云乐坊云端（待发送 {{ store.pendingCount }} 条）…</span>
              </p>

              <div
                v-else-if="rejectedCount > 0 || syncOutcome === 'error' || syncOutcome === 'conflict'"
                class="text-xs text-danger-text p-3 border border-danger/25 rounded-ylf-sm bg-danger-soft space-y-1"
              >
                <p class="font-medium flex gap-1.5 items-center">
                  <span class="i-lucide-alert-triangle shrink-0 size-4" />
                  <span v-if="rejectedCount > 0">
                    其中 {{ rejectedCount }} 条记录未通过云端校验并已被移除（本地保留 {{ Math.max(0, commitResult.importedIds.length - rejectedCount) }} 条）。
                  </span>
                  <span v-else>
                    部分更改在同步到云端时遇到问题，本地待发送 {{ store.pendingCount }} 条。
                  </span>
                </p>
                <p v-for="(msg, idx) in syncErrorMessages" :key="idx" class="opacity-90">
                  · {{ msg }}
                </p>
              </div>

              <p v-else-if="syncOutcome === 'reauth_required' || needsReauth" class="text-xs text-warning-text flex gap-1.5 items-center">
                <span class="i-lucide-key-round shrink-0 size-4" />
                <span>云乐坊登录授权已过期，待上传 {{ store.pendingCount }} 条更改已保存在本地，重新登录后自动同步。</span>
              </p>

              <p v-else-if="syncOutcome === 'offline' || store.pendingCount > 0" class="text-xs text-fg-muted flex gap-1.5 items-center">
                <span class="i-lucide-clock text-warning-text shrink-0 size-4" />
                <span>当前待上传 {{ store.pendingCount }} 条变更，恢复连接后将在工作台自动同步。</span>
              </p>

              <p v-else-if="syncOutcome === 'synced'" class="text-xs text-accent-green-text flex gap-1.5 items-center">
                <span class="i-lucide-cloud shrink-0 size-4" />
                <span>云端已确认同步完成（共确认 {{ commitResult.importedIds.length }} 条记录）。</span>
              </p>
            </template>
          </div>

          <div class="flex justify-end">
            <button
              type="button"
              class="text-sm text-fg-onAccent font-medium px-4 py-2.5 rounded-ylf-sm bg-brand inline-flex gap-1.5 cursor-pointer transition items-center hover:bg-brand-hover"
              @click="router.replace('/')"
            >
              <span>进入待办工作台</span>
              <span class="i-lucide-arrow-right size-4.5" />
            </button>
          </div>
        </div>
      </template>

      <template v-else>
        <p v-if="errorMessage" class="text-sm text-danger-text mb-5 px-3.5 py-2.5 border border-danger/25 rounded-ylf-sm bg-danger-soft">
          {{ errorMessage }}
        </p>

        <div class="flex gap-2.5 items-center">
          <button
            v-if="config.clientId"
            type="button"
            class="text-sm text-fg-onAccent font-medium px-4 py-2.5 rounded-ylf-sm bg-brand inline-flex flex-1 gap-1.5 cursor-pointer transition items-center justify-center hover:bg-brand-hover"
            @click="handleRetryAuth"
          >
            <span class="i-lucide-refresh-cw size-4.5" />
            重新授权导入
          </button>
          <button
            type="button"
            class="text-sm text-fg font-medium px-4 py-2.5 border border-border rounded-ylf-sm bg-surface inline-flex cursor-pointer transition items-center justify-center hover:bg-bg-soft"
            @click="router.replace('/')"
          >
            返回待办
          </button>
        </div>
      </template>
    </section>
  </main>
</template>
