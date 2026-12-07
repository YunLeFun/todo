import { describe, expect, it, vi } from 'vitest'
import { createTodoRealtimeClient } from '../realtime-events'

describe('createTodoRealtimeClient', () => {
  it('connects with Bearer Authorization header and debounces todos_changed callbacks', async () => {
    const encoder = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('event: connected\ndata: {"uid":"u1"}\n\n'))
        controller.enqueue(encoder.encode('event: todos_changed\ndata: {"uid":"u1"}\n\n'))
        controller.enqueue(encoder.encode('event: todos_changed\ndata: {"uid":"u1"}\n\n'))
        setTimeout(() => {
          controller.close()
        }, 50)
      },
    })

    const fetchSpy = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(stream, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    }))
    const onChanged = vi.fn()

    const client = createTodoRealtimeClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      getAccessToken: async () => 'token-secret-value-123',
      onTodosChanged: onChanged,
      fetchImpl: fetchSpy,
      debounceMs: 10,
      retryDelaysMs: [500],
    })

    client.start()
    await new Promise(resolve => setTimeout(resolve, 40))
    client.stop()

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const [url, init] = fetchSpy.mock.calls[0]!
    expect(url).toBe('https://todo-api.yunle.fun/v1/todos/events')
    expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer token-secret-value-123')
    expect(init?.credentials).toBe('omit')
    expect(onChanged).toHaveBeenCalledTimes(1)
  })

  it('stops cleanly on 404 or 401 without infinite retry', async () => {
    const fetchSpy = vi.fn<typeof fetch>().mockResolvedValue(new Response('not found', { status: 404 }))
    const onChanged = vi.fn()

    const client = createTodoRealtimeClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      getAccessToken: async () => 'token-secret-value-123',
      onTodosChanged: onChanged,
      fetchImpl: fetchSpy,
      retryDelaysMs: [10],
    })

    client.start()
    await new Promise(resolve => setTimeout(resolve, 45))
    client.stop()

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(onChanged).not.toHaveBeenCalled()
  })

  it('aborts an in-flight request when stop is called', async () => {
    let aborted = false
    const fetchSpy = vi.fn<typeof fetch>((_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        aborted = true
        reject(new DOMException('Aborted', 'AbortError'))
      })
    }))

    const client = createTodoRealtimeClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      getAccessToken: async () => 'token-secret-value-123',
      onTodosChanged: vi.fn(),
      fetchImpl: fetchSpy,
    })

    client.start()
    await new Promise(resolve => setTimeout(resolve, 10))
    client.stop()
    await new Promise(resolve => setTimeout(resolve, 10))

    expect(aborted).toBe(true)
  })
})
