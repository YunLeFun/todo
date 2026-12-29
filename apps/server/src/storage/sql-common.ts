import type {
  StoredAttachmentRecord,
  StoredAttachmentStatus,
  TodoCloudAttachmentMeta,
} from '../attachments/types.js'
import type {
  StoredMicrosoftConnection,
  StoredMicrosoftOAuthState,
  StoredMicrosoftSyncSummary,
  StoredUser,
} from '../todo/store.js'
import type {
  CompletedCleanupResult,
  TodoListValue,
  TodoRecord,
  TodoRecordKind,
  ValidatedCompletedCleanupInput,
  ValidatedMutationInput,
} from '../todo/types.js'
import { MAX_ATTACHMENTS_PER_TASK } from '../attachments/types.js'
import { MAX_VALUE_JSON_BYTES, measurePgJsonbTextBytes } from '../todo/validation.js'
import { isSafePlainValue } from './utils.js'

const textEncoder = new TextEncoder()

export const TODO_MUTATIONS_RETENTION_DAYS = 30
export const TODO_MUTATIONS_MAX_ROWS_PER_USER = 2000

export const PRUNE_TODO_MUTATIONS_SQL = `DELETE FROM todo_mutations
WHERE uid = ?
  AND (
    created_at < ?
    OR rowid IN (
      SELECT rowid FROM todo_mutations
      WHERE uid = ?
      ORDER BY created_at DESC, mutation_id DESC
      LIMIT -1 OFFSET ?
    )
  )`

export const PRUNE_TODO_MUTATIONS_FOR_ATTEMPT_SQL = `${PRUNE_TODO_MUTATIONS_SQL}
  AND EXISTS (SELECT 1 FROM todo_records r WHERE r.uid = ? AND r.id = ? AND r.attempt_id = ?)`

export const SELECT_COMPLETED_CLEANUP_CANDIDATES_SQL = `SELECT id, version, updated_at, json_extract(value_json, '$.completedDateTime.dateTime') AS completed_dt
FROM todo_records
WHERE uid = ?
  AND kind = 'task'
  AND deleted_at IS NULL
  AND json_extract(value_json, '$.status') = 'completed'`

export const SELECT_TODO_USAGE_SUMMARY_SQL = `SELECT
  COALESCE(SUM(CASE WHEN kind = 'task' AND COALESCE(json_extract(value_json, '$.status'), '') != 'completed' THEN 1 ELSE 0 END), 0) AS active_tasks,
  COALESCE(SUM(CASE WHEN kind = 'task' THEN 1 ELSE 0 END), 0) AS total_live_tasks,
  COALESCE(SUM(CASE WHEN kind = 'list' THEN 1 ELSE 0 END), 0) AS total_live_lists
FROM todo_records
WHERE uid = ? AND deleted_at IS NULL`

export interface RawCompletedCleanupCandidateRow {
  id: string
  version: number
  updated_at: string
  completed_dt: string | null
}

export interface CompletedCleanupCandidate {
  id: string
  version: number
  completedAtMs: number | null
  sortAtMs: number
}

export interface RawTodoUsageSummaryRow {
  active_tasks?: number
  total_live_tasks?: number
  total_live_lists?: number
}

export function selectCompletedCleanupMatches(
  rows: RawCompletedCleanupCandidateRow[],
  cutoffMs: number | null,
): CompletedCleanupCandidate[] {
  return rows
    .map((row) => {
      const completedAtMs = resolveCompletedTaskTimestampMs(row.completed_dt)
      const fallbackMs = Date.parse(row.updated_at)
      const sortAtMs = completedAtMs ?? (Number.isFinite(fallbackMs)
        ? fallbackMs
        : 0)
      return {
        id: row.id,
        version: Number(row.version),
        completedAtMs,
        sortAtMs,
      }
    })
    .filter(item => cutoffMs === null || (item.completedAtMs !== null && item.completedAtMs <= cutoffMs))
    .sort((a, b) => (a.sortAtMs - b.sortAtMs) || a.id.localeCompare(b.id))
}

export function isMissingAttachmentsTableError(error: unknown): boolean {
  const msg = error instanceof Error
    ? error.message
    : String(error)
  return /no such table:\s*todo_attachments/i.test(msg)
}

