import type { YunleTodoClient } from './client.js'
import type {
  CompactTaskItem,
  ListFeatures,
  PersonalSnapshot,
  PersonalTaskRecord,
  PersonalTaskValue,
  SafeLinkInput,
  SafeTaskUpdateSpec,
  SharedListSnapshot,
  SharedTaskDueDateTime,
  SharedTaskRecord,
  SharedTaskValue,
  TaskQueryFilter,
  TaskSortField,
  TodoRecurrence,
  TodoReminderEntry,
  TodoStatus,
  UnifiedTaskPresentation,
} from './types.js'
import { randomUUID } from 'node:crypto'
import {
  filterPersonalTasksByTag,
  filterTasksByTag,
  findPersonalListByIdOrPrefix,
  findPersonalTaskByIdOrPrefix,
  findTaskByIdOrPrefix,
  resolvePersonalStepTarget,
  resolveStepId,
} from './client.js'
import { extractPlainTextNote } from './copy-projection.js'
import {
  formatRecurrenceLabel,
  getEffectiveReminders,
  normalizeTaskReminders,
  parseDueDateInput,
  parseReminderDate,
  PRIMARY_REMINDER_ID,
} from './schedule.js'
import { YunleTodoError } from './types.js'
import {
  deterministicUuid,
  extractDueDateKey,
  formatLocalDateKey,
  normalizePersonalTags,
  normalizeTags,
  parsePersonalTaskAttachments,
  parseTaskDueTimestampMs,
  parseTodoStatus,
  validateDateKey,
  validateStepDisplayName,
} from './validation.js'

export type TaskTarget
  = | {
    scope: 'personal'
    inbox?: boolean
    listId?: string
    listTitle?: string
    tag?: string
  }
  | {
    scope: 'shared'
    listId: string
    listTitle?: string
    tag?: string
  }

export interface AddTaskCommandInput {
  title: string
  note?: string
  steps?: string[]
  links?: SafeLinkInput[]
  tags?: string[]
  importance?: 'low' | 'normal' | 'high'
  due?: string
  dueDateTime?: SharedTaskDueDateTime
  reminderDateTime?: SharedTaskDueDateTime
  additionalReminders?: TodoReminderEntry[]
  recurrence?: TodoRecurrence
  myDayDate?: string
  assignMeUid?: string
  taskId?: string
  mutationId?: string
}

export interface StepMutationRefs {
  check?: string[]
  uncheck?: string[]
  remove?: string[]
}

export interface UpdateTaskAdapterOptions {
  stepRefs?: StepMutationRefs
  buildRecurrence?: (existingDueDateTime?: string) => TodoRecurrence
  moveTo?: string
}

export interface TaskAdapter {
  readonly target: TaskTarget
  readonly features: ListFeatures
  listTasks: (options: TaskQueryFilter) => Promise<{
    header: string
    json: Record<string, unknown>
    tasks: UnifiedTaskPresentation[]
    compactTasks: CompactTaskItem[]
    totalCount: number
    truncated: boolean
  }>
  getTask: (idOrPrefix: string) => Promise<{
    json: Record<string, unknown>
    task: UnifiedTaskPresentation
  }>
  addTask: (input: AddTaskCommandInput) => Promise<{
    json: Record<string, unknown>
    task: UnifiedTaskPresentation
  }>
  updateTask: (
    idOrPrefix: string,
    spec: SafeTaskUpdateSpec,
    options?: UpdateTaskAdapterOptions,
  ) => Promise<{
    json: Record<string, unknown>
    task: UnifiedTaskPresentation
    nextOccurrence?: UnifiedTaskPresentation
    nextOccurrenceCreated?: boolean
  }>
  stepTask: (idOrPrefix: string, action: 'add' | 'check' | 'uncheck' | 'remove', args: string | string[]) => Promise<{
    json: Record<string, unknown>
    task: UnifiedTaskPresentation
  }>
  moveTask: (idOrPrefix: string, destination: { toListIdOrPrefix?: string, toInbox?: boolean }) => Promise<{
    json: Record<string, unknown>
    task: UnifiedTaskPresentation
    targetListTitle: string
  }>
  deleteTask: (idOrPrefix: string, options?: { mutationId?: string }) => Promise<{
    json: Record<string, unknown>
    deletedTask: UnifiedTaskPresentation
  }>
}

const STATUS_LABELS: Record<TodoStatus, string> = {
  notStarted: '未开始',
  inProgress: '进行中',
  waitingOnOthers: '等待中',
  deferred: '已推迟',
  completed: '已完成',
}

export const PERSONAL_FEATURES: ListFeatures = {
  supportsAssignee: false,
  supportsAttachments: true,
  supportsReminders: true,
  supportsRecurrence: true,
  supportsMyDay: true,
  supportsGroupTags: false,
}

export const SHARED_FEATURES: ListFeatures = {
  supportsAssignee: true,
  supportsAttachments: false,
  supportsReminders: false,
  supportsRecurrence: false,
  supportsMyDay: false,
  supportsGroupTags: true,
}

