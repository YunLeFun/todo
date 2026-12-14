export const MAX_TASK_CATEGORIES = 10
export const MAX_TASK_CATEGORY_LENGTH = 32
export const MAX_CATEGORY_LENGTH = MAX_TASK_CATEGORY_LENGTH
export const MAX_PERSONAL_IMPORT_CATEGORIES = 20
export const MAX_PERSONAL_IMPORT_CATEGORY_LENGTH = 64

export const PRESET_CATEGORIES = [
  '红色类别',
  '橙色类别',
  '黄色类别',
  '绿色类别',
  '蓝色类别',
  '紫色类别',
] as const

export interface CategoryCountItem {
  label: string
  count: number
}

export interface CategoryColorStyle {
  index: number
  dot: string
  pill: string
  activePill: string
}

const CATEGORY_COLOR_STYLES: readonly CategoryColorStyle[] = [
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

export function normalizeCategoryName(raw: string): string {
  return stripUnsafeCharacters(raw)
    .normalize('NFC')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/^[\s#＃]+/, '')
    .trim()
}

export function normalizeSingleCategory(
  raw: string,
  options: { maxCodePoints?: number } = {},
): string {
  const clean = normalizeCategoryName(raw)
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
 * Losslessly read stored/imported task categories without truncating legacy values.
 */
export function readTaskCategories(raw: unknown): string[] {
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

export function normalizeCategories(
  raw: unknown,
  options: { maxItems?: number, maxCodePoints?: number } = {
    maxItems: MAX_TASK_CATEGORIES,
    maxCodePoints: MAX_TASK_CATEGORY_LENGTH,
  },
): string[] {
  if (!Array.isArray(raw))
    return []
  const maxItems = options.maxItems ?? MAX_TASK_CATEGORIES
  const maxCodePoints = options.maxCodePoints
  const result: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string')
      continue
    const clean = normalizeSingleCategory(item, { maxCodePoints })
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

export function mergeNewCategory(
  existing: string[],
  rawInput: string,
): { next: string[], added: string | null, error: string | null } {
  const cleaned = normalizeCategoryName(rawInput)
  if (!cleaned)
    return { next: existing, added: null, error: null }
  if (Array.from(cleaned).length > MAX_TASK_CATEGORY_LENGTH) {
    return {
      next: existing,
      added: null,
      error: `单个标签不能超过 ${MAX_TASK_CATEGORY_LENGTH} 个字符`,
    }
  }
  const key = cleaned.toLowerCase()
  if (existing.some(item => item.normalize('NFC').toLowerCase() === key))
    return { next: existing, added: null, error: null }
  if (existing.length >= MAX_TASK_CATEGORIES) {
    return {
      next: existing,
      added: null,
      error: `每条待办最多添加 ${MAX_TASK_CATEGORIES} 个标签`,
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

export function categoryCanonicalKey(raw: string): string {
  return normalizeCategoryName(raw).toLowerCase()
}

export function categoriesEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((val, idx) => val === b[idx])
}

export function extractCategoryCounts(
  tasks: Iterable<{ categories?: unknown }>,
): CategoryCountItem[] {
  const counts = new Map<string, CategoryCountItem>()
  for (const item of tasks) {
    for (const tag of readTaskCategories(item.categories)) {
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

export function matchesCategorySearch(rawCategories: unknown, rawQuery: string): boolean {
  const trimmed = rawQuery.trim()
  if (!trimmed)
    return false
  const tagNeedle = trimmed.replace(/^[#＃]+/, '').trim().normalize('NFC').toLowerCase()
  if (!tagNeedle)
    return false
  const categories = readTaskCategories(rawCategories)
  return categories.some(cat => cat.toLowerCase().includes(tagNeedle))
}

export function getCategoryColorIndex(name: string): number {
  const key = normalizeCategoryName(name).toLowerCase() || name.trim().normalize('NFC').toLowerCase()
  if (Object.hasOwn(PRESET_COLOR_ALIASES, key))
    return PRESET_COLOR_ALIASES[key]!
  let hash = 0
  for (let i = 0; i < key.length; i += 1) {
    hash = ((hash * 31) + key.charCodeAt(i)) >>> 0
  }
  return hash % CATEGORY_COLOR_STYLES.length
}

export function getCategoryColorStyle(name: string): CategoryColorStyle {
  return CATEGORY_COLOR_STYLES[getCategoryColorIndex(name)]!
}
