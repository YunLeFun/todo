<script setup lang="ts">
import type { SmartViewKey, TodoTaskItem } from './store'
import type { CreateSharedListRequest } from '@/features/shared/types'
import { useEventListener, useIntervalFn, useStorage } from '@vueuse/core'
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { getDeploymentId, getTodoConfig } from '@/config/env'
import { clearPendingGuestMigrationPrompt, consumePendingGuestMigrationPrompt, markPendingGuestMigrationPrompt, sharedTokenManager, useAuth } from '@/features/auth'
import { consumeMsFlashToast, scrubLegacyMsRefreshTokens } from '@/features/microsoft-import/session'
import { savePendingInvite } from '@/features/shared/pending-invite'
import { useSharedListsStore } from '@/features/shared/store'
import { createReminderScheduler, createTodoRealtimeClient, getNotificationPermission } from '@/features/sync'
import { activateTagColors } from '../sync/tags'
import { parseActionDeepLink, parseSharedTaskLink, stripActionDeepLinkQuery, stripTaskLinkQuery } from './action-deep-link'
import AppSidebar from './AppSidebar.vue'
import { createForegroundResumeController } from './foreground-resume'
import MobileTabBar from './MobileTabBar.vue'
import { GUEST_PARTITION, useTodoStore } from './store'
import TaskListPane from './TaskListPane.vue'
import TodoToast from './TodoToast.vue'
import { usePersonalTaskLink } from './use-personal-task-link'
import { useToast } from './use-toast'

const TaskDetailDrawer = defineAsyncComponent(() => import('./TaskDetailDrawer.vue'))
const ShortcutsDialog = defineAsyncComponent(() => import('./ShortcutsDialog.vue'))
const ClientDownloadsDialog = defineAsyncComponent(() => import('./ClientDownloadsDialog.vue'))
const AboutDialog = defineAsyncComponent(() => import('./AboutDialog.vue'))
const SmartAddDialog = defineAsyncComponent(() => import('./SmartAddDialog.vue'))
const smartAddOpen = ref(false)
const smartSeed = ref<{ text: string, tag?: string, clear: () => void }>()
watch(smartAddOpen, (open) => {
  if (!open)
    smartSeed.value = undefined
})
const MicrosoftImportDialog = defineAsyncComponent(() => import('@/features/microsoft-import/MicrosoftImportDialog.vue'))
const IntegrationsDialog = defineAsyncComponent(() => import('@/features/integrations/IntegrationsDialog.vue'))
const SharedListPane = defineAsyncComponent(() => import('@/features/shared/SharedListPane.vue'))
const SharedTaskDetailDrawer = defineAsyncComponent(() => import('@/features/shared/SharedTaskDetailDrawer.vue'))
const CreateSharedListDialog = defineAsyncComponent(() => import('@/features/shared/CreateSharedListDialog.vue'))
const ShareManageDialog = defineAsyncComponent(() => import('@/features/shared/ShareManageDialog.vue'))
const GuestMigrationDialog = defineAsyncComponent(() => import('./GuestMigrationDialog.vue'))
const SharedHelpDialog = defineAsyncComponent(() => import('@/features/shared/SharedHelpDialog.vue'))

const SMART_VIEW_SHORTCUTS: SmartViewKey[] = [
  'today',
  'important',
  'planned',
  'inbox',
  'all',
  'completed',
]

const router = useRouter()
const store = useTodoStore()
const sharedStore = useSharedListsStore()
const personalLink = usePersonalTaskLink(store)
const auth = useAuth(personalLink.getReturnTo)
const { status: authStatus, uid, sessionId, displayName, avatarUrl, isAuthenticated, needsReauth, refreshProfile, trySilentLogin, startLogin } = auth
const { showToast, dismissToast } = useToast()

async function refreshMicrosoftServerStatus(options?: { force?: boolean }) {
  const { useMicrosoftSync } = await import('@/features/microsoft-import/use-microsoft-sync')
  await useMicrosoftSync().refreshServerStatus(options)
}

const todoConfig = getTodoConfig()
const deploymentId = getDeploymentId(todoConfig)
watch(() => store.activeUid, uid => activateTagColors(deploymentId, uid), { immediate: true, flush: 'sync' })

