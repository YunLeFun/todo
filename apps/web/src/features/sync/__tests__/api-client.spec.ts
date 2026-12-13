import { describe, expect, it, vi } from 'vitest'
import { createTodoApiClient } from '../api-client'

describe('createTodoApiClient network retries', () => {
  it('retries transient network errors on idempotent sync and mutation requests', async () => {
    let syncCalls = 0
    let mutationCalls = 0
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/v1/todos/sync')) {
        syncCalls += 1
        if (syncCalls === 1)
          throw new TypeError('Failed to fetch')
        return new Response(JSON.stringify({ records: [], cursor: '1', hasMore: false }), {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Yunle-Todo-Subject': 'u-web-retry',
          },
        })
      }
      mutationCalls += 1
      if (mutationCalls === 1)
        throw new TypeError('Load failed')
      return new Response(JSON.stringify({
        record: {
          id: 't1',
          kind: 'task',
          version: 1,
          value: { title: '重试恢复', status: 'notStarted' },
          updatedAt: '2026-12-13T12:00:00Z',
          deletedAt: null,
        },
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }) as unknown as typeof fetch

    const client = createTodoApiClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      tokenManager: {
        getAccessToken: async () => 'tok',
      },
      fetchImpl,
      retryDelaysMs: [1],
    })

    const page = await client.sync('0', 100, 'u-web-retry')
    expect(page.cursor).toBe('1')
    expect(syncCalls).toBe(2)

    const mutated = await client.applyMutation({
      uid: 'u-web-retry',
      mutationId: 'm-1',
      id: 't1',
      kind: 'task',
      version: 0,
      value: { title: '重试恢复', status: 'notStarted' },
      createdAt: 1,
      attempts: 0,
    })
    expect(mutated.record.version).toBe(1)
    expect(mutationCalls).toBe(2)
  })

  it('does not retry AbortError or non-idempotent presignAttachment', async () => {
    let abortCalls = 0
    const abortClient = createTodoApiClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      tokenManager: {
        getAccessToken: async () => 'tok',
      },
      fetchImpl: (async () => {
        abortCalls += 1
        throw new DOMException('Aborted', 'AbortError')
      }) as unknown as typeof fetch,
      retryDelaysMs: [1, 1],
    })

    await expect(abortClient.sync('0', 100, 'u-1')).rejects.toMatchObject({ name: 'AbortError' })
    expect(abortCalls).toBe(1)

    let presignCalls = 0
    const presignClient = createTodoApiClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      tokenManager: {
        getAccessToken: async () => 'tok',
      },
      fetchImpl: (async () => {
        presignCalls += 1
        throw new TypeError('network error')
      }) as unknown as typeof fetch,
      retryDelaysMs: [1, 1],
    })

    await expect(presignClient.presignAttachment('t1', {
      mutationId: 'm-presign-1',
      filename: 'a.txt',
      contentType: 'text/plain',
      size: 10,
      sha256: '0'.repeat(64),
    }, 'u-1')).rejects.toThrow('network error')
    expect(presignCalls).toBe(1)
  })
})
