<script setup lang="ts">
import type { TodoTaskItem } from './store'
import type { TodoCloudAttachmentMeta } from '@/features/sync'
import { useEventListener, useOnline } from '@vueuse/core'
import { computed, onMounted, ref, watch } from 'vue'
import { getTodoClientDownloadsConfig, getTodoConfig } from '@/config/env'
import { formatStorageBytes, sharedTokenManager, useAuth, useEntitlements } from '@/features/auth'
import { createTodoApiClient, TodoApiError } from '@/features/sync'
import { useTodoStore } from './store'
import { useToast } from './use-toast'

const props = defineProps<{
  task: TodoTaskItem
}>()

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024
const MAX_PER_TASK = 20

const EXTENSION_MIME_MAP: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  heic: 'image/heic',
  gif: 'image/gif',
}

const SUPPORTED_MIME_SET = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/heic',
  'image/gif',
])

const store = useTodoStore()
const { isAuthenticated, needsReauth, uid, sessionId, startLogin } = useAuth()
const { entitlements, refreshEntitlements } = useEntitlements()
const { showToast } = useToast()
const isOnline = useOnline()

const fileInputRef = ref<HTMLInputElement | null>(null)
const uploading = ref(false)
const deletingId = ref<string | null>(null)
const confirmDeleteId = ref<string | null>(null)
const errorMessage = ref<string | null>(null)
const isQuotaError = ref(false)
const previewUrls = ref<Record<string, string>>({})
const loadingUrlIds = ref<Set<string>>(new Set())
const failedUrlIds = ref<Set<string>>(new Set())
const lightboxAttachment = ref<TodoCloudAttachmentMeta | null>(null)

const downloadsConfig = computed(() => getTodoClientDownloadsConfig())
const attachments = computed<TodoCloudAttachmentMeta[]>(() => {
  const list = props.task.value.attachments
  return Array.isArray(list)
    ? list
    : []
})

const maxUploadBytes = computed(() => entitlements.value?.attachments.maxUploadBytes ?? MAX_UPLOAD_BYTES)
const maxPerTask = computed(() => entitlements.value?.attachments.maxPerTask ?? MAX_PER_TASK)
const attachmentsEnabled = computed(() => entitlements.value?.attachments.enabled !== false)
const isTaskSyncedToServer = computed(() => props.task.version > 0)

const quotaSummaryText = computed(() => {
  const quota = entitlements.value?.attachments.quota
  if (!quota)
    return null
  return `${formatStorageBytes(quota.usedBytes + quota.reservedBytes)} / ${formatStorageBytes(quota.quotaBytes)}`
})

const canUpload = computed(() => {
  return (
    isAuthenticated.value
    && !needsReauth.value
    && isOnline.value
    && attachmentsEnabled.value
    && isTaskSyncedToServer.value
    && attachments.value.length < maxPerTask.value
    && !uploading.value
  )
})

const uploadDisabledReason = computed(() => {
  if (!isAuthenticated.value)
    return needsReauth.value ? '请先重新授权云乐坊账号后再管理云端图片附件' : '登录后可使用共享云盘图片附件'
  if (!isOnline.value)
    return '当前处于离线状态，恢复网络后可上传或查看云端图片'
  if (entitlements.value && !attachmentsEnabled.value)
    return '当前服务端未启用对象存储图片附件功能'
  if (!isTaskSyncedToServer.value)
    return '当前待办尚未同步到云端（可能是离线新建或超出普通用户 1000 条限额），同步后即可上传图片'
  if (attachments.value.length >= maxPerTask.value)
    return `每条待办最多支持 ${maxPerTask.value} 张图片附件`
  return null
})

function createApiClient() {
  return createTodoApiClient({
    apiOrigin: getTodoConfig().apiOrigin,
    tokenManager: sharedTokenManager,
  })
}