const reminderScheduler = createReminderScheduler({
  scopeKey: () => `${deploymentId}:${uid.value || 'local'}`,
  onFire: (task) => {
    showToast({
      message: `提醒：${task.value.title}`,
      tone: 'default',
      actionLabel: '查看',
      durationMs: 6000,
      onAction: () => {
        store.selectedTaskId = task.id
      },
    })
    if (getNotificationPermission() === 'granted' && typeof Notification !== 'undefined') {
      try {
        const notification = new Notification(task.value.title, {
          body: '云待办提醒',
          tag: `yunle-todo:${task.id}`,
        })
        notification.onclick = () => {
          window.focus()
          store.selectedTaskId = task.id
          notification.close()
        }
      }
      catch {
        if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
          void navigator.serviceWorker.ready
            .then(reg => reg.showNotification(task.value.title, {
              body: '云待办提醒',
              tag: `yunle-todo:${task.id}`,
            }))
            .catch(() => {})
        }
      }
    }
  },
})

const lastSelectedTask = ref<TodoTaskItem | null>(store.selectedTask)
watch(
  () => store.selectedTask,
  (next) => {
    if (next)
      lastSelectedTask.value = next
  },
  { immediate: true },
)
const drawerTask = computed(() => store.selectedTask ?? lastSelectedTask.value)

function onDrawerAfterLeave() {
  if (!store.selectedTask)
    lastSelectedTask.value = null
}

const mobileSidebarOpen = ref(false)
const shortcutsOpen = ref(false)
const downloadsOpen = ref(false)
const aboutOpen = ref(false)
const microsoftImportOpen = ref(false)
const integrationsOpen = ref(false)
const createSharedRequest = ref<CreateSharedListRequest | null>(null)
const quickCopyBannerListId = ref<string | null>(null)
const shareManageOpen = ref(false)
let createSharedSeq = 0

function openCreateSharedList(sourceListId?: string) {
  if (!isAuthenticated.value || !uid.value) {
    void startLogin()
    return
  }
  if (store.activeUid !== uid.value)
    return
  createSharedRequest.value = {
    requestId: ++createSharedSeq,
    ...(sourceListId
      ? { sourceListId }
      : {}),
    origin: sourceListId
      ? 'quick_copy'
      : 'new',
    uid: uid.value,
    sessionId: sessionId.value,
  }
}

function handleSharedListCreated(payload: { listId: string, fromQuickCopy: boolean }) {
  createSharedRequest.value = null
  quickCopyBannerListId.value = payload.fromQuickCopy
    ? payload.listId
    : null
}

function handleSharedListOpenedPartial() {
  createSharedRequest.value = null
  quickCopyBannerListId.value = null
}
const guestMigrationPrompt = ref<{
  uid: string
  sessionId: string | null
  listCount: number
  taskCount: number
} | null>(null)
const guestMigrationOpen = computed({
  get: () => guestMigrationPrompt.value !== null,
  set: (next: boolean) => {
    if (!next)
      guestMigrationPrompt.value = null
  },
})

function maybeOpenGuestMigrationPrompt() {
  if (!isAuthenticated.value || !uid.value || !store.initialized || store.activeUid !== uid.value)
    return
  if (!consumePendingGuestMigrationPrompt(uid.value, sessionId.value))
    return
  if (store.guestMigratableCount <= 0)
    return
  guestMigrationPrompt.value = {
    uid: uid.value,
    sessionId: sessionId.value,
    listCount: store.guestMigratableListCount,
    taskCount: store.guestMigratableTaskCount,
  }
}

async function handleConfirmGuestMigration() {
  const target = guestMigrationPrompt.value
  guestMigrationPrompt.value = null
  if (!target || !isAuthenticated.value || uid.value !== target.uid || sessionId.value !== target.sessionId)
    return
  const outcome = await store.migrateGuestDataToActiveAccount()
  if (outcome.listsMigrated === 0 && outcome.tasksMigrated === 0) {
    showToast({ message: '本机离线数据已全部迁移过' })
    return
  }
  const parts: string[] = []
  if (outcome.listsMigrated > 0)
    parts.push(`${outcome.listsMigrated} 个清单`)
  if (outcome.tasksMigrated > 0)
    parts.push(`${outcome.tasksMigrated} 条待办`)
  showToast({
    message: `已合并 ${parts.join('与')}并开始同步`,
    tone: 'success',
  })
}
const sharedHelpOpen = ref(false)
const shortcutsEnabled = useStorage('ylf-todo-shortcuts-enabled', true)
const keyboardTaskId = ref<string | null>(null)
const listPaneRef = ref<InstanceType<typeof TaskListPane> | null>(null)

