import type { TodoRecord } from '../types'
import { describe, expect, it, vi } from 'vitest'
import { OAuthTokenError } from '@/features/auth'
import { createTodoApiClient, SubjectMismatchError } from '../api-client'
import { buildUpdatedTaskValue, extractPlainTextNote } from '../notes'
import { createMemoryStorage } from '../storage'
import { createSyncEngine } from '../sync-engine'

describe('notes & syncEngine', () => {
  it('extracts plain text from Microsoft HTML notes and preserves unknown task fields', () => {
    const html = '<p>第一行<br>第二行<img src=x onerror=alert(1)><script>alert(2)</script></p><div>第三行</div>'
    expect(extractPlainTextNote({ content: html, contentType: 'html' })).toBe('第一行\n第二行\n第三行')

    const existing = {
      title: 'Old',
      status: 'notStarted' as const,
      recurrence: {
        pattern: { type: 'daily', interval: 1 },
      },
      reminderDateTime: { dateTime: '2026-12-01T09:00:00', timeZone: 'UTC' },
      linkedResources: [
        { webUrl: 'https://example.com', displayName: 'Ref' },
      ],
    }
    const updated = buildUpdatedTaskValue(existing, { title: 'New', status: 'completed' })
    expect(updated.title).toBe('New')
    expect(updated.status).toBe('completed')
    expect(updated.recurrence).toEqual(existing.recurrence)
    expect(updated.reminderDateTime).toEqual(existing.reminderDateTime)
    expect(updated.linkedResources).toEqual(existing.linkedResources)
  })

  it('rejects sync responses when Yunle-Todo-Subject mismatches the active UID', async () => {
    const storage = createMemoryStorage()
    const apiClient = createTodoApiClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      tokenManager: {
        getAccessToken: async () => 'token-1',
      },
      fetchImpl: async () => Response.json(
        { records: [], cursor: '0', hasMore: false },
        {
          headers: { 'Yunle-Todo-Subject': 'wrong-uid' },
        },
      ),
    })

    const engine = createSyncEngine({ storage, apiClient })
    await expect(engine.syncPartition('uid-a')).rejects.toBeInstanceOf(SubjectMismatchError)
  })

  it('binds expectedUid on mutations/exports, preserves queue on transient token 503, and restores list on 409 list_not_empty', async () => {
    const storage = createMemoryStorage()
    const seenMutations: Array<{ mutationId: string, version: number }> = []
    const requestedTokenUids: Array<string | undefined> = []
    let failMode: 'none' | 'api_503' | 'oauth_503' = 'api_503'

    const listId = '33333333-3333-4333-8333-333333333333'
    const remoteTasks = new Map<string, TodoRecord>([
      [
        listId,
        {
          id: listId,
          kind: 'list',
          version: 1,
          value: { title: 'Keep me' },
          updatedAt: '2026-12-01T11:00:00Z',
          deletedAt: null,
        },
      ],
    ])

    const engine = createSyncEngine({
      storage,
      apiClient: createTodoApiClient({
        apiOrigin: 'https://todo-api.yunle.fun',
        tokenManager: {
          getAccessToken: async (opts) => {
            requestedTokenUids.push(opts?.expectedUid)
            if (failMode === 'oauth_503')
              throw new OAuthTokenError(503, 'temporarily_unavailable', 'auth unavailable')
            return 'token-a'
          },
        },
        fetchImpl: async (input, init) => {
          const url = String(input)
          if (url.includes('/v1/todos/sync')) {
            return Response.json(
              {
                records: [
                  ...remoteTasks.values(),
                ],
                cursor: '5',
                hasMore: false,
              },
              {
                headers: { 'Yunle-Todo-Subject': 'uid-a' },
              },
            )
          }
          if (url.includes('/v1/todos/export')) {
            return Response.json({
              format: 'yunlefun/todo-backup',
              version: 1,
              exportedAt: '2026-12-01T12:00:00Z',
              records: [],
            })
          }
          const payload = JSON.parse(String(init?.body))
          seenMutations.push({ mutationId: payload.mutationId, version: payload.version })
          if (failMode === 'api_503') {
            failMode = 'none'
            return Response.json({ error: 'unavailable' }, { status: 503 })
          }
          if (payload.id === listId && payload.value === null)
            return Response.json({ error: 'list_not_empty' }, { status: 409 })
          if (payload.version === 99) {
            const serverRecord: TodoRecord = {
              id: payload.id,
              kind: 'task',
              version: 100,
              value: { title: 'Server wins', status: 'completed' },
              updatedAt: '2026-12-01T12:00:00Z',
              deletedAt: null,
            }
            remoteTasks.set(payload.id, serverRecord)
            return Response.json({ error: 'version_conflict', record: serverRecord }, { status: 409 })
          }
          const saved: TodoRecord = {
            id: payload.id,
            kind: payload.kind,
            version: payload.version + 1,
            value: payload.value,
            updatedAt: '2026-12-01T12:00:00Z',
            deletedAt: null,
          }
          remoteTasks.set(payload.id, saved)
          return Response.json({ record: saved })
        },
      }),
    })

    const taskId = '11111111-1111-4111-8111-111111111111'
    const firstEnqueue = await engine.enqueueMutation('uid-a', {
      id: taskId,
      kind: 'task',
      expectedVersion: 0,
      value: { title: 'Offline create', status: 'notStarted' },
    })

    await expect(engine.syncPartition('uid-a')).rejects.toThrow()
    expect((await storage.listMutations('uid-a'))[0].mutationId).toBe(firstEnqueue.mutation.mutationId)

    failMode = 'oauth_503'
    await expect(engine.syncPartition('uid-a')).rejects.toBeInstanceOf(OAuthTokenError)
    // Transient 503 from /oauth2/token must preserve the queued mutationId as well.
    expect(await storage.listMutations('uid-a')).toHaveLength(1)
    failMode = 'none'

    // Chain an offline edit on the same task before retry succeeds.
    await engine.enqueueMutation('uid-a', {
      id: taskId,
      kind: 'task',
      expectedVersion: 0,
      value: { title: 'Offline edit 2', status: 'inProgress' },
    })

    const result = await engine.syncPartition('uid-a')
    expect(result.flushedCount).toBe(2)
    expect(seenMutations[0].mutationId).toBe(firstEnqueue.mutation.mutationId)
    expect(seenMutations[1].mutationId).toBe(firstEnqueue.mutation.mutationId)
    expect(seenMutations[2].version).toBe(1)

    // Deleting a non-empty list drops the stale delete and restores the list from cursor 0.
    await engine.enqueueMutation('uid-a', {
      id: listId,
      kind: 'list',
      expectedVersion: 1,
      value: null,
    })
    const listConflictRun = await engine.syncPartition('uid-a')
    expect(listConflictRun.notices).toHaveLength(1)
    const restoredRecords = await storage.listRecords('uid-a')
    const restoredList = restoredRecords.find(r => r.id === listId)
    expect(restoredList?.deletedAt).toBeNull()
    expect(restoredList?.value).toEqual({ title: 'Keep me' })

    // Spoofed uid inside a record payload never leaks across partitions.
    await storage.putRecords('uid-a', [
      { ...restoredList!, uid: 'uid-b' } as unknown as TodoRecord,
    ])
    expect(await storage.listRecords('uid-b')).toEqual([])

    // Partition uid-b remains completely empty and export binds uid-a.
    await engine.exportSnapshot('uid-a', true)
    expect(requestedTokenUids.every(uid => uid === 'uid-a')).toBe(true)
    const partitionB = await engine.loadPartition('uid-b')
    expect(partitionB.records).toEqual([])
    expect(partitionB.mutations).toEqual([])

    // Conflict resolution reconciles server record and clears mutation.
    const conflictId = '22222222-2222-4222-8222-222222222222'
    await engine.enqueueMutation('uid-a', {
      id: conflictId,
      kind: 'task',
      expectedVersion: 99,
      value: { title: 'Stale edit', status: 'notStarted' },
    })
    const conflictRun = await engine.syncPartition('uid-a')
    expect(conflictRun.notices).toHaveLength(1)
    expect(conflictRun.notices[0].kind).toBe('conflict')
    expect(await storage.listMutations('uid-a')).toEqual([])
  })

  it('keeps mutationId intact on local confirmMutation storage error and updates concurrent followups atomically', async () => {
    const storage = createMemoryStorage()
    let saved: TodoRecord | null = null
    const sentVersions: number[] = []
    const seenSessions: Array<string | undefined> = []

    const engine = createSyncEngine({
      storage,
      apiClient: createTodoApiClient({
        apiOrigin: 'https://todo-api.yunle.fun',
        tokenManager: {
          getAccessToken: async (opts) => {
            seenSessions.push(opts?.expectedSessionId)
            return 'token-x'
          },
        },
        fetchImpl: async (input, init) => {
          if (String(input).includes('/v1/todos/sync')) {
            return Response.json(
              {
                records: saved
                  ? [saved]
                  : [],
                cursor: '1',
                hasMore: false,
              },
              {
                headers: { 'Yunle-Todo-Subject': 'uid-x' },
              },
            )
          }
          const payload = JSON.parse(String(init?.body))
          sentVersions.push(payload.version)
          saved = {
            id: payload.id,
            kind: payload.kind,
            version: payload.version + 1,
            value: payload.value,
            updatedAt: '2026-12-01T12:00:00Z',
            deletedAt: null,
          }
          return Response.json({ record: saved })
        },
      }),
    })

    const id = '44444444-4444-4444-8444-444444444444'
    const first = await engine.enqueueMutation('uid-x', {
      id,
      kind: 'list',
      expectedVersion: 0,
      value: { title: 'First' },
    })

    const realConfirm = storage.confirmMutation
    storage.confirmMutation = async () => {
      storage.confirmMutation = realConfirm
      throw new DOMException('Quota exceeded', 'QuotaExceededError')
    }

    await expect(engine.syncPartition('uid-x', 'sess-1')).rejects.toThrow(/Quota/)
    const retained = await storage.listMutations('uid-x')
    expect(retained).toHaveLength(1)
    expect(retained[0].mutationId).toBe(first.mutation.mutationId)

    // Enqueue a second edit and confirm atomic version advance.
    await engine.enqueueMutation('uid-x', {
      id,
      kind: 'list',
      expectedVersion: 0,
      value: { title: 'Second' },
    })

    const synced = await engine.syncPartition('uid-x', 'sess-2')
    expect(synced.flushedCount).toBe(2)
    expect(sentVersions).toEqual([0, 0, 1])
    expect(seenSessions).toContain('sess-1')
    expect(seenSessions).toContain('sess-2')
    expect(await storage.listMutations('uid-x')).toEqual([])
  })

  it('flushes grouped list mutations, enforces monotonic createdAt, forwards removeGroup, and skips aborted buildValue edits', async () => {
    const storage = createMemoryStorage()
    const remote = new Map<string, TodoRecord>()
    const flushedTitles: string[] = []
    const seenRemoveGroup: Array<boolean | undefined> = []

    const engine = createSyncEngine({
      storage,
      apiClient: createTodoApiClient({
        apiOrigin: 'https://todo-api.yunle.fun',
        tokenManager: {
          getAccessToken: async () => 'token-g',
        },
        fetchImpl: async (input, init) => {
          if (String(input).includes('/v1/todos/sync')) {
            return Response.json(
              {
                records: [
                  ...remote.values(),
                ],
                cursor: '2',
                hasMore: false,
              },
              {
                headers: { 'Yunle-Todo-Subject': 'uid-g' },
              },
            )
          }
          const payload = JSON.parse(String(init?.body))
          flushedTitles.push(payload.value.title)
          seenRemoveGroup.push(payload.removeGroup)
          const saved: TodoRecord = {
            id: payload.id,
            kind: payload.kind,
            version: payload.version + 1,
            value: payload.value,
            updatedAt: '2026-12-01T15:00:00Z',
            deletedAt: null,
          }
          remote.set(saved.id, saved)
          return Response.json({ record: saved })
        },
      }),
    })

    const dateSpy = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000)
    try {
      const listId = '55555555-5555-4555-8555-555555555555'
      const group = { id: '66666666-6666-4666-8666-666666666666', name: '开源社区' }
      const first = await engine.enqueueMutation('uid-g', {
        id: listId,
        kind: 'list',
        expectedVersion: 0,
        value: { title: 'element-plus', group },
      })
      const second = await engine.enqueueMutation('uid-g', {
        id: listId,
        kind: 'list',
        expectedVersion: 0,
        buildValue: persisted => ({
          ...(persisted!.value as { title: string }),
          title: 'element-plus-v2',
        }),
      })
      expect(second.skipped).toBeUndefined()
      expect(second.mutation!.createdAt).toBeGreaterThan(first.mutation.createdAt)
      expect(second.mutation!.value).toEqual({ title: 'element-plus-v2', group })
      expect(second.mutation!.removeGroup).toBeUndefined()

      const aborted = await engine.enqueueMutation('uid-g', {
        id: listId,
        kind: 'list',
        expectedVersion: 0,
        buildValue: () => undefined,
      })
      expect(aborted.skipped).toBe(true)
      expect(await storage.listMutations('uid-g')).toHaveLength(2)

      const ungrouped = await engine.enqueueMutation('uid-g', {
        id: listId,
        kind: 'list',
        expectedVersion: 0,
        removeGroup: true,
        value: { title: 'element-plus-v2' },
      })
      expect(ungrouped.mutation.removeGroup).toBe(true)

      const run = await engine.syncPartition('uid-g')
      expect(run.flushedCount).toBe(3)
      expect(flushedTitles).toEqual(['element-plus', 'element-plus-v2', 'element-plus-v2'])
      expect(seenRemoveGroup).toEqual([undefined, undefined, true])
      const pulled = (await storage.listRecords('uid-g')).find(r => r.id === listId)
      expect(pulled?.value).toEqual({ title: 'element-plus-v2' })
    }
    finally {
      dateSpy.mockRestore()
    }
  })
})
