import type {
  TodoRecurrence,
  TodoRecurrencePattern,
  TodoRecurrencePreset,
  TodoRecurrenceRange,
} from './types'

const DATE_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const MAX_RECURRENCE_INTERVAL = 10_000
const WEEKDAY_MAP = new Map<string, number>([
  ['sunday', 0],
  ['monday', 1],
  ['tuesday', 2],
  ['wednesday', 3],
  ['thursday', 4],
  ['friday', 5],
  ['saturday', 6],
])

function clampInterval(raw: unknown): number {
  const num = typeof raw === 'number'
    ? raw
    : Number(raw)
  if (!Number.isFinite(num))
    return 1
  return Math.min(MAX_RECURRENCE_INTERVAL, Math.max(1, Math.trunc(num)))
}

function resolveWeekdayNumber(raw: unknown): number | undefined {
  if (typeof raw !== 'string')
    return undefined
  return WEEKDAY_MAP.get(raw.trim().toLowerCase())
}

const WEEKDAY_NAMES = [
  'sunday',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
] as const

const WEEKDAY_SET = new Set([
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
])

const VALID_WEEK_INDEXES = new Set([
  'first',
  'second',
  'third',
  'fourth',
  'last',
])

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

function parseDateKeyUtc(key: string | null | undefined): Date | null {
  if (!key)
    return null
  const match = DATE_KEY_RE.exec(key.trim())
  if (!match)
    return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const date = new Date(Date.UTC(year, month - 1, day))
  if (date.getUTCFullYear() !== year || date.getUTCMonth() + 1 !== month || date.getUTCDate() !== day)
    return null
  return date
}