// Start loading the local IndexedDB partition immediately instead of waiting for mount.
const initialPartitionPromise = store.switchPartition(uid.value)

const realtimeClient = createTodoRealtimeClient({
  apiOrigin: todoConfig.apiOrigin,
  getAccessToken: async () => {
    if (!isAuthenticated.value || !uid.value)
      return null
    try {
      return await sharedTokenManager.getAccessToken({
        expectedUid: uid.value,
        expectedSessionId: sessionId.value ?? undefined,
      })
    }
    catch {
      return null
    }
  },
  onSidebarChanged: revision => void store.syncSidebarRevision(revision),
  onTodosChanged: () => {
    if (isAuthenticated.value && store.activeUid !== GUEST_PARTITION)
      void store.syncNow()
  },
  onSharedListsChanged: () => {
    if (isAuthenticated.value && store.activeUid !== GUEST_PARTITION) {
      void sharedStore.refreshInventory()
      if (sharedStore.activeSharedListId)
        void sharedStore.refreshSnapshot(sharedStore.activeSharedListId).catch(() => null)
    }
  },
})

function syncRealtimeState() {
  const isOnline = typeof navigator === 'undefined' || navigator.onLine !== false
  const isVisible = typeof document === 'undefined' || document.visibilityState === 'visible'
  realtimeClient.setActive(
    isAuthenticated.value
    && Boolean(uid.value)
    && store.activeUid !== GUEST_PARTITION
    && isOnline
    && isVisible,
  )
}

let stopExternalGroupSync: (() => void) | null = null
function flushMicrosoftFlashToast(targetUid: string) {
  const flash = consumeMsFlashToast(targetUid)
  if (flash) {
    showToast({
      message: flash.message,
      tone: flash.tone,
    })
  }
}

function handleJoinTokenFromHelp(token: string) {
  savePendingInvite(todoConfig, token)
  void router.push('/join')
}

function handleServerMicrosoftCallbackQuery() {
  if (typeof window === 'undefined')
    return
  const params = new URLSearchParams(window.location.search)
  const msSyncResult = params.get('ms_sync')
  if (!msSyncResult)
    return

  const tasksCount = Number.parseInt(params.get('ms_tasks') || '0', 10) || 0
  const listsCount = Number.parseInt(params.get('ms_lists') || '0', 10) || 0
  for (const key of ['ms_sync', 'ms_tasks', 'ms_lists'])
    params.delete(key)
  const cleanQuery = params.toString()
  window.history.replaceState({}, '', cleanQuery
    ? `${window.location.pathname}?${cleanQuery}`
    : window.location.pathname)

  if (msSyncResult === 'ok') {
    void (async () => {
      const wasSyncing = store.syncing
      const outcome = await store.syncNow()
      if (wasSyncing && outcome === 'synced')
        await store.syncNow()
    })()
    void refreshMicrosoftServerStatus({ force: true })
    if (tasksCount === 0 && listsCount === 0) {
      showToast({ message: '已连接微软 To Do，暂无新增待办', tone: 'default' })
    }
    else {
      showToast({
        message: `已连接微软 To Do，并同步 ${tasksCount} 条新增待办${listsCount > 0
          ? `（含 ${listsCount} 个新清单）`
          : ''}`,
        tone: 'success',
      })
    }
  }
  else if (msSyncResult === 'connected') {
    void refreshMicrosoftServerStatus({ force: true })
    showToast({ message: '已绑定微软 To Do 账号', tone: 'success' })
  }
  else if (msSyncResult === 'sync_error') {
    void refreshMicrosoftServerStatus({ force: true })
    showToast({ message: '已绑定微软账号，但首次同步失败，请稍后点击「同步微软」重试', tone: 'warning' })
  }
  else if (msSyncResult === 'cancelled') {
    showToast({ message: '已取消微软账号授权', tone: 'default' })
  }
  else if (msSyncResult === 'membership_required') {
    void refreshMicrosoftServerStatus({ force: true })
    showToast({ message: '旧版云端托管同步仅限会员使用，请改用「从微软 To Do 搬家」向导。', tone: 'warning' })
  }
  else if (msSyncResult === 'unavailable') {
    void refreshMicrosoftServerStatus({ force: true })
    showToast({ message: '会员状态服务暂不可用，请稍后重试', tone: 'warning' })
  }
  else {
    showToast({ message: '未能完成微软账号授权，请稍后重试', tone: 'warning' })
  }
}

