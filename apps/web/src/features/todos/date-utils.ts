const MS_PER_DAY = 86_400_000

const headerDateFmt = new Intl.DateTimeFormat('zh-CN', {
  month: 'long',
  day: 'numeric',
  weekday: 'short',
})

const shortDateFmt = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric',
  day: 'numeric',
  weekday: 'short',
})

const fullDateFmt = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
})

const timeFmt = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
})

const monthDayTimeFmt = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
})

const fullDateTimeFmt = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
})

export type DueDateTone = 'overdue' | 'today' | 'tomorrow' | 'upcoming'
export type PlannedHorizonBucket = 'overdue' | 'today' | 'tomorrow' | 'later'

export interface DueDateMeta {
  /** Humanized Chinese label such as 今天, 明天, 逾期 2 天 */
  label: string
  /** Semantic tone for styling due date pills */
  tone: DueDateTone
  /** Horizon bucket used for grouping in the planned view */
  bucket: PlannedHorizonBucket
}

export interface RelativeTimestampMeta {
  /** Compact relative label in local timezone */
  label: string
  /** Full local date-time string suitable for title tooltips */
  full: string
}

function parseDateKeyToLocal(key: string): Date {
  const [y, m, d] = key.split('-').map(Number)
  return new Date(y, m - 1, d)
}

function parseDateKeyToUtcMs(key: string): number {
  const [y, m, d] = key.split('-').map(Number)
  return Date.UTC(y, m - 1, d)
}

function formatDateObjToKey(date: Date): string {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

/**
 * Add a signed number of calendar days to a `YYYY-MM-DD` local date key.
 */
export function addDaysToKey(baseKey: string, days: number): string {
  const date = parseDateKeyToLocal(baseKey)
  date.setDate(date.getDate() + days)
  return formatDateObjToKey(date)
}

/**
 * Compute the date key for the upcoming Monday strictly after `baseKey`.
 */
export function getNextMondayKey(baseKey: string): string {
  const date = parseDateKeyToLocal(baseKey)
  const day = date.getDay()
  // Map Sunday (0) -> 1 day ahead, Monday (1) -> 7 days ahead, ..., Saturday (6) -> 2 days ahead.
  const daysUntilMonday = day === 0
    ? 1
    : 8 - day
  return addDaysToKey(baseKey, daysUntilMonday)
}

/**
 * Compute whole calendar days from `todayKey` to `targetKey` (`targetKey - todayKey`).
 */
export function diffDateKeys(targetKey: string, todayKey: string): number {
  return Math.round((parseDateKeyToUtcMs(targetKey) - parseDateKeyToUtcMs(todayKey)) / MS_PER_DAY)
}

/**
 * Format a `YYYY-MM-DD` due date relative to `todayKey` for display and horizon grouping.
 */
export function formatDueDateMeta(dueDateKey: string, todayKey: string): DueDateMeta {
  const delta = diffDateKeys(dueDateKey, todayKey)
  if (delta < 0) {
    const overdueDays = Math.abs(delta)
    return {
      label: overdueDays === 1
        ? '昨天'
        : `逾期 ${overdueDays} 天`,
      tone: 'overdue',
      bucket: 'overdue',
    }
  }
  if (delta === 0) {
    return {
      label: '今天',
      tone: 'today',
      bucket: 'today',
    }
  }
  if (delta === 1) {
    return {
      label: '明天',
      tone: 'tomorrow',
      bucket: 'tomorrow',
    }
  }
  if (delta === 2) {
    return {
      label: '后天',
      tone: 'upcoming',
      bucket: 'later',
    }
  }

  const targetDate = parseDateKeyToLocal(dueDateKey)
  const sameYear = dueDateKey.slice(0, 4) === todayKey.slice(0, 4)
  return {
    label: sameYear
      ? shortDateFmt.format(targetDate)
      : fullDateFmt.format(targetDate),
    tone: 'upcoming',
    bucket: 'later',
  }
}

const WEEKDAY_LABELS = [
  '周日',
  '周一',
  '周二',
  '周三',
  '周四',
  '周五',
  '周六',
] as const

/**
 * Format the header subtitle date derived from the reactive `todayKey`.
 */
export function formatHeaderDate(todayKey: string): string {
  return headerDateFmt.format(parseDateKeyToLocal(todayKey))
}

/**
 * Format a custom due date key (`YYYY-MM-DD`) for the QuickAddBar date picker chip,
 * e.g. `12月5日 周六` within the current year or `2027年1月5日` across years.
 */
export function formatCustomDueDateLabel(dueDateKey: string, todayKey: string): string {
  const date = parseDateKeyToLocal(dueDateKey)
  if (Number.isNaN(date.getTime()))
    return dueDateKey
  const year = date.getFullYear()
  const month = date.getMonth() + 1
  const day = date.getDate()
  if (dueDateKey.slice(0, 4) === todayKey.slice(0, 4))
    return `${month}月${day}日 ${WEEKDAY_LABELS[date.getDay()]}`
  return `${year}年${month}月${day}日`
}

/**
 * Format an ISO timestamp or epoch milliseconds into a localized relative string and full tooltip string.
 */
export function formatRelativeTimestamp(input: string | number, nowMs: number = Date.now()): RelativeTimestampMeta {
  const date = typeof input === 'number'
    ? new Date(input)
    : new Date(input)
  const ms = date.getTime()
  if (Number.isNaN(ms)) {
    return { label: '未知时间', full: '' }
  }

  const full = fullDateTimeFmt.format(date)
  const diffSec = Math.floor((nowMs - ms) / 1000)

  if (diffSec < 60 && diffSec >= -30) {
    return { label: '刚刚', full }
  }
  if (diffSec >= 60 && diffSec < 3600) {
    return { label: `${Math.floor(diffSec / 60)} 分钟前`, full }
  }

  const nowDate = new Date(nowMs)
  const isToday = formatDateObjToKey(date) === formatDateObjToKey(nowDate)
  if (isToday) {
    return { label: `今天 ${timeFmt.format(date)}`, full }
  }

  const yesterdayKey = addDaysToKey(formatDateObjToKey(nowDate), -1)
  if (formatDateObjToKey(date) === yesterdayKey) {
    return { label: `昨天 ${timeFmt.format(date)}`, full }
  }

  if (date.getFullYear() === nowDate.getFullYear()) {
    return {
      label: monthDayTimeFmt.format(date),
      full,
    }
  }

  return {
    label: fullDateFmt.format(date),
    full,
  }
}
