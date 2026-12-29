<script setup lang="ts">
import type { PreparedSmartAddImage } from './smart-add-image'
import {
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogOverlay,
  DialogPortal,
  DialogRoot,
  DialogTitle,
} from 'reka-ui'
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { getDeploymentId, getTodoConfig, OFFICIAL_DEPLOYMENT_ID } from '@/config/env'
import { sharedTokenManager, useAuth } from '@/features/auth'
import { useSharedListsStore } from '@/features/shared/store'
import { parseQuickAddTags } from '@/features/sync'
import { createTodoApiClient } from '@/features/sync/api-client'
import AccountUsageDialog from './AccountUsageDialog.vue'
import {
  encodePersonalTarget,
  encodeSharedTarget,
  formatPartialSaveError,
  normalizeCombinedTags,
  parseDirectDraftTitles,
  parseDraftTarget,
  suggestList,
  suggestTags,
} from './add-routing'
import {
  compressImageForSmartAdd,
  extractImageFileFromTransfer,
  resolveEffectiveImageLimit,
} from './smart-add-image'
import { useTodoStore } from './store'
import TaskStarButton from './TaskStarButton.vue'
import { useToast } from './use-toast'

interface Draft {
  uiId: string
  target: string
  inherited: string[]
  taskId: string
  mutationId: string
  title: string
  date: string
  time: string
  important: boolean
}

type DraftTargetStatus = 'valid' | 'missing_personal' | 'missing_shared' | 'membership_changed'

type MembershipCheckState = 'unknown' | 'checking' | 'member' | 'non_member' | 'unavailable'
interface CloudImageCapability {
  enabled: boolean
  maxImageBytes: number
}

const props = defineProps<{ seed?: string, preset?: string }>()
const emit = defineEmits<{ saved: [] }>()
const MAX_INPUT_LENGTH = 2000
const EXAMPLES = [
  '明早 9 点开会并标为重要，顺便买牛奶',
  '本周五前交月报，周六上午 10 点看牙医',
  '今晚 8 点跑步，给妈妈打个电话',
] as const

async function readJsonWithSignal(response: Response, signal: AbortSignal): Promise<Record<string, unknown>> {
  if (signal.aborted)
    throw new DOMException('Aborted', 'AbortError')
  return await new Promise<Record<string, unknown>>((resolve, reject) => {
    const onAbort = () => reject(new DOMException('Aborted', 'AbortError'))
    signal.addEventListener('abort', onAbort, { once: true })
    response.json()
      .then(
        data => resolve((data && typeof data === 'object'
          ? data
          : {}) as Record<string, unknown>),
        (err) => {
          if (signal.aborted) {
            reject(err instanceof Error
              ? err
              : new DOMException('Aborted', 'AbortError'))
          }
          else {
            resolve({})
          }
        },
      )
      .finally(() => signal.removeEventListener('abort', onAbort))
  })
}

const open = defineModel<boolean>('open', { required: true })
const store = useTodoStore()
const { showToast } = useToast()
const { uid, sessionId, isAuthenticated, startLogin, displayName } = useAuth()

const shared = useSharedListsStore()
const quickAddLists = computed(() => {
  const latest = new Map<string, number>()
  function record(id: string, createdAt: string | null) {
    const time = Date.parse(createdAt ?? '')
    if (Number.isFinite(time))
      latest.set(id, Math.max(latest.get(id) ?? -Infinity, time))
  }
  for (const list of store.lists)
    record(list.id, list.createdAt)
  for (const task of store.tasks) {
    if (task.value.listId)
      record(task.value.listId, task.createdAt)
  }
  return [...store.lists].sort((a, b) => (latest.get(b.id) ?? -Infinity) - (latest.get(a.id) ?? -Infinity))
})

function resolveSharedMembership(listId: string): string {
  const summary = shared.lists.find(l => l.id === listId)
  if (!summary)
    return ''
  const snapshot = shared.snapshotsByListId?.get(listId)
  if (snapshot && snapshot.list.membershipInstanceId !== summary.membershipInstanceId)
    return ''
  return summary.membershipInstanceId ?? ''
}

const origin = (() => {
  if (store.activeNav.type === 'shared') {
    const listId = store.activeNav.listId
    return encodeSharedTarget(listId, resolveSharedMembership(listId))
  }
  if (store.activeNav.type === 'list')
    return encodePersonalTarget(store.activeNav.listId)
  return ''
})()
const preset = store.activeNav.type === 'shared'
  ? shared.activeSharedListId === store.activeNav.listId
    ? props.preset ?? shared.selectedTag
    : null
  : props.preset ?? store.selectedTag
const text = ref(props.seed ?? '')
const totalSavedInSession = ref(0)