function handleActionDeepLinkQuery(): boolean {
  if (typeof window === 'undefined')
    return false
  const action = parseActionDeepLink(window.location.search)
  if (!action)
    return false
  const nextUrl = stripActionDeepLinkQuery(window.location.pathname, window.location.search)
  window.history.replaceState({}, '', nextUrl)
  store.clearPendingStartupSharedList()
  if (action === 'smart-add')
    smartAddOpen.value = true
  else if (action === 'microsoft-import')
    microsoftImportOpen.value = true
  else if (action === 'integrations')
    integrationsOpen.value = true
  return true
}

async function applyPendingStartupSharedList(expectedUid: string) {
  await sharedStore.refreshInventory()
  if (uid.value !== expectedUid || store.activeUid !== expectedUid || !isAuthenticated.value)
    return
  if (sharedStore.pendingSelectListId) {
    store.clearPendingStartupSharedList()
    const targetId = sharedStore.pendingSelectListId
    sharedStore.pendingSelectListId = null
    await sharedStore.selectSharedList(targetId)
    return
  }
  const targetId = store.pendingStartupSharedListId
  if (!targetId) {
    if (sharedStore.activeSharedListId)
      void sharedStore.refreshSnapshot(sharedStore.activeSharedListId).catch(() => null)
    return
  }
  store.clearPendingStartupSharedList()
  if (sharedStore.lists.some(l => l.id === targetId))
    await sharedStore.selectSharedList(targetId)
}

let unmounted = false

onMounted(async () => {
  scrubLegacyMsRefreshTokens()
  stopExternalGroupSync = store.subscribeExternalGroupChanges()
  reminderScheduler.reconcile(store.tasks)
  flushMicrosoftFlashToast(store.activeUid)
  const url = new URL(window.location.href)
  const scopes = url.searchParams.getAll('scope')
  const personalRequest = scopes.includes('personal')
    ? personalLink.open(url.searchParams, auth, initialPartitionPromise)
    : null
  const sharedRequest = !personalRequest && scopes.includes('shared')
  const link = parseSharedTaskLink(url.searchParams)
  const initialUid = uid.value
  const initialSession = sessionId.value
  const initialAuthenticated = isAuthenticated.value
  const sameInitialSession = () => !unmounted
    && uid.value === initialUid
    && sessionId.value === initialSession
    && isAuthenticated.value === initialAuthenticated
  if (personalRequest || sharedRequest) {
    await router.replace(stripTaskLinkQuery(url))
    if (!sameInitialSession())
      return
  }
  handleServerMicrosoftCallbackQuery()
  const hadActionDeepLink = !!personalRequest || sharedRequest || handleActionDeepLinkQuery()
  syncRealtimeState()
  if (personalRequest) {
    void personalRequest.then((result) => {
      if (unmounted || !result)
        return
      if (result === 'login')
        showToast({ message: '请登录后查看此待办', tone: 'warning' })
      if (result === 'unavailable')
        showToast({ message: '待办不可用，请检查链接、网络或当前登录账号', tone: 'warning' })
    })
  }
  await initialPartitionPromise
  if (!sameInitialSession())
    return
  if (hadActionDeepLink)
    store.clearPendingStartupSharedList()
  if (sharedRequest && !isAuthenticated.value)
    showToast({ message: '请登录后重新打开共享待办链接', tone: 'warning' })
  if (isAuthenticated.value && uid.value) {
    maybeOpenGuestMigrationPrompt()
    void refreshProfile()
    void sharedStore.syncProfileIfNeeded(displayName.value, avatarUrl.value)
    if (hadActionDeepLink) {
      await sharedStore.refreshInventory()
      if (sharedRequest) {
        const sameSession = () => isAuthenticated.value && uid.value === initialUid && sessionId.value === initialSession && store.activeUid === initialUid
        if (!sameSession())
          return
        const opened = link && await sharedStore.openSharedTask(link.listId, link.taskId)
        if (!opened && sameSession())
          showToast({ message: '共享待办不可用，请检查链接、网络或清单访问权限', tone: 'warning' })
      }
      else if (sharedStore.activeSharedListId) {
        void sharedStore.refreshSnapshot(sharedStore.activeSharedListId).catch(() => null)
      }
    }
    else {
      await applyPendingStartupSharedList(uid.value)
    }
  }
  else if (!needsReauth.value) {
    void trySilentLogin()
  }
})
const foregroundResume = createForegroundResumeController({
  debounceMs: 350,
  getVisibilityState: () => document.visibilityState,
  isOnline: () => navigator.onLine !== false,
  getAuthKey: () => `${isAuthenticated.value ? '1' : '0'}:${uid.value ?? ''}:${sessionId.value ?? ''}`,
  refreshLocal: () => {
    store.refreshTodayKey()
    reminderScheduler.reconcile(store.tasks)
  },
  syncRealtimeState: () => syncRealtimeState(),
  flushPendingOfflineEdits: () => {
    if (isAuthenticated.value && store.pendingCount > 0)
      void store.syncNow()
  },
  runNetworkResume: () => {
    void store.syncNow()
    void refreshProfile()
    if (isAuthenticated.value) {
      void sharedStore.refreshInventory()
      if (sharedStore.activeSharedListId)
        void sharedStore.refreshSnapshot(sharedStore.activeSharedListId).catch(() => null)
    }
  },
})

