import type { TodoBody, TodoChecklistItem, TodoImportance, TodoStatus, TodoTaskValue } from './types'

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
  dueDate?: string | null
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

  if (patch.noteText !== undefined) {
    const trimmed = patch.noteText.trim()
    if (trimmed)
      next.body = { content: patch.noteText, contentType: 'text' }
    else
      delete next.body
  }

  if (patch.checklistItems !== undefined)
    next.checklistItems = patch.checklistItems.map(item => ({ ...item }))

  return next
}

/**
 * Format an API dueDateTime payload into an HTML date input string (`YYYY-MM-DD`).
 */
export function extractDueDateInput(task: TodoTaskValue): string {
  const raw = task.dueDateTime?.dateTime
  if (!raw)
    return ''
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(raw)
  return match ? match[1] : ''
}
