import { createPinia, getActivePinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick } from 'vue'
import { createMemoryStorage, createSyncEngine, createTodoApiClient } from '@/features/sync'
import AppSidebar from '../AppSidebar.vue'
import { createMemoryGroupStorage } from '../group-storage'
import { groupKey, listKey, normalizeSidebarOrder, sidebarDrop } from '../sidebar-order'
import { useTodoStore } from '../store'

describe('personal sidebar', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  async function setup() {
    const store = useTodoStore()
    const groupStorage = createMemoryGroupStorage()
    store.configureDeps({
      storage: createMemoryStorage(),
      groupStorage,
      getAuthSnapshot: () => ({ status: 'guest', uid: null }),
    })
    await store.switchPartition(null)
    const archive = store.createGroup('归档')!
    const misc = store.createGroup('琐事')!
    await store.createList('AI 自动化', misc.id)
    await store.createList('阅读')
    await store.createList('A', archive.id)
    await store.createList('B', archive.id)
    store.toggleGroupExpanded(archive.id)
    const id = (name: string) => store.lists.find(list => list.title === name)!.id
    const roots = () => store.sidebarItems.map(item => item.group?.name ?? item.list?.title)
    return {
      store,
      groupStorage,
      archive,
      misc,
      roots,
      id,
    }
  }

  it('migrates old order, coalesces offline moves and ignores its own revision notification', async () => {
    const store = useTodoStore()
    const storage = createMemoryStorage()
    const groupStorage = createMemoryGroupStorage()
    const uid = 'signed-in'
    groupStorage.saveOrder(uid, {
      root: ['list:c', 'list:b', 'list:a'],
    })
    const writes: { order: { root: string[] }, moved: string[] }[] = []
    let online = true
    let calls = 0
    const apiClient = createTodoApiClient({
      apiOrigin: 'https://todo.invalid',
      tokenManager: {
        getAccessToken: async () => 'token',
      },
      fetchImpl: async (_input, init) => {
        calls++
        if (init?.body)
          writes.push(JSON.parse(String(init.body)))
        return Response.json({
          cursor: '1',
          hasMore: false,
          records: calls === 1
            ? ['a', 'b', 'c'].map(id => ({
                id,
                kind: 'list',
                value: { title: id },
                version: 1,
                updatedAt: '2026-01-02T00:00:00Z',
                deletedAt: null,
              }))
            : [],
          sidebar: { revision: writes.length, order: writes.at(-1)?.order },
        }, {
          headers: { 'Yunle-Todo-Subject': uid },
        })
      },
    })
    store.configureDeps({
      storage,
      groupStorage,
      syncEngine: createSyncEngine({ storage, apiClient }),
      getAuthSnapshot: () => ({ status: 'authenticated', uid }),
      isOnline: () => online,
    })
    await store.switchPartition(uid)
    await store.syncNow()
    expect(writes).toEqual([
      expect.objectContaining({
        moved: [],
        order: {
          root: ['list:c', 'list:b', 'list:a'],
        },
      }),
    ])
    online = false
    expect(store.nudgeSidebarItem('list:a', null, 'up')).toBe(true)
    expect(store.nudgeSidebarItem('list:a', null, 'up')).toBe(true)
    expect(store.nudgeSidebarItem('list:a', null, 'up')).toBe(false)
    expect(await store.syncNow()).toBe('offline')
    expect(calls).toBe(1)
    online = true
    await store.syncNow()
    await store.syncSidebarRevision(2)
    expect(calls).toBe(2)
    expect(writes[1]).toMatchObject({
      moved: ['list:a'],
      order: {
        root: ['list:a', 'list:c', 'list:b'],
      },
    })
    expect(groupStorage.loadMeta(uid)).toEqual({ revision: 2 })
    expect(store.pendingCount).toBe(0)
  })

  it('moves a member above the first collapsed group and keeps the mixed order per account', async () => {
    const { store, groupStorage, archive, misc, roots, id } = await setup()
    const ai = listKey(id('AI 自动化'))
    const top = {
      groupId: null,
      before: groupKey(archive.id),
    }
    expect(await store.moveSidebarItem(ai, top, 'guest')).toBe(true)
    expect(roots()).toEqual(['AI 自动化', '归档', '琐事', '阅读'])
    expect(store.listGroups[0].isExpanded).toBe(false)
    expect(store.lists.find(list => list.title === 'AI 自动化')?.group).toBeNull()
    expect(await store.moveSidebarItem(ai, top, 'guest')).toBe(false)
    expect(store.moveGroup(archive.id, 'up')).toBe(true)
    expect(await store.moveSidebarItem(groupKey(misc.id), { groupId: null, before: null }, 'guest')).toBe(true)
    expect(roots()).toEqual(['归档', 'AI 自动化', '阅读', '琐事'])
    await store.switchPartition('other')
    expect(roots()).toEqual([])
    expect(groupStorage.loadOrder('other')).toEqual({})
    await store.switchPartition(null)
    await store.renameGroup(archive.id, '存档')
    expect(roots()).toEqual(['存档', 'AI 自动化', '阅读', '琐事'])
    expect(store.listGroups[0].isExpanded).toBe(false)
  })

  it('keeps sibling moves local, rejects nesting, stale anchors, and a stale drag after account switching', async () => {
    const { store, archive, misc, id } = await setup()
    const b = listKey(id('B'))
    const original = store.getAllRecords()
    const target = {
      groupId: archive.id,
      before: listKey(id('A')),
    }
    expect(await store.moveSidebarItem(groupKey(misc.id), target, 'guest')).toBe(false)
    expect(await store.moveSidebarItem(b, target, 'other')).toBe(false)
    expect(await store.moveSidebarItem(b, {
      ...target,
      before: listKey('gone'),
    }, 'guest')).toBe(false)
    expect(await store.moveSidebarItem(listKey('gone'), target, 'guest')).toBe(false)
    expect(await store.moveSidebarItem(b, target, 'guest')).toBe(true)
    expect(store.nudgeSidebarItem(listKey(id('阅读')), null, 'up')).toBe(true)
    expect(store.getAllRecords()).toEqual(original)
    await store.switchPartition(null)
    expect(store.listGroups[0].lists.map(list => list.title)).toEqual(['B', 'A'])
    expect(await store.moveSidebarItem(listKey(id('AI 自动化')), target, 'guest')).toBe(true)
    expect(store.listGroups[0].lists.map(list => list.title)).toEqual(['B', 'AI 自动化', 'A'])
    expect(store.listGroups[1].lists).toHaveLength(0)
  })

  it('only enters a folder at its center and marks the full subtree when dropping a group', async () => {
    const { store, archive, misc, id } = await setup()
    store.toggleGroupExpanded(archive.id)
    const source = listKey(id('阅读'))
    const items = store.sidebarItems
    const g = groupKey(archive.id)
    const b = listKey(id('B'))
    expect(sidebarDrop(items, source, g, null, 0.29)).toMatchObject({ groupId: null, before: g })
    expect(sidebarDrop(items, source, g, null, 0.5)).toMatchObject({ groupId: archive.id, edge: 'inside' })
    expect(sidebarDrop(items, source, g, null, 0.9)).toMatchObject({
      groupId: null,
      marker: b,
      before: groupKey(misc.id),
    })
    expect(sidebarDrop(items, source, b, archive.id, 0.56)).toMatchObject({ groupId: archive.id, before: null })
    expect(sidebarDrop(items, b, b, archive.id, 0.96)).toMatchObject({
      groupId: null,
      before: groupKey(misc.id),
    })
    expect(sidebarDrop(items, groupKey(misc.id), b, archive.id, 0.35)).toMatchObject({ groupId: null, marker: b })
    expect(sidebarDrop(items, g, b, archive.id, 0.2)).toBeNull()
  })

  it('ignores malformed preferences and keeps list and group identities distinct', () => {
    expect(normalizeSidebarOrder({
      'root': [null, 'group:x', 'list:x', 'list:x'],
      'group:x': ['group:y', 'list:y'],
      'bad': [],
    }))
      .toEqual({
        'root': ['group:x', 'list:x'],
        'group:x': ['list:y'],
      })
  })

  it('requires a real touch drag, cancels cleanly, and exposes the same mixed order to the keyboard', async () => {
    const { store, archive, id, roots } = await setup()
    const container = document.body.appendChild(document.createElement('div'))
    const app = createApp(AppSidebar)
    app.use(getActivePinia()!)
    app.mount(container)
    try {
      const items = container.querySelector<HTMLElement>('[data-testid="sidebar-personal-items"]')!
      const ai = items.querySelector<HTMLElement>(`[data-testid="sidebar-list-${id('AI 自动化')}"]`)!
      const grip = ai.querySelector<HTMLElement>('[data-reorder-handle]')!
      const folder = items.querySelector<HTMLElement>(`[data-testid="sidebar-group-${archive.id}"]`)!
      vi.spyOn(ai, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 200, 240, 44))
      vi.spyOn(folder, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 100, 240, 44))
      const hit = vi.spyOn(document, 'elementFromPoint').mockReturnValue(grip)
      Object.defineProperty(items, 'setPointerCapture', {
        value: vi.fn(),
      })
      function touch(type: string, clientY: number) {
        const target = type === 'pointerdown'
          ? grip
          : items
        target.dispatchEvent(new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          isPrimary: true,
          pointerType: 'touch',
          pointerId: 5,
          clientX: 24,
          clientY,
        }))
      }

      touch('pointerdown', 240)
      touch('pointerup', 241)
      await nextTick()
      expect(hit).not.toHaveBeenCalled()
      expect(roots()).toEqual(['归档', '琐事', '阅读'])

      hit.mockReturnValue(folder)
      touch('pointerdown', 220)
      touch('pointermove', 122)
      await nextTick()
      expect(folder.dataset.drop).toBe('inside')
      touch('pointercancel', 122)
      await nextTick()
      expect(folder.dataset.drop).toBeUndefined()
      expect(roots()).toEqual(['归档', '琐事', '阅读'])

      touch('pointerdown', 220)
      touch('pointermove', 105)
      await nextTick()
      expect(folder.dataset.drop).toBe('root-before')
      touch('pointerup', 105)
      await vi.waitFor(() => expect(roots()).toEqual(['AI 自动化', '归档', '琐事', '阅读']))
      expect(store.listGroups[0].isExpanded).toBe(false)
      ai.querySelector('button')!.dispatchEvent(new KeyboardEvent('keydown', {
        bubbles: true,
        altKey: true,
        key: 'ArrowDown',
      }))
      expect(roots()).toEqual(['归档', 'AI 自动化', '琐事', '阅读'])
    }
    finally {
      vi.restoreAllMocks()
      app.unmount()
      container.remove()
    }
  })
})
