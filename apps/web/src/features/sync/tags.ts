import { ref, toRaw } from 'vue'

export const MAX_TASK_TAGS = 10
export const MAX_TASK_TAG_LENGTH = 32
export const MAX_PERSONAL_IMPORT_TAGS = 20
export const MAX_PERSONAL_IMPORT_TAG_LENGTH = 64

export const PRESET_TAGS = [
  '红色类别',
  '橙色类别',
  '黄色类别',
  '绿色类别',
  '蓝色类别',
  '紫色类别',
] as const

export interface TagCountItem {
  label: string
  count: number
}

export interface TagColorStyle {
  index: number
  dot: string
  pill: string
  activePill: string
}

const TAG_COLOR_STYLES: readonly TagColorStyle[] = [
  {
    index: 0,
    dot: 'bg-rose-500',
    pill: 'bg-rose-500/12 text-rose-700 border-rose-500/20 dark:bg-rose-400/15 dark:text-rose-300 dark:border-rose-400/25',
    activePill: 'bg-rose-500/20 text-rose-800 border-rose-500/45 font-medium dark:bg-rose-400/25 dark:text-rose-200 dark:border-rose-400/50',
  },
  {
    index: 1,
    dot: 'bg-orange-500',
    pill: 'bg-orange-500/12 text-orange-700 border-orange-500/20 dark:bg-orange-400/15 dark:text-orange-300 dark:border-orange-400/25',
    activePill: 'bg-orange-500/20 text-orange-800 border-orange-500/45 font-medium dark:bg-orange-400/25 dark:text-orange-200 dark:border-orange-400/50',
  },
  {
    index: 2,
    dot: 'bg-amber-500',
    pill: 'bg-amber-500/12 text-amber-800 border-amber-500/20 dark:bg-amber-400/15 dark:text-amber-300 dark:border-amber-400/25',
    activePill: 'bg-amber-500/20 text-amber-900 border-amber-500/45 font-medium dark:bg-amber-400/25 dark:text-amber-200 dark:border-amber-400/50',
  },
  {
    index: 3,
    dot: 'bg-emerald-500',
    pill: 'bg-emerald-500/12 text-emerald-700 border-emerald-500/20 dark:bg-emerald-400/15 dark:text-emerald-300 dark:border-emerald-400/25',
    activePill: 'bg-emerald-500/20 text-emerald-800 border-emerald-500/45 font-medium dark:bg-emerald-400/25 dark:text-emerald-200 dark:border-emerald-400/50',
  },
  {
    index: 4,
    dot: 'bg-blue-500',
    pill: 'bg-blue-500/12 text-blue-700 border-blue-500/20 dark:bg-blue-400/15 dark:text-blue-300 dark:border-blue-400/25',
    activePill: 'bg-blue-500/20 text-blue-800 border-blue-500/45 font-medium dark:bg-blue-400/25 dark:text-blue-200 dark:border-blue-400/50',
  },
  {
    index: 5,
    dot: 'bg-violet-500',
    pill: 'bg-violet-500/12 text-violet-700 border-violet-500/20 dark:bg-violet-400/15 dark:text-violet-300 dark:border-violet-400/25',
    activePill: 'bg-violet-500/20 text-violet-800 border-violet-500/45 font-medium dark:bg-violet-400/25 dark:text-violet-200 dark:border-violet-400/50',
  },
] as const

const PRESET_COLOR_ALIASES: Record<string, number> = {
  '红色类别': 0,
  'red category': 0,
  'red': 0,
  '红色': 0,
  '橙色类别': 1,
  'orange category': 1,
  'orange': 1,
  '橙色': 1,
  '黄色类别': 2,
  'yellow category': 2,
  'yellow': 2,
  '黄色': 2,
  '绿色类别': 3,
  'green category': 3,
  'green': 3,
  '绿色': 3,
  '蓝色类别': 4,
  'blue category': 4,
  'blue': 4,
  '蓝色': 4,
  '紫色类别': 5,
  'purple category': 5,
  'purple': 5,
  '紫色': 5,
}

