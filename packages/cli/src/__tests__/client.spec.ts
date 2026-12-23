import type { SharedListSnapshot, StoredSession } from '../types.js'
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
})
