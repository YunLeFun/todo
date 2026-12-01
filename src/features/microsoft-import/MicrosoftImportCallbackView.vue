<script setup lang="ts">
import type { MsFetchedWorkspace, MsImportFetchProgress, MsImportPlan } from './types'
import type { ImportCommitResult } from '@/features/todos/store'
import { computed, onMounted, ref, shallowRef, watch } from 'vue'
import { useRouter } from 'vue-router'
import { getMicrosoftImportConfig } from '@/config/env'
import { useAuth } from '@/features/auth'
import { useTodoStore } from '@/features/todos/store'
import { fetchMicrosoftTodoWorkspace } from './graph-client'
import { buildMicrosoftImportPlan } from './mapper'
import {
  consumePendingMsImportFlow,
  exchangeMicrosoftCode,
  MS_IMPORT_CALLBACK_PATH,
  startMicrosoftImportAuth,
} from './oauth'

type WizardPhase = 'loading' | 'preview' | 'importing' | 'done' | 'error'

const router = useRouter()
const store = useTodoStore()
const { uid, isAuthenticated } = useAuth()
const config = getMicrosoftImportConfig()

const phase = ref<WizardPhase>('loading')
const errorMessage = ref<string | null>(null)
const loadingStep = ref('正在核对授权并准备本地分区…')
const fetchProgress = ref<MsImportFetchProgress>({
  phase: 'lists',
  completedLists: 0,
  totalLists: 0,
  completedDetails: 0,
  totalDetails: 0,
})

const workspace = shallowRef<MsFetchedWorkspace | null>(null)
const selectedListIds = ref<Set<string>>(new Set())
const includeCompleted = ref(true)
const plan = shallowRef<MsImportPlan | null>(null)
const planToken = ref(0)

const importProgress = ref({ done: 0, total: 0 })
const commitResult = ref<ImportCommitResult | null>(null)

const loadingProgressText = computed(() => {
  const p = fetchProgress.value
  if (p.phase === 'tasks' && p.totalLists > 0)
    return `正在拉取清单任务（${p.completedLists}/${p.totalLists}）…`
  if (p.phase === 'details' && p.totalDetails > 0)
    return `正在补充子步骤与关联链接（${p.completedDetails}/${p.totalDetails}）…`
  return loadingStep.value
})

const importProgressPercent = computed(() => {
  if (!importProgress.value.total)
    return 0
  return Math.round((importProgress.value.done / importProgress.value.total) * 100)
})

const selectedListCount = computed(() => selectedListIds.value.size)

async function recomputePlan() {
  const currentWorkspace = workspace.value
  if (!currentWorkspace)
    return
  const token = ++planToken.value
  const nextPlan = await buildMicrosoftImportPlan(currentWorkspace, store.getAllRecords(), {
    selectedListIds: selectedListIds.value,
    includeCompleted: includeCompleted.value,
  })
  if (token === planToken.value)
    plan.value = nextPlan
}

watch([selectedListIds, includeCompleted], () => {
  if (phase.value === 'preview')
    void recomputePlan()
})

function toggleListSelection(listId: string) {
  const next = new Set(selectedListIds.value)
  if (next.has(listId))
    next.delete(listId)
  else
    next.add(listId)
  selectedListIds.value = next
}

function toggleSelectAllLists() {
  const currentWorkspace = workspace.value
  if (!currentWorkspace)
    return
  if (selectedListIds.value.size === currentWorkspace.lists.length)
    selectedListIds.value = new Set()
  else
    selectedListIds.value = new Set(currentWorkspace.lists.map(item => item.list.id))
}

async function handleConfirmImport() {
  const currentWorkspace = workspace.value
  if (!currentWorkspace || phase.value !== 'preview')
    return

  const latestPlan = await buildMicrosoftImportPlan(currentWorkspace, store.getAllRecords(), {
    selectedListIds: selectedListIds.value,
    includeCompleted: includeCompleted.value,
  })
  plan.value = latestPlan
  if (!latestPlan.items.length)
    return

  phase.value = 'importing'
  importProgress.value = { done: 0, total: latestPlan.items.length }

  try {
    const result = await store.importRecords(latestPlan.items, (done, total) => {
      importProgress.value = { done, total }
    })
    commitResult.value = result
    if (result.aborted) {
      errorMessage.value = '导入过程中检测到账号分区切换，已中止本次导入。'
      phase.value = 'error'
      return
    }
    phase.value = 'done'
  }
  catch (error) {
    errorMessage.value = error instanceof Error
      ? error.message
      : '写入本地待办失败，请稍后重试。'
    phase.value = 'error'
  }
}

