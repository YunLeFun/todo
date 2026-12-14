<script setup lang="ts">
import type { CreateSharedListRequest, SharedTaskValue } from './types'
import {
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogOverlay,
  DialogPortal,
  DialogRoot,
  DialogTitle,
} from 'reka-ui'
import { computed, nextTick, ref, shallowRef, watch } from 'vue'
import { useAuth } from '@/features/auth'
import { useTodoStore } from '@/features/todos/store'
import { useToast } from '@/features/todos/use-toast'
import {
  buildSharedCopyTitle,
  codePointLength,
  MAX_SHARED_COPY_TASKS,
  MAX_SHARED_LIST_TITLE_CODE_POINTS,
  projectPersonalTasksForSharedCopy,
} from './copy-projection'
import { useSharedListsStore } from './store'

interface FrozenCopyTaskItem {
  taskId: string
  mutationId: string
  value: SharedTaskValue
  done: boolean
}

interface CopySubmissionPlan {
  uid: string
  sessionId: string
  origin: 'quick_copy' | 'new'
  listId: string
  title: string
  displayName?: string
  avatarUrl?: string | null
  listCreated: boolean
  membershipInstanceId: string | null
  items: FrozenCopyTaskItem[]
}

const props = withDefaults(defineProps<{
  request?: CreateSharedListRequest | null
}>(), {
  request: null,
})

const emit = defineEmits<{
  created: [payload: { listId: string, fromQuickCopy: boolean }]
  openedPartial: [listId: string]
}>()

const open = defineModel<boolean>('open', { required: true })

const todoStore = useTodoStore()
const sharedStore = useSharedListsStore()
const { displayName, avatarUrl } = useAuth()
const { showToast } = useToast()

const title = shallowRef('')
const copyFromPersonal = shallowRef(false)
const sourceListId = shallowRef('')
const includeCompleted = shallowRef(false)
const submitting = shallowRef(false)
const errorMessage = shallowRef<string | null>(null)
const missingSourceWarning = shallowRef(false)
const pendingCreateId = shallowRef<string | null>(null)
const activePlan = ref<CopySubmissionPlan | null>(null)
const inputRef = shallowRef<HTMLInputElement | null>(null)
let lastAutoPrefilledTitle = ''
let seededRequestKey: string | null = null

const personalLists = computed(() => todoStore.lists)
const inputsLocked = computed(() => submitting.value || Boolean(activePlan.value?.listCreated))

const partialProgress = computed(() => {
  const plan = activePlan.value
  if (!plan?.listCreated || !plan.items.length)
    return null
  const doneCount = plan.items.filter(item => item.done).length
  const failedCount = plan.items.length - doneCount
  if (failedCount <= 0)
    return null
  return {
    doneCount,
    failedCount,
    total: plan.items.length,
  }
})

const sourceTasks = computed(() => {
  if (!copyFromPersonal.value || !sourceListId.value)
    return []
  return todoStore.tasks.filter(t => t.value.listId === sourceListId.value)
})

const copyPreview = computed(() => {
  if (!copyFromPersonal.value || !sourceListId.value)
    return null
  return projectPersonalTasksForSharedCopy(sourceTasks.value, {
    includeCompleted: includeCompleted.value,
    maxTasks: MAX_SHARED_COPY_TASKS,
  })
})

const submitButtonLabel = computed(() => {
  if (submitting.value)
    return '正在创建…'
  if (activePlan.value?.listCreated)
    return '重试未完成复制'
  if (copyFromPersonal.value)
    return '复制并创建'
  return '创建共享清单'
})

function isExpectedSessionValid(expectedUid?: string, expectedSessionId?: string | null): boolean {
  const currentScope = sharedStore.currentSessionScope()
  if (!currentScope)
    return false
  if (todoStore.activeUid !== currentScope.uid)
    return false
  if (expectedUid && currentScope.uid !== expectedUid)
    return false
  if (expectedSessionId !== undefined && expectedSessionId !== null && currentScope.sessionId !== expectedSessionId)
    return false
  return true
}

