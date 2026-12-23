import type {
  SafeTaskUpdateSpec,
  SharedListSnapshot,
  SharedListSnapshotResult,
  SharedListSummary,
  SharedTaskChecklistItem,
  SharedTaskMutationInput,
  SharedTaskMutationResult,
  SharedTaskRecord,
  SharedTaskValue,
  StoredSession,
  TodoStatus,
} from './types.js'
import { randomUUID } from 'node:crypto'
import { YunleTodoError } from './types.js'
import {
  appendNote,
  assertSharedTaskPayloadLimit,
  assertUuid,
  deterministicUuid,
  isValidUuid,
  mergeLinkedResources,
  normalizeOrigin,
  normalizeTag,
  normalizeTags,
  validateChecklistItems,
} from './validation.js'

export interface YunleTodoClientOptions {
  apiOrigin: string
  getSession: (opts?: { forceRefresh?: boolean, staleAccessToken?: string }) => Promise<StoredSession>
  fetchImpl?: typeof fetch
  expectedUid?: string
}

interface ResolvedTaskUpdate {
  value: SharedTaskValue
  baseStatus: TodoStatus
  isSafeAdditive: boolean
  changedFields: Set<keyof SharedTaskValue>
  toggledSteps?: Map<string, boolean>
  addedSteps?: SharedTaskChecklistItem[]
  addedLinks?: Array<{ webUrl: string, displayName?: string }>
  addedTags?: string[]
  noteAppendText?: string
  statusTarget?: TodoStatus
}

function isAdditiveOnlySpec(spec: SafeTaskUpdateSpec): boolean {
  if (spec.title !== undefined)
    return false
  if (spec.noteReplace !== undefined)
    return false
  if (spec.dueDateTime !== undefined)
    return false
  if (spec.importance !== undefined)
    return false
  if (spec.assignUid !== undefined)
    return false
  if (spec.removeTags && spec.removeTags.length > 0)
    return false
  if (spec.removeStepIds && spec.removeStepIds.length > 0)
    return false
  return true
}

