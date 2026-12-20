import type { ActiveNavTarget, SmartViewKey } from './store'

export type StartupViewOption = 'today' | 'last' | 'all' | 'inbox' | 'important' | 'planned'

export interface StartupViewOptionMeta {
  key: StartupViewOption
  label: string
}

export const STARTUP_VIEW_OPTIONS: ReadonlyArray<StartupViewOptionMeta> = [
  { key: 'today', label: '我的一天' },
  { key: 'last', label: '上次打开的视图' },
  { key: 'all', label: '全部待办' },
  { key: 'inbox', label: '收集箱' },
  { key: 'important', label: '重要' },
  { key: 'planned', label: '计划中' },
]

export const STARTUP_VIEW_STORAGE_KEY = 'yunle:todo:startup-view'
export const LAST_VIEW_STORAGE_PREFIX = 'yunle:todo:last-view:'

const VALID_STARTUP_OPTIONS = new Set<StartupViewOption>([
  'today',
  'last',
  'all',
  'inbox',
  'important',
  'planned',
])

const VALID_SMART_VIEW_KEYS = new Set<SmartViewKey>([
  'today',
  'important',
  'planned',
  'inbox',
  'all',
  'completed',
])

export interface StorageLike {
  getItem: (key: string) => string | null
  setItem: (key: string, value: string) => void
}

function getDefaultStorage(): StorageLike | null {
  if (typeof window === 'undefined')
    return null
  try {
    return window.localStorage
  }
  catch {
    return null
  }
}

export function parseStartupViewOption(raw: unknown): StartupViewOption {
  if (typeof raw === 'string' && VALID_STARTUP_OPTIONS.has(raw as StartupViewOption))
    return raw as StartupViewOption
  return 'today'
}

export function serializeNavTarget(nav: ActiveNavTarget): string {
  if (nav.type === 'smart')
    return `smart:${nav.key}`
  if (nav.type === 'list')
    return `list:${nav.listId}`
  return `shared:${nav.listId}`
}

export function parseStoredNavTarget(raw: string | null | undefined): ActiveNavTarget | null {
  if (typeof raw !== 'string')
    return null
  const trimmed = raw.trim()
  if (!trimmed)
    return null
  if (trimmed.startsWith('smart:')) {
    const key = trimmed.slice('smart:'.length)
    if (VALID_SMART_VIEW_KEYS.has(key as SmartViewKey))
      return { type: 'smart', key: key as SmartViewKey }
    return null
  }
  if (trimmed.startsWith('list:')) {
    const listId = trimmed.slice('list:'.length).trim()
    return listId
      ? { type: 'list', listId }
      : null
  }
  if (trimmed.startsWith('shared:')) {
    const listId = trimmed.slice('shared:'.length).trim()
    return listId
      ? { type: 'shared', listId }
      : null
  }
  return null
}

export function loadStartupViewOption(storage: StorageLike | null = getDefaultStorage()): StartupViewOption {
  if (!storage)
    return 'today'
  try {
    return parseStartupViewOption(storage.getItem(STARTUP_VIEW_STORAGE_KEY))
  }
  catch {
    return 'today'
  }
}

export function saveStartupViewOption(
  option: StartupViewOption,
  storage: StorageLike | null = getDefaultStorage(),
): void {
  if (!storage)
    return
  try {
    storage.setItem(STARTUP_VIEW_STORAGE_KEY, option)
  }
  catch {
    // Ignore quota / restricted storage errors
  }
}

export function loadLastNavTarget(
  scopeKey: string,
  storage: StorageLike | null = getDefaultStorage(),
): ActiveNavTarget | null {
  if (!storage || !scopeKey)
    return null
  try {
    return parseStoredNavTarget(storage.getItem(`${LAST_VIEW_STORAGE_PREFIX}${scopeKey}`))
  }
  catch {
    return null
  }
}

export function saveLastNavTarget(
  scopeKey: string,
  nav: ActiveNavTarget,
  storage: StorageLike | null = getDefaultStorage(),
): void {
  if (!storage || !scopeKey)
    return
  try {
    storage.setItem(`${LAST_VIEW_STORAGE_PREFIX}${scopeKey}`, serializeNavTarget(nav))
  }
  catch {
    // Ignore quota / restricted storage errors
  }
}

export function resolveStartupNav(params: {
  option: StartupViewOption
  lastNav: ActiveNavTarget | null
  validListIds: ReadonlySet<string>
  isAuthenticated: boolean
}): { nav: ActiveNavTarget, pendingSharedListId: string | null } {
  const { option, lastNav, validListIds, isAuthenticated } = params
  if (option !== 'last') {
    return {
      nav: { type: 'smart', key: option },
      pendingSharedListId: null,
    }
  }
  if (!lastNav) {
    return {
      nav: { type: 'smart', key: 'today' },
      pendingSharedListId: null,
    }
  }
  if (lastNav.type === 'smart') {
    return {
      nav: lastNav,
      pendingSharedListId: null,
    }
  }
  if (lastNav.type === 'list') {
    return {
      nav: validListIds.has(lastNav.listId)
        ? lastNav
        : { type: 'smart', key: 'today' },
      pendingSharedListId: null,
    }
  }
  if (isAuthenticated && lastNav.listId) {
    return {
      nav: { type: 'smart', key: 'today' },
      pendingSharedListId: lastNav.listId,
    }
  }
  return {
    nav: { type: 'smart', key: 'today' },
    pendingSharedListId: null,
  }
}
