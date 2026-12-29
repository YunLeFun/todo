import type { EntitlementResolver } from '../entitlements/types.js'
import type {
  SharedListLimits,
  SharedListRole,
  SharedListStore,
  SharedListSummary,
  SharedTaskChecklistItem,
  SharedTaskLinkedResource,
  SharedTaskRecord,
  SharedTaskValue,
} from '../shared/types.js'
import type {
  TodoListGroupRef,
  TodoListValue,
  TodoRecord,
  TodoStatus,
  TodoTaskValue,
} from '../todo/types.js'
import { sha256Bytes } from '../crypto.js'
import { isValidTimeZone } from '../integrations/todo-summary.js'
import {
  MAX_SHARED_CHECKLIST_ITEMS,
  MAX_SHARED_LINKED_RESOURCES,
  validateSharedMutationRequest,
  validateSharedUuid,
} from '../shared/validation.js'
import {
  codePointLength,
  hasUnpairedSurrogate,
  isPlainObject,
  MutationValidationError,
  normalizeTagName,
  parseUuidToCanonical,
  VALID_STATUSES,
  validateMutationRequest,
} from '../todo/validation.js'

const DATE_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const VALID_IMPORTANCE = new Set(['low', 'normal', 'high'])
const PERSONAL_MAX_TAGS = 20
const PERSONAL_MAX_TAG_LENGTH = 64
const SEARCH_MAX_TAGS = 10
const SEARCH_MAX_QUERY_LENGTH = 200
const SEARCH_DEFAULT_LIMIT = 20
const SEARCH_MAX_LIMIT = 100
const NOTE_MAX_CODE_POINTS = 20_000
const NOTE_PREVIEW_MAX_CODE_POINTS = 140
const TITLE_MAX_CODE_POINTS = 512

const CHECKLIST_ALLOWED_KEYS = new Set(['id', 'displayName', 'isChecked'])
const LINKED_RESOURCE_ALLOWED_KEYS = new Set(['id', 'webUrl', 'displayName'])
const SEARCH_ALLOWED_KEYS = new Set([
  'scope',
  'listId',
  'inbox',
  'query',
  'status',
  'includeCompleted',
  'tags',
  'limit',
])
const GET_TASK_ALLOWED_KEYS = new Set(['scope', 'taskId', 'listId'])
const CREATE_PERSONAL_ALLOWED_KEYS = new Set([
  'scope',
  'taskId',
  'mutationId',
  'listId',
  'title',
  'notes',
  'dueDate',
  'timeZone',
  'importance',
  'tags',
  'checklistItems',
  'linkedResources',
  'myDayDate',
  'reminderAt',
])
const CREATE_SHARED_ALLOWED_KEYS = new Set([
  'scope',
  'taskId',
  'mutationId',
  'listId',
  'membershipInstanceId',
  'title',
  'notes',
  'dueDate',
  'timeZone',
  'importance',
  'tags',
  'checklistItems',
  'linkedResources',
  'assigneeUid',
])

export type BotTodoScope = 'personal' | 'shared'
export type BotTodoSearchScope = 'all' | 'personal' | 'shared'
export type BotTaskImportance = 'low' | 'normal' | 'high'

export interface BotTaskChecklistItem {
  id: string
  displayName: string
  isChecked: boolean
}

export interface BotTaskLinkedResource {
  id?: string
  webUrl: string
  displayName?: string
}

export interface BotPersonalListSummary {
  id: string
  title: string
  version: number
  group?: TodoListGroupRef
  activeTaskCount: number
  completedTaskCount: number
  updatedAt: string
}

export interface BotInboxSummary {
  activeTaskCount: number
  completedTaskCount: number
}

export interface BotListsDirectoryResult {
  inbox: BotInboxSummary
  personalLists: BotPersonalListSummary[]
  sharedLists: SharedListSummary[]
  sharedListsAvailable: boolean
}

export interface BotCompactTask {
  scope: BotTodoScope
  listId: string | null
  listTitle: string
  taskId: string
  shortId: string
  version: number
  title: string
  status: TodoStatus
  importance: BotTaskImportance
  tags: string[]
  dueDate: string | null
  myDayDate: string | null
  assigneeUid: string | null
  stepProgress: string | null
  linkCount: number
  hasNote: boolean
  notePreview: string | null
  updatedAt: string
  listRevision?: string
  membershipInstanceId?: string
}

export interface BotSearchTasksResult {
  items: BotCompactTask[]
  totalCount: number
  returnedCount: number
  truncated: boolean
}

export interface BotTaskDetail {
  scope: BotTodoScope
  listId: string | null
  listTitle: string
  taskId: string
  version: number
  title: string
  status: TodoStatus
  importance: BotTaskImportance
  notes: string | null
  tags: string[]
  dueDate: string | null
  dueDateTime: { dateTime: string, timeZone?: string } | null
  myDayDate: string | null
  assigneeUid: string | null
  checklistItems: BotTaskChecklistItem[]
  linkedResources: BotTaskLinkedResource[]
  createdAt: string | null
  updatedAt: string
  listRevision?: string
  membershipInstanceId?: string
}

export type BotCreateTaskV2Outcome
  = | {
    scope: 'personal'
    listId: string | null
    taskId: string
    version: number
    record: TodoRecord
    task: BotTaskDetail
  }
  | {
    scope: 'shared'
    listId: string
    taskId: string
    version: number
    listRevision: string
    membershipInstanceId: string
    notifyUids: string[]
    task: BotTaskDetail
  }

export interface TodoDomainServiceDeps {
  store: import('../todo/store.js').TodoStore
  sharedStore?: SharedListStore
  sharedLimits?: SharedListLimits
  entitlementResolver?: EntitlementResolver
  now?: () => number
}

export class BotDomainError extends Error {
  readonly status: 400 | 402 | 403 | 404 | 409 | 413 | 503
  readonly code: string
  readonly extra?: Record<string, unknown>

  constructor(
    status: 400 | 402 | 403 | 404 | 409 | 413 | 503,
    code: string,
    message: string,
    extra?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'BotDomainError'
    this.status = status
    this.code = code
    this.extra = extra
  }
}

function assertAllowedKeys(raw: Record<string, unknown>, allowed: Set<string>, code = 'invalid_value'): void {
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key))
      throw new MutationValidationError(400, code, `不支持的字段: ${key}`)
  }
}

function assertSafeString(value: string, code: string, label: string): void {
  if (value.includes('\0') || hasUnpairedSurrogate(value))
    throw new MutationValidationError(400, code, `${label} 不能包含空字符或无效 Unicode 代理项`)
}

