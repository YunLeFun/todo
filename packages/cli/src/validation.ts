import type {
  PersonalListValue,
  PersonalTaskAttachmentMeta,
  PersonalTaskBody,
  PersonalTaskLinkedResource,
  PersonalTaskValue,
  SafeLinkInput,
  SharedTaskBody,
  SharedTaskChecklistItem,
  SharedTaskLinkedResource,
  SharedTaskValue,
  TaskSortField,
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
export const MAX_ATTACHMENT_DOWNLOAD_BYTES = 10 * 1024 * 1024
export const ATTACHMENT_ID_RE = /^[\w.-]{8,128}$/
export const SHA256_HEX_RE = /^[0-9a-f]{64}$/i

const VALID_STATUSES = new Set<TodoStatus>([
  'notStarted',
  'inProgress',
  'completed',
  'waitingOnOthers',
  'deferred',
])

const VALID_SORT_FIELDS = new Set<TaskSortField>([
  'updated',
  'created',
  'due',
  'importance',
  'status',
])

const DATE_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const RELATIVE_TIME_RE = /^(\d+)([mhdw])$/i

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

export function parseTaskSortField(raw: string): TaskSortField {
  const trimmed = raw.trim().toLowerCase() as TaskSortField
  if (!VALID_SORT_FIELDS.has(trimmed))
    throw new YunleTodoError(400, 'invalid_args', `无效的排序字段: ${raw}（可选: ${[...VALID_SORT_FIELDS].join(', ')}）`)
  return trimmed
}

export function formatLocalDateKey(date = new Date()): string {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

export function validateDateKey(raw: string, label = '日期'): string {
  assertNoControlUnsafeText(raw, label)
  const trimmed = raw.trim()
  const match = DATE_KEY_RE.exec(trimmed)
  if (!match)
    throw new YunleTodoError(400, 'invalid_date', `${label}必须是 YYYY-MM-DD 格式: ${raw}`)
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const probe = new Date(year, month - 1, day)
  if (
    probe.getFullYear() !== year
    || probe.getMonth() !== month - 1
    || probe.getDate() !== day
  ) {
    throw new YunleTodoError(400, 'invalid_date', `${label}不是有效的日历日期: ${raw}`)
  }
  return trimmed
}

export function addLocalDays(date: Date, days: number): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days)
}

export function extractDueDateKey(raw: string | undefined): string | null {
  if (!raw)
    return null
  const trimmed = raw.trim()
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(trimmed)
  if (!match)
    return null
  const candidate = match[1]
  const [year, month, day] = candidate.split('-').map(Number)
  const probe = new Date(year, month - 1, day)
  if (
    probe.getFullYear() !== year
    || probe.getMonth() !== month - 1
    || probe.getDate() !== day
  ) {
    return null
  }
  return candidate
}

export function parseDueBeforeFilter(raw: string, now = new Date()): { dateKey?: string, timestampMs?: number } {
  const trimmed = raw.trim()
  if (!trimmed)
    throw new YunleTodoError(400, 'invalid_date', '截止筛选时间不能为空')
  if (trimmed.toLowerCase() === 'today') {
    return {
      dateKey: formatLocalDateKey(now),
    }
  }
  if (DATE_KEY_RE.test(trimmed)) {
    return {
      dateKey: validateDateKey(trimmed, '--due-before'),
    }
  }
  const parsed = Date.parse(trimmed)
  if (Number.isNaN(parsed))
    throw new YunleTodoError(400, 'invalid_date', `无效的截止筛选时间: ${raw}（支持 today / YYYY-MM-DD / ISO 时间）`)
  return { timestampMs: parsed }
}

function wallClockMsInTimeZone(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  ms: number,
  timeZone: string,
): number | null {
  try {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
    const naiveUtc = Date.UTC(year, month - 1, day, hour, minute, second, ms)
    let guess = naiveUtc
    for (let i = 0; i < 2; i += 1) {
      const parts = formatter.formatToParts(new Date(guess))
      const get = (type: string) => Number(parts.find(p => p.type === type)?.value ?? '0')
      const h = get('hour') === 24
        ? 0
        : get('hour')
      const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), h, get('minute'), get('second'), ms)
      const diff = naiveUtc - asUtc
      if (diff === 0)
        return guess
      guess += diff
    }
    return guess
  }
  catch {
    return null
  }
}

