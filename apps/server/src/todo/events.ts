export interface TodoChangeEvent {
  type: 'todos_changed'
  uid: string
  reason: 'mutation' | 'import'
  timestamp: string
}

export type TodoEventListener = (event: TodoChangeEvent) => void

export interface TodoEventHub {
  subscribe: (uid: string, listener: TodoEventListener) => () => void
  publish: (uid: string, reason: TodoChangeEvent['reason']) => void
}

/**
 * Create a lightweight per-UID in-memory pub/sub hub for foreground SSE change notifications.
 */
export function createTodoEventHub(): TodoEventHub {
  const listenersByUid = new Map<string, Set<TodoEventListener>>()

  function subscribe(uid: string, listener: TodoEventListener): () => void {
    let set = listenersByUid.get(uid)
    if (!set) {
      set = new Set()
      listenersByUid.set(uid, set)
    }
    set.add(listener)

    return () => {
      const current = listenersByUid.get(uid)
      if (!current)
        return
      current.delete(listener)
      if (current.size === 0)
        listenersByUid.delete(uid)
    }
  }

  function publish(uid: string, reason: TodoChangeEvent['reason']): void {
    const current = listenersByUid.get(uid)
    if (!current || current.size === 0)
      return
    const event: TodoChangeEvent = {
      type: 'todos_changed',
      uid,
      reason,
      timestamp: new Date().toISOString(),
    }
    for (const listener of [...current]) {
      try {
        listener(event)
      }
      catch {
        // Isolate subscriber errors from mutation/import writers.
      }
    }
  }

  return {
    subscribe,
    publish,
  }
}