async function handleRetryAuth() {
  try {
    await startMicrosoftImportAuth(config, store.activeUid)
  }
  catch (error) {
    errorMessage.value = error instanceof Error
      ? error.message
      : '无法重新发起微软授权。'
  }
}

onMounted(async () => {
  const params = new URLSearchParams(window.location.search)
  window.history.replaceState({}, '', MS_IMPORT_CALLBACK_PATH)

  try {
    const oauthError = params.get('error')
    if (oauthError) {
      if (oauthError === 'access_denied')
        throw new Error('已取消微软账号授权，未修改任何待办数据。')
      const description = params.get('error_description') || oauthError
      throw new Error(`微软授权未完成：${description}`)
    }

    const code = params.get('code') || ''
    const state = params.get('state') || ''
    if (!code || !state)
      throw new Error('微软回调缺少授权码或状态校验参数，请重新发起导入。')

    if (!config.clientId)
      throw new Error('尚未配置微软应用客户端 ID（VITE_MS_TODO_CLIENT_ID）。')

    const pendingFlow = consumePendingMsImportFlow(state)
    if (!pendingFlow)
      throw new Error('微软导入授权会话已过期或与当前页面不匹配，请重新发起导入。')

    const preparePartition = (async () => {
      await store.switchPartition(uid.value)
      if (isAuthenticated.value && navigator.onLine)
        await store.syncNow()
    })()

    loadingStep.value = '正在向微软换取临时只读凭证…'
    const tokenRes = await exchangeMicrosoftCode(config, {
      code,
      redirectUri: pendingFlow.redirectUri,
      codeVerifier: pendingFlow.codeVerifier,
    })

    loadingStep.value = '正在读取微软 To Do 清单与任务…'
    const fetched = await fetchMicrosoftTodoWorkspace(tokenRes.access_token, {
      graphOrigin: config.graphOrigin,
      onProgress: (progress) => {
        fetchProgress.value = progress
      },
    })

    await preparePartition

    workspace.value = fetched
    selectedListIds.value = new Set(fetched.lists.map(bundle => bundle.list.id))
    await recomputePlan()
    phase.value = 'preview'
  }
  catch (error) {
    errorMessage.value = error instanceof Error
      ? error.message
      : '读取微软 To Do 数据失败，请稍后重试。'
    phase.value = 'error'
  }
})
</script>

