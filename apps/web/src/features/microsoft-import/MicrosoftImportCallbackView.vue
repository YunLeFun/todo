<script setup lang="ts">
import type { BuiltMicrosoftImportPlan } from './mapper'
import type {
  MicrosoftAttachmentSkippedItem,
  MicrosoftAttachmentSkipReason,
  MsAttachmentTarget,
  MsFetchedWorkspace,
  MsImportFetchProgress,
  MsImportFlowMode,
} from './types'
import type { ImportCommitResult, SyncOutcome } from '@/features/todos/store'
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { useRouter } from 'vue-router'
import { getMicrosoftImportConfig, getTodoConfig } from '@/config/env'
import { sharedTokenManager, useAuth, useEntitlements } from '@/features/auth'
import { GUEST_PARTITION, useTodoStore } from '@/features/todos/store'
import { fetchMicrosoftTaskAttachmentsMeta, fetchMicrosoftTodoWorkspace } from './graph-client'
import {
  buildMicrosoftImportPlan,
  loadPersistedListMapping,
  SAFE_RECORD_VALUE_BYTES,
  savePersistedListMapping,
} from './mapper'
import {
  consumePendingMsImportFlow,
  exchangeMicrosoftCode,
  MS_IMPORT_CALLBACK_PATH,
  startMicrosoftImportAuth,
} from './oauth'
import { transferMicrosoftAttachments } from './server-client'
import {
  clearMsMemoryTokens,
  getMsConnectionMetadata,
  recordMsSyncResult,
  saveMsFlashToast,
  saveMsTokens,
} from './session'
import { executeIncrementalSyncWithToken, notifyMsConnectionChanged } from './use-microsoft-sync'

type WizardPhase = 'loading' | 'preview' | 'importing' | 'done' | 'error'

const TRANSFER_BATCH_SIZE = 50
const IMAGE_EXTENSIONS = new Set([
  'png',
  'jpg',
  'jpeg',
  'webp',
  'heic',
  'gif',
])
const IMAGE_CONTENT_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/heic',
  'image/gif',
])

const SKIP_REASON_LABELS: Record<MicrosoftAttachmentSkipReason, string> = {
  non_image: '非图片文件（仅支持图片附件）',
  too_large: '单文件超过 10 MiB 上限',
  quota_exceeded: '共享云盘空间不足',
  max_per_task: '单任务超出 20 张图片上限',
  invalid_image: '图片损坏或尺寸超出限制',
  download_failed: '从微软下载或上传失败',
  permission_denied: '微软授权已过期或无权限读取',
  already_exists: '云端已存在或曾手动删除',
  membership_required: '当前账号未开通云端图片转存',
  attachments_unavailable: '当前服务端未启用图片附件存储',
  local_only: '待办仅暂存本地（未同步云端，暂未转存附件）',
}

interface MigrationReportPayload {
  format: 'yunlefun/microsoft-todo-migration-report'
  version: 1
  exportedAt: string
  targetUid: string
  summary: {
    newLists: number
    newTasks: number
    cloudConfirmed: number
    localOnly: number
    rejected: number
    skippedDuplicates: number
    filteredCompleted: number
    oversizedTasks: number
    importedAttachments: number
    skippedAttachments: number
  }
  oversizedTaskTitles: string[]
  skippedAttachments: MicrosoftAttachmentSkippedItem[]
}

const router = useRouter()
const store = useTodoStore()
const { uid, sessionId, displayName, isAuthenticated, needsReauth } = useAuth()
const { entitlements, refreshEntitlements } = useEntitlements()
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
const expectedSessionId = ref<string | null>(null)
const workspace = shallowRef<MsFetchedWorkspace | null>(null)
const selectedListIds = ref<Set<string>>(new Set())
const includeCompleted = ref(false)
const transferAttachments = ref(true)
const plan = shallowRef<BuiltMicrosoftImportPlan | null>(null)
const planToken = ref(0)
const confirming = ref(false)

const importProgress = ref({ done: 0, total: 0 })
const commitResult = ref<ImportCommitResult | null>(null)
const syncOutcome = ref<SyncOutcome | null>(null)
const syncingCloud = ref(false)
const transferringAttachments = ref(false)
const rejectedCount = ref(0)
const cloudConfirmedCount = ref(0)
const localOnlyCount = ref(0)
const syncErrorMessages = ref<string[]>([])
const importedAttachmentsCount = ref(0)
const skippedAttachments = ref<MicrosoftAttachmentSkippedItem[]>([])
const latestReport = shallowRef<MigrationReportPayload | null>(null)

let operationController: AbortController | null = new AbortController()
let ephemeralMsAccessToken: string | null = null
let isUnmounted = false

function abortOperationController() {
  operationController?.abort()
  operationController = null
}

function wipeEphemeralToken(targetUid?: string | null) {
  ephemeralMsAccessToken = null
  clearMsMemoryTokens((targetUid ?? expectedTargetUid.value) || undefined)
}

