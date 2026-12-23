import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMemoryStorage } from '@/features/sync'
import { GUEST_PARTITION, useTodoStore } from '../store'

describe('completed task cleanup in todo store', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('previews and executes local guest cleanup using completedDateTime with updatedAt fallback', async () => {
    const storage = createMemoryStorage()
    const store = useTodoStore()
    store.configureDeps({
      storage,
      getAuthSnapshot: () => ({ status: 'guest', uid: null }),
      isOnline: () => false,
    })

    const oldIso = '2025-01-01T00:00:00.000Z'
    const recentIso = new Date().toISOString()

    await storage.putRecords(GUEST_PARTITION, [
      {
        id: '10000000-0000-4000-8000-000000000001',
        kind: 'task',
        version: 1,
        value: {
          title: '旧已完成-无时区',
          status: 'completed',
          completedDateTime: { dateTime: '2025-01-01T00:00:00', timeZone: 'UTC' },
        },
        updatedAt: recentIso,
        deletedAt: null,
      },
      {
        id: '10000000-0000-4000-8000-000000000002',
        kind: 'task',
        version: 1,
        value: {
          title: '旧已完成-非法时间回退',
          status: 'completed',
          completedDateTime: { dateTime: 'bad-dt', timeZone: 'UTC' },
        },
        updatedAt: oldIso,
        deletedAt: null,
      },
      {
        id: '10000000-0000-4000-8000-000000000003',
        kind: 'task',
        version: 1,
        value: {
          title: '近期已完成',
          status: 'completed',
          completedDateTime: { dateTime: recentIso, timeZone: 'UTC' },
        },
        updatedAt: recentIso,
        deletedAt: null,
      },
      {
        id: '10000000-0000-4000-8000-000000000004',
        kind: 'task',
        version: 1,
        value: { title: '未完成', status: 'notStarted' },
        updatedAt: oldIso,
        deletedAt: null,
      },
    ])
    await store.switchPartition(GUEST_PARTITION)

    const preview90 = await store.previewCompletedCleanup('older_than_days', 90)
    expect(preview90).toEqual({
      matchedCount: 1,
      deletedCount: 0,
      affectedAttachmentCount: 0,
      isCloud: false,
    })

    const exec90 = await store.executeCompletedCleanup('older_than_days', 90)
    expect(exec90.deletedCount).toBe(1)
    expect(store.tasks.filter(t => t.value.status === 'completed').map(t => t.id)).toEqual([
      '10000000-0000-4000-8000-000000000003',
      '10000000-0000-4000-8000-000000000002',
    ])
    expect(store.tasks.filter(t => t.value.status !== 'completed').map(t => t.id)).toEqual(['10000000-0000-4000-8000-000000000004'])

    const execAll = await store.executeCompletedCleanup('all', null)
    expect(execAll.deletedCount).toBe(2)
    expect(store.tasks.map(t => t.id)).toEqual(['10000000-0000-4000-8000-000000000004'])
  })

  it('loops cloud cleanup batches until hasMore is false', async () => {
    const storage = createMemoryStorage()
    const calls: Array<{ dryRun?: boolean, limit?: number, mode: string }> = []
    const cleanupMock = vi.fn(async (body: { mode: 'older_than_days' | 'all', olderThanDays?: number | null, dryRun?: boolean, limit?: number }) => {
      calls.push({ mode: body.mode, dryRun: body.dryRun, limit: body.limit })
      if (body.dryRun) {
        return {
          mode: body.mode,
          olderThanDays: body.olderThanDays ?? null,
          cutoffIso: null,
          dryRun: true,
          matchedCount: 250,
          deletedCount: 0,
          remainingCount: 250,
          hasMore: false,
          affectedAttachmentCount: 3,
          cursor: '10',
          usage: { activeTasks: 10, totalLiveTasks: 260, totalLiveLists: 1 },
        }
      }
      if (calls.filter(c => !c.dryRun).length === 1) {
        return {
          mode: body.mode,
          olderThanDays: body.olderThanDays ?? null,
          cutoffIso: null,
          dryRun: false,
          matchedCount: 250,
          deletedCount: 200,
          remainingCount: 50,
          hasMore: true,
          affectedAttachmentCount: 2,
          cursor: '210',
          usage: { activeTasks: 10, totalLiveTasks: 60, totalLiveLists: 1 },
        }
      }
      return {
        mode: body.mode,
        olderThanDays: body.olderThanDays ?? null,
        cutoffIso: null,
        dryRun: false,
        matchedCount: 50,
        deletedCount: 50,
        remainingCount: 0,
        hasMore: false,
        affectedAttachmentCount: 1,
        cursor: '260',
        usage: { activeTasks: 10, totalLiveTasks: 10, totalLiveLists: 1 },
      }
    })

    const store = useTodoStore()
    store.configureDeps({
      storage,
      cleanupCompletedTasks: cleanupMock,
      syncEngine: {
        sync: vi.fn(async () => ({
          status: 'synced' as const,
          pulledCount: 0,
          pushedCount: 0,
          conflicts: [],
          notices: [],
        })),
      } as unknown as Parameters<typeof store.configureDeps>[0]['syncEngine'],
      getAuthSnapshot: () => ({ status: 'authenticated', uid: 'uid-cloud', sessionId: 'sess-1' }),
      isOnline: () => true,
    })
    await store.switchPartition('uid-cloud')

    const preview = await store.previewCompletedCleanup('all', null)
    expect(preview).toEqual({
      matchedCount: 250,
      deletedCount: 0,
      affectedAttachmentCount: 3,
      isCloud: true,
    })

    const result = await store.executeCompletedCleanup('all', null)
    expect(result).toEqual({
      matchedCount: 250,
      deletedCount: 250,
      affectedAttachmentCount: 3,
      isCloud: true,
    })
    expect(calls.filter(c => !c.dryRun)).toHaveLength(2)
  })
})
