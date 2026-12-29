import type {
  CompletedCleanupMode,
  TodoListGroupRef,
  TodoListValue,
  TodoRecordKind,
  TodoTaskValue,
  ValidatedCompletedCleanupInput,
  ValidatedImportRecord,
  ValidatedMutationInput,
} from './types.js'
import { sha256Hex } from '../crypto.js'

export const MAX_VALUE_JSON_BYTES = 65_536
export const MAX_ADDITIONAL_REMINDERS = 4
export const PRIMARY_REMINDER_ID = 'primary'
export const MAX_MUTATION_BODY_BYTES = 128 * 1024
export const MAX_IMPORT_RECORDS = 50
export const MAX_IMPORT_RECORD_BYTES = 60_000
export const MAX_IMPORT_BATCH_BYTES = 90_000
export const MAX_IMPORT_BODY_BYTES = 128 * 1024
export const MAX_CLEANUP_BODY_BYTES = 8 * 1024
export const DEFAULT_CLEANUP_BATCH_LIMIT = 200
export const MAX_CLEANUP_BATCH_LIMIT = 500
export const MAX_CLEANUP_OLDER_THAN_DAYS = 3650
export const MAX_INT32_VERSION = 2_147_483_647
export const MAX_INT64_CURSOR = 9_223_372_036_854_775_807n

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const COMPACT_UUID_RE = /^[0-9a-f]{32}$/i
export const VALID_STATUSES = new Set([
  'notStarted',
  'inProgress',
  'completed',
  'waitingOnOthers',
  'deferred',
])
const textEncoder = new TextEncoder()

export class MutationValidationError extends Error {
  readonly status: 400 | 413
  readonly code: string