function getCurrentPartitionUid(): string {
  return uid.value || GUEST_PARTITION
}

function isTargetAccountMatched(targetUid: string | null, targetSessionId: string | null = expectedSessionId.value): boolean {
  if (!targetUid || getCurrentPartitionUid() !== targetUid)
    return false
  if (targetUid !== GUEST_PARTITION && sessionId.value !== targetSessionId)
    return false
  return true
}

function isFlowActive(targetUid: string | null, targetSessionId: string | null = expectedSessionId.value): boolean {
  return !isUnmounted && isTargetAccountMatched(targetUid, targetSessionId)
}

watch([uid, sessionId], () => {
  const targetUid = expectedTargetUid.value
  if (!targetUid)
    return
  if (phase.value === 'loading' || phase.value === 'preview' || phase.value === 'importing') {
    if (!isTargetAccountMatched(targetUid, expectedSessionId.value)) {
      abortOperationController()
      wipeEphemeralToken(targetUid)
      errorMessage.value = '检测到云乐坊账号登录状态已变更，为避免串号已中止本次搬家，请重新发起。'
      phase.value = 'error'
    }
  }
})

onBeforeUnmount(() => {
  isUnmounted = true
  abortOperationController()
  wipeEphemeralToken()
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

const recordLimitKbLabel = `${(SAFE_RECORD_VALUE_BYTES / 1000).toFixed(0)} KB（${SAFE_RECORD_VALUE_BYTES.toLocaleString()} 字节）`

const quotaPrecheck = computed(() => {
  const target = expectedTargetUid.value
  const currentPlan = plan.value
  const ent = entitlements.value
  if (!target || target === GUEST_PARTITION || !currentPlan || !ent || ent.limits.maxTasks === null)
    return null
  const maxTasks = ent.limits.maxTasks
  const usedTasks = Math.max(ent.usage.totalLiveTasks, store.tasks.length)
  const remaining = Math.max(0, maxTasks - usedTasks)
  const overflow = Math.max(0, currentPlan.newTasksCount - remaining)
  return {
    maxTasks,
    usedTasks,
    remaining,
    newTasks: currentPlan.newTasksCount,
    overflow,
  }
})

const canTransferAttachmentsToCloud = computed(() => {
  const target = expectedTargetUid.value
  if (!target || target === GUEST_PARTITION || !isAuthenticated.value || needsReauth.value)
    return false
  return Boolean(entitlements.value?.attachments.enabled && entitlements.value?.features.microsoftAttachmentImport)
})

const visibleSkippedAttachments = computed(() =>
  skippedAttachments.value.filter(item => item.reason !== 'already_exists'),
)

function isLikelyImageAttachment(name: string | undefined, contentType: string | undefined): boolean {
  const mime = (contentType || '').split(';')[0]?.trim().toLowerCase() || ''
  if (IMAGE_CONTENT_TYPES.has(mime))
    return true
  const match = /\.([a-z0-9]+)$/i.exec((name || '').trim())
  return Boolean(match && IMAGE_EXTENSIONS.has(match[1].toLowerCase()))
}

async function inspectSkippedAttachmentTargets(
  msAccessToken: string,
  targets: MsAttachmentTarget[],
  defaultImageReason: MicrosoftAttachmentSkipReason,
  signal?: AbortSignal,
): Promise<MicrosoftAttachmentSkippedItem[]> {
  if (!targets.length || signal?.aborted)
    return []
  const items: MicrosoftAttachmentSkippedItem[] = []
  let cursor = 0
  const concurrency = Math.min(4, targets.length)
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (cursor < targets.length) {
        if (signal?.aborted)
          return
        const target = targets[cursor++]
        try {
          const rawAttachments = await fetchMicrosoftTaskAttachmentsMeta(
            msAccessToken,
            target.msListId,
            target.msTaskId,
            {
              graphOrigin: config.graphOrigin,
              ...(signal
                ? { signal }
                : {}),
            },
          )
          rawAttachments.forEach((att, idx) => {
            const name = (att.name || '').trim() || `attachment-${idx + 1}`
            const contentType = typeof att.contentType === 'string' && att.contentType.trim()
              ? att.contentType.trim()
              : undefined
            const size = typeof att.size === 'number' && Number.isFinite(att.size)
              ? att.size
              : undefined
            const isFile = !att['@odata.type'] || att['@odata.type'] === '#microsoft.graph.taskFileAttachment'
            const reason: MicrosoftAttachmentSkipReason = !isFile || !isLikelyImageAttachment(name, contentType)
              ? 'non_image'
              : defaultImageReason
            items.push({
              taskId: target.targetTaskId,
              ...(target.taskTitle
                ? { taskTitle: target.taskTitle }
                : {}),
              attachmentName: name,
              ...(contentType
                ? { contentType }
                : {}),
              ...(size !== undefined
                ? { size }
                : {}),
              reason,
            })
          })
        }
        catch {
          items.push({
            taskId: target.targetTaskId,
            ...(target.taskTitle
              ? { taskTitle: target.taskTitle }
              : {}),
            attachmentName: '(任务附件)',
            reason: defaultImageReason === 'local_only'
              ? 'local_only'
              : 'download_failed',
          })
        }
      }
    }),
  )
  return items
}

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