function resolveAttachmentMime(file: File): string | null {
  const rawType = file.type.trim().toLowerCase()
  const normalizedType = rawType === 'image/jpg'
    ? 'image/jpeg'
    : rawType
  if (SUPPORTED_MIME_SET.has(normalizedType))
    return normalizedType
  const ext = file.name.split('.').pop()?.toLowerCase() ?? ''
  return EXTENSION_MIME_MAP[ext] ?? null
}

async function computeSha256Hex(buffer: ArrayBuffer): Promise<string> {
  if (!globalThis.crypto?.subtle)
    throw new Error('当前浏览器环境不支持 SHA-256 校验，请升级浏览器或在 HTTPS 下使用')
  const digest = await globalThis.crypto.subtle.digest('SHA-256', buffer)
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
}

async function detectImageDimensions(file: File): Promise<{ width?: number, height?: number }> {
  if (typeof globalThis.createImageBitmap === 'function') {
    try {
      const bitmap = await globalThis.createImageBitmap(file)
      const width = bitmap.width
      const height = bitmap.height
      bitmap.close()
      if (width > 0 && height > 0)
        return { width, height }
    }
    catch {
      // Fallback or allow server-side dimension probing (e.g. HEIC)
    }
  }
  if (typeof Image !== 'undefined' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
    const objectUrl = URL.createObjectURL(file)
    try {
      const dims = await new Promise<{ width: number, height: number }>((resolve, reject) => {
        const img = new Image()
        const timer = setTimeout(() => reject(new Error('image_decode_timeout')), 1500)
        img.onload = () => {
          clearTimeout(timer)
          resolve({ width: img.naturalWidth, height: img.naturalHeight })
        }
        img.onerror = () => {
          clearTimeout(timer)
          reject(new Error('image_decode_failed'))
        }
        img.src = objectUrl
      })
      if (dims.width > 0 && dims.height > 0)
        return dims
    }
    catch {
      return {}
    }
    finally {
      URL.revokeObjectURL(objectUrl)
    }
  }
  return {}
}

async function fetchDownloadUrl(attachmentId: string, force = false): Promise<string | null> {
  if (!isAuthenticated.value || !uid.value || !isOnline.value || !attachmentsEnabled.value)
    return null
  if (!force && previewUrls.value[attachmentId])
    return previewUrls.value[attachmentId]
  if (loadingUrlIds.value.has(attachmentId))
    return null

  const nextLoading = new Set(loadingUrlIds.value)
  nextLoading.add(attachmentId)
  loadingUrlIds.value = nextLoading

  try {
    const api = createApiClient()
    const res = await api.getAttachmentDownloadUrl(attachmentId, uid.value, sessionId.value ?? undefined)
    previewUrls.value = {
      ...previewUrls.value,
      [attachmentId]: res.url,
    }
    if (failedUrlIds.value.has(attachmentId)) {
      const nextFailed = new Set(failedUrlIds.value)
      nextFailed.delete(attachmentId)
      failedUrlIds.value = nextFailed
    }
    return res.url
  }
  catch {
    const nextFailed = new Set(failedUrlIds.value)
    nextFailed.add(attachmentId)
    failedUrlIds.value = nextFailed
    return null
  }
  finally {
    const nextDone = new Set(loadingUrlIds.value)
    nextDone.delete(attachmentId)
    loadingUrlIds.value = nextDone
  }
}

async function ensurePreviewUrls() {
  if (!isAuthenticated.value || !isOnline.value || !attachmentsEnabled.value)
    return
  await Promise.all(
    attachments.value.map((att) => {
      if (!previewUrls.value[att.id] && !failedUrlIds.value.has(att.id))
        return fetchDownloadUrl(att.id)
      return Promise.resolve(null)
    }),
  )
}

function handlePreviewImageError(attachmentId: string) {
  if (!failedUrlIds.value.has(attachmentId)) {
    const nextFailed = new Set(failedUrlIds.value)
    nextFailed.add(attachmentId)
    failedUrlIds.value = nextFailed
  }
}

