import type { BuiltMicrosoftImportPlan } from './mapper'
import type { ServerMsStatusResponse, ServerMsSyncSummary } from './server-client'
import type { MsConnectionMetadata, MsLastSyncSummary } from './types'
import { computed, getCurrentScope, onScopeDispose, ref } from 'vue'
import { getMicrosoftImportConfig, getTodoConfig } from '@/config/env'
import { sharedTokenManager, useAuth } from '@/features/auth'
import { GUEST_PARTITION, useTodoStore } from '@/features/todos/store'
import { useToast } from '@/features/todos/use-toast'
import { fetchMicrosoftTodoWorkspace, MicrosoftGraphError } from './graph-client'
import {
  buildMicrosoftImportPlan,
  isExistingMicrosoftTask,
  loadPersistedListMapping,
  savePersistedListMapping,
} from './mapper'
import { isMicrosoftReauthError, startMicrosoftImportAuth } from './oauth'
import {
  disconnectServerMs,
  fetchServerMsStatus,
  ServerMsSyncError,
  startServerMsConnect,
  triggerServerMsSync,
  updateServerMsPreferences,
} from './server-client'
import {
  clearMsConnection,
  clearMsMemoryTokens,
  getMsConnectionMetadata,
  getValidMsAccessToken,
  recordMsSyncResult,
  saveMsSyncPreferences,
} from './session'

export type MsQuickSyncOutcome = 'synced' | 'needs-dialog' | 'redirected' | 'busy' | 'error'

export interface MsSyncToastPayload {
  message: string
  tone: 'default' | 'success' | 'warning'
}

export interface ExecuteIncrementalSyncOptions {
  targetUid: string
  expectedSessionId?: string | null
  includeCompleted: boolean
  skipInitialCloudSync?: boolean
  graphOrigin?: string
  fetchImpl?: typeof fetch
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  signal?: AbortSignal
  onProgress?: (text: string) => void
  now?: () => number
  storage?: Storage
}

export interface ExecutedIncrementalSync {
  summary: MsLastSyncSummary
  toast: MsSyncToastPayload
  plan: BuiltMicrosoftImportPlan
  rejectedCount: number
}

export interface SyncNewFromMicrosoftOptions {
  allowRedirect?: boolean
  includeCompleted?: boolean
  fetchImpl?: typeof fetch
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  storage?: Storage
  now?: () => number
}

const syncing = ref(false)
const progressText = ref('')
const metadataRevision = ref(0)
const serverStatus = ref<ServerMsStatusResponse | null>(null)
const serverStatusUid = ref<string | null>(null)
let storageListenerRegistered = false
let inFlightServerStatus: { uid: string, promise: Promise<ServerMsStatusResponse | null> } | null = null

function ensureStorageListener(): void {
  if (storageListenerRegistered || typeof window === 'undefined')
    return
  storageListenerRegistered = true
  window.addEventListener('storage', (event) => {
    if (!event.key || event.key.startsWith('yunlefun.todo.ms-sync.connection.v1'))
      metadataRevision.value += 1
  })
}

export function notifyMsConnectionChanged(): void {
  metadataRevision.value += 1
}

export function resetServerMsStatusCache(): void {
  serverStatus.value = null
  serverStatusUid.value = null
  inFlightServerStatus = null
}

function toMsLastSyncSummary(summary: ServerMsSyncSummary | null, cloudSynced: boolean): MsLastSyncSummary | null {
  if (!summary)
    return null
  const parsedMs = Date.parse(summary.syncedAt)
  return {
    syncedAt: Number.isNaN(parsedMs)
      ? Date.now()
      : parsedMs,
    newLists: summary.newLists,
    newTasks: summary.newTasks,
    ...(typeof summary.repairedTasks === 'number' && summary.repairedTasks > 0
      ? { repairedTasks: summary.repairedTasks }
      : {}),
    skippedDuplicates: summary.skippedDuplicates,
    filteredCompleted: summary.filteredCompleted,
    oversizedTasks: summary.oversizedTasks,
    cloudSynced,
  }
}

