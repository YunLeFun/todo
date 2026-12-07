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
import { computed } from 'vue'
import { getTodoClientDownloadsConfig } from '@/config/env'

const open = defineModel<boolean>('open', { required: true })

const downloadsConfig = computed(() => getTodoClientDownloadsConfig())

const platformHint = computed<'ios' | 'android' | 'desktop'>(() => {
  if (typeof navigator === 'undefined')
    return 'desktop'
  const ua = navigator.userAgent || ''
  if (/iphone|ipad|ipod/i.test(ua))
    return 'ios'
  if (/android/i.test(ua))
    return 'android'
  return 'desktop'
})

const hasAnyIosLink = computed(() =>
  Boolean(downloadsConfig.value.iosAppStoreUrl || downloadsConfig.value.iosTestFlightUrl),
)
</script>

<template>
  <DialogRoot v-model:open="open">
    <DialogPortal>
      <DialogOverlay class="bg-black/35 inset-0 fixed backdrop-blur-xs z-ylf-overlay" />
      <DialogContent
        class="p-6 border border-border rounded-ylf-lg bg-surface max-w-520px w-[calc(100vw-2rem)] shadow-panel left-1/2 top-1/2 fixed z-ylf-modal focus:outline-none -translate-x-1/2 -translate-y-1/2"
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
