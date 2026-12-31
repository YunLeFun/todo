<script setup lang="ts">
import type { AccountBalances } from '@yunlefun/auth'
import type { MyDayDisplayStrategy } from './myday-strategy'
import type { StartupViewOption } from './startup-view'
import type { CompletedCleanupSummary } from './store'
import { onClickOutside, useDocumentVisibility, useOnline } from '@vueuse/core'
import { fetchAccountBalances, formatAiPointBalance } from '@yunlefun/auth'
import { computed, nextTick, ref, shallowRef, watch } from 'vue'
import { DEFAULT_API_ORIGIN, getDeploymentId, getTodoClientDownloadsConfig, isRuntimeConfigDegraded, OFFICIAL_DEPLOYMENT_ID } from '@/config/env'
import { formatAuthUiText, formatReauthToast, formatStorageBytes, useAuth, useEntitlements } from '@/features/auth'
import { completionSoundEnabled } from '@/features/completion-sound'
import { accountReadOptions } from './account-usage'
import AccountUsageDialog from './AccountUsageDialog.vue'
import CleanupCompletedDialog from './CleanupCompletedDialog.vue'
import { formatRelativeTimestamp } from './date-utils'
import { MYDAY_STRATEGY_OPTIONS } from './myday-strategy'
import { STARTUP_VIEW_OPTIONS } from './startup-view'
import { GUEST_PARTITION, useTodoStore } from './store'
import { useToast } from './use-toast'

const emit = defineEmits<{
  openMicrosoftImport: []
  openIntegrations: []
  openDownloads: []
  openAbout: []
}>()

const downloadsConfig = computed(() => getTodoClientDownloadsConfig())

const store = useTodoStore()
const {
  config,
  status,
  uid,
  sessionId,
  profile,
  displayName,
  avatarUrl,
  isAuthenticated,
  needsReauth,
  reauthReason,
  needsProfileScopeUpgrade,
  refreshingProfile,
  canGlobalSignOut,
  startLogin,
  upgradeProfileScope,
  switchAccount,
  refreshProfile,
  signOut,
  signOutGlobal,
} = useAuth()
const { showToast } = useToast()
const isOnline = useOnline()
const customServer = config.apiOrigin !== DEFAULT_API_ORIGIN
const accountLabel = customServer ? '自建账号' : '云乐坊账号'
const degraded = isRuntimeConfigDegraded()

async function copyServer() {
  try {
    await navigator.clipboard.writeText(config.apiOrigin)
    const compatible = config.apiOrigin.startsWith('https://') && config.apiOrigin === config.authOrigin && config.resource === config.apiOrigin
    showToast({
      message: compatible ? '已复制同步服务地址，可粘贴到客户端的「同步服务」设置' : '已复制 API 地址。移动端快速接入需要 HTTPS 同源部署。',
      tone: 'success',
    })
  }
  catch {
    showToast({ message: `请手动复制同步服务地址：${config.apiOrigin}`, tone: 'warning' })
  }
}
const { entitlements, loading: entitlementsLoading, refreshEntitlements } = useEntitlements()
const accountRefreshing = computed(() => entitlementsLoading.value || refreshingProfile.value)

const tierBadge = computed(() => {
  const ent = entitlements.value
  if (!ent)
    return null
  if (ent.tier === 'member') {
    return {
      label: '云乐坊会员',
      cls: 'bg-brand-soft text-brand',
    }
  }
  if (ent.tier === 'self_hosted') {
    return {
      label: '自建模式',
      cls: 'bg-fg/8 text-fg-muted',
    }
  }
  if (ent.membershipStatus === 'unavailable') {
    return {
      label: '会员状态待确认',
      cls: 'bg-warning-soft text-warning-text',
    }
  }
  return {
    label: '免费基础版',
    cls: 'bg-fg/8 text-fg-muted',
  }
})

const storageQuotaSummary = computed(() => {
  const att = entitlements.value?.attachments
  if (!att?.enabled)
    return null
  if (att.quotaUnavailable || !att.quota) {
    return {
      unavailable: true as const,
      label: '云盘配额暂不可用',
    }
  }
  const { quotaBytes, usedBytes, todoUsedBytes, externalUsedBytes, reservedBytes, isOverQuota } = att.quota
  const occupiedBytes = usedBytes + reservedBytes
  const percent = quotaBytes > 0
    ? Math.min(100, Math.round((occupiedBytes / quotaBytes) * 100))
    : 100
  const breakdownParts: string[] = [`云待办 ${formatStorageBytes(todoUsedBytes)}`]
  if (externalUsedBytes > 0)
    breakdownParts.push(`其他应用 ${formatStorageBytes(externalUsedBytes)}`)
  if (reservedBytes > 0)
    breakdownParts.push(`上传中 ${formatStorageBytes(reservedBytes)}`)
  return {
    unavailable: false as const,
    usedLabel: formatStorageBytes(occupiedBytes),
    totalLabel: formatStorageBytes(quotaBytes),
    percent,
    isOverQuota,
    tooltip: `全站共享云盘：${breakdownParts.join(' · ')}`,
  }
})

const taskLimitSummary = computed(() => {
  const ent = entitlements.value
  if (!ent || ent.limits.maxTasks === null)
    return null
  const count = ent.usage.totalLiveTasks
  const max = ent.limits.maxTasks
  const completed = Math.max(0, ent.usage.totalLiveTasks - ent.usage.activeTasks)
  return {
    count,
    max,
    completed,
    nearLimit: count >= Math.floor(max * 0.8),
  }
})

