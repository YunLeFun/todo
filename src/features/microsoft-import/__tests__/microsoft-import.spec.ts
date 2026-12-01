import type { MicrosoftImportConfig } from '@/config/env'
import type { TodoRecord, TodoTaskValue } from '@/features/sync'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMemoryStorage, createSyncEngine, createTodoApiClient } from '@/features/sync'
import { useTodoStore } from '@/features/todos/store'
import {
  buildMicrosoftAuthorizeUrl,
  buildMicrosoftImportPlan,
  consumePendingMsImportFlow,
  exchangeMicrosoftCode,
  fetchMicrosoftTodoWorkspace,
  MicrosoftAuthError,
  MicrosoftGraphError,
  MS_TODO_UUID_NAMESPACE,
  normalizeMicrosoftDueDate,
  savePendingMsImportFlow,
  uuidv5,
} from '../index'

const TEST_CONFIG: MicrosoftImportConfig = {
  clientId: '11111111-2222-3333-4444-555555555555',
  tenant: 'common',
  authority: 'https://login.microsoftonline.com/common',
  graphOrigin: 'https://graph.microsoft.com',
  scopes: 'https://graph.microsoft.com/Tasks.Read',
}

function createMemorySessionStorage(): Storage {
  const map = new Map<string, string>()
  return {
    get length() {
      return map.size
    },
    clear() {
      map.clear()
    },
    getItem(key) {
      return map.get(key) ?? null
    },
    key(index) {
      return [
        ...map.keys(),
      ][index] ?? null
    },
    removeItem(key) {
      map.delete(key)
    },
    setItem(key, value) {
      map.set(key, value)
    },
  }
}

describe('microsoft-import oauth', () => {
  it('builds a PKCE authorize URL and consumes pending flow atomically with TTL check', () => {
    const url = new URL(buildMicrosoftAuthorizeUrl(TEST_CONFIG, {
      redirectUri: 'https://todo.yunle.fun/import/microsoft/callback',
      state: 'state-123',
      codeChallenge: 'challenge-abc',
    }))

    expect(url.origin).toBe('https://login.microsoftonline.com')
    expect(url.pathname).toBe('/common/oauth2/v2.0/authorize')
    expect(url.searchParams.get('client_id')).toBe(TEST_CONFIG.clientId)
    expect(url.searchParams.get('response_type')).toBe('code')
    expect(url.searchParams.get('scope')).toBe('https://graph.microsoft.com/Tasks.Read')
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    expect(url.searchParams.get('prompt')).toBe('select_account')

    const storage = createMemorySessionStorage()
    const flow = {
      state: 'state-123',
      codeVerifier: 'verifier-xyz',
      redirectUri: 'https://todo.yunle.fun/import/microsoft/callback',
      targetUid: 'uid-1',
      createdAt: 1000,
    }
    savePendingMsImportFlow(flow, storage)

    expect(consumePendingMsImportFlow('wrong-state', storage, 2000)).toBeNull()
    expect(consumePendingMsImportFlow('state-123', storage, 2000)).toEqual(flow)
    // One-time consumption
    expect(consumePendingMsImportFlow('state-123', storage, 2000)).toBeNull()

    // Expired TTL
    savePendingMsImportFlow(flow, storage)
    expect(consumePendingMsImportFlow('state-123', storage, 1000 + 11 * 60 * 1000)).toBeNull()
  })

  it('exchanges authorization code without client_secret and maps error bodies', async () => {
    let capturedBody = ''
    const tokenRes = await exchangeMicrosoftCode(
      TEST_CONFIG,
      {
        code: 'auth-code-1',
        redirectUri: 'https://todo.yunle.fun/import/microsoft/callback',
        codeVerifier: 'verifier-1',
      },
      async (_input, init) => {
        capturedBody = String(init?.body ?? '')
        return Response.json({
          token_type: 'Bearer',
          access_token: 'ms-access-token',
          expires_in: 3600,
        })
      },
    )

    expect(tokenRes.access_token).toBe('ms-access-token')
    const parsedParams = new URLSearchParams(capturedBody)
    expect(parsedParams.get('grant_type')).toBe('authorization_code')
    expect(parsedParams.get('client_secret')).toBeNull()
    expect(parsedParams.get('code_verifier')).toBe('verifier-1')

    await expect(exchangeMicrosoftCode(
      TEST_CONFIG,
      {
        code: 'bad-code',
        redirectUri: 'https://todo.yunle.fun/import/microsoft/callback',
        codeVerifier: 'verifier-1',
      },
      async () => Response.json(
        { error: 'invalid_grant', error_description: 'Code expired' },
        { status: 400 },
      ),
    )).rejects.toMatchObject({
      name: 'MicrosoftAuthError',
      status: 400,
      code: 'invalid_grant',
      message: 'Code expired',
    } satisfies Partial<MicrosoftAuthError>)
  })
})

