<script setup lang="ts">
import type { SharedInvitePreview } from './types'
import { computed, onBeforeUnmount, onMounted, shallowRef, watch } from 'vue'
import { useRouter } from 'vue-router'
import { getTodoConfig } from '@/config/env'
import { useAuth } from '@/features/auth'
import { useTodoStore } from '@/features/todos/store'
import { useToast } from '@/features/todos/use-toast'
import { SharedApiError } from './api-client'
import MemberAvatar from './MemberAvatar.vue'
import {
  capturePendingInviteFromWindow,
  clearPendingInvite,
  extractInviteTokenFromInput,
  readPendingInvite,
  savePendingInvite,
} from './pending-invite'
import { useSharedListsStore } from './store'

const TERMINAL_INVITE_ERROR_CODES = new Set([
  'invite_invalid',
  'invite_revoked',
  'invite_expired',
  'invite_exhausted',
])

const router = useRouter()
const { isAuthenticated, displayName, avatarUrl, startLogin, switchAccount, uid } = useAuth()
const todoStore = useTodoStore()
const sharedStore = useSharedListsStore()
const { showToast } = useToast()

const config = getTodoConfig()
const pendingToken = shallowRef<string | null>(null)
const preview = shallowRef<SharedInvitePreview | null>(null)
const previewForToken = shallowRef<string | null>(null)
const previewForUid = shallowRef<string | null>(null)
const loadingPreview = shallowRef(false)
const joining = shallowRef(false)
const redirectingAuth = shallowRef(false)
const avatarLoadFailed = shallowRef(false)
const errorMessage = shallowRef<string | null>(null)
const isTerminalError = shallowRef(false)
const manualInput = shallowRef('')
const manualError = shallowRef<string | null>(null)
let previewRequestSeq = 0

watch(avatarUrl, () => {
  avatarLoadFailed.value = false
})

function syncTokenFromStorage() {
  capturePendingInviteFromWindow(config)
  const pending = readPendingInvite(config)
  pendingToken.value = pending?.token ?? null
}

async function loadPreviewIfReady() {
  errorMessage.value = null
  isTerminalError.value = false
  preview.value = null
  previewForToken.value = null
  previewForUid.value = null
  const tokenSnapshot = pendingToken.value
  const uidSnapshot = uid.value
  if (!isAuthenticated.value || !tokenSnapshot || !uidSnapshot)
    return
  previewRequestSeq += 1
  const reqSeq = previewRequestSeq
  loadingPreview.value = true
  try {
    const fetched = await sharedStore.previewInvite(tokenSnapshot)
    if (
      reqSeq !== previewRequestSeq
      || !isAuthenticated.value
      || pendingToken.value !== tokenSnapshot
      || uid.value !== uidSnapshot
    ) {
      return
    }
    preview.value = fetched
    previewForToken.value = tokenSnapshot
    previewForUid.value = uidSnapshot
  }
  catch (error) {
    if (reqSeq !== previewRequestSeq || pendingToken.value !== tokenSnapshot || uid.value !== uidSnapshot)
      return
    if (error instanceof SharedApiError) {
      errorMessage.value = error.message
      if (TERMINAL_INVITE_ERROR_CODES.has(error.code)) {
        isTerminalError.value = true
        clearPendingInvite(config)
      }
    }
    else {
      errorMessage.value = '暂时无法获取邀请详情，请检查网络后重试'
    }
  }
  finally {
    if (reqSeq === previewRequestSeq)
      loadingPreview.value = false
  }
}

function handlePageShow() {
  redirectingAuth.value = false
}

onMounted(() => {
  if (typeof window !== 'undefined')
    window.addEventListener('pageshow', handlePageShow)
  syncTokenFromStorage()
})

onBeforeUnmount(() => {
  if (typeof window !== 'undefined')
    window.removeEventListener('pageshow', handlePageShow)
})

