import type { SharedApiClient } from '../api-client'
import type { SharedListSnapshot, SharedListSummary, SharedTaskRecord } from '../types'
import type { TodoTaskItem } from '@/features/todos/store'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_API_ORIGIN, DEFAULT_AUTH_ORIGIN, DEFAULT_CLIENT_ID, DEFAULT_RESOURCE, TODO_SCOPES } from '@/config/env'
import { useTodoStore } from '@/features/todos/store'
import { SharedApiError } from '../api-client'
import { projectPersonalTasksForSharedCopy } from '../copy-projection'
import { capturePendingInviteFromWindow, clearPendingInvite, PENDING_INVITE_TTL_MS, readPendingInvite } from '../pending-invite'
import { useSharedListsStore } from '../store'

function makeTestConfig(apiOrigin = DEFAULT_API_ORIGIN) {
  return {
    authOrigin: DEFAULT_AUTH_ORIGIN,
    apiOrigin,
    clientId: DEFAULT_CLIENT_ID,
    resource: DEFAULT_RESOURCE,
    scopes: TODO_SCOPES,
  }
}

function createMemorySessionStorage(): Storage {
  const map = new Map<string, string>()
  return {
    get length() {
      return map.size
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => [
      ...map.keys(),
    ][index] ?? null,
    removeItem: (key: string) => {
      map.delete(key)
    },
    setItem: (key: string, value: string) => {
      map.set(key, value)
    },
  }
}

describe('pending-invite fragment capture & scrubbing', () => {
  it('captures #token=... from /join, scrubs URL preserving history.state, respects 15m TTL & deployment scope', () => {
    const storage = createMemorySessionStorage()
    const config = makeTestConfig()
    const replaceState = vi.fn()
    const existingState = { from: 'initial' }
    const fakeWindow = {
      location: {
        pathname: '/join',
        hash: '#token=AbCdEfGhIjKlMnOpQrStUvWxYz1234',
        search: '',
      } as Location,
      history: {
        state: existingState,
        replaceState,
      } as unknown as History,
      sessionStorage: storage,
    }

    const now = 1_700_000_000_000
    const captured = capturePendingInviteFromWindow(config, fakeWindow, now)
    expect(captured?.token).toBe('AbCdEfGhIjKlMnOpQrStUvWxYz1234')
    expect(replaceState).toHaveBeenCalledWith(existingState, '', '/join')

    expect(readPendingInvite(config, storage, now + 1000)?.token).toBe('AbCdEfGhIjKlMnOpQrStUvWxYz1234')
    expect(readPendingInvite(makeTestConfig('https://other.example.com'), storage, now + 1000)).toBeNull()
    expect(readPendingInvite(config, storage, now + PENDING_INVITE_TTL_MS + 1)).toBeNull()

    clearPendingInvite(config, storage)
    expect(readPendingInvite(config, storage, now)).toBeNull()

    // Query or path tokens must NOT be accepted (fragment only)
    const legacyPathWindow = {
      location: {
        pathname: '/join/AbCdEfGhIjKlMnOpQrStUvWxYz1234',
        hash: '',
        search: '',
      } as Location,
      history: {
        state: null,
        replaceState: vi.fn(),
      } as unknown as History,
      sessionStorage: storage,
    }
    expect(capturePendingInviteFromWindow(config, legacyPathWindow, now)).toBeNull()

    const queryTokenWindow = {
      location: {
        pathname: '/join',
        hash: '',
        search: '?token=AbCdEfGhIjKlMnOpQrStUvWxYz1234',
      } as Location,
      history: {
        state: null,
        replaceState: vi.fn(),
      } as unknown as History,
      sessionStorage: storage,
    }
    expect(capturePendingInviteFromWindow(config, queryTokenWindow, now)).toBeNull()
  })
})

describe('projectPersonalTasksForSharedCopy', () => {
  it('strips HTML, generates checklist IDs, drops personal-only fields & invalid links', () => {
    const tasks: TodoTaskItem[] = [
      {
        id: 'task-1',
        version: 1,
        updatedAt: '2026-12-14T00:00:00Z',
        value: {
          title: '整理官网文案',
          status: 'inProgress',
          importance: 'high',
          myDayDate: '2026-12-14',
          sortOrder: 42,
          isReminderOn: true,
          reminderDateTime: { dateTime: '2026-12-14T10:00:00' },
          recurrence: {
            pattern: { type: 'daily', interval: 1 },
          },
          attachments: [
            {
              id: 'att-1',
              name: 'a.png',
              contentType: 'image/png',
              size: 100,
              sha256: 'a'.repeat(64),
            },
          ],
          body: { content: '<p>第一行<br>第二行</p>', contentType: 'html' },
          checklistItems: [
            { displayName: '核对价格', isChecked: false },
          ],
          linkedResources: [
            { webUrl: 'https://yunle.fun', displayName: '官网' },
            { webUrl: 'javascript:alert(1)', displayName: 'bad' },
          ],
        },
      },
      {
        id: 'task-2',
        version: 1,
        updatedAt: '2026-12-14T00:00:00Z',
        value: {
          title: '已完成历史任务',
          status: 'completed',
        },
      },
    ]

    const result = projectPersonalTasksForSharedCopy(tasks, { includeCompleted: false })
    expect(result.projectedTasks).toHaveLength(1)
    expect(result.omittedSummary.completedSkipped).toBe(1)
    expect(result.omittedSummary.htmlNotesConverted).toBe(1)
    expect(result.omittedSummary.attachmentsStripped).toBe(1)
    expect(result.omittedSummary.recurrenceStripped).toBe(1)
    expect(result.omittedSummary.remindersStripped).toBe(1)
    expect(result.omittedSummary.myDayStripped).toBe(1)
    expect(result.omittedSummary.invalidLinksDropped).toBe(1)

    const projected = result.projectedTasks[0]!
    expect(projected.body).toEqual({ content: '第一行\n第二行', contentType: 'text' })
    expect(projected.checklistItems?.[0]?.id).toBeTruthy()
    expect(projected.linkedResources).toEqual([
      { webUrl: 'https://yunle.fun', displayName: '官网' },
    ])
    expect((projected as unknown as Record<string, unknown>).myDayDate).toBeUndefined()
    expect((projected as unknown as Record<string, unknown>).attachments).toBeUndefined()
  })

  it('deduplicates colliding checklist IDs and enforces 32 KiB server payload budget', () => {
    const cjkNote = '这是一段超长中文备注内容用于测试字节限制。'.repeat(700) // ~14,700 chars > 32 KiB UTF-8
    const tasks: TodoTaskItem[] = [
      {
        id: 'dup-and-cjk',
        version: 1,
        updatedAt: '2026-12-14T00:00:00Z',
        value: {
          title: '大载荷待办',
          status: 'notStarted',
          body: { content: cjkNote, contentType: 'text' },
          checklistItems: [
            { id: 'same-id', displayName: '第一步', isChecked: false },
            { id: ' same-id ', displayName: '第二步', isChecked: true },
          ],
        },
      },
    ]

    const result = projectPersonalTasksForSharedCopy(tasks)
    expect(result.projectedTasks).toHaveLength(1)
    expect(result.omittedSummary.oversizedTrimmed).toBe(1)
    const stepIds = result.projectedTasks[0]!.checklistItems?.map(s => s.id) ?? []
    expect(new Set(stepIds).size).toBe(2)
    expect(new TextEncoder().encode(JSON.stringify(result.projectedTasks[0]!)).byteLength).toBeLessThanOrEqual(32 * 1024)
  })

  it('keeps 100-item checklist tasks that pass PostgreSQL JSONB 32 KiB limit (does not falsely skip)', () => {
    const items = Array.from({ length: 100 }, (_, i) => ({
      id: `step-${String(i).padStart(3, '0')}`,
      displayName: 'A'.repeat(235),
      isChecked: false,
    }))
    const tasks: TodoTaskItem[] = [
      {
        id: 'hundred-steps',
        version: 1,
        updatedAt: '2026-12-14T00:00:00Z',
        value: {
          title: '100 Subtasks Task',
          status: 'notStarted',
          checklistItems: items,
        },
      },
    ]
    const result = projectPersonalTasksForSharedCopy(tasks)
    expect(result.projectedTasks).toHaveLength(1)
    expect(result.omittedSummary.oversizedSkipped).toBe(0)
  })

  it('projects, normalizes, deduplicates after truncation, and drops categories as last-resort 32 KiB fallback', () => {
    const repeatedLongA = `${'甲'.repeat(32)}一`
    const repeatedLongB = `${'甲'.repeat(32)}二`
    const tasks: TodoTaskItem[] = [
      {
        id: 'cats-proj',
        version: 1,
        updatedAt: '2026-12-14T00:00:00Z',
        value: {
          title: '带多标签任务',
          status: 'notStarted',
          categories: [
            '＃ #Work',
            'work',
            repeatedLongA,
            repeatedLongB,
            ...Array.from({ length: 12 }, (_, i) => `tag-${i}`),
          ],
        },
      },
      {
        id: 'cats-fallback',
        version: 1,
        updatedAt: '2026-12-14T00:00:00Z',
        value: {
          title: '极限载荷待办',
          status: 'notStarted',
          categories: Array.from({ length: 10 }, (_, i) => `fallback-${i}-${'x'.repeat(20)}`),
          checklistItems: Array.from({ length: 100 }, (_, i) => ({
            id: `s-${String(i).padStart(3, '0')}`,
            displayName: 'B'.repeat(268),
            isChecked: false,
          })),
        },
      },
    ]

    const res = projectPersonalTasksForSharedCopy(tasks)
    expect(res.projectedTasks).toHaveLength(2)
    expect(res.omittedSummary.categoriesTrimmed).toBeGreaterThanOrEqual(1)
    expect(res.projectedTasks[0]!.categories).toHaveLength(10)
    expect(res.projectedTasks[0]!.categories![0]).toBe('Work')
    expect(res.projectedTasks[0]!.categories![1]).toBe('甲'.repeat(32))
    // repeatedLongB collided with repeatedLongA after 32-char truncation, so tag-0 was kept instead of duplicate
    expect(res.projectedTasks[0]!.categories![2]).toBe('tag-0')
    expect(res.projectedTasks[1]!.categories).toBeUndefined()
  })
})

describe('useSharedListsStore', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('reconciles inventory removal, guards snapshotRevision from single-task mutations, handles 409 conflicts, and discards late responses after logout', async () => {
    const listId = '11111111-1111-4111-8111-111111111111'
    const taskId = '22222222-2222-4222-8222-222222222222'
    const m1 = '33333333-3333-4333-8333-333333333331'

    let currentAuth = { status: 'authenticated' as const, uid: 'u-1', sessionId: 's-1' } as ReturnType<typeof import('@/features/auth').sharedTokenManager.getSnapshot>
    const summary: SharedListSummary = {
      id: listId,
      title: 'Project X',
      ownerUid: 'u-1',
      role: 'owner',
      membershipInstanceId: m1,
      listRevision: '5',
      activeTaskCount: 1,
      completedTaskCount: 0,
      memberCount: 2,
      membersPreview: [],
      updatedAt: '2026-12-14T00:00:00Z',
    }
    const task: SharedTaskRecord = {
      id: taskId,
      version: 1,
      value: { title: 'Initial', status: 'notStarted' },
      createdByUid: 'u-1',
      updatedByUid: 'u-1',
      completedByUid: null,
      completedAt: null,
      createdAt: '2026-12-14T00:00:00Z',
      updatedAt: '2026-12-14T00:00:00Z',
      deletedAt: null,
    }
    const snapshot: SharedListSnapshot = {
      list: {
        id: listId,
        title: 'Project X',
        ownerUid: 'u-1',
        role: 'owner',
        membershipInstanceId: m1,
        listRevision: '5',
        updatedAt: '2026-12-14T00:00:00Z',
      },
      members: [],
      tasks: [task],
    }

    const listSharedLists = vi.fn<SharedApiClient['listSharedLists']>(async () => [summary])
    const getSnapshot = vi.fn<SharedApiClient['getSnapshot']>(async () => ({ status: 'ok' as const, snapshot }))
    const mutateTask = vi.fn<SharedApiClient['mutateTask']>(async () => ({
      task: {
        ...task,
        version: 2,
        value: { title: 'Updated', status: 'notStarted' },
      },
      listRevision: '7',
    }))

    const apiClient = {
      upsertProfile: vi.fn(),
      listSharedLists,
      createSharedList: vi.fn(),
      renameSharedList: vi.fn(),
      deleteSharedList: vi.fn(),
      getSnapshot,
      mutateTask,
      createInvite: vi.fn(),
      listInvites: vi.fn(),
      revokeInvite: vi.fn(),
      previewInvite: vi.fn(),
      joinInvite: vi.fn(),
      removeMember: vi.fn(),
    } as unknown as SharedApiClient

    const todoStore = useTodoStore()
    const sharedStore = useSharedListsStore()
    sharedStore.configureDeps({
      apiClient,
      getAuthSnapshot: () => currentAuth,
      getDeploymentId: () => 'dep-1',
      isOnline: () => true,
    })

    await sharedStore.refreshInventory()
    await sharedStore.selectSharedList(listId)
    expect(todoStore.activeNav).toEqual({ type: 'shared', listId })
    expect(sharedStore.snapshotRevisionByListId.get(listId)).toBe('5')

    // Single-task mutation returns listRevision=7, but snapshotRevision MUST remain '5' until a full snapshot fetch!
    await sharedStore.mutateTask(listId, {
      taskId,
      expectedVersion: 1,
      value: { title: 'Updated', status: 'notStarted' },
    })
    expect(sharedStore.snapshotRevisionByListId.get(listId)).toBe('5')

    // 409 version_conflict on quick toggle retries ONCE cleanly
    mutateTask
      .mockRejectedValueOnce(new SharedApiError(409, 'version_conflict', 'conflict', {
        task: {
          ...task,
          version: 3,
          value: { title: 'Renamed by peer', status: 'notStarted' },
        },
      }))
      .mockResolvedValueOnce({
        task: {
          ...task,
          version: 4,
          value: { title: 'Renamed by peer', status: 'completed' },
        },
        listRevision: '9',
      })
    const toggled = await sharedStore.mutateTask(listId, {
      taskId,
      expectedVersion: 2,
      value: { title: 'Updated', status: 'completed' },
      isQuickCompleteToggle: true,
    })
    expect(toggled?.value?.title).toBe('Renamed by peer')
    expect(toggled?.value?.status).toBe('completed')

    // 409 version_conflict on deleted task sets isDeletedOnServer=true and disables overwrite
    mutateTask.mockRejectedValueOnce(new SharedApiError(409, 'version_conflict', 'conflict', {
      task: {
        ...task,
        version: 5,
        value: null,
        deletedAt: '2026-12-14T00:10:00Z',
      },
    }))
    await sharedStore.mutateTask(listId, {
      taskId,
      expectedVersion: 4,
      value: { title: 'Drawer edit', status: 'inProgress' },
    })
    expect(sharedStore.conflictState?.isDeletedOnServer).toBe(true)

    // Removal in inventory purges active shared view back to personal 'today'
    listSharedLists.mockResolvedValueOnce([])
    await sharedStore.refreshInventory()
    expect(sharedStore.snapshotsByListId.has(listId)).toBe(false)
    expect(todoStore.activeNav).toEqual({ type: 'smart', key: 'today' })

    // Late response after account switch is discarded
    let resolveLate!: (value: SharedListSummary[]) => void
    listSharedLists.mockImplementationOnce(() => new Promise((resolve) => {
      resolveLate = resolve
    }))
    const pending = sharedStore.refreshInventory()
    currentAuth = { status: 'authenticated', uid: 'u-2', sessionId: 's-2' } as typeof currentAuth
    resolveLate([summary])
    await pending
    expect(sharedStore.lists).toEqual([])
  })

  it('prevents delayed mutation v2 from overwriting snapshot v3 and blocks inventory repopulation after purge', async () => {
    const listId = 'aaaaaaaa-1111-4111-8111-111111111111'
    const taskId = 'bbbbbbbb-2222-4222-8222-222222222222'
    const m1 = 'cccccccc-3333-4333-8333-333333333333'
    const currentAuth = { status: 'authenticated' as const, uid: 'u-1', sessionId: 's-1' } as ReturnType<typeof import('@/features/auth').sharedTokenManager.getSnapshot>

    const summary: SharedListSummary = {
      id: listId,
      title: 'Race List',
      ownerUid: 'u-1',
      role: 'owner',
      membershipInstanceId: m1,
      listRevision: '3',
      activeTaskCount: 1,
      completedTaskCount: 0,
      memberCount: 1,
      membersPreview: [],
      updatedAt: '2026-12-14T00:00:00Z',
    }
    const snapV1: SharedListSnapshot = {
      list: {
        id: listId,
        title: 'Race List',
        ownerUid: 'u-1',
        role: 'owner',
        membershipInstanceId: m1,
        listRevision: '3',
        updatedAt: '2026-12-14T00:00:00Z',
      },
      members: [],
      tasks: [
        {
          id: taskId,
          version: 1,
          value: { title: 'V1', status: 'notStarted' },
          createdByUid: 'u-1',
          updatedByUid: 'u-1',
          completedByUid: null,
          completedAt: null,
          createdAt: '2026-12-14T00:00:00Z',
          updatedAt: '2026-12-14T00:00:00Z',
          deletedAt: null,
        },
      ],
    }
    const snapV3: SharedListSnapshot = {
      list: {
        id: listId,
        title: 'Race List',
        ownerUid: 'u-1',
        role: 'owner',
        membershipInstanceId: m1,
        listRevision: '9',
        updatedAt: '2026-12-14T00:02:00Z',
      },
      members: [],
      tasks: [
        {
          id: taskId,
          version: 3,
          value: { title: 'Snapshot V3', status: 'completed' },
          createdByUid: 'u-1',
          updatedByUid: 'u-1',
          completedByUid: 'u-1',
          completedAt: '2026-12-14T00:02:00Z',
          createdAt: '2026-12-14T00:00:00Z',
          updatedAt: '2026-12-14T00:02:00Z',
          deletedAt: null,
        },
      ],
    }

    let resolveDelayedMut!: (res: { task: SharedTaskRecord, listRevision: string }) => void
    const mutateTask = vi.fn<SharedApiClient['mutateTask']>(() => new Promise((resolve) => {
      resolveDelayedMut = resolve
    }))
    const getSnapshot = vi.fn<SharedApiClient['getSnapshot']>()
      .mockResolvedValueOnce({ status: 'ok', snapshot: snapV1 })
      .mockResolvedValueOnce({ status: 'ok', snapshot: snapV3 })

    let resolveDelayedInv!: (res: SharedListSummary[]) => void
    const listSharedLists = vi.fn<SharedApiClient['listSharedLists']>()
      .mockResolvedValueOnce([summary])
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolveDelayedInv = resolve
      }))

    const deleteSharedList = vi.fn<SharedApiClient['deleteSharedList']>(async () => {})

    const apiClient = {
      upsertProfile: vi.fn(),
      listSharedLists,
      createSharedList: vi.fn(),
      renameSharedList: vi.fn(),
      deleteSharedList,
      getSnapshot,
      mutateTask,
      createInvite: vi.fn(),
      listInvites: vi.fn(),
      revokeInvite: vi.fn(),
      previewInvite: vi.fn(),
      joinInvite: vi.fn(),
      removeMember: vi.fn(),
    } as unknown as SharedApiClient

    const sharedStore = useSharedListsStore()
    sharedStore.configureDeps({
      apiClient,
      getAuthSnapshot: () => currentAuth,
      getDeploymentId: () => 'dep-race',
      isOnline: () => true,
    })

    await sharedStore.refreshInventory()
    await sharedStore.selectSharedList(listId)

    // Fire mutation that will return delayed v2 (rev 5)
    const delayedMutPromise = sharedStore.mutateTask(listId, {
      taskId,
      expectedVersion: 1,
      value: { title: 'Delayed V2', status: 'inProgress' },
    })
    // Before delayed mutation settles, newer snapshot v3 (rev 9) arrives
    await sharedStore.refreshSnapshot(listId, { force: true })
    expect(sharedStore.snapshotsByListId.get(listId)?.tasks[0]?.version).toBe(3)
    expect(sharedStore.snapshotsByListId.get(listId)?.tasks[0]?.value?.title).toBe('Snapshot V3')

    // Delayed mutation v2 resolves AFTER snapshot v3 -> MUST NOT overwrite v3!
    resolveDelayedMut({
      task: {
        ...snapV1.tasks[0]!,
        version: 2,
        value: { title: 'Delayed V2', status: 'inProgress' },
      },
      listRevision: '5',
    })
    await delayedMutPromise
    expect(sharedStore.snapshotsByListId.get(listId)?.tasks[0]?.version).toBe(3)
    expect(sharedStore.snapshotsByListId.get(listId)?.tasks[0]?.value?.title).toBe('Snapshot V3')

    // Delayed inventory response resolving after local delete/purge MUST NOT repopulate purged list!
    const delayedInvPromise = sharedStore.refreshInventory()
    await sharedStore.deleteSharedList(listId)
    expect(sharedStore.lists).toHaveLength(0)
    resolveDelayedInv([summary])
    await delayedInvPromise
    expect(sharedStore.lists).toHaveLength(0)
  })

  it('prevents replay-after-deletion resurrection, delayed snapshot rollback, uncached first-read restoration, and late 403 wipe after rejoin', async () => {
    const listId = 'eeeeeeee-1111-4111-8111-111111111111'
    const deletedTaskId = 'ffffffff-2222-4222-8222-222222222222'
    const m1 = '11111111-3333-4333-8333-333333333331'
    const m2 = '11111111-3333-4333-8333-333333333332'
    const currentAuth = { status: 'authenticated' as const, uid: 'u-1', sessionId: 's-1' } as ReturnType<typeof import('@/features/auth').sharedTokenManager.getSnapshot>

    const summaryM1: SharedListSummary = {
      id: listId,
      title: 'Edge Race',
      ownerUid: 'u-1',
      role: 'editor',
      membershipInstanceId: m1,
      listRevision: '5',
      activeTaskCount: 0,
      completedTaskCount: 0,
      memberCount: 2,
      membersPreview: [],
      updatedAt: '2026-12-14T00:00:00Z',
    }
    const summaryM2: SharedListSummary = {
      ...summaryM1,
      membershipInstanceId: m2,
      listRevision: '12',
    }

    const baseSnapM1: SharedListSnapshot = {
      list: {
        id: listId,
        title: 'Edge Race',
        ownerUid: 'u-1',
        role: 'editor',
        membershipInstanceId: m1,
        listRevision: '10',
        updatedAt: '2026-12-14T00:01:00Z',
      },
      members: [],
      tasks: [], // deletedTaskId already deleted on server by peer!
    }
    const delayedOlderSnap: SharedListSnapshot = {
      list: {
        id: listId,
        title: 'Edge Race',
        ownerUid: 'u-1',
        role: 'editor',
        membershipInstanceId: m1,
        listRevision: '8',
        updatedAt: '2026-12-14T00:00:00Z',
      },
      members: [],
      tasks: [],
    }
    const snapM2: SharedListSnapshot = {
      list: {
        id: listId,
        title: 'Edge Race',
        ownerUid: 'u-1',
        role: 'editor',
        membershipInstanceId: m2,
        listRevision: '12',
        updatedAt: '2026-12-14T00:05:00Z',
      },
      members: [],
      tasks: [],
    }

    let resolveUncachedSnap!: (res: { status: 'ok', snapshot: SharedListSnapshot }) => void
    let rejectStale403Mut!: (err: unknown) => void
    const getSnapshot = vi.fn<SharedApiClient['getSnapshot']>()
      // 1. Uncached first read that hangs while inventory removes the list
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolveUncachedSnap = resolve
      }))
      // 2. Clean load of rev 10 (omits deletedTaskId)
      .mockResolvedValueOnce({ status: 'ok', snapshot: baseSnapM1 })
      // 3. Delayed older snapshot (rev 8)
      .mockResolvedValueOnce({ status: 'ok', snapshot: delayedOlderSnap })
      // 4. Snapshot after rejoin M2
      .mockResolvedValueOnce({ status: 'ok', snapshot: snapM2 })

    const listSharedLists = vi.fn<SharedApiClient['listSharedLists']>()
      .mockResolvedValueOnce([summaryM1]) // initial
      .mockResolvedValueOnce([]) // removed in inventory before first uncached snap finishes
      .mockResolvedValueOnce([summaryM1]) // restored for B/C/D

    const mutateTask = vi.fn<SharedApiClient['mutateTask']>()
      // Replay of old create (rev 5 < current snap rev 10)
      .mockResolvedValueOnce({
        task: {
          id: deletedTaskId,
          version: 1,
          value: { title: 'Ghost Task', status: 'notStarted' },
          createdByUid: 'u-1',
          updatedByUid: 'u-1',
          completedByUid: null,
          completedAt: null,
          createdAt: '2026-12-14T00:00:00Z',
          updatedAt: '2026-12-14T00:00:00Z',
          deletedAt: null,
        },
        listRevision: '5',
      })
      // Newer local mutation (rev 11)
      .mockResolvedValueOnce({
        task: {
          id: 'newer-task-id',
          version: 1,
          value: { title: 'Keep Me Across Delayed Snap', status: 'notStarted' },
          createdByUid: 'u-1',
          updatedByUid: 'u-1',
          completedByUid: null,
          completedAt: null,
          createdAt: '2026-12-14T00:02:00Z',
          updatedAt: '2026-12-14T00:02:00Z',
          deletedAt: null,
        },
        listRevision: '11',
      })
      // Pending mutation during M1 that rejects with delayed 403 AFTER rejoin M2
      .mockImplementationOnce(() => new Promise((_, reject) => {
        rejectStale403Mut = reject
      }))

    const joinInvite = vi.fn<SharedApiClient['joinInvite']>(async () => ({ status: 'joined' as const, list: summaryM2 }))

    const apiClient = {
      upsertProfile: vi.fn(),
      listSharedLists,
      createSharedList: vi.fn(),
      renameSharedList: vi.fn(),
      deleteSharedList: vi.fn(),
      getSnapshot,
      mutateTask,
      createInvite: vi.fn(),
      listInvites: vi.fn(),
      revokeInvite: vi.fn(),
      previewInvite: vi.fn(),
      joinInvite,
      removeMember: vi.fn(),
    } as unknown as SharedApiClient

    const sharedStore = useSharedListsStore()
    sharedStore.configureDeps({
      apiClient,
      getAuthSnapshot: () => currentAuth,
      getDeploymentId: () => 'dep-cycle2',
      isOnline: () => true,
    })

    // A) Removal during uncached first read discards delayed 200 snapshot
    await sharedStore.refreshInventory()
    const firstUncachedPromise = sharedStore.refreshSnapshot(listId)
    await sharedStore.refreshInventory() // returns [] -> listId removed!
    resolveUncachedSnap({ status: 'ok', snapshot: baseSnapM1 })
    await firstUncachedPromise
    expect(sharedStore.snapshotsByListId.has(listId)).toBe(false)

    // B) Load rev 10 (omitting deletedTaskId), then delayed replay (rev 5) -> MUST NOT resurrect deletedTaskId
    await sharedStore.refreshInventory()
    await sharedStore.refreshSnapshot(listId, { force: true })
    expect(sharedStore.snapshotsByListId.get(listId)?.tasks).toHaveLength(0)
    await sharedStore.mutateTask(listId, {
      taskId: deletedTaskId,
      mutationId: 'm-replay',
      membershipInstanceId: m1,
      expectedVersion: 0,
      value: { title: 'Ghost Task', status: 'notStarted' },
    })
    expect(sharedStore.snapshotsByListId.get(listId)?.tasks.some(t => t.id === deletedTaskId)).toBe(false)

    // C) Newer mutation (rev 11) MUST NOT be rolled back by delayed snapshot (rev 8)
    await sharedStore.mutateTask(listId, {
      taskId: 'newer-task-id',
      membershipInstanceId: m1,
      expectedVersion: 0,
      value: { title: 'Keep Me Across Delayed Snap', status: 'notStarted' },
    })
    expect(sharedStore.snapshotsByListId.get(listId)?.tasks.some(t => t.id === 'newer-task-id')).toBe(true)
    await sharedStore.refreshSnapshot(listId, { force: true }) // returns rev 8
    expect(sharedStore.snapshotsByListId.get(listId)?.tasks.some(t => t.id === 'newer-task-id')).toBe(true)

    // D) Delayed 403 not_a_member from M1 arriving AFTER rejoin M2 MUST NOT purge M2!
    const staleMutPromise = sharedStore.mutateTask(listId, {
      taskId: 'x',
      membershipInstanceId: m1,
      expectedVersion: 0,
      value: { title: 'Stale M1', status: 'notStarted' },
    })
    await sharedStore.joinInvite('token-rejoin', 'User')
    expect(sharedStore.snapshotsByListId.get(listId)?.list.membershipInstanceId).toBe(m2)
    rejectStale403Mut(new SharedApiError(403, 'not_a_member', 'removed under m1'))
    await staleMutPromise
    expect(sharedStore.lists.some(l => l.id === listId)).toBe(true)
    expect(sharedStore.snapshotsByListId.get(listId)?.list.membershipInstanceId).toBe(m2)
  })
})
