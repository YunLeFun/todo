import type { StorageLike } from '../startup-view'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it } from 'vitest'
import { createMemoryStorage, createSyncEngine, createTodoApiClient } from '@/features/sync'
import {
  loadLastNavTarget,
  loadStartupViewOption,
  parseStartupViewOption,
  parseStoredNavTarget,
  resolveStartupNav,
  saveLastNavTarget,
  saveStartupViewOption,
  serializeNavTarget,
  STARTUP_VIEW_STORAGE_KEY,
} from '../startup-view'
import { useTodoStore } from '../store'

function createMemStorage(): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>()
  return {
    data,
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value)
    },
  }
}

function createTestStore(auth: { status: 'guest' | 'authenticated' | 'reauth_required', uid: string | null }) {
  const storage = createMemoryStorage()
  const apiClient = createTodoApiClient({
    apiOrigin: 'https://todo-api.yunle.fun',
    tokenManager: {
      getAccessToken: async () => 'unused',
    },
    fetchImpl: async () => Response.json({ records: [], cursor: '0', hasMore: false }),
  })
  const syncEngine = createSyncEngine({ storage, apiClient })
  const store = useTodoStore()
  store.configureDeps({
    storage,
    syncEngine,
    getAuthSnapshot: () => auth,
  })
  return { store, storage }
}

describe('startup-view helpers', () => {
  it('parses startup view options with today fallback', () => {
    expect(parseStartupViewOption('today')).toBe('today')
    expect(parseStartupViewOption('last')).toBe('last')
    expect(parseStartupViewOption('all')).toBe('all')
    expect(parseStartupViewOption('inbox')).toBe('inbox')
    expect(parseStartupViewOption('important')).toBe('important')
    expect(parseStartupViewOption('planned')).toBe('planned')
    expect(parseStartupViewOption('overview')).toBe('today')
    expect(parseStartupViewOption('unknown')).toBe('today')
    expect(parseStartupViewOption(null)).toBe('today')
  })

  it('serializes and parses nav targets safely', () => {
    expect(serializeNavTarget({ type: 'smart', key: 'inbox' })).toBe('smart:inbox')
    expect(serializeNavTarget({ type: 'list', listId: 'list-1' })).toBe('list:list-1')
    expect(serializeNavTarget({ type: 'shared', listId: 'shared-1' })).toBe('shared:shared-1')

    expect(parseStoredNavTarget('smart:completed')).toEqual({ type: 'smart', key: 'completed' })
    expect(parseStoredNavTarget('smart:bad')).toBeNull()
    expect(parseStoredNavTarget('list:list-1')).toEqual({ type: 'list', listId: 'list-1' })
    expect(parseStoredNavTarget('list:   ')).toBeNull()
    expect(parseStoredNavTarget('shared:shared-1')).toEqual({ type: 'shared', listId: 'shared-1' })
    expect(parseStoredNavTarget('shared:')).toBeNull()
    expect(parseStoredNavTarget('')).toBeNull()
  })

  it('saves and loads startup preference and per-scope last nav', () => {
    const storage = createMemStorage()
    expect(loadStartupViewOption(storage)).toBe('today')

    saveStartupViewOption('last', storage)
    expect(loadStartupViewOption(storage)).toBe('last')

    saveLastNavTarget(':official:uid-a', { type: 'list', listId: 'work' }, storage)
    expect(loadLastNavTarget(':official:uid-a', storage)).toEqual({ type: 'list', listId: 'work' })
    expect(loadLastNavTarget(':official:uid-b', storage)).toBeNull()
  })

  it('resolves fixed options and safe fallbacks for last view', () => {
    const validLists = new Set(['work'])
    expect(resolveStartupNav({
      option: 'inbox',
      lastNav: { type: 'list', listId: 'work' },
      validListIds: validLists,
      isAuthenticated: true,
    })).toEqual({
      nav: { type: 'smart', key: 'inbox' },
      pendingSharedListId: null,
    })

    expect(resolveStartupNav({
      option: 'last',
      lastNav: { type: 'smart', key: 'planned' },
      validListIds: validLists,
      isAuthenticated: false,
    })).toEqual({
      nav: { type: 'smart', key: 'planned' },
      pendingSharedListId: null,
    })

    expect(resolveStartupNav({
      option: 'last',
      lastNav: { type: 'list', listId: 'work' },
      validListIds: validLists,
      isAuthenticated: false,
    })).toEqual({
      nav: { type: 'list', listId: 'work' },
      pendingSharedListId: null,
    })

    expect(resolveStartupNav({
      option: 'last',
      lastNav: { type: 'list', listId: 'deleted' },
      validListIds: validLists,
      isAuthenticated: true,
    })).toEqual({
      nav: { type: 'smart', key: 'today' },
      pendingSharedListId: null,
    })

    expect(resolveStartupNav({
      option: 'last',
      lastNav: { type: 'shared', listId: 's-1' },
      validListIds: validLists,
      isAuthenticated: true,
    })).toEqual({
      nav: { type: 'smart', key: 'today' },
      pendingSharedListId: 's-1',
    })

    expect(resolveStartupNav({
      option: 'last',
      lastNav: { type: 'shared', listId: 's-1' },
      validListIds: validLists,
      isAuthenticated: false,
    })).toEqual({
      nav: { type: 'smart', key: 'today' },
      pendingSharedListId: null,
    })
  })
})

