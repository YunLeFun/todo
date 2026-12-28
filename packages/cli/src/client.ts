import type { PersonalSyncCacheStore } from './storage.js'
import type {
  CreatedSharedInvite,
  PersonalListGroupRef,
  PersonalListRecord,
  PersonalListSummary,
  PersonalListValue,
  PersonalMutationInput,
  PersonalMutationResult,
  PersonalRecord,
  PersonalSnapshot,
  PersonalTaskAttachmentMeta,
  PersonalTaskChecklistItem,
  PersonalTaskRecord,
  PersonalTaskValue,
  SafeTaskUpdateSpec,
  SharedInviteSummary,
  SharedListSnapshot,
  SharedListSnapshotResult,
  SharedListSummary,
  SharedTaskChecklistItem,
  SharedTaskMutationInput,
  SharedTaskMutationResult,
  SharedTaskRecord,
  SharedTaskValue,
  StoredSession,
  SyncPageResponse,
  TodoStatus,
  TodoStreamEvent,
} from './types.js'
import { createHash, randomUUID } from 'node:crypto'
import {
  computeNextOccurrence,
  deterministicChecklistStepId,
  deterministicChildMutationId,
  deterministicNextTaskId,
  extractDateKey,
  formatLocalTimestampWithOffset,
  normalizeTaskReminders,
  parseDueDateInput,
  parseReminderDate,
  PRIMARY_REMINDER_ID,
  shiftTaskReminders,
} from './schedule.js'
import { atomicWriteBinaryFile } from './storage.js'
import { YunleTodoError } from './types.js'
import {
  appendNote,
  assertAttachmentId,
  assertPersonalListPayloadLimit,
  assertPersonalTaskPayloadLimit,
  assertSharedTaskPayloadLimit,
  assertUuid,
  deterministicUuid,
  formatLocalDateKey,
  isValidUuid,
  MAX_ATTACHMENT_DOWNLOAD_BYTES,
  mergeLinkedResources,
  normalizeOrigin,
  normalizePersonalTags,
  normalizeTag,
  normalizeTags,
  SHA256_HEX_RE,
  validateChecklistItems,
  validateDateKey,
  validateListTitle,
  validateStepDisplayName,
} from './validation.js'

