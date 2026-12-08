import type { Context } from 'hono'
import type { AuthPrincipal, AuthVerifier } from '../auth/types.js'
import type { CosAttachmentClient } from './cos-client.js'
import type { AttachmentQuotaResolver } from './quota.js'
import type { TodoAttachmentStore } from './types.js'
import { Hono } from 'hono'
import { AuthVerificationError } from '../auth/types.js'
import { constantTimeEqualString, generateToken, sha256Hex } from '../crypto.js'
import { BodyTooLargeError, InvalidBodyEncodingError, readTextWithLimit } from '../http-utils.js'
import { IntegrationStorageNotReadyError } from '../integrations/types.js'
import { ExportSnapshotConflictError, StoreBadRequestError, StoreUnavailableError } from '../todo/store.js'
import { CosRequestError } from './cos-client.js'
import { AttachmentQuotaUnavailableError } from './quota.js'
import {
  ATTACHMENT_RESERVATION_TTL_MS,
  detectImageContentType,
  detectImageDimensions,
  extensionForAttachmentContentType,
  isValidAttachmentId,
  isValidSha256Hex,
  MAX_ATTACHMENT_IMAGE_DIMENSION,
  MAX_ATTACHMENT_UPLOAD_BYTES,
  normalizeAttachmentContentType,
  sanitizeAttachmentFilename,
} from './types.js'

const MAX_ATTACHMENT_JSON_BODY_BYTES = 16 * 1024
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface CreateAttachmentRoutesOptions {
  store: Partial<TodoAttachmentStore>
  authVerifier: AuthVerifier
  cosClient?: CosAttachmentClient
  quotaResolver?: AttachmentQuotaResolver
  now?: () => number
}

function tryGetWaitUntil(c: Context): ((promise: Promise<unknown>) => void) | undefined {
  try {
    const execCtx = c.executionCtx
    if (execCtx && typeof execCtx.waitUntil === 'function')
      return promise => execCtx.waitUntil(promise)
  }
  catch {
    // Outside Cloudflare Workers runtime
  }
  return undefined
}

function isAttachmentStore(candidate: Partial<TodoAttachmentStore>): candidate is TodoAttachmentStore {
  return (
    typeof candidate.getAttachmentUsage === 'function'
    && typeof candidate.reserveAttachment === 'function'
    && typeof candidate.getAttachment === 'function'
    && typeof candidate.commitAttachment === 'function'
    && typeof candidate.deleteAttachment === 'function'
    && typeof candidate.markTaskAttachmentsDeleted === 'function'
  )
}

function extractBearerToken(headerValue: string | undefined): string | null {
  if (!headerValue)
    return null
  const match = headerValue.match(/^Bearer ([\w.-]{16,8192})$/i)
  return match ? match[1] : null
}

function sendJsonError(
  c: Context,
  status: 400 | 401 | 402 | 403 | 404 | 409 | 413 | 415 | 501 | 502 | 503,
  error: string,
  message: string,
  extra?: Record<string, unknown>,
) {
  c.header('Cache-Control', 'private, no-store')
  return c.json({
    statusCode: status,
    error,
    message,
    ...extra,
  }, status)
}

function isStorageTableMissingError(error: unknown): boolean {
  const msg = error instanceof Error
    ? error.message
    : String(error)
  return /no such table:\s*todo_attachments|42P01|42501/i.test(msg)
}

async function deleteCosKeysAndMark(
  store: TodoAttachmentStore,
  cosClient: CosAttachmentClient,
  uid: string,
  item: { id: string, objectKey: string, stagingKey: string | null },
  nowIso: string,
): Promise<boolean> {
  try {
    await cosClient.deleteObject(item.objectKey)
    if (item.stagingKey)
      await cosClient.deleteObject(item.stagingKey)
    await store.markAttachmentCosDeleted?.(uid, item.id, nowIso)
    return true
  }
  catch {
    return false
  }
}

async function flushPendingCosDeletes(
  store: TodoAttachmentStore,
  cosClient: CosAttachmentClient,
  uid: string,
  nowIso: string,
): Promise<void> {
  if (!store.listPendingCosDeletes || !store.markAttachmentCosDeleted)
    return
  const pending = await store.listPendingCosDeletes(uid, 10, nowIso)
  if (pending.length === 0)
    return
  await Promise.allSettled(
    pending.map(item => deleteCosKeysAndMark(store, cosClient, uid, item, nowIso)),
  )
}

