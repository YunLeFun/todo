import type { MicrosoftImportConfig } from '@/config/env'
import type { TodoRecord, TodoTaskValue } from '@/features/sync'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it } from 'vitest'
import { createApp, nextTick } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { createMemoryStorage, createSyncEngine, createTodoApiClient } from '@/features/sync'
import { useTodoStore } from '@/features/todos/store'
import {
  buildMicrosoftAuthorizeUrl,
  buildMicrosoftImportPlan,
  consumePendingMsImportFlow,
  exchangeMicrosoftCode,
  fetchMicrosoftTodoWorkspace,
  LEGACY_CLI_BACKUP_FORMAT,
  legacyCliStableId,
  loadPersistedListMapping,
  mapMicrosoftTaskToValue,
  MicrosoftAuthError,
  MicrosoftGraphError,
  MS_TODO_UUID_NAMESPACE,
  normalizeMicrosoftDueDate,
  savePendingMsImportFlow,
  savePersistedListMapping,
  uuidv5,
} from '../index'
import MicrosoftImportCallbackView from '../MicrosoftImportCallbackView.vue'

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
    const url = new URL(
      buildMicrosoftAuthorizeUrl(TEST_CONFIG, {
        redirectUri: 'https://todo.yunle.fun/import/microsoft/callback',
        state: 'state-123',
        codeChallenge: 'challenge-abc',
      }),
    )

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
    expect(consumePendingMsImportFlow('state-123', storage, 2000)).toBeNull()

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

    await expect(
      exchangeMicrosoftCode(
        TEST_CONFIG,
        {
          code: 'bad-code',
          redirectUri: 'https://todo.yunle.fun/import/microsoft/callback',
          codeVerifier: 'verifier-1',
        },
        async () => {
          return Response.json(
            { error: 'invalid_grant', error_description: 'Code expired' },
            { status: 400 },
          )
        },
      ),
    ).rejects.toMatchObject({
      name: 'MicrosoftAuthError',
      status: 400,
      code: 'invalid_grant',
      message: 'Code expired',
    } satisfies Partial<MicrosoftAuthError>)
  })
})