function handleDownloadReport() {
  if (!latestReport.value || typeof window === 'undefined')
    return
  const jsonText = JSON.stringify(latestReport.value, null, 2)
  const blob = new Blob([jsonText], { type: 'application/json;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  const stamp = new Date().toISOString().slice(0, 10)
  link.href = url
  link.download = `yunle-todo-microsoft-migration-report-${stamp}.json`
  document.body.appendChild(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

async function handleConfirmImport() {
  const currentWorkspace = workspace.value
  const targetUid = expectedTargetUid.value
  const targetSessionId = expectedSessionId.value
  if (confirming.value || !currentWorkspace || !targetUid || phase.value !== 'preview')
    return

  if (!isFlowActive(targetUid, targetSessionId) || store.activeUid !== targetUid) {
    wipeEphemeralToken(targetUid)
    errorMessage.value = '当前云乐坊账号与发起搬家时的目标账号不一致，已中止搬家。'
    phase.value = 'error'
    return
  }

  confirming.value = true
  if (!operationController || operationController.signal.aborted)
    operationController = new AbortController()
  const importSignal = operationController.signal
  try {
    const latestPlan = await buildMicrosoftImportPlan(currentWorkspace, store.getAllRecords(), {
      selectedListIds: selectedListIds.value,
      includeCompleted: includeCompleted.value,
      listIdMapping: loadPersistedListMapping(targetUid),
    })
    if (!isFlowActive(targetUid, targetSessionId) || importSignal.aborted)
      return
    plan.value = latestPlan
    if (!latestPlan.items.length && !latestPlan.attachmentTargets.length)
      return

    phase.value = 'importing'
    importProgress.value = { done: 0, total: latestPlan.items.length }
    rejectedCount.value = 0
    cloudConfirmedCount.value = 0
    localOnlyCount.value = 0
    syncOutcome.value = null
    syncErrorMessages.value = []
    importedAttachmentsCount.value = 0
    skippedAttachments.value = []
    latestReport.value = null

    let result: ImportCommitResult = {
      importedLists: 0,
      importedTasks: 0,
      importedIds: [],
      skipped: 0,
      aborted: false,
    }
    if (latestPlan.items.length > 0) {
      result = await store.importRecords(latestPlan.items, {
        expectedUid: targetUid,
        expectedSessionId: targetUid === GUEST_PARTITION
          ? undefined
          : targetSessionId,
        signal: importSignal,
        onProgress: (done, total) => {
          importProgress.value = { done, total }
        },
      })
    }
    if (!isFlowActive(targetUid, targetSessionId) || importSignal.aborted)
      return
    commitResult.value = result

    if (result.importedLists > 0 || result.importedTasks > 0)
      savePersistedListMapping(targetUid, latestPlan.resolvedListMappings)

    if (result.aborted) {
      wipeEphemeralToken(targetUid)
      const savedTotal = result.importedLists + result.importedTasks
      if (result.error) {
        errorMessage.value = savedTotal > 0
          ? `${result.error}（此前已有 ${savedTotal} 条记录写入目标分区，重新发起将继续搬家剩余记录）`
          : result.error
      }
      else {
        errorMessage.value = savedTotal > 0
          ? `搬家过程中检测到账号切换，已中止。此前已有 ${savedTotal} 条记录写入目标分区，未写入的数据可重新发起继续。`
          : '搬家过程中检测到账号切换，已中止本次搬家。'
      }
      phase.value = 'error'
      return
    }

    if (result.syncPromise) {
      syncingCloud.value = true
      try {
        const outcome = await result.syncPromise
        if (!isFlowActive(targetUid, targetSessionId))
          return
        syncOutcome.value = outcome
        const recordById = new Map(store.getAllRecords().filter(r => r.deletedAt === null).map(r => [
          r.id.toLowerCase(),
          r,
        ]))
        let rejected = 0
        let confirmed = 0
        let localOnly = 0
        for (const id of result.importedIds) {
          const lowerId = id.toLowerCase()
          const status = store.lastSyncOutcomes.get(id)
          const rec = recordById.get(lowerId)
          if (status === 'rejected' || status === 'conflict' || !rec) {
            rejected += 1
          }
          else if (rec.version > 0 && !store.deferredTaskErrors.has(id)) {
            confirmed += 1
          }
          else {
            localOnly += 1
          }
        }
        rejectedCount.value = rejected
        cloudConfirmedCount.value = confirmed
        localOnlyCount.value = localOnly
        syncErrorMessages.value = store.lastSyncNotices.map(item => item.message)
      }
      finally {
        syncingCloud.value = false
      }
    }
    else {
      localOnlyCount.value = result.importedIds.length
    }

    // Handle Microsoft To Do attachments using the ephemeral access token before wiping it.
    if (latestPlan.attachmentTargets.length > 0 && ephemeralMsAccessToken && isFlowActive(targetUid, targetSessionId)) {
      transferringAttachments.value = true
      try {
        const liveTaskById = new Map(
          store.tasks.map(t => [
            t.id.toLowerCase(),
            t,
          ]),
        )
        const cloudTargets: MsAttachmentTarget[] = []
        const localTargets: MsAttachmentTarget[] = []
        for (const target of latestPlan.attachmentTargets) {
          const liveTask = liveTaskById.get(target.targetTaskId.toLowerCase())
          if (!liveTask)
            continue
          if (
            targetUid !== GUEST_PARTITION
            && liveTask.version > 0
            && !store.deferredTaskErrors.has(liveTask.id)
          ) {
            cloudTargets.push(target)
          }
          else {
            localTargets.push(target)
          }
        }

        const aggregatedSkipped: MicrosoftAttachmentSkippedItem[] = []
        let totalImportedAtt = 0

        if (cloudTargets.length > 0) {
          if (canTransferAttachmentsToCloud.value && transferAttachments.value) {
            const accessToken = await sharedTokenManager.getAccessToken({
              expectedUid: targetUid,
              expectedSessionId: targetSessionId ?? undefined,
            })
            if (!isFlowActive(targetUid, targetSessionId))
              return
            const todoConfig = getTodoConfig()
            for (let i = 0; i < cloudTargets.length; i += TRANSFER_BATCH_SIZE) {
              if (!isFlowActive(targetUid, targetSessionId))
                return
              const chunk = cloudTargets.slice(i, i + TRANSFER_BATCH_SIZE)
              try {
                const report = await transferMicrosoftAttachments(
                  todoConfig,
                  accessToken,
                  {
                    msAccessToken: ephemeralMsAccessToken,
                    items: chunk,
                  },
                  fetch,
                  operationController?.signal,
                )
                if (!isFlowActive(targetUid, targetSessionId))
                  return
                totalImportedAtt += report.importedCount
                aggregatedSkipped.push(...report.skippedItems)
              }
              catch {
                for (const failed of chunk) {
                  aggregatedSkipped.push({
                    taskId: failed.targetTaskId,
                    ...(failed.taskTitle
                      ? { taskTitle: failed.taskTitle }
                      : {}),
                    attachmentName: '(任务附件)',
                    reason: 'download_failed',
                  })
                }
              }
            }
            if (totalImportedAtt > 0 && isFlowActive(targetUid, targetSessionId)) {
              await store.syncNow()
              if (!isFlowActive(targetUid, targetSessionId))
                return
              void refreshEntitlements({ force: true })
            }
          }
          else {
            const reason: MicrosoftAttachmentSkipReason = !transferAttachments.value && canTransferAttachmentsToCloud.value
              ? 'local_only'
              : !entitlements.value?.attachments.enabled
                  ? 'attachments_unavailable'
                  : 'membership_required'
            const inspected = await inspectSkippedAttachmentTargets(
              ephemeralMsAccessToken,
              cloudTargets,
              reason,
              operationController?.signal,
            )
            if (!isFlowActive(targetUid, targetSessionId))
              return
            aggregatedSkipped.push(...inspected)
          }
        }

        if (localTargets.length > 0 && isFlowActive(targetUid, targetSessionId)) {
          const inspectedLocal = await inspectSkippedAttachmentTargets(
            ephemeralMsAccessToken,
            localTargets,
            'local_only',
            operationController?.signal,
          )
          if (!isFlowActive(targetUid, targetSessionId))
            return
          aggregatedSkipped.push(...inspectedLocal)
        }

        importedAttachmentsCount.value = totalImportedAtt
        skippedAttachments.value = aggregatedSkipped
      }
      finally {
        transferringAttachments.value = false
      }
    }

    if (!isFlowActive(targetUid, targetSessionId))
      return

    const nonDuplicateSkippedAttachments = visibleSkippedAttachments.value.length
    const finalReport: MigrationReportPayload = {
      format: 'yunlefun/microsoft-todo-migration-report',
      version: 1,
      exportedAt: new Date().toISOString(),
      targetUid,
      summary: {
        newLists: result.importedLists,
        newTasks: result.importedTasks,
        cloudConfirmed: cloudConfirmedCount.value,
        localOnly: localOnlyCount.value,
        rejected: rejectedCount.value,
        skippedDuplicates: latestPlan.skippedTasksCount + result.skipped,
        filteredCompleted: latestPlan.filteredCompletedCount,
        oversizedTasks: latestPlan.oversizedTasksCount,
        importedAttachments: importedAttachmentsCount.value,
        skippedAttachments: nonDuplicateSkippedAttachments,
      },
      oversizedTaskTitles: latestPlan.oversizedTaskTitles,
      skippedAttachments: visibleSkippedAttachments.value,
    }
    latestReport.value = finalReport

    recordMsSyncResult(targetUid, {
      syncedAt: Date.now(),
      newLists: result.importedLists,
      newTasks: result.importedTasks,
      skippedDuplicates: latestPlan.skippedTasksCount + result.skipped,
      filteredCompleted: latestPlan.filteredCompletedCount,
      oversizedTasks: latestPlan.oversizedTasksCount,
      cloudSynced: targetUid === GUEST_PARTITION || (syncOutcome.value === 'synced' && rejectedCount.value === 0 && localOnlyCount.value === 0),
      ...(importedAttachmentsCount.value > 0
        ? { importedAttachments: importedAttachmentsCount.value }
        : {}),
      ...(nonDuplicateSkippedAttachments > 0
        ? { skippedAttachments: nonDuplicateSkippedAttachments }
        : {}),
    })
    notifyMsConnectionChanged()
    wipeEphemeralToken(targetUid)
    phase.value = 'done'
  }
  catch (error) {
    if (!isFlowActive(targetUid, targetSessionId))
      return
    errorMessage.value = error instanceof Error
      ? error.message
      : '写入本地待办失败，请稍后重试（已写入部分已保留，可重新发起继续）。'
    phase.value = 'error'
  }
  finally {
    wipeEphemeralToken(targetUid)
    confirming.value = false
  }
}

async function handleRetryAuth() {
  try {
    const partitionUid = getCurrentPartitionUid()
    await startMicrosoftImportAuth(config, partitionUid, {
      mode: flowMode.value,
      includeCompleted: includeCompleted.value,
      targetSessionId: partitionUid === GUEST_PARTITION
        ? null
        : sessionId.value,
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
      throw new Error('微软回调缺少授权码或状态校验参数，请重新发起搬家。')

    if (!config.clientId)
      throw new Error('尚未配置微软应用客户端 ID（VITE_MS_TODO_CLIENT_ID）。')

    const pendingFlow = consumePendingMsImportFlow(state)
    if (!pendingFlow)
      throw new Error('微软搬家授权会话已过期或与当前页面不匹配，请重新发起。')

    const resolvedMode: MsImportFlowMode = pendingFlow.mode ?? 'preview'
    flowMode.value = resolvedMode
    includeCompleted.value = pendingFlow.includeCompleted ?? false

    const pinnedSessionId = pendingFlow.targetUid === GUEST_PARTITION
      ? null
      : sessionId.value
    if (
      pendingFlow.targetUid !== GUEST_PARTITION
      && pendingFlow.targetSessionId !== undefined
      && pendingFlow.targetSessionId !== pinnedSessionId
    ) {
      throw new Error('当前云乐坊会话与发起授权时不一致，已取消搬家以防止串号。')
    }
    if (!isFlowActive(pendingFlow.targetUid, pinnedSessionId)) {
      throw new Error('当前云乐坊账号与发起授权时不一致，已取消搬家以防止数据写入错误账号。')
    }
    expectedTargetUid.value = pendingFlow.targetUid
    expectedSessionId.value = pinnedSessionId

    const preparePartition = (async () => {
      await store.switchPartition(pendingFlow.targetUid)
      if (!isFlowActive(pendingFlow.targetUid, pinnedSessionId))
        throw new Error('检测到云乐坊账号状态已变更，已中止本次搬家。')
      if (pendingFlow.targetUid !== GUEST_PARTITION) {
        if (!isAuthenticated.value || uid.value !== pendingFlow.targetUid || sessionId.value !== pinnedSessionId) {
          throw new Error('云乐坊账号登录授权已过期或不可用，请先完成云乐坊账号登录后再搬家，以避免与云端历史记录重复。')
        }
        if (!navigator.onLine) {
          throw new Error('当前处于离线状态，无法拉取云端最新数据以完成去重校验，请恢复网络后重试。')
        }
        const [initialSync] = await Promise.all([
          store.syncNow(),
          refreshEntitlements({ force: true }),
        ])
        if (!isFlowActive(pendingFlow.targetUid, pinnedSessionId))
          throw new Error('检测到云乐坊账号状态已变更，已中止本次搬家。')
        if (initialSync !== 'synced') {
          throw new Error('无法同步云乐坊云端最新数据以完成去重校验，为避免重复导入已暂停，请稍后重试。')
        }
      }
    })()

    loadingStep.value = '正在向微软换取短时只读凭证…'
    const tokenRes = await exchangeMicrosoftCode(config, {
      code,
      redirectUri: pendingFlow.redirectUri,
      codeVerifier: pendingFlow.codeVerifier,
    })

    if (!isFlowActive(pendingFlow.targetUid, pinnedSessionId))
      return

    ephemeralMsAccessToken = tokenRes.access_token
    saveMsTokens(pendingFlow.targetUid, tokenRes)
    notifyMsConnectionChanged()

    if (!operationController || operationController.signal.aborted)
      operationController = new AbortController()

    if (resolvedMode === 'quick-sync') {
      loadingStep.value = '正在同步云乐坊数据以完成增量去重…'
      await preparePartition

      if (!isFlowActive(pendingFlow.targetUid, pinnedSessionId) || store.activeUid !== pendingFlow.targetUid)
        throw new Error('检测到云乐坊账号状态已变更，已中止本次导入。')

      const syncIncludeCompleted = pendingFlow.includeCompleted
        ?? getMsConnectionMetadata(pendingFlow.targetUid).includeCompleted
      const executed = await executeIncrementalSyncWithToken(tokenRes.access_token, {
        targetUid: pendingFlow.targetUid,
        expectedSessionId: pendingFlow.targetUid === GUEST_PARTITION
          ? undefined
          : pinnedSessionId,
        includeCompleted: syncIncludeCompleted,
        skipInitialCloudSync: true,
        graphOrigin: config.graphOrigin,
        signal: operationController.signal,
        onProgress: (text) => {
          loadingStep.value = text
        },
      })

      wipeEphemeralToken(pendingFlow.targetUid)
      if (!isFlowActive(pendingFlow.targetUid, pinnedSessionId))
        return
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
      signal: operationController.signal,
      onProgress: (progress) => {
        fetchProgress.value = progress
      },
    })

    await preparePartition

    if (!isFlowActive(pendingFlow.targetUid, pinnedSessionId) || store.activeUid !== pendingFlow.targetUid)
      throw new Error('检测到云乐坊账号状态已变更，已中止本次搬家。')

    workspace.value = fetched
    selectedListIds.value = new Set(fetched.lists.map(bundle => bundle.list.id))
    await recomputePlan()
    if (!isFlowActive(pendingFlow.targetUid, pinnedSessionId))
      return
    phase.value = 'preview'
  }
  catch (error) {
    wipeEphemeralToken()
    if (isUnmounted)
      return
    if (error instanceof Error && error.name === 'AbortError' && errorMessage.value)
      return
    errorMessage.value = error instanceof Error
      ? error.message
      : '读取微软 To Do 数据失败，请稍后重试。'
    phase.value = 'error'
  }
})
</script>

<template>
  <main class="text-fg px-4 py-8 bg-bg-soft grid place-items-center min-h-svh">
    <section class="p-6 border border-border rounded-ylf-lg bg-surface max-w-620px w-full shadow-panel sm:p-7">
      <div class="mb-5 flex gap-3 items-center">
        <span class="text-brand rounded-ylf bg-brand-soft shrink-0 grid h-10 w-10 place-items-center">
          <span v-if="phase === 'loading' || phase === 'importing' || transferringAttachments" class="i-lucide-loader-2 size-5 animate-spin" />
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
              确认从微软 To Do 搬家
            </template>
            <template v-else-if="phase === 'importing'">
              正在写入待办…
            </template>
            <template v-else-if="phase === 'done'">
              微软 To Do 搬家已完成
            </template>
            <template v-else>
              未能完成微软 To Do 搬家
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
              目标空间：{{ destinationSummary }} · 临时授权令牌已销毁
            </template>
            <template v-else>
              你可以重新发起短时授权或直接返回待办工作台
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

          <div
            v-if="quotaPrecheck"
            class="text-xs p-3 border rounded-ylf-sm space-y-1"
            :class="quotaPrecheck.overflow > 0
              ? 'border-warning/40 bg-warning-soft/65 text-fg'
              : 'border-border bg-bg/60 text-fg-muted'"
          >
            <div class="flex flex-wrap gap-2 items-center justify-between tabular-nums">
              <span class="text-fg font-medium">
                云端免费容量：已用 {{ quotaPrecheck.usedTasks }} / {{ quotaPrecheck.maxTasks }} 条（含已完成）
              </span>
              <span>
                剩余可用 <strong class="text-fg">{{ quotaPrecheck.remaining }}</strong> 条 · 本次拟迁入 <strong class="text-brand">{{ quotaPrecheck.newTasks }}</strong> 条
              </span>
            </div>
            <p v-if="quotaPrecheck.overflow > 0" class="text-[11px] text-warning-text leading-relaxed">
              预计超出云端上限 <strong>{{ quotaPrecheck.overflow }}</strong> 条：超额部分将「仅暂存本机浏览器」而暂不同步云端（不丢数据，删减旧待办或升级账号后会自动续传）。建议保持「包含已完成待办」不勾选，或取消勾选部分历史清单。
            </p>
          </div>

          <div class="text-[11px] text-fg-muted leading-relaxed p-3 border border-border rounded-ylf-sm bg-bg/50 space-y-1">
            <p>
              <strong class="text-fg font-medium">搬家边界与去重说明：</strong>
              已包含清单、待办、子步骤、截止日期、提醒、重复规则、纯文本备注、标签与参考链接；微软接口不提供「我的一天」状态、清单分组、共享成员/指派及非图片文档。同任务 ID 自动跳过，保留你在云待办已修改或删除的记录，微软侧后续变动不回溯覆盖。
            </p>
            <p v-if="plan.attachmentTargets.length > 0" class="text-fg">
              检测到 <strong>{{ plan.attachmentTargets.length }}</strong> 条任务带有微软附件：{{ canTransferAttachmentsToCloud ? '确认搬家后将自动转存图片至云端，非图片文件将记录在迁移报告中。' : '当前账号环境不会自动转存图片，完成后将为你生成未迁入附件明细报告。' }}
            </p>
          </div>

          <div class="flex flex-wrap gap-3 items-center justify-between">
            <div class="flex flex-wrap gap-x-5 gap-y-2 items-center">
              <label class="text-xs text-fg flex gap-2 cursor-pointer select-none items-center">
                <input
                  v-model="includeCompleted"
                  type="checkbox"
                  class="accent-brand rounded-ylf-2xs h-4 w-4 cursor-pointer"
                >
                <span>包含已完成待办</span>
                <span v-if="!includeCompleted && plan.filteredCompletedCount > 0" class="text-fg-muted">
                  （默认跳过，已过滤 {{ plan.filteredCompletedCount }} 条）
                </span>
              </label>

              <label
                v-if="canTransferAttachmentsToCloud && plan.attachmentTargets.length > 0"
                class="text-xs text-fg flex gap-2 cursor-pointer select-none items-center"
              >
                <input
                  v-model="transferAttachments"
                  type="checkbox"
                  class="accent-brand rounded-ylf-2xs h-4 w-4 cursor-pointer"
                >
                <span>同步转存图片附件（{{ plan.attachmentTargets.length }} 条任务）</span>
              </label>
            </div>

            <button
              type="button"
              class="text-xs text-brand font-medium cursor-pointer hover:underline"
              @click="toggleSelectAllLists"
            >
              {{ workspace && selectedListCount === workspace.lists.length ? '取消全选' : '全选清单' }}
            </button>
          </div>

          <div class="border border-border rounded-ylf bg-bg/50 max-h-260px overflow-y-auto divide-border divide-y">
            <label
              v-for="item in plan.listSummaries"
              :key="item.msListId"
              class="px-3.5 py-2.5 flex gap-3 cursor-pointer transition items-center hover:bg-bg-soft/60"
            >
              <input
                type="checkbox"
                :checked="selectedListIds.has(item.msListId)"
                class="accent-brand rounded-ylf-2xs shrink-0 h-4 w-4 cursor-pointer"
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
              <span>有 {{ plan.oversizedTasksCount }} 条待办元数据体积超过云端单条 {{ recordLimitKbLabel }} 限制，已自动排除：</span>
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
              @click="wipeEphemeralToken(); router.replace('/')"
            >
              取消并返回
            </button>
            <button
              type="button"
              :disabled="(!plan.items.length && !plan.attachmentTargets.length) || confirming"
              class="text-sm text-fg-onAccent font-medium px-4 py-2 rounded-ylf-sm bg-brand inline-flex gap-1.5 cursor-pointer transition items-center hover:bg-brand-hover disabled:opacity-45 disabled:cursor-not-allowed"
              @click="handleConfirmImport"
            >
              <span class="i-lucide-check size-4.5" />
              <span>
                {{
                  plan.items.length
                    ? `确认搬家 ${plan.items.length} 条记录`
                    : plan.attachmentTargets.length
                      ? '补录图片附件'
                      : '没有需要搬家的新记录'
                }}
              </span>
            </button>
          </div>
        </div>
      </template>

      <template v-else-if="phase === 'importing'">
        <div class="p-4 border border-border rounded-ylf bg-bg/60 space-y-2.5">
          <div class="text-xs text-fg-muted flex items-center justify-between tabular-nums">
            <span v-if="syncingCloud || store.syncing">正在上传待办到云乐坊云端（待发送 {{ store.pendingCount }} 条）…</span>
            <span v-else-if="transferringAttachments">正在转存微软图片附件至云端并生成迁移报告…</span>
            <span v-else>正在写入本地待办…</span>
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
              本次共处理 <strong class="font-semibold">{{ commitResult.importedLists }}</strong> 个新清单与
              <strong class="text-brand font-semibold">{{ commitResult.importedTasks }}</strong> 条新待办
              <template v-if="importedAttachmentsCount > 0">
                ，并转存 <strong class="text-accent-green-text font-semibold">{{ importedAttachmentsCount }}</strong> 张图片附件
              </template>
              。
            </p>
            <p v-if="commitResult.skipped > 0 || (plan && plan.skippedTasksCount > 0)" class="text-xs text-fg-muted">
              另有 {{ (plan?.skippedTasksCount ?? 0) + commitResult.skipped }} 条已存在或曾删除的记录已自动去重跳过。
            </p>

            <template v-if="expectedTargetUid && expectedTargetUid !== GUEST_PARTITION">
              <p v-if="syncingCloud || store.syncing" class="text-xs text-fg-muted flex gap-1.5 items-center">
                <span class="i-lucide-refresh-cw text-brand shrink-0 size-4 animate-spin" />
                <span>正在上传到云乐坊云端（待发送 {{ store.pendingCount }} 条）…</span>
              </p>

              <p v-else-if="transferringAttachments" class="text-xs text-fg-muted flex gap-1.5 items-center">
                <span class="i-lucide-image text-brand shrink-0 size-4 animate-pulse" />
                <span>正在转存微软图片附件至云端并生成迁移报告…</span>
              </p>

              <div v-else class="text-xs space-y-1.5">
                <p v-if="cloudConfirmedCount > 0" class="text-accent-green-text flex gap-1.5 items-center">
                  <span class="i-lucide-cloud shrink-0 size-4" />
                  <span>云端已确认同步：<strong>{{ cloudConfirmedCount }}</strong> 条记录。</span>
                </p>

                <p v-if="localOnlyCount > 0" class="text-warning-text flex gap-1.5 items-center">
                  <span class="i-lucide-hard-drive shrink-0 size-4" />
                  <span>仅暂存本机浏览器：<strong>{{ localOnlyCount }}</strong> 条记录（超额或离线暂缓，恢复名额或网络后自动上传）。</span>
                </p>

                <div
                  v-if="rejectedCount > 0 || syncOutcome === 'error' || syncOutcome === 'conflict'"
                  class="text-danger-text p-3 border border-danger/25 rounded-ylf-sm bg-danger-soft space-y-1"
                >
                  <p class="font-medium flex gap-1.5 items-center">
                    <span class="i-lucide-alert-triangle shrink-0 size-4" />
                    <span v-if="rejectedCount > 0">
                      其中 {{ rejectedCount }} 条记录未通过云端校验并已被移除。
                    </span>
                    <span v-else>
                      部分更改在同步到云端时遇到问题，本地待发送 {{ store.pendingCount }} 条。
                    </span>
                  </p>
                  <p v-for="(msg, idx) in syncErrorMessages" :key="idx" class="opacity-90">
                    · {{ msg }}
                  </p>
                </div>

                <p v-else-if="syncOutcome === 'reauth_required' || needsReauth" class="text-warning-text flex gap-1.5 items-center">
                  <span class="i-lucide-key-round shrink-0 size-4" />
                  <span>云乐坊登录授权已过期，待上传 {{ store.pendingCount }} 条更改已保存在本地，重新登录后自动同步。</span>
                </p>
              </div>
            </template>
          </div>

          <div
            v-if="visibleSkippedAttachments.length > 0"
            class="p-3.5 border border-warning/35 rounded-ylf bg-warning-soft/50 space-y-2"
          >
            <div class="flex gap-2 items-center justify-between">
              <p class="text-xs text-warning-text font-semibold flex gap-1.5 items-center">
                <span class="i-lucide-file-warning shrink-0 size-4" />
                <span>未自动迁入的微软附件明细（{{ visibleSkippedAttachments.length }} 项）</span>
              </p>
            </div>
            <ul class="text-[11px] text-fg-muted max-h-160px overflow-y-auto space-y-1">
              <li
                v-for="(item, idx) in visibleSkippedAttachments.slice(0, 30)"
                :key="`${item.taskId}-${idx}`"
                class="flex gap-2 items-baseline justify-between"
              >
                <span class="truncate">
                  <strong class="text-fg font-medium">{{ item.attachmentName }}</strong>
                  <template v-if="item.taskTitle">（{{ item.taskTitle }}）</template>
                </span>
                <span class="text-warning-text shrink-0">{{ SKIP_REASON_LABELS[item.reason] }}</span>
              </li>
              <li v-if="visibleSkippedAttachments.length > 30" class="text-fg-subtle">
                … 其余 {{ visibleSkippedAttachments.length - 30 }} 项请下载完整迁移报告查看
              </li>
            </ul>
          </div>

          <div class="flex flex-wrap gap-2.5 items-center justify-between">
            <button
              v-if="latestReport"
              type="button"
              class="text-xs text-fg font-medium px-3.5 py-2 border border-border rounded-ylf-sm bg-surface inline-flex gap-1.5 cursor-pointer transition items-center hover:bg-bg-soft"
              @click="handleDownloadReport"
            >
              <span class="i-lucide-download size-4" />
              <span>下载迁移报告 (JSON)</span>
            </button>
            <span v-else />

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
            重新授权搬家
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