function seedFromState() {
  const req = props.request
  const requestKey = req
    ? `${req.requestId}`
    : 'default-open'
  if (seededRequestKey === requestKey)
    return
  seededRequestKey = requestKey

  includeCompleted.value = false
  errorMessage.value = null
  missingSourceWarning.value = false
  pendingCreateId.value = crypto.randomUUID()
  activePlan.value = null
  lastAutoPrefilledTitle = ''

  if (req && !isExpectedSessionValid(req.uid, req.sessionId)) {
    copyFromPersonal.value = false
    sourceListId.value = ''
    title.value = ''
    errorMessage.value = '当前登录状态已变更，请重新发起操作'
    return
  }

  if (req?.sourceListId) {
    const found = personalLists.value.find(l => l.id === req.sourceListId)
    copyFromPersonal.value = true
    if (found) {
      sourceListId.value = found.id
      const prefilled = buildSharedCopyTitle(found.title)
      title.value = prefilled
      lastAutoPrefilledTitle = prefilled
    }
    else {
      sourceListId.value = ''
      title.value = ''
      missingSourceWarning.value = true
    }
  }
  else {
    copyFromPersonal.value = false
    sourceListId.value = personalLists.value[0]?.id ?? ''
    title.value = ''
  }
}

watch(
  [
    open,
    () => props.request?.requestId ?? null,
  ],
  async ([isOpen]) => {
    if (!isOpen) {
      seededRequestKey = null
      return
    }
    seedFromState()
    await nextTick()
    inputRef.value?.focus()
  },
  { immediate: true },
)

watch(personalLists, (lists) => {
  if (!open.value || inputsLocked.value)
    return
  if (copyFromPersonal.value && sourceListId.value && !lists.some(l => l.id === sourceListId.value)) {
    sourceListId.value = ''
    missingSourceWarning.value = true
    if (title.value === lastAutoPrefilledTitle) {
      title.value = ''
      lastAutoPrefilledTitle = ''
    }
  }
})

watch(sourceListId, (nextId) => {
  if (nextId)
    missingSourceWarning.value = false
  if (!copyFromPersonal.value || inputsLocked.value)
    return
  if (title.value.trim() && title.value !== lastAutoPrefilledTitle)
    return
  const found = personalLists.value.find(l => l.id === nextId)
  if (found) {
    const prefilled = buildSharedCopyTitle(found.title)
    title.value = prefilled
    lastAutoPrefilledTitle = prefilled
  }
})

watch(copyFromPersonal, (enabled) => {
  if (!open.value || inputsLocked.value)
    return
  if (enabled && !sourceListId.value && !missingSourceWarning.value) {
    sourceListId.value = personalLists.value[0]?.id ?? ''
  }
  else if (!enabled) {
    missingSourceWarning.value = false
    if (title.value === lastAutoPrefilledTitle) {
      title.value = ''
      lastAutoPrefilledTitle = ''
    }
  }
})

function resetUncommittedPlanIfNeeded() {
  if (activePlan.value && !activePlan.value.listCreated) {
    activePlan.value = null
    pendingCreateId.value = crypto.randomUUID()
  }
}

watch([
  title,
  copyFromPersonal,
  sourceListId,
  includeCompleted,
], () => {
  resetUncommittedPlanIfNeeded()
})

function handleDialogOpenChange(nextOpen: boolean) {
  if (!nextOpen && submitting.value)
    return
  open.value = nextOpen
}

async function handleOpenPartiallyCreated() {
  const plan = activePlan.value
  if (!plan?.listCreated || submitting.value)
    return
  if (!isExpectedSessionValid(plan.uid, plan.sessionId)) {
    errorMessage.value = '当前登录账号已变更，无法打开原账号刚创建的共享清单'
    return
  }
  await sharedStore.selectSharedList(plan.listId)
  if (!isExpectedSessionValid(plan.uid, plan.sessionId)) {
    errorMessage.value = '当前登录账号已变更，已取消跳转'
    return
  }
  emit('openedPartial', plan.listId)
  open.value = false
}