/**
 * Create `/v1/todos` routes handling COS attachment presign/commit/download/delete and quota inspection.
 */
export function createAttachmentRoutes(options: CreateAttachmentRoutesOptions): Hono {
  const app = new Hono()
  const nowFn = options.now ?? (() => Date.now())

  async function requireAuth(c: Context, scope: string): Promise<AuthPrincipal | Response> {
    const token = extractBearerToken(c.req.header('Authorization'))
    if (!token)
      return sendJsonError(c, 401, 'unauthorized', '缺少 Bearer 访问令牌')

    try {
      return await options.authVerifier.verifyAccessToken(token, scope)
    }
    catch (error) {
      if (error instanceof AuthVerificationError)
        return sendJsonError(c, error.status, error.code, error.message)
      return sendJsonError(c, 503, 'auth_unavailable', '认证服务暂不可用')
    }
  }

  function handleError(c: Context, error: unknown): Response | null {
    if (
      error instanceof AttachmentQuotaUnavailableError
      || error instanceof StoreUnavailableError
      || error instanceof IntegrationStorageNotReadyError
      || isStorageTableMissingError(error)
    ) {
      return sendJsonError(c, 503, 'service_unavailable', '待办附件服务暂不可用')
    }
    if (error instanceof CosRequestError) {
      if (error.status === 413)
        return sendJsonError(c, 413, 'attachment_too_large', '图片体积超过 10 MB 上限')
      return sendJsonError(c, 502, 'storage_upstream_error', '对象存储服务请求失败，请稍后重试')
    }
    if (error instanceof ExportSnapshotConflictError)
      return sendJsonError(c, 409, 'conflict', error.message)
    if (error instanceof StoreBadRequestError)
      return sendJsonError(c, 400, 'invalid_request', error.message)
    return null
  }

  function ensureReady(c: Context): { store: TodoAttachmentStore, cosClient: CosAttachmentClient, quotaResolver: AttachmentQuotaResolver } | Response {
    if (!options.cosClient || !options.quotaResolver || !isAttachmentStore(options.store))
      return sendJsonError(c, 501, 'attachments_unavailable', '当前服务端尚未启用云盘附件功能')
    return {
      store: options.store,
      cosClient: options.cosClient,
      quotaResolver: options.quotaResolver,
    }
  }

  app.get('/attachments/quota', async (c) => {
    const principalOrResp = await requireAuth(c, 'todos:read')
    if (principalOrResp instanceof Response)
      return principalOrResp
    c.header('Yunle-Todo-Subject', principalOrResp.uid)

    const readyOrResp = ensureReady(c)
    if (readyOrResp instanceof Response)
      return readyOrResp

    try {
      const nowIso = new Date(nowFn()).toISOString()
      await flushPendingCosDeletes(readyOrResp.store, readyOrResp.cosClient, principalOrResp.uid, nowIso)
      const [resolved, usage] = await Promise.all([
        readyOrResp.quotaResolver(principalOrResp.uid, principalOrResp.clientId),
        readyOrResp.store.getAttachmentUsage(principalOrResp.uid, nowIso),
      ])
      const usedBytes = usage.usedBytes + resolved.externalUsedBytes
      const availableBytes = Math.max(0, resolved.quotaBytes - usedBytes - usage.reservedBytes)
      c.header('Cache-Control', 'private, no-store')
      return c.json({
        quotaBytes: resolved.quotaBytes,
        usedBytes,
        reservedBytes: usage.reservedBytes,
        availableBytes,
        isOverQuota: (usedBytes + usage.reservedBytes) > resolved.quotaBytes,
        membershipActive: resolved.membershipActive,
      }, 200)
    }
    catch (error) {
      const handled = handleError(c, error)
      if (handled)
        return handled
      throw error
    }
  })

  app.post('/tasks/:taskId/attachments/presign', async (c) => {
    const principalOrResp = await requireAuth(c, 'todos:write')
    if (principalOrResp instanceof Response)
      return principalOrResp
    c.header('Yunle-Todo-Subject', principalOrResp.uid)

    const readyOrResp = ensureReady(c)
    if (readyOrResp instanceof Response)
      return readyOrResp

    const taskId = c.req.param('taskId').trim()
    if (!UUID_RE.test(taskId))
      return sendJsonError(c, 400, 'invalid_id', 'taskId 必须是合法的 UUID')

    let rawText: string
    try {
      rawText = await readTextWithLimit(c.req.raw, MAX_ATTACHMENT_JSON_BODY_BYTES)
    }
    catch (error) {
      if (error instanceof BodyTooLargeError)
        return sendJsonError(c, 413, error.code, error.message)
      if (error instanceof InvalidBodyEncodingError)
        return sendJsonError(c, 400, error.code, error.message)
      throw error
    }

    let body: Record<string, unknown>
    try {
      const parsed = JSON.parse(rawText)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
        return sendJsonError(c, 400, 'invalid_request', '请求体必须是 JSON 对象')
      body = parsed as Record<string, unknown>
    }
    catch {
      return sendJsonError(c, 400, 'invalid_json', '请求体不是有效的 JSON')
    }

    const mutationId = typeof body.mutationId === 'string'
      ? body.mutationId.trim()
      : ''
    if (!UUID_RE.test(mutationId))
      return sendJsonError(c, 400, 'invalid_id', 'mutationId 必须是合法的 UUID')

    const contentType = normalizeAttachmentContentType(body.contentType)
    const ext = contentType
      ? extensionForAttachmentContentType(contentType)
      : null
    if (!contentType || !ext)
      return sendJsonError(c, 415, 'unsupported_media_type', '仅支持 PNG、JPEG、WebP、HEIC 或 GIF 图片')

    const sizeBytes = body.size
    if (typeof sizeBytes !== 'number' || !Number.isSafeInteger(sizeBytes) || sizeBytes <= 0)
      return sendJsonError(c, 400, 'invalid_size', 'size 必须是正整数')
    if (sizeBytes > MAX_ATTACHMENT_UPLOAD_BYTES)
      return sendJsonError(c, 413, 'attachment_too_large', '图片大小超过 10 MB 上传上限')

    if (!isValidSha256Hex(body.sha256))
      return sendJsonError(c, 400, 'invalid_sha256', 'sha256 必须是 64 位十六进制字符串')
    const sha256 = body.sha256.trim().toLowerCase()

    let width: number | null = null
    let height: number | null = null
    if (body.width !== undefined && body.width !== null) {
      if (typeof body.width !== 'number' || !Number.isSafeInteger(body.width) || body.width <= 0 || body.width > MAX_ATTACHMENT_IMAGE_DIMENSION)
        return sendJsonError(c, 400, 'invalid_dimensions', '图片尺寸无效')
      width = body.width
    }
    if (body.height !== undefined && body.height !== null) {
      if (typeof body.height !== 'number' || !Number.isSafeInteger(body.height) || body.height <= 0 || body.height > MAX_ATTACHMENT_IMAGE_DIMENSION)
        return sendJsonError(c, 400, 'invalid_dimensions', '图片尺寸无效')
      height = body.height
    }

    const cleanName = sanitizeAttachmentFilename(body.filename, contentType)

    try {
      const nowMs = nowFn()
      const nowIso = new Date(nowMs).toISOString()
      await flushPendingCosDeletes(readyOrResp.store, readyOrResp.cosClient, principalOrResp.uid, nowIso)
      const resolvedQuota = await readyOrResp.quotaResolver(principalOrResp.uid, principalOrResp.clientId)
      const effectiveQuotaBytes = Math.max(0, resolvedQuota.quotaBytes - resolvedQuota.externalUsedBytes)
      const attachmentId = `att_${generateToken(16)}`
      const uidHash = await sha256Hex(principalOrResp.uid)
      const lowerTaskId = taskId.toLowerCase()
      const objectKey = `todo/${uidHash}/${lowerTaskId}/${attachmentId}.${ext}`
      const stagingKey = `staging/${uidHash}/${lowerTaskId}/${attachmentId}.${ext}`
      const expiresAtIso = new Date(nowMs + ATTACHMENT_RESERVATION_TTL_MS).toISOString()

      const reserved = await readyOrResp.store.reserveAttachment(
        principalOrResp.uid,
        {
          id: attachmentId,
          taskId,
          mutationId,
          name: cleanName,
          contentType,
          sizeBytes,
          sha256,
          width,
          height,
          objectKey,
          stagingKey,
          reservationExpiresAt: expiresAtIso,
        },
        effectiveQuotaBytes,
        nowIso,
      )

      if (reserved.status === 'conflict') {
        if (reserved.error === 'quota_exceeded')
          return sendJsonError(c, 402, 'quota_exceeded', '云盘空间已满，请删除旧附件或升级会员后继续')
        if (reserved.error === 'task_not_found')
          return sendJsonError(c, 404, 'not_found', '待办不存在或已删除')
        if (reserved.error === 'already_committed')
          return sendJsonError(c, 409, 'already_committed', '该附件已完成提交，无需重复上传')
        return sendJsonError(c, 409, reserved.error, '无法申请附件上传授权')
      }

      const remainingSeconds = reserved.attachment.reservationExpiresAt
        ? Math.floor((Date.parse(reserved.attachment.reservationExpiresAt) - nowMs) / 1000)
        : 300
      if (remainingSeconds <= 0)
        return sendJsonError(c, 409, 'reservation_expired', '上传授权已过期，请重新申请')

      const presigned = await readyOrResp.cosClient.presignPutObject({
        key: reserved.attachment.stagingKey ?? reserved.attachment.objectKey,
        contentType: reserved.attachment.contentType,
        sizeBytes: reserved.attachment.sizeBytes,
        ttlSeconds: Math.min(300, remainingSeconds),
        nowMs,
      })

      c.header('Cache-Control', 'private, no-store')
      return c.json({
        attachmentId: reserved.attachment.id,
        uploadUrl: presigned.uploadUrl,
        method: presigned.method,
        headers: presigned.headers,
        expiresAt: presigned.expiresAt,
      }, 200)
    }
    catch (error) {
      const handled = handleError(c, error)
      if (handled)
        return handled
      throw error
    }
  })

  app.post('/tasks/:taskId/attachments/:attachmentId/commit', async (c) => {
    const principalOrResp = await requireAuth(c, 'todos:write')
    if (principalOrResp instanceof Response)
      return principalOrResp
    c.header('Yunle-Todo-Subject', principalOrResp.uid)

    const readyOrResp = ensureReady(c)
    if (readyOrResp instanceof Response)
      return readyOrResp

    const taskId = c.req.param('taskId').trim()
    const attachmentId = c.req.param('attachmentId').trim()
    if (!UUID_RE.test(taskId) || !isValidAttachmentId(attachmentId))
      return sendJsonError(c, 400, 'invalid_id', 'taskId 或 attachmentId 格式无效')

    let rawText: string
    try {
      rawText = await readTextWithLimit(c.req.raw, MAX_ATTACHMENT_JSON_BODY_BYTES)
    }
    catch (error) {
      if (error instanceof BodyTooLargeError)
        return sendJsonError(c, 413, error.code, error.message)
      if (error instanceof InvalidBodyEncodingError)
        return sendJsonError(c, 400, error.code, error.message)
      throw error
    }

    let body: Record<string, unknown>
    try {
      const parsed = JSON.parse(rawText)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
        return sendJsonError(c, 400, 'invalid_request', '请求体必须是 JSON 对象')
      body = parsed as Record<string, unknown>
    }
    catch {
      return sendJsonError(c, 400, 'invalid_json', '请求体不是有效的 JSON')
    }

    const mutationId = typeof body.mutationId === 'string'
      ? body.mutationId.trim()
      : ''
    if (!UUID_RE.test(mutationId))
      return sendJsonError(c, 400, 'invalid_id', 'mutationId 必须是合法的 UUID')

    try {
      const stored = await readyOrResp.store.getAttachment(principalOrResp.uid, attachmentId)
      if (!stored || stored.taskId !== taskId.toLowerCase() || stored.taskDeleted)
        return sendJsonError(c, 404, 'not_found', '附件不存在')
      if (stored.mutationId !== mutationId.toLowerCase())
        return sendJsonError(c, 409, 'mutation_reused', 'mutationId 与附件预留不一致')

      const nowIso = new Date(nowFn()).toISOString()
      if (stored.status === 'expired' || (stored.status === 'reserved' && stored.reservationExpiresAt && stored.reservationExpiresAt <= nowIso))
        return sendJsonError(c, 409, 'reservation_expired', '上传授权已过期，请重新上传')

      if (stored.status === 'reserved') {
        const sourceKey = stored.stagingKey ?? stored.objectKey
        const head = await readyOrResp.cosClient.headObject(sourceKey)
        if (!head.exists || head.sizeBytes !== stored.sizeBytes)
          return sendJsonError(c, 409, 'upload_incomplete', '图片尚未完成直传或大小校验不匹配')

        const bytes = await readyOrResp.cosClient.getObject(sourceKey, stored.sizeBytes)
        if (!bytes || bytes.byteLength !== stored.sizeBytes)
          return sendJsonError(c, 409, 'upload_incomplete', '图片尚未完成直传或大小校验不匹配')

        const actualSha256 = await sha256Hex(bytes)
        if (actualSha256 !== stored.sha256) {
          await readyOrResp.cosClient.deleteObject(sourceKey).catch(() => undefined)
          return sendJsonError(c, 409, 'upload_incomplete', '图片校验和与预留不一致，请重新上传')
        }

        const detectedMime = detectImageContentType(bytes)
        if (!detectedMime || detectedMime !== stored.contentType) {
          await readyOrResp.cosClient.deleteObject(sourceKey).catch(() => undefined)
          return sendJsonError(c, 415, 'unsupported_media_type', '上传文件真实格式与声明的 MIME 类型不匹配')
        }

        const dims = detectImageDimensions(bytes, detectedMime)
        if (!dims) {
          await readyOrResp.cosClient.deleteObject(sourceKey).catch(() => undefined)
          return sendJsonError(c, 400, 'invalid_image', '无法解析上传图片的有效尺寸信息')
        }
        if (dims.width > MAX_ATTACHMENT_IMAGE_DIMENSION || dims.height > MAX_ATTACHMENT_IMAGE_DIMENSION) {
          await readyOrResp.cosClient.deleteObject(sourceKey).catch(() => undefined)
          return sendJsonError(c, 400, 'invalid_dimensions', '图片分辨率超出限制')
        }

        if (stored.stagingKey) {
          await readyOrResp.cosClient.putObject({
            key: stored.objectKey,
            contentType: detectedMime,
            body: bytes,
          })
        }

        const committed = await readyOrResp.store.commitAttachment(
          principalOrResp.uid,
          taskId,
          attachmentId,
          mutationId,
          nowIso,
          dims,
        )
        if (committed.status === 'conflict') {
          if (stored.stagingKey && (committed.error === 'not_found' || committed.error === 'task_not_found'))
            await readyOrResp.cosClient.deleteObject(stored.objectKey).catch(() => undefined)
          if (committed.error === 'not_found' || committed.error === 'task_not_found')
            return sendJsonError(c, 404, 'not_found', '待办或附件不存在')
          if (committed.error === 'payload_too_large')
            return sendJsonError(c, 413, 'payload_too_large', '待办正文与附件元数据超出大小上限')
          return sendJsonError(c, 409, committed.error, '确认附件上传失败')
        }

        if (stored.stagingKey) {
          const cleanupPromise = readyOrResp.cosClient.deleteObject(stored.stagingKey).catch(() => undefined)
          const waitUntil = tryGetWaitUntil(c)
          if (waitUntil)
            waitUntil(cleanupPromise)
          else
            await cleanupPromise
        }

        c.header('Cache-Control', 'private, no-store')
        return c.json({
          attachment: committed.attachment,
          record: committed.record,
        }, 200)
      }

      const committed = await readyOrResp.store.commitAttachment(
        principalOrResp.uid,
        taskId,
        attachmentId,
        mutationId,
        nowIso,
      )
      if (committed.status === 'conflict') {
        if (committed.error === 'not_found' || committed.error === 'task_not_found')
          return sendJsonError(c, 404, 'not_found', '待办或附件不存在')
        if (committed.error === 'payload_too_large')
          return sendJsonError(c, 413, 'payload_too_large', '待办正文与附件元数据超出大小上限')
        return sendJsonError(c, 409, committed.error, '确认附件上传失败')
      }

      if (stored.stagingKey) {
        const cleanupPromise = readyOrResp.cosClient.deleteObject(stored.stagingKey).catch(() => undefined)
        const waitUntil = tryGetWaitUntil(c)
        if (waitUntil)
          waitUntil(cleanupPromise)
        else
          await cleanupPromise
      }

      c.header('Cache-Control', 'private, no-store')
      return c.json({
        attachment: committed.attachment,
        record: committed.record,
      }, 200)
    }
    catch (error) {
      const handled = handleError(c, error)
      if (handled)
        return handled
      throw error
    }
  })

  app.get('/attachments/:attachmentId/download-url', async (c) => {
    const principalOrResp = await requireAuth(c, 'todos:read')
    if (principalOrResp instanceof Response)
      return principalOrResp
    c.header('Yunle-Todo-Subject', principalOrResp.uid)

    const readyOrResp = ensureReady(c)
    if (readyOrResp instanceof Response)
      return readyOrResp

    const attachmentId = c.req.param('attachmentId').trim()
    if (!isValidAttachmentId(attachmentId))
      return sendJsonError(c, 400, 'invalid_id', 'attachmentId 格式无效')

    try {
      const stored = await readyOrResp.store.getAttachment(principalOrResp.uid, attachmentId)
      if (!stored || stored.status !== 'committed' || stored.taskDeleted)
        return sendJsonError(c, 404, 'not_found', '附件不存在')

      const presigned = await readyOrResp.cosClient.presignGetObject({
        key: stored.objectKey,
        nowMs: nowFn(),
      })
      c.header('Cache-Control', 'private, no-store')
      return c.json(presigned, 200)
    }
    catch (error) {
      const handled = handleError(c, error)
      if (handled)
        return handled
      throw error
    }
  })

  app.delete('/tasks/:taskId/attachments/:attachmentId', async (c) => {
    const principalOrResp = await requireAuth(c, 'todos:write')
    if (principalOrResp instanceof Response)
      return principalOrResp
    c.header('Yunle-Todo-Subject', principalOrResp.uid)

    const readyOrResp = ensureReady(c)
    if (readyOrResp instanceof Response)
      return readyOrResp

    const taskId = c.req.param('taskId').trim()
    const attachmentId = c.req.param('attachmentId').trim()
    if (!UUID_RE.test(taskId) || !isValidAttachmentId(attachmentId))
      return sendJsonError(c, 400, 'invalid_id', 'taskId 或 attachmentId 格式无效')

    try {
      const nowIso = new Date(nowFn()).toISOString()
      const deleted = await readyOrResp.store.deleteAttachment(principalOrResp.uid, taskId, attachmentId, nowIso)
      if (deleted.status === 'conflict') {
        if (deleted.error === 'payload_too_large')
          return sendJsonError(c, 413, 'payload_too_large', '待办数据超出大小上限')
        return sendJsonError(c, 404, 'not_found', '待办或附件不存在')
      }

      if (deleted.deletedObjectKey) {
        await deleteCosKeysAndMark(
          readyOrResp.store,
          readyOrResp.cosClient,
          principalOrResp.uid,
          {
            id: attachmentId,
            objectKey: deleted.deletedObjectKey,
            stagingKey: deleted.deletedStagingKey ?? null,
          },
          nowIso,
        )
      }
      await flushPendingCosDeletes(readyOrResp.store, readyOrResp.cosClient, principalOrResp.uid, nowIso)

      c.header('Cache-Control', 'private, no-store')
      return c.json({ record: deleted.record }, 200)
    }
    catch (error) {
      const handled = handleError(c, error)
      if (handled)
        return handled
      throw error
    }
  })

  return app
}

