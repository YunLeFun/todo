import type {
  PersonalListValue,
  PersonalTaskBody,
  PersonalTaskLinkedResource,
  PersonalTaskValue,
  SafeLinkInput,
  SharedTaskBody,
  SharedTaskChecklistItem,
  SharedTaskLinkedResource,
  SharedTaskValue,
  TodoStatus,
} from './types.js'
import { createHash, randomUUID } from 'node:crypto'
import { YunleTodoError } from './types.js'

export const MAX_SHARED_TASK_VALUE_BYTES = 32 * 1024
export const MAX_PERSONAL_VALUE_BYTES = 65_536
export const MAX_SHARED_LIST_TITLE_LENGTH = 200
export const MAX_PERSONAL_LIST_TITLE_LENGTH = 512
export const MAX_SHARED_CHECKLIST_ITEMS = 100
export const MAX_SHARED_LINKED_RESOURCES = 20
export const MAX_SHARED_TAGS = 10
export const MAX_SHARED_TAG_LENGTH = 32
export const MAX_SHARED_TITLE_LENGTH = 512
export const MAX_SHARED_BODY_LENGTH = 20_000

const VALID_STATUSES = new Set<TodoStatus>([
  'notStarted',
  'inProgress',
  'completed',
  'waitingOnOthers',
  'deferred',
])

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])
const textEncoder = new TextEncoder()

export function codePointLength(value: string): number {
  let count = 0
  for (const _ of value)
    count += 1
  return count
}

export function hasUnpairedSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code >= 0xD800 && code <= 0xDBFF) {
      const next = i + 1 < value.length
        ? value.charCodeAt(i + 1)
        : 0
      if (next < 0xDC00 || next > 0xDFFF)
        return true
      i += 1
    }
    else if (code >= 0xDC00 && code <= 0xDFFF) {
      return true
    }
  }
  return false
}

export function assertNoControlUnsafeText(value: string, label: string): void {
  if (value.includes('\0'))
    throw new YunleTodoError(400, 'invalid_input', `${label}不能包含空字符 (NUL)`)
  if (hasUnpairedSurrogate(value))
    throw new YunleTodoError(400, 'invalid_input', `${label}包含无效的 Unicode 代理项`)
}

export function isValidUuid(value: string): boolean {
  return UUID_RE.test(value.trim())
}

export function assertUuid(value: string, label = 'ID'): string {
  const trimmed = value.trim().toLowerCase()
  if (!UUID_RE.test(trimmed))
    throw new YunleTodoError(400, 'invalid_id', `${label} 必须是合法的 UUID`)
  return trimmed
}

export function parseTodoStatus(raw: string): TodoStatus {
  const trimmed = raw.trim() as TodoStatus
  if (!VALID_STATUSES.has(trimmed))
    throw new YunleTodoError(400, 'invalid_status', `无效的任务状态: ${raw}（可选: ${[...VALID_STATUSES].join(', ')}）`)
  return trimmed
}

export function normalizeOrigin(raw: string, label: string, allowLoopbackHttp = true): string {
  const trimmed = raw.trim()
  if (!trimmed || /\s/.test(trimmed))
    throw new YunleTodoError(400, 'invalid_origin', `${label} 格式无效`)
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  }
  catch {
    throw new YunleTodoError(400, 'invalid_origin', `${label} 不是合法的 URL`)
  }
  if (parsed.username || parsed.password || parsed.hash || parsed.search || parsed.pathname !== '/')
    throw new YunleTodoError(400, 'invalid_origin', `${label} 必须是纯 Origin（不含路径、查询或凭据）`)
  if (parsed.protocol === 'https:')
    return parsed.origin
  if (allowLoopbackHttp && parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname))
    return parsed.origin
  throw new YunleTodoError(400, 'invalid_origin', `${label} 必须使用 HTTPS（本机回环地址可使用 HTTP）`)
}

