import type { TodoApiClient } from './api-client'
import type { StorageBatchItem, TodoStorage } from './storage'
import type {
  ImportMutationItem,
  ImportResponse,
  MutationSuccessResponse,
  PartitionMeta,
  QueuedMutation,
  SidebarSync,
  SyncNotice,
  SyncPageResponse,
  TodoExportSnapshot,
  TodoListValue,
  TodoRecord,
  TodoRecordKind,
  TodoTaskValue,
} from './types'
import { OAuthTokenError, ReauthRequiredError } from '@/features/auth'
import { TodoApiError } from './api-client'
import { optimisticActivity } from './task-activity'

export interface EnqueueMutationBaseInput {
  id: string
  kind: TodoRecordKind
  expectedVersion: number
  mutationId?: string
  dependsOnMutationId?: string
  removeGroup?: boolean
  createOnly?: boolean
  requireActiveListId?: string
  requireEmptyList?: boolean
}

export interface EnqueueMutationValueInput extends EnqueueMutationBaseInput {
  value: TodoListValue | TodoTaskValue | null
  buildValue?: undefined
  createOnly?: false
}

export interface EnqueueMutationCreateOnlyInput extends EnqueueMutationBaseInput {
  value: TodoListValue | TodoTaskValue | null
  buildValue?: undefined
  createOnly: true
}

export interface EnqueueMutationBuilderInput extends EnqueueMutationBaseInput {
  value?: undefined
  buildValue: (persisted: TodoRecord | null) => TodoListValue | TodoTaskValue | null | undefined
  createOnly?: false
}

export type EnqueueMutationInput = EnqueueMutationValueInput | EnqueueMutationCreateOnlyInput | EnqueueMutationBuilderInput

export interface EnqueueMutationResult {
  record: TodoRecord
  mutation: QueuedMutation
  skipped?: false
}

export interface SkippedMutationResult {
  record: null
  mutation: null
  skipped: true
}

export interface SyncMutationOutcome {
  id: string
  status: 'confirmed' | 'rejected' | 'conflict'
}

export interface SyncPartitionHooks {
  sidebar?: SidebarSync
  onSidebar?: (remote: NonNullable<SyncPageResponse['sidebar']>) => void
  onNotice?: (notice: SyncNotice) => void
  onMutationOutcome?: (outcome: SyncMutationOutcome) => void
}

export interface SyncRunResult {
  pulledCount: number
  flushedCount: number
  notices: SyncNotice[]
  meta: PartitionMeta
}

