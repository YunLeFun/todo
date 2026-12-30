import type { PoolConfig } from 'pg'
import type {
  AttachmentUsageSummary,
  CommitAttachmentResult,
  DeleteAttachmentResult,
  PendingCosDeleteItem,
  ReserveAttachmentInput,
  ReserveAttachmentResult,
  StoredAttachmentRecord,
  TodoAttachmentStore,
} from '../attachments/types.js'
import type { TodoUsageSummary } from '../entitlements/types.js'
import type { IntegrationStore, StoredIntegration } from '../integrations/types.js'
import type { SharedListStore } from '../shared/types.js'
import type { SimulationStatus } from '../simulation-control.js'
import type { SimulationAttachment, SimulationStore } from '../todo-simulation.js'
import type {
  MicrosoftIntegrationStore,
  StoredMicrosoftConnection,
  StoredMicrosoftOAuthState,
  TodoMutationStoreOptions,
  TodoStore,
} from '../todo/store.js'
import type {
  CompletedCleanupResult,
  MutationApplyResult,
  SyncPage,
  TodoImportResult,
  TodoRecord,
  TodoTimestampRepairItem,
  TodoTimestampRepairResult,
  ValidatedCompletedCleanupInput,
  ValidatedImportRecord,
  ValidatedMutationInput,
} from '../todo/types.js'
import type { RawAttachmentRow, RawMicrosoftConnectionRow, RawMicrosoftOAuthStateRow } from './sql-common.js'
import { Pool } from 'pg'
import { MAX_ATTACHMENTS_PER_TASK } from '../attachments/types.js'
import { DEFAULT_FREE_MAX_TASKS } from '../entitlements/types.js'
import { IntegrationStorageNotReadyError } from '../integrations/types.js'
import {
  MICROSOFT_COMPLETION_LEASE_PREFIX,
  MICROSOFT_COMPLETION_LEASE_TTL_MS,
  StoreBadRequestError,
  StoreUnavailableError,
} from '../todo/store.js'
import { createPostgresSharedStore } from './shared-postgres-store.js'
import {
  appendAttachmentToTaskValue,
  attachmentsReserveMatches,
  computeCompletedCleanupCutoffIso,
  mapAttachmentRow,
  mapMicrosoftConnectionRow,
  mapMicrosoftOAuthStateRow,
  removeAttachmentFromTaskValue,
  toCloudAttachmentMeta,
} from './sql-common.js'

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
  patch_receipt: 'select todo_sync.patch_receipt($1::uuid, $2::text, $3::uuid, $4::uuid) as result',
  control_simulation: 'select todo_sync.control_simulation($1::boolean, $2::jsonb) as result',
  sidebar_pull: `select json_build_object('page',todo_sync.todo_sync_pull($1::bigint,$2::integer),
    'sidebar',(select json_build_object('revision',sidebar_revision,'payload',case when sidebar_revision <> $3 then sidebar_payload end)
    from todo_sync.accounts where owner_uid=todo_sync.require_user())) as result`,
  sidebar_read: `select coalesce((select json_build_object('revision',sidebar_revision,'payload',case when sidebar_revision <> $1 then sidebar_payload end) from todo_sync.accounts where owner_uid=todo_sync.require_user()),'{}'::json) as result`,
  sidebar_write: `with changed as (
    insert into todo_sync.accounts(owner_uid,sidebar_revision,sidebar_payload) values(todo_sync.require_user(),1,$2)
    on conflict(owner_uid) do update set sidebar_revision=accounts.sidebar_revision+1,sidebar_payload=excluded.sidebar_payload
    where accounts.sidebar_revision=$1 returning 1
  ) select json_build_object('ok',exists(select from changed)) as result`,
  todo_sync_pull: 'select todo_sync.todo_sync_pull($1::bigint, $2::integer) as result',
  todo_sync_apply: 'select todo_sync.todo_sync_apply($1::uuid, $2::uuid, $3::text, $4::integer, $5::jsonb) as result',
  todo_sync_export: 'select todo_sync.todo_sync_export() as result',
  todo_sync_import: 'select todo_sync.todo_sync_import($1::jsonb, $2::boolean) as result',
  todo_sync_repair_timestamps: 'select todo_sync.todo_sync_repair_timestamps($1::jsonb) as result',
  todo_cleanup_completed: 'select todo_sync.todo_cleanup_completed($1::timestamptz, $2::boolean, $3::integer) as result',
} as const