function applyUpdateSpec(base: SharedTaskValue, spec: SafeTaskUpdateSpec): ResolvedTaskUpdate {
  const next: SharedTaskValue = {
    ...base,
    ...(base.body
      ? {
          body: { ...base.body },
        }
      : {}),
    ...(base.dueDateTime
      ? {
          dueDateTime: { ...base.dueDateTime },
        }
      : {}),
    ...(base.checklistItems
      ? {
          checklistItems: base.checklistItems.map(item => ({ ...item })),
        }
      : {}),
    ...(base.linkedResources
      ? {
          linkedResources: base.linkedResources.map(item => ({ ...item })),
        }
      : {}),
    ...(base.tags
      ? {
          tags: [...base.tags],
        }
      : {}),
  }
  const changedFields = new Set<keyof SharedTaskValue>()

  if (spec.title !== undefined) {
    next.title = spec.title.trim()
    changedFields.add('title')
  }
  if (spec.status !== undefined) {
    next.status = spec.status
    changedFields.add('status')
  }
  if (spec.importance !== undefined) {
    next.importance = spec.importance
    changedFields.add('importance')
  }
  if (spec.noteReplace !== undefined) {
    next.body = { content: spec.noteReplace, contentType: 'text' }
    changedFields.add('body')
  }
  else if (spec.noteAppend !== undefined) {
    next.body = appendNote(next.body, spec.noteAppend)
    changedFields.add('body')
  }
  if (spec.dueDateTime !== undefined) {
    if (spec.dueDateTime === null)
      delete next.dueDateTime
    else
      next.dueDateTime = { ...spec.dueDateTime }
    changedFields.add('dueDateTime')
  }
  if (spec.assignUid !== undefined) {
    next.assigneeUid = spec.assignUid
    changedFields.add('assigneeUid')
  }

  let addedLinks: Array<{ webUrl: string, displayName?: string }> | undefined
  if (spec.addLinks && spec.addLinks.length > 0) {
    addedLinks = spec.addLinks
    next.linkedResources = mergeLinkedResources(next.linkedResources, spec.addLinks)
    changedFields.add('linkedResources')
  }

  let addedTags: string[] | undefined
  if ((spec.addTags && spec.addTags.length > 0) || (spec.removeTags && spec.removeTags.length > 0)) {
    const existing = next.tags
      ? [...next.tags]
      : []
    const removeSet = new Set((spec.removeTags ?? []).map(t => normalizeTag(t).toLowerCase()))
    const filtered = existing.filter(t => !removeSet.has(t.toLowerCase()))
    if (spec.addTags && spec.addTags.length > 0) {
      addedTags = spec.addTags.map(normalizeTag)
      filtered.push(...addedTags)
    }
    next.tags = normalizeTags(filtered)
    changedFields.add('tags')
  }

  let toggledSteps: Map<string, boolean> | undefined
  let addedSteps: SharedTaskChecklistItem[] | undefined
  if (
    (spec.addSteps && spec.addSteps.length > 0)
    || (spec.toggleSteps && spec.toggleSteps.length > 0)
    || (spec.removeStepIds && spec.removeStepIds.length > 0)
  ) {
    const items = next.checklistItems
      ? next.checklistItems.map(item => ({ ...item }))
      : []
    if (spec.toggleSteps && spec.toggleSteps.length > 0) {
      toggledSteps = new Map()
      for (const toggle of spec.toggleSteps) {
        const idx = items.findIndex(item => item.id === toggle.stepId)
        if (idx === -1)
          throw new YunleTodoError(404, 'step_not_found', `未找到子步骤: ${toggle.stepId}`)
        items[idx].isChecked = toggle.isChecked
        toggledSteps.set(toggle.stepId, toggle.isChecked)
      }
    }
    if (spec.removeStepIds && spec.removeStepIds.length > 0) {
      const removeSet = new Set(spec.removeStepIds)
      for (const id of removeSet) {
        if (!items.some(item => item.id === id))
          throw new YunleTodoError(404, 'step_not_found', `未找到子步骤: ${id}`)
      }
      next.checklistItems = items.filter(item => !removeSet.has(item.id))
    }
    else {
      next.checklistItems = items
    }
    if (spec.addSteps && spec.addSteps.length > 0) {
      addedSteps = spec.addSteps.map(displayName => ({
        id: randomUUID(),
        displayName: displayName.trim(),
        isChecked: false,
      }))
      next.checklistItems = [
        ...next.checklistItems,
        ...addedSteps,
      ]
    }
    next.checklistItems = validateChecklistItems(next.checklistItems)
    changedFields.add('checklistItems')
  }

  assertSharedTaskPayloadLimit(next)
  return {
    value: next,
    baseStatus: base.status,
    isSafeAdditive: isAdditiveOnlySpec(spec),
    changedFields,
    toggledSteps,
    addedSteps,
    addedLinks,
    addedTags,
    noteAppendText: spec.noteAppend,
    statusTarget: spec.status,
  }
}

