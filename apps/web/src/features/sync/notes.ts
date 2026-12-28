import type {
  TodoBody,
  TodoChecklistItem,
  TodoDateTime,
  TodoImportance,
  TodoRecurrence,
  TodoReminderEntry,
  TodoStatus,
  TodoTaskValue,
} from './types'
import { normalizeTaskReminders } from './reminder'
import { readTaskTags, readTaskValueTags } from './tags'

const BLOCK_BREAK_RE = /<\/(?:p|div|li|h[1-6]|tr|blockquote)>/gi
const BR_RE = /<br\s*\/?>/gi

/**
 * Safely convert Microsoft To Do HTML or plain-text notes into sanitized plain text.
 * Never outputs raw HTML or mounts via v-html.
 */
export function extractPlainTextNote(body: TodoBody | string | undefined): string {
  if (!body)
    return ''
  const raw = typeof body === 'string'
    ? body
    : body.content
  if (!raw)
    return ''

  const contentType = typeof body === 'string'
    ? (/<[a-z][\s\S]*>/i.test(raw)
        ? 'html'
        : 'text')
    : body.contentType

  if (contentType !== 'html')
    return raw.trim()

  if (typeof DOMParser !== 'undefined') {
    const normalized = raw
      .replace(BR_RE, '\n')
      .replace(BLOCK_BREAK_RE, '\n')
    const doc = new DOMParser().parseFromString(normalized, 'text/html')
    for (const el of doc.body.querySelectorAll('script, style, noscript'))
      el.remove()
    return (doc.body.textContent ?? '')
      .replace(/\r\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  }

  return raw
    .replace(BR_RE, '\n')
    .replace(BLOCK_BREAK_RE, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export interface TaskUpdatePatch {
  title?: string
  status?: TodoStatus
  listId?: string | null
  importance?: TodoImportance
  sortOrder?: number | null
  dueDate?: string | null
  myDayDate?: string | null
  reminderDateTime?: TodoDateTime | null
  isReminderOn?: boolean
  additionalReminders?: TodoReminderEntry[] | null
  reminders?: ReadonlyArray<{ id?: string, dateTime: string, timeZone?: string }> | null
  recurrence?: TodoRecurrence | null
  tags?: string[] | null
  noteText?: string
  checklistItems?: TodoChecklistItem[]
}

/**
 * Produce a complete TodoTaskValue by merging a patch onto the existing record,
 * preserving unknown fields such as recurrence, reminders, and linked resources.
 */
export function buildUpdatedTaskValue(existing: TodoTaskValue, patch: TaskUpdatePatch): TodoTaskValue {
  const next: TodoTaskValue = { ...existing }

  if (patch.title !== undefined)
    next.title = patch.title.trim()

  if (patch.status !== undefined) {
    next.status = patch.status
    if (patch.status === 'completed') {
      next.completedDateTime = existing.completedDateTime ?? {
        dateTime: new Date().toISOString(),
        timeZone: 'UTC',
      }
    }
    else {
      delete next.completedDateTime
    }
  }

  if (patch.listId !== undefined) {
    if (patch.listId)
      next.listId = patch.listId
    else
      delete next.listId
  }

  if (patch.importance !== undefined)
    next.importance = patch.importance

  if (patch.sortOrder !== undefined) {
    if (typeof patch.sortOrder === 'number' && Number.isFinite(patch.sortOrder))
      next.sortOrder = patch.sortOrder
    else
      delete next.sortOrder
  }

  if (patch.dueDate !== undefined) {
    if (patch.dueDate) {
      next.dueDateTime = {
        dateTime: `${patch.dueDate}T00:00:00.0000000`,
        timeZone: 'UTC',
      }
    }
    else {
      delete next.dueDateTime
    }
  }

  if (patch.myDayDate !== undefined) {
    const trimmedMyDay = patch.myDayDate?.trim() ?? ''
    if (trimmedMyDay)
      next.myDayDate = trimmedMyDay
    else
      delete next.myDayDate
  }

  if (patch.reminders !== undefined) {
    if (!patch.reminders || patch.reminders.length === 0) {
      delete next.isReminderOn
      delete next.reminderDateTime
      delete next.additionalReminders
    }
    else {
      const normalized = normalizeTaskReminders(patch.reminders)
      if (!normalized.isReminderOn || !normalized.reminderDateTime) {
        delete next.isReminderOn
        delete next.reminderDateTime
        delete next.additionalReminders
      }
      else {
        next.isReminderOn = true
        next.reminderDateTime = normalized.reminderDateTime
        if (normalized.additionalReminders && normalized.additionalReminders.length > 0)
          next.additionalReminders = normalized.additionalReminders
        else
          delete next.additionalReminders
      }
    }
  }
  else {
    if (patch.reminderDateTime !== undefined) {
      if (patch.reminderDateTime)
        next.reminderDateTime = { ...patch.reminderDateTime }
      else
        delete next.reminderDateTime
    }

    if (patch.additionalReminders !== undefined) {
      if (patch.additionalReminders && patch.additionalReminders.length > 0)
        next.additionalReminders = patch.additionalReminders.map(item => ({ ...item }))
      else
        delete next.additionalReminders
    }

    if (patch.isReminderOn !== undefined) {
      if (patch.isReminderOn) {
        next.isReminderOn = true
      }
      else {
        delete next.isReminderOn
        delete next.reminderDateTime
        delete next.additionalReminders
      }
    }
  }

  if (patch.recurrence !== undefined) {
    if (patch.recurrence)
      next.recurrence = JSON.parse(JSON.stringify(patch.recurrence)) as TodoRecurrence
    else
      delete next.recurrence
  }

  if (patch.noteText !== undefined) {
    const trimmed = patch.noteText.trim()
    if (trimmed)
      next.body = { content: patch.noteText, contentType: 'text' }
    else
      delete next.body
  }

  if (patch.checklistItems !== undefined)
    next.checklistItems = patch.checklistItems.map(item => ({ ...item }))

  if ('categories' in next) {
    if (patch.tags === undefined && next.tags === undefined) {
      const legacy = readTaskValueTags(next as { tags?: unknown, categories?: unknown })
      if (legacy.length > 0)
        next.tags = legacy
    }
    delete (next as Record<string, unknown>).categories
  }

  if (patch.tags !== undefined) {
    if (patch.tags === null) {
      delete next.tags
    }
    else {
      const cleaned = readTaskTags(patch.tags)
      if (cleaned.length > 0)
        next.tags = cleaned
      else
        delete next.tags
    }
  }

  return next
}

export const MAX_MUTATION_JSONB_BYTES = 65_536

function pgJsonStringBytes(value: string): number {
  let bytes = 2
  for (const char of value) {
    const cp = char.codePointAt(0) ?? 0
    if (cp === 0x22 || cp === 0x5C || cp === 0x08 || cp === 0x0C || cp === 0x0A || cp === 0x0D || cp === 0x09)
      bytes += 2
    else if (cp < 0x20)
      bytes += 6
    else if (cp < 0x80)
      bytes += 1
    else if (cp < 0x800)
      bytes += 2
    else if (cp < 0x10000)
      bytes += 3
    else
      bytes += 4
  }
  return bytes
}

function estimateValueBytes(value: unknown): number {
  if (value === null || value === undefined)
    return 4
  if (typeof value === 'boolean')
    return value ? 4 : 5
  if (typeof value === 'number') {
    return Number.isFinite(value)
      ? String(value).length
      : 4
  }
  if (typeof value === 'string')
    return pgJsonStringBytes(value)
  if (Array.isArray(value)) {
    let total = 2
    for (let i = 0; i < value.length; i++) {
      if (i > 0)
        total += 2
      total += estimateValueBytes(value[i])
    }
    return total
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined)
    let total = 2
    for (let i = 0; i < entries.length; i++) {
      if (i > 0)
        total += 2
      total += pgJsonStringBytes(entries[i][0]) + 2 + estimateValueBytes(entries[i][1])
    }
    return total
  }
  return pgJsonStringBytes(String(value))
}

/**
 * Estimate PostgreSQL `jsonb::text` payload bytes and enforce the 64 KiB sync mutation limit.
 */
export function estimatePgJsonbTextBytes(value: unknown): number {
  return estimateValueBytes(value)
}

export function fitsMutationPayloadLimit(value: unknown): boolean {
  return estimatePgJsonbTextBytes(value) <= MAX_MUTATION_JSONB_BYTES
}

/**
 * Format an API dueDateTime payload into an HTML date input string (`YYYY-MM-DD`).
 */
export function extractDueDateInput(task: Pick<TodoTaskValue, 'dueDateTime'>): string {
  const raw = task.dueDateTime?.dateTime
  if (!raw)
    return ''
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(raw)
  return match ? match[1] : ''
}
