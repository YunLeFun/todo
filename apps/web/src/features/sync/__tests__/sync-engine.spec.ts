import type { TodoRecord } from '../types'
import { describe, expect, it, vi } from 'vitest'
import { OAuthTokenError } from '@/features/auth'
import { createTodoApiClient, SubjectMismatchError } from '../api-client'
import {
  buildUpdatedTaskValue,
  extractPlainTextNote,
  getTagColorStyle,
  matchesTagSearch,
  mergeNewTag,
  normalizeTagName,
  normalizeTags,
  PRESET_TAGS,
} from '../index'
import { createMemoryStorage } from '../storage'
import { createSyncEngine } from '../sync-engine'

describe('notes & syncEngine', () => {
  it('piggybacks a sidebar edit once across pages and only sends the revision on subsequent pulls', async () => {
    const requests: { url: URL, method?: string, body?: BodyInit | null }[] = []
    const edit = {
      order: {
        root: ['group:g', 'list:x'],
      },
      moved: ['list:x'],
      token: 'move-1234',
    }
    const client = createTodoApiClient({
      apiOrigin: 'https://todo.invalid',
      tokenManager: {
        getAccessToken: async () => 'tok',
      },
      async fetchImpl(input, init) {
        requests.push({
          url: new URL(String(input)),
          method: init?.method,
          body: init?.body,
        })
        const first = requests.length === 1
        return new Response(JSON.stringify({
          records: [],
          cursor: first ? '1' : '2',
          hasMore: first,
          sidebar: first
            ? { revision: 2, order: edit.order }
            : undefined,
        }), {
          headers: { 'Yunle-Todo-Subject': 'user' },
        })
      },
    })
    const engine = createSyncEngine({
      apiClient: client,
      storage: createMemoryStorage(),
    })
    const onSidebar = vi.fn()
    await engine.syncPartition('user', 'session', {
      sidebar: { revision: 1, edit },
      onSidebar,
    })
    expect(requests).toHaveLength(2)
    expect(requests.map(r => r.method)).toEqual(['POST', 'GET'])
    expect(JSON.parse(String(requests[0].body))).toEqual(edit)
    expect(requests[1].url.searchParams.has('sidebar')).toBe(false)
    expect(onSidebar).toHaveBeenCalledExactlyOnceWith({ revision: 2, order: edit.order })
    await engine.syncPartition('user', 'session', {
      sidebar: { revision: 2 },
      onSidebar,
    })
    expect(requests).toHaveLength(3)
    expect(requests[2].method).toBe('GET')
    expect(requests[2].url.searchParams.get('sidebar')).toBe('2')
    expect(onSidebar).toHaveBeenCalledTimes(1)
  })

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

  it('handles version_conflict (cursor reset, Undo guard, transitive cancel), mutation_reused (with/without record + notice), reload wire strip, and atomic batch rollback', async () => {
    const storage = createMemoryStorage()
    const sentPayloads: Array<Record<string, unknown>> = []
    const requestedCursors: string[] = []
    let mode:
      | 'conflict_incomplete'
      | 'conflict_completed'
      | 'conflict_undo_completed'
      | 'mutation_reused_no_record'
      | 'mutation_reused_with_record'
      | 'flush_success' = 'conflict_incomplete'
    let remoteCursor = '2'
    const remoteRecords = new Map<string, { cursor: number, record: TodoRecord }>()

    const parentId = '77777777-7777-4777-8777-777777777777'
    const childId = '88888888-8888-4888-8888-888888888888'
    const spawnedChildId = 'abababab-abab-4bab-8bab-abababababab'
    const grandchildId = '99999999-9999-4999-8999-999999999999'
    const reusedNewChildId = 'cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd'
    const reusedWithRecordId = 'efefefef-efef-4fef-8fef-efefefefefef'

    // Seed canonical child on server behind cursor '2' (at cursor 1)
    const seededChild: TodoRecord = {
      id: childId,
      kind: 'task',
      version: 1,
      value: { title: 'Seeded canonical child', status: 'notStarted' },
      updatedAt: '2026-12-02T07:00:00Z',
      deletedAt: null,
    }
    remoteRecords.set(childId, { cursor: 1, record: seededChild })
    await storage.putRecords('uid-dep', [seededChild])
    await storage.putMeta({
      uid: 'uid-dep',
      cursor: '2',
      lastSyncedAt: Date.now(),
    })

    const apiClient = createTodoApiClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      tokenManager: {
        getAccessToken: async () => 'token-dep',
      },
      fetchImpl: async (input, init) => {
        const url = new URL(String(input))
        if (url.pathname.endsWith('/v1/todos/sync')) {
          const requestedCursor = Number(url.searchParams.get('cursor') ?? '0')
          requestedCursors.push(String(requestedCursor))
          const records = Array.from(remoteRecords.values())
            .filter(entry => entry.cursor > requestedCursor)
            .map(entry => entry.record)
          return Response.json(
            {
              records,
              cursor: remoteCursor,
              hasMore: false,
            },
            {
              headers: { 'Yunle-Todo-Subject': 'uid-dep' },
            },
          )
        }
        const payload = JSON.parse(String(init?.body)) as Record<string, unknown>
        sentPayloads.push(payload)
        if (mode === 'conflict_incomplete' && payload.id === parentId) {
          return Response.json({
            error: 'version_conflict',
            record: {
              id: parentId,
              kind: 'task',
              version: 5,
              value: { title: 'Edited elsewhere, still open', status: 'notStarted' },
              updatedAt: '2026-12-02T08:00:00Z',
              deletedAt: null,
            },
          }, { status: 409 })
        }
        if ((mode === 'conflict_completed' || mode === 'conflict_undo_completed') && payload.id === parentId) {
          return Response.json({
            error: 'version_conflict',
            record: {
              id: parentId,
              kind: 'task',
              version: 6,
              value: { title: 'Completed elsewhere', status: 'completed' },
              updatedAt: '2026-12-02T08:30:00Z',
              deletedAt: null,
            },
          }, { status: 409 })
        }
        if (mode === 'mutation_reused_no_record' && payload.id === reusedNewChildId) {
          // Place canonical record at cursor 1 (behind client's cursor '2+') so recovery requires cursor reset to '0'
          remoteRecords.set(reusedNewChildId, {
            cursor: 1,
            record: {
              id: reusedNewChildId,
              kind: 'task',
              version: 2,
              value: { title: 'Canonical server child', status: 'notStarted' },
              updatedAt: '2026-12-02T08:45:00Z',
              deletedAt: null,
            },
          })
          return Response.json({ error: 'mutation_reused' }, { status: 409 })
        }
        if (mode === 'mutation_reused_with_record' && payload.id === reusedWithRecordId) {
          const canonical: TodoRecord = {
            id: reusedWithRecordId,
            kind: 'task',
            version: 3,
            value: { title: 'Canonical child from error.record', status: 'notStarted' },
            updatedAt: '2026-12-02T08:50:00Z',
            deletedAt: null,
          }
          remoteCursor = String(Number(remoteCursor) + 1)
          remoteRecords.set(reusedWithRecordId, {
            cursor: Number(remoteCursor),
            record: canonical,
          })
          return Response.json({
            error: 'mutation_reused',
            record: canonical,
          }, { status: 409 })
        }
        const saved: TodoRecord = {
          id: String(payload.id),
          kind: payload.kind as 'task' | 'list',
          version: Number(payload.version) + 1,
          value: payload.value as TodoRecord['value'],
          updatedAt: '2026-12-02T09:00:00Z',
          deletedAt: payload.value === null
            ? '2026-12-02T09:00:00Z'
            : null,
        }
        remoteCursor = String(Number(remoteCursor) + 1)
        remoteRecords.set(saved.id, {
          cursor: Number(remoteCursor),
          record: saved,
        })
        return Response.json({ record: saved })
      },
    })

    const engine = createSyncEngine({
      storage,
      apiClient,
    })

    // 1. serverCompleted === false: cancels spawned child, follow-up rename, grandchild, AND dependent edit on existing childId,
    //    AND resets cursor so incremental server pull restores seeded canonical childId behind cursor '2'
    const batch1 = await engine.enqueueMutationBatch('uid-dep', [
      {
        id: parentId,
        kind: 'task',
        expectedVersion: 1,
        mutationId: 'm-parent-1',
        value: { title: 'Parent', status: 'completed' },
      },
      {
        id: spawnedChildId,
        kind: 'task',
        expectedVersion: 0,
        mutationId: 'm-child-1',
        value: { title: 'Child next occurrence', status: 'notStarted' },
        createOnly: true,
        dependsOnMutationId: 'm-parent-1',
      },
      {
        id: childId,
        kind: 'task',
        expectedVersion: 1,
        mutationId: 'm-edit-seeded',
        value: { title: 'Edited seeded child', status: 'notStarted' },
        dependsOnMutationId: 'm-parent-1',
      },
    ])
    const renameChild = await engine.enqueueMutation('uid-dep', {
      id: spawnedChildId,
      kind: 'task',
      expectedVersion: 0,
      value: { title: 'Child renamed offline', status: 'notStarted' },
    })
    await engine.enqueueMutation('uid-dep', {
      id: grandchildId,
      kind: 'task',
      expectedVersion: 0,
      value: { title: 'Grandchild', status: 'notStarted' },
      createOnly: true,
      dependsOnMutationId: renameChild.mutation.mutationId,
    })
    expect(batch1.every(r => !r.skipped)).toBe(true)

    const run1 = await engine.syncPartition('uid-dep')
    expect(run1.notices).toHaveLength(1)
    expect(sentPayloads).toHaveLength(1)
    expect(requestedCursors).toEqual(['2', '0'])
    expect(await storage.listMutations('uid-dep')).toEqual([])
    expect((await storage.getRecord?.('uid-dep', childId))?.value).toEqual({
      title: 'Seeded canonical child',
      status: 'notStarted',
    })
    expect(await storage.getRecord?.('uid-dep', spawnedChildId)).toBeNull()
    expect(await storage.getRecord?.('uid-dep', grandchildId)).toBeNull()
    expect((await storage.getRecord?.('uid-dep', parentId))?.version).toBe(5)

    // 2. mutationCompleted === true && serverCompleted === true: preserves and flushes dependent child
    sentPayloads.length = 0
    requestedCursors.length = 0
    const childNewId = '89898989-8989-4898-8898-898989898989'
    mode = 'conflict_completed'
    await engine.enqueueMutationBatch('uid-dep', [
      {
        id: parentId,
        kind: 'task',
        expectedVersion: 5,
        mutationId: 'm-parent-2',
        value: { title: 'Parent', status: 'completed' },
      },
      {
        id: childNewId,
        kind: 'task',
        expectedVersion: 0,
        mutationId: 'm-child-2',
        value: { title: 'Preserved child', status: 'notStarted' },
        createOnly: true,
        dependsOnMutationId: 'm-parent-2',
      },
    ])
    const run2 = await engine.syncPartition('uid-dep')
    expect(run2.flushedCount).toBe(1)
    expect(sentPayloads).toHaveLength(2)
    expect(sentPayloads[1].id).toBe(childNewId)
    expect('dependsOnMutationId' in sentPayloads[1]).toBe(false)
    expect((await storage.getRecord?.('uid-dep', childNewId))?.version).toBe(1)

    // 3. Undo conflict (mutationCompleted === false && serverCompleted === true): cancels dependent child deletion
    sentPayloads.length = 0
    mode = 'conflict_undo_completed'
    await engine.enqueueMutationBatch('uid-dep', [
      {
        id: parentId,
        kind: 'task',
        expectedVersion: 5,
        mutationId: 'm-undo-parent',
        value: { title: 'Parent', status: 'notStarted' },
      },
      {
        id: childNewId,
        kind: 'task',
        expectedVersion: 1,
        mutationId: 'm-undo-delete-child',
        value: null,
        dependsOnMutationId: 'm-undo-parent',
      },
    ])
    const run3 = await engine.syncPartition('uid-dep')
    expect(run3.notices.some(n => n.kind === 'conflict')).toBe(true)
    expect(sentPayloads).toHaveLength(1)
    expect(await storage.listMutations('uid-dep')).toEqual([])
    expect((await storage.getRecord?.('uid-dep', childNewId))?.deletedAt).toBeNull()

    // 4a. mutation_reused without record drops stale follow-up edits, resets cursor, restores canonical child, and emits conflict notice
    sentPayloads.length = 0
    requestedCursors.length = 0
    mode = 'mutation_reused_no_record'
    await engine.enqueueMutation('uid-dep', {
      id: reusedNewChildId,
      kind: 'task',
      expectedVersion: 0,
      mutationId: 'm-reused-child-no-record',
      value: { title: 'Local child with mismatched step ID', status: 'notStarted' },
      createOnly: true,
    })
    await engine.enqueueMutation('uid-dep', {
      id: reusedNewChildId,
      kind: 'task',
      expectedVersion: 0,
      value: { title: 'Stale offline edit on child', status: 'notStarted' },
    })
    const run4a = await engine.syncPartition('uid-dep')
    expect(run4a.notices.some(n => n.kind === 'conflict')).toBe(true)
    expect(requestedCursors.at(-1)).toBe('0')
    expect(await storage.listMutations('uid-dep')).toEqual([])
    expect((await storage.getRecord?.('uid-dep', reusedNewChildId))?.value).toEqual({
      title: 'Canonical server child',
      status: 'notStarted',
    })

    // 4b. mutation_reused with error.record drops stale follow-up edits, adopts error.record, and emits conflict notice
    sentPayloads.length = 0
    mode = 'mutation_reused_with_record'
    await engine.enqueueMutation('uid-dep', {
      id: reusedWithRecordId,
      kind: 'task',
      expectedVersion: 0,
      mutationId: 'm-reused-child-with-record',
      value: { title: 'Local duplicate reuse', status: 'notStarted' },
      createOnly: true,
    })
    await engine.enqueueMutation('uid-dep', {
      id: reusedWithRecordId,
      kind: 'task',
      expectedVersion: 0,
      value: { title: 'Follow-up stale edit', status: 'notStarted' },
    })
    const run4b = await engine.syncPartition('uid-dep')
    expect(run4b.notices.some(n => n.kind === 'conflict')).toBe(true)
    expect(await storage.listMutations('uid-dep')).toEqual([])
    expect((await storage.getRecord?.('uid-dep', reusedWithRecordId))?.version).toBe(3)
    expect((await storage.getRecord?.('uid-dep', reusedWithRecordId))?.value).toEqual({
      title: 'Canonical child from error.record',
      status: 'notStarted',
    })

    // 5. Fresh createSyncEngine reload flush strips dependsOnMutationId from both parent and child payloads
    sentPayloads.length = 0
    mode = 'flush_success'
    const parent2 = '12121212-1212-4121-8121-121212121212'
    const child2 = '34343434-3434-4343-8343-343434343434'
    await engine.enqueueMutationBatch('uid-dep', [
      {
        id: parent2,
        kind: 'task',
        expectedVersion: 0,
        mutationId: 'm-p-ok',
        value: { title: 'Parent ok', status: 'completed' },
      },
      {
        id: child2,
        kind: 'task',
        expectedVersion: 0,
        mutationId: 'm-c-ok',
        value: { title: 'Child ok', status: 'notStarted' },
        createOnly: true,
        dependsOnMutationId: 'm-p-ok',
      },
    ])
    const reloadedEngine = createSyncEngine({
      storage,
      apiClient,
    })
    const reloaded = await reloadedEngine.loadPartition('uid-dep')
    expect(reloaded.mutations).toHaveLength(2)
    const run5 = await reloadedEngine.syncPartition('uid-dep')
    expect(run5.flushedCount).toBe(2)
    expect(sentPayloads).toHaveLength(2)
    expect('dependsOnMutationId' in sentPayloads[0]).toBe(false)
    expect('dependsOnMutationId' in sentPayloads[1]).toBe(false)
    expect(sentPayloads[1].id).toBe(child2)

    // 6. Atomic batch rollback: error in second builder leaves records and mutations untouched
    const recordsBeforeRollback = (await storage.listRecords('uid-dep')).length
    const mutationsBeforeRollback = (await storage.listMutations('uid-dep')).length
    await expect(engine.enqueueMutationBatch('uid-dep', [
      {
        id: '56565656-5656-4565-8565-565656565656',
        kind: 'task',
        expectedVersion: 0,
        mutationId: 'm-rollback-1',
        value: { title: 'Should roll back', status: 'notStarted' },
      },
      {
        id: '67676767-6767-4676-8676-676767676767',
        kind: 'task',
        expectedVersion: 0,
        mutationId: 'm-rollback-2',
        buildValue: () => {
          throw new Error('boom in second item')
        },
      },
    ])).rejects.toThrow('boom in second item')
    expect((await storage.listRecords('uid-dep')).length).toBe(recordsBeforeRollback)
    expect((await storage.listMutations('uid-dep')).length).toBe(mutationsBeforeRollback)
    expect(await storage.getRecord?.('uid-dep', '56565656-5656-4565-8565-565656565656')).toBeNull()
  })

  it('retains safeCursor across skipped pending records so idempotent retry followed by second sync pulls newer server version', async () => {
    const storage = createMemoryStorage()
    const taskId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const serverRecords: TodoRecord[] = [
      {
        id: taskId,
        kind: 'task',
        version: 2,
        value: { title: 'Version 2 from other device', status: 'notStarted' },
        updatedAt: '2026-12-01T10:05:00Z',
        deletedAt: null,
      },
    ]
    const receiptV1: TodoRecord = {
      id: taskId,
      kind: 'task',
      version: 1,
      value: { title: 'Version 1', status: 'notStarted' },
      updatedAt: '2026-12-01T10:00:00Z',
      deletedAt: null,
    }

    const engine = createSyncEngine({
      storage,
      apiClient: createTodoApiClient({
        apiOrigin: 'https://todo-api.yunle.fun',
        tokenManager: {
          getAccessToken: async () => 'token-cursor',
        },
        fetchImpl: async (input) => {
          const url = String(input)
          if (url.includes('/v1/todos/sync')) {
            const parsed = new URL(url)
            const cursor = Number(parsed.searchParams.get('cursor') ?? '0')
            const records = cursor < 2
              ? serverRecords
              : []
            return Response.json(
              {
                records,
                cursor: '2',
                hasMore: false,
              },
              {
                headers: { 'Yunle-Todo-Subject': 'uid-cursor' },
              },
            )
          }
          // Server already executed this mutation earlier (v2 exists on server),
          // so retry returns the original v1 receipt.
          return Response.json({ record: receiptV1 })
        },
      }),
    })

    await engine.enqueueMutation('uid-cursor', {
      id: taskId,
      kind: 'task',
      expectedVersion: 0,
      mutationId: 'm-lost-resp',
      value: { title: 'Version 1', status: 'notStarted' },
    })

    await engine.syncPartition('uid-cursor')
    const afterFirst = (await storage.getRecord?.('uid-cursor', taskId))!
    expect(afterFirst.version).toBe(2)

    // Verify no queued mutations remain and cursor reached "2" after second sync.
    await engine.syncPartition('uid-cursor')
    expect(await storage.listMutations('uid-cursor')).toEqual([])
    expect((await storage.getMeta('uid-cursor')).cursor).toBe('2')
    expect((await storage.getRecord?.('uid-cursor', taskId))?.version).toBe(2)
  })

  it('does not overwrite a newer local record with an older delayed sync page', async () => {
    const storage = createMemoryStorage()
    const taskId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    await storage.putRecords('uid-race', [
      {
        id: taskId,
        kind: 'task',
        version: 4,
        value: { title: 'Newer Tab Version 4', status: 'completed' },
        updatedAt: '2026-12-01T10:10:00Z',
        deletedAt: null,
      },
    ])

    const engine = createSyncEngine({
      storage,
      apiClient: createTodoApiClient({
        apiOrigin: 'https://todo-api.yunle.fun',
        tokenManager: {
          getAccessToken: async () => 'token-race',
        },
        fetchImpl: async () => Response.json(
          {
            records: [
              {
                id: taskId,
                kind: 'task',
                version: 2,
                value: { title: 'Stale Version 2', status: 'notStarted' },
                updatedAt: '2026-12-01T10:02:00Z',
                deletedAt: null,
              },
            ],
            cursor: '2',
            hasMore: false,
          },
          {
            headers: { 'Yunle-Todo-Subject': 'uid-race' },
          },
        ),
      }),
    })

    await engine.syncPartition('uid-race')
    const current = await storage.getRecord?.('uid-race', taskId)
    expect(current?.version).toBe(4)
    expect((current?.value as { title: string }).title).toBe('Newer Tab Version 4')
  })

  it('preserves local draft on 402 task_limit_exceeded, allows subsequent deletion, and retries into freed slot', async () => {
    const storage = createMemoryStorage()
    const existingTaskId = '11111111-1111-4111-8111-111111111111'
    const newTaskId = '22222222-2222-4222-8222-222222222222'
    await storage.putRecords('uid-cap', [
      {
        id: existingTaskId,
        kind: 'task',
        version: 1,
        value: { title: '已有待办', status: 'notStarted' },
        updatedAt: '2026-12-01T10:00:00Z',
        deletedAt: null,
      },
    ])

    let liveSlotsUsed = 1
    const maxSlots = 1
    const attemptedIds: string[] = []

    const engine = createSyncEngine({
      storage,
      apiClient: createTodoApiClient({
        apiOrigin: 'https://todo-api.yunle.fun',
        tokenManager: {
          getAccessToken: async () => 'token-cap',
        },
        fetchImpl: async (input, init) => {
          const url = String(input)
          if (url.includes('/v1/todos/sync')) {
            return Response.json(
              { records: [], cursor: '0', hasMore: false },
              {
                headers: { 'Yunle-Todo-Subject': 'uid-cap' },
              },
            )
          }
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            id: string
            version: number
            value: { title: string, status: string } | null
          }
          attemptedIds.push(body.id)
          if (body.version === 0 && body.value !== null) {
            if (liveSlotsUsed >= maxSlots) {
              return Response.json(
                {
                  statusCode: 402,
                  error: 'task_limit_exceeded',
                  message: '普通用户待办条数已达 2000 条上限（含已完成）',
                },
                { status: 402 },
              )
            }
            liveSlotsUsed += 1
            return Response.json({
              record: {
                id: body.id,
                kind: 'task',
                version: 1,
                value: body.value,
                updatedAt: '2026-12-01T10:05:00Z',
                deletedAt: null,
              },
            })
          }
          if (body.id === existingTaskId && body.value === null)
            liveSlotsUsed = Math.max(0, liveSlotsUsed - 1)
          return Response.json({
            record: {
              id: body.id,
              kind: 'task',
              version: body.version + 1,
              value: body.value,
              updatedAt: '2026-12-01T10:05:00Z',
              deletedAt: body.value === null
                ? '2026-12-01T10:05:00Z'
                : null,
            },
          })
        },
      }),
    })

    // Enqueue blocked creation FIRST, then deletion SECOND
    await engine.enqueueMutation('uid-cap', {
      id: newTaskId,
      kind: 'task',
      expectedVersion: 0,
      mutationId: 'm-new-over-cap',
      value: { title: '离线新建草稿', status: 'notStarted' },
    })
    await engine.enqueueMutation('uid-cap', {
      id: existingTaskId,
      kind: 'task',
      expectedVersion: 1,
      mutationId: 'm-delete-existing',
      value: null,
    })

    const result = await engine.syncPartition('uid-cap')
    // Blocked creation was deferred while deletion flushed, freeing a slot for retry pass!
    expect(attemptedIds).toEqual([newTaskId, existingTaskId, newTaskId])
    expect(result.flushedCount).toBe(2)
    expect(await storage.listMutations('uid-cap')).toEqual([])
    expect((await storage.getRecord?.('uid-cap', newTaskId))?.version).toBe(1)

    // Verify if slot stays full, local draft and mutation are preserved (never deleted!)
    liveSlotsUsed = 1
    const thirdTaskId = '33333333-3333-4333-8333-333333333333'
    await engine.enqueueMutation('uid-cap', {
      id: thirdTaskId,
      kind: 'task',
      expectedVersion: 0,
      mutationId: 'm-still-blocked',
      value: { title: '保留在本地的草稿', status: 'notStarted' },
    })
    const blockedRun = await engine.syncPartition('uid-cap')
    expect(blockedRun.notices[0]?.kind).toBe('error')
    expect(await storage.listMutations('uid-cap')).toHaveLength(1)
    expect((await storage.getRecord?.('uid-cap', thirdTaskId))?.value).toMatchObject({ title: '保留在本地的草稿' })
  })

  it('normalizes tags idempotently, preserves legacy tags on merge, and guards # search', () => {
    expect(normalizeTagName('  ＃ #Work\t')).toBe('Work')
    expect(normalizeTagName(normalizeTagName('  ＃ #Work\t'))).toBe('Work')

    // NFC vs NFD deduplication and truncation before dedupe
    const normalized = normalizeTags([
      'Cafe\u0301',
      'café',
      '  #重点工作  ',
      'a'.repeat(40),
      'a'.repeat(35),
    ], {
      maxItems: 10,
      maxCodePoints: 32,
    })
    expect(normalized).toEqual([
      'Café',
      '重点工作',
      'a'.repeat(32),
    ])

    // Existing legacy >32-char tags stay intact when adding a valid new tag
    const legacy = ['这是一个超过三十二个字符的微软历史导入标签名称需要保留原样不被截断']
    const added = mergeNewTag(legacy, '#紧急')
    expect(added.error).toBeNull()
    expect(added.next).toEqual([...legacy, '紧急'])

    // New tag >32 chars or >10 items rejected with message
    expect(mergeNewTag([], 'x'.repeat(33)).error).toContain('32')
    expect(mergeNewTag(Array.from({ length: 10 }, (_, i) => `t${i}`), 't10').error).toContain('10')

    // Search guard: "#" alone must NOT match every tagged task
    expect(matchesTagSearch(['工作'], '#')).toBe(false)
    expect(matchesTagSearch(['工作'], '＃')).toBe(false)
    expect(matchesTagSearch(['工作'], '#工')).toBe(true)

    // All 6 presets resolve to distinct static color styles
    const colorIndices = new Set(PRESET_TAGS.map(name => getTagColorStyle(name).index))
    expect(colorIndices.size).toBe(6)
    expect(getTagColorStyle('Red category').index).toBe(getTagColorStyle('红色类别').index)

    // buildUpdatedTaskValue migrates legacy `categories` -> `tags` on write and supports explicit null clear
    const migratedFromLegacy = buildUpdatedTaskValue(
      {
        title: 'Legacy',
        status: 'notStarted',
        categories: ['工作'],
      },
      { title: 'Updated' },
    )
    expect(migratedFromLegacy.tags).toEqual(['工作'])
    expect('categories' in migratedFromLegacy).toBe(false)

    const cleared = buildUpdatedTaskValue(
      {
        title: 'T',
        status: 'notStarted',
        tags: ['工作'],
      },
      { tags: null },
    )
    expect('tags' in cleared).toBe(false)
  })
})