export function hasUnpairedSurrogate(str: string): boolean {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i)
    if (code >= 0xD800 && code <= 0xDBFF) {
      const next = i + 1 < str.length
        ? str.charCodeAt(i + 1)
        : 0
      if (next >= 0xDC00 && next <= 0xDFFF) {
        i += 1
        continue
      }
      return true
    }
    if (code >= 0xDC00 && code <= 0xDFFF)
      return true
  }
  return false
}

export function stripUnsafeCharacters(str: string): string {
  let out = ''
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i)
    if (code === 0)
      continue
    if (code >= 0xD800 && code <= 0xDBFF) {
      const next = i + 1 < str.length
        ? str.charCodeAt(i + 1)
        : 0
      if (next >= 0xDC00 && next <= 0xDFFF) {
        out += str[i] + str[i + 1]
        i += 1
      }
      continue
    }
    if (code >= 0xDC00 && code <= 0xDFFF)
      continue
    out += str[i]
  }
  return out
}

export function normalizeTagName(raw: string): string {
  return stripUnsafeCharacters(raw)
    .normalize('NFC')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/^[\s#＃]+/, '')
    .trim()
}

export function normalizeSingleTag(
  raw: string,
  options: { maxCodePoints?: number } = {},
): string {
  const clean = normalizeTagName(raw)
  if (!clean)
    return ''
  if (options.maxCodePoints === undefined)
    return clean
  const points = Array.from(clean)
  if (points.length <= options.maxCodePoints)
    return clean
  return points.slice(0, options.maxCodePoints).join('').trimEnd()
}

/**
 * Losslessly read stored/imported task tags without truncating legacy values.
 */
export function readTaskTags(raw: unknown): string[] {
  if (!Array.isArray(raw))
    return []
  const result: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string')
      continue
    const clean = stripUnsafeCharacters(item).normalize('NFC').replace(/[\r\n\t]+/g, ' ').trim()
    if (!clean)
      continue
    const key = clean.toLowerCase()
    if (seen.has(key))
      continue
    seen.add(key)
    result.push(clean)
  }
  return result
}

/**
 * Read tags from a task value object, falling back to legacy `categories` if `tags` is absent.
 */
export function readTaskValueTags(value: { tags?: unknown, categories?: unknown } | null | undefined): string[] {
  if (!value)
    return []
  return readTaskTags(value.tags !== undefined
    ? value.tags
    : value.categories)
}

export function normalizeTags(
  raw: unknown,
  options: { maxItems?: number, maxCodePoints?: number } = {
    maxItems: MAX_TASK_TAGS,
    maxCodePoints: MAX_TASK_TAG_LENGTH,
  },
): string[] {
  if (!Array.isArray(raw))
    return []
  const maxItems = options.maxItems ?? MAX_TASK_TAGS
  const maxCodePoints = options.maxCodePoints
  const result: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string')
      continue
    const clean = normalizeSingleTag(item, { maxCodePoints })
    if (!clean)
      continue
    const key = clean.toLowerCase()
    if (seen.has(key))
      continue
    seen.add(key)
    result.push(clean)
    if (result.length >= maxItems)
      break
  }
  return result
}

export function mergeNewTag(
  existing: string[],
  rawInput: string,
): { next: string[], added: string | null, error: string | null } {
  const cleaned = normalizeTagName(rawInput)
  if (!cleaned)
    return { next: existing, added: null, error: null }
  if (Array.from(cleaned).length > MAX_TASK_TAG_LENGTH) {
    return {
      next: existing,
      added: null,
      error: `单个标签不能超过 ${MAX_TASK_TAG_LENGTH} 个字符`,
    }
  }
  const key = cleaned.toLowerCase()
  if (existing.some(item => item.normalize('NFC').toLowerCase() === key))
    return { next: existing, added: null, error: null }
  if (existing.length >= MAX_TASK_TAGS) {
    return {
      next: existing,
      added: null,
      error: `每条待办最多添加 ${MAX_TASK_TAGS} 个标签`,
    }
  }
  return {
    next: [...existing, cleaned],
    added: cleaned,
    error: null,
  }
}

