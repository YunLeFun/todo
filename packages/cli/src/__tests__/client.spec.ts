import type { SharedListSnapshot, StoredSession } from '../types.js'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { findTaskByIdOrPrefix, resolveStepId, YunleTodoClient } from '../client.js'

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
})
