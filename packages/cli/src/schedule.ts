import type {
  SharedTaskDueDateTime,
  TodoRecurrence,
  TodoRecurrencePattern,
  TodoRecurrenceRange,
  TodoReminderEntry,
} from './types.js'
import { randomUUID } from 'node:crypto'
import { YunleTodoError } from './types.js'
import { assertNoControlUnsafeText, deterministicUuid, formatLocalDateKey } from './validation.js'

const DATE_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const DATE_KEY_PREFIX_RE = /^(\d{4}-\d{2}-\d{2})/
const LOCAL_DATE_TIME_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.(\d+))?$/
const ISO_DATE_TIME_STRICT_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:\d{2}|[+-]\d{4})?$/i
const OFFSET_ONLY_SUFFIX_RE = /(?:[+-]\d{2}:\d{2}|[+-]\d{4})$/
const OFFSET_TZ_ID_RE = /^(?:[+-]\d{1,2}(?::?\d{2})?|(?:GMT|UTC)[+-]\d{1,2}(?::?\d{2})?)$/i
const TZ_SUFFIX_RE = /(?:Z|[+-]\d{2}:?\d{2})$/i
const MONTHLY_DAY_RE = /^monthly:(\d+)$/i
const MAX_RECURRENCE_INTERVAL = 10_000
const MS_PER_DAY = 86_400_000
export const MAX_REMINDERS_PER_TASK = 5
export const PRIMARY_REMINDER_ID = 'primary'

const WINDOWS_TIMEZONE_TO_IANA = new Map<string, string>([
  ['utc', 'UTC'],
  ['coordinated universal time', 'UTC'],
  ['china standard time', 'Asia/Shanghai'],
  ['taipei standard time', 'Asia/Taipei'],
  ['singapore standard time', 'Asia/Singapore'],
  ['tokyo standard time', 'Asia/Tokyo'],
  ['korea standard time', 'Asia/Seoul'],
  ['india standard time', 'Asia/Kolkata'],
  ['pacific standard time', 'America/Los_Angeles'],
  ['mountain standard time', 'America/Denver'],
  ['central standard time', 'America/Chicago'],
  ['eastern standard time', 'America/New_York'],
  ['atlantic standard time', 'America/Halifax'],
  ['gmt standard time', 'Europe/London'],
  ['greenwich standard time', 'Atlantic/Reykjavik'],
  ['w. europe standard time', 'Europe/Berlin'],
  ['central europe standard time', 'Europe/Budapest'],
  ['central european standard time', 'Europe/Warsaw'],
  ['romance standard time', 'Europe/Paris'],
  ['russian standard time', 'Europe/Moscow'],
  ['aus eastern standard time', 'Australia/Sydney'],
  ['cen. australia standard time', 'Australia/Adelaide'],
  ['w. australia standard time', 'Australia/Perth'],
  ['new zealand standard time', 'Pacific/Auckland'],
  ['hawaiian standard time', 'Pacific/Honolulu'],
  ['alaskan standard time', 'America/Anchorage'],
])

const WEEKDAY_NUMBER_MAP = new Map<string, number>([
  ['sunday', 0],
  ['monday', 1],
  ['tuesday', 2],
  ['wednesday', 3],
  ['thursday', 4],
  ['friday', 5],
  ['saturday', 6],
])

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

const MONDAY_FIRST_WEEKDAY_ORDER = [
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sunday',
] as const

const WEEKDAY_NAMES_SUNDAY_FIRST = [
  'sunday',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
] as const

const WEEKDAY_ALIASES = new Map<string, string>([
  ['mon', 'monday'],
  ['monday', 'monday'],
  ['tue', 'tuesday'],
  ['tues', 'tuesday'],
  ['tuesday', 'tuesday'],
  ['wed', 'wednesday'],
  ['wednesday', 'wednesday'],
  ['thu', 'thursday'],
  ['thur', 'thursday'],
  ['thurs', 'thursday'],
  ['thursday', 'thursday'],
  ['fri', 'friday'],
  ['friday', 'friday'],
  ['sat', 'saturday'],
  ['saturday', 'saturday'],
  ['sun', 'sunday'],
  ['sunday', 'sunday'],
])

const WEEKDAY_SHORT_LABELS = new Map<string, string>([
  ['monday', '一'],
  ['tuesday', '二'],
  ['wednesday', '三'],
  ['thursday', '四'],
  ['friday', '五'],
  ['saturday', '六'],
  ['sunday', '日'],
])

const RELATIVE_INDEX_LABELS = new Map<string, string>([
  ['first', '第 1 个'],
  ['second', '第 2 个'],
  ['third', '第 3 个'],
  ['fourth', '第 4 个'],
  ['last', '最后一个'],
])

export type CliRecurrenceKind = 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'yearly'

export interface CliRecurrenceSpecInput {
  kind: CliRecurrenceKind
  interval: number
  dayOfMonth?: number
  daysOfWeek?: string[]
  startDate?: string
  endDate?: string
  numberOfOccurrences?: number
}

export interface CliRecurrenceRawOptions {
  repeat: string
  repeatInterval?: string
  repeatDay?: string
  repeatDays?: string
  repeatStart?: string
  repeatEnd?: string
  repeatCount?: string
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

export function isValidDateKey(value: string): boolean {
  const match = DATE_KEY_RE.exec(value.trim())
  if (!match)
    return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (month < 1 || month > 12 || day < 1 || day > 31)
    return false
  const utc = new Date(Date.UTC(year, month - 1, day))
  return utc.getUTCFullYear() === year
    && utc.getUTCMonth() + 1 === month
    && utc.getUTCDate() === day
}

function assertValidDateKey(raw: string, errorCode: string, label: string): string {
  assertNoControlUnsafeText(raw, label)
  const trimmed = raw.trim()
  if (!isValidDateKey(trimmed))
    throw new YunleTodoError(400, errorCode, `${label}必须是合法的 YYYY-MM-DD 日期: ${raw}`)
  return trimmed
}

export function extractDateKey(dateTime?: string | null): string | undefined {
  if (!dateTime)
    return undefined
  const match = DATE_KEY_PREFIX_RE.exec(dateTime.trim())
  if (!match)
    return undefined
  return isValidDateKey(match[1])
    ? match[1]
    : undefined
}

function assertValidIanaTimeZone(raw: string): string {
  assertNoControlUnsafeText(raw, '时区')
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 100)
    throw new YunleTodoError(400, 'invalid_timezone', `时区格式无效: ${raw}`)
  if (OFFSET_TZ_ID_RE.test(trimmed))
    throw new YunleTodoError(400, 'invalid_timezone', `--tz 仅支持 IANA 时区名称（如 Asia/Shanghai、UTC），不支持纯偏移量: ${raw}`)
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: trimmed }).resolvedOptions().timeZone || trimmed
  }
  catch {
    throw new YunleTodoError(400, 'invalid_timezone', `无效的 IANA 时区: ${raw}`)
  }
}