function triggerFilePicker() {
  errorMessage.value = null
  isQuotaError.value = false
  fileInputRef.value?.click()
}

async function handleFileChange(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file || !uid.value)
    return

  errorMessage.value = null
  isQuotaError.value = false

  const contentType = resolveAttachmentMime(file)
  if (!contentType) {
    errorMessage.value = '仅支持 PNG、JPEG、WebP、HEIC 或 GIF 图片'
    return
  }
  if (file.size <= 0 || file.size > maxUploadBytes.value) {
    errorMessage.value = `图片大小须在 1 B ～ ${formatStorageBytes(maxUploadBytes.value)} 之间`
    return
  }

  const targetUid = uid.value
  const targetSessionId = sessionId.value ?? undefined
  const targetTaskId = props.task.id
  const mutationId = globalThis.crypto?.randomUUID?.() ?? `att-${Date.now()}-${Math.random().toString(16).slice(2)}`

  uploading.value = true
  try {
    const [buffer, dimensions] = await Promise.all([
      file.arrayBuffer(),
      detectImageDimensions(file),
    ])
    const sha256 = await computeSha256Hex(buffer)

    const api = createApiClient()
    const presigned = await api.presignAttachment(
      targetTaskId,
      {
        mutationId,
        filename: file.name || 'image',
        contentType,
        size: file.size,
        sha256,
        ...(dimensions.width
          ? { width: dimensions.width }
          : {}),
        ...(dimensions.height
          ? { height: dimensions.height }
          : {}),
      },
      targetUid,
      targetSessionId,
    )

    const uploadHeaders = Object.fromEntries(
      Object.entries(presigned.headers).filter(([key]) => key.toLowerCase() !== 'content-length'),
    )
    const uploadResp = await fetch(presigned.uploadUrl, {
      method: presigned.method,
      headers: uploadHeaders,
      body: buffer,
    })
    if (!uploadResp.ok)
      throw new Error(`对象存储上传失败 (HTTP ${uploadResp.status})`)

    const committed = await api.commitAttachment(
      targetTaskId,
      presigned.attachmentId,
      mutationId,
      targetUid,
      targetSessionId,
    )

    await store.applyServerRecord(committed.record, targetUid)
    void refreshEntitlements({ force: true })
    void fetchDownloadUrl(committed.attachment.id, true)
    showToast({ message: '图片附件已上传', tone: 'success' })
  }
  catch (error) {
    if (error instanceof TodoApiError) {
      errorMessage.value = error.message
      isQuotaError.value = error.code === 'quota_exceeded'
    }
    else {
      errorMessage.value = error instanceof Error
        ? error.message
        : '上传图片附件失败，请稍后重试'
    }
  }
  finally {
    uploading.value = false
  }
}

async function handleDeleteAttachment(attachment: TodoCloudAttachmentMeta) {
  if (!uid.value || deletingId.value)
    return
  const targetUid = uid.value
  const targetSessionId = sessionId.value ?? undefined
  errorMessage.value = null
  isQuotaError.value = false
  deletingId.value = attachment.id
  try {
    const api = createApiClient()
    const res = await api.deleteAttachment(props.task.id, attachment.id, targetUid, targetSessionId)
    confirmDeleteId.value = null
    if (lightboxAttachment.value?.id === attachment.id)
      lightboxAttachment.value = null
    const nextUrls = { ...previewUrls.value }
    delete nextUrls[attachment.id]
    previewUrls.value = nextUrls
    await store.applyServerRecord(res.record, targetUid)
    void refreshEntitlements({ force: true })
    showToast({ message: '已删除图片附件', tone: 'success' })
  }
  catch (error) {
    errorMessage.value = error instanceof Error
      ? error.message
      : '删除图片附件失败，请稍后重试'
  }
  finally {
    deletingId.value = null
  }
}

