import type {
  SharedTaskChecklistItem,
  SharedTaskDueDateTime,
  SharedTaskLinkedResource,
  SharedTaskValue,
} from './types.js'
import { sha256Hex } from '../crypto.js'
import {
  canonicalJsonStringify,
  codePointLength,
  hasUnpairedSurrogate,
  isPlainObject,
  MAX_INT32_VERSION,
  measurePgJsonbTextBytes,
  MutationValidationError,
  normalizeTagName,
  parseUuidToCanonical,
  VALID_STATUSES,
} from '../todo/validation.js'

export const MAX_SHARED_MUTATION_BODY_BYTES = 40 * 1024
export const MAX_SHARED_TASK_VALUE_BYTES = 32 * 1024
export const MAX_SHARED_META_BODY_BYTES = 4 * 1024
export const MAX_SHARED_CHECKLIST_ITEMS = 100
export const MAX_SHARED_LINKED_RESOURCES = 20
export const MAX_SHARED_TAGS = 10
export const MAX_SHARED_GROUP_TAGS = 50
export const MAX_SHARED_TAG_LENGTH = 32
export const MAX_SHARED_AVATAR_URL_LENGTH = 512

const ALLOWED_TASK_KEYS = new Set([
  'title',
  'status',
  'importance',
  'body',
  'dueDateTime',
  'checklistItems',
  'linkedResources',
  'tags',
  'assigneeUid',
])

const VALID_IMPORTANCE = new Set(['low', 'normal', 'high'])
const INVITE_TOKEN_RE = /^[\w-]{20,128}$/
const KNOWN_REVISION_RE = /^[1-9]\d{0,18}$/
const textEncoder = new TextEncoder()

export interface ValidatedSharedMutationInput {
  mutationId: string
  taskId: string
  membershipInstanceId: string
  expectedVersion: number
  value: SharedTaskValue | null
  requestHash: string
}

function assertNoNul(value: string, code: string, label: string): void {
  if (value.includes('\0'))
    throw new MutationValidationError(400, code, `${label} 不能包含空字符 (NUL)`)
}

export function validateSharedUuid(raw: unknown, code = 'invalid_id', label = 'ID'): string {
  if (typeof raw !== 'string')
    throw new MutationValidationError(400, code, `${label} 必须是合法的 UUID`)
  const canonical = parseUuidToCanonical(raw.trim())
  if (!canonical)
    throw new MutationValidationError(400, code, `${label} 必须是合法的 UUID`)
  return canonical
}

export function validateSharedListTitle(raw: unknown): string {
  if (typeof raw !== 'string')
    throw new MutationValidationError(400, 'invalid_title', '共享清单名称不能为空且不超过 200 个字符')
  assertNoNul(raw, 'invalid_title', '共享清单名称')
  const trimmed = raw.trim()
  if (!trimmed || codePointLength(trimmed) > 200)
    throw new MutationValidationError(400, 'invalid_title', '共享清单名称不能为空且不超过 200 个字符')
  return trimmed
}

export function validateSharedGroupTags(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length > MAX_SHARED_GROUP_TAGS)
    throw new MutationValidationError(400, 'invalid_group_tags', `分组标签数量不能超过 ${MAX_SHARED_GROUP_TAGS} 个`)
  if (raw.length === 0)
    return []

  const deduped: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string')
      throw new MutationValidationError(400, 'invalid_group_tags', '分组标签必须是字符串')
    assertNoNul(item, 'invalid_group_tags', '分组标签')
    if (hasUnpairedSurrogate(item))
      throw new MutationValidationError(400, 'invalid_group_tags', '分组标签包含无效的 Unicode 代理项')
    const clean = normalizeTagName(item)
    if (!clean || codePointLength(clean) > MAX_SHARED_TAG_LENGTH)
      throw new MutationValidationError(400, 'invalid_group_tags', `分组标签长度必须在 1-${MAX_SHARED_TAG_LENGTH} 个字符之间`)
    const key = clean.toLowerCase()
    if (seen.has(key))
      continue
    seen.add(key)
    deduped.push(clean)
  }
  return deduped
}

