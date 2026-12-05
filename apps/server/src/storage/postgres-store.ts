import type { PoolConfig } from 'pg'
import type { TodoStore } from '../todo/store.js'
import type {
  MutationApplyResult,
  SyncPage,
  TodoImportResult,
  TodoRecord,
  ValidatedImportRecord,
  ValidatedMutationInput,
} from '../todo/types.js'
import { Pool } from 'pg'
import { StoreBadRequestError, StoreUnavailableError } from '../todo/store.js'

export interface PgQueryResult<T = Record<string, unknown>> {
  rows: T[]
}

export interface PgClientLike {
  query: <T = Record<string, unknown>>(sql: string, values?: unknown[]) => Promise<PgQueryResult<T>>
  release: (destroy?: boolean | Error) => void
}

export interface PgPoolLike {
  connect: () => Promise<PgClientLike>
  end: () => Promise<void>
  on?: (event: 'error', listener: (...args: unknown[]) => void) => unknown
}

export interface CreatePostgresTodoStoreOptions {
  connectionString?: string
  sslCa?: string
  pool?: PgPoolLike
}

const OPERATION_SQL = {
  todo_sync_pull: 'select todo_sync.todo_sync_pull($1::bigint, $2::integer) as result',
  todo_sync_apply: 'select todo_sync.todo_sync_apply($1::uuid, $2::uuid, $3::text, $4::integer, $5::jsonb) as result',
  todo_sync_export: 'select todo_sync.todo_sync_export() as result',
  todo_sync_import: 'select todo_sync.todo_sync_import($1::jsonb, $2::boolean) as result',
} as const

interface TodoOperations {
  todo_sync_pull: [cursor: string, limit: number]
  todo_sync_apply: [mutationId: string, id: string, kind: 'list' | 'task', version: number, value: unknown]
  todo_sync_export: []
  todo_sync_import: [batchJson: string, applyChanges: boolean]
}

const CONFLICT_ERRORS = new Set([
  'version_conflict',
  'mutation_reused',
  'list_not_found',
  'list_not_empty',
])

const VALID_IMPORT_STATUSES = new Set([
  'ready',
  'created',
  'existing',
  'conflict',
  'deleted',
  'missing_list',
])

const MAX_INT64_CURSOR = 9_223_372_036_854_775_807n
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isValidTodoRecord(value: unknown): value is TodoRecord {
  if (!isPlainRecord(value))
    return false
  if (typeof value.id !== 'string' || !UUID_RE.test(value.id))
    return false
  if (value.kind !== 'list' && value.kind !== 'task')
    return false
  if (typeof value.version !== 'number' || !Number.isInteger(value.version) || value.version <= 0)
    return false
  if (typeof value.updatedAt !== 'string' || Number.isNaN(Date.parse(value.updatedAt)))
    return false

  if (value.value === null)
    return typeof value.deletedAt === 'string' && !Number.isNaN(Date.parse(value.deletedAt))

  if (value.deletedAt !== null || !isPlainRecord(value.value))
    return false
  if (typeof value.value.title !== 'string' || !value.value.title.trim())
    return false
  if (value.kind === 'task' && typeof value.value.status !== 'string')
    return false
  return true
}

/**
 * Build node-postgres pool configuration with strict TLS CA enforcement when a CA certificate is supplied.
 */
export function buildPgPoolConfig(connectionString: string, sslCa?: string): PoolConfig {
  const baseConfig: PoolConfig = {
    connectionString,
    max: 5,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 10_000,
    idle_in_transaction_session_timeout: 15_000,
    application_name: 'yunlefun-todo-sync',
  }

  if (!sslCa)
    return baseConfig

  let parsed: URL
  try {
    parsed = new URL(connectionString)
  }
  catch {
    throw new Error('Invalid PostgreSQL connection string')
  }

  const sslMode = parsed.searchParams.get('sslmode')?.trim().toLowerCase()
  if (sslMode === 'disable' || sslMode === 'allow' || sslMode === 'prefer' || sslMode === 'no-verify')
    throw new Error(`DATABASE_CA cannot be combined with sslmode=${sslMode}`)

  const sslParam = parsed.searchParams.get('ssl')?.trim().toLowerCase()
  if (sslParam === '0' || sslParam === 'false' || sslParam === 'no-verify')
    throw new Error(`DATABASE_CA cannot be combined with ssl=${sslParam}`)

  if (parsed.searchParams.has('sslnegotiation')) {
    const sslNegotiation = parsed.searchParams.get('sslnegotiation')?.trim().toLowerCase()
    if (sslNegotiation !== 'postgres')
      throw new Error(`DATABASE_CA cannot be combined with sslnegotiation=${parsed.searchParams.get('sslnegotiation')}`)
  }

  for (const key of [
    'ssl',
    'sslmode',
    'sslrootcert',
    'sslcert',
    'sslkey',
    'uselibpqcompat',
  ])
    parsed.searchParams.delete(key)

  return {
    ...baseConfig,
    connectionString: parsed.toString(),
    ssl: {
      ca: sslCa.replaceAll('\\n', '\n'),
      rejectUnauthorized: true,
    },
  }
}