function route(title: string) {
  const target = origin || encodePersonalTarget(suggestList(title, store.lists))
  const parsedTarget = parseDraftTarget(target)
  const parsedTitle = parseQuickAddTags(title)
  const candidates = parsedTarget.kind === 'shared'
    ? [
        ...(shared.activeSharedListId === parsedTarget.listId
          ? (shared.currentGroupTags ?? [])
          : []),
        ...(shared.snapshotsByListId?.get(parsedTarget.listId)?.tasks ?? [])
          .flatMap(t => t.value?.tags ?? []),
      ]
    : store.tasks
        .filter(t => (t.value.listId ?? '') === (parsedTarget.kind === 'personal'
          ? parsedTarget.listId
          : ''))
        .flatMap(t => t.value.tags ?? [])
  return {
    uiId: crypto.randomUUID(),
    target,
    inherited: suggestTags(title, candidates, parsedTitle.tags, preset),
    taskId: crypto.randomUUID(),
    mutationId: crypto.randomUUID(),
  }
}

function getDraftTargetStatus(draft: Draft): DraftTargetStatus {
  const parsed = parseDraftTarget(draft.target)
  if (parsed.kind === 'inbox')
    return 'valid'
  if (parsed.kind === 'personal') {
    return store.lists.some(l => l.id === parsed.listId)
      ? 'valid'
      : 'missing_personal'
  }
  const currentMembership = resolveSharedMembership(parsed.listId)
  if (!currentMembership)
    return 'missing_shared'
  return currentMembership === parsed.membershipInstanceId
    ? 'valid'
    : 'membership_changed'
}

function getInvalidTargetLabel(draft: Draft): string {
  const status = getDraftTargetStatus(draft)
  const parsed = parseDraftTarget(draft.target)
  if (status === 'membership_changed' && parsed.kind === 'shared') {
    const title = shared.lists.find(l => l.id === parsed.listId)?.title ?? '共享清单'
    return `共享 · ${title}（成员已变更，请重选）`
  }
  if (status === 'missing_shared')
    return '共享清单不可用，请重选'
  return '清单不可用，请重选'
}

function markDraftContentEdited(draft: Draft) {
  draft.mutationId = crypto.randomUUID()
}

function handleDraftTargetChange(draft: Draft) {
  draft.inherited = []
  if (parseDraftTarget(draft.target).kind === 'shared')
    draft.time = ''
  draft.taskId = crypto.randomUUID()
  draft.mutationId = crypto.randomUUID()
}

const drafts = ref<Draft[]>([])
const draftsFromDirectAdd = ref(false)
const busy = ref(false)
const error = ref('')
const insufficient = ref(false)
const usageOpen = ref(false)
watch(error, (message) => {
  if (!message)
    insufficient.value = false
}, { flush: 'sync' })
const membershipState = ref<MembershipCheckState>('unknown')
const cloudImageCapability = ref<CloudImageCapability | null>(null)
const attachedImage = ref<PreparedSmartAddImage | null>(null)
const imageProcessing = ref(false)
const isDraggingOver = ref(false)
const textareaRef = shallowRef<HTMLTextAreaElement | null>(null)
const fileInputRef = shallowRef<HTMLInputElement | null>(null)

let sessionController = new AbortController()
let preflightEpoch = 0
let preflightPromise: Promise<MembershipCheckState> | null = null
let imageEpoch = 0

function getLocalTodayKey(): string {
  const now = new Date()
  return new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10)
}

function revokePreviewUrl(image: PreparedSmartAddImage | null) {
  if (image?.previewUrl.startsWith('blob:') && typeof URL.revokeObjectURL === 'function')
    URL.revokeObjectURL(image.previewUrl)
}

function clearImage() {
  imageEpoch += 1
  imageProcessing.value = false
  revokePreviewUrl(attachedImage.value)
  attachedImage.value = null
  if (fileInputRef.value)
    fileInputRef.value.value = ''
}

function formatBytesKb(bytes: number): string {
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}

const textLength = computed(() => text.value.length)
const trimmedText = computed(() => text.value.trim())
const cloudImageEnabled = computed(() =>
  membershipState.value === 'member' && cloudImageCapability.value?.enabled === true,
)
const hasImage = computed(() => attachedImage.value !== null)
const canRecognize = computed(() =>
  !busy.value
  && !imageProcessing.value
  && isAuthenticated.value
  && membershipState.value !== 'non_member'
  && textLength.value <= MAX_INPUT_LENGTH
  && (trimmedText.value.length > 0 || (hasImage.value && cloudImageEnabled.value)),
)
const canDirectAdd = computed(() =>
  !busy.value
  && !imageProcessing.value
  && isAuthenticated.value
  && !hasImage.value
  && textLength.value <= MAX_INPUT_LENGTH
  && trimmedText.value.length > 0,
)
const draftsInvalid = computed(() =>
  !drafts.value.length
  || drafts.value.some((d) => {
    const isShared = parseDraftTarget(d.target).kind === 'shared'
    return !d.title.trim() || d.title.trim().length > 200 || (!isShared && Boolean(d.time) && !d.date)
  }),
)

function resetDialogSession() {
  preflightEpoch += 1
  preflightPromise = null
  cloudImageCapability.value = null
  sessionController.abort()
  sessionController = new AbortController()
  clearImage()
}

onBeforeUnmount(() => {
  resetDialogSession()
})

watch([uid, sessionId], () => {
  resetDialogSession()
  drafts.value = []
  draftsFromDirectAdd.value = false
  totalSavedInSession.value = 0
  error.value = ''
  open.value = false
}, { flush: 'sync' })