export function validateSharedListPatchInput(rawBody: unknown): {
  title?: string
  allowCollaboratorDelete?: boolean
  groupTags?: string[]
} {
  if (!isPlainObject(rawBody))
    throw new MutationValidationError(400, 'invalid_request', '请求体必须是 JSON 对象')
  for (const key of Object.keys(rawBody)) {
    if (key !== 'title' && key !== 'allowCollaboratorDelete' && key !== 'groupTags')
      throw new MutationValidationError(400, 'invalid_request', `不支持的共享清单字段: ${key}`)
  }

  const patch: { title?: string, allowCollaboratorDelete?: boolean, groupTags?: string[] } = {}
  if (rawBody.title !== undefined)
    patch.title = validateSharedListTitle(rawBody.title)

  if (rawBody.allowCollaboratorDelete !== undefined) {
    if (typeof rawBody.allowCollaboratorDelete !== 'boolean')
      throw new MutationValidationError(400, 'invalid_request', 'allowCollaboratorDelete 必须是布尔值')
    patch.allowCollaboratorDelete = rawBody.allowCollaboratorDelete
  }

  if (rawBody.groupTags !== undefined)
    patch.groupTags = validateSharedGroupTags(rawBody.groupTags)

  if (patch.title === undefined && patch.allowCollaboratorDelete === undefined && patch.groupTags === undefined)
    throw new MutationValidationError(400, 'invalid_request', '至少需要提供 title、allowCollaboratorDelete 或 groupTags')

  return patch
}

export function validateSharedRenameTagInput(rawBody: unknown): {
  fromTag: string
  toTag: string
} {
  if (!isPlainObject(rawBody))
    throw new MutationValidationError(400, 'invalid_request', '请求体必须是 JSON 对象')
  for (const key of Object.keys(rawBody)) {
    if (key !== 'fromTag' && key !== 'toTag')
      throw new MutationValidationError(400, 'invalid_request', `不支持的标签重命名字段: ${key}`)
  }

  if (typeof rawBody.fromTag !== 'string')
    throw new MutationValidationError(400, 'invalid_tag', 'fromTag 不能为空')
  assertNoNul(rawBody.fromTag, 'invalid_tag', 'fromTag')
  if (hasUnpairedSurrogate(rawBody.fromTag))
    throw new MutationValidationError(400, 'invalid_tag', 'fromTag 包含无效的 Unicode 代理项')
  const fromTag = rawBody.fromTag.trim().replace(/[\r\n\t]+/g, ' ').replace(/^#+\s*/, '').trim()
  if (!fromTag || codePointLength(fromTag) > 64)
    throw new MutationValidationError(400, 'invalid_tag', '原标签名称无效')

  if (typeof rawBody.toTag !== 'string')
    throw new MutationValidationError(400, 'invalid_tag', 'toTag 不能为空')
  assertNoNul(rawBody.toTag, 'invalid_tag', 'toTag')
  if (hasUnpairedSurrogate(rawBody.toTag))
    throw new MutationValidationError(400, 'invalid_tag', 'toTag 包含无效的 Unicode 代理项')
  const toTag = normalizeTagName(rawBody.toTag)
  if (!toTag || codePointLength(toTag) > MAX_SHARED_TAG_LENGTH)
    throw new MutationValidationError(400, 'invalid_tag', `目标标签长度必须在 1-${MAX_SHARED_TAG_LENGTH} 个字符之间`)

  if (fromTag === toTag)
    throw new MutationValidationError(400, 'invalid_tag', '新旧标签名称完全相同，无需修改')

  return { fromTag, toTag }
}

export function rewriteTagArray(
  tags: string[],
  fromTag: string,
  toTag: string,
): { changed: boolean, next: string[] } {
  const fromKey = fromTag.toLowerCase()
  let hasMatch = false
  for (const tag of tags) {
    if (tag.toLowerCase() === fromKey) {
      hasMatch = true
      break
    }
  }
  if (!hasMatch)
    return { changed: false, next: tags }

  const next: string[] = []
  const seen = new Set<string>()
  for (const tag of tags) {
    const mapped = tag.toLowerCase() === fromKey
      ? toTag
      : tag
    const key = mapped.toLowerCase()
    if (seen.has(key))
      continue
    seen.add(key)
    next.push(mapped)
  }

  const changed = next.length !== tags.length || next.some((item, idx) => item !== tags[idx])
  return { changed, next }
}

export function validateSharedDisplayName(raw: unknown): string {
  if (typeof raw !== 'string')
    throw new MutationValidationError(400, 'invalid_display_name', '昵称不能为空且不超过 80 个字符')
  assertNoNul(raw, 'invalid_display_name', '昵称')
  const trimmed = raw.trim()
  if (!trimmed || codePointLength(trimmed) > 80)
    throw new MutationValidationError(400, 'invalid_display_name', '昵称不能为空且不超过 80 个字符')
  return trimmed
}

export function validateOptionalSharedDisplayName(raw: unknown, fallback = '协作者'): string {
  if (raw === undefined || raw === null)
    return fallback
  if (typeof raw !== 'string')
    throw new MutationValidationError(400, 'invalid_display_name', '昵称格式无效')
  assertNoNul(raw, 'invalid_display_name', '昵称')
  const trimmed = raw.trim()
  if (!trimmed)
    return fallback
  if (codePointLength(trimmed) > 80)
    throw new MutationValidationError(400, 'invalid_display_name', '昵称长度不能超过 80 个字符')
  return trimmed
}

export function isLoopbackHost(host: string): boolean {
  const lower = host.trim().toLowerCase()
  return lower === 'localhost'
    || lower === '127.0.0.1'
    || lower === '::1'
    || lower === '[::1]'
    || lower.endsWith('.localhost')
}

export function isLoopbackOrigin(origin: string | undefined | null): boolean {
  if (!origin)
    return false
  try {
    return isLoopbackHost(new URL(origin).hostname)
  }
  catch {
    return false
  }
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1F || code === 0x7F)
      return true
  }
  return false
}