watch([isAuthenticated, uid, pendingToken], ([authed]) => {
  if (authed) {
    syncTokenFromStorage()
    void loadPreviewIfReady()
  }
  else {
    previewRequestSeq += 1
    preview.value = null
    previewForToken.value = null
    previewForUid.value = null
    errorMessage.value = null
    isTerminalError.value = false
  }
})

const hasToken = computed(() => Boolean(pendingToken.value))
const currentAccountLabel = computed(() => displayName.value || uid.value || '已登录用户')

async function handleLoginForInvite() {
  if (redirectingAuth.value)
    return
  redirectingAuth.value = true
  try {
    await startLogin({ returnTo: '/join' })
  }
  catch {
    redirectingAuth.value = false
  }
}

async function handleSwitchAccount() {
  if (joining.value || redirectingAuth.value)
    return
  redirectingAuth.value = true
  try {
    await switchAccount({ returnTo: '/join' })
  }
  catch {
    redirectingAuth.value = false
  }
}

function handleManualTokenSubmit() {
  const extracted = extractInviteTokenFromInput(manualInput.value)
  if (!extracted) {
    manualError.value = '请粘贴有效的共享邀请链接（含 #token=...）或邀请口令'
    return
  }
  const saved = savePendingInvite(config, extracted)
  if (!saved) {
    manualError.value = '无法保存邀请口令，请检查浏览器存储权限后重试'
    return
  }
  manualInput.value = ''
  manualError.value = null
  errorMessage.value = null
  isTerminalError.value = false
  pendingToken.value = saved.token
}

function handleResetToPaste() {
  previewRequestSeq += 1
  clearPendingInvite(config)
  pendingToken.value = null
  preview.value = null
  previewForToken.value = null
  previewForUid.value = null
  errorMessage.value = null
  isTerminalError.value = false
  manualError.value = null
}

async function handleConfirmJoin() {
  const tokenSnapshot = pendingToken.value
  const uidSnapshot = uid.value
  if (
    !tokenSnapshot
    || !uidSnapshot
    || joining.value
    || preview.value == null
    || previewForToken.value !== tokenSnapshot
    || previewForUid.value !== uidSnapshot
  ) {
    return
  }
  joining.value = true
  errorMessage.value = null
  isTerminalError.value = false
  try {
    await todoStore.switchPartition(uidSnapshot)
    if (uid.value !== uidSnapshot || pendingToken.value !== tokenSnapshot)
      return
    const result = await sharedStore.joinInvite(tokenSnapshot, displayName.value || undefined, avatarUrl.value)
    if (uid.value !== uidSnapshot)
      return
    clearPendingInvite(config)
    pendingToken.value = null
    sharedStore.pendingSelectListId = result.list.id
    showToast({
      message: result.status === 'already_member'
        ? `已进入共享清单「${result.list.title}」`
        : `已加入共享清单「${result.list.title}」`,
      tone: 'success',
    })
    await router.replace('/')
  }
  catch (error) {
    if (error instanceof SharedApiError && TERMINAL_INVITE_ERROR_CODES.has(error.code)) {
      isTerminalError.value = true
      clearPendingInvite(config)
    }
    errorMessage.value = error instanceof Error
      ? error.message
      : '加入共享清单失败，请稍后重试'
  }
  finally {
    joining.value = false
  }
}

async function handleOpenExisting() {
  const currentUid = uid.value
  const currentPreview = preview.value
  if (!currentPreview || !currentUid || previewForUid.value !== currentUid || previewForToken.value !== pendingToken.value)
    return
  await todoStore.switchPartition(currentUid)
  if (uid.value !== currentUid)
    return
  clearPendingInvite(config)
  sharedStore.pendingSelectListId = currentPreview.listId
  await router.replace('/')
}

function handleDismiss() {
  clearPendingInvite(config)
  void router.replace('/')
}

