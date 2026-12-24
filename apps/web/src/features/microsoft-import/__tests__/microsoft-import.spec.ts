import type { MicrosoftImportConfig } from '@/config/env'
import type { TodoRecord, TodoTaskValue } from '@/features/sync'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { getMicrosoftImportConfig, setRuntimeConfigOverride } from '@/config/env'
import { sharedTokenManager } from '@/features/auth'
import { createMemoryStorage, createSyncEngine, createTodoApiClient } from '@/features/sync'
import { GUEST_PARTITION, useTodoStore } from '@/features/todos/store'
import { useToast } from '@/features/todos/use-toast'
import {
  buildMicrosoftAuthorizeUrl,
  buildMicrosoftImportPlan,
  clearMsConnection,
  clearMsMemoryTokens,
  consumeMsFlashToast,
  consumePendingMsImportFlow,
  exchangeMicrosoftCode,
  fetchMicrosoftTodoWorkspace,
  getMsConnectionMetadata,
  getValidMsAccessToken,
  isExistingMicrosoftTask,
  LEGACY_CLI_BACKUP_FORMAT,
  legacyCliStableId,
  loadPersistedListMapping,
  mapMicrosoftTaskToValue,
  MicrosoftAuthError,
  MicrosoftGraphError,
  MS_TODO_UUID_NAMESPACE,
  normalizeMicrosoftDueDate,
  recordMsSyncResult,
  refreshMicrosoftAccessToken,
  resetServerMsStatusCache,
  saveMsFlashToast,
  saveMsTokens,
  savePendingMsImportFlow,
  savePersistedListMapping,
  scrubLegacyMsRefreshTokens,
  useMicrosoftSync,
  uuidv5,
} from '../index'
import MicrosoftImportCallbackView from '../MicrosoftImportCallbackView.vue'
import * as oauthModule from '../oauth'
import { executeIncrementalSyncWithToken } from '../use-microsoft-sync'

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

    const taggedTask = await mapMicrosoftTaskToValue(
      {
        id: 't-cats',
        title: 'Categorized',
        categories: [
          '＃ #Work',
          'work',
          'Cafe\u0301',
          'café',
          'x'.repeat(70),
          'x'.repeat(68),
          ...Array.from({ length: 25 }, (_, i) => `cat-${i}`),
        ],
      },
      undefined,
    )
    expect(taggedTask.tags).toHaveLength(20)
    expect(taggedTask.tags?.slice(0, 3)).toEqual([
      'Work',
      'Café',
      'x'.repeat(64),
    ])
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
      expect(container.textContent).toContain('未能完成微软 To Do 搬家')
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