function truncateCodePoints(value: string, maxCodePoints: number): string {
  const chars = [...value]
  if (chars.length <= maxCodePoints)
    return value
  return `${chars.slice(0, maxCodePoints).join('').trimEnd()}…`
}

/**
 * Derive a deterministic RFC 4122 v5-shaped UUID from an arbitrary UTF-8 seed.
 * Uses Web Crypto so it runs identically on Node.js and Cloudflare Workers,
 * matching `packages/cli` `deterministicUuid` byte-for-byte.
 */
export async function deterministicUuidFromSeed(seed: string): Promise<string> {
  const digest = await sha256Bytes(seed)
  const bytes = new Uint8Array(digest.slice(0, 16))
  bytes[6] = (bytes[6] & 0x0F) | 0x50
  bytes[8] = (bytes[8] & 0x3F) | 0x80
  const hex = [...bytes].map(b => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

/**
 * Derive a deterministic checklist step ID for idempotent Bot task creation.
 */
export async function deterministicBotStepId(
  taskId: string,
  stepIndex: number,
  displayName: string,
): Promise<string> {
  return deterministicUuidFromSeed(`yunle-todo-bot-step-v1:${taskId.toLowerCase()}:${stepIndex}:${displayName.trim()}`)
}

/**
 * Strictly validate a `YYYY-MM-DD` calendar date key.
 */
export function validateStrictDateKey(
  raw: unknown,
  code = 'invalid_date',
  label = '日期',
): string {
  if (typeof raw !== 'string')
    throw new MutationValidationError(400, code, `${label} 必须是 YYYY-MM-DD 格式字符串`)
  assertSafeString(raw, code, label)
  const trimmed = raw.trim()
  const match = DATE_KEY_RE.exec(trimmed)
  if (!match)
    throw new MutationValidationError(400, code, `${label} 必须是 YYYY-MM-DD 格式`)
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const probe = new Date(Date.UTC(year, month - 1, day))
  if (
    probe.getUTCFullYear() !== year
    || probe.getUTCMonth() !== month - 1
    || probe.getUTCDate() !== day
  ) {
    throw new MutationValidationError(400, code, `${label} 不是有效的日历日期`)
  }
  return trimmed
}

/**
 * Normalize a Bot due-date input (`YYYY-MM-DD` or ISO timestamp) and optional IANA timezone.
 */
export function normalizeBotDueDateTime(
  raw: unknown,
  timeZoneRaw?: unknown,
): { dateTime: string, timeZone: string } {
  let timeZone = 'Asia/Shanghai'
  if (timeZoneRaw !== undefined && timeZoneRaw !== null) {
    if (typeof timeZoneRaw !== 'string')
      throw new MutationValidationError(400, 'invalid_time_zone', 'timeZone 必须是字符串')
    assertSafeString(timeZoneRaw, 'invalid_time_zone', 'timeZone')
    const tz = timeZoneRaw.trim()
    if (!tz || !isValidTimeZone(tz))
      throw new MutationValidationError(400, 'invalid_time_zone', 'timeZone 不是有效的 IANA 时区')
    timeZone = tz
  }
  if (typeof raw !== 'string')
    throw new MutationValidationError(400, 'invalid_date', 'dueDate 必须是日期字符串')
  assertSafeString(raw, 'invalid_date', 'dueDate')
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 64)
    throw new MutationValidationError(400, 'invalid_date', 'dueDate 格式无效')
  if (DATE_KEY_RE.test(trimmed)) {
    const key = validateStrictDateKey(trimmed, 'invalid_date', 'dueDate')
    return {
      dateTime: `${key}T00:00:00`,
      timeZone,
    }
  }
  if (Number.isNaN(Date.parse(trimmed)))
    throw new MutationValidationError(400, 'invalid_date', 'dueDate 不是合法的 ISO 日期')
  return {
    dateTime: trimmed,
    timeZone,
  }
}

/**
 * Normalize and deduplicate personal task tags (strips leading `#`, case-insensitive dedupe preserving first casing).
 */
export function normalizePersonalTagsInput(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length > PERSONAL_MAX_TAGS)
    throw new MutationValidationError(400, 'invalid_tags', `tags 必须是长度不超过 ${PERSONAL_MAX_TAGS} 的字符串数组`)
  const deduped: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string')
      throw new MutationValidationError(400, 'invalid_tags', 'tags 元素必须是字符串')
    assertSafeString(item, 'invalid_tags', 'tags')
    const clean = normalizeTagName(item)
    if (!clean || codePointLength(clean) > PERSONAL_MAX_TAG_LENGTH)
      throw new MutationValidationError(400, 'invalid_tags', `单个标签长度必须在 1-${PERSONAL_MAX_TAG_LENGTH} 个字符之间`)
    const key = clean.toLowerCase()
    if (seen.has(key))
      continue
    seen.add(key)
    deduped.push(clean)
  }
  return deduped
}

/**
 * Normalize checklist items and assign deterministic IDs when callers omit `id`.
 */
export async function normalizeChecklistInput(
  raw: unknown,
  taskId: string,
  maxItems = MAX_SHARED_CHECKLIST_ITEMS,
): Promise<BotTaskChecklistItem[]> {
  if (!Array.isArray(raw) || raw.length > maxItems)
    throw new MutationValidationError(400, 'invalid_value', `checklistItems 数量不能超过 ${maxItems} 条`)
  const items: BotTaskChecklistItem[] = []
  const seenIds = new Set<string>()
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i]
    if (!isPlainObject(entry))
      throw new MutationValidationError(400, 'invalid_value', 'checklistItems 元素必须是对象')
    assertAllowedKeys(entry, CHECKLIST_ALLOWED_KEYS)
    if (typeof entry.displayName !== 'string')
      throw new MutationValidationError(400, 'invalid_value', '子步骤 displayName 必须是字符串')
    assertSafeString(entry.displayName, 'invalid_value', '子步骤 displayName')
    const displayName = entry.displayName.trim()
    if (!displayName || codePointLength(displayName) > 512)
      throw new MutationValidationError(400, 'invalid_value', '子步骤名称不能为空且不超过 512 个字符')

    let isChecked = false
    if (entry.isChecked !== undefined) {
      if (typeof entry.isChecked !== 'boolean')
        throw new MutationValidationError(400, 'invalid_value', '子步骤 isChecked 必须是布尔值')
      isChecked = entry.isChecked
    }

    let id: string
    if (entry.id !== undefined) {
      if (typeof entry.id !== 'string')
        throw new MutationValidationError(400, 'invalid_value', '子步骤 id 必须是字符串')
      assertSafeString(entry.id, 'invalid_value', '子步骤 id')
      const trimmedId = entry.id.trim()
      if (!trimmedId || codePointLength(trimmedId) > 64)
        throw new MutationValidationError(400, 'invalid_value', '子步骤 id 长度必须在 1-64 个字符之间')
      id = trimmedId
    }
    else {
      id = await deterministicBotStepId(taskId, i, displayName)
    }

    if (seenIds.has(id))
      throw new MutationValidationError(400, 'invalid_value', `存在重复的子步骤 id: ${id}`)
    seenIds.add(id)
    items.push({ id, displayName, isChecked })
  }
  return items
}

