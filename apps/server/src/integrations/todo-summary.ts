import type { TodoListValue, TodoRecord, TodoTaskValue } from '../todo/types.js'
import type { IntegrationCardPreview } from './types.js'

export const TODO_INTEGRATION_SCOPES = [
  'today',
  'important',
  'planned',
  'all',
  'list',
] as const

export type TodoIntegrationScope = (typeof TODO_INTEGRATION_SCOPES)[number]

export interface TodoCardSummaryOptions {
  scope: TodoIntegrationScope
  listId?: string
  maxItems: number
  titleOverride?: string
  timeZone: string
}

const SCOPE_LABELS: Record<Exclude<TodoIntegrationScope, 'list'>, string> = {
  today: '我的一天',
  important: '重要待办',
  planned: '计划中',
  all: '全部待办',
}

/**
 * Validate whether an IANA timezone identifier is supported by `Intl.DateTimeFormat`.
 */
export function isValidTimeZone(tz: string): boolean {
  const trimmed = tz.trim()
  if (!trimmed || trimmed.length > 64)
    return false
  try {
    return Boolean(new Intl.DateTimeFormat('en-US', { timeZone: trimmed }))
  }
  catch {
    return false
  }
}

/**
 * Format `now` as `YYYY-MM-DD` in the target IANA timezone.
 */
export function formatDateKeyInTimeZone(now: Date, timeZone: string): string {
  const tz = isValidTimeZone(timeZone)
    ? timeZone.trim()
    : 'Asia/Shanghai'
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now)
  const year = parts.find(p => p.type === 'year')?.value ?? '1970'
  const month = parts.find(p => p.type === 'month')?.value ?? '01'
  const day = parts.find(p => p.type === 'day')?.value ?? '01'
  return `${year}-${month}-${day}`
}

/**
 * Format `now` as 24-hour `HH:mm` in the target IANA timezone.
 */
export function formatTimeInTimeZone(now: Date, timeZone: string): string {
  const tz = isValidTimeZone(timeZone)
    ? timeZone.trim()
    : 'Asia/Shanghai'
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now)
  const hour = parts.find(p => p.type === 'hour')?.value ?? '00'
  const minute = parts.find(p => p.type === 'minute')?.value ?? '00'
  return `${hour}:${minute}`
}

export function extractDueDateKey(task: TodoTaskValue): string {
  const due = task.dueDateTime as { dateTime?: unknown } | undefined
  if (!due || typeof due.dateTime !== 'string')
    return ''
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(due.dateTime.trim())
  return match ? match[1] : ''
}

const COMPLETED_ISO_RE = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?$/i

function isCompletedOnDateInTimeZone(
  task: TodoTaskValue,
  todayKey: string,
  timeZone: string,
): boolean {
  if (task.status !== 'completed')
    return false
  const completed = task.completedDateTime as { dateTime?: unknown, timeZone?: unknown } | undefined
  if (!completed || typeof completed.dateTime !== 'string')
    return false
  const raw = completed.dateTime.trim()
  const match = COMPLETED_ISO_RE.exec(raw)
  if (!match)
    return false
  const targetTz = isValidTimeZone(timeZone)
    ? timeZone.trim()
    : 'Asia/Shanghai'
  const frac = match[3]
    ? `.${match[3].slice(0, 3).padEnd(3, '0')}`
    : ''
  const rawTz = match[4]
  if (rawTz) {
    const normalizedOffset = rawTz.toUpperCase() === 'Z'
      ? 'Z'
      : (rawTz.includes(':')
          ? rawTz
          : `${rawTz.slice(0, 3)}:${rawTz.slice(3)}`)
    const parsed = new Date(`${match[1]}T${match[2]}${frac}${normalizedOffset}`)
    if (Number.isNaN(parsed.getTime()))
      return false
    return formatDateKeyInTimeZone(parsed, targetTz) === todayKey
  }

  const declaredTz = typeof completed.timeZone === 'string' && completed.timeZone.trim()
    ? completed.timeZone.trim()
    : 'UTC'
  if (declaredTz.toUpperCase() === 'UTC' || declaredTz.toUpperCase() === 'ETC/UTC') {
    const parsed = new Date(`${match[1]}T${match[2]}${frac}Z`)
    if (Number.isNaN(parsed.getTime()))
      return false
    return formatDateKeyInTimeZone(parsed, targetTz) === todayKey
  }
  if (declaredTz === targetTz)
    return match[1] === todayKey

  const parsedFallback = new Date(`${match[1]}T${match[2]}${frac}Z`)
  if (Number.isNaN(parsedFallback.getTime()))
    return false
  return formatDateKeyInTimeZone(parsedFallback, targetTz) === todayKey
}