export function tagLookupKey(raw: string): string {
  return stripUnsafeCharacters(raw)
    .normalize('NFC')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .toLowerCase()
}

export function tagCanonicalKey(raw: string): string {
  return normalizeTagName(raw).toLowerCase()
}

export function tagsEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((val, idx) => val === b[idx])
}

export function extractTagCounts(
  tasks: Iterable<{ tags?: unknown, categories?: unknown }>,
): TagCountItem[] {
  const counts = new Map<string, TagCountItem>()
  for (const item of tasks) {
    for (const tag of readTaskValueTags(item)) {
      const key = tag.toLowerCase()
      const prev = counts.get(key)
      if (prev)
        prev.count += 1
      else
        counts.set(key, { label: tag, count: 1 })
    }
  }
  return Array.from(counts.values())
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, 'zh-Hans-CN'))
}

export function matchesTagSearch(rawTags: unknown, rawQuery: string): boolean {
  const trimmed = rawQuery.trim()
  if (!trimmed)
    return false
  const tagNeedle = trimmed.replace(/^[#＃]+/, '').trim().normalize('NFC').toLowerCase()
  if (!tagNeedle)
    return false
  const tags = readTaskTags(rawTags)
  return tags.some(tag => tag.toLowerCase().includes(tagNeedle))
}

function automaticTagColorIndex(lookupKey: string): number {
  // Imported #tags share an automatic color but keep their own preference key.
  const key = lookupKey.replace(/^[\s#＃]+/, '') || lookupKey
  if (Object.hasOwn(PRESET_COLOR_ALIASES, key))
    return PRESET_COLOR_ALIASES[key]!
  let hash = 0
  for (let i = 0; i < key.length; i += 1) {
    hash = ((hash * 31) + key.charCodeAt(i)) >>> 0
  }
  return hash % TAG_COLOR_STYLES.length
}

export function getTagColorIndex(name: string): number {
  return automaticTagColorIndex(tagLookupKey(name))
}

// Replace the map on account switch, but track individual keys while editing.
const colors = ref(new Map<string, number>())
let colorStorageKey = ''

export function activateTagColors(deployment: string, uid: string) {
  colorStorageKey = JSON.stringify(['tagColors.v1', deployment, uid])
  const next = new Map<string, number>()
  try {
    const saved = JSON.parse(localStorage.getItem(colorStorageKey) ?? '{}')
    for (const [key, index] of Object.entries(saved)) {
      if (typeof index === 'number' && Number.isInteger(index) && TAG_COLOR_STYLES[index])
        next.set(key, index)
    }
  }
  catch {
    // Storage may be unavailable in private browsing.
  }
  colors.value = next
}

export function selectedTagColor(tag: string) {
  return colors.value.get(tagLookupKey(tag)) ?? -1
}

export function setTagColor(tag: string, index: number) {
  const key = tagLookupKey(tag)
  const next = Number.isInteger(index) && TAG_COLOR_STYLES[index]
    ? index
    : -1
  if ((colors.value.get(key) ?? -1) === next)
    return
  if (next >= 0)
    colors.value.set(key, next)
  else
    colors.value.delete(key)
  try {
    localStorage.setItem(colorStorageKey, JSON.stringify(Object.fromEntries(toRaw(colors.value))))
  }
  catch {
    // Keep the preference for this session.
  }
}

export function getTagColorStyle(name: string): TagColorStyle {
  const key = tagLookupKey(name)
  return TAG_COLOR_STYLES[colors.value.get(key) ?? automaticTagColorIndex(key)]!
}

export const MAX_SHARED_GROUP_TAGS = 50
export const UNCATEGORIZED_GROUP_LABEL = '未分类'

export type TagFilter
  = | { kind: 'all' }
    | { kind: 'uncategorized' }
    | { kind: 'tag', tag: string }

export type TaskViewMode = 'flat' | 'byTag'

export interface QuickAddParseResult {
  title: string
  tags: string[]
}

export interface TrailingTagQuery {
  query: string
  rangeStart: number
  rangeEnd: number
}

export interface TagGroupBucket<T> {
  id: string
  label: string
  tag: string | null
  isPinned: boolean
  isUncategorized: boolean
  items: T[]
}

const QUICK_ADD_TAG_TOKEN_RE = /(^|\s)([#＃][^\s#＃]+)/g
const TRAILING_TAG_QUERY_RE = /(?:^|\s)([#＃]([^\s#＃]*))$/

export function normalizeGroupTags(rawTags: readonly string[]): string[] {
  const result: string[] = []
  const seen = new Set<string>()
  for (const raw of rawTags) {
    const clean = normalizeSingleTag(raw, { maxCodePoints: MAX_TASK_TAG_LENGTH })
    if (!clean)
      continue
    const key = clean.toLowerCase()
    if (seen.has(key))
      continue
    seen.add(key)
    result.push(clean)
    if (result.length >= MAX_SHARED_GROUP_TAGS)
      break
  }
  return result
}

/**
 * Parse inline `#tag` / `＃tag` tokens preceded by start-of-string or whitespace.
 * Falls back to keeping the raw trimmed input when stripping tags leaves an empty title.
 */
export function parseQuickAddTags(
  rawInput: string,
  presetTags: readonly string[] = [],
): QuickAddParseResult {
  const trimmed = rawInput.trim()
  if (!trimmed) {
    return {
      title: '',
      tags: normalizeTags([...presetTags]),
    }
  }

  const extracted: string[] = []
  const stripped = trimmed
    .replace(QUICK_ADD_TAG_TOKEN_RE, (_full, leadingSpace: string, token: string) => {
      const normalized = normalizeSingleTag(token, { maxCodePoints: MAX_TASK_TAG_LENGTH })
      if (!normalized)
        return _full
      extracted.push(normalized)
      return leadingSpace
    })
    .replace(/[ \t]{2,}/g, ' ')
    .trim()

  if (!stripped) {
    return {
      title: trimmed,
      tags: normalizeTags([...presetTags]),
    }
  }

  return {
    title: stripped,
    tags: normalizeTags([
      ...presetTags,
      ...extracted,
    ]),
  }
}

export function detectTrailingTagQuery(rawInput: string): TrailingTagQuery | null {
  const match = TRAILING_TAG_QUERY_RE.exec(rawInput)
  if (!match)
    return null
  const token = match[1] ?? ''
  const query = normalizeTagName(match[2] ?? '')
  const rangeEnd = rawInput.length
  const rangeStart = rangeEnd - token.length
  return {
    query,
    rangeStart,
    rangeEnd,
  }
}

export function getTagAutocompleteCandidates(options: {
  query?: string
  groupTags?: readonly string[]
  existingTags?: readonly string[]
  excludeTags?: readonly string[]
  limit?: number
}): string[] {
  const needle = normalizeTagName(options.query ?? '').toLowerCase()
  const excluded = new Set((options.excludeTags ?? []).map(tag => tagLookupKey(tag)).filter(Boolean))
  const seen = new Set<string>()
  const ordered = [
    ...(options.groupTags ?? []),
    ...(options.existingTags ?? []),
    ...PRESET_TAGS,
  ]
  const limit = options.limit ?? 8
  const candidates: string[] = []

  for (const raw of ordered) {
    const clean = normalizeTagName(raw)
    if (!clean)
      continue
    const key = clean.toLowerCase()
    if (seen.has(key) || excluded.has(key))
      continue
    if (needle && !key.includes(needle))
      continue
    seen.add(key)
    candidates.push(clean)
    if (candidates.length >= limit)
      break
  }

  return candidates
}

export function applyTagAutocomplete(rawInput: string, selectedTag: string): string {
  const cleanTag = normalizeSingleTag(selectedTag, { maxCodePoints: MAX_TASK_TAG_LENGTH })
  if (!cleanTag)
    return rawInput
  const trailing = detectTrailingTagQuery(rawInput)
  if (!trailing) {
    const prefix = rawInput.trimEnd()
    return prefix
      ? `${prefix} #${cleanTag} `
      : `#${cleanTag} `
  }
  return `${rawInput.slice(0, trailing.rangeStart)}#${cleanTag} `
}

export function groupTasksByTag<T>(
  items: readonly T[],
  getTags: (item: T) => readonly string[],
  options: {
    groupTags?: readonly string[]
    tagFilter?: TagFilter
    searchQuery?: string
  } = {},
): TagGroupBucket<T>[] {
  const pinnedTags = normalizeGroupTags(options.groupTags ?? [])
  const pinnedByKey = new Map<string, string>()
  const bucketsByKey = new Map<string, TagGroupBucket<T>>()

  for (const tag of pinnedTags) {
    const key = tagLookupKey(tag)
    if (!key || bucketsByKey.has(key))
      continue
    pinnedByKey.set(key, tag)
    bucketsByKey.set(key, {
      id: `tag:${key}`,
      label: tag,
      tag,
      isPinned: true,
      isUncategorized: false,
      items: [],
    })
  }

  const uncategorizedItems: T[] = []

  for (const item of items) {
    const rawTags = getTags(item)
    const cleanTags = rawTags
      .map(tag => normalizeTagName(tag))
      .filter(Boolean)

    if (cleanTags.length === 0) {
      uncategorizedItems.push(item)
      continue
    }

    let matchedPinnedKey: string | null = null
    for (const pinnedKey of pinnedByKey.keys()) {
      if (cleanTags.some(tag => tagLookupKey(tag) === pinnedKey)) {
        matchedPinnedKey = pinnedKey
        break
      }
    }

    if (matchedPinnedKey) {
      bucketsByKey.get(matchedPinnedKey)!.items.push(item)
      continue
    }

    const firstTag = cleanTags[0]!
    const firstKey = tagLookupKey(firstTag)
    let bucket = bucketsByKey.get(firstKey)
    if (!bucket) {
      bucket = {
        id: `tag:${firstKey}`,
        label: firstTag,
        tag: firstTag,
        isPinned: false,
        isUncategorized: false,
        items: [],
      }
      bucketsByKey.set(firstKey, bucket)
    }
    bucket.items.push(item)
  }

  const filter = options.tagFilter ?? { kind: 'all' }
  const hasSearch = Boolean(options.searchQuery?.trim())
  const buckets = Array.from(bucketsByKey.values())

  const pinnedBuckets = buckets.filter(bucket => bucket.isPinned)
  // Group position should not depend on the newest task in that group.
  const colorRank = (key: string) => Object.hasOwn(PRESET_COLOR_ALIASES, key)
    ? PRESET_COLOR_ALIASES[key]!
    : Number.MAX_SAFE_INTEGER
  const unpinnedBuckets = buckets
    .filter(bucket => !bucket.isPinned && bucket.items.length > 0)
    .sort((a, b) => {
      const left = tagLookupKey(a.label)
      const right = tagLookupKey(b.label)
      return colorRank(left) - colorRank(right) || (left < right
        ? -1
        : left > right
          ? 1
          : 0)
    })

  const result: TagGroupBucket<T>[] = []
  if (filter.kind === 'all' && !hasSearch) {
    result.push(...pinnedBuckets, ...unpinnedBuckets)
  }
  else {
    const filterKey = filter.kind === 'tag'
      ? tagLookupKey(filter.tag)
      : ''
    for (const bucket of [
      ...pinnedBuckets,
      ...unpinnedBuckets,
    ]) {
      const bucketKey = bucket.tag
        ? tagLookupKey(bucket.tag)
        : ''
      if (bucket.items.length > 0) {
        result.push(bucket)
      }
      else if (!hasSearch && filter.kind === 'tag' && bucket.isPinned && bucketKey === filterKey) {
        result.push(bucket)
      }
    }
  }

  if (uncategorizedItems.length > 0) {
    result.push({
      id: 'uncategorized',
      label: UNCATEGORIZED_GROUP_LABEL,
      tag: null,
      isPinned: false,
      isUncategorized: true,
      items: uncategorizedItems,
    })
  }

  return result
}
