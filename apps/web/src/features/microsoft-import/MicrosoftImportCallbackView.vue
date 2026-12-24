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
import type { ImportMutationItem } from '@/features/sync'
import type { ImportCommitResult, SyncOutcome } from '@/features/todos/store'
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { useRouter } from 'vue-router'
import { getMicrosoftImportConfig, getTodoConfig } from '@/config/env'
import { sharedTokenManager, useAuth, useEntitlements } from '@/features/auth'
import { createTodoApiClient } from '@/features/sync'
import { GUEST_PARTITION, useTodoStore } from '@/features/todos/store'
import { fetchMicrosoftTaskAttachmentsMeta, fetchMicrosoftTodoWorkspace } from './graph-client'
import {
  buildMicrosoftImportPlan,
  loadPersistedListMapping,
  MS_TODO_UUID_NAMESPACE,
  SAFE_RECORD_VALUE_BYTES,
  savePersistedListMapping,
  uuidv5,
} from './mapper'
import {
  consumePendingMsImportFlow,
  exchangeMicrosoftCode,
  MS_IMPORT_CALLBACK_PATH,
  startMicrosoftImportAuth,
} from './oauth'
import { repairMicrosoftTimestamps, transferMicrosoftAttachments } from './server-client'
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
const REPAIR_LIST_BATCH_SIZE = 200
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
    repairedTasks: number
    reimportedDeletedTasks?: number
    cloudConfirmed: number
    localOnly: number
    rejected: number
    skippedDuplicates: number
    skippedDeletedTasks?: number
    filteredCompleted: number
    oversizedTasks: number
    importedAttachments: number
    skippedAttachments: number
  }
  oversizedTaskTitles: string[]
  skippedAttachments: MicrosoftAttachmentSkippedItem[]
  timestampRepairError?: string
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
const reimportDeleted = ref(false)
const transferAttachments = ref(true)
const repairTimestamps = ref(true)
const plan = shallowRef<BuiltMicrosoftImportPlan | null>(null)
const planToken = ref(0)
const recomputingPlan = ref(false)
const confirming = ref(false)

const importProgress = ref({ done: 0, total: 0 })
const commitResult = ref<ImportCommitResult | null>(null)
const syncOutcome = ref<SyncOutcome | null>(null)
const syncingCloud = ref(false)
const transferringAttachments = ref(false)
const repairingTimestamps = ref(false)
const repairedTasksCount = ref(0)
const timestampRepairError = ref<string | null>(null)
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

const showBoundaryDetails = ref(false)

function formatCount(value: number): string {
  return value.toLocaleString('zh-CN')
}

function formatDeletedTargetLabel(tasks: number, lists: number): string {
  if (tasks > 0 && lists > 0)
    return `${formatCount(tasks)} 条待办与 ${formatCount(lists)} 个空清单`
  if (tasks > 0)
    return `${formatCount(tasks)} 条待办`
  if (lists > 0)
    return `${formatCount(lists)} 个空清单`
  return '0 项'
}

const hasReimportableDeleted = computed(() =>
  Boolean(plan.value && (plan.value.deletedTasksCount > 0 || plan.value.deletedListsCount > 0)),
)

const skippedDeletedLabel = computed(() =>
  plan.value
    ? formatDeletedTargetLabel(plan.value.skippedDeletedTasksCount, plan.value.skippedDeletedListsCount)
    : '0 项',
)

const reimportedDeletedLabel = computed(() =>
  plan.value
    ? formatDeletedTargetLabel(plan.value.reimportedDeletedTasksCount, plan.value.reimportedDeletedListsCount)
    : '0 项',
)

const deletedTotalCount = computed(() =>
  plan.value
    ? plan.value.deletedTasksCount + plan.value.deletedListsCount
    : 0,
)