export function validateOptionalSharedAvatarUrl(
  raw: unknown,
  options?: { allowLoopbackHttp?: boolean },
): { provided: boolean, url: string | null } {
  if (raw === undefined)
    return { provided: false, url: null }
  if (raw === null)
    return { provided: true, url: null }
  if (typeof raw !== 'string')
    throw new MutationValidationError(400, 'invalid_avatar_url', '头像链接格式无效')
  if (hasControlChar(raw))
    throw new MutationValidationError(400, 'invalid_avatar_url', '头像链接不能包含控制字符')

  const trimmed = raw.trim()
  if (!trimmed)
    return { provided: true, url: null }
  if (trimmed.length > MAX_SHARED_AVATAR_URL_LENGTH)
    throw new MutationValidationError(400, 'invalid_avatar_url', '头像链接长度不能超过 512 个字符')

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  }
  catch {
    throw new MutationValidationError(400, 'invalid_avatar_url', '头像链接不是有效的 URL')
  }

  if (parsed.username || parsed.password || !parsed.hostname)
    throw new MutationValidationError(400, 'invalid_avatar_url', '头像链接不能包含认证信息')

  const isHttps = parsed.protocol === 'https:'
  const isAllowedLoopbackHttp = parsed.protocol === 'http:'
    && Boolean(options?.allowLoopbackHttp)
    && isLoopbackHost(parsed.hostname)

  if (!isHttps && !isAllowedLoopbackHttp)
    throw new MutationValidationError(400, 'invalid_avatar_url', '头像链接仅支持 HTTPS 协议')

  const normalized = parsed.href
  if (normalized.length > MAX_SHARED_AVATAR_URL_LENGTH)
    throw new MutationValidationError(400, 'invalid_avatar_url', '头像链接长度不能超过 512 个字符')

  return { provided: true, url: normalized }
}