const cleanupDialogOpen = ref(false)
const usageOpen = ref(false)
const menuOpen = ref(false)
const visibility = useDocumentVisibility()
const balances = ref<AccountBalances>()
const balancePreview = shallowRef<Promise<AccountBalances>>()
const balanceRefresh = ref(0)
const showBalances = computed(() => isAuthenticated.value && !!uid.value && !!sessionId.value
  && getDeploymentId(config) === OFFICIAL_DEPLOYMENT_ID)

watch([
  computed(() => usageOpen.value || (menuOpen.value && visibility.value === 'visible' && isOnline.value)),
  showBalances,
  uid,
  sessionId,
  balanceRefresh,
], async ([open, enabled, expectedUid, expectedSessionId], _, onCleanup) => {
  balances.value = undefined
  balancePreview.value = undefined
  if (!open || !enabled || !expectedUid || !expectedSessionId)
    return
  const controller = new AbortController()
  const signal = controller.signal
  onCleanup(() => controller.abort())
  try {
    balancePreview.value = accountReadOptions(expectedUid, expectedSessionId, signal).then(fetchAccountBalances)
    const result = await balancePreview.value
    if (!signal.aborted && uid.value === expectedUid && sessionId.value === expectedSessionId)
      balances.value = result
  }
  catch {
    if (!signal.aborted)
      balancePreview.value = undefined
  }
})
const activeSubmenu = ref<'root' | 'data-integrations' | 'startup-view' | 'myday-strategy'>('root')
const lastSubmenu = ref<'data-integrations' | 'startup-view' | 'myday-strategy'>('data-integrations')
const avatarLoadFailed = ref(false)
const rootRef = ref<HTMLElement | null>(null)
const triggerRef = ref<HTMLButtonElement | null>(null)
const startupViewTriggerRef = ref<HTMLButtonElement | null>(null)
const myDayStrategyTriggerRef = ref<HTMLButtonElement | null>(null)
const dataIntegrationsTriggerRef = ref<HTMLButtonElement | null>(null)
const menuRef = ref<HTMLDivElement | null>(null)
const backupInputRef = ref<HTMLInputElement | null>(null)
let pendingBackupImportTarget: { uid: string, sessionId: string | null } | null = null

const currentStartupViewLabel = computed(() =>
  STARTUP_VIEW_OPTIONS.find(opt => opt.key === store.startupView)?.label ?? '我的一天',
)

const currentMyDayStrategyLabel = computed(() =>
  MYDAY_STRATEGY_OPTIONS.find(opt => opt.key === store.myDayDisplayStrategy)?.shortLabel ?? '手动 + 今日 + 逾期',
)

function selectStartupView(option: StartupViewOption) {
  store.setStartupView(option)
}

function selectMyDayStrategy(strategy: MyDayDisplayStrategy) {
  store.setMyDayDisplayStrategy(strategy)
}

watch(avatarUrl, () => {
  avatarLoadFailed.value = false
})

onClickOutside(rootRef, () => {
  closeMenu(false)
})

const hasFriendlyName = computed(() => Boolean(profile.value?.name || profile.value?.preferredUsername))
const avatarInitial = computed(() => {
  const name = (displayName.value || '').trim()
  const first = name
    ? Array.from(name)[0]
    : ''
  return first
    ? first.toUpperCase()
    : ''
})

const authUi = computed(() => formatAuthUiText())
const accountTitle = computed(() => {
  if (isAuthenticated.value)
    return displayName.value || uid.value || accountLabel
  if (needsReauth.value)
    return authUi.value.accountTitleReauth
  return '本地离线模式'
})

const accountSubtitle = computed(() => {
  if (status.value === 'authenticated') {
    if (store.syncing)
      return '正在同步云端…'
    if (store.pendingCount > 0)
      return `待发送 ${store.pendingCount} 条更改`
    if (store.lastSyncedAt)
      return `同步于 ${formatRelativeTimestamp(store.lastSyncedAt, store.nowMs).label}`
    return '云端已连接'
  }
  if (status.value === 'reauth_required')
    return authUi.value.accountSubtitleReauth(store.pendingCount)
  return '数据仅保存在本机浏览器'
})

function getMenuItems(): HTMLElement[] {
  if (!menuRef.value)
    return []
  return [
    ...menuRef.value.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled), [role="menuitemcheckbox"]:not(:disabled), [role="menuitemradio"]:not(:disabled)'),
  ]
}

async function toggleMenu() {
  activeSubmenu.value = 'root'
  menuOpen.value = !menuOpen.value
  if (menuOpen.value) {
    if (isAuthenticated.value && (!hasFriendlyName.value || needsProfileScopeUpgrade.value === false))
      void refreshProfile({ force: !hasFriendlyName.value })
    if (isAuthenticated.value)
      void refreshEntitlements()
    await nextTick()
    getMenuItems()[0]?.focus()
  }
}

function closeMenu(restoreFocus = false) {
  menuOpen.value = false
  activeSubmenu.value = 'root'
  if (restoreFocus)
    triggerRef.value?.focus()
}

async function openSubmenu(target: 'data-integrations' | 'startup-view' | 'myday-strategy') {
  lastSubmenu.value = target
  activeSubmenu.value = target
  await nextTick()
  getMenuItems()[0]?.focus()
}