function formatExpiryDetail(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime()))
    return iso
  const seconds = Math.floor((date.getTime() - Date.now()) / 1000)
  if (seconds <= 0)
    return '已过期'
  if (seconds < 3600)
    return '即将过期（不足 1 小时）'
  const shortDate = `${date.getMonth() + 1}月${date.getDate()}日 ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
  if (seconds < 86400) {
    const hours = Math.max(1, Math.ceil(seconds / 3600))
    return `剩余 ${hours} 小时 · ${shortDate} 到期`
  }
  const days = Math.max(1, Math.ceil(seconds / 86400))
  return `剩余 ${days} 天 · ${shortDate} 到期`
}
</script>

<template>
  <main class="text-fg px-4 py-8 bg-bg-soft grid place-items-center min-h-svh">
    <div class="max-w-420px w-full space-y-5">
      <!-- Brand Header -->
      <header class="text-center flex flex-col gap-2.5 items-center">
        <img
          src="/todo-app-icon.svg"
          alt="云待办"
          class="rounded-ylf h-12 w-12 shadow-sm"
        >
        <div class="space-y-0.5">
          <h1 class="text-base text-fg tracking-tight font-semibold">
            云待办 · 共享项目清单邀请
          </h1>
          <p class="text-xs text-fg-muted">
            与协作者一起记录与推进待办事项
          </p>
        </div>
      </header>

      <!-- Main Card -->
      <section class="p-6 border border-border rounded-ylf-lg bg-surface shadow-panel sm:p-7">
        <!-- State 1: Missing or Cleared Token (Manual Paste Fallback) -->
        <template v-if="!hasToken && !preview && !errorMessage">
          <div class="space-y-4">
            <div class="space-y-1.5">
              <h2 class="text-base text-fg font-semibold">
                未检测到有效的邀请链接
              </h2>
              <p class="text-xs text-fg-muted leading-relaxed">
                请重新点击发起人分享的链接，或直接粘贴收到的邀请链接 / 口令：
              </p>
            </div>

            <form class="space-y-3" @submit.prevent="handleManualTokenSubmit">
              <div class="space-y-1.5">
                <input
                  v-model="manualInput"
                  type="text"
                  autocomplete="off"
                  spellcheck="false"
                  placeholder="粘贴 https://.../join#token=... 或邀请口令"
                  class="text-xs text-fg px-3 py-2.5 outline-none border border-border rounded-ylf-sm bg-bg-soft/60 w-full transition placeholder:text-fg-subtle focus:border-brand focus:bg-surface"
                  @input="manualError = null"
                >
                <p v-if="manualError" class="text-xs text-danger-text">
                  {{ manualError }}
                </p>
              </div>
              <button
                type="submit"
                class="text-sm text-fg-onAccent font-medium px-4 py-2.5 rounded-ylf-sm bg-brand w-full cursor-pointer transition hover:bg-brand-hover"
              >
                识别并查看邀请
              </button>
            </form>

            <button
              type="button"
              class="text-xs text-fg-muted font-medium py-1.5 rounded-ylf-sm w-full cursor-pointer transition hover:text-fg hover:bg-bg-soft"
              @click="router.replace('/')"
            >
              返回云待办
            </button>
          </div>
        </template>

        <!-- State 2: Unauthenticated -->
        <template v-else-if="!isAuthenticated">
          <div class="space-y-4">
            <div class="p-4 border border-border/80 rounded-ylf bg-bg-soft/70 space-y-3">
              <div class="text-sm text-fg font-semibold">
                你收到了一份共享清单邀请
              </div>
              <ul class="text-xs text-fg-muted space-y-2">
                <li class="flex gap-2 items-start">
                  <span class="i-lucide-check-circle-2 text-brand mt-0.5 shrink-0 size-3.5" />
                  <span>登录后即可查看清单名称与发起人信息</span>
                </li>
                <li class="flex gap-2 items-start">
                  <span class="i-lucide-users text-brand mt-0.5 shrink-0 size-3.5" />
                  <span>确认加入后，可与协作者实时同步待办与进度</span>
                </li>
                <li class="flex gap-2 items-start">
                  <span class="i-lucide-shield-check text-brand mt-0.5 shrink-0 size-3.5" />
                  <span>你的个人待办仍保持独立隐私，不会公开给他人</span>
                </li>
              </ul>
            </div>

            <div class="space-y-2">
              <button
                type="button"
                :disabled="redirectingAuth"
                class="text-sm text-fg-onAccent font-medium px-4 py-2.5 rounded-ylf-sm bg-brand inline-flex gap-2 w-full cursor-pointer transition items-center justify-center hover:bg-brand-hover disabled:opacity-60"
                @click="handleLoginForInvite"
              >
                <span v-if="redirectingAuth" class="i-lucide-loader-2 size-4 animate-spin" />
                <span>{{ redirectingAuth ? '正在前往登录…' : '登录云乐坊并查看邀请' }}</span>
              </button>
              <button
                type="button"
                class="text-xs text-fg-muted font-medium py-2 rounded-ylf-sm w-full cursor-pointer transition hover:text-fg hover:bg-bg-soft"
                @click="handleDismiss"
              >
                暂不加入，返回待办
              </button>
            </div>
          </div>
        </template>

        <!-- State 3: Authenticated -->
        <template v-else>
          <!-- Loading Skeleton -->
          <div v-if="loadingPreview" class="space-y-4">
            <div class="p-4 border border-border/70 rounded-ylf bg-bg-soft/60 animate-pulse space-y-3">
              <div class="flex gap-3 items-center">
                <div class="rounded-full bg-fg/10 shrink-0 h-8 w-8" />
                <div class="flex-1 space-y-2">
                  <div class="rounded-ylf-2xs bg-fg/10 h-3 w-28" />
                  <div class="rounded-ylf-2xs bg-fg/12 h-4 w-44" />
                </div>
              </div>
              <div class="flex gap-2">
                <div class="rounded-full bg-fg/8 h-5 w-24" />
                <div class="rounded-full bg-fg/8 h-5 w-32" />
              </div>
            </div>
            <div class="text-xs text-fg-muted flex gap-1.5 items-center justify-center">
              <span class="i-lucide-loader-2 size-3.5 animate-spin" />
              <span>正在核对邀请信息…</span>
            </div>
          </div>

          <!-- Error State -->
          <div v-else-if="errorMessage" class="space-y-4">
            <div class="text-sm text-danger-text px-3.5 py-3 border border-danger/25 rounded-ylf-sm bg-danger-soft flex gap-2.5 items-start">
              <span class="i-lucide-alert-circle mt-0.5 shrink-0 size-4" />
              <span class="leading-relaxed">{{ errorMessage }}</span>
            </div>

            <div class="space-y-2">
              <button
                v-if="!isTerminalError"
                type="button"
                class="text-sm text-fg-onAccent font-medium px-4 py-2.5 rounded-ylf-sm bg-brand w-full cursor-pointer transition hover:bg-brand-hover"
                @click="loadPreviewIfReady"
              >
                重新加载邀请
              </button>
              <button
                v-else
                type="button"
                class="text-sm text-fg-onAccent font-medium px-4 py-2.5 rounded-ylf-sm bg-brand w-full cursor-pointer transition hover:bg-brand-hover"
                @click="handleResetToPaste"
              >
                粘贴新的邀请链接
              </button>
              <button
                type="button"
                class="text-xs text-fg-muted font-medium py-2 rounded-ylf-sm w-full cursor-pointer transition hover:text-fg hover:bg-bg-soft"
                @click="handleDismiss"
              >
                返回我的待办
              </button>
            </div>
          </div>

          <!-- Invite Preview -->
          <div v-else-if="preview" class="space-y-4">
            <div class="p-4 border border-border/80 rounded-ylf bg-bg-soft/65 space-y-3.5">
              <div class="flex gap-3 items-start">
                <MemberAvatar
                  :name="preview.ownerDisplayName || '协作者'"
                  :uid="preview.listId"
                  :avatar-url="preview.ownerAvatarUrl"
                  size="md"
                />
                <div class="flex-1 min-w-0 space-y-1">
                  <div class="text-xs text-fg-muted truncate">
                    {{ preview.ownerDisplayName || '协作者' }} 邀请你加入
                  </div>
                  <div class="text-lg text-fg leading-snug font-semibold break-words">
                    {{ preview.listTitle }}
                  </div>
                </div>
              </div>

              <div class="flex flex-wrap gap-2">
                <span class="text-[11px] text-fg-muted px-2.5 py-1 border border-border/70 rounded-ylf-pill bg-surface inline-flex gap-1.5 items-center">
                  <span class="i-lucide-users text-brand size-3" />
                  <span>成员 {{ preview.memberCount }}/{{ preview.maxMembers }} 人</span>
                </span>
                <span class="text-[11px] text-fg-muted px-2.5 py-1 border border-border/70 rounded-ylf-pill bg-surface inline-flex gap-1.5 items-center">
                  <span class="i-lucide-clock text-brand size-3" />
                  <span>{{ formatExpiryDetail(preview.expiresAt) }}</span>
                </span>
              </div>

              <p class="text-xs text-fg-muted leading-relaxed">
                {{
                  preview.alreadyMember
                    ? '你已是该共享清单的成员，可以直接打开继续协作。'
                    : '加入后可共同新增、编辑与勾选待办，随时可在清单设置中退出。'
                }}
              </p>
            </div>

            <!-- Current Signed-in Identity -->
            <div class="px-3 py-2 border border-border/70 rounded-ylf-sm bg-bg-soft/45 flex gap-2 items-center justify-between">
              <div class="flex gap-2 min-w-0 items-center">
                <img
                  v-if="avatarUrl && !avatarLoadFailed"
                  :src="avatarUrl"
                  :alt="currentAccountLabel"
                  class="rounded-full shrink-0 h-5 w-5 ring-1 ring-black/10 object-cover dark:ring-white/15"
                  @error="avatarLoadFailed = true"
                >
                <MemberAvatar
                  v-else
                  :name="currentAccountLabel"
                  :uid="uid || undefined"
                  size="xs"
                />
                <span class="text-xs text-fg-muted truncate">
                  当前账号：<span class="text-fg font-medium">{{ currentAccountLabel }}</span>
                </span>
              </div>
              <button
                type="button"
                :disabled="joining || redirectingAuth"
                class="text-xs text-brand font-medium shrink-0 cursor-pointer disabled:opacity-50 hover:underline"
                @click="handleSwitchAccount"
              >
                切换账号
              </button>
            </div>

            <!-- Primary & Secondary Actions -->
            <div class="space-y-2">
              <button
                v-if="preview.alreadyMember"
                type="button"
                class="text-sm text-fg-onAccent font-medium px-4 py-2.5 rounded-ylf-sm bg-brand w-full cursor-pointer transition hover:bg-brand-hover"
                @click="handleOpenExisting"
              >
                打开共享清单
              </button>
              <button
                v-else
                type="button"
                :disabled="joining || redirectingAuth"
                class="text-sm text-fg-onAccent font-medium px-4 py-2.5 rounded-ylf-sm bg-brand inline-flex gap-2 w-full cursor-pointer transition items-center justify-center hover:bg-brand-hover disabled:opacity-50"
                @click="handleConfirmJoin"
              >
                <span v-if="joining" class="i-lucide-loader-2 size-4 animate-spin" />
                <span>{{ joining ? '正在加入…' : '确认加入该共享清单' }}</span>
              </button>
              <button
                type="button"
                :disabled="joining"
                class="text-xs text-fg-muted font-medium py-2 rounded-ylf-sm w-full cursor-pointer transition hover:text-fg hover:bg-bg-soft disabled:opacity-50"
                @click="handleDismiss"
              >
                暂不加入
              </button>
            </div>
          </div>
        </template>
      </section>
    </div>
  </main>
</template>
