import { describe, expect, it } from 'vitest'
import {
  getMyDayStrategyMeta,
  loadMyDayDisplayStrategy,
  MYDAY_STRATEGY_OPTIONS,
  MYDAY_STRATEGY_STORAGE_KEY,
  parseMyDayDisplayStrategy,
  saveMyDayDisplayStrategy,
} from '../myday-strategy'
import { isTaskInTodayView } from '../store'

function createMemoryStorage() {
  const map = new Map<string, string>()
  return {
    map,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value)
    },
  }
}

describe('myday-strategy', () => {
  it('defaults to includeOverdue and parses valid options', () => {
    expect(MYDAY_STRATEGY_OPTIONS.map(o => o.key)).toEqual([
      'includeOverdue',
      'todayOnly',
      'manualOnly',
    ])
    expect(parseMyDayDisplayStrategy('todayOnly')).toBe('todayOnly')
    expect(parseMyDayDisplayStrategy('manualOnly')).toBe('manualOnly')
    expect(parseMyDayDisplayStrategy('invalid')).toBe('includeOverdue')
    expect(parseMyDayDisplayStrategy(null)).toBe('includeOverdue')
    expect(getMyDayStrategyMeta('manualOnly').shortLabel).toBe('仅手动加入')
  })

  it('persists and loads strategy from storage', () => {
    const storage = createMemoryStorage()
    expect(loadMyDayDisplayStrategy(storage)).toBe('includeOverdue')
    saveMyDayDisplayStrategy('todayOnly', storage)
    expect(storage.map.get(MYDAY_STRATEGY_STORAGE_KEY)).toBe('todayOnly')
    expect(loadMyDayDisplayStrategy(storage)).toBe('todayOnly')
    saveMyDayDisplayStrategy('manualOnly', storage)
    expect(loadMyDayDisplayStrategy(storage)).toBe('manualOnly')
  })

  it('evaluates isTaskInTodayView for all three strategies', () => {
    const today = '2026-12-21'
    const manualOnlyTask = { myDayDate: today, dueDateTime: undefined }
    const dueTodayTask = {
      myDayDate: undefined,
      dueDateTime: { dateTime: '2026-12-21T00:00:00.0000000', timeZone: 'UTC' },
    }
    const overdueTask = {
      myDayDate: undefined,
      dueDateTime: { dateTime: '2026-12-20T00:00:00.0000000', timeZone: 'UTC' },
    }
    const futureTask = {
      myDayDate: undefined,
      dueDateTime: { dateTime: '2026-12-22T00:00:00.0000000', timeZone: 'UTC' },
    }

    expect(isTaskInTodayView(manualOnlyTask, today, 'includeOverdue')).toBe(true)
    expect(isTaskInTodayView(dueTodayTask, today, 'includeOverdue')).toBe(true)
    expect(isTaskInTodayView(overdueTask, today, 'includeOverdue')).toBe(true)
    expect(isTaskInTodayView(futureTask, today, 'includeOverdue')).toBe(false)

    expect(isTaskInTodayView(manualOnlyTask, today, 'todayOnly')).toBe(true)
    expect(isTaskInTodayView(dueTodayTask, today, 'todayOnly')).toBe(true)
    expect(isTaskInTodayView(overdueTask, today, 'todayOnly')).toBe(false)
    expect(isTaskInTodayView(futureTask, today, 'todayOnly')).toBe(false)

    expect(isTaskInTodayView(manualOnlyTask, today, 'manualOnly')).toBe(true)
    expect(isTaskInTodayView(dueTodayTask, today, 'manualOnly')).toBe(false)
    expect(isTaskInTodayView(overdueTask, today, 'manualOnly')).toBe(false)
    expect(isTaskInTodayView(futureTask, today, 'manualOnly')).toBe(false)
  })
})
