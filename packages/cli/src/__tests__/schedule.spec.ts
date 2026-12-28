import { describe, expect, it } from 'vitest'
import {
  buildCliRecurrence,
  computeNextOccurrence,
  deterministicChecklistStepId,
  deterministicChildMutationId,
  deterministicNextTaskId,
  extractDateKey,
  formatRecurrenceLabel,
  getEffectiveReminders,
  isValidDateKey,
  normalizeTaskReminders,
  parseCliRecurrenceOptions,
  parseDueDateInput,
  parseMyDayInput,
  parseReminderInput,
  shiftReminderDateTime,
  shiftTaskReminders,
} from '../schedule.js'

describe('schedule parsing & formatting', () => {
  it('validates calendar dates and encodes due dates matching web/iOS wire format', () => {
    expect(isValidDateKey('2027-01-14')).toBe(true)
    expect(isValidDateKey('2026-02-29')).toBe(false)
    expect(isValidDateKey('2024-02-29')).toBe(true)
    expect(isValidDateKey('2026-02-31')).toBe(false)
    expect(extractDateKey('2027-01-14T00:00:00.0000000')).toBe('2027-01-14')
    expect(extractDateKey('2026-02-31T00:00:00Z')).toBeUndefined()

    expect(parseDueDateInput('2027-01-14')).toEqual({
      dateTime: '2027-01-14T00:00:00.0000000',
      timeZone: 'UTC',
    })
    expect(parseDueDateInput('2027-01-14T18:00:00Z')).toEqual({
      dateTime: '2027-01-14T18:00:00Z',
    })
    expect(() => parseDueDateInput('2026-02-31')).toThrowError(/合法的日历日期/)
    expect(() => parseDueDateInput('not-a-date')).toThrowError(/合法的 YYYY-MM-DD/)
  })

  it('parses local, explicit-timezone, UTC, and offset reminders', () => {
    expect(parseReminderInput('2027-01-14T09:00', 'Asia/Shanghai')).toEqual({
      dateTime: '2027-01-14T09:00:00+08:00',
      timeZone: 'Asia/Shanghai',
    })
    expect(parseReminderInput('2027-01-14 09:30:15', 'Asia/Shanghai')).toEqual({
      dateTime: '2027-01-14T09:30:15+08:00',
      timeZone: 'Asia/Shanghai',
    })
    expect(parseReminderInput('2027-01-14T01:00:00Z')).toEqual({
      dateTime: '2027-01-14T01:00:00Z',
      timeZone: 'UTC',
    })
    expect(parseReminderInput('2027-01-14T01:00:00Z', 'Asia/Shanghai')).toEqual({
      dateTime: '2027-01-14T09:00:00+08:00',
      timeZone: 'Asia/Shanghai',
    })
    expect(parseReminderInput('2027-01-14T09:00:00+08:00')).toEqual({
      dateTime: '2027-01-14T09:00:00+08:00',
    })

    const localDefault = parseReminderInput('2027-01-14T09:00')
    expect(localDefault.dateTime).toMatch(/^2027-01-14T09:00:00(?:Z|[+-]\d{2}:\d{2})$/)
    expect(localDefault.timeZone).toBeTruthy()

    expect(() => parseReminderInput('2027-01-14T25:00')).toThrowError(/超出合法范围/)
    expect(() => parseReminderInput('2027-01-14')).toThrowError(/提醒时间格式无效/)
    expect(() => parseReminderInput('2027-01-14T09:00', 'Mars/Phobos')).toThrowError(/无效的 IANA 时区/)
  })

  it('parses my-day date inputs', () => {
    const fixedNow = new Date(2026, 11, 28, 15, 45, 0)
    expect(parseMyDayInput('today', fixedNow)).toBe('2026-12-28')
    expect(parseMyDayInput('TODAY', fixedNow)).toBe('2026-12-28')
    expect(parseMyDayInput('2027-01-14', fixedNow)).toBe('2027-01-14')
    expect(() => parseMyDayInput('2026-02-30', fixedNow)).toThrowError(/合法的 YYYY-MM-DD/)
  })

  it('builds monthly, daily, weekdays, weekly, yearly, endDate, and numbered recurrences', () => {
    const fixedNow = new Date(2026, 11, 28, 15, 45, 0)

    const monthly14 = buildCliRecurrence(
      parseCliRecurrenceOptions({ repeat: 'monthly:14' }),
      { anchorDateKey: '2027-01-14', now: fixedNow },
    )
    expect(monthly14).toEqual({
      pattern: {
        type: 'absoluteMonthly',
        interval: 1,
        dayOfMonth: 14,
      },
      range: {
        type: 'noEnd',
        startDate: '2027-01-14',
      },
    })
    expect(formatRecurrenceLabel(monthly14)).toBe('每月 14 日')

    const biMonthly = buildCliRecurrence(
      parseCliRecurrenceOptions({
        repeat: 'monthly',
        repeatInterval: '2',
        repeatDay: '14',
        repeatStart: '2027-01-14',
        repeatEnd: '2027-12-14',
      }),
      { now: fixedNow },
    )
    expect(biMonthly).toEqual({
      pattern: {
        type: 'absoluteMonthly',
        interval: 2,
        dayOfMonth: 14,
      },
      range: {
        type: 'endDate',
        startDate: '2027-01-14',
        endDate: '2027-12-14',
      },
    })
    expect(formatRecurrenceLabel(biMonthly)).toBe('每 2 个月 14 日 · 至 2027-12-14')

    const weekdays = buildCliRecurrence(
      parseCliRecurrenceOptions({ repeat: 'weekdays' }),
      { now: fixedNow },
    )
    expect(weekdays.pattern).toEqual({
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
    })
    expect(formatRecurrenceLabel(weekdays)).toBe('工作日')

    const weekly = buildCliRecurrence(
      parseCliRecurrenceOptions({
        repeat: 'weekly',
        repeatDays: 'fri,mon,Wednesday,mon',
        repeatCount: '6',
      }),
      { now: fixedNow },
    )
    expect(weekly).toEqual({
      pattern: {
        type: 'weekly',
        interval: 1,
        daysOfWeek: ['monday', 'wednesday', 'friday'],
        firstDayOfWeek: 'monday',
      },
      range: {
        type: 'numbered',
        startDate: '2026-12-28',
        numberOfOccurrences: 6,
      },
    })
    expect(formatRecurrenceLabel(weekly)).toBe('每周（周一、三、五） · 共 6 次')

    const daily = buildCliRecurrence(
      parseCliRecurrenceOptions({ repeat: 'daily', repeatInterval: '3' }),
      { anchorDateKey: '2027-01-01', now: fixedNow },
    )
    expect(formatRecurrenceLabel(daily)).toBe('每 3 天')

    const yearly = buildCliRecurrence(
      parseCliRecurrenceOptions({ repeat: 'yearly' }),
      { anchorDateKey: '2027-05-20', now: fixedNow },
    )
    expect(yearly).toEqual({
      pattern: {
        type: 'absoluteYearly',
        interval: 1,
        dayOfMonth: 20,
        month: 5,
      },
      range: {
        type: 'noEnd',
        startDate: '2027-05-20',
      },
    })
    expect(formatRecurrenceLabel(yearly)).toBe('每年 5 月 20 日')
  })

  it('rejects conflicting or invalid recurrence options', () => {
    expect(() => parseCliRecurrenceOptions({ repeat: 'monthly:14', repeatDay: '15' })).toThrowError(/不一致/)
    expect(() => parseCliRecurrenceOptions({ repeat: 'weekdays', repeatInterval: '2' })).toThrowError(/仅支持间隔为 1/)
    expect(() => parseCliRecurrenceOptions({ repeat: 'daily', repeatDay: '14' })).toThrowError(/仅适用于 monthly 或 yearly/)
    expect(() => parseCliRecurrenceOptions({ repeat: 'monthly', repeatDays: 'mon' })).toThrowError(/仅适用于 weekly/)
    expect(() => parseCliRecurrenceOptions({ repeat: 'daily', repeatEnd: '2027-02-01', repeatCount: '3' })).toThrowError(/不能同时指定/)
    expect(() => buildCliRecurrence(
      parseCliRecurrenceOptions({ repeat: 'monthly', repeatStart: '2027-02-01', repeatEnd: '2027-01-01' }),
    )).toThrowError(/不能早于开始日期/)
  })

  it('computes next occurrences for all patterns, clamping month-end and enforcing range limits', () => {
    expect(computeNextOccurrence('2027-01-14', {
      pattern: { type: 'daily', interval: 2 },
      range: { type: 'noEnd', startDate: '2027-01-14' },
    }, '2027-01-14')?.dueDateKey).toBe('2027-01-16')

    // Weekly moves to next selected day in same week before wrapping
    expect(computeNextOccurrence('2027-01-04', {
      pattern: {
        type: 'weekly',
        interval: 1,
        daysOfWeek: ['monday', 'wednesday', 'friday'],
        firstDayOfWeek: 'monday',
      },
      range: { type: 'noEnd', startDate: '2027-01-04' },
    }, '2027-01-04')?.dueDateKey).toBe('2027-01-06')

    // Month-end clamping: Jan 31 -> Feb 28 (non-leap year 2027)
    expect(computeNextOccurrence('2027-01-31', {
      pattern: { type: 'absoluteMonthly', interval: 1, dayOfMonth: 31 },
      range: { type: 'noEnd', startDate: '2027-01-31' },
    }, '2027-01-31')?.dueDateKey).toBe('2027-02-28')

    // Relative monthly: 2nd Monday of Jan -> 2nd Monday of Feb (2027-02-08)
    expect(computeNextOccurrence('2027-01-11', {
      pattern: {
        type: 'relativeMonthly',
        interval: 1,
        daysOfWeek: ['monday'],
        index: 'second',
      },
      range: { type: 'noEnd', startDate: '2027-01-11' },
    }, '2027-01-11')?.dueDateKey).toBe('2027-02-08')

    // Absolute yearly
    expect(computeNextOccurrence('2027-05-20', {
      pattern: {
        type: 'absoluteYearly',
        interval: 1,
        month: 5,
        dayOfMonth: 20,
      },
      range: { type: 'noEnd', startDate: '2027-05-20' },
    }, '2027-05-20')?.dueDateKey).toBe('2028-05-20')

    // endDate stops spawning past end
    expect(computeNextOccurrence('2027-02-14', {
      pattern: { type: 'absoluteMonthly', interval: 1, dayOfMonth: 14 },
      range: { type: 'endDate', startDate: '2027-01-14', endDate: '2027-02-20' },
    }, '2027-02-14')).toBeNull()

    // numbered stops when startDate-anchored count is exhausted
    expect(computeNextOccurrence('2027-02-14', {
      pattern: { type: 'absoluteMonthly', interval: 1, dayOfMonth: 14 },
      range: { type: 'numbered', startDate: '2027-01-14', numberOfOccurrences: 2 },
    }, '2027-02-14')).toBeNull()

    // numbered without startDate decrements remaining count
    const decremented = computeNextOccurrence('2027-01-14', {
      pattern: { type: 'absoluteMonthly', interval: 1, dayOfMonth: 14 },
      range: { type: 'numbered', numberOfOccurrences: 3 },
    }, '2027-01-14')
    expect(decremented?.dueDateKey).toBe('2027-02-14')
    expect(decremented?.nextRecurrence.range?.numberOfOccurrences).toBe(2)
  })

  it('shifts reminders across timezones and DST gaps while preserving day offset and deterministic IDs', () => {
    expect(shiftReminderDateTime(
      { dateTime: '2027-01-13T12:30:00', timeZone: 'Asia/Shanghai' },
      '2027-01-14',
      '2027-02-14',
    )).toEqual({
      dateTime: '2027-02-13T12:30:00+08:00',
      timeZone: 'Asia/Shanghai',
    })

    expect(shiftReminderDateTime(
      { dateTime: '2027-01-14T18:30:00', timeZone: 'China Standard Time' },
      '2027-01-14',
      '2027-02-14',
    )).toEqual({
      dateTime: '2027-02-14T18:30:00+08:00',
      timeZone: 'China Standard Time',
    })

    // America/New_York spring-forward DST gap (2026-03-08 02:30 -> 03:30 EDT -04:00)
    expect(shiftReminderDateTime(
      { dateTime: '2026-03-07T02:30:00', timeZone: 'America/New_York' },
      '2026-03-07',
      '2026-03-08',
    )).toEqual({
      dateTime: '2026-03-08T03:30:00-04:00',
      timeZone: 'America/New_York',
    })

    const parentId = '05B386C5-B213-8236-AD31-2E4812238C1A'
    expect(deterministicNextTaskId(parentId, '2027-02-14')).toBe(deterministicNextTaskId(parentId.toLowerCase(), '2027-02-14'))
    expect(deterministicNextTaskId(parentId, '2027-02-14', 1)).not.toBe(deterministicNextTaskId(parentId, '2027-02-14', 0))
    expect(deterministicChildMutationId('u1', parentId, '2027-02-14')).toBe(deterministicChildMutationId('u1', parentId, '2027-02-14', 0))
    expect(deterministicChecklistStepId(parentId, '2027-02-14', 0)).not.toBe(deterministicChecklistStepId(parentId, '2027-02-14', 1))
  })

  it('rejects impossible calendar dates in ISO datetimes and preserves ambiguous DST & offset-only reminders', () => {
    expect(() => parseDueDateInput('2026-02-29T09:00:00Z')).toThrowError(/合法的日历日期/)
    expect(() => parseReminderInput('2026-02-29T09:00:00Z', 'UTC')).toThrowError(/合法的日历日期/)
    expect(() => parseReminderInput('2027-01-14T24:00:00Z')).toThrowError(/超出合法范围/)

    // Ambiguous fall-back DST hour: 2026-11-01 05:30Z is first 01:30 EDT (-04:00), not second EST (-05:00)
    expect(parseReminderInput('2026-11-01T05:30:00Z', 'America/New_York')).toEqual({
      dateTime: '2026-11-01T01:30:00-04:00',
      timeZone: 'America/New_York',
    })

    // Offset-only reminder preserves explicit offset without host timezone drift (and normalizes +0800 -> +08:00)
    expect(shiftReminderDateTime(
      { dateTime: '2027-03-13T09:00:00+08:00' },
      '2027-03-13',
      '2027-03-15',
    )).toEqual({
      dateTime: '2027-03-15T09:00:00+08:00',
    })
    expect(shiftReminderDateTime(
      { dateTime: '2027-03-13T09:00:00+0800' },
      '2027-03-13',
      '2027-03-15',
    )).toEqual({
      dateTime: '2027-03-15T09:00:00+08:00',
    })

    // Honoring range.startDate prevents successors before series start
    expect(computeNextOccurrence('2027-01-01', {
      pattern: { type: 'daily', interval: 1 },
      range: { type: 'noEnd', startDate: '2027-02-01' },
    }, '2027-01-01')?.dueDateKey).toBe('2027-02-01')

    expect(() => buildCliRecurrence(
      parseCliRecurrenceOptions({ repeat: 'daily', repeatStart: '2027-02-01' }),
      { anchorDateKey: '2027-01-01' },
    )).toThrowError(/不能早于重复开始日期/)

    // Multi-weekday relative monthly/yearly labels display full weekday set
    expect(formatRecurrenceLabel({
      pattern: {
        type: 'relativeMonthly',
        interval: 1,
        daysOfWeek: [
          'monday',
          'tuesday',
          'wednesday',
          'thursday',
          'friday',
        ],
        index: 'last',
      },
    })).toBe('每月最后一个工作日')
    expect(formatRecurrenceLabel({
      pattern: {
        type: 'relativeYearly',
        interval: 1,
        month: 11,
        daysOfWeek: ['monday', 'friday'],
        index: 'last',
      },
    })).toBe('每年 11 月最后一个周一、五')

    // Native client compatibility: normalize seconds & colon-separated offsets, reject offset-only --tz
    expect(parseReminderInput('2027-01-14T09:00Z')).toEqual({
      dateTime: '2027-01-14T09:00:00Z',
      timeZone: 'UTC',
    })
    expect(parseReminderInput('2027-01-14T09:00+08:00')).toEqual({
      dateTime: '2027-01-14T09:00:00+08:00',
    })
    expect(parseReminderInput('2027-01-14T09:00:00+0800')).toEqual({
      dateTime: '2027-01-14T09:00:00+08:00',
    })
    expect(() => parseReminderInput('2027-01-14T09:00', '+08:00')).toThrowError(/IANA 时区名称/)
    expect(() => parseReminderInput('2027-01-14T09:00', '+08')).toThrowError(/IANA 时区名称/)

    // Resolve nonexistent local DST spring-forward reminder forward (consistent with shiftReminderDateTime)
    expect(parseReminderInput('2027-03-14T02:30', 'America/New_York')).toEqual({
      dateTime: '2027-03-14T03:30:00-04:00',
      timeZone: 'America/New_York',
    })

    // Align implicit first due date with recurrence pattern when no anchor is supplied
    const saturday = new Date(2027, 0, 2, 10, 0, 0)
    expect(buildCliRecurrence(
      parseCliRecurrenceOptions({ repeat: 'weekdays', repeatCount: '1' }),
      { now: saturday },
    ).range?.startDate).toBe('2027-01-04')
    expect(buildCliRecurrence(
      parseCliRecurrenceOptions({ repeat: 'monthly:14' }),
      { now: saturday },
    ).range?.startDate).toBe('2027-01-14')

    // Align explicit --repeat-start without --due to the first matching date, and preserve startDate when due is also passed
    expect(buildCliRecurrence(
      parseCliRecurrenceOptions({ repeat: 'weekdays', repeatStart: '2027-01-02', repeatCount: '1' }),
    ).range?.startDate).toBe('2027-01-04')
    expect(buildCliRecurrence(
      parseCliRecurrenceOptions({ repeat: 'monthly:14', repeatStart: '2027-01-01' }),
    ).range?.startDate).toBe('2027-01-14')
    expect(buildCliRecurrence(
      parseCliRecurrenceOptions({ repeat: 'daily', repeatStart: '2027-01-01' }),
      { anchorDateKey: '2027-01-05' },
    ).range?.startDate).toBe('2027-01-01')

    // Reject repeatEnd before effective dueDate even when repeatStart <= repeatEnd
    expect(() => buildCliRecurrence(
      parseCliRecurrenceOptions({
        repeat: 'daily',
        repeatStart: '2027-01-01',
        repeatEnd: '2027-02-01',
      }),
      { anchorDateKey: '2027-03-01' },
    )).toThrowError(/不能早于截止日期/)
  })

  it('normalizes, deduplicates, caps, and shifts multi-reminders while preserving additional IDs', () => {
    const single = normalizeTaskReminders([
      { dateTime: '2027-01-14T12:30:00+08:00', timeZone: 'Asia/Shanghai' },
    ])
    expect(single.isReminderOn).toBe(true)
    expect(single.reminderDateTime).toEqual({
      dateTime: '2027-01-14T12:30:00+08:00',
      timeZone: 'Asia/Shanghai',
    })
    expect(single.additionalReminders).toBeUndefined()

    const normalized = normalizeTaskReminders([
      { dateTime: '2027-01-14T18:30:00+08:00', timeZone: 'Asia/Shanghai' },
      { dateTime: '2027-01-14T12:30:00+08:00', timeZone: 'Asia/Shanghai' },
      { dateTime: '2027-01-14T10:30:00Z', timeZone: 'UTC' }, // duplicate instant of 18:30+08:00
      { dateTime: '2027-01-14T08:00:00+08:00', timeZone: 'Asia/Shanghai' },
      { dateTime: '2027-01-14T09:00:00+08:00', timeZone: 'Asia/Shanghai' },
      { dateTime: '2027-01-14T10:00:00+08:00', timeZone: 'Asia/Shanghai' },
      { dateTime: '2027-01-14T20:00:00+08:00', timeZone: 'Asia/Shanghai' },
    ], { deterministicSeed: 'seed-1' })

    expect(normalized.reminderDateTime?.dateTime).toBe('2027-01-14T08:00:00+08:00')
    expect(normalized.additionalReminders).toHaveLength(4)
    expect(normalized.additionalReminders?.map(r => r.dateTime)).toEqual([
      '2027-01-14T09:00:00+08:00',
      '2027-01-14T10:00:00+08:00',
      '2027-01-14T12:30:00+08:00',
      '2027-01-14T18:30:00+08:00',
    ])

    const repeatNorm = normalizeTaskReminders([
      { dateTime: '2027-01-14T18:30:00+08:00', timeZone: 'Asia/Shanghai' },
      { dateTime: '2027-01-14T12:30:00+08:00', timeZone: 'Asia/Shanghai' },
    ], { deterministicSeed: 'seed-1' })
    const repeatNorm2 = normalizeTaskReminders([
      { dateTime: '2027-01-14T18:30:00+08:00', timeZone: 'Asia/Shanghai' },
      { dateTime: '2027-01-14T12:30:00+08:00', timeZone: 'Asia/Shanghai' },
    ], { deterministicSeed: 'seed-1' })
    expect(repeatNorm.additionalReminders).toEqual(repeatNorm2.additionalReminders)

    const effective = getEffectiveReminders({
      isReminderOn: true,
      reminderDateTime: { dateTime: '2027-01-14T12:30:00+08:00', timeZone: 'Asia/Shanghai' },
      additionalReminders: [
        { id: 'rem-eve', dateTime: '2027-01-14T18:30:00+08:00', timeZone: 'Asia/Shanghai' },
        { id: 'primary', dateTime: '2027-01-14T20:00:00+08:00', timeZone: 'Asia/Shanghai' },
      ],
    })
    expect(effective).toHaveLength(3)
    expect(effective[0].id).toBe('primary')
    expect(effective[1].id).toBe('rem-eve')
    expect(effective[2].id).not.toBe('primary')

    const shifted = shiftTaskReminders({
      isReminderOn: true,
      reminderDateTime: { dateTime: '2027-01-14T12:30:00+08:00', timeZone: 'Asia/Shanghai' },
      additionalReminders: [
        { id: 'rem-eve', dateTime: '2027-01-14T18:30:00+08:00', timeZone: 'Asia/Shanghai' },
      ],
    }, '2027-01-14', '2027-02-14')
    expect(shifted.isReminderOn).toBe(true)
    expect(shifted.reminderDateTime?.dateTime).toBe('2027-02-14T12:30:00+08:00')
    expect(shifted.additionalReminders).toEqual([
      { id: 'rem-eve', dateTime: '2027-02-14T18:30:00+08:00', timeZone: 'Asia/Shanghai' },
    ])
  })
})