  constructor(status: 400 | 413, code: string, message: string) {
    super(message)
    this.name = 'MutationValidationError'
    this.status = status
    this.code = code
  }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function codePointLength(str: string): number {
  return [...str].length
}

/**
 * Return true if `str` contains an unpaired UTF-16 surrogate (accepted by SQLite JSON text, rejected by PG JSONB).
 */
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

/**
 * Strip unpaired UTF-16 surrogates and NUL characters for client/importer sanitization.
 */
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

/**
 * Idempotently normalize a single tag label (NFC + whitespace/hash cleanup).
 */
export function normalizeTagName(raw: string): string {
  return raw
    .normalize('NFC')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/^[\s#＃]+/, '')
    .trim()
}

/**
 * Normalize an arbitrary tag list (for importers/clients): strips unsafe chars, truncates before deduping, dedupes case-insensitively.
 */
export function normalizeTagsList(
  raw: unknown,
  options: { maxItems: number, maxCodePoints: number },
): string[] {
  if (!Array.isArray(raw))
    return []
  const result: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string')
      continue
    const clean = normalizeTagName(stripUnsafeCharacters(item))
    if (!clean)
      continue
    const points = [...clean]
    const truncated = points.length > options.maxCodePoints
      ? points.slice(0, options.maxCodePoints).join('').trimEnd()
      : clean
    if (!truncated)
      continue
    const key = truncated.toLowerCase()
    if (seen.has(key))
      continue
    seen.add(key)
    result.push(truncated)
    if (result.length >= options.maxItems)
      break
  }
  return result
}

function validateOptionalPersonalTags(rawValue: Record<string, unknown>): void {
  if (!('tags' in rawValue) || rawValue.tags === undefined || rawValue.tags === null)
    return
  if (!Array.isArray(rawValue.tags))
    throw new MutationValidationError(400, 'invalid_tags', 'tags 必须是字符串数组')
  for (const item of rawValue.tags) {
    if (typeof item !== 'string' || item.includes('\0') || hasUnpairedSurrogate(item))
      throw new MutationValidationError(400, 'invalid_tags', 'tags 元素必须是不含空字符或孤立代理项的字符串')
  }
}

function validateOptionalPersonalAdditionalReminders(rawValue: Record<string, unknown>): void {
  if (!('additionalReminders' in rawValue) || rawValue.additionalReminders === undefined || rawValue.additionalReminders === null)
    return
  if (!Array.isArray(rawValue.additionalReminders))
    throw new MutationValidationError(400, 'invalid_reminders', 'additionalReminders 必须是数组')
  if (rawValue.additionalReminders.length > MAX_ADDITIONAL_REMINDERS)
    throw new MutationValidationError(400, 'invalid_reminders', `additionalReminders 最多包含 ${MAX_ADDITIONAL_REMINDERS} 条附加提醒`)

  const seenIds = new Set<string>()
  for (const item of rawValue.additionalReminders) {
    if (!isPlainObject(item))
      throw new MutationValidationError(400, 'invalid_reminders', 'additionalReminders 元素必须是对象')

    const { id, dateTime, timeZone } = item
    if (
      typeof id !== 'string'
      || !id.trim()
      || codePointLength(id) > 64
      || id.includes('\0')
      || hasUnpairedSurrogate(id)
      || id.trim().toLowerCase() === PRIMARY_REMINDER_ID
    ) {
      throw new MutationValidationError(400, 'invalid_reminders', '提醒 id 必须是 1~64 字符的非 primary 合法字符串')
    }
    const normalizedId = id.trim()
    if (seenIds.has(normalizedId))
      throw new MutationValidationError(400, 'invalid_reminders', `存在重复的提醒 id: ${normalizedId}`)
    seenIds.add(normalizedId)

    if (
      typeof dateTime !== 'string'
      || !dateTime.trim()
      || codePointLength(dateTime) > 64
      || dateTime.includes('\0')
      || hasUnpairedSurrogate(dateTime)
    ) {
      throw new MutationValidationError(400, 'invalid_reminders', '提醒 dateTime 必须是 1~64 字符的合法字符串')
    }

    if (
      timeZone !== undefined
      && timeZone !== null
      && (
        typeof timeZone !== 'string'
        || codePointLength(timeZone) > 128
        || timeZone.includes('\0')
        || hasUnpairedSurrogate(timeZone)
      )
    ) {
      throw new MutationValidationError(400, 'invalid_reminders', '提醒 timeZone 必须是 128 字符以内的合法字符串')
    }
  }
}

export function parseUuidToCanonical(raw: string): string | null {
  if (UUID_RE.test(raw))
    return raw.toLowerCase()
  if (COMPACT_UUID_RE.test(raw)) {
    const lower = raw.toLowerCase()
    return `${lower.slice(0, 8)}-${lower.slice(8, 12)}-${lower.slice(12, 16)}-${lower.slice(16, 20)}-${lower.slice(20)}`
  }
  return null
}

/**
 * Deterministic canonical JSON stringify (lexicographically sorted keys) matching JSONB semantic equality.
 */
export function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== 'object')
    return JSON.stringify(value)
  if (Array.isArray(value))
    return `[${value.map(item => canonicalJsonStringify(item)).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b
      ? -1
      : a > b
        ? 1
        : 0))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJsonStringify(v)}`).join(',')}}`
}

function comparePgJsonbKey(a: string, b: string): number {
  const lenA = textEncoder.encode(a).byteLength
  const lenB = textEncoder.encode(b).byteLength
  if (lenA !== lenB)
    return lenA - lenB
  return a < b
    ? -1
    : a > b
      ? 1
      : 0
}

/**
 * Estimate PostgreSQL `jsonb::text` UTF-8 byte length (spaced colons/commas and PG key ordering).
 */
export function measurePgJsonbTextBytes(value: unknown): number {
  if (value === undefined || value === null || typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string')
    return textEncoder.encode(JSON.stringify(value ?? null)).byteLength
  if (Array.isArray(value)) {
    if (!value.length)
      return 2
    let total = 2 + (value.length - 1) * 2
    for (const item of value)
      total += measurePgJsonbTextBytes(item)
    return total
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => comparePgJsonbKey(a, b))
  if (!entries.length)
    return 2
  let total = 2 + (entries.length - 1) * 2
  for (const [k, v] of entries) {
    total += textEncoder.encode(JSON.stringify(k)).byteLength + 2 + measurePgJsonbTextBytes(v)
  }
  return total
}

function validateListGroup(raw: unknown): TodoListGroupRef {
  if (!isPlainObject(raw))
    throw new MutationValidationError(400, 'invalid_group', '清单分组字段必须是对象')
  const keys = Object.keys(raw)
  if (keys.length !== 2 || !keys.includes('id') || !keys.includes('name'))
    throw new MutationValidationError(400, 'invalid_group', '清单分组仅允许包含 id 与 name 字段')
  if (typeof raw.id !== 'string' || typeof raw.name !== 'string')
    throw new MutationValidationError(400, 'invalid_group', '清单分组 id 与 name 必须是字符串')
  if (!raw.id.trim() || codePointLength(raw.id) > 128)
    throw new MutationValidationError(400, 'invalid_group', '清单分组 ID 长度必须在 1-128 个字符之间')
  if (!raw.name.trim() || codePointLength(raw.name) > 512)
    throw new MutationValidationError(400, 'invalid_group', '清单分组名称长度必须在 1-512 个字符之间')
  return { id: raw.id, name: raw.name }
}

function validateOptionalSortOrder(rawValue: Record<string, unknown>): number | null | undefined {
  if (!('sortOrder' in rawValue) || rawValue.sortOrder === undefined)
    return undefined
  if (rawValue.sortOrder === null)
    return null
  if (typeof rawValue.sortOrder !== 'number' || !Number.isFinite(rawValue.sortOrder))
    throw new MutationValidationError(400, 'invalid_sort_order', 'sortOrder 必须是有限数值')
  return rawValue.sortOrder
}

function validateListKeysAndGroup(rawValue: Record<string, unknown>): TodoListValue {
  for (const key of Object.keys(rawValue)) {
    if (key !== 'title' && key !== 'group')
      throw new MutationValidationError(400, 'invalid_list', '清单记录仅允许包含 title 与 group 字段')
  }
  const normalized: TodoListValue = {
    title: rawValue.title as string,
  }
  if ('group' in rawValue)
    normalized.group = validateListGroup(rawValue.group)
  return normalized
}

async function computeMutationRequestHash(input: {
  id: string
  kind: TodoRecordKind
  version: number
  value: TodoListValue | TodoTaskValue | null
  isWebClient: boolean
  removeGroup: boolean
  hasExplicitGroup: boolean
}): Promise<string> {
  const effectiveRemoveGroupMarker = input.kind === 'list' && input.removeGroup
  const groupIntent = input.kind !== 'list' || input.value === null
    ? 'none'
    : !input.isWebClient
        ? 'native'
        : input.removeGroup
          ? 'remove'
          : !input.hasExplicitGroup
              ? 'preserve'
              : 'set'
  return sha256Hex(canonicalJsonStringify({
    id: input.id,
    kind: input.kind,
    version: input.version,
    value: input.value,
    removeGroup: effectiveRemoveGroupMarker,
    groupIntent,
  }))
}

function normalizeAndValidateValue(
  kind: TodoRecordKind,
  rawValue: unknown,
  dialect?: 'postgres' | 'sqlite' | 'd1',
): { value: TodoListValue | TodoTaskValue, rawValue: TodoListValue | TodoTaskValue, listId: string | null } {
  if (!isPlainObject(rawValue))
    throw new MutationValidationError(400, 'invalid_value', '待办内容必须是 JSON 对象或 null')

  const compactBytes = textEncoder.encode(JSON.stringify(rawValue)).byteLength
  if (compactBytes > MAX_VALUE_JSON_BYTES || measurePgJsonbTextBytes(rawValue) > MAX_VALUE_JSON_BYTES)
    throw new MutationValidationError(413, 'payload_too_large', '待办 JSON 负载超出 64 KiB 上限')

  const rawTitle = rawValue.title
  if (typeof rawTitle !== 'string' || !rawTitle.trim() || codePointLength(rawTitle.trim()) > 512)
    throw new MutationValidationError(400, 'invalid_title', '标题不能为空且不超过 512 个字符')

  if (kind === 'list') {
    const validatedList = validateListKeysAndGroup(rawValue)
    return {
      value: validatedList,
      rawValue: rawValue as TodoListValue,
      listId: null,
    }
  }

  // Task validation
  const status = rawValue.status
  if (typeof status !== 'string' || !VALID_STATUSES.has(status))
    throw new MutationValidationError(400, 'invalid_status', '任务状态值无效')
  validateOptionalPersonalTags(rawValue)
  validateOptionalPersonalAdditionalReminders(rawValue)

  const normalized: TodoTaskValue = {
    ...(rawValue as TodoTaskValue),
    title: rawTitle,
    status: status as TodoTaskValue['status'],
  }
  const sortOrder = validateOptionalSortOrder(rawValue)
  if (sortOrder === null)
    delete normalized.sortOrder
  else if (sortOrder !== undefined)
    normalized.sortOrder = sortOrder
  delete (normalized as Record<string, unknown>).attachments

  const cleanRawValue: TodoTaskValue = {
    ...(rawValue as TodoTaskValue),
  }
  delete (cleanRawValue as Record<string, unknown>).attachments

  let listId: string | null = null
  if (dialect === 'postgres') {
    if (rawValue.listId !== undefined && rawValue.listId !== null) {
      if (typeof rawValue.listId === 'string') {
        const canonical = parseUuidToCanonical(rawValue.listId.trim())
        if (canonical) {
          listId = canonical
          normalized.listId = canonical
        }
      }
    }
    else {
      delete normalized.listId
    }
  }
  else if (rawValue.listId !== undefined && rawValue.listId !== null && rawValue.listId !== '') {
    const canonical = typeof rawValue.listId === 'string'
      ? parseUuidToCanonical(rawValue.listId.trim())
      : null
    if (!canonical)
      throw new MutationValidationError(400, 'invalid_list_id', 'listId 必须是有效的 UUID')
    listId = canonical
    normalized.listId = canonical
  }
  else {
    delete normalized.listId
  }

  return {
    value: normalized,
    rawValue: cleanRawValue,
    listId,
  }
}

/**
 * Parse and validate a `/v1/todos/mutations` JSON body and compute its canonical idempotency hash.
 */
export async function validateMutationRequest(
  rawBody: unknown,
  options: { isWebClient: boolean, dialect?: 'postgres' | 'sqlite' | 'd1' },
): Promise<ValidatedMutationInput> {
  if (!isPlainObject(rawBody))
    throw new MutationValidationError(400, 'invalid_request', '请求体必须是 JSON 对象')

  const trimTopIds = options.dialect !== 'postgres'
  const rawMutationId = typeof rawBody.mutationId === 'string'
    ? (trimTopIds
        ? rawBody.mutationId.trim()
        : rawBody.mutationId)
    : ''
  const rawId = typeof rawBody.id === 'string'
    ? (trimTopIds
        ? rawBody.id.trim()
        : rawBody.id)
    : ''
  if (!UUID_RE.test(rawMutationId) || !UUID_RE.test(rawId))
    throw new MutationValidationError(400, 'invalid_id', 'mutationId 和 id 必须是合法的 UUID')

  const kind = rawBody.kind
  if (kind !== 'list' && kind !== 'task')
    throw new MutationValidationError(400, 'invalid_kind', 'kind 必须是 list 或 task')

  const version = rawBody.version
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 0 || version > MAX_INT32_VERSION)
    throw new MutationValidationError(400, 'invalid_version', 'version 必须是 32 位非负整数')

  const removeGroup = rawBody.removeGroup === true
  const rawValue = rawBody.value
  if (rawValue === undefined)
    throw new MutationValidationError(400, 'invalid_value', '缺少 value 字段（删除操作请显式传入 null）')

  let value: TodoListValue | TodoTaskValue | null = null
  let originalValue: TodoListValue | TodoTaskValue | null = null
  let listId: string | null = null
  if (rawValue !== null) {
    const parsed = normalizeAndValidateValue(kind, rawValue, options.dialect)
    value = parsed.value
    originalValue = parsed.rawValue
    listId = parsed.listId
  }

  const hasExplicitGroup = value !== null && isPlainObject(rawValue) && 'group' in rawValue
  const preserveGroupWhenOmitted = Boolean(
    options.isWebClient
    && kind === 'list'
    && value !== null
    && !removeGroup
    && !hasExplicitGroup,
  )

  const normalizedId = rawId.toLowerCase()
  const requestHash = await computeMutationRequestHash({
    id: normalizedId,
    kind,
    version,
    value,
    isWebClient: options.isWebClient,
    removeGroup,
    hasExplicitGroup,
  })

  const webListGroupMode: 'preserve' | 'remove' | undefined = (
    options.isWebClient
    && kind === 'list'
    && version > 0
    && rawValue !== null
    && isPlainObject(rawValue)
    && !('group' in rawValue)
  )
    ? (removeGroup
        ? 'remove'
        : 'preserve')
    : undefined

  return {
    mutationId: rawMutationId.toLowerCase(),
    id: normalizedId,
    kind,
    version,
    value,
    rawValue: originalValue,
    removeGroup,
    ...(webListGroupMode
      ? { webListGroupMode }
      : {}),
    listId,
    requestHash,
    preserveGroupWhenOmitted,
  }
}

const ISO_IMPORT_TS_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?$/i
const HAS_TZ_SUFFIX_RE = /(?:Z|[+-]\d{2}:?\d{2})$/i
export const MAX_IMPORT_FUTURE_SKEW_MS = 5 * 60_000

/**
 * Parse and normalize an optional ISO-8601 timestamp for import/repair paths into canonical UTC
 * `YYYY-MM-DDTHH:mm:ss.sssZ`. Rejects malformed or far-future timestamps (> now + 5m) and clamps
 * minor clock skew within `(now, now + 5m]` to `now`.
 */
export function normalizeOptionalImportTimestamp(
  raw: unknown,
  fieldName: string,
  nowMs: number = Date.now(),
): string | null {
  if (raw === undefined || raw === null)
    return null
  if (typeof raw !== 'string')
    throw new MutationValidationError(400, 'invalid_timestamp', `${fieldName} 必须是有效的 ISO-8601 时间字符串`)
  const trimmed = raw.trim()
  if (!trimmed)
    return null
  const match = ISO_IMPORT_TS_RE.exec(trimmed)
  if (!match)
    throw new MutationValidationError(400, 'invalid_timestamp', `${fieldName} 必须是有效的 ISO-8601 时间字符串`)
  const frac = match[7]
    ? `.${match[7].slice(0, 3).padEnd(3, '0')}`
    : ''
  const tz = HAS_TZ_SUFFIX_RE.test(trimmed)
    ? match[8]
    : 'Z'
  const normalized = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}${frac}${tz}`
  const parsedMs = Date.parse(normalized)
  if (!Number.isFinite(parsedMs))
    throw new MutationValidationError(400, 'invalid_timestamp', `${fieldName} 必须是有效的 ISO-8601 时间字符串`)
  if (parsedMs > nowMs + MAX_IMPORT_FUTURE_SKEW_MS)
    throw new MutationValidationError(400, 'invalid_timestamp', `${fieldName} 不能晚于当前时间`)
  const clampedMs = Math.min(parsedMs, nowMs)
  return new Date(clampedMs).toISOString()
}

