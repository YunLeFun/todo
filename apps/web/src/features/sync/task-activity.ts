import type { TodoRecord, TodoTaskValue } from './types'

// Match the server's content fields even if another client reordered JSON keys.
function activityFields(task: TodoTaskValue) {
  const body = typeof task.body === 'string'
    ? { content: task.body, contentType: 'text' }
    : task.body
  return JSON.stringify([
    task.title,
    task.status,
    task.importance ?? 'normal',
    body?.contentType ?? 'text',
    body?.content ?? '',
    task.checklistItems ?? [],
    task.linkedResources ?? [],
    task.attachments ?? [],
  ], (_, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value))
      return value
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
  })
}

export function importedActivity(raw: string, createdAt: string | null | undefined, updatedAt: string): string {
  const ms = Date.parse(raw)
  if (!Number.isFinite(ms) || ms > Date.parse(updatedAt))
    return updatedAt
  return createdAt && ms < Date.parse(createdAt)
    ? createdAt
    : raw
}

// New tasks use updatedAt as the fallback. Freeze the previous value before
// an organizational write so the offline list does not jump pending a sync.
export function optimisticActivity(previous: TodoRecord | null | undefined, next: TodoRecord['value'], now: string) {
  if (previous?.kind !== 'task' || !previous.value || !next)
    return {}
  const unchanged = activityFields(previous.value as TodoTaskValue) === activityFields(next as TodoTaskValue)
  return {
    lastActivityAt: unchanged
      ? previous.lastActivityAt ?? previous.updatedAt
      : now,
  }
}