describe('microsoft-import one-click incremental sync', () => {
  let prevLocalStorageDescriptor: PropertyDescriptor | undefined

  beforeEach(() => {
    setActivePinia(createPinia())
    clearMsMemoryTokens()
    resetServerMsStatusCache()
    prevLocalStorageDescriptor = Object.getOwnPropertyDescriptor(window, 'localStorage')
    Object.defineProperty(window, 'localStorage', {
      value: createMemorySessionStorage(),
      configurable: true,
    })
    window.sessionStorage.clear()
    setRuntimeConfigOverride(null)
    useToast().dismissToast()
  })

  afterEach(() => {
    sharedTokenManager.clearSession()
    resetServerMsStatusCache()
    clearMsMemoryTokens()
    if (prevLocalStorageDescriptor)
      Object.defineProperty(window, 'localStorage', prevLocalStorageDescriptor)
    else
      delete (window as { localStorage?: Storage }).localStorage
    setRuntimeConfigOverride(null)
    useToast().dismissToast()
  })

  it('uses short-lived read-only scopes without offline_access and supports prompt=null', async () => {
    const cfg = getMicrosoftImportConfig()
    expect(cfg.scopes).toBe('https://graph.microsoft.com/Tasks.Read')

    const silentUrl = new URL(
      buildMicrosoftAuthorizeUrl(TEST_CONFIG, {
        redirectUri: 'https://todo.yunle.fun/import/microsoft/callback',
        state: 'state-silent',
        codeChallenge: 'challenge-1',
        prompt: null,
      }),
    )
    expect(silentUrl.searchParams.get('prompt')).toBeNull()

    let capturedBody = ''
    const refreshed = await refreshMicrosoftAccessToken(
      TEST_CONFIG,
      'ms-refresh-1',
      async (_input, init) => {
        capturedBody = String(init?.body ?? '')
        return Response.json({
          token_type: 'Bearer',
          access_token: 'ms-access-2',
          refresh_token: 'ms-refresh-2',
          expires_in: 3600,
        })
      },
    )

    expect(refreshed.access_token).toBe('ms-access-2')
    expect(refreshed.refresh_token).toBe('ms-refresh-2')
    const params = new URLSearchParams(capturedBody)
    expect(params.get('grant_type')).toBe('refresh_token')
    expect(params.get('refresh_token')).toBe('ms-refresh-1')
    expect(params.get('client_secret')).toBeNull()

    await expect(
      refreshMicrosoftAccessToken(
        TEST_CONFIG,
        'ms-refresh-expired',
        async () => Response.json(
          { error: 'invalid_grant', error_description: 'Token revoked' },
          { status: 400 },
        ),
      ),
    ).rejects.toMatchObject({
      name: 'MicrosoftAuthError',
      status: 400,
      code: 'invalid_grant',
      message: 'Token revoked',
    } satisfies Partial<MicrosoftAuthError>)
  })

  it('caches short-lived access tokens strictly in memory, scrubs legacy refreshToken, and isolates by deployment+uid', async () => {
    const storage = createMemorySessionStorage()
    const sessionStorage = createMemorySessionStorage()
    let now = 1_000_000

    // Seed legacy stored state containing a persistent refreshToken across default + deployment-scoped keys
    storage.setItem('yunlefun.todo.ms-sync.connection.v1:uid-a', JSON.stringify({
      refreshToken: 'legacy-rt-to-scrub',
      connectedAt: now - 5000,
      lastSyncedAt: null,
      lastSyncSummary: null,
      includeCompleted: true,
    }))
    storage.setItem('yunlefun.todo.ms-sync.connection.v1:custom-deploy:uid-c', JSON.stringify({
      refreshToken: 'legacy-rt-custom-deploy',
      connectedAt: now - 4000,
      lastSyncedAt: null,
      lastSyncSummary: null,
      includeCompleted: false,
    }))

    // Workspace startup scrub removes legacy refreshToken across all keys while preserving metadata
    scrubLegacyMsRefreshTokens(storage)
    expect(storage.getItem('yunlefun.todo.ms-sync.connection.v1:uid-a')).not.toContain('legacy-rt-to-scrub')
    expect(storage.getItem('yunlefun.todo.ms-sync.connection.v1:custom-deploy:uid-c')).not.toContain('legacy-rt-custom-deploy')

    // Reading metadata also actively scrubs legacy refreshToken while keeping preferences
    expect(getMsConnectionMetadata('uid-a', storage, now)).toMatchObject({
      connected: false,
      hasRefreshToken: false,
      includeCompleted: true,
    })
    expect(storage.getItem('yunlefun.todo.ms-sync.connection.v1:uid-a')).not.toContain('legacy-rt-to-scrub')

    saveMsTokens('uid-a', {
      access_token: 'at-1',
      refresh_token: 'rt-should-not-persist',
      expires_in: 3600,
    }, { storage, now })

    expect(getMsConnectionMetadata('uid-a', storage, now)).toMatchObject({
      connected: true,
      hasRefreshToken: false,
      includeCompleted: true,
    })
    expect(storage.getItem('yunlefun.todo.ms-sync.connection.v1:uid-a')).not.toContain('rt-should-not-persist')
    expect(getMsConnectionMetadata('uid-b', storage, now).connected).toBe(false)

    // Deployment isolation
    setRuntimeConfigOverride({
      authOrigin: 'https://custom-auth.example',
      apiOrigin: 'https://custom-api.example',
      clientId: 'todo-web-custom',
    })
    expect(getMsConnectionMetadata('uid-a', storage, now).connected).toBe(false)
    setRuntimeConfigOverride(null)

    const tokenCached = await getValidMsAccessToken(TEST_CONFIG, 'uid-a', {
      storage,
      now: () => now,
      locks: null,
    })
    expect(tokenCached).toBe('at-1')

    // Advance past expiry -> returns null (never attempts refresh-token network call)
    now += 3600 * 1000
    expect(await getValidMsAccessToken(TEST_CONFIG, 'uid-a', {
      storage,
      now: () => now,
      locks: null,
    })).toBeNull()

    recordMsSyncResult('uid-a', {
      syncedAt: now,
      newLists: 1,
      newTasks: 2,
      skippedDuplicates: 3,
      filteredCompleted: 0,
      oversizedTasks: 0,
      cloudSynced: true,
    }, storage)

    clearMsMemoryTokens('uid-a')
    expect(getMsConnectionMetadata('uid-a', storage, now).connected).toBe(false)
    expect(getMsConnectionMetadata('uid-a', storage, now).lastSyncedAt).toBe(now)

    clearMsConnection('uid-a', storage)
    expect(getMsConnectionMetadata('uid-a', storage, now).lastSyncedAt).toBeNull()

    // Flash toast TTL + UID matching
    saveMsFlashToast({
      message: '已从微软 To Do 同步 2 条新增待办',
      tone: 'success',
      createdAt: now,
      targetUid: 'uid-a',
    }, sessionStorage)
    expect(consumeMsFlashToast('uid-other', sessionStorage, now + 1000)).toBeNull()

    saveMsFlashToast({
      message: '已从微软 To Do 同步 2 条新增待办',
      tone: 'success',
      createdAt: now,
      targetUid: 'uid-a',
    }, sessionStorage)
    expect(consumeMsFlashToast('uid-a', sessionStorage, now + 3 * 60 * 1000)).toBeNull()

    saveMsFlashToast({
      message: '已从微软 To Do 同步 2 条新增待办',
      tone: 'success',
      createdAt: now,
      targetUid: 'uid-a',
    }, sessionStorage)
    expect(consumeMsFlashToast('uid-a', sessionStorage, now + 1000)?.message).toBe('已从微软 To Do 同步 2 条新增待办')
    expect(consumeMsFlashToast('uid-a', sessionStorage, now + 1000)).toBeNull()
  })

  it('skips detail requests for existing tasks and omits empty new lists during incremental planning', async () => {
    const existingTaskId = await uuidv5(MS_TODO_UUID_NAMESPACE, 'ms-todo:task:t-existing')
    const existingIds = new Set([existingTaskId])

    expect(await isExistingMicrosoftTask('l-empty', 't-existing', existingIds)).toBe(true)
    expect(await isExistingMicrosoftTask('l-new', 't-brand-new', existingIds)).toBe(false)

    const requestedUrls: string[] = []
    const ws = await fetchMicrosoftTodoWorkspace('ms-token', {
      sleep: async () => {},
      shouldFetchTaskDetails: async (list, task) => {
        if (task.status === 'completed')
          return false
        return !(await isExistingMicrosoftTask(list.id, task.id, existingIds))
      },
      fetchImpl: async (input) => {
        const url = String(input)
        requestedUrls.push(url)
        if (url === 'https://graph.microsoft.com/v1.0/me/todo/lists') {
          return Response.json({
            value: [
              { id: 'l-empty', displayName: '只有旧任务的新清单' },
              { id: 'l-new', displayName: '含新任务的清单' },
            ],
          })
        }
        if (url.includes('/lists/l-empty/tasks?$expand=')) {
          return Response.json({
            value: [
              { id: 't-existing', title: 'Old task', status: 'notStarted' },
              { id: 't-done', title: 'Done task', status: 'completed' },
            ],
          })
        }
        if (url.includes('/lists/l-new/tasks?$expand=')) {
          return Response.json({
            value: [
              { id: 't-brand-new', title: 'Brand new task', status: 'notStarted' },
            ],
          })
        }
        if (url.endsWith('/checklistItems') || url.endsWith('/linkedResources'))
          return Response.json({ value: [] })
        return Response.json({}, { status: 404 })
      },
    })

    expect(requestedUrls.some(u => u.includes('/t-existing/'))).toBe(false)
    expect(requestedUrls.some(u => u.includes('/t-done/'))).toBe(false)
    expect(requestedUrls.some(u => u.includes('/t-brand-new/checklistItems'))).toBe(true)

    const plan = await buildMicrosoftImportPlan(
      ws,
      [
        {
          id: existingTaskId,
          kind: 'task',
          version: 1,
          value: { title: 'Old task', status: 'notStarted' },
          updatedAt: '2026-12-01T00:00:00.000Z',
          deletedAt: null,
        },
      ],
      {
        selectedListIds: new Set(['l-empty', 'l-new']),
        includeCompleted: false,
        skipEmptyNewLists: true,
      },
    )

    expect(plan.newListsCount).toBe(1)
    expect(plan.newTasksCount).toBe(1)
    expect(plan.items.filter(i => i.kind === 'list').map(i => i.value.title)).toEqual(['含新任务的清单'])
    expect(plan.resolvedListMappings['l-empty']).toBeUndefined()
    expect(plan.resolvedListMappings['l-new']).toBeTruthy()
  })

  it('auto-imports only new active tasks in quick-sync callback mode and redirects home with flash toast', async () => {
    const existingTaskId = await uuidv5(MS_TODO_UUID_NAMESPACE, 'ms-todo:task:ms-existing')
    const deletedTaskId = await uuidv5(MS_TODO_UUID_NAMESPACE, 'ms-todo:task:ms-deleted')
    const newTaskId = await uuidv5(MS_TODO_UUID_NAMESPACE, 'ms-todo:task:ms-new')

    const storage = createMemoryStorage()
    await storage.putRecords(GUEST_PARTITION, [
      {
        id: existingTaskId,
        kind: 'task',
        version: 1,
        value: { title: '已同步任务', status: 'notStarted' },
        updatedAt: '2026-12-01T00:00:00.000Z',
        deletedAt: null,
      },
      {
        id: deletedTaskId,
        kind: 'task',
        version: 2,
        value: null,
        updatedAt: '2026-12-02T00:00:00.000Z',
        deletedAt: '2026-12-02T00:00:00.000Z',
      },
    ])

    const apiClient = createTodoApiClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      tokenManager: {
        getAccessToken: async () => 'unused',
      },
      fetchImpl: async () => Response.json({ records: [], cursor: '0', hasMore: false }),
    })
    const store = useTodoStore()
    store.configureDeps({
      storage,
      syncEngine: createSyncEngine({ storage, apiClient }),
      getAuthSnapshot: () => ({ status: 'guest', uid: null }),
    })

    savePendingMsImportFlow({
      state: 'quick-sync-state',
      codeVerifier: 'verifier-qs',
      redirectUri: 'http://localhost:5173/import/microsoft/callback',
      targetUid: GUEST_PARTITION,
      createdAt: Date.now(),
      mode: 'quick-sync',
      includeCompleted: false,
    }, window.sessionStorage)
    window.history.replaceState({}, '', '/import/microsoft/callback?code=ms-code-qs&state=quick-sync-state')

    const originalFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/oauth2/v2.0/token')) {
        return Response.json({
          token_type: 'Bearer',
          access_token: 'ms-at-qs',
          refresh_token: 'ms-rt-qs',
          expires_in: 3600,
        })
      }
      if (url === 'https://graph.microsoft.com/v1.0/me/todo/lists') {
        return Response.json({
          value: [
            { id: 'ms-inbox', displayName: 'Tasks', wellknownListName: 'defaultList' },
          ],
        })
      }
      if (url.includes('/lists/ms-inbox/tasks?$expand=')) {
        return Response.json({
          value: [
            {
              id: 'ms-existing',
              title: '已同步任务',
              status: 'notStarted',
              checklistItems: [],
              linkedResources: [],
            },
            {
              id: 'ms-deleted',
              title: '已删除任务',
              status: 'notStarted',
              checklistItems: [],
              linkedResources: [],
            },
            {
              id: 'ms-done',
              title: '已完成任务',
              status: 'completed',
              checklistItems: [],
              linkedResources: [],
            },
            {
              id: 'ms-new',
              title: '新增微软待办',
              status: 'notStarted',
              checklistItems: [],
              linkedResources: [],
            },
          ],
        })
      }
      return Response.json({}, { status: 404 })
    }) as typeof fetch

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

    const container = document.createElement('div')
    document.body.appendChild(container)
    const app = createApp(MicrosoftImportCallbackView)
    app.use(router)
    app.mount(container)

    try {
      for (let i = 0; i < 40 && router.currentRoute.value.path !== '/'; i++)
        await new Promise(resolve => setTimeout(resolve, 15))

      expect(router.currentRoute.value.path).toBe('/')
      expect(getMsConnectionMetadata(GUEST_PARTITION).hasRefreshToken).toBe(false)
      expect(getMsConnectionMetadata(GUEST_PARTITION).connected).toBe(false)
      expect(store.getAllRecords().some(r => r.id === newTaskId && r.deletedAt === null)).toBe(true)
      expect(store.tasks.map(t => t.value.title)).toEqual(['新增微软待办', '已同步任务'])

      const flash = consumeMsFlashToast(GUEST_PARTITION)
      expect(flash?.message).toBe('已从微软 To Do 同步 1 条新增待办')
      expect(flash?.tone).toBe('success')
    }
    finally {
      globalThis.fetch = originalFetch
      app.unmount()
      container.remove()
      window.history.replaceState({}, '', '/')
    }
  })

  it('performs in-place one-click incremental sync via useMicrosoftSync without redirect', async () => {
    const existingTaskId = await uuidv5(MS_TODO_UUID_NAMESPACE, 'ms-todo:task:ms-1')
    const newTaskId = await uuidv5(MS_TODO_UUID_NAMESPACE, 'ms-todo:task:ms-2')
    const storage = createMemoryStorage()
    const pushedIds: string[] = []
    let msTasks = [
      {
        id: 'ms-1',
        title: '老任务',
        status: 'notStarted',
        checklistItems: [],
        linkedResources: [],
      },
      {
        id: 'ms-2',
        title: '微软新增待办',
        status: 'notStarted',
        importance: 'high',
        checklistItems: [],
        linkedResources: [],
      },
      {
        id: 'ms-3',
        title: '微软已完成',
        status: 'completed',
        checklistItems: [],
        linkedResources: [],
      },
    ]

    await storage.putRecords('uid-ms-sync', [
      {
        id: existingTaskId,
        kind: 'task',
        version: 1,
        value: { title: '老任务', status: 'notStarted' },
        updatedAt: '2026-12-01T00:00:00.000Z',
        deletedAt: null,
      },
    ])

    const apiClient = createTodoApiClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      tokenManager: {
        getAccessToken: async () => 'yunle-token',
      },
      fetchImpl: async (input, init) => {
        const url = String(input)
        if (url.includes('/v1/todos/sync')) {
          return Response.json(
            { records: [], cursor: '1', hasMore: false },
            {
              headers: { 'Yunle-Todo-Subject': 'uid-ms-sync' },
            },
          )
        }
        if (url.endsWith('/v1/todos/mutations')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as { id: string, kind: string, value: unknown }
          pushedIds.push(body.id)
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

    const store = useTodoStore()
    store.configureDeps({
      storage,
      syncEngine: createSyncEngine({ storage, apiClient }),
      getAuthSnapshot: () => ({ status: 'authenticated', uid: 'uid-ms-sync', sessionId: 's-1' }),
      isOnline: () => true,
    })
    await store.switchPartition('uid-ms-sync')

    saveMsTokens('uid-ms-sync', {
      access_token: 'ms-at-valid',
      expires_in: 3600,
    }, {
      now: Date.now(),
    })

    const msSync = useMicrosoftSync({
      getAccessToken: async () => 'yunle-at-1',
      getAuthState: () => ({
        isAuthenticated: true,
        needsReauth: false,
        uid: 'uid-server-ms',
        sessionId: 'sess-srv-1',
      }),
    })
    expect(msSync.isConnected.value).toBe(true)

    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input)
      if (url === 'https://graph.microsoft.com/v1.0/me/todo/lists') {
        return Response.json({
          value: [
            { id: 'ms-inbox', displayName: 'Tasks', wellknownListName: 'defaultList' },
          ],
        })
      }
      if (url.includes('/lists/ms-inbox/tasks?$expand=')) {
        return Response.json({ value: msTasks })
      }
      return Response.json({}, { status: 404 })
    }

    const firstOutcome = await msSync.syncNewFromMicrosoft({
      fetchImpl,
      sleep: async () => {},
    })
    expect(firstOutcome).toBe('synced')
    expect(pushedIds).toEqual([newTaskId])
    expect(store.tasks.some(t => t.id === newTaskId && t.value.title === '微软新增待办' && t.value.importance === 'high')).toBe(true)
    expect(msSync.connection.value.lastSyncSummary).toMatchObject({
      newLists: 0,
      newTasks: 1,
      skippedDuplicates: 1,
      filteredCompleted: 1,
      cloudSynced: true,
    })
    expect(useToast().activeToast.value?.message).toBe('已从微软 To Do 同步 1 条新增待办')

    // Second click with no new items returns zero-diff notice
    msTasks = [...msTasks]
    const secondOutcome = await msSync.syncNewFromMicrosoft({
      fetchImpl,
      sleep: async () => {},
    })
    expect(secondOutcome).toBe('synced')
    expect(pushedIds).toEqual([newTaskId])
    expect(useToast().activeToast.value?.message).toBe('微软 To Do 暂无新增待办')
  })

  it('prefers server-unified Microsoft sync when authenticated and enabled, and handles disconnect/preferences', async () => {
    const storage = createMemoryStorage()
    const syncedTaskId = await uuidv5(MS_TODO_UUID_NAMESPACE, 'ms-todo:task:srv-1')
    let serverSynced = false

    const apiClient = createTodoApiClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      tokenManager: {
        getAccessToken: async () => 'yunle-at-1',
      },
      fetchImpl: async () => {
        return Response.json(
          {
            records: serverSynced
              ? [
                  {
                    id: syncedTaskId,
                    kind: 'task',
                    version: 1,
                    value: { title: '服务端同步任务', status: 'notStarted' },
                    updatedAt: new Date().toISOString(),
                    deletedAt: null,
                  },
                ]
              : [],
            cursor: serverSynced ? '1' : '0',
            hasMore: false,
          },
          {
            headers: { 'Yunle-Todo-Subject': 'uid-server-ms' },
          },
        )
      },
    })

    const store = useTodoStore()
    store.configureDeps({
      storage,
      syncEngine: createSyncEngine({ storage, apiClient }),
      getAuthSnapshot: () => ({ status: 'authenticated', uid: 'uid-server-ms', sessionId: 'sess-srv-1' }),
      isOnline: () => true,
    })
    await store.switchPartition('uid-server-ms')

    let serverConnected = true
    let serverIncludeCompleted = false
    const serverFetch: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/v1/integrations/microsoft-todo/status')) {
        return Response.json({
          enabled: true,
          connected: serverConnected,
          includeCompleted: serverIncludeCompleted,
          connectedAt: serverConnected ? '2026-12-07T08:00:00.000Z' : null,
          lastSyncedAt: null,
          lastSyncSummary: null,
        })
      }
      if (url.endsWith('/v1/integrations/microsoft-todo/sync')) {
        if (!serverConnected)
          return Response.json({ error: 'microsoft_not_connected', message: '尚未连接' }, { status: 409 })
        serverSynced = true
        return Response.json({
          syncedAt: '2026-12-07T08:10:00.000Z',
          newLists: 0,
          newTasks: 1,
          skippedDuplicates: 0,
          filteredCompleted: 0,
          oversizedTasks: 0,
        })
      }
      if (url.endsWith('/v1/integrations/microsoft-todo/preferences') && init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body ?? '{}')) as { includeCompleted: boolean }
        serverIncludeCompleted = body.includeCompleted
        return Response.json({
          enabled: true,
          connected: serverConnected,
          includeCompleted: serverIncludeCompleted,
          connectedAt: '2026-12-07T08:00:00.000Z',
          lastSyncedAt: '2026-12-07T08:10:00.000Z',
          lastSyncSummary: null,
        })
      }
      if (url.endsWith('/v1/integrations/microsoft-todo') && init?.method === 'DELETE') {
        serverConnected = false
        return Response.json({ ok: true })
      }
      return Response.json({}, { status: 404 })
    }

    const msSync = useMicrosoftSync({
      getAccessToken: async () => 'yunle-at-1',
      getAuthState: () => ({
        isAuthenticated: true,
        needsReauth: false,
        uid: 'uid-server-ms',
        sessionId: 'sess-srv-1',
      }),
    })
    await msSync.refreshServerStatus({ force: true, fetchImpl: serverFetch })
    expect(msSync.isServerUnified.value).toBe(true)
    expect(msSync.isConnected.value).toBe(true)

    const outcome = await msSync.syncNewFromMicrosoft({ fetchImpl: serverFetch })
    expect(outcome).toBe('synced')
    expect(store.tasks.some(t => t.id === syncedTaskId && t.value.title === '服务端同步任务')).toBe(true)
    expect(useToast().activeToast.value?.message).toBe('已从微软 To Do 同步 1 条新增待办')

    await msSync.setIncludeCompleted(true, serverFetch)
    expect(msSync.connection.value.includeCompleted).toBe(true)

    await msSync.disconnectMicrosoft(serverFetch)
    expect(msSync.isConnected.value).toBe(false)

    const afterDisconnect = await msSync.syncNewFromMicrosoft({ fetchImpl: serverFetch, allowRedirect: false })
    expect(afterDisconnect).toBe('needs-dialog')
  })

  it('uses free Web SPA fallback when server returns managedSyncAllowed=false for non-members', async () => {
    const freeServerFetch: typeof fetch = async (input) => {
      const url = String(input)
      if (url.endsWith('/v1/integrations/microsoft-todo/status')) {
        return Response.json({
          enabled: true,
          connected: false,
          includeCompleted: false,
          connectedAt: null,
          lastSyncedAt: null,
          lastSyncSummary: null,
          managedSyncAllowed: false,
          membershipRequired: true,
          membershipStatus: 'inactive',
        })
      }
      throw new Error(`Unexpected server call: ${url}`)
    }

    const msSync = useMicrosoftSync({
      getAccessToken: async () => 'yunle-at-free',
      getAuthState: () => ({
        isAuthenticated: true,
        needsReauth: false,
        uid: 'uid-free-ms',
        sessionId: 'sess-free-1',
      }),
    })

    await msSync.refreshServerStatus({ force: true, fetchImpl: freeServerFetch })
    expect(msSync.isServerUnified.value).toBe(false)
    expect(msSync.serverMembershipRequired.value).toBe(true)
    expect(msSync.isConfigured.value).toBe(true)
  })

  it('tracks attachmentTargets on import plan and allows cleaning up legacy server connection even when disabled or free', async () => {
    const existingLiveId = await uuidv5(MS_TODO_UUID_NAMESPACE, 'ms-todo:task:t-existing-att')
    const newTaskId = await uuidv5(MS_TODO_UUID_NAMESPACE, 'ms-todo:task:t-new-att')
    const plan = await buildMicrosoftImportPlan(
      {
        fetchedAt: Date.now(),
        lists: [
          {
            list: { id: 'l-att', displayName: '带附件清单' },
            tasks: [
              {
                id: 't-existing-att',
                title: '已有带图任务',
                status: 'notStarted',
                hasAttachments: true,
              },
              {
                id: 't-new-att',
                title: '新增带图任务',
                status: 'notStarted',
                hasAttachments: true,
              },
              {
                id: 't-no-att',
                title: '无图任务',
                status: 'notStarted',
                hasAttachments: false,
              },
            ],
          },
        ],
      },
      [
        {
          id: existingLiveId,
          kind: 'task',
          version: 1,
          value: { title: '已有带图任务', status: 'notStarted' },
          updatedAt: '2026-12-01T00:00:00.000Z',
          deletedAt: null,
        },
      ],
      {
        selectedListIds: new Set(['l-att']),
        includeCompleted: false,
      },
    )

    expect(plan.attachmentTargets).toEqual([
      {
        targetTaskId: existingLiveId,
        msListId: 'l-att',
        msTaskId: 't-existing-att',
        taskTitle: '已有带图任务',
      },
      {
        targetTaskId: newTaskId,
        msListId: 'l-att',
        msTaskId: 't-new-att',
        taskTitle: '新增带图任务',
      },
    ])

    let deleted = false
    const legacyFetch: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/v1/integrations/microsoft-todo/status')) {
        return Response.json({
          enabled: false,
          connected: !deleted,
          includeCompleted: false,
          connectedAt: deleted ? null : '2026-12-01T00:00:00.000Z',
          lastSyncedAt: null,
          lastSyncSummary: null,
          managedSyncAllowed: false,
          membershipRequired: true,
          membershipStatus: 'inactive',
        })
      }
      if (url.endsWith('/v1/integrations/microsoft-todo') && init?.method === 'DELETE') {
        deleted = true
        return Response.json({ ok: true })
      }
      return Response.json({}, { status: 404 })
    }

    const msSync = useMicrosoftSync({
      getAccessToken: async () => 'yunle-at-legacy',
      getAuthState: () => ({
        isAuthenticated: true,
        needsReauth: false,
        uid: 'uid-legacy-cleanup',
        sessionId: 'sess-legacy-1',
      }),
    })
    await msSync.refreshServerStatus({ force: true, fetchImpl: legacyFetch })
    expect(msSync.hasServerConnection.value).toBe(true)
    await msSync.disconnectMicrosoft(legacyFetch)
    expect(deleted).toBe(true)
    expect(msSync.hasServerConnection.value).toBe(false)
  })

  it('aborts quick-sync before local writes on unmount and pins targetSessionId on 401 without refresh token', async () => {
    setActivePinia(createPinia())
    const store = useTodoStore()
    await store.switchPartition(null)

    const controller = new AbortController()
    await expect(
      executeIncrementalSyncWithToken('ms-at-abort', {
        targetUid: GUEST_PARTITION,
        includeCompleted: false,
        signal: controller.signal,
        fetchImpl: async (input) => {
          const url = String(input)
          if (url === 'https://graph.microsoft.com/v1.0/me/todo/lists') {
            controller.abort()
            return Response.json({
              value: [
                { id: 'ms-l-abort', displayName: 'Work' },
              ],
            })
          }
          return Response.json({ value: [] })
        },
      }),
    ).rejects.toThrow(/Aborted|已取消/)
    expect(store.tasks).toEqual([])
    expect(store.lists.filter(l => l.value.title === 'Work')).toEqual([])

    // Also verifies AbortSignal stops store.importRecords mid-loop without queueing syncPromise
    const importController = new AbortController()
    const midImportRes = await store.importRecords(
      [
        {
          id: 't-abort-1',
          kind: 'task',
          value: { title: '第一条', status: 'notStarted' },
        },
        {
          id: 't-abort-2',
          kind: 'task',
          value: { title: '第二条（不应写入）', status: 'notStarted' },
        },
      ],
      {
        expectedUid: GUEST_PARTITION,
        signal: importController.signal,
        onProgress: (done) => {
          if (done === 1)
            importController.abort()
        },
      },
    )
    expect(midImportRes.aborted).toBe(true)
    expect(midImportRes.syncPromise).toBeUndefined()
    expect(store.tasks.find(t => t.id === 't-abort-2')).toBeUndefined()

    saveMsTokens(
      'uid-pin-sync',
      {
        access_token: 'expired-at',
        expires_in: 60,
      },
      { storage: sessionStorage },
    )
    const authSpy = vi.spyOn(oauthModule, 'startMicrosoftImportAuth').mockResolvedValue()
    try {
      let mountedSync!: ReturnType<typeof useMicrosoftSync>
      const host = document.createElement('div')
      const app = createApp({
        setup() {
          mountedSync = useMicrosoftSync({
            getAuthState: () => ({
              isAuthenticated: true,
              needsReauth: false,
              uid: 'uid-pin-sync',
              sessionId: 'sess-pin-1',
            }),
          })
          return () => null
        },
      })
      app.mount(host)

      await store.switchPartition('uid-pin-sync')
      const outcome = await mountedSync.syncNewFromMicrosoft({
        allowRedirect: true,
        storage: sessionStorage,
        fetchImpl: async (input) => {
          const url = String(input)
          if (url.includes('/me/todo/lists')) {
            return Response.json({
              error: { code: 'InvalidAuthenticationToken' },
            }, { status: 401 })
          }
          return Response.json({ value: [] })
        },
      })
      expect(outcome).toBe('redirected')
      expect(authSpy).toHaveBeenCalledWith(
        expect.any(Object),
        'uid-pin-sync',
        expect.objectContaining({
          mode: 'quick-sync',
          targetSessionId: 'sess-pin-1',
        }),
      )
      app.unmount()
    }
    finally {
      authSpy.mockRestore()
    }
  })

  it('sorts imported Microsoft checklist items chronologically ascending by createdDateTime', async () => {
    const mapped = await mapMicrosoftTaskToValue({
      id: 'ms-task-steps-order',
      title: '多步骤任务',
      checklistItems: [
        {
          id: 'c',
          displayName: '第三步',
          isChecked: false,
          createdDateTime: '2026-01-10T08:00:00.1234569Z',
        },
        { id: 'missing-1', displayName: '无时间1', isChecked: false },
        {
          id: 'a',
          displayName: '第一步',
          isChecked: true,
          createdDateTime: '2026-01-09T23:59:59.0000000Z',
        },
        {
          id: 'b',
          displayName: '第二步',
          isChecked: false,
          createdDateTime: '2026-01-10T08:00:00.1234561Z',
        },
        { id: 'missing-2', displayName: '无时间2', isChecked: false },
        { displayName: '无ID同时间A', isChecked: false, createdDateTime: '2026-01-10T09:00:00Z' },
        { displayName: '无ID同时间B', isChecked: false, createdDateTime: '2026-01-10T09:00:00.0000000Z' },
      ],
    }, undefined)

    expect(mapped.checklistItems?.map(s => s.displayName)).toEqual([
      '第一步',
      '第二步',
      '第三步',
      '无ID同时间A',
      '无ID同时间B',
      '无时间1',
      '无时间2',
    ])
    expect(mapped.checklistItems?.[0]?.isChecked).toBe(true)
    // Missing item.id uses pre-sort originalIndex (5 and 6) for deterministic UUIDv5 IDs.
    expect(mapped.checklistItems?.[3]?.id).toBe(await uuidv5(MS_TODO_UUID_NAMESPACE, 'ms-todo:step:ms-task-steps-order:5'))
    expect(mapped.checklistItems?.[4]?.id).toBe(await uuidv5(MS_TODO_UUID_NAMESPACE, 'ms-todo:step:ms-task-steps-order:6'))

    const noTimestamps = await mapMicrosoftTaskToValue({
      id: 'ms-task-no-ts',
      title: '无时间戳步骤',
      checklistItems: [
        { id: '1', displayName: 'A', isChecked: false },
        { id: '2', displayName: 'B', isChecked: false },
        { id: '3', displayName: 'C', isChecked: false },
      ],
    }, undefined)
    expect(noTimestamps.checklistItems?.map(s => s.displayName)).toEqual(['A', 'B', 'C'])
  })

  it('clamps skewed createdDateTime and skips equivalent epoch timestamps when planning repairs', async () => {
    const idSkew = await uuidv5(MS_TODO_UUID_NAMESPACE, 'ms-todo:task:ms-plan-skew')
    const idEquiv = await uuidv5(MS_TODO_UUID_NAMESPACE, 'ms-todo:task:ms-plan-equiv')
    const existingRecords: TodoRecord[] = [
      {
        id: idSkew,
        kind: 'task',
        version: 1,
        value: { title: '偏差任务', status: 'notStarted' },
        createdAt: null,
        updatedAt: '2026-12-24T00:00:00.000Z',
        deletedAt: null,
      },
      {
        id: idEquiv,
        kind: 'task',
        version: 1,
        value: { title: '等价任务', status: 'notStarted' },
        createdAt: '2021-01-02T03:04:05.000Z',
        updatedAt: '2021-02-03T04:05:06Z',
        deletedAt: null,
      },
    ]

    const plan = await buildMicrosoftImportPlan(
      {
        fetchedAt: Date.parse('2026-12-24T02:00:00.000Z'),
        lists: [
          {
            list: { id: 'ms-list-ts', displayName: 'Tasks', wellknownListName: 'defaultList' },
            tasks: [
              {
                id: 'ms-plan-skew',
                title: '偏差任务',
                status: 'notStarted',
                createdDateTime: '2021-05-01T00:00:00.0000000Z',
                lastModifiedDateTime: '2021-04-01T00:00:00.0000000Z',
              },
              {
                id: 'ms-plan-equiv',
                title: '等价任务',
                status: 'notStarted',
                createdDateTime: '2021-01-02T03:04:05.0000000Z',
                lastModifiedDateTime: '2021-02-03T04:05:06.0000000Z',
              },
            ],
          },
        ],
      },
      existingRecords,
      {
        selectedListIds: new Set(['ms-list-ts']),
        includeCompleted: false,
        nowMs: Date.parse('2026-12-24T02:00:00.000Z'),
      },
    )

    expect(plan.repairTargets).toEqual([
      {
        targetTaskId: idSkew,
        msListId: 'ms-list-ts',
        msTaskId: 'ms-plan-skew',
        createdAt: '2021-05-01T00:00:00.000Z',
        updatedAt: '2021-04-01T00:00:00.000Z',
        repairUpdatedAt: true,
      },
    ])
    expect(plan.listSummaries[0]?.repairableTasks).toBe(1)
  })

  it('surfaces timestamp repair errors in MicrosoftImportCallbackView while preserving imported tasks', async () => {
    const targetUid = 'uid-repair-err'
    sharedTokenManager.setSession(targetUid, {
      access_token: 'yunle-at-repair-err',
      refresh_token: 'yunle-rt-repair-err',
      token_type: 'Bearer',
      expires_in: 300,
    }, null)
    const { useAuth } = await import('@/features/auth')
    const pinnedSessionId = useAuth().sessionId.value!

    const existingId = await uuidv5(MS_TODO_UUID_NAMESPACE, 'ms-todo:task:ms-existing-err')
    const newId = await uuidv5(MS_TODO_UUID_NAMESPACE, 'ms-todo:task:ms-new-err')
    const storage = createMemoryStorage()
    await storage.putRecords(targetUid, [
      {
        id: existingId,
        kind: 'task',
        version: 1,
        value: { title: '历史任务', status: 'notStarted' },
        createdAt: null,
        updatedAt: '2026-12-01T00:00:00.000Z',
        deletedAt: null,
      },
    ])

    let syncedNewTask = false
    const apiClient = createTodoApiClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      tokenManager: sharedTokenManager,
      fetchImpl: async () => Response.json({
        records: syncedNewTask
          ? [
              {
                id: newId,
                kind: 'task',
                version: 1,
                value: { title: '新导入任务', status: 'notStarted' },
                createdAt: '2026-12-20T00:00:00.000Z',
                updatedAt: '2026-12-20T00:00:00.000Z',
                deletedAt: null,
              },
            ]
          : [],
        cursor: syncedNewTask ? '2' : '1',
        hasMore: false,
      }, {
        headers: { 'Yunle-Todo-Subject': targetUid },
      }),
    })
    const store = useTodoStore()
    store.configureDeps({
      storage,
      syncEngine: createSyncEngine({ storage, apiClient }),
      getAuthSnapshot: () => ({
        status: 'authenticated',
        uid: targetUid,
        sessionId: pinnedSessionId,
      }),
      isOnline: () => true,
    })

    savePendingMsImportFlow({
      state: 'repair-err-state',
      codeVerifier: 'verifier-err',
      redirectUri: 'http://localhost:5173/import/microsoft/callback',
      targetUid,
      targetSessionId: pinnedSessionId,
      createdAt: Date.now(),
      mode: 'preview',
      includeCompleted: false,
    }, window.sessionStorage)
    window.history.replaceState({}, '', '/import/microsoft/callback?code=ms-code-err&state=repair-err-state')

    const originalFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/oauth2/v2.0/token')) {
        return Response.json({
          token_type: 'Bearer',
          access_token: 'ms-at-err',
          expires_in: 3600,
        })
      }
      if (url === 'https://graph.microsoft.com/v1.0/me/todo/lists') {
        return Response.json({
          value: [
            { id: 'ms-inbox-err', displayName: 'Tasks', wellknownListName: 'defaultList' },
          ],
        })
      }
      if (url.includes('/lists/ms-inbox-err/tasks')) {
        return Response.json({
          value: [
            {
              id: 'ms-existing-err',
              title: '历史任务',
              status: 'notStarted',
              createdDateTime: '2021-01-02T03:04:05.000Z',
              lastModifiedDateTime: '2021-02-03T04:05:06.000Z',
              checklistItems: [],
              linkedResources: [],
            },
            {
              id: 'ms-new-err',
              title: '新导入任务',
              status: 'notStarted',
              createdDateTime: '2026-12-20T00:00:00.000Z',
              lastModifiedDateTime: '2026-12-20T00:00:00.000Z',
              checklistItems: [],
              linkedResources: [],
            },
          ],
        })
      }
      if (url.endsWith('/v1/todos/import/apply')) {
        syncedNewTask = true
        return Response.json({
          items: [
            {
              id: newId,
              status: 'created',
              version: 1,
            },
          ],
        }, {
          headers: { 'Yunle-Todo-Subject': targetUid },
        })
      }
      if (url.endsWith('/v1/integrations/microsoft-todo/repair-timestamps')) {
        return Response.json({
          error: 'timestamp_repair_unavailable',
          message: '当前存储后端不支持时间戳回填',
        }, {
          status: 501,
          headers: { 'Yunle-Todo-Subject': targetUid },
        })
      }
      if (url.includes('/v1/me/entitlements') || url.includes('/v1/entitlements')) {
        return Response.json({}, { status: 404 })
      }
      return Response.json({}, { status: 404 })
    }) as typeof fetch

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

    const container = document.createElement('div')
    document.body.appendChild(container)
    const app = createApp(MicrosoftImportCallbackView)
    app.use(router)
    app.mount(container)

    try {
      let confirmButton: HTMLButtonElement | undefined
      for (let i = 0; i < 60; i++) {
        confirmButton = Array.from(container.querySelectorAll('footer button')).find(
          btn => btn.textContent?.includes('确认搬家'),
        ) as HTMLButtonElement | undefined
        if (confirmButton)
          break
        await new Promise(resolve => setTimeout(resolve, 15))
      }
      expect(confirmButton, container.textContent ?? '').toBeTruthy()
      confirmButton!.click()

      let errEl: Element | null = null
      for (let i = 0; i < 60; i++) {
        errEl = container.querySelector('[data-testid="ms_import.timestamp_repair_error"]')
        if (errEl)
          break
        await new Promise(resolve => setTimeout(resolve, 15))
      }
      expect(errEl, container.textContent ?? '').not.toBeNull()
      expect(errEl!.textContent).toContain('当前存储后端不支持时间戳回填')
      expect(container.textContent).toContain('搬家已完成')
      expect(store.tasks.some(t => t.id === newId)).toBe(true)
      expect(getMsConnectionMetadata(targetUid).lastSyncSummary?.cloudSynced).toBe(false)
    }
    finally {
      globalThis.fetch = originalFetch
      app.unmount()
      container.remove()
      window.history.replaceState({}, '', '/')
    }
  })

  it('chunks repair-timestamps calls into batches of 200 lists and syncs once after partial or full repair', async () => {
    const targetUid = 'uid-repair-batch'
    sharedTokenManager.setSession(targetUid, {
      access_token: 'yunle-at-repair-batch',
      refresh_token: 'yunle-rt-repair-batch',
      token_type: 'Bearer',
      expires_in: 300,
    }, null)
    const { useAuth } = await import('@/features/auth')
    const pinnedSessionId = useAuth().sessionId.value!

    const listCount = 205
    const msLists = Array.from({ length: listCount }, (_, i) => ({
      id: `ms-list-${i}`,
      displayName: `清单 ${i}`,
    }))
    const existingRecords: TodoRecord[] = []
    for (let i = 0; i < listCount; i += 1) {
      const listId = await uuidv5(MS_TODO_UUID_NAMESPACE, `ms-todo:list:ms-list-${i}`)
      existingRecords.push({
        id: listId,
        kind: 'list',
        version: 1,
        value: { title: `清单 ${i}` },
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        deletedAt: null,
      })
      const taskId = await uuidv5(MS_TODO_UUID_NAMESPACE, `ms-todo:task:ms-task-${i}`)
      existingRecords.push({
        id: taskId,
        kind: 'task',
        version: 1,
        value: { title: `任务 ${i}`, status: 'notStarted', listId },
        createdAt: null,
        updatedAt: '2026-12-01T00:00:00.000Z',
        deletedAt: null,
      })
    }

    const storage = createMemoryStorage()
    await storage.putRecords(targetUid, existingRecords)
    const apiClient = createTodoApiClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      tokenManager: sharedTokenManager,
      fetchImpl: async () => Response.json(
        { records: [], cursor: '1', hasMore: false },
        {
          headers: { 'Yunle-Todo-Subject': targetUid },
        },
      ),
    })
    const store = useTodoStore()
    store.configureDeps({
      storage,
      syncEngine: createSyncEngine({ storage, apiClient }),
      getAuthSnapshot: () => ({
        status: 'authenticated',
        uid: targetUid,
        sessionId: pinnedSessionId,
      }),
      isOnline: () => true,
    })
    const syncNowSpy = vi.spyOn(store, 'syncNow')
    const getAccessTokenSpy = vi.spyOn(sharedTokenManager, 'getAccessToken')

    savePendingMsImportFlow({
      state: 'repair-batch-state',
      codeVerifier: 'verifier-batch',
      redirectUri: 'http://localhost:5173/import/microsoft/callback',
      targetUid,
      targetSessionId: pinnedSessionId,
      createdAt: Date.now(),
      mode: 'preview',
      includeCompleted: false,
    }, window.sessionStorage)
    window.history.replaceState({}, '', '/import/microsoft/callback?code=ms-code-batch&state=repair-batch-state')

    const repairBatchSizes: number[] = []
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/oauth2/v2.0/token')) {
        return Response.json({
          token_type: 'Bearer',
          access_token: 'ms-at-batch',
          expires_in: 3600,
        })
      }
      if (url === 'https://graph.microsoft.com/v1.0/me/todo/lists') {
        return Response.json({ value: msLists })
      }
      const listMatch = /\/lists\/(ms-list-\d+)\/tasks/.exec(url)
      if (listMatch) {
        const idx = listMatch[1].slice('ms-list-'.length)
        return Response.json({
          value: [
            {
              id: `ms-task-${idx}`,
              title: `任务 ${idx}`,
              status: 'notStarted',
              createdDateTime: '2021-01-02T03:04:05.000Z',
              lastModifiedDateTime: '2021-02-03T04:05:06.000Z',
              checklistItems: [],
              linkedResources: [],
            },
          ],
        })
      }
      if (url.endsWith('/v1/integrations/microsoft-todo/repair-timestamps')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { msListIds: string[] }
        repairBatchSizes.push(body.msListIds.length)
        return Response.json({
          repairedCount: body.msListIds.length,
          skippedCount: 0,
          repairedTaskIds: [],
        }, {
          headers: { 'Yunle-Todo-Subject': targetUid },
        })
      }
      return Response.json({}, { status: 404 })
    }) as typeof fetch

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

    const container = document.createElement('div')
    document.body.appendChild(container)
    const app = createApp(MicrosoftImportCallbackView)
    app.use(router)
    app.mount(container)

    try {
      let confirmButton: HTMLButtonElement | undefined
      for (let i = 0; i < 120; i++) {
        confirmButton = Array.from(container.querySelectorAll('footer button')).find(
          btn => btn.textContent?.includes('无损补齐'),
        ) as HTMLButtonElement | undefined
        if (confirmButton)
          break
        await new Promise(resolve => setTimeout(resolve, 15))
      }
      expect(confirmButton, container.textContent ?? '').toBeTruthy()
      const syncCallsBeforeRepair = syncNowSpy.mock.calls.length
      const tokenCallsBeforeRepair = getAccessTokenSpy.mock.calls.length
      confirmButton!.click()

      for (let i = 0; i < 100; i++) {
        if (container.textContent?.includes('搬家已完成'))
          break
        await new Promise(resolve => setTimeout(resolve, 15))
      }
      expect(repairBatchSizes).toEqual([200, 5])
      // 1 per repair batch (200 + 5) + 1 inside post-repair store.syncNow()
      expect(getAccessTokenSpy.mock.calls.length - tokenCallsBeforeRepair).toBe(3)
      expect(container.textContent).toContain('搬家已完成')
      expect(container.textContent).toContain('205')
      expect(syncNowSpy.mock.calls.length).toBe(syncCallsBeforeRepair + 1)
      expect(container.querySelector('[data-testid="ms_import.timestamp_repair_error"]')).toBeNull()
      expect(getMsConnectionMetadata(targetUid).lastSyncSummary?.cloudSynced).toBe(true)
      expect(getMsConnectionMetadata(targetUid).lastSyncSummary?.repairedTasks).toBe(205)
    }
    finally {
      getAccessTokenSpy.mockRestore()
      syncNowSpy.mockRestore()
      globalThis.fetch = originalFetch
      app.unmount()
      container.remove()
      window.history.replaceState({}, '', '/')
    }
  })

  it('finishes wizard with visible error on unexpected AbortError during timestamp repair', async () => {
    const targetUid = 'uid-repair-abort'
    sharedTokenManager.setSession(targetUid, {
      access_token: 'yunle-at-repair-abort',
      refresh_token: 'yunle-rt-repair-abort',
      token_type: 'Bearer',
      expires_in: 300,
    }, null)
    const { useAuth } = await import('@/features/auth')
    const pinnedSessionId = useAuth().sessionId.value!

    const listId = await uuidv5(MS_TODO_UUID_NAMESPACE, 'ms-todo:list:ms-list-abort')
    const taskId = await uuidv5(MS_TODO_UUID_NAMESPACE, 'ms-todo:task:ms-task-abort')
    const storage = createMemoryStorage()
    await storage.putRecords(targetUid, [
      {
        id: listId,
        kind: 'list',
        version: 1,
        value: { title: 'Abort 清单' },
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        deletedAt: null,
      },
      {
        id: taskId,
        kind: 'task',
        version: 1,
        value: { title: 'Abort 任务', status: 'notStarted', listId },
        createdAt: null,
        updatedAt: '2026-12-01T00:00:00.000Z',
        deletedAt: null,
      },
    ])

    const apiClient = createTodoApiClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      tokenManager: sharedTokenManager,
      fetchImpl: async () => Response.json(
        { records: [], cursor: '1', hasMore: false },
        {
          headers: { 'Yunle-Todo-Subject': targetUid },
        },
      ),
    })
    const store = useTodoStore()
    store.configureDeps({
      storage,
      syncEngine: createSyncEngine({ storage, apiClient }),
      getAuthSnapshot: () => ({
        status: 'authenticated',
        uid: targetUid,
        sessionId: pinnedSessionId,
      }),
      isOnline: () => true,
    })

    savePendingMsImportFlow({
      state: 'repair-abort-state',
      codeVerifier: 'verifier-abort',
      redirectUri: 'http://localhost:5173/import/microsoft/callback',
      targetUid,
      targetSessionId: pinnedSessionId,
      createdAt: Date.now(),
      mode: 'preview',
      includeCompleted: false,
    }, window.sessionStorage)
    window.history.replaceState({}, '', '/import/microsoft/callback?code=ms-code-abort&state=repair-abort-state')

    const originalFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/oauth2/v2.0/token')) {
        return Response.json({
          token_type: 'Bearer',
          access_token: 'ms-at-abort-repair',
          expires_in: 3600,
        })
      }
      if (url === 'https://graph.microsoft.com/v1.0/me/todo/lists') {
        return Response.json({
          value: [
            { id: 'ms-list-abort', displayName: 'Abort 清单' },
          ],
        })
      }
      if (url.includes('/lists/ms-list-abort/tasks')) {
        return Response.json({
          value: [
            {
              id: 'ms-task-abort',
              title: 'Abort 任务',
              status: 'notStarted',
              createdDateTime: '2021-01-02T03:04:05.000Z',
              lastModifiedDateTime: '2021-02-03T04:05:06.000Z',
              checklistItems: [],
              linkedResources: [],
            },
          ],
        })
      }
      if (url.endsWith('/v1/integrations/microsoft-todo/repair-timestamps'))
        throw new DOMException('请求超时中断', 'AbortError')
      return Response.json({}, { status: 404 })
    }) as typeof fetch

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

    const container = document.createElement('div')
    document.body.appendChild(container)
    const app = createApp(MicrosoftImportCallbackView)
    app.use(router)
    app.mount(container)

    try {
      let confirmButton: HTMLButtonElement | undefined
      for (let i = 0; i < 60; i++) {
        confirmButton = Array.from(container.querySelectorAll('footer button')).find(
          btn => btn.textContent?.includes('无损补齐'),
        ) as HTMLButtonElement | undefined
        if (confirmButton)
          break
        await new Promise(resolve => setTimeout(resolve, 15))
      }
      expect(confirmButton, container.textContent ?? '').toBeTruthy()
      confirmButton!.click()

      let errEl: Element | null = null
      for (let i = 0; i < 60; i++) {
        errEl = container.querySelector('[data-testid="ms_import.timestamp_repair_error"]')
        if (errEl)
          break
        await new Promise(resolve => setTimeout(resolve, 15))
      }
      expect(errEl, container.textContent ?? '').not.toBeNull()
      expect(errEl!.textContent).toContain('请求超时中断')
      expect(container.textContent).toContain('搬家已完成')
      expect(getMsConnectionMetadata(targetUid).lastSyncSummary?.cloudSynced).toBe(false)
    }
    finally {
      globalThis.fetch = originalFetch
      app.unmount()
      container.remove()
      window.history.replaceState({}, '', '/')
    }
  })

  it('marks cloudSynced=false and surfaces error when repair-only import is skipped due to reauth_required', async () => {
    const targetUid = 'uid-repair-reauth'
    sharedTokenManager.setSession(targetUid, {
      access_token: 'yunle-at-repair-reauth',
      refresh_token: 'yunle-rt-repair-reauth',
      token_type: 'Bearer',
      expires_in: 300,
    }, null)
    const { useAuth } = await import('@/features/auth')
    const pinnedSessionId = useAuth().sessionId.value!

    const listId = await uuidv5(MS_TODO_UUID_NAMESPACE, 'ms-todo:list:ms-list-reauth')
    const taskId = await uuidv5(MS_TODO_UUID_NAMESPACE, 'ms-todo:task:ms-task-reauth')
    const storage = createMemoryStorage()
    await storage.putRecords(targetUid, [
      {
        id: listId,
        kind: 'list',
        version: 1,
        value: { title: 'Reauth 清单' },
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        deletedAt: null,
      },
      {
        id: taskId,
        kind: 'task',
        version: 1,
        value: { title: 'Reauth 任务', status: 'notStarted', listId },
        createdAt: null,
        updatedAt: '2026-12-01T00:00:00.000Z',
        deletedAt: null,
      },
    ])

    const apiClient = createTodoApiClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      tokenManager: sharedTokenManager,
      fetchImpl: async () => Response.json(
        { records: [], cursor: '1', hasMore: false },
        {
          headers: { 'Yunle-Todo-Subject': targetUid },
        },
      ),
    })
    const store = useTodoStore()
    store.configureDeps({
      storage,
      syncEngine: createSyncEngine({ storage, apiClient }),
      getAuthSnapshot: () => ({
        status: 'authenticated',
        uid: targetUid,
        sessionId: pinnedSessionId,
      }),
      isOnline: () => true,
    })

    savePendingMsImportFlow({
      state: 'repair-reauth-state',
      codeVerifier: 'verifier-reauth',
      redirectUri: 'http://localhost:5173/import/microsoft/callback',
      targetUid,
      targetSessionId: pinnedSessionId,
      createdAt: Date.now(),
      mode: 'preview',
      includeCompleted: false,
    }, window.sessionStorage)
    window.history.replaceState({}, '', '/import/microsoft/callback?code=ms-code-reauth&state=repair-reauth-state')

    let repairCalled = false
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/oauth2/v2.0/token')) {
        return Response.json({
          token_type: 'Bearer',
          access_token: 'ms-at-reauth-repair',
          expires_in: 3600,
        })
      }
      if (url === 'https://graph.microsoft.com/v1.0/me/todo/lists') {
        return Response.json({
          value: [
            { id: 'ms-list-reauth', displayName: 'Reauth 清单' },
          ],
        })
      }
      if (url.includes('/lists/ms-list-reauth/tasks')) {
        return Response.json({
          value: [
            {
              id: 'ms-task-reauth',
              title: 'Reauth 任务',
              status: 'notStarted',
              createdDateTime: '2021-01-02T03:04:05.000Z',
              lastModifiedDateTime: '2021-02-03T04:05:06.000Z',
              checklistItems: [],
              linkedResources: [],
            },
          ],
        })
      }
      if (url.endsWith('/v1/integrations/microsoft-todo/repair-timestamps')) {
        repairCalled = true
        return Response.json({
          repairedCount: 1,
          skippedCount: 0,
          repairedTaskIds: [taskId],
        })
      }
      return Response.json({}, { status: 404 })
    }) as typeof fetch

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

    const container = document.createElement('div')
    document.body.appendChild(container)
    const app = createApp(MicrosoftImportCallbackView)
    app.use(router)
    app.mount(container)

    try {
      let confirmButton: HTMLButtonElement | undefined
      for (let i = 0; i < 60; i++) {
        confirmButton = Array.from(container.querySelectorAll('footer button')).find(
          btn => btn.textContent?.includes('无损补齐'),
        ) as HTMLButtonElement | undefined
        if (confirmButton)
          break
        await new Promise(resolve => setTimeout(resolve, 15))
      }
      expect(confirmButton, container.textContent ?? '').toBeTruthy()
      sharedTokenManager.markReauthRequired(targetUid, pinnedSessionId)
      await nextTick()
      confirmButton!.click()

      let errEl: Element | null = null
      for (let i = 0; i < 60; i++) {
        errEl = container.querySelector('[data-testid="ms_import.timestamp_repair_error"]')
        if (errEl)
          break
        await new Promise(resolve => setTimeout(resolve, 15))
      }
      expect(repairCalled).toBe(false)
      expect(errEl, container.textContent ?? '').not.toBeNull()
      expect(errEl!.textContent).toContain('登录授权已过期')
      expect(container.textContent).toContain('搬家已完成')
      expect(getMsConnectionMetadata(targetUid).lastSyncSummary?.cloudSynced).toBe(false)
    }
    finally {
      globalThis.fetch = originalFetch
      app.unmount()
      container.remove()
      window.history.replaceState({}, '', '/')
    }
  })

  it('marks cloudSynced=false when attachment-only import succeeds but follow-up syncNow fails', async () => {
    const targetUid = 'uid-att-sync-fail'
    sharedTokenManager.setSession(targetUid, {
      access_token: 'yunle-at-att-sync',
      refresh_token: 'yunle-rt-att-sync',
      token_type: 'Bearer',
      expires_in: 300,
    }, null)
    const { useAuth } = await import('@/features/auth')
    const pinnedSessionId = useAuth().sessionId.value!

    const listId = await uuidv5(MS_TODO_UUID_NAMESPACE, 'ms-todo:list:ms-list-att')
    const taskId = await uuidv5(MS_TODO_UUID_NAMESPACE, 'ms-todo:task:ms-task-att')
    const storage = createMemoryStorage()
    await storage.putRecords(targetUid, [
      {
        id: listId,
        kind: 'list',
        version: 1,
        value: { title: '附件清单' },
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        deletedAt: null,
      },
      {
        id: taskId,
        kind: 'task',
        version: 1,
        value: { title: '附件任务', status: 'notStarted', listId },
        createdAt: '2021-01-02T03:04:05.000Z',
        updatedAt: '2021-02-03T04:05:06.000Z',
        deletedAt: null,
      },
    ])

    let failSyncAfterUpload = false
    const apiClient = createTodoApiClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      tokenManager: sharedTokenManager,
      fetchImpl: async () => {
        if (failSyncAfterUpload) {
          return Response.json(
            { error: 'temporarily_unavailable', message: 'sync down' },
            { status: 503 },
          )
        }
        return Response.json(
          { records: [], cursor: '1', hasMore: false },
          {
            headers: { 'Yunle-Todo-Subject': targetUid },
          },
        )
      },
    })
    const store = useTodoStore()
    store.configureDeps({
      storage,
      syncEngine: createSyncEngine({ storage, apiClient }),
      getAuthSnapshot: () => ({
        status: 'authenticated',
        uid: targetUid,
        sessionId: pinnedSessionId,
      }),
      isOnline: () => true,
    })

    savePendingMsImportFlow({
      state: 'att-sync-fail-state',
      codeVerifier: 'verifier-att',
      redirectUri: 'http://localhost:5173/import/microsoft/callback',
      targetUid,
      targetSessionId: pinnedSessionId,
      createdAt: Date.now(),
      mode: 'preview',
      includeCompleted: false,
    }, window.sessionStorage)
    window.history.replaceState({}, '', '/import/microsoft/callback?code=ms-code-att&state=att-sync-fail-state')

    let transferCalled = false
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/oauth2/v2.0/token')) {
        return Response.json({
          token_type: 'Bearer',
          access_token: 'ms-at-att',
          expires_in: 3600,
        })
      }
      if (url.endsWith('/v1/todos/entitlements')) {
        return Response.json({
          tier: 'member',
          membershipActive: true,
          membershipStatus: 'active',
          limits: { maxTasks: null },
          features: {
            microsoftManagedSync: true,
            microsoftAttachmentImport: true,
            dotAutoPush: true,
            dotManualPush: true,
            dotManualPushCooldownSeconds: 0,
          },
          usage: { activeTasks: 1, totalLiveTasks: 1, totalLiveLists: 1 },
          attachments: {
            enabled: true,
            maxUploadBytes: 10 * 1024 * 1024,
            maxPerTask: 20,
            quota: null,
          },
        }, {
          headers: { 'Yunle-Todo-Subject': targetUid },
        })
      }
      if (url === 'https://graph.microsoft.com/v1.0/me/todo/lists') {
        return Response.json({
          value: [
            { id: 'ms-list-att', displayName: '附件清单' },
          ],
        })
      }
      if (url.includes('/lists/ms-list-att/tasks')) {
        return Response.json({
          value: [
            {
              id: 'ms-task-att',
              title: '附件任务',
              status: 'notStarted',
              hasAttachments: true,
              createdDateTime: '2021-01-02T03:04:05.000Z',
              lastModifiedDateTime: '2021-02-03T04:05:06.000Z',
              checklistItems: [],
              linkedResources: [],
            },
          ],
        })
      }
      if (url.endsWith('/v1/integrations/microsoft-todo/transfer-attachments')) {
        transferCalled = true
        failSyncAfterUpload = true
        return Response.json(
          { importedCount: 1, skippedItems: [] },
          {
            headers: { 'Yunle-Todo-Subject': targetUid },
          },
        )
      }
      return Response.json({}, { status: 404 })
    }) as typeof fetch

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

    const container = document.createElement('div')
    document.body.appendChild(container)
    const app = createApp(MicrosoftImportCallbackView)
    app.use(router)
    app.mount(container)

    try {
      let confirmButton: HTMLButtonElement | undefined
      for (let i = 0; i < 60; i++) {
        confirmButton = Array.from(container.querySelectorAll('footer button')).find(
          btn => btn.textContent?.includes('补录图片附件'),
        ) as HTMLButtonElement | undefined
        if (confirmButton)
          break
        await new Promise(resolve => setTimeout(resolve, 15))
      }
      expect(confirmButton, container.textContent ?? '').toBeTruthy()
      confirmButton!.click()

      for (let i = 0; i < 60; i++) {
        if (container.textContent?.includes('搬家已完成'))
          break
        await new Promise(resolve => setTimeout(resolve, 15))
      }
      expect(transferCalled).toBe(true)
      expect(container.textContent).toContain('搬家已完成')
      expect(getMsConnectionMetadata(targetUid).lastSyncSummary?.importedAttachments).toBe(1)
      expect(getMsConnectionMetadata(targetUid).lastSyncSummary?.cloudSynced).toBe(false)
    }
    finally {
      globalThis.fetch = originalFetch
      app.unmount()
      container.remove()
      window.history.replaceState({}, '', '/')
    }
  })
})