describe('microsoft-import graph client', () => {
  it('follows @odata.nextLink pagination and skips extra detail calls when $expand succeeds', async () => {
    const requestedUrls: string[] = []
    const workspace = await fetchMicrosoftTodoWorkspace('ms-token', {
      sleep: async () => {},
      fetchImpl: async (input) => {
        const url = String(input)
        requestedUrls.push(url)

        if (url === 'https://graph.microsoft.com/v1.0/me/todo/lists') {
          return Response.json({
            'value': [
              { id: 'list-1', displayName: '工作' },
            ],
            '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/todo/lists?$skiptoken=page2',
          })
        }
        if (url === 'https://graph.microsoft.com/v1.0/me/todo/lists?$skiptoken=page2') {
          return Response.json({
            value: [
              { id: 'list-2', displayName: '生活' },
            ],
          })
        }
        if (url === 'https://graph.microsoft.com/v1.0/me/todo/lists/list-1/tasks?$expand=checklistItems,linkedResources') {
          return Response.json({
            value: [
              {
                id: 't1',
                title: 'Task 1',
                checklistItems: [],
                linkedResources: [],
              },
            ],
          })
        }
        if (url === 'https://graph.microsoft.com/v1.0/me/todo/lists/list-2/tasks?$expand=checklistItems,linkedResources') {
          return Response.json({
            value: [
              {
                id: 't2',
                title: 'Task 2',
                checklistItems: [
                  { id: 's1', displayName: 'Step 1', isChecked: true },
                ],
                linkedResources: [],
              },
            ],
          })
        }
        return Response.json({
          error: { code: 'not_found' },
        }, { status: 404 })
      },
    })

    expect(workspace.lists).toHaveLength(2)
    expect(workspace.lists[0].tasks).toHaveLength(1)
    expect(workspace.lists[1].tasks[0].checklistItems?.[0].displayName).toBe('Step 1')
    expect(requestedUrls).toHaveLength(4)
  })

  it('falls back to plain tasks + separate checklistItems/linkedResources when $expand returns 400 or 500', async () => {
    const requestedUrls: string[] = []
    const workspace = await fetchMicrosoftTodoWorkspace('ms-token', {
      sleep: async () => {},
      fetchImpl: async (input) => {
        const url = String(input)
        requestedUrls.push(url)

        if (url === 'https://graph.microsoft.com/v1.0/me/todo/lists') {
          return Response.json({
            value: [
              { id: 'msa-list', displayName: 'Tasks', wellknownListName: 'defaultList' },
            ],
          })
        }
        if (url.includes('$expand=')) {
          return Response.json(
            {
              error: { code: 'BadRequest', message: '$expand not supported for MSA' },
            },
            { status: 400 },
          )
        }
        if (url === 'https://graph.microsoft.com/v1.0/me/todo/lists/msa-list/tasks') {
          return Response.json({
            value: [
              { id: 'task-a', title: 'MSA task' },
            ],
          })
        }
        if (url === 'https://graph.microsoft.com/v1.0/me/todo/lists/msa-list/tasks/task-a/checklistItems') {
          return Response.json({
            value: [
              { id: 'c1', displayName: 'Subtask A', isChecked: false },
            ],
          })
        }
        if (url === 'https://graph.microsoft.com/v1.0/me/todo/lists/msa-list/tasks/task-a/linkedResources') {
          return Response.json({
            value: [
              { id: 'lr1', webUrl: 'https://example.com', displayName: 'Mail' },
            ],
          })
        }
        return Response.json({}, { status: 404 })
      },
    })

    expect(workspace.lists[0].tasks[0].checklistItems).toEqual([
      { id: 'c1', displayName: 'Subtask A', isChecked: false },
    ])
    expect(workspace.lists[0].tasks[0].linkedResources).toEqual([
      { id: 'lr1', webUrl: 'https://example.com', displayName: 'Mail' },
    ])
    expect(requestedUrls.some(u => u.endsWith('/checklistItems'))).toBe(true)
    expect(requestedUrls.some(u => u.endsWith('/linkedResources'))).toBe(true)
  })

  it('rejects untrusted cross-origin @odata.nextLink URLs', async () => {
    await expect(fetchMicrosoftTodoWorkspace('ms-token', {
      sleep: async () => {},
      fetchImpl: async () => Response.json({
        'value': [],
        '@odata.nextLink': 'https://evil.example.com/steal-token',
      }),
    })).rejects.toMatchObject({
      name: 'MicrosoftGraphError',
      code: 'untrusted_next_link',
    } satisfies Partial<MicrosoftGraphError>)
  })
})