export function validateInviteToken(raw: unknown): string {
  if (typeof raw !== 'string')
    throw new MutationValidationError(400, 'invalid_token', '邀请口令格式无效')
  const trimmed = raw.trim()
  if (!INVITE_TOKEN_RE.test(trimmed))
    throw new MutationValidationError(400, 'invalid_token', '邀请口令格式无效')
  return trimmed
}

export function validateCreateInviteInput(rawBody: unknown): { expiresInHours: number, maxUses: number } {
  if (rawBody === undefined || rawBody === null)
    return { expiresInHours: 168, maxUses: 20 }
  if (!isPlainObject(rawBody))
    throw new MutationValidationError(400, 'invalid_request', '请求体必须是 JSON 对象')
  for (const key of Object.keys(rawBody)) {
    if (key !== 'expiresInHours' && key !== 'maxUses')
      throw new MutationValidationError(400, 'invalid_request', `不支持的邀请参数: ${key}`)
  }

  let expiresInHours = 168
  if (rawBody.expiresInHours !== undefined) {
    if (
      typeof rawBody.expiresInHours !== 'number'
      || !Number.isInteger(rawBody.expiresInHours)
      || rawBody.expiresInHours < 1
      || rawBody.expiresInHours > 720
    ) {
      throw new MutationValidationError(400, 'invalid_invite_expiry', 'expiresInHours 必须是 1 到 720 之间的整数')
    }
    expiresInHours = rawBody.expiresInHours
  }

  let maxUses = 20
  if (rawBody.maxUses !== undefined) {
    if (
      typeof rawBody.maxUses !== 'number'
      || !Number.isInteger(rawBody.maxUses)
      || rawBody.maxUses < 1
      || rawBody.maxUses > 50
    ) {
      throw new MutationValidationError(400, 'invalid_invite_max_uses', 'maxUses 必须是 1 到 50 之间的整数')
    }
    maxUses = rawBody.maxUses
  }

  return { expiresInHours, maxUses }
}

