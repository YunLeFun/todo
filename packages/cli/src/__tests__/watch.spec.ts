import type { CredentialStore, StoredSession, TodoStreamEvent } from '../types.js'
import { describe, expect, it, vi } from 'vitest'
import { runCli } from '../cli.js'
import { YunleTodoClient } from '../client.js'

const BASE_SESSION: StoredSession = {
  sessionId: 'sess-1',
  uid: 'user-1',
  issuer: 'https://auth.yunle.fun',
  authOrigin: 'https://auth.yunle.fun',
  apiOrigin: 'https://todo-api.yunle.fun',
  clientId: 'todo-cli',
  scope: 'openid offline_access todos:read todos:write',
  accessToken: 'token-1',
  refreshToken: 'refresh-1',
  expiresAt: Date.now() + 60 * 60 * 1000,
}

function sseResponse(chunks: string[], status = 200): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks)
        controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
  return new Response(stream, {
    status,
    headers: { 'Content-Type': 'text/event-stream' },
  })
}

function memoryStore(initial: StoredSession = BASE_SESSION): CredentialStore {
  let current: StoredSession | null = initial
  return {
    async get() {
      return current
    },
    async set(_key, value) {
      current = value
    },
    async delete() {
      current = null
    },
  }
}

describe('ylf-todo watch SSE stream', () => {
  it('parses fragmented SSE frames, ignores heartbeats, and preserves event types', async () => {
    const events: TodoStreamEvent[] = []
    const fetchImpl = vi.fn<typeof fetch>(async () => sseResponse([
      'event: connected\ndata: {"uid":"user-1","timestamp":"2026-12-25T10:00:00.000Z"}\n\n',
      ': heartbeat\n\nevent: todos_changed\ndata: {"type":"todos_changed",',
      '"reason":"mutation","timestamp":"2026-12-25T10:00:01.000Z"}\n\n',
      'event: shared_lists_changed\ndata: {"timestamp":"2026-12-25T10:00:02.000Z"}\n\n',
    ]))
    const client = new YunleTodoClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      getSession: async () => BASE_SESSION,
      fetchImpl,
    })

    await client.watchEvents({
      onEvent: event => events.push(event),
    })
    expect(events).toEqual([
      { type: 'connected', uid: 'user-1', timestamp: '2026-12-25T10:00:00.000Z' },
      { type: 'todos_changed', reason: 'mutation', timestamp: '2026-12-25T10:00:01.000Z' },
      { type: 'shared_lists_changed', timestamp: '2026-12-25T10:00:02.000Z' },
    ])
  })

  it('retries once with a refreshed token on HTTP 401', async () => {
    const getSession = vi.fn(async (opts?: { forceRefresh?: boolean }) => ({
      ...BASE_SESSION,
      accessToken: opts?.forceRefresh ? 'token-2' : 'token-1',
    }))
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 }))
      .mockResolvedValueOnce(sseResponse([
        'event: connected\ndata: {"uid":"user-1","timestamp":"2026-12-25T10:00:00.000Z"}\n\n',
      ]))

    const client = new YunleTodoClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      getSession,
      fetchImpl,
    })

    const received: TodoStreamEvent[] = []
    await client.watchEvents({
      onEvent: event => received.push(event),
    })
    expect(getSession).toHaveBeenCalledTimes(2)
    expect(getSession).toHaveBeenLastCalledWith({ forceRefresh: true, staleAccessToken: 'token-1' })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(received[0]?.type).toBe('connected')
  })

  it('outputs NDJSON and exits cleanly when invoked with watch --json --once', async () => {
    const lines: string[] = []
    const fetchImpl = vi.fn<typeof fetch>(async () => sseResponse([
      'event: connected\ndata: {"uid":"user-1","timestamp":"2026-12-25T10:00:00.000Z"}\n\n',
      'event: todos_changed\ndata: {"type":"todos_changed","reason":"mutation"}\n\n',
    ]))
    const exitCode = await runCli({
      argv: ['watch', '--json', '--once'],
      env: {},
      store: memoryStore(),
      fetchImpl,
      stdout: text => lines.push(text),
      stderr: () => {},
    })
    expect(exitCode).toBe(0)
    expect(lines).toHaveLength(1)
    expect(JSON.parse(lines[0])).toEqual({
      type: 'connected',
      uid: 'user-1',
      timestamp: '2026-12-25T10:00:00.000Z',
    })
  })
})