async function handleSubmit() {
  if (submitting.value)
    return

  const currentScope = sharedStore.currentSessionScope()
  if (!currentScope) {
    errorMessage.value = '请先登录云乐坊账号后再创建共享清单'
    return
  }

  let plan = activePlan.value
  if (plan) {
    if (currentScope.uid !== plan.uid || currentScope.sessionId !== plan.sessionId || todoStore.activeUid !== plan.uid) {
      errorMessage.value = '当前登录账号已变更，已中止操作以避免跨账号写入原待办'
      return
    }
  }
  else {
    if (props.request && !isExpectedSessionValid(props.request.uid, props.request.sessionId)) {
      errorMessage.value = '当前登录账号或个人数据分区已变更，请关闭弹窗后重试'
      return
    }
    if (todoStore.activeUid !== currentScope.uid) {
      errorMessage.value = '当前登录账号或个人数据分区已变更，请重试'
      return
    }
    if (copyFromPersonal.value) {
      if (!sourceListId.value || !personalLists.value.some(l => l.id === sourceListId.value)) {
        missingSourceWarning.value = true
        errorMessage.value = '来源清单已不存在，请重新选择或取消勾选以创建空白共享清单'
        return
      }
    }
    const cleanTitle = title.value.replaceAll('\u0000', '').trim()
    if (!cleanTitle)
      return
    if (codePointLength(cleanTitle) > MAX_SHARED_LIST_TITLE_CODE_POINTS) {
      errorMessage.value = `共享清单名称不能超过 ${MAX_SHARED_LIST_TITLE_CODE_POINTS} 个字符`
      return
    }
    const listId = pendingCreateId.value ?? crypto.randomUUID()
    pendingCreateId.value = listId
    const projected = copyPreview.value?.projectedTasks ?? []
    plan = {
      uid: currentScope.uid,
      sessionId: currentScope.sessionId,
      origin: (props.request?.origin === 'quick_copy' && copyFromPersonal.value && Boolean(sourceListId.value))
        ? 'quick_copy'
        : 'new',
      listId,
      title: cleanTitle,
      displayName: displayName.value || undefined,
      avatarUrl: avatarUrl.value ?? undefined,
      listCreated: false,
      membershipInstanceId: null,
      items: projected.map(value => ({
        taskId: crypto.randomUUID(),
        mutationId: crypto.randomUUID(),
        value: structuredClone(value),
        done: false,
      })),
    }
    activePlan.value = plan
  }

  submitting.value = true
  errorMessage.value = null

  try {
    if (!plan.listCreated) {
      const created = await sharedStore.createSharedList({
        id: plan.listId,
        title: plan.title,
        displayName: plan.displayName,
        avatarUrl: plan.avatarUrl,
        sessionScope: { uid: plan.uid, sessionId: plan.sessionId },
      })
      if (!created) {
        const latestScope = sharedStore.currentSessionScope()
        errorMessage.value = (!latestScope || latestScope.uid !== plan.uid || latestScope.sessionId !== plan.sessionId)
          ? '当前登录账号已变更，已中止创建'
          : '创建共享清单失败，请确认网络连接'
        return
      }
      plan.listCreated = true
      plan.membershipInstanceId = created.membershipInstanceId
    }

    let failedCount = 0
    for (const item of plan.items) {
      if (item.done)
        continue
      const latestScope = sharedStore.currentSessionScope()
      if (!latestScope || latestScope.uid !== plan.uid || latestScope.sessionId !== plan.sessionId) {
        errorMessage.value = '当前登录账号已变更，已中止复制以免将原账号待办写入其他账号'
        return
      }
      try {
        const saved = await sharedStore.mutateTask(plan.listId, {
          taskId: item.taskId,
          mutationId: item.mutationId,
          membershipInstanceId: plan.membershipInstanceId ?? undefined,
          sessionScope: { uid: plan.uid, sessionId: plan.sessionId },
          expectedVersion: 0,
          value: item.value,
        })
        if (saved)
          item.done = true
        else
          failedCount += 1
      }
      catch {
        failedCount += 1
      }
    }

    if (failedCount > 0) {
      const doneCount = plan.items.length - failedCount
      errorMessage.value = `共享清单已创建（已复制 ${doneCount}/${plan.items.length} 条，剩余 ${failedCount} 条失败）。请检查网络后点击“重试未完成复制”，或先打开已创建的清单。`
      return
    }

    await sharedStore.selectSharedList(plan.listId)
    if (!isExpectedSessionValid(plan.uid, plan.sessionId)) {
      errorMessage.value = '当前登录账号已变更，已取消切换至原账号的共享清单'
      return
    }
    emit('created', {
      listId: plan.listId,
      fromQuickCopy: plan.origin === 'quick_copy',
    })
    open.value = false
    showToast({
      message: plan.items.length > 0
        ? `已创建共享清单「${plan.title}」并复制 ${plan.items.length} 条待办`
        : `已创建共享清单「${plan.title}」`,
      tone: 'success',
    })
  }
  catch (error) {
    errorMessage.value = error instanceof Error
      ? error.message
      : '创建共享清单失败'
  }
  finally {
    submitting.value = false
  }
}
</script>