export function toPersonalPresentation(task: PersonalTaskRecord, listTitle?: string): UnifiedTaskPresentation {
  const v = task.value
  const bodyContent = v?.body
    ? (typeof v.body === 'string'
        ? v.body
        : v.body.content)
    : undefined
  const plainBodyContent = v?.body
    ? extractPlainTextNote(v.body)
    : undefined
  const attachments = parsePersonalTaskAttachments(v?.attachments)
  const effectiveReminders = v
    ? getEffectiveReminders(v)
    : []
  const primaryReminder = effectiveReminders[0]
  const additionalReminders = effectiveReminders.slice(1)
  const recurrenceLabel = v?.recurrence
    ? formatRecurrenceLabel(v.recurrence)
    : undefined
  return {
    scope: 'personal',
    id: task.id,
    version: task.version,
    title: v?.title ?? '',
    status: v?.status ?? 'notStarted',
    importance: v?.importance ?? 'normal',
    listId: v?.listId ?? null,
    ...(listTitle
      ? { listTitle }
      : {}),
    ...(v?.tags?.length
      ? { tags: v.tags }
      : {}),
    ...(typeof v?.myDayDate === 'string' && v.myDayDate.trim()
      ? {
          myDayDate: v.myDayDate.trim(),
        }
      : {}),
    ...(v?.dueDateTime?.dateTime
      ? { dueDateTime: v.dueDateTime.dateTime }
      : {}),
    ...(v?.dueDateTime?.timeZone
      ? { dueTimeZone: v.dueDateTime.timeZone }
      : {}),
    ...(v?.completedDateTime?.dateTime
      ? {
          completedDateTime: v.completedDateTime.dateTime,
          ...(v.completedDateTime.timeZone
            ? { completedTimeZone: v.completedDateTime.timeZone }
            : {}),
        }
      : {}),
    ...(task.createdAt !== undefined
      ? { createdAt: task.createdAt }
      : {}),
    ...(task.updatedAt
      ? { updatedAt: task.updatedAt }
      : {}),
    ...(task.lastActivityAt
      ? { lastActivityAt: task.lastActivityAt }
      : {}),
    ...(primaryReminder
      ? {
          isReminderOn: true,
          reminderDateTime: primaryReminder.dateTime,
          ...(primaryReminder.timeZone
            ? { reminderTimeZone: primaryReminder.timeZone }
            : {}),
          ...(additionalReminders.length > 0
            ? { additionalReminders }
            : {}),
        }
      : {}),
    ...(v?.recurrence
      ? {
          recurrence: v.recurrence,
          ...(recurrenceLabel
            ? { recurrenceLabel }
            : {}),
        }
      : {}),
    ...(bodyContent
      ? { bodyContent }
      : {}),
    ...(plainBodyContent !== undefined
      ? { plainBodyContent }
      : {}),
    ...(v?.checklistItems?.length
      ? { checklistItems: v.checklistItems }
      : {}),
    ...(v?.linkedResources?.length
      ? { linkedResources: v.linkedResources }
      : {}),
    ...(attachments.length > 0
      ? { attachments }
      : {}),
    permissions: {
      canEdit: v !== null && task.deletedAt === null,
      canDelete: v !== null && task.deletedAt === null,
    },
  }
}

export function toSharedPresentation(
  task: SharedTaskRecord,
  listId?: string,
  listTitle?: string,
): UnifiedTaskPresentation {
  const v = task.value
  return {
    scope: 'shared',
    id: task.id,
    version: task.version,
    title: v?.title ?? '',
    status: v?.status ?? 'notStarted',
    importance: v?.importance ?? 'normal',
    ...(listId
      ? { listId }
      : {}),
    ...(listTitle
      ? { listTitle }
      : {}),
    ...(v?.tags?.length
      ? { tags: v.tags }
      : {}),
    ...(v?.assigneeUid
      ? { assigneeUid: v.assigneeUid }
      : {}),
    ...(v?.dueDateTime?.dateTime
      ? { dueDateTime: v.dueDateTime.dateTime }
      : {}),
    ...(v?.dueDateTime?.timeZone
      ? { dueTimeZone: v.dueDateTime.timeZone }
      : {}),
    ...(task.completedAt
      ? { completedDateTime: task.completedAt }
      : {}),
    ...(task.createdAt
      ? { createdAt: task.createdAt }
      : {}),
    ...(task.updatedAt
      ? { updatedAt: task.updatedAt }
      : {}),
    ...(task.lastActivityAt
      ? { lastActivityAt: task.lastActivityAt }
      : {}),
    ...(v?.body?.content
      ? { bodyContent: v.body.content }
      : {}),
    ...(v?.checklistItems?.length
      ? { checklistItems: v.checklistItems }
      : {}),
    ...(v?.linkedResources?.length
      ? { linkedResources: v.linkedResources }
      : {}),
    permissions: {
      canEdit: v !== null && task.deletedAt === null,
      canDelete: v !== null && task.deletedAt === null && task.canDelete !== false,
    },
  }
}

const NOTE_PREVIEW_MAX_CODE_POINTS = 120

function buildNotePreview(bodyContent: string | undefined): string | undefined {
  if (!bodyContent)
    return undefined
  const collapsed = bodyContent.replace(/\s+/g, ' ').trim()
  if (!collapsed)
    return undefined
  const points = [...collapsed]
  if (points.length <= NOTE_PREVIEW_MAX_CODE_POINTS)
    return collapsed
  return `${points.slice(0, NOTE_PREVIEW_MAX_CODE_POINTS).join('')}…`
}

export function toCompactTaskItem(task: UnifiedTaskPresentation): CompactTaskItem {
  const notePreview = buildNotePreview(task.plainBodyContent ?? task.bodyContent)
  const stepProgress = task.checklistItems?.length
    ? `${task.checklistItems.filter(s => s.isChecked).length}/${task.checklistItems.length}`
    : undefined
  const linkCount = task.linkedResources?.length || undefined
  const attachmentCount = task.attachments?.length || undefined
  return {
    id: task.id,
    shortId: task.id.slice(0, 8),
    scope: task.scope,
    listId: task.listId ?? null,
    listTitle: task.listTitle ?? (task.scope === 'personal'
      ? '收件箱'
      : ''),
    title: task.title,
    status: task.status,
    importance: task.importance,
    tags: task.tags ?? [],
    ...(task.assigneeUid !== undefined
      ? { assigneeUid: task.assigneeUid }
      : {}),
    ...(task.myDayDate
      ? { myDayDate: task.myDayDate }
      : {}),
    ...(task.dueDateTime
      ? { dueDateTime: task.dueDateTime }
      : {}),
    ...(task.updatedAt
      ? { updatedAt: task.updatedAt }
      : {}),
    ...(task.lastActivityAt
      ? { lastActivityAt: task.lastActivityAt }
      : {}),
    ...(stepProgress
      ? { stepProgress }
      : {}),
    ...(linkCount
      ? { linkCount }
      : {}),
    ...(attachmentCount
      ? { attachmentCount }
      : {}),
    hasNote: Boolean(notePreview),
    ...(notePreview
      ? { notePreview }
      : {}),
  }
}

function isCompletedOnLocalDate(
  task: Pick<UnifiedTaskPresentation, 'status' | 'completedDateTime' | 'completedTimeZone'>,
  todayKey: string,
): boolean {
  if (task.status !== 'completed')
    return false
  const rawDt = task.completedDateTime?.trim()
  if (!rawDt)
    return false
  const normalizedTz = task.completedTimeZone?.trim() || 'UTC'
  const parsed = parseReminderDate({
    dateTime: rawDt.replace(' ', 'T'),
    timeZone: normalizedTz,
  })
  if (!parsed)
    return false
  return formatLocalDateKey(parsed) === todayKey
}

