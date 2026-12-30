import type { SidebarOrder } from './sidebar-order'
import type { LocalListGroup } from '@/features/sync'
import { normalizeSidebarOrder } from './sidebar-order'

const GROUP_STORAGE_PREFIX = 'yunlefun-todo:groups:'

export interface OrderMeta { revision?: number, token?: string, moved?: string[] }
export interface GroupStorage {
  loadMeta: (uid: string) => OrderMeta
  loadOrder: (uid: string) => SidebarOrder
  saveOrder: (uid: string, order: SidebarOrder, meta?: OrderMeta) => void
  loadGroups: (uid: string) => LocalListGroup[]
  saveGroups: (uid: string, groups: LocalListGroup[]) => void
  updateGroups: (uid: string, updater: (current: LocalListGroup[]) => LocalListGroup[]) => LocalListGroup[]
  subscribe?: (listener: (uid: string) => void) => () => void
}

function isValidCodePointLength(value: string, min: number, max: number): boolean {
  const len = [...value].length
  return len >= min && len <= max
}

export function normalizeLocalGroups(raw: unknown): LocalListGroup[] {
  if (!Array.isArray(raw))
    return []

  const seen = new Set<string>()
  const normalized: LocalListGroup[] = []

  for (let index = 0; index < raw.length; index++) {
    const item = raw[index] as Partial<LocalListGroup> | null | undefined
    if (!item || typeof item !== 'object')
      continue
    if (typeof item.id !== 'string' || typeof item.name !== 'string')
      continue

    const id = item.id.trim()
    const name = item.name.trim()
    if (!isValidCodePointLength(id, 1, 128) || !isValidCodePointLength(name, 1, 512))
      continue
    if (seen.has(id))
      continue
    seen.add(id)

    normalized.push({
      id,
      name,
      order: typeof item.order === 'number' && Number.isFinite(item.order)
        ? item.order
        : index,
      isExpanded: typeof item.isExpanded === 'boolean'
        ? item.isExpanded
        : true,
      ...(item.synced === true
        ? { synced: true }
        : {}),
    })
  }

  return normalized
    .sort((a, b) => a.order - b.order)
    .map((group, index) => ({
      ...group,
      order: index,
    }))
}

function cloneGroups(groups: LocalListGroup[]): LocalListGroup[] {
  return groups.map(group => ({ ...group }))
}

/**
 * Create a per-UID localStorage-backed GroupStorage with safe in-memory fallback.
 */