/**
 * Normalize linked resources ensuring strict `http:` / `https:` URLs and bounded lengths.
 */
export function normalizeLinkedResourcesInput(
  raw: unknown,
  maxItems = MAX_SHARED_LINKED_RESOURCES,
): BotTaskLinkedResource[] {
  if (!Array.isArray(raw) || raw.length > maxItems)
    throw new MutationValidationError(400, 'invalid_value', `linkedResources 数量不能超过 ${maxItems} 条`)
  return raw.map((entry) => {
    if (!isPlainObject(entry))
      throw new MutationValidationError(400, 'invalid_value', 'linkedResources 元素必须是对象')
    assertAllowedKeys(entry, LINKED_RESOURCE_ALLOWED_KEYS)
    if (typeof entry.webUrl !== 'string')
      throw new MutationValidationError(400, 'invalid_value', '关联链接 webUrl 必须是字符串')
    assertSafeString(entry.webUrl, 'invalid_value', '关联链接 webUrl')
    const webUrl = entry.webUrl.trim()
    if (!webUrl || webUrl.length > 2048)
      throw new MutationValidationError(400, 'invalid_value', '关联链接 webUrl 长度必须在 1-2048 个字符之间')
    let parsed: URL
    try {
      parsed = new URL(webUrl)
    }
    catch {
      throw new MutationValidationError(400, 'invalid_value', '关联链接 webUrl 不是有效的 URL')
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
      throw new MutationValidationError(400, 'invalid_value', '关联链接仅允许 http 或 https 协议')

    const result: BotTaskLinkedResource = { webUrl }
    if (entry.id !== undefined) {
      if (typeof entry.id !== 'string')
        throw new MutationValidationError(400, 'invalid_value', '关联链接 id 必须是字符串')
      assertSafeString(entry.id, 'invalid_value', '关联链接 id')
      const trimmedId = entry.id.trim()
      if (!trimmedId || codePointLength(trimmedId) > 64)
        throw new MutationValidationError(400, 'invalid_value', '关联链接 id 长度必须在 1-64 个字符之间')
      result.id = trimmedId
    }
    if (entry.displayName !== undefined) {
      if (typeof entry.displayName !== 'string')
        throw new MutationValidationError(400, 'invalid_value', '关联链接标题必须是字符串')
      assertSafeString(entry.displayName, 'invalid_value', '关联链接标题')
      if (codePointLength(entry.displayName) > 256)
        throw new MutationValidationError(400, 'invalid_value', '关联链接标题不能超过 256 个字符')
      const trimmedName = entry.displayName.trim()
      if (trimmedName)
        result.displayName = trimmedName
    }
    return result
  })
}

function readTaskNotes(rawBody: unknown): string | null {
  if (typeof rawBody === 'string') {
    return rawBody.trim()
      ? rawBody
      : null
  }
  if (isPlainObject(rawBody) && typeof rawBody.content === 'string') {
    return rawBody.content.trim()
      ? rawBody.content
      : null
  }
  return null
}

function buildNotePreview(notes: string | null): string | null {
  if (!notes)
    return null
  const collapsed = notes.replace(/\s+/g, ' ').trim()
  if (!collapsed)
    return null
  return truncateCodePoints(collapsed, NOTE_PREVIEW_MAX_CODE_POINTS)
}

function readNormalizedImportance(raw: unknown): BotTaskImportance {
  if (raw === 'high' || raw === 'low' || raw === 'normal')
    return raw
  return 'normal'
}

function readDueDateTime(raw: unknown): { dateTime: string, timeZone?: string } | null {
  if (!isPlainObject(raw) || typeof raw.dateTime !== 'string' || !raw.dateTime.trim())
    return null
  const dt: { dateTime: string, timeZone?: string } = {
    dateTime: raw.dateTime.trim(),
  }
  if (typeof raw.timeZone === 'string' && raw.timeZone.trim())
    dt.timeZone = raw.timeZone.trim()
  return dt
}

function extractDueDateKeyFromField(raw: { dateTime: string, timeZone?: string } | null): string | null {
  if (!raw)
    return null
  const match = DATE_KEY_RE.exec(raw.dateTime.slice(0, 10))
  return match ? match[0] : null
}

function readChecklist(raw: unknown): BotTaskChecklistItem[] {
  if (!Array.isArray(raw))
    return []
  const items: BotTaskChecklistItem[] = []
  for (const entry of raw) {
    if (!isPlainObject(entry) || typeof entry.displayName !== 'string')
      continue
    items.push({
      id: typeof entry.id === 'string'
        ? entry.id
        : '',
      displayName: entry.displayName,
      isChecked: Boolean(entry.isChecked),
    })
  }
  return items
}

function readLinkedResources(raw: unknown): BotTaskLinkedResource[] {
  if (!Array.isArray(raw))
    return []
  const items: BotTaskLinkedResource[] = []
  for (const entry of raw) {
    if (!isPlainObject(entry) || typeof entry.webUrl !== 'string' || !entry.webUrl.trim())
      continue
    const item: BotTaskLinkedResource = {
      webUrl: entry.webUrl.trim(),
    }
    if (typeof entry.id === 'string' && entry.id.trim())
      item.id = entry.id.trim()
    if (typeof entry.displayName === 'string' && entry.displayName.trim())
      item.displayName = entry.displayName.trim()
    items.push(item)
  }
  return items
}

function readTags(raw: unknown): string[] {
  if (!Array.isArray(raw))
    return []
  const tags: string[] = []
  const seen = new Set<string>()
  for (const entry of raw) {
    if (typeof entry !== 'string')
      continue
    const clean = normalizeTagName(entry)
    if (!clean)
      continue
    const key = clean.toLowerCase()
    if (seen.has(key))
      continue
    seen.add(key)
    tags.push(clean)
  }
  return tags
}

function buildStepProgress(items: BotTaskChecklistItem[]): string | null {
  if (items.length === 0)
    return null
  const checked = items.filter(item => item.isChecked).length
  return `${checked}/${items.length}`
}

/**
 * Compute live personal list summaries and inbox counts from exported records.
 */
export function projectPersonalListDirectory(records: TodoRecord[]): {
  inbox: BotInboxSummary
  personalLists: BotPersonalListSummary[]
  listTitleById: Map<string, string>
} {
  const listById = new Map<string, BotPersonalListSummary>()
  const listTitleById = new Map<string, string>()
  const inbox: BotInboxSummary = {
    activeTaskCount: 0,
    completedTaskCount: 0,
  }

  for (const record of records) {
    if (record.kind !== 'list' || record.deletedAt !== null || !record.value)
      continue
    const val = record.value as TodoListValue
    const summary: BotPersonalListSummary = {
      id: record.id,
      title: val.title,
      version: record.version,
      ...(val.group
        ? {
            group: { id: val.group.id, name: val.group.name },
          }
        : {}),
      activeTaskCount: 0,
      completedTaskCount: 0,
      updatedAt: record.updatedAt,
    }
    listById.set(record.id, summary)
    listTitleById.set(record.id, val.title)
  }

  for (const record of records) {
    if (record.kind !== 'task' || record.deletedAt !== null || !record.value)
      continue
    const val = record.value as TodoTaskValue
    const isCompleted = val.status === 'completed'
    const listId = typeof val.listId === 'string' && val.listId.trim()
      ? val.listId.trim().toLowerCase()
      : null
    if (!listId) {
      if (isCompleted)
        inbox.completedTaskCount += 1
      else
        inbox.activeTaskCount += 1
      continue
    }
    const list = listById.get(listId)
    if (!list)
      continue
    if (isCompleted)
      list.completedTaskCount += 1
    else
      list.activeTaskCount += 1
  }

  const personalLists = [
    ...listById.values(),
  ].sort((a, b) => {
    const titleDiff = a.title.localeCompare(b.title, 'zh-CN')
    return titleDiff !== 0
      ? titleDiff
      : a.id.localeCompare(b.id)
  })

  return {
    inbox,
    personalLists,
    listTitleById,
  }
}

/**
 * Project a live personal task record into the compact search payload.
 */
export function projectPersonalCompactTask(
  record: TodoRecord,
  listTitleById: ReadonlyMap<string, string>,
): BotCompactTask {
  const val = record.value as TodoTaskValue
  const listId = typeof val.listId === 'string' && val.listId.trim()
    ? val.listId.trim().toLowerCase()
    : null
  const listTitle = listId
    ? (listTitleById.get(listId) ?? '未知清单')
    : '收件箱'
  const notes = readTaskNotes(val.body)
  const dueDateTime = readDueDateTime(val.dueDateTime)
  const checklistItems = readChecklist(val.checklistItems)
  const linkedResources = readLinkedResources(val.linkedResources)
  const myDayDate = typeof val.myDayDate === 'string' && val.myDayDate.trim()
    ? val.myDayDate.trim()
    : null

  return {
    scope: 'personal',
    listId,
    listTitle,
    taskId: record.id,
    shortId: record.id.slice(0, 8),
    version: record.version,
    title: val.title,
    status: val.status,
    importance: readNormalizedImportance(val.importance),
    tags: readTags(val.tags),
    dueDate: extractDueDateKeyFromField(dueDateTime),
    myDayDate,
    assigneeUid: null,
    stepProgress: buildStepProgress(checklistItems),
    linkCount: linkedResources.length,
    hasNote: notes !== null,
    notePreview: buildNotePreview(notes),
    updatedAt: record.updatedAt,
  }
}

/**
 * Project a live personal task record into the full detail view.
 */
export function projectPersonalTaskDetail(
  record: TodoRecord,
  listTitleById: ReadonlyMap<string, string>,
): BotTaskDetail {
  const val = record.value as TodoTaskValue
  const listId = typeof val.listId === 'string' && val.listId.trim()
    ? val.listId.trim().toLowerCase()
    : null
  const listTitle = listId
    ? (listTitleById.get(listId) ?? '未知清单')
    : '收件箱'
  const dueDateTime = readDueDateTime(val.dueDateTime)
  const myDayDate = typeof val.myDayDate === 'string' && val.myDayDate.trim()
    ? val.myDayDate.trim()
    : null

  return {
    scope: 'personal',
    listId,
    listTitle,
    taskId: record.id,
    version: record.version,
    title: val.title,
    status: val.status,
    importance: readNormalizedImportance(val.importance),
    notes: readTaskNotes(val.body),
    tags: readTags(val.tags),
    dueDate: extractDueDateKeyFromField(dueDateTime),
    dueDateTime,
    myDayDate,
    assigneeUid: null,
    checklistItems: readChecklist(val.checklistItems),
    linkedResources: readLinkedResources(val.linkedResources),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  }
}

/**
 * Project a live shared task record into the compact search payload.
 */
export function projectSharedCompactTask(
  task: SharedTaskRecord,
  meta: { listId: string, listTitle: string, listRevision: string, membershipInstanceId: string },
): BotCompactTask {
  const val = task.value as SharedTaskValue
  const notes = readTaskNotes(val.body)
  const dueDateTime = readDueDateTime(val.dueDateTime)
  const checklistItems = readChecklist(val.checklistItems)
  const linkedResources = readLinkedResources(val.linkedResources)

  return {
    scope: 'shared',
    listId: meta.listId,
    listTitle: meta.listTitle,
    taskId: task.id,
    shortId: task.id.slice(0, 8),
    version: task.version,
    title: val.title,
    status: val.status,
    importance: readNormalizedImportance(val.importance),
    tags: readTags(val.tags),
    dueDate: extractDueDateKeyFromField(dueDateTime),
    myDayDate: null,
    assigneeUid: val.assigneeUid ?? null,
    stepProgress: buildStepProgress(checklistItems),
    linkCount: linkedResources.length,
    hasNote: notes !== null,
    notePreview: buildNotePreview(notes),
    updatedAt: task.updatedAt,
    listRevision: meta.listRevision,
    membershipInstanceId: meta.membershipInstanceId,
  }
}

/**
 * Project a live shared task record into the full detail view.
 */
export function projectSharedTaskDetail(
  task: SharedTaskRecord,
  meta: { listId: string, listTitle: string, listRevision: string, membershipInstanceId: string, role?: SharedListRole },
): BotTaskDetail {
  const val = task.value as SharedTaskValue
  const dueDateTime = readDueDateTime(val.dueDateTime)

  return {
    scope: 'shared',
    listId: meta.listId,
    listTitle: meta.listTitle,
    taskId: task.id,
    version: task.version,
    title: val.title,
    status: val.status,
    importance: readNormalizedImportance(val.importance),
    notes: readTaskNotes(val.body),
    tags: readTags(val.tags),
    dueDate: extractDueDateKeyFromField(dueDateTime),
    dueDateTime,
    myDayDate: null,
    assigneeUid: val.assigneeUid ?? null,
    checklistItems: readChecklist(val.checklistItems),
    linkedResources: readLinkedResources(val.linkedResources),
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    listRevision: meta.listRevision,
    membershipInstanceId: meta.membershipInstanceId,
  }
}

interface SearchCandidate {
  compact: BotCompactTask
  searchableText: string
}

function buildSearchableText(
  title: string,
  notes: string | null,
  tags: string[],
  checklistItems: BotTaskChecklistItem[],
): string {
  return [
    title,
    notes ?? '',
    ...tags,
    ...checklistItems.map(item => item.displayName),
  ].join('\n').toLowerCase()
}

function parseOptionalCreateText(
  raw: unknown,
  code: string,
  label: string,
  maxCodePoints: number,
): string | null | undefined {
  if (raw === undefined)
    return undefined
  if (raw === null)
    return null
  if (typeof raw !== 'string')
    throw new MutationValidationError(400, code, `${label} 必须是字符串或 null`)
  assertSafeString(raw, code, label)
  if (codePointLength(raw) > maxCodePoints)
    throw new MutationValidationError(400, code, `${label} 不能超过 ${maxCodePoints} 个字符`)
  return raw
}

function parseRequiredUuidField(raw: unknown, code: string, label: string): string {
  if (typeof raw !== 'string')
    throw new MutationValidationError(400, code, `${label} 必须是合法的 UUID`)
  const canonical = parseUuidToCanonical(raw.trim())
  if (!canonical)
    throw new MutationValidationError(400, code, `${label} 必须是合法的 UUID`)
  return canonical
}

/**
 * Create the pure, transport-agnostic Todo domain service used by `/internal/bot/todos/v2/*`
 * and future protocol adapters (such as Remote MCP).
 */
export function createTodoDomainService(deps: TodoDomainServiceDeps) {
  const nowFn = deps.now ?? (() => Date.now())

  async function listDirectory(uid: string): Promise<BotListsDirectoryResult> {
    const records = await deps.store.exportLiveRecords(uid)
    const { inbox, personalLists } = projectPersonalListDirectory(records)
    if (!deps.sharedStore) {
      return {
        inbox,
        personalLists,
        sharedLists: [],
        sharedListsAvailable: false,
      }
    }
    const sharedLists = await deps.sharedStore.listSharedLists(uid)
    return {
      inbox,
      personalLists,
      sharedLists,
      sharedListsAvailable: true,
    }
  }

  async function searchTasks(uid: string, rawInput: unknown): Promise<BotSearchTasksResult> {
    if (!isPlainObject(rawInput))
      throw new MutationValidationError(400, 'invalid_request', '请求体必须是 JSON 对象')
    assertAllowedKeys(rawInput, SEARCH_ALLOWED_KEYS, 'invalid_request')

    const scopeRaw = rawInput.scope === undefined
      ? 'all'
      : rawInput.scope
    if (scopeRaw !== 'all' && scopeRaw !== 'personal' && scopeRaw !== 'shared')
      throw new MutationValidationError(400, 'invalid_scope', 'scope 必须是 all、personal 或 shared')
    const scope: BotTodoSearchScope = scopeRaw

    let inboxFilter = false
    if (rawInput.inbox !== undefined) {
      if (typeof rawInput.inbox !== 'boolean')
        throw new MutationValidationError(400, 'invalid_request', 'inbox 必须是布尔值')
      inboxFilter = rawInput.inbox
    }

    let listIdFilter: string | null | undefined
    if (rawInput.listId !== undefined) {
      if (rawInput.listId === null) {
        if (scope === 'shared')
          throw new MutationValidationError(400, 'invalid_list_id', '共享清单筛选不支持 listId: null')
        listIdFilter = null
      }
      else {
        listIdFilter = parseRequiredUuidField(rawInput.listId, 'invalid_list_id', 'listId')
        if (scope === 'all')
          throw new MutationValidationError(400, 'invalid_request', '按 listId 搜索时必须显式指定 scope 为 personal 或 shared')
      }
    }

    if (inboxFilter && scope === 'shared')
      throw new MutationValidationError(400, 'invalid_request', 'shared 作用域不支持 inbox 筛选')
    if (inboxFilter && listIdFilter !== undefined && listIdFilter !== null)
      throw new MutationValidationError(400, 'invalid_request', 'inbox 筛选不能与指定 listId 同时使用')

    let queryLower = ''
    if (rawInput.query !== undefined && rawInput.query !== null) {
      if (typeof rawInput.query !== 'string')
        throw new MutationValidationError(400, 'invalid_request', 'query 必须是字符串')
      assertSafeString(rawInput.query, 'invalid_request', 'query')
      const trimmed = rawInput.query.trim()
      if (codePointLength(trimmed) > SEARCH_MAX_QUERY_LENGTH)
        throw new MutationValidationError(400, 'invalid_request', `query 不能超过 ${SEARCH_MAX_QUERY_LENGTH} 个字符`)
      queryLower = trimmed.toLowerCase()
    }

    let statusFilter: Set<TodoStatus> | null = null
    if (rawInput.status !== undefined) {
      if (!Array.isArray(rawInput.status) || rawInput.status.length === 0)
        throw new MutationValidationError(400, 'invalid_status', 'status 必须是非空状态数组')
      statusFilter = new Set()
      for (const entry of rawInput.status) {
        if (typeof entry !== 'string' || !VALID_STATUSES.has(entry))
          throw new MutationValidationError(400, 'invalid_status', 'status 包含无效的任务状态')
        statusFilter.add(entry as TodoStatus)
      }
    }

    let includeCompleted = false
    if (rawInput.includeCompleted !== undefined) {
      if (typeof rawInput.includeCompleted !== 'boolean')
        throw new MutationValidationError(400, 'invalid_request', 'includeCompleted 必须是布尔值')
      includeCompleted = rawInput.includeCompleted
    }

    const requiredTags: string[] = []
    if (rawInput.tags !== undefined) {
      if (!Array.isArray(rawInput.tags) || rawInput.tags.length === 0 || rawInput.tags.length > SEARCH_MAX_TAGS)
        throw new MutationValidationError(400, 'invalid_tags', `tags 必须是 1-${SEARCH_MAX_TAGS} 项的非空数组`)
      const seen = new Set<string>()
      for (const entry of rawInput.tags) {
        if (typeof entry !== 'string')
          throw new MutationValidationError(400, 'invalid_tags', 'tags 元素必须是字符串')
        assertSafeString(entry, 'invalid_tags', 'tags')
        const clean = normalizeTagName(entry).toLowerCase()
        if (!clean || codePointLength(clean) > PERSONAL_MAX_TAG_LENGTH)
          throw new MutationValidationError(400, 'invalid_tags', 'tags 元素无效')
        if (!seen.has(clean)) {
          seen.add(clean)
          requiredTags.push(clean)
        }
      }
    }

    let limit = SEARCH_DEFAULT_LIMIT
    if (rawInput.limit !== undefined) {
      if (
        typeof rawInput.limit !== 'number'
        || !Number.isInteger(rawInput.limit)
        || rawInput.limit < 1
        || rawInput.limit > SEARCH_MAX_LIMIT
      ) {
        throw new MutationValidationError(400, 'invalid_request', `limit 必须是 1-${SEARCH_MAX_LIMIT} 的整数`)
      }
      limit = rawInput.limit
    }

    const candidates: SearchCandidate[] = []
    const shouldQueryPersonal = scope === 'all' || scope === 'personal'
    const shouldQueryShared = (scope === 'all' || scope === 'shared') && !inboxFilter && listIdFilter !== null

    if (shouldQueryPersonal) {
      const records = await deps.store.exportLiveRecords(uid)
      const { listTitleById } = projectPersonalListDirectory(records)
      if (scope === 'personal' && typeof listIdFilter === 'string' && !listTitleById.has(listIdFilter))
        throw new BotDomainError(404, 'list_not_found', '指定的个人清单不存在')

      for (const record of records) {
        if (record.kind !== 'task' || record.deletedAt !== null || !record.value)
          continue
        const val = record.value as TodoTaskValue
        const taskListId = typeof val.listId === 'string' && val.listId.trim()
          ? val.listId.trim().toLowerCase()
          : null
        if (inboxFilter || listIdFilter === null) {
          if (taskListId !== null)
            continue
        }
        else if (typeof listIdFilter === 'string' && taskListId !== listIdFilter) {
          continue
        }
        const compact = projectPersonalCompactTask(record, listTitleById)
        candidates.push({
          compact,
          searchableText: buildSearchableText(val.title, readTaskNotes(val.body), compact.tags, readChecklist(val.checklistItems)),
        })
      }
    }

    if (shouldQueryShared) {
      if (!deps.sharedStore) {
        if (scope === 'shared')
          throw new BotDomainError(503, 'shared_lists_unavailable', '当前存储后端不支持共享清单')
      }
      else if (scope === 'shared' && typeof listIdFilter === 'string') {
        const snapRes = await deps.sharedStore.getSharedListSnapshot(uid, listIdFilter)
        if (snapRes.status === 'forbidden')
          throw new BotDomainError(403, 'not_a_member', '你已不在该共享清单中')
        if (snapRes.status === 'ok') {
          const header = snapRes.snapshot.list
          for (const task of snapRes.snapshot.tasks) {
            if (task.deletedAt !== null || !task.value)
              continue
            const compact = projectSharedCompactTask(task, {
              listId: header.id,
              listTitle: header.title,
              listRevision: header.listRevision,
              membershipInstanceId: header.membershipInstanceId,
            })
            candidates.push({
              compact,
              searchableText: buildSearchableText(task.value.title, readTaskNotes(task.value.body), compact.tags, readChecklist(task.value.checklistItems)),
            })
          }
        }
      }
      else {
        const lists = await deps.sharedStore.listSharedLists(uid)
        for (const list of lists) {
          const snapRes = await deps.sharedStore.getSharedListSnapshot(uid, list.id)
          if (snapRes.status !== 'ok')
            continue
          const header = snapRes.snapshot.list
          for (const task of snapRes.snapshot.tasks) {
            if (task.deletedAt !== null || !task.value)
              continue
            const compact = projectSharedCompactTask(task, {
              listId: header.id,
              listTitle: header.title,
              listRevision: header.listRevision,
              membershipInstanceId: header.membershipInstanceId,
            })
            candidates.push({
              compact,
              searchableText: buildSearchableText(task.value.title, readTaskNotes(task.value.body), compact.tags, readChecklist(task.value.checklistItems)),
            })
          }
        }
      }
    }

    const filtered = candidates.filter(({ compact, searchableText }) => {
      if (statusFilter) {
        if (!statusFilter.has(compact.status))
          return false
      }
      else if (!includeCompleted && compact.status === 'completed') {
        return false
      }
      if (requiredTags.length > 0) {
        const lowerTags = new Set(compact.tags.map(tag => tag.toLowerCase()))
        if (!requiredTags.every(tag => lowerTags.has(tag)))
          return false
      }
      if (queryLower && !searchableText.includes(queryLower))
        return false
      return true
    })

    filtered.sort((a, b) => {
      const updatedDiff = b.compact.updatedAt.localeCompare(a.compact.updatedAt)
      if (updatedDiff !== 0)
        return updatedDiff
      return a.compact.taskId.localeCompare(b.compact.taskId)
    })

    const sliced = filtered.slice(0, limit).map(entry => entry.compact)
    return {
      items: sliced,
      totalCount: filtered.length,
      returnedCount: sliced.length,
      truncated: filtered.length > sliced.length,
    }
  }

  async function getTask(uid: string, rawInput: unknown): Promise<BotTaskDetail> {
    if (!isPlainObject(rawInput))
      throw new MutationValidationError(400, 'invalid_request', '请求体必须是 JSON 对象')
    assertAllowedKeys(rawInput, GET_TASK_ALLOWED_KEYS, 'invalid_request')

    if (rawInput.scope !== 'personal' && rawInput.scope !== 'shared')
      throw new MutationValidationError(400, 'invalid_scope', 'scope 必须是 personal 或 shared')
    const taskId = parseRequiredUuidField(rawInput.taskId, 'invalid_id', 'taskId')

    if (rawInput.scope === 'shared') {
      if (!deps.sharedStore)
        throw new BotDomainError(503, 'shared_lists_unavailable', '当前存储后端不支持共享清单')
      const listId = parseRequiredUuidField(rawInput.listId, 'invalid_list_id', 'listId')
      const snapRes = await deps.sharedStore.getSharedListSnapshot(uid, listId)
      if (snapRes.status === 'forbidden')
        throw new BotDomainError(403, 'not_a_member', '你已不在该共享清单中')
      if (snapRes.status !== 'ok')
        throw new BotDomainError(404, 'task_not_found', '未找到目标共享任务')
      const found = snapRes.snapshot.tasks.find(task => task.id.toLowerCase() === taskId && task.deletedAt === null && task.value !== null)
      if (!found)
        throw new BotDomainError(404, 'task_not_found', '未找到目标共享任务')
      const header = snapRes.snapshot.list
      return projectSharedTaskDetail(found, {
        listId: header.id,
        listTitle: header.title,
        listRevision: header.listRevision,
        membershipInstanceId: header.membershipInstanceId,
        role: header.role,
      })
    }

    let expectedListId: string | null | undefined
    if (rawInput.listId !== undefined) {
      expectedListId = rawInput.listId === null
        ? null
        : parseRequiredUuidField(rawInput.listId, 'invalid_list_id', 'listId')
    }

    const records = await deps.store.exportLiveRecords(uid)
    const { listTitleById } = projectPersonalListDirectory(records)
    const found = records.find(
      record => record.kind === 'task'
        && record.id.toLowerCase() === taskId
        && record.deletedAt === null
        && record.value !== null,
    )
    if (!found)
      throw new BotDomainError(404, 'task_not_found', '未找到目标个人任务')

    const val = found.value as TodoTaskValue
    const actualListId = typeof val.listId === 'string' && val.listId.trim()
      ? val.listId.trim().toLowerCase()
      : null
    if (expectedListId !== undefined && actualListId !== expectedListId)
      throw new BotDomainError(404, 'task_not_found', '未找到目标个人任务')

    return projectPersonalTaskDetail(found, listTitleById)
  }

  async function createTaskV2(
    uid: string,
    delegateClient: string,
    rawInput: unknown,
  ): Promise<BotCreateTaskV2Outcome> {
    if (!isPlainObject(rawInput))
      throw new MutationValidationError(400, 'invalid_request', '请求体必须是 JSON 对象')
    if (rawInput.scope !== 'personal' && rawInput.scope !== 'shared')
      throw new MutationValidationError(400, 'invalid_scope', 'scope 必须是 personal 或 shared')
    const scope: BotTodoScope = rawInput.scope

    if (scope === 'personal')
      assertAllowedKeys(rawInput, CREATE_PERSONAL_ALLOWED_KEYS, 'invalid_value')
    else
      assertAllowedKeys(rawInput, CREATE_SHARED_ALLOWED_KEYS, 'invalid_value')

    const taskId = parseRequiredUuidField(rawInput.taskId, 'invalid_id', 'taskId')
    const mutationId = parseRequiredUuidField(rawInput.mutationId, 'invalid_id', 'mutationId')

    if (typeof rawInput.title !== 'string')
      throw new MutationValidationError(400, 'invalid_title', '标题不能为空且不超过 512 个字符')
    assertSafeString(rawInput.title, 'invalid_title', '标题')
    const title = rawInput.title.trim()
    if (!title || codePointLength(title) > TITLE_MAX_CODE_POINTS)
      throw new MutationValidationError(400, 'invalid_title', '标题不能为空且不超过 512 个字符')

    let importance: BotTaskImportance = 'normal'
    if (rawInput.importance !== undefined) {
      if (typeof rawInput.importance !== 'string' || !VALID_IMPORTANCE.has(rawInput.importance))
        throw new MutationValidationError(400, 'invalid_value', 'importance 取值无效')
      importance = rawInput.importance as BotTaskImportance
    }

    const notes = parseOptionalCreateText(rawInput.notes, 'invalid_value', 'notes', NOTE_MAX_CODE_POINTS)
    const hasDueDate = rawInput.dueDate !== undefined && rawInput.dueDate !== null
    const dueDateTime = hasDueDate
      ? normalizeBotDueDateTime(rawInput.dueDate, rawInput.timeZone)
      : null
    if (!hasDueDate && rawInput.timeZone !== undefined && rawInput.timeZone !== null) {
      if (typeof rawInput.timeZone !== 'string' || !isValidTimeZone(rawInput.timeZone.trim()))
        throw new MutationValidationError(400, 'invalid_time_zone', 'timeZone 不是有效的 IANA 时区')
    }

    const checklistItems = rawInput.checklistItems !== undefined
      ? await normalizeChecklistInput(rawInput.checklistItems, taskId)
      : undefined
    const linkedResources = rawInput.linkedResources !== undefined
      ? normalizeLinkedResourcesInput(rawInput.linkedResources)
      : undefined

    if (scope === 'personal') {
      if (!('listId' in rawInput))
        throw new MutationValidationError(400, 'invalid_list_id', 'personal 创建必须显式传入 listId（收件箱传 null）')
      let targetListId: string | null
      if (rawInput.listId === null) {
        targetListId = null
      }
      else {
        targetListId = parseRequiredUuidField(rawInput.listId, 'invalid_list_id', 'listId')
      }

      const myDayDate = rawInput.myDayDate !== undefined && rawInput.myDayDate !== null
        ? validateStrictDateKey(rawInput.myDayDate, 'invalid_my_day_date', 'myDayDate')
        : null

      let reminderAt: string | null = null
      if (rawInput.reminderAt !== undefined && rawInput.reminderAt !== null) {
        if (typeof rawInput.reminderAt !== 'string')
          throw new MutationValidationError(400, 'invalid_value', 'reminderAt 必须是合法的 ISO 时间字符串')
        assertSafeString(rawInput.reminderAt, 'invalid_value', 'reminderAt')
        const trimmedReminder = rawInput.reminderAt.trim()
        if (!trimmedReminder || trimmedReminder.length > 64 || Number.isNaN(Date.parse(trimmedReminder)))
          throw new MutationValidationError(400, 'invalid_value', 'reminderAt 必须是合法的 ISO 时间字符串')
        reminderAt = trimmedReminder
      }

      const tags = rawInput.tags !== undefined
        ? normalizePersonalTagsInput(rawInput.tags)
        : undefined

      const value: TodoTaskValue = {
        title,
        status: 'notStarted',
        importance,
      }
      if (targetListId !== null)
        value.listId = targetListId
      if (notes !== undefined && notes !== null && notes.trim()) {
        value.body = {
          content: notes,
          contentType: 'text',
        }
      }
      if (dueDateTime)
        value.dueDateTime = dueDateTime
      if (myDayDate)
        value.myDayDate = myDayDate
      if (reminderAt) {
        value.isReminderOn = true
        value.reminderDateTime = {
          dateTime: reminderAt,
          timeZone: 'UTC',
        }
      }
      if (tags && tags.length > 0)
        value.tags = tags
      if (checklistItems && checklistItems.length > 0)
        value.checklistItems = checklistItems
      if (linkedResources && linkedResources.length > 0)
        value.linkedResources = linkedResources

      const mutation = await validateMutationRequest({
        mutationId,
        id: taskId,
        kind: 'task',
        version: 0,
        value,
      }, {
        isWebClient: false,
        dialect: deps.store.dialect,
      })

      let maxTasks: number | null | undefined
      if (deps.entitlementResolver) {
        const entitlements = await deps.entitlementResolver.resolve(uid, delegateClient)
        maxTasks = entitlements.limits.maxTasks
      }

      const result = await deps.store.applyMutation(
        uid,
        mutation,
        undefined,
        maxTasks !== undefined
          ? { maxTasks }
          : undefined,
      )

      if (result.status === 'limit_exceeded') {
        throw new BotDomainError(
          402,
          'task_limit_exceeded',
          `普通用户待办条数已达 ${result.limit} 条上限（含已完成），请删除旧待办或升级云乐坊会员后继续`,
          { limit: result.limit },
        )
      }

      if (result.status === 'conflict') {
        const message = result.error === 'list_not_found'
          ? '指定的个人清单不存在'
          : result.error === 'version_conflict'
            ? '任务版本发生冲突，请刷新后重试'
            : result.error === 'mutation_reused'
              ? 'mutationId 已被其他请求内容占用'
              : '操作冲突，请刷新后重试'
        throw new BotDomainError(409, result.error, message, {
          record: result.record ?? null,
        })
      }

      const recordValue = result.record.value as TodoTaskValue | null
      const actualListId = typeof recordValue?.listId === 'string' && recordValue.listId.trim()
        ? recordValue.listId.trim().toLowerCase()
        : null
      const listTitleById = new Map<string, string>()
      if (actualListId) {
        const liveRecords = await deps.store.exportLiveRecords(uid)
        const listRecord = liveRecords.find(r => r.kind === 'list' && r.id.toLowerCase() === actualListId && r.deletedAt === null && r.value !== null)
        if (listRecord?.value)
          listTitleById.set(actualListId, (listRecord.value as TodoListValue).title)
      }

      return {
        scope: 'personal',
        listId: actualListId,
        taskId: result.record.id,
        version: result.record.version,
        record: result.record,
        task: projectPersonalTaskDetail(result.record, listTitleById),
      }
    }

    // Shared task creation
    if (!deps.sharedStore || !deps.sharedLimits)
      throw new BotDomainError(503, 'shared_lists_unavailable', '当前存储后端不支持共享清单')

    const listId = validateSharedUuid(rawInput.listId, 'invalid_list_id', 'listId')
    const membershipInstanceId = validateSharedUuid(
      rawInput.membershipInstanceId,
      'invalid_membership_instance',
      'membershipInstanceId',
    )

    let assigneeUid: string | null | undefined
    if (rawInput.assigneeUid !== undefined) {
      if (rawInput.assigneeUid === null) {
        assigneeUid = null
      }
      else if (typeof rawInput.assigneeUid === 'string') {
        assertSafeString(rawInput.assigneeUid, 'invalid_value', 'assigneeUid')
        const trimmed = rawInput.assigneeUid.trim()
        if (!trimmed || codePointLength(trimmed) > 128)
          throw new MutationValidationError(400, 'invalid_value', 'assigneeUid 格式无效')
        assigneeUid = trimmed
      }
      else {
        throw new MutationValidationError(400, 'invalid_value', 'assigneeUid 必须是字符串或 null')
      }
    }

    const sharedValue: SharedTaskValue = {
      title,
      status: 'notStarted',
      importance,
    }
    if (notes !== undefined && notes !== null && notes.trim()) {
      sharedValue.body = {
        content: notes,
        contentType: 'text',
      }
    }
    if (dueDateTime)
      sharedValue.dueDateTime = dueDateTime
    if (checklistItems && checklistItems.length > 0)
      sharedValue.checklistItems = checklistItems as SharedTaskChecklistItem[]
    if (linkedResources && linkedResources.length > 0)
      sharedValue.linkedResources = linkedResources as SharedTaskLinkedResource[]
    if (rawInput.tags !== undefined) {
      if (!Array.isArray(rawInput.tags))
        throw new MutationValidationError(400, 'invalid_value', 'tags 必须是字符串数组')
      if (rawInput.tags.length > 0)
        sharedValue.tags = rawInput.tags
    }
    if (assigneeUid !== undefined)
      sharedValue.assigneeUid = assigneeUid

    const validatedShared = await validateSharedMutationRequest({
      mutationId,
      taskId,
      membershipInstanceId,
      expectedVersion: 0,
      value: sharedValue,
    })

    const result = await deps.sharedStore.applySharedTaskMutation({
      listId,
      actorUid: uid,
      membershipInstanceId: validatedShared.membershipInstanceId,
      mutationId: validatedShared.mutationId,
      taskId: validatedShared.taskId,
      expectedVersion: 0,
      value: validatedShared.value,
      requestHash: validatedShared.requestHash,
      nowIso: new Date(nowFn()).toISOString(),
      limits: deps.sharedLimits,
    })

    if (result.status === 'forbidden') {
      throw new BotDomainError(
        403,
        result.error,
        result.error === 'not_a_member'
          ? '你已不在该共享清单中'
          : '无权限操作该共享任务',
      )
    }

    if (result.status === 'conflict') {
      const message = result.error === 'membership_changed'
        ? '你的清单成员状态已变更，请刷新清单'
        : result.error === 'invalid_assignee'
          ? '指定的负责人不是当前活跃成员'
          : result.error === 'list_task_limit_reached'
            ? `当前共享清单待办数量已达到 ${deps.sharedLimits.maxTasksPerList} 条上限`
            : result.error === 'version_conflict'
              ? '该待办已被协作者更新，请刷新后再试'
              : 'mutationId 已被其他请求内容占用'
      throw new BotDomainError(409, result.error, message, {
        ...(result.error === 'version_conflict'
          ? { task: result.task ?? null }
          : {}),
        ...(result.listRevision
          ? { listRevision: result.listRevision }
          : {}),
      })
    }

    let listTitle = '共享清单'
    const sharedLists = await deps.sharedStore.listSharedLists(uid)
    const matchedList = sharedLists.find(item => item.id.toLowerCase() === listId)
    if (matchedList)
      listTitle = matchedList.title

    return {
      scope: 'shared',
      listId,
      taskId: result.task.id,
      version: result.task.version,
      listRevision: result.listRevision,
      membershipInstanceId: validatedShared.membershipInstanceId,
      notifyUids: result.notifyUids,
      task: projectSharedTaskDetail(result.task, {
        listId,
        listTitle,
        listRevision: result.listRevision,
        membershipInstanceId: validatedShared.membershipInstanceId,
      }),
    }
  }

  return {
    listDirectory,
    searchTasks,
    getTask,
    createTaskV2,
  }
}