export function deterministicUuid(seed: string): string {
  const hash = createHash('sha256').update(seed).digest()
  hash[6] = (hash[6] & 0x0F) | 0x50
  hash[8] = (hash[8] & 0x3F) | 0x80
  const hex = hash.subarray(0, 16).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

export function validateLoopbackRedirectUri(raw: string): URL {
  const trimmed = raw.trim()
  if (!trimmed || /\s/.test(trimmed))
    throw new YunleTodoError(400, 'invalid_redirect_uri', 'redirectUri 不能包含空白字符')
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  }
  catch {
    throw new YunleTodoError(400, 'invalid_redirect_uri', 'redirectUri 不是合法的 URL')
  }
  const portNum = Number(parsed.port)
  if (
    parsed.protocol !== 'http:'
    || !LOOPBACK_HOSTS.has(parsed.hostname)
    || !parsed.port
    || !Number.isInteger(portNum)
    || portNum < 1
    || portNum > 65535
    || parsed.username
    || parsed.password
    || parsed.hash
  ) {
    throw new YunleTodoError(400, 'invalid_redirect_uri', 'redirectUri 必须是带显式端口 (1-65535) 的 http:// 回环地址，且不能包含凭据或 fragment')
  }
  return parsed
}

/**
 * Normalize tag matching server rules (`apps/server/src/todo/validation.ts`):
 * NFC, replace CR/LF/TAB with space, strip leading whitespace/`#`/`＃`, trim.
 * Preserves consecutive ordinary spaces so distinct server tags are never collapsed.
 */