const quotaPrecheck = computed(() => {
  const target = expectedTargetUid.value
  const currentPlan = plan.value
  const ent = entitlements.value
  if (!target || target === GUEST_PARTITION || !currentPlan || !ent || ent.limits.maxTasks === null)
    return null
  const maxTasks = ent.limits.maxTasks
  const usedTasks = Math.max(ent.usage.totalLiveTasks, store.tasks.length)
  const remaining = Math.max(0, maxTasks - usedTasks)
  const fittingNew = Math.min(currentPlan.newTasksCount, remaining)
  const overflow = Math.max(0, currentPlan.newTasksCount - remaining)
  const totalForBar = Math.max(maxTasks, usedTasks + currentPlan.newTasksCount, 1)
  return {
    maxTasks,
    usedTasks,
    newTasks: currentPlan.newTasksCount,
    overflow,
    usedPercent: Math.min(100, (usedTasks / totalForBar) * 100),
    fittingPercent: Math.min(100, (fittingNew / totalForBar) * 100),
    overflowPercent: Math.min(100, (overflow / totalForBar) * 100),
    remainingAfter: Math.max(0, remaining - currentPlan.newTasksCount),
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
  recomputingPlan.value = true
  try {
    const nextPlan = await buildMicrosoftImportPlan(currentWorkspace, store.getAllRecords(), {
      selectedListIds: selectedListIds.value,
      includeCompleted: includeCompleted.value,
      reimportDeleted: reimportDeleted.value,
      listIdMapping: loadPersistedListMapping(targetUid),
    })
    if (token === planToken.value)
      plan.value = nextPlan
  }
  finally {
    if (token === planToken.value)
      recomputingPlan.value = false
  }
}

watch([selectedListIds, includeCompleted, reimportDeleted], () => {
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
      reimportDeleted: reimportDeleted.value,
      listIdMapping: loadPersistedListMapping(targetUid),
    })
    if (!isFlowActive(targetUid, targetSessionId) || importSignal.aborted)
      return
    plan.value = latestPlan
    const canRepair = repairTimestamps.value && latestPlan.repairTargets.length > 0
    if (!latestPlan.items.length && !latestPlan.attachmentTargets.length && !canRepair)
      return

    phase.value = 'importing'
    importProgress.value = { done: 0, total: latestPlan.items.length }
    rejectedCount.value = 0
    cloudConfirmedCount.value = 0
    localOnlyCount.value = 0
    repairedTasksCount.value = 0
    timestampRepairError.value = null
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
    let skippedDeletedAtApply = 0

    const useCloudImportApi = targetUid !== GUEST_PARTITION
      && isAuthenticated.value
      && !needsReauth.value
      && (typeof navigator === 'undefined' || navigator.onLine !== false)

    if (latestPlan.items.length > 0 && useCloudImportApi) {
      const todoConfig = getTodoConfig()
      const apiClient = createTodoApiClient({
        apiOrigin: todoConfig.apiOrigin,
        tokenManager: sharedTokenManager,
      })
      const encoder = new TextEncoder()
      const orderedItems = [
        ...latestPlan.items.filter(i => i.kind === 'list'),
        ...latestPlan.items.filter(i => i.kind === 'task'),
      ]
      const itemById = new Map(orderedItems.map(i => [
        i.id.toLowerCase(),
        i,
      ]))
      const mutations: ImportMutationItem[] = []
      for (const item of orderedItems) {
        const mutationId = await uuidv5(MS_TODO_UUID_NAMESPACE, `ms-todo:web-import:${targetUid}:${item.id.toLowerCase()}`)
        mutations.push({
          mutationId,
          id: item.id.toLowerCase(),
          kind: item.kind,
          version: 0,
          value: item.value,
          ...(item.createdAt !== undefined
            ? { createdAt: item.createdAt }
            : {}),
          ...(item.updatedAt !== undefined
            ? { updatedAt: item.updatedAt }
            : {}),
        })
      }

      const batches: ImportMutationItem[][] = []
      let currentBatch: ImportMutationItem[] = []
      let currentBytes = 2
      for (const m of mutations) {
        const itemBytes = encoder.encode(JSON.stringify(m)).byteLength + 1
        if (currentBatch.length >= 50 || (currentBatch.length > 0 && currentBytes + itemBytes > 85_000)) {
          batches.push(currentBatch)
          currentBatch = []
          currentBytes = 2
        }
        currentBatch.push(m)
        currentBytes += itemBytes
      }
      if (currentBatch.length > 0)
        batches.push(currentBatch)

      let importedLists = 0
      let importedTasks = 0
      let skipped = 0
      let rejected = 0
      const importedIds: string[] = []
      const overflowItems: typeof latestPlan.items = []
      let processed = 0
      syncingCloud.value = true
      try {
        for (const batch of batches) {
          if (!isFlowActive(targetUid, targetSessionId) || importSignal.aborted)
            return
          const res = await apiClient.importApply(batch, targetUid, targetSessionId ?? undefined)
          for (const entry of res.items) {
            const orig = itemById.get(entry.id.toLowerCase())
            if (entry.status === 'created') {
              importedIds.push(entry.id.toLowerCase())
              if (orig?.kind === 'list')
                importedLists += 1
              else
                importedTasks += 1
            }
            else if (entry.status === 'existing') {
              skipped += 1
            }
            else if (entry.status === 'deleted') {
              skipped += 1
              if (orig?.kind === 'task')
                skippedDeletedAtApply += 1
            }
            else if (entry.status === 'limit_exceeded' && orig) {
              overflowItems.push(orig)
            }
            else {
              rejected += 1
            }
          }
          processed += batch.length
          importProgress.value = { done: processed, total: orderedItems.length }
        }
        result = {
          importedLists,
          importedTasks,
          importedIds,
          skipped,
          aborted: false,
        }
        cloudConfirmedCount.value = importedIds.length
        rejectedCount.value = rejected
        if (overflowItems.length > 0) {
          const localOverflow = await store.importRecords(overflowItems, {
            expectedUid: targetUid,
            expectedSessionId: targetSessionId,
            signal: importSignal,
          })
          result.importedLists += localOverflow.importedLists
          result.importedTasks += localOverflow.importedTasks
          result.importedIds.push(...localOverflow.importedIds)
          localOnlyCount.value = localOverflow.importedIds.length
          if (localOverflow.syncPromise)
            void localOverflow.syncPromise.catch(() => {})
        }
        if (importedLists > 0 || importedTasks > 0) {
          savePersistedListMapping(targetUid, latestPlan.resolvedListMappings)
          const outcome = await store.syncNow()
          if (!isFlowActive(targetUid, targetSessionId))
            return
          syncOutcome.value = outcome
        }
        else {
          syncOutcome.value = 'synced'
        }
      }
      finally {
        syncingCloud.value = false
      }
    }
    else if (latestPlan.items.length > 0) {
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

    if (!useCloudImportApi && (result.importedLists > 0 || result.importedTasks > 0))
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

    if (!useCloudImportApi && result.syncPromise) {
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
    else if (!useCloudImportApi) {
      localOnlyCount.value = result.importedIds.length
    }

    // Losslessly backfill missing createdAt (and updatedAt for untouched version=1 tasks).
    let timestampRepairCompleted = !canRepair
    if (canRepair && isFlowActive(targetUid, targetSessionId)) {
      repairingTimestamps.value = true
      try {
        if (targetUid === GUEST_PARTITION) {
          repairedTasksCount.value = await store.repairLocalRecordTimestamps(
            latestPlan.repairTargets.map(t => ({
              id: t.targetTaskId,
              createdAt: t.createdAt,
              updatedAt: t.updatedAt,
              repairUpdatedAt: t.repairUpdatedAt,
            })),
          )
          timestampRepairCompleted = true
        }
        else if (ephemeralMsAccessToken && isAuthenticated.value && !needsReauth.value) {
          const uniqueMsListIds = [
            ...new Set(latestPlan.repairTargets.map(t => t.msListId)),
          ]
          for (let i = 0; i < uniqueMsListIds.length; i += REPAIR_LIST_BATCH_SIZE) {
            if (!isFlowActive(targetUid, targetSessionId) || importSignal.aborted)
              return
            const accessToken = await sharedTokenManager.getAccessToken({
              expectedUid: targetUid,
              expectedSessionId: targetSessionId ?? undefined,
            })
            if (!isFlowActive(targetUid, targetSessionId) || importSignal.aborted)
              return
            const listChunk = uniqueMsListIds.slice(i, i + REPAIR_LIST_BATCH_SIZE)
            const report = await repairMicrosoftTimestamps(
              getTodoConfig(),
              accessToken,
              {
                msAccessToken: ephemeralMsAccessToken,
                msListIds: listChunk,
              },
              fetch,
              operationController?.signal,
            )
            if (!isFlowActive(targetUid, targetSessionId) || importSignal.aborted)
              return
            repairedTasksCount.value += report.repairedCount
          }
          timestampRepairCompleted = true
        }
        else {
          timestampRepairError.value = needsReauth.value || !isAuthenticated.value
            ? '云乐坊账号登录授权已过期，未能补齐历史时间，请重新登录后重试（已导入的待办已保留）。'
            : '微软短时只读凭证已失效，未能补齐历史时间，请重新授权后重试（已导入的待办已保留）。'
        }
      }
      catch (error) {
        if (importSignal.aborted || !isFlowActive(targetUid, targetSessionId))
          return
        timestampRepairError.value = error instanceof Error && error.message.trim()
          ? error.message.trim()
          : '历史创建/修改时间补齐失败，请稍后重试（已导入的待办已保留）。'
      }
      finally {
        if (
          targetUid !== GUEST_PARTITION
          && repairedTasksCount.value > 0
          && isFlowActive(targetUid, targetSessionId)
          && !importSignal.aborted
        ) {
          try {
            const pullOutcome = await store.syncNow()
            if (isFlowActive(targetUid, targetSessionId))
              syncOutcome.value = pullOutcome
          }
          catch {
            if (isFlowActive(targetUid, targetSessionId))
              syncOutcome.value = 'error'
          }
        }
        repairingTimestamps.value = false
      }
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
              try {
                const attSyncOutcome = await store.syncNow()
                if (!isFlowActive(targetUid, targetSessionId))
                  return
                syncOutcome.value = attSyncOutcome
              }
              catch {
                if (!isFlowActive(targetUid, targetSessionId))
                  return
                syncOutcome.value = 'error'
              }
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

    const reimportedTaskIdSet = new Set(latestPlan.reimportedDeletedTaskIds.map(id => id.toLowerCase()))
    const actualReimportedDeletedTasks = result.importedIds.reduce(
      (acc, id) => acc + (reimportedTaskIdSet.has(id.toLowerCase())
        ? 1
        : 0),
      0,
    )

    const nonDuplicateSkippedAttachments = visibleSkippedAttachments.value.length
    const finalReport: MigrationReportPayload = {
      format: 'yunlefun/microsoft-todo-migration-report',
      version: 1,
      exportedAt: new Date().toISOString(),
      targetUid,
      summary: {
        newLists: result.importedLists,
        newTasks: result.importedTasks,
        repairedTasks: repairedTasksCount.value,
        reimportedDeletedTasks: actualReimportedDeletedTasks,
        cloudConfirmed: cloudConfirmedCount.value,
        localOnly: localOnlyCount.value,
        rejected: rejectedCount.value,
        skippedDuplicates: latestPlan.skippedTasksCount + result.skipped,
        skippedDeletedTasks: latestPlan.skippedDeletedTasksCount + skippedDeletedAtApply,
        filteredCompleted: latestPlan.filteredCompletedCount,
        oversizedTasks: latestPlan.oversizedTasksCount,
        importedAttachments: importedAttachmentsCount.value,
        skippedAttachments: nonDuplicateSkippedAttachments,
      },
      oversizedTaskTitles: latestPlan.oversizedTaskTitles,
      skippedAttachments: visibleSkippedAttachments.value,
      ...(timestampRepairError.value
        ? { timestampRepairError: timestampRepairError.value }
        : {}),
    }
    latestReport.value = finalReport

    const cloudSynced = targetUid === GUEST_PARTITION
      ? (timestampRepairCompleted && !timestampRepairError.value)
      : (
          timestampRepairCompleted
          && !timestampRepairError.value
          && rejectedCount.value === 0
          && localOnlyCount.value === 0
          && (
            syncOutcome.value === 'synced'
            || (
              syncOutcome.value === null
              && latestPlan.items.length === 0
              && repairedTasksCount.value === 0
              && importedAttachmentsCount.value === 0
            )
          )
        )

    recordMsSyncResult(targetUid, {
      syncedAt: Date.now(),
      newLists: result.importedLists,
      newTasks: result.importedTasks,
      ...(repairedTasksCount.value > 0
        ? { repairedTasks: repairedTasksCount.value }
        : {}),
      skippedDuplicates: latestPlan.skippedTasksCount + result.skipped,
      filteredCompleted: latestPlan.filteredCompletedCount,
      oversizedTasks: latestPlan.oversizedTasksCount,
      cloudSynced,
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
    if (phase.value !== 'preview')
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
  <main class="text-fg px-4 py-8 bg-bg-soft flex items-start justify-center min-h-svh sm:py-12 sm:items-center">
    <section class="border border-border rounded-ylf-lg bg-surface max-w-660px w-full shadow-panel overflow-hidden">
      <!-- Header -->
      <header class="px-6 pb-5 pt-7 sm:px-8">
        <div class="text-xs text-fg-muted mb-3 flex gap-2 items-center">
          <span class="font-medium inline-flex gap-1.5 items-center">
            <span class="i-lucide-cloud-download text-brand size-3.5" />
            <span>Microsoft To Do</span>
          </span>
          <span class="i-lucide-arrow-right text-fg-subtle size-3" />
          <span class="inline-flex gap-1.5 items-center">
            <span
              v-if="phase === 'loading' || phase === 'importing' || transferringAttachments"
              class="i-lucide-loader-2 text-brand size-3.5 animate-spin"
            />
            <span
              v-else-if="phase === 'error'"
              class="i-lucide-alert-circle text-danger size-3.5"
            />
            <span
              v-else-if="phase === 'done'"
              class="i-lucide-check-circle-2 text-accent-green-text size-3.5"
            />
            <span v-else class="i-lucide-check-square text-fg size-3.5" />
            <span class="text-fg font-medium">云待办</span>
          </span>
        </div>

        <h1 class="text-xl text-fg tracking-tight font-heading font-semibold">
          <template v-if="phase === 'loading'">
            正在读取微软 To Do
          </template>
          <template v-else-if="phase === 'preview'">
            确认搬家内容
          </template>
          <template v-else-if="phase === 'importing'">
            正在写入待办
          </template>
          <template v-else-if="phase === 'done'">
            搬家已完成
          </template>
          <template v-else>
            未能完成微软 To Do 搬家
          </template>
        </h1>

        <p class="text-[13px] text-fg-muted mt-1">
          <template v-if="phase === 'loading'">
            {{ loadingProgressText }}
          </template>
          <template v-else-if="phase === 'preview'">
            目标空间：{{ destinationSummary }}
          </template>
          <template v-else-if="phase === 'importing'">
            <template v-if="importProgress.total === 0">
              <template v-if="repairingTimestamps">
                正在无损补齐历史创建/修改时间，请保持页面开启
              </template>
              <template v-else-if="transferringAttachments">
                正在转存微软图片附件至云端，请保持页面开启
              </template>
              <template v-else>
                正在处理微软 To Do 同步任务，请保持页面开启
              </template>
            </template>
            <template v-else>
              正在写入本地数据库（{{ importProgress.done }} / {{ importProgress.total }}），请保持页面开启
            </template>
          </template>
          <template v-else-if="phase === 'done'">
            目标空间：{{ destinationSummary }} · 临时授权令牌已销毁
          </template>
          <template v-else>
            你可以重新发起短时授权，或直接返回待办工作台
          </template>
        </p>
      </header>

      <!-- Loading -->
      <template v-if="phase === 'loading'">
        <div class="px-6 py-6 border-t border-border space-y-3 sm:px-8">
          <div class="text-[13px] text-fg-muted flex items-center justify-between">
            <span>{{ loadingProgressText }}</span>
            <span v-if="fetchProgress.totalLists > 0" class="tabular-nums">
              {{ fetchProgress.completedLists }} / {{ fetchProgress.totalLists }} 清单
            </span>
          </div>
          <div class="rounded-full bg-fg/8 h-1.5 w-full overflow-hidden">
            <div
              class="rounded-full bg-brand h-full transition-[width] duration-200 ease-out"
              :style="{
                width: fetchProgress.phase === 'details' && fetchProgress.totalDetails > 0
                  ? `${Math.round((fetchProgress.completedDetails / fetchProgress.totalDetails) * 100)}%`
                  : fetchProgress.totalLists > 0
                    ? `${Math.round((fetchProgress.completedLists / fetchProgress.totalLists) * 100)}%`
                    : '24%',
              }"
            />
          </div>
        </div>
      </template>

      <!-- Preview -->
      <template v-else-if="phase === 'preview' && plan">
        <!-- Flat hairline summary strip -->
        <div
          class="border-y border-border grid divide-border divide-x"
          :class="plan.repairTargets.length > 0 ? 'grid-cols-2 sm:grid-cols-4' : 'grid-cols-3'"
        >
          <div class="px-5 py-4 sm:px-8">
            <div class="text-2xl text-fg leading-none tracking-tight font-semibold tabular-nums">
              {{ formatCount(plan.newListsCount) }}
            </div>
            <div class="text-xs text-fg-muted mt-1.5">
              新增清单
            </div>
          </div>
          <div class="px-5 py-4 sm:px-8">
            <div
              class="text-2xl leading-none tracking-tight font-semibold tabular-nums"
              :class="plan.newTasksCount > 0 ? 'text-brand' : 'text-fg'"
            >
              {{ formatCount(plan.newTasksCount) }}
            </div>
            <div class="text-xs text-fg-muted mt-1.5">
              新增待办
            </div>
          </div>
          <div v-if="plan.repairTargets.length > 0" class="px-5 py-4 sm:px-8">
            <div class="text-2xl text-accent-green-text leading-none tracking-tight font-semibold tabular-nums">
              {{ formatCount(plan.repairTargets.length) }}
            </div>
            <div class="text-xs text-fg-muted mt-1.5">
              可补齐时间
            </div>
          </div>
          <div class="px-5 py-4 sm:px-8">
            <div class="text-2xl text-fg-muted leading-none tracking-tight font-semibold tabular-nums">
              {{ formatCount(plan.skippedTasksCount) }}
            </div>
            <div class="text-xs text-fg-muted mt-1.5">
              <template v-if="plan.skippedDeletedTasksCount > 0 && plan.skippedExistingTasksCount === 0">
                曾删除已跳过
              </template>
              <template v-else-if="plan.skippedDeletedTasksCount > 0 && plan.skippedExistingTasksCount > 0">
                跳过重复 / 已删
              </template>
              <template v-else>
                自动跳过重复
              </template>
            </div>
          </div>
        </div>

        <!-- Apple storage-style segmented capacity bar -->
        <div v-if="quotaPrecheck" class="px-6 py-4 border-b border-border space-y-2 sm:px-8">
          <div class="text-[13px] flex flex-wrap gap-x-4 gap-y-1 items-baseline justify-between tabular-nums">
            <span class="text-fg font-medium">
              云端容量
              <span class="text-fg-muted font-normal ml-1.5">
                已用 {{ formatCount(quotaPrecheck.usedTasks) }} / {{ formatCount(quotaPrecheck.maxTasks) }} 条
              </span>
            </span>
            <span v-if="quotaPrecheck.overflow > 0" class="text-warning-text font-medium inline-flex gap-1.5 items-center">
              <span class="rounded-full bg-warning h-1.5 w-1.5" />
              超出上限 {{ formatCount(quotaPrecheck.overflow) }} 条
            </span>
            <span v-else class="text-fg-muted">
              迁入后剩余 {{ formatCount(quotaPrecheck.remainingAfter) }} 条
            </span>
          </div>

          <div class="rounded-full bg-fg/8 flex h-1.5 w-full overflow-hidden">
            <div
              v-if="quotaPrecheck.usedPercent > 0"
              class="bg-fg/35 h-full transition-[width] duration-200 ease-out"
              :style="{ width: `${quotaPrecheck.usedPercent}%` }"
            />
            <div
              v-if="quotaPrecheck.fittingPercent > 0"
              class="bg-brand h-full transition-[width] duration-200 ease-out"
              :style="{ width: `${quotaPrecheck.fittingPercent}%` }"
            />
            <div
              v-if="quotaPrecheck.overflowPercent > 0"
              class="bg-warning h-full transition-[width] duration-200 ease-out"
              :style="{ width: `${quotaPrecheck.overflowPercent}%` }"
            />
          </div>

          <div class="text-xs text-fg-muted flex flex-wrap gap-x-4 gap-y-1 items-center justify-between">
            <div class="flex flex-wrap gap-x-3.5 gap-y-1 items-center tabular-nums">
              <span class="inline-flex gap-1.5 items-center">
                <span class="rounded-full bg-fg/35 h-2 w-2" />
                已有 {{ formatCount(quotaPrecheck.usedTasks) }}
              </span>
              <span class="inline-flex gap-1.5 items-center">
                <span class="rounded-full bg-brand h-2 w-2" />
                拟迁入 {{ formatCount(quotaPrecheck.newTasks) }}
              </span>
              <span v-if="quotaPrecheck.overflow > 0" class="text-warning-text inline-flex gap-1.5 items-center">
                <span class="rounded-full bg-warning h-2 w-2" />
                超额暂存 {{ formatCount(quotaPrecheck.overflow) }}
              </span>
            </div>
          </div>

          <p v-if="quotaPrecheck.overflow > 0" class="text-xs text-fg-muted leading-relaxed">
            超出部分将暂存本机浏览器且不丢失；取消勾选部分历史清单或清理已完成待办后即可全量同步。
          </p>
        </div>

        <!-- Re-import previously deleted tasks or empty lists callout -->
        <div
          v-if="hasReimportableDeleted"
          data-testid="ms_import.reimport_deleted_banner"
          class="px-6 py-3.5 border-b border-border bg-bg-soft/60 flex flex-wrap gap-3 items-center justify-between sm:px-8"
        >
          <template v-if="!reimportDeleted && (plan.skippedDeletedTasksCount > 0 || plan.skippedDeletedListsCount > 0)">
            <div class="flex flex-1 gap-2.5 min-w-0 items-start">
              <span class="i-lucide-rotate-ccw text-warning-text mt-0.5 shrink-0 size-4" />
              <div class="text-[13px] min-w-0 space-y-0.5">
                <p class="text-fg font-medium">
                  检测到 {{ skippedDeletedLabel }}（此前曾导入后被删除），默认已跳过。
                </p>
                <p class="text-xs text-fg-muted leading-relaxed">
                  若你清空了云待办并希望重新迁入，可开启重新导入。
                </p>
              </div>
            </div>
            <button
              type="button"
              :disabled="confirming"
              data-testid="ms_import.reimport_deleted_action"
              class="text-xs text-brand font-medium px-3 py-1.5 border border-brand/30 rounded-ylf-sm bg-surface shrink-0 cursor-pointer transition-colors hover:bg-brand/8 disabled:opacity-45 disabled:cursor-not-allowed"
              @click="reimportDeleted = true"
            >
              重新导入已删除（{{ skippedDeletedLabel }}）
            </button>
          </template>
          <template v-else-if="reimportDeleted">
            <div class="flex flex-1 gap-2 min-w-0 items-center">
              <span class="i-lucide-check-circle-2 text-accent-green-text shrink-0 size-4" />
              <p class="text-[13px] text-fg leading-snug">
                已开启重新导入：本次将重新迁入 <strong class="font-semibold tabular-nums">{{ reimportedDeletedLabel }}</strong>（已有记录仍会自动去重）。
              </p>
            </div>
            <button
              type="button"
              :disabled="confirming"
              data-testid="ms_import.reimport_deleted_action"
              class="text-xs text-fg-muted font-medium shrink-0 cursor-pointer transition-colors hover:text-fg disabled:opacity-45 hover:underline disabled:cursor-not-allowed"
              @click="reimportDeleted = false"
            >
              恢复默认跳过
            </button>
          </template>
        </div>

        <!-- Core list selection section -->
        <div class="px-6 py-5 space-y-3.5 sm:px-8">
          <div class="flex flex-wrap gap-x-4 gap-y-2 items-center justify-between">
            <div class="text-[13px] flex gap-2 items-baseline">
              <h2 class="text-fg font-semibold">
                选择清单
              </h2>
              <span v-if="workspace" class="text-fg-muted tabular-nums">
                已选 {{ selectedListCount }} / {{ workspace.lists.length }}
              </span>
            </div>

            <div class="flex flex-wrap gap-x-4 gap-y-1.5 items-center">
              <label class="text-[13px] text-fg flex gap-1.5 cursor-pointer select-none items-center">
                <input
                  v-model="includeCompleted"
                  type="checkbox"
                  :disabled="confirming"
                  class="accent-brand rounded-ylf-2xs h-3.5 w-3.5 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
                >
                <span>包含已完成</span>
                <span v-if="!includeCompleted && plan.filteredCompletedCount > 0" class="text-fg-muted tabular-nums">
                  ({{ formatCount(plan.filteredCompletedCount) }} 已跳过)
                </span>
              </label>

              <label
                v-if="hasReimportableDeleted"
                class="text-[13px] text-fg flex gap-1.5 cursor-pointer select-none items-center"
              >
                <input
                  v-model="reimportDeleted"
                  type="checkbox"
                  :disabled="confirming"
                  data-testid="ms_import.reimport_deleted_toggle"
                  class="accent-brand rounded-ylf-2xs h-3.5 w-3.5 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
                >
                <span>重新导入已删除（{{ formatCount(deletedTotalCount) }}）</span>
              </label>

              <label
                v-if="plan.repairTargets.length > 0"
                class="text-[13px] text-fg flex gap-1.5 cursor-pointer select-none items-center"
              >
                <input
                  v-model="repairTimestamps"
                  type="checkbox"
                  :disabled="confirming"
                  class="accent-brand rounded-ylf-2xs h-3.5 w-3.5 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
                >
                <span>补齐历史时间（{{ formatCount(plan.repairTargets.length) }}）</span>
              </label>

              <label
                v-if="canTransferAttachmentsToCloud && plan.attachmentTargets.length > 0"
                class="text-[13px] text-fg flex gap-1.5 cursor-pointer select-none items-center"
              >
                <input
                  v-model="transferAttachments"
                  type="checkbox"
                  :disabled="confirming"
                  class="accent-brand rounded-ylf-2xs h-3.5 w-3.5 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
                >
                <span>转存图片（{{ formatCount(plan.attachmentTargets.length) }}）</span>
              </label>

              <button
                type="button"
                :disabled="confirming"
                class="text-[13px] text-brand font-medium cursor-pointer transition-colors hover:text-brand-hover disabled:opacity-45 disabled:cursor-not-allowed"
                @click="toggleSelectAllLists"
              >
                {{ workspace && selectedListCount === workspace.lists.length ? '取消全选' : '全选' }}
              </button>
            </div>
          </div>

          <div class="border border-border rounded-ylf bg-bg-soft/40 max-h-280px overflow-y-auto divide-border/75 divide-y dark:bg-bg/30">
            <label
              v-for="item in plan.listSummaries"
              :key="item.msListId"
              class="px-4 py-3 flex gap-3 cursor-pointer transition-colors items-center hover:bg-bg-soft/80"
            >
              <input
                type="checkbox"
                :checked="selectedListIds.has(item.msListId)"
                :disabled="confirming"
                class="accent-brand rounded-ylf-2xs shrink-0 h-4 w-4 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
                @change="toggleListSelection(item.msListId)"
              >
              <div class="flex-1 min-w-0">
                <div class="text-sm text-fg font-medium truncate">
                  {{ item.title }}
                </div>
                <p class="text-xs text-fg-muted mt-0.5 tabular-nums">
                  未完成 {{ formatCount(item.activeTasks) }} · 已完成 {{ formatCount(item.completedTasks) }}
                  <template v-if="item.skippedExistingDuplicates > 0">
                    · 跳过 {{ formatCount(item.skippedExistingDuplicates) }} 重复
                  </template>
                  <template v-if="item.skippedDeletedTasks > 0">
                    · 跳过 {{ formatCount(item.skippedDeletedTasks) }} 已删
                  </template>
                  <template v-if="item.reimportedDeletedTasks > 0">
                    · 含 {{ formatCount(item.reimportedDeletedTasks) }} 重导
                  </template>
                  <template v-if="item.skippedDeletedList">
                    · 空清单曾删除已跳过
                  </template>
                  <template v-if="item.reimportedDeletedList">
                    · 重建曾删除空清单
                  </template>
                  <template v-if="item.isDefaultInbox">
                    · 并入收集箱
                  </template>
                  <template v-else-if="item.reusedExistingList">
                    · 复用已有清单
                  </template>
                  <span v-if="item.ambiguousTitleMatch" class="text-warning-text">
                    · 同名清单，已选首条
                  </span>
                </p>
              </div>
              <span
                class="text-[13px] font-medium shrink-0 tabular-nums"
                :class="selectedListIds.has(item.msListId) && item.newTasks > 0 ? 'text-fg' : 'text-fg-subtle'"
              >
                +{{ formatCount(selectedListIds.has(item.msListId) ? item.newTasks : 0) }}
              </span>
            </label>

            <p v-if="!plan.listSummaries.length" class="text-[13px] text-fg-muted p-6 text-center">
              该微软账号下暂未读取到任何待办清单。
            </p>
          </div>

          <p v-if="plan.attachmentTargets.length > 0" class="text-xs text-fg-muted flex gap-1.5 items-start">
            <span class="i-lucide-paperclip mt-0.5 shrink-0 size-3.5" />
            <span>
              检测到 {{ formatCount(plan.attachmentTargets.length) }} 条任务包含附件：{{ canTransferAttachmentsToCloud ? '确认后将自动转存图片至云端，非图片文件将记录在迁移报告中。' : '当前环境不自动转存图片，完成后将提供未迁入附件明细报告。' }}
            </span>
          </p>

          <p v-if="plan.oversizedTasksCount > 0" class="text-xs text-warning-text flex gap-1.5 items-start">
            <span class="i-lucide-alert-triangle mt-0.5 shrink-0 size-3.5" />
            <span>
              有 {{ formatCount(plan.oversizedTasksCount) }} 条任务体积超出单条 {{ recordLimitKbLabel }} 限制已自动排除（{{ plan.oversizedTaskTitles.slice(0, 3).join('、') }}{{ plan.oversizedTaskTitles.length > 3 ? ' 等' : '' }}）。
            </span>
          </p>

          <!-- Progressive disclosure for boundary & dedupe rules -->
          <div class="pt-1">
            <button
              type="button"
              :aria-expanded="showBoundaryDetails"
              class="text-xs text-fg-muted inline-flex gap-1 cursor-pointer transition-colors items-center hover:text-fg"
              @click="showBoundaryDetails = !showBoundaryDetails"
            >
              <span
                class="i-lucide-chevron-right size-3.5 transition-transform duration-150 ease-out"
                :class="{ 'rotate-90': showBoundaryDetails }"
              />
              <span>迁入范围与去重规则</span>
            </button>

            <dl
              v-if="showBoundaryDetails"
              class="text-xs mt-2.5 pl-4 border-l border-border gap-x-4 gap-y-2 grid grid-cols-[auto_1fr]"
            >
              <dt class="text-fg font-medium whitespace-nowrap">
                包含内容
              </dt>
              <dd class="text-fg-muted leading-relaxed">
                清单、待办、子步骤、截止日期、提醒、重复规则、纯文本备注、标签与参考链接
              </dd>
              <dt class="text-fg font-medium whitespace-nowrap">
                暂不包含
              </dt>
              <dd class="text-fg-muted leading-relaxed">
                「我的一天」状态、清单分组、共享成员与指派、非图片文档
              </dd>
              <dt class="text-fg font-medium whitespace-nowrap">
                去重策略
              </dt>
              <dd class="text-fg-muted leading-relaxed">
                已有记录自动跳过并保留云待办侧改动；曾删除的记录默认跳过，可勾选「重新导入已删除」重新迁入
              </dd>
            </dl>
          </div>
        </div>

        <!-- Sheet footer -->
        <footer class="px-6 py-4 border-t border-border bg-bg-soft/50 flex flex-wrap gap-3 items-center justify-end sm:px-8">
          <button
            type="button"
            :disabled="confirming"
            class="text-[13px] text-fg-muted font-medium px-4 py-2 border border-border rounded-ylf-sm bg-surface cursor-pointer transition-colors hover:text-fg hover:bg-bg-soft disabled:opacity-45"
            @click="wipeEphemeralToken(); router.replace('/')"
          >
            取消
          </button>
          <button
            type="button"
            :disabled="(!plan.items.length && !plan.attachmentTargets.length && !(repairTimestamps && plan.repairTargets.length > 0)) || confirming || recomputingPlan"
            class="text-[13px] text-fg-onAccent font-medium px-4.5 py-2 rounded-ylf-sm bg-brand inline-flex gap-1.5 cursor-pointer transition-colors items-center hover:bg-brand-hover disabled:opacity-45 disabled:cursor-not-allowed"
            @click="handleConfirmImport"
          >
            <span>
              {{
                plan.items.length
                  ? `确认搬家 ${formatCount(plan.items.length)} 条记录`
                  : (repairTimestamps && plan.repairTargets.length > 0)
                    ? `无损补齐 ${formatCount(plan.repairTargets.length)} 条历史时间`
                    : plan.attachmentTargets.length
                      ? '补录图片附件'
                      : '没有可搬家的新记录'
              }}
            </span>
          </button>
        </footer>
      </template>

      <!-- Importing -->
      <template v-else-if="phase === 'importing'">
        <div class="px-6 py-6 border-t border-border space-y-3 sm:px-8">
          <div class="text-[13px] text-fg-muted flex items-center justify-between tabular-nums">
            <span v-if="syncingCloud || store.syncing">正在上传待办到云端（待发送 {{ formatCount(store.pendingCount) }} 条）…</span>
            <span v-else-if="repairingTimestamps">正在无损补齐历史创建/修改时间…</span>
            <span v-else-if="transferringAttachments">正在转存微软图片附件至云端并生成报告…</span>
            <span v-else>正在写入本地待办…</span>
            <span>{{ formatCount(importProgress.done) }} / {{ formatCount(importProgress.total) }}（{{ importProgressPercent }}%）</span>
          </div>
          <div class="rounded-full bg-fg/8 h-1.5 w-full overflow-hidden">
            <div
              class="rounded-full bg-brand h-full transition-[width] duration-150 ease-out"
              :style="{ width: `${importProgressPercent}%` }"
            />
          </div>
        </div>
      </template>

      <!-- Done -->
      <template v-else-if="phase === 'done' && commitResult">
        <div class="px-6 py-5 border-t border-border space-y-4 sm:px-8">
          <div class="space-y-2">
            <p class="text-sm text-fg leading-relaxed">
              已迁入 <strong class="font-semibold tabular-nums">{{ formatCount(commitResult.importedLists) }}</strong> 个清单与
              <strong class="text-brand font-semibold tabular-nums">{{ formatCount(commitResult.importedTasks) }}</strong> 条待办
              <template v-if="repairedTasksCount > 0">
                ，并补齐 <strong class="text-accent-green-text font-semibold tabular-nums">{{ formatCount(repairedTasksCount) }}</strong> 条历史时间
              </template>
              <template v-if="importedAttachmentsCount > 0">
                ，并转存 <strong class="text-accent-green-text font-semibold tabular-nums">{{ formatCount(importedAttachmentsCount) }}</strong> 张图片附件
              </template>
              。
            </p>
            <p v-if="commitResult.skipped > 0 || (plan && plan.skippedTasksCount > 0)" class="text-[13px] text-fg-muted">
              <template v-if="commitResult.skipped === 0 && plan && plan.skippedDeletedTasksCount > 0 && plan.skippedExistingTasksCount === 0">
                另有 {{ formatCount(plan.skippedDeletedTasksCount) }} 条曾删除的记录已自动跳过（如需重新迁入，可再次进入预览页勾选「重新导入已删除」）。
              </template>
              <template v-else>
                另有 {{ formatCount((plan?.skippedTasksCount ?? 0) + commitResult.skipped) }} 条已存在或曾删除的记录已自动跳过。
              </template>
            </p>
          </div>

          <div
            v-if="timestampRepairError"
            data-testid="ms_import.timestamp_repair_error"
            class="text-[13px] text-danger-text pl-3 border-danger/60 border-l-2 space-y-1"
          >
            <p class="font-medium">
              历史创建/修改时间补齐未完成（已导入的待办已保留）
            </p>
            <p class="text-xs opacity-90">
              {{ timestampRepairError }}
            </p>
          </div>

          <template v-if="expectedTargetUid && expectedTargetUid !== GUEST_PARTITION">
            <div class="text-[13px] pt-3 border-t border-border space-y-1.5">
              <p v-if="syncingCloud || store.syncing" class="text-fg-muted flex gap-2 items-center">
                <span class="i-lucide-refresh-cw text-brand shrink-0 size-4 animate-spin" />
                <span>正在上传到云端（待发送 {{ formatCount(store.pendingCount) }} 条）…</span>
              </p>

              <p v-else-if="transferringAttachments" class="text-fg-muted flex gap-2 items-center">
                <span class="i-lucide-image text-brand shrink-0 size-4 animate-pulse" />
                <span>正在转存微软图片附件至云端并生成报告…</span>
              </p>

              <template v-else>
                <p v-if="cloudConfirmedCount > 0" class="text-accent-green-text flex gap-2 items-center">
                  <span class="i-lucide-cloud shrink-0 size-4" />
                  <span>云端已确认同步 {{ formatCount(cloudConfirmedCount) }} 条记录</span>
                </p>

                <p v-if="localOnlyCount > 0" class="text-warning-text flex gap-2 items-center">
                  <span class="i-lucide-hard-drive shrink-0 size-4" />
                  <span>暂存本机浏览器 {{ formatCount(localOnlyCount) }} 条记录（恢复额度或网络后自动上传）</span>
                </p>

                <div
                  v-if="rejectedCount > 0 || syncOutcome === 'error' || syncOutcome === 'conflict'"
                  class="text-danger-text pl-3 border-danger/60 border-l-2 space-y-1"
                >
                  <p class="font-medium">
                    <span v-if="rejectedCount > 0">
                      {{ formatCount(rejectedCount) }} 条记录未通过云端校验并已移除
                    </span>
                    <span v-else>
                      部分更改同步遇到问题，本地待发送 {{ formatCount(store.pendingCount) }} 条
                    </span>
                  </p>
                  <p v-for="(msg, idx) in syncErrorMessages" :key="idx" class="text-xs opacity-90">
                    {{ msg }}
                  </p>
                </div>

                <p v-else-if="syncOutcome === 'reauth_required' || needsReauth" class="text-warning-text flex gap-2 items-center">
                  <span class="i-lucide-key-round shrink-0 size-4" />
                  <span>登录授权已过期，待上传 {{ formatCount(store.pendingCount) }} 条记录已保存在本地</span>
                </p>
              </template>
            </div>
          </template>

          <div
            v-if="visibleSkippedAttachments.length > 0"
            class="pt-3 border-t border-border space-y-2"
          >
            <p class="text-[13px] text-warning-text font-medium flex gap-1.5 items-center">
              <span class="i-lucide-file-warning shrink-0 size-4" />
              <span>未自动迁入的附件（{{ formatCount(visibleSkippedAttachments.length) }} 项）</span>
            </p>
            <ul class="text-xs text-fg-muted max-h-160px overflow-y-auto divide-border/60 divide-y">
              <li
                v-for="(item, idx) in visibleSkippedAttachments.slice(0, 30)"
                :key="`${item.taskId}-${idx}`"
                class="py-1.5 flex gap-2 items-baseline justify-between"
              >
                <span class="truncate">
                  <strong class="text-fg font-medium">{{ item.attachmentName }}</strong>
                  <template v-if="item.taskTitle"> · {{ item.taskTitle }}</template>
                </span>
                <span class="text-warning-text shrink-0">{{ SKIP_REASON_LABELS[item.reason] }}</span>
              </li>
              <li v-if="visibleSkippedAttachments.length > 30" class="text-fg-subtle pt-1.5">
                其余 {{ formatCount(visibleSkippedAttachments.length - 30) }} 项请下载完整迁移报告查看
              </li>
            </ul>
          </div>
        </div>

        <footer class="px-6 py-4 border-t border-border bg-bg-soft/50 flex flex-wrap gap-3 items-center justify-between sm:px-8">
          <button
            v-if="latestReport"
            type="button"
            class="text-[13px] text-fg font-medium px-3.5 py-2 border border-border rounded-ylf-sm bg-surface inline-flex gap-1.5 cursor-pointer transition-colors items-center hover:bg-bg-soft"
            @click="handleDownloadReport"
          >
            <span class="i-lucide-download size-4" />
            <span>下载迁移报告</span>
          </button>
          <span v-else />

          <button
            type="button"
            class="text-[13px] text-fg-onAccent font-medium px-4.5 py-2 rounded-ylf-sm bg-brand inline-flex gap-1.5 cursor-pointer transition-colors items-center hover:bg-brand-hover"
            @click="router.replace('/')"
          >
            <span>进入待办工作台</span>
            <span class="i-lucide-arrow-right size-4" />
          </button>
        </footer>
      </template>

      <!-- Error -->
      <template v-else>
        <div v-if="errorMessage" class="px-6 py-5 border-t border-border sm:px-8">
          <p class="text-[13px] text-danger-text leading-relaxed pl-3 border-danger/60 border-l-2">
            {{ errorMessage }}
          </p>
        </div>

        <footer class="px-6 py-4 border-t border-border bg-bg-soft/50 flex gap-2.5 items-center justify-end sm:px-8">
          <button
            type="button"
            class="text-[13px] text-fg font-medium px-4 py-2 border border-border rounded-ylf-sm bg-surface inline-flex cursor-pointer transition-colors items-center justify-center hover:bg-bg-soft"
            @click="router.replace('/')"
          >
            返回待办
          </button>
          <button
            v-if="config.clientId"
            type="button"
            class="text-[13px] text-fg-onAccent font-medium px-4.5 py-2 rounded-ylf-sm bg-brand inline-flex gap-1.5 cursor-pointer transition-colors items-center justify-center hover:bg-brand-hover"
            @click="handleRetryAuth"
          >
            <span class="i-lucide-refresh-cw size-4" />
            <span>重新授权搬家</span>
          </button>
        </footer>
      </template>
    </section>
  </main>
</template>