export function parseKnownRevisionHeader(ifNoneMatch: string | undefined, queryKnownRevision: string | undefined): string | null {
  if (queryKnownRevision !== undefined) {
    const trimmed = queryKnownRevision.trim()
    if (!KNOWN_REVISION_RE.test(trimmed))
      throw new MutationValidationError(400, 'invalid_revision', 'knownRevision 格式无效')
    return trimmed
  }
  if (!ifNoneMatch)
    return null
  const trimmedHeader = ifNoneMatch.trim()
  if (!trimmedHeader)
    return null
  if (trimmedHeader === '*')
    return '*'

  const tags: string[] = []
  const seen = new Set<string>()
  for (const rawPart of trimmedHeader.split(',')) {
    const part = rawPart.trim()
    if (!part)
      continue
    if (part === '*')
      return '*'
    const withoutWeak = part.replace(/^W\//i, '').trim()
    const unquoted = (withoutWeak.startsWith('"') && withoutWeak.endsWith('"') && withoutWeak.length >= 2)
      ? withoutWeak.slice(1, -1).trim()
      : withoutWeak
    if (KNOWN_REVISION_RE.test(unquoted) && !seen.has(unquoted)) {
      seen.add(unquoted)
      tags.push(unquoted)
    }
  }
  return tags.length > 0
    ? tags.join(',')
    : null
}

function validateSharedDueDateTime(raw: unknown): SharedTaskDueDateTime {
  if (!isPlainObject(raw))
    throw new MutationValidationError(400, 'invalid_value', 'dueDateTime 必须是对象')
  for (const key of Object.keys(raw)) {
    if (key !== 'dateTime' && key !== 'timeZone')
      throw new MutationValidationError(400, 'invalid_value', `dueDateTime 不支持字段: ${key}`)
  }
  if (typeof raw.dateTime !== 'string' || !raw.dateTime.trim() || raw.dateTime.length > 64 || Number.isNaN(Date.parse(raw.dateTime)))
    throw new MutationValidationError(400, 'invalid_value', 'dueDateTime.dateTime 必须是合法的 ISO 日期字符串')
  const result: SharedTaskDueDateTime = {
    dateTime: raw.dateTime.trim(),
  }
  if (raw.timeZone !== undefined) {
    if (typeof raw.timeZone !== 'string' || !raw.timeZone.trim() || codePointLength(raw.timeZone) > 100)
      throw new MutationValidationError(400, 'invalid_value', 'dueDateTime.timeZone 格式无效')
    assertNoNul(raw.timeZone, 'invalid_value', 'dueDateTime.timeZone')
    result.timeZone = raw.timeZone.trim()
  }
  return result
}

function validateSharedChecklistItems(raw: unknown): SharedTaskChecklistItem[] {
  if (!Array.isArray(raw) || raw.length > MAX_SHARED_CHECKLIST_ITEMS)
    throw new MutationValidationError(400, 'invalid_value', `子步骤数量不能超过 ${MAX_SHARED_CHECKLIST_ITEMS} 条`)
  const seenIds = new Set<string>()
  return raw.map((item) => {
    if (!isPlainObject(item))
      throw new MutationValidationError(400, 'invalid_value', '子步骤项必须是对象')
    for (const key of Object.keys(item)) {
      if (key !== 'id' && key !== 'displayName' && key !== 'isChecked')
        throw new MutationValidationError(400, 'invalid_value', `子步骤不支持字段: ${key}`)
    }
    if (typeof item.id !== 'string' || !item.id.trim() || codePointLength(item.id.trim()) > 64)
      throw new MutationValidationError(400, 'invalid_value', '子步骤 id 长度必须在 1-64 个字符之间')
    assertNoNul(item.id, 'invalid_value', '子步骤 id')
    const normalizedId = item.id.trim()
    if (seenIds.has(normalizedId))
      throw new MutationValidationError(400, 'invalid_value', '子步骤 id 不能重复')
    seenIds.add(normalizedId)
    if (typeof item.displayName !== 'string' || !item.displayName.trim() || codePointLength(item.displayName.trim()) > 512)
      throw new MutationValidationError(400, 'invalid_value', '子步骤名称不能为空且不超过 512 个字符')
    assertNoNul(item.displayName, 'invalid_value', '子步骤名称')
    if (typeof item.isChecked !== 'boolean')
      throw new MutationValidationError(400, 'invalid_value', '子步骤 isChecked 必须是布尔值')
    return {
      id: normalizedId,
      displayName: item.displayName.trim(),
      isChecked: item.isChecked,
    }
  })
}

function validateSharedLinkedResources(raw: unknown): SharedTaskLinkedResource[] {
  if (!Array.isArray(raw) || raw.length > MAX_SHARED_LINKED_RESOURCES)
    throw new MutationValidationError(400, 'invalid_value', `关联链接数量不能超过 ${MAX_SHARED_LINKED_RESOURCES} 条`)
  return raw.map((item) => {
    if (!isPlainObject(item))
      throw new MutationValidationError(400, 'invalid_value', '关联链接必须是对象')
    for (const key of Object.keys(item)) {
      if (key !== 'id' && key !== 'webUrl' && key !== 'displayName')
        throw new MutationValidationError(400, 'invalid_value', `关联链接不支持字段: ${key}`)
    }
    if (typeof item.webUrl !== 'string' || !item.webUrl.trim() || item.webUrl.length > 2048)
      throw new MutationValidationError(400, 'invalid_value', '关联链接 webUrl 长度不能超过 2048 个字符')
    let parsedUrl: URL
    try {
      parsedUrl = new URL(item.webUrl.trim())
    }
    catch {
      throw new MutationValidationError(400, 'invalid_value', '关联链接 webUrl 不是有效的 URL')
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:')
      throw new MutationValidationError(400, 'invalid_value', '关联链接仅允许 http 或 https 协议')

    const normalized: SharedTaskLinkedResource = {
      webUrl: item.webUrl.trim(),
    }
    assertNoNul(normalized.webUrl, 'invalid_value', '关联链接 webUrl')
    if (item.id !== undefined) {
      if (typeof item.id !== 'string' || !item.id.trim() || codePointLength(item.id.trim()) > 64)
        throw new MutationValidationError(400, 'invalid_value', '关联链接 id 格式无效')
      assertNoNul(item.id, 'invalid_value', '关联链接 id')
      normalized.id = item.id.trim()
    }
    if (item.displayName !== undefined) {
      if (typeof item.displayName !== 'string' || codePointLength(item.displayName) > 256)
        throw new MutationValidationError(400, 'invalid_value', '关联链接标题不能超过 256 个字符')
      assertNoNul(item.displayName, 'invalid_value', '关联链接标题')
      if (item.displayName.trim())
        normalized.displayName = item.displayName.trim()
    }
    return normalized
  })
}

function validateSharedTags(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length > MAX_SHARED_TAGS)
    throw new MutationValidationError(400, 'invalid_value', `标签数量不能超过 ${MAX_SHARED_TAGS} 个`)
  if (raw.length === 0)
    return []

  const deduped: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string')
      throw new MutationValidationError(400, 'invalid_value', '标签必须是字符串')
    assertNoNul(item, 'invalid_value', '标签')
    if (hasUnpairedSurrogate(item))
      throw new MutationValidationError(400, 'invalid_value', '标签包含无效的 Unicode 代理项')
    const clean = normalizeTagName(item)
    if (!clean || codePointLength(clean) > MAX_SHARED_TAG_LENGTH)
      throw new MutationValidationError(400, 'invalid_value', `标签长度必须在 1-${MAX_SHARED_TAG_LENGTH} 个字符之间`)
    const key = clean.toLowerCase()
    if (seen.has(key))
      continue
    seen.add(key)
    deduped.push(clean)
  }
  return deduped
}