async function runPreflight(options: { force?: boolean } = {}): Promise<MembershipCheckState> {
  if (!open.value || sessionController.signal.aborted || !isAuthenticated.value || !uid.value || !sessionId.value) {
    membershipState.value = 'unknown'
    cloudImageCapability.value = null
    return 'unknown'
  }
  if (!options.force && preflightPromise)
    return preflightPromise

  const epoch = ++preflightEpoch
  const expectedUid = uid.value
  const expectedSessionId = sessionId.value
  membershipState.value = 'checking'

  const task = (async (): Promise<MembershipCheckState> => {
    try {
      const { apiOrigin } = getTodoConfig()
      const client = createTodoApiClient({ apiOrigin, tokenManager: sharedTokenManager })
      const access = await client.getEntitlements({ refresh: true, expectedUid, expectedSessionId })
      if (epoch !== preflightEpoch || sessionController.signal.aborted || uid.value !== expectedUid || sessionId.value !== expectedSessionId)
        return 'unknown'

      let resolved: MembershipCheckState
      if (access.tier === 'member' && access.membershipActive) {
        resolved = 'member'
        cloudImageCapability.value = access.smartAddImage
          ? { enabled: access.smartAddImage.enabled === true, maxImageBytes: access.smartAddImage.maxImageBytes }
          : {
              enabled: false,
              maxImageBytes: resolveEffectiveImageLimit(),
            }
      }
      else if (access.membershipStatus === 'unavailable') {
        resolved = 'unavailable'
        cloudImageCapability.value = null
      }
      else {
        resolved = 'non_member'
        cloudImageCapability.value = null
      }

      if (cloudImageCapability.value?.enabled !== true && attachedImage.value)
        clearImage()

      membershipState.value = resolved
      return resolved
    }
    catch {
      if (epoch === preflightEpoch && !sessionController.signal.aborted) {
        membershipState.value = 'unavailable'
        cloudImageCapability.value = null
      }
      preflightPromise = null
      return 'unavailable'
    }
  })()

  preflightPromise = task
  return task
}

watch(
  [open, isAuthenticated, uid, sessionId],
  async ([isOpen, authed]) => {
    if (!isOpen) {
      preflightEpoch += 1
      preflightPromise = null
      cloudImageCapability.value = null
      draftsFromDirectAdd.value = false
      totalSavedInSession.value = 0
      sessionController.abort()
      sessionController = new AbortController()
      clearImage()
      return
    }
    error.value = ''
    if (authed) {
      void runPreflight({ force: true })
      await nextTick()
      if (!drafts.value.length && membershipState.value !== 'non_member')
        textareaRef.value?.focus()
    }
    else {
      membershipState.value = 'unknown'
      cloudImageCapability.value = null
      clearImage()
    }
  },
  { immediate: true },
)

async function handleSelectImage(file: File | Blob, filename?: string) {
  if (busy.value)
    return
  error.value = ''

  if (!isAuthenticated.value || !uid.value || !sessionId.value) {
    error.value = '请先登录会员账号'
    return
  }

  let currentMembership = membershipState.value
  if (currentMembership === 'unknown' || currentMembership === 'checking') {
    currentMembership = preflightPromise
      ? await preflightPromise
      : await runPreflight({ force: true })
  }

  if (currentMembership === 'non_member') {
    error.value = '智能添加仅对会员账号开放'
    return
  }
  if (currentMembership !== 'member' || cloudImageCapability.value?.enabled !== true) {
    error.value = '当前服务端暂未开启云端识图功能'
    return
  }

  const epoch = ++imageEpoch
  const expectedUid = uid.value
  const expectedSessionId = sessionId.value
  const maxBytes = resolveEffectiveImageLimit(cloudImageCapability.value?.maxImageBytes)
  imageProcessing.value = true

  try {
    const prepared = await compressImageForSmartAdd(file, {
      maxBytes,
      filename: filename || (file instanceof File
        ? file.name
        : 'clipboard.jpg'),
    })
    if (
      !open.value
      || sessionController.signal.aborted
      || epoch !== imageEpoch
      || uid.value !== expectedUid
      || sessionId.value !== expectedSessionId
    ) {
      revokePreviewUrl(prepared)
      return
    }
    revokePreviewUrl(attachedImage.value)
    attachedImage.value = prepared
  }
  catch (e) {
    if (epoch === imageEpoch && open.value) {
      error.value = e instanceof Error
        ? e.message
        : '图片处理失败，请更换图片重试'
    }
  }
  finally {
    if (epoch === imageEpoch)
      imageProcessing.value = false
  }
}

function handleFileInputChange(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0] ?? null
  input.value = ''
  if (file)
    void handleSelectImage(file, file.name)
}

function handlePaste(event: ClipboardEvent) {
  const file = extractImageFileFromTransfer(event.clipboardData?.items ?? null, event.clipboardData?.files ?? null)
  if (!file)
    return
  event.preventDefault()
  void handleSelectImage(file, file.name || 'clipboard-image')
}