export function createLocalGroupStorage(storagePrefix: string = GROUP_STORAGE_PREFIX): GroupStorage {
  const memoryFallback = new Map<string, LocalListGroup[]>()
  const orderPrefix = `sidebar-order:${storagePrefix}`
  const memoryOrders = new Map<string, SidebarOrder>()
  const memoryMeta = new Map<string, OrderMeta>()
  function loadMeta(uid: string): OrderMeta {
    try {
      return memoryMeta.get(uid) ?? JSON.parse(window.localStorage.getItem(orderPrefix + uid) ?? '{}')._sync ?? {}
    }
    catch { return {} }
  }

  function loadOrder(uid: string): SidebarOrder {
    const fallback = memoryOrders.get(uid)
    if (fallback)
      return fallback
    try {
      const raw = window.localStorage.getItem(orderPrefix + uid)
      if (raw)
        return normalizeSidebarOrder(JSON.parse(raw))
    }
    catch {
      // Private browsing can disable localStorage.
    }
    return {}
  }

  function saveOrder(uid: string, order: SidebarOrder, meta: OrderMeta = {}) {
    try {
      window.localStorage.setItem(orderPrefix + uid, JSON.stringify({ ...order, _sync: meta }))
      memoryMeta.delete(uid)
      memoryOrders.delete(uid)
    }
    catch {
      memoryOrders.set(uid, order)
      memoryMeta.set(uid, meta)
    }
  }

  function storageKey(uid: string): string {
    return `${storagePrefix}${uid}`
  }

  function loadGroups(uid: string): LocalListGroup[] {
    try {
      const raw = window.localStorage.getItem(storageKey(uid))
      if (!raw) {
        const fallback = memoryFallback.get(uid)
        return fallback
          ? cloneGroups(fallback)
          : []
      }
      const parsed = JSON.parse(raw) as unknown
      const normalized = normalizeLocalGroups(parsed)
      memoryFallback.set(uid, cloneGroups(normalized))
      return normalized
    }
    catch {
      const fallback = memoryFallback.get(uid)
      return fallback
        ? cloneGroups(fallback)
        : []
    }
  }

  function saveGroups(uid: string, groups: LocalListGroup[]) {
    const normalized = normalizeLocalGroups(groups)
    memoryFallback.set(uid, cloneGroups(normalized))
    try {
      window.localStorage.setItem(storageKey(uid), JSON.stringify(normalized))
    }
    catch {
      // Ignore quota or private-browsing storage errors; in-memory fallback stays active.
    }
  }

  function updateGroups(
    uid: string,
    updater: (current: LocalListGroup[]) => LocalListGroup[],
  ): LocalListGroup[] {
    const current = loadGroups(uid)
    const next = normalizeLocalGroups(updater(cloneGroups(current)))
    saveGroups(uid, next)
    return cloneGroups(next)
  }

  function subscribe(listener: (uid: string) => void): () => void {
    if (typeof window === 'undefined')
      return () => {}

    const onStorage = (event: StorageEvent) => {
      if (event.storageArea !== window.localStorage || !event.key)
        return
      if (event.key.startsWith(orderPrefix)) {
        const uid = event.key.slice(orderPrefix.length)
        memoryOrders.delete(uid)
        memoryMeta.delete(uid)
        listener(uid)
        return
      }
      if (!event.key.startsWith(storagePrefix))
        return
      const uid = event.key.slice(storagePrefix.length)
      if (uid)
        listener(uid)
    }

    window.addEventListener('storage', onStorage)
    return () => {
      window.removeEventListener('storage', onStorage)
    }
  }

  return {
    loadMeta,
    loadOrder,
    saveOrder,
    loadGroups,
    saveGroups,
    updateGroups,
    subscribe,
  }
}

/**
 * Create an in-memory GroupStorage for unit tests or SSR environments.
 */
export function createMemoryGroupStorage(): GroupStorage {
  const byUid = new Map<string, LocalListGroup[]>()
  const orders = new Map<string, SidebarOrder>()
  const metadata = new Map<string, OrderMeta>()

  function loadGroups(uid: string): LocalListGroup[] {
    return cloneGroups(byUid.get(uid) ?? [])
  }

  function saveGroups(uid: string, groups: LocalListGroup[]) {
    byUid.set(uid, normalizeLocalGroups(groups))
  }

  function updateGroups(
    uid: string,
    updater: (current: LocalListGroup[]) => LocalListGroup[],
  ): LocalListGroup[] {
    const current = loadGroups(uid)
    const next = normalizeLocalGroups(updater(cloneGroups(current)))
    saveGroups(uid, next)
    return cloneGroups(next)
  }

  return {
    loadOrder: uid => normalizeSidebarOrder(orders.get(uid)),
    loadMeta: uid => metadata.get(uid) ?? {},
    saveOrder: (uid, order, meta = {}) => {
      orders.set(uid, normalizeSidebarOrder(order))
      metadata.set(uid, meta)
    },
    loadGroups,
    saveGroups,
    updateGroups,
  }
}

/**
 * Resolve localStorage-backed GroupStorage in browsers with an in-memory fallback.
 */
export function createDefaultGroupStorage(storagePrefix: string = GROUP_STORAGE_PREFIX): GroupStorage {
  if (typeof window !== 'undefined' && typeof window.localStorage !== 'undefined')
    return createLocalGroupStorage(storagePrefix)
  return createMemoryGroupStorage()
}