describe('microsoft-import graph client', () => {
  it('follows @odata.nextLink on root and expanded child collections', async () => {
    const requestedUrls: string[] = []
    const workspace = await fetchMicrosoftTodoWorkspace('ms-token', {
      sleep: async () => {},
      fetchImpl: async (input) => {
        const url = String(input)
        requestedUrls.push(url)

        if (url === 'https://graph.microsoft.com/v1.0/me/todo/lists') {
          return Response.json({
            '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/todo/lists?$skiptoken=page2',
            'value': [
              { id: 'list-1', displayName: '工作' },
            ],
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
                'id': 't2',
                'title': 'Task 2',
                'checklistItems': [
                  { id: 's1', displayName: 'Step 1', isChecked: true },
                ],
                'checklistItems@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/todo/lists/list-2/tasks/t2/checklistItems?$skiptoken=c2',
                'linkedResources': [],
              },
            ],
          })
        }
        if (url === 'https://graph.microsoft.com/v1.0/me/todo/lists/list-2/tasks/t2/checklistItems?$skiptoken=c2') {
          return Response.json({
            value: [
              { id: 's2', displayName: 'Step 2', isChecked: false },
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
    expect(workspace.lists[1].tasks[0].checklistItems).toEqual([
      { id: 's1', displayName: 'Step 1', isChecked: true },
      { id: 's2', displayName: 'Step 2', isChecked: false },
    ])
    expect(requestedUrls).toHaveLength(5)
  })

  it('falls back to plain tasks + separate sub-resources when $expand returns 500 or 400', async () => {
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
              error: { code: 'UnknownError', message: '$expand failed' },
            },
            { status: 500 },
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

  it('rejects untrusted cross-origin @odata.nextLink, invalid records, excessive Retry-After, and aborts sibling workers', async () => {
    await expect(
      fetchMicrosoftTodoWorkspace('ms-token', {
        sleep: async () => {},
        fetchImpl: async () => {
          return Response.json({
            '@odata.nextLink': 'https://evil.example.com/steal-token',
            'value': [],
          })
        },
      }),
    ).rejects.toMatchObject({
      name: 'MicrosoftGraphError',
      code: 'untrusted_next_link',
    } satisfies Partial<MicrosoftGraphError>)

    await expect(
      fetchMicrosoftTodoWorkspace('ms-token', {
        sleep: async () => {},
        fetchImpl: async () => {
          return Response.json({
            value: [
              { displayName: 'Missing ID list' },
            ],
          })
        },
      }),
    ).rejects.toMatchObject({
      name: 'MicrosoftGraphError',
      code: 'invalid_graph_record',
    } satisfies Partial<MicrosoftGraphError>)

    await expect(
      fetchMicrosoftTodoWorkspace('ms-token', {
        sleep: async () => {},
        fetchImpl: async () => {
          return new Response(null, {
            status: 429,
            headers: { 'Retry-After': '45' },
          })
        },
      }),
    ).rejects.toMatchObject({
      name: 'MicrosoftGraphError',
      code: 'graph_throttled',
    } satisfies Partial<MicrosoftGraphError>)

    // Sibling detail workers must stop scheduling once the first detail worker fails.
    const detailCalls: string[] = []
    await expect(
      fetchMicrosoftTodoWorkspace('ms-token', {
        sleep: async () => {},
        fetchImpl: async (input) => {
          const url = String(input)
          if (url === 'https://graph.microsoft.com/v1.0/me/todo/lists') {
            return Response.json({
              value: [
                { id: 'l1', displayName: 'L1' },
              ],
            })
          }
          if (url === 'https://graph.microsoft.com/v1.0/me/todo/lists/l1/tasks?$expand=checklistItems,linkedResources') {
            return Response.json({
              value: Array.from({ length: 12 }, (_, idx) => ({
                id: `task-${idx}`,
                title: `Task ${idx}`,
              })),
            })
          }
          detailCalls.push(url)
          return Response.json({
            error: { code: 'Forbidden', message: 'Denied' },
          }, { status: 403 })
        },
      }),
    ).rejects.toMatchObject({ status: 403 })

    expect(detailCalls.length).toBeLessThan(12)
  })
})

describe('microsoft-import mapper & deduplication', () => {
  it('generates deterministic RFC 4122 UUIDv5 and legacy CLI stableId values', async () => {
    const id1 = await uuidv5(MS_TODO_UUID_NAMESPACE, 'ms-todo:task:abc')
    const id2 = await uuidv5(MS_TODO_UUID_NAMESPACE, 'ms-todo:task:abc')
    const id3 = await uuidv5(MS_TODO_UUID_NAMESPACE, 'ms-todo:task:def')

    expect(id1).toBe(id2)
    expect(id1).not.toBe(id3)
    expect(id1).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)

    const cliId = await legacyCliStableId([
      LEGACY_CLI_BACKUP_FORMAT,
      'task',
      'list-1',
      'task-1',
    ])
    expect(cliId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/)
  })

  it('normalizes Microsoft dueDateTime across timezones and evaluates DST at the due instant', () => {
    expect(
      normalizeMicrosoftDueDate(
        { dateTime: '2026-12-01T16:00:00.0000000', timeZone: 'UTC' },
        -480,
      ),
    ).toEqual({
      dateTime: '2026-12-02T00:00:00.0000000',
      timeZone: 'UTC',
    })

    expect(
      normalizeMicrosoftDueDate(
        { dateTime: '2026-12-02T05:00:00.0000000', timeZone: 'UTC' },
        300,
      ),
    ).toEqual({
      dateTime: '2026-12-02T00:00:00.0000000',
      timeZone: 'UTC',
    })

    expect(
      normalizeMicrosoftDueDate(
        { dateTime: '2026-12-02T00:00:00.0000000', timeZone: 'UTC' },
        300,
      ),
    ).toEqual({
      dateTime: '2026-12-02T00:00:00.0000000',
      timeZone: 'UTC',
    })

    // Summer instant evaluation when tzOffsetMinutes is omitted (uses Date(utcMs) offset, not Dec today).
    const summerUtcMs = Date.UTC(2026, 6, 1, 4, 0, 0)
    const expectedLocal = new Date(summerUtcMs)
    const expectedDateKey = `${expectedLocal.getFullYear()}-${String(expectedLocal.getMonth() + 1).padStart(2, '0')}-${String(expectedLocal.getDate()).padStart(2, '0')}`
    expect(
      normalizeMicrosoftDueDate({ dateTime: '2026-07-01T04:00:00.0000000', timeZone: 'UTC' }),
    ).toEqual({
      dateTime: `${expectedDateKey}T00:00:00.0000000`,
      timeZone: 'UTC',
    })
  })

  it('classifies string-form HTML notes consistently and trims oversized bodies under 65,536 bytes', async () => {
    const htmlStringTask = await mapMicrosoftTaskToValue(
      { id: 't-html-str', title: 'Meeting', body: '<p>Agenda</p>' },
      undefined,
    )
    expect(htmlStringTask.body).toEqual({
      content: '<p>Agenda</p>',
      contentType: 'html',
    })

    const hugeHtml = `<p>${'A'.repeat(70_000)}</p>`
    const cappedTask = await mapMicrosoftTaskToValue(
      {
        id: 't-huge',
        title: 'Huge',
        body: { content: hugeHtml, contentType: 'html' },
      },
      undefined,
    )
    expect(new TextEncoder().encode(JSON.stringify(cappedTask)).length).toBeLessThanOrEqual(60_000)
    expect(cappedTask.body).toMatchObject({ contentType: 'text' })
  })

  it('deduplicates UUIDv5 and legacy CLI backup IDs, reuses persisted renamed lists, and handles tombstones', async () => {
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
              id: 't-work-cli-dup',
              title: 'CLI 已导入并删除的任务',
            },
          ],
        },
        {
          list: { id: 'ms-renamed-replacement', displayName: '旧名清单' },
          tasks: [
            { id: 't-renamed-1', title: '跟随映射清单' },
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

    const legacyCliDeletedTaskId = await legacyCliStableId([
      LEGACY_CLI_BACKUP_FORMAT,
      'task',
      'ms-work',
      't-work-cli-dup',
    ])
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
        id: 'renamed-list-uuid',
        kind: 'list',
        version: 3,
        value: { title: '用户重命名后的清单' },
        updatedAt: '2026-12-01T00:00:00.000Z',
        deletedAt: null,
      },
      {
        id: legacyCliDeletedTaskId,
        kind: 'task',
        version: 2,
        value: null,
        updatedAt: '2026-12-01T00:00:00.000Z',
        deletedAt: '2026-12-01T00:00:00.000Z',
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

    const listMapStorage = createMemorySessionStorage()
    savePersistedListMapping('uid-a', { 'ms-renamed-replacement': 'renamed-list-uuid' }, listMapStorage)

    const plan = await buildMicrosoftImportPlan(fetchedWorkspace, existingRecords, {
      selectedListIds: new Set([
        'ms-inbox',
        'ms-work',
        'ms-renamed-replacement',
        'ms-deleted-before',
      ]),
      includeCompleted: false,
      tzOffsetMinutes: -480,
      listIdMapping: loadPersistedListMapping('uid-a', listMapStorage),
    })

    expect(plan.newListsCount).toBe(1)
    expect(plan.newTasksCount).toBe(4)
    expect(plan.skippedTasksCount).toBe(1)
    expect(plan.filteredCompletedCount).toBe(1)

    expect(plan.items[0].kind).toBe('list')
    expect(plan.items[0].id).not.toBe(deletedListDerivedId)
    expect(plan.items.slice(1).every(item => item.kind === 'task')).toBe(true)

    const inboxTask = plan.items[1].value as TodoTaskValue
    expect(inboxTask.listId).toBeUndefined()
    expect(inboxTask.body).toBeUndefined()
    expect(inboxTask.dueDateTime?.dateTime).toBe('2026-12-02T00:00:00.0000000')

    const workTask = plan.items[2].value as TodoTaskValue
    expect(workTask.listId).toBe('existing-work-list-id')

    const renamedListTask = plan.items[3].value as TodoTaskValue
    expect(renamedListTask.listId).toBe('renamed-list-uuid')

    const rebuiltTask = plan.items[4].value as TodoTaskValue
    expect(rebuiltTask.listId).toBe(plan.items[0].id)
  })
})

describe('store.importRecords, createOnly atomicity, and callback UI guards', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('enqueues lists before tasks across engine reloads, never overwrites existing tasks, and survives rejected records', async () => {
    const storage = createMemoryStorage()
    const listId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
    const existingTaskId = '99999999-9999-4999-8999-999999999999'
    const validTaskId = '11111111-1111-4111-8111-111111111111'
    const rejectedTaskId = '22222222-2222-4222-8222-222222222222'

    // Seed an existing active record directly in storage (simulating another tab's newer edit).
    await storage.putRecords('uid-import', [
      {
        id: existingTaskId,
        kind: 'task',
        version: 4,
        value: { title: '已在别处编辑的标题', status: 'inProgress' },
        updatedAt: '2026-12-01T12:00:00.000Z',
        deletedAt: null,
      },
    ])

    // Simulate a previous engine instance enqueueing the list with a future timestamp before clock rollback.
    await storage.putMutation({
      uid: 'uid-import',
      mutationId: 'm-pre-list',
      id: listId,
      kind: 'list',
      version: 0,
      value: { title: '提前排队清单' },
      createdAt: Date.now() + 60_000,
      attempts: 0,
    })
    await storage.putRecords('uid-import', [
      {
        id: listId,
        kind: 'list',
        version: 0,
        value: { title: '提前排队清单' },
        updatedAt: '2026-12-01T12:00:00.000Z',
        deletedAt: null,
      },
    ])

    const pushedIds: string[] = []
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
          pushedIds.push(body.id)
          if (body.id === rejectedTaskId) {
            return Response.json(
              { error: 'invalid_record', message: 'Invalid record value' },
              { status: 400 },
            )
          }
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

    // Fresh engine instance (no prior in-memory lastCreatedAt) while offline.
    let online = false
    const syncEngine = createSyncEngine({ storage, apiClient })
    const store = useTodoStore()
    store.configureDeps({
      storage,
      syncEngine,
      getAuthSnapshot: () => ({ status: 'authenticated', uid: 'uid-import', sessionId: 'sess-1' }),
      isOnline: () => online,
    })

    await store.switchPartition('uid-import')

    const result = await store.importRecords([
      {
        id: existingTaskId,
        kind: 'task',
        value: { title: '微软原始标题', status: 'notStarted' },
      },
      {
        id: validTaskId,
        kind: 'task',
        value: { title: '有效任务', status: 'notStarted', listId },
      },
      {
        id: rejectedTaskId,
        kind: 'task',
        value: { title: '超大任务', status: 'notStarted', listId },
      },
    ])

    expect(result.importedTasks).toBe(2)
    expect(result.skipped).toBe(1)
    expect(store.getAllRecords().find(r => r.id === existingTaskId)?.value).toEqual({
      title: '已在别处编辑的标题',
      status: 'inProgress',
    })

    // Reconnect and sync: pre-existing list must flush BEFORE validTaskId & rejectedTaskId.
    online = true
    const syncOutcome = await store.syncNow()
    expect(syncOutcome).toBe('error')
    expect(pushedIds).toEqual([
      listId,
      validTaskId,
      rejectedTaskId,
    ])
    expect(store.pendingCount).toBe(0)
    expect(store.getAllRecords().some(r => r.id === validTaskId && r.deletedAt === null)).toBe(true)
    expect(store.getAllRecords().some(r => r.id === rejectedTaskId)).toBe(false)
    expect(store.notices.some(n => n.message.includes('Invalid record value'))).toBe(true)
  })

  it('aborts callback when active YunLeFun UID mismatches the saved pending targetUid', async () => {
    const flow = {
      state: 'state-mismatch',
      codeVerifier: 'verifier-1',
      redirectUri: 'http://localhost:5173/import/microsoft/callback',
      targetUid: 'uid-account-a',
      createdAt: Date.now(),
    }
    savePendingMsImportFlow(flow, window.sessionStorage)
    window.history.replaceState({}, '', '/import/microsoft/callback?code=ms-code&state=state-mismatch')

    const store = useTodoStore()
    const storage = createMemoryStorage()
    const apiClient = createTodoApiClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      tokenManager: {
        getAccessToken: async () => 'unused',
      },
      fetchImpl: async () => Response.json({ records: [], cursor: '0', hasMore: false }),
    })
    store.configureDeps({
      storage,
      syncEngine: createSyncEngine({ storage, apiClient }),
      getAuthSnapshot: () => ({ status: 'guest', uid: null }),
    })

    const container = document.createElement('div')
    document.body.appendChild(container)

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        {
          path: '/',
          component: { template: '<div />' },
        },
        { path: '/import/microsoft/callback', component: MicrosoftImportCallbackView },
      ],
    })
    await router.push('/import/microsoft/callback')
    await router.isReady()

    const app = createApp(MicrosoftImportCallbackView)
    app.use(router)
    app.mount(container)
    await nextTick()
    await nextTick()

    try {
      expect(container.textContent).toContain('未能完成微软 To Do 导入')
      expect(container.textContent).toContain('不一致')
    }
    finally {
      app.unmount()
      container.remove()
      window.history.replaceState({}, '', '/')
    }
  })

  it('aborts importRecords on cross-tab auth transitions (guest->account and account->guest), handles storage race & partial error, and tracks 422+503 outcomes', async () => {
    // 1. Cross-tab guest -> account transition stops after first write
    const storage1 = createMemoryStorage()
    const api1 = createTodoApiClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      tokenManager: {
        getAccessToken: async () => 'unused',
      },
      fetchImpl: async () => Response.json({ records: [], cursor: '0', hasMore: false }),
    })
    let authSnapshot: { status: 'guest' | 'authenticated', uid: string | null, sessionId?: string } = {
      status: 'guest',
      uid: null,
    }
    const store = useTodoStore()
    store.configureDeps({
      storage: storage1,
      syncEngine: createSyncEngine({ storage: storage1, apiClient: api1 }),
      getAuthSnapshot: () => authSnapshot,
      isOnline: () => false,
    })
    await store.switchPartition(null)

    const origPut = storage1.enqueueCreateOnlyMutation.bind(storage1)
    let callCount = 0
    storage1.enqueueCreateOnlyMutation = async (m, r, opts) => {
      callCount += 1
      const res = await origPut(m, r, opts)
      if (callCount === 1)
        authSnapshot = { status: 'authenticated', uid: 'uid-other', sessionId: 's1' }
      return res
    }

    const resGuestSwitch = await store.importRecords([
      {
        id: '11111111-1111-4111-8111-111111111111',
        kind: 'task',
        value: { title: 'T1', status: 'notStarted' },
      },
      {
        id: '22222222-2222-4222-8222-222222222222',
        kind: 'task',
        value: { title: 'T2', status: 'notStarted' },
      },
    ])
    expect(resGuestSwitch.aborted).toBe(true)
    expect(resGuestSwitch.importedTasks).toBe(1)
    expect(await storage1.listRecords('guest')).toHaveLength(1)

    // 2. Cross-tab account -> guest sign-out stops after first write
    setActivePinia(createPinia())
    const storage2 = createMemoryStorage()
    let auth2: { status: 'guest' | 'authenticated', uid: string | null, sessionId?: string } = {
      status: 'authenticated',
      uid: 'uid-a',
      sessionId: 's1',
    }
    const store2 = useTodoStore()
    store2.configureDeps({
      storage: storage2,
      syncEngine: createSyncEngine({ storage: storage2, apiClient: api1 }),
      getAuthSnapshot: () => auth2,
      isOnline: () => false,
    })
    await store2.switchPartition('uid-a')

    const origPut2 = storage2.enqueueCreateOnlyMutation.bind(storage2)
    let calls2 = 0
    storage2.enqueueCreateOnlyMutation = async (m, r, opts) => {
      calls2 += 1
      const res = await origPut2(m, r, opts)
      if (calls2 === 1)
        auth2 = { status: 'guest', uid: null }
      return res
    }

    const resSignOut = await store2.importRecords([
      {
        id: '33333333-3333-4333-8333-333333333333',
        kind: 'task',
        value: { title: 'A1', status: 'notStarted' },
      },
      {
        id: '44444444-4444-4444-8444-444444444444',
        kind: 'task',
        value: { title: 'A2', status: 'notStarted' },
      },
    ])
    expect(resSignOut.aborted).toBe(true)
    expect(resSignOut.importedTasks).toBe(1)

    // 3. Post-load storage race + partial QuotaExceededError + 422 followed by 503 sync
    setActivePinia(createPinia())
    const storage3 = createMemoryStorage()
    let online3 = false
    const api3 = createTodoApiClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      tokenManager: {
        getAccessToken: async () => 'token-3',
      },
      fetchImpl: async (input, init) => {
        const url = String(input)
        if (url.includes('/v1/todos/sync')) {
          return Response.json(
            { records: [], cursor: '1', hasMore: false },
            {
              headers: { 'Yunle-Todo-Subject': 'uid-3' },
            },
          )
        }
        if (url.endsWith('/v1/todos/mutations')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as { id: string }
          if (body.id === '66666666-6666-4666-8666-666666666666') {
            return Response.json(
              { error: 'invalid_record', message: 'Rejected 422' },
              { status: 422 },
            )
          }
          return Response.json({ error: 'unavailable', message: 'Busy' }, { status: 503 })
        }
        return Response.json({}, { status: 404 })
      },
    })

    const store3 = useTodoStore()
    store3.configureDeps({
      storage: storage3,
      syncEngine: createSyncEngine({ storage: storage3, apiClient: api3 }),
      getAuthSnapshot: () => ({ status: 'authenticated', uid: 'uid-3', sessionId: 's3' }),
      isOnline: () => online3,
    })
    await store3.switchPartition('uid-3')

    // Write competing record directly to storage AFTER switchPartition loaded an empty recordsMap
    await storage3.putRecords('uid-3', [
      {
        id: '55555555-5555-4555-8555-555555555555',
        kind: 'task',
        version: 2,
        value: { title: 'Competing tab edit', status: 'inProgress' },
        updatedAt: '2026-12-01T12:00:00.000Z',
        deletedAt: null,
      },
    ])

    const origPut3 = storage3.enqueueCreateOnlyMutation.bind(storage3)
    let failOnFourth = true
    let calls3 = 0
    storage3.enqueueCreateOnlyMutation = async (m, r, opts) => {
      calls3 += 1
      if (failOnFourth && calls3 === 4) {
        failOnFourth = false
        throw new Error('QuotaExceededError')
      }
      return origPut3(m, r, opts)
    }

    const partialRes = await store3.importRecords([
      {
        id: '55555555-5555-4555-8555-555555555555',
        kind: 'task',
        value: { title: 'MS old', status: 'notStarted' },
      },
      {
        id: '66666666-6666-4666-8666-666666666666',
        kind: 'task',
        value: { title: 'Bad 422', status: 'notStarted' },
      },
      {
        id: '77777777-7777-4777-8777-777777777777',
        kind: 'task',
        value: { title: 'Good pending 503', status: 'notStarted' },
      },
      {
        id: '88888888-8888-4888-8888-888888888888',
        kind: 'task',
        value: { title: 'Throws quota', status: 'notStarted' },
      },
    ])

    expect(partialRes.aborted).toBe(true)
    expect(partialRes.error).toContain('QuotaExceededError')
    expect(partialRes.skipped).toBe(1)
    expect(partialRes.importedTasks).toBe(2)

    online3 = true
    const syncOutcome = await store3.syncNow()
    expect(syncOutcome).toBe('error')
    expect(store3.pendingCount).toBe(1)
    expect(store3.lastSyncOutcomes.get('66666666-6666-4666-8666-666666666666')).toBe('rejected')
    expect(store3.lastSyncNotices.some(n => n.message.includes('Rejected 422'))).toBe(true)
    expect(store3.getAllRecords().some(r => r.id === '66666666-6666-4666-8666-666666666666')).toBe(false)
    expect(store3.getAllRecords().some(r => r.id === '77777777-7777-4777-8777-777777777777')).toBe(true)
  })

  it('rejects malformed continuation, does not bypass 503 throttling in $expand, aborts on signal, and converges tombstone replacement IDs', async () => {
    await expect(
      fetchMicrosoftTodoWorkspace('ms-token', {
        sleep: async () => {},
        fetchImpl: async () => {
          return Response.json({
            '@odata.nextLink': 12345,
            'value': [],
          })
        },
      }),
    ).rejects.toMatchObject({ code: 'invalid_graph_response' })

    const requestedUrls: string[] = []
    await expect(
      fetchMicrosoftTodoWorkspace('ms-token', {
        sleep: async () => {},
        fetchImpl: async (input) => {
          const url = String(input)
          requestedUrls.push(url)
          if (url === 'https://graph.microsoft.com/v1.0/me/todo/lists') {
            return Response.json({
              value: [
                { id: 'l1', displayName: 'L1' },
              ],
            })
          }
          return new Response(null, {
            status: 503,
            headers: { 'Retry-After': '45' },
          })
        },
      }),
    ).rejects.toMatchObject({ code: 'graph_throttled' })
    expect(requestedUrls.some(u => u.endsWith('/tasks'))).toBe(false)

    const controller = new AbortController()
    await expect(
      fetchMicrosoftTodoWorkspace('ms-token', {
        sleep: async () => {},
        signal: controller.signal,
        fetchImpl: async (input) => {
          const url = String(input)
          if (url === 'https://graph.microsoft.com/v1.0/me/todo/lists') {
            return Response.json({
              value: [
                { id: 'l1', displayName: 'L1' },
              ],
            })
          }
          controller.abort()
          return Response.json({
            value: [
              { id: 't1', title: 'Incomplete task' },
            ],
          })
        },
      }),
    ).rejects.toMatchObject({ name: 'AbortError' })

    // Deterministic tombstone list replacement + oversized metadata surfacing
    const tombstoneListId = await uuidv5(MS_TODO_UUID_NAMESPACE, 'ms-todo:list:ms-del')
    const existing: TodoRecord[] = [
      {
        id: tombstoneListId,
        kind: 'list',
        version: 4,
        value: null,
        updatedAt: '2026-12-01T00:00:00.000Z',
        deletedAt: '2026-12-01T00:00:00.000Z',
      },
    ]
    const ws = {
      fetchedAt: Date.now(),
      lists: [
        {
          list: { id: 'ms-del', displayName: '重建清单' },
          tasks: [
            {
              id: 't-huge-links',
              title: '超大关联链接任务',
              linkedResources: Array.from({ length: 500 }, (_, idx) => ({
                webUrl: `https://example.com/${idx}/${'x'.repeat(120)}`,
                displayName: `Link ${idx}`,
              })),
            },
          ],
        },
      ],
    }

    const plan1 = await buildMicrosoftImportPlan(ws, existing, {
      selectedListIds: new Set(['ms-del']),
      includeCompleted: true,
    })
    const plan2 = await buildMicrosoftImportPlan(ws, existing, {
      selectedListIds: new Set(['ms-del']),
      includeCompleted: true,
    })
    expect(plan1.items[0].id).toBe(plan2.items[0].id)
    expect(plan1.oversizedTasksCount).toBe(1)
    expect(plan1.oversizedTaskTitles).toEqual(['超大关联链接任务'])
    expect(plan1.newTasksCount).toBe(0)
  })
})
