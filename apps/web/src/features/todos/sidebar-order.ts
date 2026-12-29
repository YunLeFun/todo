import type { TodoListGroupView, TodoListItem } from './store'

export type SidebarKey = `list:${string}` | `group:${string}`
export type SidebarOrder = Record<string, SidebarKey[]>
export interface SidebarTarget {
  groupId: string | null
  before: SidebarKey | null
}

export type SidebarItem = { key: SidebarKey, group: TodoListGroupView, list?: never } | { key: SidebarKey, list: TodoListItem, group?: never }

export function groupKey(id: string): SidebarKey {
  return `group:${id}`
}

export function listKey(id: string): SidebarKey {
  return `list:${id}`
}

export function normalizeSidebarOrder(raw: unknown): SidebarOrder {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    return {}
  const order: SidebarOrder = {}
  for (const [key, values] of Object.entries(raw)) {
    if (key !== 'root' && !key.startsWith('group:'))
      continue
    if (Array.isArray(values)) {
      order[key] = [
        ...new Set(values.filter((value): value is SidebarKey =>
          typeof value === 'string' && (value.startsWith('list:') || (key === 'root' && value.startsWith('group:'))))),
      ]
    }
  }
  return order
}

// Remote additions keep their natural order. Stale IDs can never resurrect a list or change its parent.
export function orderedItems<T>(items: T[], saved: SidebarKey[] | undefined, key: (item: T) => SidebarKey): T[] {
  if (!saved?.length)
    return items
  const remaining = new Map(items.map(item => [
    key(item),
    item,
  ]))
  const result: T[] = []
  for (const id of saved) {
    const item = remaining.get(id)
    if (item !== undefined) {
      result.push(item)
      remaining.delete(id)
    }
  }
  return result.concat([
    ...remaining.values(),
  ])
}

export function sidebarSiblings(items: SidebarItem[], groupId: string | null) {
  if (!groupId)
    return items.map(item => item.key)
  return items.find(item => item.group?.id === groupId)?.group?.lists.map(list => listKey(list.id))
}

export function movedSiblings(items: SidebarItem[], key: SidebarKey, target: SidebarTarget): SidebarKey[] | null {
  if (key === target.before || (target.groupId && key.startsWith('group:')))
    return null
  const current = sidebarSiblings(items, target.groupId)
  if (!current || (target.before !== null && !current.includes(target.before)))
    return null
  const next = current.filter(id => id !== key)
  next.splice(target.before === null
    ? next.length
    : next.indexOf(target.before), 0, key)
  return next.some((id, i) => current[i] !== id)
    ? next
    : null
}

export interface SidebarDrop extends SidebarTarget {
  marker: SidebarKey
  edge: 'before' | 'after' | 'inside'
}

// Use the next sibling as an anchor, even for an expanded group. Its children move with it.
export function sidebarDrop(items: SidebarItem[], source: SidebarKey, key: SidebarKey, parent: string | null, fraction: number): SidebarDrop | null {
  if (parent && groupKey(parent) === source)
    return null
  const isGroup = key.startsWith('group:')
  const draggingGroup = source.startsWith('group:')
  if (isGroup && !draggingGroup && fraction >= 0.3 && fraction <= 0.7) {
    return {
      groupId: key.slice(6),
      before: null,
      marker: key,
      edge: 'inside',
    }
  }

  const children = parent
    ? sidebarSiblings(items, parent)
    : null
  const afterParent = parent && (draggingGroup || (fraction > 0.78 && children?.at(-1) === key))
  if (!afterParent && source === key)
    return null
  const groupId = afterParent ? null : parent
  const sibling = afterParent
    ? groupKey(parent!)
    : key
  const siblings = sidebarSiblings(items, groupId)
  const index = siblings?.indexOf(sibling) ?? -1
  if (!siblings || index === -1)
    return null

  if (!afterParent && fraction < 0.5) {
    return {
      groupId,
      before: sibling,
      marker: sibling,
      edge: 'before',
    }
  }

  const group = items.find(item => item.key === sibling)?.group
  const last = group?.isExpanded
    ? group.lists.at(-1)
    : undefined
  return {
    groupId,
    before: siblings[index + 1] ?? null,
    marker: last
      ? listKey(last.id)
      : sibling,
    edge: 'after',
  }
}
