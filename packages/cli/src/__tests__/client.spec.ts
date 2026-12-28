import type { SharedListSnapshot, StoredSession } from '../types.js'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { findTaskByIdOrPrefix, resolveStepId, YunleTodoClient } from '../client.js'
import {
  deterministicChecklistStepId,
  deterministicNextTaskId,
} from '../schedule.js'
import { buildProfileKey, PersonalSyncCacheStore } from '../storage.js'

const LIST_ID = '11111111-1111-4111-8111-111111111111'
const MEMBER_INSTANCE = '22222222-2222-4222-8222-222222222222'
const TASK_ID = 'abcdef12-3333-4333-8333-333333333333'

function makeSession(accessToken = 'at-1', uid = 'user-1'): StoredSession {
  return {
    sessionId: 'sess-1',
    uid,
    accessToken,
    refreshToken: 'rt-1',
    expiresAt: Date.now() + 300_000,
    scope: 'openid offline_access todos:read todos:write',
    issuer: 'https://auth.yunle.fun/api/auth',
    authOrigin: 'https://auth.yunle.fun',
    apiOrigin: 'https://todo-api.yunle.fun',
    clientId: 'todo-cli',
  }
}

function makeSnapshot(overrides?: Partial<SharedListSnapshot>): SharedListSnapshot {
  return {
    list: {
      id: LIST_ID,
      title: '一起做项目!',
      ownerUid: 'user-1',
      role: 'owner',
      membershipInstanceId: MEMBER_INSTANCE,
      listRevision: '5',
      allowCollaboratorDelete: false,
      groupTags: ['saier'],
      updatedAt: '2026-12-23T00:00:00.000Z',
    },
    members: [],
    tasks: [
      {
        id: TASK_ID,
        version: 1,
        value: {
          title: '水印插件',
          status: 'notStarted',
          tags: ['saier'],
          body: { content: '原备注', contentType: 'text' },
          checklistItems: [
            { id: 'step-a', displayName: 'A', isChecked: false },
            { id: 'step-b', displayName: 'B', isChecked: false },
            { id: 'step-c', displayName: 'C', isChecked: false },
          ],
        },
        createdByUid: 'user-1',
        updatedByUid: 'user-1',
        completedByUid: null,
        completedAt: null,
        createdAt: '2026-12-23T00:00:00.000Z',
        updatedAt: '2026-12-23T00:00:00.000Z',
        deletedAt: null,
        canDelete: true,
      },
    ],
    ...overrides,
  }
}