export function buildCompletedCleanupResult(params: {
  input: ValidatedCompletedCleanupInput
  cutoffIso: string | null
  matchedCount: number
  deletedCount: number
  affectedAttachmentCount: number
  cursor: number
  usageRow?: RawTodoUsageSummaryRow | null
}): CompletedCleanupResult {
  const remainingCount = Math.max(0, params.matchedCount - params.deletedCount)
  return {
    mode: params.input.mode,
    olderThanDays: params.input.olderThanDays,
    cutoffIso: params.cutoffIso,
    dryRun: params.input.dryRun,
    matchedCount: params.matchedCount,
    deletedCount: params.deletedCount,
    remainingCount,
    hasMore: !params.input.dryRun && remainingCount > 0,
    affectedAttachmentCount: params.affectedAttachmentCount,
    cursor: String(params.cursor),
    usage: {
      activeTasks: Number(params.usageRow?.active_tasks ?? 0),
      totalLiveTasks: Number(params.usageRow?.total_live_tasks ?? 0),
      totalLiveLists: Number(params.usageRow?.total_live_lists ?? 0),
    },
  }
}

const ISO_DATE_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?$/i
const HAS_TIMEZONE_SUFFIX_PATTERN = /(?:Z|[+-]\d{2}:?\d{2})$/i

export function subtractDaysIso(baseIso: string, days: number): string {
  const baseMs = Date.parse(baseIso)
  const resolvedMs = Number.isFinite(baseMs)
    ? baseMs
    : Date.now()
  return new Date(resolvedMs - days * 86_400_000).toISOString()
}

export function resolveCompletedTaskTimestampMs(
  completedDateTimeRaw: unknown,
): number | null {
  if (typeof completedDateTimeRaw !== 'string')
    return null
  const trimmed = completedDateTimeRaw.trim()
  if (!trimmed || !ISO_DATE_TIME_PATTERN.test(trimmed))
    return null
  const normalized = HAS_TIMEZONE_SUFFIX_PATTERN.test(trimmed)
    ? trimmed.replace(' ', 'T')
    : `${trimmed.replace(' ', 'T')}Z`
  const parsed = Date.parse(normalized)
  return Number.isFinite(parsed)
    ? parsed
    : null
}

export function computeCompletedCleanupCutoffIso(
  mode: 'older_than_days' | 'all',
  olderThanDays: number | null,
  nowIso: string,
): string | null {
  if (mode === 'all' || olderThanDays === null)
    return null
  return subtractDaysIso(nowIso, olderThanDays)
}

export interface RawUserRow {
  id: string
  username: string
  display_name: string
  password_hash: string
  role: string
  auth_version: number
  disabled_at: string | null
  created_at: string
  updated_at: string
}