async function returnToRootMenu() {
  const origin = activeSubmenu.value === 'root'
    ? lastSubmenu.value
    : activeSubmenu.value
  activeSubmenu.value = 'root'
  await nextTick()
  const trigger = origin === 'startup-view'
    ? startupViewTriggerRef.value
    : origin === 'myday-strategy'
      ? myDayStrategyTriggerRef.value
      : dataIntegrationsTriggerRef.value
  ;(trigger ?? getMenuItems()[0])?.focus()
}

function handleMenuKeydown(event: KeyboardEvent) {
  const items = getMenuItems()
  if (!items.length)
    return
  const currentIndex = items.indexOf(document.activeElement as HTMLElement)

  if (event.key === 'Escape') {
    event.preventDefault()
    closeMenu(true)
  }
  else if (
    event.key === 'ArrowRight'
    && activeSubmenu.value === 'root'
    && document.activeElement === dataIntegrationsTriggerRef.value
  ) {
    event.preventDefault()
    void openSubmenu('data-integrations')
  }
  else if (
    event.key === 'ArrowRight'
    && activeSubmenu.value === 'root'
    && document.activeElement === startupViewTriggerRef.value
  ) {
    event.preventDefault()
    void openSubmenu('startup-view')
  }
  else if (
    event.key === 'ArrowRight'
    && activeSubmenu.value === 'root'
    && document.activeElement === myDayStrategyTriggerRef.value
  ) {
    event.preventDefault()
    void openSubmenu('myday-strategy')
  }
  else if (event.key === 'ArrowLeft' && activeSubmenu.value !== 'root') {
    event.preventDefault()
    void returnToRootMenu()
  }
  else if (event.key === 'ArrowDown') {
    event.preventDefault()
    items[(currentIndex + 1) % items.length]?.focus()
  }
  else if (event.key === 'ArrowUp') {
    event.preventDefault()
    items[(currentIndex - 1 + items.length) % items.length]?.focus()
  }
  else if (event.key === 'Home') {
    event.preventDefault()
    items[0]?.focus()
  }
  else if (event.key === 'End') {
    event.preventDefault()
    items[items.length - 1]?.focus()
  }
  else if (event.key === 'Tab') {
    closeMenu(false)
  }
}

async function handleRefreshAccountStatus() {
  if (!isAuthenticated.value || !isOnline.value || accountRefreshing.value)
    return
  balanceRefresh.value++
  await Promise.all([
    refreshProfile({ force: true }),
    refreshEntitlements({ force: true, refreshServer: true }),
  ])
}

async function handleSync() {
  closeMenu()
  const originUid = store.activeUid
  const originSessionId = sessionId.value
  if (isOnline.value)
    void refreshProfile({ force: true })
  const outcome = await store.syncNow()
  if (store.activeUid !== originUid || sessionId.value !== originSessionId)
    return
  if (outcome === 'synced' && store.pendingCount === 0) {
    showToast({ message: '已与云端保持同步', tone: 'success' })
  }
  else if (outcome === 'offline') {
    showToast({ message: '当前处于离线状态，恢复网络后将自动同步', tone: 'warning' })
  }
  else if (outcome === 'reauth_required') {
    showToast({
      message: formatReauthToast(reauthReason.value),
      tone: 'warning',
    })
  }
}

function openCleanupDialog() {
  closeMenu()
  cleanupDialogOpen.value = true
}

function handleCompletedCleaned(summary: CompletedCleanupSummary) {
  if (summary.isCloud)
    void refreshEntitlements({ force: true })
  const attHint = summary.affectedAttachmentCount > 0
    ? `，并同步清理 ${summary.affectedAttachmentCount} 个附件`
    : ''
  showToast({
    message: `已清理 ${summary.deletedCount} 条已完成待办${attHint}`,
    tone: 'success',
  })
}