export function validateSharedTaskValue(rawValue: unknown): SharedTaskValue {
  if (!isPlainObject(rawValue))
    throw new MutationValidationError(400, 'invalid_value', '任务内容必须是 JSON 对象')

  for (const key of Object.keys(rawValue)) {
    if (!ALLOWED_TASK_KEYS.has(key))
      throw new MutationValidationError(400, 'invalid_value', `共享任务不支持字段: ${key}`)
  }

  const rawTitle = rawValue.title
  if (typeof rawTitle !== 'string' || !rawTitle.trim() || codePointLength(rawTitle.trim()) > 512)
    throw new MutationValidationError(400, 'invalid_title', '标题不能为空且不超过 512 个字符')
  assertNoNul(rawTitle, 'invalid_title', '标题')

  const status = rawValue.status
  if (typeof status !== 'string' || !VALID_STATUSES.has(status))
    throw new MutationValidationError(400, 'invalid_status', '任务状态值无效')

  const normalized: SharedTaskValue = {
    title: rawTitle.trim(),
    status: status as SharedTaskValue['status'],
  }

  if (rawValue.importance !== undefined) {
    if (typeof rawValue.importance !== 'string' || !VALID_IMPORTANCE.has(rawValue.importance))
      throw new MutationValidationError(400, 'invalid_value', 'importance 取值无效')
    normalized.importance = rawValue.importance as SharedTaskValue['importance']
  }

  if (rawValue.body !== undefined) {
    if (!isPlainObject(rawValue.body))
      throw new MutationValidationError(400, 'invalid_value', '备注必须是对象')
    for (const key of Object.keys(rawValue.body)) {
      if (key !== 'content' && key !== 'contentType')
        throw new MutationValidationError(400, 'invalid_value', `备注不支持字段: ${key}`)
    }
    if (rawValue.body.contentType !== 'text')
      throw new MutationValidationError(400, 'invalid_value', '共享待办备注仅支持纯文本（contentType: text）')
    if (typeof rawValue.body.content !== 'string' || codePointLength(rawValue.body.content) > 20_000)
      throw new MutationValidationError(400, 'invalid_value', '备注长度不能超过 20,000 个字符')
    assertNoNul(rawValue.body.content, 'invalid_value', '备注')
    normalized.body = {
      content: rawValue.body.content,
      contentType: 'text',
    }
  }

  if (rawValue.dueDateTime !== undefined && rawValue.dueDateTime !== null)
    normalized.dueDateTime = validateSharedDueDateTime(rawValue.dueDateTime)

  if (rawValue.checklistItems !== undefined)
    normalized.checklistItems = validateSharedChecklistItems(rawValue.checklistItems)

  if (rawValue.linkedResources !== undefined)
    normalized.linkedResources = validateSharedLinkedResources(rawValue.linkedResources)

  if ('tags' in rawValue && rawValue.tags !== undefined)
    normalized.tags = validateSharedTags(rawValue.tags)

  if (rawValue.assigneeUid !== undefined) {
    if (rawValue.assigneeUid === null) {
      normalized.assigneeUid = null
    }
    else if (typeof rawValue.assigneeUid === 'string') {
      assertNoNul(rawValue.assigneeUid, 'invalid_value', 'assigneeUid')
      const trimmed = rawValue.assigneeUid.trim()
      if (!trimmed || codePointLength(trimmed) > 128)
        throw new MutationValidationError(400, 'invalid_value', 'assigneeUid 格式无效')
      normalized.assigneeUid = trimmed
    }
    else {
      throw new MutationValidationError(400, 'invalid_value', 'assigneeUid 必须是字符串或 null')
    }
  }

  const compactBytes = textEncoder.encode(JSON.stringify(normalized)).byteLength
  if (compactBytes > MAX_SHARED_TASK_VALUE_BYTES || measurePgJsonbTextBytes(normalized) > MAX_SHARED_TASK_VALUE_BYTES)
    throw new MutationValidationError(413, 'payload_too_large', '共享任务载荷超出 32 KiB 上限')

  return normalized
}

