<script setup lang="ts">
import type { SharedInvitePreview } from './types'
import { computed, onMounted, shallowRef, watch } from 'vue'
import { useRouter } from 'vue-router'
import { getTodoConfig } from '@/config/env'
import { useAuth } from '@/features/auth'
import { useTodoStore } from '@/features/todos/store'
import { useToast } from '@/features/todos/use-toast'
import { SharedApiError } from './api-client'
import { capturePendingInviteFromWindow, clearPendingInvite, readPendingInvite } from './pending-invite'
import { useSharedListsStore } from './store'

const router = useRouter()
const { isAuthenticated, displayName, startLogin, uid } = useAuth()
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
const errorMessage = shallowRef<string | null>(null)
let previewRequestSeq = 0

function syncTokenFromStorage() {
  capturePendingInviteFromWindow(config)
  const pending = readPendingInvite(config)
  pendingToken.value = pending?.token ?? null
}

async function loadPreviewIfReady() {
  errorMessage.value = null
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
      if ([
        'invite_invalid',
        'invite_revoked',
        'invite_expired',
        'invite_exhausted',
      ].includes(error.code)) {
        clearPendingInvite(config)
      }
    }
    else {
      errorMessage.value = '暂时无法获取邀请详情，请稍后重试'
    }
  }
  finally {
    if (reqSeq === previewRequestSeq)
      loadingPreview.value = false
  }
}

onMounted(() => {
  syncTokenFromStorage()
  void loadPreviewIfReady()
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
  }
})

const hasToken = computed(() => Boolean(pendingToken.value))

async function handleLoginForInvite() {
  await startLogin({ returnTo: '/join' })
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
  try {
    await todoStore.switchPartition(uidSnapshot)
    if (uid.value !== uidSnapshot || pendingToken.value !== tokenSnapshot)
      return
    const result = await sharedStore.joinInvite(tokenSnapshot, displayName.value || undefined)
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
</script>

<template>
  <main class="text-fg px-4 bg-bg grid place-items-center min-h-svh">
    <section class="p-7 border border-border rounded-ylf-lg bg-surface max-w-440px w-full shadow-panel">
      <div class="mb-4 flex gap-3 items-center">
        <span class="text-brand rounded-ylf bg-brand-soft shrink-0 grid h-10 w-10 place-items-center">
          <span class="i-lucide-users size-5" />
        </span>
        <div>
          <h1 class="text-base text-fg font-semibold">
            共享项目清单邀请
          </h1>
          <p class="text-xs text-fg-muted">
            云待办 · 无需 GitHub，打开即可共同记录和推进待办
          </p>
        </div>
      </div>

      <template v-if="!hasToken && !preview">
        <p class="text-sm text-fg-muted mb-5">
          邀请口令不存在或已过期（15 分钟内有效）。请让清单发起人重新发送邀请链接。
        </p>
        <button
          type="button"
          class="text-sm text-fg-onAccent font-medium px-4 py-2.5 rounded-ylf-sm bg-brand w-full cursor-pointer hover:bg-brand-hover"
          @click="router.replace('/')"
        >
          返回云待办
        </button>
      </template>

      <template v-else-if="!isAuthenticated">
        <div class="text-sm text-fg-muted mb-5 p-3.5 border border-border rounded-ylf-sm bg-bg-soft/60 space-y-2">
          <p class="text-fg font-medium">
            你收到了一份共享项目清单邀请
          </p>
          <p class="text-xs leading-relaxed">
            登录后即可查看清单名称与成员信息并确认加入。若该实例启用了白名单或自建邀请码注册，请先联系发起人或管理员开通账号。
          </p>
        </div>

        <div class="flex gap-2.5">
          <button
            type="button"
            class="text-sm text-fg-onAccent font-medium px-4 py-2.5 rounded-ylf-sm bg-brand flex-1 cursor-pointer transition hover:bg-brand-hover"
            @click="handleLoginForInvite"
          >
            登录并查看邀请
          </button>
          <button
            type="button"
            class="text-sm text-fg font-medium px-4 py-2.5 border border-border rounded-ylf-sm bg-surface cursor-pointer transition hover:bg-bg-soft"
            @click="handleDismiss"
          >
            取消
          </button>
        </div>
      </template>

      <template v-else>
        <div v-if="loadingPreview" class="text-xs text-fg-muted py-6 text-center">
          正在核对邀请信息…
        </div>

        <div v-else-if="errorMessage" class="space-y-4">
          <p class="text-sm text-danger-text px-3.5 py-2.5 border border-danger/25 rounded-ylf-sm bg-danger-soft">
            {{ errorMessage }}
          </p>
          <button
            type="button"
            class="text-sm text-fg font-medium px-4 py-2.5 border border-border rounded-ylf-sm bg-surface w-full cursor-pointer hover:bg-bg-soft"
            @click="handleDismiss"
          >
            返回我的待办
          </button>
        </div>

        <div v-else-if="preview" class="space-y-5">
          <div class="p-4 border border-border rounded-ylf-sm bg-bg-soft/60 space-y-1.5">
            <div class="text-xs text-fg-muted">
              {{ preview.ownerDisplayName }} 邀请你共同管理
            </div>
            <div class="text-base text-fg font-semibold">
              {{ preview.listTitle }}
            </div>
            <div class="text-xs text-fg-muted">
              当前成员 {{ preview.memberCount }}/{{ preview.maxMembers }} 人
            </div>
          </div>

          <div class="flex gap-2.5">
            <button
              v-if="preview.alreadyMember"
              type="button"
              class="text-sm text-fg-onAccent font-medium px-4 py-2.5 rounded-ylf-sm bg-brand flex-1 cursor-pointer hover:bg-brand-hover"
              @click="handleOpenExisting"
            >
              你已在该清单中，立即打开
            </button>
            <button
              v-else
              type="button"
              :disabled="joining"
              class="text-sm text-fg-onAccent font-medium px-4 py-2.5 rounded-ylf-sm bg-brand flex-1 cursor-pointer transition hover:bg-brand-hover disabled:opacity-50"
              @click="handleConfirmJoin"
            >
              {{ joining ? '正在加入…' : '确认加入该共享清单' }}
            </button>
            <button
              type="button"
              class="text-sm text-fg font-medium px-4 py-2.5 border border-border rounded-ylf-sm bg-surface cursor-pointer hover:bg-bg-soft"
              @click="handleDismiss"
            >
              取消
            </button>
          </div>
        </div>
      </template>
    </section>
  </main>
</template>
