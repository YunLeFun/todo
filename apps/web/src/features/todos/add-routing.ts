import { MAX_TASK_TAG_LENGTH, MAX_TASK_TAGS, normalizeTagName, normalizeTags } from '@/features/sync/tags'

export type DraftTarget
  = | { kind: 'inbox' }
    | { kind: 'personal', listId: string }
    | { kind: 'shared', listId: string, membershipInstanceId: string }

// Match locally so neither list names nor tag inventories leave the device.
// <smart-add-topics:start>
export const TOPICS: readonly (readonly string[])[] = [
  ['购物', '采购', '买', '超市'],
  [
    '工作',
    '开会',
    '会议',
    '周报',
    '月报',
    '季度报告',
    '汇报',
  ],
  ['运动', '健身', '跑步', '游泳', '训练'],
  ['bug', '闪退', '崩溃', '修复'],
  ['学习', '复习', '背单词', '课程'],
]
// <smart-add-topics:end>

function isAsciiAlphaNum(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 48 && code <= 57)
}

export function containsToken(haystack: string, needle: string): boolean {
  const text = haystack.trim().toLowerCase()
  const token = needle.trim().toLowerCase()
  if (!text || !token)
    return false

  const startsAscii = isAsciiAlphaNum(token.charCodeAt(0))
  const endsAscii = isAsciiAlphaNum(token.charCodeAt(token.length - 1))
  if (!startsAscii && !endsAscii)
    return text.includes(token)

  let startIndex = 0
  while (startIndex <= text.length - token.length) {
    const idx = text.indexOf(token, startIndex)
    if (idx === -1)
      return false
    const after = idx + token.length
    const leftOk = !startsAscii || idx === 0 || !isAsciiAlphaNum(text.charCodeAt(idx - 1))
    const rightOk = !endsAscii || after === text.length || !isAsciiAlphaNum(text.charCodeAt(after))
    if (leftOk && rightOk)
      return true
    startIndex = idx + 1
  }
  return false
}

export function matchesTopic(title: string, name: string): boolean {
  const cleanTitle = title.trim()
  const cleanName = name.trim()
  if (!cleanTitle || !cleanName)
    return false
  if (containsToken(cleanTitle, cleanName))
    return true
  const lowerName = cleanName.toLowerCase()
  return TOPICS.some(words =>
    words.some(word => word.toLowerCase() === lowerName)
    && words.some(word => containsToken(cleanTitle, word)),
  )
}

export function suggestList(title: string, lists: readonly { id: string, title: string }[]): string {
  const matches = lists.filter(list => matchesTopic(title, list.title))
  return matches.length === 1
    ? matches[0]!.id
    : ''
}

export function suggestTags(
  title: string,
  candidateTags: readonly string[],
  explicitTags: readonly string[] = [],
  presetTag?: string | null,
): string[] {
  const explicitKeys = new Set(
    explicitTags
      .map(tag => normalizeTagName(tag).toLowerCase())
      .filter(Boolean),
  )

  const cleanPreset = presetTag
    ? normalizeTagName(presetTag)
    : ''
  const validPreset = (
    cleanPreset
    && Array.from(cleanPreset).length <= MAX_TASK_TAG_LENGTH
    && !explicitKeys.has(cleanPreset.toLowerCase())
  )
    ? cleanPreset
    : ''
  const presetKey = validPreset.toLowerCase()

  const suggestions: string[] = []
  const seen = new Set<string>()
  for (const raw of candidateTags) {
    const clean = normalizeTagName(raw)
    if (!clean || Array.from(clean).length > MAX_TASK_TAG_LENGTH)
      continue
    const key = clean.toLowerCase()
    if (explicitKeys.has(key) || (presetKey && key === presetKey) || seen.has(key))
      continue
    seen.add(key)
    if (matchesTopic(title, clean)) {
      suggestions.push(clean)
      if (suggestions.length >= 2)
        break
    }
  }

  const combined = validPreset
    ? [validPreset, ...suggestions]
    : suggestions
  return combined.slice(0, MAX_TASK_TAGS)
}

export function normalizeCombinedTags(
  explicitTags: readonly string[],
  inheritedTags: readonly string[],
): string[] {
  return normalizeTags([
    ...explicitTags,
    ...inheritedTags,
  ], {
    maxItems: MAX_TASK_TAGS,
    maxCodePoints: MAX_TASK_TAG_LENGTH,
  })
}

export function formatPartialSaveError(
  savedCount: number,
  remainingCount: number,
  detail: string,
): string {
  return savedCount > 0
    ? `已保存前 ${savedCount} 条待办，剩余 ${remainingCount} 条未保存：${detail}`
    : detail
}

export const SMART_ADD_MAX_DRAFTS = 20
export const SMART_ADD_MAX_TITLE_LENGTH = 200

export type DirectDraftParseResult
  = | { ok: true, titles: string[] }
    | { ok: false, reason: 'empty' | 'too_many_lines' | 'line_too_long', message: string }

export function parseDirectDraftTitles(raw: string): DirectDraftParseResult {
  const titles = raw
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)

  if (!titles.length)
    return { ok: false, reason: 'empty', message: '请输入待办内容' }

  if (titles.length > SMART_ADD_MAX_DRAFTS) {
    return {
      ok: false,
      reason: 'too_many_lines',
      message: '直接添加一次最多支持 20 条待办，请减少行数或使用智能识别',
    }
  }

  if (titles.some(title => title.length > SMART_ADD_MAX_TITLE_LENGTH)) {
    return {
      ok: false,
      reason: 'line_too_long',
      message: '单条待办标题不能超过 200 个字符，请换行拆分或使用智能识别',
    }
  }

  return { ok: true, titles }
}

export function encodePersonalTarget(listId = ''): string {
  return `p:${listId}`
}

export function encodeSharedTarget(listId: string, membershipInstanceId: string): string {
  return `s:${listId}:${membershipInstanceId}`
}

export function parseDraftTarget(value: string): DraftTarget {
  if (value.startsWith('s:')) {
    const rest = value.slice(2)
    const sep = rest.indexOf(':')
    if (sep === -1)
      return { kind: 'shared', listId: rest, membershipInstanceId: '' }
    return {
      kind: 'shared',
      listId: rest.slice(0, sep),
      membershipInstanceId: rest.slice(sep + 1),
    }
  }
  if (value.startsWith('p:')) {
    const listId = value.slice(2)
    return listId
      ? { kind: 'personal', listId }
      : { kind: 'inbox' }
  }
  return { kind: 'inbox' }
}