export function formatMsSyncSuccessToast(
  summary: MsLastSyncSummary,
  rejectedCount: number = 0,
): MsSyncToastPayload {
  const repaired = summary.repairedTasks ?? 0
  if (summary.newTasks === 0 && summary.newLists === 0) {
    if (repaired > 0) {
      return {
        message: `已无损补齐 ${repaired} 条历史待办的创建/修改时间`,
        tone: 'success',
      }
    }
    if (summary.oversizedTasks > 0) {
      return {
        message: `微软 To Do 暂无可导入的新增待办（${summary.oversizedTasks} 条因体积超限已跳过）`,
        tone: 'warning',
      }
    }
    return {
      message: '微软 To Do 暂无新增待办',
      tone: 'default',
    }
  }

  let message = summary.newTasks > 0
    ? `已从微软 To Do 同步 ${summary.newTasks} 条新增待办`
    : `已从微软 To Do 同步 ${summary.newLists} 个新清单`

  if (summary.newTasks > 0 && summary.newLists > 0)
    message += `（含 ${summary.newLists} 个新清单）`
  if (repaired > 0)
    message += `，并补齐 ${repaired} 条历史时间`

  if (rejectedCount > 0) {
    message += `，${rejectedCount} 条未通过云端校验`
    return { message, tone: 'warning' }
  }
  if (!summary.cloudSynced) {
    message += '（已保存本地，稍后继续同步云端）'
    return { message, tone: 'warning' }
  }
  if (summary.oversizedTasks > 0) {
    message += `（另有 ${summary.oversizedTasks} 条体积超限已跳过）`
    return { message, tone: 'warning' }
  }
  return { message, tone: 'success' }
}

/**
 * Execute an incremental diff + import against Microsoft Graph using a valid access token.
 * Shared by in-place SPA sync and the OAuth callback quick-sync flow.
 */
