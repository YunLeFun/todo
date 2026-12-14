<script setup lang="ts">
import type { SharedTaskValue } from './types'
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
import { MAX_SHARED_COPY_TASKS, projectPersonalTasksForSharedCopy } from './copy-projection'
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
  listId: string
  title: string
  displayName?: string
  listCreated: boolean
  membershipInstanceId: string | null
  items: FrozenCopyTaskItem[]
}

const emit = defineEmits<{
  created: [listId: string]
}>()

const open = defineModel<boolean>('open', { required: true })

const todoStore = useTodoStore()
const sharedStore = useSharedListsStore()
const { displayName } = useAuth()
const { showToast } = useToast()

const title = shallowRef('')
const copyFromPersonal = shallowRef(false)
const sourceListId = shallowRef('')
const includeCompleted = shallowRef(false)
const submitting = shallowRef(false)
const errorMessage = shallowRef<string | null>(null)
const pendingCreateId = shallowRef<string | null>(null)
const activePlan = ref<CopySubmissionPlan | null>(null)
const inputRef = shallowRef<HTMLInputElement | null>(null)

const personalLists = computed(() => todoStore.lists)
const inputsLocked = computed(() => submitting.value || Boolean(activePlan.value?.listCreated))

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

watch(
  open,
  async (isOpen) => {
    if (isOpen) {
      title.value = ''
      copyFromPersonal.value = false
      sourceListId.value = personalLists.value[0]?.id ?? ''
      includeCompleted.value = false
      errorMessage.value = null
      pendingCreateId.value = crypto.randomUUID()
      activePlan.value = null
      await nextTick()
      inputRef.value?.focus()
    }
  },
  { immediate: true },
)

watch(sourceListId, (nextId) => {
  if (!copyFromPersonal.value || title.value.trim())
    return
  const found = personalLists.value.find(l => l.id === nextId)
  if (found)
    title.value = `${found.title}（共享）`
})

function resetUncommittedPlanIfNeeded() {
  if (activePlan.value && !activePlan.value.listCreated)
    activePlan.value = null
}

watch([
  title,
  copyFromPersonal,
  sourceListId,
  includeCompleted,
], () => {
  resetUncommittedPlanIfNeeded()
})

async function handleOpenPartiallyCreated() {
  const plan = activePlan.value
  if (!plan?.listCreated)
    return
  await sharedStore.selectSharedList(plan.listId)
  emit('created', plan.listId)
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
    if (currentScope.uid !== plan.uid || currentScope.sessionId !== plan.sessionId) {
      errorMessage.value = '当前登录账号已变更，已中止操作以避免跨账号写入原待办'
      return
    }
  }
  else {
    const cleanTitle = title.value.trim()
    if (!cleanTitle)
      return
    const listId = pendingCreateId.value ?? crypto.randomUUID()
    pendingCreateId.value = listId
    const projected = copyPreview.value?.projectedTasks ?? []
    plan = {
      uid: currentScope.uid,
      sessionId: currentScope.sessionId,
      listId,
      title: cleanTitle,
      displayName: displayName.value || undefined,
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
      errorMessage.value = `共享清单已创建，但有 ${failedCount} 条待办未能复制成功。请检查网络后点击“重试未完成复制”，或先打开清单。`
      return
    }

    await sharedStore.selectSharedList(plan.listId)
    emit('created', plan.listId)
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
  <DialogRoot v-model:open="open">
    <DialogPortal>
      <DialogOverlay class="bg-black/35 inset-0 fixed backdrop-blur-xs z-ylf-overlay" />
      <DialogContent
        class="p-6 border border-border rounded-ylf-lg bg-surface max-w-460px w-[calc(100vw-2rem)] shadow-panel left-1/2 top-1/2 fixed z-ylf-modal focus:outline-none -translate-x-1/2 -translate-y-1/2"
      >
        <DialogTitle class="text-base text-fg font-semibold">
          新建共享项目清单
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
              maxlength="200"
              :disabled="inputsLocked"
              placeholder="例如：官网改版上线、装修验收清单"
              class="text-sm text-fg px-3.5 py-2.5 outline-none border border-border rounded-ylf-sm bg-[var(--todo-well-bg)] w-full transition focus:border-brand focus:bg-surface disabled:opacity-60"
            >
          </label>

          <div v-if="personalLists.length > 0" class="p-3 border border-border/75 rounded-ylf-sm bg-bg-soft/60 space-y-2.5">
            <label class="text-xs text-fg flex gap-2 cursor-pointer select-none items-center">
              <input v-model="copyFromPersonal" type="checkbox" :disabled="inputsLocked" class="accent-brand">
              <span>从现有个人清单复制待办到新共享清单（原个人清单保持不变）</span>
            </label>

            <div v-if="copyFromPersonal" class="pl-5 space-y-2.5">
              <select
                v-model="sourceListId"
                :disabled="inputsLocked"
                class="text-xs text-fg px-2.5 py-2 outline-none border border-border rounded-ylf-xs bg-surface w-full focus:border-brand disabled:opacity-60"
              >
                <option v-for="list in personalLists" :key="list.id" :value="list.id">
                  {{ list.title }}
                </option>
              </select>

              <label class="text-xs text-fg-muted flex gap-2 cursor-pointer select-none items-center">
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
              直接打开清单
            </button>
            <DialogClose as-child>
              <button
                type="button"
                class="text-xs text-fg-muted px-3.5 py-2 border border-border rounded-ylf-sm bg-surface cursor-pointer hover:bg-bg-soft"
              >
                取消
              </button>
            </DialogClose>
            <button
              type="submit"
              :disabled="(!title.trim() && !activePlan) || submitting"
              class="text-xs text-fg-onAccent font-medium px-4 py-2 rounded-ylf-sm bg-brand cursor-pointer transition hover:bg-brand-hover disabled:opacity-50"
            >
              {{ submitting ? '正在创建…' : (activePlan?.listCreated ? '重试未完成复制' : '创建共享清单') }}
            </button>
          </div>
        </form>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
