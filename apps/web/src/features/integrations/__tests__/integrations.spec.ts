import type { TodoListItem, TodoTaskItem } from '@/features/todos/store'
import { describe, expect, it, vi } from 'vitest'
import { SubjectMismatchError } from '@/features/sync'
import { createIntegrationsApiClient } from '../api'
import { buildLocalDotCardPreview } from '../preview'

describe('integrations API client & local preview', () => {
  it('calls /v1/integrations endpoints, retries on 401, and checks Yunle-Todo-Subject', async () => {
    const getAccessToken = vi
      .fn()
      .mockResolvedValueOnce('expired-token')
      .mockResolvedValueOnce('fresh-token')
      .mockResolvedValueOnce('fresh-token')
      .mockResolvedValueOnce('fresh-token')

    const fetchMock = vi.fn<typeof fetch>()
      // 1st call: 401 -> forceRefresh retry -> 200
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        encryptionConfigured: true,
        providers: [
          {
            id: 'dot_text_api',
            displayName: 'Dot.',
            description: 'desc',
            requiresSecret: true,
          },
        ],
        integrations: [],
      }), {
        status: 200,
        headers: { 'Yunle-Todo-Subject': 'uid-1' },
      }))
      // 2nd call: upsert PUT
      .mockResolvedValueOnce(new Response(JSON.stringify({
        integration: {
          provider: 'dot_text_api',
          enabled: true,
          config: {
            deviceId: 'DEV1234',
            scope: 'today',
            maxItems: 5,
            taskType: 'loop',
            refreshNow: true,
            timeZone: 'Asia/Shanghai',
          },
          hasSecret: true,
          secretHint: '••••9999',
          lastPushedAt: null,
          lastError: null,
          updatedAt: '2026-12-07T08:00:00Z',
        },
      }), {
        status: 200,
        headers: { 'Yunle-Todo-Subject': 'uid-1' },
      }))
      // 3rd call: mismatched subject
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Yunle-Todo-Subject': 'uid-other' },
      }))

    const client = createIntegrationsApiClient({
      apiOrigin: 'https://todo-api.example',
      tokenManager: { getAccessToken },
      fetchImpl: fetchMock,
    })

    const listed = await client.list('uid-1', 'sess-1')
    expect(listed.encryptionConfigured).toBe(true)
    expect(getAccessToken).toHaveBeenNthCalledWith(2, {
      forceRefresh: true,
      expectedUid: 'uid-1',
      expectedSessionId: 'sess-1',
    })

    const saved = await client.upsert('dot_text_api', {
      enabled: true,
      secret: 'key-9999',
      config: {
        deviceId: 'DEV1234',
        taskType: 'loop',
        refreshNow: true,
        scope: 'today',
        maxItems: 5,
        timeZone: 'Asia/Shanghai',
      },
    }, 'uid-1', 'sess-1')
    expect(saved.integration.secretHint).toBe('••••9999')

    await expect(client.remove('dot_text_api', 'uid-1', 'sess-1')).rejects.toThrow(SubjectMismatchError)
  })

  it('builds consistent e-ink card preview for today, list, and empty states', () => {
    const listId = '11111111-1111-4111-8111-111111111111'
    const lists: TodoListItem[] = [
      {
        id: listId,
        version: 1,
        title: '采购清单',
        group: null,
        value: { title: '采购清单' },
        createdAt: null,
        updatedAt: '2026-12-07T01:00:00Z',
      },
    ]
    const tasks: TodoTaskItem[] = [
      {
        id: 't1',
        version: 1,
        value: {
          title: '买墨水屏支架',
          status: 'notStarted',
          importance: 'high',
          listId,
          dueDateTime: { dateTime: '2026-12-06T00:00:00Z' },
        },
        createdAt: null,
        updatedAt: '2026-12-07T02:00:00Z',
      },
      {
        id: 't2',
        version: 1,
        value: {
          title: '写周报',
          status: 'notStarted',
          myDayDate: '2026-12-07',
        },
        createdAt: null,
        updatedAt: '2026-12-07T03:00:00Z',
      },
      {
        id: 't3',
        version: 1,
        value: {
          title: '取快递',
          status: 'completed',
          myDayDate: '2026-12-07',
        },
        createdAt: null,
        updatedAt: '2026-12-07T04:00:00Z',
      },
    ]

    const now = new Date(2026, 11, 7, 14, 30)
    const todayPreview = buildLocalDotCardPreview({
      lists,
      tasks,
      todayKey: '2026-12-07',
      scope: 'today',
      maxItems: 1,
      now,
    })
    expect(todayPreview.title).toBe('我的一天 (2)')
    expect(todayPreview.message).toBe('★ 买墨水屏支架 [逾期]\n… 还有 1 项')
    expect(todayPreview.signature).toBe('云待办 · 1/3 · 14:30')

    const listPreview = buildLocalDotCardPreview({
      lists,
      tasks,
      todayKey: '2026-12-07',
      scope: 'list',
      listId,
      maxItems: 5,
      now,
    })
    expect(listPreview.title).toBe('采购清单 (1)')
    expect(listPreview.message).toBe('★ 买墨水屏支架 [逾期]')

    const emptyPreview = buildLocalDotCardPreview({
      lists: [],
      tasks: [],
      todayKey: '2026-12-07',
      scope: 'today',
      maxItems: 5,
      now,
    })
    expect(emptyPreview.title).toBe('我的一天 · 已清空')
    expect(emptyPreview.message).toBe('今日待办已全部完成')
    expect(emptyPreview.signature).toBe('云待办 · 14:30')
  })
})