function reapplySafeAdditiveOnLatest(
  latest: SharedTaskValue,
  resolved: ResolvedTaskUpdate,
): SharedTaskValue {
  const merged: SharedTaskValue = {
    ...latest,
    ...(latest.body
      ? {
          body: { ...latest.body },
        }
      : {}),
    ...(latest.dueDateTime
      ? {
          dueDateTime: { ...latest.dueDateTime },
        }
      : {}),
    ...(latest.checklistItems
      ? {
          checklistItems: latest.checklistItems.map(item => ({ ...item })),
        }
      : {}),
    ...(latest.linkedResources
      ? {
          linkedResources: latest.linkedResources.map(item => ({ ...item })),
        }
      : {}),
    ...(latest.tags
      ? {
          tags: [...latest.tags],
        }
      : {}),
  }

  if (resolved.statusTarget !== undefined) {
    if (latest.status !== resolved.baseStatus && latest.status !== resolved.statusTarget) {
      throw new YunleTodoError(
        409,
        'status_conflict',
        `协作者已将任务状态改为 ${latest.status}，已中止自动覆盖为 ${resolved.statusTarget}`,
      )
    }
    merged.status = resolved.statusTarget
  }
  if (resolved.noteAppendText !== undefined)
    merged.body = appendNote(merged.body, resolved.noteAppendText)
  if (resolved.addedLinks && resolved.addedLinks.length > 0)
    merged.linkedResources = mergeLinkedResources(merged.linkedResources, resolved.addedLinks)
  if (resolved.addedTags && resolved.addedTags.length > 0) {
    merged.tags = normalizeTags([
      ...(merged.tags ?? []),
      ...resolved.addedTags,
    ])
  }
  if (resolved.toggledSteps && resolved.toggledSteps.size > 0) {
    const items = merged.checklistItems
      ? [...merged.checklistItems]
      : []
    for (const [stepId, isChecked] of resolved.toggledSteps) {
      const idx = items.findIndex(item => item.id === stepId)
      if (idx === -1)
        throw new YunleTodoError(409, 'step_conflict', `协作者已删除子步骤 ${stepId}，已中止自动重试`)
      items[idx] = { ...items[idx], isChecked }
    }
    merged.checklistItems = items
  }
  if (resolved.addedSteps && resolved.addedSteps.length > 0) {
    const items = merged.checklistItems
      ? [...merged.checklistItems]
      : []
    for (const step of resolved.addedSteps) {
      if (!items.some(existing => existing.id === step.id))
        items.push({ ...step })
    }
    merged.checklistItems = validateChecklistItems(items)
  }

  assertSharedTaskPayloadLimit(merged)
  return merged
}

export function findTaskByIdOrPrefix(
  snapshot: SharedListSnapshot,
  idOrPrefix: string,
  options: { includeDeleted?: boolean } = {},
): SharedTaskRecord {
  const query = idOrPrefix.trim().toLowerCase()
  if (!query)
    throw new YunleTodoError(400, 'invalid_id', '请提供待办 ID 或 ID 前缀')
  const candidates = options.includeDeleted
    ? snapshot.tasks
    : snapshot.tasks.filter(task => task.value !== null && task.deletedAt === null)

  if (isValidUuid(query)) {
    const exact = candidates.find(task => task.id.toLowerCase() === query)
    if (!exact)
      throw new YunleTodoError(404, 'task_not_found', `未找到待办: ${idOrPrefix}`)
    return exact
  }

  const matches = candidates.filter(task => task.id.toLowerCase().startsWith(query))
  if (matches.length === 0)
    throw new YunleTodoError(404, 'task_not_found', `未找到匹配前缀 "${idOrPrefix}" 的待办`)
  if (matches.length > 1) {
    const list = matches.slice(0, 5).map(t => `${t.id.slice(0, 8)} (${t.value?.title ?? '已删除'})`).join(', ')
    throw new YunleTodoError(409, 'ambiguous_task_id', `前缀 "${idOrPrefix}" 匹配到多条待办，请提供更长前缀: ${list}`, {
      matches: matches.map(t => ({ id: t.id, title: t.value?.title ?? null })),
    })
  }
  return matches[0]
}

export function resolveStepId(task: SharedTaskRecord, stepIdOrIndex: string): string {
  const items = task.value?.checklistItems ?? []
  const raw = stepIdOrIndex.trim()
  if (!raw)
    throw new YunleTodoError(400, 'invalid_step', '请提供子步骤 ID 或序号')
  // Full UUID matches first, then unambiguous 1-based positional index, then ID prefix.
  if (isValidUuid(raw)) {
    const exactUuid = items.find(item => item.id.toLowerCase() === raw.toLowerCase())
    if (exactUuid)
      return exactUuid.id
  }
  if (/^[1-9]\d*$/.test(raw)) {
    const index = Number(raw) - 1
    if (index >= 0 && index < items.length)
      return items[index].id
    // Reject out-of-range positional indices instead of falling through to prefix matching.
    throw new YunleTodoError(404, 'step_not_found', `子步骤序号超出范围 (1-${items.length}): ${raw}`)
  }
  const matches = items.filter(item => item.id === raw || item.id.toLowerCase().startsWith(raw.toLowerCase()))
  if (matches.length === 1)
    return matches[0].id
  if (matches.length > 1)
    throw new YunleTodoError(409, 'ambiguous_step_id', `子步骤前缀 "${raw}" 匹配到多项`)
  throw new YunleTodoError(404, 'step_not_found', `未找到子步骤: ${raw}`)
}