describe('microsoft-import mapper & deduplication', () => {
  it('generates deterministic RFC 4122 UUIDv5 values', async () => {
    const id1 = await uuidv5(MS_TODO_UUID_NAMESPACE, 'ms-todo:task:abc')
    const id2 = await uuidv5(MS_TODO_UUID_NAMESPACE, 'ms-todo:task:abc')
    const id3 = await uuidv5(MS_TODO_UUID_NAMESPACE, 'ms-todo:task:def')

    expect(id1).toBe(id2)
    expect(id1).not.toBe(id3)
    expect(id1).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  })

  it('normalizes Microsoft dueDateTime across timezones cleanly', () => {
    // UTC+8 (getTimezoneOffset = -480): 2026-12-01T16:00:00Z represents 2026-12-02 local midnight
    expect(normalizeMicrosoftDueDate(
      { dateTime: '2026-12-01T16:00:00.0000000', timeZone: 'UTC' },
      -480,
    )).toEqual({
      dateTime: '2026-12-02T00:00:00.0000000',
      timeZone: 'UTC',
    })

    // UTC-5 (getTimezoneOffset = +300): 2026-12-02T05:00:00Z represents 2026-12-02 local midnight
    expect(normalizeMicrosoftDueDate(
      { dateTime: '2026-12-02T05:00:00.0000000', timeZone: 'UTC' },
      300,
    )).toEqual({
      dateTime: '2026-12-02T00:00:00.0000000',
      timeZone: 'UTC',
    })

    // Exact UTC midnight keeps its date prefix regardless of local offset
    expect(normalizeMicrosoftDueDate(
      { dateTime: '2026-12-02T00:00:00.0000000', timeZone: 'UTC' },
      300,
    )).toEqual({
      dateTime: '2026-12-02T00:00:00.0000000',
      timeZone: 'UTC',
    })

    // Non-UTC timezone keeps its calendar date prefix directly
    expect(normalizeMicrosoftDueDate(
      { dateTime: '2026-12-10T00:00:00.0000000', timeZone: 'China Standard Time' },
      -480,
    )).toEqual({
      dateTime: '2026-12-10T00:00:00.0000000',
      timeZone: 'UTC',
    })
  })

  it('maps defaultList to inbox, deduplicates tasks, reuses lists, and handles tombstones', async () => {
    const fetchedWorkspace = {
      fetchedAt: Date.now(),
      lists: [
        {
          list: { id: 'ms-inbox', displayName: '任务', wellknownListName: 'defaultList' },
          tasks: [
            {
              id: 't-inbox-1',
              title: '收件箱任务',
              status: 'notStarted',
              importance: 'high',
              body: { content: '<div><br></div>', contentType: 'html' },
              dueDateTime: { dateTime: '2026-12-01T16:00:00.0000000', timeZone: 'UTC' },
            },
            {
              id: 't-inbox-done',
              title: '已完成任务',
              status: 'completed',
              completedDateTime: { dateTime: '2026-12-01T10:00:00Z', timeZone: 'UTC' },
            },
          ],
        },
        {
          list: { id: 'ms-work', displayName: '工作' },
          tasks: [
            {
              id: 't-work-1',
              title: '写周报',
              body: { content: '<p>第一条</p><p>第二条</p>', contentType: 'html' },
              checklistItems: [
                { id: 's1', displayName: '整理进度', isChecked: true },
              ],
              linkedResources: [
                { webUrl: 'https://outlook.live.com/mail/1', displayName: '邮件' },
              ],
            },
            {
              id: 't-work-dup',
              title: '已存在任务',
            },
          ],
        },
        {
          list: { id: 'ms-deleted-before', displayName: '重建清单' },
          tasks: [
            { id: 't-rebuilt-1', title: '重建清单任务' },
          ],
        },
      ],
    }

    const dupTaskId = await uuidv5(MS_TODO_UUID_NAMESPACE, 'ms-todo:task:t-work-dup')
    const deletedListDerivedId = await uuidv5(MS_TODO_UUID_NAMESPACE, 'ms-todo:list:ms-deleted-before')

    const existingRecords: TodoRecord[] = [
      {
        id: 'existing-work-list-id',
        kind: 'list',
        version: 2,
        value: { title: '工作' },
        updatedAt: '2026-12-01T00:00:00.000Z',
        deletedAt: null,
      },
      {
        id: dupTaskId,
        kind: 'task',
        version: 1,
        value: { title: '已存在任务', status: 'notStarted' },
        updatedAt: '2026-12-01T00:00:00.000Z',
        deletedAt: null,
      },
      {
        id: deletedListDerivedId,
        kind: 'list',
        version: 3,
        value: null,
        updatedAt: '2026-12-01T00:00:00.000Z',
        deletedAt: '2026-12-01T00:00:00.000Z',
      },
    ]

    const plan = await buildMicrosoftImportPlan(fetchedWorkspace, existingRecords, {
      selectedListIds: new Set(['ms-inbox', 'ms-work', 'ms-deleted-before']),
      includeCompleted: false,
      tzOffsetMinutes: -480,
    })

    // Only 'ms-deleted-before' needs to be created; 'ms-inbox' -> Inbox, 'ms-work' -> reused by title
    expect(plan.newListsCount).toBe(1)
    expect(plan.newTasksCount).toBe(3)
    expect(plan.skippedTasksCount).toBe(1)
    expect(plan.filteredCompletedCount).toBe(1)

    // Lists strictly precede tasks
    expect(plan.items[0].kind).toBe('list')
    expect(plan.items[0].id).not.toBe(deletedListDerivedId)
    expect(plan.items.slice(1).every(item => item.kind === 'task')).toBe(true)

    const inboxTask = plan.items[1].value as TodoTaskValue
    expect(inboxTask.listId).toBeUndefined()
    expect(inboxTask.importance).toBe('high')
    // Empty HTML wrapper should be omitted
    expect(inboxTask.body).toBeUndefined()
    expect(inboxTask.dueDateTime?.dateTime).toBe('2026-12-02T00:00:00.0000000')

    const workTask = plan.items[2].value as TodoTaskValue
    expect(workTask.listId).toBe('existing-work-list-id')
    expect(workTask.checklistItems?.[0].displayName).toBe('整理进度')
    expect(workTask.linkedResources?.[0].webUrl).toBe('https://outlook.live.com/mail/1')

    const rebuiltTask = plan.items[3].value as TodoTaskValue
    expect(rebuiltTask.listId).toBe(plan.items[0].id)
  })
})