onBeforeUnmount(() => {
  unmounted = true
  foregroundResume.dispose()
  stopExternalGroupSync?.()
  stopExternalGroupSync = null
  realtimeClient.stop()
  reminderScheduler.dispose()
})

watch(() => store.tasks, (nextTasks) => {
  reminderScheduler.reconcile(nextTasks)
})

watch(authStatus, (next, prev) => {
  if (prev === 'guest' && next === 'authenticated' && uid.value) {
    markPendingGuestMigrationPrompt(uid.value, sessionId.value)
    maybeOpenGuestMigrationPrompt()
  }
  else if (next !== 'authenticated') {
    guestMigrationPrompt.value = null
    clearPendingGuestMigrationPrompt()
  }
})

watch(() => store.guestMigratableCount, (count) => {
  if (count <= 0)
    guestMigrationPrompt.value = null
})

watch([isAuthenticated, uid, sessionId], ([authed, nextUid, nextSessionId], [prevAuthed, prevUid, prevSessionId]) => {
  if (!authed || nextUid !== prevUid || nextSessionId !== prevSessionId || authed !== prevAuthed) {
    foregroundResume.handleSessionChanged()
    createSharedRequest.value = null
    quickCopyBannerListId.value = null
  }
})

watch(() => store.activeNav, (nav) => {
  if (nav.type !== 'shared' || nav.listId !== quickCopyBannerListId.value)
    quickCopyBannerListId.value = null
}, { deep: true })

watch(isAuthenticated, (authed) => {
  if (authed) {
    void refreshProfile()
    void sharedStore.syncProfileIfNeeded(displayName.value, avatarUrl.value)
    void sharedStore.refreshInventory()
  }
  else {
    store.clearPendingStartupSharedList()
    sharedStore.clearAll({ clearPendingSelect: true })
    if (store.activeNav.type === 'shared')
      store.activeNav = { type: 'smart', key: 'today' }
  }
  syncRealtimeState()
})

watch(uid, async (nextUid, prevUid) => {
  if (nextUid !== prevUid) {
    guestMigrationPrompt.value = null
    lastSelectedTask.value = null
    dismissToast()
    realtimeClient.stop()
    sharedStore.clearAll({ clearPendingSelect: true })
    await store.switchPartition(nextUid)
    flushMicrosoftFlashToast(store.activeUid)
    syncRealtimeState()
    if (isAuthenticated.value && nextUid) {
      maybeOpenGuestMigrationPrompt()
      void sharedStore.syncProfileIfNeeded(displayName.value, avatarUrl.value)
      await applyPendingStartupSharedList(nextUid)
    }
  }
})

