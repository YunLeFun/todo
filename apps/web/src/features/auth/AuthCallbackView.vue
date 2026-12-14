<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { getTodoConfig } from '@/config/env'
import { readPendingInvite } from '@/features/shared/pending-invite'
import { PhoneVerificationRequiredError, UpgradeAuthAbortedError, useAuth } from './use-auth'

const router = useRouter()
const { completeCallback, startLogin } = useAuth()

async function handleRetryLogin() {
  const pendingInvite = readPendingInvite(getTodoConfig())
  await startLogin(pendingInvite
    ? { returnTo: '/join' }
    : undefined)
}

const errorMessage = ref<string | null>(null)
const isUpgradeAborted = ref(false)
const phoneBindingUrl = ref<string | null>(null)
const loading = ref(true)

onMounted(async () => {
  try {
    const params = new URLSearchParams(window.location.search)
    window.history.replaceState({}, '', '/auth/callback')
    const result = await completeCallback(params)
    await router.replace(result.returnTo || '/')
  }
  catch (error) {
    isUpgradeAborted.value = error instanceof UpgradeAuthAbortedError
    phoneBindingUrl.value = error instanceof PhoneVerificationRequiredError
      ? error.settingsUrl
      : null
    errorMessage.value = error instanceof Error
      ? error.message
      : '登录回调处理失败'
  }
  finally {
    loading.value = false
  }
})
</script>

<template>
  <main class="text-fg px-4 py-8 bg-bg-soft grid place-items-center min-h-svh">
    <section class="p-7 border border-border rounded-ylf-lg bg-surface max-w-420px w-full shadow-panel">
      <div class="mb-4 flex gap-3 items-center">
        <span class="text-brand rounded-ylf bg-brand-soft grid h-10 w-10 place-items-center">
          <span v-if="loading" class="i-lucide-loader-2 size-5 animate-spin" />
          <span v-else-if="errorMessage" class="i-lucide-alert-circle text-danger size-5" />
          <span v-else class="i-lucide-check size-5" />
        </span>
        <div>
          <h1 class="text-base text-fg font-semibold">
            {{ loading ? '正在完成云乐坊授权…' : errorMessage ? '授权未能完成' : '授权成功' }}
          </h1>
          <p class="text-xs text-fg-muted">
            {{ loading ? '正在核对账号主体并切换本地待办分区' : '你可以返回待办或重新发起授权' }}
          </p>
        </div>
      </div>

      <p v-if="errorMessage" class="text-sm text-danger-text mb-5 px-3.5 py-2.5 border border-danger/25 rounded-ylf-sm bg-danger-soft">
        {{ errorMessage }}
      </p>

      <div v-if="!loading" class="flex flex-wrap gap-2.5 items-center">
        <a
          v-if="phoneBindingUrl"
          :href="phoneBindingUrl"
          target="_blank"
          rel="noopener noreferrer"
          class="text-sm text-fg-onAccent font-medium px-4 py-2.5 rounded-ylf-sm bg-brand inline-flex flex-1 gap-1.5 cursor-pointer transition items-center justify-center hover:bg-brand-hover"
        >
          <span class="i-lucide-smartphone size-4.5" />
          前往绑定手机号
        </a>
        <button
          v-if="!isUpgradeAborted"
          type="button"
          class="text-sm font-medium px-4 py-2.5 rounded-ylf-sm inline-flex gap-1.5 cursor-pointer transition items-center justify-center"
          :class="phoneBindingUrl
            ? 'border border-border bg-surface text-fg hover:bg-bg-soft'
            : 'flex-1 bg-brand text-fg-onAccent hover:bg-brand-hover'"
          @click="handleRetryLogin"
        >
          <span class="i-lucide-refresh-cw size-4.5" />
          重新授权
        </button>
        <button
          type="button"
          class="text-sm font-medium px-4 py-2.5 rounded-ylf-sm inline-flex cursor-pointer transition items-center justify-center"
          :class="isUpgradeAborted
            ? 'bg-brand text-fg-onAccent flex-1 hover:bg-brand-hover'
            : 'border border-border bg-surface text-fg hover:bg-bg-soft'"
          @click="router.replace('/')"
        >
          {{ isUpgradeAborted ? '返回待办' : '返回本地模式' }}
        </button>
      </div>
    </section>
  </main>
</template>