/**
 * Parse and validate a `/v1/todos/import/preview` or `/v1/todos/import/apply` payload.
 */
export async function validateImportRequest(
  rawBody: unknown,
  options: { isWebClient?: boolean, dialect?: 'postgres' | 'sqlite' | 'd1', nowMs?: number } = {},
): Promise<ValidatedImportRecord[]> {
  if (!isPlainObject(rawBody))
    throw new MutationValidationError(400, 'invalid_import', '请求体必须是 JSON 对象')

  const mutations = rawBody.mutations
  if (!Array.isArray(mutations) || !mutations.length || mutations.length > MAX_IMPORT_RECORDS)
    throw new MutationValidationError(400, 'invalid_import', `导入批次数必须在 1 到 ${MAX_IMPORT_RECORDS} 之间`)

  const nowMs = options.nowMs ?? Date.now()

  const recordIds = new Set<string>()
  const mutationIds = new Set<string>()
  const wireRecords: Array<{ id: string, mutationId: string, kind: TodoRecordKind, value: TodoListValue | TodoTaskValue }> = []
  const pgWireRecords: Array<{ id: string, mutationId: string, kind: TodoRecordKind, value: TodoListValue | TodoTaskValue }> = []
  const validated: ValidatedImportRecord[] = []
  const isWebClient = options.isWebClient === true
  const trimTopIds = options.dialect !== 'postgres'

  for (const item of mutations) {
    if (!isPlainObject(item))
      throw new MutationValidationError(400, 'invalid_import', '导入项必须是 JSON 对象')

    const rawMutationId = typeof item.mutationId === 'string'
      ? (trimTopIds
          ? item.mutationId.trim()
          : item.mutationId)
      : ''
    const rawId = typeof item.id === 'string'
      ? (trimTopIds
          ? item.id.trim()
          : item.id)
      : ''
    const kind = item.kind
    const version = item.version
    const rawValue = item.value

    if (
      !UUID_RE.test(rawMutationId)
      || !UUID_RE.test(rawId)
      || (kind !== 'list' && kind !== 'task')
      || version !== 0
      || !isPlainObject(rawValue)
    ) {
      throw new MutationValidationError(400, 'invalid_import', '导入记录仅支持 version=0 的有效新增记录')
    }

    const rawTitle = rawValue.title
    if (typeof rawTitle !== 'string' || !rawTitle.trim() || codePointLength(rawTitle.trim()) > 512)
      throw new MutationValidationError(400, 'invalid_import', '导入标题不能为空且不超过 512 个字符')

    let normalizedValue: TodoListValue | TodoTaskValue
    let pgValue: TodoListValue | TodoTaskValue
    let listId: string | null = null
    if (kind === 'list') {
      normalizedValue = validateListKeysAndGroup(rawValue)
      pgValue = rawValue as TodoListValue
    }
    else {
      if (typeof rawValue.status !== 'string' || !VALID_STATUSES.has(rawValue.status))
        throw new MutationValidationError(400, 'invalid_import', '导入任务状态值无效')
      validateOptionalPersonalTags(rawValue)
      validateOptionalPersonalAdditionalReminders(rawValue)
      if (rawValue.listId != null && (typeof rawValue.listId !== 'string' || !UUID_RE.test(rawValue.listId)))
        throw new MutationValidationError(400, 'invalid_import', '导入任务的 listId 必须是有效 UUID')
      const importSortOrder = validateOptionalSortOrder(rawValue)
      listId = typeof rawValue.listId === 'string'
        ? rawValue.listId.toLowerCase()
        : null
      normalizedValue = (
        listId !== null
          ? { ...rawValue, listId }
          : { ...rawValue }
      ) as TodoTaskValue
      if (importSortOrder === null)
        delete (normalizedValue as Record<string, unknown>).sortOrder
      delete (normalizedValue as Record<string, unknown>).attachments
      pgValue = (
        typeof rawValue.listId === 'string'
          ? {
              ...rawValue,
              listId: rawValue.listId.toLowerCase(),
            }
          : { ...rawValue }
      ) as TodoTaskValue
      delete (pgValue as Record<string, unknown>).attachments
    }

    const recordId = rawId.toLowerCase()
    const requestId = rawMutationId.toLowerCase()
    if (recordIds.has(recordId) || mutationIds.has(requestId))
      throw new MutationValidationError(400, 'duplicate_import_id', '导入批次包含重复的 id 或 mutationId')
    recordIds.add(recordId)
    mutationIds.add(requestId)

    if (
      textEncoder.encode(JSON.stringify(normalizedValue)).byteLength > MAX_IMPORT_RECORD_BYTES
      || textEncoder.encode(JSON.stringify(pgValue)).byteLength > MAX_IMPORT_RECORD_BYTES
      || measurePgJsonbTextBytes(normalizedValue) > MAX_VALUE_JSON_BYTES
      || measurePgJsonbTextBytes(pgValue) > MAX_VALUE_JSON_BYTES
    ) {
      throw new MutationValidationError(413, 'payload_too_large', '单条导入记录超出字节上限')
    }

    const requestHash = await computeMutationRequestHash({
      id: recordId,
      kind,
      version: 0,
      value: normalizedValue,
      isWebClient,
      removeGroup: false,
      hasExplicitGroup: kind === 'list' && 'group' in rawValue,
    })

    let itemCreatedAt = normalizeOptionalImportTimestamp(item.createdAt, 'createdAt', nowMs)
    const itemUpdatedAt = normalizeOptionalImportTimestamp(item.updatedAt, 'updatedAt', nowMs)
    const lastActivityAt = kind === 'task'
      ? normalizeOptionalImportTimestamp(item.lastActivityAt, 'lastActivityAt', nowMs)
      : null
    if (itemCreatedAt !== null && itemUpdatedAt !== null && Date.parse(itemCreatedAt) > Date.parse(itemUpdatedAt))
      itemCreatedAt = itemUpdatedAt

    wireRecords.push({
      id: recordId,
      mutationId: requestId,
      kind,
      value: normalizedValue,
    })
    pgWireRecords.push({
      id: recordId,
      mutationId: requestId,
      kind,
      value: pgValue,
    })
    validated.push({
      id: recordId,
      mutationId: requestId,
      kind,
      value: normalizedValue,
      rawValue: pgValue,
      listId,
      requestHash,
      ...(itemCreatedAt !== null
        ? { createdAt: itemCreatedAt }
        : {}),
      ...(lastActivityAt
        ? { lastActivityAt }
        : {}),
      ...(itemUpdatedAt !== null
        ? { updatedAt: itemUpdatedAt }
        : {}),
    })
  }

  if (
    textEncoder.encode(JSON.stringify(wireRecords)).byteLength > MAX_IMPORT_BATCH_BYTES
    || textEncoder.encode(JSON.stringify(pgWireRecords)).byteLength > MAX_IMPORT_BATCH_BYTES
  ) {
    throw new MutationValidationError(413, 'payload_too_large', '导入批次总大小超出 90,000 字节上限')
  }

  return validated
}

