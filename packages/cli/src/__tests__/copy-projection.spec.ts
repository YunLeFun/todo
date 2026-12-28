import type { PersonalTaskRecord } from '../types.js'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildSharedCopyTitle, projectPersonalTasksForSharedCopy } from '../copy-projection.js'

interface FixtureCase {
  name: string
  includeCompleted: boolean
  input: Array<Record<string, unknown>>
  expectedStatuses?: string[]
  expectedDueDateTimes?: Array<{ dateTime: string, timeZone?: string } | null>
  expectedCompletedSkipped?: number
  expectedBodyLength?: number
  expectedBodyEndsWithEllipsis?: boolean
  expectedOversizedTrimmed?: number
  expectedCounts?: Record<string, number>
  expectedTagCount?: number
  expectedLinkCount?: number
  expectedChecklistCount?: number
}

function toPersonalTask(raw: Record<string, unknown>): PersonalTaskRecord {
  return {
    id: String(raw.id),
    kind: 'task',
    version: 1,
    updatedAt: '2026-12-24T00:00:00.000Z',
    deletedAt: null,
    value: {
      title: String(raw.title),
      status: raw.status as NonNullable<PersonalTaskRecord['value']>['status'],
      ...(raw.importance
        ? { importance: raw.importance as NonNullable<PersonalTaskRecord['value']>['importance'] }
        : {}),
      ...(raw.dueDateTime
        ? { dueDateTime: raw.dueDateTime as NonNullable<PersonalTaskRecord['value']>['dueDateTime'] }
        : {}),
      ...(raw.body
        ? { body: raw.body as NonNullable<PersonalTaskRecord['value']>['body'] }
        : {}),
      ...(raw.bodyRepeatChar && raw.bodyRepeatCount
        ? {
            body: {
              content: String(raw.bodyRepeatChar).repeat(Number(raw.bodyRepeatCount)),
              contentType: 'text' as const,
            },
          }
        : {}),
      ...(raw.attachments
        ? { attachments: raw.attachments as unknown[] }
        : {}),
      ...(raw.recurrence
        ? { recurrence: raw.recurrence as Record<string, unknown> }
        : {}),
      ...(raw.isReminderOn !== undefined
        ? {
            isReminderOn: Boolean(raw.isReminderOn),
          }
        : {}),
      ...(raw.reminderDateTime
        ? { reminderDateTime: raw.reminderDateTime as NonNullable<PersonalTaskRecord['value']>['reminderDateTime'] }
        : {}),
      ...(raw.myDayDate
        ? {
            myDayDate: String(raw.myDayDate),
          }
        : {}),
      ...(raw.checklistItems
        ? { checklistItems: raw.checklistItems as NonNullable<PersonalTaskRecord['value']>['checklistItems'] }
        : {}),
      ...(raw.linkedResources
        ? { linkedResources: raw.linkedResources as NonNullable<PersonalTaskRecord['value']>['linkedResources'] }
        : {}),
      ...(raw.tags
        ? { tags: raw.tags as string[] }
        : {}),
    },
  }
}

describe('copy-projection', () => {
  it('builds Unicode-safe shared copy titles within 200 code points', () => {
    expect(buildSharedCopyTitle('项目 A')).toBe('项目 A（共享）')
    const longTitle = buildSharedCopyTitle('你'.repeat(250))
    expect(Array.from(longTitle).length).toBe(200)
    expect(longTitle.endsWith('（共享）')).toBe(true)
  })

  it('matches canonical cross-client copy-projection fixtures', () => {
    const fixturePath = resolve(process.cwd(), '../../shared/shared-copy-projection-fixtures.json')
    const fixtures = JSON.parse(readFileSync(fixturePath, 'utf8')) as { cases: FixtureCase[] }

    for (const tc of fixtures.cases) {
      const res = projectPersonalTasksForSharedCopy(
        tc.input.map(toPersonalTask),
        { includeCompleted: tc.includeCompleted, copySeed: 'seed-1' },
      )
      if (tc.expectedStatuses)
        expect(res.projectedTasks.map(t => t.value.status), tc.name).toEqual(tc.expectedStatuses)
      if (tc.expectedDueDateTimes)
        expect(res.projectedTasks.map(t => t.value.dueDateTime ?? null), tc.name).toEqual(tc.expectedDueDateTimes)
      if (tc.expectedCompletedSkipped !== undefined)
        expect(res.omittedSummary.completedSkipped, tc.name).toBe(tc.expectedCompletedSkipped)
      if (tc.expectedBodyLength !== undefined) {
        const content = res.projectedTasks[0].value.body?.content ?? ''
        expect(Array.from(content).length, tc.name).toBe(tc.expectedBodyLength)
        if (tc.expectedBodyEndsWithEllipsis)
          expect(content.endsWith('…'), tc.name).toBe(true)
      }
      if (tc.expectedOversizedTrimmed !== undefined)
        expect(res.omittedSummary.oversizedTrimmed, tc.name).toBe(tc.expectedOversizedTrimmed)
      if (tc.expectedCounts) {
        for (const [k, v] of Object.entries(tc.expectedCounts))
          expect(res.omittedSummary[k as keyof typeof res.omittedSummary], `${tc.name}.${k}`).toBe(v)
      }
      if (tc.expectedTagCount !== undefined)
        expect(res.projectedTasks[0].value.tags?.length, tc.name).toBe(tc.expectedTagCount)
      if (tc.expectedLinkCount !== undefined)
        expect(res.projectedTasks[0].value.linkedResources?.length, tc.name).toBe(tc.expectedLinkCount)
      if (tc.expectedChecklistCount !== undefined)
        expect(res.projectedTasks[0].value.checklistItems?.length, tc.name).toBe(tc.expectedChecklistCount)
    }

    // Deterministic IDs when copySeed is supplied
    const a = projectPersonalTasksForSharedCopy(fixtures.cases[0].input.map(toPersonalTask), { copySeed: 'list-abc' })
    const b = projectPersonalTasksForSharedCopy(fixtures.cases[0].input.map(toPersonalTask), { copySeed: 'list-abc' })
    expect(a.projectedTasks.map(t => [t.taskId, t.mutationId])).toEqual(
      b.projectedTasks.map(t => [t.taskId, t.mutationId]),
    )
  })

  it('counts additionalReminders-only tasks under remindersStripped', () => {
    const res = projectPersonalTasksForSharedCopy([
      {
        id: '11111111-1111-4111-8111-111111111111',
        kind: 'task',
        version: 1,
        updatedAt: '2026-12-28T00:00:00.000Z',
        deletedAt: null,
        value: {
          title: '仅附加提醒',
          status: 'notStarted',
          additionalReminders: [
            { id: 'rem-1', dateTime: '2027-01-14T18:30:00+08:00', timeZone: 'Asia/Shanghai' },
          ],
        },
      },
    ])
    expect(res.omittedSummary.remindersStripped).toBe(1)
  })
})
