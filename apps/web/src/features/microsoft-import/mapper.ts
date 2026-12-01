import type {
  MsFetchedWorkspace,
  MsImportListSummary,
  MsImportPlan,
  MsImportRecordInput,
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
import { extractPlainTextNote, TODO_STATUSES } from '@/features/sync'

export const MS_TODO_UUID_NAMESPACE = '9e3f7c2a-5b4d-4a1e-8c6b-2d7f9a1c3e50'

const VALID_STATUSES = new Set<string>(TODO_STATUSES)
const VALID_IMPORTANCES = new Set<string>(['low', 'normal', 'high'])
const ISO_DATETIME_PREFIX_RE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2}))?/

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
  const nameBytes = new TextEncoder().encode(name)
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
 * Normalize a Microsoft Graph `dateTimeTimeZone` due date into `@yunlefun/todo`'s `YYYY-MM-DDT00:00:00.0000000` format.
 * When Microsoft returns a UTC timestamp whose time is not midnight (e.g. `16:00:00` for UTC+8 local midnight),
 * shift by the provided local timezone offset so the user's calendar date is preserved.
 */
export function normalizeMicrosoftDueDate(
  dt: MsTodoDateTime | null | undefined,
  tzOffsetMinutes: number = new Date().getTimezoneOffset(),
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
    const localShifted = new Date(utcMs - tzOffsetMinutes * 60_000)
    const y = localShifted.getUTCFullYear()
    const m = String(localShifted.getUTCMonth() + 1).padStart(2, '0')
    const d = String(localShifted.getUTCDate()).padStart(2, '0')
    dateKey = `${y}-${m}-${d}`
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

  if (Array.isArray(msTask.categories) && msTask.categories.length) {
    const categories = msTask.categories
      .map(item => item.trim())
      .filter(Boolean)
    if (categories.length)
      value.categories = categories
  }

  if (msTask.recurrence !== undefined && msTask.recurrence !== null)
    value.recurrence = msTask.recurrence

  if (msTask.body) {
    const rawBody = typeof msTask.body === 'string'
      ? msTask.body
      : (msTask.body.content ?? '')
    const plainNote = extractPlainTextNote({
      content: rawBody,
      contentType: typeof msTask.body === 'string'
        ? (/<[a-z][\s\S]*>/i.test(rawBody)
            ? 'html'
            : 'text')
        : (msTask.body.contentType?.toLowerCase() === 'html'
            ? 'html'
            : 'text'),
    })
    if (plainNote) {
      value.body = {
        content: rawBody,
        contentType: typeof msTask.body !== 'string' && msTask.body.contentType?.toLowerCase() === 'html'
          ? 'html'
          : 'text',
      }
    }
  }

  if (Array.isArray(msTask.checklistItems) && msTask.checklistItems.length) {
    const checklistItems: TodoChecklistItem[] = []
    for (let idx = 0; idx < msTask.checklistItems.length; idx++) {
      const item = msTask.checklistItems[idx]
      const displayName = (item.displayName ?? '').trim()
      if (!displayName)
        continue
      const stepId = await uuidv5(
        MS_TODO_UUID_NAMESPACE,
        `ms-todo:step:${msTask.id}:${item.id || idx}`,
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

  return value
}

export interface BuildMicrosoftImportPlanOptions {
  selectedListIds: Set<string>
  includeCompleted: boolean
  tzOffsetMinutes?: number
}

/**
 * Build a deterministic, deduplicated import plan (`lists` strictly ordered before `tasks`).
 */
export async function buildMicrosoftImportPlan(
  workspace: MsFetchedWorkspace,
  existingRecords: TodoRecord[],
  options: BuildMicrosoftImportPlanOptions,
): Promise<MsImportPlan> {
  const existingById = new Map<string, TodoRecord>()
  const activeListByTitle = new Map<string, TodoRecord>()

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
      if (titleKey && !activeListByTitle.has(titleKey))
        activeListByTitle.set(titleKey, record)
    }
  }

  const listsToCreate: MsImportRecordInput[] = []
  const tasksToCreate: MsImportRecordInput[] = []
  const listSummaries: MsImportListSummary[] = []
  const scheduledTaskIds = new Set<string>()

  let skippedTasksCount = 0
  let filteredCompletedCount = 0

  for (const bundle of workspace.lists) {
    const msList = bundle.list
    const isDefaultInbox = msList.wellknownListName === 'defaultList'
    const listTitle = clampTitle(msList.displayName, isDefaultInbox ? '收件箱' : '未命名清单')
    const isSelected = options.selectedListIds.has(msList.id)

    let targetListId: string | undefined
    let reusedExistingList = false
    let needsCreateList = false

    if (!isDefaultInbox) {
      const derivedListId = await uuidv5(MS_TODO_UUID_NAMESPACE, `ms-todo:list:${msList.id}`)
      const existingAtDerived = existingById.get(derivedListId)
      const existingByTitle = activeListByTitle.get(listTitle)

      if (existingAtDerived && existingAtDerived.deletedAt === null && existingAtDerived.kind === 'list') {
        targetListId = derivedListId
        reusedExistingList = true
      }
      else if (existingByTitle) {
        targetListId = existingByTitle.id.toLowerCase()
        reusedExistingList = true
      }
      else if (existingAtDerived) {
        // Tombstone exists at deterministic ID; allocate a fresh UUID so server does not reject version 0.
        targetListId = crypto.randomUUID().toLowerCase()
        needsCreateList = true
      }
      else {
        targetListId = derivedListId
        needsCreateList = true
      }
    }

    let completedTasks = 0
    let activeTasks = 0
    let listNewTasks = 0
    let listSkippedDuplicates = 0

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

      const taskId = await uuidv5(MS_TODO_UUID_NAMESPACE, `ms-todo:task:${msTask.id}`)
      if (existingById.has(taskId) || scheduledTaskIds.has(taskId)) {
        listSkippedDuplicates += 1
        skippedTasksCount += 1
        continue
      }

      scheduledTaskIds.add(taskId)
      listNewTasks += 1
      const taskValue = await mapMicrosoftTaskToValue(msTask, targetListId, options.tzOffsetMinutes)
      tasksToCreate.push({
        id: taskId,
        kind: 'task',
        value: taskValue,
      })
    }

    if (isSelected && needsCreateList && targetListId) {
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
      totalTasks: bundle.tasks.length,
      activeTasks,
      completedTasks,
      newTasks: listNewTasks,
      skippedDuplicates: listSkippedDuplicates,
    })
  }

  return {
    items: [
      ...listsToCreate,
      ...tasksToCreate,
    ],
    newListsCount: listsToCreate.length,
    newTasksCount: tasksToCreate.length,
    skippedTasksCount,
    filteredCompletedCount,
    listSummaries,
  }
}
