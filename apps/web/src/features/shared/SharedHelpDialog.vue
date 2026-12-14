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
import { computed, shallowRef } from 'vue'
import { useAuth } from '@/features/auth'
import { extractInviteTokenFromInput } from './pending-invite'

const emit = defineEmits<{
  openCreate: []
  openJoin: [token: string]
}>()

const open = defineModel<boolean>('open', { required: true })

const { isAuthenticated, startLogin } = useAuth()
const inviteInput = shallowRef('')
const inputError = shallowRef<string | null>(null)

const parsedToken = computed(() => extractInviteTokenFromInput(inviteInput.value))

function handleJoinSubmit() {
  inputError.value = null
  const token = parsedToken.value
  if (!token) {
    inputError.value = '未识别到有效邀请令牌：请粘贴包含 #token=... 的完整邀请链接，或 20 位以上邀请口令。'
    return
  }
  open.value = false
  emit('openJoin', token)
}

function handleStartCreate() {
  open.value = false
  emit('openCreate')
}

async function handleSignIn() {
  open.value = false
  await startLogin()
}
</script>

<template>
  <DialogRoot v-model:open="open">
    <DialogPortal>
      <DialogOverlay class="bg-black/35 inset-0 fixed backdrop-blur-xs z-ylf-overlay" />
      <DialogContent
        class="p-6 border border-border rounded-ylf-lg bg-surface max-h-[88vh] max-w-540px w-[calc(100vw-2rem)] shadow-panel left-1/2 top-1/2 fixed overflow-y-auto z-ylf-modal focus:outline-none -translate-x-1/2 -translate-y-1/2"
      >
        <div class="flex gap-3 items-start justify-between">
          <div>
            <DialogTitle class="text-base text-fg font-semibold flex gap-2 items-center">
              <span class="i-lucide-users text-brand size-4.5" />
              <span>共享项目清单使用指南</span>
            </DialogTitle>
            <DialogDescription class="text-xs text-fg-muted mt-1">
              不用学 GitHub Issue，发一个链接就能和朋友、同事或客户共同记录和完成项目待办。
            </DialogDescription>
          </div>
          <DialogClose
            aria-label="关闭使用指南"
            class="text-fg-muted rounded-ylf-sm shrink-0 grid h-8 w-8 cursor-pointer transition place-items-center hover:text-fg hover:bg-fg/6"
          >
            <span class="i-lucide-x size-4" />
          </DialogClose>
        </div>

        <div class="mt-4 space-y-4">
          <section class="p-3.5 border border-border/80 rounded-ylf bg-[var(--todo-well-bg)] space-y-2.5">
            <h3 class="text-xs text-fg tracking-wide font-semibold">
              三步开始协作
            </h3>
            <ol class="text-xs text-fg-muted space-y-2">
              <li class="flex gap-2 items-start">
                <span class="text-[11px] text-fg-onAccent font-semibold rounded-full bg-brand shrink-0 grid h-5 w-5 place-items-center">1</span>
                <span><strong class="text-fg">创建或复制项目清单</strong>：点击侧边栏「共享项目清单」右上角 <strong class="text-fg">+</strong>，可直接创建空白清单，或从个人清单带降级预览复制基础待办。</span>
              </li>
              <li class="flex gap-2 items-start">
                <span class="text-[11px] text-fg-onAccent font-semibold rounded-full bg-brand shrink-0 grid h-5 w-5 place-items-center">2</span>
                <span><strong class="text-fg">生成并分享邀请链接</strong>：进入清单后点击右上角「分享与成员」生成 <code class="text-[11px] px-1 py-0.5 rounded-ylf-2xs bg-fg/6">/join#token=...</code> 链接（默认 7 天内最多 20 人加入，四端均支持按需调整有效期与 1–50 次可用上限）。</span>
              </li>
              <li class="flex gap-2 items-start">
                <span class="text-[11px] text-fg-onAccent font-semibold rounded-full bg-brand shrink-0 grid h-5 w-5 place-items-center">3</span>
                <span><strong class="text-fg">打开链接即可一起推进</strong>：对方在浏览器直接打开链接（或在 iOS / Android 客户端「通过链接加入」），即可实时新增待办、拆分子步骤、指派成员或勾选完成。</span>
              </li>
            </ol>
          </section>

          <section class="gap-3 grid sm:grid-cols-2">
            <div class="p-3 border border-border/80 rounded-ylf bg-bg-soft/40 space-y-1.5">
              <h4 class="text-xs text-fg font-semibold flex gap-1.5 items-center">
                <span class="i-lucide-shield-check text-brand size-3.5" />
                <span>分工与权限边界</span>
              </h4>
              <p class="text-[11px] text-fg-muted leading-relaxed">
                拥有者与协作者都可新建、编辑、完成、指派负责人；默认仅清单拥有者或待办创建者可删除对应待办（拥有者可在「分享与成员」中开启允许协作者删除任意待办）；仅拥有者可重命名清单、管理/撤销邀请、移除成员或解散清单。
              </p>
            </div>
            <div class="p-3 border border-border/80 rounded-ylf bg-bg-soft/40 space-y-1.5">
              <h4 class="text-xs text-fg font-semibold flex gap-1.5 items-center">
                <span class="i-lucide-lock text-brand size-3.5" />
                <span>个人隐私严格隔离</span>
              </h4>
              <p class="text-[11px] text-fg-muted leading-relaxed">
                共享待办仅包含标题、状态、重要度、纯文本备注、截止日期、子步骤与 HTTP(S) 链接；不读取个人「我的一天」、重复规则、私有图片附件、本地提醒、小组件与 JSON 备份。
              </p>
            </div>
          </section>

          <form
            class="p-3.5 border border-border/80 rounded-ylf space-y-2.5"
            @submit.prevent="handleJoinSubmit"
          >
            <label class="gap-1.5 grid">
              <span class="text-xs text-fg font-semibold">收到伙伴的邀请链接？在此粘贴加入</span>
              <div class="flex gap-2 items-center">
                <input
                  v-model="inviteInput"
                  type="text"
                  placeholder="https://todo.yunle.fun/join#token=..."
                  class="text-xs text-fg px-3 py-2 outline-none border border-border rounded-ylf-sm bg-[var(--todo-well-bg)] flex-1 transition focus:border-brand focus:bg-surface"
                >
                <button
                  type="submit"
                  class="text-xs text-fg-onAccent font-medium px-3 rounded-ylf-sm bg-brand shrink-0 h-8 cursor-pointer transition hover:bg-brand-hover"
                >
                  预览加入
                </button>
              </div>
            </label>
            <p v-if="inputError" class="text-[11px] text-danger">
              {{ inputError }}
            </p>
          </form>

          <div class="pt-1 flex flex-wrap gap-2 items-center justify-end">
            <DialogClose
              class="text-xs text-fg-muted font-medium px-3 border border-border rounded-ylf-sm bg-surface h-8 cursor-pointer transition hover:text-fg hover:bg-bg-soft"
            >
              关闭
            </DialogClose>
            <button
              v-if="isAuthenticated"
              type="button"
              class="text-xs text-fg-onAccent font-medium px-3.5 rounded-ylf-sm bg-brand inline-flex gap-1.5 h-8 cursor-pointer transition items-center hover:bg-brand-hover"
              @click="handleStartCreate"
            >
              <span class="i-lucide-plus size-3.5" />
              <span>新建共享清单</span>
            </button>
            <button
              v-else
              type="button"
              class="text-xs text-fg-onAccent font-medium px-3.5 rounded-ylf-sm bg-brand inline-flex gap-1.5 h-8 cursor-pointer transition items-center hover:bg-brand-hover"
              @click="handleSignIn"
            >
              <span>登录云乐坊账号以开启</span>
            </button>
          </div>
        </div>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