export function validateSyncQuery(cursorParam?: string, limitParam?: string): { cursor: string, limit: number } {
  const rawCursor = cursorParam === undefined
    ? '0'
    : cursorParam
  if (!/^\d{1,19}$/.test(rawCursor) || BigInt(rawCursor) > MAX_INT64_CURSOR)
    throw new MutationValidationError(400, 'invalid_cursor', 'cursor 必须是合法的非负 64 位整数字符串')

  const limitRaw = limitParam === undefined
    ? '50'
    : limitParam
  if (!/^(?:[1-9]\d?|100)$/.test(limitRaw))
    throw new MutationValidationError(400, 'invalid_limit', 'limit 必须是 1 到 100 之间的整数')

  return {
    cursor: BigInt(rawCursor).toString(),
    limit: Number(limitRaw),
  }
}

const ALLOWED_CLEANUP_KEYS = new Set([
  'mode',
  'olderThanDays',
  'dryRun',
  'limit',
])

export function validateCompletedCleanupRequest(body: unknown): ValidatedCompletedCleanupInput {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new MutationValidationError(400, 'invalid_cleanup', '请求体必须是 JSON 对象')

  const record = body as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (!ALLOWED_CLEANUP_KEYS.has(key))
      throw new MutationValidationError(400, 'invalid_cleanup', `不支持的字段：${key}`)
  }

  const mode = record.mode
  if (mode !== 'older_than_days' && mode !== 'all')
    throw new MutationValidationError(400, 'invalid_cleanup', 'mode 必须是 older_than_days 或 all')

  let olderThanDays: number | null = null
  if (mode === 'older_than_days') {
    const rawDays = record.olderThanDays
    if (
      typeof rawDays !== 'number'
      || !Number.isInteger(rawDays)
      || rawDays < 1
      || rawDays > MAX_CLEANUP_OLDER_THAN_DAYS
    ) {
      throw new MutationValidationError(400, 'invalid_cleanup', `olderThanDays 必须是 1 到 ${MAX_CLEANUP_OLDER_THAN_DAYS} 之间的整数`)
    }
    olderThanDays = rawDays
  }
  else if (record.olderThanDays !== undefined && record.olderThanDays !== null) {
    throw new MutationValidationError(400, 'invalid_cleanup', 'mode 为 all 时不能传入 olderThanDays')
  }

  let dryRun = false
  if (record.dryRun !== undefined) {
    if (typeof record.dryRun !== 'boolean')
      throw new MutationValidationError(400, 'invalid_cleanup', 'dryRun 必须是布尔值')
    dryRun = record.dryRun
  }

  let limit = DEFAULT_CLEANUP_BATCH_LIMIT
  if (record.limit !== undefined) {
    const rawLimit = record.limit
    if (
      typeof rawLimit !== 'number'
      || !Number.isInteger(rawLimit)
      || rawLimit < 1
      || rawLimit > MAX_CLEANUP_BATCH_LIMIT
    ) {
      throw new MutationValidationError(400, 'invalid_cleanup', `limit 必须是 1 到 ${MAX_CLEANUP_BATCH_LIMIT} 之间的整数`)
    }
    limit = rawLimit
  }

  return {
    mode: mode as CompletedCleanupMode,
    olderThanDays,
    dryRun,
    limit,
  }
}
