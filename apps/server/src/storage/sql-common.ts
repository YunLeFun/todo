import type {
  StoredMicrosoftConnection,
  StoredMicrosoftOAuthState,
  StoredMicrosoftSyncSummary,
  StoredUser,
} from '../todo/store.js'
import type { TodoListValue, TodoRecord, TodoRecordKind, ValidatedMutationInput } from '../todo/types.js'
import { isSafePlainValue } from './utils.js'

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

export interface RawTodoRecordRow {
  uid: string
  id: string
  kind: string
  version: number
  value_json: string | null
  list_id: string | null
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
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at ?? null,
  }
}

export function buildEffectiveValueJson(
  mutation: ValidatedMutationInput,
  existingRow: RawTodoRecordRow | null,
): string | null {
  if (mutation.value === null)
    return null

  const valueCopy = JSON.parse(JSON.stringify(mutation.value)) as TodoListValue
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
    if (isSafePlainValue(existingValue) && 'group' in existingValue && existingValue.group !== undefined) {
      valueCopy.group = existingValue.group as TodoListValue['group']
    }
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
      skippedDuplicates: rawSummary.skippedDuplicates,
      filteredCompleted: rawSummary.filteredCompleted,
      oversizedTasks: rawSummary.oversizedTasks,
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