export async function executeIncrementalSyncWithToken(
  accessToken: string,
  options: ExecuteIncrementalSyncOptions,
): Promise<ExecutedIncrementalSync> {
  const store = useTodoStore()
  const { targetUid } = options
  const nowFn = options.now ?? (() => Date.now())
  const throwIfAborted = (): void => {
    if (options.signal?.aborted)
      throw new DOMException('已取消微软 To Do 同步', 'AbortError')
  }

  throwIfAborted()
  if (store.activeUid !== targetUid)
    throw new Error('检测到云乐坊账号已切换，已中止同步微软 To Do。')

  if (targetUid !== GUEST_PARTITION && !options.skipInitialCloudSync) {
    if (typeof navigator !== 'undefined' && navigator.onLine === false)
      throw new Error('当前处于离线状态，无法拉取云端最新数据以完成去重，请恢复网络后重试。')
    options.onProgress?.('正在核对云乐坊云端最新数据…')
    const initialSync = await store.syncNow()
    throwIfAborted()
    if (initialSync !== 'synced') {
      if (initialSync === 'offline')
        throw new Error('当前处于离线状态，无法拉取云端最新数据以完成去重，请恢复网络后重试。')
      if (initialSync === 'reauth_required' || initialSync === 'unauthenticated')
        throw new Error('云乐坊账号登录授权已过期，请先重新登录后再同步微软 To Do。')
      throw new Error('无法同步云乐坊云端最新数据，为避免重复导入已暂停，请稍后重试。')
    }
  }

  throwIfAborted()
  if (store.activeUid !== targetUid)
    throw new Error('检测到云乐坊账号已切换，已中止同步微软 To Do。')

  const existingIds = new Set(store.getAllRecords().map(r => r.id.toLowerCase()))

  options.onProgress?.('正在读取微软 To Do 清单与任务…')
  const fetched = await fetchMicrosoftTodoWorkspace(accessToken, {
    graphOrigin: options.graphOrigin,
    fetchImpl: options.fetchImpl,
    sleep: options.sleep,
    signal: options.signal,
    shouldFetchTaskDetails: async (list, task) => {
      if (task.status === 'completed' && !options.includeCompleted)
        return false
      return !(await isExistingMicrosoftTask(list.id, task.id, existingIds))
    },
    onProgress: (p) => {
      if (p.phase === 'tasks' && p.totalLists > 0)
        options.onProgress?.(`正在读取微软 To Do（${p.completedLists}/${p.totalLists} 清单）…`)
      else if (p.phase === 'details' && p.totalDetails > 0)
        options.onProgress?.(`正在同步子步骤与链接（${p.completedDetails}/${p.totalDetails}）…`)
    },
  })

  throwIfAborted()
  if (store.activeUid !== targetUid)
    throw new Error('检测到云乐坊账号已切换，已中止同步微软 To Do。')

  options.onProgress?.('正在比对新增待办…')
  const plan = await buildMicrosoftImportPlan(fetched, store.getAllRecords(), {
    selectedListIds: new Set(fetched.lists.map(bundle => bundle.list.id)),
    includeCompleted: options.includeCompleted,
    listIdMapping: loadPersistedListMapping(targetUid),
    skipEmptyNewLists: true,
  })
  throwIfAborted()

  let importedLists = 0
  let importedTasks = 0
  let skippedExtra = 0
  let rejectedCount = 0
  let cloudSynced = true

  if (plan.items.length > 0) {
    options.onProgress?.(`正在导入 ${plan.items.length} 条新增记录…`)
    const commitResult = await store.importRecords(plan.items, {
      expectedUid: targetUid,
      expectedSessionId: options.expectedSessionId,
      signal: options.signal,
      onProgress: (done, total) => {
        options.onProgress?.(`正在写入新增待办（${done}/${total}）…`)
      },
    })

    throwIfAborted()

    if (commitResult.importedLists > 0 || commitResult.importedTasks > 0)
      savePersistedListMapping(targetUid, plan.resolvedListMappings)

    if (commitResult.aborted) {
      const savedTotal = commitResult.importedLists + commitResult.importedTasks
      if (commitResult.error) {
        throw new Error(
          savedTotal > 0
            ? `${commitResult.error}（已写入 ${savedTotal} 条，剩余可重新同步）`
            : commitResult.error,
        )
      }
      throw new Error(
        savedTotal > 0
          ? `同步过程中检测到账号切换，已中止（已写入 ${savedTotal} 条，剩余可重新同步）。`
          : '同步过程中检测到账号切换，已中止本次同步。',
      )
    }

    importedLists = commitResult.importedLists
    importedTasks = commitResult.importedTasks
    skippedExtra = commitResult.skipped

    if (commitResult.syncPromise) {
      options.onProgress?.('正在上传到云乐坊云端…')
      const outcome = await commitResult.syncPromise
      const currentIds = new Set(store.getAllRecords().filter(r => r.deletedAt === null).map(r => r.id))
      rejectedCount = commitResult.importedIds.filter((id) => {
        const status = store.lastSyncOutcomes.get(id)
        return status === 'rejected' || status === 'conflict' || !currentIds.has(id)
      }).length
      cloudSynced = outcome === 'synced' && rejectedCount === 0
    }
  }

  const summary: MsLastSyncSummary = {
    syncedAt: nowFn(),
    newLists: importedLists,
    newTasks: importedTasks,
    skippedDuplicates: plan.skippedTasksCount + skippedExtra,
    filteredCompleted: plan.filteredCompletedCount,
    oversizedTasks: plan.oversizedTasksCount,
    cloudSynced,
  }
  recordMsSyncResult(targetUid, summary, options.storage)
  notifyMsConnectionChanged()

  return {
    summary,
    toast: formatMsSyncSuccessToast(summary, rejectedCount),
    plan,
    rejectedCount,
  }
}

export interface UseMicrosoftSyncDeps {
  getAccessToken?: (opts?: { expectedUid?: string, expectedSessionId?: string }) => Promise<string>
  getAuthState?: () => {
    isAuthenticated: boolean
    needsReauth: boolean
    uid: string | null
    sessionId: string | null
  }
}

/**
 * Shared reactive composable for one-click incremental Microsoft To Do sync (server-unified first, SPA fallback).
 */