export function isPersonalTaskInTodayView(
  task: Pick<UnifiedTaskPresentation, 'scope' | 'status' | 'myDayDate' | 'dueDateTime' | 'completedDateTime' | 'completedTimeZone'>,
  todayKey: string,
): boolean {
  if (task.scope !== 'personal')
    return false
  if (task.myDayDate === todayKey)
    return true
  const dueKey = extractDueDateKey(task.dueDateTime)
  if (!dueKey)
    return false
  if (dueKey === todayKey)
    return true
  if (dueKey < todayKey)
    return task.status !== 'completed' || isCompletedOnLocalDate(task, todayKey)
  return false
}

export function expandStepTargets(rawArgs: string[], existingIds?: Set<string>): string[] {
  const result: string[] = []
  const seen = new Set<string>()
  for (const raw of rawArgs) {
    const trimmed = raw.trim()
    if (!trimmed)
      continue
    if (existingIds?.has(trimmed)) {
      if (!seen.has(trimmed)) {
        seen.add(trimmed)
        result.push(trimmed)
      }
      continue
    }
    for (const token of trimmed.split(/[\s,，]+/)) {
      const clean = token.trim()
      if (!clean)
        continue
      if (!seen.has(clean)) {
        seen.add(clean)
        result.push(clean)
      }
    }
  }
  if (result.length === 0)
    throw new YunleTodoError(400, 'invalid_step', '子步骤选择器不能为空')
  return result
}

const IMPORTANCE_RANK: Record<string, number> = {
  high: 0,
  normal: 1,
  low: 2,
}

const STATUS_SORT_RANK: Record<TodoStatus, number> = {
  inProgress: 0,
  waitingOnOthers: 1,
  notStarted: 2,
  deferred: 3,
  completed: 4,
}

function parseTimestampMs(raw: string | null | undefined): number {
  if (!raw)
    return Number.NaN
  return Date.parse(raw)
}

