import { describe, expect, it } from 'vitest'
import {
  addDaysToKey,
  diffDateKeys,
  formatCustomDueDateLabel,
  formatDueDateMeta,
  formatRelativeTimestamp,
  getNextMondayKey,
} from '../date-utils'

describe('date-utils', () => {
  it('adds days and calculates next Monday accurately across month boundaries', () => {
    expect(addDaysToKey('2026-11-30', 1)).toBe('2026-12-01')
    expect(addDaysToKey('2026-12-01', -2)).toBe('2026-11-29')
    // 2026-12-01 is Tuesday -> next Monday is 2026-12-07
    expect(getNextMondayKey('2026-12-01')).toBe('2026-12-07')
    // 2026-12-06 is Sunday -> next Monday is 2026-12-07
    expect(getNextMondayKey('2026-12-06')).toBe('2026-12-07')
    // 2026-12-07 is Monday -> next Monday is 2026-12-14
    expect(getNextMondayKey('2026-12-07')).toBe('2026-12-14')
  })

  it('computes day differences and humanized due date metadata', () => {
    const today = '2026-12-01'
    expect(diffDateKeys('2026-12-01', today)).toBe(0)
    expect(diffDateKeys('2026-11-29', today)).toBe(-2)

    expect(formatDueDateMeta('2026-11-28', today)).toEqual({
      label: '逾期 3 天',
      tone: 'overdue',
      bucket: 'overdue',
    })
    expect(formatDueDateMeta('2026-11-30', today)).toEqual({
      label: '昨天',
      tone: 'overdue',
      bucket: 'overdue',
    })
    expect(formatDueDateMeta('2026-12-01', today)).toEqual({
      label: '今天',
      tone: 'today',
      bucket: 'today',
    })
    expect(formatDueDateMeta('2026-12-02', today)).toEqual({
      label: '明天',
      tone: 'tomorrow',
      bucket: 'tomorrow',
    })
    expect(formatDueDateMeta('2026-12-03', today)).toEqual({
      label: '后天',
      tone: 'upcoming',
      bucket: 'later',
    })
    const later = formatDueDateMeta('2026-12-10', today)
    expect(later.tone).toBe('upcoming')
    expect(later.bucket).toBe('later')
    expect(later.label).toContain('12')
  })

  it('formats relative timestamps cleanly', () => {
    const now = Date.UTC(2026, 11, 1, 12, 0, 0)
    expect(formatRelativeTimestamp(now - 20_000, now).label).toBe('刚刚')
    expect(formatRelativeTimestamp(now - 5 * 60_000, now).label).toBe('5 分钟前')
    expect(formatRelativeTimestamp('invalid', now).label).toBe('未知时间')
  })

  it('formats custom due date labels for same-year and cross-year dates', () => {
    expect(formatCustomDueDateLabel('2026-12-05', '2026-12-01')).toBe('12月5日 周六')
    expect(formatCustomDueDateLabel('2027-01-05', '2026-12-01')).toBe('2027年1月5日')
  })
})
