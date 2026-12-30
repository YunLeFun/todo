import type { TaskViewMode, TodoTaskValue } from '@/features/sync'
import { computed, shallowReactive } from 'vue'
import { extractDueDateInput } from '@/features/sync'

export const sortLabels = {
  updated: '最近更新',
  created: '创建时间',
  dueDate: '截止日期',
  importance: '重要优先',
  manual: '手动排序',
}
export type TodoSortMode = keyof typeof sortLabels

export function groupsByDate(planned: boolean, sort: TodoSortMode) {
  return planned && sort !== 'importance'
}

interface ViewPreferences {
  group: TaskViewMode
  sort: TodoSortMode
  ignoreOrganizing: boolean
}

export function useTaskViewPreferences(scope: () => string, nav: () => string, shared: boolean) {
  const cache = shallowReactive(new Map<string, ViewPreferences>())
  const storageKey = (id: string) => `yunle:todo:task-view:${JSON.stringify([
    scope(),
    shared,
    id,
  ])}`

  const legacyKey = shared ? 'yunle:todo:shared-view-mode' : 'yunle:todo:view-mode'

  function read(id: string): ViewPreferences {
    const key = storageKey(id)
    const cached = cache.get(key)
    if (cached)
      return cached
    const pref: ViewPreferences = { group: 'flat', sort: 'updated', ignoreOrganizing: true }
    try {
      const raw = window.localStorage.getItem(key)
      if (raw) {
        const saved = JSON.parse(raw)
        pref.group = saved.group === 'byTag'
          ? 'byTag'
          : 'flat'
        if (Object.hasOwn(sortLabels, saved.sort) && !(shared && saved.sort === 'manual'))
          pref.sort = saved.sort
        pref.ignoreOrganizing = saved.ignoreOrganizing !== false
      }
      else {
        const legacy = window.localStorage.getItem(legacyKey)
        if (legacy && JSON.parse(legacy)?.[id] === 'byTag')
          pref.group = 'byTag'
      }
    }
    catch { /* Restricted storage or invalid settings. */ }
    return pref
  }

  function update(change: Partial<ViewPreferences>, id = nav()) {
    if (!id)
      return
    const key = storageKey(id)
    const next = {
      ...read(id),
      ...change,
    }
    cache.set(key, next)
    try {
      window.localStorage.setItem(key, JSON.stringify(next))
      // Retire the old device-wide setting only after an explicit choice.
      const legacy = JSON.parse(window.localStorage.getItem(legacyKey) ?? 'null')
      if (legacy && Object.hasOwn(legacy, id)) {
        delete legacy[id]
        window.localStorage.setItem(legacyKey, JSON.stringify(legacy))
      }
    }
    catch { /* Keep the in-memory preference for this session. */ }
  }

  const current = computed(() => read(nav()))
  return {
    currentViewMode: computed(() => current.value.group),
    getViewMode: (id: string) => read(id).group,
    setViewMode: (group: TaskViewMode, id = nav()) => update({ group }, id),
    sortMode: computed({
      get: () => current.value.sort,
      set: (sort: TodoSortMode) => update({ sort }),
    }),
    ignoreOrganizing: computed({
      get: () => current.value.ignoreOrganizing,
      set: (value: boolean) => update({ ignoreOrganizing: value }),
    }),
  }
}

export function compareAsc(a: string, b: string): number {
  return a < b
    ? -1
    : a > b
      ? 1
      : 0
}

export function parseTimestampMs(raw: string | null | undefined, fallback?: string): number {
  const parsed = Date.parse(raw ?? '')
  if (Number.isFinite(parsed))
    return parsed
  return fallback
    ? Date.parse(fallback) || 0
    : 0
}

export function compareTaskByTimestampDesc(
  a: { id: string, updatedAt: string },
  b: { id: string, updatedAt: string },
  ta: string | null | undefined,
  tb: string | null | undefined,
): number {
  const ma = parseTimestampMs(ta, a.updatedAt)
  const mb = parseTimestampMs(tb, b.updatedAt)
  if (ma !== mb)
    return mb - ma
  return a.id.localeCompare(b.id)
}

interface SortableTask {
  id: string
  createdAt: string | null
  updatedAt: string
  lastActivityAt?: string
  value: Pick<TodoTaskValue, 'importance' | 'dueDateTime' | 'sortOrder'> | null
}

function manualOrder(order?: number): number {
  return typeof order === 'number' && Number.isFinite(order)
    ? order
    : Number.POSITIVE_INFINITY
}

export function sortActiveTasks<T extends SortableTask>(tasks: readonly T[], sort: TodoSortMode, ignoreOrganizing: boolean): T[] {
  return [...tasks].sort((a, b) => {
    if (sort === 'updated' && ignoreOrganizing)
      return compareTaskByTimestampDesc(a, b, a.lastActivityAt, b.lastActivityAt)
    if (sort === 'created')
      return compareTaskByTimestampDesc(a, b, a.createdAt, b.createdAt)
    if (sort === 'dueDate') {
      const da = extractDueDateInput(a.value ?? {})
      const db = extractDueDateInput(b.value ?? {})
      if (da !== db) {
        return da && db
          ? compareAsc(da, db)
          : da
            ? -1
            : 1
      }
    }
    if (sort === 'importance') {
      const diff = Number(b.value?.importance === 'high') - Number(a.value?.importance === 'high')
      if (diff)
        return diff
    }
    if (sort === 'manual') {
      const sa = manualOrder(a.value?.sortOrder)
      const sb = manualOrder(b.value?.sortOrder)
      if (sa !== sb)
        return sa - sb
    }
    return compareTaskByTimestampDesc(a, b, a.updatedAt, b.updatedAt)
  })
}
