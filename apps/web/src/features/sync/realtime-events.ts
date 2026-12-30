export interface TodoRealtimeClientOptions {
  apiOrigin: string
  getAccessToken: () => Promise<string | null>
  onSidebarChanged?: (revision: number) => void
  onTodosChanged: () => void
  onSharedListsChanged?: () => void
  fetchImpl?: typeof fetch
  debounceMs?: number
  retryDelaysMs?: number[]
}

export interface TodoRealtimeClient {
  start: () => void
  stop: () => void
  setActive: (active: boolean) => void
}

const DEFAULT_RETRY_DELAYS_MS = [2000, 4000, 8000, 16000, 30000]
const NON_RETRIABLE_STATUSES = new Set([401, 403, 404, 405, 501])

/**
 * Authenticated fetch-based SSE subscriber for `/v1/todos/events`.
 * Sends the Bearer token in the `Authorization` header (never query strings) and degrades gracefully.
 */
export function createTodoRealtimeClient(options: TodoRealtimeClientOptions): TodoRealtimeClient {
  const apiOrigin = options.apiOrigin.trim().replace(/\/+$/, '')
  const fetchImpl = options.fetchImpl ?? fetch
  const debounceMs = options.debounceMs ?? 250
  const retryDelays = options.retryDelaysMs?.length ? options.retryDelaysMs : DEFAULT_RETRY_DELAYS_MS

  let active = false
  let generation = 0
  let abortController: AbortController | null = null
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let notifyTimer: ReturnType<typeof setTimeout> | null = null
  let sharedNotifyTimer: ReturnType<typeof setTimeout> | null = null

  function clearTimers(): void {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    if (notifyTimer !== null) {
      clearTimeout(notifyTimer)
      notifyTimer = null
    }
    if (sharedNotifyTimer !== null) {
      clearTimeout(sharedNotifyTimer)
      sharedNotifyTimer = null
    }
  }

  function scheduleNotify(): void {
    if (notifyTimer !== null)
      return
    notifyTimer = setTimeout(() => {
      notifyTimer = null
      if (active)
        options.onTodosChanged()
    }, debounceMs)
  }

  function scheduleSharedNotify(): void {
    if (!options.onSharedListsChanged || sharedNotifyTimer !== null)
      return
    sharedNotifyTimer = setTimeout(() => {
      sharedNotifyTimer = null
      if (active)
        options.onSharedListsChanged?.()
    }, debounceMs)
  }

  function abortCurrentConnection(): void {
    clearTimers()
    if (abortController) {
      abortController.abort()
      abortController = null
    }
  }

  async function runLoop(loopGeneration: number): Promise<void> {
    let attempt = 0

    const isRunning = () => active && loopGeneration === generation
    const waitRetry = (delayMs: number) => new Promise<void>((resolve) => {
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null
        resolve()
      }, delayMs)
    })

    while (isRunning()) {
      let token: string | null = null
      try {
        token = await options.getAccessToken()
      }
      catch {
        token = null
      }
      if (!active || loopGeneration !== generation)
        return
      if (!token)
        return

      const controller = new AbortController()
      abortController = controller
      let receivedConnected = false

      try {
        const response = await fetchImpl(`${apiOrigin}/v1/todos/events`, {
          method: 'GET',
          credentials: 'omit',
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'text/event-stream',
          },
          signal: controller.signal,
        })

        if (!active || loopGeneration !== generation)
          return

        if (NON_RETRIABLE_STATUSES.has(response.status)) {
          active = false
          return
        }

        if (!response.ok || !response.body)
          throw new Error(`SSE HTTP ${response.status}`)

        const reader = response.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''

        while (isRunning()) {
          const { done, value } = await reader.read()
          if (done)
            break
          buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n')

          let sepIndex = buffer.indexOf('\n\n')
          while (sepIndex !== -1) {
            const rawBlock = buffer.slice(0, sepIndex)
            buffer = buffer.slice(sepIndex + 2)
            sepIndex = buffer.indexOf('\n\n')

            let eventName = 'message'
            for (const line of rawBlock.split('\n')) {
              if (!line || line.startsWith(':'))
                continue
              if (line.startsWith('event:'))
                eventName = line.slice('event:'.length).trim()
            }

            if (eventName === 'connected') {
              receivedConnected = true
              attempt = 0
            }
            else if (eventName === 'sidebar_changed') {
              const data = rawBlock.split('\n').find(line => line.startsWith('data:'))?.slice(5)
              if (data) {
                try {
                  const revision = JSON.parse(data).sidebarRevision
                  if (Number.isSafeInteger(revision))
                    options.onSidebarChanged?.(revision)
                }
                catch { /* Ignore malformed event frames. */ }
              }
            }
            else if (eventName === 'todos_changed') {
              scheduleNotify()
            }
            else if (eventName === 'shared_lists_changed') {
              scheduleSharedNotify()
            }
          }
        }
      }
      catch {
        if (!active || loopGeneration !== generation || controller.signal.aborted)
          return
      }
      finally {
        if (abortController === controller)
          abortController = null
      }

      if (!active || loopGeneration !== generation)
        return

      if (receivedConnected)
        attempt = 0
      const delay = retryDelays[Math.min(attempt, retryDelays.length - 1)]
      attempt += 1
      await waitRetry(delay)
    }
  }

  function start(): void {
    if (active)
      return
    active = true
    generation += 1
    void runLoop(generation)
  }

  function stop(): void {
    if (!active && !abortController && reconnectTimer === null && notifyTimer === null && sharedNotifyTimer === null)
      return
    active = false
    generation += 1
    abortCurrentConnection()
  }

  function setActive(nextActive: boolean): void {
    if (nextActive)
      start()
    else
      stop()
  }

  return {
    start,
    stop,
    setActive,
  }
}
