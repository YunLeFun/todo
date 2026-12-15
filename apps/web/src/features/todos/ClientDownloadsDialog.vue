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
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { DEFAULT_GITHUB_RELEASES_URL, DEFAULT_LANDING_URL, getTodoClientDownloadsConfig } from '@/config/env'

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
}

const open = defineModel<boolean>('open', { required: true })

const downloadsConfig = computed(() => getTodoClientDownloadsConfig())

const windowsDownloadPage = computed(() => {
  const config = downloadsConfig.value
  return !config.windowsStoreUrl && !config.windowsMsixUrl
    && config.landingUrl === DEFAULT_LANDING_URL && config.githubReleasesUrl === DEFAULT_GITHUB_RELEASES_URL
    ? `${DEFAULT_LANDING_URL}#downloads`
    : null
})

const platformHint = computed<'ios' | 'macos' | 'android' | 'windows' | 'desktop'>(() => {
  if (typeof navigator === 'undefined')
    return 'desktop'
  const ua = navigator.userAgent || ''
  if (/iphone|ipad|ipod/i.test(ua))
    return 'ios'
  if (/macintosh|mac os x/i.test(ua))
    return 'macos'
  if (/android/i.test(ua))
    return 'android'
  if (/windows/i.test(ua))
    return 'windows'
  return 'desktop'
})

const hasAnyIosLink = computed(() =>
  Boolean(downloadsConfig.value.iosAppStoreUrl || downloadsConfig.value.iosTestFlightUrl),
)

const hasAnyMacosLink = computed(() =>
  Boolean(downloadsConfig.value.macosAppStoreUrl || downloadsConfig.value.macosDmgUrl),
)

const deferredInstallPrompt = ref<BeforeInstallPromptEvent | null>(null)
const pwaInstalledHint = ref(false)

function handleBeforeInstallPrompt(event: Event) {
  event.preventDefault()
  deferredInstallPrompt.value = event as BeforeInstallPromptEvent
}

function handleAppInstalled() {
  deferredInstallPrompt.value = null
  pwaInstalledHint.value = true
}

onMounted(() => {
  if (typeof window === 'undefined')
    return
  window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt)
  window.addEventListener('appinstalled', handleAppInstalled)
})

onBeforeUnmount(() => {
  if (typeof window === 'undefined')
    return
  window.removeEventListener('beforeinstallprompt', handleBeforeInstallPrompt)
  window.removeEventListener('appinstalled', handleAppInstalled)
})

async function triggerPwaInstall() {
  const promptEvent = deferredInstallPrompt.value
  if (!promptEvent)
    return
  await promptEvent.prompt()
  try {
    const choice = await promptEvent.userChoice
    if (choice.outcome === 'accepted')
      pwaInstalledHint.value = true
  }
  finally {
    deferredInstallPrompt.value = null
  }
}
</script>