function formatDateKeyUtc(date: Date): string {
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`
}

function addDaysUtc(date: Date, days: number): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + days))
}

function daysInMonthUtc(year: number, month1Based: number): number {
  return new Date(Date.UTC(year, month1Based, 0)).getUTCDate()
}

function clampedDateUtc(year: number, month1Based: number, day: number): Date {
  const maxDay = daysInMonthUtc(year, month1Based)
  return new Date(Date.UTC(year, month1Based - 1, Math.min(Math.max(1, day), maxDay)))
}

function addMonthsToYearMonth(year: number, month1Based: number, monthsToAdd: number): { year: number, month: number } {
  const zeroBased = year * 12 + (month1Based - 1) + monthsToAdd
  const nextYear = Math.floor(zeroBased / 12)
  const nextMonth = ((zeroBased % 12) + 12) % 12 + 1
  return { year: nextYear, month: nextMonth }
}

function resolveRelativeWeekdayDateUtc(
  year: number,
  month1Based: number,
  daysOfWeek: string[] | undefined,
  index: string | undefined,
): Date | null {
  const targets = new Set(
    (daysOfWeek ?? [])
      .map(d => resolveWeekdayNumber(d))
      .filter((d): d is number => d !== undefined),
  )
  if (!targets.size)
    return null

  const totalDays = daysInMonthUtc(year, month1Based)
  const matching: Date[] = []
  for (let day = 1; day <= totalDays; day++) {
    const candidate = new Date(Date.UTC(year, month1Based - 1, day))
    if (targets.has(candidate.getUTCDay()))
      matching.push(candidate)
  }
  if (!matching.length)
    return null

  switch (index?.toLowerCase()) {
    case 'second':
      return matching[Math.min(1, matching.length - 1)]
    case 'third':
      return matching[Math.min(2, matching.length - 1)]
    case 'fourth':
      return matching[Math.min(3, matching.length - 1)]
    case 'last':
      return matching[matching.length - 1]
    default:
      return matching[0]
  }
}

function stepDateUtc(baseDate: Date, pattern: TodoRecurrencePattern): Date {
  const interval = clampInterval(pattern.interval)
  const type = pattern.type.toLowerCase()

  switch (type) {
    case 'daily':
      return addDaysUtc(baseDate, interval)

    case 'weekly': {
      const targetWeekdays = [
        ...new Set(
          (pattern.daysOfWeek ?? [])
            .map(d => resolveWeekdayNumber(d))
            .filter((d): d is number => d !== undefined),
        ),
      ]
      if (!targetWeekdays.length)
        return addDaysUtc(baseDate, interval * 7)

      const firstWeekday = resolveWeekdayNumber(pattern.firstDayOfWeek) ?? 0
      const currentWeekday = baseDate.getUTCDay()
      const currentOffset = (currentWeekday - firstWeekday + 7) % 7
      const weekStart = addDaysUtc(baseDate, -currentOffset)

      const offsets = targetWeekdays.map(wd => (wd - firstWeekday + 7) % 7)
      const laterOffsets = offsets.filter(o => o > currentOffset)
      if (laterOffsets.length)
        return addDaysUtc(weekStart, Math.min(...laterOffsets))

      const minTargetOffset = Math.min(...offsets)
      const targetWeekStart = addDaysUtc(weekStart, interval * 7)
      return addDaysUtc(targetWeekStart, minTargetOffset)
    }

    case 'absolutemonthly': {
      const target = addMonthsToYearMonth(baseDate.getUTCFullYear(), baseDate.getUTCMonth() + 1, interval)
      const preferredDay = pattern.dayOfMonth ?? baseDate.getUTCDate()
      return clampedDateUtc(target.year, target.month, Math.max(1, preferredDay))
    }

    case 'relativemonthly': {
      const target = addMonthsToYearMonth(baseDate.getUTCFullYear(), baseDate.getUTCMonth() + 1, interval)
      const resolved = resolveRelativeWeekdayDateUtc(target.year, target.month, pattern.daysOfWeek, pattern.index)
      if (resolved)
        return resolved
      const preferredDay = pattern.dayOfMonth ?? baseDate.getUTCDate()
      return clampedDateUtc(target.year, target.month, Math.max(1, preferredDay))
    }

    case 'absoluteyearly': {
      const targetYear = baseDate.getUTCFullYear() + interval
      const targetMonth = pattern.month && pattern.month >= 1 && pattern.month <= 12
        ? Math.trunc(pattern.month)
        : baseDate.getUTCMonth() + 1
      const preferredDay = pattern.dayOfMonth ?? baseDate.getUTCDate()
      return clampedDateUtc(targetYear, targetMonth, Math.max(1, preferredDay))
    }

    case 'relativeyearly': {
      const targetYear = baseDate.getUTCFullYear() + interval
      const targetMonth = pattern.month && pattern.month >= 1 && pattern.month <= 12
        ? Math.trunc(pattern.month)
        : baseDate.getUTCMonth() + 1
      const resolved = resolveRelativeWeekdayDateUtc(targetYear, targetMonth, pattern.daysOfWeek, pattern.index)
      if (resolved)
        return resolved
      const preferredDay = pattern.dayOfMonth ?? baseDate.getUTCDate()
      return clampedDateUtc(targetYear, targetMonth, Math.max(1, preferredDay))
    }

    default:
      return addDaysUtc(baseDate, interval)
  }
}

const VALIDATED_PATTERN_KEYS = new Set([
  'type',
  'interval',
  'daysOfWeek',
  'dayOfMonth',
  'month',
  'index',
  'firstDayOfWeek',
])

const VALIDATED_RANGE_KEYS = new Set([
  'type',
  'startDate',
  'endDate',
  'numberOfOccurrences',
])

const VALIDATED_RECURRENCE_KEYS = new Set([
  'pattern',
  'range',
])

function pickUnknownFields(source: Record<string, unknown>, excludedKeys: Set<string>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(source)) {
    if (!excludedKeys.has(key))
      out[key] = value
  }
  return out
}

/**
 * Parse and validate an unknown recurrence payload into a normalized `TodoRecurrence`.
 */
export function parseRecurrence(raw: unknown): TodoRecurrence | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    return null
  const obj = raw as Record<string, unknown>
  const rawPattern = obj.pattern
  if (!rawPattern || typeof rawPattern !== 'object' || Array.isArray(rawPattern))
    return null

  const p = rawPattern as Record<string, unknown>
  const type = typeof p.type === 'string'
    ? p.type.trim()
    : ''
  if (!type)
    return null

  const interval = clampInterval(p.interval)
  const daysOfWeek = Array.isArray(p.daysOfWeek)
    ? p.daysOfWeek.filter((item): item is string => resolveWeekdayNumber(item) !== undefined)
    : undefined
  const dayOfMonth = typeof p.dayOfMonth === 'number' && Number.isFinite(p.dayOfMonth)
    ? Math.trunc(p.dayOfMonth)
    : undefined
  const month = typeof p.month === 'number' && Number.isFinite(p.month)
    ? Math.trunc(p.month)
    : undefined
  const index = typeof p.index === 'string' && p.index.trim()
    ? p.index.trim()
    : undefined
  const firstDayOfWeek = typeof p.firstDayOfWeek === 'string' && p.firstDayOfWeek.trim()
    ? p.firstDayOfWeek.trim()
    : undefined

  const pattern: TodoRecurrencePattern = {
    ...pickUnknownFields(p, VALIDATED_PATTERN_KEYS),
    type,
    interval,
    ...(daysOfWeek
      ? { daysOfWeek }
      : {}),
    ...(dayOfMonth !== undefined
      ? { dayOfMonth }
      : {}),
    ...(month !== undefined
      ? { month }
      : {}),
    ...(index
      ? { index }
      : {}),
    ...(firstDayOfWeek
      ? { firstDayOfWeek }
      : {}),
  }

  let range: TodoRecurrenceRange | undefined
  if (obj.range && typeof obj.range === 'object' && !Array.isArray(obj.range)) {
    const r = obj.range as Record<string, unknown>
    const rangeType = typeof r.type === 'string'
      ? r.type.trim()
      : ''
    if (rangeType) {
      range = {
        ...pickUnknownFields(r, VALIDATED_RANGE_KEYS),
        type: rangeType,
        ...(typeof r.startDate === 'string' && r.startDate.trim()
          ? {
              startDate: r.startDate.trim(),
            }
          : {}),
        ...(typeof r.endDate === 'string' && r.endDate.trim()
          ? {
              endDate: r.endDate.trim(),
            }
          : {}),
        ...(typeof r.numberOfOccurrences === 'number' && Number.isFinite(r.numberOfOccurrences)
          ? {
              numberOfOccurrences: Math.trunc(r.numberOfOccurrences),
            }
          : {}),
      }
    }
  }

  return {
    ...pickUnknownFields(obj, VALIDATED_RECURRENCE_KEYS),
    pattern,
    ...(range
      ? { range }
      : {}),
  }
}

const ORDERED_WEEKDAY_SHORT: ReadonlyArray<[string, string]> = [
  ['monday', '一'],
  ['tuesday', '二'],
  ['wednesday', '三'],
  ['thursday', '四'],
  ['friday', '五'],
  ['saturday', '六'],
  ['sunday', '日'],
]

const WEEKDAY_SHORT_MAP = new Map<string, string>(ORDERED_WEEKDAY_SHORT)

function formatOrderedWeekdaysShort(days: ReadonlySet<string>): string {
  return ORDERED_WEEKDAY_SHORT
    .filter(([key]) => days.has(key))
    .map(([, label]) => label)
    .join('、')
}

function formatRelativeIndexLabel(index: string | undefined): string {
  switch ((index ?? 'first').toLowerCase()) {
    case 'second':
      return '第 2 个'
    case 'third':
      return '第 3 个'
    case 'fourth':
      return '第 4 个'
    case 'last':
      return '最后一个'
    default:
      return '第 1 个'
  }
}

/**
 * Determine which standard preset (`none`/`daily`/`weekdays`/`weekly`/`monthly`/`yearly`)
 * matches a recurrence payload. Returns `'custom'` when a recurrence exists but is custom/non-preset.
 */
export function getRecurrencePreset(raw: unknown): TodoRecurrencePreset | 'custom' {
  if (raw === undefined || raw === null)
    return 'none'
  const parsed = parseRecurrence(raw)
  if (!parsed)
    return 'none'

  if (parsed.range && parsed.range.type.toLowerCase() !== 'noend')
    return 'custom'

  const interval = Math.max(1, Math.trunc(Number(parsed.pattern.interval) || 1))
  if (interval !== 1)
    return 'custom'

  const type = parsed.pattern.type.toLowerCase()
  const days = new Set((parsed.pattern.daysOfWeek ?? []).map(d => d.toLowerCase()))

  switch (type) {
    case 'daily':
      return 'daily'
    case 'weekly':
      if (days.size === 5 && [...WEEKDAY_SET].every(d => days.has(d)))
        return 'weekdays'
      if (days.size <= 1)
        return 'weekly'
      return 'custom'
    case 'absolutemonthly':
      return 'monthly'
    case 'absoluteyearly':
      return 'yearly'
    default:
      return 'custom'
  }
}

/**
 * Produce a concise Chinese display label for a recurrence rule.
 */
export function getRecurrenceLabel(raw: unknown): string | null {
  const parsed = parseRecurrence(raw)
  if (!parsed)
    return null

  const interval = Math.max(1, Math.trunc(Number(parsed.pattern.interval) || 1))
  const rawDays = (parsed.pattern.daysOfWeek ?? []).map(d => d.toLowerCase())
  const days = new Set(rawDays)
  const orderedWeekdays = formatOrderedWeekdaysShort(days)

  let base: string
  switch (parsed.pattern.type.toLowerCase()) {
    case 'daily':
      base = interval === 1
        ? '每天'
        : `每 ${interval} 天`
      break
    case 'weekly':
      if (interval === 1 && days.size === 5 && [...WEEKDAY_SET].every(d => days.has(d))) {
        base = '工作日'
      }
      else if (orderedWeekdays && (days.size > 1 || interval > 1)) {
        base = interval === 1
          ? `每周${orderedWeekdays}`
          : `每 ${interval} 周的周${orderedWeekdays}`
      }
      else {
        base = interval === 1
          ? '每周'
          : `每 ${interval} 周`
      }
      break
    case 'absolutemonthly':
      base = interval === 1
        ? '每月'
        : `每 ${interval} 个月`
      break
    case 'relativemonthly': {
      const prefix = interval === 1
        ? '每月'
        : `每 ${interval} 个月`
      const firstDayShort = rawDays[0]
        ? WEEKDAY_SHORT_MAP.get(rawDays[0])
        : undefined
      base = firstDayShort
        ? `${prefix}${formatRelativeIndexLabel(parsed.pattern.index)}周${firstDayShort}`
        : prefix
      break
    }
    case 'absoluteyearly':
      base = interval === 1
        ? '每年'
        : `每 ${interval} 年`
      break
    case 'relativeyearly': {
      const prefix = interval === 1
        ? '每年'
        : `每 ${interval} 年`
      const monthPrefix = typeof parsed.pattern.month === 'number' && parsed.pattern.month >= 1 && parsed.pattern.month <= 12
        ? ` ${parsed.pattern.month} 月`
        : ''
      const firstDayShort = rawDays[0]
        ? WEEKDAY_SHORT_MAP.get(rawDays[0])
        : undefined
      base = firstDayShort
        ? `${prefix}${monthPrefix}${formatRelativeIndexLabel(parsed.pattern.index)}周${firstDayShort}`
        : prefix
      break
    }
    default:
      base = '重复'
      break
  }

  const rangeType = parsed.range?.type?.toLowerCase()
  if (rangeType === 'enddate' && parsed.range?.endDate)
    return `${base} · 至 ${parsed.range.endDate}`
  if (rangeType === 'numbered' && typeof parsed.range?.numberOfOccurrences === 'number')
    return `${base} · 共 ${parsed.range.numberOfOccurrences} 次`
  return base
}

/**
 * Build a wire-compatible `TodoRecurrence` object from a preset and anchor date.
 */
export function buildRecurrence(
  preset: TodoRecurrencePreset,
  baseDateKey: string | null | undefined,
  todayKey: string,
): TodoRecurrence | null {
  if (preset === 'none')
    return null

  const anchorDate = parseDateKeyUtc(baseDateKey) ?? parseDateKeyUtc(todayKey) ?? new Date()
  const anchorKey = formatDateKeyUtc(anchorDate)
  const weekdayName = WEEKDAY_NAMES[anchorDate.getUTCDay()] ?? 'monday'
  const dayOfMonth = anchorDate.getUTCDate()
  const month = anchorDate.getUTCMonth() + 1

  let pattern: TodoRecurrencePattern
  switch (preset) {
    case 'daily':
      pattern = { type: 'daily', interval: 1 }
      break
    case 'weekdays':
      pattern = {
        type: 'weekly',
        interval: 1,
        daysOfWeek: [
          'monday',
          'tuesday',
          'wednesday',
          'thursday',
          'friday',
        ],
        firstDayOfWeek: 'monday',
      }
      break
    case 'weekly':
      pattern = {
        type: 'weekly',
        interval: 1,
        daysOfWeek: [weekdayName],
        firstDayOfWeek: 'monday',
      }
      break
    case 'monthly':
      pattern = {
        type: 'absoluteMonthly',
        interval: 1,
        dayOfMonth,
      }
      break
    case 'yearly':
      pattern = {
        type: 'absoluteYearly',
        interval: 1,
        dayOfMonth,
        month,
      }
      break
  }

  return {
    pattern,
    range: {
      type: 'noEnd',
      startDate: anchorKey,
    },
  }
}

export type CustomRecurrenceUnit = 'daily' | 'weekly' | 'monthly' | 'yearly'
export type CustomRecurrenceEndMode = 'noEnd' | 'endDate' | 'numbered'

export interface CustomRecurrenceOptions {
  unit: CustomRecurrenceUnit
  interval: number
  daysOfWeek?: string[]
  endMode?: CustomRecurrenceEndMode
  endDate?: string | null
  numberOfOccurrences?: number | null
  existing?: unknown
}

const MONDAY_FIRST_WEEKDAY_ORDER = [
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sunday',
] as const

/**
 * Build a wire-compatible custom `TodoRecurrence` object preserving unknown fields
 * while clearing mutually exclusive stale pattern/range keys.
 */
export function buildCustomRecurrence(
  options: CustomRecurrenceOptions,
  baseDateKey: string | null | undefined,
  todayKey: string,
): TodoRecurrence {
  const anchorDate = parseDateKeyUtc(baseDateKey) ?? parseDateKeyUtc(todayKey) ?? new Date()
  const anchorKey = formatDateKeyUtc(anchorDate)
  const anchorWeekday = WEEKDAY_NAMES[anchorDate.getUTCDay()] ?? 'monday'
  const dayOfMonth = anchorDate.getUTCDate()
  const month = anchorDate.getUTCMonth() + 1

  const rawInterval = Number(options.interval)
  const interval = Number.isFinite(rawInterval)
    ? Math.min(99, Math.max(1, Math.trunc(rawInterval)))
    : 1

  const existingObj = options.existing && typeof options.existing === 'object' && !Array.isArray(options.existing)
    ? JSON.parse(JSON.stringify(options.existing)) as Record<string, unknown>
    : {}

  const rawExistingPattern = existingObj.pattern && typeof existingObj.pattern === 'object' && !Array.isArray(existingObj.pattern)
    ? (existingObj.pattern as Record<string, unknown>)
    : null
  const prevType = typeof rawExistingPattern?.type === 'string'
    ? rawExistingPattern.type
    : ''
  const prevDayOfMonth = typeof rawExistingPattern?.dayOfMonth === 'number'
    && Number.isInteger(rawExistingPattern.dayOfMonth)
    && rawExistingPattern.dayOfMonth >= 1
    && rawExistingPattern.dayOfMonth <= 31
    ? rawExistingPattern.dayOfMonth
    : null
  const prevMonth = typeof rawExistingPattern?.month === 'number'
    && Number.isInteger(rawExistingPattern.month)
    && rawExistingPattern.month >= 1
    && rawExistingPattern.month <= 12
    ? rawExistingPattern.month
    : null
  const prevDaysOfWeek = Array.isArray(rawExistingPattern?.daysOfWeek)
    ? rawExistingPattern.daysOfWeek
        .map(d => (typeof d === 'string'
          ? d.trim().toLowerCase()
          : ''))
        .filter(d => resolveWeekdayNumber(d) !== undefined)
    : []
  const prevIndex = typeof rawExistingPattern?.index === 'string' && VALID_WEEK_INDEXES.has(rawExistingPattern.index)
    ? rawExistingPattern.index
    : null
  const prevFirstDayOfWeek = resolveWeekdayNumber(rawExistingPattern?.firstDayOfWeek) !== undefined
    ? String(rawExistingPattern?.firstDayOfWeek).trim().toLowerCase()
    : null

  const existingPattern = rawExistingPattern
    ? { ...rawExistingPattern }
    : {}
  delete existingPattern.daysOfWeek
  delete existingPattern.dayOfMonth
  delete existingPattern.month
  delete existingPattern.index
  delete existingPattern.firstDayOfWeek

  let pattern: TodoRecurrencePattern
  switch (options.unit) {
    case 'daily':
      pattern = {
        ...existingPattern,
        type: 'daily',
        interval,
      }
      break
    case 'weekly': {
      const validSet = new Set(
        (options.daysOfWeek ?? [])
          .map(d => d.trim().toLowerCase())
          .filter(d => resolveWeekdayNumber(d) !== undefined),
      )
      const orderedDays = MONDAY_FIRST_WEEKDAY_ORDER.filter(d => validSet.has(d))
      const resolvedFirstDayOfWeek = prevFirstDayOfWeek ?? (prevType === 'weekly'
        ? undefined
        : 'monday')
      pattern = {
        ...existingPattern,
        type: 'weekly',
        interval,
        daysOfWeek: orderedDays.length > 0
          ? [...orderedDays]
          : [anchorWeekday],
        ...(resolvedFirstDayOfWeek
          ? { firstDayOfWeek: resolvedFirstDayOfWeek }
          : {}),
      }
      break
    }
    case 'monthly':
      if (prevType === 'relativeMonthly' && prevIndex && prevDaysOfWeek.length > 0) {
        pattern = {
          ...existingPattern,
          type: 'relativeMonthly',
          interval,
          daysOfWeek: prevDaysOfWeek,
          index: prevIndex,
        }
      }
      else {
        pattern = {
          ...existingPattern,
          type: 'absoluteMonthly',
          interval,
          dayOfMonth: prevType === 'absoluteMonthly' && prevDayOfMonth !== null
            ? prevDayOfMonth
            : dayOfMonth,
        }
      }
      break
    case 'yearly':
      if (prevType === 'relativeYearly' && prevIndex && prevMonth !== null && prevDaysOfWeek.length > 0) {
        pattern = {
          ...existingPattern,
          type: 'relativeYearly',
          interval,
          daysOfWeek: prevDaysOfWeek,
          index: prevIndex,
          month: prevMonth,
        }
      }
      else {
        pattern = {
          ...existingPattern,
          type: 'absoluteYearly',
          interval,
          dayOfMonth: prevType === 'absoluteYearly' && prevDayOfMonth !== null
            ? prevDayOfMonth
            : dayOfMonth,
          month: prevType === 'absoluteYearly' && prevMonth !== null
            ? prevMonth
            : month,
        }
      }
      break
  }

  const existingRange = existingObj.range && typeof existingObj.range === 'object' && !Array.isArray(existingObj.range)
    ? { ...(existingObj.range as Record<string, unknown>) }
    : {}
  delete existingRange.endDate
  delete existingRange.numberOfOccurrences

  const parsedStart = typeof existingRange.startDate === 'string'
    ? parseDateKeyUtc(existingRange.startDate)
    : null
  const startDate = parsedStart
    ? formatDateKeyUtc(parsedStart)
    : anchorKey

  const endMode = options.endMode ?? 'noEnd'
  const parsedEndDate = endMode === 'endDate'
    ? parseDateKeyUtc(options.endDate)
    : null

  let range: TodoRecurrenceRange
  if (endMode === 'endDate' && parsedEndDate) {
    range = {
      ...existingRange,
      type: 'endDate',
      startDate,
      endDate: formatDateKeyUtc(parsedEndDate),
    }
  }
  else if (endMode === 'numbered') {
    const rawCount = Number(options.numberOfOccurrences)
    const count = Number.isFinite(rawCount)
      ? Math.min(999, Math.max(1, Math.trunc(rawCount)))
      : 1
    range = {
      ...existingRange,
      type: 'numbered',
      startDate,
      numberOfOccurrences: count,
    }
  }
  else {
    range = {
      ...existingRange,
      type: 'noEnd',
      startDate,
    }
  }

  return {
    ...existingObj,
    pattern,
    range,
  }
}

/**
 * Compute the next occurrence due date and updated recurrence range for a completed recurring task.
 * Returns `null` if the recurrence has ended or the input is not a valid recurrence.
 */
export function computeNextOccurrence(
  baseDateKey: string | null | undefined,
  rawRecurrence: unknown,
  todayKey: string,
): { dueDateKey: string, nextRecurrence: TodoRecurrence } | null {
  const recurrence = parseRecurrence(rawRecurrence)
  if (!recurrence)
    return null

  const baseDate = parseDateKeyUtc(baseDateKey) ?? parseDateKeyUtc(todayKey) ?? new Date()
  const currentKey = formatDateKeyUtc(baseDate)
  const nextDate = stepDateUtc(baseDate, recurrence.pattern)
  if (Number.isNaN(nextDate.getTime()))
    return null
  const nextKey = formatDateKeyUtc(nextDate)
  if (!parseDateKeyUtc(nextKey))
    return null

  let nextRecurrence: TodoRecurrence = JSON.parse(JSON.stringify(recurrence)) as TodoRecurrence
  const range = recurrence.range
  if (range) {
    const rangeType = range.type.toLowerCase()
    if (rangeType === 'enddate') {
      const endDate = range.endDate?.trim()
      if (endDate && nextKey > endDate)
        return null
    }
    else if (rangeType === 'numbered') {
      const totalCount = range.numberOfOccurrences ?? 0
      if (totalCount <= 0)
        return null

      const startKey = range.startDate?.trim()
      const startDate = parseDateKeyUtc(startKey)
      if (startKey && startDate && startKey <= currentKey) {
        let occIndex = 1
        let cursor = startDate
        const maxIterations = Math.min(totalCount + 1, 500_000)
        while (formatDateKeyUtc(cursor) < currentKey && occIndex < maxIterations) {
          cursor = stepDateUtc(cursor, recurrence.pattern)
          occIndex += 1
        }
        if (occIndex + 1 > totalCount)
          return null
      }
      else {
        if (totalCount <= 1)
          return null
        nextRecurrence = {
          ...nextRecurrence,
          range: {
            ...range,
            numberOfOccurrences: totalCount - 1,
          },
        }
      }
    }
  }

  return {
    dueDateKey: nextKey,
    nextRecurrence,
  }
}

async function sha256UuidV5(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input))
  const bytes = new Uint8Array(digest).slice(0, 16)
  bytes[6] = (bytes[6] & 0x0F) | 0x50
  bytes[8] = (bytes[8] & 0x3F) | 0x80
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

/**
 * Derive a deterministic UUIDv5-shaped task ID matching iOS `TodoRecurrenceEngine.deterministicNextTaskId`.
 */
export function deterministicNextTaskId(parentTaskId: string, nextDueKey: string, attempt = 0): Promise<string> {
  const normalizedParent = parentTaskId.toLowerCase()
  const input = attempt <= 0
    ? `yunle-todo-recur-v1:${normalizedParent}:${nextDueKey}`
    : `yunle-todo-recur-v1:${normalizedParent}:${nextDueKey}:${attempt}`
  return sha256UuidV5(input)
}

/**
 * Derive a deterministic mutationId matching iOS `TodoRecurrenceEngine.deterministicChildMutationId`.
 */
export function deterministicChildMutationId(
  uid: string,
  parentTaskId: string,
  nextDueKey: string,
  attempt = 0,
): Promise<string> {
  const input = attempt <= 0
    ? `yunle-todo-migrate-v1:${uid}:recur-mut:${nextDueKey}:${parentTaskId}`
    : `yunle-todo-migrate-v1:${uid}:recur-mut:${nextDueKey}:${parentTaskId}:${attempt}`
  return sha256UuidV5(input)
}

/**
 * Derive a deterministic checklist step ID for a recurring successor so concurrent Web completions agree.
 */
export function deterministicChecklistStepId(
  parentTaskId: string,
  nextDueKey: string,
  stepIndex: number,
): Promise<string> {
  return sha256UuidV5(`yunle-todo-step-v1:${parentTaskId.toLowerCase()}:${nextDueKey}:${stepIndex}`)
}

/**
 * Derive a deterministic migration record/mutation ID matching iOS/Android `yunle-todo-migrate-v1`.
 */
export function deterministicMigrationId(namespace: string, sourceId: string): Promise<string> {
  return sha256UuidV5(`yunle-todo-migrate-v1:${namespace}:${sourceId}`)
}

const MD5_S = [
  7,
  12,
  17,
  22,
  7,
  12,
  17,
  22,
  7,
  12,
  17,
  22,
  7,
  12,
  17,
  22,
  5,
  9,
  14,
  20,
  5,
  9,
  14,
  20,
  5,
  9,
  14,
  20,
  5,
  9,
  14,
  20,
  4,
  11,
  16,
  23,
  4,
  11,
  16,
  23,
  4,
  11,
  16,
  23,
  4,
  11,
  16,
  23,
  6,
  10,
  15,
  21,
  6,
  10,
  15,
  21,
  6,
  10,
  15,
  21,
  6,
  10,
  15,
  21,
]
const MD5_K = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 0x1_0000_0000) >>> 0)

function md5Digest(data: Uint8Array): Uint8Array {
  const bitLen = data.length * 8
  const paddedLen = Math.ceil((data.length + 9) / 64) * 64
  const buf = new Uint8Array(paddedLen)
  buf.set(data)
  buf[data.length] = 0x80
  const view = new DataView(buf.buffer)
  view.setUint32(paddedLen - 8, bitLen >>> 0, true)
  view.setUint32(paddedLen - 4, Math.floor(bitLen / 0x1_0000_0000) >>> 0, true)

  let a0 = 0x67452301
  let b0 = 0xEFCDAB89
  let c0 = 0x98BADCFE
  let d0 = 0x10325476

  for (let offset = 0; offset < paddedLen; offset += 64) {
    let a = a0
    let b = b0
    let c = c0
    let d = d0
    for (let i = 0; i < 64; i++) {
      let f = 0
      let g = 0
      if (i < 16) {
        f = (b & c) | (~b & d)
        g = i
      }
      else if (i < 32) {
        f = (d & b) | (~d & c)
        g = (5 * i + 1) % 16
      }
      else if (i < 48) {
        f = b ^ c ^ d
        g = (3 * i + 5) % 16
      }
      else {
        f = c ^ (b | ~d)
        g = (7 * i) % 16
      }
      const word = view.getUint32(offset + g * 4, true)
      const temp = (a + f + MD5_K[i] + word) >>> 0
      const rot = ((temp << MD5_S[i]) | (temp >>> (32 - MD5_S[i]))) >>> 0
      a = d
      d = c
      c = b
      b = (b + rot) >>> 0
    }
    a0 = (a0 + a) >>> 0
    b0 = (b0 + b) >>> 0
    c0 = (c0 + c) >>> 0
    d0 = (d0 + d) >>> 0
  }

  const out = new Uint8Array(16)
  const outView = new DataView(out.buffer)
  outView.setUint32(0, a0, true)
  outView.setUint32(4, b0, true)
  outView.setUint32(8, c0, true)
  outView.setUint32(12, d0, true)
  return out
}

/**
 * Derive the UUIDv3 (MD5) migration ID produced by Android's `UUID.nameUUIDFromBytes` for compatibility.
 */
export function deterministicLegacyAndroidMigrationId(namespace: string, sourceId: string): string {
  const bytes = md5Digest(new TextEncoder().encode(`yunle-todo-migrate-v1:${namespace}:${sourceId}`))
  bytes[6] = (bytes[6] & 0x0F) | 0x30
  bytes[8] = (bytes[8] & 0x3F) | 0x80
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}
