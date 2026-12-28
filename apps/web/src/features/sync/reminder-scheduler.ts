import type { TodoDateTime, TodoTaskValue } from './types'
import { getEffectiveReminders, isReminderActive, parseReminderDate } from './reminder'

export interface ReminderTaskEntry {
  id: string
  value: Pick<TodoTaskValue, 'title' | 'status' | 'isReminderOn' | 'reminderDateTime' | 'additionalReminders'>
}

export type BrowserNotificationPermission = NotificationPermission | 'unsupported'

const MAX_TIMER_DELAY_MS = 3_600_000
const FIRE_GRACE_WINDOW_MS = 60_000
const FIRED_STORAGE_KEY = 'yunlefun.todo.fired-reminders.v1'
const FIRED_LOCK_NAME = 'yunlefun-todo-reminder-claim'
const FIRED_RETENTION_MS = 48 * 3_600_000
const MAX_STORED_FIRED_KEYS = 500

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

function readFiredStorage(storage: Storage | null, nowMs: number): Record<string, number> {
  if (!storage)
    return {}
  try {
    const raw = storage.getItem(FIRED_STORAGE_KEY)
    if (!raw)
      return {}
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object')
      return {}
    const pruned: Record<string, number> = {}
    const minTimestamp = nowMs - FIRED_RETENTION_MS
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'number' && Number.isFinite(value) && value >= minTimestamp)
        pruned[key] = value
    }
    return pruned
  }
  catch {
    return {}
  }
}

function writeFiredStorage(storage: Storage | null, entries: Record<string, number>): void {
  if (!storage)
    return
  try {
    const sorted = Object.entries(entries)
      .sort((a, b) => b[1] - a[1])
      .slice(0, MAX_STORED_FIRED_KEYS)
    const compact: Record<string, number> = {}
    for (const [key, value] of sorted)
      compact[key] = value
    storage.setItem(FIRED_STORAGE_KEY, JSON.stringify(compact))
  }
  catch {
    // Ignore storage quota/security errors.
  }
}

export function createReminderScheduler(options: {
  onFire: (task: ReminderTaskEntry) => void
  now?: () => number
  storage?: Storage | null
  locks?: Pick<LockManager, 'request'> | null
  scopeKey?: () => string
}): ReminderScheduler {
  const getNow = options.now ?? (() => Date.now())
  const storage = options.storage === undefined
    ? (typeof window !== 'undefined'
        ? window.localStorage
        : null)
    : options.storage
  const locks = options.locks === undefined
    ? (typeof navigator !== 'undefined' && navigator.locks
        ? navigator.locks
        : null)
    : options.locks
  const getScopeKey = options.scopeKey ?? (() => 'default')

  const firedKeys = new Set<string>()
  const armedKeys = new Set<string>()
  const claimingKeys = new Set<string>()
  let timer: ReturnType<typeof setTimeout> | null = null
  let latestTasks: ReminderTaskEntry[] = []
  let disposed = false

  function clearTimer() {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  function isAlreadyFiredInStorage(storageKey: string, nowMs: number): boolean {
    if (!storage)
      return false
    const entries = readFiredStorage(storage, nowMs)
    return typeof entries[storageKey] === 'number'
  }

  async function claimAndFire(task: ReminderTaskEntry, occKey: string, expectedScope: string, storageKey: string): Promise<void> {
    if (disposed || firedKeys.has(storageKey))
      return

    const findStillActiveTask = (): ReminderTaskEntry | null => {
      if (disposed || getScopeKey() !== expectedScope)
        return null
      for (const candidate of latestTasks) {
        if (candidate.id !== task.id)
          continue
        if (candidate.value.status === 'completed' || !isReminderActive(candidate.value))
          return null
        for (const rem of getEffectiveReminders(candidate.value)) {
          if (buildReminderOccurrenceKey(candidate.id, rem) === occKey)
            return candidate
        }
        return null
      }
      return null
    }

    let wonClaim = true
    let deliveryTask: ReminderTaskEntry | null = null
    try {
      const performLockedClaim = (): boolean => {
        const activeEntry = findStillActiveTask()
        if (!activeEntry)
          return false
        const nowMs = getNow()
        const entries = readFiredStorage(storage, nowMs)
        if (typeof entries[storageKey] === 'number')
          return false
        entries[storageKey] = nowMs
        writeFiredStorage(storage, entries)
        deliveryTask = activeEntry
        return true
      }

      if (storage) {
        wonClaim = locks
          ? await locks.request(FIRED_LOCK_NAME, performLockedClaim)
          : performLockedClaim()
      }
      else {
        deliveryTask = findStillActiveTask()
        wonClaim = deliveryTask !== null
      }
    }
    catch {
      deliveryTask = findStillActiveTask()
      wonClaim = deliveryTask !== null
    }
    finally {
      claimingKeys.delete(storageKey)
    }

    if (disposed || !wonClaim || !deliveryTask)
      return
    firedKeys.add(storageKey)
    options.onFire(deliveryTask)
  }

  function scheduleNext(nowMs: number) {
    clearTimer()
    if (disposed)
      return

    let soonestDelayMs: number | null = null
    const dueNow: Array<{ task: ReminderTaskEntry, occKey: string, expectedScope: string, storageKey: string }> = []
    const stillActiveKeys = new Set<string>()
    const expectedScope = getScopeKey()

    for (const task of latestTasks) {
      if (task.value.status === 'completed')
        continue
      const reminders = getEffectiveReminders(task.value)
      for (const rem of reminders) {
        const fireDate = parseReminderDate(rem)
        if (!fireDate)
          continue
        const occKey = buildReminderOccurrenceKey(task.id, rem)
        if (!occKey)
          continue
        const storageKey = `${expectedScope}|${occKey}`
        if (firedKeys.has(storageKey) || claimingKeys.has(storageKey))
          continue
        if (isAlreadyFiredInStorage(storageKey, nowMs)) {
          firedKeys.add(storageKey)
          continue
        }
        stillActiveKeys.add(occKey)

        const deltaMs = fireDate.getTime() - nowMs
        if (deltaMs <= 0 && (deltaMs >= -FIRE_GRACE_WINDOW_MS || armedKeys.has(occKey))) {
          dueNow.push({
            task,
            occKey,
            expectedScope,
            storageKey,
          })
        }
        else if (deltaMs > 0) {
          armedKeys.add(occKey)
          if (soonestDelayMs === null || deltaMs < soonestDelayMs)
            soonestDelayMs = deltaMs
        }
      }
    }

    for (const armed of [...armedKeys]) {
      if (!stillActiveKeys.has(armed))
        armedKeys.delete(armed)
    }

    for (const entry of dueNow) {
      armedKeys.delete(entry.occKey)
      if (!locks || !storage) {
        if (storage) {
          const claimNow = getNow()
          const entries = readFiredStorage(storage, claimNow)
          if (typeof entries[entry.storageKey] === 'number') {
            firedKeys.add(entry.storageKey)
            continue
          }
          entries[entry.storageKey] = claimNow
          writeFiredStorage(storage, entries)
        }
        firedKeys.add(entry.storageKey)
        options.onFire(entry.task)
      }
      else {
        claimingKeys.add(entry.storageKey)
        void claimAndFire(entry.task, entry.occKey, entry.expectedScope, entry.storageKey)
      }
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
      claimingKeys.clear()
    },
  }
}
