import type {
  MsAttachmentTarget,
  MsFetchedWorkspace,
  MsImportListSummary,
  MsImportPlan,
  MsImportRecordInput,
  MsTimestampRepairTarget,
  MsTodoChecklistItem,
  MsTodoDateTime,
  MsTodoTask,
} from './types'
import type {
  TodoChecklistItem,
  TodoDateTime,
  TodoImportance,
  TodoLinkedResource,
  TodoRecord,
  TodoStatus,
  TodoTaskValue,
} from '@/features/sync'
import {
  extractPlainTextNote,
  MAX_PERSONAL_IMPORT_TAG_LENGTH,
  MAX_PERSONAL_IMPORT_TAGS,
  normalizeTags,
  TODO_STATUSES,
} from '@/features/sync'

export const MS_TODO_UUID_NAMESPACE = '9e3f7c2a-5b4d-4a1e-8c6b-2d7f9a1c3e50'
export const LEGACY_CLI_BACKUP_FORMAT = 'yunlefun/microsoft-todo-backup'
const LIST_MAP_STORAGE_PREFIX = 'yunlefun.todo.ms-import.list-map.v1:'
export const SAFE_RECORD_VALUE_BYTES = 60_000

const VALID_STATUSES = new Set<string>(TODO_STATUSES)
const VALID_IMPORTANCES = new Set<string>(['low', 'normal', 'high'])
const ISO_DATETIME_PREFIX_RE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2}))?/
const utf8Encoder = new TextEncoder()

function parseUuidHex(uuid: string): Uint8Array {
  const hex = uuid.replace(/-/g, '').toLowerCase()
  if (!/^[0-9a-f]{32}$/.test(hex))
    throw new Error(`Invalid UUID namespace: ${uuid}`)
  const bytes = new Uint8Array(16)
  for (let i = 0; i < 16; i++)
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return bytes
}