function parseDatePartsUtc(dateKey: string): { year: number, month: number, day: number, weekday: string } {
  const [year, month, day] = dateKey.split('-').map(Number)
  const utc = new Date(Date.UTC(year, month - 1, day))
  return {
    year,
    month,
    day,
    weekday: WEEKDAY_NAMES_SUNDAY_FIRST[utc.getUTCDay()] ?? 'monday',
  }
}

function parseBoundedInt(raw: string, min: number, max: number, errorCode: string, label: string): number {
  assertNoControlUnsafeText(raw, label)
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed))
    throw new YunleTodoError(400, errorCode, `${label}必须是 ${min}-${max} 之间的整数: ${raw}`)
  const num = Number(trimmed)
  if (!Number.isInteger(num) || num < min || num > max)
    throw new YunleTodoError(400, errorCode, `${label}必须在 ${min}-${max} 之间: ${raw}`)
  return num
}

function validateOffsetString(offset: string): boolean {
  const digits = offset.slice(1).replace(':', '')
  if (digits.length !== 4)
    return false
  const oh = Number(digits.slice(0, 2))
  const om = Number(digits.slice(2, 4))
  return oh <= 23 && om <= 59
}

function assertValidIsoDateTimeComponents(raw: string, errorCode: string, label: string): RegExpExecArray {
  const match = ISO_DATE_TIME_STRICT_RE.exec(raw)
  if (!match)
    throw new YunleTodoError(400, errorCode, `${label}必须是合法的 YYYY-MM-DD 或 ISO 日期时间字符串: ${raw}`)
  const dateKey = `${match[1]}-${match[2]}-${match[3]}`
  if (!isValidDateKey(dateKey))
    throw new YunleTodoError(400, errorCode, `${label}不是合法的日历日期: ${raw}`)
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = Number(match[6] ?? '0')
  if (hour > 23 || minute > 59 || second > 59)
    throw new YunleTodoError(400, errorCode, `${label}时刻超出合法范围 (00:00:00-23:59:59): ${raw}`)
  const tz = match[8]
  if (tz && tz.toUpperCase() !== 'Z' && !validateOffsetString(tz))
    throw new YunleTodoError(400, errorCode, `${label}时区偏移超出合法范围: ${raw}`)
  return match
}

function formatOffsetFromMs(offsetMs: number): string {
  const totalMinutes = Math.round(offsetMs / 60_000)
  const sign = totalMinutes < 0
    ? '-'
    : '+'
  const abs = Math.abs(totalMinutes)
  return `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`
}

export function parseDueDateInput(raw: string): SharedTaskDueDateTime {
  assertNoControlUnsafeText(raw, '截止日期')
  const trimmed = raw.trim()
  if (!trimmed)
    throw new YunleTodoError(400, 'invalid_due', '截止日期不能为空')
  if (DATE_KEY_RE.test(trimmed)) {
    if (!isValidDateKey(trimmed))
      throw new YunleTodoError(400, 'invalid_due', `截止日期不是合法的日历日期: ${raw}`)
    return {
      dateTime: `${trimmed}T00:00:00.0000000`,
      timeZone: 'UTC',
    }
  }
  if (trimmed.length > 64)
    throw new YunleTodoError(400, 'invalid_due', `截止日期必须是合法的 YYYY-MM-DD 或 ISO 日期字符串: ${raw}`)
  assertValidIsoDateTimeComponents(trimmed, 'invalid_due', '截止日期')
  if (Number.isNaN(Date.parse(trimmed)))
    throw new YunleTodoError(400, 'invalid_due', `截止日期必须是合法的 YYYY-MM-DD 或 ISO 日期字符串: ${raw}`)
  return {
    dateTime: trimmed,
  }
}

