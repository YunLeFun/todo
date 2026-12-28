import { describe, expect, it } from 'vitest'
import {
  buildCustomRecurrence,
  buildRecurrence,
  buildUpdatedTaskValue,
  computeNextOccurrence,
  deterministicChildMutationId,
  deterministicNextTaskId,
  encodeLocalReminderDateTime,
  fitsMutationPayloadLimit,
  formatReminderDisplay,
  formatReminderInputValue,
  getRecurrenceLabel,
  getRecurrencePreset,
  isReminderActive,
  parseRecurrence,
  parseReminderDate,
  shiftReminderDateTime,
} from '../index'

describe('recurrence & reminder parity with iOS', () => {
  it('builds presets, computes labels, and handles standard & custom recurrences', () => {
    const daily = buildRecurrence('daily', '2026-12-01', '2026-12-01')!
    expect(getRecurrencePreset(daily)).toBe('daily')
    expect(getRecurrenceLabel(daily)).toBe('每天')
    expect(computeNextOccurrence('2026-12-01', daily, '2026-12-01')?.dueDateKey).toBe('2026-12-02')

    const weekdays = buildRecurrence('weekdays', '2026-12-04', '2026-12-01')! // Friday
    expect(getRecurrencePreset(weekdays)).toBe('weekdays')
    expect(getRecurrenceLabel(weekdays)).toBe('工作日')
    // Friday -> Monday
    expect(computeNextOccurrence('2026-12-04', weekdays, '2026-12-01')?.dueDateKey).toBe('2026-12-07')

    // Multi-day weekly with firstDayOfWeek
    const customWeekly = {
      pattern: {
        type: 'weekly',
        interval: 2,
        daysOfWeek: ['monday', 'thursday'],
        firstDayOfWeek: 'monday',
      },
    }
    expect(getRecurrencePreset(customWeekly)).toBe('custom')
    expect(getRecurrenceLabel(customWeekly)).toBe('每 2 周的周一、四')
    // 2026-12-01 is Tuesday -> next in same week is Thursday 2026-12-03
    expect(computeNextOccurrence('2026-12-01', customWeekly, '2026-12-01')?.dueDateKey).toBe('2026-12-03')
    // 2026-12-03 is Thursday -> jumps 2 weeks to Monday 2026-12-14
    expect(computeNextOccurrence('2026-12-03', customWeekly, '2026-12-01')?.dueDateKey).toBe('2026-12-14')

    // Month-end clamping (Jan 31 -> Feb 28 / Feb 29 leap year)
    const monthly31 = {
      pattern: {
        type: 'absoluteMonthly',
        interval: 1,
        dayOfMonth: 31,
      },
    }
    expect(computeNextOccurrence('2026-01-31', monthly31, '2026-01-31')?.dueDateKey).toBe('2026-02-28')
    expect(computeNextOccurrence('2024-01-31', monthly31, '2024-01-31')?.dueDateKey).toBe('2024-02-29')

    // Relative monthly (last Friday)
    const lastFriday = {
      pattern: {
        type: 'relativeMonthly',
        interval: 1,
        daysOfWeek: ['friday'],
        index: 'last',
      },
    }
    expect(computeNextOccurrence('2026-11-27', lastFriday, '2026-11-27')?.dueDateKey).toBe('2026-12-25')

    // Yearly
    const yearly = buildRecurrence('yearly', '2026-12-02', '2026-12-02')!
    expect(getRecurrencePreset(yearly)).toBe('yearly')
    expect(computeNextOccurrence('2026-12-02', yearly, '2026-12-02')?.dueDateKey).toBe('2027-12-02')

    // Multi-day weekly with interval=1, relativeMonthly, relativeYearly, endDate, and numbered are all custom
    expect(getRecurrencePreset({
      pattern: {
        type: 'weekly',
        interval: 1,
        daysOfWeek: ['monday', 'wednesday', 'friday'],
      },
    })).toBe('custom')
    expect(getRecurrenceLabel({
      pattern: {
        type: 'weekly',
        interval: 1,
        daysOfWeek: ['monday', 'wednesday', 'friday'],
      },
    })).toBe('每周一、三、五')
    expect(getRecurrencePreset(lastFriday)).toBe('custom')
    expect(getRecurrenceLabel(lastFriday)).toBe('每月最后一个周五')
    expect(getRecurrencePreset({
      pattern: { type: 'daily', interval: 1 },
      range: { type: 'endDate', endDate: '2026-12-31' },
    })).toBe('custom')
    expect(getRecurrenceLabel({
      pattern: { type: 'daily', interval: 1 },
      range: { type: 'endDate', endDate: '2026-12-31' },
    })).toBe('每天 · 至 2026-12-31')
    expect(getRecurrencePreset({
      pattern: { type: 'daily', interval: 1 },
      range: { type: 'numbered', numberOfOccurrences: 5 },
    })).toBe('custom')
    expect(getRecurrenceLabel({
      pattern: { type: 'daily', interval: 1 },
      range: { type: 'numbered', numberOfOccurrences: 5 },
    })).toBe('每天 · 共 5 次')
  })

  it('respects endDate and numbered recurrence ranges', () => {
    const endDateRule = {
      pattern: { type: 'daily', interval: 1 },
      range: { type: 'endDate', startDate: '2026-12-01', endDate: '2026-12-02' },
    }
    expect(computeNextOccurrence('2026-12-01', endDateRule, '2026-12-01')?.dueDateKey).toBe('2026-12-02')
    expect(computeNextOccurrence('2026-12-02', endDateRule, '2026-12-01')).toBeNull()

    const numberedWithStart = {
      pattern: { type: 'daily', interval: 1 },
      range: { type: 'numbered', startDate: '2026-12-01', numberOfOccurrences: 2 },
    }
    expect(computeNextOccurrence('2026-12-01', numberedWithStart, '2026-12-01')?.dueDateKey).toBe('2026-12-02')
    expect(computeNextOccurrence('2026-12-02', numberedWithStart, '2026-12-01')).toBeNull()

    const numberedWithoutStart = {
      pattern: { type: 'daily', interval: 1 },
      range: { type: 'numbered', numberOfOccurrences: 2 },
    }
    const next = computeNextOccurrence('2026-12-01', numberedWithoutStart, '2026-12-01')
    expect(next?.dueDateKey).toBe('2026-12-02')
    expect(next?.nextRecurrence.range?.numberOfOccurrences).toBe(1)
    expect(computeNextOccurrence('2026-12-02', next?.nextRecurrence, '2026-12-02')).toBeNull()
  })

  it('generates deterministic UUIDv5 task and mutation IDs matching iOS CryptoKit vectors', async () => {
    const parentLower = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const parentUpper = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA'

    // Pinned against Swift CryptoKit output in TodoRecurrence.swift:
    expect(await deterministicNextTaskId(parentLower, '2026-12-03', 0)).toBe('1239428f-8a87-593b-aaec-aae5cad1f671')
    expect(await deterministicNextTaskId(parentUpper, '2026-12-03', 0)).toBe('1239428f-8a87-593b-aaec-aae5cad1f671')
    expect(await deterministicNextTaskId(parentLower, '2026-12-03', 1)).toBe('f7b22350-6f95-5535-9248-0b8010859525')

    expect(await deterministicChildMutationId('u-1', parentLower, '2026-12-03', 0)).toBe('2c306c79-5db4-5665-bba6-8c8eeedac144')
    expect(await deterministicChildMutationId('u-1', parentLower, '2026-12-03', 1)).toBe('e2c314f4-6af1-5f1a-9762-31f99c216b86')
    expect(await deterministicChildMutationId('u-1', parentUpper, '2026-12-03', 0)).toBe('8b33f59e-0e84-58f1-892f-1e0ace31006e')
  })

  it('matches Foundation DST gap and overlap transitions for reminders', () => {
    // Spring-forward DST gap in America/New_York: March 8, 2026 02:30 -> resolves to 03:30 EDT (07:30Z)
    const springReminder = {
      dateTime: '2026-03-07T02:30:00',
      timeZone: 'America/New_York',
    }
    const shiftedAcrossGap = shiftReminderDateTime(springReminder, '2026-03-07', '2026-03-08')
    expect(shiftedAcrossGap).toEqual({
      dateTime: '2026-03-08T03:30:00',
      timeZone: 'America/New_York',
    })
    expect(parseReminderDate({ dateTime: '2026-03-08T02:30:00', timeZone: 'America/New_York' })?.toISOString()).toBe('2026-03-08T07:30:00.000Z')
    expect(parseReminderDate(shiftedAcrossGap!)?.toISOString()).toBe('2026-03-08T07:30:00.000Z')

    // Fall-back DST overlap in America/New_York: Nov 1, 2026 01:30 -> Foundation DateFormatter resolves 01:30 EST (06:30Z)
    const fallParsed = parseReminderDate({ dateTime: '2026-11-01T01:30:00', timeZone: 'America/New_York' })
    expect(fallParsed?.toISOString()).toBe('2026-11-01T06:30:00.000Z')
  })

  it('sanitizes malformed synced recurrence/reminder shapes and enforces 64 KiB payload limit', () => {
    const badWeekly = {
      pattern: {
        type: 'weekly',
        interval: 1,
        daysOfWeek: 'monday',
        customFlag: true,
      },
      range: {},
      extraRoot: 'keep-me',
    }
    const parsedBad = parseRecurrence(badWeekly)
    expect(parsedBad).toEqual({
      extraRoot: 'keep-me',
      pattern: {
        type: 'weekly',
        interval: 1,
        customFlag: true,
      },
    })
    expect(getRecurrenceLabel(badWeekly)).toBe('每周')
    expect(computeNextOccurrence('2026-12-01', badWeekly, '2026-12-01')?.dueDateKey).toBe('2026-12-08')

    // Non-string reminder dateTime and malformed timeZone are safely ignored
    expect(isReminderActive({
      isReminderOn: true,
      reminderDateTime: { dateTime: 12345 as unknown as string },
    })).toBe(false)
    expect(parseReminderDate({ dateTime: 12345 as unknown as string })).toBeNull()
    const malformedTz = parseReminderDate({
      dateTime: '2026-12-02T09:30:00.1230000',
      timeZone: 23 as unknown as string,
    })
    expect(malformedTz).not.toBeNull()
    expect(malformedTz?.getUTCMilliseconds()).toBe(123)

    // Huge recurrence interval never produces NaN-NaN-NaN, and prototype keys in daysOfWeek are ignored
    const hugeDaily = computeNextOccurrence('2026-12-01', {
      pattern: { type: 'daily', interval: 1e10 },
    }, '2026-12-01')
    expect(hugeDaily?.dueDateKey).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    const protoWeekly = parseRecurrence({
      pattern: {
        type: 'weekly',
        interval: 1,
        daysOfWeek: ['constructor'],
      },
    })
    expect(protoWeekly?.pattern.daysOfWeek).toEqual([])
    expect(computeNextOccurrence('2026-12-01', protoWeekly, '2026-12-01')?.dueDateKey).toBe('2026-12-08')

    // Local DST fall-back overlap resolves consistently with Apple Foundation when TZ=America/New_York
    if (new Intl.DateTimeFormat().resolvedOptions().timeZone === 'America/New_York') {
      expect(parseReminderDate({ dateTime: '2026-11-01T01:30:00' })?.toISOString()).toBe('2026-11-01T06:30:00.000Z')
    }

    // 64 KiB PostgreSQL jsonb::text estimator
    expect(fitsMutationPayloadLimit({ title: 'Short', status: 'notStarted' })).toBe(true)
    expect(fitsMutationPayloadLimit({
      title: 'x'.repeat(70_000),
      status: 'notStarted',
    })).toBe(false)
  })

  it('parses, formats, encodes, and shifts reminders across Windows/IANA timezones', async () => {
    const shanghaiReminder = {
      dateTime: '2026-12-02T09:30:00',
      timeZone: 'China Standard Time',
    }
    const parsed = parseReminderDate(shanghaiReminder)
    expect(parsed).not.toBeNull()
    expect(parsed!.toISOString()).toBe('2026-12-02T01:30:00.000Z')

    // Shift reminder preserving -1 day offset relative to dueDate
    const shifted = shiftReminderDateTime(shanghaiReminder, '2026-12-03', '2026-12-10')
    expect(shifted).toEqual({
      dateTime: '2026-12-09T09:30:00',
      timeZone: 'China Standard Time',
    })

    // Shift reminder with no old dueDate keeps 0 offset
    const shiftedNoOldDue = shiftReminderDateTime(shanghaiReminder, null, '2026-12-10')
    expect(shiftedNoOldDue).toEqual({
      dateTime: '2026-12-10T09:30:00',
      timeZone: 'China Standard Time',
    })

    const encoded = encodeLocalReminderDateTime('2026-12-05T14:45')
    expect(encoded?.dateTime).toBe('2026-12-05T14:45:00')
    expect(formatReminderInputValue(encoded!)).toBe('2026-12-05T14:45')
    const display = formatReminderDisplay(encoded!, '2026-12-05', new Date(2026, 11, 5, 10, 0, 0).getTime())
    expect(display).toEqual({ label: '今天 14:45', isPast: false })

    const futureReminder = { dateTime: '2027-01-14T12:30:00', timeZone: 'Asia/Shanghai' }
    const sameDueDisplay = formatReminderDisplay(futureReminder, '2026-12-28', new Date(2026, 11, 28, 10, 0, 0).getTime(), {
      omitDateMatchingDueKey: '2027-01-14',
    })
    expect(sameDueDisplay).toEqual({ label: '12:30', isPast: false })
    const diffDueDisplay = formatReminderDisplay(futureReminder, '2026-12-28', new Date(2026, 11, 28, 10, 0, 0).getTime(), {
      omitDateMatchingDueKey: '2027-01-15',
    })
    expect(diffDueDisplay).toEqual({ label: '2027/1/14 12:30', isPast: false })

    const { getEffectiveReminders, normalizeTaskReminders, formatTaskRemindersDisplay, shiftTaskReminders } = await import('../reminder')
    const multiTask = {
      isReminderOn: true,
      reminderDateTime: { dateTime: '2027-01-14T18:30:00', timeZone: 'Asia/Shanghai' },
      additionalReminders: [
        { id: 'rem-noon', dateTime: '2027-01-14T12:30:00', timeZone: 'Asia/Shanghai' },
        { id: 'rem-dup', dateTime: '2027-01-14T12:30:00', timeZone: 'Asia/Shanghai' },
      ],
    }
    const effective = getEffectiveReminders(multiTask)
    expect(effective).toHaveLength(2)
    expect(effective[0].dateTime).toBe('2027-01-14T12:30:00')
    expect(effective[1].dateTime).toBe('2027-01-14T18:30:00')

    expect(formatTaskRemindersDisplay(multiTask, '2026-12-28', new Date(2026, 11, 28, 10, 0, 0).getTime(), {
      omitDateMatchingDueKey: '2027-01-14',
    })).toEqual({ label: '12:30 +1', isPast: false, totalCount: 2 })

    // Promoting second reminder when primary is removed leaves no additionalReminders key
    const singleNorm = normalizeTaskReminders([effective[1]])
    expect(singleNorm.isReminderOn).toBe(true)
    expect(singleNorm.reminderDateTime?.dateTime).toBe('2027-01-14T18:30:00')
    expect(singleNorm.additionalReminders).toBeUndefined()

    // Shifting preserves additional reminder IDs and day offsets
    const shiftedMulti = shiftTaskReminders({
      isReminderOn: true,
      reminderDateTime: { dateTime: '2027-01-13T20:00:00', timeZone: 'Asia/Shanghai' },
      additionalReminders: [
        { id: 'rem-1230', dateTime: '2027-01-14T12:30:00', timeZone: 'Asia/Shanghai' },
        { id: 'rem-1830', dateTime: '2027-01-14T18:30:00', timeZone: 'Asia/Shanghai' },
      ],
    }, '2027-01-14', '2027-02-14')
    expect(shiftedMulti.isReminderOn).toBe(true)
    expect(shiftedMulti.reminderDateTime).toEqual({ dateTime: '2027-02-13T20:00:00', timeZone: 'Asia/Shanghai' })
    expect(shiftedMulti.additionalReminders).toEqual([
      { id: 'rem-1230', dateTime: '2027-02-14T12:30:00', timeZone: 'Asia/Shanghai' },
      { id: 'rem-1830', dateTime: '2027-02-14T18:30:00', timeZone: 'Asia/Shanghai' },
    ])

    // Cap at 5 reminders
    const capped = normalizeTaskReminders(
      Array.from({ length: 7 }, (_, i) => ({
        id: `r-${i}`,
        dateTime: `2027-01-14T0${i + 1}:00:00`,
        timeZone: 'Asia/Shanghai',
      })),
    )
    expect(capped.additionalReminders).toHaveLength(4)

    expect(isReminderActive({ isReminderOn: true, reminderDateTime: encoded! })).toBe(true)
    expect(isReminderActive({ isReminderOn: false, reminderDateTime: encoded! })).toBe(false)
  })

  it('updates myDayDate, reminder, and recurrence fields losslessly via buildUpdatedTaskValue', () => {
    const existing = {
      title: 'Test',
      status: 'notStarted' as const,
      linkedResources: [
        { webUrl: 'https://example.com', displayName: 'Ref' },
      ],
    }
    const withAll = buildUpdatedTaskValue(existing, {
      myDayDate: '2026-12-02',
      isReminderOn: true,
      reminderDateTime: { dateTime: '2026-12-02T09:00:00', timeZone: 'Asia/Shanghai' },
      recurrence: buildRecurrence('daily', '2026-12-02', '2026-12-02'),
    })
    expect(withAll.myDayDate).toBe('2026-12-02')
    expect(withAll.isReminderOn).toBe(true)
    expect(withAll.reminderDateTime?.dateTime).toBe('2026-12-02T09:00:00')
    expect((withAll.recurrence as { pattern: { type: string } }).pattern.type).toBe('daily')
    expect(withAll.linkedResources).toEqual(existing.linkedResources)

    const cleared = buildUpdatedTaskValue(withAll, {
      myDayDate: null,
      isReminderOn: false,
      recurrence: null,
    })
    expect(cleared.myDayDate).toBeUndefined()
    expect(cleared.isReminderOn).toBeUndefined()
    expect(cleared.reminderDateTime).toBeUndefined()
    expect(cleared.recurrence).toBeUndefined()
    expect(cleared.linkedResources).toEqual(existing.linkedResources)
  })

  it('builds custom recurrences preserving unknown fields and clearing stale variant keys', () => {
    const prev = {
      customRoot: 'keep',
      pattern: {
        type: 'relativeMonthly',
        interval: 1,
        daysOfWeek: ['monday'],
        index: 'second',
        customPattern: 7,
      },
      range: {
        type: 'numbered',
        startDate: '2026-12-01',
        numberOfOccurrences: 5,
        customRange: 'tz',
      },
    }
    const weeklyMulti = buildCustomRecurrence({
      unit: 'weekly',
      interval: 2,
      daysOfWeek: ['friday', 'monday'],
      endMode: 'endDate',
      endDate: '2027-01-31',
      existing: prev,
    }, '2026-12-01', '2026-12-01')

    expect(weeklyMulti.customRoot).toBe('keep')
    expect(weeklyMulti.pattern).toEqual({
      customPattern: 7,
      type: 'weekly',
      interval: 2,
      daysOfWeek: ['monday', 'friday'],
      firstDayOfWeek: 'monday',
    })
    expect(weeklyMulti.range).toEqual({
      customRange: 'tz',
      type: 'endDate',
      startDate: '2026-12-01',
      endDate: '2027-01-31',
    })
    expect(getRecurrencePreset(weeklyMulti)).toBe('custom')
    expect(getRecurrenceLabel(weeklyMulti)).toBe('每 2 周的周一、五 · 至 2027-01-31')

    const numbered = buildCustomRecurrence({
      unit: 'monthly',
      interval: 150,
      endMode: 'numbered',
      numberOfOccurrences: 1200,
      existing: weeklyMulti,
    }, '2026-12-15', '2026-12-01')
    expect(numbered.pattern.interval).toBe(99)
    expect(numbered.pattern.dayOfMonth).toBe(15)
    expect(numbered.pattern.daysOfWeek).toBeUndefined()
    expect(numbered.range).toEqual({
      customRange: 'tz',
      type: 'numbered',
      startDate: '2026-12-01',
      numberOfOccurrences: 999,
    })
    expect(getRecurrenceLabel(numbered)).toBe('每 99 个月 · 共 999 次')

    // Editing a 31st-of-month recurrence on Feb 28 preserves dayOfMonth=31
    const monthly31 = {
      pattern: {
        type: 'absoluteMonthly' as const,
        interval: 1,
        dayOfMonth: 31,
      },
      range: {
        type: 'noEnd' as const,
        startDate: '2026-01-31',
      },
    }
    const editedFeb28 = buildCustomRecurrence({
      unit: 'monthly',
      interval: 2,
      endMode: 'noEnd',
      existing: monthly31,
    }, '2026-02-28', '2026-02-28')
    expect(editedFeb28.pattern).toEqual({
      type: 'absoluteMonthly',
      interval: 2,
      dayOfMonth: 31,
    })

    // Editing end condition on a relativeMonthly recurrence preserves relativeMonthly pattern
    const relativeEdited = buildCustomRecurrence({
      unit: 'monthly',
      interval: 1,
      endMode: 'endDate',
      endDate: '2027-06-30',
      existing: prev,
    }, '2026-12-01', '2026-12-01')
    expect(relativeEdited.pattern).toEqual({
      customPattern: 7,
      type: 'relativeMonthly',
      interval: 1,
      daysOfWeek: ['monday'],
      index: 'second',
    })

    // Editing end condition on a Sunday-anchored weekly recurrence preserves firstDayOfWeek: 'sunday'
    const sundayWeekly = {
      pattern: {
        type: 'weekly' as const,
        interval: 2,
        daysOfWeek: ['sunday', 'monday'],
        firstDayOfWeek: 'sunday',
      },
      range: {
        type: 'noEnd' as const,
        startDate: '2026-12-01',
      },
    }
    const sundayEdited = buildCustomRecurrence({
      unit: 'weekly',
      interval: 2,
      daysOfWeek: ['sunday', 'monday'],
      endMode: 'endDate',
      endDate: '2027-02-01',
      existing: sundayWeekly,
    }, '2026-12-06', '2026-12-01')
    expect(sundayEdited.pattern).toEqual({
      type: 'weekly',
      interval: 2,
      daysOfWeek: ['monday', 'sunday'],
      firstDayOfWeek: 'sunday',
    })

    // End-only edit when existing weekly recurrence omits firstDayOfWeek preserves absence & Sunday-week semantics
    const noFirstDayWeekly = {
      pattern: {
        type: 'weekly' as const,
        interval: 2,
        daysOfWeek: ['monday'],
      },
      range: {
        type: 'noEnd' as const,
        startDate: '2026-12-01',
      },
    }
    const noFirstDayEdited = buildCustomRecurrence({
      unit: 'weekly',
      interval: 2,
      daysOfWeek: ['monday'],
      endMode: 'endDate',
      endDate: '2027-02-01',
      existing: noFirstDayWeekly,
    }, '2026-12-13', '2026-12-01')
    expect(noFirstDayEdited.pattern).toEqual({
      type: 'weekly',
      interval: 2,
      daysOfWeek: ['monday'],
    })
    expect('firstDayOfWeek' in noFirstDayEdited.pattern).toBe(false)
    expect(computeNextOccurrence('2026-12-13', noFirstDayEdited, '2026-12-13')?.dueDateKey).toBe('2026-12-14')
  })
})