<template>
  <main class="text-fg px-4 py-8 bg-bg grid place-items-center min-h-svh">
    <section class="rounded-ylf-lg p-6 border border-border bg-surface max-w-600px w-full shadow-panel sm:p-7">
      <div class="mb-5 flex gap-3 items-center">
        <span class="rounded-ylf text-brand bg-brand-soft shrink-0 grid h-10 w-10 place-items-center">
          <span v-if="phase === 'loading' || phase === 'importing'" class="i-lucide-loader-2 text-lg animate-spin" />
          <span v-else-if="phase === 'error'" class="i-lucide-alert-circle text-lg text-danger" />
          <span v-else-if="phase === 'done'" class="i-lucide-check text-lg text-accent-green-text" />
          <span v-else class="i-lucide-cloud-download text-lg" />
        </span>

        <div class="min-w-0">
          <h1 class="text-base text-fg font-semibold font-heading">
            <template v-if="phase === 'loading'">
              正在读取微软 To Do…
            </template>
            <template v-else-if="phase === 'preview'">
              确认导入微软 To Do 数据
            </template>
            <template v-else-if="phase === 'importing'">
              正在写入待办…
            </template>
            <template v-else-if="phase === 'done'">
              微软 To Do 迁移完成
            </template>
            <template v-else>
              未能完成微软 To Do 导入
            </template>
          </h1>
          <p class="text-xs text-fg-muted mt-0.5">
            <template v-if="phase === 'loading'">
              {{ loadingProgressText }}
            </template>
            <template v-else-if="phase === 'preview'">
              请确认要迁移的清单与选项，已有记录将自动跳过
            </template>
            <template v-else-if="phase === 'importing'">
              正在写入本地数据库（{{ importProgress.done }}/{{ importProgress.total }}），请勿关闭页面
            </template>
            <template v-else-if="phase === 'done'">
              {{ isAuthenticated && uid ? '已写入本地并触发云端同步' : '已保存到本机浏览器离线空间' }}
            </template>
            <template v-else>
              你可以重新发起微软授权或直接返回待办工作台
            </template>
          </p>
        </div>
      </div>

      <template v-if="phase === 'loading'">
        <div class="rounded-ylf p-4 border border-border bg-bg/60 space-y-2">
          <div class="text-xs text-fg-muted flex items-center justify-between">
            <span>{{ loadingProgressText }}</span>
            <span v-if="fetchProgress.totalLists > 0" class="tabular-nums">
              {{ fetchProgress.completedLists }}/{{ fetchProgress.totalLists }} 清单
            </span>
          </div>
          <div class="rounded-ylf-pill bg-bg-soft h-1.5 w-full overflow-hidden">
            <div
              class="rounded-ylf-pill bg-brand h-full transition-all duration-200"
              :style="{
                width: fetchProgress.phase === 'details' && fetchProgress.totalDetails > 0
                  ? `${Math.round((fetchProgress.completedDetails / fetchProgress.totalDetails) * 100)}%`
                  : fetchProgress.totalLists > 0
                    ? `${Math.round((fetchProgress.completedLists / fetchProgress.totalLists) * 100)}%`
                    : '25%',
              }"
            />
          </div>
        </div>
      </template>

      <template v-else-if="phase === 'preview' && plan">
        <div class="space-y-4">
          <div class="gap-2.5 grid grid-cols-3">
            <div class="rounded-ylf px-3 py-2.5 border border-border bg-bg/60">
              <span class="text-[11px] text-fg-muted block">新增清单</span>
              <span class="text-lg text-fg font-semibold tabular-nums">{{ plan.newListsCount }}</span>
            </div>
            <div class="rounded-ylf px-3 py-2.5 border border-border bg-bg/60">
              <span class="text-[11px] text-fg-muted block">新增待办</span>
              <span class="text-lg text-brand font-semibold tabular-nums">{{ plan.newTasksCount }}</span>
            </div>
            <div class="rounded-ylf px-3 py-2.5 border border-border bg-bg/60">
              <span class="text-[11px] text-fg-muted block">自动跳过重复</span>
              <span class="text-lg text-fg-muted font-semibold tabular-nums">{{ plan.skippedTasksCount }}</span>
            </div>
          </div>

          <div class="flex items-center justify-between">
            <label class="text-xs text-fg flex gap-2 cursor-pointer select-none items-center">
              <input
                v-model="includeCompleted"
                type="checkbox"
                class="accent-brand rounded h-4 w-4 cursor-pointer"
              >
              <span>包含已完成待办</span>
              <span v-if="!includeCompleted && plan.filteredCompletedCount > 0" class="text-fg-muted">
                （已过滤 {{ plan.filteredCompletedCount }} 条）
              </span>
            </label>

            <button
              type="button"
              class="text-xs text-brand font-medium cursor-pointer hover:underline"
              @click="toggleSelectAllLists"
            >
              {{ workspace && selectedListCount === workspace.lists.length ? '取消全选' : '全选清单' }}
            </button>
          </div>

          <div class="rounded-ylf border border-border bg-bg/50 max-h-280px overflow-y-auto divide-border divide-y">
            <label
              v-for="item in plan.listSummaries"
              :key="item.msListId"
              class="px-3.5 py-2.5 flex gap-3 cursor-pointer transition items-center hover:bg-bg-soft/60"
            >
              <input
                type="checkbox"
                :checked="selectedListIds.has(item.msListId)"
                class="accent-brand rounded shrink-0 h-4 w-4 cursor-pointer"
                @change="toggleListSelection(item.msListId)"
              >
              <div class="flex-1 min-w-0">
                <div class="flex gap-1.5 items-center">
                  <span class="text-sm text-fg font-medium truncate">{{ item.title }}</span>
                  <span
                    v-if="item.isDefaultInbox"
                    class="rounded-ylf-pill text-[10px] text-brand px-1.5 py-0.5 bg-brand-soft shrink-0"
                  >
                    并入收件箱
                  </span>
                  <span
                    v-else-if="item.reusedExistingList"
                    class="rounded-ylf-pill text-[10px] text-fg-muted px-1.5 py-0.5 bg-bg-soft shrink-0"
                  >
                    复用已有清单
                  </span>
                </div>
                <p class="text-[11px] text-fg-muted mt-0.5 tabular-nums">
                  未完成 {{ item.activeTasks }} · 已完成 {{ item.completedTasks }}
                  <template v-if="item.skippedDuplicates > 0">
                    · 已跳过 {{ item.skippedDuplicates }} 条重复
                  </template>
                </p>
              </div>
              <span class="text-xs text-fg-muted font-medium shrink-0 tabular-nums">
                +{{ selectedListIds.has(item.msListId) ? item.newTasks : 0 }}
              </span>
            </label>

            <p v-if="!plan.listSummaries.length" class="text-xs text-fg-muted p-4 text-center">
              该微软账号下暂未读取到任何待办清单。
            </p>
          </div>

          <div class="pt-1 flex gap-2.5 items-center justify-end">
            <button
              type="button"
              class="rounded-ylf-sm text-sm text-fg-muted font-medium px-4 py-2 border border-border bg-surface cursor-pointer transition hover:text-fg hover:bg-bg-soft"
              @click="router.replace('/')"
            >
              取消并返回
            </button>
            <button
              type="button"
              :disabled="!plan.items.length"
              class="rounded-ylf-sm text-sm text-fg-onAccent font-medium px-4 py-2 bg-brand inline-flex gap-1.5 cursor-pointer transition items-center hover:bg-brand-hover disabled:opacity-45 disabled:cursor-not-allowed"
              @click="handleConfirmImport"
            >
              <span class="i-lucide-check text-base" />
              <span>{{ plan.items.length ? `确认导入 ${plan.items.length} 条记录` : '没有需要导入的新记录' }}</span>
            </button>
          </div>
        </div>
      </template>

      <template v-else-if="phase === 'importing'">
        <div class="rounded-ylf p-4 border border-border bg-bg/60 space-y-2">
          <div class="text-xs text-fg-muted flex items-center justify-between tabular-nums">
            <span>正在写入本地待办…</span>
            <span>{{ importProgress.done }} / {{ importProgress.total }}（{{ importProgressPercent }}%）</span>
          </div>
          <div class="rounded-ylf-pill bg-bg-soft h-2 w-full overflow-hidden">
            <div
              class="rounded-ylf-pill bg-brand h-full transition-all duration-150"
              :style="{ width: `${importProgressPercent}%` }"
            />
          </div>
        </div>
      </template>

      <template v-else-if="phase === 'done' && commitResult">
        <div class="space-y-4">
          <div class="rounded-ylf text-sm p-4 border border-border bg-bg/60 space-y-2">
            <p class="text-fg">
              本次成功导入 <strong class="font-semibold">{{ commitResult.importedLists }}</strong> 个清单与
              <strong class="text-brand font-semibold">{{ commitResult.importedTasks }}</strong> 条待办。
            </p>
            <p v-if="commitResult.skipped > 0" class="text-xs text-fg-muted">
              另有 {{ commitResult.skipped }} 条已存在的记录被自动跳过。
            </p>
            <p v-if="isAuthenticated && uid" class="text-xs text-fg-muted flex gap-1.5 items-center">
              <span
                class="text-sm shrink-0"
                :class="store.syncing ? 'i-lucide-refresh-cw animate-spin text-brand' : store.pendingCount > 0 ? 'i-lucide-clock text-warning-text' : 'i-lucide-cloud text-accent-green-text'"
              />
              <span v-if="store.syncing">正在同步到云乐坊云端（剩余 {{ store.pendingCount }} 条）…</span>
              <span v-else-if="store.pendingCount > 0">待同步 {{ store.pendingCount }} 条变更，工作台将继续在后台完成同步。</span>
              <span v-else>已全部同步到云乐坊云端。</span>
            </p>
          </div>

          <div class="flex justify-end">
            <button
              type="button"
              class="rounded-ylf-sm text-sm text-fg-onAccent font-medium px-4 py-2.5 bg-brand inline-flex gap-1.5 cursor-pointer transition items-center hover:bg-brand-hover"
              @click="router.replace('/')"
            >
              <span>进入待办工作台</span>
              <span class="i-lucide-arrow-right text-base" />
            </button>
          </div>
        </div>
      </template>

      <template v-else>
        <p v-if="errorMessage" class="rounded-ylf-sm text-sm text-danger-text mb-5 px-3.5 py-2.5 border border-danger/25 bg-danger-soft">
          {{ errorMessage }}
        </p>

        <div class="flex gap-2.5 items-center">
          <button
            v-if="config.clientId"
            type="button"
            class="rounded-ylf-sm text-sm text-fg-onAccent font-medium px-4 py-2.5 bg-brand inline-flex flex-1 gap-1.5 cursor-pointer transition items-center justify-center hover:bg-brand-hover"
            @click="handleRetryAuth"
          >
            <span class="i-lucide-refresh-cw text-base" />
            重新授权导入
          </button>
          <button
            type="button"
            class="rounded-ylf-sm text-sm text-fg font-medium px-4 py-2.5 border border-border bg-surface inline-flex cursor-pointer transition items-center justify-center hover:bg-bg-soft"
            @click="router.replace('/')"
          >
            返回待办
          </button>
        </div>
      </template>
    </section>
  </main>
</template>
