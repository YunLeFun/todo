import type { SharedTaskChecklistItem, SharedTaskLinkedResource, SharedTaskValue } from './types'
import type { TodoTaskItem } from '@/features/todos/store'
import {
  extractPlainTextNote,
  MAX_TASK_CATEGORIES,
  MAX_TASK_CATEGORY_LENGTH,
  normalizeCategories,
  readTaskCategories,
} from '@/features/sync'

export interface CopyProjectionResult {
  projectedTasks: SharedTaskValue[]
  truncatedCount: number
  omittedSummary: {
    completedSkipped: number
    htmlNotesConverted: number
    attachmentsStripped: number
    recurrenceStripped: number
    remindersStripped: number
    myDayStripped: number
    invalidLinksDropped: number
    categoriesTrimmed: number
    oversizedTrimmed: number
    oversizedSkipped: number
  }
}

export const MAX_SHARED_COPY_TASKS = 50
export const MAX_SHARED_TASK_VALUE_BYTES = 32 * 1024
export const MAX_SHARED_LIST_TITLE_CODE_POINTS = 200

/**
 * Count Unicode code points in a string (matching server-side validation).
 */
export function codePointLength(value: string): number {
  return Array.from(value).length
}

/**
 * Build a Unicode-safe prefilled title for a shared copy within the 200-code-point server limit.
 */
export function buildSharedCopyTitle(sourceTitle: string, suffix = '（共享）'): string {
  const cleanSource = sourceTitle.replaceAll('\u0000', '').trim()
  if (!cleanSource)
    return ''
  const suffixPoints = Array.from(suffix)
  const maxBasePoints = Math.max(1, MAX_SHARED_LIST_TITLE_CODE_POINTS - suffixPoints.length)
  const sourcePoints = Array.from(cleanSource)
  if (sourcePoints.length <= maxBasePoints)
    return `${cleanSource}${suffix}`
  return `${sourcePoints.slice(0, maxBasePoints).join('').trimEnd()}${suffix}`
}

const textEncoder = new TextEncoder()

function comparePgJsonbKey(a: string, b: string): number {
  const lenA = textEncoder.encode(a).byteLength
  const lenB = textEncoder.encode(b).byteLength
  if (lenA !== lenB)
    return lenA - lenB
  return a < b
    ? -1
    : a > b
      ? 1
      : 0
}

function measurePgJsonbTextBytes(value: unknown): number {
  if (value === undefined || value === null || typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string')
    return textEncoder.encode(JSON.stringify(value ?? null)).byteLength
  if (Array.isArray(value)) {
    if (!value.length)
      return 2
    let total = 2 + (value.length - 1) * 2
    for (const item of value)
      total += measurePgJsonbTextBytes(item)
    return total
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => comparePgJsonbKey(a, b))
  if (!entries.length)
    return 2
  let total = 2 + (entries.length - 1) * 2
  for (const [k, v] of entries) {
    total += textEncoder.encode(JSON.stringify(k)).byteLength + 2 + measurePgJsonbTextBytes(v)
  }
  return total
}

/**
 * Match server-side byte-size check (`measurePgJsonbTextBytes` + compact JSON <= 32 KiB)
 * so copy preview never promises tasks the API will reject with 413, nor drops valid 100-item tasks.
 */
function measureServerTaskBytes(value: SharedTaskValue): number {
  const compact = textEncoder.encode(JSON.stringify(value)).byteLength
  return Math.max(compact, measurePgJsonbTextBytes(value))
}

function fitSharedTaskWithinByteLimit(
  value: SharedTaskValue,
): { fitted: SharedTaskValue, trimmed: boolean, categoriesDropped: boolean } | null {
  if (measureServerTaskBytes(value) <= MAX_SHARED_TASK_VALUE_BYTES)
    return { fitted: value, trimmed: false, categoriesDropped: false }

  const tryDropCategories = (candidate: SharedTaskValue): SharedTaskValue | null => {
    if (!candidate.categories?.length)
      return null
    const withoutCats: SharedTaskValue = { ...candidate }
    delete withoutCats.categories
    return measureServerTaskBytes(withoutCats) <= MAX_SHARED_TASK_VALUE_BYTES
      ? withoutCats
      : null
  }

  if (!value.body?.content) {
    const fallback = tryDropCategories(value)
    return fallback
      ? { fitted: fallback, trimmed: false, categoriesDropped: true }
      : null
  }

  const withoutBody: SharedTaskValue = { ...value }
  delete withoutBody.body
  if (measureServerTaskBytes(withoutBody) > MAX_SHARED_TASK_VALUE_BYTES) {
    const withoutBodyAndCats = tryDropCategories(withoutBody)
    if (!withoutBodyAndCats)
      return null
    // Binary search body budget on top of withoutCats
    const valueNoCats: SharedTaskValue = { ...value }
    delete valueNoCats.categories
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
            ...valueNoCats,
            body: { content: candidateContent, contentType: 'text' },
          }
        : withoutBodyAndCats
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
          ...valueNoCats,
          body: { content: best, contentType: 'text' },
        }
      : withoutBodyAndCats
    return { fitted, trimmed: true, categoriesDropped: true }
  }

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
          ...value,
          body: { content: candidateContent, contentType: 'text' },
        }
      : withoutBody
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
        ...value,
        body: { content: best, contentType: 'text' },
      }
    : withoutBody
  return { fitted, trimmed: true, categoriesDropped: false }
}