const ISSUER_BINDING_OWNER = '!issuer-binding!'
const ISSUER_BINDING_RECORD_ID = '00000000-0000-0000-0000-000000000001'

/**
 * Create a PostgreSQL-backed TodoStore executing `todo_sync.*` stored procedures inside per-user RLS transactions.
 */
export function createPostgresTodoStore(
  options: CreatePostgresTodoStoreOptions,
): TodoStore & { close: () => Promise<void> } {
  const pool: PgPoolLike | undefined = options.pool ?? (
    options.connectionString
      ? new Pool(buildPgPoolConfig(options.connectionString, options.sslCa))
      : undefined
  )

  // Idle connections can close during database failovers; the pool replaces them on demand.
  pool?.on?.('error', () => undefined)

  async function runForUser<T extends keyof TodoOperations>(
    uid: string,
    operation: T,
    args: TodoOperations[T],
    webListGroupMode?: 'remove' | 'preserve',
  ): Promise<Record<string, unknown>> {
    if (!pool)
      throw new StoreUnavailableError('PostgreSQL 待办存储尚未配置')

    let value: unknown
    try {
      const client = await pool.connect()
      try {
        await client.query('begin')
        await client.query('select set_config(\'yunlefun.todo_user\', $1, true)', [uid])
        if (webListGroupMode)
          await client.query('select set_config(\'yunlefun.web_list_group_mode\', $1, true)', [webListGroupMode])
        const result = await client.query<{ result: unknown }>(OPERATION_SQL[operation], args)
        value = result.rows[0]?.result
        await client.query('commit')
      }
      catch (error) {
        // Never allow a failed transaction or dirty session variable to return to the pool.
        await client.query('rollback').catch(() => undefined)
        client.release(true)
        throw error
      }
      client.release()
    }
    catch (error) {
      if (isPlainRecord(error) && ['22023', '22P02'].includes(String(error.code)))
        throw new StoreBadRequestError('无效的待办同步数据')
      throw new StoreUnavailableError('PostgreSQL 待办数据库暂不可用')
    }

    if (!isPlainRecord(value))
      throw new StoreUnavailableError('PostgreSQL 待办数据库返回了无效结果')

    return value
  }

  return {
    dialect: 'postgres',
    async syncPage(uid: string, cursor: string, limit: number): Promise<SyncPage> {
      const result = await runForUser(uid, 'todo_sync_pull', [
        cursor,
        limit,
      ])
      if (
        !Array.isArray(result.records)
        || !result.records.every(isValidTodoRecord)
        || typeof result.cursor !== 'string'
        || !/^\d{1,19}$/.test(result.cursor)
        || BigInt(result.cursor) > MAX_INT64_CURSOR
        || typeof result.hasMore !== 'boolean'
      ) {
        throw new StoreUnavailableError('PostgreSQL 待办同步返回了异常结构')
      }
      return {
        records: result.records,
        cursor: result.cursor,
        hasMore: result.hasMore,
      }
    },

    async applyMutation(uid: string, mutation: ValidatedMutationInput): Promise<MutationApplyResult> {
      const result = await runForUser(
        uid,
        'todo_sync_apply',
        [
          mutation.mutationId,
          mutation.id,
          mutation.kind,
          mutation.version,
          mutation.rawValue !== undefined
            ? mutation.rawValue
            : mutation.value,
        ],
        mutation.webListGroupMode,
      )

      if (typeof result.error === 'string' && CONFLICT_ERRORS.has(result.error)) {
        return {
          status: 'conflict',
          error: result.error as 'version_conflict' | 'mutation_reused' | 'list_not_found' | 'list_not_empty',
          ...('record' in result
            ? { record: (result.record as TodoRecord | null | undefined) ?? null }
            : {}),
        }
      }

      if (!isPlainRecord(result.record))
        throw new StoreUnavailableError('PostgreSQL 待办数据库返回了异常的变更结果')

      return {
        status: 'ok',
        record: result.record as unknown as TodoRecord,
      }
    },

    async exportLiveRecords(uid: string): Promise<TodoRecord[]> {
      const result = await runForUser(uid, 'todo_sync_export', [])
      if (
        !Array.isArray(result.records)
        || !result.records.every(record => isValidTodoRecord(record) && record.deletedAt === null && record.value !== null)
      ) {
        throw new StoreUnavailableError('PostgreSQL 待办导出返回了异常结构')
      }
      return result.records
    },

    async importBatch(uid: string, items: ValidatedImportRecord[], applyChanges: boolean): Promise<TodoImportResult> {
      const batchJson = JSON.stringify(
        items.map(({ id, mutationId, kind, value, rawValue }) => ({
          id,
          mutationId,
          kind,
          value: rawValue ?? value,
        })),
      )
      const result = await runForUser(uid, 'todo_sync_import', [batchJson, applyChanges])
      if (!Array.isArray(result.items) || result.items.length !== items.length)
        throw new StoreUnavailableError('PostgreSQL 待办导入返回了异常结构')

      const expectedIds = new Set(items.map(item => item.id))
      const seenIds = new Set<string>()
      for (const entry of result.items) {
        if (
          !isPlainRecord(entry)
          || typeof entry.id !== 'string'
          || !expectedIds.has(entry.id)
          || seenIds.has(entry.id)
          || typeof entry.status !== 'string'
          || !VALID_IMPORT_STATUSES.has(entry.status)
        ) {
          throw new StoreUnavailableError('PostgreSQL 待办导入返回了异常条目')
        }
        seenIds.add(entry.id)
      }
      if (seenIds.size !== expectedIds.size)
        throw new StoreUnavailableError('PostgreSQL 待办导入返回条目不完整')

      return {
        items: result.items as TodoImportResult['items'],
      }
    },

    async checkOrBindIssuer(issuerKey: string, allowSwitch: boolean): Promise<boolean> {
      if (!pool)
        throw new StoreUnavailableError('PostgreSQL 待办存储尚未配置')

      const client = await pool.connect()
      try {
        await client.query('begin')
        await client.query('select set_config(\'yunlefun.todo_user\', $1, true)', [ISSUER_BINDING_OWNER])
        await client.query(
          `insert into todo_sync.accounts (owner_uid, change_seq) values ($1, 1) on conflict do nothing`,
          [ISSUER_BINDING_OWNER],
        )
        await client.query(
          `insert into todo_sync.records (owner_uid, id, kind, version, change_seq, value)
           values ($1, $2::uuid, 'list', 1, 1, jsonb_build_object('issuer', $3::text))
           on conflict (owner_uid, id) do nothing`,
          [ISSUER_BINDING_OWNER, ISSUER_BINDING_RECORD_ID, issuerKey],
        )
        const row = await client.query<{ issuer?: string }>(
          `select value->>'issuer' as issuer
           from todo_sync.records
           where owner_uid = $1 and id = $2::uuid`,
          [ISSUER_BINDING_OWNER, ISSUER_BINDING_RECORD_ID],
        )
        const stored = row.rows[0]?.issuer
        if (!stored)
          throw new StoreUnavailableError('PostgreSQL issuer binding marker readback was empty')
        if (stored === issuerKey) {
          await client.query('commit')
          client.release()
          return true
        }
        if (!allowSwitch) {
          await client.query('commit')
          client.release()
          return false
        }
        await client.query(
          `update todo_sync.records
           set value = jsonb_build_object('issuer', $3::text), version = version + 1, updated_at = now()
           where owner_uid = $1 and id = $2::uuid`,
          [ISSUER_BINDING_OWNER, ISSUER_BINDING_RECORD_ID, issuerKey],
        )
        await client.query('commit')
        client.release()
        return true
      }
      catch (error) {
        await client.query('rollback').catch(() => undefined)
        client.release(true)
        throw error
      }
    },

    async close(): Promise<void> {
      if (pool)
        await pool.end()
    },
  }
}
