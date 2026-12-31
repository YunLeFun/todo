<script setup lang="ts">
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
import {
  DEFAULT_PRIVACY_POLICY_URL,
  getYunleAppCatalog,
  OFFICIAL_WECHAT_ACCOUNT,
  YUNLE_SOCIAL_ITEMS,
} from './about-catalog'
import { useToast } from './use-toast'

const open = defineModel<boolean>('open', { required: true })

const downloadsConfig = computed(() => getTodoClientDownloadsConfig())
const appVersionInfo = computed(() => getWebAppVersionInfo())
const works = computed(() => getYunleAppCatalog('todo'))
const { showToast } = useToast()

const copiedOfficialAccount = ref<string | null>(null)
const copiedVersion = ref(false)
let copiedResetTimer: ReturnType<typeof setTimeout> | null = null
let copiedVersionResetTimer: ReturnType<typeof setTimeout> | null = null

onBeforeUnmount(() => {
  if (copiedResetTimer !== null) {
    clearTimeout(copiedResetTimer)
    copiedResetTimer = null
  }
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

async function copyOfficialAccount(account = OFFICIAL_WECHAT_ACCOUNT): Promise<void> {
  const copied = await copyText(account)
  copiedOfficialAccount.value = account
  if (copiedResetTimer !== null)
    clearTimeout(copiedResetTimer)
  copiedResetTimer = setTimeout(() => {
    copiedOfficialAccount.value = null
  }, 4000)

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

          <section class="space-y-2">
            <h3 class="text-xs text-fg-muted font-medium px-0.5">
              云乐坊作品
            </h3>
            <div class="border border-border rounded-ylf bg-bg/60 overflow-hidden divide-border divide-y">
              <a
                v-for="app in works"
                :key="app.id"
                :href="app.websiteUrl"
                target="_blank"
                rel="noopener noreferrer"
                class="px-3.5 py-2.5 flex gap-3 transition-colors items-center hover:bg-bg-soft"
              >
                <span
                  class="rounded-ylf-sm shrink-0 grid size-8 place-items-center"
                  :class="app.badgeClass"
                >
                  <span :class="app.iconClass" class="size-4" />
                </span>
                <span class="flex-1 min-w-0">
                  <span class="text-sm text-fg font-medium block">{{ app.name }}</span>
                  <span class="text-xs text-fg-muted block truncate">{{ app.subtitle }}</span>
                </span>
                <span class="i-lucide-external-link text-fg-subtle shrink-0 size-3.5" />
              </a>
            </div>
          </section>

          <section class="space-y-2">
            <h3 class="text-xs text-fg-muted font-medium px-0.5">
              社交媒体
            </h3>
            <div class="border border-border rounded-ylf bg-bg/60 overflow-hidden divide-border divide-y">
              <template v-for="item in YUNLE_SOCIAL_ITEMS" :key="item.id">
                <button
                  v-if="item.kind === 'wechat'"
                  type="button"
                  class="text-sm text-fg px-3.5 py-2.5 text-left flex gap-3 w-full cursor-pointer transition-colors items-center hover:bg-bg-soft"
                  @click="copyOfficialAccount(item.value)"
                >
                  <svg viewBox="0 0 24 24" fill="currentColor" class="text-[#07C160] shrink-0 size-4.5" aria-hidden="true">
                    <path d="M8.691 2.188C3.891 2.188 0 5.476 0 9.53c0 2.212 1.17 4.203 3.002 5.55a.59.59 0 0 1 .213.665l-.39 1.48c-.019.07-.048.141-.048.213 0 .163.13.295.29.295a.326.326 0 0 0 .167-.054l1.903-1.114a.864.864 0 0 1 .717-.098 10.16 10.16 0 0 0 2.837.403c.276 0 .543-.027.811-.05-.857-2.578.157-4.972 1.932-6.446 1.703-1.415 3.882-1.98 5.853-1.838-.576-3.583-4.196-6.348-8.596-6.348zM5.785 5.991c.642 0 1.162.529 1.162 1.18a1.17 1.17 0 0 1-1.162 1.178A1.17 1.17 0 0 1 4.623 7.17c0-.651.52-1.18 1.162-1.18zm5.813 0c.642 0 1.162.529 1.162 1.18a1.17 1.17 0 0 1-1.162 1.178 1.17 1.17 0 0 1-1.162-1.178c0-.651.52-1.18 1.162-1.18zm5.34 2.867c-1.797-.052-3.746.512-5.28 1.786-1.72 1.428-2.687 3.72-1.78 6.22.942 2.453 3.666 4.229 6.884 4.229.826 0 1.622-.12 2.361-.336a.722.722 0 0 1 .598.082l1.584.926a.272.272 0 0 0 .14.047c.134 0 .24-.111.24-.247 0-.06-.023-.12-.038-.177l-.327-1.233a.582.582 0 0 1-.023-.156.49.49 0 0 1 .201-.398C23.024 18.48 24 16.82 24 14.98c0-3.21-2.931-5.837-6.656-6.088V8.89c-.135-.01-.27-.027-.407-.03zm-2.53 3.274c.535 0 .969.44.969.982a.976.976 0 0 1-.969.983.976.976 0 0 1-.969-.983c0-.542.434-.982.97-.982zm4.844 0c.535 0 .969.44.969.982a.976.976 0 0 1-.969.983.976.976 0 0 1-.969-.983c0-.542.434-.982.969-.982z" />
                  </svg>
                  <span class="flex-1">{{ item.title }}</span>
                  <span class="text-xs text-fg-muted">{{ item.value }}</span>
                  <span
                    class="shrink-0 size-3.5"
                    :class="copiedOfficialAccount ? 'i-lucide-check text-emerald-600 dark:text-emerald-400' : 'i-lucide-copy text-fg-subtle'"
                  />
                </button>

                <a
                  v-else
                  :href="item.url"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="text-sm text-fg px-3.5 py-2.5 flex gap-3 transition-colors items-center hover:bg-bg-soft"
                >
                  <svg
                    v-if="item.kind === 'github'"
                    viewBox="0 0 98 96"
                    fill="currentColor"
                    class="text-fg shrink-0 size-4.5"
                    aria-hidden="true"
                  >
                    <path d="M41.4395 69.3848C28.8066 67.8535 19.9062 58.7617 19.9062 46.9902C19.9062 42.2051 21.6289 37.0371 24.5 33.5918C23.2559 30.4336 23.4473 23.7344 24.8828 20.959C28.7109 20.4805 33.8789 22.4902 36.9414 25.2656C40.5781 24.1172 44.4062 23.543 49.0957 23.543C53.7852 23.543 57.6133 24.1172 61.0586 25.1699C64.0254 22.4902 69.2891 20.4805 73.1172 20.959C74.457 23.543 74.6484 30.2422 73.4043 33.4961C76.4668 37.1328 78.0937 42.0137 78.0937 46.9902C78.0937 58.7617 69.1934 67.6621 56.3691 69.2891C59.623 71.3945 61.8242 75.9883 61.8242 81.252L61.8242 91.2051C61.8242 94.0762 64.2168 95.7031 67.0879 94.5547C84.4102 87.9512 98 70.6289 98 49.1914C98 22.1074 75.9883 0 48.9043 0C21.8203 0 0 22.1074 0 49.1914C0 70.4375 13.4941 88.0469 31.6777 94.6504C34.2617 95.6074 36.75 93.8848 36.75 91.3008L36.75 83.6445C35.4102 84.2188 33.6875 84.6016 32.1562 84.6016C25.8398 84.6016 22.1074 81.1563 19.4277 74.7441C18.375 72.1602 17.2266 70.6289 15.0254 70.3418C13.877 70.2461 13.4941 69.7676 13.4941 69.1934C13.4941 68.0449 15.4082 67.1836 17.3223 67.1836C20.0977 67.1836 22.4902 68.9063 24.9785 72.4473C26.8926 75.2227 28.9023 76.4668 31.2949 76.4668C33.6875 76.4668 35.2187 75.6055 37.4199 73.4043C39.0469 71.7773 40.291 70.3418 41.4395 69.3848Z" />
                  </svg>
                  <svg
                    v-else-if="item.kind === 'x'"
                    viewBox="0 0 24 24"
                    fill="currentColor"
                    class="text-fg shrink-0 size-4.5"
                    aria-hidden="true"
                  >
                    <path d="M14.234 10.162 22.977 0h-2.072l-7.591 8.824L7.251 0H.258l9.168 13.343L.258 24H2.33l8.016-9.318L16.749 24h6.993zm-2.837 3.299-.929-1.329L3.076 1.56h3.182l5.965 8.532.929 1.329 7.754 11.09h-3.182z" />
                  </svg>
                  <svg
                    v-else-if="item.kind === 'bilibili'"
                    viewBox="0 0 24 24"
                    fill="currentColor"
                    class="text-[#FB7299] shrink-0 size-4.5"
                    aria-hidden="true"
                  >
                    <path d="M17.813 4.653h.854c1.51.054 2.769.578 3.773 1.574 1.004.995 1.524 2.249 1.56 3.76v7.36c-.036 1.51-.556 2.769-1.56 3.773s-2.262 1.524-3.773 1.56H5.333c-1.51-.036-2.769-.556-3.773-1.56S.036 18.858 0 17.347v-7.36c.036-1.511.556-2.765 1.56-3.76 1.004-.996 2.262-1.52 3.773-1.574h.774l-1.174-1.12a1.234 1.234 0 0 1-.373-.906c0-.356.124-.658.373-.907l.027-.027c.267-.249.573-.373.92-.373.347 0 .653.124.92.373L9.653 4.44c.071.071.134.142.187.213h4.267a.836.836 0 0 1 .16-.213l2.853-2.747c.267-.249.573-.373.92-.373.347 0 .662.151.929.4.267.249.391.551.391.907 0 .355-.124.657-.373.906zM5.333 7.24c-.746.018-1.373.276-1.88.773-.506.498-.769 1.13-.786 1.894v7.52c.017.764.28 1.395.786 1.893.507.498 1.134.756 1.88.773h13.334c.746-.017 1.373-.275 1.88-.773.506-.498.769-1.129.786-1.893v-7.52c-.017-.765-.28-1.396-.786-1.894-.507-.497-1.134-.755-1.88-.773zM8 11.107c.373 0 .684.124.933.373.25.249.383.569.4.96v1.173c-.017.391-.15.711-.4.96-.249.25-.56.374-.933.374s-.684-.125-.933-.374c-.25-.249-.383-.569-.4-.96V12.44c0-.373.129-.689.386-.947.258-.257.574-.386.947-.386zm8 0c.373 0 .684.124.933.373.25.249.383.569.4.96v1.173c-.017.391-.15.711-.4.96-.249.25-.56.374-.933.374s-.684-.125-.933-.374c-.25-.249-.383-.569-.4-.96V12.44c.017-.391.15-.711.4-.96.249-.249.56-.373.933-.373Z" />
                  </svg>
                  <span v-else class="i-lucide-globe text-brand shrink-0 size-4.5" />
                  <span class="flex-1">{{ item.title }}</span>
                  <span v-if="item.value" class="text-xs text-fg-muted">{{ item.value }}</span>
                  <span class="i-lucide-external-link text-fg-subtle shrink-0 size-3.5" />
                </a>
              </template>
            </div>

            <p v-if="copiedOfficialAccount" class="text-xs text-emerald-700 px-1 dark:text-emerald-400">
              已复制「{{ copiedOfficialAccount }}」，可在微信中搜索关注。
            </p>
          </section>
        </div>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