export function isTaskInToday(
  task: TodoTaskValue,
  todayKey: string,
  timeZone: string = 'Asia/Shanghai',
): boolean {
  if (typeof task.myDayDate === 'string' && task.myDayDate.trim() === todayKey)
    return true
  const dueKey = extractDueDateKey(task)
  if (!dueKey)
    return false
  if (dueKey === todayKey)
    return true
  if (dueKey < todayKey)
    return task.status !== 'completed' || isCompletedOnDateInTimeZone(task, todayKey, timeZone)
  return false
}

function extractCompletedDateKey(task: TodoTaskValue): string {
  const completed = task.completedDateTime as { dateTime?: unknown } | undefined
  if (!completed || typeof completed.dateTime !== 'string')
    return ''
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(completed.dateTime.trim())
  return match ? match[1] : ''
}

function weekBoundsForDateKey(dateKey: string): { start: string, end: string } {
  const [yearStr, monthStr, dayStr] = dateKey.split('-')
  const utcDate = new Date(Date.UTC(Number(yearStr), Number(monthStr) - 1, Number(dayStr)))
  const dayOfWeek = utcDate.getUTCDay()
  const mondayOffset = dayOfWeek === 0
    ? -6
    : 1 - dayOfWeek
  const startDate = new Date(Date.UTC(Number(yearStr), Number(monthStr) - 1, Number(dayStr) + mondayOffset))
  const endDate = new Date(Date.UTC(startDate.getUTCFullYear(), startDate.getUTCMonth(), startDate.getUTCDate() + 6))
  const fmt = (d: Date) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
  return {
    start: fmt(startDate),
    end: fmt(endDate),
  }
}

export interface BotTodoSummaryTask {
  id: string
  title: string
  dueDate: string | null
  important: boolean
}

export interface BotTodoWeeklySummary {
  total: number
  completed: number
  pending: number
  overdue: number
  summary: string
}

export interface BotTodoSummaryResult {
  todayTasks: BotTodoSummaryTask[]
  weekly: BotTodoWeeklySummary
}

/**
 * Compute structured today-task and current-week summary metrics for the first-party YunBot delegation API.
 */
export function buildBotTodoSummary(
  records: TodoRecord[],
  options: { timeZone?: string, limit?: number } = {},
  now: Date = new Date(),
): BotTodoSummaryResult {
  const tz = options.timeZone && isValidTimeZone(options.timeZone)
    ? options.timeZone.trim()
    : 'Asia/Shanghai'
  const limit = Math.min(50, Math.max(1, Math.trunc(options.limit || 50)))
  const todayKey = formatDateKeyInTimeZone(now, tz)
  const { start: weekStart, end: weekEnd } = weekBoundsForDateKey(todayKey)

  const liveTasks = records
    .filter(r => r.deletedAt === null && r.kind === 'task' && r.value !== null)
    .map(r => ({
      id: r.id,
      value: r.value as TodoTaskValue,
      updatedAt: r.updatedAt,
    }))

  const openTasks = liveTasks.filter(item => item.value.status !== 'completed')
  const todayTasks = openTasks
    .filter(item => isTaskInToday(item.value, todayKey, tz))
    .sort((a, b) => {
      const aHigh = a.value.importance === 'high'
        ? 1
        : 0
      const bHigh = b.value.importance === 'high'
        ? 1
        : 0
      if (aHigh !== bHigh)
        return bHigh - aHigh

      const aDue = extractDueDateKey(a.value)
      const bDue = extractDueDateKey(b.value)
      if (aDue && bDue && aDue !== bDue) {
        return aDue < bDue
          ? -1
          : 1
      }
      if (Boolean(aDue) !== Boolean(bDue)) {
        return aDue
          ? -1
          : 1
      }

      if (a.updatedAt !== b.updatedAt) {
        return a.updatedAt > b.updatedAt
          ? -1
          : 1
      }
      return 0
    })
    .slice(0, limit)
    .map(item => ({
      id: item.id,
      title: item.value.title,
      dueDate: extractDueDateKey(item.value) || null,
      important: item.value.importance === 'high',
    }))

  const completed = liveTasks.filter((item) => {
    if (item.value.status !== 'completed')
      return false
    const completedKey = extractCompletedDateKey(item.value)
    return Boolean(completedKey && completedKey >= weekStart && completedKey <= weekEnd)
  }).length
  const pending = openTasks.length
  const overdue = openTasks.filter((item) => {
    const dueKey = extractDueDateKey(item.value)
    return Boolean(dueKey && dueKey < todayKey)
  }).length
  const total = completed + pending
  const summary = total === 0
    ? '当前暂无可汇总的云待办任务'
    : `云待办汇总：共 ${total} 项（本周已完成 ${completed} / 待办 ${pending} / 逾期 ${overdue}）`

  return {
    todayTasks,
    weekly: {
      total,
      completed,
      pending,
      overdue,
      summary,
    },
  }
}