function handleDrop(event: DragEvent) {
  isDraggingOver.value = false
  const file = extractImageFileFromTransfer(event.dataTransfer?.items ?? null, event.dataTransfer?.files ?? null)
  if (!file)
    return
  void handleSelectImage(file, file.name || 'dropped-image')
}

function applyExample(sample: string) {
  text.value = sample
  error.value = ''
  void nextTick(() => textareaRef.value?.focus())
}

function addBlankDraft() {
  if (drafts.value.length >= 20)
    return
  drafts.value.push({
    ...route(''),
    title: '',
    date: '',
    time: '',
    important: false,
  })
}

function handleDraftDateChange(draft: Draft) {
  if (!draft.date)
    draft.time = ''
  markDraftContentEdited(draft)
}

function handleDraftTimeChange(draft: Draft) {
  if (draft.time && !draft.date)
    draft.date = getLocalTodayKey()
  markDraftContentEdited(draft)
}

function clearDraftDate(draft: Draft) {
  draft.date = ''
  draft.time = ''
  markDraftContentEdited(draft)
}

function createDirectDrafts() {
  if (!canDirectAdd.value)
    return
  error.value = ''
  insufficient.value = false
  const parsed = parseDirectDraftTitles(text.value)
  if (!parsed.ok) {
    error.value = parsed.message
    return
  }
  totalSavedInSession.value = 0
  draftsFromDirectAdd.value = true
  drafts.value = parsed.titles.map(title => ({
    ...route(title),
    title,
    date: '',
    time: '',
    important: false,
  }))
}

