import { describe, expect, it } from 'vitest'
import {
  appendNote,
  assertPersonalListPayloadLimit,
  assertPersonalTaskPayloadLimit,
  assertSharedTaskPayloadLimit,
  buildSafeAttachmentFilename,
  extractDueDateKey,
  formatLocalDateKey,
  MAX_PERSONAL_VALUE_BYTES,
  MAX_SHARED_TASK_VALUE_BYTES,
  measurePgJsonbTextBytes,
  mergeLinkedResources,
  normalizePersonalTags,
  normalizeTag,
  normalizeTags,
  parseDueBeforeFilter,
  parsePersonalTaskAttachments,
  parseTaskDueTimestampMs,
  parseTaskSortField,
  parseUpdatedSinceMs,
  validateDateKey,
  validateListTitle,
  validateLoopbackRedirectUri,
  validateStepDisplayName,
} from '../validation.js'

describe('validation', () => {
  it('normalizes tags matching server rules (NFC, strip #/＃, preserve consecutive spaces, case-insensitive dedupe)', () => {
    expect(normalizeTag('#saier')).toBe('saier')
    expect(normalizeTag('＃Saier')).toBe('Saier')
    expect(normalizeTag('  ##foo\tbar  ')).toBe('foo bar')
    expect(normalizeTag('Foo  Bar')).toBe('Foo  Bar')
    expect(normalizeTags(['#saier', 'SAIER', '＃UI 设计', 'ui 设计'])).toEqual(['saier', 'UI 设计'])
    expect(normalizeTags(['Foo Bar', 'Foo  Bar'])).toEqual(['Foo Bar', 'Foo  Bar'])
    expect(() => normalizeTag('#')).toThrow()
    expect(() => normalizeTag('a\0b')).toThrow()
    expect(() => normalizeTags(Array.from({ length: 11 }, (_, i) => `t${i}`))).toThrow()
  })

  it('validates loopback redirect URIs strictly', () => {
    expect(validateLoopbackRedirectUri('http://127.0.0.1:43821/oauth/callback').port).toBe('43821')
    expect(validateLoopbackRedirectUri('http://localhost:43821/oauth/callback').hostname).toBe('localhost')
    expect(validateLoopbackRedirectUri('http://[::1]:43821/oauth/callback').hostname).toBe('[::1]')
    expect(() => validateLoopbackRedirectUri('https://127.0.0.1:43821/oauth/callback')).toThrow()
    expect(() => validateLoopbackRedirectUri('http://127.0.0.1/oauth/callback')).toThrow()
    expect(() => validateLoopbackRedirectUri('http://127.0.0.1:0/oauth/callback')).toThrow()
    expect(() => validateLoopbackRedirectUri('http://evil.example:43821/oauth/callback')).toThrow()
    expect(() => validateLoopbackRedirectUri('http://user:pass@127.0.0.1:43821/oauth/callback')).toThrow()
    expect(() => validateLoopbackRedirectUri('http://127.0.0.1:43821/oauth/callback#frag')).toThrow()
  })

  it('validates and deduplicates http/https linked resources', () => {
    const merged = mergeLinkedResources(
      [
        { id: '1', webUrl: 'https://example.com', displayName: 'A' },
      ],
      [
        { webUrl: 'https://example.com/', displayName: 'Ignored' },
        { webUrl: 'https://example.com/b', displayName: 'B' },
      ],
    )
    expect(merged).toHaveLength(2)
    expect(merged[0].displayName).toBe('A')
    expect(merged[1].displayName).toBe('B')
    expect(() => mergeLinkedResources([], [
      { webUrl: 'javascript:alert(1)' },
    ])).toThrow()
    const longTitle = 'a'.repeat(230)
    expect(mergeLinkedResources([], [
      { webUrl: 'https://example.com/long', displayName: longTitle },
    ])[0].displayName).toBe(longTitle)
    expect(() => mergeLinkedResources([], [
      {
        webUrl: 'https://example.com/too-long',
        displayName: 'a'.repeat(257),
      },
    ])).toThrow()
  })

  it('appends notes safely and idempotently without overwriting existing content', () => {
    const first = appendNote(undefined, '协作者原话')
    expect(first.content).toBe('协作者原话')
    const second = appendNote(first, '验收说明：请打开导出面板试用')
    expect(second.content).toBe('协作者原话\n\n验收说明：请打开导出面板试用')
    const third = appendNote(second, '验收说明：请打开导出面板试用')
    expect(third.content).toBe(second.content)
  })

  it('enforces 32 KiB limit using PostgreSQL jsonb::text byte measurement', () => {
    const borderline = {
      title: 't',
      status: 'notStarted' as const,
      checklistItems: Array.from({ length: 90 }, (_, i) => ({
        id: `s${i}`,
        displayName: 'x'.repeat(300),
        isChecked: false,
      })),
    }
    expect(measurePgJsonbTextBytes(borderline)).toBeGreaterThan(new TextEncoder().encode(JSON.stringify(borderline)).byteLength)
    const oversized = {
      title: 't',
      status: 'notStarted' as const,
      body: {
        content: 'a'.repeat(19_000),
        contentType: 'text' as const,
      },
      checklistItems: Array.from({ length: 60 }, (_, i) => ({
        id: `s${i}`,
        displayName: 'y'.repeat(300),
        isChecked: false,
      })),
    }
    expect(measurePgJsonbTextBytes(oversized)).toBeGreaterThan(MAX_SHARED_TASK_VALUE_BYTES)
    expect(() => assertSharedTaskPayloadLimit(oversized)).toThrow(/32 KiB/)
  })

  it('validates personal list/task titles, string bodies, links without webUrl, and 64 KiB payload limits', () => {
    expect(validateListTitle('  工作清单  ', 'personal')).toBe('工作清单')
    expect(() => validateListTitle('', 'personal')).toThrow()
    expect(() => validateListTitle('a'.repeat(201), 'shared')).toThrow()
    expect(validateListTitle('a'.repeat(201), 'personal')).toHaveLength(201)
    expect(() => validateListTitle('a'.repeat(513), 'personal')).toThrow()

    expect(normalizePersonalTags(['#工作', '工作', '学习'])).toEqual(['工作', '学习'])

    // Handles legacy string body safely
    expect(appendNote('旧文本备注', '补充')).toEqual({
      content: '旧文本备注\n\n补充',
      contentType: 'text',
    })

    // Handles Microsoft-imported linked resources without webUrl
    const merged = mergeLinkedResources(
      [
        { id: 'ext-1', displayName: 'Outlook 邮件' },
      ],
      [
        { webUrl: 'https://example.com/pr', displayName: 'PR' },
      ],
    )
    expect(merged).toHaveLength(2)
    expect(merged[0].displayName).toBe('Outlook 邮件')

    expect(() => assertPersonalListPayloadLimit({
      title: '清单',
      group: { id: 'g1', name: '分组' },
    })).not.toThrow()
    expect(() => assertPersonalTaskPayloadLimit({
      title: '个人任务',
      status: 'notStarted',
      body: 'a'.repeat(MAX_PERSONAL_VALUE_BYTES),
    })).toThrow(/64 KiB/)
  })

  it('validates date keys, relative time filters, due cutoffs, and sort fields', () => {
    const now = new Date(2026, 11, 28, 13, 0, 0, 0)
    expect(formatLocalDateKey(now)).toBe('2026-12-28')
    expect(validateDateKey('2026-12-28')).toBe('2026-12-28')
    expect(() => validateDateKey('2026-02-31')).toThrow(/日历日期/)
    expect(() => validateDateKey('2026/12/28')).toThrow(/YYYY-MM-DD/)

    expect(parseDueBeforeFilter('2026-12-28')).toEqual({ dateKey: '2026-12-28' })
    expect(parseDueBeforeFilter('today', now)).toEqual({ dateKey: '2026-12-28' })
    expect(parseDueBeforeFilter('2026-12-28T12:00:00.000Z')).toEqual({
      timestampMs: Date.parse('2026-12-28T12:00:00.000Z'),
    })
    expect(() => parseDueBeforeFilter('not-a-date', now)).toThrow()

    expect(parseTaskDueTimestampMs('2026-12-28')).toBe(new Date(2026, 11, 28, 0, 0, 0, 0).getTime())
    expect(parseTaskDueTimestampMs('2026-02-30')).toBeNull()
    expect(parseTaskDueTimestampMs(undefined)).toBeNull()

    expect(parseUpdatedSinceMs('today', now)).toBe(new Date(2026, 11, 28, 0, 0, 0, 0).getTime())
    expect(parseUpdatedSinceMs('30m', now)).toBe(now.getTime() - 30 * 60_000)
    expect(parseUpdatedSinceMs('24h', now)).toBe(now.getTime() - 24 * 3_600_000)
    expect(parseUpdatedSinceMs('7d', now)).toBe(now.getTime() - 7 * 86_400_000)
    expect(parseUpdatedSinceMs('2w', now)).toBe(now.getTime() - 14 * 86_400_000)
    expect(parseUpdatedSinceMs('2026-12-01', now)).toBe(new Date(2026, 11, 1, 0, 0, 0, 0).getTime())
    expect(() => parseUpdatedSinceMs('0d', now)).toThrow()
    expect(() => parseUpdatedSinceMs('yesterday', now)).toThrow()

    expect(parseTaskSortField('updated')).toBe('updated')
    expect(parseTaskSortField('IMPORTANCE')).toBe('importance')
    expect(() => parseTaskSortField('random')).toThrow()
  })

  it('normalizes calendar due dates, validates attachment metadata, and sanitizes filenames', () => {
    expect(extractDueDateKey('2026-12-29T00:00:00.000Z')).toBe('2026-12-29')
    expect(extractDueDateKey('2026-12-29T00:00:00')).toBe('2026-12-29')
    expect(extractDueDateKey('2026-02-30')).toBeNull()
    expect(parseDueBeforeFilter('2026-12-28')).toEqual({ dateKey: '2026-12-28' })
    expect(parseDueBeforeFilter('today', new Date(2026, 11, 28))).toEqual({ dateKey: '2026-12-28' })
    expect(parseDueBeforeFilter('2026-12-28T12:00:00.000Z')).toEqual({
      timestampMs: Date.parse('2026-12-28T12:00:00.000Z'),
    })

    expect(() => validateStepDisplayName('   ')).toThrow()
    expect(validateStepDisplayName('  完成验证  ')).toBe('完成验证')

    const validSha = 'a'.repeat(64)
    const parsed = parsePersonalTaskAttachments([
      {
        id: 'att_12345678',
        name: 'shot.png',
        contentType: 'image/png',
        size: 123,
        sha256: validSha,
        width: 100,
        height: 200,
      },
      {
        id: 'att_missing_sha',
        name: 'bad.png',
        contentType: 'image/png',
        size: 123,
      },
      {
        id: 'bad',
        name: 'short.png',
        contentType: 'image/png',
        size: 10,
        sha256: validSha,
      },
    ])
    expect(parsed).toHaveLength(1)
    expect(parsed[0].id).toBe('att_12345678')

    const f1 = buildSafeAttachmentFilename('att_1234aaaa', '../evil/a\\b.png')
    const f2 = buildSafeAttachmentFilename('att_1234bbbb', '../evil/a\\b.png')
    expect(f1).not.toBe(f2)
    expect(f1).toContain('att_1234aaaa-')
    expect(f1).not.toContain('..')
    expect(f1).not.toContain('/')
    expect(f1).not.toContain('\\')

    const longCjk = buildSafeAttachmentFilename('att_1234567890abcdef123456', `${'测试截图'.repeat(40)}.png`)
    expect(new TextEncoder().encode(longCjk).byteLength).toBeLessThanOrEqual(255)
    expect(longCjk.endsWith('.png')).toBe(true)

    expect(parseTaskDueTimestampMs('2026-12-28T09:00:00', 'UTC')).toBe(Date.parse('2026-12-28T09:00:00Z'))
    expect(parseTaskDueTimestampMs('2026-12-28T09:00:00', 'Asia/Shanghai')).toBe(Date.parse('2026-12-28T01:00:00Z'))
  })
})
