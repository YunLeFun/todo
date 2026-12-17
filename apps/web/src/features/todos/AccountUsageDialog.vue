<script setup lang="ts">
import type { AccountBalances, AccountUsageTransaction } from '@yunlefun/auth'
import { fetchAccountBalances, fetchUsageSummary, formatAiPointBalance, listUsageTransactions, YLF_ACCOUNT_HISTORY_URL } from '@yunlefun/auth'
import { DialogClose, DialogContent, DialogOverlay, DialogPortal, DialogRoot, DialogTitle } from 'reka-ui'
import { onBeforeUnmount, ref, watch } from 'vue'
import { getDeploymentId, OFFICIAL_DEPLOYMENT_ID } from '@/config/env'
import { sharedTokenManager, useAuth } from '@/features/auth'

const emit = defineEmits<{ close: [] }>()
const { uid, sessionId, isAuthenticated, config } = useAuth()
const expectedUid = uid.value
const expectedSessionId = sessionId.value
const controller = new AbortController()
const balances = ref<AccountBalances>()
const month = ref<number>()
const rows = ref<AccountUsageTransaction[]>([])
const cursor = ref<string | null>(null)
const busy = ref(false)
const failed = ref(false)

function close() {
  controller.abort()
  balances.value = undefined
  month.value = undefined
  rows.value = []
  cursor.value = null
  emit('close')
}
watch([uid, sessionId, isAuthenticated], close, { flush: 'sync' })
onBeforeUnmount(() => controller.abort())

async function load() {
  const signal = controller.signal
  if (!expectedUid || !expectedSessionId || !isAuthenticated.value || getDeploymentId(config) !== OFFICIAL_DEPLOYMENT_ID || signal.aborted)
    return
  busy.value = true
  failed.value = false
  try {
    const session = { expectedUid, expectedSessionId }
    const accessToken = await sharedTokenManager.getAccessToken(session)
    if (signal.aborted)
      return
    let refreshed: Promise<string> | null = null
    const options = {
      accessToken,
      expectedUid,
      signal,
      business: 'todo' as const,
      async fetchImpl(input: RequestInfo | URL, init?: RequestInit) {
        const response = await fetch(input, init)
        if (response.status !== 401 || signal.aborted)
          return response
        refreshed ??= sharedTokenManager.getAccessToken({ ...session, forceRefresh: true })
        const token = await refreshed
        if (signal.aborted)
          return response
        const headers = new Headers(init?.headers)
        headers.set('Authorization', `Bearer ${token}`)
        return fetch(input, { ...init, headers })
      },
    }
    const requests: Promise<void>[] = []
    if (!balances.value) {
      requests.push(fetchAccountBalances(options).then((value) => {
        if (!signal.aborted)
          balances.value = value
      }))
    }
    if (month.value === undefined) {
      requests.push(fetchUsageSummary(options).then((value) => {
        if (!signal.aborted)
          month.value = value.aiPoints.netChargedMicroPoints
      }))
    }
    if (!rows.value.length || cursor.value) {
      requests.push(listUsageTransactions({ ...options, cursor: cursor.value }).then((page) => {
        if (signal.aborted)
          return
        const ids = new Set(rows.value.map(item => item.id))
        rows.value.push(...page.items.filter(item => !ids.has(item.id)))
        cursor.value = page.nextCursor
      }))
    }
    failed.value = (await Promise.allSettled(requests)).some(result => result.status === 'rejected')
  }
  catch {
    failed.value = true
  }
  finally {
    busy.value = false
  }
}
void load()
</script>

<template>
  <DialogRoot :open="true" @update:open="close">
    <DialogPortal>
      <DialogOverlay class="bg-black/35 inset-0 fixed z-ylf-modal" />
      <DialogContent :aria-describedby="undefined" class="text-sm text-fg p-5 border border-border rounded-ylf-lg bg-surface max-h-[85dvh] max-w-420px w-[calc(100vw-2rem)] shadow-panel left-1/2 top-1/2 fixed overflow-y-auto tabular-nums space-y-4 z-ylf-modal -translate-x-1/2 -translate-y-1/2">
        <div class="flex items-center justify-between">
          <DialogTitle class="text-base font-semibold">
            账户余额
          </DialogTitle>
          <DialogClose aria-label="关闭" class="i-lucide-x size-5 cursor-pointer" />
        </div>
        <div class="flex gap-6">
          <span>AI 点数 {{ balances ? formatAiPointBalance(balances.availableMicroPoints) : '—' }}</span>
          <span>云币 {{ balances?.coin.toLocaleString() ?? '—' }}</span>
        </div>
        <div class="pt-3 border-t border-border flex justify-between">
          本月云待办消耗 <strong>AI 点数 {{ month === undefined ? '—' : formatAiPointBalance(month) }}</strong>
        </div>
        <h3 class="font-semibold">
          最近使用
        </h3>
        <div v-for="item in rows" :key="item.id" class="flex items-center justify-between">
          <div>
            {{ item.appId === 'todo-vision' ? '图片智能识别' : '文字智能识别' }}{{ item.type === 'refund' ? ' · 退回' : '' }}
            <div class="text-xs text-fg-muted">
              {{ new Date(item.createdAt).toLocaleString() }}
            </div>
          </div>
          <span>{{ item.type === 'refund' ? '+' : '−' }}{{ formatAiPointBalance(Math.abs(item.chargedMicroPoints)) }}</span>
        </div>
        <p v-if="busy" role="status">
          正在加载…
        </p>
        <button v-else-if="failed || cursor" class="text-brand cursor-pointer" @click="load">
          {{ failed ? '加载失败，重试' : '查看更多记录' }}
        </button>
        <p v-else-if="!rows.length" class="text-fg-muted">
          暂无使用记录
        </p>
        <a :href="YLF_ACCOUNT_HISTORY_URL" target="_blank" rel="noopener noreferrer" class="text-brand block">查看全部账户明细 ↗</a>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