function matchesSearchQuery(task: UnifiedTaskPresentation, needle: string): boolean {
  const haystack: string[] = []
  const pushStr = (value: unknown) => {
    if (typeof value === 'string' && value.length > 0)
      haystack.push(value)
  }
  pushStr(task.title)
  pushStr(task.plainBodyContent ?? task.bodyContent)
  pushStr(task.listTitle)
  if (Array.isArray(task.checklistItems)) {
    for (const item of task.checklistItems)
      pushStr(item?.displayName)
  }
  if (Array.isArray(task.linkedResources)) {
    for (const link of task.linkedResources) {
      pushStr(link?.displayName)
      pushStr(link?.webUrl)
    }
  }
  if (Array.isArray(task.attachments)) {
    for (const att of task.attachments)
      pushStr(att?.name)
  }
  if (haystack.some(part => part.toLowerCase().includes(needle)))
    return true
  const tagNeedle = needle.normalize('NFC').replace(/^[\s#＃]+/, '').trim()
  if (tagNeedle && Array.isArray(task.tags)) {
    return task.tags.some(tag => typeof tag === 'string' && tag.normalize('NFC').replace(/^[\s#＃]+/, '').trim().toLowerCase().includes(tagNeedle))
  }
  return false
}

export function comparePresentations(a: UnifiedTaskPresentation, b: UnifiedTaskPresentation, sort: TaskSortField): number {
  if (sort === 'updated' || sort === 'created') {
    const tA = parseTimestampMs(sort === 'updated'
      ? a.updatedAt
      : a.createdAt)
    const tB = parseTimestampMs(sort === 'updated'
      ? b.updatedAt
      : b.createdAt)
    const validA = !Number.isNaN(tA)
    const validB = !Number.isNaN(tB)
    if (validA && validB && tA !== tB)
      return tB - tA
    if (validA !== validB) {
      return validA
        ? -1
        : 1
    }
  }
  else if (sort === 'due') {
    const kA = extractDueDateKey(a.dueDateTime)
    const kB = extractDueDateKey(b.dueDateTime)
    if (kA !== null && kB !== null && kA !== kB) {
      return kA < kB
        ? -1
        : 1
    }
    if ((kA !== null) !== (kB !== null)) {
      return kA !== null
        ? -1
        : 1
    }
    const tA = parseTaskDueTimestampMs(a.dueDateTime, a.dueTimeZone)
    const tB = parseTaskDueTimestampMs(b.dueDateTime, b.dueTimeZone)
    if (tA !== null && tB !== null && tA !== tB)
      return tA - tB
  }
  else if (sort === 'importance') {
    const rA = IMPORTANCE_RANK[a.importance] ?? 1
    const rB = IMPORTANCE_RANK[b.importance] ?? 1
    if (rA !== rB)
      return rA - rB
  }
  else if (sort === 'status') {
    const rA = STATUS_SORT_RANK[a.status] ?? 9
    const rB = STATUS_SORT_RANK[b.status] ?? 9
    if (rA !== rB)
      return rA - rB
  }
  return a.id.localeCompare(b.id)
}

export function filterAndSortPresentations<T>(
  items: Array<{ presentation: UnifiedTaskPresentation, raw: T }>,
  options: TaskQueryFilter,
): {
  items: Array<{ presentation: UnifiedTaskPresentation, raw: T }>
  totalCount: number
  truncated: boolean
} {
  let filtered = items
  if (options.search?.trim()) {
    const needle = options.search.trim().toLowerCase()
    filtered = filtered.filter(({ presentation }) => matchesSearchQuery(presentation, needle))
  }
  if (options.myDay) {
    const todayKey = options.todayDateKey ?? formatLocalDateKey()
    filtered = filtered.filter(({ presentation }) => isPersonalTaskInTodayView(presentation, todayKey))
  }
  if (options.important) {
    filtered = filtered.filter(({ presentation }) => presentation.importance === 'high')
  }
  if (options.dueBeforeDateKey !== undefined) {
    const cutoffKey = options.dueBeforeDateKey
    filtered = filtered.filter(({ presentation }) => {
      const dueKey = extractDueDateKey(presentation.dueDateTime)
      return dueKey !== null && dueKey <= cutoffKey
    })
  }
  if (options.dueBeforeMs !== undefined) {
    const cutoff = options.dueBeforeMs
    filtered = filtered.filter(({ presentation }) => {
      const dueMs = parseTaskDueTimestampMs(presentation.dueDateTime, presentation.dueTimeZone)
      return dueMs !== null && dueMs <= cutoff
    })
  }
  if (options.updatedSinceMs !== undefined) {
    const since = options.updatedSinceMs
    filtered = filtered.filter(({ presentation }) => {
      const updatedMs = parseTimestampMs(presentation.updatedAt)
      return !Number.isNaN(updatedMs) && updatedMs >= since
    })
  }
  if (options.sort) {
    const sortField = options.sort
    filtered = [...filtered].sort((a, b) => comparePresentations(a.presentation, b.presentation, sortField))
  }
  const totalCount = filtered.length
  if (options.limit !== undefined && filtered.length > options.limit) {
    return {
      items: filtered.slice(0, options.limit),
      totalCount,
      truncated: true,
    }
  }
  return {
    items: filtered,
    totalCount,
    truncated: false,
  }
}

function hasStepRefs(stepRefs: StepMutationRefs | undefined): boolean {
  return Boolean(stepRefs && ((stepRefs.check?.length ?? 0) > 0 || (stepRefs.uncheck?.length ?? 0) > 0 || (stepRefs.remove?.length ?? 0) > 0))
}

function mergePersonalStepRefsIntoSpec(
  task: PersonalTaskRecord,
  spec: SafeTaskUpdateSpec,
  stepRefs: StepMutationRefs,
): SafeTaskUpdateSpec {
  const items = task.value?.checklistItems ?? []
  const idCounts = new Map<string, number>()
  for (const item of items) {
    if (typeof item.id === 'string' && item.id)
      idCounts.set(item.id, (idCounts.get(item.id) ?? 0) + 1)
  }
  const existingIds = new Set(idCounts.keys())
  const togglesByKey = new Map<string, { stepId?: string, stepIndex?: number, isChecked: boolean }>()

  let usedAllSteps = false
  const applyToggle = (rawTargets: string[] | undefined, isChecked: boolean) => {
    if (!rawTargets || rawTargets.length === 0)
      return
    const expanded = expandStepTargets(rawTargets, existingIds)
    for (const token of expanded) {
      if (token.toLowerCase() === 'all') {
        usedAllSteps = true
        if (items.length === 0)
          throw new YunleTodoError(404, 'step_not_found', '当前待办没有子步骤')
        items.forEach((item, idx) => {
          const isUniqueId = typeof item.id === 'string' && Boolean(item.id) && idCounts.get(item.id) === 1
          const key = isUniqueId
            ? `id:${item.id}`
            : `idx:${idx}`
          togglesByKey.set(key, {
            ...(isUniqueId
              ? { stepId: item.id }
              : { stepIndex: idx }),
            isChecked,
          })
        })
        continue
      }
      const target = resolvePersonalStepTarget(task, token)
      const isUniqueId = typeof target.stepId === 'string' && Boolean(target.stepId) && idCounts.get(target.stepId) === 1
      const key = isUniqueId
        ? `id:${target.stepId}`
        : `idx:${target.stepIndex}`
      togglesByKey.set(key, {
        ...(isUniqueId
          ? { stepId: target.stepId }
          : { stepIndex: target.stepIndex }),
        isChecked,
      })
    }
  }

  applyToggle(stepRefs.check, true)
  applyToggle(stepRefs.uncheck, false)

  const removeStepIds = new Set(spec.removeStepIds ?? [])
  const removeStepIndices = new Set(spec.removeStepIndices ?? [])
  if (stepRefs.remove && stepRefs.remove.length > 0) {
    for (const token of expandStepTargets(stepRefs.remove, existingIds)) {
      if (token.toLowerCase() === 'all')
        throw new YunleTodoError(400, 'invalid_step', '为防止误删，step remove 不支持 all 参数')
      const target = resolvePersonalStepTarget(task, token)
      const isUniqueId = typeof target.stepId === 'string' && Boolean(target.stepId) && idCounts.get(target.stepId) === 1
      if (isUniqueId && target.stepId)
        removeStepIds.add(target.stepId)
      else
        removeStepIndices.add(target.stepIndex)
    }
  }

  return {
    ...spec,
    ...(usedAllSteps
      ? { requireExactVersion: true }
      : {}),
    ...(togglesByKey.size > 0
      ? {
          toggleSteps: [
            ...(spec.toggleSteps ?? []),
            ...togglesByKey.values(),
          ],
        }
      : {}),
    ...(removeStepIds.size > 0
      ? {
          removeStepIds: [...removeStepIds],
        }
      : {}),
    ...(removeStepIndices.size > 0
      ? {
          removeStepIndices: [...removeStepIndices],
        }
      : {}),
  }
}

function mergeSharedStepRefsIntoSpec(
  task: SharedTaskRecord,
  spec: SafeTaskUpdateSpec,
  stepRefs: StepMutationRefs,
): SafeTaskUpdateSpec {
  const items = task.value?.checklistItems ?? []
  const existingIds = new Set(items.map(item => item.id))
  const togglesById = new Map<string, boolean>()

  let usedAllSteps = false
  const applyToggle = (rawTargets: string[] | undefined, isChecked: boolean) => {
    if (!rawTargets || rawTargets.length === 0)
      return
    const expanded = expandStepTargets(rawTargets, existingIds)
    for (const token of expanded) {
      if (token.toLowerCase() === 'all') {
        usedAllSteps = true
        if (items.length === 0)
          throw new YunleTodoError(404, 'step_not_found', '当前待办没有子步骤')
        for (const item of items)
          togglesById.set(item.id, isChecked)
        continue
      }
      const stepId = resolveStepId(task, token)
      togglesById.set(stepId, isChecked)
    }
  }

  applyToggle(stepRefs.check, true)
  applyToggle(stepRefs.uncheck, false)

  const removeStepIds = new Set(spec.removeStepIds ?? [])
  if (stepRefs.remove && stepRefs.remove.length > 0) {
    for (const token of expandStepTargets(stepRefs.remove, existingIds)) {
      if (token.toLowerCase() === 'all')
        throw new YunleTodoError(400, 'invalid_step', '为防止误删，step remove 不支持 all 参数')
      removeStepIds.add(resolveStepId(task, token))
    }
  }

  return {
    ...spec,
    ...(usedAllSteps
      ? { requireExactVersion: true }
      : {}),
    ...(togglesById.size > 0
      ? {
          toggleSteps: [
            ...(spec.toggleSteps ?? []),
            ...[
              ...togglesById.entries(),
            ].map(([stepId, isChecked]) => ({ stepId, isChecked })),
          ],
        }
      : {}),
    ...(removeStepIds.size > 0
      ? {
          removeStepIds: [...removeStepIds],
        }
      : {}),
  }
}

export function formatUnifiedTaskSummary(task: UnifiedTaskPresentation, options: { showListLabel?: boolean } = {}): string {
  const status = STATUS_LABELS[task.status] ?? task.status
  const tags = task.tags?.length
    ? ` ${task.tags.map(t => `#${t.replace(/^[\s#＃]+/, '')}`).join(' ')}`
    : ''
  const steps = task.checklistItems?.length
    ? ` [${task.checklistItems.filter(s => s.isChecked).length}/${task.checklistItems.length}]`
    : ''
  const star = task.importance === 'high'
    ? ' ★'
    : ''
  const listLabel = options.showListLabel && task.listTitle
    ? ` [${task.listTitle}]`
    : ''
  return `${task.id.slice(0, 8)} [${status}]${star} ${task.title}${listLabel}${tags}${steps}`
}

export function formatUnifiedTaskDetail(task: UnifiedTaskPresentation): string {
  const lines = [
    `ID: ${task.id} (v${task.version})`,
    `标题: ${task.title}`,
  ]
  if (task.listTitle)
    lines.push(`清单: ${task.listTitle}`)
  lines.push(`状态: ${STATUS_LABELS[task.status] ?? task.status} (${task.status})`)
  lines.push(`重要度: ${task.importance}`)
  if (task.tags?.length)
    lines.push(`标签: ${task.tags.map(t => `#${t.replace(/^[\s#＃]+/, '')}`).join(' ')}`)
  if (task.assigneeUid)
    lines.push(`负责人: ${task.assigneeUid}`)
  if (task.myDayDate)
    lines.push(`我的一天: ${task.myDayDate}`)
  if (task.dueDateTime)
    lines.push(`截止: ${task.dueDateTime}`)
  if (task.reminderDateTime) {
    const tzSuffix = task.reminderTimeZone
      ? ` (${task.reminderTimeZone})`
      : ''
    lines.push(`提醒: ${task.reminderDateTime}${tzSuffix}`)
    if (task.additionalReminders?.length) {
      for (const extra of task.additionalReminders) {
        const extraTz = extra.timeZone
          ? ` (${extra.timeZone})`
          : ''
        lines.push(`附加提醒: ${extra.dateTime}${extraTz}`)
      }
    }
  }
  if (task.recurrenceLabel)
    lines.push(`重复: ${task.recurrenceLabel}`)
  if (task.completedDateTime)
    lines.push(`完成于: ${task.completedDateTime}`)
  if (task.updatedAt)
    lines.push(`更新于: ${task.updatedAt}`)
  if (task.bodyContent)
    lines.push(`\n备注:\n${task.bodyContent}`)
  if (task.checklistItems?.length) {
    lines.push('\n子步骤:')
    task.checklistItems.forEach((step, idx) => {
      const idSuffix = step.id
        ? ` (${step.id.slice(0, 8)})`
        : ''
      lines.push(`  ${idx + 1}. [${step.isChecked ? 'x' : ' '}] ${step.displayName}${idSuffix}`)
    })
  }
  if (task.linkedResources?.length) {
    lines.push('\n参考链接:')
    for (const link of task.linkedResources) {
      if (!link.webUrl && !link.displayName)
        continue
      const label = link.displayName
        ? (link.webUrl
            ? `${link.displayName}: `
            : link.displayName)
        : ''
      lines.push(`  - ${label}${link.webUrl ?? ''}`)
    }
  }
  if (task.attachments?.length) {
    lines.push('\n附件:')
    task.attachments.forEach((att, idx) => {
      const dims = att.width && att.height
        ? `, ${att.width}x${att.height}`
        : ''
      lines.push(`  ${idx + 1}. ${att.name} (${att.contentType}, ${att.size} B${dims}) [${att.id}]`)
    })
  }
  return lines.join('\n')
}

function scopePersonalTasks(
  snapshot: PersonalSnapshot,
  target: Extract<TaskTarget, { scope: 'personal' }>,
): PersonalTaskRecord[] {
  if (target.inbox)
    return snapshot.tasks.filter(t => !t.value?.listId)
  if (target.listId)
    return snapshot.tasks.filter(t => t.value?.listId === target.listId)
  return snapshot.tasks
}

export function createPersonalTaskAdapter(
  client: YunleTodoClient,
  target: Extract<TaskTarget, { scope: 'personal' }>,
): TaskAdapter {
  return {
    target,
    features: PERSONAL_FEATURES,
    async listTasks(options) {
      if (options.assignee)
        throw new YunleTodoError(400, 'invalid_args', '个人待办不支持 --assignee 筛选')
      const { snapshot } = await client.getPersonalSnapshot()
      const listTitleMap = new Map(snapshot.listSummaries.map(l => [l.id, l.title]))
      let tasks = scopePersonalTasks(snapshot, target)
      if (target.tag)
        tasks = filterPersonalTasksByTag(tasks, target.tag)
      if (!options.all && !options.statusCsv)
        tasks = tasks.filter(t => t.value?.status !== 'completed')
      if (options.statusCsv) {
        const statuses = new Set(options.statusCsv.split(',').map(parseTodoStatus))
        tasks = tasks.filter(t => t.value && statuses.has(t.value.status))
      }
      const wrapped = tasks.map(t => ({
        raw: t,
        presentation: toPersonalPresentation(
          t,
          t.value?.listId
            ? (listTitleMap.get(t.value.listId) ?? t.value.listId)
            : '收件箱',
        ),
      }))
      const filtered = filterAndSortPresentations(wrapped, options)
      const finalTasks = filtered.items.map(i => i.raw)
      const finalPresentations = filtered.items.map(i => i.presentation)
      const scopeTitle = target.inbox
        ? '收件箱'
        : target.listId
          ? (listTitleMap.get(target.listId) ?? target.listTitle ?? target.listId)
          : '个人待办'
      const countLabel = filtered.truncated
        ? `${finalPresentations.length}/${filtered.totalCount} 项`
        : `${finalPresentations.length} 项`
      const header = `${scopeTitle}${target.tag
        ? ` (#${target.tag})`
        : ''} · ${countLabel}`
      return {
        header,
        json: {
          scope: 'personal',
          inbox: Boolean(target.inbox),
          listId: target.listId ?? null,
          tag: target.tag ?? null,
          tasks: finalTasks,
        },
        tasks: finalPresentations,
        compactTasks: finalPresentations.map(toCompactTaskItem),
        totalCount: filtered.totalCount,
        truncated: filtered.truncated,
      }
    },
    async getTask(idOrPrefix) {
      const { snapshot } = await client.getPersonalSnapshot()
      const listTitleMap = new Map(snapshot.listSummaries.map(l => [l.id, l.title]))
      const task = findPersonalTaskByIdOrPrefix(scopePersonalTasks(snapshot, target), idOrPrefix)
      const listTitle = task.value?.listId
        ? (listTitleMap.get(task.value.listId) ?? task.value.listId)
        : '收件箱'
      return {
        json: { scope: 'personal', task },
        task: toPersonalPresentation(task, listTitle),
      }
    },
    async addTask(input) {
      if (input.assignMeUid)
        throw new YunleTodoError(400, 'invalid_args', '个人待办不支持 --assign-me')
      const tagInputs = [
        ...(target.tag
          ? [target.tag]
          : []),
        ...(input.tags ?? []),
      ]
      const tags = tagInputs.length > 0
        ? normalizePersonalTags(tagInputs)
        : undefined
      const stableTaskId = input.taskId ?? (input.mutationId
        ? deterministicUuid(`${input.mutationId}:task`)
        : undefined)
      const steps = input.steps?.map((displayName, idx) => {
        const clean = validateStepDisplayName(displayName)
        return {
          id: input.mutationId
            ? deterministicUuid(`${input.mutationId}:step:${idx}:${clean}`)
            : randomUUID(),
          displayName: clean,
          isChecked: false,
        }
      })
      const normalizedReminders = (input.reminderDateTime || input.additionalReminders?.length)
        ? normalizeTaskReminders(
            [
              ...(input.reminderDateTime
                ? [
                    { id: PRIMARY_REMINDER_ID, ...input.reminderDateTime },
                  ]
                : []),
              ...(input.additionalReminders ?? []),
            ],
            input.mutationId
              ? { deterministicSeed: input.mutationId }
              : undefined,
          )
        : undefined
      const value: PersonalTaskValue = {
        title: input.title,
        status: 'notStarted',
        ...(target.listId
          ? { listId: target.listId }
          : {}),
        ...(input.importance && input.importance !== 'normal'
          ? { importance: input.importance }
          : {}),
        ...(input.note
          ? {
              body: { content: input.note, contentType: 'text' },
            }
          : {}),
        ...(input.dueDateTime
          ? { dueDateTime: input.dueDateTime }
          : input.due
            ? {
                dueDateTime: parseDueDateInput(input.due),
              }
            : {}),
        ...(normalizedReminders?.isReminderOn && normalizedReminders.reminderDateTime
          ? {
              isReminderOn: true,
              reminderDateTime: normalizedReminders.reminderDateTime,
              ...(normalizedReminders.additionalReminders?.length
                ? { additionalReminders: normalizedReminders.additionalReminders }
                : {}),
            }
          : {}),
        ...(input.recurrence
          ? {
              recurrence: JSON.parse(JSON.stringify(input.recurrence)) as TodoRecurrence,
            }
          : {}),
        ...(input.myDayDate
          ? {
              myDayDate: validateDateKey(input.myDayDate, 'myDayDate'),
            }
          : {}),
        ...(steps?.length
          ? { checklistItems: steps }
          : {}),
        ...(input.links?.length
          ? { linkedResources: input.links }
          : {}),
        ...(tags?.length
          ? { tags }
          : {}),
      }
      const result = await client.createPersonalTask(value, {
        ...(stableTaskId
          ? { taskId: stableTaskId }
          : {}),
        ...(input.mutationId
          ? { mutationId: input.mutationId }
          : {}),
      })
      return {
        json: { scope: 'personal', record: result.record },
        task: toPersonalPresentation(result.record),
      }
    },
    async updateTask(idOrPrefix, spec, options) {
      if (spec.assignUid !== undefined)
        throw new YunleTodoError(400, 'invalid_args', '个人待办不支持 --assign')
      const { snapshot, uid } = await client.getPersonalSnapshot()
      const listTitleMap = new Map(snapshot.listSummaries.map(l => [l.id, l.title]))
      const scopedTasks = scopePersonalTasks(snapshot, target)
      let effectiveSpec = spec
      if (options?.moveTo !== undefined) {
        const moveTarget = options.moveTo.trim()
        if (!moveTarget)
          throw new YunleTodoError(400, 'invalid_args', '--move-to 目标清单不能为空')
        if (moveTarget.toLowerCase() === 'inbox') {
          effectiveSpec = { ...effectiveSpec, targetListId: null }
        }
        else {
          const matchedList = findPersonalListByIdOrPrefix(snapshot, moveTarget)
          effectiveSpec = { ...effectiveSpec, targetListId: matchedList.id }
        }
      }
      const existingTask = (options?.buildRecurrence || hasStepRefs(options?.stepRefs) || (effectiveSpec.recurrence && effectiveSpec.dueDateTime === undefined && effectiveSpec.recurrence.range?.startDate))
        ? findPersonalTaskByIdOrPrefix(scopedTasks, idOrPrefix)
        : undefined
      if (hasStepRefs(options?.stepRefs) && existingTask) {
        effectiveSpec = mergePersonalStepRefsIntoSpec(existingTask, effectiveSpec, options!.stepRefs!)
      }
      if (options?.buildRecurrence && existingTask) {
        const existingDue = effectiveSpec.dueDateTime === null
          ? undefined
          : existingTask.value?.dueDateTime?.dateTime
        const builtRecurrence = options.buildRecurrence(existingDue)
        effectiveSpec = {
          ...effectiveSpec,
          recurrence: builtRecurrence,
        }
        if (
          effectiveSpec.dueDateTime === undefined
          && !existingDue
          && builtRecurrence.range?.startDate
        ) {
          effectiveSpec = {
            ...effectiveSpec,
            dueDateTime: parseDueDateInput(builtRecurrence.range.startDate),
          }
        }
      }
      else if (
        effectiveSpec.recurrence
        && effectiveSpec.dueDateTime === undefined
        && effectiveSpec.recurrence.range?.startDate
        && existingTask
        && !existingTask.value?.dueDateTime?.dateTime
      ) {
        effectiveSpec = {
          ...effectiveSpec,
          dueDateTime: parseDueDateInput(effectiveSpec.recurrence.range.startDate),
        }
      }
      const targetTaskIdOrPrefix = existingTask
        ? existingTask.id
        : idOrPrefix
      const targetScopedTasks = existingTask
        ? [existingTask]
        : scopedTasks
      const result = await client.updatePersonalTask(targetTaskIdOrPrefix, effectiveSpec, {
        scopedTasks: targetScopedTasks,
        allTasks: snapshot.tasks,
        uid,
      })
      const resolveListTitle = (listId?: string) => listId
        ? (listTitleMap.get(listId) ?? listId)
        : '收件箱'
      const nextOccurrence = result.nextOccurrence
        ? toPersonalPresentation(result.nextOccurrence, resolveListTitle(result.nextOccurrence.value?.listId))
        : undefined
      return {
        json: {
          scope: 'personal',
          record: result.record,
          ...(result.nextOccurrence
            ? {
                nextOccurrence: result.nextOccurrence,
                nextOccurrenceCreated: Boolean(result.nextOccurrenceCreated),
              }
            : {}),
        },
        task: toPersonalPresentation(result.record, resolveListTitle(result.record.value?.listId)),
        ...(nextOccurrence
          ? {
              nextOccurrence,
              nextOccurrenceCreated: Boolean(result.nextOccurrenceCreated),
            }
          : {}),
      }
    },
    async stepTask(idOrPrefix, action, args) {
      const { snapshot } = await client.getPersonalSnapshot()
      const scopedTasks = scopePersonalTasks(snapshot, target)
      if (action === 'add') {
        const text = Array.isArray(args)
          ? args.join(' ').trim()
          : args
        const result = await client.updatePersonalTask(idOrPrefix, {
          addSteps: [text],
        }, { scopedTasks })
        return {
          json: { scope: 'personal', record: result.record },
          task: toPersonalPresentation(result.record),
        }
      }
      const rawTargets = Array.isArray(args)
        ? args
        : [args]
      const task = findPersonalTaskByIdOrPrefix(scopedTasks, idOrPrefix)
      const stepRefs: StepMutationRefs = action === 'remove'
        ? { remove: rawTargets }
        : action === 'check'
          ? { check: rawTargets }
          : { uncheck: rawTargets }
      const mergedSpec = mergePersonalStepRefsIntoSpec(task, {}, stepRefs)
      const result = await client.updatePersonalTask(
        task.id,
        mergedSpec,
        {
          scopedTasks: [task],
        },
      )
      return {
        json: { scope: 'personal', record: result.record },
        task: toPersonalPresentation(result.record),
      }
    },
    async moveTask(idOrPrefix, destination) {
      const { snapshot } = await client.getPersonalSnapshot()
      const scopedTasks = scopePersonalTasks(snapshot, target)
      const task = findPersonalTaskByIdOrPrefix(scopedTasks, idOrPrefix)
      let targetListId: string | null = null
      let targetListTitle = '收件箱'
      if (destination.toInbox) {
        targetListId = null
        targetListTitle = '收件箱'
      }
      else if (destination.toListIdOrPrefix) {
        const destList = findPersonalListByIdOrPrefix(snapshot, destination.toListIdOrPrefix)
        targetListId = destList.id
        targetListTitle = destList.value?.title ?? destList.id
      }
      else {
        throw new YunleTodoError(400, 'invalid_args', '请指定 --to <personalListIdOrPrefix> 或 --to-inbox')
      }
      const result = await client.updatePersonalTask(
        task.id,
        { targetListId },
        {
          scopedTasks: [task],
        },
      )
      return {
        json: {
          scope: 'personal',
          targetListId,
          targetListTitle,
          record: result.record,
        },
        task: toPersonalPresentation(result.record, targetListTitle),
        targetListTitle,
      }
    },
    async deleteTask(idOrPrefix, options) {
      const { snapshot } = await client.getPersonalSnapshot()
      const result = await client.deletePersonalTask(idOrPrefix, {
        scopedTasks: scopePersonalTasks(snapshot, target),
        ...(options?.mutationId
          ? { mutationId: options.mutationId }
          : {}),
      })
      return {
        json: { scope: 'personal', record: result.record, deletedTask: result.deletedTask },
        deletedTask: toPersonalPresentation(result.deletedTask),
      }
    },
  }
}

export function createSharedTaskAdapter(
  client: YunleTodoClient,
  target: Extract<TaskTarget, { scope: 'shared' }>,
): TaskAdapter {
  const fetchSnapshot = async (): Promise<SharedListSnapshot> => {
    const snapResult = await client.getSharedListSnapshot(target.listId)
    if (!snapResult.modified)
      throw new YunleTodoError(500, 'unexpected_not_modified', '未能获取共享清单快照')
    return snapResult.snapshot
  }

  return {
    target,
    features: SHARED_FEATURES,
    async listTasks(options) {
      const snapshot = await fetchSnapshot()
      let tasks = snapshot.tasks.filter(t => t.value !== null && t.deletedAt === null)
      if (target.tag)
        tasks = filterTasksByTag(tasks, target.tag)
      if (!options.all && !options.statusCsv)
        tasks = tasks.filter(t => t.value?.status !== 'completed')
      if (options.statusCsv) {
        const statuses = new Set(options.statusCsv.split(',').map(parseTodoStatus))
        tasks = tasks.filter(t => t.value && statuses.has(t.value.status))
      }
      if (options.assignee) {
        const targetUid = options.assignee === 'me'
          ? options.currentUid
          : options.assignee.trim()
        tasks = tasks.filter(t => t.value?.assigneeUid === targetUid)
      }
      const wrapped = tasks.map(t => ({
        raw: t,
        presentation: toSharedPresentation(t, snapshot.list.id, snapshot.list.title),
      }))
      const filtered = filterAndSortPresentations(wrapped, options)
      const finalTasks = filtered.items.map(i => i.raw)
      const finalPresentations = filtered.items.map(i => i.presentation)
      const countLabel = filtered.truncated
        ? `${finalPresentations.length}/${filtered.totalCount} 项`
        : `${finalPresentations.length} 项`
      const header = `${snapshot.list.title}${target.tag
        ? ` (#${target.tag})`
        : ''} · ${countLabel}`
      return {
        header,
        json: { list: snapshot.list, tag: target.tag ?? null, tasks: finalTasks },
        tasks: finalPresentations,
        compactTasks: finalPresentations.map(toCompactTaskItem),
        totalCount: filtered.totalCount,
        truncated: filtered.truncated,
      }
    },
    async getTask(idOrPrefix) {
      const snapshot = await fetchSnapshot()
      const task = findTaskByIdOrPrefix(snapshot, idOrPrefix)
      return {
        json: { list: snapshot.list, task },
        task: toSharedPresentation(task, snapshot.list.id, snapshot.list.title),
      }
    },
    async addTask(input) {
      if (input.myDayDate !== undefined)
        throw new YunleTodoError(400, 'invalid_args', '共享待办不支持「我的一天」字段')
      if (input.reminderDateTime || input.additionalReminders?.length || input.recurrence) {
        throw new YunleTodoError(
          400,
          'unsupported_shared_feature',
          '共享清单待办不支持提醒或重复规则字段',
        )
      }
      const tagInputs = [
        ...(target.tag
          ? [target.tag]
          : []),
        ...(input.tags ?? []),
      ]
      const tags = tagInputs.length > 0
        ? normalizeTags(tagInputs)
        : undefined
      const stableTaskId = input.taskId ?? (input.mutationId
        ? deterministicUuid(`${input.mutationId}:task`)
        : undefined)
      const steps = input.steps?.map((displayName, idx) => {
        const clean = validateStepDisplayName(displayName)
        return {
          id: input.mutationId
            ? deterministicUuid(`${input.mutationId}:step:${idx}:${clean}`)
            : randomUUID(),
          displayName: clean,
          isChecked: false,
        }
      })
      const value: SharedTaskValue = {
        title: input.title,
        status: 'notStarted',
        ...(input.importance && input.importance !== 'normal'
          ? { importance: input.importance }
          : {}),
        ...(input.note
          ? {
              body: { content: input.note, contentType: 'text' },
            }
          : {}),
        ...(input.dueDateTime
          ? { dueDateTime: input.dueDateTime }
          : input.due
            ? {
                dueDateTime: {
                  dateTime: input.due.trim(),
                },
              }
            : {}),
        ...(steps?.length
          ? { checklistItems: steps }
          : {}),
        ...(input.links?.length
          ? { linkedResources: input.links }
          : {}),
        ...(tags?.length
          ? { tags }
          : {}),
        ...(input.assignMeUid
          ? { assigneeUid: input.assignMeUid }
          : {}),
      }
      const result = await client.createSharedTask(target.listId, value, {
        ...(stableTaskId
          ? { taskId: stableTaskId }
          : {}),
        ...(input.mutationId
          ? { mutationId: input.mutationId }
          : {}),
      })
      return {
        json: result as unknown as Record<string, unknown>,
        task: toSharedPresentation(result.task),
      }
    },
    async updateTask(idOrPrefix, spec, options) {
      if (spec.targetListId !== undefined || options?.moveTo !== undefined)
        throw new YunleTodoError(400, 'unsupported_for_shared', '共享待办暂不支持跨清单移动')
      if (spec.myDayDate !== undefined)
        throw new YunleTodoError(400, 'invalid_args', '共享待办不支持「我的一天」字段')
      if (
        spec.reminderDateTime !== undefined
        || spec.additionalReminders !== undefined
        || spec.recurrence !== undefined
        || options?.buildRecurrence
      ) {
        throw new YunleTodoError(
          400,
          'unsupported_shared_feature',
          '共享清单待办不支持提醒或重复规则字段',
        )
      }
      if (hasStepRefs(options?.stepRefs)) {
        const snapshot = await fetchSnapshot()
        const task = findTaskByIdOrPrefix(snapshot, idOrPrefix)
        const mergedSpec = mergeSharedStepRefsIntoSpec(task, spec, options!.stepRefs!)
        const result = await client.updateSharedTask(target.listId, task.id, mergedSpec, { baseSnapshot: snapshot })
        return {
          json: result as unknown as Record<string, unknown>,
          task: toSharedPresentation(result.task, snapshot.list.id, snapshot.list.title),
        }
      }
      const result = await client.updateSharedTask(target.listId, idOrPrefix, spec)
      return {
        json: result as unknown as Record<string, unknown>,
        task: toSharedPresentation(result.task, target.listId, target.listTitle),
      }
    },
    async stepTask(idOrPrefix, action, args) {
      if (action === 'add') {
        const text = Array.isArray(args)
          ? args.join(' ').trim()
          : args
        const result = await client.updateSharedTask(target.listId, idOrPrefix, {
          addSteps: [text],
        })
        return {
          json: result as unknown as Record<string, unknown>,
          task: toSharedPresentation(result.task, target.listId, target.listTitle),
        }
      }
      const rawTargets = Array.isArray(args)
        ? args
        : [args]
      const snapshot = await fetchSnapshot()
      const task = findTaskByIdOrPrefix(snapshot, idOrPrefix)
      const stepRefs: StepMutationRefs = action === 'remove'
        ? { remove: rawTargets }
        : action === 'check'
          ? { check: rawTargets }
          : { uncheck: rawTargets }
      const mergedSpec = mergeSharedStepRefsIntoSpec(task, {}, stepRefs)
      const result = await client.updateSharedTask(
        target.listId,
        task.id,
        mergedSpec,
        { baseSnapshot: snapshot },
      )
      return {
        json: result as unknown as Record<string, unknown>,
        task: toSharedPresentation(result.task, snapshot.list.id, snapshot.list.title),
      }
    },
    async moveTask() {
      throw new YunleTodoError(400, 'unsupported_for_shared', '共享待办暂不支持跨清单移动，仅支持在个人清单与收件箱之间移动')
    },
    async deleteTask(idOrPrefix, options) {
      const result = await client.deleteSharedTask(target.listId, idOrPrefix, {
        ...(options?.mutationId
          ? { mutationId: options.mutationId }
          : {}),
      })
      return {
        json: result as unknown as Record<string, unknown>,
        deletedTask: toSharedPresentation(result.deletedTask),
      }
    },
  }
}

export function createTaskAdapter(client: YunleTodoClient, target: TaskTarget): TaskAdapter {
  return target.scope === 'personal'
    ? createPersonalTaskAdapter(client, target)
    : createSharedTaskAdapter(client, target)
}