<template>
  <DialogRoot v-model:open="open">
    <DialogPortal>
      <DialogOverlay class="bg-black/35 inset-0 fixed backdrop-blur-xs z-ylf-overlay" />
      <DialogContent
        class="p-6 border border-border rounded-ylf-lg bg-surface max-h-[85vh] max-w-540px w-[calc(100vw-2rem)] shadow-panel left-1/2 top-1/2 fixed overflow-y-auto z-ylf-modal focus:outline-none -translate-x-1/2 -translate-y-1/2"
      >
        <div class="flex gap-3 items-start justify-between">
          <div>
            <DialogTitle class="text-base text-fg font-heading font-semibold flex gap-2 items-center">
              <span class="i-lucide-smartphone text-brand shrink-0 size-4.5" />
              <span>下载云待办客户端</span>
            </DialogTitle>
            <DialogDescription class="text-xs text-fg-muted mt-1">
              离线优先体验，登录云乐坊账号即可跨端实时同步与添加桌面小组件
            </DialogDescription>
          </div>
          <DialogClose as-child>
            <button
              type="button"
              aria-label="关闭客户端下载弹窗"
              class="text-fg-muted rounded-ylf-sm grid h-8 w-8 cursor-pointer transition place-items-center hover:text-fg hover:bg-fg/5"
            >
              <span class="i-lucide-x size-4.5" />
            </button>
          </DialogClose>
        </div>

        <div class="mt-5 space-y-3">
          <div
            data-platform="ios"
            class="p-4 border rounded-ylf bg-bg/60 space-y-3"
            :class="platformHint === 'ios' ? 'border-brand/50 bg-brand-soft/25' : 'border-border/80'"
          >
            <div class="flex gap-3 items-start">
              <span
                class="text-fg rounded-ylf-sm bg-fg/6 flex shrink-0 size-9 ring-1 ring-border items-center justify-center"
                aria-hidden="true"
              >
                <svg viewBox="0 0 24 24" fill="currentColor" class="size-4.5" aria-hidden="true">
                  <path d="M18.71 19.5c-.83 1.24-1.71 2.45-3.05 2.47-1.34.03-1.77-.79-3.29-.79-1.53 0-2 .77-3.27.82-1.31.05-2.3-1.32-3.14-2.53C4.25 17 2.94 12.45 4.7 9.39c.87-1.52 2.43-2.48 4.12-2.51 1.28-.02 2.5.87 3.29.87.78 0 2.26-1.07 3.81-.91.65.03 2.47.26 3.64 1.98-.09.06-2.17 1.28-2.15 3.81.03 3.02 2.65 4.03 2.68 4.04-.03.07-.42 1.44-1.38 2.83M15.96 6.32c.68-.83 1.14-1.98 1.01-3.13-.98.04-2.17.65-2.87 1.47-.63.72-1.18 1.89-1.03 3.01 1.1.09 2.21-.53 2.89-1.35" />
                </svg>
              </span>
              <div class="flex-1 min-w-0">
                <div class="flex gap-2 items-center">
                  <h3 class="text-sm text-fg font-semibold">
                    iOS / iPadOS
                  </h3>
                  <span
                    v-if="platformHint === 'ios'"
                    class="text-[11px] text-brand font-medium px-2 py-0.5 rounded-ylf-pill bg-brand-soft"
                  >
                    当前设备推荐
                  </span>
                </div>
                <p class="text-xs text-fg-muted mt-1">
                  SwiftUI 原生客户端 · 交互式桌面/锁屏小组件 · 快捷指令
                </p>
              </div>
            </div>

            <div v-if="hasAnyIosLink" class="flex flex-wrap gap-2">
              <a
                v-if="downloadsConfig.iosAppStoreUrl"
                :href="downloadsConfig.iosAppStoreUrl"
                target="_blank"
                rel="noopener noreferrer"
                class="text-xs text-white font-medium px-3 py-2 rounded-ylf-sm bg-brand inline-flex gap-1.5 cursor-pointer transition items-center hover:opacity-92"
              >
                <span class="i-lucide-download size-3.5" />
                <span>前往 App Store</span>
                <span class="i-lucide-external-link opacity-80 size-3" />
              </a>
              <a
                v-if="downloadsConfig.iosTestFlightUrl"
                :href="downloadsConfig.iosTestFlightUrl"
                target="_blank"
                rel="noopener noreferrer"
                class="text-xs font-medium px-3 py-2 rounded-ylf-sm inline-flex gap-1.5 cursor-pointer transition items-center"
                :class="downloadsConfig.iosAppStoreUrl
                  ? 'border border-border bg-surface text-fg hover:bg-bg-soft'
                  : 'bg-brand text-white hover:opacity-92'"
              >
                <span class="i-lucide-flask-conical size-3.5" />
                <span>加入 TestFlight 内测</span>
                <span class="i-lucide-external-link opacity-80 size-3" />
              </a>
            </div>
            <p v-else class="text-xs text-fg-subtle">
              App Store / TestFlight 即将开放
            </p>
          </div>

          <div
            data-platform="macos"
            class="p-4 border rounded-ylf bg-bg/60 space-y-3"
            :class="platformHint === 'macos' ? 'border-brand/50 bg-brand-soft/25' : 'border-border/80'"
          >
            <div class="flex gap-3 items-start">
              <span
                class="text-fg rounded-ylf-sm bg-fg/6 flex shrink-0 size-9 ring-1 ring-border items-center justify-center"
                aria-hidden="true"
              >
                <span class="i-lucide-laptop size-4.5" />
              </span>
              <div class="flex-1 min-w-0">
                <div class="flex gap-2 items-center">
                  <h3 class="text-sm text-fg font-semibold">
                    macOS 原生桌面端
                  </h3>
                  <span
                    v-if="platformHint === 'macos'"
                    class="text-[11px] text-brand font-medium px-2 py-0.5 rounded-ylf-pill bg-brand-soft"
                  >
                    当前设备推荐
                  </span>
                </div>
                <p class="text-xs text-fg-muted mt-1">
                  SwiftUI 三栏原生客户端 · 快捷键导航 · 本地系统通知 · 快速新建
                </p>
              </div>
            </div>

            <div v-if="hasAnyMacosLink" class="flex flex-wrap gap-2">
              <a
                v-if="downloadsConfig.macosAppStoreUrl"
                :href="downloadsConfig.macosAppStoreUrl"
                target="_blank"
                rel="noopener noreferrer"
                class="text-xs text-white font-medium px-3 py-2 rounded-ylf-sm bg-brand inline-flex gap-1.5 cursor-pointer transition items-center hover:opacity-92"
              >
                <span class="i-lucide-download size-3.5" />
                <span>Mac App Store</span>
                <span class="i-lucide-external-link opacity-80 size-3" />
              </a>
              <a
                v-if="downloadsConfig.macosDmgUrl"
                :href="downloadsConfig.macosDmgUrl"
                target="_blank"
                rel="noopener noreferrer"
                class="text-xs font-medium px-3 py-2 rounded-ylf-sm inline-flex gap-1.5 cursor-pointer transition items-center"
                :class="downloadsConfig.macosAppStoreUrl
                  ? 'border border-border bg-surface text-fg hover:bg-bg-soft'
                  : 'bg-brand text-white hover:opacity-92'"
              >
                <span class="i-lucide-hard-drive-download size-3.5" />
                <span>下载 DMG 安装包</span>
                <span class="i-lucide-external-link opacity-80 size-3" />
              </a>
            </div>
            <p v-else class="text-xs text-fg-subtle">
              Mac App Store / DMG 安装包可在 Releases 获取或从源码构建（亦可通过下方浏览器 PWA 安装至程序坞）
            </p>
          </div>

          <div
            data-platform="windows"
            class="p-4 border rounded-ylf bg-bg/60 space-y-3"
            :class="platformHint === 'windows' ? 'border-brand/50 bg-brand-soft/25' : 'border-border/80'"
          >
            <div class="flex gap-3 items-start">
              <span
                class="text-brand rounded-ylf-sm bg-brand-soft flex shrink-0 size-9 ring-1 ring-brand/25 items-center justify-center"
                aria-hidden="true"
              >
                <svg viewBox="0 0 24 24" fill="currentColor" class="size-4.5" aria-hidden="true">
                  <path d="M2 2h9v9H2zm11 0h9v9h-9zM2 13h9v9H2zm11 0h9v9h-9z" />
                </svg>
              </span>
              <div class="flex-1 min-w-0">
                <div class="flex gap-2 items-center">
                  <h3 class="text-sm text-fg font-semibold">
                    Windows 原生桌面端
                  </h3>
                  <span
                    v-if="platformHint === 'windows'"
                    class="text-[11px] text-brand font-medium px-2 py-0.5 rounded-ylf-pill bg-brand-soft"
                  >
                    当前设备推荐
                  </span>
                </div>
                <p class="text-xs text-fg-muted mt-1">
                  WinUI 3 原生客户端 · 系统托盘与全局热键 · 桌面小组件 · 本地提醒
                </p>
              </div>
            </div>

            <div
              v-if="downloadsConfig.windowsStoreUrl || downloadsConfig.windowsMsixUrl || downloadsConfig.githubReleasesUrl"
              class="flex flex-wrap gap-2"
            >
              <a
                v-if="downloadsConfig.windowsStoreUrl"
                :href="downloadsConfig.windowsStoreUrl"
                target="_blank"
                rel="noopener noreferrer"
                class="text-xs text-white font-medium px-3 py-2 rounded-ylf-sm bg-brand inline-flex gap-1.5 cursor-pointer transition items-center hover:opacity-92"
              >
                <span class="i-lucide-download size-3.5" />
                <span>Microsoft Store</span>
                <span class="i-lucide-external-link opacity-80 size-3" />
              </a>
              <a
                v-if="downloadsConfig.windowsMsixUrl"
                :href="downloadsConfig.windowsMsixUrl"
                target="_blank"
                rel="noopener noreferrer"
                class="text-xs font-medium px-3 py-2 rounded-ylf-sm inline-flex gap-1.5 cursor-pointer transition items-center"
                :class="downloadsConfig.windowsStoreUrl
                  ? 'border border-border bg-surface text-fg hover:bg-bg-soft'
                  : 'bg-brand text-white hover:opacity-92'"
              >
                <span class="i-lucide-hard-drive-download size-3.5" />
                <span>下载 MSIX 安装包</span>
                <span class="i-lucide-external-link opacity-80 size-3" />
              </a>
              <a
                v-if="windowsDownloadPage"
                :href="windowsDownloadPage"
                target="_blank"
                rel="noopener noreferrer"
                class="text-xs text-white font-medium px-3 py-2 rounded-ylf-sm bg-brand inline-flex gap-1.5 cursor-pointer transition items-center hover:opacity-92"
              >
                <span class="i-lucide-download size-3.5" />
                <span>下载 Windows 版（x64 / ARM64）</span>
              </a>
              <a
                v-if="downloadsConfig.githubReleasesUrl"
                :href="downloadsConfig.githubReleasesUrl"
                target="_blank"
                rel="noopener noreferrer"
                class="text-xs font-medium px-3 py-2 rounded-ylf-sm inline-flex gap-1.5 cursor-pointer transition items-center"
                :class="windowsDownloadPage || downloadsConfig.windowsStoreUrl || downloadsConfig.windowsMsixUrl
                  ? 'border border-border bg-surface text-fg hover:bg-bg-soft'
                  : 'bg-brand text-white hover:opacity-92'"
              >
                <span class="i-lucide-package size-3.5" />
                <span>GitHub Releases</span>
                <span class="i-lucide-external-link opacity-80 size-3" />
              </a>
            </div>
            <p v-else class="text-xs text-fg-subtle">
              Windows 原生客户端下载暂未开放，可使用下方的桌面端 PWA。
            </p>
          </div>

          <div
            data-platform="desktop-pwa"
            class="p-4 border rounded-ylf bg-bg/60 space-y-3"
            :class="platformHint === 'desktop' ? 'border-brand/50 bg-brand-soft/25' : 'border-border/80'"
          >
            <div class="flex gap-3 items-start">
              <span
                class="text-brand rounded-ylf-sm bg-brand-soft flex shrink-0 size-9 ring-1 ring-brand/25 items-center justify-center"
                aria-hidden="true"
              >
                <span class="i-lucide-monitor-down size-4.5" />
              </span>
              <div class="flex-1 min-w-0">
                <div class="flex gap-2 items-center">
                  <h3 class="text-sm text-fg font-semibold">
                    桌面端 PWA（浏览器安装）
                  </h3>
                  <span
                    v-if="platformHint === 'desktop'"
                    class="text-[11px] text-brand font-medium px-2 py-0.5 rounded-ylf-pill bg-brand-soft"
                  >
                    当前设备推荐
                  </span>
                </div>
                <p class="text-xs text-fg-muted mt-1">
                  Edge / Chrome 一键安装为独立桌面窗口 · 支持离线缓存与快捷键
                </p>
              </div>
            </div>

            <div class="space-y-1.5">
              <div v-if="deferredInstallPrompt" class="flex flex-wrap gap-2 items-center">
                <button
                  type="button"
                  class="text-xs text-white font-medium px-3 py-2 rounded-ylf-sm bg-brand inline-flex gap-1.5 cursor-pointer transition items-center hover:opacity-92"
                  @click="triggerPwaInstall"
                >
                  <span class="i-lucide-download size-3.5" />
                  <span>安装为桌面应用（PWA）</span>
                </button>
              </div>
              <p v-else-if="pwaInstalledHint" class="text-xs text-accent-green-text font-medium">
                已触发桌面端 PWA 安装，请在桌面或应用列表打开云待办。
              </p>
              <p v-else class="text-xs text-fg-muted leading-relaxed">
                使用 Edge 或 Chrome 打开本页，点击地址栏右侧「安装应用」图标，或打开浏览器菜单选择「应用 → 将此站点安装为应用」。
              </p>
              <p class="text-[11px] text-fg-subtle">
                PWA 本地通知依赖浏览器或独立应用窗口进程保持运行。如果需要关闭浏览器后继续接收提醒，请使用上方的 Windows 或 macOS 原生客户端。
              </p>
            </div>
          </div>

          <div
            data-platform="android"
            class="p-4 border rounded-ylf bg-bg/60 space-y-3"
            :class="platformHint === 'android' ? 'border-brand/50 bg-brand-soft/25' : 'border-border/80'"
          >
            <div class="flex gap-3 items-start">
              <span
                class="text-emerald-700 rounded-ylf-sm bg-emerald-500/12 flex shrink-0 size-9 ring-1 ring-emerald-600/25 items-center justify-center dark:text-emerald-400 dark:bg-emerald-400/12 dark:ring-emerald-400/25"
                aria-hidden="true"
              >
                <svg viewBox="0 0 24 24" fill="currentColor" class="size-4.5" aria-hidden="true">
                  <path d="M17.6 9.48l1.84-3.18c.16-.31.04-.69-.26-.85a.637.637 0 0 0-.83.22l-1.88 3.24a11.463 11.463 0 0 0-8.94 0L5.65 5.67a.643.643 0 0 0-.87-.2c-.28.18-.37.54-.22.83L6.4 9.48A10.78 10.78 0 0 0 1 18h22a10.78 10.78 0 0 0-5.4-8.52M7 15.25a1.25 1.25 0 1 1 0-2.5 1.25 1.25 0 0 1 0 2.5m10 0a1.25 1.25 0 1 1 0-2.5 1.25 1.25 0 0 1 0 2.5" />
                </svg>
              </span>
              <div class="flex-1 min-w-0">
                <div class="flex gap-2 items-center">
                  <h3 class="text-sm text-fg font-semibold">
                    Android
                  </h3>
                  <span
                    v-if="platformHint === 'android'"
                    class="text-[11px] text-brand font-medium px-2 py-0.5 rounded-ylf-pill bg-brand-soft"
                  >
                    当前设备推荐
                  </span>
                </div>
                <p class="text-xs text-fg-muted mt-1">
                  Jetpack Compose 原生客户端 · Glance 桌面小组件 · 本地提醒
                </p>
              </div>
            </div>

            <div
              v-if="downloadsConfig.androidApkUrl || downloadsConfig.githubReleasesUrl"
              class="flex flex-wrap gap-2"
            >
              <a
                v-if="downloadsConfig.androidApkUrl"
                :href="downloadsConfig.androidApkUrl"
                target="_blank"
                rel="noopener noreferrer"
                class="text-xs text-white font-medium px-3 py-2 rounded-ylf-sm bg-brand inline-flex gap-1.5 cursor-pointer transition items-center hover:opacity-92"
              >
                <span class="i-lucide-download size-3.5" />
                <span>下载最新 APK</span>
                <span class="i-lucide-external-link opacity-80 size-3" />
              </a>
              <a
                v-if="downloadsConfig.githubReleasesUrl"
                :href="downloadsConfig.githubReleasesUrl"
                target="_blank"
                rel="noopener noreferrer"
                class="text-xs font-medium px-3 py-2 rounded-ylf-sm inline-flex gap-1.5 cursor-pointer transition items-center"
                :class="downloadsConfig.androidApkUrl
                  ? 'border border-border bg-surface text-fg hover:bg-bg-soft'
                  : 'bg-brand text-white hover:opacity-92'"
              >
                <span class="i-lucide-package size-3.5" />
                <span>GitHub Releases</span>
                <span class="i-lucide-external-link opacity-80 size-3" />
              </a>
            </div>
            <p v-else class="text-xs text-fg-subtle">
              APK 下载即将开放
            </p>
          </div>
        </div>

        <div
          v-if="downloadsConfig.landingUrl || downloadsConfig.githubReleasesUrl || downloadsConfig.githubRepoUrl"
          class="mt-4 pt-3.5 border-t border-border flex flex-wrap gap-3 items-center justify-between"
        >
          <a
            v-if="downloadsConfig.landingUrl"
            :href="downloadsConfig.landingUrl"
            target="_blank"
            rel="noopener noreferrer"
            class="text-xs text-brand font-medium inline-flex gap-1.5 items-center hover:underline"
          >
            <span class="i-lucide-globe size-3.5" />
            <span>云待办应用主页</span>
            <span class="i-lucide-external-link size-3" />
          </a>

          <div class="ml-auto flex flex-wrap gap-3 items-center">
            <a
              v-if="downloadsConfig.githubReleasesUrl"
              :href="downloadsConfig.githubReleasesUrl"
              target="_blank"
              rel="noopener noreferrer"
              class="text-xs text-fg-muted inline-flex gap-1.5 transition-colors items-center hover:text-fg"
            >
              <span class="i-lucide-package size-3.5" />
              <span>GitHub Releases</span>
            </a>
            <a
              v-if="downloadsConfig.githubRepoUrl"
              :href="downloadsConfig.githubRepoUrl"
              target="_blank"
              rel="noopener noreferrer"
              class="text-xs text-fg-muted inline-flex gap-1.5 transition-colors items-center hover:text-fg"
            >
              <span class="i-lucide-code-2 size-3.5" />
              <span>GitHub 开源仓库</span>
            </a>
          </div>
        </div>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