function truncateText(input: string, maxChars: number): string {
  const normalized = input.replace(/\s+/g, ' ').trim()
  const chars = [...normalized]
  if (chars.length <= maxChars)
    return normalized
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join('')}…`
}

/**
 * Render a concise text card preview from live todo records for e-ink or notification integrations.
 */
export function buildTodoCardSummary(
  records: TodoRecord[],
  options: TodoCardSummaryOptions,
  now: Date = new Date(),
): IntegrationCardPreview {
  const todayKey = formatDateKeyInTimeZone(now, options.timeZone)
  const timeLabel = formatTimeInTimeZone(now, options.timeZone)
  const maxItems = Math.min(10, Math.max(1, Math.trunc(options.maxItems || 5)))

  const liveRecords = records.filter(r => r.deletedAt === null && r.value !== null)
  const listTitleMap = new Map<string, string>()
  const tasks: Array<{ value: TodoTaskValue, updatedAt: string }> = []

  for (const record of liveRecords) {
    if (record.kind === 'list') {
      const listVal = record.value as TodoListValue
      if (typeof listVal.title === 'string' && listVal.title.trim())
        listTitleMap.set(record.id, listVal.title.trim())
    }
    else if (record.kind === 'task') {
      tasks.push({
        value: record.value as TodoTaskValue,
        updatedAt: record.updatedAt,
      })
    }
  }

  const matched = tasks.filter(({ value }) => {
    switch (options.scope) {
      case 'today':
        return isTaskInToday(value, todayKey, options.timeZone)
      case 'important':
        return value.importance === 'high'
      case 'planned':
        return Boolean(extractDueDateKey(value))
      case 'list':
        return Boolean(options.listId && value.listId === options.listId)
      case 'all':
      default:
        return true
    }
  })

  const completedCount = matched.filter(item => item.value.status === 'completed').length
  const openTasks = matched
    .filter(item => item.value.status !== 'completed')
    .sort((a, b) => {
      const aHigh = a.value.importance === 'high'
        ? 1
        : 0
      const bHigh = b.value.importance === 'high'
        ? 1
        : 0
      if (aHigh !== bHigh)
        return bHigh - aHigh

      const aDue = extractDueDateKey(a.value)
      const bDue = extractDueDateKey(b.value)
      if (aDue && bDue && aDue !== bDue) {
        return aDue < bDue
          ? -1
          : 1
      }
      if (Boolean(aDue) !== Boolean(bDue)) {
        return aDue
          ? -1
          : 1
      }

      if (a.updatedAt !== b.updatedAt) {
        return a.updatedAt > b.updatedAt
          ? -1
          : 1
      }
      return 0
    })

  const scopeLabel = options.scope === 'list'
    ? (listTitleMap.get(options.listId ?? '') || '待办清单')
    : SCOPE_LABELS[options.scope]

  const trimmedOverride = options.titleOverride?.trim()
  const title = trimmedOverride || (
    openTasks.length > 0
      ? `${scopeLabel} (${openTasks.length})`
      : `${scopeLabel} · 已清空`
  )

  let message: string
  if (openTasks.length === 0) {
    message = options.scope === 'today'
      ? '今日待办已全部完成'
      : '暂无未完成待办'
  }
  else {
    const visible = openTasks.slice(0, maxItems)
    const lines = visible.map(({ value }) => {
      const prefix = value.importance === 'high'
        ? '★ '
        : '☐ '
      const dueKey = extractDueDateKey(value)
      const overdueTag = dueKey && dueKey < todayKey
        ? ' [逾期]'
        : ''
      return `${prefix}${truncateText(value.title, 26)}${overdueTag}`
    })
    if (openTasks.length > visible.length)
      lines.push(`… 还有 ${openTasks.length - visible.length} 项`)
    message = lines.join('\n')
  }

  const total = matched.length
  const signature = total > 0
    ? `云待办 · ${completedCount}/${total} · ${timeLabel}`
    : `云待办 · ${timeLabel}`

  return {
    title,
    message,
    signature,
  }
}
