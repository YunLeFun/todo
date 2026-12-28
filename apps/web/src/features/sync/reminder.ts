import type { TodoDateTime, TodoReminderEntry, TodoTaskValue } from './types'

export const MAX_REMINDERS_PER_TASK = 5
export const PRIMARY_REMINDER_ID = 'primary'

const DATE_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const LOCAL_DATE_TIME_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?(?:\.(\d+))?$/
const TZ_SUFFIX_RE = /(?:Z|[+-]\d{2}:?\d{2})$/i
const MS_PER_DAY = 86_400_000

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

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

function formatLocalDateKey(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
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

function isValidIanaTimeZone(tzId: string): boolean {
  try {
    return Boolean(new Intl.DateTimeFormat('en-US', { timeZone: tzId }).resolvedOptions().timeZone)
  }
  catch {
    return false
  }
}

/**
 * Resolve a Windows or IANA timezone identifier to an IANA timezone name,
 * returning `undefined` when the host local timezone should be used.
 */
export function resolveIanaTimeZone(identifier?: unknown): string | undefined {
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
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  })
  const parts = fmt.formatToParts(date)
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
  // DST spring-forward gap: advance across the gap just like Foundation Calendar/DateFormatter.
  return new Date(Math.max(c1, c2))
}

/**
 * Return sorted, deduplicated effective reminders for a task (up to 5).
 * Returns an empty array when `isReminderOn === false`.
 */
export function getEffectiveReminders(
  task: Pick<TodoTaskValue, 'isReminderOn' | 'reminderDateTime' | 'additionalReminders'>,
): TodoReminderEntry[] {
  if (task.isReminderOn === false)
    return []

  const candidates: Array<{ entry: TodoReminderEntry, order: number, instantMs: number | null, fallbackKey: string }> = []
  let order = 0

  if (typeof task.reminderDateTime?.dateTime === 'string' && task.reminderDateTime.dateTime.trim()) {
    const dt = task.reminderDateTime.dateTime.trim()
    const tz = task.reminderDateTime.timeZone?.trim() || undefined
    const parsed = parseReminderDate({ dateTime: dt, timeZone: tz })
    candidates.push({
      entry: {
        id: PRIMARY_REMINDER_ID,
        dateTime: dt,
        ...(tz
          ? { timeZone: tz }
          : {}),
      },
      order: order++,
      instantMs: parsed
        ? parsed.getTime()
        : null,
      fallbackKey: `${dt}|${tz ?? ''}`,
    })
  }

  if (Array.isArray(task.additionalReminders)) {
    for (const raw of task.additionalReminders) {
      if (!raw || typeof raw.dateTime !== 'string' || !raw.dateTime.trim())
        continue
      const dt = raw.dateTime.trim()
      const tz = raw.timeZone?.trim() || undefined
      const rawId = typeof raw.id === 'string'
        ? raw.id.trim()
        : ''
      const id = rawId && rawId.toLowerCase() !== PRIMARY_REMINDER_ID
        ? rawId
        : `rem-${order + 1}`
      const parsed = parseReminderDate({ dateTime: dt, timeZone: tz })
      candidates.push({
        entry: {
          id,
          dateTime: dt,
          ...(tz
            ? { timeZone: tz }
            : {}),
        },
        order: order++,
        instantMs: parsed
          ? parsed.getTime()
          : null,
        fallbackKey: `${dt}|${tz ?? ''}`,
      })
    }
  }

  if (candidates.length === 0)
    return []

  const deduped: typeof candidates = []
  const seenInstants = new Set<number>()
  const seenFallback = new Set<string>()
  for (const item of candidates) {
    if (item.instantMs !== null) {
      if (seenInstants.has(item.instantMs))
        continue
      seenInstants.add(item.instantMs)
    }
    else {
      if (seenFallback.has(item.fallbackKey))
        continue
      seenFallback.add(item.fallbackKey)
    }
    deduped.push(item)
  }

  deduped.sort((a, b) => {
    if (a.instantMs !== null && b.instantMs !== null && a.instantMs !== b.instantMs)
      return a.instantMs - b.instantMs
    if (a.instantMs !== null && b.instantMs === null)
      return -1
    if (a.instantMs === null && b.instantMs !== null)
      return 1
    return a.order - b.order
  })

  return deduped.slice(0, MAX_REMINDERS_PER_TASK).map(item => item.entry)
}