export function filterTasksByTag(tasks: SharedTaskRecord[], tag: string): SharedTaskRecord[] {
  const target = normalizeTag(tag).toLowerCase()
  return tasks.filter(task => (task.value?.tags ?? []).some(t => normalizeTag(t).toLowerCase() === target))
}

export class YunleTodoClient {
  private readonly apiOrigin: string
  private readonly getSession: YunleTodoClientOptions['getSession']
  private readonly fetchImpl: typeof fetch
  private readonly expectedUid?: string

  constructor(options: YunleTodoClientOptions) {
    this.apiOrigin = normalizeOrigin(options.apiOrigin, 'apiOrigin')
    this.getSession = options.getSession
    this.fetchImpl = options.fetchImpl ?? fetch
    this.expectedUid = options.expectedUid
  }

  private assertSessionMatchesBoundary(session: StoredSession, context: string): void {
    if (this.expectedUid && session.uid !== this.expectedUid)
      throw new YunleTodoError(409, 'subject_mismatch', `${context}账号 (${session.uid}) 与预期账号 (${this.expectedUid}) 不一致`)
    const sessionApiOrigin = normalizeOrigin(session.apiOrigin, 'session.apiOrigin')
    if (sessionApiOrigin !== this.apiOrigin)
      throw new YunleTodoError(409, 'origin_mismatch', `${context}会话部署地址 (${sessionApiOrigin}) 与目标地址 (${this.apiOrigin}) 不一致`)
  }

