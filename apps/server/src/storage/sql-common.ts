import type { StoredUser } from '../todo/store.js'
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
