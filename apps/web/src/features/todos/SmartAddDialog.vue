<script setup lang="ts">
import { DialogClose, DialogContent, DialogDescription, DialogOverlay, DialogPortal, DialogRoot, DialogTitle } from 'reka-ui'
import { onBeforeUnmount, ref, watch } from 'vue'
import { getTodoConfig } from '@/config/env'
import { sharedTokenManager, useAuth } from '@/features/auth'
import { createTodoApiClient } from '@/features/sync/api-client'
import { useTodoStore } from './store'
import { useToast } from './use-toast'

interface Draft { title: string, date: string, time: string }

const open = defineModel<boolean>('open', { required: true })
const store = useTodoStore()
const { showToast } = useToast()
const { uid, sessionId, isAuthenticated, startLogin, displayName } = useAuth()
const text = ref('')
const drafts = ref<Draft[]>([])
const busy = ref(false)
const error = ref('')
const controller = new AbortController()
onBeforeUnmount(() => controller.abort())
watch([uid, sessionId], () => {
  controller.abort()
  open.value = false
}, { flush: 'sync' })

async function submit() {
  if (busy.value)
    return
  error.value = ''
  busy.value = true
  const expectedUid = uid.value
  const expectedSessionId = sessionId.value
  function checkSession() {
    if (!open.value || controller.signal.aborted || !isAuthenticated.value || uid.value !== expectedUid || sessionId.value !== expectedSessionId || store.activeUid !== expectedUid)
      throw new Error('请确认已登录正确账号并完成同步')
  }
  try {
    if (!expectedUid || !expectedSessionId)
      throw new Error('请先登录会员账号')
    checkSession()
    const { apiOrigin } = getTodoConfig()
    const client = createTodoApiClient({ apiOrigin, tokenManager: sharedTokenManager })
    const access = await client.getEntitlements({ refresh: true, expectedUid, expectedSessionId })
    if (access.membershipStatus === 'unavailable')
      throw new Error('暂时无法验证会员身份')
    if (access.tier !== 'member' || !access.membershipActive)
      throw new Error('智能添加仅限会员使用')
    if (!drafts.value.length) {
      const token = await sharedTokenManager.getAccessToken({ expectedUid, expectedSessionId })
      checkSession()
      const now = new Date()
      const today = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10)
      const response = await fetch(`${apiOrigin}/v1/todos/smart-add`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: text.value.trim(),
          today,
        }),
        signal: controller.signal,
        redirect: 'error',
      })
      const result = await response.json()
      checkSession()
      if (!response.ok)
        throw new Error(result.message || '识别失败，请稍后重试')
      if (response.headers.get('Yunle-Todo-Subject') !== expectedUid || !Array.isArray(result.tasks) || !result.tasks.length || result.tasks.length > 20)
        throw new Error('无法核对识别结果，请重试')
      drafts.value = result.tasks
      return
    }
    const count = drafts.value.length
    while (drafts.value.length) {
      checkSession()
      const draft = drafts.value[0]!
      const reminder = draft.date && draft.time
        ? { dateTime: `${draft.date}T${draft.time}:00`, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }
        : null
      const saved = await store.createTask({
        title: draft.title,
        listId: '',
        important: false,
        myDayDate: null,
        dueDate: draft.date || undefined,
        reminderDateTime: reminder,
        isReminderOn: !!reminder,
      })
      if (!saved)
        throw new Error('保存失败，请检查剩余待办后重试')
      drafts.value.shift()
    }
    showToast({ message: `已添加 ${count} 项到收集箱`, tone: 'success' })
    open.value = false
  }
  catch (e) {
    error.value = e instanceof Error
      ? e.message
      : '操作失败，请重试'
  }
  finally {
    busy.value = false
  }
}
</script>

<template>
  <DialogRoot :open="open" @update:open="value => { if (!busy) open = value }">
    <DialogPortal>
      <DialogOverlay class="bg-black/35 inset-0 fixed backdrop-blur-xs z-ylf-overlay" />
      <DialogContent class="text-fg p-5 border border-border rounded-ylf-lg bg-surface max-h-[85dvh] max-w-520px w-[calc(100vw-2rem)] shadow-panel left-1/2 top-1/2 fixed overflow-y-auto z-ylf-modal -translate-x-1/2 -translate-y-1/2">
        <div class="flex items-center justify-between">
          <DialogTitle class="text-lg font-bold">
            智能添加 · 会员
          </DialogTitle>
          <DialogClose :disabled="busy" aria-label="关闭" class="i-lucide-x size-5" />
        </div>
        <DialogDescription class="text-sm text-fg-muted my-3">
          {{ drafts.length ? '请核对后添加到收集箱。填写具体时间会开启提醒。' : '将输入文字和今天的日期发送给 DeepSeek，识别后由你确认。' }}
        </DialogDescription>
        <button v-if="!isAuthenticated" @click="startLogin()">
          登录会员账号
        </button>
        <form v-else @submit.prevent="submit">
          <fieldset :disabled="busy" class="flex flex-col gap-3 min-w-0">
            <span class="text-xs text-fg-muted">当前账号 · {{ displayName || uid }}</span>
            <textarea v-if="!drafts.length" v-model="text" maxlength="2000" rows="6" required aria-label="待办内容" placeholder="明早九点开会，周五交报告，再买点牛奶…" />
            <div v-for="(draft, i) in drafts" :key="i" class="flex flex-col gap-2">
              <input v-model="draft.title" aria-label="待办标题" required maxlength="200">
              <div class="flex gap-2 items-center">
                <input v-model="draft.date" type="date" aria-label="日期" :required="!!draft.time">
                <input v-model="draft.time" type="time" aria-label="提醒时间">
                <button type="button" class="text-sm shrink-0" @click="drafts.splice(i, 1)">
                  移除
                </button>
              </div>
            </div>
            <p v-if="error" role="alert" class="text-sm text-danger-text">
              {{ error }}
            </p>
            <button v-if="drafts.length" type="button" @click="drafts = []; error = ''">
              重新输入
            </button>
            <button type="submit" class="text-white font-medium py-2 rounded-ylf-sm bg-blue-600 disabled:opacity-50" :disabled="busy || (!drafts.length && !text.trim()) || drafts.some(t => !t.title.trim())">
              {{ busy ? '处理中…' : drafts.length ? `添加 ${drafts.length} 项` : '发送给 DeepSeek 识别' }}
            </button>
          </fieldset>
        </form>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>

<style scoped>
input, textarea { min-width: 0; padding: 8px; border: 1px solid color-mix(in srgb, currentColor 20%, transparent); border-radius: 8px; background: transparent; }
input { flex: 1; }
</style>