async function handleExport() {
  closeMenu()
  try {
    const snapshot = await store.exportJson()
    const blob = new Blob([
      JSON.stringify(snapshot, null, 2),
    ], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = `yunlefun-todos-${new Date().toISOString().slice(0, 10)}.json`
    link.click()
    URL.revokeObjectURL(url)
    showToast({ message: '已导出 JSON 备份文件', tone: 'success' })
  }
  catch (error) {
    showToast({
      message: error instanceof Error
        ? error.message
        : '导出 JSON 备份失败，请稍后重试',
      tone: 'warning',
    })
  }
}

async function handleMigrateGuestData() {
  closeMenu()
  const outcome = await store.migrateGuestDataToActiveAccount()
  if (outcome.listsMigrated === 0 && outcome.tasksMigrated === 0) {
    showToast({ message: '本机离线数据已全部迁移过' })
    return
  }
  showToast({
    message: `已迁移 ${outcome.listsMigrated} 个清单与 ${outcome.tasksMigrated} 条待办至云端队列`,
    tone: 'success',
  })
}

function triggerImportBackup() {
  pendingBackupImportTarget = {
    uid: uid.value || GUEST_PARTITION,
    sessionId: sessionId.value,
  }
  closeMenu()
  backupInputRef.value?.click()
}

async function handleBackupFileChange(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  const target = pendingBackupImportTarget
  pendingBackupImportTarget = null
  if (!file)
    return
  try {
    const rawText = await file.text()
    const res = await store.importBackupJson(rawText, target
      ? { expectedUid: target.uid, expectedSessionId: target.sessionId }
      : undefined)
    if (res.error) {
      const committed = res.importedLists + res.importedTasks
      const msg = committed > 0
        ? `已部分导入 ${res.importedLists} 个清单、${res.importedTasks} 条待办，随后失败：${res.error}`
        : res.error
      showToast({ message: msg, tone: 'warning' })
      return
    }
    if (res.aborted) {
      showToast({ message: '当前账号已切换，已取消导入备份', tone: 'warning' })
      return
    }
    showToast({
      message: `已导入 ${res.importedLists} 个清单、${res.importedTasks} 条待办（跳过 ${res.skipped} 项已存在）`,
      tone: 'success',
    })
  }
  catch (error) {
    showToast({
      message: error instanceof Error
        ? error.message
        : '导入 JSON 备份失败',
      tone: 'warning',
    })
  }
}

async function handleSignOut() {
  closeMenu()
  try {
    signOut()
  }
  catch {
    showToast({ message: authUi.value.signOutFailed, tone: 'warning' })
    return
  }
  await store.switchPartition(null)
  showToast({ message: '已退出账号并切换为本地模式' })
}

async function handleGlobalSignOut() {
  closeMenu()
  try {
    signOutGlobal()
  }
  catch {
    showToast({ message: authUi.value.signOutFailed, tone: 'warning' })
    return
  }
  await store.switchPartition(null)
}

async function handleUpgradeProfileScope() {
  closeMenu()
  try {
    await upgradeProfileScope()
  }
  catch (error) {
    showToast({
      message: error instanceof Error
        ? error.message
        : '发起授权升级失败，请稍后重试',
      tone: 'warning',
    })
  }
}
</script>

<template>
  <AccountUsageDialog v-if="usageOpen" :preview="balancePreview" @close="usageOpen = false" />
  <div ref="rootRef" class="relative">
    <Transition name="popover-pop">
      <div
        v-if="menuOpen"
        ref="menuRef"
        role="menu"
        :aria-label="activeSubmenu === 'data-integrations' ? '数据与集成' : activeSubmenu === 'startup-view' ? '启动默认视图' : activeSubmenu === 'myday-strategy' ? '我的一天展示规则' : '账号与数据操作'"
        class="text-sm text-fg mb-2 p-1.5 border border-border rounded-ylf bg-surface min-w-232px w-full shadow-panel bottom-full left-0 absolute z-ylf-popover"
        @keydown="handleMenuKeydown"
      >
        <template v-if="activeSubmenu === 'root'">
          <div
            v-if="(isAuthenticated || (needsReauth && (hasFriendlyName || tierBadge))) && uid"
            class="px-2.5 py-1.5 space-y-1.5"
          >
            <div v-if="hasFriendlyName || tierBadge || isAuthenticated" class="flex gap-2 items-center justify-between">
              <div class="min-w-0">
                <p v-if="hasFriendlyName" class="text-xs text-fg font-semibold truncate">
                  {{ displayName }}
                </p>
                <p class="text-[11px] text-fg-muted font-mono truncate">
                  UID: {{ uid }}
                </p>
              </div>
              <div v-if="tierBadge || isAuthenticated" class="flex shrink-0 gap-1 items-center">
                <span
                  v-if="tierBadge"
                  class="text-[10px] font-medium px-1.5 py-0.5 rounded-ylf-pill"
                  :class="tierBadge.cls"
                >
                  {{ tierBadge.label }}
                </span>
                <button
                  v-if="isAuthenticated"
                  type="button"
                  :disabled="accountRefreshing || !isOnline"
                  aria-label="刷新账号资料与会员状态"
                  title="刷新账号资料与会员状态"
                  class="text-fg-muted rounded-ylf-xs grid h-5 w-5 cursor-pointer transition place-items-center hover:text-fg hover:bg-fg/5 disabled:opacity-50 disabled:cursor-not-allowed"
                  @click.stop="handleRefreshAccountStatus"
                >
                  <span class="i-lucide-refresh-cw size-3" :class="accountRefreshing ? 'animate-spin' : ''" />
                </button>
              </div>
            </div>

            <button v-if="showBalances" data-testid="account-balance" type="button" class="text-xs flex flex-wrap gap-1 w-full cursor-pointer items-center tabular-nums hover:text-brand" @click="usageOpen = true; menuOpen = false">
              <span class="mr-auto">账户余额</span>
              <span>AI 点数 {{ balances ? formatAiPointBalance(balances.availableMicroPoints) : '—' }} · 云币 {{ balances?.coin.toLocaleString('zh-CN') ?? '—' }}</span>
              <span class="i-lucide-chevron-right" />
            </button>

            <div v-if="storageQuotaSummary" :title="storageQuotaSummary.unavailable ? undefined : storageQuotaSummary.tooltip" class="space-y-1">
              <div class="text-[11px] flex gap-2 items-center justify-between">
                <span class="text-fg-muted">共享云盘</span>
                <span v-if="storageQuotaSummary.unavailable" class="text-warning-text">
                  {{ storageQuotaSummary.label }}
                </span>
                <span v-else class="tabular-nums" :class="storageQuotaSummary.isOverQuota ? 'text-danger-text font-medium' : 'text-fg'">
                  {{ storageQuotaSummary.usedLabel }} / {{ storageQuotaSummary.totalLabel }}
                </span>
              </div>
              <div v-if="!storageQuotaSummary.unavailable" class="rounded-full bg-fg/10 h-1 overflow-hidden">
                <div
                  class="h-full transition-all"
                  :class="storageQuotaSummary.isOverQuota ? 'bg-danger' : 'bg-brand'"
                  :style="{ width: `${storageQuotaSummary.percent}%` }"
                />
              </div>
            </div>

            <div v-if="taskLimitSummary" class="space-y-1">
              <div class="text-[11px] flex gap-2 items-center justify-between">
                <span class="text-fg-muted">待办条数</span>
                <span class="tabular-nums" :class="taskLimitSummary.nearLimit ? 'text-warning-text font-medium' : 'text-fg-muted'">
                  {{ taskLimitSummary.count }} / {{ taskLimitSummary.max }}
                </span>
              </div>
              <div v-if="taskLimitSummary.completed > 0 || taskLimitSummary.nearLimit" class="text-[11px] flex gap-2 items-center justify-between">
                <span class="text-fg-subtle tabular-nums">含已完成 {{ taskLimitSummary.completed }} 条</span>
                <button
                  type="button"
                  data-testid="quota-cleanup-completed"
                  class="text-brand font-medium cursor-pointer hover:underline"
                  @click="openCleanupDialog"
                >
                  清理已完成
                </button>
              </div>
            </div>

            <a
              v-if="entitlements?.tier === 'free' && downloadsConfig.membershipUrl"
              :href="downloadsConfig.membershipUrl"
              target="_blank"
              rel="noopener noreferrer"
              class="text-[11px] text-brand font-medium pt-0.5 inline-flex gap-1 items-center hover:underline"
            >
              <span>升级会员扩容共享云盘与无限待办</span>
              <span class="i-lucide-external-link size-3" />
            </a>
          </div>
          <div
            v-if="(isAuthenticated || (needsReauth && (hasFriendlyName || tierBadge))) && uid"
            class="my-1 bg-border h-px"
            role="separator"
          />
          <button
            v-if="isAuthenticated && needsProfileScopeUpgrade"
            type="button"
            role="menuitem"
            class="text-brand font-medium px-2.5 py-2 text-left outline-none rounded-ylf-sm flex gap-2 w-full cursor-pointer transition items-center focus-visible:bg-brand-soft hover:bg-brand-soft"
            @click="handleUpgradeProfileScope"
          >
            <span class="i-lucide-user-round-check shrink-0 size-4.5" />
            <span>同步昵称与头像（升级授权）</span>
          </button>

          <div v-if="degraded" class="text-xs text-warning-text px-2.5 py-2">
            无法读取同步服务配置，请检查 /runtime-config.json 后刷新页面。
          </div>
          <button
            v-else-if="customServer"
            type="button"
            role="menuitem"
            class="text-fg px-2.5 py-2 text-left rounded-ylf-sm flex gap-2 w-full cursor-pointer items-center hover:bg-bg-soft"
            @click="copyServer"
          >
            <span class="i-lucide-server shrink-0 size-4.5" />
            <span class="flex-1 min-w-0">
              复制同步服务地址
              <span class="text-xs text-fg-muted block select-text break-all">{{ config.apiOrigin }}</span>
            </span>
            <span class="i-lucide-copy shrink-0 size-4" />
          </button>
          <button
            v-if="!isAuthenticated"
            :disabled="degraded"
            type="button"
            role="menuitem"
            class="text-fg px-2.5 py-2 text-left outline-none rounded-ylf-sm flex gap-2 w-full cursor-pointer transition items-center focus-visible:text-brand hover:text-brand focus-visible:bg-brand-soft hover:bg-brand-soft"
            @click="closeMenu(); startLogin()"
          >
            <span class="i-lucide-log-in shrink-0 size-4.5" />
            <span>{{ needsReauth ? `重新授权${accountLabel}` : `登录${accountLabel}同步` }}</span>
          </button>

          <button
            v-if="isAuthenticated"
            type="button"
            role="menuitem"
            :disabled="store.syncing || !isOnline"
            class="text-fg px-2.5 py-2 text-left outline-none rounded-ylf-sm flex gap-2 w-full cursor-pointer transition items-center focus-visible:bg-bg-soft hover:bg-bg-soft disabled:opacity-55 disabled:cursor-not-allowed dark:focus-visible:bg-surface-raised dark:hover:bg-surface-raised"
            @click="handleSync"
          >
            <span
              class="shrink-0 size-4.5"
              :class="!isOnline
                ? 'i-lucide-wifi-off text-palette-coral'
                : ['i-lucide-refresh-cw', store.syncing ? 'animate-spin' : '']"
            />
            <span>{{ !isOnline ? '当前离线，无法同步' : store.syncing ? '正在同步…' : '立即同步云端' }}</span>
          </button>

          <button
            v-if="isAuthenticated && store.guestMigratableCount > 0"
            type="button"
            role="menuitem"
            class="text-fg px-2.5 py-2 text-left outline-none rounded-ylf-sm flex gap-2 w-full cursor-pointer transition items-center focus-visible:text-brand hover:text-brand focus-visible:bg-brand-soft hover:bg-brand-soft"
            @click="handleMigrateGuestData"
          >
            <span class="i-lucide-folder-input shrink-0 size-4.5" />
            <span>导入本机离线数据（{{ store.guestMigratableCount }} 项）</span>
          </button>

          <button
            ref="startupViewTriggerRef"
            type="button"
            role="menuitem"
            data-testid="startup-view-trigger"
            aria-haspopup="menu"
            :aria-expanded="false"
            class="text-fg px-2.5 py-2 text-left outline-none rounded-ylf-sm flex gap-2 w-full cursor-pointer transition items-center focus-visible:bg-bg-soft hover:bg-bg-soft dark:focus-visible:bg-surface-raised dark:hover:bg-surface-raised"
            @click="openSubmenu('startup-view')"
          >
            <span class="i-lucide-layout-panel-top shrink-0 size-4.5" />
            <span class="flex-1 truncate">启动默认视图</span>
            <span class="text-xs text-fg-muted shrink-0">{{ currentStartupViewLabel }}</span>
            <span class="i-lucide-chevron-right text-fg-muted shrink-0 size-4" />
          </button>

          <button
            type="button"
            role="menuitemcheckbox"
            data-testid="completion-sound-toggle"
            :aria-checked="completionSoundEnabled"
            class="text-fg px-2.5 py-2 text-left outline-none rounded-ylf-sm flex gap-2 w-full cursor-pointer transition items-center focus-visible:bg-bg-soft hover:bg-bg-soft dark:focus-visible:bg-surface-raised dark:hover:bg-surface-raised"
            @click="completionSoundEnabled = !completionSoundEnabled"
          >
            <span class="i-lucide-volume-2 shrink-0 size-4.5" />
            <span class="flex-1 truncate">完成待办提示音</span>
            <span class="text-xs text-fg-muted">{{ completionSoundEnabled ? '开启' : '关闭' }}</span>
          </button>

          <button
            ref="myDayStrategyTriggerRef"
            type="button"
            role="menuitem"
            data-testid="myday-strategy-menu-trigger"
            aria-haspopup="menu"
            :aria-expanded="false"
            class="text-fg px-2.5 py-2 text-left outline-none rounded-ylf-sm flex gap-2 w-full cursor-pointer transition items-center focus-visible:bg-bg-soft hover:bg-bg-soft dark:focus-visible:bg-surface-raised dark:hover:bg-surface-raised"
            @click="openSubmenu('myday-strategy')"
          >
            <span class="i-lucide-sun shrink-0 size-4.5" />
            <span class="flex-1 truncate">我的一天规则</span>
            <span class="text-xs text-fg-muted shrink-0 max-w-96px truncate">{{ currentMyDayStrategyLabel }}</span>
            <span class="i-lucide-chevron-right text-fg-muted shrink-0 size-4" />
          </button>

          <button
            ref="dataIntegrationsTriggerRef"
            type="button"
            role="menuitem"
            aria-haspopup="menu"
            :aria-expanded="false"
            class="text-fg px-2.5 py-2 text-left outline-none rounded-ylf-sm flex gap-2 w-full cursor-pointer transition items-center focus-visible:bg-bg-soft hover:bg-bg-soft dark:focus-visible:bg-surface-raised dark:hover:bg-surface-raised"
            @click="openSubmenu('data-integrations')"
          >
            <span class="i-lucide-database shrink-0 size-4.5" />
            <span class="flex-1 truncate">数据与集成</span>
            <span class="i-lucide-chevron-right text-fg-muted shrink-0 size-4" />
          </button>

          <button
            v-if="isAuthenticated"
            type="button"
            role="menuitem"
            class="text-fg px-2.5 py-2 text-left outline-none rounded-ylf-sm flex gap-2 w-full cursor-pointer transition items-center focus-visible:text-brand hover:text-brand focus-visible:bg-brand-soft hover:bg-brand-soft"
            @click="closeMenu(); switchAccount()"
          >
            <span class="i-lucide-arrow-left-right shrink-0 size-4.5" />
            <span>切换{{ accountLabel }}</span>
          </button>

          <div class="my-1 bg-border h-px" role="separator" />

          <button
            type="button"
            role="menuitem"
            class="text-fg px-2.5 py-2 text-left outline-none rounded-ylf-sm flex gap-2 w-full cursor-pointer transition items-center focus-visible:bg-bg-soft hover:bg-bg-soft dark:focus-visible:bg-surface-raised dark:hover:bg-surface-raised"
            @click="closeMenu(); emit('openDownloads')"
          >
            <span class="i-lucide-smartphone shrink-0 size-4.5" />
            <span>下载客户端（iOS / macOS / Android / 桌面端）</span>
          </button>

          <a
            v-if="downloadsConfig.docsUrl"
            role="menuitem"
            :href="downloadsConfig.docsUrl"
            target="_blank"
            rel="noopener noreferrer"
            class="text-fg px-2.5 py-2 text-left outline-none rounded-ylf-sm flex gap-2 w-full cursor-pointer transition items-center focus-visible:bg-bg-soft hover:bg-bg-soft dark:focus-visible:bg-surface-raised dark:hover:bg-surface-raised"
            @click="closeMenu()"
          >
            <span class="i-lucide-book-open shrink-0 size-4.5" />
            <span>开发者与接入文档</span>
          </a>

          <a
            role="menuitem"
            :href="`${config.apiOrigin}/docs`"
            target="_blank"
            rel="noopener noreferrer"
            class="text-fg px-2.5 py-2 text-left outline-none rounded-ylf-sm flex gap-2 w-full cursor-pointer transition items-center focus-visible:bg-bg-soft hover:bg-bg-soft dark:focus-visible:bg-surface-raised dark:hover:bg-surface-raised"
            @click="closeMenu()"
          >
            <span class="i-lucide-file-code-2 shrink-0 size-4.5" />
            <span>API 交互文档</span>
          </a>

          <button
            type="button"
            role="menuitem"
            class="text-fg px-2.5 py-2 text-left outline-none rounded-ylf-sm flex gap-2 w-full cursor-pointer transition items-center focus-visible:bg-bg-soft hover:bg-bg-soft dark:focus-visible:bg-surface-raised dark:hover:bg-surface-raised"
            @click="closeMenu(); emit('openAbout')"
          >
            <span class="i-lucide-info shrink-0 size-4.5" />
            <span>关于云待办</span>
          </button>

          <template v-if="isAuthenticated || needsReauth">
            <div class="my-1 bg-border h-px" role="separator" />
            <button
              type="button"
              role="menuitem"
              class="text-danger-text px-2.5 py-2 text-left outline-none rounded-ylf-sm flex gap-2 w-full cursor-pointer transition items-center focus-visible:bg-danger-soft hover:bg-danger-soft"
              @click="handleSignOut"
            >
              <span class="i-lucide-log-out shrink-0 size-4.5" />
              <span>退出账号（切回本地）</span>
            </button>
            <button
              v-if="canGlobalSignOut"
              type="button"
              role="menuitem"
              class="text-fg-muted px-2.5 py-2 text-left outline-none rounded-ylf-sm flex gap-2 w-full cursor-pointer transition items-center focus-visible:text-danger-text hover:text-danger-text focus-visible:bg-danger-soft hover:bg-danger-soft"
              @click="handleGlobalSignOut"
            >
              <span class="i-lucide-shield-off shrink-0 size-4.5" />
              <span>退出云乐坊全局登录</span>
            </button>
          </template>
        </template>

        <template v-else-if="activeSubmenu === 'startup-view'">
          <button
            type="button"
            role="menuitem"
            class="text-fg px-2.5 py-2 text-left outline-none rounded-ylf-sm flex gap-2 w-full cursor-pointer transition items-center focus-visible:bg-bg-soft hover:bg-bg-soft dark:focus-visible:bg-surface-raised dark:hover:bg-surface-raised"
            @click="returnToRootMenu"
          >
            <span class="i-lucide-chevron-left text-fg-muted shrink-0 size-4" />
            <span class="font-medium flex-1 truncate">启动默认视图</span>
          </button>

          <div class="my-1 bg-border h-px" role="separator" />

          <div class="text-[11px] text-fg-muted leading-relaxed px-2.5 py-1">
            决定每次打开网页版时默认进入的页面，仅保存在当前浏览器。
          </div>

          <button
            v-for="opt in STARTUP_VIEW_OPTIONS"
            :key="opt.key"
            type="button"
            role="menuitemradio"
            :data-testid="`startup-view-option-${opt.key}`"
            :aria-checked="store.startupView === opt.key"
            class="text-fg px-2.5 py-2 text-left outline-none rounded-ylf-sm flex gap-2 w-full cursor-pointer transition items-center focus-visible:bg-bg-soft hover:bg-bg-soft dark:focus-visible:bg-surface-raised dark:hover:bg-surface-raised"
            @click="selectStartupView(opt.key)"
          >
            <span
              class="shrink-0 size-4"
              :class="store.startupView === opt.key ? 'i-lucide-check text-brand' : 'opacity-0'"
            />
            <span class="flex-1 truncate">{{ opt.label }}</span>
          </button>
        </template>

        <template v-else-if="activeSubmenu === 'myday-strategy'">
          <button
            type="button"
            role="menuitem"
            class="text-fg px-2.5 py-2 text-left outline-none rounded-ylf-sm flex gap-2 w-full cursor-pointer transition items-center focus-visible:bg-bg-soft hover:bg-bg-soft dark:focus-visible:bg-surface-raised dark:hover:bg-surface-raised"
            @click="returnToRootMenu"
          >
            <span class="i-lucide-chevron-left text-fg-muted shrink-0 size-4" />
            <span class="font-medium flex-1 truncate">我的一天展示规则</span>
          </button>

          <div class="my-1 bg-border h-px" role="separator" />

          <div class="text-[11px] text-fg-muted leading-relaxed px-2.5 py-1">
            决定「我的一天」列表、计数、今日建议里包含哪些待办，仅保存在当前浏览器。
          </div>

          <button
            v-for="opt in MYDAY_STRATEGY_OPTIONS"
            :key="opt.key"
            type="button"
            role="menuitemradio"
            :data-testid="`myday-strategy-option-${opt.key}`"
            :aria-checked="store.myDayDisplayStrategy === opt.key"
            class="text-fg px-2.5 py-2 text-left outline-none rounded-ylf-sm flex gap-2 w-full cursor-pointer transition items-start focus-visible:bg-bg-soft hover:bg-bg-soft dark:focus-visible:bg-surface-raised dark:hover:bg-surface-raised"
            @click="selectMyDayStrategy(opt.key)"
          >
            <span
              class="mt-0.5 shrink-0 size-4"
              :class="store.myDayDisplayStrategy === opt.key ? 'i-lucide-check text-brand' : 'opacity-0'"
            />
            <span class="flex-1 min-w-0">
              <span class="text-xs font-medium block truncate">{{ opt.label }}</span>
              <span class="text-[11px] text-fg-muted leading-snug block">{{ opt.description }}</span>
            </span>
          </button>
        </template>

        <template v-else>
          <button
            type="button"
            role="menuitem"
            class="text-fg px-2.5 py-2 text-left outline-none rounded-ylf-sm flex gap-2 w-full cursor-pointer transition items-center focus-visible:bg-bg-soft hover:bg-bg-soft dark:focus-visible:bg-surface-raised dark:hover:bg-surface-raised"
            @click="returnToRootMenu"
          >
            <span class="i-lucide-chevron-left text-fg-muted shrink-0 size-4" />
            <span class="font-medium flex-1 truncate">数据与集成</span>
          </button>

          <div class="my-1 bg-border h-px" role="separator" />

          <div class="text-[11px] text-fg-muted font-medium px-2.5 pb-0.5 pt-1">
            本地备份
          </div>
          <button
            type="button"
            role="menuitem"
            class="text-fg px-2.5 py-2 text-left outline-none rounded-ylf-sm flex gap-2 w-full cursor-pointer transition items-center focus-visible:bg-bg-soft hover:bg-bg-soft dark:focus-visible:bg-surface-raised dark:hover:bg-surface-raised"
            @click="handleExport"
          >
            <span class="i-lucide-download shrink-0 size-4.5" />
            <span>导出 JSON 备份</span>
          </button>
          <button
            type="button"
            role="menuitem"
            class="text-fg px-2.5 py-2 text-left outline-none rounded-ylf-sm flex gap-2 w-full cursor-pointer transition items-center focus-visible:bg-bg-soft hover:bg-bg-soft dark:focus-visible:bg-surface-raised dark:hover:bg-surface-raised"
            @click="triggerImportBackup"
          >
            <span class="i-lucide-upload shrink-0 size-4.5" />
            <span>导入 JSON 备份</span>
          </button>
          <button
            type="button"
            role="menuitem"
            data-testid="menu-cleanup-completed"
            class="text-fg px-2.5 py-2 text-left outline-none rounded-ylf-sm flex gap-2 w-full cursor-pointer transition items-center focus-visible:bg-bg-soft hover:bg-bg-soft dark:focus-visible:bg-surface-raised dark:hover:bg-surface-raised"
            @click="openCleanupDialog"
          >
            <span class="i-lucide-trash-2 shrink-0 size-4.5" />
            <span>清理已完成待办</span>
          </button>

          <div class="my-1 bg-border h-px" role="separator" />

          <div class="text-[11px] text-fg-muted font-medium px-2.5 pb-0.5 pt-1">
            迁移与外部集成
          </div>
          <button
            type="button"
            role="menuitem"
            class="text-fg px-2.5 py-2 text-left outline-none rounded-ylf-sm flex gap-2 w-full cursor-pointer transition items-center focus-visible:bg-bg-soft hover:bg-bg-soft dark:focus-visible:bg-surface-raised dark:hover:bg-surface-raised"
            @click="closeMenu(); emit('openMicrosoftImport')"
          >
            <span class="i-lucide-cloud-download shrink-0 size-4.5" />
            <span class="flex-1 truncate">从微软 To Do 搬家</span>
          </button>
          <button
            type="button"
            role="menuitem"
            title="配置 Dot. 墨水屏待办摘要推送"
            class="text-fg px-2.5 py-2 text-left outline-none rounded-ylf-sm flex gap-2 w-full cursor-pointer transition items-center focus-visible:bg-bg-soft hover:bg-bg-soft dark:focus-visible:bg-surface-raised dark:hover:bg-surface-raised"
            @click="closeMenu(); emit('openIntegrations')"
          >
            <span class="i-lucide-monitor-smartphone shrink-0 size-4.5" />
            <span class="flex-1 truncate">Dot. 墨水屏</span>
          </button>
        </template>
      </div>
    </Transition>

    <input
      ref="backupInputRef"
      type="file"
      accept="application/json,.json"
      class="hidden"
      @change="handleBackupFileChange"
    >

    <CleanupCompletedDialog
      v-model:open="cleanupDialogOpen"
      @cleaned="handleCompletedCleaned"
      @export-backup="handleExport"
    />

    <button
      ref="triggerRef"
      type="button"
      aria-haspopup="menu"
      :aria-expanded="menuOpen"
      :title="isAuthenticated && uid ? `${accountTitle} (UID: ${uid})` : undefined"
      class="px-2.5 py-2 text-left rounded-ylf flex gap-2.5 w-full cursor-pointer transition items-center hover:bg-fg/5"
      @click="toggleMenu"
    >
      <span
        class="text-sm font-semibold rounded-ylf-pill shrink-0 grid h-8 w-8 place-items-center overflow-hidden"
        :class="isAuthenticated ? 'bg-brand-soft text-brand' : needsReauth ? 'bg-warning-soft text-warning-text' : 'bg-fg/8 text-fg-muted'"
      >
        <img
          v-if="isAuthenticated && avatarUrl && !avatarLoadFailed"
          :src="avatarUrl"
          :alt="accountTitle"
          referrerpolicy="no-referrer"
          loading="lazy"
          class="h-full w-full object-cover"
          @error="avatarLoadFailed = true"
        >
        <span v-else-if="isAuthenticated && hasFriendlyName && avatarInitial">{{ avatarInitial }}</span>
        <span v-else-if="isAuthenticated" class="i-lucide-cloud size-4.5" />
        <span v-else-if="needsReauth" class="i-lucide-key-round size-4.5" />
        <span v-else class="i-lucide-hard-drive size-4.5" />
      </span>

      <span class="flex-1 min-w-0">
        <span class="text-xs text-fg font-semibold block truncate">{{ accountTitle }}</span>
        <span class="text-[11px] text-fg-muted block truncate">{{ accountSubtitle }}</span>
      </span>

      <span
        class="i-lucide-chevrons-up-down text-fg-subtle shrink-0 size-4 transition-transform"
        :class="{ 'rotate-180 text-fg': menuOpen }"
      />
    </button>
  </div>
</template>