  private async request(
    path: string,
    init: { method: string, body?: string, headers?: Record<string, string> },
  ): Promise<{ response: Response, session: StoredSession }> {
    let session = await this.getSession()
    this.assertSessionMatchesBoundary(session, '当前登录')

    const send = async (accessToken: string) => {
      return this.fetchImpl(`${this.apiOrigin}${path}`, {
        method: init.method,
        redirect: 'error',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${accessToken}`,
          ...init.headers,
        },
        body: init.body,
        signal: AbortSignal.timeout(20_000),
      })
    }

    let response = await send(session.accessToken)
    if (response.status === 401) {
      const stale = session.accessToken
      session = await this.getSession({ forceRefresh: true, staleAccessToken: stale })
      this.assertSessionMatchesBoundary(session, '刷新后')
      response = await send(session.accessToken)
    }

    const headerUid = response.headers.get('Yunle-Todo-Subject')?.trim()
    if (headerUid && headerUid !== session.uid)
      throw new YunleTodoError(409, 'subject_mismatch', `服务端返回主体 (${headerUid}) 与当前会话 (${session.uid}) 不一致`)

    return { response, session }
  }

  private async parseError(response: Response): Promise<YunleTodoError> {
    const body = await response.json().catch(() => null) as Record<string, unknown> | null
    const code = typeof body?.error === 'string'
      ? body.error
      : `http_${response.status}`
    const message = typeof body?.message === 'string'
      ? body.message
      : `请求失败 (${response.status}: ${code})`
    return new YunleTodoError(response.status, code, message, body ?? undefined)
  }

  async listSharedLists(): Promise<{ lists: SharedListSummary[], uid: string }> {
    const { response, session } = await this.request('/v1/shared-lists', { method: 'GET' })
    if (!response.ok)
      throw await this.parseError(response)
    const data = await response.json() as { lists: SharedListSummary[] }
    return { lists: data.lists, uid: session.uid }
  }

  async getSharedListSnapshot(listId: string, knownRevision?: string): Promise<SharedListSnapshotResult> {
    const id = assertUuid(listId, 'listId')
    const headers: Record<string, string> = {}
    if (knownRevision)
      headers['If-None-Match'] = `"${knownRevision}"`
    const { response } = await this.request(`/v1/shared-lists/${id}/snapshot`, {
      method: 'GET',
      headers,
    })
    if (response.status === 304) {
      const etag = response.headers.get('ETag')?.replace(/^W\//i, '').replace(/^"|"$/g, '') || knownRevision || ''
      return { modified: false, listRevision: etag }
    }
    if (!response.ok)
      throw await this.parseError(response)
    const snapshot = await response.json() as SharedListSnapshot
    return { modified: true, snapshot }
  }

  async mutateSharedTask(listId: string, input: SharedTaskMutationInput): Promise<SharedTaskMutationResult> {
    const id = assertUuid(listId, 'listId')
    if (input.value !== null)
      assertSharedTaskPayloadLimit(input.value)
    const payload = JSON.stringify({
      mutationId: assertUuid(input.mutationId, 'mutationId'),
      taskId: assertUuid(input.taskId, 'taskId'),
      membershipInstanceId: assertUuid(input.membershipInstanceId, 'membershipInstanceId'),
      expectedVersion: input.expectedVersion,
      value: input.value,
    })
    const { response } = await this.request(`/v1/shared-lists/${id}/mutations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
    })
    if (!response.ok)
      throw await this.parseError(response)
    return await response.json() as SharedTaskMutationResult
  }

  async createSharedTask(
    listId: string,
    value: SharedTaskValue,
    options: { taskId?: string, mutationId?: string } = {},
  ): Promise<SharedTaskMutationResult> {
    const snapResult = await this.getSharedListSnapshot(listId)
    if (!snapResult.modified)
      throw new YunleTodoError(500, 'unexpected_not_modified', '未能获取最新共享清单快照')
    const snapshot = snapResult.snapshot
    const mutationId = options.mutationId
      ? assertUuid(options.mutationId, 'mutationId')
      : randomUUID()
    const taskId = options.taskId
      ? assertUuid(options.taskId, 'taskId')
      : (options.mutationId
          ? deterministicUuid(`${mutationId}:task`)
          : randomUUID())
    assertSharedTaskPayloadLimit(value)
    return this.mutateSharedTask(listId, {
      mutationId,
      taskId,
      membershipInstanceId: snapshot.list.membershipInstanceId,
      expectedVersion: 0,
      value,
    })
  }

  async updateSharedTask(
    listId: string,
    idOrPrefix: string,
    spec: SafeTaskUpdateSpec,
    options: { baseSnapshot?: SharedListSnapshot } = {},
  ): Promise<SharedTaskMutationResult> {
    let snapshot = options.baseSnapshot
    if (!snapshot) {
      const snapResult = await this.getSharedListSnapshot(listId)
      if (!snapResult.modified)
        throw new YunleTodoError(500, 'unexpected_not_modified', '未能获取最新共享清单快照')
      snapshot = snapResult.snapshot
    }
    const target = findTaskByIdOrPrefix(snapshot, idOrPrefix)
    if (!target.value)
      throw new YunleTodoError(409, 'task_deleted', '目标待办已被删除')

    const resolved = applyUpdateSpec(target.value, spec)
    if (resolved.changedFields.size === 0)
      throw new YunleTodoError(400, 'no_changes', '未指定任何可更新的字段')
    const mutation: SharedTaskMutationInput = {
      mutationId: randomUUID(),
      taskId: target.id,
      membershipInstanceId: snapshot.list.membershipInstanceId,
      expectedVersion: target.version,
      value: resolved.value,
    }

    try {
      return await this.mutateSharedTask(listId, mutation)
    }
    catch (error) {
      if (!(error instanceof YunleTodoError) || error.status !== 409)
        throw error
      // Never auto-retry membership_changed (defeats removal/rejoin isolation).
      if (error.code === 'membership_changed')
        throw error
      if (error.code !== 'version_conflict')
        throw error
      if (!resolved.isSafeAdditive)
        throw error

      const serverTask = (error.details?.task ?? null) as SharedTaskRecord | null
      if (!serverTask || !serverTask.value || serverTask.deletedAt !== null)
        throw new YunleTodoError(409, 'task_deleted', '目标待办已被协作者删除，已中止重试')

      // Re-apply ONLY safe additive intent on latest server task with a NEW mutationId.
      const merged = reapplySafeAdditiveOnLatest(serverTask.value, resolved)
      return this.mutateSharedTask(listId, {
        mutationId: randomUUID(),
        taskId: target.id,
        membershipInstanceId: snapshot.list.membershipInstanceId,
        expectedVersion: serverTask.version,
        value: merged,
      })
    }
  }
}