describe('store.importRecords + syncEngine FIFO ordering', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('enqueues lists strictly before tasks and syncs in order with a single syncNow trigger', async () => {
    const storage = createMemoryStorage()
    const pushedKinds: Array<{ kind: string, id: string }> = []
    const apiClient = createTodoApiClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      tokenManager: {
        getAccessToken: async () => 'token-1',
      },
      fetchImpl: async (input, init) => {
        const url = String(input)
        if (url.includes('/v1/todos/sync')) {
          return Response.json(
            { records: [], cursor: '1', hasMore: false },
            {
              headers: { 'Yunle-Todo-Subject': 'uid-import' },
            },
          )
        }
        if (url.endsWith('/v1/todos/mutations')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as { id: string, kind: string, value: unknown }
          pushedKinds.push({ kind: body.kind, id: body.id })
          return Response.json({
            record: {
              id: body.id,
              kind: body.kind,
              version: 1,
              value: body.value,
              updatedAt: new Date().toISOString(),
              deletedAt: null,
            },
          })
        }
        return Response.json({}, { status: 404 })
      },
    })
    const syncEngine = createSyncEngine({ storage, apiClient })

    const store = useTodoStore()
    store.configureDeps({
      storage,
      syncEngine,
      getAuthSnapshot: () => ({ status: 'authenticated', uid: 'uid-import', sessionId: 'sess-1' }),
      isOnline: () => true,
    })

    await store.switchPartition('uid-import')
    await store.syncNow()
    const syncPartitionSpy = vi.spyOn(syncEngine, 'syncPartition')

    const listId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
    const task1Id = '11111111-1111-4111-8111-111111111111'
    const task2Id = '22222222-2222-4222-8222-222222222222'

    const result = await store.importRecords([
      {
        id: listId,
        kind: 'list',
        value: { title: '迁移清单' },
      },
      {
        id: task1Id,
        kind: 'task',
        value: { title: '任务 1', status: 'notStarted', listId },
      },
      {
        id: task2Id,
        kind: 'task',
        value: { title: '任务 2', status: 'notStarted', listId },
      },
    ])

    expect(result).toEqual({
      importedLists: 1,
      importedTasks: 2,
      skipped: 0,
      aborted: false,
    })

    await vi.waitFor(() => {
      expect(pushedKinds).toHaveLength(3)
    })
    expect(syncPartitionSpy).toHaveBeenCalledTimes(1)

    expect(pushedKinds).toEqual([
      { kind: 'list', id: listId },
      { kind: 'task', id: task1Id },
      { kind: 'task', id: task2Id },
    ])
  })
})