export function normalizeTag(raw: string): string {
  assertNoControlUnsafeText(raw, '标签')
  const normalized = raw
    .normalize('NFC')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/^[\s#＃]+/, '')
    .trim()
  if (!normalized || codePointLength(normalized) > MAX_SHARED_TAG_LENGTH)
    throw new YunleTodoError(400, 'invalid_tag', `标签长度必须在 1-${MAX_SHARED_TAG_LENGTH} 个字符之间`)
  return normalized
}

export function validateListTitle(raw: string, scope: 'personal' | 'shared'): string {
  assertNoControlUnsafeText(raw, '清单名称')
  const trimmed = raw.trim()
  const maxLen = scope === 'shared'
    ? MAX_SHARED_LIST_TITLE_LENGTH
    : MAX_PERSONAL_LIST_TITLE_LENGTH
  if (!trimmed || codePointLength(trimmed) > maxLen)
    throw new YunleTodoError(400, 'invalid_title', `清单名称不能为空且不超过 ${maxLen} 个字符`)
  return trimmed
}

export function normalizePersonalTags(tags: string[]): string[] {
  const deduped: string[] = []
  const seen = new Set<string>()
  for (const raw of tags) {
    assertNoControlUnsafeText(raw, '标签')
    const clean = raw
      .normalize('NFC')
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/^[\s#＃]+/, '')
      .trim()
    if (!clean)
      throw new YunleTodoError(400, 'invalid_tag', '标签不能为空')
    const key = clean.toLowerCase()
    if (seen.has(key))
      continue
    seen.add(key)
    deduped.push(clean)
  }
  return deduped
}

export function normalizeTags(tags: string[]): string[] {
  const deduped: string[] = []
  const seen = new Set<string>()
  for (const raw of tags) {
    const clean = normalizeTag(raw)
    const key = clean.toLowerCase()
    if (seen.has(key))
      continue
    seen.add(key)
    deduped.push(clean)
  }
  if (deduped.length > MAX_SHARED_TAGS)
    throw new YunleTodoError(400, 'invalid_tags', `共享待办标签最多 ${MAX_SHARED_TAGS} 个`)
  return deduped
}

export function validateLinkedResource(input: SafeLinkInput): SharedTaskLinkedResource {
  const rawUrl = input.webUrl.trim()
  assertNoControlUnsafeText(rawUrl, '关联链接')
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  }
  catch {
    throw new YunleTodoError(400, 'invalid_link', `关联链接不是有效的 URL: ${rawUrl}`)
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname)
    throw new YunleTodoError(400, 'invalid_link', `关联链接仅支持 http/https 协议: ${rawUrl}`)
  if (parsed.href.length > 2048)
    throw new YunleTodoError(400, 'invalid_link', '关联链接长度不能超过 2048 个字符')

  const result: SharedTaskLinkedResource = {
    id: input.id?.trim() || randomUUID(),
    webUrl: parsed.href,
  }
  if (input.displayName !== undefined) {
    assertNoControlUnsafeText(input.displayName, '关联链接标题')
    const title = input.displayName.trim()
    if (title) {
      if (codePointLength(title) > 256)
        throw new YunleTodoError(400, 'invalid_link', '关联链接标题长度不能超过 256 个字符')
      result.displayName = title
    }
  }
  return result
}

function canonicalizeLinkUrl(raw: string): string {
  try {
    return new URL(raw.trim()).href
  }
  catch {
    return raw.trim()
  }
}

export function mergeLinkedResources(
  existing: Array<SharedTaskLinkedResource | PersonalTaskLinkedResource> | undefined,
  additions: SafeLinkInput[],
): SharedTaskLinkedResource[] {
  const result = existing
    ? existing.map(item => ({ ...item }))
    : []
  const byUrl = new Map<string, number>()
  for (let i = 0; i < result.length; i += 1) {
    const webUrl = result[i].webUrl
    if (webUrl)
      byUrl.set(canonicalizeLinkUrl(webUrl), i)
  }

  for (const input of additions) {
    const normalized = validateLinkedResource(input)
    const existingIndex = byUrl.get(normalized.webUrl)
    if (existingIndex !== undefined) {
      if (normalized.displayName && !result[existingIndex].displayName)
        result[existingIndex].displayName = normalized.displayName
      continue
    }
    if (result.length >= MAX_SHARED_LINKED_RESOURCES)
      throw new YunleTodoError(400, 'invalid_links', `关联链接数量不能超过 ${MAX_SHARED_LINKED_RESOURCES} 条`)
    byUrl.set(normalized.webUrl, result.length)
    result.push(normalized)
  }
  return result as SharedTaskLinkedResource[]
}

export function validateChecklistItems(items: SharedTaskChecklistItem[]): SharedTaskChecklistItem[] {
  if (items.length > MAX_SHARED_CHECKLIST_ITEMS)
    throw new YunleTodoError(400, 'invalid_checklist', `子步骤数量不能超过 ${MAX_SHARED_CHECKLIST_ITEMS} 条`)
  const seen = new Set<string>()
  return items.map((item) => {
    assertNoControlUnsafeText(item.id, '子步骤 id')
    assertNoControlUnsafeText(item.displayName, '子步骤名称')
    const id = item.id.trim()
    const displayName = item.displayName.trim()
    if (!id || codePointLength(id) > 64)
      throw new YunleTodoError(400, 'invalid_checklist', '子步骤 id 长度必须在 1-64 个字符之间')
    if (seen.has(id))
      throw new YunleTodoError(400, 'invalid_checklist', `子步骤 id 重复: ${id}`)
    seen.add(id)
    if (!displayName || codePointLength(displayName) > MAX_SHARED_TITLE_LENGTH)
      throw new YunleTodoError(400, 'invalid_checklist', `子步骤名称不能为空且不超过 ${MAX_SHARED_TITLE_LENGTH} 个字符`)
    return {
      id,
      displayName,
      isChecked: Boolean(item.isChecked),
    }
  })
}

export function appendNote(existingBody: SharedTaskBody | PersonalTaskBody | string | undefined, addition: string): SharedTaskBody {
  assertNoControlUnsafeText(addition, '备注')
  const trimmedAdd = addition.trim()
  const existing = typeof existingBody === 'string'
    ? existingBody
    : (existingBody?.content ?? '')
  if (!trimmedAdd)
    return { content: existing, contentType: 'text' }
  if (!existing.trim()) {
    if (codePointLength(trimmedAdd) > MAX_SHARED_BODY_LENGTH)
      throw new YunleTodoError(400, 'invalid_body', `备注长度不能超过 ${MAX_SHARED_BODY_LENGTH} 个字符`)
    return { content: trimmedAdd, contentType: 'text' }
  }
  const existingTrimmed = existing.trimEnd()
  if (existingTrimmed === trimmedAdd || existingTrimmed.endsWith(`\n\n${trimmedAdd}`))
    return { content: existing, contentType: 'text' }
  const combined = `${existingTrimmed}\n\n${trimmedAdd}`
  if (codePointLength(combined) > MAX_SHARED_BODY_LENGTH)
    throw new YunleTodoError(400, 'invalid_body', `备注长度不能超过 ${MAX_SHARED_BODY_LENGTH} 个字符`)
  return { content: combined, contentType: 'text' }
}

/**
 * Mirror PostgreSQL `jsonb::text` byte measurement (extra space after `:` and `,`).
 */
export function measurePgJsonbTextBytes(value: unknown): number {
  const serialize = (node: unknown): string => {
    if (node === null || typeof node !== 'object')
      return JSON.stringify(node)
    if (Array.isArray(node))
      return `[${node.map(serialize).join(', ')}]`
    const record = node as Record<string, unknown>
    const keys = Object.keys(record)
      .filter(key => record[key] !== undefined)
      .sort()
    return `{${keys.map(key => `${JSON.stringify(key)}: ${serialize(record[key])}`).join(', ')}}`
  }
  return textEncoder.encode(serialize(value)).byteLength
}

export function assertSharedTaskPayloadLimit(value: SharedTaskValue): void {
  assertNoControlUnsafeText(value.title, '标题')
  const trimmedTitle = value.title.trim()
  if (!trimmedTitle || codePointLength(trimmedTitle) > MAX_SHARED_TITLE_LENGTH)
    throw new YunleTodoError(400, 'invalid_title', `标题不能为空且不超过 ${MAX_SHARED_TITLE_LENGTH} 个字符`)
  if (!VALID_STATUSES.has(value.status))
    throw new YunleTodoError(400, 'invalid_status', `无效的任务状态: ${value.status}`)
  if (value.body) {
    assertNoControlUnsafeText(value.body.content, '备注')
    if (codePointLength(value.body.content) > MAX_SHARED_BODY_LENGTH)
      throw new YunleTodoError(400, 'invalid_body', `备注长度不能超过 ${MAX_SHARED_BODY_LENGTH} 个字符`)
  }
  if (value.tags)
    normalizeTags(value.tags)
  if (value.checklistItems)
    validateChecklistItems(value.checklistItems)
  if (value.linkedResources && value.linkedResources.length > MAX_SHARED_LINKED_RESOURCES)
    throw new YunleTodoError(400, 'invalid_links', `关联链接数量不能超过 ${MAX_SHARED_LINKED_RESOURCES} 条`)

  const compactBytes = textEncoder.encode(JSON.stringify(value)).byteLength
  if (compactBytes > MAX_SHARED_TASK_VALUE_BYTES || measurePgJsonbTextBytes(value) > MAX_SHARED_TASK_VALUE_BYTES)
    throw new YunleTodoError(413, 'payload_too_large', '共享任务载荷超出 32 KiB 上限')
}

export function assertPersonalListPayloadLimit(value: PersonalListValue): void {
  validateListTitle(value.title, 'personal')
  if (value.group !== undefined) {
    assertNoControlUnsafeText(value.group.id, '清单分组 ID')
    assertNoControlUnsafeText(value.group.name, '清单分组名称')
    if (!value.group.id.trim() || codePointLength(value.group.id) > 128)
      throw new YunleTodoError(400, 'invalid_group', '清单分组 ID 长度必须在 1-128 个字符之间')
    if (!value.group.name.trim() || codePointLength(value.group.name) > 512)
      throw new YunleTodoError(400, 'invalid_group', '清单分组名称长度必须在 1-512 个字符之间')
  }
  const compactBytes = textEncoder.encode(JSON.stringify(value)).byteLength
  if (compactBytes > MAX_PERSONAL_VALUE_BYTES || measurePgJsonbTextBytes(value) > MAX_PERSONAL_VALUE_BYTES)
    throw new YunleTodoError(413, 'payload_too_large', '个人清单载荷超出 64 KiB 上限')
}

export function assertPersonalTaskPayloadLimit(value: PersonalTaskValue): void {
  assertNoControlUnsafeText(value.title, '标题')
  const trimmedTitle = value.title.trim()
  if (!trimmedTitle || codePointLength(trimmedTitle) > MAX_SHARED_TITLE_LENGTH)
    throw new YunleTodoError(400, 'invalid_title', `标题不能为空且不超过 ${MAX_SHARED_TITLE_LENGTH} 个字符`)
  if (!VALID_STATUSES.has(value.status))
    throw new YunleTodoError(400, 'invalid_status', `无效的任务状态: ${value.status}`)
  if (value.listId !== undefined && value.listId !== null)
    assertUuid(value.listId, 'listId')
  if (value.tags !== undefined) {
    for (const tag of value.tags)
      assertNoControlUnsafeText(tag, '标签')
  }
  const compactBytes = textEncoder.encode(JSON.stringify(value)).byteLength
  if (compactBytes > MAX_PERSONAL_VALUE_BYTES || measurePgJsonbTextBytes(value) > MAX_PERSONAL_VALUE_BYTES)
    throw new YunleTodoError(413, 'payload_too_large', '个人待办载荷超出 64 KiB 上限')
}
