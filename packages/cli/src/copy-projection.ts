import type {
  PersonalTaskRecord,
  SharedCopyProjectionResult,
  SharedProjectedTaskItem,
  SharedTaskChecklistItem,
  SharedTaskLinkedResource,
  SharedTaskValue,
} from './types.js'
import { randomUUID } from 'node:crypto'
import {
  codePointLength,
  deterministicUuid,
  MAX_SHARED_BODY_LENGTH,
  MAX_SHARED_CHECKLIST_ITEMS,
  MAX_SHARED_LINKED_RESOURCES,
  MAX_SHARED_TAG_LENGTH,
  MAX_SHARED_TAGS,
  MAX_SHARED_TASK_VALUE_BYTES,
  MAX_SHARED_TITLE_LENGTH,
  measurePgJsonbTextBytes,
} from './validation.js'

export const MAX_SHARED_COPY_TASKS = 50
export const MAX_SHARED_LIST_TITLE_CODE_POINTS = 200

const textEncoder = new TextEncoder()

function stripNul(raw: string): string {
  return raw.replaceAll('\0', '')
}

function prefixCodePoints(raw: string, limit: number): string {
  if (limit <= 0)
    return ''
  return Array.from(raw).slice(0, limit).join('')
}

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, '\'')
    .replace(/&amp;/gi, '&')
}

export function extractPlainTextNote(body: string | { content: string, contentType: 'text' | 'html' } | undefined): string {
  if (!body)
    return ''
  if (typeof body === 'string')
    return stripNul(body)
  const content = typeof body.content === 'string'
    ? stripNul(body.content)
    : ''
  if (body.contentType !== 'html')
    return content
  return decodeHtmlEntities(
    content
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(?:p|div|li|h[1-6])>/gi, '\n')
      .replace(/<[^>]+>/g, ''),
  )
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function measureServerTaskBytes(value: SharedTaskValue): number {
  const compact = textEncoder.encode(JSON.stringify(value)).byteLength
  return Math.max(compact, measurePgJsonbTextBytes(value))
}

function fitSharedTaskWithinByteLimit(
  value: SharedTaskValue,
): { fitted: SharedTaskValue, trimmed: boolean, tagsDropped: boolean } | null {
  if (measureServerTaskBytes(value) <= MAX_SHARED_TASK_VALUE_BYTES)
    return { fitted: value, trimmed: false, tagsDropped: false }

  const tryDropTags = (candidate: SharedTaskValue): SharedTaskValue | null => {
    if (!candidate.tags?.length)
      return null
    const withoutTags: SharedTaskValue = { ...candidate }
    delete withoutTags.tags
    return measureServerTaskBytes(withoutTags) <= MAX_SHARED_TASK_VALUE_BYTES
      ? withoutTags
      : null
  }

  if (!value.body?.content) {
    const fallback = tryDropTags(value)
    return fallback
      ? { fitted: fallback, trimmed: false, tagsDropped: true }
      : null
  }

  const withoutBody: SharedTaskValue = { ...value }
  delete withoutBody.body
  let base: SharedTaskValue = value
  let tagsDropped = false
  if (measureServerTaskBytes(withoutBody) > MAX_SHARED_TASK_VALUE_BYTES) {
    const withoutBodyAndTags = tryDropTags(withoutBody)
    if (!withoutBodyAndTags)
      return null
    base = { ...value }
    delete base.tags
    tagsDropped = true
  }

  const baseWithoutBody: SharedTaskValue = { ...base }
  delete baseWithoutBody.body
  const chars = Array.from(value.body.content)
  let low = 0
  let high = chars.length
  let best = ''
  while (low <= high) {
    const mid = (low + high) >> 1
    const candidateContent = mid === 0
      ? ''
      : `${chars.slice(0, mid).join('')}…`
    const candidate: SharedTaskValue = candidateContent.trim()
      ? {
          ...base,
          body: { content: candidateContent, contentType: 'text' },
        }
      : baseWithoutBody
    if (measureServerTaskBytes(candidate) <= MAX_SHARED_TASK_VALUE_BYTES) {
      best = candidateContent
      low = mid + 1
    }
    else {
      high = mid - 1
    }
  }
  const fitted: SharedTaskValue = best.trim()
    ? {
        ...base,
        body: { content: best, contentType: 'text' },
      }
    : baseWithoutBody
  return { fitted, trimmed: true, tagsDropped }
}

function isValidHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw)
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.hostname)
  }
  catch {
    return false
  }
}

function normalizeProjectedTags(rawTags: string[]): { tags: string[], trimmed: boolean } {
  const result: string[] = []
  const seen = new Set<string>()
  let trimmed = false
  for (const raw of rawTags) {
    if (typeof raw !== 'string') {
      trimmed = true
      continue
    }
    const clean = stripNul(raw)
      .normalize('NFC')
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/^[\s#＃]+/, '')
      .trim()
    if (!clean) {
      trimmed = true
      continue
    }
    const truncated = codePointLength(clean) > MAX_SHARED_TAG_LENGTH
      ? prefixCodePoints(clean, MAX_SHARED_TAG_LENGTH).trimEnd()
      : clean
    if (!truncated) {
      trimmed = true
      continue
    }
    if (truncated !== raw)
      trimmed = true
    const key = truncated.toLowerCase()
    if (seen.has(key)) {
      trimmed = true
      continue
    }
    if (result.length >= MAX_SHARED_TAGS) {
      trimmed = true
      break
    }
    seen.add(key)
    result.push(truncated)
  }
  return { tags: result, trimmed }
}

function allocateUniqueStepId(rawId: string | undefined, taskId: string, index: number, seenIds: Set<string>): string {
  const cleanTaskId = taskId.replace(/[^a-z0-9]/gi, '').slice(0, 20) || 'task'
  const baseRaw = rawId
    ? stripNul(rawId).trim().slice(0, 56)
    : `copy-${cleanTaskId}-${index}`
  const safeBase = baseRaw || `copy-${cleanTaskId}-${index}`
  let candidate = safeBase.slice(0, 64)
  let suffix = 1
  while (seenIds.has(candidate)) {
    const suffixText = `-${suffix}`
    candidate = `${safeBase.slice(0, Math.max(1, 64 - suffixText.length))}${suffixText}`
    suffix += 1
  }
  seenIds.add(candidate)
  return candidate
}

export function buildSharedCopyTitle(sourceTitle: string, suffix = '（共享）'): string {
  const cleanSource = stripNul(sourceTitle).trim()
  if (!cleanSource)
    return ''
  const maxBase = Math.max(1, MAX_SHARED_LIST_TITLE_CODE_POINTS - codePointLength(suffix))
  if (codePointLength(cleanSource) <= maxBase)
    return `${cleanSource}${suffix}`
  return `${prefixCodePoints(cleanSource, maxBase).trimEnd()}${suffix}`
}

/**
 * Project personal tasks onto the strict shared-list allowlist with complete loss reporting.
 * When `copySeed` is provided, taskId and mutationId are derived deterministically for safe retries.
 */
export function projectPersonalTasksForSharedCopy(
  tasks: PersonalTaskRecord[],
  options: { includeCompleted?: boolean, maxTasks?: number, copySeed?: string } = {},
): SharedCopyProjectionResult {
  const includeCompleted = options.includeCompleted === true
  const maxTasks = options.maxTasks ?? MAX_SHARED_COPY_TASKS

  const omittedSummary = {
    completedSkipped: 0,
    htmlNotesConverted: 0,
    attachmentsStripped: 0,
    recurrenceStripped: 0,
    remindersStripped: 0,
    myDayStripped: 0,
    invalidLinksDropped: 0,
    tagsTrimmed: 0,
    oversizedTrimmed: 0,
    oversizedSkipped: 0,
  }

  const eligible: PersonalTaskRecord[] = []
  for (const task of tasks) {
    if (!task.value || task.deletedAt !== null)
      continue
    if (task.value.status === 'completed' && !includeCompleted) {
      omittedSummary.completedSkipped += 1
      continue
    }
    eligible.push(task)
  }

  const slice = eligible.slice(0, maxTasks)
  const truncatedCount = Math.max(0, eligible.length - slice.length)
  const projectedTasks: SharedProjectedTaskItem[] = []

  slice.forEach((item, idx) => {
    const src = item.value!
    const cleanTitle = stripNul(src.title).trim()
    const projected: SharedTaskValue = {
      title: prefixCodePoints(cleanTitle, MAX_SHARED_TITLE_LENGTH) || '未命名待办',
      status: src.status,
    }

    if (src.importance === 'low' || src.importance === 'normal' || src.importance === 'high')
      projected.importance = src.importance

    const plainNote = extractPlainTextNote(src.body)
    if (typeof src.body === 'object' && src.body?.contentType === 'html' && plainNote)
      omittedSummary.htmlNotesConverted += 1
    let bodyTrimmed = false
    if (plainNote.trim()) {
      let content = plainNote
      if (codePointLength(plainNote) > MAX_SHARED_BODY_LENGTH) {
        content = `${prefixCodePoints(plainNote, MAX_SHARED_BODY_LENGTH - 1)}…`
        bodyTrimmed = true
      }
      projected.body = { content, contentType: 'text' }
    }

    if (src.dueDateTime?.dateTime) {
      const cleanDateTime = stripNul(src.dueDateTime.dateTime).trim()
      if (cleanDateTime && cleanDateTime.length <= 64 && !Number.isNaN(Date.parse(cleanDateTime))) {
        const cleanTz = src.dueDateTime.timeZone
          ? stripNul(src.dueDateTime.timeZone).trim()
          : ''
        projected.dueDateTime = {
          dateTime: cleanDateTime,
          ...(cleanTz
            ? {
                timeZone: prefixCodePoints(cleanTz, 100),
              }
            : {}),
        }
      }
    }

    if (Array.isArray(src.checklistItems) && src.checklistItems.length > 0) {
      const steps: SharedTaskChecklistItem[] = []
      const seenIds = new Set<string>()
      src.checklistItems.slice(0, MAX_SHARED_CHECKLIST_ITEMS).forEach((step, stepIdx) => {
        const displayName = prefixCodePoints(stripNul(step.displayName).trim(), MAX_SHARED_TITLE_LENGTH)
        if (!displayName)
          return
        steps.push({
          id: allocateUniqueStepId(step.id, item.id, stepIdx, seenIds),
          displayName,
          isChecked: Boolean(step.isChecked),
        })
      })
      if (steps.length > 0)
        projected.checklistItems = steps
    }

    if (Array.isArray(src.linkedResources) && src.linkedResources.length > 0) {
      const links: SharedTaskLinkedResource[] = []
      for (const link of src.linkedResources) {
        const rawUrl = link.webUrl
          ? stripNul(link.webUrl).trim()
          : ''
        if (!rawUrl || rawUrl.length > 2048 || !isValidHttpUrl(rawUrl) || links.length >= MAX_SHARED_LINKED_RESOURCES) {
          omittedSummary.invalidLinksDropped += 1
          continue
        }
        const label = link.displayName
          ? prefixCodePoints(stripNul(link.displayName).trim(), 256)
          : ''
        links.push({
          ...(link.id?.trim()
            ? {
                id: prefixCodePoints(stripNul(link.id).trim(), 64),
              }
            : {}),
          webUrl: rawUrl,
          ...(label
            ? { displayName: label }
            : {}),
        })
      }
      if (links.length > 0)
        projected.linkedResources = links
    }

    let taskTagsTrimmed = false
    if (Array.isArray(src.tags) && src.tags.length > 0) {
      const normalized = normalizeProjectedTags(src.tags)
      taskTagsTrimmed = normalized.trimmed
      if (normalized.tags.length > 0)
        projected.tags = normalized.tags
    }

    if (Array.isArray(src.attachments) && src.attachments.length > 0)
      omittedSummary.attachmentsStripped += 1
    if (src.recurrence)
      omittedSummary.recurrenceStripped += 1
    if (src.isReminderOn || src.reminderDateTime || (Array.isArray(src.additionalReminders) && src.additionalReminders.length > 0))
      omittedSummary.remindersStripped += 1
    if (src.myDayDate)
      omittedSummary.myDayStripped += 1

    const fit = fitSharedTaskWithinByteLimit(projected)
    if (!fit) {
      omittedSummary.oversizedSkipped += 1
      return
    }
    if (taskTagsTrimmed || fit.tagsDropped)
      omittedSummary.tagsTrimmed += 1
    if (bodyTrimmed || fit.trimmed)
      omittedSummary.oversizedTrimmed += 1

    const taskId = options.copySeed
      ? deterministicUuid(`${options.copySeed}:copy-task:${item.id}:${idx}`)
      : randomUUID()
    const mutationId = options.copySeed
      ? deterministicUuid(`${options.copySeed}:copy-mutation:${item.id}:${idx}`)
      : randomUUID()
    projectedTasks.push({
      taskId,
      mutationId,
      value: fit.fitted,
    })
  })

  return {
    projectedTasks,
    truncatedCount,
    omittedSummary,
  }
}
