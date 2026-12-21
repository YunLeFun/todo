import type { Context } from 'hono'
import type { AuthPrincipal, AuthVerifier } from '../auth/types.js'
import type { TodoEventHub } from '../todo/events.js'
import type { AuthStore } from '../todo/store.js'
import type { SharedListLimits, SharedListStore } from './types.js'
import { Hono } from 'hono'
import { AuthVerificationError } from '../auth/types.js'
import { generateToken, sha256Hex } from '../crypto.js'
import { BodyTooLargeError, InvalidBodyEncodingError, readTextWithLimit } from '../http-utils.js'
import { StoreBadRequestError, StoreUnavailableError } from '../todo/store.js'
import { isPlainObject, MutationValidationError } from '../todo/validation.js'
import { SharedStorageNotReadyError } from './types.js'
import {
  MAX_SHARED_META_BODY_BYTES,
  MAX_SHARED_MUTATION_BODY_BYTES,
  parseKnownRevisionHeader,
  validateCreateInviteInput,
  validateInviteToken,
  validateOptionalSharedAvatarUrl,
  validateOptionalSharedDisplayName,
  validateSharedDisplayName,
  validateSharedListPatchInput,
  validateSharedListTitle,
  validateSharedMutationRequest,
  validateSharedRenameTagInput,
  validateSharedUuid,
} from './validation.js'

export interface CreateSharedRoutesOptions {
  store: SharedListStore
  authVerifier: AuthVerifier
  authStore?: Partial<AuthStore>
  limits: SharedListLimits
  eventHub?: TodoEventHub
  allowLoopbackAvatarHttp?: boolean
  now?: () => number
}

function extractBearerToken(headerValue: string | undefined): string | null {
  if (!headerValue)
    return null
  const match = headerValue.match(/^Bearer ([\w.-]{16,8192})$/i)
  return match ? match[1] : null
}

function sendJsonError(
  c: Context,
  status: 400 | 401 | 403 | 404 | 409 | 410 | 413 | 429 | 503,
  error: string,
  extra?: Record<string, unknown>,
  verifiedUid?: string,
) {
  c.header('Cache-Control', 'private, no-store')
  if (verifiedUid)
    c.header('Yunle-Todo-Subject', verifiedUid)
  return c.json({
    statusCode: status,
    error,
    ...extra,
  }, status)
}

function createInMemoryRateLimiter() {
  const buckets = new Map<string, { count: number, windowStart: number }>()
  return (bucket: string, limit: number, windowMs: number, nowMs: number): boolean => {
    const existing = buckets.get(bucket)
    if (!existing || nowMs - existing.windowStart >= windowMs) {
      if (buckets.size > 4096) {
        for (const [k, v] of buckets) {
          if (nowMs - v.windowStart >= windowMs)
            buckets.delete(k)
        }
      }
      buckets.set(bucket, { count: 1, windowStart: nowMs })
      return true
    }
    if (existing.count >= limit)
      return false
    existing.count += 1
    return true
  }
}