async function submit() {
  if (busy.value || imageProcessing.value)
    return

  error.value = ''
  const expectedUid = uid.value
  const expectedSessionId = sessionId.value
  const activeSessionSignal = sessionController.signal
  const imageSnapshot = attachedImage.value?.dataUrl ?? null
  const textSnapshot = trimmedText.value
  const rawLengthSnapshot = textLength.value

  function checkSession() {
    if (
      !open.value
      || activeSessionSignal.aborted
      || !isAuthenticated.value
      || uid.value !== expectedUid
      || sessionId.value !== expectedSessionId
      || store.activeUid !== expectedUid
    ) {
      throw new Error('请确认已登录正确账号并完成同步')
    }
  }

  busy.value = true
  try {
    if (!expectedUid || !expectedSessionId)
      throw new Error('请先登录会员账号')
    checkSession()

    if (!drafts.value.length) {
      totalSavedInSession.value = 0
      if (membershipState.value === 'non_member')
        throw new Error('智能添加仅限会员使用')

      let currentMembership: MembershipCheckState = membershipState.value
      if (currentMembership !== 'member') {
        currentMembership = preflightPromise
          ? await preflightPromise
          : await runPreflight({ force: true })
      }
      checkSession()

      if (currentMembership === 'unavailable')
        throw new Error('暂时无法验证会员身份，请稍后重试')
      if (currentMembership !== 'member')
        throw new Error('智能添加仅限会员使用')

      if (imageSnapshot !== null && cloudImageCapability.value?.enabled !== true)
        throw new Error('当前服务端暂未开启云端识图功能')

      if (rawLengthSnapshot > MAX_INPUT_LENGTH)
        throw new Error(`补充说明长度不能超过 ${MAX_INPUT_LENGTH} 个字符`)
      if (imageSnapshot === null && !textSnapshot)
        throw new Error(`请输入 1 到 ${MAX_INPUT_LENGTH} 个字符`)

      const token = await sharedTokenManager.getAccessToken({ expectedUid, expectedSessionId })
      checkSession()

      const requestController = new AbortController()
      let timedOut = false
      const onSessionAbort = () => requestController.abort()
      activeSessionSignal.addEventListener('abort', onSessionAbort, { once: true })
      const timer = globalThis.setTimeout(
        () => {
          timedOut = true
          requestController.abort()
        },
        imageSnapshot !== null
          ? 65_000
          : 45_000,
      )

      const { apiOrigin } = getTodoConfig()
      const requestBody: Record<string, string> = {
        today: getLocalTodayKey(),
        requestId: crypto.randomUUID(),
      }
      if (textSnapshot)
        requestBody.text = textSnapshot
      if (imageSnapshot !== null)
        requestBody.image = imageSnapshot

      let response: Response
      let result: Record<string, unknown>
      try {
        response = await fetch(`${apiOrigin}/v1/todos/smart-add`, {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(requestBody),
          signal: requestController.signal,
          redirect: 'error',
        })
        result = await readJsonWithSignal(response, requestController.signal)
      }
      catch (err) {
        if (timedOut)
          throw new Error('识别超时，请稍后重试')
        if (activeSessionSignal.aborted)
          throw new Error('登录状态已变化，请重新尝试')
        throw err
      }
      finally {
        globalThis.clearTimeout(timer)
        activeSessionSignal.removeEventListener('abort', onSessionAbort)
      }
      checkSession()

      if (!response.ok) {
        insufficient.value = response.status === 402 && result.error === 'ai_points_insufficient' && getDeploymentId(getTodoConfig()) === OFFICIAL_DEPLOYMENT_ID
        throw new Error(typeof result.message === 'string' && result.message
          ? result.message
          : '识别失败，请稍后重试')
      }

      if (
        response.headers.get('Yunle-Todo-Subject') !== expectedUid
        || !Array.isArray(result.tasks)
        || !result.tasks.length
        || result.tasks.length > 20
      ) {
        throw new Error('未能识别有效待办，请调整内容后重试')
      }

      draftsFromDirectAdd.value = false
      drafts.value = result.tasks.map((task: Draft) => {
        const title = String(task.title ?? '')
        const routed = route(title)
        const isShared = parseDraftTarget(routed.target).kind === 'shared'
        return {
          ...routed,
          title,
          date: typeof task.date === 'string'
            ? task.date
            : '',
          time: !isShared && typeof task.time === 'string'
            ? task.time
            : '',
          important: task.important === true,
        }
      })
      return
    }

    if (draftsInvalid.value)
      throw new Error('请检查待办标题和日期设置')

    let attemptSaved = 0
    try {
      while (drafts.value.length) {
        checkSession()
        const draft = drafts.value[0]!
        const target = parseDraftTarget(draft.target)
        const parsed = parseQuickAddTags(draft.title)
        const tags = normalizeCombinedTags(parsed.tags, draft.inherited)
        if (!parsed.title)
          throw new Error('请输入待办标题')

        if (target.kind === 'shared') {
          const targetStatus = getDraftTargetStatus(draft)
          const sessionScope = shared.currentSessionScope()
          if (
            targetStatus !== 'valid'
            || !target.membershipInstanceId
            || !sessionScope
            || sessionScope.uid !== expectedUid
            || sessionScope.sessionId !== expectedSessionId
          ) {
            throw new Error('共享清单成员状态已改变，请重新选择清单')
          }
          const created = await shared.mutateTask(target.listId, {
            taskId: draft.taskId,
            mutationId: draft.mutationId,
            membershipInstanceId: target.membershipInstanceId,
            sessionScope,
            expectedVersion: 0,
            value: {
              title: parsed.title,
              tags,
              status: 'notStarted',
              importance: draft.important
                ? 'high'
                : 'normal',
              dueDateTime: draft.date
                ? { dateTime: `${draft.date}T00:00:00.0000000`, timeZone: 'UTC' }
                : undefined,
            },
          })
          checkSession()
          if (!created)
            throw new Error('共享待办保存失败，请检查网络和权限后重试')
          drafts.value.shift()
          attemptSaved += 1
          totalSavedInSession.value += 1
          continue
        }

        const listId = target.kind === 'personal'
          ? target.listId
          : ''
        if (listId && !store.lists.some(l => l.id === listId))
          throw new Error('清单已移除，请重新选择')
        const reminder = draft.date && draft.time
          ? { dateTime: `${draft.date}T${draft.time}:00`, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }
          : null
        const saved = await store.createTask({
          title: parsed.title,
          tags,
          listId,
          important: draft.important,
          myDayDate: null,
          dueDate: draft.date || undefined,
          reminderDateTime: reminder,
          isReminderOn: Boolean(reminder),
        })
        checkSession()
        if (!saved)
          throw new Error('保存失败，请检查剩余待办后重试')
        drafts.value.shift()
        attemptSaved += 1
        totalSavedInSession.value += 1
      }
      const savedTotal = totalSavedInSession.value
      totalSavedInSession.value = 0
      emit('saved')
      showToast({ message: `已添加 ${savedTotal} 条待办`, tone: 'success' })
      open.value = false
    }
    catch (saveErr) {
      if (activeSessionSignal.aborted)
        return
      const detail = saveErr instanceof Error
        ? saveErr.message
        : '操作失败，请重试'
      throw new Error(formatPartialSaveError(attemptSaved, drafts.value.length, detail))
    }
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
      <DialogContent
        class="text-fg p-5 border border-border rounded-ylf-lg bg-surface max-h-[88dvh] max-w-540px w-[calc(100vw-2rem)] shadow-panel left-1/2 top-1/2 fixed overflow-y-auto z-ylf-modal sm:p-6 focus:outline-none -translate-x-1/2 -translate-y-1/2"
        @interact-outside="e => { if (busy) e.preventDefault() }"
        @escape-key-down="e => { if (busy) e.preventDefault() }"
      >
        <div class="flex gap-3 items-start justify-between">
          <div class="flex gap-2.5 items-center">
            <span class="text-brand rounded-ylf-sm bg-brand-soft shrink-0 grid size-9 place-items-center">
              <span class="i-lucide-sparkles size-4.5" />
            </span>
            <div>
              <div class="flex gap-2 items-center">
                <DialogTitle class="text-base font-semibold">
                  智能添加
                </DialogTitle>
                <span class="text-[11px] text-brand font-medium px-2 py-0.5 rounded-full bg-brand-soft">
                  会员
                </span>
              </div>
              <DialogDescription class="text-xs text-fg-muted mt-0.5">
                {{ drafts.length ? '核对清单和标签后添加' : '输入文字、语音听写或粘贴 / 拖拽图片，自动拆分为待办' }}
              </DialogDescription>
            </div>
          </div>

          <DialogClose
            :disabled="busy"
            aria-label="关闭"
            class="text-fg-muted rounded-ylf-sm shrink-0 grid size-8 cursor-pointer transition place-items-center hover:text-fg hover:bg-fg/6 disabled:opacity-40"
          >
            <span class="i-lucide-x size-4.5" />
          </DialogClose>
        </div>

        <div v-if="!isAuthenticated" class="mt-5 p-5 text-center border border-border/80 rounded-ylf-sm bg-bg-soft/60 space-y-3">
          <p class="text-sm text-fg-muted">
            智能添加仅限云乐坊会员使用，请先登录后继续。
          </p>
          <button
            type="button"
            class="text-sm text-fg-onAccent font-medium px-4 py-2 rounded-ylf-sm bg-brand cursor-pointer transition hover:bg-brand-hover"
            @click="startLogin()"
          >
            登录云乐坊账号
          </button>
        </div>

        <form v-else class="mt-4" @submit.prevent="submit">
          <fieldset :disabled="busy" class="flex flex-col gap-3.5 min-w-0">
            <div
              v-if="membershipState === 'non_member' && !drafts.length"
              class="p-3.5 border border-warning/30 rounded-ylf-sm bg-warning-soft/50 flex flex-wrap gap-3 items-center justify-between"
            >
              <div class="space-y-0.5">
                <p class="text-sm text-fg font-medium">
                  智能添加仅对会员账号开放
                </p>
                <p class="text-xs text-fg-muted">
                  当前账号：{{ displayName || uid }}。开通或续费会员后可点击重新检查。
                </p>
              </div>
              <button
                type="button"
                class="text-xs text-fg font-medium px-3 py-1.5 border border-border rounded-ylf-sm bg-surface cursor-pointer transition hover:bg-bg-soft"
                @click="runPreflight({ force: true })"
              >
                重新检查
              </button>
            </div>

            <template v-if="!drafts.length">
              <div
                class="border border-border rounded-ylf-sm bg-[var(--todo-well-bg)] transition focus-within:border-brand focus-within:bg-surface"
                :class="isDraggingOver ? 'ring-2 ring-brand/45 bg-brand-soft/15' : ''"
                @dragover.prevent="isDraggingOver = true"
                @dragleave.self="isDraggingOver = false"
                @drop.prevent="handleDrop"
              >
                <input
                  ref="fileInputRef"
                  type="file"
                  accept="image/jpeg,image/png,image/webp,image/*"
                  class="hidden"
                  @change="handleFileInputChange"
                >

                <textarea
                  ref="textareaRef"
                  v-model="text"
                  maxlength="2000"
                  :required="!attachedImage"
                  rows="4"
                  aria-label="待办内容"
                  :placeholder="attachedImage ? '补充说明（可选），如「只保留本周」…' : '输入待办，或粘贴 / 拖拽图片…'"
                  class="text-sm text-fg leading-relaxed px-3.5 pb-2 pt-3 outline-none bg-transparent w-full resize-y"
                  @paste="handlePaste"
                  @keydown.meta.enter.prevent="canRecognize && submit()"
                  @keydown.ctrl.enter.prevent="canRecognize && submit()"
                />

                <div
                  v-if="attachedImage"
                  class="px-3 pb-2.5 flex gap-2.5 items-center justify-between"
                >
                  <div class="p-1.5 rounded-ylf-xs bg-bg-soft/80 flex flex-1 gap-2.5 min-w-0 items-center">
                    <img
                      :src="attachedImage.previewUrl || attachedImage.dataUrl"
                      :alt="attachedImage.name"
                      class="rounded-ylf-2xs bg-surface shrink-0 size-10 object-cover"
                    >
                    <div class="min-w-0 space-y-0.5">
                      <p class="text-xs text-fg font-medium truncate">
                        {{ attachedImage.name }}
                      </p>
                      <p class="text-[11px] text-fg-muted tabular-nums">
                        {{ attachedImage.width }} × {{ attachedImage.height }} · {{ formatBytesKb(attachedImage.sizeBytes) }}
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    aria-label="移除图片"
                    class="text-xs text-fg-muted rounded-ylf-xs shrink-0 grid size-7 cursor-pointer transition place-items-center hover:text-danger-text hover:bg-danger-soft/60"
                    @click="clearImage()"
                  >
                    <span class="i-lucide-x size-3.5" />
                  </button>
                </div>

                <div class="text-xs text-fg-muted px-3 py-2 border-t border-border/50 flex flex-wrap gap-2 items-center justify-between">
                  <div class="flex flex-wrap gap-2 items-center">
                    <button
                      type="button"
                      :disabled="!cloudImageEnabled || imageProcessing"
                      :title="cloudImageEnabled ? '上传截图或日程表（也支持 Ctrl/⌘+V 粘贴或拖拽）' : '暂未开启识图'"
                      class="text-xs text-fg px-2.5 py-1 rounded-ylf-xs bg-fg/5 inline-flex gap-1.5 cursor-pointer transition items-center hover:bg-fg/10 disabled:opacity-45 disabled:cursor-not-allowed"
                      @click="fileInputRef?.click()"
                    >
                      <span v-if="imageProcessing" class="i-lucide-loader-2 size-3.5 motion-safe:animate-spin" />
                      <span v-else class="i-lucide-image-plus text-brand size-3.5" />
                      <span>{{ imageProcessing ? '压缩中…' : attachedImage ? '更换图片' : '识图添加' }}</span>
                    </button>
                    <span v-if="cloudImageCapability && !cloudImageCapability.enabled" class="text-[11px] text-fg-muted">
                      暂未开启识图
                    </span>
                  </div>
                  <div class="flex gap-2.5 items-center">
                    <span v-if="textLength > 0" :class="textLength > MAX_INPUT_LENGTH ? 'text-danger-text font-medium tabular-nums' : 'tabular-nums'">
                      {{ textLength }} / {{ MAX_INPUT_LENGTH }}
                    </span>
                    <span class="text-[11px] text-fg-muted/80">
                      ⌘/Ctrl ↵
                    </span>
                  </div>
                </div>
              </div>

              <div v-if="!trimmedText && !attachedImage" class="space-y-1.5">
                <p class="text-[11px] text-fg-muted">
                  示例
                </p>
                <div class="flex flex-wrap gap-1.5">
                  <button
                    v-for="sample in EXAMPLES"
                    :key="sample"
                    type="button"
                    class="text-xs text-fg-muted px-2.5 py-1 text-left border border-transparent rounded-full bg-bg-soft/65 cursor-pointer transition hover:text-fg hover:border-border/80 hover:bg-brand-soft/35"
                    @click="applyExample(sample)"
                  >
                    {{ sample }}
                  </button>
                </div>
              </div>
            </template>

            <template v-else>
              <div class="flex gap-2 items-center justify-between">
                <div class="flex gap-2 items-center">
                  <span class="text-sm font-medium">
                    {{ draftsFromDirectAdd ? `待添加 ${drafts.length} 条待办` : `已识别 ${drafts.length} 条待办` }}
                  </span>
                  <span class="text-xs text-fg-muted px-2 py-0.5 rounded-full bg-bg-soft">
                    可逐条调整清单
                  </span>
                </div>
                <button
                  v-if="drafts.length < 20"
                  :disabled="busy"
                  type="button"
                  class="text-xs text-brand font-medium px-2.5 py-1 rounded-ylf-xs cursor-pointer transition hover:bg-brand-soft/60"
                  @click="addBlankDraft()"
                >
                  + 加一条
                </button>
              </div>

              <div class="space-y-2.5">
                <div
                  v-for="(draft, i) in drafts"
                  :key="draft.uiId"
                  :inert="busy"
                  class="p-3 border border-border/80 rounded-ylf-sm bg-bg-soft/45 space-y-2.5"
                >
                  <div class="flex gap-1.5 items-center">
                    <input
                      v-model="draft.title"
                      aria-label="待办标题"
                      placeholder="输入待办标题…"
                      required
                      maxlength="200"
                      class="text-sm text-fg px-2.5 py-1.5 outline-none border border-border/75 rounded-ylf-xs bg-surface flex-1 min-w-0 focus:border-brand"
                      @input="markDraftContentEdited(draft)"
                    >
                    <TaskStarButton
                      class="opacity-100!"
                      :important="draft.important"
                      @toggle="draft.important = !draft.important; markDraftContentEdited(draft)"
                    />
                    <button
                      type="button"
                      aria-label="移除"
                      class="text-fg-muted rounded-ylf-xs shrink-0 grid size-8 cursor-pointer transition place-items-center hover:text-danger-text hover:bg-danger-soft/60"
                      @click="drafts.splice(i, 1)"
                    >
                      <span class="i-lucide-trash-2 size-4" />
                    </button>
                  </div>

                  <div class="flex flex-wrap gap-2 items-center">
                    <select
                      v-model="draft.target"
                      aria-label="所属清单"
                      data-testid="smart_add.draft_target"
                      class="text-xs px-2.5 py-1.5 outline-none border rounded-ylf-xs bg-surface max-w-52 cursor-pointer transition focus:border-brand"
                      :class="getDraftTargetStatus(draft) === 'valid' ? 'border-border/75 text-fg' : 'border-danger/60 text-danger-text'"
                      :disabled="busy"
                      @change="handleDraftTargetChange(draft)"
                    >
                      <option v-if="getDraftTargetStatus(draft) !== 'valid'" :value="draft.target" disabled>
                        {{ getInvalidTargetLabel(draft) }}
                      </option>
                      <option :value="encodePersonalTarget()">
                        收集箱
                      </option>
                      <option v-for="l in quickAddLists" :key="l.id" :value="encodePersonalTarget(l.id)">
                        {{ l.title }}
                      </option>
                      <option v-for="l in shared.lists" :key="`s:${l.id}`" :value="encodeSharedTarget(l.id, resolveSharedMembership(l.id))">
                        共享 · {{ l.title }}
                      </option>
                    </select>
                    <button
                      v-for="tag in draft.inherited"
                      :key="tag"
                      type="button"
                      :aria-label="`移除标签 ${tag}`"
                      class="text-xs text-brand px-2 py-0.5 rounded-full bg-brand-soft/60 inline-flex gap-1 cursor-pointer transition items-center hover:bg-brand-soft"
                      @click="draft.inherited = draft.inherited.filter(t => t !== tag); markDraftContentEdited(draft)"
                    >
                      <span>#{{ tag }}</span>
                      <span aria-hidden="true">×</span>
                    </button>
                    <div class="flex gap-1 items-center">
                      <input
                        v-model="draft.date"
                        type="date"
                        aria-label="日期"
                        :required="parseDraftTarget(draft.target).kind !== 'shared' && Boolean(draft.time)"
                        class="text-xs text-fg px-2.5 py-1.5 outline-none border border-border/75 rounded-ylf-xs bg-surface focus:border-brand"
                        @change="handleDraftDateChange(draft)"
                      >
                      <button
                        v-if="draft.date"
                        type="button"
                        aria-label="清除日期"
                        class="text-fg-muted rounded-ylf-xs grid size-7 cursor-pointer transition place-items-center hover:text-fg hover:bg-fg/6"
                        @click="clearDraftDate(draft)"
                      >
                        <span class="i-lucide-x size-3.5" />
                      </button>
                    </div>
                    <input
                      v-if="parseDraftTarget(draft.target).kind !== 'shared'"
                      v-model="draft.time"
                      type="time"
                      aria-label="提醒时间"
                      class="text-xs text-fg px-2.5 py-1.5 outline-none border border-border/75 rounded-ylf-xs bg-surface focus:border-brand"
                      @change="handleDraftTimeChange(draft)"
                    >
                    <span
                      v-else
                      class="text-[11px] text-fg-muted inline-flex gap-1 items-center"
                    >
                      <span class="i-lucide-users size-3" aria-hidden="true" />
                      <span>成员可见 · 仅保存日期，不设提醒</span>
                    </span>
                  </div>
                </div>
              </div>
            </template>

            <p v-if="error" role="alert" class="text-xs text-danger-text px-3 py-2 border border-danger/25 rounded-ylf-xs bg-danger-soft">
              {{ error }}
              <button v-if="insufficient" type="button" class="text-brand ml-2 cursor-pointer" @click="usageOpen = true">
                查看账户余额
              </button>
            </p>

            <div class="pt-1 flex flex-wrap gap-2 items-center justify-between">
              <p class="text-[11px] text-fg-muted">
                <template v-if="!drafts.length && attachedImage">
                  图片已去除元数据，仅用于云端识别，不保存原图
                </template>
                <template v-else-if="!drafts.length">
                  云端拆解，保存前可逐项核对
                </template>
                <template v-else>
                  个人待办填写时间后将开启提醒
                </template>
              </p>

              <div class="ml-auto flex gap-2 items-center">
                <button
                  v-if="drafts.length"
                  :disabled="busy"
                  type="button"
                  class="text-xs text-fg-muted px-3.5 py-2 border border-border rounded-ylf-sm bg-surface cursor-pointer transition hover:bg-bg-soft"
                  @click="drafts = []; draftsFromDirectAdd = false; error = ''; totalSavedInSession = 0"
                >
                  返回修改
                </button>
                <template v-else>
                  <DialogClose as-child>
                    <button
                      type="button"
                      class="text-xs text-fg-muted px-3.5 py-2 border border-border rounded-ylf-sm bg-surface cursor-pointer transition hover:bg-bg-soft"
                    >
                      取消
                    </button>
                  </DialogClose>
                  <button
                    type="button"
                    data-testid="smart_add.direct_add_button"
                    :disabled="!canDirectAdd"
                    :title="attachedImage ? '附带图片时请使用智能识别' : '不经过 AI，按行直接进入核对待办'"
                    class="text-xs text-fg font-medium px-3.5 py-2 border border-border rounded-ylf-sm bg-surface cursor-pointer transition hover:bg-bg-soft disabled:opacity-50 disabled:cursor-not-allowed"
                    @click="createDirectDrafts"
                  >
                    直接添加
                  </button>
                </template>

                <button
                  type="submit"
                  :disabled="busy || imageProcessing || (!drafts.length ? !canRecognize : draftsInvalid)"
                  class="text-xs text-fg-onAccent font-medium px-4 py-2 rounded-ylf-sm bg-brand inline-flex gap-1.5 cursor-pointer transition items-center hover:bg-brand-hover disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <span v-if="busy" class="i-lucide-loader-2 size-3.5 motion-safe:animate-spin" />
                  <span v-else-if="!drafts.length" class="i-lucide-sparkles size-3.5" />
                  <span>
                    {{ busy ? (drafts.length ? '正在添加…' : '正在拆解…') : drafts.length ? `添加 ${drafts.length} 条待办` : '开始识别' }}
                  </span>
                </button>
              </div>
            </div>
          </fieldset>
        </form>
        <AccountUsageDialog v-if="usageOpen" @close="usageOpen = false" />
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
