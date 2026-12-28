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

  it('deduplicates fired reminders across reloads and concurrent tabs via storage claim + lock', async () => {
    vi.useFakeTimers()
    const base = new Date(2026, 11, 4, 19, 0, 0)
    vi.setSystemTime(base)

    const backing = new Map<string, string>()
    const sharedStorage = {
      get length() { return backing.size },
      clear: () => backing.clear(),
      getItem: (key: string) => backing.get(key) ?? null,
      key: (index: number) => [
        ...backing.keys(),
      ][index] ?? null,
      removeItem: (key: string) => { backing.delete(key) },
      setItem: (key: string, value: string) => { backing.set(key, value) },
    } as Storage

    let lockChain: Promise<unknown> = Promise.resolve()
    const locks = {
      request: (_name: string, callback: () => unknown) => {
        const next = lockChain.then(() => callback())
        lockChain = next.catch(() => {})
        return next
      },
    } as Pick<LockManager, 'request'>

    const tasks: ReminderTaskEntry[] = [
      {
        id: 't-shared',
        value: {
          title: '跨标签提醒',
          status: 'notStarted',
          isReminderOn: true,
          reminderDateTime: { dateTime: '2026-12-04T19:01:00' },
        },
      },
    ]

    const firedA: string[] = []
    const firedB: string[] = []
    const tabA = createReminderScheduler({
      storage: sharedStorage,
      locks,
      scopeKey: () => 'dep-1:u-1',
      onFire: task => firedA.push(task.id),
    })
    const tabB = createReminderScheduler({
      storage: sharedStorage,
      locks,
      scopeKey: () => 'dep-1:u-1',
      onFire: task => firedB.push(task.id),
    })

    tabA.reconcile(tasks)
    tabB.reconcile(tasks)
    vi.advanceTimersByTime(60_000)
    await vi.runAllTicks()
    await lockChain

    expect(firedA.length + firedB.length).toBe(1)

    // Page reload (new scheduler instance) within grace window must not refire.
    vi.advanceTimersByTime(10_000)
    const firedReload: string[] = []
    const reloadedTab = createReminderScheduler({
      storage: sharedStorage,
      locks: null,
      scopeKey: () => 'dep-1:u-1',
      onFire: task => firedReload.push(task.id),
    })
    reloadedTab.reconcile(tasks)
    expect(firedReload).toEqual([])

    tabA.dispose()
    tabB.dispose()
    reloadedTab.dispose()
  })

  it('fires multiple reminders for the same task independently', () => {
    vi.useFakeTimers()
    const base = new Date(2026, 11, 4, 12, 0, 0)
    vi.setSystemTime(base)

    const fired: string[] = []
    const scheduler = createReminderScheduler({
      onFire: task => fired.push(`${task.id}@${Date.now()}`),
    })

    const tasks: ReminderTaskEntry[] = [
      {
        id: 't-med',
        value: {
          title: '吃药',
          status: 'notStarted',
          isReminderOn: true,
          reminderDateTime: { dateTime: '2026-12-04T12:30:00' },
          additionalReminders: [
            { id: 'rem-eve', dateTime: '2026-12-04T18:30:00' },
          ],
        },
      },
    ]

    scheduler.reconcile(tasks)
    expect(fired).toEqual([])

    vi.advanceTimersByTime(30 * 60_000)
    expect(fired).toHaveLength(1)

    // Reconcile again between reminders: first must not re-fire, second must still fire.
    scheduler.reconcile(tasks)
    expect(fired).toHaveLength(1)

    vi.advanceTimersByTime(6 * 3_600_000)
    expect(fired).toHaveLength(2)

    scheduler.dispose()
  })
})
