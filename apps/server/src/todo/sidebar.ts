import type { TodoStore } from './store.js'
import { StoreBadRequestError, StoreUnavailableError } from './store.js'

export type Order = Record<string, string[]>
interface Edit { order: Order, moved: string[], token: string }
interface State { positions: Record<string, Record<string, number>>, receipts: string[] }
export interface SidebarLookup { known: number, row?: SidebarRow | null }
export interface SidebarRow { revision: number, payload: string | null }
export const readSql = 'SELECT revision, CASE WHEN revision <> ? THEN payload END AS payload FROM todo_sidebar WHERE uid = ?'
export const writeSql = `INSERT INTO todo_sidebar(uid, revision, payload) VALUES (?,1,?)
 ON CONFLICT(uid) DO UPDATE SET revision=revision+1,payload=excluded.payload WHERE revision=?`

function invalid(): never {
  throw new StoreBadRequestError('清单顺序格式无效')
}

export function parseEdit(body: unknown): Edit {
  const edit = body as Edit
  if (!edit?.order || Array.isArray(edit.order) || typeof edit.order !== 'object'
    || typeof edit.token !== 'string' || !/^[\w-]{8,80}$/.test(edit.token) || !Array.isArray(edit.moved)) {
    invalid()
  }
  const seen = new Set<string>()
  for (const [parent, items] of Object.entries(edit.order)) {
    if ((parent !== 'root' && !/^group:.{1,512}$/su.test(parent)) || !Array.isArray(items))
      invalid()
    for (const id of items) {
      if (typeof id !== 'string' || !/^(?:list|group):.{1,512}$/su.test(id) || (parent !== 'root' && !id.startsWith('list:')) || seen.has(id))
        invalid()
      seen.add(id)
    }
  }
  if (!seen.size || edit.moved.some(id => !seen.has(id)))
    invalid()
  return edit
}

function ordered(ranks: Record<string, number>) {
  return Object.keys(ranks).sort((a, b) => ranks[a]! - ranks[b]!)
}

function spread(items: string[]) {
  return Object.fromEntries(items.map((id, i) => [id, (i + 1) * 1024]))
}

// Only touched rows change rank. Re-space a bucket if repeated midpoint insertions exhaust precision.
function merge(state: State, edit: Edit, current: boolean) {
  // A membership change made by a legacy client can leave a position in the old bucket.
  // Only a current view may relocate a sibling implicitly.
  const destinations = new Map<string, string>()
  if (current) {
    for (const [parent, items] of Object.entries(edit.order)) {
      for (const key of items)destinations.set(key, parent)
    }
  }
  const moved = new Set(edit.moved)
  const existing = new Map<string, string>()
  for (const [scope, ranks] of Object.entries(state.positions)) {
    for (const key of Object.keys(ranks)) {
      if (moved.has(key) || (destinations.has(key) && destinations.get(key) !== scope))
        delete ranks[key]
      else existing.set(key, scope)
    }
  }
  for (const [parent, requested] of Object.entries(edit.order)) {
    // An offline device may still see a sibling that another device moved away.
    const items = requested.filter(key => !existing.has(key) || existing.get(key) === parent)
    let ranks = state.positions[parent]
    if (!ranks || !Object.keys(ranks).length) {
      state.positions[parent] = spread(items)
      continue
    }
    // Replay moves before their surviving right anchor, retaining concurrent siblings.
    let next: string | undefined
    let siblings = ordered(ranks)
    const present = new Set(siblings)
    const insertions = new Map<string | undefined, string[]>()
    for (let i = items.length - 1; i >= 0; i--) {
      const key = items[i]!
      if (present.has(key)) {
        next = key
      }
      else {
        const pending = insertions.get(next) ?? []
        pending.push(key)
        insertions.set(next, pending)
      }
    }
    if (!insertions.size)
      continue
    siblings = [
      ...siblings.flatMap(key => [
        ...(insertions.get(key) ?? []).reverse(),
        key,
      ]),
      ...(insertions.get(undefined) ?? []).reverse(),
    ]
    const indices = new Map(siblings.map((key, i) => [key, i]))
    for (const [anchor, keys] of insertions) {
      const end = anchor === undefined
        ? siblings.length
        : indices.get(anchor)!
      const left = siblings[end - keys.length - 1]
      const low = left
        ? ranks[left]!
        : anchor
          ? ranks[anchor]! - 1024 * (keys.length + 1)
          : 0
      const step = anchor
        ? (ranks[anchor]! - low) / (keys.length + 1)
        : 1024
      keys.forEach((key, i) => {
        ranks![key] = low + step * (i + 1)
      })
    }
    if (siblings.some((key, i) => i > 0 && ranks![key]! <= ranks![siblings[i - 1]!]!))
      ranks = spread(siblings)
    state.positions[parent] = ranks
  }
  state.receipts = [
    ...state.receipts.slice(-63),
    edit.token,
  ]
}

export async function syncSidebar(store: TodoStore, uid: string, known: number, edit?: Edit, initial?: SidebarRow | null) {
  if (!store.readSidebar || !store.writeSidebar)
    return
  for (let attempt = 0; attempt < 5; attempt++) {
    const row = attempt === 0 && initial !== undefined
      ? initial
      : await store.readSidebar(uid, edit
          ? -1
          : known)
    const revision = Number(row?.revision ?? 0)
    if (!edit && revision === known)
      return
    const state: State = row?.payload
      ? JSON.parse(row.payload)
      : { positions: {}, receipts: [] }
    const result = () => Object.fromEntries(Object.entries(state.positions).map(([parent, ranks]) => [
      parent,
      ordered(ranks),
    ]))
    // An upgrade is create-only. A late device must not replace the first device's order.
    if (!edit || (revision && !edit.moved.length) || state.receipts.includes(edit.token)) {
      return {
        revision,
        order: result(),
        changed: false,
      }
    }
    const previous = result()
    merge(state, edit, known === revision)
    const order = result()
    if (JSON.stringify(previous) === JSON.stringify(order))
      return { revision, order, changed: false }
    const payload = JSON.stringify(state)
    if (payload.length > 2000000)
      invalid()
    if (await store.writeSidebar(uid, revision, payload)) {
      return {
        revision: revision + 1,
        order,
        changed: true,
      }
    }
  }
  throw new StoreUnavailableError('清单顺序正在更新，请重试')
}