export function parseTaskDueTimestampMs(raw: string | undefined, timeZone?: string): number | null {
  if (!raw)
    return null
  const trimmed = raw.trim()
  if (!trimmed)
    return null
  const match = DATE_KEY_RE.exec(trimmed)
  if (match) {
    const year = Number(match[1])
    const month = Number(match[2])
    const day = Number(match[3])
    const probe = new Date(year, month - 1, day, 0, 0, 0, 0)
    if (
      probe.getFullYear() !== year
      || probe.getMonth() !== month - 1
      || probe.getDate() !== day
    ) {
      return null
    }
    return probe.getTime()
  }
  const hasExplicitOffset = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)
  if (!hasExplicitOffset && timeZone?.trim()) {
    const dtMatch = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/.exec(trimmed)
    if (dtMatch) {
      const zone = timeZone.trim()
      const ms = dtMatch[7]
        ? Number(dtMatch[7].padEnd(3, '0'))
        : 0
      const resolved = zone.toUpperCase() === 'UTC' || zone.toUpperCase() === 'GMT'
        ? Date.UTC(Number(dtMatch[1]), Number(dtMatch[2]) - 1, Number(dtMatch[3]), Number(dtMatch[4]), Number(dtMatch[5]), Number(dtMatch[6] ?? '0'), ms)
        : wallClockMsInTimeZone(Number(dtMatch[1]), Number(dtMatch[2]), Number(dtMatch[3]), Number(dtMatch[4]), Number(dtMatch[5]), Number(dtMatch[6] ?? '0'), ms, zone)
      if (resolved !== null && !Number.isNaN(resolved))
        return resolved
    }
  }
  const parsed = Date.parse(trimmed)
  return Number.isNaN(parsed)
    ? null
    : parsed
}

export function parseUpdatedSinceMs(raw: string, now = new Date()): number {
  const trimmed = raw.trim()
  if (!trimmed)
    throw new YunleTodoError(400, 'invalid_date', '更新时间筛选不能为空')
  if (trimmed.toLowerCase() === 'today')
    return new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0).getTime()
  const relMatch = RELATIVE_TIME_RE.exec(trimmed)
  if (relMatch) {
    const amount = Number(relMatch[1])
    const unit = relMatch[2].toLowerCase()
    if (!Number.isInteger(amount) || amount < 1)
      throw new YunleTodoError(400, 'invalid_date', `相对时间必须是正整数: ${raw}`)
    const unitMs = unit === 'm'
      ? 60_000
      : unit === 'h'
        ? 3_600_000
        : unit === 'd'
          ? 86_400_000
          : 7 * 86_400_000
    return now.getTime() - amount * unitMs
  }
  if (DATE_KEY_RE.test(trimmed)) {
    const valid = validateDateKey(trimmed, '--updated-since')
    const [year, month, day] = valid.split('-').map(Number)
    return new Date(year, month - 1, day, 0, 0, 0, 0).getTime()
  }
  const parsed = Date.parse(trimmed)
  if (Number.isNaN(parsed))
    throw new YunleTodoError(400, 'invalid_date', `无效的更新时间筛选: ${raw}（支持 today / YYYY-MM-DD / ISO / 如 24h、7d、2w、30m）`)
  return parsed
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

export function validateStepDisplayName(raw: string): string {
  assertNoControlUnsafeText(raw, '子步骤名称')
  const trimmed = raw.trim()
  if (!trimmed || codePointLength(trimmed) > MAX_SHARED_TITLE_LENGTH)
    throw new YunleTodoError(400, 'invalid_checklist', `子步骤名称不能为空且不超过 ${MAX_SHARED_TITLE_LENGTH} 个字符`)
  return trimmed
}

export function assertAttachmentId(raw: string): string {
  const trimmed = raw.trim()
  if (!ATTACHMENT_ID_RE.test(trimmed))
    throw new YunleTodoError(400, 'invalid_id', `attachmentId 格式无效: ${raw}`)
  return trimmed
}