function isValidHttpUrl(raw: string): boolean {
  try {
    const url = new URL(raw)
    return url.protocol === 'http:' || url.protocol === 'https:'
  }
  catch {
    return false
  }
}

function allocateUniqueStepId(rawId: string | undefined, taskId: string, index: number, seenIds: Set<string>): string {
  const cleanTaskId = taskId.replace(/[^a-z0-9]/gi, '').slice(0, 20) || 'task'
  const baseRaw = rawId?.trim().slice(0, 56) || `copy-${cleanTaskId}-${index}`
  let candidate = baseRaw.slice(0, 64)
  let suffix = 1
  while (seenIds.has(candidate)) {
    const suffixText = `-${suffix}`
    candidate = `${baseRaw.slice(0, Math.max(1, 64 - suffixText.length))}${suffixText}`
    suffix += 1
  }
  seenIds.add(candidate)
  return candidate
}

/**
 * Project personal tasks onto the strict shared-list allowlist for previewed copy.
 * Leaves original personal records untouched.
 */
export function projectPersonalTasksForSharedCopy(
  tasks: TodoTaskItem[],
  options: { includeCompleted?: boolean, maxTasks?: number } = {},
): CopyProjectionResult {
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
    categoriesTrimmed: 0,
    oversizedTrimmed: 0,
    oversizedSkipped: 0,
  }

  const eligible: TodoTaskItem[] = []
  for (const task of tasks) {
    if (task.value.status === 'completed' && !includeCompleted) {
      omittedSummary.completedSkipped += 1
      continue
    }
    eligible.push(task)
  }

  const slice = eligible.slice(0, maxTasks)
  const truncatedCount = Math.max(0, eligible.length - slice.length)
  const projectedTasks: SharedTaskValue[] = []

  for (const item of slice) {
    const src = item.value
    const projected: SharedTaskValue = {
      title: src.title.trim().slice(0, 512) || '未命名待办',
      status: src.status,
    }

    if (src.importance === 'low' || src.importance === 'normal' || src.importance === 'high')
      projected.importance = src.importance

    const plainNote = extractPlainTextNote(src.body)
    if (typeof src.body === 'object' && src.body?.contentType === 'html' && plainNote)
      omittedSummary.htmlNotesConverted += 1
    if (plainNote.trim()) {
      projected.body = {
        content: plainNote.slice(0, 20_000),
        contentType: 'text',
      }
    }

    if (src.dueDateTime?.dateTime && !Number.isNaN(Date.parse(src.dueDateTime.dateTime))) {
      projected.dueDateTime = {
        dateTime: src.dueDateTime.dateTime,
        ...(src.dueDateTime.timeZone?.trim()
          ? {
              timeZone: src.dueDateTime.timeZone.trim().slice(0, 100),
            }
          : {}),
      }
    }

    if (Array.isArray(src.checklistItems) && src.checklistItems.length > 0) {
      const steps: SharedTaskChecklistItem[] = []
      const seenStepIds = new Set<string>()
      src.checklistItems.slice(0, 100).forEach((step, idx) => {
        const displayName = step.displayName?.trim().slice(0, 512)
        if (!displayName)
          return
        steps.push({
          id: allocateUniqueStepId(step.id, item.id, idx, seenStepIds),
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
        const rawUrl = link.webUrl?.trim() ?? ''
        if (!rawUrl || rawUrl.length > 2048 || !isValidHttpUrl(rawUrl)) {
          omittedSummary.invalidLinksDropped += 1
          continue
        }
        if (links.length >= 20) {
          omittedSummary.invalidLinksDropped += 1
          continue
        }
        links.push({
          ...(link.id?.trim()
            ? {
                id: link.id.trim().slice(0, 64),
              }
            : {}),
          webUrl: rawUrl,
          ...(link.displayName?.trim()
            ? {
                displayName: link.displayName.trim().slice(0, 256),
              }
            : {}),
        })
      }
      if (links.length > 0)
        projected.linkedResources = links
    }

    let taskCategoriesTrimmed = false
    const rawCats = readTaskCategories(src.categories)
    if (rawCats.length > 0) {
      const projectedCats = normalizeCategories(rawCats, {
        maxItems: MAX_TASK_CATEGORIES,
        maxCodePoints: MAX_TASK_CATEGORY_LENGTH,
      })
      if (
        projectedCats.length !== rawCats.length
        || rawCats.some((item, idx) => item !== projectedCats[idx])
      ) {
        taskCategoriesTrimmed = true
      }
      if (projectedCats.length > 0)
        projected.categories = projectedCats
    }

    if (Array.isArray(src.attachments) && src.attachments.length > 0)
      omittedSummary.attachmentsStripped += 1
    if (src.recurrence)
      omittedSummary.recurrenceStripped += 1
    if (src.isReminderOn || src.reminderDateTime)
      omittedSummary.remindersStripped += 1
    if (src.myDayDate)
      omittedSummary.myDayStripped += 1

    const fit = fitSharedTaskWithinByteLimit(projected)
    if (!fit) {
      omittedSummary.oversizedSkipped += 1
      continue
    }
    if (taskCategoriesTrimmed || fit.categoriesDropped)
      omittedSummary.categoriesTrimmed += 1
    if (fit.trimmed)
      omittedSummary.oversizedTrimmed += 1

    projectedTasks.push(fit.fitted)
  }

  return {
    projectedTasks,
    truncatedCount,
    omittedSummary,
  }
}
