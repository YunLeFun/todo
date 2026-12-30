import type { TodoStore } from '../todo/store.js'
import { expect } from 'vitest'
import { parseEdit, syncSidebar } from '../todo/sidebar.js'

export async function verifySidebar(store: TodoStore) {
  const uid = 'sidebar-tests'
  const seed = {
    'root': [
      'list:a',
      'list:b',
      'list:c',
      'group:g',
    ],
    'group:g': ['list:d'],
  }
  const apply = (root: string[], moved: string[], token = crypto.randomUUID(), children = ['list:d']) =>
    syncSidebar(store, uid, 0, parseEdit({
      token,
      order: { root, 'group:g': children },
      moved,
    }))
  expect(await syncSidebar(store, uid, 0)).toBeUndefined()
  expect(await apply(seed.root, [])).toMatchObject({ revision: 1, order: seed })
  expect(await apply([...seed.root].reverse(), [])).toMatchObject({ revision: 1, order: seed, changed: false })
  expect(await syncSidebar(store, 'another-user', 0)).toBeUndefined()
  expect(await syncSidebar(store, uid, 1)).toBeUndefined()
  const lookup: { known: number, row?: import('../todo/sidebar.js').SidebarRow | null } = { known: 0 }
  await store.syncPage(uid, '0', 10, lookup)
  if (store.dialect !== 'sqlite')
    expect(lookup.row?.revision).toBe(1)
  expect(await apply(seed.root, ['list:b'])).toMatchObject({ revision: 1, changed: false })
  const token = crypto.randomUUID()
  const first = [
    'list:b',
    'list:c',
    'list:a',
    'group:g',
  ]
  expect(await apply(first, ['list:a'], token)).toMatchObject({
    revision: 2,
    order: { root: first },
  })
  // A stale view reorders the folder only. Keep A in its new position.
  const second = [
    'group:g',
    'list:a',
    'list:b',
    'list:c',
  ]
  const merged = [
    'list:b',
    'list:c',
    'group:g',
    'list:a',
  ]
  expect(await apply(second, ['group:g'])).toMatchObject({
    revision: 3,
    order: { root: merged },
  })
  expect(await apply(first, ['list:a'], token)).toMatchObject({
    revision: 3,
    changed: false,
    order: { root: merged },
  })
  await apply(merged.slice(1), ['list:b'], crypto.randomUUID(), ['list:b', 'list:d'])
  const stale = await apply([
    'list:c',
    'list:b',
    'group:g',
    'list:a',
  ], ['list:c'])
  expect(stale?.order).toEqual({
    'root': ['list:c', 'group:g', 'list:a'],
    'group:g': ['list:b', 'list:d'],
  })
  expect((await store.syncPage(uid, '0', 1)).records).toEqual([])
}
