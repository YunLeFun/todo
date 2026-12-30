export interface TodoChangeEvent {
  type: 'todos_changed' | 'shared_lists_changed'
  uid: string
  reason: 'mutation' | 'import' | 'cleanup' | 'shared_list_changed'
  sidebarRevision?: number
  timestamp: string
}

export type TodoEventListener = (event: TodoChangeEvent) => void

export interface TodoEventHub {
  subscribe: (uid: string, listener: TodoEventListener) => () => void
  publish: (uid: string, reason: 'mutation' | 'import' | 'cleanup', sidebarRevision?: number) => void
  publishSharedChange: (uids: string[]) => void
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

  function emitToUid(uid: string, event: TodoChangeEvent): void {
    const current = listenersByUid.get(uid)
    if (!current || current.size === 0)
      return
    for (const listener of [...current]) {
      try {
        listener(event)
      }
      catch {
        // Isolate subscriber errors from mutation/import writers.
      }
    }
  }

  function publish(uid: string, reason: 'mutation' | 'import' | 'cleanup', sidebarRevision?: number): void {
    emitToUid(uid, {
      type: 'todos_changed',
      uid,
      reason,
      ...(sidebarRevision
        ? { sidebarRevision }
        : {}),
      timestamp: new Date().toISOString(),
    })
  }

  function publishSharedChange(uids: string[]): void {
    if (!uids.length)
      return
    const timestamp = new Date().toISOString()
    for (const uid of new Set(uids)) {
      emitToUid(uid, {
        type: 'shared_lists_changed',
        uid,
        reason: 'shared_list_changed',
        timestamp,
      })
    }
  }

  return {
    subscribe,
    publish,
    publishSharedChange,
  }
}