function generateAdditionalReminderId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
    return crypto.randomUUID().toLowerCase()
  return `rem-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

/**
 * Normalize a list of reminder entries into wire fields (`isReminderOn`, `reminderDateTime`, `additionalReminders`).
 * Omits `additionalReminders` whenever there are 0 or 1 reminders for full legacy compatibility.
 */
export function normalizeTaskReminders(
  entries: ReadonlyArray<{ id?: string, dateTime: string, timeZone?: string }>,
): {
  isReminderOn: boolean
  reminderDateTime?: TodoDateTime
  additionalReminders?: TodoReminderEntry[]
} {
  const candidates: Array<{ rawId: string, dateTime: string, timeZone?: string, order: number, instantMs: number | null, fallbackKey: string }> = []
  let order = 0
  for (const raw of entries) {
    if (!raw || typeof raw.dateTime !== 'string' || !raw.dateTime.trim())
      continue
    const dateTime = raw.dateTime.trim()
    const timeZone = raw.timeZone?.trim() || undefined
    const parsed = parseReminderDate({ dateTime, timeZone })
    candidates.push({
      rawId: typeof raw.id === 'string'
        ? raw.id.trim()
        : '',
      dateTime,
      ...(timeZone
        ? { timeZone }
        : {}),
      order: order++,
      instantMs: parsed
        ? parsed.getTime()
        : null,
      fallbackKey: `${dateTime}|${timeZone ?? ''}`,
    })
  }

  const deduped: typeof candidates = []
  const seenInstants = new Set<number>()
  const seenFallback = new Set<string>()
  for (const item of candidates) {
    if (item.instantMs !== null) {
      if (seenInstants.has(item.instantMs))
        continue
      seenInstants.add(item.instantMs)
    }
    else {
      if (seenFallback.has(item.fallbackKey))
        continue
      seenFallback.add(item.fallbackKey)
    }
    deduped.push(item)
  }

  deduped.sort((a, b) => {
    if (a.instantMs !== null && b.instantMs !== null && a.instantMs !== b.instantMs)
      return a.instantMs - b.instantMs
    if (a.instantMs !== null && b.instantMs === null)
      return -1
    if (a.instantMs === null && b.instantMs !== null)
      return 1
    return a.order - b.order
  })

  const limited = deduped.slice(0, MAX_REMINDERS_PER_TASK)
  if (limited.length === 0)
    return { isReminderOn: false }

  const primary = limited[0]
  const reminderDateTime: TodoDateTime = {
    dateTime: primary.dateTime,
    ...(primary.timeZone
      ? { timeZone: primary.timeZone }
      : {}),
  }

  if (limited.length === 1) {
    return {
      isReminderOn: true,
      reminderDateTime,
    }
  }

  const usedIds = new Set<string>([PRIMARY_REMINDER_ID])
  const additionalReminders: TodoReminderEntry[] = limited.slice(1).map((item) => {
    let id = item.rawId
    if (!id || id.toLowerCase() === PRIMARY_REMINDER_ID || usedIds.has(id) || id.length > 64)
      id = generateAdditionalReminderId()
    usedIds.add(id)
    return {
      id,
      dateTime: item.dateTime,
      ...(item.timeZone
        ? { timeZone: item.timeZone }
        : {}),
    }
  })

  return {
    isReminderOn: true,
    reminderDateTime,
    additionalReminders,
  }
}

/**
 * Determine whether a task currently has at least one active reminder configured.
 */
export function isReminderActive(
  task: Pick<TodoTaskValue, 'isReminderOn' | 'reminderDateTime' | 'additionalReminders'>,
): boolean {
  return getEffectiveReminders(task).length > 0
}

/**
 * Parse a `TodoDateTime` reminder payload into a JS `Date`, respecting explicit offsets or Windows/IANA timezones.
 */
export function parseReminderDate(dt?: TodoDateTime): Date | null {
  if (typeof dt?.dateTime !== 'string')
    return null
  const raw = dt.dateTime.trim().replace(' ', 'T')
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

/**
 * Format a `TodoDateTime` into a local `YYYY-MM-DDTHH:mm` value for `<input type="datetime-local">`.
 */
export function formatReminderInputValue(dt?: TodoDateTime): string {
  const date = parseReminderDate(dt)
  if (!date)
    return ''
  return `${formatLocalDateKey(date)}T${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

/**
 * Encode a local `Date` or `YYYY-MM-DDTHH:mm` input string into a `TodoDateTime` matching iOS wire format.
 */
export function encodeLocalReminderDateTime(input: string | Date): TodoDateTime | null {
  let date: Date
  if (input instanceof Date) {
    date = input
  }
  else {
    const trimmed = input.trim()
    if (!trimmed)
      return null
    const match = LOCAL_DATE_TIME_RE.exec(trimmed)
    if (match) {
      date = new Date(
        Number(match[1]),
        Number(match[2]) - 1,
        Number(match[3]),
        Number(match[4]),
        Number(match[5]),
        Number(match[6] ?? '0'),
      )
    }
    else {
      date = new Date(trimmed)
    }
  }
  if (Number.isNaN(date.getTime()))
    return null

  const tz = new Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  return {
    dateTime: `${formatLocalDateKey(date)}T${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`,
    timeZone: tz,
  }
}

/**
 * Format a reminder `TodoDateTime` into a concise Chinese label relative to `todayKey`.
 */
export function formatReminderDisplay(
  dt: TodoDateTime | undefined,
  todayKey: string,
  nowMs: number = Date.now(),
  options?: { omitDateMatchingDueKey?: string | null },
): { label: string, isPast: boolean } | null {
  const date = parseReminderDate(dt)
  if (!date)
    return null

  const dateKey = formatLocalDateKey(date)
  const timeStr = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
  if (options?.omitDateMatchingDueKey && dateKey === options.omitDateMatchingDueKey) {
    return {
      label: timeStr,
      isPast: date.getTime() < nowMs,
    }
  }
  const delta = diffDateKeysUtc(dateKey, todayKey)

  let dayLabel: string
  if (delta === 0)
    dayLabel = '今天'
  else if (delta === 1)
    dayLabel = '明天'
  else if (delta === -1)
    dayLabel = '昨天'
  else if (dateKey.slice(0, 4) === todayKey.slice(0, 4))
    dayLabel = `${date.getMonth() + 1}月${date.getDate()}日`
  else
    dayLabel = `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`

  return {
    label: `${dayLabel} ${timeStr}`,
    isPast: date.getTime() < nowMs,
  }
}

/**
 * Format a task's effective reminders for compact list display:
 * picks the soonest upcoming reminder (or the latest one if all are past) and appends ` +N` when multiple exist.
 */
export function formatTaskRemindersDisplay(
  task: Pick<TodoTaskValue, 'isReminderOn' | 'reminderDateTime' | 'additionalReminders'>,
  todayKey: string,
  nowMs: number = Date.now(),
  options?: { omitDateMatchingDueKey?: string | null },
): { label: string, isPast: boolean, totalCount: number } | null {
  const reminders = getEffectiveReminders(task)
  if (reminders.length === 0)
    return null

  const upcoming = reminders.find((rem) => {
    const parsed = parseReminderDate(rem)
    return parsed !== null && parsed.getTime() > nowMs
  })
  const chosen = upcoming ?? reminders[reminders.length - 1]
  const display = formatReminderDisplay(chosen, todayKey, nowMs, options)
  if (!display)
    return null

  return {
    label: reminders.length > 1
      ? `${display.label} +${reminders.length - 1}`
      : display.label,
    isPast: display.isPast,
    totalCount: reminders.length,
  }
}

/**
 * Shift a reminder to align with a recurring task's next due date, preserving day offset and wall-clock time.
 */
export function shiftReminderDateTime(
  reminder: TodoDateTime | undefined,
  oldDueKey: string | null | undefined,
  nextDueKey: string,
): TodoDateTime | undefined {
  const originalDate = parseReminderDate(reminder)
  if (!originalDate || !reminder || !DATE_KEY_RE.test(nextDueKey))
    return undefined

  const tz = resolveIanaTimeZone(reminder.timeZone)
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
  if (effectiveTz) {
    // Resolve destination wall time (using Calendar-style forward adjustment on DST gaps) before encoding.
    const resolved = zonedWallClockToDate(nextYear, nextMonth, nextDay, parts.hour, parts.minute, parts.second, effectiveTz)
    resolvedParts = getWallClockPartsInTimeZone(resolved, effectiveTz)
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

  const preferredTz = typeof reminder.timeZone === 'string'
    ? reminder.timeZone.trim()
    : ''
  const resolvedTzLabel = preferredTz || localTz

  return {
    dateTime: `${resolvedParts.year}-${pad2(resolvedParts.month)}-${pad2(resolvedParts.day)}T${pad2(resolvedParts.hour)}:${pad2(resolvedParts.minute)}:${pad2(resolvedParts.second)}`,
    timeZone: resolvedTzLabel,
  }
}

/**
 * Shift all effective reminders for a recurring task to the next occurrence while preserving additional reminder IDs.
 */
export function shiftTaskReminders(
  task: Pick<TodoTaskValue, 'isReminderOn' | 'reminderDateTime' | 'additionalReminders'>,
  oldDueKey: string | null | undefined,
  nextDueKey: string,
): {
  isReminderOn: boolean
  reminderDateTime?: TodoDateTime
  additionalReminders?: TodoReminderEntry[]
} {
  const reminders = getEffectiveReminders(task)
  if (reminders.length === 0)
    return { isReminderOn: false }

  const shifted: Array<{ id?: string, dateTime: string, timeZone?: string }> = []
  for (const rem of reminders) {
    const nextDt = shiftReminderDateTime(rem, oldDueKey, nextDueKey)
    if (!nextDt)
      continue
    shifted.push({
      id: rem.id,
      dateTime: nextDt.dateTime,
      ...(nextDt.timeZone
        ? { timeZone: nextDt.timeZone }
        : {}),
    })
  }
  return normalizeTaskReminders(shifted)
}