export interface YunleTodoClientOptions {
  apiOrigin: string
  getSession: (opts?: { forceRefresh?: boolean, staleAccessToken?: string }) => Promise<StoredSession>
  fetchImpl?: typeof fetch
  expectedUid?: string
  personalSyncCache?: PersonalSyncCacheStore
  profileKey?: string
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
  if (spec.targetListId !== undefined)
    return false
  if (spec.myDayDate !== undefined)
    return false
  if (spec.requireExactVersion)
    return false
  if (spec.noteReplace !== undefined)
    return false
  if (spec.dueDateTime !== undefined)
    return false
  if (spec.reminderDateTime !== undefined)
    return false
  if (spec.additionalReminders !== undefined)
    return false
  if (spec.recurrence !== undefined)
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

function assertSharedTaskUpdateSpecSupported(spec: SafeTaskUpdateSpec): void {
  if (spec.targetListId !== undefined)
    throw new YunleTodoError(400, 'unsupported_for_shared', '共享待办暂不支持跨清单移动')
  if (spec.myDayDate !== undefined)
    throw new YunleTodoError(400, 'invalid_args', '共享待办不支持「我的一天」字段')
  if (spec.reminderDateTime !== undefined || spec.additionalReminders !== undefined || spec.recurrence !== undefined) {
    throw new YunleTodoError(
      400,
      'unsupported_shared_feature',
      '共享清单待办不支持提醒或重复规则字段',
    )
  }
}

function applyUpdateSpec(base: SharedTaskValue, spec: SafeTaskUpdateSpec): ResolvedTaskUpdate {
  assertSharedTaskUpdateSpecSupported(spec)
  if (spec.noteAppend !== undefined && spec.noteReplace !== undefined)
    throw new YunleTodoError(400, 'invalid_args', 'noteAppend 与 noteReplace 不能同时指定')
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
        if (!toggle.stepId)
          throw new YunleTodoError(400, 'invalid_step', '共享任务子步骤切换需要提供 stepId')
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
        displayName: validateStepDisplayName(displayName),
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

interface ResolvedPersonalTaskUpdate {
  value: PersonalTaskValue
  baseStatus: TodoStatus
  isSafeAdditive: boolean
  toggledSteps?: Map<string, boolean>
  addedSteps?: PersonalTaskChecklistItem[]
  addedLinks?: Array<{ webUrl: string, displayName?: string }>
  addedTags?: string[]
  noteAppendText?: string
  statusTarget?: TodoStatus
}

function isPersonalAdditiveOnlySpec(spec: SafeTaskUpdateSpec): boolean {
  if (!isAdditiveOnlySpec(spec))
    return false
  if (spec.removeStepIndices && spec.removeStepIndices.length > 0)
    return false
  if (spec.toggleSteps?.some(t => !t.stepId))
    return false
  return true
}

function clonePersonalTaskValue(base: PersonalTaskValue): PersonalTaskValue {
  const cloned = JSON.parse(JSON.stringify(base)) as PersonalTaskValue
  // Server preserves managed attachments on task updates and strips client-supplied attachments.
  delete cloned.attachments
  return cloned
}

function applyPersonalUpdateSpec(
  base: PersonalTaskValue,
  spec: SafeTaskUpdateSpec,
  nowIso = new Date().toISOString(),
  nowDate = new Date(),
): { resolved: ResolvedPersonalTaskUpdate, changedFields: number } {
  if (spec.assignUid !== undefined)
    throw new YunleTodoError(400, 'invalid_args', '个人待办不支持负责人字段')
  if (spec.noteAppend !== undefined && spec.noteReplace !== undefined)
    throw new YunleTodoError(400, 'invalid_args', 'noteAppend 与 noteReplace 不能同时指定')

  const next = clonePersonalTaskValue(base)
  let changedFields = 0

  if (spec.title !== undefined) {
    next.title = spec.title.trim()
    changedFields += 1
  }
  if (spec.status !== undefined) {
    next.status = spec.status
    if (spec.status === 'completed') {
      if (!next.completedDateTime?.dateTime) {
        const hasRecurrence = Boolean(spec.recurrence ?? next.recurrence)
        const hasDueDate = Boolean(spec.dueDateTime !== undefined
          ? spec.dueDateTime
          : next.dueDateTime?.dateTime)
        next.completedDateTime = (hasRecurrence && !hasDueDate)
          ? formatLocalTimestampWithOffset(nowDate)
          : { dateTime: nowIso, timeZone: 'UTC' }
      }
    }
    else {
      delete next.completedDateTime
    }
    changedFields += 1
  }
  if (spec.importance !== undefined) {
    next.importance = spec.importance
    changedFields += 1
  }
  if (spec.targetListId !== undefined) {
    if (spec.targetListId === null)
      delete next.listId
    else
      next.listId = assertUuid(spec.targetListId, 'targetListId')
    changedFields += 1
  }
  if (spec.myDayDate !== undefined) {
    if (spec.myDayDate === null)
      delete next.myDayDate
    else
      next.myDayDate = validateDateKey(spec.myDayDate, 'myDayDate')
    changedFields += 1
  }
  if (spec.noteReplace !== undefined) {
    next.body = { content: spec.noteReplace, contentType: 'text' }
    changedFields += 1
  }
  else if (spec.noteAppend !== undefined) {
    next.body = appendNote(next.body, spec.noteAppend)
    changedFields += 1
  }
  if (spec.dueDateTime !== undefined) {
    if (spec.dueDateTime === null)
      delete next.dueDateTime
    else
      next.dueDateTime = { ...spec.dueDateTime }
    changedFields += 1
  }
  if (spec.reminderDateTime !== undefined || spec.additionalReminders !== undefined) {
    if (spec.reminderDateTime === null) {
      delete next.isReminderOn
      delete next.reminderDateTime
      delete next.additionalReminders
    }
    else {
      const primarySource = spec.reminderDateTime !== undefined
        ? [
            { id: PRIMARY_REMINDER_ID, ...spec.reminderDateTime },
          ]
        : (base.reminderDateTime
            ? [
                { id: PRIMARY_REMINDER_ID, ...base.reminderDateTime },
              ]
            : [])
      const additionalSource = spec.additionalReminders !== undefined
        ? (spec.additionalReminders ?? [])
        : (base.additionalReminders ?? [])
      const normalized = normalizeTaskReminders([
        ...primarySource,
        ...additionalSource,
      ])
      if (normalized.isReminderOn && normalized.reminderDateTime) {
        next.isReminderOn = true
        next.reminderDateTime = normalized.reminderDateTime
        if (normalized.additionalReminders?.length)
          next.additionalReminders = normalized.additionalReminders
        else
          delete next.additionalReminders
      }
      else {
        delete next.isReminderOn
        delete next.reminderDateTime
        delete next.additionalReminders
      }
    }
    changedFields += 1
  }
  if (spec.recurrence !== undefined) {
    if (spec.recurrence === null)
      delete next.recurrence
    else
      next.recurrence = JSON.parse(JSON.stringify(spec.recurrence)) as typeof next.recurrence
    changedFields += 1
  }

  let addedLinks: Array<{ webUrl: string, displayName?: string }> | undefined
  if (spec.addLinks && spec.addLinks.length > 0) {
    addedLinks = spec.addLinks
    next.linkedResources = mergeLinkedResources(next.linkedResources, spec.addLinks)
    changedFields += 1
  }

  let addedTags: string[] | undefined
  if ((spec.addTags && spec.addTags.length > 0) || (spec.removeTags && spec.removeTags.length > 0)) {
    const existing = Array.isArray(next.tags)
      ? [...next.tags]
      : []
    const removeSet = new Set((spec.removeTags ?? []).map(t => normalizeTag(t).toLowerCase()))
    const filtered = existing.filter(t => !removeSet.has(normalizeTag(t).toLowerCase()))
    if (spec.addTags && spec.addTags.length > 0) {
      addedTags = normalizePersonalTags(spec.addTags)
      filtered.push(...addedTags)
    }
    next.tags = normalizePersonalTags(filtered)
    changedFields += 1
  }

  let toggledSteps: Map<string, boolean> | undefined
  let addedSteps: PersonalTaskChecklistItem[] | undefined
  if (
    (spec.addSteps && spec.addSteps.length > 0)
    || (spec.toggleSteps && spec.toggleSteps.length > 0)
    || (spec.removeStepIds && spec.removeStepIds.length > 0)
    || (spec.removeStepIndices && spec.removeStepIndices.length > 0)
  ) {
    const items = Array.isArray(next.checklistItems)
      ? next.checklistItems.map(item => ({ ...item }))
      : []
    if (spec.toggleSteps && spec.toggleSteps.length > 0) {
      for (const toggle of spec.toggleSteps) {
        let idx = -1
        if (toggle.stepId) {
          idx = items.findIndex(item => item.id === toggle.stepId)
          if (idx === -1)
            throw new YunleTodoError(404, 'step_not_found', `未找到子步骤: ${toggle.stepId}`)
          if (!toggledSteps)
            toggledSteps = new Map()
          toggledSteps.set(toggle.stepId, toggle.isChecked)
        }
        else if (toggle.stepIndex !== undefined) {
          idx = toggle.stepIndex
          if (idx < 0 || idx >= items.length)
            throw new YunleTodoError(404, 'step_not_found', `子步骤序号超出范围 (1-${items.length}): ${idx + 1}`)
        }
        else {
          throw new YunleTodoError(400, 'invalid_step', '请提供子步骤 ID 或序号')
        }
        items[idx].isChecked = toggle.isChecked
      }
    }

    const removeIndices = new Set<number>()
    if (spec.removeStepIds && spec.removeStepIds.length > 0) {
      for (const id of spec.removeStepIds) {
        const idx = items.findIndex(item => item.id === id)
        if (idx === -1)
          throw new YunleTodoError(404, 'step_not_found', `未找到子步骤: ${id}`)
        removeIndices.add(idx)
      }
    }
    if (spec.removeStepIndices && spec.removeStepIndices.length > 0) {
      for (const idx of spec.removeStepIndices) {
        if (idx < 0 || idx >= items.length)
          throw new YunleTodoError(404, 'step_not_found', `子步骤序号超出范围 (1-${items.length}): ${idx + 1}`)
        removeIndices.add(idx)
      }
    }
    next.checklistItems = removeIndices.size > 0
      ? items.filter((_, idx) => !removeIndices.has(idx))
      : items

    if (spec.addSteps && spec.addSteps.length > 0) {
      addedSteps = spec.addSteps.map(displayName => ({
        id: randomUUID(),
        displayName: validateStepDisplayName(displayName),
        isChecked: false,
      }))
      next.checklistItems = [
        ...next.checklistItems,
        ...addedSteps,
      ]
    }
    changedFields += 1
  }

  assertPersonalTaskPayloadLimit(next)
  return {
    changedFields,
    resolved: {
      value: next,
      baseStatus: base.status,
      isSafeAdditive: isPersonalAdditiveOnlySpec(spec),
      toggledSteps,
      addedSteps,
      addedLinks,
      addedTags,
      noteAppendText: spec.noteAppend,
      statusTarget: spec.status,
    },
  }
}

function reapplyPersonalSafeAdditiveOnLatest(
  latest: PersonalTaskValue,
  resolved: ResolvedPersonalTaskUpdate,
  nowIso = new Date().toISOString(),
  nowDate = new Date(),
): PersonalTaskValue {
  const merged = clonePersonalTaskValue(latest)

  if (resolved.statusTarget !== undefined) {
    if (latest.status !== resolved.baseStatus && latest.status !== resolved.statusTarget) {
      throw new YunleTodoError(
        409,
        'status_conflict',
        `任务状态已在其他端改为 ${latest.status}，已中止自动覆盖为 ${resolved.statusTarget}`,
      )
    }
    merged.status = resolved.statusTarget
    if (resolved.statusTarget === 'completed') {
      if (!merged.completedDateTime?.dateTime) {
        merged.completedDateTime = (Boolean(merged.recurrence) && !merged.dueDateTime?.dateTime)
          ? formatLocalTimestampWithOffset(nowDate)
          : { dateTime: nowIso, timeZone: 'UTC' }
      }
    }
    else {
      delete merged.completedDateTime
    }
  }
  if (resolved.noteAppendText !== undefined)
    merged.body = appendNote(merged.body, resolved.noteAppendText)
  if (resolved.addedLinks && resolved.addedLinks.length > 0)
    merged.linkedResources = mergeLinkedResources(merged.linkedResources, resolved.addedLinks)
  if (resolved.addedTags && resolved.addedTags.length > 0) {
    merged.tags = normalizePersonalTags([
      ...(Array.isArray(merged.tags)
        ? merged.tags
        : []),
      ...resolved.addedTags,
    ])
  }
  if (resolved.toggledSteps && resolved.toggledSteps.size > 0) {
    const items = Array.isArray(merged.checklistItems)
      ? merged.checklistItems.map(item => ({ ...item }))
      : []
    for (const [stepId, isChecked] of resolved.toggledSteps) {
      const idx = items.findIndex(item => item.id === stepId)
      if (idx === -1)
        throw new YunleTodoError(409, 'step_conflict', `子步骤 ${stepId} 已被删除，已中止自动重试`)
      items[idx] = { ...items[idx], isChecked }
    }
    merged.checklistItems = items
  }
  if (resolved.addedSteps && resolved.addedSteps.length > 0) {
    const items = Array.isArray(merged.checklistItems)
      ? merged.checklistItems.map(item => ({ ...item }))
      : []
    for (const step of resolved.addedSteps) {
      if (!step.id || !items.some(existing => existing.id === step.id))
        items.push({ ...step })
    }
    merged.checklistItems = items
  }

  assertPersonalTaskPayloadLimit(merged)
  return merged
}

function buildPersonalSnapshotFromRecords(records: PersonalRecord[]): PersonalSnapshot {
  const lists: PersonalListRecord[] = []
  const tasks: PersonalTaskRecord[] = []
  for (const record of records) {
    if (record.deletedAt !== null || record.value === null)
      continue
    if (record.kind === 'list')
      lists.push(record)
    else if (record.kind === 'task')
      tasks.push(record)
  }

  const listIds = new Set(lists.map(list => list.id))
  const listCounts = new Map<string, { active: number, completed: number }>()
  for (const list of lists)
    listCounts.set(list.id, { active: 0, completed: 0 })

  const inbox = { activeTaskCount: 0, completedTaskCount: 0 }
  for (const task of tasks) {
    const value = task.value
    if (!value)
      continue
    const isCompleted = value.status === 'completed'
    const listId = value.listId
    if (listId && listIds.has(listId)) {
      const counts = listCounts.get(listId)!
      if (isCompleted)
        counts.completed += 1
      else
        counts.active += 1
    }
    else {
      if (isCompleted)
        inbox.completedTaskCount += 1
      else
        inbox.activeTaskCount += 1
    }
  }

  const listSummaries: PersonalListSummary[] = lists.map((list) => {
    const counts = listCounts.get(list.id) ?? { active: 0, completed: 0 }
    return {
      id: list.id,
      title: list.value?.title ?? '',
      version: list.version,
      ...(list.value?.group
        ? {
            group: { ...list.value.group },
          }
        : {}),
      activeTaskCount: counts.active,
      completedTaskCount: counts.completed,
      updatedAt: list.updatedAt,
    }
  })

  return { lists, tasks, listSummaries, inbox }
}

export function findPersonalListByIdOrPrefix(
  snapshot: PersonalSnapshot,
  idOrPrefix: string,
): PersonalListRecord {
  const query = idOrPrefix.trim().toLowerCase()
  if (!query)
    throw new YunleTodoError(400, 'invalid_id', '请提供个人清单 ID 或 ID 前缀')
  const candidates = snapshot.lists.filter(list => list.value !== null && list.deletedAt === null)
  if (isValidUuid(query)) {
    const exact = candidates.find(list => list.id.toLowerCase() === query)
    if (!exact)
      throw new YunleTodoError(404, 'list_not_found', `未找到个人清单: ${idOrPrefix}`)
    return exact
  }
  const matches = candidates.filter(list => list.id.toLowerCase().startsWith(query))
  if (matches.length === 0)
    throw new YunleTodoError(404, 'list_not_found', `未找到匹配前缀 "${idOrPrefix}" 的个人清单`)
  if (matches.length > 1) {
    const listText = matches.slice(0, 5).map(l => `${l.id.slice(0, 8)} (${l.value?.title ?? '已删除'})`).join(', ')
    throw new YunleTodoError(409, 'ambiguous_list_id', `前缀 "${idOrPrefix}" 匹配到多个个人清单，请提供更长前缀: ${listText}`, {
      matches: matches.map(l => ({ id: l.id, title: l.value?.title ?? null })),
    })
  }
  return matches[0]
}

export function findPersonalTaskByIdOrPrefix(
  tasks: PersonalTaskRecord[],
  idOrPrefix: string,
): PersonalTaskRecord {
  const query = idOrPrefix.trim().toLowerCase()
  if (!query)
    throw new YunleTodoError(400, 'invalid_id', '请提供待办 ID 或 ID 前缀')
  const candidates = tasks.filter(task => task.value !== null && task.deletedAt === null)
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
    const listText = matches.slice(0, 5).map(t => `${t.id.slice(0, 8)} (${t.value?.title ?? '已删除'})`).join(', ')
    throw new YunleTodoError(409, 'ambiguous_task_id', `前缀 "${idOrPrefix}" 匹配到多条待办，请提供更长前缀: ${listText}`, {
      matches: matches.map(t => ({ id: t.id, title: t.value?.title ?? null })),
    })
  }
  return matches[0]
}

export function filterPersonalTasksByTag(tasks: PersonalTaskRecord[], tag: string): PersonalTaskRecord[] {
  const target = normalizeTag(tag).toLowerCase()
  return tasks.filter(task => (task.value?.tags ?? []).some(t => t.normalize('NFC').replace(/^[\s#＃]+/, '').trim().toLowerCase() === target))
}

export function resolvePersonalStepTarget(
  task: PersonalTaskRecord,
  stepIdOrIndex: string,
): { stepId?: string, stepIndex: number } {
  const items = task.value?.checklistItems ?? []
  const raw = stepIdOrIndex.trim()
  if (!raw)
    throw new YunleTodoError(400, 'invalid_step', '请提供子步骤 ID 或序号')

  if (isValidUuid(raw)) {
    const uuidMatches = items
      .map((item, index) => ({ item, index }))
      .filter(({ item }) => typeof item.id === 'string' && item.id.toLowerCase() === raw.toLowerCase())
    if (uuidMatches.length === 1)
      return { stepId: uuidMatches[0].item.id, stepIndex: uuidMatches[0].index }
    if (uuidMatches.length > 1)
      throw new YunleTodoError(409, 'ambiguous_step_id', `子步骤 ID "${raw}" 存在重复项，请使用 1 开始的子步骤序号`)
  }
  if (/^[1-9]\d*$/.test(raw)) {
    const index = Number(raw) - 1
    if (index >= 0 && index < items.length) {
      return {
        ...(items[index].id
          ? { stepId: items[index].id }
          : {}),
        stepIndex: index,
      }
    }
    throw new YunleTodoError(404, 'step_not_found', `子步骤序号超出范围 (1-${items.length}): ${raw}`)
  }
  const exactIdMatches = items
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => typeof item.id === 'string' && item.id === raw)
  if (exactIdMatches.length === 1)
    return { stepId: exactIdMatches[0].item.id, stepIndex: exactIdMatches[0].index }
  if (exactIdMatches.length > 1)
    throw new YunleTodoError(409, 'ambiguous_step_id', `子步骤 ID "${raw}" 存在重复项，请使用 1 开始的子步骤序号`)
  const matches = items
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => typeof item.id === 'string' && item.id.toLowerCase().startsWith(raw.toLowerCase()))
  if (matches.length === 1)
    return { stepId: matches[0].item.id, stepIndex: matches[0].index }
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
  private readonly personalSyncCache?: PersonalSyncCacheStore
  private readonly profileKey?: string

  constructor(options: YunleTodoClientOptions) {
    this.apiOrigin = normalizeOrigin(options.apiOrigin, 'apiOrigin')
    this.getSession = options.getSession
    this.fetchImpl = options.fetchImpl ?? fetch
    this.expectedUid = options.expectedUid
    this.personalSyncCache = options.personalSyncCache
    this.profileKey = options.profileKey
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
    options: { pinnedUid?: string } = {},
  ): Promise<{ response: Response, session: StoredSession }> {
    const assertPinned = (uid: string, stage: string) => {
      if (options.pinnedUid && uid !== options.pinnedUid)
        throw new YunleTodoError(409, 'subject_mismatch', `${stage}账号 (${uid}) 与原任务所属账号 (${options.pinnedUid}) 不一致`)
    }
    let session = await this.getSession()
    this.assertSessionMatchesBoundary(session, '当前登录')
    assertPinned(session.uid, '当前登录')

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
      assertPinned(session.uid, '刷新后')
      response = await send(session.accessToken)
    }

    const headerUid = response.headers.get('Yunle-Todo-Subject')?.trim()
    if (headerUid && headerUid !== session.uid)
      throw new YunleTodoError(409, 'subject_mismatch', `服务端返回主体 (${headerUid}) 与当前会话 (${session.uid}) 不一致`)
    if (headerUid)
      assertPinned(headerUid, '服务端返回')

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
    assertSharedTaskUpdateSpecSupported(spec)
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

  async createSharedList(
    title: string,
    options: { listId?: string, displayName?: string } = {},
  ): Promise<{ list: SharedListSummary }> {
    const cleanTitle = validateListTitle(title, 'shared')
    const payload: Record<string, unknown> = { title: cleanTitle }
    if (options.listId)
      payload.id = assertUuid(options.listId, 'listId')
    if (options.displayName?.trim())
      payload.displayName = options.displayName.trim()
    const { response } = await this.request('/v1/shared-lists', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
    if (!response.ok)
      throw await this.parseError(response)
    return await response.json() as { list: SharedListSummary }
  }

  async updateSharedList(
    listId: string,
    patch: { title?: string, allowCollaboratorDelete?: boolean, groupTags?: string[] },
  ): Promise<{ list: SharedListSummary }> {
    const id = assertUuid(listId, 'listId')
    const payload: Record<string, unknown> = {}
    if (patch.title !== undefined)
      payload.title = validateListTitle(patch.title, 'shared')
    if (patch.allowCollaboratorDelete !== undefined)
      payload.allowCollaboratorDelete = Boolean(patch.allowCollaboratorDelete)
    if (patch.groupTags !== undefined)
      payload.groupTags = patch.groupTags
    if (Object.keys(payload).length === 0)
      throw new YunleTodoError(400, 'no_changes', '未指定任何可更新的共享清单字段')
    const { response } = await this.request(`/v1/shared-lists/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
    if (!response.ok)
      throw await this.parseError(response)
    return await response.json() as { list: SharedListSummary }
  }

  async deleteSharedList(listId: string): Promise<{ ok: true }> {
    const id = assertUuid(listId, 'listId')
    const { response } = await this.request(`/v1/shared-lists/${id}`, {
      method: 'DELETE',
    })
    if (!response.ok)
      throw await this.parseError(response)
    return await response.json() as { ok: true }
  }

  async listSharedInvites(listId: string): Promise<{ invites: SharedInviteSummary[] }> {
    const id = assertUuid(listId, 'listId')
    const { response } = await this.request(`/v1/shared-lists/${id}/invites`, {
      method: 'GET',
    })
    if (!response.ok)
      throw await this.parseError(response)
    return await response.json() as { invites: SharedInviteSummary[] }
  }

  /**
   * Create a shared list invite link. Intentionally NEVER auto-retried on errors/timeouts
   * because each call mints a distinct random token (max 5 active invites per list).
   */
  async createSharedInvite(
    listId: string,
    options: { expiresInHours?: number, maxUses?: number } = {},
  ): Promise<CreatedSharedInvite> {
    const id = assertUuid(listId, 'listId')
    const payload: Record<string, number> = {}
    if (options.expiresInHours !== undefined) {
      if (!Number.isInteger(options.expiresInHours) || options.expiresInHours < 1 || options.expiresInHours > 720)
        throw new YunleTodoError(400, 'invalid_args', 'expiresInHours 必须是 1 到 720 之间的整数')
      payload.expiresInHours = options.expiresInHours
    }
    if (options.maxUses !== undefined) {
      if (!Number.isInteger(options.maxUses) || options.maxUses < 1 || options.maxUses > 50)
        throw new YunleTodoError(400, 'invalid_args', 'maxUses 必须是 1 到 50 之间的整数')
      payload.maxUses = options.maxUses
    }
    const { response } = await this.request(`/v1/shared-lists/${id}/invites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
    if (!response.ok)
      throw await this.parseError(response)
    return await response.json() as CreatedSharedInvite
  }

  async revokeSharedInvite(listId: string, inviteId: string): Promise<{ ok: true }> {
    const id = assertUuid(listId, 'listId')
    const invId = assertUuid(inviteId, 'inviteId')
    const { response } = await this.request(`/v1/shared-lists/${id}/invites/${invId}`, {
      method: 'DELETE',
    })
    if (!response.ok)
      throw await this.parseError(response)
    return await response.json() as { ok: true }
  }

  async deleteSharedTask(
    listId: string,
    idOrPrefix: string,
    options: { baseSnapshot?: SharedListSnapshot, mutationId?: string } = {},
  ): Promise<SharedTaskMutationResult & { deletedTask: SharedTaskRecord }> {
    let snapshot = options.baseSnapshot
    if (!snapshot) {
      const snapResult = await this.getSharedListSnapshot(listId)
      if (!snapResult.modified)
        throw new YunleTodoError(500, 'unexpected_not_modified', '未能获取最新共享清单快照')
      snapshot = snapResult.snapshot
    }
    const target = findTaskByIdOrPrefix(snapshot, idOrPrefix)
    if (!target.value || target.deletedAt !== null)
      throw new YunleTodoError(409, 'task_deleted', '目标待办已被删除')
    if (target.canDelete === false) {
      throw new YunleTodoError(
        403,
        'forbidden_delete',
        '仅清单主人、管理员或该待办的提出人可删除（拥有者可在共享设置中开启协作者删除权限）',
      )
    }
    const mutationId = options.mutationId
      ? assertUuid(options.mutationId, 'mutationId')
      : randomUUID()
    // Never auto-retry destructive deletes on 409 conflicts.
    const result = await this.mutateSharedTask(listId, {
      mutationId,
      taskId: target.id,
      membershipInstanceId: snapshot.list.membershipInstanceId,
      expectedVersion: target.version,
      value: null,
    })
    return { ...result, deletedTask: target }
  }

  private async syncPersonalRecordMapIncremental(
    pinnedUid?: string,
  ): Promise<{ recordMap: Map<string, PersonalRecord>, uid: string }> {
    const cache = this.personalSyncCache
    const profileKey = this.profileKey
    const session = await this.getSession()
    this.assertSessionMatchesBoundary(session, '当前登录')
    if (pinnedUid && session.uid !== pinnedUid)
      throw new YunleTodoError(409, 'subject_mismatch', `当前登录账号 (${session.uid}) 与原任务所属账号 (${pinnedUid}) 不一致`)

    const cached = (cache && profileKey)
      ? await cache.get(profileKey, session.uid, this.apiOrigin)
      : null
    const recordMap = new Map<string, PersonalRecord>()
    if (cached) {
      for (const [key, rec] of Object.entries(cached.records))
        recordMap.set(key.toLowerCase(), rec)
    }

    let cursor = cached?.cursor ?? '0'
    let uid = session.uid
    let deltaCount = 0
    while (true) {
      const syncResp = await this.request(
        `/v1/todos/sync?cursor=${encodeURIComponent(cursor)}&limit=100`,
        { method: 'GET' },
        { pinnedUid: pinnedUid ?? session.uid },
      )
      if (!syncResp.response.ok)
        throw await this.parseError(syncResp.response)
      uid = syncResp.session.uid
      const page = await syncResp.response.json() as SyncPageResponse
      for (const rec of page.records) {
        recordMap.set(rec.id.toLowerCase(), rec)
        deltaCount += 1
      }
      if (!page.hasMore) {
        cursor = page.cursor
        break
      }
      if (page.cursor === cursor)
        break
      cursor = page.cursor
    }

    if (cache && profileKey && (!cached || deltaCount > 0 || cursor !== cached.cursor)) {
      const recordsObj: Record<string, PersonalRecord> = {}
      for (const [key, rec] of recordMap)
        recordsObj[key] = rec
      await cache.set(profileKey, {
        uid,
        apiOrigin: this.apiOrigin,
        cursor,
        records: recordsObj,
        updatedAt: new Date().toISOString(),
      })
    }

    return { recordMap, uid }
  }

  async getPersonalSnapshot(): Promise<{ snapshot: PersonalSnapshot, uid: string }> {
    if (this.personalSyncCache && this.profileKey) {
      const { recordMap, uid } = await this.syncPersonalRecordMapIncremental()
      return {
        snapshot: buildPersonalSnapshotFromRecords([
          ...recordMap.values(),
        ]),
        uid,
      }
    }

    const { response, session } = await this.request('/v1/todos/export', { method: 'GET' })
    if (response.ok) {
      const data = await response.json() as { records: PersonalRecord[] }
      return {
        snapshot: buildPersonalSnapshotFromRecords(data.records),
        uid: session.uid,
      }
    }
    const err = await this.parseError(response)
    if (err.status !== 503 || err.code !== 'export_conflict')
      throw err

    // Fallback to paginated /v1/todos/sync when export hits transient snapshot conflict.
    const recordMap = new Map<string, PersonalRecord>()
    let cursor = '0'
    let uid = session.uid
    while (true) {
      const syncResp = await this.request(`/v1/todos/sync?cursor=${encodeURIComponent(cursor)}&limit=100`, {
        method: 'GET',
      })
      if (!syncResp.response.ok)
        throw await this.parseError(syncResp.response)
      uid = syncResp.session.uid
      const page = await syncResp.response.json() as SyncPageResponse
      for (const rec of page.records)
        recordMap.set(rec.id, rec)
      if (!page.hasMore)
        break
      cursor = page.cursor
    }
    return {
      snapshot: buildPersonalSnapshotFromRecords([
        ...recordMap.values(),
      ]),
      uid,
    }
  }

  private async getPersonalRecordMapIncludingDeleted(
    pinnedUid: string,
  ): Promise<Map<string, PersonalTaskRecord>> {
    if (this.personalSyncCache && this.profileKey) {
      const { recordMap } = await this.syncPersonalRecordMapIncremental(pinnedUid)
      const taskMap = new Map<string, PersonalTaskRecord>()
      for (const [key, rec] of recordMap) {
        if (rec.kind === 'task')
          taskMap.set(key, rec)
      }
      return taskMap
    }

    const recordMap = new Map<string, PersonalTaskRecord>()
    let cursor = '0'
    while (true) {
      const syncResp = await this.request(
        `/v1/todos/sync?cursor=${encodeURIComponent(cursor)}&limit=100`,
        { method: 'GET' },
        { pinnedUid },
      )
      if (!syncResp.response.ok)
        throw await this.parseError(syncResp.response)
      const page = await syncResp.response.json() as SyncPageResponse
      for (const rec of page.records) {
        if (rec.kind === 'task')
          recordMap.set(rec.id.toLowerCase(), rec)
      }
      if (!page.hasMore)
        break
      cursor = page.cursor
    }
    return recordMap
  }

  private async mutatePersonalRecordWithSession(
    input: PersonalMutationInput,
    options: { pinnedUid?: string } = {},
  ): Promise<{ result: PersonalMutationResult, uid: string }> {
    if (input.value !== null) {
      if (input.kind === 'list')
        assertPersonalListPayloadLimit(input.value as PersonalListValue)
      else
        assertPersonalTaskPayloadLimit(input.value as PersonalTaskValue)
    }
    const payload: Record<string, unknown> = {
      mutationId: assertUuid(input.mutationId, 'mutationId'),
      id: assertUuid(input.id, 'id'),
      kind: input.kind,
      version: input.version,
      value: input.value,
    }
    if (input.removeGroup)
      payload.removeGroup = true
    const { response, session } = await this.request(
      '/v1/todos/mutations',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
      { pinnedUid: options.pinnedUid },
    )
    if (!response.ok) {
      const err = await this.parseError(response)
      if (err.status === 409 && err.code === 'list_not_empty' && !err.details?.message) {
        throw new YunleTodoError(
          409,
          'list_not_empty',
          '该个人清单下仍有未删除的待办，请先移动或删除清单内的待办后再删除清单',
          err.details,
        )
      }
      throw err
    }
    const parsed = await response.json() as PersonalMutationResult
    if (this.personalSyncCache && this.profileKey && parsed.record) {
      await this.personalSyncCache.mergeRecord(
        this.profileKey,
        session.uid,
        this.apiOrigin,
        parsed.record,
      )
    }
    return {
      result: parsed,
      uid: session.uid,
    }
  }

  async mutatePersonalRecord(input: PersonalMutationInput): Promise<PersonalMutationResult> {
    const { result } = await this.mutatePersonalRecordWithSession(input)
    return result
  }

  async createPersonalList(
    title: string,
    options: { listId?: string, mutationId?: string, group?: PersonalListGroupRef } = {},
  ): Promise<{ record: PersonalListRecord }> {
    const cleanTitle = validateListTitle(title, 'personal')
    const mutationId = options.mutationId
      ? assertUuid(options.mutationId, 'mutationId')
      : randomUUID()
    const listId = options.listId
      ? assertUuid(options.listId, 'listId')
      : (options.mutationId
          ? deterministicUuid(`${mutationId}:list`)
          : randomUUID())
    const value: PersonalListValue = {
      title: cleanTitle,
      ...(options.group
        ? {
            group: { id: options.group.id, name: options.group.name },
          }
        : {}),
    }
    const result = await this.mutatePersonalRecord({
      mutationId,
      id: listId,
      kind: 'list',
      version: 0,
      value,
    })
    return { record: result.record as PersonalListRecord }
  }

  async updatePersonalList(
    idOrPrefix: string,
    patch: { title: string, group?: PersonalListGroupRef | null },
    options: { baseSnapshot?: PersonalSnapshot } = {},
  ): Promise<{ record: PersonalListRecord }> {
    const snapshot = options.baseSnapshot ?? (await this.getPersonalSnapshot()).snapshot
    const target = findPersonalListByIdOrPrefix(snapshot, idOrPrefix)
    if (!target.value || target.deletedAt !== null)
      throw new YunleTodoError(409, 'list_deleted', '目标个人清单已被删除')
    const cleanTitle = validateListTitle(patch.title, 'personal')
    const nextValue: PersonalListValue = { title: cleanTitle }
    // Preserve group when omitted because todo-cli is treated as a native client (not todo-web).
    if (patch.group === undefined) {
      if (target.value.group)
        nextValue.group = { ...target.value.group }
    }
    else if (patch.group !== null) {
      nextValue.group = { id: patch.group.id, name: patch.group.name }
    }
    const result = await this.mutatePersonalRecord({
      mutationId: randomUUID(),
      id: target.id,
      kind: 'list',
      version: target.version,
      value: nextValue,
    })
    return { record: result.record as PersonalListRecord }
  }

  async deletePersonalList(
    idOrPrefix: string,
    options: { baseSnapshot?: PersonalSnapshot, mutationId?: string } = {},
  ): Promise<{ record: PersonalListRecord, deletedList: PersonalListRecord }> {
    const snapshot = options.baseSnapshot ?? (await this.getPersonalSnapshot()).snapshot
    const target = findPersonalListByIdOrPrefix(snapshot, idOrPrefix)
    if (!target.value || target.deletedAt !== null)
      throw new YunleTodoError(409, 'list_deleted', '目标个人清单已被删除')
    const mutationId = options.mutationId
      ? assertUuid(options.mutationId, 'mutationId')
      : randomUUID()
    // Never auto-retry destructive deletes on 409 conflicts.
    const result = await this.mutatePersonalRecord({
      mutationId,
      id: target.id,
      kind: 'list',
      version: target.version,
      value: null,
    })
    return { record: result.record as PersonalListRecord, deletedList: target }
  }

  async createPersonalTask(
    value: PersonalTaskValue,
    options: { taskId?: string, mutationId?: string } = {},
  ): Promise<{ record: PersonalTaskRecord }> {
    const mutationId = options.mutationId
      ? assertUuid(options.mutationId, 'mutationId')
      : randomUUID()
    const taskId = options.taskId
      ? assertUuid(options.taskId, 'taskId')
      : (options.mutationId
          ? deterministicUuid(`${mutationId}:task`)
          : randomUUID())
    const cleanValue = clonePersonalTaskValue(value)
    assertPersonalTaskPayloadLimit(cleanValue)
    const result = await this.mutatePersonalRecord({
      mutationId,
      id: taskId,
      kind: 'task',
      version: 0,
      value: cleanValue,
    })
    return { record: result.record as PersonalTaskRecord }
  }

  private async spawnNextRecurringPersonalTask(input: {
    parentId: string
    parentVersion: number
    completedValue: PersonalTaskValue
    pinnedUid: string
    todayKey: string
    isRecovery: boolean
    preloadedRecordMap?: Map<string, PersonalTaskRecord>
  }): Promise<{ record: PersonalTaskRecord, created: boolean } | undefined> {
    if (!input.completedValue.recurrence)
      return undefined

    const currentDueKey = extractDateKey(input.completedValue.dueDateTime?.dateTime) ?? null
    // Read the embedded local completion date prefix directly (offset-qualified on CLI completions)
    // so undated recurrence anchors match local day while remaining invariant across retry host timezones.
    const fallbackTodayKey = currentDueKey
      ?? extractDateKey(input.completedValue.completedDateTime?.dateTime)
      ?? input.todayKey
    const nextOcc = computeNextOccurrence(currentDueKey, input.completedValue.recurrence, fallbackTodayKey)
    if (!nextOcc)
      return undefined

    const childValue = clonePersonalTaskValue(input.completedValue)
    if ('categories' in childValue) {
      if (childValue.tags === undefined && Array.isArray((childValue as Record<string, unknown>).categories)) {
        const legacyTags = normalizePersonalTags(
          ((childValue as Record<string, unknown>).categories as unknown[])
            .filter((item): item is string => typeof item === 'string' && item.trim().length > 0),
        )
        if (legacyTags.length > 0)
          childValue.tags = legacyTags
      }
      delete (childValue as Record<string, unknown>).categories
    }
    childValue.status = 'notStarted'
    delete childValue.completedDateTime
    delete childValue.myDayDate
    childValue.dueDateTime = parseDueDateInput(nextOcc.dueDateKey)
    childValue.recurrence = nextOcc.nextRecurrence

    const shifted = shiftTaskReminders(input.completedValue, currentDueKey, nextOcc.dueDateKey)
    if (shifted.isReminderOn && shifted.reminderDateTime) {
      childValue.reminderDateTime = shifted.reminderDateTime
      childValue.isReminderOn = true
      if (shifted.additionalReminders?.length)
        childValue.additionalReminders = shifted.additionalReminders
      else
        delete childValue.additionalReminders
    }
    else {
      delete childValue.reminderDateTime
      delete childValue.isReminderOn
      delete childValue.additionalReminders
    }

    if (Array.isArray(input.completedValue.checklistItems) && input.completedValue.checklistItems.length > 0) {
      const validSteps = input.completedValue.checklistItems.filter(
        item => typeof item?.displayName === 'string' && item.displayName.trim().length > 0,
      )
      if (validSteps.length > 0) {
        childValue.checklistItems = validSteps.map((item, idx) => ({
          id: deterministicChecklistStepId(input.parentId, nextOcc.dueDateKey, idx),
          displayName: item.displayName.trim(),
          isChecked: false,
        }))
      }
      else {
        delete childValue.checklistItems
      }
    }

    assertPersonalTaskPayloadLimit(childValue)

    const recordMap = input.preloadedRecordMap
      ?? await this.getPersonalRecordMapIncludingDeleted(input.pinnedUid)
    const latestParent = recordMap.get(input.parentId.toLowerCase())
    if (
      !latestParent
      || latestParent.deletedAt !== null
      || !latestParent.value
      || latestParent.value.status !== 'completed'
      || !latestParent.value.recurrence
      || latestParent.version !== input.parentVersion
    ) {
      throw new YunleTodoError(
        409,
        'parent_changed',
        '父待办已在其他端变更或删除，已中止生成下一期重复待办',
      )
    }

    const completedAtMs = parseReminderDate(input.completedValue.completedDateTime)?.getTime() ?? Number.NaN
    let sawDeletedAfterCompletion = false

    for (let attempt = 0; attempt < 64; attempt += 1) {
      const candidateId = deterministicNextTaskId(input.parentId, nextOcc.dueDateKey, attempt)
      const existing = recordMap.get(candidateId.toLowerCase())
      if (existing) {
        if (existing.deletedAt === null && existing.value !== null)
          return { record: existing, created: false }
        const deletedAtMs = existing.deletedAt
          ? Date.parse(existing.deletedAt)
          : Number.NaN
        // Ignore tombstones that predate the current completion so retry can resume the newer attempt.
        const predatesCompletion = Number.isFinite(completedAtMs)
          && Number.isFinite(deletedAtMs)
          && deletedAtMs < completedAtMs
        if (!predatesCompletion)
          sawDeletedAfterCompletion = true
        continue
      }

      if (input.isRecovery && sawDeletedAfterCompletion)
        return undefined

      const mutationId = deterministicChildMutationId(input.pinnedUid, input.parentId, nextOcc.dueDateKey, attempt)
      try {
        const { result: created } = await this.mutatePersonalRecordWithSession(
          {
            mutationId,
            id: candidateId,
            kind: 'task',
            version: 0,
            value: childValue,
          },
          { pinnedUid: input.pinnedUid },
        )
        const createdTask = created.record as PersonalTaskRecord
        if (createdTask.deletedAt === null && createdTask.value !== null)
          return { record: createdTask, created: true }
        sawDeletedAfterCompletion = true
        continue
      }
      catch (error) {
        if (error instanceof YunleTodoError && error.status === 409 && error.code === 'version_conflict') {
          const serverRecord = (error.details?.record ?? null) as PersonalTaskRecord | null
          if (serverRecord && serverRecord.deletedAt === null && serverRecord.value !== null)
            return { record: serverRecord, created: false }
          if (serverRecord) {
            sawDeletedAfterCompletion = true
            continue
          }
        }
        if (error instanceof YunleTodoError && error.status === 409 && error.code === 'mutation_reused') {
          // Reconcile concurrent child creation with different checklist IDs before failing.
          const reconciledMap = await this.getPersonalRecordMapIncludingDeleted(input.pinnedUid)
          const reconciled = reconciledMap.get(candidateId.toLowerCase())
          if (reconciled) {
            if (reconciled.deletedAt === null && reconciled.value !== null)
              return { record: reconciled, created: false }
            const deletedAtMs = reconciled.deletedAt
              ? Date.parse(reconciled.deletedAt)
              : Number.NaN
            const predatesCompletion = Number.isFinite(completedAtMs)
              && Number.isFinite(deletedAtMs)
              && deletedAtMs < completedAtMs
            if (!predatesCompletion)
              sawDeletedAfterCompletion = true
            continue
          }
        }
        throw error
      }
    }

    return undefined
  }

  async updatePersonalTask(
    idOrPrefix: string,
    spec: SafeTaskUpdateSpec,
    options: {
      baseSnapshot?: PersonalSnapshot
      scopedTasks?: PersonalTaskRecord[]
      allTasks?: PersonalTaskRecord[]
      uid?: string
      todayKey?: string
    } = {},
  ): Promise<{ record: PersonalTaskRecord, nextOccurrence?: PersonalTaskRecord, nextOccurrenceCreated?: boolean }> {
    const fetchedSnapshot = (!options.scopedTasks && !options.baseSnapshot)
      ? await this.getPersonalSnapshot()
      : undefined
    const tasks = options.scopedTasks ?? (options.baseSnapshot ?? fetchedSnapshot!.snapshot).tasks
    const target = findPersonalTaskByIdOrPrefix(tasks, idOrPrefix)
    if (!target.value || target.deletedAt !== null)
      throw new YunleTodoError(409, 'task_deleted', '目标待办已被删除')

    const now = new Date()
    const nowIso = now.toISOString()
    const todayKey = options.todayKey ?? formatLocalDateKey(now)
    const initialPinnedUid = options.uid ?? fetchedSnapshot?.uid
    const { resolved, changedFields } = applyPersonalUpdateSpec(target.value, spec, nowIso, now)
    if (changedFields === 0)
      throw new YunleTodoError(400, 'no_changes', '未指定任何可更新的字段')

    let updatedRecord: PersonalTaskRecord
    let parentUid: string
    let preloadedRecordMap: Map<string, PersonalTaskRecord> | undefined
    const previousStatus = target.value.status
    let resolvedPreviousStatus = previousStatus
    let sawConcurrentCompleted = false
    const isUnchangedCompletedRecovery = previousStatus === 'completed'
      && spec.status === 'completed'
      && Boolean(target.value.recurrence)
      && JSON.stringify(resolved.value) === JSON.stringify(clonePersonalTaskValue(target.value))

    if (isUnchangedCompletedRecovery) {
      updatedRecord = target
      const session = await this.getSession()
      this.assertSessionMatchesBoundary(session, '当前登录')
      if (initialPinnedUid) {
        if (session.uid !== initialPinnedUid)
          throw new YunleTodoError(409, 'subject_mismatch', `当前登录账号 (${session.uid}) 与原任务所属账号 (${initialPinnedUid}) 不一致`)
        parentUid = initialPinnedUid
      }
      else {
        const verifiedMap = await this.getPersonalRecordMapIncludingDeleted(session.uid)
        const verifiedParent = verifiedMap.get(target.id.toLowerCase())
        if (!verifiedParent || verifiedParent.deletedAt !== null || !verifiedParent.value)
          throw new YunleTodoError(409, 'subject_mismatch', '无法在当前账号下确认该已完成的父待办，已中止恢复')
        if (verifiedParent.version !== target.version || verifiedParent.value.status !== 'completed')
          throw new YunleTodoError(409, 'version_conflict', '父待办状态已变更，请刷新后重试')
        updatedRecord = verifiedParent
        parentUid = session.uid
        preloadedRecordMap = verifiedMap
      }
    }
    else {
      try {
        const { result, uid } = await this.mutatePersonalRecordWithSession(
          {
            mutationId: randomUUID(),
            id: target.id,
            kind: 'task',
            version: target.version,
            value: resolved.value,
          },
          { pinnedUid: initialPinnedUid },
        )
        updatedRecord = result.record as PersonalTaskRecord
        parentUid = uid
      }
      catch (error) {
        if (!(error instanceof YunleTodoError) || error.status !== 409)
          throw error
        if (error.code !== 'version_conflict' || !resolved.isSafeAdditive)
          throw error

        const serverRecord = (error.details?.record ?? null) as PersonalTaskRecord | null
        if (!serverRecord || !serverRecord.value || serverRecord.deletedAt !== null)
          throw new YunleTodoError(409, 'task_deleted', '目标待办已被删除，已中止重试')

        resolvedPreviousStatus = serverRecord.value.status
        if (previousStatus !== 'completed' && resolvedPreviousStatus === 'completed' && spec.status === 'completed')
          sawConcurrentCompleted = true
        const isConcurrentCompletedNoop = resolvedPreviousStatus === 'completed'
          && spec.status === 'completed'
          && resolved.noteAppendText === undefined
          && !(resolved.addedLinks && resolved.addedLinks.length > 0)
          && !(resolved.addedTags && resolved.addedTags.length > 0)
          && !(resolved.toggledSteps && resolved.toggledSteps.size > 0)
          && !(resolved.addedSteps && resolved.addedSteps.length > 0)
        if (isConcurrentCompletedNoop) {
          // Concurrent done already completed the parent; recover successor without bumping parent version.
          updatedRecord = serverRecord
          if (initialPinnedUid) {
            parentUid = initialPinnedUid
          }
          else {
            const session = await this.getSession()
            this.assertSessionMatchesBoundary(session, '当前登录')
            parentUid = session.uid
          }
        }
        else {
          const merged = reapplyPersonalSafeAdditiveOnLatest(serverRecord.value, resolved, nowIso, now)
          const { result, uid } = await this.mutatePersonalRecordWithSession(
            {
              mutationId: randomUUID(),
              id: target.id,
              kind: 'task',
              version: serverRecord.version,
              value: merged,
            },
            { pinnedUid: initialPinnedUid },
          )
          updatedRecord = result.record as PersonalTaskRecord
          parentUid = uid
        }
      }
    }

    let spawned: { record: PersonalTaskRecord, created: boolean } | undefined
    const shouldEnsureSuccessor = updatedRecord.value?.status === 'completed'
      && Boolean(updatedRecord.value.recurrence)
      && (resolvedPreviousStatus !== 'completed' || isUnchangedCompletedRecovery || sawConcurrentCompleted)
    if (shouldEnsureSuccessor && updatedRecord.value) {
      try {
        spawned = await this.spawnNextRecurringPersonalTask({
          parentId: updatedRecord.id,
          parentVersion: updatedRecord.version,
          completedValue: updatedRecord.value,
          pinnedUid: parentUid,
          todayKey,
          isRecovery: resolvedPreviousStatus === 'completed',
          preloadedRecordMap,
        })
      }
      catch (error) {
        if (error instanceof YunleTodoError) {
          throw new YunleTodoError(
            error.status,
            error.code,
            `父待办已标记完成 (v${updatedRecord.version})，但生成下一期重复待办失败：${error.message}。修复后可再次执行 ylf-todo done 恢复。`,
            {
              ...error.details,
              parentUpdated: true,
              parentId: updatedRecord.id,
              parentVersion: updatedRecord.version,
            },
          )
        }
        const message = error instanceof Error
          ? error.message
          : String(error)
        throw new YunleTodoError(
          502,
          'successor_creation_failed',
          `父待办已标记完成 (v${updatedRecord.version})，但生成下一期重复待办失败：${message}。修复后可再次执行 ylf-todo done 恢复。`,
          {
            parentUpdated: true,
            parentId: updatedRecord.id,
            parentVersion: updatedRecord.version,
          },
        )
      }
    }

    return {
      record: updatedRecord,
      ...(spawned
        ? { nextOccurrence: spawned.record, nextOccurrenceCreated: spawned.created }
        : {}),
    }
  }

  /**
   * Subscribe to the foreground SSE change stream at `GET /v1/todos/events`.
   * Retries once with a refreshed token on HTTP 401 and resolves cleanly on EOF or abort.
   */
  async watchEvents(options: {
    signal?: AbortSignal
    onEvent?: (event: TodoStreamEvent) => void
  } = {}): Promise<void> {
    let session = await this.getSession()
    this.assertSessionMatchesBoundary(session, '当前登录')

    const send = (accessToken: string) =>
      this.fetchImpl(`${this.apiOrigin}/v1/todos/events`, {
        method: 'GET',
        redirect: 'error',
        headers: {
          Accept: 'text/event-stream',
          Authorization: `Bearer ${accessToken}`,
        },
        signal: options.signal,
      })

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

    if (!response.ok)
      throw await this.parseError(response)
    if (!response.body)
      throw new YunleTodoError(502, 'empty_event_stream', '服务端未返回事件流正文')

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''

    const emitFrame = (rawFrame: string) => {
      const lines = rawFrame.split(/\r?\n/)
      let eventName = ''
      const dataLines: string[] = []
      for (const line of lines) {
        if (!line || line.startsWith(':'))
          continue
        if (line.startsWith('event:')) {
          eventName = line.slice(6).trim()
        }
        else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart())
        }
      }
      if (!eventName && dataLines.length === 0)
        return
      const dataRaw = dataLines.join('\n')
      let parsed: Record<string, unknown> = {}
      if (dataRaw) {
        try {
          const json: unknown = JSON.parse(dataRaw)
          if (json && typeof json === 'object' && !Array.isArray(json))
            parsed = json as Record<string, unknown>
        }
        catch {
          parsed = { data: dataRaw }
        }
      }
      const eventType = eventName || (typeof parsed.type === 'string'
        ? parsed.type
        : 'message')
      options.onEvent?.({
        ...parsed,
        type: eventType,
      })
    }

    try {
      for (;;) {
        if (options.signal?.aborted)
          break
        const { done, value } = await reader.read()
        if (done)
          break
        buffer += decoder.decode(value, { stream: true })
        let match = /\r?\n\r?\n/.exec(buffer)
        while (match) {
          const frame = buffer.slice(0, match.index)
          buffer = buffer.slice(match.index + match[0].length)
          emitFrame(frame)
          if (options.signal?.aborted)
            return
          match = /\r?\n\r?\n/.exec(buffer)
        }
      }
      buffer += decoder.decode()
      if (buffer.trim() && !options.signal?.aborted)
        emitFrame(buffer)
    }
    finally {
      await reader.cancel().catch(() => {})
    }
  }

  async deletePersonalTask(
    idOrPrefix: string,
    options: { baseSnapshot?: PersonalSnapshot, scopedTasks?: PersonalTaskRecord[], mutationId?: string } = {},
  ): Promise<{ record: PersonalTaskRecord, deletedTask: PersonalTaskRecord }> {
    const tasks = options.scopedTasks ?? (options.baseSnapshot ?? (await this.getPersonalSnapshot()).snapshot).tasks
    const target = findPersonalTaskByIdOrPrefix(tasks, idOrPrefix)
    if (!target.value || target.deletedAt !== null)
      throw new YunleTodoError(409, 'task_deleted', '目标待办已被删除')
    const mutationId = options.mutationId
      ? assertUuid(options.mutationId, 'mutationId')
      : randomUUID()
    // Never auto-retry destructive deletes on 409 conflicts.
    const result = await this.mutatePersonalRecord({
      mutationId,
      id: target.id,
      kind: 'task',
      version: target.version,
      value: null,
    })
    return { record: result.record as PersonalTaskRecord, deletedTask: target }
  }

  async getAttachmentDownloadUrl(attachmentId: string): Promise<{ url: string, expiresAt: string }> {
    const validId = assertAttachmentId(attachmentId)
    const { response } = await this.request(`/v1/todos/attachments/${encodeURIComponent(validId)}/download-url`, {
      method: 'GET',
    })
    if (!response.ok)
      throw await this.parseError(response)
    const data = await response.json() as { url?: unknown, expiresAt?: unknown }
    if (typeof data?.url !== 'string' || !data.url.trim() || typeof data?.expiresAt !== 'string' || !data.expiresAt.trim())
      throw new YunleTodoError(502, 'invalid_download_url', '服务端未返回有效的附件下载地址')
    return {
      url: data.url.trim(),
      expiresAt: data.expiresAt.trim(),
    }
  }

  async downloadAttachment(
    meta: PersonalTaskAttachmentMeta,
    destPath: string,
    options: { force?: boolean } = {},
  ): Promise<{ savedPath: string, size: number, sha256: string, contentType: string }> {
    const validId = assertAttachmentId(meta.id)
    const expectedSha = meta.sha256.trim().toLowerCase()
    if (!SHA256_HEX_RE.test(expectedSha))
      throw new YunleTodoError(422, 'invalid_attachment_metadata', `附件 ${validId} 缺少有效的 sha256 校验值`)
    if (!Number.isInteger(meta.size) || meta.size < 0 || meta.size > MAX_ATTACHMENT_DOWNLOAD_BYTES)
      throw new YunleTodoError(422, 'invalid_attachment_metadata', `附件 ${validId} 大小元数据无效或超出 10 MiB 上限`)

    const presigned = await this.getAttachmentDownloadUrl(validId)
    let parsedUrl: URL
    try {
      parsedUrl = new URL(presigned.url)
    }
    catch {
      throw new YunleTodoError(502, 'invalid_download_url', '附件下载地址格式无效')
    }

    const apiParsed = new URL(this.apiOrigin)
    const isApiLoopbackHttp = apiParsed.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(apiParsed.hostname)
    const isTargetLoopbackHttp = parsedUrl.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(parsedUrl.hostname)
    if (parsedUrl.protocol !== 'https:' && !(isApiLoopbackHttp && isTargetLoopbackHttp))
      throw new YunleTodoError(502, 'invalid_download_url', '附件下载地址必须使用 HTTPS 协议')
    if (parsedUrl.username || parsedUrl.password)
      throw new YunleTodoError(502, 'invalid_download_url', '附件下载地址不能包含凭据')

    let response: Response
    try {
      // Never forward Authorization headers to COS presigned URLs, and disallow redirects.
      response = await this.fetchImpl(parsedUrl.toString(), {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
      })
    }
    catch {
      throw new YunleTodoError(502, 'attachment_download_failed', `下载附件 ${validId} 失败（网络错误或发生重定向）`)
    }

    if (!response.ok)
      throw new YunleTodoError(response.status, 'attachment_download_failed', `下载附件 ${validId} 失败 (HTTP ${response.status})`)
    if (!response.body)
      throw new YunleTodoError(502, 'attachment_download_failed', `下载附件 ${validId} 未返回响应体`)

    const maxAllowed = Math.min(meta.size, MAX_ATTACHMENT_DOWNLOAD_BYTES)
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let totalBytes = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done)
          break
        if (!value || value.byteLength === 0)
          continue
        totalBytes += value.byteLength
        if (totalBytes > maxAllowed) {
          await reader.cancel().catch(() => {})
          throw new YunleTodoError(413, 'attachment_too_large', `附件 ${validId} 响应体超出预期大小限制`)
        }
        chunks.push(value)
      }
    }
    catch (error) {
      await reader.cancel().catch(() => {})
      if (error instanceof YunleTodoError)
        throw error
      throw new YunleTodoError(502, 'attachment_download_failed', `读取附件 ${validId} 数据流失败`)
    }

    if (totalBytes !== meta.size)
      throw new YunleTodoError(502, 'attachment_integrity_mismatch', `附件 ${validId} 大小校验失败（预期 ${meta.size} 字节，实际 ${totalBytes} 字节）`)

    const combined = new Uint8Array(totalBytes)
    let offset = 0
    for (const chunk of chunks) {
      combined.set(chunk, offset)
      offset += chunk.byteLength
    }
    const actualSha = createHash('sha256').update(combined).digest('hex').toLowerCase()
    if (actualSha !== expectedSha)
      throw new YunleTodoError(502, 'attachment_integrity_mismatch', `附件 ${validId} SHA-256 校验失败，已中止写入`)

    atomicWriteBinaryFile(destPath, combined, {
      mode: 0o600,
      exclusive: !options.force,
    })
    return {
      savedPath: destPath,
      size: totalBytes,
      sha256: actualSha,
      contentType: meta.contentType,
    }
  }
}