function formatUuidBytes(bytes: Uint8Array): string {
  const hex = [...bytes].map(b => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

/**
 * Derive a deterministic RFC 4122 UUIDv5 (SHA-1) from a namespace UUID and input name.
 */
export async function uuidv5(namespaceUuid: string, name: string): Promise<string> {
  const nsBytes = parseUuidHex(namespaceUuid)
  const nameBytes = utf8Encoder.encode(name)
  const payload = new Uint8Array(nsBytes.length + nameBytes.length)
  payload.set(nsBytes, 0)
  payload.set(nameBytes, nsBytes.length)

  const digest = new Uint8Array(await crypto.subtle.digest('SHA-1', payload))
  const out = digest.slice(0, 16)
  out[6] = (out[6] & 0x0F) | 0x50
  out[8] = (out[8] & 0x3F) | 0x80
  return formatUuidBytes(out)
}

/**
 * Compute the deterministic record ID used by `api/scripts/import-todo-backup.mjs` so workspaces
 * previously migrated via the CLI importer are deduplicated instead of imported a second time.
 */
export async function legacyCliStableId(input: unknown): Promise<string> {
  const payload = utf8Encoder.encode(JSON.stringify(input))
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', payload))
  const hex = [...digest].map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 32)
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20)}`
}

/**
 * Normalize a Microsoft Graph `dateTimeTimeZone` due date into `@yunlefun/todo`'s `YYYY-MM-DDT00:00:00.0000000` format.
 * When Microsoft returns a UTC timestamp whose time is not midnight, resolve the local calendar date
 * using the timezone offset at that specific instant (handling DST accurately).
 */
export function normalizeMicrosoftDueDate(
  dt: MsTodoDateTime | null | undefined,
  tzOffsetMinutes?: number,
): TodoDateTime | undefined {
  const raw = dt?.dateTime?.trim()
  if (!raw)
    return undefined

  const match = ISO_DATETIME_PREFIX_RE.exec(raw)
  if (!match)
    return undefined

  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = match[4]
    ? Number(match[4])
    : 0
  const minute = match[5]
    ? Number(match[5])
    : 0
  const second = match[6]
    ? Number(match[6])
    : 0

  const tz = (dt?.timeZone || '').trim().toLowerCase()
  const isUtc = tz === 'utc' || tz === 'etc/utc'
  const isMidnight = hour === 0 && minute === 0 && second === 0

  let dateKey = `${match[1]}-${match[2]}-${match[3]}`
  if (isUtc && !isMidnight) {
    const utcMs = Date.UTC(year, month - 1, day, hour, minute, second)
    if (tzOffsetMinutes === undefined) {
      const localDate = new Date(utcMs)
      const y = localDate.getFullYear()
      const m = String(localDate.getMonth() + 1).padStart(2, '0')
      const d = String(localDate.getDate()).padStart(2, '0')
      dateKey = `${y}-${m}-${d}`
    }
    else {
      const shifted = new Date(utcMs - tzOffsetMinutes * 60_000)
      const y = shifted.getUTCFullYear()
      const m = String(shifted.getUTCMonth() + 1).padStart(2, '0')
      const d = String(shifted.getUTCDate()).padStart(2, '0')
      dateKey = `${y}-${m}-${d}`
    }
  }

  return {
    dateTime: `${dateKey}T00:00:00.0000000`,
    timeZone: 'UTC',
  }
}

function clampTitle(raw: string | undefined, fallback: string): string {
  const trimmed = (raw ?? '').trim()
  if (!trimmed)
    return fallback
  return trimmed.length > 512
    ? trimmed.slice(0, 512)
    : trimmed
}

function normalizeOptionalDateTime(dt: MsTodoDateTime | null | undefined): TodoDateTime | undefined {
  if (!dt?.dateTime)
    return undefined
  return {
    dateTime: dt.dateTime,
    ...(dt.timeZone
      ? { timeZone: dt.timeZone }
      : {}),
  }
}

function fitBodyWithinRecordLimit(value: TodoTaskValue, plainNote: string): void {
  const byteLength = (candidate: TodoTaskValue) => utf8Encoder.encode(JSON.stringify(candidate)).length
  if (byteLength(value) <= SAFE_RECORD_VALUE_BYTES)
    return

  if (value.body) {
    value.body = { content: plainNote, contentType: 'text' }
    if (byteLength(value) <= SAFE_RECORD_VALUE_BYTES)
      return

    const suffix = '\n…（备注过长已截断）'
    let end = plainNote.length
    while (end > 0 && byteLength(value) > SAFE_RECORD_VALUE_BYTES) {
      end = Math.floor(end * 0.7)
      if (end === 0) {
        delete value.body
        break
      }
      value.body = { content: `${plainNote.slice(0, end)}${suffix}`, contentType: 'text' }
    }
  }
}

interface ChecklistSortKey {
  epochMs: number
  subMs: number
}

function parseChecklistCreatedSortKey(raw: string | undefined): ChecklistSortKey | null {
  if (typeof raw !== 'string')
    return null
  const trimmed = raw.trim()
  if (!trimmed)
    return null
  const epochMs = Date.parse(trimmed)
  if (!Number.isFinite(epochMs))
    return null
  const fracMatch = /\.(\d+)/.exec(trimmed)
  const frac = fracMatch
    ? fracMatch[1].padEnd(7, '0')
    : '0000000'
  const subMs = Number.parseInt(frac.slice(3, 7), 10)
  return {
    epochMs,
    subMs: Number.isFinite(subMs)
      ? subMs
      : 0,
  }
}

/**
 * Sort Microsoft To Do checklist items chronologically ascending by `createdDateTime`
 * (with sub-millisecond precision and stable original-index tie-breaker).
 */
export function sortMicrosoftChecklistItems(
  items: readonly MsTodoChecklistItem[],
): Array<{ item: MsTodoChecklistItem, originalIndex: number }> {
  return items
    .map((item, originalIndex) => ({
      item,
      originalIndex,
      sortKey: parseChecklistCreatedSortKey(item?.createdDateTime),
    }))
    .sort((a, b) => {
      if (a.sortKey && b.sortKey) {
        if (a.sortKey.epochMs !== b.sortKey.epochMs)
          return a.sortKey.epochMs - b.sortKey.epochMs
        if (a.sortKey.subMs !== b.sortKey.subMs)
          return a.sortKey.subMs - b.sortKey.subMs
        return a.originalIndex - b.originalIndex
      }
      if (a.sortKey && !b.sortKey)
        return -1
      if (!a.sortKey && b.sortKey)
        return 1
      return a.originalIndex - b.originalIndex
    })
    .map(({ item, originalIndex }) => ({ item, originalIndex }))
}

/**
 * Convert a Microsoft Graph `todoTask` into a `@yunlefun/todo` `TodoTaskValue`.
 */
export async function mapMicrosoftTaskToValue(
  msTask: MsTodoTask,
  targetListId: string | undefined,
  tzOffsetMinutes?: number,
): Promise<TodoTaskValue> {
  const status: TodoStatus = msTask.status && VALID_STATUSES.has(msTask.status)
    ? (msTask.status as TodoStatus)
    : 'notStarted'

  const importance: TodoImportance = msTask.importance && VALID_IMPORTANCES.has(msTask.importance)
    ? (msTask.importance as TodoImportance)
    : 'normal'

  const value: TodoTaskValue = {
    title: clampTitle(msTask.title, '未命名待办'),
    status,
    importance,
  }

  if (targetListId)
    value.listId = targetListId

  const dueDateTime = normalizeMicrosoftDueDate(msTask.dueDateTime, tzOffsetMinutes)
  if (dueDateTime)
    value.dueDateTime = dueDateTime

  const completedDateTime = normalizeOptionalDateTime(msTask.completedDateTime)
  if (status === 'completed' && completedDateTime)
    value.completedDateTime = completedDateTime

  const startDateTime = normalizeOptionalDateTime(msTask.startDateTime)
  if (startDateTime)
    value.startDateTime = startDateTime

  const reminderDateTime = normalizeOptionalDateTime(msTask.reminderDateTime)
  if (reminderDateTime)
    value.reminderDateTime = reminderDateTime

  if (typeof msTask.isReminderOn === 'boolean')
    value.isReminderOn = msTask.isReminderOn

  const tags = normalizeTags(msTask.categories, {
    maxItems: MAX_PERSONAL_IMPORT_TAGS,
    maxCodePoints: MAX_PERSONAL_IMPORT_TAG_LENGTH,
  })
  if (tags.length)
    value.tags = tags

  if (msTask.recurrence !== undefined && msTask.recurrence !== null && typeof msTask.recurrence === 'object' && !Array.isArray(msTask.recurrence))
    value.recurrence = msTask.recurrence as Record<string, unknown>

  let plainNote = ''
  if (msTask.body) {
    const rawBody = typeof msTask.body === 'string'
      ? msTask.body
      : (msTask.body.content ?? '')
    const contentType: 'html' | 'text' = typeof msTask.body === 'string'
      ? (/<[a-z][\s\S]*>/i.test(rawBody)
          ? 'html'
          : 'text')
      : (msTask.body.contentType?.toLowerCase() === 'html'
          ? 'html'
          : 'text')

    plainNote = extractPlainTextNote({ content: rawBody, contentType })
    if (plainNote) {
      value.body = {
        content: rawBody,
        contentType,
      }
    }
  }

  if (Array.isArray(msTask.checklistItems) && msTask.checklistItems.length) {
    const checklistItems: TodoChecklistItem[] = []
    for (const { item, originalIndex } of sortMicrosoftChecklistItems(msTask.checklistItems)) {
      const displayName = (item.displayName ?? '').trim()
      if (!displayName)
        continue
      const stepId = await uuidv5(
        MS_TODO_UUID_NAMESPACE,
        `ms-todo:step:${msTask.id}:${item.id || originalIndex}`,
      )
      checklistItems.push({
        id: stepId,
        displayName,
        isChecked: Boolean(item.isChecked),
      })
    }
    if (checklistItems.length)
      value.checklistItems = checklistItems
  }

  if (Array.isArray(msTask.linkedResources) && msTask.linkedResources.length) {
    const linkedResources: TodoLinkedResource[] = []
    for (const resource of msTask.linkedResources) {
      const entry: TodoLinkedResource = {}
      if (resource.id)
        entry.id = resource.id
      if (resource.webUrl)
        entry.webUrl = resource.webUrl
      if (resource.applicationName)
        entry.applicationName = resource.applicationName
      if (resource.displayName)
        entry.displayName = resource.displayName
      if (resource.externalId)
        entry.externalId = resource.externalId

      if (entry.webUrl || entry.displayName || entry.applicationName || entry.externalId)
        linkedResources.push(entry)
    }
    if (linkedResources.length)
      value.linkedResources = linkedResources
  }

  fitBodyWithinRecordLimit(value, plainNote)
  return value
}

export function loadPersistedListMapping(uid: string, storage: Storage | undefined = typeof localStorage !== 'undefined'
  ? localStorage
  : undefined): Record<string, string> {
  if (!storage)
    return {}
  try {
    const raw = storage.getItem(`${LIST_MAP_STORAGE_PREFIX}${uid}`)
    if (!raw)
      return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return {}
    const out: Record<string, string> = {}
    for (const [key, val] of Object.entries(parsed)) {
      if (typeof val === 'string' && val)
        out[key] = val.toLowerCase()
    }
    return out
  }
  catch {
    return {}
  }
}

export function savePersistedListMapping(
  uid: string,
  mapping: Record<string, string>,
  storage: Storage | undefined = typeof localStorage !== 'undefined'
    ? localStorage
    : undefined,
): void {
  if (!storage)
    return
  try {
    const merged = {
      ...loadPersistedListMapping(uid, storage),
      ...mapping,
    }
    storage.setItem(`${LIST_MAP_STORAGE_PREFIX}${uid}`, JSON.stringify(merged))
  }
  catch {
    // Ignore storage quota or private browsing errors for non-critical convenience cache.
  }
}

const MS_ISO_TS_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?$/i
const MS_HAS_TZ_RE = /(?:Z|[+-]\d{2}:?\d{2})$/i

/**
 * Normalize a Microsoft Graph timestamp (up to 7 fractional digits or missing `Z`)
 * into canonical UTC `YYYY-MM-DDTHH:mm:ss.sssZ`, clamping values past `nowMs`.
 */
export function normalizeMicrosoftIso(
  raw: string | undefined | null,
  nowMs: number = Date.now(),
): string | null {
  if (typeof raw !== 'string')
    return null
  const trimmed = raw.trim()
  if (!trimmed)
    return null
  const match = MS_ISO_TS_RE.exec(trimmed)
  if (!match)
    return null
  const frac = match[7]
    ? `.${match[7].slice(0, 3).padEnd(3, '0')}`
    : ''
  const tz = MS_HAS_TZ_RE.test(trimmed)
    ? match[8]
    : 'Z'
  const parsedMs = Date.parse(`${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}${frac}${tz}`)
  if (!Number.isFinite(parsedMs))
    return null
  return new Date(Math.min(parsedMs, nowMs)).toISOString()
}

function timestampsEqual(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  const trimmedA = typeof a === 'string'
    ? a.trim()
    : ''
  const trimmedB = typeof b === 'string'
    ? b.trim()
    : ''
  if (!trimmedA || !trimmedB)
    return trimmedA === trimmedB
  const msA = Date.parse(trimmedA)
  const msB = Date.parse(trimmedB)
  if (Number.isFinite(msA) && Number.isFinite(msB))
    return msA === msB
  return trimmedA === trimmedB
}

export interface BuildMicrosoftImportPlanOptions {
  selectedListIds: Set<string>
  includeCompleted: boolean
  reimportDeleted?: boolean
  tzOffsetMinutes?: number
  listIdMapping?: Record<string, string>
  skipEmptyNewLists?: boolean
  nowMs?: number
}

export interface BuiltMicrosoftImportPlan extends MsImportPlan {
  resolvedListMappings: Record<string, string>
}

export const ORPHAN_REIMPORT_PROBE_LIMIT = 16
export const ORPHAN_LIST_PROBE_LIMIT = 16

const workspaceIdCache = new WeakMap<MsFetchedWorkspace, Map<string, string>>()

async function cachedUuidv5(name: string, cache?: Map<string, string>): Promise<string> {
  if (!cache)
    return uuidv5(MS_TODO_UUID_NAMESPACE, name)
  const key = `u5:${name}`
  const hit = cache.get(key)
  if (hit)
    return hit
  const derived = await uuidv5(MS_TODO_UUID_NAMESPACE, name)
  cache.set(key, derived)
  return derived
}

async function cachedLegacyCliId(
  cacheKey: string,
  input: unknown,
  cache?: Map<string, string>,
): Promise<string> {
  if (!cache)
    return legacyCliStableId(input)
  const key = `lc:${cacheKey}`
  const hit = cache.get(key)
  if (hit)
    return hit
  const derived = await legacyCliStableId(input)
  cache.set(key, derived)
  return derived
}

export type ResolvedMicrosoftTaskSlot
  = | { status: 'live', record: TodoRecord }
    | { status: 'new', nextId: string }
    | { status: 'deleted', nextId: string }

/**
 * Resolve the deterministic sync slot for a Microsoft Graph task.
 * Tasks deleted after a prior import move onto `:r1`, `:r2`, ... only when re-imported explicitly.
 * Also probes `:r1..:rN` when original tombstones are absent (e.g. after JSON backup restore).
 */
export async function resolveMicrosoftTaskSlot(
  msListId: string,
  msTaskId: string,
  existingById: ReadonlyMap<string, TodoRecord>,
  idCache?: Map<string, string>,
): Promise<ResolvedMicrosoftTaskSlot> {
  const primaryId = await cachedUuidv5(`ms-todo:task:${msTaskId}`, idCache)
  const legacyId = await cachedLegacyCliId(
    `task:${msListId}:${msTaskId}`,
    [
      LEGACY_CLI_BACKUP_FORMAT,
      'task',
      msListId,
      msTaskId,
    ],
    idCache,
  )
  const existingPrimary = existingById.get(primaryId)
  const existingLegacy = existingById.get(legacyId)

  if (existingPrimary && existingPrimary.kind === 'task' && existingPrimary.deletedAt === null)
    return { status: 'live', record: existingPrimary }
  if (existingLegacy && existingLegacy.kind === 'task' && existingLegacy.deletedAt === null)
    return { status: 'live', record: existingLegacy }
  if (existingById.size === 0)
    return { status: 'new', nextId: primaryId }

  let sawTombstone = Boolean(existingPrimary || existingLegacy)
  let firstFreeId: string | null = null
  let lastOccupiedGen = 0

  for (let generation = 1; ; generation += 1) {
    const candidateId = await cachedUuidv5(`ms-todo:task:${msTaskId}:r${generation}`, idCache)
    const existingCandidate = existingById.get(candidateId)
    if (existingCandidate) {
      if (existingCandidate.kind === 'task' && existingCandidate.deletedAt === null)
        return { status: 'live', record: existingCandidate }
      sawTombstone = true
      lastOccupiedGen = generation
      continue
    }
    if (firstFreeId === null)
      firstFreeId = candidateId
    if (generation >= Math.max(ORPHAN_REIMPORT_PROBE_LIMIT, lastOccupiedGen + 1))
      break
  }

  if (!sawTombstone)
    return { status: 'new', nextId: primaryId }

  const nextId = lastOccupiedGen > 0
    ? await cachedUuidv5(`ms-todo:task:${msTaskId}:r${lastOccupiedGen + 1}`, idCache)
    : firstFreeId!
  return { status: 'deleted', nextId }
}

/**
 * Determine whether a Microsoft Graph task already exists (active or tombstoned) in `existingIds`.
 */
export async function isExistingMicrosoftTask(
  msListId: string,
  msTaskId: string,
  existingIds: ReadonlySet<string>,
): Promise<boolean> {
  if (existingIds.size === 0)
    return false
  const taskId = await uuidv5(MS_TODO_UUID_NAMESPACE, `ms-todo:task:${msTaskId}`)
  if (existingIds.has(taskId))
    return true
  const legacyTaskId = await legacyCliStableId([
    LEGACY_CLI_BACKUP_FORMAT,
    'task',
    msListId,
    msTaskId,
  ])
  if (existingIds.has(legacyTaskId))
    return true
  for (let generation = 1; generation <= ORPHAN_REIMPORT_PROBE_LIMIT; generation += 1) {
    const replacementId = await uuidv5(MS_TODO_UUID_NAMESPACE, `ms-todo:task:${msTaskId}:r${generation}`)
    if (existingIds.has(replacementId))
      return true
  }
  return false
}

/**
 * Build a deterministic, deduplicated import plan (`lists` strictly ordered before `tasks`).
 */
export async function buildMicrosoftImportPlan(
  workspace: MsFetchedWorkspace,
  existingRecords: TodoRecord[],
  options: BuildMicrosoftImportPlanOptions,
): Promise<BuiltMicrosoftImportPlan> {
  const existingById = new Map<string, TodoRecord>()
  const activeListsByTitle = new Map<string, TodoRecord[]>()
  let idCache = workspaceIdCache.get(workspace)
  if (!idCache) {
    idCache = new Map<string, string>()
    workspaceIdCache.set(workspace, idCache)
  }

  for (const record of existingRecords) {
    const lowerId = record.id.toLowerCase()
    existingById.set(lowerId, record)
    if (
      record.kind === 'list'
      && record.deletedAt === null
      && record.value
      && 'title' in record.value
    ) {
      const titleKey = record.value.title.trim()
      if (titleKey) {
        const list = activeListsByTitle.get(titleKey) ?? []
        list.push(record)
        activeListsByTitle.set(titleKey, list)
      }
    }
  }

  const listsToCreate: MsImportRecordInput[] = []
  const tasksToCreate: MsImportRecordInput[] = []
  const attachmentTargets: MsAttachmentTarget[] = []
  const repairTargets: MsTimestampRepairTarget[] = []
  const listSummaries: MsImportListSummary[] = []
  const scheduledTaskIds = new Set<string>()
  const resolvedListMappings: Record<string, string> = {}
  const nowMs = options.nowMs ?? Date.now()

  let reimportedDeletedTasksCount = 0
  const reimportedDeletedTaskIds: string[] = []
  let deletedListsCount = 0
  let skippedDeletedListsCount = 0
  let reimportedDeletedListsCount = 0
  let skippedTasksCount = 0
  let skippedExistingTasksCount = 0
  let skippedDeletedTasksCount = 0
  let deletedTasksCount = 0
  let filteredCompletedCount = 0
  let oversizedTasksCount = 0
  const oversizedTaskTitles: string[] = []

  for (const bundle of workspace.lists) {
    const msList = bundle.list
    const isDefaultInbox = msList.wellknownListName === 'defaultList'
    const listTitle = clampTitle(msList.displayName, isDefaultInbox ? '收集箱' : '未命名清单')
    const isSelected = options.selectedListIds.has(msList.id)

    let targetListId: string | undefined
    let reusedExistingList = false
    let ambiguousTitleMatch = false
    let needsCreateList = false
    let wasTombstonedList = false

    if (!isDefaultInbox) {
      const derivedListId = await cachedUuidv5(`ms-todo:list:${msList.id}`, idCache)
      const legacyListId = await cachedLegacyCliId(
        `list:${msList.id}`,
        [LEGACY_CLI_BACKUP_FORMAT, 'list', msList.id],
        idCache,
      )
      const mappedListId = options.listIdMapping?.[msList.id]?.toLowerCase()

      const existingAtMapped = mappedListId
        ? existingById.get(mappedListId)
        : undefined
      const existingAtDerived = existingById.get(derivedListId)
      const existingAtLegacy = existingById.get(legacyListId)
      const titleMatches = activeListsByTitle.get(listTitle) ?? []

      let sawRestoredListTombstone = false
      let lastOccupiedListVersion = 0

      if (existingAtMapped && existingAtMapped.deletedAt === null && existingAtMapped.kind === 'list') {
        targetListId = mappedListId
        reusedExistingList = true
      }
      else if (existingAtDerived && existingAtDerived.deletedAt === null && existingAtDerived.kind === 'list') {
        targetListId = derivedListId
        reusedExistingList = true
      }
      else if (existingAtLegacy && existingAtLegacy.deletedAt === null && existingAtLegacy.kind === 'list') {
        targetListId = legacyListId
        reusedExistingList = true
      }
      else if (!existingAtDerived && existingById.size > 0) {
        // Probe restored replacement lists (:v2..:vN) even when original tombstones or list mappings are absent.
        for (let versionOffset = 2; ; versionOffset += 1) {
          const candidateId = await cachedUuidv5(`ms-todo:list:${msList.id}:v${versionOffset}`, idCache)
          const existingCandidate = existingById.get(candidateId)
          if (existingCandidate) {
            if (existingCandidate.deletedAt === null && existingCandidate.kind === 'list') {
              targetListId = candidateId
              reusedExistingList = true
              break
            }
            sawRestoredListTombstone = true
            lastOccupiedListVersion = versionOffset
            continue
          }
          if (versionOffset >= Math.max(ORPHAN_LIST_PROBE_LIMIT, lastOccupiedListVersion + 1))
            break
        }
      }

      if (!reusedExistingList) {
        if (titleMatches.length > 0) {
          targetListId = titleMatches[0].id.toLowerCase()
          reusedExistingList = true
          ambiguousTitleMatch = titleMatches.length > 1
        }
        else if (existingAtDerived) {
          // Tombstone exists at deterministic ID; derive a deterministic replacement ID so concurrent tabs converge.
          let versionOffset = existingAtDerived.version
          let candidateId = await cachedUuidv5(`ms-todo:list:${msList.id}:v${versionOffset}`, idCache)
          while (existingById.has(candidateId)) {
            const existingCandidate = existingById.get(candidateId)
            if (existingCandidate && existingCandidate.deletedAt === null && existingCandidate.kind === 'list') {
              reusedExistingList = true
              break
            }
            versionOffset += 1
            candidateId = await cachedUuidv5(`ms-todo:list:${msList.id}:v${versionOffset}`, idCache)
          }
          targetListId = candidateId
          needsCreateList = !reusedExistingList
          if (!reusedExistingList)
            wasTombstonedList = true
        }
        else if (sawRestoredListTombstone) {
          targetListId = await cachedUuidv5(`ms-todo:list:${msList.id}:v${lastOccupiedListVersion + 1}`, idCache)
          needsCreateList = true
          wasTombstonedList = true
        }
        else {
          targetListId = derivedListId
          needsCreateList = true
          if (existingAtLegacy || existingAtMapped)
            wasTombstonedList = true
        }
      }

      if (isSelected && targetListId && reusedExistingList)
        resolvedListMappings[msList.id] = targetListId
    }

    let completedTasks = 0
    let activeTasks = 0
    let listNewTasks = 0
    let listRepairableTasks = 0
    let listReimportedDeletedTasks = 0
    let listSkippedDuplicates = 0
    let listSkippedExistingDuplicates = 0
    let listSkippedDeletedTasks = 0
    let listDeletedTasks = 0
    let listOversizedTasks = 0

    for (const msTask of bundle.tasks) {
      const isDone = msTask.status === 'completed'
      if (isDone)
        completedTasks += 1
      else
        activeTasks += 1

      if (!isSelected)
        continue

      if (isDone && !options.includeCompleted) {
        filteredCompletedCount += 1
        continue
      }

      const slot = await resolveMicrosoftTaskSlot(msList.id, msTask.id, existingById, idCache)
      if (slot.status === 'live') {
        listSkippedExistingDuplicates += 1
        listSkippedDuplicates += 1
        skippedExistingTasksCount += 1
        skippedTasksCount += 1
        const existingLive = slot.record
        const msCreatedAt = normalizeMicrosoftIso(msTask.createdDateTime, nowMs)
        const msUpdatedAt = normalizeMicrosoftIso(msTask.lastModifiedDateTime, nowMs) ?? msCreatedAt
        const needsCreated = (existingLive.createdAt ?? null) === null && msCreatedAt !== null
        const needsUpdated = existingLive.version === 1
          && msUpdatedAt !== null
          && !timestampsEqual(msUpdatedAt, existingLive.updatedAt)
        if (needsCreated || needsUpdated) {
          listRepairableTasks += 1
          repairTargets.push({
            targetTaskId: existingLive.id.toLowerCase(),
            msListId: msList.id,
            msTaskId: msTask.id,
            createdAt: needsCreated ? msCreatedAt : null,
            updatedAt: needsUpdated ? msUpdatedAt : null,
            repairUpdatedAt: needsUpdated,
          })
        }
        if (msTask.hasAttachments === true) {
          attachmentTargets.push({
            targetTaskId: existingLive.id.toLowerCase(),
            msListId: msList.id,
            msTaskId: msTask.id,
            ...(msTask.title?.trim()
              ? {
                  taskTitle: msTask.title.trim().slice(0, 120),
                }
              : {}),
          })
        }
        continue
      }

      if (slot.status === 'deleted') {
        listDeletedTasks += 1
        deletedTasksCount += 1
        if (!options.reimportDeleted) {
          listSkippedDeletedTasks += 1
          listSkippedDuplicates += 1
          skippedDeletedTasksCount += 1
          skippedTasksCount += 1
          continue
        }
      }

      const taskId = slot.nextId
      if (scheduledTaskIds.has(taskId)) {
        listSkippedExistingDuplicates += 1
        listSkippedDuplicates += 1
        skippedExistingTasksCount += 1
        skippedTasksCount += 1
        continue
      }

      const taskValue = await mapMicrosoftTaskToValue(msTask, targetListId, options.tzOffsetMinutes)
      if (utf8Encoder.encode(JSON.stringify(taskValue)).length > SAFE_RECORD_VALUE_BYTES) {
        listOversizedTasks += 1
        oversizedTasksCount += 1
        oversizedTaskTitles.push(taskValue.title)
        continue
      }

      scheduledTaskIds.add(taskId)
      listNewTasks += 1
      if (slot.status === 'deleted') {
        listReimportedDeletedTasks += 1
        reimportedDeletedTasksCount += 1
        reimportedDeletedTaskIds.push(taskId)
      }
      let msCreatedAt = normalizeMicrosoftIso(msTask.createdDateTime, nowMs)
      const msUpdatedAt = normalizeMicrosoftIso(msTask.lastModifiedDateTime, nowMs) ?? msCreatedAt
      if (msCreatedAt !== null && msUpdatedAt !== null && Date.parse(msCreatedAt) > Date.parse(msUpdatedAt))
        msCreatedAt = msUpdatedAt
      tasksToCreate.push({
        id: taskId,
        kind: 'task',
        value: taskValue,
        ...(msCreatedAt !== null
          ? { createdAt: msCreatedAt }
          : {}),
        ...(msUpdatedAt !== null
          ? { updatedAt: msUpdatedAt }
          : {}),
      })
      if (msTask.hasAttachments === true) {
        attachmentTargets.push({
          targetTaskId: taskId,
          msListId: msList.id,
          msTaskId: msTask.id,
          ...(taskValue.title
            ? {
                taskTitle: taskValue.title.slice(0, 120),
              }
            : {}),
        })
      }
    }

    const isEligibleDeletedEmptyList = isSelected
      && needsCreateList
      && wasTombstonedList
      && bundle.tasks.length === 0
      && !options.skipEmptyNewLists
    let skippedDeletedList = false
    let reimportedDeletedList = false
    if (isEligibleDeletedEmptyList) {
      deletedListsCount += 1
      if (options.reimportDeleted === true) {
        reimportedDeletedListsCount += 1
        reimportedDeletedList = true
      }
      else {
        skippedDeletedListsCount += 1
        skippedDeletedList = true
      }
    }

    const shouldCreateList = isSelected
      && needsCreateList
      && Boolean(targetListId)
      && (!options.skipEmptyNewLists || listNewTasks > 0)
      && (
        !wasTombstonedList
        || listNewTasks > 0
        || listOversizedTasks > 0
        || (options.reimportDeleted === true && bundle.tasks.length === 0)
      )

    if (shouldCreateList && targetListId) {
      resolvedListMappings[msList.id] = targetListId
      listsToCreate.push({
        id: targetListId,
        kind: 'list',
        value: { title: listTitle },
      })
    }

    listSummaries.push({
      msListId: msList.id,
      title: listTitle,
      isDefaultInbox,
      reusedExistingList,
      ...(ambiguousTitleMatch
        ? { ambiguousTitleMatch }
        : {}),
      totalTasks: bundle.tasks.length,
      activeTasks,
      completedTasks,
      newTasks: listNewTasks,
      repairableTasks: listRepairableTasks,
      reimportedDeletedTasks: listReimportedDeletedTasks,
      skippedDuplicates: listSkippedDuplicates,
      skippedExistingDuplicates: listSkippedExistingDuplicates,
      skippedDeletedTasks: listSkippedDeletedTasks,
      deletedTasks: listDeletedTasks,
      ...(skippedDeletedList
        ? { skippedDeletedList }
        : {}),
      ...(reimportedDeletedList
        ? { reimportedDeletedList }
        : {}),
      oversizedTasks: listOversizedTasks,
    })
  }

  return {
    items: [
      ...listsToCreate,
      ...tasksToCreate,
    ],
    newListsCount: listsToCreate.length,
    newTasksCount: tasksToCreate.length,
    reimportedDeletedTasksCount,
    reimportedDeletedTaskIds,
    deletedListsCount,
    skippedDeletedListsCount,
    reimportedDeletedListsCount,
    skippedTasksCount,
    skippedExistingTasksCount,
    skippedDeletedTasksCount,
    deletedTasksCount,
    filteredCompletedCount,
    oversizedTasksCount,
    oversizedTaskTitles,
    listSummaries,
    attachmentTargets,
    repairTargets,
    resolvedListMappings,
  }
}