interface TodoOperations {
  sidebar_pull: [string, number, number]
  sidebar_read: [number]
  sidebar_write: [number, string]
  patch_receipt: [mutation: string, hash: string, list: string | null, membership: string | null]
  control_simulation: [purge: boolean, objects: string | null]
  todo_sync_pull: [cursor: string, limit: number]
  todo_sync_apply: [mutationId: string, id: string, kind: 'list' | 'task', version: number, value: unknown]
  todo_sync_export: []
  todo_sync_import: [batchJson: string, applyChanges: boolean]
  todo_sync_repair_timestamps: [repairsJson: string]
  todo_cleanup_completed: [cutoffIso: string | null, dryRun: boolean, limit: number]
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
  'limit_exceeded',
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
    application_name: 'yunlefun-todo',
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
 * Create a PostgreSQL-backed TodoStore and IntegrationStore executing `todo_sync.*` operations inside per-user RLS transactions.
 */
export function createPostgresTodoStore(
  options: CreatePostgresTodoStoreOptions,
): TodoStore & IntegrationStore & MicrosoftIntegrationStore & TodoAttachmentStore & SharedListStore & SimulationStore & { close: () => Promise<void> } {
  const pool: PgPoolLike | undefined = options.pool ?? (
    options.connectionString
      ? new Pool(buildPgPoolConfig(options.connectionString, options.sslCa))
      : undefined
  )

  // Idle connections can close during database failovers; the pool replaces them on demand.
  pool?.on?.('error', () => undefined)
  const sharedStore = createPostgresSharedStore(() => pool)

  async function runForUser<T extends keyof TodoOperations>(
    uid: string,
    operation: T,
    args: TodoOperations[T],
    txOptions?: {
      patchHash?: string
      webListGroupMode?: 'remove' | 'preserve'
      maxTasks?: number | null
    },
  ): Promise<Record<string, unknown>> {
    if (!pool)
      throw new StoreUnavailableError('PostgreSQL 待办存储尚未配置')

    let value: unknown
    try {
      const client = await pool.connect()
      try {
        await client.query('begin')
        await client.query('select set_config(\'yunlefun.todo_user\', $1, true)', [uid])
        if (txOptions?.patchHash)
          await client.query('select set_config(\'yunlefun.todo_patch_hash\', $1, true)', [txOptions.patchHash])
        if (txOptions?.webListGroupMode)
          await client.query('select set_config(\'yunlefun.web_list_group_mode\', $1, true)', [txOptions.webListGroupMode])
        if (txOptions?.maxTasks !== undefined && txOptions.maxTasks !== null) {
          await client.query('select set_config(\'yunlefun.max_tasks\', $1, true)', [
            String(txOptions.maxTasks),
          ])
        }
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
      if (isPlainRecord(error) && String(error.code) === '42883' && operation === 'todo_cleanup_completed')
        throw new StoreUnavailableError('待办批量清理数据库迁移尚未完成，请先执行 PostgreSQL 迁移')
      throw new StoreUnavailableError('PostgreSQL 待办数据库暂不可用')
    }

    if (!isPlainRecord(value))
      throw new StoreUnavailableError('PostgreSQL 待办数据库返回了无效结果')

    return value
  }

  return {
    ...sharedStore,
    async controlSimulation(uid, objects) {
      const result = await runForUser(uid, 'control_simulation', [
        objects !== undefined,
        objects
          ? JSON.stringify(objects)
          : null,
      ])
      if (!['ready', 'blocked', 'purged'].includes(String(result.state)))
        throw new StoreUnavailableError('模拟账号清理结果无效')
      return result as unknown as SimulationStatus & { objects?: SimulationAttachment[] }
    },
    dialect: 'postgres',
    async readSidebar(uid, known) {
      const row = await runForUser(uid, 'sidebar_read', [known])
      return {
        revision: Number(row.revision ?? 0),
        payload: typeof row.payload === 'string'
          ? row.payload
          : null,
      }
    },
    async writeSidebar(uid, revision, payload) {
      return (await runForUser(uid, 'sidebar_write', [revision, payload])).ok === true
    },
    async syncPage(uid, cursor, limit, sidebar): Promise<SyncPage> {
      let result: Record<string, unknown>
      if (sidebar) {
        const both = await runForUser(uid, 'sidebar_pull', [cursor, limit, sidebar.known])
        const row = both.sidebar
        sidebar.row = isPlainRecord(row)
          ? {
              revision: Number(row.revision),
              payload: typeof row.payload === 'string'
                ? row.payload
                : null,
            }
          : null
        result = isPlainRecord(both.page)
          ? both.page
          : {}
      }
      else {
        result = await runForUser(uid, 'todo_sync_pull', [cursor, limit])
      }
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

    async readPatchReceipt(uid, mutationId, hash, shared) {
      return runForUser(uid, 'patch_receipt', [
        mutationId,
        hash,
        shared?.listId ?? null,
        shared?.membershipInstanceId ?? null,
      ])
    },

    async applyMutation(
      uid: string,
      mutation: ValidatedMutationInput,
      _nowIso?: string,
      options?: TodoMutationStoreOptions,
    ): Promise<MutationApplyResult> {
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
        {
          patchHash: mutation.patchHash,
          webListGroupMode: mutation.webListGroupMode,
          maxTasks: options?.maxTasks,
        },
      )

      if (result.error === 'task_limit_exceeded') {
        const limit = typeof result.limit === 'number' && Number.isFinite(result.limit)
          ? result.limit
          : (options?.maxTasks ?? DEFAULT_FREE_MAX_TASKS)
        return {
          status: 'limit_exceeded',
          limit,
        }
      }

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
        replayed: result.replayed === true,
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

    async importBatch(
      uid: string,
      items: ValidatedImportRecord[],
      applyChanges: boolean,
      _nowIso?: string,
      options?: TodoMutationStoreOptions,
    ): Promise<TodoImportResult> {
      const batchJson = JSON.stringify(
        items.map(({ id, mutationId, kind, value, rawValue, createdAt, updatedAt, lastActivityAt }) => ({
          id,
          mutationId,
          kind,
          value: rawValue ?? value,
          ...(createdAt !== undefined
            ? { createdAt }
            : {}),
          ...(lastActivityAt
            ? { lastActivityAt }
            : {}),
          ...(updatedAt !== undefined
            ? { updatedAt }
            : {}),
        })),
      )
      const result = await runForUser(
        uid,
        'todo_sync_import',
        [batchJson, applyChanges],
        { maxTasks: options?.maxTasks },
      )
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

    async repairRecordTimestamps(
      uid: string,
      repairs: TodoTimestampRepairItem[],
    ): Promise<TodoTimestampRepairResult> {
      if (!repairs.length)
        return { repairedIds: [], skippedIds: [] }
      const result = await runForUser(
        uid,
        'todo_sync_repair_timestamps',
        [
          JSON.stringify(repairs),
        ],
      )
      const repairedIds = Array.isArray(result.repairedIds)
        ? result.repairedIds.filter((v): v is string => typeof v === 'string')
        : []
      const skippedIds = Array.isArray(result.skippedIds)
        ? result.skippedIds.filter((v): v is string => typeof v === 'string')
        : []
      return { repairedIds, skippedIds }
    },

    async cleanupCompletedTasks(
      uid: string,
      input: ValidatedCompletedCleanupInput,
      nowIso: string = new Date().toISOString(),
    ): Promise<CompletedCleanupResult> {
      const cutoffIso = computeCompletedCleanupCutoffIso(input.mode, input.olderThanDays, nowIso)
      const result = await runForUser(uid, 'todo_cleanup_completed', [
        cutoffIso,
        input.dryRun,
        input.limit,
      ])
      const usageRaw = isPlainRecord(result.usage)
        ? result.usage
        : null
      if (
        typeof result.matchedCount !== 'number'
        || typeof result.deletedCount !== 'number'
        || typeof result.remainingCount !== 'number'
        || typeof result.hasMore !== 'boolean'
        || typeof result.affectedAttachmentCount !== 'number'
        || typeof result.cursor !== 'string'
        || !usageRaw
        || typeof usageRaw.activeTasks !== 'number'
        || typeof usageRaw.totalLiveTasks !== 'number'
        || typeof usageRaw.totalLiveLists !== 'number'
      ) {
        throw new StoreUnavailableError('PostgreSQL 批量清理返回了异常结构')
      }
      return {
        mode: input.mode,
        olderThanDays: input.olderThanDays,
        cutoffIso,
        dryRun: input.dryRun,
        matchedCount: result.matchedCount,
        deletedCount: result.deletedCount,
        remainingCount: result.remainingCount,
        hasMore: result.hasMore,
        affectedAttachmentCount: result.affectedAttachmentCount,
        cursor: result.cursor,
        usage: {
          activeTasks: usageRaw.activeTasks,
          totalLiveTasks: usageRaw.totalLiveTasks,
          totalLiveLists: usageRaw.totalLiveLists,
        },
      }
    },

    async getUsageSummary(uid: string): Promise<TodoUsageSummary> {
      return await runIntegrationTx(uid, async (client) => {
        const res = await client.query<{
          active_tasks: string
          total_live_tasks: string
          total_live_lists: string
        }>(
          `select
             coalesce(sum(case when kind = 'task' and coalesce(value->>'status', '') <> 'completed' then 1 else 0 end), 0)::text as active_tasks,
             coalesce(sum(case when kind = 'task' then 1 else 0 end), 0)::text as total_live_tasks,
             coalesce(sum(case when kind = 'list' then 1 else 0 end), 0)::text as total_live_lists
           from todo_sync.records
           where owner_uid = $1 and deleted_at is null`,
          [uid],
        )
        const row = res.rows[0]
        return {
          activeTasks: Number(row?.active_tasks ?? 0),
          totalLiveTasks: Number(row?.total_live_tasks ?? 0),
          totalLiveLists: Number(row?.total_live_lists ?? 0),
        }
      })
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

    async listUserIntegrations(uid: string): Promise<StoredIntegration[]> {
      return runIntegrationTx(uid, async (client) => {
        const res = await client.query<PgIntegrationRow>(
          `select owner_uid, provider, enabled, config, secret_ciphertext, last_pushed_at, last_error, updated_at
           from todo_sync.integrations
           where owner_uid = $1
           order by provider asc`,
          [uid],
        )
        return res.rows.map(mapPgIntegrationRow)
      })
    },

    async getUserIntegration(uid: string, provider: string): Promise<StoredIntegration | null> {
      return runIntegrationTx(uid, async (client) => {
        const res = await client.query<PgIntegrationRow>(
          `select owner_uid, provider, enabled, config, secret_ciphertext, last_pushed_at, last_error, updated_at
           from todo_sync.integrations
           where owner_uid = $1 and provider = $2`,
          [uid, provider],
        )
        return res.rows[0]
          ? mapPgIntegrationRow(res.rows[0])
          : null
      })
    },

    async upsertUserIntegration(record: StoredIntegration): Promise<void> {
      await runIntegrationTx(record.uid, async (client) => {
        await client.query(
          `insert into todo_sync.accounts (owner_uid) values ($1) on conflict do nothing`,
          [record.uid],
        )
        await client.query(
          `insert into todo_sync.integrations (
             owner_uid, provider, enabled, config, secret_ciphertext, last_pushed_at, last_error, updated_at
           )
           values ($1, $2, $3, $4::jsonb, $5, $6::timestamptz, $7, $8::timestamptz)
           on conflict (owner_uid, provider) do update set
             enabled = excluded.enabled,
             config = excluded.config,
             secret_ciphertext = excluded.secret_ciphertext,
             last_pushed_at = excluded.last_pushed_at,
             last_error = excluded.last_error,
             updated_at = excluded.updated_at`,
          [
            record.uid,
            record.provider,
            record.enabled,
            record.configJson,
            record.secretCiphertext,
            record.lastPushedAt,
            record.lastError,
            record.updatedAt,
          ],
        )
      })
    },

    async deleteUserIntegration(uid: string, provider: string): Promise<void> {
      await runIntegrationTx(uid, async (client) => {
        await client.query(
          `delete from todo_sync.integrations where owner_uid = $1 and provider = $2`,
          [uid, provider],
        )
      })
    },

    async updateIntegrationPushStatus(
      uid: string,
      provider: string,
      status: { lastPushedAt?: string | null, lastError: string | null, updatedAt: string },
    ): Promise<void> {
      await runIntegrationTx(uid, async (client) => {
        if (status.lastPushedAt === undefined) {
          await client.query(
            `update todo_sync.integrations
             set last_error = $3, updated_at = $4::timestamptz
             where owner_uid = $1 and provider = $2`,
            [
              uid,
              provider,
              status.lastError,
              status.updatedAt,
            ],
          )
        }
        else {
          await client.query(
            `update todo_sync.integrations
             set last_pushed_at = $3::timestamptz, last_error = $4, updated_at = $5::timestamptz
             where owner_uid = $1 and provider = $2`,
            [
              uid,
              provider,
              status.lastPushedAt,
              status.lastError,
              status.updatedAt,
            ],
          )
        }
      })
    },

    async close(): Promise<void> {
      if (pool)
        await pool.end()
    },

    async getMicrosoftConnection(uid: string): Promise<StoredMicrosoftConnection | null> {
      if (!pool)
        throw new StoreUnavailableError('PostgreSQL 待办存储尚未配置')

      const client = await pool.connect()
      try {
        await client.query('begin')
        await client.query('select set_config(\'yunlefun.todo_user\', $1, true)', [uid])
        const res = await client.query<RawMicrosoftConnectionRow>(
          `select owner_uid as uid,
                  encrypted_refresh_token,
                  include_completed,
                  list_id_mapping as list_id_mapping_json,
                  connected_at,
                  last_synced_at,
                  last_sync_summary as last_sync_summary_json,
                  updated_at
           from todo_sync.microsoft_connections
           where owner_uid = $1`,
          [uid],
        )
        await client.query('commit')
        client.release()
        const row = res.rows[0]
        return row
          ? mapMicrosoftConnectionRow(row)
          : null
      }
      catch (error) {
        await client.query('rollback').catch(() => undefined)
        client.release(true)
        throw error
      }
    },

    async upsertMicrosoftConnection(conn: StoredMicrosoftConnection): Promise<void> {
      if (!pool)
        throw new StoreUnavailableError('PostgreSQL 待办存储尚未配置')

      const client = await pool.connect()
      try {
        await client.query('begin')
        await client.query('select set_config(\'yunlefun.todo_user\', $1, true)', [conn.uid])
        await client.query(
          `insert into todo_sync.microsoft_connections (
             owner_uid, encrypted_refresh_token, include_completed, list_id_mapping, connected_at, last_synced_at, last_sync_summary, updated_at
           ) values ($1, $2, $3, $4::jsonb, $5::timestamptz, $6::timestamptz, $7::jsonb, $8::timestamptz)
           on conflict (owner_uid) do update set
             encrypted_refresh_token = excluded.encrypted_refresh_token,
             include_completed = excluded.include_completed,
             list_id_mapping = excluded.list_id_mapping,
             connected_at = excluded.connected_at,
             last_synced_at = excluded.last_synced_at,
             last_sync_summary = excluded.last_sync_summary,
             updated_at = excluded.updated_at`,
          [
            conn.uid,
            conn.encryptedRefreshToken,
            conn.includeCompleted,
            JSON.stringify(conn.listIdMapping),
            conn.connectedAt,
            conn.lastSyncedAt,
            conn.lastSyncSummary
              ? JSON.stringify(conn.lastSyncSummary)
              : null,
            conn.updatedAt,
          ],
        )
        await client.query('commit')
        client.release()
      }
      catch (error) {
        await client.query('rollback').catch(() => undefined)
        client.release(true)
        throw error
      }
    },

    async updateMicrosoftConnectionIfConnected(
      conn: StoredMicrosoftConnection,
      expectedConnectedAt: string | null,
    ): Promise<boolean> {
      return await runIntegrationTx(conn.uid, async (client) => {
        const res = await client.query<{ owner_uid: string }>(
          `update todo_sync.microsoft_connections
           set encrypted_refresh_token = $1,
               include_completed = $2,
               list_id_mapping = $3::jsonb,
               last_synced_at = $4::timestamptz,
               last_sync_summary = $5::jsonb,
               updated_at = $6::timestamptz
           where owner_uid = $7
             and encrypted_refresh_token is not null
             and connected_at is not distinct from $8::timestamptz
           returning owner_uid`,
          [
            conn.encryptedRefreshToken,
            conn.includeCompleted,
            JSON.stringify(conn.listIdMapping),
            conn.lastSyncedAt,
            conn.lastSyncSummary
              ? JSON.stringify(conn.lastSyncSummary)
              : null,
            conn.updatedAt,
            conn.uid,
            expectedConnectedAt,
          ],
        )
        return res.rows.length > 0
      })
    },

    async completeMicrosoftOAuthConnection(
      completionStateHash: string,
      conn: StoredMicrosoftConnection,
      nowMs: number,
    ): Promise<boolean> {
      return await runIntegrationTx(conn.uid, async (client) => {
        await client.query(`insert into todo_sync.accounts (owner_uid) values ($1) on conflict do nothing`, [conn.uid])
        await client.query(`select 1 from todo_sync.accounts where owner_uid = $1 for update`, [conn.uid])
        const res = await client.query<{ owner_uid: string }>(
          `with claimed as (
             delete from todo_sync.microsoft_oauth_states
             where state_hash = $1 and owner_uid = $2 and expires_at > $3
             returning owner_uid
           ),
           upserted as (
             insert into todo_sync.microsoft_connections (
               owner_uid, encrypted_refresh_token, include_completed, list_id_mapping, connected_at, last_synced_at, last_sync_summary, updated_at
             )
             select
               claimed.owner_uid, $4, $5, $6::jsonb, $7::timestamptz, $8::timestamptz, $9::jsonb, $10::timestamptz
             from claimed
             on conflict (owner_uid) do update set
               encrypted_refresh_token = excluded.encrypted_refresh_token,
               include_completed = excluded.include_completed,
               list_id_mapping = todo_sync.microsoft_connections.list_id_mapping,
               connected_at = coalesce(todo_sync.microsoft_connections.connected_at, excluded.connected_at),
               last_synced_at = coalesce(todo_sync.microsoft_connections.last_synced_at, excluded.last_synced_at),
               last_sync_summary = coalesce(todo_sync.microsoft_connections.last_sync_summary, excluded.last_sync_summary),
               updated_at = excluded.updated_at
             returning owner_uid
           )
           select owner_uid from upserted`,
          [
            completionStateHash,
            conn.uid,
            nowMs,
            conn.encryptedRefreshToken,
            conn.includeCompleted,
            JSON.stringify(conn.listIdMapping),
            conn.connectedAt,
            conn.lastSyncedAt,
            conn.lastSyncSummary
              ? JSON.stringify(conn.lastSyncSummary)
              : null,
            conn.updatedAt,
          ],
        )
        return res.rows.length > 0
      })
    },

    async deleteMicrosoftConnection(uid: string): Promise<void> {
      await runIntegrationTx(uid, async (client) => {
        await client.query(`insert into todo_sync.accounts (owner_uid) values ($1) on conflict do nothing`, [uid])
        await client.query(`select 1 from todo_sync.accounts where owner_uid = $1 for update`, [uid])
        await client.query(`delete from todo_sync.microsoft_oauth_states where owner_uid = $1`, [uid])
        await client.query(`delete from todo_sync.microsoft_connections where owner_uid = $1`, [uid])
      })
    },

    async saveMicrosoftOAuthState(state: StoredMicrosoftOAuthState): Promise<void> {
      if (!pool)
        throw new StoreUnavailableError('PostgreSQL 待办存储尚未配置')

      const client = await pool.connect()
      try {
        await client.query('begin')
        await client.query(`delete from todo_sync.microsoft_oauth_states where expires_at <= $1`, [state.createdAt])
        await client.query(
          `insert into todo_sync.microsoft_oauth_states (
             state_hash, owner_uid, code_verifier, return_to, include_completed, auto_sync, expires_at, created_at
           ) values ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            state.stateHash,
            state.uid,
            state.codeVerifier,
            state.returnTo,
            state.includeCompleted,
            state.autoSync,
            state.expiresAt,
            state.createdAt,
          ],
        )
        await client.query('commit')
        client.release()
      }
      catch (error) {
        await client.query('rollback').catch(() => undefined)
        client.release(true)
        throw error
      }
    },

    async consumeMicrosoftOAuthState(stateHash: string, nowMs: number): Promise<StoredMicrosoftOAuthState | null> {
      if (!pool)
        throw new StoreUnavailableError('PostgreSQL 待办存储尚未配置')

      const client = await pool.connect()
      try {
        await client.query('begin')
        const peekRes = await client.query<{ owner_uid: string }>(
          `select owner_uid from todo_sync.microsoft_oauth_states where state_hash = $1 and expires_at > $2`,
          [stateHash, nowMs],
        )
        const ownerUid = peekRes.rows[0]?.owner_uid
        if (!ownerUid) {
          await client.query('commit')
          client.release()
          return null
        }

        await client.query('select set_config(\'yunlefun.todo_user\', $1, true)', [ownerUid])
        await client.query(`insert into todo_sync.accounts (owner_uid) values ($1) on conflict do nothing`, [ownerUid])
        await client.query(`select 1 from todo_sync.accounts where owner_uid = $1 for update`, [ownerUid])
        await client.query(
          `delete from todo_sync.microsoft_oauth_states where owner_uid = $1 and expires_at <= $2`,
          [ownerUid, nowMs],
        )

        const res = await client.query<RawMicrosoftOAuthStateRow>(
          `delete from todo_sync.microsoft_oauth_states
           where state_hash = $1 and expires_at > $2
           returning state_hash, owner_uid as uid, code_verifier, return_to, include_completed, auto_sync, expires_at, created_at`,
          [stateHash, nowMs],
        )
        const row = res.rows[0]
        if (row) {
          await client.query(
            `insert into todo_sync.microsoft_oauth_states (
               state_hash, owner_uid, code_verifier, return_to, include_completed, auto_sync, expires_at, created_at
             ) values ($1, $2, '', null, $3, $4, $5, $6)
             on conflict (state_hash) do nothing`,
            [
              `${MICROSOFT_COMPLETION_LEASE_PREFIX}${stateHash}`,
              row.uid,
              row.include_completed,
              row.auto_sync,
              nowMs + MICROSOFT_COMPLETION_LEASE_TTL_MS,
              nowMs,
            ],
          )
        }
        await client.query('commit')
        client.release()
        return row
          ? mapMicrosoftOAuthStateRow(row)
          : null
      }
      catch (error) {
        await client.query('rollback').catch(() => undefined)
        client.release(true)
        throw error
      }
    },

    async getAttachmentUsage(uid: string, nowIso = new Date().toISOString()): Promise<AttachmentUsageSummary> {
      return await runIntegrationTx(uid, async (client) => {
        await client.query(`insert into todo_sync.accounts (owner_uid) values ($1) on conflict do nothing`, [uid])
        await client.query(`select 1 from todo_sync.accounts where owner_uid = $1 for update`, [uid])
        await client.query(
          `update todo_sync.attachments
           set status = 'expired', updated_at = $2::timestamptz
           where owner_uid = $1 and status = 'reserved'
             and reservation_expires_at is not null and reservation_expires_at <= $2::timestamptz`,
          [uid, nowIso],
        )
        const res = await client.query<{ used_bytes: string, reserved_bytes: string }>(
          `select
             coalesce(sum(case when status = 'committed' or (status in ('deleted', 'expired') and cos_deleted_at is null) then size_bytes else 0 end), 0)::text as used_bytes,
             coalesce(sum(case when status = 'reserved' then size_bytes else 0 end), 0)::text as reserved_bytes
           from todo_sync.attachments
           where owner_uid = $1 and (status in ('committed', 'reserved') or (status in ('deleted', 'expired') and cos_deleted_at is null))`,
          [uid],
        )
        const row = res.rows[0]
        return {
          usedBytes: Number(row?.used_bytes ?? 0),
          reservedBytes: Number(row?.reserved_bytes ?? 0),
        }
      })
    },

    async reserveAttachment(
      uid: string,
      input: ReserveAttachmentInput,
      quotaLimitBytes: number,
      nowIso = new Date().toISOString(),
    ): Promise<ReserveAttachmentResult> {
      return await runIntegrationTx(uid, async (client) => {
        const taskId = input.taskId.toLowerCase()
        const mutationId = input.mutationId.toLowerCase()
        await client.query(`insert into todo_sync.accounts (owner_uid) values ($1) on conflict do nothing`, [uid])
        await client.query(`select 1 from todo_sync.accounts where owner_uid = $1 for update`, [uid])
        await client.query(
          `update todo_sync.attachments
           set status = 'expired', updated_at = $2::timestamptz
           where owner_uid = $1 and status = 'reserved'
             and reservation_expires_at is not null and reservation_expires_at <= $2::timestamptz`,
          [uid, nowIso],
        )

        const existingRes = await client.query<RawAttachmentRow>(
          `select owner_uid as uid, id, task_id::text as task_id, mutation_id::text as mutation_id,
                  status, name, content_type, size_bytes, sha256, width, height, object_key, staging_key,
                  reservation_expires_at, created_at, committed_at, deleted_at, cos_deleted_at, updated_at
           from todo_sync.attachments where owner_uid = $1 and mutation_id = $2::uuid`,
          [uid, mutationId],
        )
        if (existingRes.rows[0]) {
          const mapped = mapAttachmentRow(existingRes.rows[0])
          if (mapped.status === 'committed')
            return { status: 'conflict', error: 'already_committed' }
          if (mapped.status === 'reserved' && attachmentsReserveMatches(mapped, input))
            return { status: 'reserved', attachment: mapped, deduped: true }
          return {
            status: 'conflict',
            error: mapped.status === 'expired'
              ? 'reservation_expired'
              : 'mutation_reused',
          }
        }

        const taskRes = await client.query<{ kind: string, deleted_at: string | Date | null }>(
          `select kind, deleted_at from todo_sync.records where owner_uid = $1 and id = $2::uuid`,
          [uid, taskId],
        )
        const taskRow = taskRes.rows[0]
        if (!taskRow || taskRow.kind !== 'task' || taskRow.deleted_at !== null)
          return { status: 'conflict', error: 'task_not_found' }

        const countRes = await client.query<{ cnt: string }>(
          `select count(*)::text as cnt from todo_sync.attachments
           where owner_uid = $1 and task_id = $2::uuid and status in ('reserved', 'committed')`,
          [uid, taskId],
        )
        if (Number(countRes.rows[0]?.cnt ?? 0) >= MAX_ATTACHMENTS_PER_TASK)
          return { status: 'conflict', error: 'attachment_limit_exceeded' }

        const usageRes = await client.query<{ total_bytes: string }>(
          `select coalesce(sum(size_bytes), 0)::text as total_bytes
           from todo_sync.attachments
           where owner_uid = $1 and (status in ('reserved', 'committed') or (status in ('deleted', 'expired') and cos_deleted_at is null))`,
          [uid],
        )
        if (Number(usageRes.rows[0]?.total_bytes ?? 0) + input.sizeBytes > quotaLimitBytes)
          return { status: 'conflict', error: 'quota_exceeded' }

        await client.query(
          `delete from todo_sync.attachments
           where owner_uid = $1 and id = $2 and status = 'expired' and cos_deleted_at is not null and mutation_id <> $3::uuid`,
          [uid, input.id, mutationId],
        )

        const insertedRes = await client.query<RawAttachmentRow>(
          `insert into todo_sync.attachments (
             owner_uid, id, task_id, mutation_id, status, name, content_type, size_bytes, sha256,
             width, height, object_key, staging_key, reservation_expires_at, created_at, updated_at
           ) values ($1, $2, $3::uuid, $4::uuid, 'reserved', $5, $6, $7, $8, $9, $10, $11, $12, $13::timestamptz, $14::timestamptz, $14::timestamptz)
           returning owner_uid as uid, id, task_id::text as task_id, mutation_id::text as mutation_id,
                     status, name, content_type, size_bytes, sha256, width, height, object_key, staging_key,
                     reservation_expires_at, created_at, committed_at, deleted_at, cos_deleted_at, updated_at`,
          [
            uid,
            input.id,
            taskId,
            mutationId,
            input.name,
            input.contentType,
            input.sizeBytes,
            input.sha256,
            input.width,
            input.height,
            input.objectKey,
            input.stagingKey,
            input.reservationExpiresAt,
            nowIso,
          ],
        )
        return {
          status: 'reserved',
          attachment: mapAttachmentRow(insertedRes.rows[0]),
          deduped: false,
        }
      })
    },

    async getAttachment(uid: string, attachmentId: string): Promise<StoredAttachmentRecord | null> {
      return await runIntegrationTx(uid, async (client) => {
        const res = await client.query<RawAttachmentRow>(
          `select a.owner_uid as uid, a.id, a.task_id::text as task_id, a.mutation_id::text as mutation_id,
                  a.status, a.name, a.content_type, a.size_bytes, a.sha256, a.width, a.height, a.object_key, a.staging_key,
                  a.reservation_expires_at, a.created_at, a.committed_at, a.deleted_at, a.cos_deleted_at, a.updated_at,
                  (r.id is null or r.deleted_at is not null) as task_deleted
           from todo_sync.attachments a
           left join todo_sync.records r on r.owner_uid = a.owner_uid and r.id = a.task_id
           where a.owner_uid = $1 and a.id = $2`,
          [uid, attachmentId],
        )
        return res.rows[0]
          ? mapAttachmentRow(res.rows[0])
          : null
      })
    },

    async commitAttachment(
      uid: string,
      taskIdRaw: string,
      attachmentId: string,
      mutationIdRaw: string,
      nowIso = new Date().toISOString(),
      verifiedDims?: { width: number, height: number },
      options?: { preserveTaskUpdatedAt?: boolean },
    ): Promise<CommitAttachmentResult> {
      return await runIntegrationTx(uid, async (client) => {
        const taskId = taskIdRaw.toLowerCase()
        const mutationId = mutationIdRaw.toLowerCase()
        await client.query(`select 1 from todo_sync.accounts where owner_uid = $1 for update`, [uid])

        const attRes = await client.query<RawAttachmentRow>(
          `select owner_uid as uid, id, task_id::text as task_id, mutation_id::text as mutation_id,
                  status, name, content_type, size_bytes, sha256, width, height, object_key, staging_key,
                  reservation_expires_at, created_at, committed_at, deleted_at, cos_deleted_at, updated_at
           from todo_sync.attachments where owner_uid = $1 and id = $2`,
          [uid, attachmentId],
        )
        const existingAtt = attRes.rows[0]
          ? mapAttachmentRow(attRes.rows[0])
          : null
        if (!existingAtt || existingAtt.taskId !== taskId)
          return { status: 'conflict', error: 'not_found' }
        if (existingAtt.mutationId !== mutationId)
          return { status: 'conflict', error: 'mutation_reused' }

        const taskRes = await client.query<{
          id: string
          kind: string
          version: number
          value: Record<string, unknown> | null
          created_at: string | Date | null
          last_activity_at: string | Date | null
          updated_at: string | Date
          deleted_at: string | Date | null
        }>(
          `select id::text as id, kind, version, value, created_at, updated_at, last_activity_at, deleted_at
           from todo_sync.records where owner_uid = $1 and id = $2::uuid`,
          [uid, taskId],
        )
        const taskRow = taskRes.rows[0]
        if (!taskRow || taskRow.kind !== 'task' || taskRow.deleted_at !== null || !taskRow.value)
          return { status: 'conflict', error: 'task_not_found' }

        if (existingAtt.status === 'committed') {
          return {
            status: 'ok',
            attachment: toCloudAttachmentMeta(existingAtt),
            record: {
              id: taskRow.id,
              kind: 'task',
              version: Number(taskRow.version),
              value: taskRow.value as TodoRecord['value'],
              createdAt: toIsoStringOrNull(taskRow.created_at),
              lastActivityAt: toIsoStringOrNull(taskRow.last_activity_at ?? taskRow.updated_at) ?? nowIso,
              updatedAt: toIsoStringOrNull(taskRow.updated_at) ?? nowIso,
              deletedAt: null,
            },
            deduped: true,
          }
        }
        if (existingAtt.status !== 'reserved') {
          return {
            status: 'conflict',
            error: existingAtt.status === 'expired'
              ? 'reservation_expired'
              : 'not_found',
          }
        }
        if (existingAtt.reservationExpiresAt && existingAtt.reservationExpiresAt <= nowIso) {
          await client.query(
            `update todo_sync.attachments set status = 'expired', updated_at = $3::timestamptz where owner_uid = $1 and id = $2 and status = 'reserved'`,
            [uid, attachmentId, nowIso],
          )
          return { status: 'conflict', error: 'reservation_expired' }
        }

        const nextWidth = verifiedDims
          ? verifiedDims.width
          : existingAtt.width
        const nextHeight = verifiedDims
          ? verifiedDims.height
          : existingAtt.height
        const committedMeta = toCloudAttachmentMeta({
          ...existingAtt,
          width: nextWidth,
          height: nextHeight,
          committedAt: nowIso,
        })
        const updatedValue = appendAttachmentToTaskValue(taskRow.value, committedMeta)
        if (!updatedValue.ok)
          return { status: 'conflict', error: updatedValue.error }

        const transitionRes = await client.query<{ id: string }>(
          `update todo_sync.attachments
           set status = 'committed', width = $4::integer, height = $5::integer, committed_at = $3::timestamptz, updated_at = $3::timestamptz
           where owner_uid = $1 and id = $2 and status = 'reserved'
             and (reservation_expires_at is null or reservation_expires_at > $3::timestamptz)
           returning id`,
          [
            uid,
            attachmentId,
            nowIso,
            nextWidth,
            nextHeight,
          ],
        )
        if (transitionRes.rows.length !== 1)
          return { status: 'conflict', error: 'reservation_expired' }

        const seqRes = await client.query<{ change_seq: string }>(
          `update todo_sync.accounts set change_seq = change_seq + 1 where owner_uid = $1 returning change_seq::text as change_seq`,
          [uid],
        )
        const nextSeq = seqRes.rows[0].change_seq
        const updatedRes = await client.query<{
          id: string
          kind: string
          version: number
          value: Record<string, unknown> | null
          created_at: string | Date | null
          last_activity_at: string | Date | null
          updated_at: string | Date
          deleted_at: string | Date | null
        }>(
          options?.preserveTaskUpdatedAt
            ? `update todo_sync.records
               set version = version + 1, change_seq = $3::bigint, value = $4::jsonb
               where owner_uid = $1 and id = $2::uuid and deleted_at is null
               returning id::text as id, kind, version, value, created_at, updated_at, last_activity_at, deleted_at`
            : `update todo_sync.records
               set version = version + 1, change_seq = $3::bigint, value = $4::jsonb, updated_at = $5::timestamptz
               where owner_uid = $1 and id = $2::uuid and deleted_at is null
               returning id::text as id, kind, version, value, created_at, updated_at, last_activity_at, deleted_at`,
          options?.preserveTaskUpdatedAt
            ? [
                uid,
                taskId,
                nextSeq,
                updatedValue.serializedJson,
              ]
            : [
                uid,
                taskId,
                nextSeq,
                updatedValue.serializedJson,
                nowIso,
              ],
        )
        const nextTask = updatedRes.rows[0]
        return {
          status: 'ok',
          attachment: committedMeta,
          record: {
            id: nextTask.id,
            kind: 'task',
            version: Number(nextTask.version),
            value: nextTask.value as TodoRecord['value'],
            createdAt: toIsoStringOrNull(nextTask.created_at),
            lastActivityAt: toIsoStringOrNull(nextTask.last_activity_at ?? nextTask.updated_at) ?? nowIso,
            updatedAt: toIsoStringOrNull(nextTask.updated_at) ?? nowIso,
            deletedAt: null,
          },
          deduped: false,
        }
      })
    },

    async deleteAttachment(
      uid: string,
      taskIdRaw: string,
      attachmentId: string,
      nowIso = new Date().toISOString(),
    ): Promise<DeleteAttachmentResult> {
      return await runIntegrationTx(uid, async (client) => {
        const taskId = taskIdRaw.toLowerCase()
        await client.query(`select 1 from todo_sync.accounts where owner_uid = $1 for update`, [uid])

        const attRes = await client.query<RawAttachmentRow>(
          `select owner_uid as uid, id, task_id::text as task_id, mutation_id::text as mutation_id,
                  status, name, content_type, size_bytes, sha256, width, height, object_key, staging_key,
                  reservation_expires_at, created_at, committed_at, deleted_at, cos_deleted_at, updated_at
           from todo_sync.attachments where owner_uid = $1 and id = $2 and task_id = $3::uuid`,
          [uid, attachmentId, taskId],
        )
        const existingAtt = attRes.rows[0]
          ? mapAttachmentRow(attRes.rows[0])
          : null

        const taskRes = await client.query<{
          id: string
          kind: string
          version: number
          value: Record<string, unknown> | null
          created_at: string | Date | null
          last_activity_at: string | Date | null
          updated_at: string | Date
          deleted_at: string | Date | null
        }>(
          `select id::text as id, kind, version, value, created_at, updated_at, last_activity_at, deleted_at
           from todo_sync.records where owner_uid = $1 and id = $2::uuid`,
          [uid, taskId],
        )
        const taskRow = taskRes.rows[0]
        if (!taskRow || taskRow.kind !== 'task' || taskRow.deleted_at !== null || !taskRow.value)
          return { status: 'conflict', error: 'task_not_found' }
        if (!existingAtt)
          return { status: 'conflict', error: 'not_found' }

        if (existingAtt.status === 'deleted') {
          return {
            status: 'ok',
            record: {
              id: taskRow.id,
              kind: 'task',
              version: Number(taskRow.version),
              value: taskRow.value as TodoRecord['value'],
              createdAt: toIsoStringOrNull(taskRow.created_at),
              lastActivityAt: toIsoStringOrNull(taskRow.last_activity_at ?? taskRow.updated_at) ?? nowIso,
              updatedAt: toIsoStringOrNull(taskRow.updated_at) ?? nowIso,
              deletedAt: null,
            },
            deletedObjectKey: existingAtt.cosDeletedAt ? null : existingAtt.objectKey,
            deletedStagingKey: existingAtt.cosDeletedAt ? null : existingAtt.stagingKey,
          }
        }
        if (existingAtt.status === 'expired')
          return { status: 'conflict', error: 'not_found' }

        const updatedValue = removeAttachmentFromTaskValue(taskRow.value, attachmentId)
        if (!updatedValue.ok)
          return { status: 'conflict', error: updatedValue.error }

        if (existingAtt.status === 'reserved') {
          await client.query(
            `update todo_sync.attachments set status = 'expired', updated_at = $3::timestamptz
             where owner_uid = $1 and id = $2 and status = 'reserved'`,
            [uid, attachmentId, nowIso],
          )
        }
        else {
          await client.query(
            `update todo_sync.attachments set status = 'deleted', deleted_at = $3::timestamptz, updated_at = $3::timestamptz
             where owner_uid = $1 and id = $2`,
            [uid, attachmentId, nowIso],
          )
        }

        const hasInRecord = Array.isArray(taskRow.value.attachments)
          && taskRow.value.attachments.some(item => item && typeof item === 'object' && (item as { id?: unknown }).id === attachmentId)

        let nextTask = taskRow
        if (hasInRecord) {
          const seqRes = await client.query<{ change_seq: string }>(
            `update todo_sync.accounts set change_seq = change_seq + 1 where owner_uid = $1 returning change_seq::text as change_seq`,
            [uid],
          )
          const updatedRes = await client.query<typeof taskRow>(
            `update todo_sync.records
             set version = version + 1, change_seq = $3::bigint, value = $4::jsonb, updated_at = $5::timestamptz
             where owner_uid = $1 and id = $2::uuid and deleted_at is null
             returning id::text as id, kind, version, value, created_at, updated_at, last_activity_at, deleted_at`,
            [
              uid,
              taskId,
              seqRes.rows[0].change_seq,
              updatedValue.serializedJson,
              nowIso,
            ],
          )
          nextTask = updatedRes.rows[0]
        }

        return {
          status: 'ok',
          record: {
            id: nextTask.id,
            kind: 'task',
            version: Number(nextTask.version),
            value: nextTask.value as TodoRecord['value'],
            createdAt: toIsoStringOrNull(nextTask.created_at),
            lastActivityAt: toIsoStringOrNull(nextTask.last_activity_at ?? nextTask.updated_at) ?? nowIso,
            updatedAt: toIsoStringOrNull(nextTask.updated_at) ?? nowIso,
            deletedAt: null,
          },
          deletedObjectKey: existingAtt.objectKey,
          deletedStagingKey: existingAtt.stagingKey,
        }
      })
    },

    async releaseReservedAttachment(
      uid: string,
      taskIdRaw: string,
      attachmentId: string,
      mutationId: string,
      nowIso = new Date().toISOString(),
    ): Promise<{ released: boolean, objectKey: string | null }> {
      return await runIntegrationTx(uid, async (client) => {
        const taskId = taskIdRaw.toLowerCase()
        const normalizedMutationId = mutationId.toLowerCase()
        const res = await client.query<{ object_key: string }>(
          `update todo_sync.attachments
           set status = 'expired', updated_at = $5::timestamptz
           where owner_uid = $1
             and id = $2
             and task_id = $3::uuid
             and status = 'reserved'
             and mutation_id = $4::uuid
           returning object_key`,
          [
            uid,
            attachmentId,
            taskId,
            normalizedMutationId,
            nowIso,
          ],
        )
        const row = res.rows[0]
        return row
          ? { released: true, objectKey: row.object_key }
          : { released: false, objectKey: null }
      })
    },

    async markTaskAttachmentsDeleted(uid: string, taskIdRaw: string, nowIso = new Date().toISOString()): Promise<PendingCosDeleteItem[]> {
      try {
        return await runIntegrationTx(uid, async (client) => {
          const taskId = taskIdRaw.toLowerCase()
          const targetRes = await client.query<{ id: string, object_key: string, staging_key: string | null }>(
            `select id, object_key, staging_key from todo_sync.attachments
             where owner_uid = $1 and task_id = $2::uuid
               and (status in ('reserved', 'committed') or (status in ('deleted', 'expired') and cos_deleted_at is null))`,
            [uid, taskId],
          )
          if (targetRes.rows.length > 0) {
            await client.query(
              `update todo_sync.attachments
               set status = 'deleted', deleted_at = $3::timestamptz, updated_at = $3::timestamptz
               where owner_uid = $1 and task_id = $2::uuid and status in ('reserved', 'committed')`,
              [uid, taskId, nowIso],
            )
          }
          return targetRes.rows.map(r => ({
            id: r.id,
            objectKey: r.object_key,
            stagingKey: r.staging_key ?? null,
          }))
        })
      }
      catch (error) {
        if (error instanceof IntegrationStorageNotReadyError)
          return []
        throw error
      }
    },

    async listPendingCosDeletes(uid: string, limit = 10, nowIso = new Date().toISOString()): Promise<PendingCosDeleteItem[]> {
      return await runIntegrationTx(uid, async (client) => {
        await client.query(`insert into todo_sync.accounts (owner_uid) values ($1) on conflict do nothing`, [uid])
        await client.query(`select 1 from todo_sync.accounts where owner_uid = $1 for update`, [uid])
        await client.query(
          `update todo_sync.attachments
           set status = 'expired', updated_at = $2::timestamptz
           where owner_uid = $1 and status = 'reserved'
             and reservation_expires_at is not null and reservation_expires_at <= $2::timestamptz`,
          [uid, nowIso],
        )
        const safeLimit = Math.max(1, Math.min(50, limit))
        const res = await client.query<{ id: string, object_key: string, staging_key: string | null }>(
          `select id, object_key, staging_key from todo_sync.attachments
           where owner_uid = $1 and status in ('deleted', 'expired') and cos_deleted_at is null
           order by updated_at asc
           limit $2`,
          [uid, safeLimit],
        )
        return res.rows.map(r => ({
          id: r.id,
          objectKey: r.object_key,
          stagingKey: r.staging_key ?? null,
        }))
      })
    },

    async markAttachmentCosDeleted(uid: string, attachmentId: string, nowIso = new Date().toISOString()): Promise<void> {
      await runIntegrationTx(uid, async (client) => {
        await client.query(
          `update todo_sync.attachments
           set cos_deleted_at = $3::timestamptz, updated_at = $3::timestamptz
           where owner_uid = $1 and id = $2 and status in ('deleted', 'expired')`,
          [uid, attachmentId, nowIso],
        )
      })
    },
  }

  async function runIntegrationTx<T>(uid: string, fn: (client: PgClientLike) => Promise<T>): Promise<T> {
    if (!pool)
      throw new StoreUnavailableError('PostgreSQL 待办存储尚未配置')

    try {
      const client = await pool.connect()
      let result: T
      try {
        await client.query('begin')
        await client.query('select set_config(\'yunlefun.todo_user\', $1, true)', [uid])
        result = await fn(client)
        await client.query('commit')
      }
      catch (error) {
        await client.query('rollback').catch(() => undefined)
        client.release(true)
        throw error
      }
      client.release()
      return result
    }
    catch (error) {
      if (error instanceof StoreUnavailableError || error instanceof StoreBadRequestError || error instanceof IntegrationStorageNotReadyError)
        throw error
      if (isPlainRecord(error) && ['42P01', '42501'].includes(String(error.code)))
        throw new IntegrationStorageNotReadyError()
      throw new StoreUnavailableError('PostgreSQL 集成存储暂不可用')
    }
  }
}

interface PgIntegrationRow {
  owner_uid: string
  provider: string
  enabled: boolean
  config: unknown
  secret_ciphertext: string | null
  last_pushed_at: string | Date | null
  last_error: string | null
  updated_at: string | Date
}

function toIsoStringOrNull(value: string | Date | null | undefined): string | null {
  if (!value)
    return null
  return value instanceof Date
    ? value.toISOString()
    : String(value)
}

function mapPgIntegrationRow(row: PgIntegrationRow): StoredIntegration {
  return {
    uid: row.owner_uid,
    provider: row.provider,
    enabled: Boolean(row.enabled),
    configJson: typeof row.config === 'string'
      ? row.config
      : JSON.stringify(row.config ?? {}),
    secretCiphertext: row.secret_ciphertext ?? null,
    lastPushedAt: toIsoStringOrNull(row.last_pushed_at),
    lastError: row.last_error ?? null,
    updatedAt: toIsoStringOrNull(row.updated_at) ?? new Date().toISOString(),
  }
}