export async function validateSharedMutationRequest(rawBody: unknown): Promise<ValidatedSharedMutationInput> {
  if (!isPlainObject(rawBody))
    throw new MutationValidationError(400, 'invalid_request', '请求体必须是 JSON 对象')

  for (const key of Object.keys(rawBody)) {
    if (
      key !== 'mutationId'
      && key !== 'taskId'
      && key !== 'membershipInstanceId'
      && key !== 'expectedVersion'
      && key !== 'value'
    ) {
      throw new MutationValidationError(400, 'invalid_request', `不支持的变更字段: ${key}`)
    }
  }

  const mutationId = validateSharedUuid(rawBody.mutationId, 'invalid_id', 'mutationId')
  const taskId = validateSharedUuid(rawBody.taskId, 'invalid_id', 'taskId')
  const membershipInstanceId = validateSharedUuid(rawBody.membershipInstanceId, 'invalid_membership_instance', 'membershipInstanceId')

  const expectedVersion = rawBody.expectedVersion
  if (
    typeof expectedVersion !== 'number'
    || !Number.isInteger(expectedVersion)
    || expectedVersion < 0
    || expectedVersion > MAX_INT32_VERSION
  ) {
    throw new MutationValidationError(400, 'invalid_version', 'expectedVersion 必须是 32 位非负整数')
  }

  if (rawBody.value === undefined)
    throw new MutationValidationError(400, 'invalid_value', '缺少 value 字段（删除操作请显式传入 null）')

  if (expectedVersion === 0 && rawBody.value === null)
    throw new MutationValidationError(400, 'invalid_value', '新建待办时 value 不能为 null')

  const value = rawBody.value === null
    ? null
    : validateSharedTaskValue(rawBody.value)

  const requestHash = await sha256Hex(canonicalJsonStringify({
    taskId,
    expectedVersion,
    value,
  }))

  return {
    mutationId,
    taskId,
    membershipInstanceId,
    expectedVersion,
    value,
    requestHash,
  }
}