export function useMicrosoftSync(deps: UseMicrosoftSyncDeps = {}) {
  ensureStorageListener()

  const store = useTodoStore()
  const auth = useAuth()
  const { showToast } = useToast()
  const msConfig = getMicrosoftImportConfig()
  let activeSyncController: AbortController | null = null
  if (getCurrentScope()) {
    onScopeDispose(() => {
      activeSyncController?.abort()
      activeSyncController = null
    })
  }

  const authState = computed(() => deps.getAuthState
    ? deps.getAuthState()
    : {
        isAuthenticated: auth.isAuthenticated.value,
        needsReauth: auth.needsReauth.value,
        uid: auth.uid.value,
        sessionId: auth.sessionId.value,
      })

  function obtainAccessToken(opts?: { expectedUid?: string, expectedSessionId?: string }): Promise<string> {
    if (deps.getAccessToken)
      return deps.getAccessToken(opts)
    return sharedTokenManager.getAccessToken(opts)
  }

  const isServerUnified = computed(() => {
    return Boolean(
      authState.value.isAuthenticated
      && authState.value.uid
      && serverStatusUid.value === authState.value.uid
      && serverStatus.value?.enabled
      && serverStatus.value?.managedSyncAllowed !== false,
    )
  })

  const serverMembershipRequired = computed(() => {
    return Boolean(
      authState.value.isAuthenticated
      && authState.value.uid
      && serverStatusUid.value === authState.value.uid
      && serverStatus.value?.enabled
      && serverStatus.value?.managedSyncAllowed === false
      && serverStatus.value?.membershipRequired,
    )
  })

  const hasServerConnection = computed(() => {
    return Boolean(
      authState.value.isAuthenticated
      && authState.value.uid
      && serverStatusUid.value === authState.value.uid
      && serverStatus.value?.connected,
    )
  })

  const isConfigured = computed(() => Boolean(msConfig.clientId))

  const connection = computed<MsConnectionMetadata>(() => {
    void metadataRevision.value
    const localMeta = getMsConnectionMetadata(store.activeUid)
    if (hasServerConnection.value && serverStatus.value) {
      const s = serverStatus.value
      const connectedAtMs = s.connectedAt
        ? Date.parse(s.connectedAt)
        : Number.NaN
      const lastSyncedAtMs = s.lastSyncedAt
        ? Date.parse(s.lastSyncedAt)
        : Number.NaN
      return {
        connected: s.connected || localMeta.connected,
        hasRefreshToken: false,
        connectedAt: localMeta.connectedAt ?? (Number.isNaN(connectedAtMs)
          ? null
          : connectedAtMs),
        lastSyncedAt: localMeta.lastSyncedAt ?? (Number.isNaN(lastSyncedAtMs)
          ? null
          : lastSyncedAtMs),
        lastSyncSummary: localMeta.lastSyncSummary ?? toMsLastSyncSummary(s.lastSyncSummary, true),
        includeCompleted: isServerUnified.value
          ? s.includeCompleted
          : localMeta.includeCompleted,
      }
    }
    return localMeta
  })

  const isConnected = computed(() => hasServerConnection.value || connection.value.connected)

  async function refreshServerStatus(options: { force?: boolean, fetchImpl?: typeof fetch } = {}): Promise<ServerMsStatusResponse | null> {
    const currentAuth = authState.value
    if (!currentAuth.isAuthenticated || !currentAuth.uid) {
      resetServerMsStatusCache()
      return null
    }
    const targetUid = currentAuth.uid
    const expectedSessionId = currentAuth.sessionId
    if (!options.force && serverStatusUid.value === targetUid && serverStatus.value)
      return serverStatus.value
    if (!options.force && inFlightServerStatus?.uid === targetUid)
      return inFlightServerStatus.promise

    const promise = (async () => {
      try {
        const accessToken = await obtainAccessToken({
          expectedUid: targetUid,
          expectedSessionId: expectedSessionId ?? undefined,
        })
        const status = await fetchServerMsStatus(getTodoConfig(), accessToken, options.fetchImpl)
        if (authState.value.uid === targetUid) {
          serverStatus.value = status
          serverStatusUid.value = targetUid
        }
        return status
      }
      catch (error) {
        if (error instanceof ServerMsSyncError && (error.status === 404 || error.status === 501)) {
          const disabled: ServerMsStatusResponse = {
            enabled: false,
            connected: false,
            includeCompleted: false,
            connectedAt: null,
            lastSyncedAt: null,
            lastSyncSummary: null,
          }
          if (authState.value.uid === targetUid) {
            serverStatus.value = disabled
            serverStatusUid.value = targetUid
          }
          return disabled
        }
        return null
      }
      finally {
        if (inFlightServerStatus?.uid === targetUid)
          inFlightServerStatus = null
      }
    })()

    inFlightServerStatus = { uid: targetUid, promise }
    return promise
  }

  async function setIncludeCompleted(includeCompleted: boolean, fetchImpl?: typeof fetch): Promise<void> {
    const currentAuth = authState.value
    if (isServerUnified.value && currentAuth.uid) {
      const prev = serverStatus.value
      if (prev) {
        serverStatus.value = {
          ...prev,
          includeCompleted,
        }
      }
      try {
        const accessToken = await obtainAccessToken({
          expectedUid: currentAuth.uid,
          expectedSessionId: currentAuth.sessionId ?? undefined,
        })
        const updated = await updateServerMsPreferences(getTodoConfig(), accessToken, includeCompleted, fetchImpl)
        serverStatus.value = updated
        serverStatusUid.value = currentAuth.uid
      }
      catch (error) {
        serverStatus.value = prev
        showToast({
          message: error instanceof Error
            ? error.message
            : '更新同步偏好失败',
          tone: 'warning',
        })
      }
      return
    }
    saveMsSyncPreferences(store.activeUid, { includeCompleted })
    notifyMsConnectionChanged()
  }

  async function syncViaServer(
    targetUid: string,
    includeCompleted: boolean,
    allowRedirect: boolean,
    fetchImpl?: typeof fetch,
  ): Promise<MsQuickSyncOutcome | 'fallback-spa'> {
    const todoConfig = getTodoConfig()
    const accessToken = await obtainAccessToken({
      expectedUid: targetUid,
      expectedSessionId: authState.value.sessionId ?? undefined,
    })

    progressText.value = '正在从云乐坊服务端同步微软 To Do…'
    try {
      const serverSummary = await triggerServerMsSync(todoConfig, accessToken, { includeCompleted }, fetchImpl)
      progressText.value = '正在拉取最新待办…'
      const wasSyncing = store.syncing
      let syncOutcome = await store.syncNow()
      if (wasSyncing && syncOutcome === 'synced')
        syncOutcome = await store.syncNow()
      const cloudSynced = syncOutcome === 'synced'

      if (serverStatus.value) {
        serverStatus.value = {
          ...serverStatus.value,
          connected: true,
          lastSyncedAt: serverSummary.syncedAt,
          lastSyncSummary: serverSummary,
        }
      }

      const summary = toMsLastSyncSummary(serverSummary, cloudSynced)!
      showToast(formatMsSyncSuccessToast(summary))
      return 'synced'
    }
    catch (error) {
      if (error instanceof ServerMsSyncError) {
        if (error.status === 404 || error.status === 501 || error.code === 'microsoft_integration_unavailable') {
          serverStatus.value = {
            enabled: false,
            connected: false,
            includeCompleted: false,
            connectedAt: null,
            lastSyncedAt: null,
            lastSyncSummary: null,
          }
          serverStatusUid.value = targetUid
          return 'fallback-spa'
        }
        if (error.status === 402 && error.code === 'membership_required') {
          if (serverStatus.value) {
            serverStatus.value = {
              ...serverStatus.value,
              managedSyncAllowed: false,
              membershipRequired: true,
              membershipStatus: 'inactive',
            }
          }
          if (msConfig.clientId)
            return 'fallback-spa'
          showToast({ message: error.message, tone: 'warning' })
          return 'needs-dialog'
        }
        if (error.status === 503 && error.code === 'entitlements_unavailable') {
          showToast({ message: error.message, tone: 'warning' })
          return 'error'
        }
        if (error.code === 'microsoft_not_connected' || error.code === 'microsoft_reauth_required') {
          if (serverStatus.value) {
            serverStatus.value = {
              ...serverStatus.value,
              connected: false,
            }
          }
          if (allowRedirect) {
            const authorizeUrl = await startServerMsConnect(
              todoConfig,
              accessToken,
              {
                returnTo: `${window.location.origin}/`,
                includeCompleted,
                autoSync: true,
              },
              fetchImpl,
            )
            window.location.assign(authorizeUrl)
            return 'redirected'
          }
          if (error.code === 'microsoft_reauth_required')
            showToast({ message: '微软 To Do 授权已过期，请重新连接授权', tone: 'warning' })
          return 'needs-dialog'
        }
      }
      throw error
    }
  }

  async function syncNewFromMicrosoft(options: SyncNewFromMicrosoftOptions = {}): Promise<MsQuickSyncOutcome> {
    if (syncing.value)
      return 'busy'

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      showToast({ message: '当前处于离线状态，无法同步微软 To Do', tone: 'warning' })
      return 'error'
    }

    if (authState.value.needsReauth && authState.value.uid) {
      showToast({ message: '云乐坊账号授权已过期，请先重新登录后再同步微软 To Do', tone: 'warning' })
      return 'error'
    }

    const targetUid = store.activeUid
    const expectedSessionId = authState.value.uid === targetUid
      ? authState.value.sessionId
      : undefined
    const allowRedirect = options.allowRedirect ?? false

    const scopeController = new AbortController()
    activeSyncController?.abort()
    activeSyncController = scopeController

    syncing.value = true
    progressText.value = '正在检查微软授权…'

    try {
      if (authState.value.isAuthenticated && authState.value.uid === targetUid && serverStatusUid.value !== targetUid)
        await refreshServerStatus({ fetchImpl: options.fetchImpl })

      const includeCompleted = options.includeCompleted ?? connection.value.includeCompleted

      if (isServerUnified.value) {
        const serverOutcome = await syncViaServer(targetUid, includeCompleted, allowRedirect, options.fetchImpl)
        if (serverOutcome !== 'fallback-spa')
          return serverOutcome
      }

      if (!msConfig.clientId) {
        showToast({ message: '尚未配置微软应用客户端 ID（VITE_MS_TODO_CLIENT_ID）', tone: 'warning' })
        return 'error'
      }

      let accessToken: string | null = null
      try {
        accessToken = await getValidMsAccessToken(msConfig, targetUid, {
          storage: options.storage,
          fetchImpl: options.fetchImpl,
          now: options.now,
        })
      }
      catch (error) {
        notifyMsConnectionChanged()
        if (isMicrosoftReauthError(error)) {
          if (allowRedirect) {
            await startMicrosoftImportAuth(msConfig, targetUid, {
              mode: 'quick-sync',
              includeCompleted,
              prompt: null,
              targetSessionId: expectedSessionId ?? null,
            })
            return 'redirected'
          }
          showToast({ message: '微软 To Do 授权已过期，请重新连接授权', tone: 'warning' })
          return 'needs-dialog'
        }
        throw error
      }

      if (!accessToken) {
        if (allowRedirect) {
          await startMicrosoftImportAuth(msConfig, targetUid, {
            mode: 'quick-sync',
            includeCompleted,
            prompt: 'select_account',
            targetSessionId: expectedSessionId ?? null,
          })
          return 'redirected'
        }
        return 'needs-dialog'
      }

      const runSync = (token: string) => executeIncrementalSyncWithToken(token, {
        targetUid,
        expectedSessionId,
        includeCompleted,
        graphOrigin: msConfig.graphOrigin,
        fetchImpl: options.fetchImpl,
        sleep: options.sleep,
        signal: scopeController.signal,
        storage: options.storage,
        now: options.now,
        onProgress: (text) => {
          progressText.value = text
        },
      })

      let executed: ExecutedIncrementalSync
      try {
        executed = await runSync(accessToken)
      }
      catch (error) {
        if (error instanceof MicrosoftGraphError && error.status === 401) {
          let refreshedToken: string | null = null
          try {
            refreshedToken = await getValidMsAccessToken(msConfig, targetUid, {
              forceRefresh: true,
              storage: options.storage,
              fetchImpl: options.fetchImpl,
              now: options.now,
            })
          }
          catch (refreshError) {
            notifyMsConnectionChanged()
            if (isMicrosoftReauthError(refreshError)) {
              if (allowRedirect) {
                await startMicrosoftImportAuth(msConfig, targetUid, {
                  mode: 'quick-sync',
                  includeCompleted,
                  prompt: null,
                  targetSessionId: expectedSessionId ?? null,
                })
                return 'redirected'
              }
              showToast({ message: '微软 To Do 授权已过期，请重新连接授权', tone: 'warning' })
              return 'needs-dialog'
            }
            throw refreshError
          }
          if (!refreshedToken) {
            notifyMsConnectionChanged()
            if (allowRedirect) {
              await startMicrosoftImportAuth(msConfig, targetUid, {
                mode: 'quick-sync',
                includeCompleted,
                prompt: null,
                targetSessionId: expectedSessionId ?? null,
              })
              return 'redirected'
            }
            return 'needs-dialog'
          }
          if (scopeController.signal.aborted)
            throw new DOMException('已取消微软 To Do 同步', 'AbortError')
          executed = await runSync(refreshedToken)
        }
        else {
          throw error
        }
      }

      showToast(executed.toast)
      return 'synced'
    }
    catch (error) {
      if ((error instanceof Error && error.name === 'AbortError') || scopeController.signal.aborted)
        return 'error'
      showToast({
        message: error instanceof Error
          ? error.message
          : '同步微软 To Do 失败，请稍后重试',
        tone: 'warning',
      })
      return 'error'
    }
    finally {
      if (activeSyncController === scopeController)
        activeSyncController = null
      syncing.value = false
      progressText.value = ''
    }
  }

  async function connectAndQuickSync(fetchImpl?: typeof fetch): Promise<void> {
    const currentAuth = authState.value
    if (isServerUnified.value && currentAuth.uid) {
      const accessToken = await obtainAccessToken({
        expectedUid: currentAuth.uid,
        expectedSessionId: currentAuth.sessionId ?? undefined,
      })
      const authorizeUrl = await startServerMsConnect(
        getTodoConfig(),
        accessToken,
        {
          returnTo: `${window.location.origin}/`,
          includeCompleted: connection.value.includeCompleted,
          autoSync: true,
        },
        fetchImpl,
      )
      window.location.assign(authorizeUrl)
      return
    }
    await startMicrosoftImportAuth(msConfig, store.activeUid, {
      mode: 'quick-sync',
      includeCompleted: connection.value.includeCompleted,
      prompt: 'select_account',
      targetSessionId: currentAuth.uid === store.activeUid
        ? currentAuth.sessionId
        : null,
    })
  }

  async function startPreviewImport(): Promise<void> {
    const currentAuth = authState.value
    await startMicrosoftImportAuth(msConfig, store.activeUid, {
      mode: 'preview',
      includeCompleted: false,
      prompt: 'select_account',
      targetSessionId: currentAuth.uid === store.activeUid
        ? currentAuth.sessionId
        : null,
    })
  }

  async function switchMicrosoftAccount(fetchImpl?: typeof fetch): Promise<void> {
    const currentAuth = authState.value
    if (isServerUnified.value && currentAuth.uid) {
      const accessToken = await obtainAccessToken({
        expectedUid: currentAuth.uid,
        expectedSessionId: currentAuth.sessionId ?? undefined,
      })
      const authorizeUrl = await startServerMsConnect(
        getTodoConfig(),
        accessToken,
        {
          returnTo: `${window.location.origin}/`,
          includeCompleted: connection.value.includeCompleted,
          autoSync: true,
          switchAccount: true,
        },
        fetchImpl,
      )
      window.location.assign(authorizeUrl)
      return
    }
    await startMicrosoftImportAuth(msConfig, store.activeUid, {
      mode: 'quick-sync',
      includeCompleted: connection.value.includeCompleted,
      prompt: 'select_account',
      targetSessionId: currentAuth.uid === store.activeUid
        ? currentAuth.sessionId
        : null,
    })
  }

  async function disconnectMicrosoft(fetchImpl?: typeof fetch): Promise<void> {
    const currentAuth = authState.value
    clearMsMemoryTokens(store.activeUid)
    if (hasServerConnection.value && currentAuth.uid) {
      try {
        const accessToken = await obtainAccessToken({
          expectedUid: currentAuth.uid,
          expectedSessionId: currentAuth.sessionId ?? undefined,
        })
        await disconnectServerMs(getTodoConfig(), accessToken, fetchImpl)
        if (serverStatus.value) {
          serverStatus.value = {
            ...serverStatus.value,
            connected: false,
            connectedAt: null,
          }
        }
        showToast({ message: '已断开并清理旧版微软 To Do 云端授权', tone: 'success' })
      }
      catch (error) {
        showToast({
          message: error instanceof Error
            ? error.message
            : '断开旧版微软 To Do 云端授权失败',
          tone: 'warning',
        })
      }
      return
    }
    clearMsConnection(store.activeUid)
    notifyMsConnectionChanged()
    showToast({ message: '已清理微软 To Do 迁移记录' })
  }

  return {
    config: msConfig,
    isConfigured,
    isServerUnified,
    serverMembershipRequired,
    hasServerConnection,
    isConnected,
    connection,
    syncing,
    progressText,
    refreshServerStatus,
    setIncludeCompleted,
    syncNewFromMicrosoft,
    connectAndQuickSync,
    startPreviewImport,
    switchMicrosoftAccount,
    disconnectMicrosoft,
    notifyMetadataChanged: notifyMsConnectionChanged,
  }
}