function normalizeAttachmentMeta(raw: unknown): { meta: PersonalTaskAttachmentMeta | null, rawId: string | null } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    return { meta: null, rawId: null }
  const rec = raw as Record<string, unknown>
  const id = typeof rec.id === 'string'
    ? rec.id.trim()
    : ''
  const rawId = id || null
  if (!id || !ATTACHMENT_ID_RE.test(id))
    return { meta: null, rawId }
  const name = typeof rec.name === 'string'
    ? rec.name.trim()
    : ''
  const contentType = typeof rec.contentType === 'string'
    ? rec.contentType.trim().toLowerCase()
    : ''
  const size = typeof rec.size === 'number'
    ? rec.size
    : Number.NaN
  const sha256 = typeof rec.sha256 === 'string'
    ? rec.sha256.trim().toLowerCase()
    : ''
  if (!name || !contentType || !Number.isInteger(size) || size < 0 || size > MAX_ATTACHMENT_DOWNLOAD_BYTES || !SHA256_HEX_RE.test(sha256))
    return { meta: null, rawId }
  const meta: PersonalTaskAttachmentMeta = {
    id,
    name,
    contentType,
    size,
    sha256,
  }
  if (typeof rec.width === 'number' && Number.isInteger(rec.width) && rec.width > 0)
    meta.width = rec.width
  if (typeof rec.height === 'number' && Number.isInteger(rec.height) && rec.height > 0)
    meta.height = rec.height
  if (typeof rec.createdAt === 'string' && rec.createdAt.trim())
    meta.createdAt = rec.createdAt.trim()
  return { meta, rawId }
}

export function parsePersonalTaskAttachments(raw: unknown): PersonalTaskAttachmentMeta[] {
  if (!Array.isArray(raw))
    return []
  const result: PersonalTaskAttachmentMeta[] = []
  for (const item of raw) {
    const { meta } = normalizeAttachmentMeta(item)
    if (meta)
      result.push(meta)
  }
  return result
}

export function parsePersonalTaskAttachmentEntries(raw: unknown): Array<{
  raw: Record<string, unknown>
  id: string
  meta: PersonalTaskAttachmentMeta | null
}> {
  if (!Array.isArray(raw))
    return []
  const entries: Array<{ raw: Record<string, unknown>, id: string, meta: PersonalTaskAttachmentMeta | null }> = []
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item))
      continue
    const rec = item as Record<string, unknown>
    const { meta, rawId } = normalizeAttachmentMeta(rec)
    if (!rawId)
      continue
    entries.push({ raw: rec, id: rawId, meta })
  }
  return entries
}

export function buildSafeAttachmentFilename(id: string, rawName: string): string {
  const safeId = id.replace(/[^\w.-]/g, '_').slice(0, 128) || 'attachment'
  const stripped = rawName
    .normalize('NFC')
    .replaceAll('\0', '')
    .replace(/[/\\]/g, '_')
    .replace(/\.{2,}/g, '_')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1F\x7F-\x9F]/g, '_')
    .trim()
  const baseName = stripped.replace(/^[._-]+/, '') || 'file'
  const dotIdx = baseName.lastIndexOf('.')
  const ext = dotIdx > 0 && baseName.length - dotIdx <= 12
    ? baseName.slice(dotIdx).replace(/[^\w.]/g, '')
    : ''
  const rawStem = (ext
    ? baseName.slice(0, dotIdx)
    : baseName)
    .replace(/[.\s]+$/g, '') || 'file'
  const fixedBytes = textEncoder.encode(safeId).byteLength + 1 + textEncoder.encode(ext).byteLength
  const maxStemBytes = Math.max(1, 255 - fixedBytes)
  let stem = ''
  let usedBytes = 0
  for (const ch of rawStem) {
    const chBytes = textEncoder.encode(ch).byteLength
    if (usedBytes + chBytes > maxStemBytes)
      break
    stem += ch
    usedBytes += chBytes
  }
  stem = stem.replace(/[.\s]+$/g, '') || 'file'
  return `${safeId}-${stem}${ext}`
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
  if (typeof value.myDayDate === 'string')
    assertNoControlUnsafeText(value.myDayDate, 'myDayDate')
  if (value.tags !== undefined) {
    for (const tag of value.tags)
      assertNoControlUnsafeText(tag, '标签')
  }
  const compactBytes = textEncoder.encode(JSON.stringify(value)).byteLength
  if (compactBytes > MAX_PERSONAL_VALUE_BYTES || measurePgJsonbTextBytes(value) > MAX_PERSONAL_VALUE_BYTES)
    throw new YunleTodoError(413, 'payload_too_large', '个人待办载荷超出 64 KiB 上限')
}