export function createSharedRoutes(options: CreateSharedRoutesOptions): {
  listRoutes: Hono
  inviteRoutes: Hono
} {
  const listRoutes = new Hono()
  const inviteRoutes = new Hono()
  const memoryLimiter = createInMemoryRateLimiter()
  const nowMs = () => (options.now
    ? options.now()
    : Date.now())
  const nowIso = () => new Date(nowMs()).toISOString()

  async function requireAuth(c: Context, scope: string): Promise<AuthPrincipal | Response> {
    const token = extractBearerToken(c.req.header('Authorization'))
    if (!token)
      return sendJsonError(c, 401, 'unauthorized', { message: '缺少 Bearer 访问令牌' })

    try {
      return await options.authVerifier.verifyAccessToken(token, scope)
    }
    catch (error) {
      if (error instanceof AuthVerificationError)
        return sendJsonError(c, error.status, error.code, { message: error.message })
      return sendJsonError(c, 503, 'auth_unavailable', { message: '认证服务暂不可用' })
    }
  }

  async function checkRateLimit(bucket: string, limit: number, windowMs: number): Promise<boolean> {
    if (options.authStore?.checkAndConsumeRateLimit)
      return options.authStore.checkAndConsumeRateLimit(bucket, limit, windowMs, nowMs())
    return memoryLimiter(bucket, limit, windowMs, nowMs())
  }

  async function resolveAuthoritativeDisplayName(uid: string, requestedName: unknown): Promise<string> {
    const clientName = validateOptionalSharedDisplayName(requestedName, '')
    if (options.authStore?.findUserById) {
      try {
        const user = await options.authStore.findUserById(uid)
        if (user?.displayName?.trim())
          return user.displayName.trim().slice(0, 80)
      }
      catch {
        // Ignore user lookup errors and fall back to client displayName
      }
    }
    return clientName || '协作者'
  }

  async function readJsonBody(c: Context, maxBytes: number, uid: string): Promise<unknown | Response> {
    let rawText: string
    try {
      rawText = await readTextWithLimit(c.req.raw, maxBytes)
    }
    catch (error) {
      if (error instanceof BodyTooLargeError)
        return sendJsonError(c, 413, error.code, { message: error.message }, uid)
      if (error instanceof InvalidBodyEncodingError)
        return sendJsonError(c, 400, error.code, { message: error.message }, uid)
      throw error
    }

    if (!rawText.trim())
      return {}

    try {
      return JSON.parse(rawText)
    }
    catch {
      return sendJsonError(c, 400, 'invalid_json', { message: '请求体不是有效的 JSON' }, uid)
    }
  }

  function handleStoreError(c: Context, error: unknown, uid: string): Response | null {
    if (error instanceof SharedStorageNotReadyError)
      return sendJsonError(c, 503, 'shared_storage_not_ready', { message: error.message }, uid)
    if (error instanceof StoreBadRequestError)
      return sendJsonError(c, 400, 'invalid_request', { message: error.message }, uid)
    if (error instanceof StoreUnavailableError)
      return sendJsonError(c, 503, 'service_unavailable', { message: error.message }, uid)
    return null
  }

  // PUT /v1/shared-lists/me/profile
  listRoutes.put('/me/profile', async (c) => {
    const principalOrResp = await requireAuth(c, 'todos:write')
    if (principalOrResp instanceof Response)
      return principalOrResp
    const uid = principalOrResp.uid

    const body = await readJsonBody(c, MAX_SHARED_META_BODY_BYTES, uid)
    if (body instanceof Response)
      return body
    if (!isPlainObject(body))
      return sendJsonError(c, 400, 'invalid_request', { message: '请求体必须是 JSON 对象' }, uid)

    let displayName: string
    let avatar: { provided: boolean, url: string | null }
    try {
      displayName = validateSharedDisplayName(body.displayName)
      avatar = validateOptionalSharedAvatarUrl(body.avatarUrl, {
        allowLoopbackHttp: options.allowLoopbackAvatarHttp,
      })
    }
    catch (error) {
      if (error instanceof MutationValidationError)
        return sendJsonError(c, error.status, error.code, { message: error.message }, uid)
      throw error
    }

    if (options.authStore?.findUserById) {
      try {
        const user = await options.authStore.findUserById(uid)
        if (user?.displayName?.trim())
          displayName = user.displayName.trim().slice(0, 80)
      }
      catch {
        // Ignore lookup error
      }
    }

    try {
      const result = await options.store.upsertSharedProfile(
        uid,
        displayName,
        nowIso(),
        { update: avatar.provided, url: avatar.url },
      )
      if (result.affectedUids.length > 0)
        options.eventHub?.publishSharedChange(result.affectedUids)
      c.header('Yunle-Todo-Subject', uid)
      c.header('Cache-Control', 'private, no-store')
      return c.json({
        displayName: result.displayName,
        avatarUrl: result.avatarUrl,
      }, 200)
    }
    catch (error) {
      const handled = handleStoreError(c, error, uid)
      if (handled)
        return handled
      throw error
    }
  })

  // GET /v1/shared-lists
  listRoutes.get('/', async (c) => {
    const principalOrResp = await requireAuth(c, 'todos:read')
    if (principalOrResp instanceof Response)
      return principalOrResp
    const uid = principalOrResp.uid

    try {
      const lists = await options.store.listSharedLists(uid)
      c.header('Yunle-Todo-Subject', uid)
      c.header('Cache-Control', 'private, no-store')
      return c.json({ lists }, 200)
    }
    catch (error) {
      const handled = handleStoreError(c, error, uid)
      if (handled)
        return handled
      throw error
    }
  })

  // POST /v1/shared-lists
  listRoutes.post('/', async (c) => {
    const principalOrResp = await requireAuth(c, 'todos:write')
    if (principalOrResp instanceof Response)
      return principalOrResp
    const uid = principalOrResp.uid

    const body = await readJsonBody(c, MAX_SHARED_META_BODY_BYTES, uid)
    if (body instanceof Response)
      return body
    if (!isPlainObject(body))
      return sendJsonError(c, 400, 'invalid_request', { message: '请求体必须是 JSON 对象' }, uid)

    let id: string
    let title: string
    let ownerDisplayName: string
    let ownerAvatar: { provided: boolean, url: string | null }
    try {
      id = body.id !== undefined
        ? validateSharedUuid(body.id, 'invalid_id', 'list.id')
        : crypto.randomUUID()
      title = validateSharedListTitle(body.title)
      ownerDisplayName = await resolveAuthoritativeDisplayName(uid, body.displayName)
      ownerAvatar = validateOptionalSharedAvatarUrl(body.avatarUrl, {
        allowLoopbackHttp: options.allowLoopbackAvatarHttp,
      })
    }
    catch (error) {
      if (error instanceof MutationValidationError)
        return sendJsonError(c, error.status, error.code, { message: error.message }, uid)
      throw error
    }

    try {
      const result = await options.store.createSharedList({
        id,
        ownerUid: uid,
        title,
        ownerDisplayName,
        ownerAvatarUrl: ownerAvatar.provided ? ownerAvatar.url : null,
        membershipInstanceId: crypto.randomUUID(),
        nowIso: nowIso(),
        limits: options.limits,
      })

      if (result.status === 'limit_reached') {
        const message = result.error === 'owned_list_limit_reached'
          ? `已达到可创建的共享清单上限（${options.limits.maxOwnedLists} 个）`
          : `已达到可参与的共享清单上限（${options.limits.maxJoinedLists} 个）`
        return sendJsonError(c, 409, result.error, { message }, uid)
      }
      if (result.status === 'conflict')
        return sendJsonError(c, 409, result.error, { message: '共享清单 ID 已被占用' }, uid)

      c.header('Yunle-Todo-Subject', uid)
      c.header('Cache-Control', 'private, no-store')
      return c.json({ list: result.list }, result.status === 'created'
        ? 201
        : 200)
    }
    catch (error) {
      const handled = handleStoreError(c, error, uid)
      if (handled)
        return handled
      throw error
    }
  })

  // PATCH /v1/shared-lists/:listId
  listRoutes.patch('/:listId', async (c) => {
    const principalOrResp = await requireAuth(c, 'todos:write')
    if (principalOrResp instanceof Response)
      return principalOrResp
    const uid = principalOrResp.uid

    let listId: string
    let patch: { title?: string, allowCollaboratorDelete?: boolean, groupTags?: string[] }
    const body = await readJsonBody(c, MAX_SHARED_META_BODY_BYTES, uid)
    if (body instanceof Response)
      return body

    try {
      listId = validateSharedUuid(c.req.param('listId'), 'invalid_list_id', 'listId')
      patch = validateSharedListPatchInput(body)
    }
    catch (error) {
      if (error instanceof MutationValidationError)
        return sendJsonError(c, error.status, error.code, { message: error.message }, uid)
      throw error
    }

    try {
      const result = await options.store.updateSharedList(uid, listId, patch, nowIso())
      if (result.status === 'forbidden') {
        const message = result.error === 'owner_required'
          ? '仅清单主人可以修改共享清单设置'
          : '你已不在该共享清单中'
        return sendJsonError(c, 403, result.error, { message }, uid)
      }
      options.eventHub?.publishSharedChange(result.notifyUids)
      c.header('Yunle-Todo-Subject', uid)
      c.header('Cache-Control', 'private, no-store')
      return c.json({ list: result.list }, 200)
    }
    catch (error) {
      const handled = handleStoreError(c, error, uid)
      if (handled)
        return handled
      throw error
    }
  })

  // POST /v1/shared-lists/:listId/tags/rename
  listRoutes.post('/:listId/tags/rename', async (c) => {
    const principalOrResp = await requireAuth(c, 'todos:write')
    if (principalOrResp instanceof Response)
      return principalOrResp
    const uid = principalOrResp.uid

    let listId: string
    let input: { fromTag: string, toTag: string }
    const body = await readJsonBody(c, MAX_SHARED_META_BODY_BYTES, uid)
    if (body instanceof Response)
      return body

    try {
      listId = validateSharedUuid(c.req.param('listId'), 'invalid_list_id', 'listId')
      input = validateSharedRenameTagInput(body)
    }
    catch (error) {
      if (error instanceof MutationValidationError)
        return sendJsonError(c, error.status, error.code, { message: error.message }, uid)
      throw error
    }

    try {
      const result = await options.store.renameSharedListTag(uid, listId, input, nowIso())
      if (result.status === 'forbidden')
        return sendJsonError(c, 403, 'not_a_member', { message: '你已不在该共享清单中' }, uid)
      if (result.status === 'error')
        return sendJsonError(c, 413, 'payload_too_large', { message: '部分待办重命名后将超过 32 KiB 体积限制，已取消本次变更' }, uid)
      if (result.status === 'conflict')
        return sendJsonError(c, 409, 'list_conflict', { message: '清单同时发生其他修改，请刷新后重试' }, uid)

      if (result.notifyUids.length > 0)
        options.eventHub?.publishSharedChange(result.notifyUids)

      c.header('Yunle-Todo-Subject', uid)
      c.header('Cache-Control', 'private, no-store')
      return c.json({
        list: result.list,
        updatedTaskCount: result.updatedTaskCount,
        listRevision: result.listRevision,
      }, 200)
    }
    catch (error) {
      const handled = handleStoreError(c, error, uid)
      if (handled)
        return handled
      throw error
    }
  })

  // DELETE /v1/shared-lists/:listId
  listRoutes.delete('/:listId', async (c) => {
    const principalOrResp = await requireAuth(c, 'todos:write')
    if (principalOrResp instanceof Response)
      return principalOrResp
    const uid = principalOrResp.uid

    let listId: string
    try {
      listId = validateSharedUuid(c.req.param('listId'), 'invalid_list_id', 'listId')
    }
    catch (error) {
      if (error instanceof MutationValidationError)
        return sendJsonError(c, error.status, error.code, { message: error.message }, uid)
      throw error
    }

    try {
      const result = await options.store.deleteSharedList(uid, listId, nowIso())
      if (result.status === 'forbidden') {
        const message = result.error === 'owner_required'
          ? '仅清单主人可以解散共享清单'
          : '你已不在该共享清单中'
        return sendJsonError(c, 403, result.error, { message }, uid)
      }
      options.eventHub?.publishSharedChange(result.notifyUids)
      c.header('Yunle-Todo-Subject', uid)
      c.header('Cache-Control', 'private, no-store')
      return c.json({ ok: true }, 200)
    }
    catch (error) {
      const handled = handleStoreError(c, error, uid)
      if (handled)
        return handled
      throw error
    }
  })

  // GET /v1/shared-lists/:listId/snapshot
  listRoutes.get('/:listId/snapshot', async (c) => {
    const principalOrResp = await requireAuth(c, 'todos:read')
    if (principalOrResp instanceof Response)
      return principalOrResp
    const uid = principalOrResp.uid

    let listId: string
    let knownRevision: string | null
    try {
      listId = validateSharedUuid(c.req.param('listId'), 'invalid_list_id', 'listId')
      knownRevision = parseKnownRevisionHeader(c.req.header('If-None-Match'), c.req.query('knownRevision'))
    }
    catch (error) {
      if (error instanceof MutationValidationError)
        return sendJsonError(c, error.status, error.code, { message: error.message }, uid)
      throw error
    }

    try {
      const result = await options.store.getSharedListSnapshot(uid, listId, knownRevision)
      if (result.status === 'forbidden')
        return sendJsonError(c, 403, 'not_a_member', { message: '你已不在该共享清单中' }, uid)

      c.header('Yunle-Todo-Subject', uid)
      c.header('Cache-Control', 'private, no-store')
      if (result.status === 'not_modified') {
        c.header('ETag', `"${result.listRevision}"`)
        return c.body(null, 304)
      }

      c.header('ETag', `"${result.snapshot.list.listRevision}"`)
      const { list, tasks } = result.snapshot
      const canDeleteAll = list.role === 'owner' || list.isAdmin || list.allowCollaboratorDelete
      return c.json({
        ...result.snapshot,
        tasks: tasks.map(task => ({
          ...task,
          canDelete: task.value !== null && (canDeleteAll || task.createdByUid === uid),
        })),
      }, 200)
    }
    catch (error) {
      const handled = handleStoreError(c, error, uid)
      if (handled)
        return handled
      throw error
    }
  })

  // POST /v1/shared-lists/:listId/mutations
  listRoutes.post('/:listId/mutations', async (c) => {
    const principalOrResp = await requireAuth(c, 'todos:write')
    if (principalOrResp instanceof Response)
      return principalOrResp
    const uid = principalOrResp.uid

    let listId: string
    try {
      listId = validateSharedUuid(c.req.param('listId'), 'invalid_list_id', 'listId')
    }
    catch (error) {
      if (error instanceof MutationValidationError)
        return sendJsonError(c, error.status, error.code, { message: error.message }, uid)
      throw error
    }

    const body = await readJsonBody(c, MAX_SHARED_MUTATION_BODY_BYTES, uid)
    if (body instanceof Response)
      return body

    let mutation
    try {
      mutation = await validateSharedMutationRequest(body)
    }
    catch (error) {
      if (error instanceof MutationValidationError)
        return sendJsonError(c, error.status, error.code, { message: error.message }, uid)
      throw error
    }

    try {
      const result = await options.store.applySharedTaskMutation({
        listId,
        actorUid: uid,
        membershipInstanceId: mutation.membershipInstanceId,
        mutationId: mutation.mutationId,
        taskId: mutation.taskId,
        expectedVersion: mutation.expectedVersion,
        value: mutation.value,
        requestHash: mutation.requestHash,
        nowIso: nowIso(),
        limits: options.limits,
      })

      if (result.status === 'forbidden') {
        const message = result.error === 'forbidden_delete'
          ? '仅清单主人、管理员或该待办的提出人可删除（拥有者可在共享设置中开启协作者删除权限）'
          : '你已不在该共享清单中'
        return sendJsonError(c, 403, result.error, { message }, uid)
      }

      if (result.status === 'conflict') {
        if (result.error === 'version_conflict') {
          return sendJsonError(c, 409, 'version_conflict', {
            message: '该待办已被协作者更新，请刷新后再试',
            task: result.task ?? null,
            ...(result.listRevision
              ? { listRevision: result.listRevision }
              : {}),
          }, uid)
        }
        return sendJsonError(c, 409, result.error, {
          message: result.error === 'membership_changed'
            ? '你的清单成员状态已变更，请刷新清单'
            : result.error === 'invalid_assignee'
              ? '指定的负责人不是当前活跃成员'
              : result.error === 'list_task_limit_reached'
                ? `当前共享清单待办数量已达到 ${options.limits.maxTasksPerList} 条上限`
                : 'mutationId 已被其他请求内容占用',
          ...(result.listRevision
            ? { listRevision: result.listRevision }
            : {}),
        }, uid)
      }

      if (result.notifyUids.length > 0)
        options.eventHub?.publishSharedChange(result.notifyUids)

      c.header('Yunle-Todo-Subject', uid)
      c.header('Cache-Control', 'private, no-store')
      return c.json({
        task: result.task,
        listRevision: result.listRevision,
      }, 200)
    }
    catch (error) {
      const handled = handleStoreError(c, error, uid)
      if (handled)
        return handled
      throw error
    }
  })

  // POST /v1/shared-lists/:listId/invites
  listRoutes.post('/:listId/invites', async (c) => {
    const principalOrResp = await requireAuth(c, 'todos:write')
    if (principalOrResp instanceof Response)
      return principalOrResp
    const uid = principalOrResp.uid

    const allowed = await checkRateLimit(`shared-invite-create:${uid}`, 20, 10 * 60_000)
    if (!allowed) {
      c.header('Retry-After', '60')
      return sendJsonError(c, 429, 'rate_limited', { message: '创建邀请链接过于频繁，请稍后再试' }, uid)
    }

    let listId: string
    const body = await readJsonBody(c, MAX_SHARED_META_BODY_BYTES, uid)
    if (body instanceof Response)
      return body

    let inviteInput: { expiresInHours: number, maxUses: number }
    try {
      listId = validateSharedUuid(c.req.param('listId'), 'invalid_list_id', 'listId')
      inviteInput = validateCreateInviteInput(body)
    }
    catch (error) {
      if (error instanceof MutationValidationError)
        return sendJsonError(c, error.status, error.code, { message: error.message }, uid)
      throw error
    }

    const token = generateToken(24)
    const tokenHash = await sha256Hex(token)
    const currentMs = nowMs()
    const expiresAt = new Date(currentMs + inviteInput.expiresInHours * 3_600_000).toISOString()

    try {
      const result = await options.store.createSharedInvite({
        listId,
        actorUid: uid,
        inviteId: crypto.randomUUID(),
        tokenHash,
        expiresAt,
        maxUses: inviteInput.maxUses,
        nowIso: new Date(currentMs).toISOString(),
        limits: options.limits,
      })

      if (result.status === 'forbidden') {
        const message = result.error === 'owner_required'
          ? '仅清单主人或管理员可以创建邀请链接'
          : '你已不在该共享清单中'
        return sendJsonError(c, 403, result.error, { message }, uid)
      }
      if (result.status === 'limit_reached') {
        return sendJsonError(c, 409, 'invite_limit_reached', {
          message: `有效邀请链接已达 ${options.limits.maxActiveInvitesPerList} 条上限，请先撤销旧链接`,
        }, uid)
      }

      c.header('Yunle-Todo-Subject', uid)
      c.header('Cache-Control', 'private, no-store')
      return c.json({
        invite: result.invite,
        token,
      }, 201)
    }
    catch (error) {
      const handled = handleStoreError(c, error, uid)
      if (handled)
        return handled
      throw error
    }
  })

  // GET /v1/shared-lists/:listId/invites
  listRoutes.get('/:listId/invites', async (c) => {
    const principalOrResp = await requireAuth(c, 'todos:read')
    if (principalOrResp instanceof Response)
      return principalOrResp
    const uid = principalOrResp.uid

    let listId: string
    try {
      listId = validateSharedUuid(c.req.param('listId'), 'invalid_list_id', 'listId')
    }
    catch (error) {
      if (error instanceof MutationValidationError)
        return sendJsonError(c, error.status, error.code, { message: error.message }, uid)
      throw error
    }

    try {
      const result = await options.store.listSharedInvites(uid, listId, nowIso())
      if (result.status === 'forbidden') {
        const message = result.error === 'owner_required'
          ? '仅清单主人或管理员可以查看邀请链接列表'
          : '你已不在该共享清单中'
        return sendJsonError(c, 403, result.error, { message }, uid)
      }

      c.header('Yunle-Todo-Subject', uid)
      c.header('Cache-Control', 'private, no-store')
      return c.json({ invites: result.invites }, 200)
    }
    catch (error) {
      const handled = handleStoreError(c, error, uid)
      if (handled)
        return handled
      throw error
    }
  })

  // POST /v1/shared-lists/:listId/tags/rename
  listRoutes.post('/:listId/tags/rename', async (c) => {
    const principalOrResp = await requireAuth(c, 'todos:write')
    if (principalOrResp instanceof Response)
      return principalOrResp
    const uid = principalOrResp.uid

    let listId: string
    let input: { fromTag: string, toTag: string }
    const body = await readJsonBody(c, MAX_SHARED_META_BODY_BYTES, uid)
    if (body instanceof Response)
      return body

    try {
      listId = validateSharedUuid(c.req.param('listId'), 'invalid_list_id', 'listId')
      input = validateSharedRenameTagInput(body)
    }
    catch (error) {
      if (error instanceof MutationValidationError)
        return sendJsonError(c, error.status, error.code, { message: error.message }, uid)
      throw error
    }

    try {
      const result = await options.store.renameSharedListTag(uid, listId, input, nowIso())
      if (result.status === 'forbidden')
        return sendJsonError(c, 403, 'not_a_member', { message: '你已不在该共享清单中' }, uid)
      if (result.status === 'error')
        return sendJsonError(c, 413, 'payload_too_large', { message: '部分待办重命名后将超过 32 KiB 体积限制，已取消本次变更' }, uid)
      if (result.status === 'conflict')
        return sendJsonError(c, 409, 'list_conflict', { message: '清单同时发生其他修改，请刷新后重试' }, uid)

      if (result.notifyUids.length > 0)
        options.eventHub?.publishSharedChange(result.notifyUids)

      c.header('Yunle-Todo-Subject', uid)
      c.header('Cache-Control', 'private, no-store')
      return c.json({
        list: result.list,
        updatedTaskCount: result.updatedTaskCount,
        listRevision: result.listRevision,
      }, 200)
    }
    catch (error) {
      const handled = handleStoreError(c, error, uid)
      if (handled)
        return handled
      throw error
    }
  })

  // DELETE /v1/shared-lists/:listId/invites/:inviteId
  listRoutes.delete('/:listId/invites/:inviteId', async (c) => {
    const principalOrResp = await requireAuth(c, 'todos:write')
    if (principalOrResp instanceof Response)
      return principalOrResp
    const uid = principalOrResp.uid

    let listId: string
    let inviteId: string
    try {
      listId = validateSharedUuid(c.req.param('listId'), 'invalid_list_id', 'listId')
      inviteId = validateSharedUuid(c.req.param('inviteId'), 'invalid_invite_id', 'inviteId')
    }
    catch (error) {
      if (error instanceof MutationValidationError)
        return sendJsonError(c, error.status, error.code, { message: error.message }, uid)
      throw error
    }

    try {
      const result = await options.store.revokeSharedInvite(uid, listId, inviteId, nowIso())
      if (result.status === 'forbidden') {
        const message = result.error === 'owner_required'
          ? '仅清单主人或管理员可以撤销邀请链接'
          : '你已不在该共享清单中'
        return sendJsonError(c, 403, result.error, { message }, uid)
      }
      if (result.status === 'not_found')
        return sendJsonError(c, 404, 'invite_not_found', { message: '邀请链接不存在' }, uid)

      c.header('Yunle-Todo-Subject', uid)
      c.header('Cache-Control', 'private, no-store')
      return c.json({ ok: true }, 200)
    }
    catch (error) {
      const handled = handleStoreError(c, error, uid)
      if (handled)
        return handled
      throw error
    }
  })

  // POST /v1/shared-lists/:listId/tags/rename
  listRoutes.post('/:listId/tags/rename', async (c) => {
    const principalOrResp = await requireAuth(c, 'todos:write')
    if (principalOrResp instanceof Response)
      return principalOrResp
    const uid = principalOrResp.uid

    let listId: string
    let input: { fromTag: string, toTag: string }
    const body = await readJsonBody(c, MAX_SHARED_META_BODY_BYTES, uid)
    if (body instanceof Response)
      return body

    try {
      listId = validateSharedUuid(c.req.param('listId'), 'invalid_list_id', 'listId')
      input = validateSharedRenameTagInput(body)
    }
    catch (error) {
      if (error instanceof MutationValidationError)
        return sendJsonError(c, error.status, error.code, { message: error.message }, uid)
      throw error
    }

    try {
      const result = await options.store.renameSharedListTag(uid, listId, input, nowIso())
      if (result.status === 'forbidden')
        return sendJsonError(c, 403, 'not_a_member', { message: '你已不在该共享清单中' }, uid)
      if (result.status === 'error')
        return sendJsonError(c, 413, 'payload_too_large', { message: '部分待办重命名后将超过 32 KiB 体积限制，已取消本次变更' }, uid)
      if (result.status === 'conflict')
        return sendJsonError(c, 409, 'list_conflict', { message: '清单同时发生其他修改，请刷新后重试' }, uid)

      if (result.notifyUids.length > 0)
        options.eventHub?.publishSharedChange(result.notifyUids)

      c.header('Yunle-Todo-Subject', uid)
      c.header('Cache-Control', 'private, no-store')
      return c.json({
        list: result.list,
        updatedTaskCount: result.updatedTaskCount,
        listRevision: result.listRevision,
      }, 200)
    }
    catch (error) {
      const handled = handleStoreError(c, error, uid)
      if (handled)
        return handled
      throw error
    }
  })

  // PATCH /v1/shared-lists/:listId/members/:targetUid
  listRoutes.patch('/:listId/members/:targetUid', async (c) => {
    const principalOrResp = await requireAuth(c, 'todos:write')
    if (principalOrResp instanceof Response)
      return principalOrResp
    const uid = principalOrResp.uid

    let listId: string
    try {
      listId = validateSharedUuid(c.req.param('listId'), 'invalid_list_id', 'listId')
    }
    catch (error) {
      if (error instanceof MutationValidationError)
        return sendJsonError(c, error.status, error.code, { message: error.message }, uid)
      throw error
    }

    const rawTarget = (c.req.param('targetUid') || '').trim()
    if (!rawTarget || rawTarget.length > 128)
      return sendJsonError(c, 400, 'invalid_target_uid', { message: '成员标识无效' }, uid)

    const body = await readJsonBody(c, MAX_SHARED_META_BODY_BYTES, uid)
    if (body instanceof Response)
      return body
    if (!body || typeof body !== 'object' || !('isAdmin' in body) || typeof body.isAdmin !== 'boolean'
      || !('listRevision' in body) || typeof body.listRevision !== 'string' || !/^\d{1,20}$/.test(body.listRevision)
      || rawTarget.includes('\0') || rawTarget === uid || rawTarget === 'me') {
      return sendJsonError(c, 400, 'invalid_admin_change', { message: '请选择其他有效成员和当前清单版本' }, uid)
    }
    try {
      const result = await options.store.setSharedAdmin(uid, listId, rawTarget, body.isAdmin, body.listRevision, nowIso())
      if (result.status !== 'ok') {
        if (result.status === 'forbidden')
          return sendJsonError(c, 403, 'owner_required', { message: '仅清单创建者可设置管理员' }, uid)
        return sendJsonError(c, 409, 'list_changed', { message: '清单已更新，请刷新后重试' }, uid)
      }
      options.eventHub?.publishSharedChange(result.notifyUids)
      c.header('Yunle-Todo-Subject', uid)
      c.header('Cache-Control', 'private, no-store')
      return c.json({ ok: true }, 200)
    }
    catch (error) {
      const handled = handleStoreError(c, error, uid)
      if (handled)
        return handled
      throw error
    }
  })

  // DELETE /v1/shared-lists/:listId/members/:targetUid
  listRoutes.delete('/:listId/members/:targetUid', async (c) => {
    const principalOrResp = await requireAuth(c, 'todos:write')
    if (principalOrResp instanceof Response)
      return principalOrResp
    const uid = principalOrResp.uid

    let listId: string
    try {
      listId = validateSharedUuid(c.req.param('listId'), 'invalid_list_id', 'listId')
    }
    catch (error) {
      if (error instanceof MutationValidationError)
        return sendJsonError(c, error.status, error.code, { message: error.message }, uid)
      throw error
    }

    const rawTarget = (c.req.param('targetUid') || '').trim()
    if (!rawTarget || rawTarget.length > 128)
      return sendJsonError(c, 400, 'invalid_target_uid', { message: '成员标识无效' }, uid)

    try {
      const result = await options.store.removeSharedMember(uid, listId, rawTarget, nowIso())
      if (result.status === 'forbidden') {
        const message = result.error === 'owner_required'
          ? '仅创建者可移除管理员，管理员可移除普通成员'
          : '你已不在该共享清单中'
        return sendJsonError(c, 403, result.error, { message }, uid)
      }
      if (result.status === 'bad_request')
        return sendJsonError(c, 400, result.error, { message: '清单主人不能直接退出，请改为解散清单' }, uid)
      if (result.status === 'not_found')
        return sendJsonError(c, 404, 'member_not_found', { message: '该成员不在当前清单中' }, uid)

      options.eventHub?.publishSharedChange(result.notifyUids)
      c.header('Yunle-Todo-Subject', uid)
      c.header('Cache-Control', 'private, no-store')
      return c.json({ ok: true }, 200)
    }
    catch (error) {
      const handled = handleStoreError(c, error, uid)
      if (handled)
        return handled
      throw error
    }
  })

  // POST /v1/shared-invites/preview
  inviteRoutes.post('/preview', async (c) => {
    const principalOrResp = await requireAuth(c, 'todos:read')
    if (principalOrResp instanceof Response)
      return principalOrResp
    const uid = principalOrResp.uid

    const allowed = await checkRateLimit(`shared-invite-preview:${uid}`, 20, 60_000)
    if (!allowed) {
      c.header('Retry-After', '60')
      return sendJsonError(c, 429, 'rate_limited', { message: '查询邀请信息过于频繁，请稍后再试' }, uid)
    }

    const body = await readJsonBody(c, MAX_SHARED_META_BODY_BYTES, uid)
    if (body instanceof Response)
      return body
    if (!isPlainObject(body))
      return sendJsonError(c, 400, 'invalid_request', { message: '请求体必须是 JSON 对象' }, uid)

    let token: string
    try {
      token = validateInviteToken(body.token)
    }
    catch (error) {
      if (error instanceof MutationValidationError)
        return sendJsonError(c, error.status, error.code, { message: error.message }, uid)
      throw error
    }

    try {
      const tokenHash = await sha256Hex(token)
      const result = await options.store.previewSharedInvite(
        uid,
        tokenHash,
        nowIso(),
        options.limits.maxMembersPerList,
      )
      if (result.status === 'error') {
        const status = result.error === 'invite_invalid'
          ? 404
          : 410
        const msg = result.error === 'invite_invalid'
          ? '邀请链接无效或清单已解散'
          : result.error === 'invite_revoked'
            ? '该邀请链接已被撤销'
            : result.error === 'invite_expired'
              ? '该邀请链接已过期'
              : '该邀请链接的使用次数已用完'
        return sendJsonError(c, status, result.error, { message: msg }, uid)
      }

      c.header('Yunle-Todo-Subject', uid)
      c.header('Cache-Control', 'private, no-store')
      return c.json(result.preview, 200)
    }
    catch (error) {
      const handled = handleStoreError(c, error, uid)
      if (handled)
        return handled
      throw error
    }
  })

  // POST /v1/shared-invites/join
  inviteRoutes.post('/join', async (c) => {
    const principalOrResp = await requireAuth(c, 'todos:write')
    if (principalOrResp instanceof Response)
      return principalOrResp
    const uid = principalOrResp.uid

    const allowed = await checkRateLimit(`shared-invite-join:${uid}`, 20, 60_000)
    if (!allowed) {
      c.header('Retry-After', '60')
      return sendJsonError(c, 429, 'rate_limited', { message: '加入操作过于频繁，请稍后再试' }, uid)
    }

    const body = await readJsonBody(c, MAX_SHARED_META_BODY_BYTES, uid)
    if (body instanceof Response)
      return body
    if (!isPlainObject(body))
      return sendJsonError(c, 400, 'invalid_request', { message: '请求体必须是 JSON 对象' }, uid)

    let token: string
    let displayName: string
    let avatar: { provided: boolean, url: string | null }
    try {
      token = validateInviteToken(body.token)
      displayName = await resolveAuthoritativeDisplayName(uid, body.displayName)
      avatar = validateOptionalSharedAvatarUrl(body.avatarUrl, {
        allowLoopbackHttp: options.allowLoopbackAvatarHttp,
      })
    }
    catch (error) {
      if (error instanceof MutationValidationError)
        return sendJsonError(c, error.status, error.code, { message: error.message }, uid)
      throw error
    }

    try {
      const tokenHash = await sha256Hex(token)
      const result = await options.store.joinSharedInvite({
        uid,
        tokenHash,
        displayName,
        avatarUrl: avatar.provided ? avatar.url : null,
        membershipInstanceId: crypto.randomUUID(),
        nowIso: nowIso(),
        limits: options.limits,
      })

      if (result.status === 'error') {
        if (result.error === 'invite_invalid')
          return sendJsonError(c, 404, 'invite_invalid', { message: '邀请链接无效或清单已解散' }, uid)
        if (result.error === 'invite_revoked' || result.error === 'invite_expired' || result.error === 'invite_exhausted') {
          const msg = result.error === 'invite_revoked'
            ? '该邀请链接已被撤销'
            : result.error === 'invite_expired'
              ? '该邀请链接已过期'
              : '该邀请链接的使用次数已用完'
          return sendJsonError(c, 410, result.error, { message: msg }, uid)
        }
        const msg = result.error === 'list_member_limit_reached'
          ? `该清单成员数已达 ${options.limits.maxMembersPerList} 人上限`
          : `你加入的共享清单已达 ${options.limits.maxJoinedLists} 个上限`
        return sendJsonError(c, 409, result.error, { message: msg }, uid)
      }

      if (result.notifyUids.length > 0)
        options.eventHub?.publishSharedChange(result.notifyUids)

      c.header('Yunle-Todo-Subject', uid)
      c.header('Cache-Control', 'private, no-store')
      return c.json({
        status: result.status,
        list: result.list,
      }, 200)
    }
    catch (error) {
      const handled = handleStoreError(c, error, uid)
      if (handled)
        return handled
      throw error
    }
  })

  return {
    listRoutes,
    inviteRoutes,
  }
}
