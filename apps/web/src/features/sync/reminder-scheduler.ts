import type { TodoDateTime, TodoTaskValue } from './types'
import { isReminderActive, parseReminderDate } from './reminder'

export interface ReminderTaskEntry {
  id: string
  value: Pick<TodoTaskValue, 'title' | 'status' | 'isReminderOn' | 'reminderDateTime'>
}

export type BrowserNotificationPermission = NotificationPermission | 'unsupported'

const MAX_TIMER_DELAY_MS = 3_600_000
const FIRE_GRACE_WINDOW_MS = 60_000

export function getNotificationPermission(): BrowserNotificationPermission {
  if (typeof window === 'undefined' || typeof Notification === 'undefined')
    return 'unsupported'
  return Notification.permission
}

export async function requestNotificationPermission(): Promise<BrowserNotificationPermission> {
  if (typeof window === 'undefined' || typeof Notification === 'undefined')
    return 'unsupported'
  if (Notification.permission === 'granted')
    return 'granted'
  try {
    return await Notification.requestPermission()
  }
  catch {
    return Notification.permission
  }
}

export function buildReminderOccurrenceKey(taskId: string, dt?: TodoDateTime): string | null {
  if (!dt?.dateTime)
    return null
  return `${taskId.toLowerCase()}:${dt.dateTime.trim()}:${dt.timeZone?.trim() ?? ''}`
}

export interface ReminderScheduler {
  reconcile: (tasks: ReminderTaskEntry[], nowMs?: number) => void
  dispose: () => void
}

export function createReminderScheduler(options: {
  onFire: (task: ReminderTaskEntry) => void
  now?: () => number
}): ReminderScheduler {
  const getNow = options.now ?? (() => Date.now())
  const firedKeys = new Set<string>()
  const armedKeys = new Set<string>()
  let timer: ReturnType<typeof setTimeout> | null = null
  let latestTasks: ReminderTaskEntry[] = []
  let disposed = false

  function clearTimer() {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  function scheduleNext(nowMs: number) {
    clearTimer()
    if (disposed)
      return

    let soonestDelayMs: number | null = null
    const dueNow: Array<{ task: ReminderTaskEntry, key: string }> = []
    const stillActiveKeys = new Set<string>()

    for (const task of latestTasks) {
      if (task.value.status === 'completed' || !isReminderActive(task.value))
        continue
      const fireDate = parseReminderDate(task.value.reminderDateTime)
      if (!fireDate)
        continue
      const key = buildReminderOccurrenceKey(task.id, task.value.reminderDateTime)
      if (!key || firedKeys.has(key))
        continue
      stillActiveKeys.add(key)

      const deltaMs = fireDate.getTime() - nowMs
      if (deltaMs <= 0 && (deltaMs >= -FIRE_GRACE_WINDOW_MS || armedKeys.has(key))) {
        dueNow.push({ task, key })
      }
      else if (deltaMs > 0) {
        armedKeys.add(key)
        if (soonestDelayMs === null || deltaMs < soonestDelayMs)
          soonestDelayMs = deltaMs
      }
    }

    for (const armed of [...armedKeys]) {
      if (!stillActiveKeys.has(armed))
        armedKeys.delete(armed)
    }

    for (const entry of dueNow) {
      firedKeys.add(entry.key)
      armedKeys.delete(entry.key)
      options.onFire(entry.task)
    }

    if (soonestDelayMs !== null && !disposed) {
      const waitMs = Math.min(Math.max(100, soonestDelayMs), MAX_TIMER_DELAY_MS)
      timer = setTimeout(() => {
        if (!disposed)
          scheduleNext(getNow())
      }, waitMs)
    }
  }

  return {
    reconcile(tasks: ReminderTaskEntry[], nowMs = getNow()) {
      if (disposed)
        return
      latestTasks = tasks
      scheduleNext(nowMs)
    },
    dispose() {
      disposed = true
      clearTimer()
      latestTasks = []
      firedKeys.clear()
      armedKeys.clear()
    },
  }
}