describe('YunleTodoClient', () => {
  it('handles 304 Not Modified snapshot responses without JSON parsing', async () => {
    const client = new YunleTodoClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      getSession: async () => makeSession(),
      fetchImpl: async () => new Response(null, {
        status: 304,
        headers: { 'ETag': '"5"', 'Yunle-Todo-Subject': 'user-1' },
      }),
    })
    const res = await client.getSharedListSnapshot(LIST_ID, '5')
    expect(res).toEqual({ modified: false, listRevision: '5' })
  })

  it('refreshes once on 401 and preserves the exact mutationId and payload', async () => {
    const seenBodies: string[] = []
    let refreshed = false
    const client = new YunleTodoClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      getSession: async (opts) => {
        if (opts?.forceRefresh) {
          refreshed = true
          return makeSession('at-2')
        }
        return makeSession('at-1')
      },
      fetchImpl: async (_url, init) => {
        seenBodies.push(String(init?.body))
        if ((init?.headers as Record<string, string>)?.Authorization === 'Bearer at-1')
          return new Response(JSON.stringify({ error: 'invalid_token' }), { status: 401 })
        return new Response(JSON.stringify({ task: makeSnapshot().tasks[0], listRevision: '6' }), {
          status: 200,
          headers: { 'Yunle-Todo-Subject': 'user-1' },
        })
      },
    })

    await client.mutateSharedTask(LIST_ID, {
      mutationId: '99999999-9999-4999-8999-999999999999',
      taskId: TASK_ID,
      membershipInstanceId: MEMBER_INSTANCE,
      expectedVersion: 1,
      value: makeSnapshot().tasks[0].value,
    })
    expect(refreshed).toBe(true)
    expect(seenBodies).toHaveLength(2)
    expect(seenBodies[0]).toBe(seenBodies[1])
  })

  it('never retries 409 membership_changed', async () => {
    let mutations = 0
    const client = new YunleTodoClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      getSession: async () => makeSession(),
      fetchImpl: async (url) => {
        if (String(url).includes('/snapshot')) {
          return new Response(JSON.stringify(makeSnapshot()), {
            status: 200,
            headers: { 'Yunle-Todo-Subject': 'user-1' },
          })
        }
        mutations += 1
        return new Response(JSON.stringify({ error: 'membership_changed' }), {
          status: 409,
          headers: { 'Yunle-Todo-Subject': 'user-1' },
        })
      },
    })
    await expect(client.updateSharedTask(LIST_ID, TASK_ID, { status: 'inProgress' })).rejects.toMatchObject({
      status: 409,
      code: 'membership_changed',
    })
    expect(mutations).toBe(1)
  })

  it('retries safe additive 409 version_conflict with a new mutationId, preserving collaborator edits', async () => {
    const submitted: Array<Record<string, unknown>> = []
    const client = new YunleTodoClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      getSession: async () => makeSession(),
      fetchImpl: async (url, init) => {
        if (String(url).includes('/snapshot')) {
          return new Response(JSON.stringify(makeSnapshot()), {
            status: 200,
            headers: { 'Yunle-Todo-Subject': 'user-1' },
          })
        }
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>
        submitted.push(body)
        if (submitted.length === 1) {
          const latest = {
            ...makeSnapshot().tasks[0],
            version: 2,
            value: {
              ...makeSnapshot().tasks[0].value!,
              body: { content: '协作者刚追加的备注', contentType: 'text' },
              checklistItems: [
                { id: 'step-b', displayName: 'B', isChecked: false },
                { id: 'step-c', displayName: 'C', isChecked: false },
              ],
            },
          }
          return new Response(JSON.stringify({ error: 'version_conflict', task: latest }), { status: 409 })
        }
        return new Response(JSON.stringify({ task: makeSnapshot().tasks[0], listRevision: '7' }), { status: 200 })
      },
    })

    await client.updateSharedTask(LIST_ID, 'abcdef', {
      status: 'waitingOnOthers',
      noteAppend: '验收说明',
      toggleSteps: [
        { stepId: 'step-b', isChecked: true },
      ],
    })
    expect(submitted).toHaveLength(2)
    expect(submitted[1].mutationId).not.toBe(submitted[0].mutationId)
    expect(submitted[1].expectedVersion).toBe(2)
    const mergedValue = submitted[1].value as { body: { content: string }, checklistItems: Array<{ id: string, isChecked: boolean }> }
    expect(mergedValue.body.content).toBe('协作者刚追加的备注\n\n验收说明')
    expect(mergedValue.checklistItems.find(i => i.id === 'step-b')?.isChecked).toBe(true)
    expect(mergedValue.checklistItems.find(i => i.id === 'step-c')?.isChecked).toBe(false)
  })

  it('aborts destructive step removal on 409 version_conflict (no [A, B, C] -> removes C bug)', async () => {
    let mutations = 0
    const client = new YunleTodoClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      getSession: async () => makeSession(),
      fetchImpl: async (url) => {
        if (String(url).includes('/snapshot'))
          return new Response(JSON.stringify(makeSnapshot()), { status: 200 })
        mutations += 1
        return new Response(JSON.stringify({
          error: 'version_conflict',
          task: {
            ...makeSnapshot().tasks[0],
            version: 2,
            value: {
              ...makeSnapshot().tasks[0].value!,
              checklistItems: [
                { id: 'step-b', displayName: 'B', isChecked: false },
                { id: 'step-c', displayName: 'C', isChecked: false },
              ],
            },
          },
        }), { status: 409 })
      },
    })

    await expect(client.updateSharedTask(LIST_ID, TASK_ID, {
      removeStepIds: ['step-b'],
    })).rejects.toMatchObject({ status: 409, code: 'version_conflict' })
    expect(mutations).toBe(1)
  })

  it('rejects ambiguous task ID prefixes', () => {
    const snap = makeSnapshot()
    snap.tasks.push({
      ...snap.tasks[0],
      id: 'abcdef99-3333-4333-8333-333333333333',
    })
    expect(() => findTaskByIdOrPrefix(snap, 'abcdef')).toThrow(/多条待办/)
  })

  it('gives 1-based step index precedence over ID prefix and rejects empty updates', async () => {
    const snap = makeSnapshot()
    snap.tasks[0].value!.checklistItems = [
      { id: 'abcd1234', displayName: 'First', isChecked: false },
      { id: '1f7a1234', displayName: 'Second', isChecked: false },
    ]
    expect(resolveStepId(snap.tasks[0], '1')).toBe('abcd1234')
    expect(resolveStepId(snap.tasks[0], '1f')).toBe('1f7a1234')
    // Out-of-range numeric index must NEVER fall through to prefix matching.
    snap.tasks[0].value!.checklistItems = [
      { id: '3abc1234', displayName: 'First', isChecked: false },
      { id: 'def01234', displayName: 'Second', isChecked: false },
    ]
    expect(() => resolveStepId(snap.tasks[0], '3')).toThrow(/超出范围/)

    // Cross-origin session must be rejected before sending bearer token.
    let sentFetch = false
    const mismatchClient = new YunleTodoClient({
      apiOrigin: 'https://other.example',
      getSession: async () => makeSession(),
      fetchImpl: async () => {
        sentFetch = true
        return new Response(JSON.stringify(snap), { status: 200 })
      },
    })
    await expect(mismatchClient.getSharedListSnapshot(LIST_ID)).rejects.toMatchObject({
      status: 409,
      code: 'origin_mismatch',
    })
    expect(sentFetch).toBe(false)

    // SDK createSharedTask derives deterministic taskId when given explicit mutationId.
    const createdBodies: string[] = []
    const createClient = new YunleTodoClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      getSession: async () => makeSession(),
      fetchImpl: async (url, init) => {
        if (String(url).includes('/snapshot'))
          return new Response(JSON.stringify(snap), { status: 200 })
        createdBodies.push(String(init?.body))
        return new Response(JSON.stringify({ task: snap.tasks[0], listRevision: '9' }), { status: 200 })
      },
    })
    await createClient.createSharedTask(LIST_ID, { title: 'x', status: 'notStarted' }, { mutationId: '44444444-4444-4444-8444-444444444444' })
    await createClient.createSharedTask(LIST_ID, { title: 'x', status: 'notStarted' }, { mutationId: '44444444-4444-4444-8444-444444444444' })
    expect(createdBodies[0]).toBe(createdBodies[1])

    const client = new YunleTodoClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      getSession: async () => makeSession(),
      fetchImpl: async () => new Response(JSON.stringify(snap), { status: 200 }),
    })
    await expect(client.updateSharedTask(LIST_ID, TASK_ID, {})).rejects.toMatchObject({
      status: 400,
      code: 'no_changes',
    })
  })

  it('aborts on concurrent status conflict instead of overwriting collaborator completion', async () => {
    let mutations = 0
    const client = new YunleTodoClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      getSession: async () => makeSession(),
      fetchImpl: async (url) => {
        if (String(url).includes('/snapshot'))
          return new Response(JSON.stringify(makeSnapshot()), { status: 200 })
        mutations += 1
        return new Response(JSON.stringify({
          error: 'version_conflict',
          task: {
            ...makeSnapshot().tasks[0],
            version: 2,
            value: {
              ...makeSnapshot().tasks[0].value!,
              status: 'completed',
            },
          },
        }), { status: 409 })
      },
    })
    await expect(client.updateSharedTask(LIST_ID, TASK_ID, { status: 'waitingOnOthers' })).rejects.toMatchObject({
      status: 409,
      code: 'status_conflict',
    })
    expect(mutations).toBe(1)
  })

  it('deletes shared tasks safely (respects canDelete and never retries 409 conflicts)', async () => {
    const submitted: Array<Record<string, unknown>> = []
    const client = new YunleTodoClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      getSession: async () => makeSession(),
      fetchImpl: async (url, init) => {
        if (String(url).includes('/snapshot'))
          return new Response(JSON.stringify(makeSnapshot()), { status: 200 })
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>
        submitted.push(body)
        return new Response(JSON.stringify({
          task: {
            ...makeSnapshot().tasks[0],
            version: 2,
            value: null,
            deletedAt: '2026-12-23T01:00:00.000Z',
          },
          listRevision: '6',
        }), { status: 200 })
      },
    })

    const deleted = await client.deleteSharedTask(LIST_ID, 'abcdef')
    expect(deleted.deletedTask.id).toBe(TASK_ID)
    expect(submitted).toHaveLength(1)
    expect(submitted[0].value).toBeNull()
    expect(submitted[0].expectedVersion).toBe(1)

    // Fail fast when snapshot marks canDelete: false
    let mutationCalls = 0
    const forbiddenClient = new YunleTodoClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      getSession: async () => makeSession(),
      fetchImpl: async (url) => {
        if (String(url).includes('/snapshot')) {
          const snap = makeSnapshot()
          snap.tasks[0].canDelete = false
          return new Response(JSON.stringify(snap), { status: 200 })
        }
        mutationCalls += 1
        return new Response('{}', { status: 200 })
      },
    })
    await expect(forbiddenClient.deleteSharedTask(LIST_ID, TASK_ID)).rejects.toMatchObject({
      status: 403,
      code: 'forbidden_delete',
    })
    expect(mutationCalls).toBe(0)

    // Never auto-retry 409 version_conflict on delete
    let conflictCalls = 0
    const conflictClient = new YunleTodoClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      getSession: async () => makeSession(),
      fetchImpl: async (url) => {
        if (String(url).includes('/snapshot'))
          return new Response(JSON.stringify(makeSnapshot()), { status: 200 })
        conflictCalls += 1
        return new Response(JSON.stringify({ error: 'version_conflict' }), { status: 409 })
      },
    })
    await expect(conflictClient.deleteSharedTask(LIST_ID, TASK_ID)).rejects.toMatchObject({
      status: 409,
      code: 'version_conflict',
    })
    expect(conflictCalls).toBe(1)
  })

  it('supports shared list create/update/delete and personal snapshot export + sync fallback', async () => {
    const calls: Array<{ method: string, url: string, body?: string }> = []
    const client = new YunleTodoClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      getSession: async () => makeSession(),
      fetchImpl: async (url, init) => {
        const u = String(url)
        calls.push({
          method: init?.method ?? 'GET',
          url: u,
          body: init?.body
            ? String(init.body)
            : undefined,
        })
        if (u.endsWith('/v1/shared-lists') && init?.method === 'POST')
          return new Response(JSON.stringify({ list: makeSnapshot().list }), { status: 201 })
        if (u.includes(`/v1/shared-lists/${LIST_ID}`) && init?.method === 'PATCH') {
          return new Response(JSON.stringify({
            list: {
              ...makeSnapshot().list,
              title: '新项目名',
            },
          }), { status: 200 })
        }
        if (u.includes(`/v1/shared-lists/${LIST_ID}`) && init?.method === 'DELETE')
          return new Response(JSON.stringify({ ok: true }), { status: 200 })
        if (u.endsWith('/v1/todos/export'))
          return new Response(JSON.stringify({ error: 'export_conflict' }), { status: 503 })
        if (u.includes('/v1/todos/sync?cursor=0')) {
          return new Response(JSON.stringify({
            records: [
              {
                id: '11111111-2222-4333-8444-555555555555',
                kind: 'list',
                version: 1,
                value: {
                  title: '学习',
                  group: { id: 'g1', name: '日常' },
                },
                updatedAt: '2026-12-23T00:00:00.000Z',
                deletedAt: null,
              },
              {
                id: '22222222-2222-4333-8444-555555555555',
                kind: 'task',
                version: 1,
                value: { title: '旧任务', status: 'notStarted' },
                updatedAt: '2026-12-23T00:00:00.000Z',
                deletedAt: null,
              },
            ],
            cursor: '2',
            hasMore: true,
          }), { status: 200 })
        }
        if (u.includes('/v1/todos/sync?cursor=2')) {
          return new Response(JSON.stringify({
            records: [
              {
                id: '22222222-2222-4333-8444-555555555555',
                kind: 'task',
                version: 2,
                value: null,
                updatedAt: '2026-12-23T00:01:00.000Z',
                deletedAt: '2026-12-23T00:01:00.000Z',
              },
              {
                id: '33333333-2222-4333-8444-555555555555',
                kind: 'task',
                version: 1,
                value: { title: '看书', status: 'notStarted', listId: '11111111-2222-4333-8444-555555555555' },
                updatedAt: '2026-12-23T00:02:00.000Z',
                deletedAt: null,
              },
            ],
            cursor: '4',
            hasMore: false,
          }), { status: 200 })
        }
        return new Response('{}', { status: 404 })
      },
    })

    const created = await client.createSharedList('合作项目')
    expect(created.list.id).toBe(LIST_ID)
    const renamed = await client.updateSharedList(LIST_ID, { title: '新项目名' })
    expect(renamed.list.title).toBe('新项目名')
    expect(await client.deleteSharedList(LIST_ID)).toEqual({ ok: true })

    // Falls back to paginated sync on 503 export_conflict and excludes tombstones
    const { snapshot } = await client.getPersonalSnapshot()
    expect(snapshot.listSummaries).toHaveLength(1)
    expect(snapshot.listSummaries[0]).toMatchObject({
      title: '学习',
      activeTaskCount: 1,
      completedTaskCount: 0,
      group: { id: 'g1', name: '日常' },
    })
    expect(snapshot.tasks).toHaveLength(1)
    expect(snapshot.tasks[0].value?.title).toBe('看书')
    expect(snapshot.inbox).toEqual({ activeTaskCount: 0, completedTaskCount: 0 })
  })

  it('handles personal list/task CRUD, preserves unknown fields & group, strips attachments, and retries safe additive 409', async () => {
    const personalListId = 'aaaaaaaa-1111-4111-8111-111111111111'
    const personalTaskId = 'bbbbbbbb-1111-4111-8111-111111111111'
    const mutations: Array<Record<string, unknown>> = []
    let taskConflictOnce = true

    const client = new YunleTodoClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      getSession: async () => makeSession(),
      fetchImpl: async (url, init) => {
        const u = String(url)
        if (u.endsWith('/v1/todos/export')) {
          return new Response(JSON.stringify({
            format: 'yunlefun/todo-backup',
            version: 1,
            exportedAt: '2026-12-23T00:00:00.000Z',
            records: [
              {
                id: personalListId,
                kind: 'list',
                version: 2,
                value: {
                  title: '工作',
                  group: { id: 'grp-1', name: '项目' },
                },
                updatedAt: '2026-12-23T00:00:00.000Z',
                deletedAt: null,
              },
              {
                id: personalTaskId,
                kind: 'task',
                version: 1,
                value: {
                  title: '整理文档',
                  status: 'notStarted',
                  listId: personalListId,
                  sortOrder: 42,
                  myDayDate: '2026-12-23',
                  body: { content: '原备注', contentType: 'text' },
                  attachments: [
                    { id: 'att-1', name: 'pic.png' },
                  ],
                  checklistItems: [
                    { displayName: '旧步骤无ID', isChecked: false },
                  ],
                },
                updatedAt: '2026-12-23T00:00:00.000Z',
                deletedAt: null,
              },
            ],
          }), { status: 200 })
        }
        if (u.endsWith('/v1/todos/mutations')) {
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>
          mutations.push(body)
          if (body.kind === 'task' && body.version === 1 && body.value !== null && taskConflictOnce) {
            taskConflictOnce = false
            return new Response(JSON.stringify({
              error: 'version_conflict',
              record: {
                id: personalTaskId,
                kind: 'task',
                version: 2,
                value: {
                  title: '整理文档',
                  status: 'notStarted',
                  listId: personalListId,
                  sortOrder: 42,
                  myDayDate: '2026-12-23',
                  body: { content: '手机端新增备注', contentType: 'text' },
                },
                updatedAt: '2026-12-23T00:05:00.000Z',
                deletedAt: null,
              },
            }), { status: 409 })
          }
          return new Response(JSON.stringify({
            record: {
              id: body.id,
              kind: body.kind,
              version: Number(body.version) + 1,
              value: body.value,
              updatedAt: '2026-12-23T00:06:00.000Z',
              deletedAt: body.value === null
                ? '2026-12-23T00:06:00.000Z'
                : null,
            },
          }), { status: 200 })
        }
        return new Response('{}', { status: 404 })
      },
    })

    // Deterministic list creation with mutationId
    const fixedMid = '55555555-5555-4555-8555-555555555555'
    await client.createPersonalList('新清单', { mutationId: fixedMid })
    await client.createPersonalList('新清单', { mutationId: fixedMid })
    expect(mutations[0].id).toBe(mutations[1].id)

    // Rename preserves group (native client rule)
    await client.updatePersonalList(personalListId, { title: '工作改名' })
    expect(mutations[2].value).toEqual({
      title: '工作改名',
      group: { id: 'grp-1', name: '项目' },
    })

    // Reject assignUid on personal task
    await expect(client.updatePersonalTask(personalTaskId, { assignUid: 'user-1' })).rejects.toMatchObject({
      status: 400,
      code: 'invalid_args',
    })

    // Safe additive update: strips attachments, preserves sortOrder/myDayDate, sets completedDateTime, retries 409
    const updated = await client.updatePersonalTask(personalTaskId, {
      status: 'completed',
      noteAppend: '已完成',
    })
    const firstAttempt = mutations[3].value as Record<string, unknown>
    const retryAttempt = mutations[4].value as Record<string, unknown>
    expect(firstAttempt.attachments).toBeUndefined()
    expect(firstAttempt.sortOrder).toBe(42)
    expect(firstAttempt.myDayDate).toBe('2026-12-23')
    expect((firstAttempt.completedDateTime as { dateTime: string }).dateTime).toBeTruthy()
    expect(retryAttempt.body).toEqual({ content: '手机端新增备注\n\n已完成', contentType: 'text' })
    expect(updated.record.version).toBe(3)

    // Delete personal task sends value: null
    const deleted = await client.deletePersonalTask(personalTaskId)
    expect(deleted.deletedTask.id).toBe(personalTaskId)
    expect(mutations[5].value).toBeNull()
  })

  it('supports moving personal tasks, toggling myDayDate without auto-retry on 409, and rejects them on shared tasks', async () => {
    const listA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const listB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const taskId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const sharedListId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    const sharedTaskId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    const memberId = 'ffffffff-ffff-4fff-8fff-ffffffffffff'

    let currentRecord = {
      id: taskId,
      kind: 'task' as const,
      version: 1,
      value: {
        title: '整理任务',
        status: 'notStarted' as const,
        listId: listA,
        myDayDate: '2026-12-27',
        checklistItems: [
          { id: 's1', displayName: '第一步', isChecked: false },
          { id: 's2', displayName: '第二步', isChecked: false },
        ],
      },
      updatedAt: '2026-12-27T00:00:00.000Z',
      deletedAt: null,
    }
    const personalMutations: Array<Record<string, unknown>> = []
    let simulateConflict = false

    const client = new YunleTodoClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      getSession: async () => makeSession('at-1', 'u1'),
      fetchImpl: async (input, init) => {
        const url = new URL(String(input))
        if (url.pathname === '/v1/todos/export') {
          return new Response(JSON.stringify({
            records: [
              {
                id: listA,
                kind: 'list',
                version: 1,
                value: { title: 'A' },
                updatedAt: '2026-12-27T00:00:00.000Z',
                deletedAt: null,
              },
              {
                id: listB,
                kind: 'list',
                version: 1,
                value: { title: 'B' },
                updatedAt: '2026-12-27T00:00:00.000Z',
                deletedAt: null,
              },
              currentRecord,
            ],
          }), {
            status: 200,
            headers: { 'Yunle-Todo-Subject': 'u1' },
          })
        }
        if (url.pathname === '/v1/todos/mutations' && init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>
          personalMutations.push(body)
          if (simulateConflict) {
            return new Response(JSON.stringify({
              error: 'version_conflict',
              message: '版本冲突',
              record: { ...currentRecord, version: currentRecord.version + 1 },
            }), {
              status: 409,
              headers: { 'Yunle-Todo-Subject': 'u1' },
            })
          }
          currentRecord = {
            ...currentRecord,
            version: currentRecord.version + 1,
            value: body.value as typeof currentRecord.value,
          }
          return new Response(JSON.stringify({ record: currentRecord }), {
            status: 200,
            headers: { 'Yunle-Todo-Subject': 'u1' },
          })
        }
        if (url.pathname === `/v1/shared-lists/${sharedListId}/snapshot`) {
          return new Response(JSON.stringify({
            list: {
              id: sharedListId,
              title: '共享',
              ownerUid: 'u1',
              role: 'owner',
              membershipInstanceId: memberId,
              listRevision: '1',
              allowCollaboratorDelete: false,
              groupTags: [],
              updatedAt: '2026-12-27T00:00:00.000Z',
            },
            members: [],
            tasks: [
              {
                id: sharedTaskId,
                version: 1,
                value: { title: '共享任务', status: 'notStarted' },
                createdByUid: 'u1',
                updatedByUid: 'u1',
                completedByUid: null,
                completedAt: null,
                createdAt: '2026-12-27T00:00:00.000Z',
                updatedAt: '2026-12-27T00:00:00.000Z',
                deletedAt: null,
                canDelete: true,
              },
            ],
          }), {
            status: 200,
            headers: { 'Yunle-Todo-Subject': 'u1' },
          })
        }
        return new Response('not found', { status: 404 })
      },
    })

    // Move to listB and clear myDayDate and batch check steps in a single mutation
    const moved = await client.updatePersonalTask(taskId, {
      targetListId: listB,
      myDayDate: null,
      toggleSteps: [
        { stepId: 's1', isChecked: true },
        { stepId: 's2', isChecked: true },
      ],
    })
    expect(personalMutations).toHaveLength(1)
    expect(moved.record.value?.listId).toBe(listB)
    expect(moved.record.value?.myDayDate).toBeUndefined()
    expect(moved.record.value?.checklistItems?.every(s => s.isChecked)).toBe(true)

    // Move back to inbox deletes listId
    const toInbox = await client.updatePersonalTask(taskId, { targetListId: null, myDayDate: '2026-12-28' })
    expect(toInbox.record.value?.listId).toBeUndefined()
    expect(toInbox.record.value?.myDayDate).toBe('2026-12-28')

    // Non-additive move/myDayDate MUST NOT auto-retry on 409 version_conflict
    simulateConflict = true
    const countBefore = personalMutations.length
    await expect(client.updatePersonalTask(taskId, { targetListId: listA })).rejects.toMatchObject({ code: 'version_conflict' })
    await expect(client.updatePersonalTask(taskId, { myDayDate: '2026-12-29' })).rejects.toMatchObject({ code: 'version_conflict' })
    expect(personalMutations.length).toBe(countBefore + 2)

    // Shared task rejects targetListId and myDayDate
    await expect(client.updateSharedTask(sharedListId, sharedTaskId, { targetListId: listA })).rejects.toMatchObject({ code: 'unsupported_for_shared' })
    await expect(client.updateSharedTask(sharedListId, sharedTaskId, { myDayDate: '2026-12-28' })).rejects.toMatchObject({ code: 'invalid_args' })
  })

  it('downloads attachments securely with SHA-256 verification, redirect blocking, exclusive write, and URL redaction', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ylf-todo-att-'))
    try {
      const payload = new Uint8Array(Buffer.from('hello-image-bytes'))
      const sha256 = createHash('sha256').update(payload).digest('hex')
      const signedUrl = 'https://cos.example.com/obj/att_12345678?q-signature=SECRET_SIG'
      let cosAuthHeader: string | null = null
      let mode: 'ok' | 'bad-sha' | 'oversize' | 'http' = 'ok'

      const client = new YunleTodoClient({
        apiOrigin: 'https://todo-api.yunle.fun',
        getSession: async () => makeSession('secret-token', 'u1'),
        fetchImpl: async (input, init) => {
          const url = String(input)
          if (url.endsWith('/v1/todos/attachments/att_12345678/download-url')) {
            return new Response(JSON.stringify({
              url: mode === 'http'
                ? 'http://cos.example.com/obj/att_12345678?q-signature=SECRET_SIG'
                : signedUrl,
              expiresAt: '2026-12-28T15:00:00.000Z',
            }), {
              status: 200,
              headers: { 'Yunle-Todo-Subject': 'u1' },
            })
          }
          if (url.includes('cos.example.com')) {
            cosAuthHeader = new Headers(init?.headers).get('authorization')
            expect(init?.redirect).toBe('error')
            if (mode === 'bad-sha')
              return new Response(new Uint8Array(Buffer.from('tampered-12345678')), { status: 200 })
            if (mode === 'oversize')
              return new Response(new Uint8Array(payload.byteLength + 10), { status: 200 })
            return new Response(payload, { status: 200 })
          }
          return new Response('not found', { status: 404 })
        },
      })

      const meta = {
        id: 'att_12345678',
        name: 'demo.png',
        contentType: 'image/png',
        size: payload.byteLength,
        sha256,
      }
      const destPath = join(dir, 'att_12345678-demo.png')
      const saved = await client.downloadAttachment(meta, destPath)
      expect(cosAuthHeader).toBeNull()
      expect(saved.sha256).toBe(sha256)
      expect(readFileSync(destPath)).toEqual(Buffer.from(payload))
      if (process.platform !== 'win32')
        expect(statSync(destPath).mode & 0o777).toBe(0o600)

      // Exclusive write rejects overwrite without force; force succeeds
      await expect(client.downloadAttachment(meta, destPath)).rejects.toMatchObject({ code: 'file_exists' })
      await expect(client.downloadAttachment(meta, destPath, { force: true })).resolves.toMatchObject({ size: payload.byteLength })

      // Reject non-https download URL without leaking signature
      mode = 'http'
      await expect(client.downloadAttachment(meta, join(dir, 'http.png'))).rejects.toSatisfy((err: Error) => {
        return !err.message.includes('SECRET_SIG')
      })

      // Reject bad SHA-256 and do not commit file
      mode = 'bad-sha'
      await expect(client.downloadAttachment(meta, join(dir, 'bad.png'))).rejects.toMatchObject({ code: 'attachment_integrity_mismatch' })

      // Abort oversized stream
      mode = 'oversize'
      await expect(client.downloadAttachment(meta, join(dir, 'big.png'))).rejects.toMatchObject({ code: 'attachment_too_large' })
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects blank steps and conflicting noteAppend + noteReplace', async () => {
    const taskId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const client = new YunleTodoClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      getSession: async () => makeSession('at', 'u1'),
      fetchImpl: async () => new Response(JSON.stringify({
        records: [
          {
            id: taskId,
            kind: 'task',
            version: 1,
            value: { title: 'T', status: 'notStarted' },
            updatedAt: '2026-12-28T00:00:00.000Z',
            deletedAt: null,
          },
        ],
      }), {
        status: 200,
        headers: { 'Yunle-Todo-Subject': 'u1' },
      }),
    })
    await expect(client.updatePersonalTask(taskId, {
      addSteps: ['   '],
    })).rejects.toMatchObject({ code: 'invalid_checklist' })
    await expect(client.updatePersonalTask(taskId, { noteAppend: 'a', noteReplace: 'b' })).rejects.toMatchObject({ code: 'invalid_args' })
  })

  it('gives 1-based position precedence over numeric personal step IDs and aborts requireExactVersion on 409', async () => {
    const taskId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    let attempts = 0
    const client = new YunleTodoClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      getSession: async () => makeSession('at', 'u1'),
      fetchImpl: async (input, init) => {
        const url = new URL(String(input))
        if (url.pathname === '/v1/todos/export') {
          return new Response(JSON.stringify({
            records: [
              {
                id: taskId,
                kind: 'task',
                version: 1,
                value: {
                  title: 'T',
                  status: 'notStarted',
                  checklistItems: [
                    { id: 'a', displayName: '第一项', isChecked: false },
                    { id: '1', displayName: 'ID为1的第二项', isChecked: false },
                  ],
                },
                updatedAt: '2026-12-28T00:00:00.000Z',
                deletedAt: null,
              },
            ],
          }), {
            status: 200,
            headers: { 'Yunle-Todo-Subject': 'u1' },
          })
        }
        if (url.pathname === '/v1/todos/mutations' && init?.method === 'POST') {
          attempts += 1
          return new Response(JSON.stringify({
            error: 'version_conflict',
            message: 'conflict',
            record: {
              id: taskId,
              kind: 'task',
              version: 2,
              value: { title: 'T', status: 'notStarted', checklistItems: [] },
              updatedAt: '2026-12-28T00:00:00.000Z',
              deletedAt: null,
            },
          }), {
            status: 409,
            headers: { 'Yunle-Todo-Subject': 'u1' },
          })
        }
        return new Response('not found', { status: 404 })
      },
    })
    const { resolvePersonalStepTarget } = await import('../client.js')
    expect(resolvePersonalStepTarget({
      id: taskId,
      kind: 'task',
      version: 1,
      value: {
        title: 'T',
        status: 'notStarted',
        checklistItems: [
          { id: 'a', displayName: '第一项', isChecked: false },
          { id: '1', displayName: 'ID为1的第二项', isChecked: false },
        ],
      },
      updatedAt: '2026-12-28T00:00:00.000Z',
      deletedAt: null,
    }, '1').stepIndex).toBe(0)

    await expect(client.updatePersonalTask(taskId, {
      requireExactVersion: true,
      toggleSteps: [
        { stepId: 'a', isChecked: true },
      ],
    })).rejects.toMatchObject({ code: 'version_conflict' })
    expect(attempts).toBe(1)
  })

  it('updates and clears personal reminder/recurrence/myDay without auto-retrying 409 conflicts and rejects them on shared tasks', async () => {
    const personalTaskId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const mutations: Array<Record<string, unknown>> = []
    let version = 1
    let conflictOnNext = false
    let serverValue: Record<string, unknown> = {
      title: '吃药',
      status: 'notStarted',
      importance: 'high',
      myDayDate: '2026-12-28',
      isReminderOn: false,
    }

    const client = new YunleTodoClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      getSession: async () => makeSession(),
      fetchImpl: async (url, init) => {
        const u = String(url)
        if (u.endsWith('/v1/todos/export')) {
          return new Response(JSON.stringify({
            records: [
              {
                id: personalTaskId,
                kind: 'task',
                version,
                value: serverValue,
                updatedAt: '2026-12-28T07:00:00.000Z',
                deletedAt: null,
              },
            ],
          }), { status: 200 })
        }
        if (u.endsWith('/v1/todos/mutations')) {
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>
          mutations.push(body)
          if (conflictOnNext) {
            conflictOnNext = false
            return new Response(JSON.stringify({
              error: 'version_conflict',
              record: {
                id: personalTaskId,
                kind: 'task',
                version: version + 1,
                value: {
                  ...serverValue,
                  isReminderOn: true,
                  reminderDateTime: { dateTime: '2027-01-14T12:00:00', timeZone: 'Asia/Shanghai' },
                },
                updatedAt: '2026-12-28T07:01:00.000Z',
                deletedAt: null,
              },
            }), { status: 409 })
          }
          version = Number(body.version) + 1
          serverValue = body.value as Record<string, unknown>
          return new Response(JSON.stringify({
            record: {
              id: personalTaskId,
              kind: 'task',
              version,
              value: serverValue,
              updatedAt: '2026-12-28T07:02:00.000Z',
              deletedAt: null,
            },
          }), { status: 200 })
        }
        if (u.includes('/snapshot')) {
          return new Response(JSON.stringify({
            list: {
              id: LIST_ID,
              title: '共享清单',
              ownerUid: 'u1',
              role: 'owner',
              membershipInstanceId: MEMBER_INSTANCE,
              listRevision: '1',
              allowCollaboratorDelete: false,
              groupTags: [],
              updatedAt: '2026-12-28T07:00:00.000Z',
            },
            members: [],
            tasks: [
              {
                id: TASK_ID,
                version: 1,
                value: { title: '共享任务', status: 'notStarted' },
                createdByUid: 'u1',
                updatedByUid: 'u1',
                completedByUid: null,
                completedAt: null,
                createdAt: '2026-12-28T07:00:00.000Z',
                updatedAt: '2026-12-28T07:00:00.000Z',
                deletedAt: null,
              },
            ],
          }), { status: 200 })
        }
        return new Response('{}', { status: 404 })
      },
    })

    // Set reminder, recurrence, and myDayDate
    await client.updatePersonalTask(personalTaskId, {
      reminderDateTime: { dateTime: '2027-01-14T09:00:00', timeZone: 'Asia/Shanghai' },
      recurrence: {
        pattern: { type: 'absoluteMonthly', interval: 1, dayOfMonth: 14 },
        range: { type: 'noEnd', startDate: '2027-01-14' },
      },
      myDayDate: '2027-01-14',
    })
    expect(mutations[0].value).toMatchObject({
      isReminderOn: true,
      reminderDateTime: { dateTime: '2027-01-14T09:00:00', timeZone: 'Asia/Shanghai' },
      recurrence: {
        pattern: { type: 'absoluteMonthly', interval: 1, dayOfMonth: 14 },
        range: { type: 'noEnd', startDate: '2027-01-14' },
      },
      myDayDate: '2027-01-14',
    })

    // 409 conflict on reminder/recurrence/myDay must NOT auto-overwrite
    conflictOnNext = true
    await expect(client.updatePersonalTask(personalTaskId, {
      reminderDateTime: { dateTime: '2027-01-14T08:00:00', timeZone: 'Asia/Shanghai' },
    })).rejects.toMatchObject({ status: 409, code: 'version_conflict' })
    expect(mutations).toHaveLength(2)

    // Clear reminder, recurrence, and myDayDate
    await client.updatePersonalTask(personalTaskId, {
      reminderDateTime: null,
      recurrence: null,
      myDayDate: null,
    })
    const cleared = mutations[2].value as Record<string, unknown>
    expect(cleared.isReminderOn).toBeUndefined()
    expect(cleared.reminderDateTime).toBeUndefined()
    expect(cleared.recurrence).toBeUndefined()
    expect(cleared.myDayDate).toBeUndefined()

    // Shared task must reject personal-only fields
    await expect(client.updateSharedTask(LIST_ID, TASK_ID, {
      reminderDateTime: { dateTime: '2027-01-14T09:00:00', timeZone: 'Asia/Shanghai' },
    })).rejects.toMatchObject({ status: 400, code: 'unsupported_shared_feature' })
    await expect(client.updateSharedTask(LIST_ID, TASK_ID, {
      recurrence: {
        pattern: { type: 'daily', interval: 1 },
      },
    })).rejects.toMatchObject({ status: 400, code: 'unsupported_shared_feature' })
    await expect(client.updateSharedTask(LIST_ID, TASK_ID, {
      myDayDate: '2027-01-14',
    })).rejects.toMatchObject({ status: 400, code: 'invalid_args' })
  })

  it('spawns next recurring personal task on completion, handles 409 idempotency/deleted slots, respects end limits, and moves lists', async () => {
    const parentId = '05b386c5-b213-8236-ad31-2e4812238c1a'
    const listA = 'a0e8fbd2-8525-8092-a471-ec12cbf64a2f'
    const listB = 'b0e8fbd2-8525-8092-a471-ec12cbf64a2f'
    const childId0 = deterministicNextTaskId(parentId, '2027-02-14', 0)
    const childId1 = deterministicNextTaskId(parentId, '2027-02-14', 1)

    const mutations: Array<Record<string, unknown>> = []
    let records: Array<Record<string, unknown>> = [
      {
        id: parentId,
        kind: 'task',
        version: 1,
        value: {
          title: '吃伊曲康唑胶囊（中午 12:30）',
          status: 'notStarted',
          importance: 'high',
          listId: listA,
          myDayDate: '2027-01-14',
          dueDateTime: { dateTime: '2027-01-14T00:00:00.0000000', timeZone: 'UTC' },
          isReminderOn: true,
          reminderDateTime: { dateTime: '2027-01-14T12:30:00', timeZone: 'Asia/Shanghai' },
          recurrence: {
            pattern: { type: 'absoluteMonthly', interval: 1, dayOfMonth: 14 },
            range: { type: 'noEnd', startDate: '2027-01-14' },
          },
          checklistItems: [
            { id: 'step-1', displayName: '第 1 天', isChecked: true },
            { id: 'step-2', displayName: '   ', isChecked: false },
          ],
        },
        updatedAt: '2027-01-14T04:00:00.000Z',
        deletedAt: null,
      },
    ]

    let childConflictMode: 'none' | 'deleted_slot' | 'active_existing' = 'deleted_slot'
    const client = new YunleTodoClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      getSession: async () => makeSession(),
      fetchImpl: async (url, init) => {
        const u = String(url)
        if (u.endsWith('/v1/todos/export')) {
          return new Response(JSON.stringify({
            records: records.filter(r => r.deletedAt === null),
          }), { status: 200 })
        }
        if (u.includes('/v1/todos/sync')) {
          return new Response(JSON.stringify({
            records,
            cursor: '1',
            hasMore: false,
          }), { status: 200 })
        }
        if (u.endsWith('/v1/todos/mutations')) {
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>
          mutations.push(body)
          if (body.id === childId0 && childConflictMode === 'deleted_slot') {
            return new Response(JSON.stringify({
              error: 'version_conflict',
              record: {
                id: childId0,
                kind: 'task',
                version: 2,
                value: null,
                updatedAt: '2027-01-14T05:00:00.000Z',
                deletedAt: '2027-01-14T05:00:00.000Z',
              },
            }), { status: 409 })
          }
          if (body.id === childId0 && childConflictMode === 'active_existing') {
            return new Response(JSON.stringify({
              error: 'version_conflict',
              record: {
                id: childId0,
                kind: 'task',
                version: 1,
                value: body.value,
                updatedAt: '2027-01-14T05:00:00.000Z',
                deletedAt: null,
              },
            }), { status: 409 })
          }
          const saved = {
            id: body.id,
            kind: body.kind,
            version: Number(body.version) + 1,
            value: body.value,
            updatedAt: (body.value as { completedDateTime?: { dateTime?: string } } | null)?.completedDateTime?.dateTime
              ?? '2027-01-14T05:05:00.000Z',
            deletedAt: null,
          }
          records = records.filter(r => r.id !== saved.id).concat(saved)
          return new Response(JSON.stringify({ record: saved }), { status: 200 })
        }
        return new Response('{}', { status: 404 })
      },
    })

    // First slot is deleted on server -> skips to attempt 1 (childId1)
    const completed = await client.updatePersonalTask(parentId, { status: 'completed' }, {
      uid: 'user-1',
      todayKey: '2027-01-14',
    })
    expect(completed.record.value?.status).toBe('completed')
    expect(completed.nextOccurrence?.id).toBe(childId1)
    expect(completed.nextOccurrence?.value).toMatchObject({
      title: '吃伊曲康唑胶囊（中午 12:30）',
      status: 'notStarted',
      listId: listA,
      dueDateTime: { dateTime: '2027-02-14T00:00:00.0000000', timeZone: 'UTC' },
      isReminderOn: true,
      reminderDateTime: { dateTime: '2027-02-14T12:30:00+08:00', timeZone: 'Asia/Shanghai' },
    })
    expect(completed.nextOccurrence?.value?.myDayDate).toBeUndefined()
    expect(completed.nextOccurrence?.value?.completedDateTime).toBeUndefined()
    expect(completed.nextOccurrence?.value?.checklistItems).toEqual([
      {
        id: deterministicChecklistStepId(parentId, '2027-02-14', 0),
        displayName: '第 1 天',
        isChecked: false,
      },
    ])

    // Cross-list move and move to inbox
    const moved = await client.updatePersonalTask(childId1, { targetListId: listB })
    expect(moved.record.value?.listId).toBe(listB)
    const inboxed = await client.updatePersonalTask(childId1, { targetListId: null })
    expect(inboxed.record.value?.listId).toBeUndefined()

    // Concurrent 409 returning active existing record reuses it idempotently
    childConflictMode = 'active_existing'
    records = [
      {
        id: parentId,
        kind: 'task',
        version: 1,
        value: {
          title: '并发测试',
          status: 'notStarted',
          dueDateTime: { dateTime: '2027-01-14T00:00:00.0000000', timeZone: 'UTC' },
          recurrence: {
            pattern: { type: 'absoluteMonthly', interval: 1, dayOfMonth: 14 },
            range: { type: 'noEnd', startDate: '2027-01-14' },
          },
        },
        updatedAt: '2027-01-14T04:00:00.000Z',
        deletedAt: null,
      },
    ]
    const reused = await client.updatePersonalTask(parentId, { status: 'completed' }, {
      uid: 'user-1',
      todayKey: '2027-01-14',
    })
    expect(reused.nextOccurrence?.id).toBe(childId0)

    // Ended recurrence does not spawn a child
    childConflictMode = 'none'
    records = [
      {
        id: parentId,
        kind: 'task',
        version: 1,
        value: {
          title: '最后一次',
          status: 'notStarted',
          dueDateTime: { dateTime: '2027-01-14T00:00:00.0000000', timeZone: 'UTC' },
          recurrence: {
            pattern: { type: 'absoluteMonthly', interval: 1, dayOfMonth: 14 },
            range: { type: 'endDate', startDate: '2027-01-14', endDate: '2027-01-20' },
          },
        },
        updatedAt: '2027-01-14T04:00:00.000Z',
        deletedAt: null,
      },
    ]
    const finished = await client.updatePersonalTask(parentId, { status: 'completed' }, {
      uid: 'user-1',
      todayKey: '2027-01-14',
    })
    expect(finished.nextOccurrence).toBeUndefined()

    // Shared task rejects targetListId move
    await expect(client.updateSharedTask(LIST_ID, TASK_ID, {
      targetListId: listB,
    })).rejects.toMatchObject({ status: 400, code: 'unsupported_for_shared' })
  })

  it('recovers missing recurring successor without rewriting parent, skips tombstones from /sync, and pins parent UID', async () => {
    const parentId = '05b386c5-b213-8236-ad31-2e4812238c1a'
    const childId0 = deterministicNextTaskId(parentId, '2027-02-14', 0)
    const childId1 = deterministicNextTaskId(parentId, '2027-02-14', 1)

    let currentSessionUid = 'user-1'
    let failChildQuotaOnce = true
    const mutatedIds: string[] = []
    let allRecords: Array<Record<string, unknown>> = [
      {
        id: parentId,
        kind: 'task',
        version: 1,
        value: {
          title: '吃药',
          status: 'notStarted',
          dueDateTime: { dateTime: '2027-01-14T00:00:00.0000000', timeZone: 'UTC' },
          recurrence: {
            pattern: { type: 'absoluteMonthly', interval: 1, dayOfMonth: 14 },
            range: { type: 'noEnd', startDate: '2027-01-14' },
          },
        },
        updatedAt: '2027-01-14T04:00:00.000Z',
        deletedAt: null,
      },
    ]

    const client = new YunleTodoClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      getSession: async () => makeSession('at-1', currentSessionUid),
      fetchImpl: async (url, init) => {
        const u = String(url)
        if (u.endsWith('/v1/todos/export')) {
          return new Response(JSON.stringify({
            records: allRecords.filter(r => r.deletedAt === null),
          }), {
            status: 200,
            headers: { 'Yunle-Todo-Subject': currentSessionUid },
          })
        }
        if (u.includes('/v1/todos/sync')) {
          return new Response(JSON.stringify({
            records: allRecords,
            cursor: '1',
            hasMore: false,
          }), {
            status: 200,
            headers: { 'Yunle-Todo-Subject': currentSessionUid },
          })
        }
        if (u.endsWith('/v1/todos/mutations')) {
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>
          mutatedIds.push(String(body.id))
          if (body.id === childId0 && failChildQuotaOnce) {
            failChildQuotaOnce = false
            return new Response(JSON.stringify({
              error: 'task_limit_exceeded',
              message: '已达到任务上限',
            }), {
              status: 403,
              headers: { 'Yunle-Todo-Subject': currentSessionUid },
            })
          }
          const saved = {
            id: body.id,
            kind: body.kind,
            version: Number(body.version) + 1,
            value: body.value,
            updatedAt: (body.value as { completedDateTime?: { dateTime?: string } } | null)?.completedDateTime?.dateTime
              ?? '2027-01-14T05:05:00.000Z',
            deletedAt: null,
          }
          allRecords = allRecords.filter(r => r.id !== saved.id).concat(saved)
          return new Response(JSON.stringify({ record: saved }), {
            status: 200,
            headers: { 'Yunle-Todo-Subject': currentSessionUid },
          })
        }
        return new Response('{}', { status: 404 })
      },
    })

    // 1) Parent commits, child fails with quota error -> error notes parentUpdated
    await expect(client.updatePersonalTask(parentId, { status: 'completed' }, {
      todayKey: '2027-01-14',
    })).rejects.toMatchObject({
      status: 403,
      code: 'task_limit_exceeded',
      details: { parentUpdated: true, parentId, parentVersion: 2 },
    })

    // 2) Switching account before retrying recovery must reject with subject_mismatch (pinned UID)
    const parentNowCompleted = allRecords.find(r => r.id === parentId)!
    mutatedIds.length = 0
    currentSessionUid = 'user-2'
    await expect(client.updatePersonalTask(parentId, { status: 'completed' }, {
      uid: 'user-1',
      scopedTasks: [parentNowCompleted as never],
      todayKey: '2027-01-14',
    })).rejects.toMatchObject({ status: 409, code: 'subject_mismatch' })
    expect(mutatedIds).toEqual([])

    // 3) Switching back to original account and retrying done skips parent mutation and creates childId0
    currentSessionUid = 'user-1'
    const recovered = await client.updatePersonalTask(parentId, { status: 'completed' }, {
      todayKey: '2027-01-14',
    })
    expect(mutatedIds).toEqual([childId0])
    expect(recovered.nextOccurrence?.id).toBe(childId0)

    // 4) Delete childId0 (tombstone visible only in /sync), reopen parent, re-complete -> advances to childId1
    allRecords = allRecords.map(r => r.id === childId0
      ? { ...r, value: null, deletedAt: '2027-01-14T06:00:00.000Z' }
      : r.id === parentId
        ? {
            ...r,
            version: 3,
            value: { ...(r.value as Record<string, unknown>), status: 'notStarted' },
          }
        : r)
    mutatedIds.length = 0
    const respawned = await client.updatePersonalTask(parentId, { status: 'completed' }, {
      todayKey: '2027-01-14',
    })
    expect(mutatedIds).toEqual([parentId, childId1])
    expect(respawned.nextOccurrence?.id).toBe(childId1)
  })

  it('anchors undated recovery to completedDateTime, resumes past older tombstones, avoids spawning on completed edit, and wraps network errors', async () => {
    const parentId = '05b386c5-b213-8236-ad31-2e4812238c1b'
    const childJan2 = deterministicNextTaskId(parentId, '2027-01-02', 0)
    const childJan2Attempt1 = deterministicNextTaskId(parentId, '2027-01-02', 1)

    let failSyncWithNetwork = false
    let records: Array<Record<string, unknown>> = [
      {
        id: parentId,
        kind: 'task',
        version: 3,
        value: {
          title: '无截止每日',
          status: 'completed',
          completedDateTime: { dateTime: '2027-01-01T10:00:00.000Z', timeZone: 'UTC' },
          recurrence: {
            pattern: { type: 'daily', interval: 1 },
            range: { type: 'noEnd', startDate: '2027-01-01' },
          },
        },
        updatedAt: '2027-01-01T10:00:00.000Z',
        deletedAt: null,
      },
      // Older tombstone created BEFORE the current completion (2027-01-01T10:00Z)
      {
        id: childJan2,
        kind: 'task',
        version: 2,
        value: null,
        updatedAt: '2027-01-01T09:00:00.000Z',
        deletedAt: '2027-01-01T09:00:00.000Z',
      },
    ]

    const mutatedIds: string[] = []
    const client = new YunleTodoClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      getSession: async () => makeSession('at-1', 'user-1'),
      fetchImpl: async (url, init) => {
        const u = String(url)
        if (u.endsWith('/v1/todos/export')) {
          return new Response(JSON.stringify({
            records: records.filter(r => r.deletedAt === null),
          }), {
            status: 200,
            headers: { 'Yunle-Todo-Subject': 'user-1' },
          })
        }
        if (u.includes('/v1/todos/sync')) {
          if (failSyncWithNetwork) {
            failSyncWithNetwork = false
            throw new Error('network reset')
          }
          return new Response(JSON.stringify({
            records,
            cursor: '1',
            hasMore: false,
          }), {
            status: 200,
            headers: { 'Yunle-Todo-Subject': 'user-1' },
          })
        }
        if (u.endsWith('/v1/todos/mutations')) {
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>
          mutatedIds.push(String(body.id))
          const saved = {
            id: body.id,
            kind: body.kind,
            version: Number(body.version) + 1,
            value: body.value,
            updatedAt: '2027-01-02T01:00:00.000Z',
            deletedAt: null,
          }
          records = records.filter(r => r.id !== saved.id).concat(saved)
          return new Response(JSON.stringify({ record: saved }), {
            status: 200,
            headers: { 'Yunle-Todo-Subject': 'user-1' },
          })
        }
        return new Response('{}', { status: 404 })
      },
    })

    // Retrying recovery on Jan 2 still anchors to completedDateTime (Jan 1 -> Jan 2) and resumes attempt 1 past older tombstone
    const recovered = await client.updatePersonalTask(parentId, { status: 'completed' }, {
      todayKey: '2027-01-02',
    })
    expect(mutatedIds).toEqual([childJan2Attempt1])
    expect(recovered.nextOccurrence?.id).toBe(childJan2Attempt1)

    // Editing an already-completed parent with --status completed --due ... must NOT spawn another series
    mutatedIds.length = 0
    const edited = await client.updatePersonalTask(parentId, {
      status: 'completed',
      dueDateTime: { dateTime: '2027-01-07T00:00:00.0000000', timeZone: 'UTC' },
    }, { todayKey: '2027-01-02' })
    expect(mutatedIds).toEqual([parentId])
    expect(edited.nextOccurrence).toBeUndefined()

    // Non-YunleTodoError network failure during successor sync wraps with parentUpdated metadata
    records = [
      {
        id: parentId,
        kind: 'task',
        version: 1,
        value: {
          title: '断网测试',
          status: 'notStarted',
          dueDateTime: { dateTime: '2027-01-01T00:00:00.0000000', timeZone: 'UTC' },
          recurrence: {
            pattern: { type: 'daily', interval: 1 },
            range: { type: 'noEnd', startDate: '2027-01-01' },
          },
        },
        updatedAt: '2027-01-01T00:00:00.000Z',
        deletedAt: null,
      },
    ]
    failSyncWithNetwork = true
    await expect(client.updatePersonalTask(parentId, { status: 'completed' }, {
      todayKey: '2027-01-01',
    })).rejects.toMatchObject({
      status: 502,
      code: 'successor_creation_failed',
      details: { parentUpdated: true, parentId, parentVersion: 2 },
    })
  })

  it('aborts successor creation with parent_changed when parent is missing or reopened in /sync, and reuses preloaded /sync map on recovery', async () => {
    const parentId = '05b386c5-b213-8236-ad31-2e4812238c1c'
    const childId = deterministicNextTaskId(parentId, '2027-01-02', 0)
    let syncCalls = 0
    const mutatedIds: string[] = []
    let syncRecords: Array<Record<string, unknown>> = []
    const exportRecords: Array<Record<string, unknown>> = [
      {
        id: parentId,
        kind: 'task',
        version: 1,
        value: {
          title: '父任务',
          status: 'notStarted',
          dueDateTime: { dateTime: '2027-01-01T00:00:00.0000000', timeZone: 'UTC' },
          recurrence: {
            pattern: { type: 'daily', interval: 1 },
            range: { type: 'noEnd', startDate: '2027-01-01' },
          },
        },
        updatedAt: '2027-01-01T00:00:00.000Z',
        deletedAt: null,
      },
    ]

    const client = new YunleTodoClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      getSession: async () => makeSession('at-1', 'user-1'),
      fetchImpl: async (url, init) => {
        const u = String(url)
        if (u.endsWith('/v1/todos/export')) {
          return new Response(JSON.stringify({ records: exportRecords }), {
            status: 200,
            headers: { 'Yunle-Todo-Subject': 'user-1' },
          })
        }
        if (u.includes('/v1/todos/sync')) {
          syncCalls += 1
          return new Response(JSON.stringify({
            records: syncRecords,
            cursor: '1',
            hasMore: false,
          }), {
            status: 200,
            headers: { 'Yunle-Todo-Subject': 'user-1' },
          })
        }
        if (u.endsWith('/v1/todos/mutations')) {
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>
          mutatedIds.push(String(body.id))
          const saved = {
            id: body.id,
            kind: body.kind,
            version: Number(body.version) + 1,
            value: body.value,
            updatedAt: '2027-01-01T01:00:00.000Z',
            deletedAt: null,
          }
          if (body.id === childId)
            syncRecords = syncRecords.concat(saved)
          return new Response(JSON.stringify({ record: saved }), {
            status: 200,
            headers: { 'Yunle-Todo-Subject': 'user-1' },
          })
        }
        return new Response('{}', { status: 404 })
      },
    })

    // Parent missing in /sync must abort with 409 parent_changed without creating child
    await expect(client.updatePersonalTask(parentId, { status: 'completed' }, {
      todayKey: '2027-01-01',
    })).rejects.toMatchObject({
      status: 409,
      code: 'parent_changed',
      details: { parentUpdated: true, parentId, parentVersion: 2 },
    })
    expect(mutatedIds).toEqual([parentId])

    // Cached completed snapshot without uid verifies via /sync ONCE and reuses the map to spawn child
    const completedParent = {
      id: parentId,
      kind: 'task' as const,
      version: 2,
      value: {
        title: '父任务',
        status: 'completed' as const,
        dueDateTime: { dateTime: '2027-01-01T00:00:00.0000000', timeZone: 'UTC' },
        completedDateTime: { dateTime: '2027-01-01T01:00:00.000Z', timeZone: 'UTC' },
        recurrence: {
          pattern: { type: 'daily', interval: 1 },
          range: { type: 'noEnd', startDate: '2027-01-01' },
        },
      },
      updatedAt: '2027-01-01T01:00:00.000Z',
      deletedAt: null,
    }
    syncRecords = [completedParent]
    syncCalls = 0
    mutatedIds.length = 0
    const recovered = await client.updatePersonalTask(parentId, { status: 'completed' }, {
      scopedTasks: [completedParent],
      todayKey: '2027-01-02',
    })
    expect(syncCalls).toBe(1)
    expect(mutatedIds).toEqual([childId])
    expect(recovered.nextOccurrence?.id).toBe(childId)
  })

  it('handles concurrent done 409 without rewriting parent, reconciles mutation_reused, and blocks edited-after-completion recovery', async () => {
    const parentId = '05b386c5-b213-8236-ad31-2e4812238c1d'
    const childId = deterministicNextTaskId(parentId, '2027-01-02', 0)
    const mutatedIds: string[] = []
    let mode: 'concurrent_409' | 'mutation_reused' | 'edited_after_completion' = 'concurrent_409'
    let syncRecords: Array<Record<string, unknown>> = []

    const incompleteParent = {
      id: parentId,
      kind: 'task' as const,
      version: 1,
      value: {
        title: '并发完成测试',
        status: 'notStarted' as const,
        dueDateTime: { dateTime: '2027-01-01T00:00:00.0000000', timeZone: 'UTC' },
        recurrence: {
          pattern: { type: 'daily', interval: 1 },
          range: { type: 'noEnd', startDate: '2027-01-01' },
        },
      },
      updatedAt: '2027-01-01T00:00:00.000Z',
      deletedAt: null,
    }
    const completedParent = {
      ...incompleteParent,
      version: 2,
      value: {
        ...incompleteParent.value,
        status: 'completed' as const,
        completedDateTime: { dateTime: '2027-01-01T01:00:00.000Z', timeZone: 'UTC' },
      },
      updatedAt: '2027-01-01T01:00:00.000Z',
    }

    const client = new YunleTodoClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      getSession: async () => makeSession('at-1', 'user-1'),
      fetchImpl: async (url, init) => {
        const u = String(url)
        if (u.endsWith('/v1/todos/export')) {
          return new Response(JSON.stringify({
            records: mode === 'edited_after_completion'
              ? syncRecords
              : [incompleteParent],
          }), {
            status: 200,
            headers: { 'Yunle-Todo-Subject': 'user-1' },
          })
        }
        if (u.includes('/v1/todos/sync')) {
          return new Response(JSON.stringify({
            records: syncRecords,
            cursor: '1',
            hasMore: false,
          }), {
            status: 200,
            headers: { 'Yunle-Todo-Subject': 'user-1' },
          })
        }
        if (u.endsWith('/v1/todos/mutations')) {
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>
          mutatedIds.push(String(body.id))
          if (body.id === parentId && mode === 'concurrent_409') {
            syncRecords = [completedParent]
            return new Response(JSON.stringify({
              error: 'version_conflict',
              record: completedParent,
            }), {
              status: 409,
              headers: { 'Yunle-Todo-Subject': 'user-1' },
            })
          }
          if (body.id === childId && mode === 'mutation_reused') {
            const otherClientChild = {
              id: childId,
              kind: 'task',
              version: 1,
              value: {
                ...(body.value as Record<string, unknown>),
                checklistItems: [
                  { id: 'ios-rand', displayName: 's', isChecked: false },
                ],
              },
              updatedAt: '2027-01-01T01:00:02.000Z',
              deletedAt: null,
            }
            syncRecords = [completedParent, otherClientChild]
            return new Response(JSON.stringify({
              error: 'mutation_reused',
              message: 'mutation reused',
            }), {
              status: 409,
              headers: { 'Yunle-Todo-Subject': 'user-1' },
            })
          }
          const saved = {
            id: body.id,
            kind: body.kind,
            version: Number(body.version) + 1,
            value: body.value,
            updatedAt: '2027-01-01T01:00:01.000Z',
            deletedAt: null,
          }
          syncRecords = syncRecords.filter(r => r.id !== saved.id).concat(saved)
          return new Response(JSON.stringify({ record: saved }), {
            status: 200,
            headers: { 'Yunle-Todo-Subject': 'user-1' },
          })
        }
        return new Response('{}', { status: 404 })
      },
    })

    // 1) Concurrent done hitting 409 already-completed parent recovers successor without bumping parent version
    const concurrent = await client.updatePersonalTask(parentId, { status: 'completed' }, {
      todayKey: '2027-01-01',
    })
    expect(concurrent.record.version).toBe(2)
    expect(concurrent.nextOccurrence?.id).toBe(childId)
    expect(concurrent.nextOccurrenceCreated).toBe(true)
    expect(mutatedIds).toEqual([parentId, childId])

    // 2) mutation_reused on child POST reconciles via /sync and returns the other client's active child with created=false
    mode = 'mutation_reused'
    syncRecords = [completedParent]
    mutatedIds.length = 0
    const reconciled = await client.updatePersonalTask(parentId, { status: 'completed' }, {
      todayKey: '2027-01-01',
    })
    expect(reconciled.nextOccurrence?.id).toBe(childId)
    expect(reconciled.nextOccurrenceCreated).toBe(false)

    // 3) Additive edit (done --note-append) on already-completed parent must NOT spawn another recurring series
    mode = 'edited_after_completion'
    syncRecords = [
      {
        ...completedParent,
        version: 3,
        value: {
          ...completedParent.value,
          dueDateTime: { dateTime: '2027-01-07T00:00:00.0000000', timeZone: 'UTC' },
        },
        updatedAt: '2027-01-01T02:00:00.000Z',
      },
    ]
    mutatedIds.length = 0
    const noDup = await client.updatePersonalTask(parentId, {
      status: 'completed',
      noteAppend: '补写总结',
    }, {
      todayKey: '2027-01-01',
    })
    expect(noDup.nextOccurrence).toBeUndefined()
    expect(mutatedIds).toEqual([parentId])
  })

  it('uses PersonalSyncCacheStore for incremental /sync snapshots and avoids /export downloads', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ylf-todo-cache-'))
    try {
      const cache = new PersonalSyncCacheStore({
        filePath: join(dir, 'cache.json'),
      })
      const profileKey = buildProfileKey('https://auth.yunle.fun', 'https://todo-api.yunle.fun', 'todo-cli')
      const requestedUrls: string[] = []
      const task1Id = '11111111-1111-4111-8111-000000000001'
      const task2Id = '11111111-1111-4111-8111-000000000002'

      const client = new YunleTodoClient({
        apiOrigin: 'https://todo-api.yunle.fun',
        getSession: async () => makeSession('at-1', 'user-1'),
        personalSyncCache: cache,
        profileKey,
        fetchImpl: async (url) => {
          const u = String(url)
          requestedUrls.push(u)
          if (u.includes('cursor=0')) {
            return new Response(JSON.stringify({
              records: [
                {
                  id: task1Id,
                  kind: 'task',
                  version: 1,
                  value: { title: '任务一', status: 'notStarted' },
                  updatedAt: '2026-12-28T00:00:00.000Z',
                  deletedAt: null,
                },
              ],
              cursor: '5',
              hasMore: false,
            }), {
              status: 200,
              headers: { 'Yunle-Todo-Subject': 'user-1' },
            })
          }
          if (u.includes('cursor=5')) {
            return new Response(JSON.stringify({
              records: [
                {
                  id: task2Id,
                  kind: 'task',
                  version: 1,
                  value: { title: '新增任务二', status: 'notStarted' },
                  updatedAt: '2026-12-28T01:00:00.000Z',
                  deletedAt: null,
                },
              ],
              cursor: '6',
              hasMore: false,
            }), {
              status: 200,
              headers: { 'Yunle-Todo-Subject': 'user-1' },
            })
          }
          return new Response(JSON.stringify({
            records: [],
            cursor: '6',
            hasMore: false,
          }), {
            status: 200,
            headers: { 'Yunle-Todo-Subject': 'user-1' },
          })
        },
      })

      // Cold snapshot pulls cursor=0 -> stores cursor=5
      const snap1 = await client.getPersonalSnapshot()
      expect(snap1.snapshot.tasks.map(t => t.id)).toEqual([task1Id])
      expect(requestedUrls[0]).toContain('/v1/todos/sync?cursor=0')

      // Warm snapshot pulls cursor=5 -> merges task2 and advances cursor=6
      const snap2 = await client.getPersonalSnapshot()
      expect(snap2.snapshot.tasks.map(t => t.id).sort()).toEqual([task1Id, task2Id])
      expect(requestedUrls[1]).toContain('/v1/todos/sync?cursor=5')

      // Steady-state snapshot pulls cursor=6 -> 0 records returned
      const snap3 = await client.getPersonalSnapshot()
      expect(snap3.snapshot.tasks.length).toBe(2)
      expect(requestedUrls[2]).toContain('/v1/todos/sync?cursor=6')
      expect(requestedUrls.some(u => u.includes('/v1/todos/export'))).toBe(false)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('shifts additionalReminders on recurring completion, clears stale extras on update, and rejects on shared tasks', async () => {
    const parentId = '11111111-1111-4111-8111-111111111199'
    const sharedListId = '22222222-2222-4222-8222-222222222299'
    let records: Array<Record<string, unknown>> = [
      {
        id: parentId,
        kind: 'task',
        version: 1,
        value: {
          title: '吃药',
          status: 'notStarted',
          dueDateTime: { dateTime: '2027-01-14T00:00:00.0000000', timeZone: 'UTC' },
          isReminderOn: true,
          reminderDateTime: { dateTime: '2027-01-14T12:30:00+08:00', timeZone: 'Asia/Shanghai' },
          additionalReminders: [
            { id: 'rem-eve', dateTime: '2027-01-14T18:30:00+08:00', timeZone: 'Asia/Shanghai' },
          ],
          recurrence: {
            pattern: { type: 'absoluteMonthly', interval: 1, dayOfMonth: 14 },
            range: { type: 'noEnd', startDate: '2027-01-14' },
          },
        },
        updatedAt: '2027-01-14T00:00:00.000Z',
        deletedAt: null,
      },
    ]

    const client = new YunleTodoClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      getSession: async () => makeSession('at-1', 'user-1'),
      fetchImpl: async (url, init) => {
        const u = String(url)
        if (u.endsWith('/v1/todos/export') || u.includes('/v1/todos/sync')) {
          return new Response(JSON.stringify({ records, cursor: '1', hasMore: false }), {
            status: 200,
            headers: { 'Yunle-Todo-Subject': 'user-1' },
          })
        }
        if (u.endsWith('/v1/todos/mutations')) {
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>
          const saved = {
            id: body.id,
            kind: body.kind,
            version: Number(body.version) + 1,
            value: body.value,
            updatedAt: '2027-01-14T04:30:00.000Z',
            deletedAt: null,
          }
          records = records.filter(r => r.id !== saved.id).concat(saved)
          return new Response(JSON.stringify({ record: saved }), {
            status: 200,
            headers: { 'Yunle-Todo-Subject': 'user-1' },
          })
        }
        return new Response('{}', { status: 404 })
      },
    })

    // Completing recurring task shifts primary + additionalReminders preserving IDs
    const completed = await client.updatePersonalTask(parentId, { status: 'completed' }, { todayKey: '2027-01-14' })
    expect(completed.nextOccurrence?.value?.reminderDateTime).toEqual({
      dateTime: '2027-02-14T12:30:00+08:00',
      timeZone: 'Asia/Shanghai',
    })
    expect(completed.nextOccurrence?.value?.additionalReminders).toEqual([
      { id: 'rem-eve', dateTime: '2027-02-14T18:30:00+08:00', timeZone: 'Asia/Shanghai' },
    ])

    // Updating from 2 reminders to 1 removes additionalReminders
    const narrowed = await client.updatePersonalTask(completed.nextOccurrence!.id, {
      reminderDateTime: { dateTime: '2027-02-14T09:00:00+08:00', timeZone: 'Asia/Shanghai' },
      additionalReminders: null,
    })
    expect(narrowed.record.value?.reminderDateTime).toEqual({
      dateTime: '2027-02-14T09:00:00+08:00',
      timeZone: 'Asia/Shanghai',
    })
    expect(narrowed.record.value?.additionalReminders).toBeUndefined()

    // Shared task update rejects additionalReminders
    await expect(client.updateSharedTask(sharedListId, parentId, {
      additionalReminders: [
        { id: 'rem-1', dateTime: '2027-02-14T18:30:00Z', timeZone: 'UTC' },
      ],
    })).rejects.toMatchObject({ code: 'unsupported_shared_feature' })
  })
})