export interface SyncEngine {
  loadPartition: (uid: string) => Promise<{
    records: TodoRecord[]
    mutations: QueuedMutation[]
    meta: PartitionMeta
  }>
  enqueueMutation: {
    (uid: string, input: EnqueueMutationValueInput, options?: { localOnly?: boolean }): Promise<EnqueueMutationResult>
    (uid: string, input: EnqueueMutationCreateOnlyInput, options?: { localOnly?: boolean }): Promise<EnqueueMutationResult | SkippedMutationResult>
    (uid: string, input: EnqueueMutationBuilderInput, options?: { localOnly?: boolean }): Promise<EnqueueMutationResult | SkippedMutationResult>
    (uid: string, input: EnqueueMutationInput, options?: { localOnly?: boolean }): Promise<EnqueueMutationResult | SkippedMutationResult>
  }
  enqueueMutationBatch: (
    uid: string,
    inputs: EnqueueMutationInput[],
    options?: { localOnly?: boolean },
  ) => Promise<Array<EnqueueMutationResult | SkippedMutationResult>>
  syncPartition: (uid: string, expectedSessionId?: string, hooks?: SyncPartitionHooks) => Promise<SyncRunResult>
  exportSnapshot: (uid: string, remote: boolean, expectedSessionId?: string) => Promise<TodoExportSnapshot>
  importApply?: (mutations: ImportMutationItem[], expectedUid?: string, expectedSessionId?: string) => Promise<ImportResponse>
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function isRetriableError(error: unknown): boolean {
  if (error instanceof TodoApiError || error instanceof OAuthTokenError)
    return error.status === 503 || error.status === 429 || error.status >= 500
  return error instanceof TypeError || (error instanceof Error && error.name === 'AbortError')
}

function isPermanentMutationRejection(error: unknown): error is TodoApiError {
  return error instanceof TodoApiError && [400, 404, 413, 422].includes(error.status)
}

/**
 * Create an offline-first sync engine operating strictly inside a per-UID partition.
 */
export function createSyncEngine(deps: {
  storage: TodoStorage
  apiClient: TodoApiClient
}): SyncEngine {
  const { storage, apiClient } = deps
  const activeSyncs = new Map<string, Promise<SyncRunResult>>()
  let lastCreatedAt = 0

  async function loadPartition(uid: string) {
    const [records, mutations, meta] = await Promise.all([
      storage.listRecords(uid),
      storage.listMutations(uid),
      storage.getMeta(uid),
    ])
    for (const mutation of mutations) {
      if (mutation.createdAt > lastCreatedAt)
        lastCreatedAt = mutation.createdAt
    }
    return { records, mutations, meta }
  }

  function enqueueMutation(uid: string, input: EnqueueMutationValueInput, options?: { localOnly?: boolean }): Promise<EnqueueMutationResult>
  function enqueueMutation(uid: string, input: EnqueueMutationCreateOnlyInput, options?: { localOnly?: boolean }): Promise<EnqueueMutationResult | SkippedMutationResult>
  function enqueueMutation(uid: string, input: EnqueueMutationBuilderInput, options?: { localOnly?: boolean }): Promise<EnqueueMutationResult | SkippedMutationResult>
  function enqueueMutation(uid: string, input: EnqueueMutationInput, options?: { localOnly?: boolean }): Promise<EnqueueMutationResult | SkippedMutationResult>
  async function enqueueMutation(uid: string, input: EnqueueMutationInput, options?: { localOnly?: boolean }): Promise<EnqueueMutationResult | SkippedMutationResult> {
    const now = Date.now()
    const createdAt = Math.max(now, lastCreatedAt + 1)
    lastCreatedAt = createdAt
    const nowIso = new Date(now).toISOString()
    const recordId = input.id.toLowerCase()

    if (input.createOnly) {
      const mutation: QueuedMutation = {
        uid,
        mutationId: input.mutationId ?? crypto.randomUUID(),
        id: recordId,
        kind: input.kind,
        version: 0,
        value: input.value
          ? cloneJson(input.value)
          : null,
        ...(input.removeGroup === true
          ? { removeGroup: true }
          : {}),
        ...(input.dependsOnMutationId
          ? { dependsOnMutationId: input.dependsOnMutationId }
          : {}),
        createdAt,
        attempts: 0,
      }
      const optimisticRecord: TodoRecord = {
        id: recordId,
        kind: mutation.kind,
        version: options?.localOnly
          ? 1
          : 0,
        value: mutation.value,
        createdAt: nowIso,
        updatedAt: nowIso,
        deletedAt: mutation.value === null
          ? nowIso
          : null,
      }

      const res = await storage.enqueueCreateOnlyMutation(mutation, optimisticRecord, options)
      if (!res.created || !res.mutation || !res.record)
        return { record: null, mutation: null, skipped: true }
      if (res.mutation.createdAt > lastCreatedAt)
        lastCreatedAt = res.mutation.createdAt
      return { record: res.record, mutation: res.mutation }
    }

    const persisted = (await storage.getRecord?.(uid, recordId)) ?? null
    const effectiveVersion = persisted && persisted.version > input.expectedVersion
      ? persisted.version
      : input.expectedVersion
    const resolvedValue = input.buildValue
      ? input.buildValue(persisted
          ? cloneJson(persisted)
          : null)
      : (input.value ?? null)
    if (resolvedValue === undefined)
      return { record: null, mutation: null, skipped: true }

    const mutation: QueuedMutation = {
      uid,
      mutationId: input.mutationId ?? crypto.randomUUID(),
      id: recordId,
      kind: input.kind,
      version: effectiveVersion,
      value: resolvedValue
        ? cloneJson(resolvedValue)
        : null,
      ...(input.removeGroup === true
        ? { removeGroup: true }
        : {}),
      ...(input.dependsOnMutationId
        ? { dependsOnMutationId: input.dependsOnMutationId }
        : {}),
      createdAt,
      attempts: 0,
    }

    if (!options?.localOnly) {
      // Persist the mutation before updating optimistic UI state so offline reloads never lose writes.
      await storage.putMutation(mutation)
    }

    const optimisticRecord: TodoRecord = {
      id: recordId,
      kind: mutation.kind,
      version: options?.localOnly
        ? effectiveVersion + 1
        : effectiveVersion,
      value: mutation.value,
      createdAt: effectiveVersion === 0
        ? nowIso
        : (persisted?.createdAt ?? null),
      updatedAt: nowIso,
      ...optimisticActivity(persisted, mutation.value, nowIso),
      deletedAt: mutation.value === null
        ? nowIso
        : null,
    }
    await storage.putRecords(uid, [optimisticRecord])
    return { record: optimisticRecord, mutation }
  }

  async function enqueueMutationBatch(
    uid: string,
    inputs: EnqueueMutationInput[],
    options?: { localOnly?: boolean },
  ): Promise<Array<EnqueueMutationResult | SkippedMutationResult>> {
    if (!inputs.length)
      return []

    const now = Date.now()
    const nowIso = new Date(now).toISOString()

    if (storage.enqueueMutationBatch) {
      const batchItems: StorageBatchItem[] = inputs.map((input) => {
        const createdAt = Math.max(now, lastCreatedAt + 1)
        lastCreatedAt = createdAt
        const recordId = input.id.toLowerCase()
        const mutationId = input.mutationId ?? crypto.randomUUID()
        const initialValue = input.buildValue
          ? null
          : (input.value
              ? cloneJson(input.value)
              : null)

        const mutation: QueuedMutation = {
          uid,
          mutationId,
          id: recordId,
          kind: input.kind,
          version: input.createOnly ? 0 : input.expectedVersion,
          value: initialValue,
          ...(input.removeGroup === true
            ? { removeGroup: true }
            : {}),
          ...(input.dependsOnMutationId
            ? { dependsOnMutationId: input.dependsOnMutationId }
            : {}),
          createdAt,
          attempts: 0,
        }
        const optimisticRecord: TodoRecord = {
          id: recordId,
          kind: mutation.kind,
          version: options?.localOnly
            ? (input.createOnly
                ? 1
                : input.expectedVersion + 1)
            : (input.createOnly ? 0 : input.expectedVersion),
          value: initialValue,
          ...(input.createOnly
            ? { createdAt: nowIso }
            : {}),
          updatedAt: nowIso,
          deletedAt: initialValue === null
            ? nowIso
            : null,
        }
        return {
          mutation,
          optimisticRecord,
          createOnly: input.createOnly,
          ...(input.requireActiveListId
            ? { requireActiveListId: input.requireActiveListId }
            : {}),
          ...(input.requireEmptyList
            ? { requireEmptyList: true }
            : {}),
          ...(input.buildValue
            ? { buildValue: input.buildValue }
            : {}),
        }
      })

      const rawResults = await storage.enqueueMutationBatch(uid, batchItems, options)
      return rawResults.map((res) => {
        if (!res.created || !res.mutation || !res.record)
          return { record: null, mutation: null, skipped: true }
        if (res.mutation.createdAt > lastCreatedAt)
          lastCreatedAt = res.mutation.createdAt
        return { record: res.record, mutation: res.mutation }
      })
    }

    const skippedMutationIds = new Set<string>()
    const results: Array<EnqueueMutationResult | SkippedMutationResult> = []
    for (const input of inputs) {
      if (input.dependsOnMutationId && skippedMutationIds.has(input.dependsOnMutationId)) {
        if (input.mutationId)
          skippedMutationIds.add(input.mutationId)
        results.push({ record: null, mutation: null, skipped: true })
        continue
      }
      if (input.requireActiveListId) {
        const listRec = (await storage.getRecord?.(uid, input.requireActiveListId.toLowerCase())) ?? null
        if (!listRec || listRec.kind !== 'list' || listRec.deletedAt !== null) {
          if (input.mutationId)
            skippedMutationIds.add(input.mutationId)
          results.push({ record: null, mutation: null, skipped: true })
          continue
        }
      }
      if (input.requireEmptyList) {
        const targetListId = input.id.toLowerCase()
        const allRecords = await storage.listRecords(uid)
        const hasActiveMember = allRecords.some(
          row => row.kind === 'task'
            && row.deletedAt === null
            && row.value !== null
            && typeof (row.value as TodoTaskValue).listId === 'string'
            && (row.value as TodoTaskValue).listId!.toLowerCase() === targetListId,
        )
        if (hasActiveMember) {
          if (input.mutationId)
            skippedMutationIds.add(input.mutationId)
          results.push({ record: null, mutation: null, skipped: true })
          continue
        }
      }
      const res = await enqueueMutation(uid, input, options)
      if (res.skipped && input.mutationId)
        skippedMutationIds.add(input.mutationId)
      results.push(res)
    }
    return results
  }

  async function pullAll(
    uid: string,
    expectedSessionId?: string,
    skipPendingIds?: Set<string>,
    hooks?: SyncPartitionHooks,
  ): Promise<{ pulledCount: number, meta: PartitionMeta }> {
    let meta = await storage.getMeta(uid)
    let sidebar = hooks?.sidebar
    let fetchCursor = meta.cursor
    let safeCursor = meta.cursor
    let hasSkippedPending = false
    let pulledCount = 0

    while (true) {
      const prevFetchCursor = fetchCursor
      const page = sidebar
        ? await apiClient.sync(fetchCursor, 100, uid, expectedSessionId, sidebar)
        : await apiClient.sync(fetchCursor, 100, uid, expectedSessionId)
      if (sidebar && page.sidebar)
        hooks?.onSidebar?.(page.sidebar)
      sidebar = undefined
      const nowMs = Date.now()

      if (storage.applySyncPage) {
        const applied = await storage.applySyncPage(uid, page.records, page.cursor, hasSkippedPending, nowMs)
        pulledCount += applied.pulledCount
        if (applied.hasSkippedPending)
          hasSkippedPending = true
        meta = applied.meta
        safeCursor = applied.meta.cursor
      }
      else {
        const currentPending = await storage.listMutations(uid)
        const activePendingIds = new Set<string>(skipPendingIds)
        for (const pending of currentPending)
          activePendingIds.add(pending.id)

        const filtered: TodoRecord[] = []
        for (const record of page.records) {
          if (activePendingIds.has(record.id)) {
            hasSkippedPending = true
            continue
          }
          const existing = await storage.getRecord?.(uid, record.id)
          if (existing && existing.version > record.version)
            continue
          filtered.push(record)
        }

        if (filtered.length) {
          await storage.putRecords(uid, filtered)
          pulledCount += filtered.length
        }

        if (!hasSkippedPending)
          safeCursor = page.cursor

        meta = {
          uid,
          cursor: safeCursor,
          lastSyncedAt: nowMs,
        }
        await storage.putMeta(meta)
      }

      if (!page.hasMore || page.cursor === prevFetchCursor)
        break
      fetchCursor = page.cursor
    }

    return { pulledCount, meta }
  }

  async function flushQueue(
    uid: string,
    expectedSessionId?: string,
    hooks?: SyncPartitionHooks,
  ): Promise<{ flushedCount: number, notices: SyncNotice[], needsReconcile: boolean }> {
    const notices: SyncNotice[] = []
    let flushedCount = 0
    let needsReconcile = false
    const deferredRecordIds = new Set<string>()
    let freedTaskSlot = false
    let emittedLimitNotice = false

    while (true) {
      const queue = await storage.listMutations(uid)
      const mutation = queue.find(item => !deferredRecordIds.has(item.id))
      if (!mutation) {
        if (deferredRecordIds.size > 0 && freedTaskSlot) {
          deferredRecordIds.clear()
          freedTaskSlot = false
          continue
        }
        break
      }

      let result: MutationSuccessResponse | null = null
      try {
        result = await apiClient.applyMutation(mutation, uid, expectedSessionId)
      }
      catch (error) {
        if (error instanceof ReauthRequiredError)
          throw error

        if (isRetriableError(error)) {
          mutation.attempts += 1
          mutation.lastError = error instanceof Error
            ? error.message
            : '网络不可用'
          await storage.putMutation(mutation)
          throw error
        }

        if (error instanceof TodoApiError && (error.status === 401 || error.status === 403))
          throw error

        if (error instanceof TodoApiError && error.status === 402 && error.code === 'task_limit_exceeded') {
          const message = error.message || '普通用户待办条数已达上限（含已完成），该待办已暂存在本地；清理已完成待办或升级会员后将自动同步。'
          mutation.lastError = message
          await storage.putMutation(mutation)
          deferredRecordIds.add(mutation.id)
          if (!emittedLimitNotice) {
            emittedLimitNotice = true
            const notice: SyncNotice = {
              id: crypto.randomUUID(),
              kind: 'error',
              message,
            }
            notices.push(notice)
            hooks?.onNotice?.(notice)
          }
          continue
        }

        if (error instanceof TodoApiError && error.status === 409) {
          if (error.code === 'version_conflict') {
            const mutationCompleted = Boolean(
              mutation.kind === 'task'
              && mutation.value
              && (mutation.value as TodoTaskValue).status === 'completed',
            )
            const serverCompleted = Boolean(
              error.record?.kind === 'task'
              && error.record.deletedAt === null
              && error.record.value
              && (error.record.value as TodoTaskValue).status === 'completed',
            )
            const keepCompletionDependents = mutationCompleted && serverCompleted
            await storage.resolveDroppedMutation(uid, mutation.mutationId, {
              ...(error.record
                ? { upsertRecord: error.record }
                : { deleteRecordId: mutation.id }),
              cancelDependents: !keepCompletionDependents,
            })
            needsReconcile = true
            const notice: SyncNotice = {
              id: crypto.randomUUID(),
              kind: 'conflict',
              message: '检测到多端并发修改冲突，已按云端最新版本合并。',
            }
            notices.push(notice)
            hooks?.onNotice?.(notice)
            hooks?.onMutationOutcome?.({ id: mutation.id, status: 'conflict' })
          }
          else if (error.code === 'mutation_reused') {
            await storage.resolveDroppedMutation(uid, mutation.mutationId, {
              ...(error.record
                ? {
                    upsertRecord: error.record,
                    cancelDependents: true,
                    cancelTargetRecordEdits: true,
                  }
                : {
                    deleteRecordId: mutation.version === 0
                      ? mutation.id
                      : undefined,
                    resetCursor: true,
                    cancelDependents: true,
                  }),
            })
            needsReconcile = true
            const notice: SyncNotice = {
              id: crypto.randomUUID(),
              kind: 'conflict',
              message: '检测到多端同时生成或修改了重复任务，已按云端最新版本保留。',
            }
            notices.push(notice)
            hooks?.onNotice?.(notice)
            hooks?.onMutationOutcome?.({ id: mutation.id, status: 'conflict' })
          }
          else {
            await storage.resolveDroppedMutation(uid, mutation.mutationId, {
              deleteRecordId: mutation.version === 0
                ? mutation.id
                : undefined,
              resetCursor: mutation.version > 0 || error.code === 'list_not_empty' || error.code === 'list_not_found',
              cancelDependents: true,
            })
            needsReconcile = true
            const notice: SyncNotice = {
              id: crypto.randomUUID(),
              kind: 'conflict',
              message: error.code === 'list_not_empty'
                ? '清单中仍有未完成的云端待办，已恢复该清单并同步最新状态。'
                : error.code === 'list_not_found'
                  ? '目标清单已在其他设备删除，已同步最新清单状态。'
                  : `操作冲突（${error.code}），已跳过该待发送变更。`,
            }
            notices.push(notice)
            hooks?.onNotice?.(notice)
            hooks?.onMutationOutcome?.({ id: mutation.id, status: 'conflict' })
          }
          continue
        }

        if (isPermanentMutationRejection(error)) {
          await storage.resolveDroppedMutation(uid, mutation.mutationId, {
            deleteRecordId: mutation.version === 0
              ? mutation.id
              : undefined,
            resetCursor: mutation.version > 0,
            cancelDependents: true,
          })
          if (mutation.version > 0)
            needsReconcile = true
          const notice: SyncNotice = {
            id: crypto.randomUUID(),
            kind: 'error',
            message: error.message || '提交待办变更失败',
          }
          notices.push(notice)
          hooks?.onNotice?.(notice)
          hooks?.onMutationOutcome?.({ id: mutation.id, status: 'rejected' })
          continue
        }

        throw error
      }

      // Confirm outside the API catch so a local storage failure (e.g. QuotaExceededError) preserves the mutationId.
      await storage.confirmMutation(uid, mutation.mutationId, result.record)
      if (mutation.kind === 'task' && mutation.value === null)
        freedTaskSlot = true
      hooks?.onMutationOutcome?.({ id: mutation.id, status: 'confirmed' })
      flushedCount++
    }

    return { flushedCount, notices, needsReconcile }
  }

  async function syncPartition(
    uid: string,
    expectedSessionId?: string,
    hooks?: SyncPartitionHooks,
  ): Promise<SyncRunResult> {
    const key = `${uid}:${expectedSessionId ?? ''}`
    const existing = activeSyncs.get(key)
    if (existing)
      return existing

    const run = (async (): Promise<SyncRunResult> => {
      const pendingBefore = await storage.listMutations(uid)
      const pendingIds = new Set(pendingBefore.map(m => m.id))
      const initialPull = await pullAll(uid, expectedSessionId, pendingIds, hooks)
      const flushed = await flushQueue(uid, expectedSessionId, hooks)

      let afterPull = initialPull
      if (flushed.flushedCount > 0 || flushed.notices.length > 0 || flushed.needsReconcile) {
        const remaining = await storage.listMutations(uid)
        const remainingIds = new Set(remaining.map(m => m.id))
        afterPull = await pullAll(uid, expectedSessionId, remainingIds)
      }

      return {
        pulledCount: initialPull.pulledCount + (afterPull === initialPull
          ? 0
          : afterPull.pulledCount),
        flushedCount: flushed.flushedCount,
        notices: flushed.notices,
        meta: afterPull.meta,
      }
    })()

    activeSyncs.set(key, run)
    try {
      return await run
    }
    finally {
      if (activeSyncs.get(key) === run)
        activeSyncs.delete(key)
    }
  }

  async function exportSnapshot(uid: string, remote: boolean, expectedSessionId?: string): Promise<TodoExportSnapshot> {
    if (remote)
      return apiClient.exportSnapshot(uid, expectedSessionId)

    const records = (await storage.listRecords(uid))
      .filter(record => record.deletedAt === null && record.value !== null)
      .sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id))

    return {
      format: 'yunlefun/todo-backup',
      version: 1,
      exportedAt: new Date().toISOString(),
      records,
    }
  }

  return {
    loadPartition,
    enqueueMutation,
    enqueueMutationBatch,
    syncPartition,
    exportSnapshot,
    importApply: apiClient.importApply.bind(apiClient),
  }
}