export function parseReminderInput(raw: string, tzOverride?: string): SharedTaskDueDateTime {
  assertNoControlUnsafeText(raw, '提醒时间')
  const trimmed = raw.trim()
  if (!trimmed)
    throw new YunleTodoError(400, 'invalid_reminder', '提醒时间不能为空')

  const validTz = tzOverride !== undefined
    ? assertValidIanaTimeZone(tzOverride)
    : undefined

  const localMatch = LOCAL_DATE_TIME_RE.exec(trimmed)
  if (localMatch) {
    const dateKey = `${localMatch[1]}-${localMatch[2]}-${localMatch[3]}`
    if (!isValidDateKey(dateKey))
      throw new YunleTodoError(400, 'invalid_reminder', `提醒日期不是合法的日历日期: ${raw}`)
    const year = Number(localMatch[1])
    const month = Number(localMatch[2])
    const day = Number(localMatch[3])
    const hour = Number(localMatch[4])
    const minute = Number(localMatch[5])
    const second = Number(localMatch[6] ?? '0')
    if (hour > 23 || minute > 59 || second > 59)
      throw new YunleTodoError(400, 'invalid_reminder', `提醒时刻超出合法范围 (00:00:00-23:59:59): ${raw}`)
    const timeZone = validTz ?? (new Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC')
    const resolvedTz = resolveIanaTimeZone(timeZone)
    if (resolvedTz === 'UTC') {
      return {
        dateTime: `${dateKey}T${pad2(hour)}:${pad2(minute)}:${pad2(second)}Z`,
        timeZone,
      }
    }
    if (resolvedTz) {
      // Resolve DST spring-forward gaps and attach explicit offset so Windows/Web/Apple/Android agree on the instant.
      const resolved = zonedWallClockToDate(year, month, day, hour, minute, second, resolvedTz)
      const parts = getWallClockPartsInTimeZone(resolved, resolvedTz)
      const offsetStr = formatOffsetFromMs(getTimeZoneOffsetMs(resolved.getTime(), resolvedTz))
      return {
        dateTime: `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}T${pad2(parts.hour)}:${pad2(parts.minute)}:${pad2(parts.second)}${offsetStr}`,
        timeZone,
      }
    }
    return {
      dateTime: `${dateKey}T${pad2(hour)}:${pad2(minute)}:${pad2(second)}`,
      timeZone,
    }
  }

  if (TZ_SUFFIX_RE.test(trimmed)) {
    if (trimmed.length > 64)
      throw new YunleTodoError(400, 'invalid_reminder', `提醒时间格式无效: ${raw}`)
    const match = assertValidIsoDateTimeComponents(trimmed, 'invalid_reminder', '提醒时间')
    const timestamp = Date.parse(trimmed)
    if (Number.isNaN(timestamp))
      throw new YunleTodoError(400, 'invalid_reminder', `提醒时间格式无效: ${raw}`)
    if (validTz) {
      const parts = getWallClockPartsInTimeZone(new Date(timestamp), validTz)
      const wallClock = `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}T${pad2(parts.hour)}:${pad2(parts.minute)}:${pad2(parts.second)}`
      const offsetStr = validTz === 'UTC'
        ? 'Z'
        : formatOffsetFromMs(getTimeZoneOffsetMs(timestamp, validTz))
      return {
        dateTime: `${wallClock}${offsetStr}`,
        timeZone: validTz,
      }
    }
    // Normalize explicit-offset timestamps to include seconds and colon-separated offset for Apple/Android parsers.
    const sec = match[6] ?? '00'
    const frac = match[7]
      ? `.${match[7]}`
      : ''
    const rawTz = match[8] ?? 'Z'
    const normalizedTz = rawTz.toUpperCase() === 'Z'
      ? 'Z'
      : (rawTz.includes(':')
          ? rawTz
          : `${rawTz.slice(0, 3)}:${rawTz.slice(3)}`)
    const normalizedDateTime = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${sec}${frac}${normalizedTz}`
    if (normalizedTz === 'Z') {
      return {
        dateTime: normalizedDateTime,
        timeZone: 'UTC',
      }
    }
    return {
      dateTime: normalizedDateTime,
    }
  }

  throw new YunleTodoError(
    400,
    'invalid_reminder',
    `提醒时间格式无效: ${raw}（请使用 YYYY-MM-DDTHH:mm、YYYY-MM-DD HH:mm 或带时区的 ISO 时间）`,
  )
}

export function parseMyDayInput(raw: string, now: Date = new Date()): string {
  assertNoControlUnsafeText(raw, '我的一天')
  const trimmed = raw.trim()
  if (!trimmed)
    throw new YunleTodoError(400, 'invalid_my_day', '我的一天日期不能为空')
  if (trimmed.toLowerCase() === 'today')
    return formatLocalDateKey(now)
  return assertValidDateKey(trimmed, 'invalid_my_day', '我的一天日期')
}

export function hasAnyRecurrenceModifier(opts: {
  repeatInterval?: string
  repeatDay?: string
  repeatDays?: string
  repeatStart?: string
  repeatEnd?: string
  repeatCount?: string
}): boolean {
  return opts.repeatInterval !== undefined
    || opts.repeatDay !== undefined
    || opts.repeatDays !== undefined
    || opts.repeatStart !== undefined
    || opts.repeatEnd !== undefined
    || opts.repeatCount !== undefined
}

function parseWeeklyDays(raw: string): string[] {
  assertNoControlUnsafeText(raw, '重复星期')
  const parts = raw.split(',').map(part => part.trim()).filter(Boolean)
  if (parts.length === 0)
    throw new YunleTodoError(400, 'invalid_recurrence', '重复星期 (--repeat-days) 不能为空')
  const selected = new Set<string>()
  for (const part of parts) {
    const normalized = WEEKDAY_ALIASES.get(part.toLowerCase())
    if (!normalized) {
      throw new YunleTodoError(
        400,
        'invalid_recurrence',
        `无效的星期取值: ${part}（可选: mon,tue,wed,thu,fri,sat,sun 或英文全称）`,
      )
    }
    selected.add(normalized)
  }
  return MONDAY_FIRST_WEEKDAY_ORDER.filter(day => selected.has(day))
}

export function parseCliRecurrenceOptions(opts: CliRecurrenceRawOptions): CliRecurrenceSpecInput {
  assertNoControlUnsafeText(opts.repeat, '重复规则')
  const rawRepeat = opts.repeat.trim().toLowerCase()
  let kind: CliRecurrenceKind
  let inlineMonthlyDay: number | undefined

  const monthlyMatch = MONTHLY_DAY_RE.exec(rawRepeat)
  if (monthlyMatch) {
    kind = 'monthly'
    inlineMonthlyDay = parseBoundedInt(monthlyMatch[1], 1, 31, 'invalid_recurrence', '每月重复日期')
  }
  else if (
    rawRepeat === 'daily'
    || rawRepeat === 'weekdays'
    || rawRepeat === 'weekly'
    || rawRepeat === 'monthly'
    || rawRepeat === 'yearly'
  ) {
    kind = rawRepeat
  }
  else {
    throw new YunleTodoError(
      400,
      'invalid_recurrence',
      `无效的重复规则: ${opts.repeat}（可选: daily | weekdays | weekly | monthly | monthly:<1-31> | yearly | none）`,
    )
  }

  const interval = opts.repeatInterval !== undefined
    ? parseBoundedInt(opts.repeatInterval, 1, 99, 'invalid_recurrence', '重复间隔 (--repeat-interval)')
    : 1
  if (kind === 'weekdays' && interval !== 1)
    throw new YunleTodoError(400, 'invalid_recurrence', 'weekdays 仅支持间隔为 1；自定义间隔请使用 --repeat weekly --repeat-days mon,tue,wed,thu,fri')

  let dayOfMonth = inlineMonthlyDay
  if (opts.repeatDay !== undefined) {
    if (kind !== 'monthly' && kind !== 'yearly')
      throw new YunleTodoError(400, 'invalid_recurrence', '--repeat-day 仅适用于 monthly 或 yearly 重复规则')
    const explicitDay = parseBoundedInt(opts.repeatDay, 1, 31, 'invalid_recurrence', '重复日期 (--repeat-day)')
    if (inlineMonthlyDay !== undefined && explicitDay !== inlineMonthlyDay) {
      throw new YunleTodoError(
        400,
        'invalid_recurrence',
        `--repeat monthly:${inlineMonthlyDay} 与 --repeat-day ${explicitDay} 不一致`,
      )
    }
    dayOfMonth = explicitDay
  }

  let daysOfWeek: string[] | undefined
  if (opts.repeatDays !== undefined) {
    if (kind !== 'weekly')
      throw new YunleTodoError(400, 'invalid_recurrence', '--repeat-days 仅适用于 weekly 重复规则')
    daysOfWeek = parseWeeklyDays(opts.repeatDays)
  }

  if (opts.repeatEnd !== undefined && opts.repeatCount !== undefined)
    throw new YunleTodoError(400, 'invalid_recurrence', '--repeat-end 与 --repeat-count 不能同时指定')

  const startDate = opts.repeatStart !== undefined
    ? assertValidDateKey(opts.repeatStart, 'invalid_recurrence', '重复开始日期 (--repeat-start)')
    : undefined
  const endDate = opts.repeatEnd !== undefined
    ? assertValidDateKey(opts.repeatEnd, 'invalid_recurrence', '重复结束日期 (--repeat-end)')
    : undefined
  const numberOfOccurrences = opts.repeatCount !== undefined
    ? parseBoundedInt(opts.repeatCount, 1, 999, 'invalid_recurrence', '重复次数 (--repeat-count)')
    : undefined

  return {
    kind,
    interval,
    ...(dayOfMonth !== undefined
      ? { dayOfMonth }
      : {}),
    ...(daysOfWeek !== undefined
      ? { daysOfWeek }
      : {}),
    ...(startDate !== undefined
      ? { startDate }
      : {}),
    ...(endDate !== undefined
      ? { endDate }
      : {}),
    ...(numberOfOccurrences !== undefined
      ? { numberOfOccurrences }
      : {}),
  }
}

function resolveFirstMatchingStartDate(input: CliRecurrenceSpecInput, baseDateKey: string): string {
  const baseDate = parseDateKeyUtc(baseDateKey)
  if (!baseDate)
    return baseDateKey
  switch (input.kind) {
    case 'weekdays': {
      const wd = baseDate.getUTCDay()
      if (wd === 6)
        return formatDateKeyUtc(addDaysUtc(baseDate, 2))
      if (wd === 0)
        return formatDateKeyUtc(addDaysUtc(baseDate, 1))
      return baseDateKey
    }
    case 'weekly': {
      if (!input.daysOfWeek?.length)
        return baseDateKey
      const allowed = new Set(input.daysOfWeek.map(d => resolveWeekdayNumber(d)).filter((d): d is number => d !== undefined))
      if (!allowed.size)
        return baseDateKey
      for (let offset = 0; offset < 7; offset += 1) {
        const candidate = addDaysUtc(baseDate, offset)
        if (allowed.has(candidate.getUTCDay()))
          return formatDateKeyUtc(candidate)
      }
      return baseDateKey
    }
    case 'monthly': {
      if (input.dayOfMonth === undefined)
        return baseDateKey
      const candidate = clampedDateUtc(baseDate.getUTCFullYear(), baseDate.getUTCMonth() + 1, input.dayOfMonth)
      if (formatDateKeyUtc(candidate) >= baseDateKey)
        return formatDateKeyUtc(candidate)
      const nextYm = addMonthsToYearMonth(baseDate.getUTCFullYear(), baseDate.getUTCMonth() + 1, 1)
      return formatDateKeyUtc(clampedDateUtc(nextYm.year, nextYm.month, input.dayOfMonth))
    }
    case 'yearly': {
      if (input.dayOfMonth === undefined)
        return baseDateKey
      const candidate = clampedDateUtc(baseDate.getUTCFullYear(), baseDate.getUTCMonth() + 1, input.dayOfMonth)
      if (formatDateKeyUtc(candidate) >= baseDateKey)
        return formatDateKeyUtc(candidate)
      return formatDateKeyUtc(clampedDateUtc(baseDate.getUTCFullYear() + 1, baseDate.getUTCMonth() + 1, input.dayOfMonth))
    }
    default:
      return baseDateKey
  }
}

export function formatLocalTimestampWithOffset(date: Date = new Date()): SharedTaskDueDateTime {
  const localTz = new Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  const resolvedTz = resolveIanaTimeZone(localTz)
  if (!resolvedTz || resolvedTz === 'UTC') {
    return {
      dateTime: date.toISOString(),
      timeZone: 'UTC',
    }
  }
  const parts = getWallClockPartsInTimeZone(date, resolvedTz)
  const offsetStr = formatOffsetFromMs(getTimeZoneOffsetMs(date.getTime(), resolvedTz))
  return {
    dateTime: `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}T${pad2(parts.hour)}:${pad2(parts.minute)}:${pad2(parts.second)}${offsetStr}`,
    timeZone: resolvedTz,
  }
}

export function buildCliRecurrence(
  input: CliRecurrenceSpecInput,
  options: { anchorDateKey?: string, now?: Date } = {},
): TodoRecurrence {
  const hasAnchorDue = Boolean(options.anchorDateKey && isValidDateKey(options.anchorDateKey))
  const startDate = input.startDate
    ? (hasAnchorDue
        ? input.startDate
        : resolveFirstMatchingStartDate(input, input.startDate))
    : (hasAnchorDue
        ? options.anchorDateKey!
        : resolveFirstMatchingStartDate(input, formatLocalDateKey(options.now ?? new Date())))

  if (input.startDate && options.anchorDateKey && isValidDateKey(options.anchorDateKey) && options.anchorDateKey < input.startDate) {
    throw new YunleTodoError(
      400,
      'invalid_recurrence',
      `截止日期 (${options.anchorDateKey}) 不能早于重复开始日期 (${input.startDate})`,
    )
  }

  if (input.endDate && input.endDate < startDate) {
    throw new YunleTodoError(
      400,
      'invalid_recurrence',
      `重复结束日期 (${input.endDate}) 不能早于开始日期 (${startDate})`,
    )
  }
  if (input.endDate && options.anchorDateKey && isValidDateKey(options.anchorDateKey) && input.endDate < options.anchorDateKey) {
    throw new YunleTodoError(
      400,
      'invalid_recurrence',
      `重复结束日期 (${input.endDate}) 不能早于截止日期 (${options.anchorDateKey})`,
    )
  }

  const anchor = parseDatePartsUtc(startDate)

  let pattern: TodoRecurrencePattern
  switch (input.kind) {
    case 'daily':
      pattern = {
        type: 'daily',
        interval: input.interval,
      }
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
        interval: input.interval,
        daysOfWeek: input.daysOfWeek?.length
          ? [...input.daysOfWeek]
          : [anchor.weekday],
        firstDayOfWeek: 'monday',
      }
      break
    case 'monthly':
      pattern = {
        type: 'absoluteMonthly',
        interval: input.interval,
        dayOfMonth: input.dayOfMonth ?? anchor.day,
      }
      break
    case 'yearly':
      pattern = {
        type: 'absoluteYearly',
        interval: input.interval,
        dayOfMonth: input.dayOfMonth ?? anchor.day,
        month: anchor.month,
      }
      break
  }

  let range: TodoRecurrenceRange
  if (input.endDate) {
    range = {
      type: 'endDate',
      startDate,
      endDate: input.endDate,
    }
  }
  else if (input.numberOfOccurrences !== undefined) {
    range = {
      type: 'numbered',
      startDate,
      numberOfOccurrences: input.numberOfOccurrences,
    }
  }
  else {
    range = {
      type: 'noEnd',
      startDate,
    }
  }

  return { pattern, range }
}

export function formatRecurrenceLabel(raw: unknown): string | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    return undefined
  const obj = raw as Record<string, unknown>
  const pattern = obj.pattern
  if (!pattern || typeof pattern !== 'object' || Array.isArray(pattern))
    return undefined
  const p = pattern as Record<string, unknown>
  const type = typeof p.type === 'string'
    ? p.type.trim().toLowerCase()
    : ''
  if (!type)
    return undefined

  const rawInterval = Number(p.interval ?? 1)
  const interval = Number.isFinite(rawInterval)
    ? Math.max(1, Math.trunc(rawInterval))
    : 1
  const rawDays = Array.isArray(p.daysOfWeek)
    ? p.daysOfWeek
        .filter((d): d is string => typeof d === 'string')
        .map(d => d.trim().toLowerCase())
    : []
  const dayOfMonth = typeof p.dayOfMonth === 'number' && Number.isInteger(p.dayOfMonth) && p.dayOfMonth >= 1 && p.dayOfMonth <= 31
    ? p.dayOfMonth
    : undefined
  const month = typeof p.month === 'number' && Number.isInteger(p.month) && p.month >= 1 && p.month <= 12
    ? p.month
    : undefined

  let base: string
  switch (type) {
    case 'daily':
      base = interval === 1
        ? '每天'
        : `每 ${interval} 天`
      break
    case 'weekly': {
      const normalizedSet = new Set(rawDays)
      const isWeekdays = normalizedSet.size === 5
        && [
          'monday',
          'tuesday',
          'wednesday',
          'thursday',
          'friday',
        ].every(d => normalizedSet.has(d))
      if (interval === 1 && isWeekdays) {
        base = '工作日'
        break
      }
      const prefix = interval === 1
        ? '每周'
        : `每 ${interval} 周`
      const dayLabels = MONDAY_FIRST_WEEKDAY_ORDER
        .filter(d => normalizedSet.has(d))
        .map(d => WEEKDAY_SHORT_LABELS.get(d))
        .filter((label): label is string => Boolean(label))
      base = dayLabels.length > 0
        ? `${prefix}（周${dayLabels.join('、')}）`
        : prefix
      break
    }
    case 'absolutemonthly': {
      const prefix = interval === 1
        ? '每月'
        : `每 ${interval} 个月`
      base = dayOfMonth
        ? `${prefix} ${dayOfMonth} 日`
        : prefix
      break
    }
    case 'relativemonthly': {
      const prefix = interval === 1
        ? '每月'
        : `每 ${interval} 个月`
      const idxLabel = typeof p.index === 'string'
        ? (RELATIVE_INDEX_LABELS.get(p.index.toLowerCase()) ?? '')
        : ''
      const normalizedSet = new Set(rawDays)
      const isAllWeekdays = normalizedSet.size === 5
        && [
          'monday',
          'tuesday',
          'wednesday',
          'thursday',
          'friday',
        ].every(d => normalizedSet.has(d))
      const dayLabels = MONDAY_FIRST_WEEKDAY_ORDER
        .filter(d => normalizedSet.has(d))
        .map(d => WEEKDAY_SHORT_LABELS.get(d))
        .filter((label): label is string => Boolean(label))
      const daysText = isAllWeekdays
        ? '工作日'
        : (dayLabels.length > 0
            ? `周${dayLabels.join('、')}`
            : '')
      base = daysText
        ? `${prefix}${idxLabel}${daysText}`
        : prefix
      break
    }
    case 'absoluteyearly': {
      const prefix = interval === 1
        ? '每年'
        : `每 ${interval} 年`
      base = month && dayOfMonth
        ? `${prefix} ${month} 月 ${dayOfMonth} 日`
        : prefix
      break
    }
    case 'relativeyearly': {
      const prefix = interval === 1
        ? '每年'
        : `每 ${interval} 年`
      const monthPrefix = month
        ? ` ${month} 月`
        : ''
      const idxLabel = typeof p.index === 'string'
        ? (RELATIVE_INDEX_LABELS.get(p.index.toLowerCase()) ?? '')
        : ''
      const normalizedSet = new Set(rawDays)
      const isAllWeekdays = normalizedSet.size === 5
        && [
          'monday',
          'tuesday',
          'wednesday',
          'thursday',
          'friday',
        ].every(d => normalizedSet.has(d))
      const dayLabels = MONDAY_FIRST_WEEKDAY_ORDER
        .filter(d => normalizedSet.has(d))
        .map(d => WEEKDAY_SHORT_LABELS.get(d))
        .filter((label): label is string => Boolean(label))
      const daysText = isAllWeekdays
        ? '工作日'
        : (dayLabels.length > 0
            ? `周${dayLabels.join('、')}`
            : '')
      base = daysText
        ? `${prefix}${monthPrefix}${idxLabel}${daysText}`
        : prefix
      break
    }
    default:
      base = '重复'
      break
  }

  const range = obj.range && typeof obj.range === 'object' && !Array.isArray(obj.range)
    ? obj.range as Record<string, unknown>
    : undefined
  const rangeType = typeof range?.type === 'string'
    ? range.type.trim().toLowerCase()
    : ''
  if (rangeType === 'enddate' && typeof range?.endDate === 'string' && range.endDate.trim())
    return `${base} · 至 ${range.endDate.trim()}`
  if (rangeType === 'numbered' && typeof range?.numberOfOccurrences === 'number')
    return `${base} · 共 ${range.numberOfOccurrences} 次`
  return base
}

function clampRecurrenceInterval(raw: unknown): number {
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
  return WEEKDAY_NUMBER_MAP.get(raw.trim().toLowerCase())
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
  for (let day = 1; day <= totalDays; day += 1) {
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
  const interval = clampRecurrenceInterval(pattern.interval)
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

function pickUnknownFields(source: Record<string, unknown>, excludedKeys: Set<string>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(source)) {
    if (!excludedKeys.has(key))
      out[key] = value
  }
  return out
}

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

  const interval = clampRecurrenceInterval(p.interval)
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
  const startKeyRaw = recurrence.range?.startDate?.trim()
  const startDateObj = parseDateKeyUtc(startKeyRaw)
  let nextDate = stepDateUtc(baseDate, recurrence.pattern)
  if (Number.isNaN(nextDate.getTime()))
    return null
  let nextKey = formatDateKeyUtc(nextDate)
  if (startKeyRaw && startDateObj && nextKey < startKeyRaw) {
    nextDate = startDateObj
    nextKey = startKeyRaw
  }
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

function isValidIanaTimeZone(tzId: string): boolean {
  try {
    return Boolean(new Intl.DateTimeFormat('en-US', { timeZone: tzId }).resolvedOptions().timeZone)
  }
  catch {
    return false
  }
}

function resolveIanaTimeZone(identifier?: unknown): string | undefined {
  if (typeof identifier !== 'string')
    return undefined
  const trimmed = identifier.trim()
  if (!trimmed)
    return undefined
  const lower = trimmed.toLowerCase()
  if (lower === 'utc' || lower === 'etc/utc' || lower === 'coordinated universal time')
    return 'UTC'
  const mapped = WINDOWS_TIMEZONE_TO_IANA.get(lower)
  if (mapped && isValidIanaTimeZone(mapped))
    return mapped
  if (isValidIanaTimeZone(trimmed))
    return trimmed
  return undefined
}

function getWallClockPartsInTimeZone(date: Date, timeZone: string): {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
} {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date)
  const read = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find(p => p.type === type)?.value ?? 0)
  return {
    year: read('year'),
    month: read('month'),
    day: read('day'),
    hour: read('hour'),
    minute: read('minute'),
    second: read('second'),
  }
}

function getTimeZoneOffsetMs(instantMs: number, timeZone: string): number {
  const parts = getWallClockPartsInTimeZone(new Date(instantMs), timeZone)
  const wallUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second)
  return wallUtc - instantMs
}

function wallClockMatches(
  instantMs: number,
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  timeZone: string,
): boolean {
  const parts = getWallClockPartsInTimeZone(new Date(instantMs), timeZone)
  return parts.year === year
    && parts.month === month
    && parts.day === day
    && parts.hour === hour
    && parts.minute === minute
    && parts.second === second
}

function zonedWallClockToDate(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  timeZone: string,
): Date {
  const targetUtc = Date.UTC(year, month - 1, day, hour, minute, second)
  const approx = targetUtc - getTimeZoneOffsetMs(targetUtc, timeZone)
  const c1 = targetUtc - getTimeZoneOffsetMs(approx - 6 * 3_600_000, timeZone)
  const c2 = targetUtc - getTimeZoneOffsetMs(approx + 6 * 3_600_000, timeZone)

  const m1 = wallClockMatches(c1, year, month, day, hour, minute, second, timeZone)
  const m2 = wallClockMatches(c2, year, month, day, hour, minute, second, timeZone)

  if (m1 && m2)
    return new Date(Math.max(c1, c2))
  if (m1)
    return new Date(c1)
  if (m2)
    return new Date(c2)
  return new Date(Math.max(c1, c2))
}

function diffDateKeysUtc(targetKey: string, baseKey: string): number {
  const tm = DATE_KEY_RE.exec(targetKey)
  const bm = DATE_KEY_RE.exec(baseKey)
  if (!tm || !bm)
    return 0
  const tUtc = Date.UTC(Number(tm[1]), Number(tm[2]) - 1, Number(tm[3]))
  const bUtc = Date.UTC(Number(bm[1]), Number(bm[2]) - 1, Number(bm[3]))
  return Math.round((tUtc - bUtc) / MS_PER_DAY)
}

function addDaysToKeyUtc(baseKey: string, days: number): string {
  const match = DATE_KEY_RE.exec(baseKey)
  if (!match)
    return baseKey
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + days))
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`
}

export function parseReminderDate(dt?: SharedTaskDueDateTime): Date | null {
  if (typeof dt?.dateTime !== 'string')
    return null
  const raw = dt.dateTime.trim()
  if (!raw)
    return null

  if (TZ_SUFFIX_RE.test(raw)) {
    const parsed = new Date(raw)
    return Number.isNaN(parsed.getTime())
      ? null
      : parsed
  }

  const match = LOCAL_DATE_TIME_RE.exec(raw)
  if (!match) {
    const fallback = new Date(raw)
    return Number.isNaN(fallback.getTime())
      ? null
      : fallback
  }

  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = Number(match[6] ?? '0')
  const fractional = match[7]
    ? Number(match[7].slice(0, 3).padEnd(3, '0'))
    : 0

  const tz = resolveIanaTimeZone(dt?.timeZone)
  const localTz = new Intl.DateTimeFormat().resolvedOptions().timeZone
  const effectiveTz = tz ?? (localTz && isValidIanaTimeZone(localTz)
    ? localTz
    : undefined)

  if (effectiveTz === 'UTC')
    return new Date(Date.UTC(year, month - 1, day, hour, minute, second, fractional))
  if (effectiveTz) {
    const resolved = zonedWallClockToDate(year, month, day, hour, minute, second, effectiveTz)
    return fractional > 0
      ? new Date(resolved.getTime() + fractional)
      : resolved
  }

  const local = new Date(year, month - 1, day, hour, minute, second, fractional)
  return Number.isNaN(local.getTime())
    ? null
    : local
}

export function deterministicAdditionalReminderId(seed: string, dateTime: string, index: number): string {
  return deterministicUuid(`yunle-todo-rem-v1:${seed}:${index}:${dateTime}`)
}

interface ReminderCandidate {
  id: string
  dateTime: string
  timeZone?: string
  order: number
  timestampMs: number | null
  fallbackKey: string
}

function dedupAndSortReminderCandidates(candidates: ReminderCandidate[]): ReminderCandidate[] {
  const seenMs = new Set<number>()
  const seenFallback = new Set<string>()
  const deduped: ReminderCandidate[] = []

  for (const item of candidates) {
    if (item.timestampMs !== null) {
      if (seenMs.has(item.timestampMs))
        continue
      seenMs.add(item.timestampMs)
    }
    else {
      if (seenFallback.has(item.fallbackKey))
        continue
      seenFallback.add(item.fallbackKey)
    }
    deduped.push(item)
  }

  deduped.sort((a, b) => {
    if (a.timestampMs !== null && b.timestampMs !== null && a.timestampMs !== b.timestampMs)
      return a.timestampMs - b.timestampMs
    if (a.timestampMs !== null && b.timestampMs === null)
      return -1
    if (a.timestampMs === null && b.timestampMs !== null)
      return 1
    return a.order - b.order
  })

  return deduped
}

export function getEffectiveReminders(task: {
  isReminderOn?: boolean
  reminderDateTime?: SharedTaskDueDateTime
  additionalReminders?: TodoReminderEntry[]
}): TodoReminderEntry[] {
  if (task.isReminderOn === false)
    return []

  const candidates: ReminderCandidate[] = []
  let order = 0

  if (typeof task.reminderDateTime?.dateTime === 'string' && task.reminderDateTime.dateTime.trim()) {
    const dateTime = task.reminderDateTime.dateTime.trim()
    const timeZone = typeof task.reminderDateTime.timeZone === 'string' && task.reminderDateTime.timeZone.trim()
      ? task.reminderDateTime.timeZone.trim()
      : undefined
    const parsed = parseReminderDate({
      dateTime,
      ...(timeZone
        ? { timeZone }
        : {}),
    })
    candidates.push({
      id: PRIMARY_REMINDER_ID,
      dateTime,
      ...(timeZone
        ? { timeZone }
        : {}),
      order: order++,
      timestampMs: parsed
        ? parsed.getTime()
        : null,
      fallbackKey: `${dateTime}|${timeZone ?? ''}`,
    })
  }

  if (Array.isArray(task.additionalReminders)) {
    for (const raw of task.additionalReminders) {
      if (!raw || typeof raw.dateTime !== 'string' || !raw.dateTime.trim())
        continue
      const dateTime = raw.dateTime.trim()
      const timeZone = typeof raw.timeZone === 'string' && raw.timeZone.trim()
        ? raw.timeZone.trim()
        : undefined
      const rawId = typeof raw.id === 'string'
        ? raw.id.trim()
        : ''
      const id = rawId && rawId.toLowerCase() !== PRIMARY_REMINDER_ID
        ? rawId
        : `rem-${order + 1}`
      const parsed = parseReminderDate({
        dateTime,
        ...(timeZone
          ? { timeZone }
          : {}),
      })
      candidates.push({
        id,
        dateTime,
        ...(timeZone
          ? { timeZone }
          : {}),
        order: order++,
        timestampMs: parsed
          ? parsed.getTime()
          : null,
        fallbackKey: `${dateTime}|${timeZone ?? ''}`,
      })
    }
  }

  return dedupAndSortReminderCandidates(candidates)
    .slice(0, MAX_REMINDERS_PER_TASK)
    .map(c => ({
      id: c.id,
      dateTime: c.dateTime,
      ...(c.timeZone
        ? { timeZone: c.timeZone }
        : {}),
    }))
}

export function normalizeTaskReminders(
  entries: Array<{ id?: string, dateTime: string, timeZone?: string }>,
  options?: { deterministicSeed?: string },
): {
  isReminderOn: boolean
  reminderDateTime?: SharedTaskDueDateTime
  additionalReminders?: TodoReminderEntry[]
} {
  const candidates: ReminderCandidate[] = []
  let order = 0

  for (const raw of entries) {
    if (!raw || typeof raw.dateTime !== 'string' || !raw.dateTime.trim())
      continue
    const dateTime = raw.dateTime.trim()
    const timeZone = typeof raw.timeZone === 'string' && raw.timeZone.trim()
      ? raw.timeZone.trim()
      : undefined
    const rawId = typeof raw.id === 'string'
      ? raw.id.trim()
      : ''
    const parsed = parseReminderDate({
      dateTime,
      ...(timeZone
        ? { timeZone }
        : {}),
    })
    candidates.push({
      id: rawId,
      dateTime,
      ...(timeZone
        ? { timeZone }
        : {}),
      order: order++,
      timestampMs: parsed
        ? parsed.getTime()
        : null,
      fallbackKey: `${dateTime}|${timeZone ?? ''}`,
    })
  }

  const ordered = dedupAndSortReminderCandidates(candidates).slice(0, MAX_REMINDERS_PER_TASK)
  if (ordered.length === 0)
    return { isReminderOn: false }

  const first = ordered[0]
  const reminderDateTime: SharedTaskDueDateTime = {
    dateTime: first.dateTime,
    ...(first.timeZone
      ? { timeZone: first.timeZone }
      : {}),
  }
  if (ordered.length === 1) {
    return {
      isReminderOn: true,
      reminderDateTime,
    }
  }

  const usedIds = new Set<string>([PRIMARY_REMINDER_ID])
  const additionalReminders: TodoReminderEntry[] = []
  for (let i = 1; i < ordered.length; i += 1) {
    const item = ordered[i]
    let id = item.id
    if (
      !id
      || id.toLowerCase() === PRIMARY_REMINDER_ID
      || usedIds.has(id)
      || [...id].length > 64
    ) {
      id = options?.deterministicSeed
        ? deterministicAdditionalReminderId(options.deterministicSeed, item.dateTime, i)
        : randomUUID()
    }
    usedIds.add(id)
    additionalReminders.push({
      id,
      dateTime: item.dateTime,
      ...(item.timeZone
        ? { timeZone: item.timeZone }
        : {}),
    })
  }

  return {
    isReminderOn: true,
    reminderDateTime,
    additionalReminders,
  }
}

export function isReminderActive(task: {
  isReminderOn?: boolean
  reminderDateTime?: SharedTaskDueDateTime
  additionalReminders?: TodoReminderEntry[]
}): boolean {
  return getEffectiveReminders(task).length > 0
}

export function shiftTaskReminders(
  task: {
    isReminderOn?: boolean
    reminderDateTime?: SharedTaskDueDateTime
    additionalReminders?: TodoReminderEntry[]
  },
  oldDueKey: string | null | undefined,
  nextDueKey: string,
): {
  isReminderOn: boolean
  reminderDateTime?: SharedTaskDueDateTime
  additionalReminders?: TodoReminderEntry[]
} {
  const shiftedEntries: Array<{ id?: string, dateTime: string, timeZone?: string }> = []
  for (const entry of getEffectiveReminders(task)) {
    const shifted = shiftReminderDateTime(
      {
        dateTime: entry.dateTime,
        ...(entry.timeZone
          ? { timeZone: entry.timeZone }
          : {}),
      },
      oldDueKey,
      nextDueKey,
    )
    if (shifted) {
      shiftedEntries.push({
        id: entry.id,
        dateTime: shifted.dateTime,
        ...(shifted.timeZone
          ? { timeZone: shifted.timeZone }
          : {}),
      })
    }
  }
  return normalizeTaskReminders(shiftedEntries)
}

export function shiftReminderDateTime(
  reminder: SharedTaskDueDateTime | undefined,
  oldDueKey: string | null | undefined,
  nextDueKey: string,
): SharedTaskDueDateTime | undefined {
  if (!reminder || typeof reminder.dateTime !== 'string' || !DATE_KEY_RE.test(nextDueKey))
    return undefined

  const trimmedDateTime = reminder.dateTime.trim()
  const preferredTz = typeof reminder.timeZone === 'string'
    ? reminder.timeZone.trim()
    : ''

  // Preserve explicit UTC offsets when no named timezone is stored so shifts never depend on host TZ.
  if (!preferredTz) {
    const offsetMatch = ISO_DATE_TIME_STRICT_RE.exec(trimmedDateTime)
    const offsetSuffix = offsetMatch?.[8]
    if (offsetMatch && offsetSuffix && OFFSET_ONLY_SUFFIX_RE.test(offsetSuffix)) {
      const originalDayKey = `${offsetMatch[1]}-${offsetMatch[2]}-${offsetMatch[3]}`
      if (isValidDateKey(originalDayKey)) {
        const dayOffset = oldDueKey && DATE_KEY_RE.test(oldDueKey)
          ? diffDateKeysUtc(originalDayKey, oldDueKey)
          : 0
        const targetDayKey = addDaysToKeyUtc(nextDueKey, dayOffset)
        const sec = offsetMatch[6] ?? '00'
        const frac = offsetMatch[7]
          ? `.${offsetMatch[7]}`
          : ''
        const normalizedOffset = offsetSuffix.includes(':')
          ? offsetSuffix
          : `${offsetSuffix.slice(0, 3)}:${offsetSuffix.slice(3)}`
        return {
          dateTime: `${targetDayKey}T${offsetMatch[4]}:${offsetMatch[5]}:${sec}${frac}${normalizedOffset}`,
        }
      }
    }
  }

  const originalDate = parseReminderDate(reminder)
  if (!originalDate)
    return undefined

  const tz = resolveIanaTimeZone(reminder.timeZone)
    ?? (!preferredTz && /Z$/i.test(trimmedDateTime)
      ? 'UTC'
      : undefined)
  const parts = tz
    ? getWallClockPartsInTimeZone(originalDate, tz)
    : {
        year: originalDate.getFullYear(),
        month: originalDate.getMonth() + 1,
        day: originalDate.getDate(),
        hour: originalDate.getHours(),
        minute: originalDate.getMinutes(),
        second: originalDate.getSeconds(),
      }

  const originalDayKey = `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}`
  const dayOffset = oldDueKey && DATE_KEY_RE.test(oldDueKey)
    ? diffDateKeysUtc(originalDayKey, oldDueKey)
    : 0
  const targetDayKey = addDaysToKeyUtc(nextDueKey, dayOffset)
  const targetMatch = DATE_KEY_RE.exec(targetDayKey)
  if (!targetMatch)
    return undefined
  const nextYear = Number(targetMatch[1])
  const nextMonth = Number(targetMatch[2])
  const nextDay = Number(targetMatch[3])

  const localTz = new Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  const effectiveTz = tz ?? (isValidIanaTimeZone(localTz)
    ? localTz
    : undefined)
  let resolvedParts: { year: number, month: number, day: number, hour: number, minute: number, second: number }
  let resolvedOffsetSuffix = ''
  if (effectiveTz) {
    const resolved = zonedWallClockToDate(nextYear, nextMonth, nextDay, parts.hour, parts.minute, parts.second, effectiveTz)
    resolvedParts = getWallClockPartsInTimeZone(resolved, effectiveTz)
    resolvedOffsetSuffix = effectiveTz === 'UTC'
      ? 'Z'
      : formatOffsetFromMs(getTimeZoneOffsetMs(resolved.getTime(), effectiveTz))
  }
  else {
    const resolvedLocal = new Date(nextYear, nextMonth - 1, nextDay, parts.hour, parts.minute, parts.second)
    resolvedParts = {
      year: resolvedLocal.getFullYear(),
      month: resolvedLocal.getMonth() + 1,
      day: resolvedLocal.getDate(),
      hour: resolvedLocal.getHours(),
      minute: resolvedLocal.getMinutes(),
      second: resolvedLocal.getSeconds(),
    }
  }

  const resolvedTzLabel = preferredTz || (tz === 'UTC' && /Z$/i.test(trimmedDateTime)
    ? 'UTC'
    : localTz)

  return {
    dateTime: `${resolvedParts.year}-${pad2(resolvedParts.month)}-${pad2(resolvedParts.day)}T${pad2(resolvedParts.hour)}:${pad2(resolvedParts.minute)}:${pad2(resolvedParts.second)}${resolvedOffsetSuffix}`,
    timeZone: resolvedTzLabel,
  }
}

export function deterministicNextTaskId(parentTaskId: string, nextDueKey: string, attempt = 0): string {
  const normalizedParent = parentTaskId.toLowerCase()
  const input = attempt <= 0
    ? `yunle-todo-recur-v1:${normalizedParent}:${nextDueKey}`
    : `yunle-todo-recur-v1:${normalizedParent}:${nextDueKey}:${attempt}`
  return deterministicUuid(input)
}

export function deterministicChildMutationId(
  uid: string,
  parentTaskId: string,
  nextDueKey: string,
  attempt = 0,
): string {
  const input = attempt <= 0
    ? `yunle-todo-migrate-v1:${uid}:recur-mut:${nextDueKey}:${parentTaskId}`
    : `yunle-todo-migrate-v1:${uid}:recur-mut:${nextDueKey}:${parentTaskId}:${attempt}`
  return deterministicUuid(input)
}

export function deterministicChecklistStepId(
  parentTaskId: string,
  nextDueKey: string,
  stepIndex: number,
): string {
  return deterministicUuid(`yunle-todo-step-v1:${parentTaskId.toLowerCase()}:${nextDueKey}:${stepIndex}`)
}
