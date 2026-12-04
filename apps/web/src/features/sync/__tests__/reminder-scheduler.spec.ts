import type { ReminderTaskEntry } from '../reminder-scheduler'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createReminderScheduler } from '../reminder-scheduler'

describe('createReminderScheduler', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('schedules upcoming reminder, fires once at target time, and ignores completed tasks', () => {
    vi.useFakeTimers()
    const base = new Date(2026, 11, 4, 19, 0, 0)
    vi.setSystemTime(base)

    const firedIds: string[] = []
    const scheduler = createReminderScheduler({
      onFire: task => firedIds.push(task.id),
    })

    const tasks: ReminderTaskEntry[] = [
      {
        id: 't-future',
        value: {
          title: '喝水',
          status: 'notStarted',
          isReminderOn: true,
          reminderDateTime: { dateTime: '2026-12-04T19:05:00' },
        },
      },
      {
        id: 't-done',
        value: {
          title: '已完成',
          status: 'completed',
          isReminderOn: true,
          reminderDateTime: { dateTime: '2026-12-04T19:02:00' },
        },
      },
    ]

    scheduler.reconcile(tasks)
    expect(firedIds).toEqual([])

    vi.advanceTimersByTime(4 * 60_000)
    expect(firedIds).toEqual([])

    vi.advanceTimersByTime(60_000)
    expect(firedIds).toEqual(['t-future'])

    // Reconciling again must not duplicate firing for the same occurrence.
    scheduler.reconcile(tasks)
    expect(firedIds).toEqual(['t-future'])

    scheduler.dispose()
  })

  it('delivers armed future reminder after a delayed wake past 60s, while ignoring stale past-due tasks at startup', () => {
    vi.useFakeTimers()
    const base = new Date(2026, 11, 4, 19, 0, 0)
    vi.setSystemTime(base)

    const firedIds: string[] = []
    const scheduler = createReminderScheduler({
      onFire: task => firedIds.push(task.id),
    })

    const tasks: ReminderTaskEntry[] = [
      {
        id: 't-stale-past',
        value: {
          title: '历史过期',
          status: 'notStarted',
          isReminderOn: true,
          reminderDateTime: { dateTime: '2026-12-04T18:55:00' },
        },
      },
      {
        id: 't-armed',
        value: {
          title: '睡眠唤醒提醒',
          status: 'notStarted',
          isReminderOn: true,
          reminderDateTime: { dateTime: '2026-12-04T19:02:00' },
        },
      },
    ]

    scheduler.reconcile(tasks, base.getTime())
    expect(firedIds).toEqual([])

    // Simulate OS sleep / tab suspension where timer wakes 5 minutes past due.
    const lateWake = new Date(2026, 11, 4, 19, 7, 0)
    vi.setSystemTime(lateWake)
    scheduler.reconcile(tasks, lateWake.getTime())
    expect(firedIds).toEqual(['t-armed'])

    scheduler.dispose()
  })
})