<template>
  <DialogRoot :open="open" @update:open="handleDialogOpenChange">
    <DialogPortal>
      <DialogOverlay class="bg-black/35 inset-0 fixed backdrop-blur-xs z-ylf-overlay" />
      <DialogContent
        class="p-6 border border-border rounded-ylf-lg bg-surface max-h-[calc(100svh-2rem)] max-w-460px w-[calc(100vw-2rem)] shadow-panel left-1/2 top-1/2 fixed overflow-y-auto z-ylf-modal focus:outline-none -translate-x-1/2 -translate-y-1/2"
        @interact-outside="e => { if (submitting) e.preventDefault() }"
        @escape-key-down="e => { if (submitting) e.preventDefault() }"
      >
        <DialogTitle class="text-base text-fg font-semibold">
          {{ copyFromPersonal ? '复制为共享项目清单' : '新建共享项目清单' }}
        </DialogTitle>
        <DialogDescription class="text-xs text-fg-muted mt-1">
          生成邀请链接发给合作伙伴，打开链接即可一起记录和推进项目待办。
        </DialogDescription>

        <form class="mt-4 space-y-4" @submit.prevent="handleSubmit">
          <label class="gap-1.5 grid">
            <span class="text-xs text-fg-muted">项目清单名称</span>
            <input
              ref="inputRef"
              v-model="title"
              type="text"
              data-testid="shared-list-title-input"
              :disabled="inputsLocked"
              placeholder="例如：官网改版上线、装修验收清单"
              class="text-sm text-fg px-3.5 py-2.5 outline-none border border-border rounded-ylf-sm bg-[var(--todo-well-bg)] w-full transition focus:border-brand focus:bg-surface disabled:opacity-60"
            >
          </label>

          <div v-if="personalLists.length > 0 || missingSourceWarning" class="p-3 border border-border/75 rounded-ylf-sm bg-bg-soft/60 space-y-2.5">
            <label class="text-xs text-fg flex gap-2 cursor-pointer select-none items-start">
              <input v-model="copyFromPersonal" type="checkbox" :disabled="inputsLocked" class="mt-0.5 accent-brand">
              <span class="space-y-0.5">
                <span class="block">从现有个人清单复制待办到新共享清单</span>
                <span class="text-[11px] text-fg-muted block">原个人清单会保留，两份清单各自更新。</span>
              </span>
            </label>

            <div v-if="copyFromPersonal" class="pl-5 space-y-2.5">
              <p v-if="missingSourceWarning" class="text-xs text-warning-text px-2.5 py-2 border border-warning/30 rounded-ylf-xs bg-warning-soft/70">
                来源清单已不存在，请重新选择或取消勾选以创建空白共享清单
              </p>

              <select
                v-if="personalLists.length > 0"
                v-model="sourceListId"
                :disabled="inputsLocked"
                class="text-xs text-fg px-2.5 py-2 outline-none border border-border rounded-ylf-xs bg-surface w-full focus:border-brand disabled:opacity-60"
              >
                <option v-if="missingSourceWarning" value="" disabled>
                  请选择来源个人清单…
                </option>
                <option v-for="list in personalLists" :key="list.id" :value="list.id">
                  {{ list.title }}
                </option>
              </select>

              <label v-if="sourceListId" class="text-xs text-fg-muted flex gap-2 cursor-pointer select-none items-center">
                <input v-model="includeCompleted" type="checkbox" :disabled="inputsLocked" class="accent-brand">
                <span>同时复制已完成待办（复制后将记为由你完成）</span>
              </label>

              <div v-if="copyPreview" class="text-[11px] text-fg-muted p-2.5 border border-border/60 rounded-ylf-xs bg-surface space-y-1">
                <p class="text-fg font-medium">
                  将复制 {{ copyPreview.projectedTasks.length }} 条待办
                  <span v-if="copyPreview.truncatedCount > 0">（超出单次 {{ MAX_SHARED_COPY_TASKS }} 条预览上限，剩余 {{ copyPreview.truncatedCount }} 条略过）</span>
                </p>
                <ul class="pl-4 list-disc space-y-0.5">
                  <li v-if="copyPreview.omittedSummary.completedSkipped > 0">
                    跳过 {{ copyPreview.omittedSummary.completedSkipped }} 条已完成待办
                  </li>
                  <li v-if="copyPreview.omittedSummary.htmlNotesConverted > 0">
                    {{ copyPreview.omittedSummary.htmlNotesConverted }} 条富文本备注将转为纯文本
                  </li>
                  <li v-if="copyPreview.omittedSummary.attachmentsStripped > 0">
                    {{ copyPreview.omittedSummary.attachmentsStripped }} 条待办的私有图片附件不会复制
                  </li>
                  <li v-if="copyPreview.omittedSummary.recurrenceStripped > 0">
                    {{ copyPreview.omittedSummary.recurrenceStripped }} 条重复周期规则不会复制
                  </li>
                  <li v-if="copyPreview.omittedSummary.remindersStripped > 0 || copyPreview.omittedSummary.myDayStripped > 0">
                    个人提醒时间与「我的一天」标记不会带入共享清单
                  </li>
                  <li v-if="copyPreview.omittedSummary.invalidLinksDropped > 0">
                    {{ copyPreview.omittedSummary.invalidLinksDropped }} 条非 http/https 或超限链接不会复制
                  </li>
                  <li v-if="copyPreview.omittedSummary.tagsTrimmed > 0">
                    {{ copyPreview.omittedSummary.tagsTrimmed }} 条待办的超限标签已按共享规范裁剪或略过
                  </li>
                  <li v-if="copyPreview.omittedSummary.oversizedTrimmed > 0">
                    {{ copyPreview.omittedSummary.oversizedTrimmed }} 条待办备注过长，已自动截断至 32 KiB 限制内
                  </li>
                  <li v-if="copyPreview.omittedSummary.oversizedSkipped > 0">
                    {{ copyPreview.omittedSummary.oversizedSkipped }} 条待办本身超出 32 KiB 限制，已略过
                  </li>
                </ul>
              </div>
            </div>
          </div>

          <p v-if="partialProgress && !errorMessage" class="text-xs text-warning-text px-3 py-2 border border-warning/25 rounded-ylf-xs bg-warning-soft">
            已复制 {{ partialProgress.doneCount }}/{{ partialProgress.total }} 条，剩余 {{ partialProgress.failedCount }} 条待重试。
          </p>

          <p v-if="errorMessage" class="text-xs text-danger-text px-3 py-2 border border-danger/25 rounded-ylf-xs bg-danger-soft">
            {{ errorMessage }}
          </p>

          <div class="flex gap-2 justify-end">
            <button
              v-if="activePlan?.listCreated"
              type="button"
              :disabled="submitting"
              class="text-xs text-fg px-3.5 py-2 border border-border rounded-ylf-sm bg-surface cursor-pointer hover:bg-bg-soft disabled:opacity-50"
              @click="handleOpenPartiallyCreated"
            >
              打开已创建的清单
            </button>
            <DialogClose as-child>
              <button
                type="button"
                :disabled="submitting"
                class="text-xs text-fg-muted px-3.5 py-2 border border-border rounded-ylf-sm bg-surface cursor-pointer hover:bg-bg-soft disabled:opacity-50"
              >
                取消
              </button>
            </DialogClose>
            <button
              type="submit"
              :disabled="(!title.trim() && !activePlan?.listCreated) || submitting || (copyFromPersonal && !sourceListId && !activePlan?.listCreated)"
              class="text-xs text-fg-onAccent font-medium px-4 py-2 rounded-ylf-sm bg-brand cursor-pointer transition hover:bg-brand-hover disabled:opacity-50"
            >
              {{ submitButtonLabel }}
            </button>
          </div>
        </form>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
