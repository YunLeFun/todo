<script setup lang="ts">
import { DEFAULT_PRIVACY_POLICY_URL } from '@yunlefun/support-client/catalog'
import { SupportAppsSection, SupportSocialSection } from '@yunlefun/support-client/vue'
import {
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogOverlay,
  DialogPortal,
  DialogRoot,
  DialogTitle,
} from 'reka-ui'
import { computed, onBeforeUnmount, ref } from 'vue'
import { getWebAppVersionInfo } from '@/config/app-version'
import { getTodoClientDownloadsConfig } from '@/config/env'
import { useToast } from './use-toast'
import '@yunlefun/support-client/vue/style.css'

const open = defineModel<boolean>('open', { required: true })

const downloadsConfig = computed(() => getTodoClientDownloadsConfig())
const appVersionInfo = computed(() => getWebAppVersionInfo())
const { showToast } = useToast()

const copiedVersion = ref(false)
let copiedVersionResetTimer: ReturnType<typeof setTimeout> | null = null

onBeforeUnmount(() => {
  if (copiedVersionResetTimer !== null) {
    clearTimeout(copiedVersionResetTimer)
    copiedVersionResetTimer = null
  }
})

async function copyText(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    }
    catch {
      // Fall through to execCommand fallback.
    }
  }
  if (typeof document !== 'undefined') {
    const textarea = document.createElement('textarea')
    textarea.value = text
    textarea.setAttribute('readonly', '')
    textarea.style.position = 'fixed'
    textarea.style.opacity = '0'
    document.body.appendChild(textarea)
    textarea.select()
    try {
      return document.execCommand('copy')
    }
    catch {
      return false
    }
    finally {
      textarea.remove()
    }
  }
  return false
}

async function copyVersion(): Promise<void> {
  const versionText = appVersionInfo.value.display
  const copied = await copyText(versionText)
  copiedVersion.value = copied
  if (copiedVersionResetTimer !== null)
    clearTimeout(copiedVersionResetTimer)
  copiedVersionResetTimer = setTimeout(() => {
    copiedVersion.value = false
  }, 4000)

  showToast({
    message: copied
      ? `已复制版本号「${versionText}」`
      : `当前版本：${versionText}`,
    tone: copied ? 'success' : 'default',
  })
}

function handleCopyOfficialAccount({ account, copied }: { account: string, copied: boolean }): void {
  showToast({
    message: copied
      ? `已复制「${account}」，可在微信中搜索关注`
      : `公众号名称：${account}`,
    tone: copied ? 'success' : 'default',
  })
}
</script>

<template>
  <DialogRoot v-model:open="open">
    <DialogPortal>
      <DialogOverlay class="bg-black/35 inset-0 fixed backdrop-blur-xs z-ylf-overlay" />
      <DialogContent
        class="border border-border rounded-ylf-lg bg-surface flex flex-col max-h-[82vh] max-w-520px w-[calc(100vw-2rem)] shadow-panel left-1/2 top-1/2 fixed overflow-hidden z-ylf-modal focus:outline-none -translate-x-1/2 -translate-y-1/2"
      >
        <div class="p-6 pb-4 border-b border-border flex shrink-0 gap-3 items-start justify-between">
          <div class="flex gap-3 items-center">
            <img
              src="/todo-app-icon.svg"
              alt=""
              aria-hidden="true"
              class="rounded-ylf-sm shrink-0 h-10 w-10 shadow-soft-sm"
            >
            <div>
              <DialogTitle class="text-base text-fg font-heading font-semibold">
                关于云待办
              </DialogTitle>
              <DialogDescription class="text-xs text-fg-muted mt-0.5">
                简洁、离线优先的跨端待办工作台
              </DialogDescription>
            </div>
          </div>
          <DialogClose as-child>
            <button
              type="button"
              aria-label="关闭关于弹窗"
              class="text-fg-muted rounded-ylf-sm grid h-8 w-8 cursor-pointer transition place-items-center hover:text-fg hover:bg-fg/5"
            >
              <span class="i-lucide-x size-4.5" />
            </button>
          </DialogClose>
        </div>

        <div class="p-6 pt-4 overflow-y-auto space-y-5">
          <div class="border border-border rounded-ylf bg-bg/60 overflow-hidden divide-border divide-y">
            <button
              type="button"
              data-testid="about-version-row"
              class="text-sm text-fg px-3.5 py-2.5 text-left flex gap-3 w-full cursor-pointer transition-colors items-center hover:bg-bg-soft"
              @click="copyVersion"
            >
              <span class="i-lucide-info text-fg-muted shrink-0 size-4.5" />
              <span class="flex-1">版本</span>
              <span class="text-xs text-fg-muted font-mono tabular-nums" data-testid="about-app-version">{{ appVersionInfo.display }}</span>
              <span
                class="shrink-0 size-3.5"
                :class="copiedVersion ? 'i-lucide-check text-emerald-600 dark:text-emerald-400' : 'i-lucide-copy text-fg-subtle'"
              />
            </button>
            <a
              v-if="downloadsConfig.landingUrl"
              :href="downloadsConfig.landingUrl"
              target="_blank"
              rel="noopener noreferrer"
              class="text-sm text-fg px-3.5 py-2.5 flex gap-3 transition-colors items-center hover:bg-bg-soft"
            >
              <span class="i-lucide-globe text-brand shrink-0 size-4.5" />
              <span class="flex-1">云待办应用主页</span>
              <span class="i-lucide-external-link text-fg-subtle shrink-0 size-3.5" />
            </a>
            <a
              href="https://support.yunle.fun/contact?product=todo&amp;source=todo-web"
              target="_blank"
              rel="noopener noreferrer"
              class="text-sm text-fg px-3.5 py-2.5 flex gap-3 transition-colors items-center hover:bg-bg-soft"
            >
              <span class="i-lucide-message-square text-brand shrink-0 size-4.5" />
              <span class="flex-1">反馈与建议</span>
              <span class="i-lucide-external-link text-fg-subtle shrink-0 size-3.5" />
            </a>
            <a
              :href="DEFAULT_PRIVACY_POLICY_URL"
              target="_blank"
              rel="noopener noreferrer"
              class="text-sm text-fg px-3.5 py-2.5 flex gap-3 transition-colors items-center hover:bg-bg-soft"
            >
              <span class="i-lucide-shield-check text-brand shrink-0 size-4.5" />
              <span class="flex-1">隐私政策</span>
              <span class="i-lucide-external-link text-fg-subtle shrink-0 size-3.5" />
            </a>
            <a
              v-if="downloadsConfig.githubRepoUrl"
              :href="downloadsConfig.githubRepoUrl"
              target="_blank"
              rel="noopener noreferrer"
              class="text-sm text-fg px-3.5 py-2.5 flex gap-3 transition-colors items-center hover:bg-bg-soft"
            >
              <span class="i-lucide-code-2 text-fg-muted shrink-0 size-4.5" />
              <span class="flex-1">GitHub 开源仓库</span>
              <span class="i-lucide-external-link text-fg-subtle shrink-0 size-3.5" />
            </a>
          </div>

          <SupportAppsSection current-product-id="todo" />

          <SupportSocialSection @copy-official-account="handleCopyOfficialAccount" />
        </div>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