function handleOpenLightbox(attachment: TodoCloudAttachmentMeta) {
  lightboxAttachment.value = attachment
  if (!previewUrls.value[attachment.id])
    void fetchDownloadUrl(attachment.id, true)
}

watch(() => [
  props.task.id,
  attachments.value.map(a => a.id).join(','),
  isAuthenticated.value,
  isOnline.value,
], () => {
  confirmDeleteId.value = null
  errorMessage.value = null
  isQuotaError.value = false
  void ensurePreviewUrls()
}, { immediate: true })

useEventListener(window, 'keydown', (event: KeyboardEvent) => {
  if (event.key === 'Escape' && lightboxAttachment.value)
    lightboxAttachment.value = null
})

onMounted(() => {
  if (isAuthenticated.value && !entitlements.value)
    void refreshEntitlements()
})
</script>

<template>
  <div class="p-3.5 border border-border/60 rounded-[12px] bg-[var(--todo-inspector-card)] shadow-[0_0.5px_1px_rgba(0,0,0,0.03)] space-y-2.5 dark:shadow-none">
    <div class="flex gap-2 items-center justify-between">
      <div class="flex gap-2 min-w-0 items-center">
        <span class="i-lucide-image text-fg-subtle shrink-0 size-4" />
        <span class="text-[13px] text-fg font-medium">图片附件</span>
        <span class="text-[11px] text-fg-muted tabular-nums">
          {{ attachments.length }}/{{ maxPerTask }}
        </span>
      </div>

      <div class="flex shrink-0 gap-2 items-center">
        <span v-if="quotaSummaryText" class="text-[11px] text-fg-muted tabular-nums">
          {{ quotaSummaryText }}
        </span>
        <button
          type="button"
          :disabled="!canUpload"
          class="text-xs text-brand font-medium px-2.5 py-1 rounded-ylf-xs bg-brand-soft inline-flex gap-1 cursor-pointer transition items-center hover:text-fg-onAccent hover:bg-brand disabled:opacity-50 disabled:cursor-not-allowed"
          @click="triggerFilePicker"
        >
          <span
            class="size-3.5"
            :class="uploading ? 'i-lucide-loader-2 animate-spin' : 'i-lucide-upload'"
          />
          <span>{{ uploading ? '上传中…' : '添加图片' }}</span>
        </button>
      </div>
    </div>

    <input
      ref="fileInputRef"
      type="file"
      accept="image/png,image/jpeg,image/webp,image/heic,image/gif,.png,.jpg,.jpeg,.webp,.heic,.gif"
      class="hidden"
      @change="handleFileChange"
    >

    <div
      v-if="errorMessage"
      class="text-xs text-danger-text px-2.5 py-2 border border-danger/25 rounded-ylf-xs bg-danger-soft space-y-1"
    >
      <p>{{ errorMessage }}</p>
      <a
        v-if="isQuotaError && downloadsConfig.membershipUrl"
        :href="downloadsConfig.membershipUrl"
        target="_blank"
        rel="noopener noreferrer"
        class="text-brand font-medium inline-flex gap-1 items-center hover:underline"
      >
        <span>升级云乐坊会员扩容</span>
        <span class="i-lucide-external-link size-3" />
      </a>
    </div>

    <div
      v-if="uploadDisabledReason"
      class="text-[11px] text-fg-muted px-2.5 py-2 border border-border/60 rounded-ylf-xs bg-bg/50 flex gap-2 items-center justify-between"
    >
      <span>{{ uploadDisabledReason }}</span>
      <button
        v-if="!isAuthenticated"
        type="button"
        class="text-brand font-medium shrink-0 cursor-pointer hover:underline"
        @click="startLogin()"
      >
        去登录
      </button>
    </div>

    <div v-if="attachments.length" class="gap-2 grid grid-cols-3">
      <div
        v-for="att in attachments"
        :key="att.id"
        class="group border border-border/70 rounded-ylf-xs bg-bg/60 aspect-square relative overflow-hidden"
      >
        <button
          type="button"
          class="flex h-full w-full cursor-pointer items-center justify-center"
          :title="att.name"
          @click="handleOpenLightbox(att)"
        >
          <img
            v-if="previewUrls[att.id] && !failedUrlIds.has(att.id)"
            :src="previewUrls[att.id]"
            :alt="att.name"
            class="h-full w-full object-cover"
            loading="lazy"
            @error="handlePreviewImageError(att.id)"
          >
          <div v-else class="text-fg-subtle p-1.5 text-center flex flex-col gap-1 items-center">
            <span
              class="size-5"
              :class="loadingUrlIds.has(att.id) ? 'i-lucide-loader-2 animate-spin' : 'i-lucide-image'"
            />
            <span class="text-[10px] max-w-full truncate">{{ att.name }}</span>
          </div>
        </button>

        <div class="bottom-1 right-1 absolute">
          <button
            v-if="confirmDeleteId !== att.id"
            type="button"
            aria-label="删除附件"
            title="删除附件"
            :disabled="!isAuthenticated || !isOnline || deletingId === att.id"
            class="text-white rounded-full bg-black/55 opacity-85 grid h-6 w-6 cursor-pointer transition place-items-center hover:bg-danger disabled:opacity-40 hover:opacity-100"
            @click.stop="confirmDeleteId = att.id"
          >
            <span class="i-lucide-trash-2 size-3" />
          </button>
          <div
            v-else
            class="px-1.5 py-0.5 rounded-full bg-surface flex gap-1 shadow-panel items-center"
          >
            <button
              type="button"
              :disabled="deletingId === att.id"
              class="text-[10px] text-danger-text font-medium cursor-pointer"
              @click.stop="handleDeleteAttachment(att)"
            >
              {{ deletingId === att.id ? '删除中' : '确认' }}
            </button>
            <button
              type="button"
              class="text-[10px] text-fg-muted cursor-pointer"
              @click.stop="confirmDeleteId = null"
            >
              取消
            </button>
          </div>
        </div>
      </div>
    </div>

    <div
      v-if="lightboxAttachment"
      role="dialog"
      aria-modal="true"
      class="p-4 bg-black/75 flex items-center inset-0 justify-center fixed backdrop-blur-xs z-ylf-modal"
      @click="lightboxAttachment = null"
      @keydown.escape="lightboxAttachment = null"
    >
      <div
        class="border border-border rounded-ylf-lg bg-surface max-w-2xl w-full shadow-panel overflow-hidden"
        @click.stop
      >
        <div class="px-4 py-2.5 border-b border-border flex gap-2 items-center justify-between">
          <div class="min-w-0">
            <p class="text-xs text-fg font-medium truncate">
              {{ lightboxAttachment.name }}
            </p>
            <p class="text-[11px] text-fg-muted tabular-nums">
              {{ formatStorageBytes(lightboxAttachment.size) }}
              <template v-if="lightboxAttachment.width && lightboxAttachment.height">
                · {{ lightboxAttachment.width }}×{{ lightboxAttachment.height }}
              </template>
            </p>
          </div>
          <button
            type="button"
            aria-label="关闭预览"
            class="text-fg-muted rounded-ylf-xs grid h-7 w-7 cursor-pointer place-items-center hover:text-fg hover:bg-bg-soft"
            @click="lightboxAttachment = null"
          >
            <span class="i-lucide-x size-4" />
          </button>
        </div>
        <div class="p-4 bg-black/90 flex max-h-[75vh] min-h-48 items-center justify-center">
          <img
            v-if="previewUrls[lightboxAttachment.id]"
            :src="previewUrls[lightboxAttachment.id]"
            :alt="lightboxAttachment.name"
            class="max-h-[70vh] max-w-full object-contain"
          >
          <span v-else class="text-xs text-white/75">正在加载原图预览…</span>
        </div>
      </div>
    </div>
  </div>
</template>
