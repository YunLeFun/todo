<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { getTodoConfig } from '@/config/env'
import { readPendingInvite } from '@/features/shared/pending-invite'
import { formatAuthUiText } from './error-messages'
import { AccountAccessDeniedError, PhoneVerificationRequiredError, UpgradeAuthAbortedError, useAuth } from './use-auth'

const router = useRouter()
const { completeCallback, startLogin, switchAccount, uid, callbackRetryReturnTo } = useAuth()
const ui = computed(() => formatAuthUiText())
const failure = ref<Error>()
const redirecting = ref(false)
const bindingUrl = computed(() => failure.value instanceof PhoneVerificationRequiredError
  ? failure.value.settingsUrl
  : null)
const denied = computed(() => failure.value instanceof AccountAccessDeniedError)
const aborted = computed(() => failure.value instanceof UpgradeAuthAbortedError)
const title = computed(() => {
  if (!failure.value)
    return ui.value.callbackLoadingTitle
  if (bindingUrl.value)
    return ui.value.callbackPhoneTitle
  if (failure.value instanceof AccountAccessDeniedError)
    return failure.value.title
  if (aborted.value)
    return ui.value.callbackAbortedTitle
  return ui.value.callbackFailedTitle
})

async function authorize(changeAccount = false) {
  if (redirecting.value)
    return
  redirecting.value = true
  try {
    const retryTarget = callbackRetryReturnTo.value
    const returnTo = retryTarget && retryTarget !== '/'
      ? retryTarget
      : (readPendingInvite(getTodoConfig())
          ? '/join'
          : '/')
    await (changeAccount ? switchAccount : startLogin)({ returnTo })
  }
  catch (error) {
    failure.value = error instanceof Error
      ? error
      : new Error(ui.value.callbackOpenFailed)
    redirecting.value = false
  }
}

onMounted(async () => {
  try {
    const params = new URLSearchParams(window.location.search)
    window.history.replaceState({ ...window.history.state, current: '/auth/callback' }, '', '/auth/callback')
    const result = await completeCallback(params)
    await router.replace(result.returnTo || '/')
  }
  catch (error) {
    failure.value = error instanceof Error
      ? error
      : new Error(ui.value.callbackLoginFailed)
  }
})
</script>

<template>
  <main class="text-fg px-4 py-8 bg-bg-soft grid place-items-center min-h-svh">
    <section class="p-6 border border-border rounded-ylf-xl bg-surface max-w-420px w-full shadow-panel sm:p-8" aria-labelledby="auth-title">
      <header class="text-sm font-semibold flex gap-2.5 items-center">
        <img class="rounded-ylf-sm" src="/todo-app-icon.svg" alt="" width="32" height="32">
        {{ ui.callbackProductName }}
        <span class="text-xs text-fg-muted font-normal ml-auto flex gap-1.5 items-center">
          <span class="i-lucide-shield-check size-4" />
          {{ ui.callbackAccountLabel }}
        </span>
      </header>

      <div class="mt-6 pt-5 border-t border-border" aria-live="polite">
        <h1 id="auth-title" class="text-xl font-semibold flex gap-2 items-center">
          <span v-if="!failure" class="i-lucide-loader-2 text-brand size-5 motion-safe:animate-spin" />
          {{ title }}
        </h1>
        <p class="text-sm text-fg-muted leading-relaxed mt-2 [overflow-wrap:anywhere]">
          {{ failure?.message || ui.callbackLoadingSubtitle }}
        </p>
      </div>

      <div v-if="failure" class="mt-6 flex flex-col gap-2">
        <a v-if="bindingUrl" :href="bindingUrl" target="_blank" rel="noopener noreferrer" class="action primary">
          {{ ui.callbackBindPhone }}
          <span class="i-lucide-external-link size-4" />
        </a>
        <button v-if="denied" class="action primary" :disabled="redirecting" @click="authorize(true)">
          <span class="i-lucide-users size-4" />
          {{ ui.callbackSwitchAccount }}
        </button>
        <button v-if="!aborted" class="action" :class="bindingUrl || denied ? 'secondary' : 'primary'" :disabled="redirecting" @click="authorize()">
          <span class="i-lucide-refresh-cw size-4" />
          {{ ui.reauthButton }}
        </button>
        <button class="action" :class="aborted ? 'primary' : 'quiet'" :disabled="redirecting" @click="router.replace('/')">
          {{ aborted || uid ? ui.callbackBackToTodos : ui.callbackBackToLocal }}
        </button>
      </div>
    </section>
  </main>
</template>

<style scoped>
.action {
  display: flex;
  justify-content: center;
  align-items: center;
  gap: 0.5rem;
  min-height: 2.75rem;
  border-radius: var(--ylf-radius);
  font-size: 0.875rem;
  font-weight: 500;
  cursor: pointer;
}
.action:disabled {
  opacity: 0.6;
  cursor: progress;
}
.primary {
  color: var(--ylf-c-text-on-accent, #fff);
  background: var(--ylf-c-brand);
}
.primary:hover {
  background: var(--ylf-c-brand-hover);
}
.secondary {
  background: var(--ylf-c-bg-soft);
}
.quiet {
  color: var(--ylf-c-text-2);
}
.secondary:hover,
.quiet:hover {
  color: var(--ylf-c-brand);
  background: var(--ylf-c-brand-soft);
}
</style>