describe('useTodoStore startup default view integration', () => {
  beforeEach(() => {
    window.localStorage.clear()
    setActivePinia(createPinia())
  })

  it('applies fixed startup default view across partition switches', async () => {
    window.localStorage.setItem(STARTUP_VIEW_STORAGE_KEY, 'all')
    const { store } = createTestStore({ status: 'guest', uid: null })
    await store.switchPartition(null)
    expect(store.activeNav).toEqual({ type: 'smart', key: 'all' })

    store.setStartupView('important')
    expect(window.localStorage.getItem(STARTUP_VIEW_STORAGE_KEY)).toBe('important')
    await store.switchPartition(null)
    expect(store.activeNav).toEqual({ type: 'smart', key: 'important' })
  })

  it('restores last personal custom list per partition without leaking across accounts', async () => {
    const auth: { status: 'guest' | 'authenticated' | 'reauth_required', uid: string | null } = { status: 'guest', uid: null }
    const { store } = createTestStore(auth)
    await store.switchPartition(null)
    await store.createList('个人清单')
    const listId = store.lists[0].id
    store.activeNav = { type: 'list', listId }

    store.setStartupView('last')

    // Re-opening guest restores the custom list after IndexedDB loads.
    await store.switchPartition(null)
    expect(store.activeNav).toEqual({ type: 'list', listId })

    // Switching to another account does not leak guest's custom list.
    auth.status = 'authenticated'
    auth.uid = 'uid-b'
    await store.switchPartition('uid-b')
    expect(store.activeNav).toEqual({ type: 'smart', key: 'today' })

    // Returning to guest restores guest's custom list again.
    auth.status = 'guest'
    auth.uid = null
    await store.switchPartition(null)
    expect(store.activeNav).toEqual({ type: 'list', listId })
  })

  it('defers shared list restoration without clobbering saved lastView with today', async () => {
    const auth: { status: 'guest' | 'authenticated' | 'reauth_required', uid: string | null } = {
      status: 'authenticated',
      uid: 'uid-a',
    }
    const { store } = createTestStore(auth)
    await store.switchPartition('uid-a')
    store.setStartupView('last')
    store.activeNav = { type: 'shared', listId: 'shared-team' }

    await store.switchPartition('uid-a')
    expect(store.activeNav).toEqual({ type: 'smart', key: 'today' })
    expect(store.pendingStartupSharedListId).toBe('shared-team')

    // Saved lastView must still be shared:shared-team, not overwritten with smart:today.
    const savedKey = [
      ...Array.from({ length: window.localStorage.length }, (_, i) => window.localStorage.key(i)),
    ]
      .find(k => k?.startsWith('yunle:todo:last-view:') && k.endsWith(':uid-a'))
    expect(savedKey).toBeDefined()
    expect(window.localStorage.getItem(savedKey!)).toBe('shared:shared-team')

    // Manual navigation cancels pending shared list restore and updates lastView.
    store.activeNav = { type: 'smart', key: 'inbox' }
    expect(store.pendingStartupSharedListId).toBeNull()
    expect(window.localStorage.getItem(savedKey!)).toBe('smart:inbox')
  })
})