watch([displayName, avatarUrl], ([nextName, nextAvatar]) => {
  if (isAuthenticated.value && nextName)
    void sharedStore.syncProfileIfNeeded(nextName, nextAvatar)
})

const navigableTasks = computed(() => {
  const exposed = listPaneRef.value?.navigableTasks
  if (exposed)
    return exposed
  if (store.activeNav.type === 'smart' && store.activeNav.key === 'completed')
    return store.completedTasks
  if (store.plannedGroups.length)
    return store.plannedGroups.flatMap(group => group.tasks)
  return store.activeTasks
})

watch(() => store.activeNav, () => {
  keyboardTaskId.value = null
}, { deep: true })

watch(navigableTasks, (list) => {
  if (keyboardTaskId.value && !list.some(item => item.id === keyboardTaskId.value))
    keyboardTaskId.value = null
})

useEventListener(window, 'online', () => {
  foregroundResume.handleOnline()
})

useEventListener(window, 'offline', () => {
  foregroundResume.handleOffline()
})

useIntervalFn(() => {
  store.refreshTodayKey()
}, 60_000)

useIntervalFn(() => {
  if (!isAuthenticated.value || document.visibilityState !== 'visible' || navigator.onLine === false || foregroundResume.shouldSuppressAutoPoll())
    return
  void sharedStore.refreshInventory()
}, 30_000)

useIntervalFn(() => {
  if (!isAuthenticated.value || !sharedStore.activeSharedListId || document.visibilityState !== 'visible' || navigator.onLine === false || foregroundResume.shouldSuppressAutoPoll())
    return
  void sharedStore.refreshSnapshot(sharedStore.activeSharedListId).catch(() => null)
}, 10_000)

useEventListener(document, 'visibilitychange', () => {
  foregroundResume.handleVisibilityChange()
})

async function moveKeyboardCursor(step: 1 | -1) {
  const list = navigableTasks.value
  if (!list.length)
    return
  const currentId = keyboardTaskId.value ?? store.selectedTaskId
  const currentIndex = currentId
    ? list.findIndex(item => item.id === currentId)
    : -1
  const nextIndex = currentIndex === -1
    ? (step === 1
        ? 0
        : list.length - 1)
    : Math.min(list.length - 1, Math.max(0, currentIndex + step))

  const nextId = list[nextIndex].id
  keyboardTaskId.value = nextId
  await nextTick()
  const rowEl = document.querySelector<HTMLElement>(`[data-task-id="${CSS.escape(nextId)}"]`)
  rowEl?.focus({ preventScroll: true })
  rowEl?.scrollIntoView({ block: 'nearest' })
}

useEventListener(document, 'focusin', (event: FocusEvent) => {
  const target = event.target as HTMLElement | null
  const rowEl = target?.closest<HTMLElement>('[data-task-id]')
  if (rowEl?.dataset.taskId)
    keyboardTaskId.value = rowEl.dataset.taskId
})

