import type { TodoTaskValue } from '@/features/sync'
import { createPinia, setActivePinia } from 'pinia'
import { describe, expect, it, vi } from 'vitest'
import { effectScope, ref } from 'vue'
import { createMemoryStorage } from '@/features/sync'
import { parsePersonalTaskLink, personalTaskPath, stripTaskLinkQuery } from '../action-deep-link'
import { useTodoStore } from '../store'
import { usePersonalTaskLink } from '../use-personal-task-link'

const id = 'abcd1234-1234-4123-8123-123456789abc'
const query = `scope=personal&taskId=${id.toUpperCase()}`
const params = new URLSearchParams(query)

describe('personal task links', () => {
  it('normalizes the target and removes transient parameters without mutating the input', () => {
    expect(parsePersonalTaskLink(params)).toEqual({ taskId: id })
    expect(personalTaskPath(id.toUpperCase())).toBe(`/?scope=personal&taskId=${id}`)
    const url = new URL(`https://todo.yunle.fun/?${query}&listId=old&action=smart-add&keep=1#hash`)
    expect(stripTaskLinkQuery(url)).toBe('/?keep=1#hash')
    expect(url.searchParams.has('taskId')).toBe(true)
  })

  it.each([
    'scope=personal',
    'scope=personal&taskId=bad',
    `taskId=${id}`,
    `scope=shared&taskId=${id}`,
    `${query}&scope=personal`,
    `${query}&scope=shared`,
    `${query}&taskId=${id}`,
    `${query}&action=`,
    `${query}&action=smart-add`,
    `${query}&ms_sync=ok`,
  ])('rejects %s', (raw) => {
    expect(parsePersonalTaskLink(new URLSearchParams(raw))).toBeNull()
  })

  function setup(guest = false) {
    setActivePinia(createPinia())
    const store = useTodoStore()
    store.configureDeps({
      storage: createMemoryStorage(),
    })
    const uid = ref(guest ? null : 'user')
    const sessionId = ref(guest ? null : 'session')
    const isAuthenticated = ref(!guest)
    const needsReauth = ref(false)
    store.activeUid = uid.value ?? 'guest'
    const scope = effectScope()
    const link = scope.run(() => usePersonalTaskLink(store))!
    const sync = vi.spyOn(store, 'syncNow').mockResolvedValue('synced')
    const put = (value: Partial<TodoTaskValue> = {}) => store.applyServerRecord({
      id,
      kind: 'task',
      value: { title: '目标', status: 'notStarted', ...value },
      version: 1,
      updatedAt: new Date().toISOString(),
      deletedAt: null,
    })
    const open = (partition = Promise.resolve()) => scope.run(() => link.open(params, {
      uid,
      sessionId,
      isAuthenticated,
      needsReauth,
    }, partition))!
    return {
      store,
      scope,
      uid,
      sessionId,
      isAuthenticated,
      needsReauth,
      link,
      sync,
      put,
      open,
    }
  }

  it.each([
    [
      {},
      { type: 'smart', key: 'inbox' },
    ],
    [
      { listId: 'new' },
      { type: 'list', listId: 'new' },
    ],
    [
      { listId: 'new', status: 'completed' as const },
      { type: 'smart', key: 'completed' },
    ],
  ] as const)('selects after the synchronous view reset for %o', async (value, nav) => {
    const { store, put, open, sync } = setup()
    const pending = open(put(value))
    expect(await pending).toBe('opened')
    expect(store.activeNav).toEqual(nav)
    expect(store.selectedTask?.id).toBe(id)
    expect(sync).not.toHaveBeenCalled()
  })

  it('waits for in-flight sync before resolving a cold cache miss', async () => {
    const { store, put, open, sync } = setup()
    sync.mockImplementation(async () => {
      await put()
      return 'synced'
    })
    expect(await open()).toBe('opened')
    expect(sync).toHaveBeenCalledOnce()
    expect(store.selectedTaskId).toBe(id)
  })

  it('reports unavailable after a failed sync', async () => {
    const { open, sync } = setup()
    sync.mockRejectedValue(new Error('offline'))
    expect(await open()).toBe('unavailable')
  })

  it('keeps a canonical login path without reading guest tasks', async () => {
    const { store, link, open, sync, scope } = setup(true)
    const lookup = vi.spyOn(store, 'getTaskById')
    const pending = open()
    expect(link.getReturnTo()).toBe(`/?scope=personal&taskId=${id}`)
    expect(await pending).toBe('login')
    expect(lookup).not.toHaveBeenCalled()
    expect(sync).not.toHaveBeenCalled()
    scope.stop()
    expect(link.getReturnTo()).toBeUndefined()
  })

  it.each([
    'uid',
    'session',
    'partition',
    'logout',
    'navigation',
    'unmount',
  ])('cancels during sync on %s', async (cause) => {
    const { store, put, open, sync, scope, uid, sessionId, isAuthenticated } = setup()
    sync.mockImplementation(async () => {
      await put()
      if (cause === 'uid')
        uid.value = 'other'
      if (cause === 'session')
        sessionId.value = 'other'
      if (cause === 'partition')
        store.activeUid = 'other'
      if (cause === 'logout')
        isAuthenticated.value = false
      if (cause === 'navigation') {
        store.activeNav = { type: 'smart', key: 'important' }
        store.activeNav = { type: 'smart', key: 'today' }
      }
      if (cause === 'unmount')
        scope.stop()
      return 'synced'
    })
    expect(await open()).toBeUndefined()
    expect(store.selectedTaskId).toBeNull()
  })

  it('preserves the task target on same-session reauth_required and clears it on later logout or navigation', async () => {
    const first = setup()
    first.sync.mockImplementation(async () => {
      first.needsReauth.value = true
      first.isAuthenticated.value = false
      return 'synced'
    })
    expect(await first.open()).toBeUndefined()
    expect(first.store.selectedTaskId).toBeNull()
    expect(first.link.getReturnTo()).toBe(`/?scope=personal&taskId=${id}`)
    first.uid.value = null
    expect(first.link.getReturnTo()).toBeUndefined()

    const second = setup()
    second.sync.mockImplementation(async () => {
      second.needsReauth.value = true
      second.isAuthenticated.value = false
      return 'synced'
    })
    expect(await second.open()).toBeUndefined()
    expect(second.link.getReturnTo()).toBe(`/?scope=personal&taskId=${id}`)
    second.store.navigationRevision += 1
    expect(second.link.getReturnTo()).toBeUndefined()
  })

  it('preserves a cached task target on delayed same-session reauth_required and clears it on navigation or logout', async () => {
    const f = setup()
    await f.put()
    expect(await f.open()).toBe('opened')
    expect(f.store.selectedTaskId).toBe(id)
    expect(f.link.getReturnTo()).toBeUndefined()

    f.needsReauth.value = true
    f.isAuthenticated.value = false
    expect(f.link.getReturnTo()).toBe(`/?scope=personal&taskId=${id}`)

    f.store.selectedTaskId = null
    expect(f.link.getReturnTo()).toBeUndefined()
  })
})
