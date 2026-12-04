import type { TodoListGroupRef, TodoListValue, TodoRecordKind, TodoTaskValue, ValidatedMutationInput } from './types.js'
import { sha256Hex } from '../crypto.js'

export const MAX_VALUE_JSON_BYTES = 65_536
export const MAX_MUTATION_BODY_BYTES = 128 * 1024

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const VALID_STATUSES = new Set([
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function codePointLength(str: string): number {
  return [...str].length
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

function validateGroupRef(raw: unknown): TodoListGroupRef {
  if (!isPlainObject(raw))
    throw new MutationValidationError(400, 'invalid_group', '清单分组字段必须是对象')
  const rawId = typeof raw.id === 'string'
    ? raw.id.trim()
    : ''
  const rawName = typeof raw.name === 'string'
    ? raw.name.trim()
    : ''
  if (!rawId || codePointLength(rawId) > 128)
    throw new MutationValidationError(400, 'invalid_group', '清单分组 ID 长度必须在 1-128 个字符之间')
  if (!rawName || codePointLength(rawName) > 512)
    throw new MutationValidationError(400, 'invalid_group', '清单分组名称长度必须在 1-512 个字符之间')
  return { id: rawId, name: rawName }
}

function normalizeAndValidateValue(
  kind: TodoRecordKind,
  rawValue: unknown,
): { value: TodoListValue | TodoTaskValue, listId: string | null } {
  if (!isPlainObject(rawValue))
    throw new MutationValidationError(400, 'invalid_value', '待办内容必须是 JSON 对象或 null')

  const byteLen = textEncoder.encode(JSON.stringify(rawValue)).byteLength
  if (byteLen > MAX_VALUE_JSON_BYTES)
    throw new MutationValidationError(413, 'payload_too_large', '待办 JSON 负载超出 64 KiB 上限')

  const rawTitle = rawValue.title
  if (typeof rawTitle !== 'string' || !rawTitle.trim() || codePointLength(rawTitle.trim()) > 512)
    throw new MutationValidationError(400, 'invalid_title', '标题不能为空且不超过 512 个字符')

  if (kind === 'list') {
    if ('listId' in rawValue && rawValue.listId !== undefined)
      throw new MutationValidationError(400, 'invalid_list', '清单记录不允许包含 listId')
    const normalized: TodoListValue = {
      ...rawValue,
      title: rawTitle.trim(),
    }
    if ('group' in rawValue) {
      if (rawValue.group === undefined || rawValue.group === null) {
        delete normalized.group
      }
      else {
        normalized.group = validateGroupRef(rawValue.group)
      }
    }
    return { value: normalized, listId: null }
  }

  // Task validation
  const status = rawValue.status
  if (typeof status !== 'string' || !VALID_STATUSES.has(status))
    throw new MutationValidationError(400, 'invalid_status', '任务状态值无效')

  const normalized: TodoTaskValue = {
    ...rawValue,
    title: rawTitle.trim(),
    status: status as TodoTaskValue['status'],
  }

  let listId: string | null = null
  if (rawValue.listId !== undefined && rawValue.listId !== null && rawValue.listId !== '') {
    if (typeof rawValue.listId !== 'string' || !UUID_RE.test(rawValue.listId.trim()))
      throw new MutationValidationError(400, 'invalid_list_id', 'listId 必须是有效的 UUID')
    listId = rawValue.listId.trim().toLowerCase()
    normalized.listId = listId
  }
  else {
    delete normalized.listId
  }

  return { value: normalized, listId }
}

/**
 * Parse and validate a `/v1/todos/mutations` JSON body and compute its canonical idempotency hash.
 */
export async function validateMutationRequest(
  rawBody: unknown,
  options: { isWebClient: boolean },
): Promise<ValidatedMutationInput> {
  if (!isPlainObject(rawBody))
    throw new MutationValidationError(400, 'invalid_request', '请求体必须是 JSON 对象')

  const rawMutationId = typeof rawBody.mutationId === 'string'
    ? rawBody.mutationId.trim()
    : ''
  const rawId = typeof rawBody.id === 'string'
    ? rawBody.id.trim()
    : ''
  if (!UUID_RE.test(rawMutationId) || !UUID_RE.test(rawId))
    throw new MutationValidationError(400, 'invalid_id', 'mutationId 和 id 必须是合法的 UUID')

  const kind = rawBody.kind
  if (kind !== 'list' && kind !== 'task')
    throw new MutationValidationError(400, 'invalid_kind', 'kind 必须是 list 或 task')

  const version = rawBody.version
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 0)
    throw new MutationValidationError(400, 'invalid_version', 'version 必须是非负整数')

  const removeGroup = rawBody.removeGroup === true
  const rawValue = rawBody.value
  if (rawValue === undefined)
    throw new MutationValidationError(400, 'invalid_value', '缺少 value 字段（删除操作请显式传入 null）')

  let value: TodoListValue | TodoTaskValue | null = null
  let listId: string | null = null
  if (rawValue !== null) {
    const parsed = normalizeAndValidateValue(kind, rawValue)
    value = parsed.value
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

  // Compute canonical request hash from the incoming semantic intent BEFORE merging any stored group.
  const effectiveRemoveGroupMarker = kind === 'list' && removeGroup
  const groupIntent = kind !== 'list' || value === null
    ? 'none'
    : !options.isWebClient
        ? 'native'
        : removeGroup
          ? 'remove'
          : !hasExplicitGroup
              ? 'preserve'
              : (rawValue as Record<string, unknown>).group === null
                  ? 'clear_null'
                  : 'set'
  const requestHash = await sha256Hex(canonicalJsonStringify({
    id: rawId.toLowerCase(),
    kind,
    version,
    value,
    removeGroup: effectiveRemoveGroupMarker,
    groupIntent,
  }))

  return {
    mutationId: rawMutationId.toLowerCase(),
    id: rawId.toLowerCase(),
    kind,
    version,
    value,
    removeGroup,
    listId,
    requestHash,
    preserveGroupWhenOmitted,
  }
}

export function validateSyncQuery(cursorParam?: string, limitParam?: string): { cursor: number, limit: number } {
  const rawCursor = (cursorParam ?? '0').trim()
  if (!/^\d{1,19}$/.test(rawCursor))
    throw new MutationValidationError(400, 'invalid_cursor', 'cursor 必须是非负整数字符串')
  const cursor = Number(rawCursor)
  if (!Number.isSafeInteger(cursor) || cursor < 0)
    throw new MutationValidationError(400, 'invalid_cursor', 'cursor 超出安全整数范围')

  if (limitParam === undefined || limitParam.trim() === '')
    return { cursor, limit: 50 }
  if (!/^\d{1,4}$/.test(limitParam.trim()))
    throw new MutationValidationError(400, 'invalid_limit', 'limit 必须是 1 到 100 之间的整数')
  const limit = Number.parseInt(limitParam.trim(), 10)
  if (limit < 1 || limit > 100)
    throw new MutationValidationError(400, 'invalid_limit', 'limit 必须在 1 到 100 之间')
  return { cursor, limit }
}