export interface CreateInternalStorageRoutesOptions {
  store: Partial<TodoAttachmentStore>
  secret: string
  cosClient?: CosAttachmentClient
  now?: () => number
}

/**
 * Create `/internal/storage` routes authenticated by shared secret so YunLeFun main site can query Todo storage usage.
 */
export function createInternalStorageRoutes(options: CreateInternalStorageRoutesOptions): Hono {
  const app = new Hono()
  const nowFn = options.now ?? (() => Date.now())

  app.get('/usage', async (c) => {
    const token = extractBearerToken(c.req.header('Authorization'))
    if (!token || !options.secret || !constantTimeEqualString(token, options.secret))
      return sendJsonError(c, 401, 'unauthorized', '内部存储统计接口未授权')

    const uid = c.req.query('uid')?.trim() || ''
    if (!uid)
      return sendJsonError(c, 400, 'invalid_uid', '缺少 uid 参数')

    if (typeof options.store.getAttachmentUsage !== 'function')
      return sendJsonError(c, 501, 'attachments_unavailable', '当前存储后端未启用云盘附件统计')

    try {
      const nowIso = new Date(nowFn()).toISOString()
      if (options.cosClient && isAttachmentStore(options.store))
        await flushPendingCosDeletes(options.store, options.cosClient, uid, nowIso)
      const usage = await options.store.getAttachmentUsage(uid, nowIso)
      c.header('Cache-Control', 'private, no-store')
      return c.json({
        uid,
        usedBytes: usage.usedBytes,
        reservedBytes: usage.reservedBytes,
      }, 200)
    }
    catch (error) {
      if (error instanceof StoreUnavailableError || isStorageTableMissingError(error))
        return sendJsonError(c, 503, 'service_unavailable', '待办附件存储服务暂不可用')
      throw error
    }
  })

  return app
}