export function mapUserRow(row: RawUserRow): StoredUser {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    passwordHash: row.password_hash,
    role: row.role === 'admin'
      ? 'admin'
      : 'member',
    authVersion: Number(row.auth_version ?? 1),
    disabledAt: row.disabled_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

// Keep the comparison in the conditional UPDATE so D1 needs no pre-read and
// concurrent writes cannot freeze the wrong version. Compare JSON paths and
// scalars for nested items: key order differs across native JSON encoders.
// The two bindings are the next update timestamp and the incoming value JSON.
// Attachment commits/deletes use their own server-only write paths.
export const NEXT_TASK_ACTIVITY_SQL = `(
  SELECT CASE WHEN incoming IS NULL THEN last_activity_at WHEN
    json_extract(value_json, '$.title') IS NOT json_extract(incoming, '$.title')
    OR json_extract(value_json, '$.status') IS NOT json_extract(incoming, '$.status')
    OR COALESCE(json_extract(value_json, '$.importance'), 'normal') IS NOT COALESCE(json_extract(incoming, '$.importance'), 'normal')
    OR COALESCE(json_extract(value_json, '$.body.contentType'), 'text') IS NOT COALESCE(json_extract(incoming, '$.body.contentType'), 'text')
    OR COALESCE(json_extract(value_json, '$.body.content'), CASE WHEN json_type(value_json, '$.body') = 'text' THEN json_extract(value_json, '$.body') END, '')
       IS NOT COALESCE(json_extract(incoming, '$.body.content'), CASE WHEN json_type(incoming, '$.body') = 'text' THEN json_extract(incoming, '$.body') END, '')
    OR EXISTS (
      SELECT 1 FROM (
        SELECT fullkey, type, atom FROM json_tree(json_extract(value_json, '$.checklistItems', '$.linkedResources'))
        UNION ALL
        SELECT fullkey, type, atom FROM json_tree(json_extract(incoming, '$.checklistItems', '$.linkedResources'))
      )
      WHERE fullkey NOT IN ('$', '$[0]', '$[1]')
      GROUP BY fullkey, type, atom HAVING COUNT(*) = 1
    )
    THEN ? ELSE COALESCE(last_activity_at, updated_at) END
  FROM (SELECT ? AS incoming)
)`

export interface RawTodoRecordRow {
  uid: string
  id: string
  kind: string
  version: number
  value_json: string | null
  list_id: string | null
  created_at?: string | null
  last_activity_at?: string | null
  updated_at: string
  deleted_at: string | null
  change_seq: number
  attempt_id: string | null
}

export interface RawMutationRow {
  uid: string
  mutation_id: string
  record_id: string
  kind: string
  request_hash: string
  response_json: string
  created_at: string
}

export function mapTodoRow(row: RawTodoRecordRow): TodoRecord {
  return {
    id: row.id,
    kind: row.kind as TodoRecordKind,
    version: Number(row.version),
    value: row.value_json
      ? JSON.parse(row.value_json)
      : null,
    createdAt: row.created_at ?? null,
    ...(row.kind === 'task'
      ? { lastActivityAt: row.last_activity_at ?? row.updated_at }
      : {}),
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at ?? null,
  }
}

export function resolveImportRecordTimestamps(
  item: { createdAt?: string | null, updatedAt?: string | null, lastActivityAt?: string | null },
  nowIso: string,
): { createdAt: string | null, updatedAt: string, lastActivityAt: string } {
  const hasCreated = item.createdAt !== undefined && item.createdAt !== null
  const hasUpdated = item.updatedAt !== undefined && item.updatedAt !== null
  if (!hasCreated && !hasUpdated)
    return { createdAt: nowIso, updatedAt: nowIso, lastActivityAt: nowIso }
  let updatedAt = item.updatedAt ?? nowIso
  const nowMs = Date.parse(nowIso)
  const updatedMs = Date.parse(updatedAt)
  if (Number.isFinite(nowMs) && Number.isFinite(updatedMs) && updatedMs > nowMs)
    updatedAt = nowIso
  let createdAt: string | null = hasCreated
    ? (item.createdAt ?? null)
    : null
  if (createdAt !== null) {
    const createdMs = Date.parse(createdAt)
    const effectiveUpdatedMs = Date.parse(updatedAt)
    if (Number.isFinite(createdMs) && Number.isFinite(effectiveUpdatedMs) && createdMs > effectiveUpdatedMs)
      createdAt = updatedAt
  }
  const activity = item.lastActivityAt ?? updatedAt
  const activityMs = Date.parse(activity)
  const lastActivityAt = !Number.isFinite(activityMs) || activityMs > Date.parse(updatedAt)
    ? updatedAt
    : createdAt && activityMs < Date.parse(createdAt)
      ? createdAt
      : activity
  return { createdAt, updatedAt, lastActivityAt }
}

export function buildEffectiveValueJson(
  mutation: ValidatedMutationInput,
  existingRow: RawTodoRecordRow | null,
): string | null {
  if (mutation.value === null)
    return null

  const valueCopy = JSON.parse(JSON.stringify(mutation.value)) as Record<string, unknown>
  if (mutation.kind === 'task')
    delete valueCopy.attachments

  if (
    mutation.kind === 'list'
    && mutation.preserveGroupWhenOmitted
    && mutation.version > 0
    && existingRow
    && existingRow.kind === 'list'
    && existingRow.deleted_at === null
    && Number(existingRow.version) === mutation.version
    && existingRow.value_json
  ) {
    const existingValue = JSON.parse(existingRow.value_json) as unknown
    if (isSafePlainValue(existingValue) && 'group' in existingValue && existingValue.group !== undefined)
      (valueCopy as TodoListValue).group = existingValue.group as TodoListValue['group']
  }
  else if (
    mutation.kind === 'task'
    && mutation.version > 0
    && existingRow
    && existingRow.kind === 'task'
    && existingRow.deleted_at === null
    && Number(existingRow.version) === mutation.version
    && existingRow.value_json
  ) {
    let existingValue: unknown = null
    try {
      existingValue = JSON.parse(existingRow.value_json) as unknown
    }
    catch {
      existingValue = null
    }
    if (isSafePlainValue(existingValue) && Array.isArray(existingValue.attachments) && existingValue.attachments.length > 0)
      valueCopy.attachments = existingValue.attachments
  }
  return JSON.stringify(valueCopy)
}

export interface RawMicrosoftConnectionRow {
  uid: string
  encrypted_refresh_token: string | null
  include_completed: number | boolean
  list_id_mapping_json: string | Record<string, unknown> | null
  connected_at: string | Date | null
  last_synced_at: string | Date | null
  last_sync_summary_json: string | Record<string, unknown> | null
  updated_at: string | Date
}

export interface RawMicrosoftOAuthStateRow {
  state_hash: string
  uid: string
  code_verifier: string
  return_to: string | null
  include_completed: number | boolean
  auto_sync: number | boolean
  expires_at: number | string
  created_at: number | string
}

function parseOptionalJsonObject(raw: string | Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  if (!raw)
    return null
  const parsed: unknown = typeof raw === 'string'
    ? (() => {
        try {
          return JSON.parse(raw)
        }
        catch {
          return null
        }
      })()
    : raw
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    return null
  return parsed as Record<string, unknown>
}

function formatOptionalIso(raw: string | Date | null | undefined): string | null {
  if (raw === null || raw === undefined)
    return null
  return raw instanceof Date
    ? raw.toISOString()
    : String(raw)
}

export function mapMicrosoftConnectionRow(row: RawMicrosoftConnectionRow): StoredMicrosoftConnection {
  const rawMap = parseOptionalJsonObject(row.list_id_mapping_json)
  const listIdMapping: Record<string, string> = {}
  if (rawMap) {
    for (const [k, v] of Object.entries(rawMap)) {
      if (typeof v === 'string' && v)
        listIdMapping[k] = v
    }
  }

  const rawSummary = parseOptionalJsonObject(row.last_sync_summary_json)
  let lastSyncSummary: StoredMicrosoftSyncSummary | null = null
  if (
    rawSummary
    && typeof rawSummary.syncedAt === 'string'
    && typeof rawSummary.newLists === 'number'
    && typeof rawSummary.newTasks === 'number'
    && typeof rawSummary.skippedDuplicates === 'number'
    && typeof rawSummary.filteredCompleted === 'number'
    && typeof rawSummary.oversizedTasks === 'number'
  ) {
    lastSyncSummary = {
      syncedAt: rawSummary.syncedAt,
      newLists: rawSummary.newLists,
      newTasks: rawSummary.newTasks,
      ...(typeof rawSummary.repairedTasks === 'number'
        ? { repairedTasks: rawSummary.repairedTasks }
        : {}),
      skippedDuplicates: rawSummary.skippedDuplicates,
      filteredCompleted: rawSummary.filteredCompleted,
      oversizedTasks: rawSummary.oversizedTasks,
      ...(typeof rawSummary.importedAttachments === 'number'
        ? { importedAttachments: rawSummary.importedAttachments }
        : {}),
      ...(typeof rawSummary.skippedAttachments === 'number'
        ? { skippedAttachments: rawSummary.skippedAttachments }
        : {}),
    }
  }

  return {
    uid: row.uid,
    encryptedRefreshToken: row.encrypted_refresh_token ?? null,
    includeCompleted: Boolean(row.include_completed),
    listIdMapping,
    connectedAt: formatOptionalIso(row.connected_at),
    lastSyncedAt: formatOptionalIso(row.last_synced_at),
    lastSyncSummary,
    updatedAt: formatOptionalIso(row.updated_at) ?? new Date().toISOString(),
  }
}

export function mapMicrosoftOAuthStateRow(row: RawMicrosoftOAuthStateRow): StoredMicrosoftOAuthState {
  return {
    stateHash: row.state_hash,
    uid: row.uid,
    codeVerifier: row.code_verifier,
    returnTo: row.return_to ?? null,
    includeCompleted: Boolean(row.include_completed),
    autoSync: Boolean(row.auto_sync),
    expiresAt: Number(row.expires_at),
    createdAt: Number(row.created_at),
  }
}

export interface RawAttachmentRow {
  uid: string
  id: string
  task_id: string
  mutation_id: string
  status: string
  name: string
  content_type: string
  size_bytes: number | string
  sha256: string
  width: number | null
  height: number | null
  object_key: string
  staging_key?: string | null
  reservation_expires_at: string | Date | null
  created_at: string | Date
  committed_at: string | Date | null
  deleted_at: string | Date | null
  cos_deleted_at?: string | Date | null
  updated_at: string | Date
  task_deleted?: number | boolean | null
}

export function mapAttachmentRow(row: RawAttachmentRow): StoredAttachmentRecord {
  return {
    uid: row.uid,
    id: row.id,
    taskId: row.task_id.toLowerCase(),
    mutationId: row.mutation_id.toLowerCase(),
    status: row.status as StoredAttachmentStatus,
    name: row.name,
    contentType: row.content_type,
    sizeBytes: Number(row.size_bytes),
    sha256: row.sha256,
    width: row.width === null || row.width === undefined
      ? null
      : Number(row.width),
    height: row.height === null || row.height === undefined
      ? null
      : Number(row.height),
    objectKey: row.object_key,
    stagingKey: row.staging_key ?? null,
    reservationExpiresAt: formatOptionalIso(row.reservation_expires_at),
    createdAt: formatOptionalIso(row.created_at) ?? new Date().toISOString(),
    committedAt: formatOptionalIso(row.committed_at),
    deletedAt: formatOptionalIso(row.deleted_at),
    cosDeletedAt: formatOptionalIso(row.cos_deleted_at),
    updatedAt: formatOptionalIso(row.updated_at) ?? new Date().toISOString(),
    ...(row.task_deleted !== undefined && row.task_deleted !== null
      ? {
          taskDeleted: Boolean(row.task_deleted),
        }
      : {}),
  }
}

export function toCloudAttachmentMeta(record: StoredAttachmentRecord): TodoCloudAttachmentMeta {
  return {
    id: record.id,
    name: record.name,
    contentType: record.contentType,
    size: record.sizeBytes,
    sha256: record.sha256,
    ...(record.width !== null && record.height !== null
      ? { width: record.width, height: record.height }
      : {}),
    createdAt: record.committedAt ?? record.createdAt,
  }
}

export function attachmentsReserveMatches(existing: StoredAttachmentRecord, input: {
  taskId: string
  contentType: string
  sizeBytes: number
  sha256: string
}): boolean {
  return existing.taskId === input.taskId.toLowerCase()
    && existing.contentType === input.contentType
    && existing.sizeBytes === input.sizeBytes
    && existing.sha256 === input.sha256
}

export function appendAttachmentToTaskValue(
  currentValue: Record<string, unknown>,
  meta: TodoCloudAttachmentMeta,
): { ok: true, nextValue: Record<string, unknown>, serializedJson: string } | { ok: false, error: 'attachment_limit_exceeded' | 'payload_too_large' } {
  const existingList = Array.isArray(currentValue.attachments)
    ? currentValue.attachments.filter((entry): entry is Record<string, unknown> => isSafePlainValue(entry) && typeof entry.id === 'string')
    : []
  const alreadyPresent = existingList.some(entry => entry.id === meta.id)
  const nextAttachments = alreadyPresent
    ? existingList
    : [...existingList, meta]
  if (nextAttachments.length > MAX_ATTACHMENTS_PER_TASK)
    return { ok: false, error: 'attachment_limit_exceeded' }

  const nextValue: Record<string, unknown> = {
    ...currentValue,
    attachments: nextAttachments,
  }
  const serializedJson = JSON.stringify(nextValue)
  if (textEncoder.encode(serializedJson).byteLength > MAX_VALUE_JSON_BYTES || measurePgJsonbTextBytes(nextValue) > MAX_VALUE_JSON_BYTES)
    return { ok: false, error: 'payload_too_large' }

  return { ok: true, nextValue, serializedJson }
}

export function removeAttachmentFromTaskValue(
  currentValue: Record<string, unknown>,
  attachmentId: string,
): { ok: true, nextValue: Record<string, unknown>, serializedJson: string } | { ok: false, error: 'payload_too_large' } {
  const existingList = Array.isArray(currentValue.attachments)
    ? currentValue.attachments.filter(entry => !isSafePlainValue(entry) || entry.id !== attachmentId)
    : []
  const nextValue: Record<string, unknown> = { ...currentValue }
  if (existingList.length > 0)
    nextValue.attachments = existingList
  else
    delete nextValue.attachments

  const serializedJson = JSON.stringify(nextValue)
  if (textEncoder.encode(serializedJson).byteLength > MAX_VALUE_JSON_BYTES || measurePgJsonbTextBytes(nextValue) > MAX_VALUE_JSON_BYTES)
    return { ok: false, error: 'payload_too_large' }

  return { ok: true, nextValue, serializedJson }
}