useEventListener(window, 'keydown', (event: KeyboardEvent) => {
  if (event.defaultPrevented)
    return
  if (event.isComposing || event.keyCode === 229)
    return

  const target = event.target as HTMLElement | null
  const tagName = target?.tagName
  const isTyping = tagName === 'INPUT' || tagName === 'TEXTAREA' || tagName === 'SELECT' || Boolean(target?.isContentEditable)
  const hasPopup = Boolean(document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]'))

  if (event.key === 'Escape') {
    if (shortcutsOpen.value) {
      shortcutsOpen.value = false
      return
    }
    if (hasPopup)
      return
    if (isTyping && target) {
      target.blur()
      return
    }
    if (mobileSidebarOpen.value) {
      mobileSidebarOpen.value = false
      return
    }
    if (sharedStore.selectedTaskId) {
      sharedStore.selectedTaskId = null
      return
    }
    if (store.selectedTaskId) {
      store.selectedTaskId = null
      return
    }
    keyboardTaskId.value = null
    return
  }

  if (isTyping || mobileSidebarOpen.value || event.metaKey || event.ctrlKey || event.altKey)
    return

  if (store.activeNav.type === 'shared')
    return

  if (event.key === '?' && shortcutsEnabled.value && (!hasPopup || shortcutsOpen.value)) {
    event.preventDefault()
    shortcutsOpen.value = !shortcutsOpen.value
    return
  }

  if (hasPopup || !shortcutsEnabled.value)
    return

  if (event.key === '/') {
    event.preventDefault()
    void listPaneRef.value?.focusSearch()
    return
  }

  const lower = event.key.toLowerCase()
  if (lower === 'n') {
    event.preventDefault()
    listPaneRef.value?.focusQuickAdd()
    return
  }

  if (event.key >= '1' && event.key <= '6') {
    event.preventDefault()
    const viewKey = SMART_VIEW_SHORTCUTS[Number(event.key) - 1]
    store.activeNav = { type: 'smart', key: viewKey }
    store.selectedTaskId = null
    return
  }

  if (lower === 'j' || event.key === 'ArrowDown') {
    event.preventDefault()
    void moveKeyboardCursor(1)
    return
  }

  if (lower === 'k' || event.key === 'ArrowUp') {
    event.preventDefault()
    void moveKeyboardCursor(-1)
    return
  }

  const isMultiSelect = Boolean(listPaneRef.value?.isMultiSelectMode)

  if (event.key === 'Enter' && keyboardTaskId.value && target === document.body) {
    event.preventDefault()
    if (isMultiSelect)
      listPaneRef.value?.toggleTaskSelection(keyboardTaskId.value)
    else
      store.selectedTaskId = keyboardTaskId.value
    return
  }

  if (event.key === ' ') {
    const rowEl = target?.closest<HTMLElement>('[data-task-id]')
    const isTaskRowFocus = Boolean(rowEl) && !target?.closest('button, a, input, textarea, select, [role="checkbox"]')
    const targetId = isTaskRowFocus
      ? rowEl?.dataset.taskId
      : (target === document.body
          ? keyboardTaskId.value
          : null)
    if (targetId) {
      event.preventDefault()
      if (isMultiSelect)
        listPaneRef.value?.toggleTaskSelection(targetId)
      else
        void listPaneRef.value?.toggleCompleteWithUndo(targetId)
    }
    return
  }

  if (isMultiSelect && (lower === 's' || lower === 't' || lower === 'd' || event.key === 'Delete' || event.key === 'Backspace')) {
    event.preventDefault()
    return
  }

  if (lower === 's') {
    const focusedRowId = target?.closest<HTMLElement>('[data-task-id]')?.dataset.taskId
    const activeId = focusedRowId ?? keyboardTaskId.value ?? store.selectedTaskId
    if (activeId) {
      event.preventDefault()
      void store.toggleTaskImportant(activeId)
    }
    return
  }

  if (lower === 't') {
    const focusedRowId = target?.closest<HTMLElement>('[data-task-id]')?.dataset.taskId
    const activeId = focusedRowId ?? keyboardTaskId.value ?? store.selectedTaskId
    if (activeId) {
      event.preventDefault()
      void store.toggleTaskMyDay(activeId)
    }
  }
})
</script>

<template>
  <div class="text-fg font-ui bg-bg flex w-full overflow-hidden h-svh">
    <div class="h-full hidden md:block">
      <AppSidebar
        @open-shortcuts="shortcutsOpen = true"
        @open-microsoft-import="microsoftImportOpen = true"
        @open-integrations="integrationsOpen = true"
        @open-downloads="downloadsOpen = true"
        @open-about="aboutOpen = true"
        @open-create-shared-list="openCreateSharedList"
        @open-shared-help="sharedHelpOpen = true"
      />
    </div>

    <Transition name="fade-backdrop">
      <div
        v-if="mobileSidebarOpen"
        class="bg-black/35 inset-0 fixed backdrop-blur-xs z-ylf-overlay md:hidden"
        @click="mobileSidebarOpen = false"
      />
    </Transition>

    <Transition name="sidebar-slide">
      <div
        v-if="mobileSidebarOpen"
        class="h-full max-w-[85vw] shadow-panel left-0 top-0 fixed z-ylf-modal md:hidden"
      >
        <AppSidebar
          @navigate="mobileSidebarOpen = false"
          @open-shortcuts="mobileSidebarOpen = false; shortcutsOpen = true"
          @open-microsoft-import="mobileSidebarOpen = false; microsoftImportOpen = true"
          @open-integrations="mobileSidebarOpen = false; integrationsOpen = true"
          @open-downloads="mobileSidebarOpen = false; downloadsOpen = true"
          @open-about="mobileSidebarOpen = false; aboutOpen = true"
          @open-create-shared-list="sourceId => { mobileSidebarOpen = false; openCreateSharedList(sourceId) }"
          @open-shared-help="mobileSidebarOpen = false; sharedHelpOpen = true"
        />
      </div>
    </Transition>

    <SharedListPane
      v-if="store.activeNav.type === 'shared'"
      :key="sharedStore.activeSharedListId ?? 'shared-none'"
      :show-quick-copy-banner="Boolean(quickCopyBannerListId && quickCopyBannerListId === sharedStore.activeSharedListId)"
      @open-sidebar="mobileSidebarOpen = true"
      @open-share-manage="shareManageOpen = true"
      @open-shared-help="sharedHelpOpen = true"
      @open-smart-add="payload => { smartSeed = payload; smartAddOpen = true }"
      @dismiss-quick-copy-banner="quickCopyBannerListId = null"
    />
    <TaskListPane
      v-else
      ref="listPaneRef"
      :keyboard-task-id="keyboardTaskId"
      @open-smart-add="payload => { smartSeed = payload; smartAddOpen = true }"
      @open-sidebar="mobileSidebarOpen = true"
      @copy-current-list-to-shared="openCreateSharedList"
    />

    <MobileTabBar @open-lists="mobileSidebarOpen = true" />

    <Transition name="drawer-slide" @after-leave="onDrawerAfterLeave">
      <div
        v-if="store.activeNav.type === 'shared' && sharedStore.selectedTask"
        key="shared-drawer"
        class="bg-[var(--todo-inspector-bg)] inset-0 fixed overflow-hidden z-ylf-modal lg:shrink-0 lg:h-full lg:w-372px lg:static lg:z-auto"
      >
        <SharedTaskDetailDrawer />
      </div>
      <div
        v-else-if="store.activeNav.type !== 'shared' && store.selectedTask"
        key="personal-drawer"
        class="bg-[var(--todo-inspector-bg)] inset-0 fixed overflow-hidden z-ylf-modal lg:shrink-0 lg:h-full lg:w-372px lg:static lg:z-auto"
      >
        <TaskDetailDrawer
          :task="drawerTask"
          :on-toggle-complete="id => listPaneRef?.toggleCompleteWithUndo(id, { immediate: true })"
        />
      </div>
    </Transition>

    <TodoToast />

    <CreateSharedListDialog
      v-if="createSharedRequest"
      :open="Boolean(createSharedRequest)"
      :request="createSharedRequest"
      @update:open="next => { if (!next) createSharedRequest = null }"
      @created="handleSharedListCreated"
      @opened-partial="handleSharedListOpenedPartial"
    />

    <ShareManageDialog
      v-if="shareManageOpen"
      v-model:open="shareManageOpen"
      :list-id="sharedStore.activeSharedListId"
    />

    <SharedHelpDialog
      v-if="sharedHelpOpen"
      v-model:open="sharedHelpOpen"
      @open-create="openCreateSharedList()"
      @open-join="handleJoinTokenFromHelp"
    />

    <ShortcutsDialog
      v-if="shortcutsOpen"
      v-model:open="shortcutsOpen"
      v-model:shortcuts-enabled="shortcutsEnabled"
    />

    <SmartAddDialog v-if="smartAddOpen" v-model:open="smartAddOpen" :seed="smartSeed?.text" :preset="smartSeed?.tag" @saved="smartSeed?.clear()" />
    <MicrosoftImportDialog
      v-if="microsoftImportOpen"
      v-model:open="microsoftImportOpen"
    />

    <IntegrationsDialog
      v-if="integrationsOpen"
      v-model:open="integrationsOpen"
    />

    <ClientDownloadsDialog
      v-if="downloadsOpen"
      v-model:open="downloadsOpen"
    />

    <AboutDialog
      v-if="aboutOpen"
      v-model:open="aboutOpen"
    />

    <GuestMigrationDialog
      v-if="guestMigrationPrompt"
      v-model:open="guestMigrationOpen"
      :list-count="guestMigrationPrompt.listCount"
      :task-count="guestMigrationPrompt.taskCount"
      @confirm="handleConfirmGuestMigration"
    />
  </div>
</template>
