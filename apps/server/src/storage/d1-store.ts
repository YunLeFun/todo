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
import type { SidebarRow } from '../todo/sidebar.js'
import type {
  AuthSessionRecord,
  AuthStore,
  MicrosoftIntegrationStore,
  OAuthAuthorizeTransaction,
  OAuthCodeRecord,
  OAuthRefreshTokenRecord,
  StoredMicrosoftConnection,
  StoredMicrosoftOAuthState,
  StoredUser,
  TodoMutationStoreOptions,
  TodoStore,
} from '../todo/store.js'
import type {
  CompletedCleanupResult,
  MutationApplyResult,
  SyncPage,
  TodoImportItemResult,
  TodoImportResult,
  TodoRecord,
  TodoTimestampRepairItem,
  TodoTimestampRepairResult,
  ValidatedCompletedCleanupInput,
  ValidatedImportRecord,
  ValidatedMutationInput,
} from '../todo/types.js'
import type {
  RawAttachmentRow,
  RawCompletedCleanupCandidateRow,
  RawMicrosoftConnectionRow,
  RawMicrosoftOAuthStateRow,
  RawMutationRow,
  RawTodoRecordRow,
  RawTodoUsageSummaryRow,
  RawUserRow,
} from './sql-common.js'
import { MAX_ATTACHMENTS_PER_TASK } from '../attachments/types.js'
import { IntegrationStorageNotReadyError } from '../integrations/types.js'
import { SharedStorageNotReadyError } from '../shared/types.js'
import { readSql, writeSql } from '../todo/sidebar.js'
import {
  ExportSnapshotConflictError,
  MICROSOFT_COMPLETION_LEASE_PREFIX,
  MICROSOFT_COMPLETION_LEASE_TTL_MS,
  StoreBadRequestError,
  StoreUnavailableError,
} from '../todo/store.js'
import { canonicalJsonStringify, measurePgJsonbTextBytes } from '../todo/validation.js'
import { decodePatchReceipt, patchReceiptQuery } from './patch-receipt.js'
import { createD1SharedStore } from './shared-d1-store.js'
import {
  appendAttachmentToTaskValue,
  attachmentsReserveMatches,
  buildCompletedCleanupResult,
  buildEffectiveValueJson,
  computeCompletedCleanupCutoffIso,
  isMissingAttachmentsTableError,
  mapAttachmentRow,
  mapMicrosoftConnectionRow,
  mapMicrosoftOAuthStateRow,
  mapTodoRow,
  mapUserRow,
  NEXT_TASK_ACTIVITY_SQL,
  PRUNE_TODO_MUTATIONS_FOR_ATTEMPT_SQL,
  PRUNE_TODO_MUTATIONS_SQL,
  removeAttachmentFromTaskValue,
  resolveImportRecordTimestamps,
  SELECT_COMPLETED_CLEANUP_CANDIDATES_SQL,
  SELECT_TODO_USAGE_SUMMARY_SQL,
  selectCompletedCleanupMatches,
  subtractDaysIso,
  toCloudAttachmentMeta,
  TODO_MUTATIONS_MAX_ROWS_PER_USER,
  TODO_MUTATIONS_RETENTION_DAYS,
} from './sql-common.js'

async function withD1Guard<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  }
  catch (error) {
    if (
      error instanceof ExportSnapshotConflictError
      || error instanceof StoreBadRequestError
      || error instanceof StoreUnavailableError
      || error instanceof SharedStorageNotReadyError
    ) {
      throw error
    }
    throw new StoreUnavailableError('Cloudflare D1 存储服务暂不可用')
  }
}

export interface D1PreparedStatementLike<S = unknown> {
  bind: (...values: unknown[]) => S
  first: <T = Record<string, unknown>>(colName?: string) => Promise<T | null>
  all: <T = Record<string, unknown>>() => Promise<{ results: T[] }>
  run: () => Promise<{ success: boolean, meta?: { changes?: number } }>
}

export interface D1DatabaseLike<S extends D1PreparedStatementLike<S> = D1PreparedStatementLike<never>> {
  prepare: (query: string) => S
  batch: <T = Record<string, unknown>>(statements: S[]) => Promise<Array<{ results?: T[], meta?: { changes?: number } }>>
}

const REFRESH_RETENTION_MS = 7 * 24 * 3600 * 1000
const RATE_LIMIT_RETENTION_MS = 24 * 3600 * 1000

/**
 * Create a Cloudflare D1-backed implementation of TodoStore, AuthStore, and IntegrationStore using atomic `db.batch()` statements.
 */
export function createD1Store<S extends D1PreparedStatementLike<S>>(db: D1DatabaseLike<S>): TodoStore & AuthStore & IntegrationStore & MicrosoftIntegrationStore & TodoAttachmentStore & SharedListStore {
  return {
    ...createD1SharedStore(db, withD1Guard),
    dialect: 'd1',
    async readSidebar(uid, known) {
      return withD1Guard(() => db.prepare(readSql).bind(known, uid).first<SidebarRow>())
    },
    async writeSidebar(uid, revision, payload) {
      return withD1Guard(async () => (await db.prepare(writeSql).bind(uid, payload, revision).run()).meta?.changes === 1)
    },
    async syncPage(uid, cursor, limit, sidebar): Promise<SyncPage> {
      return withD1Guard(async () => {
        const cursorBigInt = BigInt(cursor)
        const cursorParam = cursorBigInt <= BigInt(Number.MAX_SAFE_INTEGER)
          ? Number(cursorBigInt)
          : cursorBigInt.toString()
        const query = db
          .prepare(
            `SELECT uid, id, kind, version, value_json, list_id, created_at, updated_at, last_activity_at, deleted_at, change_seq, attempt_id
             FROM todo_records
             WHERE uid = ? AND change_seq > CAST(? AS INTEGER)
             ORDER BY change_seq ASC
             LIMIT ?`,
          )
          .bind(uid, cursorParam, limit + 1)
        let results: RawTodoRecordRow[]
        if (sidebar) {
          const [records, order] = await db.batch<RawTodoRecordRow | SidebarRow>([
            query,
            db.prepare(readSql).bind(sidebar.known, uid),
          ])
          results = (records.results ?? []) as RawTodoRecordRow[]
          sidebar.row = (order.results?.[0] as SidebarRow | undefined) ?? null
        }
        else {
          results = (await query.all<RawTodoRecordRow>()).results
        }

        const hasMore = results.length > limit
        const pageRows = hasMore
          ? results.slice(0, limit)
          : results
        const records = pageRows.map(mapTodoRow)
        const nextCursor = pageRows.length > 0
          ? String(pageRows[pageRows.length - 1].change_seq)
          : cursorBigInt.toString()

        return {
          records,
          cursor: nextCursor,
          hasMore,
        }
      })
    },

    async readPatchReceipt(uid, mutationId, hash, shared) {
      const { sql, args } = patchReceiptQuery(uid, mutationId, shared)
      return withD1Guard(async () => decodePatchReceipt(await db.prepare(sql).bind(...args).first(), hash, Boolean(shared)))
    },

    async applyMutation(
      uid: string,
      mutation: ValidatedMutationInput,
      nowIso: string = new Date().toISOString(),
      options?: TodoMutationStoreOptions,
    ): Promise<MutationApplyResult> {
      return withD1Guard(async () => {
        const existingMut = await db
          .prepare(
            `SELECT uid, mutation_id, record_id, kind, request_hash, response_json, created_at
             FROM todo_mutations
             WHERE uid = ? AND mutation_id = ?`,
          )
          .bind(uid, mutation.mutationId)
          .first<RawMutationRow>()

        if (existingMut) {
          if (existingMut.request_hash === mutation.requestHash) {
            const cachedRecord = JSON.parse(existingMut.response_json) as TodoRecord
            const currentRow = await db
              .prepare(
                `SELECT uid, id, kind, version, value_json, list_id, created_at, updated_at, last_activity_at, deleted_at, change_seq, attempt_id
                 FROM todo_records WHERE uid = ? AND id = ?`,
              )
              .bind(uid, mutation.id)
              .first<RawTodoRecordRow>()
            if (currentRow && Number(currentRow.version) === cachedRecord.version) {
              return {
                status: 'ok',
                record: mapTodoRow(currentRow),
                replayed: true,
              }
            }
            return {
              status: 'ok',
              record: {
                ...cachedRecord,
                createdAt: cachedRecord.createdAt ?? null,
              },
              replayed: true,
            }
          }
          return { status: 'conflict', error: 'mutation_reused' }
        }

        if (mutation.version === 0 && mutation.value === null) {
          const currentRow = await db
            .prepare(
              `SELECT uid, id, kind, version, value_json, list_id, created_at, updated_at, last_activity_at, deleted_at, change_seq, attempt_id
             FROM todo_records WHERE uid = ? AND id = ?`,
            )
            .bind(uid, mutation.id)
            .first<RawTodoRecordRow>()
          return {
            status: 'conflict',
            error: 'version_conflict',
            record: currentRow
              ? mapTodoRow(currentRow)
              : null,
          }
        }

        const attemptId = crypto.randomUUID()
        const rawValueJson = mutation.value !== null
          ? JSON.stringify(mutation.value)
          : null
        if (mutation.kind === 'task' && mutation.version > 0 && rawValueJson !== null && new TextEncoder().encode(rawValueJson).byteLength > 48_000) {
          const existingRow = await db
            .prepare(
              `SELECT uid, id, kind, version, value_json, list_id, updated_at, deleted_at, change_seq, attempt_id
               FROM todo_records WHERE uid = ? AND id = ?`,
            )
            .bind(uid, mutation.id)
            .first<RawTodoRecordRow>()
          if (existingRow) {
            const effective = buildEffectiveValueJson(mutation, existingRow)
            if (effective !== null && measurePgJsonbTextBytes(JSON.parse(effective)) > 65536)
              throw new StoreBadRequestError('待办正文与附件元数据超出大小上限')
          }
        }
        const preserveGroupFlag = mutation.preserveGroupWhenOmitted ? 1 : 0

        const seqStmt = db
          .prepare(
            `INSERT INTO todo_user_seq(uid, last_seq)
           VALUES (?, 1)
           ON CONFLICT(uid) DO UPDATE SET last_seq = last_seq + 1`,
          )
          .bind(uid)

        const maxTasks = options?.maxTasks ?? null
        const isLimitedNewTask = Boolean(
          maxTasks !== null
          && mutation.version === 0
          && rawValueJson !== null
          && mutation.kind === 'task',
        )

        let writeStmt: S
        if (mutation.version === 0 && rawValueJson !== null) {
          const liveLimitSql = isLimitedNewTask
            ? ` AND (SELECT COUNT(*) FROM todo_records t WHERE t.uid = ? AND t.kind = 'task' AND t.deleted_at IS NULL) < ?`
            : ''
          const baseBindings: unknown[] = [
            uid,
            mutation.id,
            mutation.kind,
            rawValueJson,
            mutation.listId,
            nowIso,
            nowIso,
            uid,
            attemptId,
            uid,
            mutation.mutationId,
            uid,
            mutation.id,
            mutation.listId,
            uid,
            mutation.listId,
          ]
          if (isLimitedNewTask)
            baseBindings.push(uid, maxTasks)

          writeStmt = db
            .prepare(
              `INSERT INTO todo_records (
               uid, id, kind, version, value_json, list_id, created_at, updated_at, deleted_at, change_seq, attempt_id
             )
             SELECT ?, ?, ?, 1, ?, ?, ?, ?, NULL, (SELECT last_seq FROM todo_user_seq WHERE uid = ?), ?
             WHERE NOT EXISTS (SELECT 1 FROM todo_mutations WHERE uid = ? AND mutation_id = ?)
               AND NOT EXISTS (SELECT 1 FROM todo_records WHERE uid = ? AND id = ?)
               AND (? IS NULL OR EXISTS (
                 SELECT 1 FROM todo_records l
                 WHERE l.uid = ? AND l.id = ? AND l.kind = 'list' AND l.deleted_at IS NULL
               ))${liveLimitSql}`,
            )
            .bind(...baseBindings)
        }
        else if (rawValueJson !== null) {
        // Compute preserved group or server-owned task attachments atomically inside SQLite's conditional UPDATE.
          writeStmt = db
            .prepare(
              `UPDATE todo_records
             SET version = version + 1,
                 value_json = CASE
                   WHEN ? = 1 AND kind = 'list' AND json_type(value_json, '$.group') IS NOT NULL
                     THEN json_set(?, '$.group', json(json_extract(value_json, '$.group')))
                   WHEN kind = 'task' AND json_type(value_json, '$.attachments') = 'array'
                     THEN json_set(?, '$.attachments', json(json_extract(value_json, '$.attachments')))
                   ELSE ?
                 END,
                 list_id = ?,
                 updated_at = ?,
                 last_activity_at = CASE WHEN kind = 'task' THEN ${NEXT_TASK_ACTIVITY_SQL} END,
                 deleted_at = NULL,
                 change_seq = (SELECT last_seq FROM todo_user_seq WHERE uid = ?),
                 attempt_id = ?
             WHERE uid = ?
               AND id = ?
               AND kind = ?
               AND version = ?
               AND deleted_at IS NULL
               AND NOT EXISTS (SELECT 1 FROM todo_mutations WHERE uid = ? AND mutation_id = ?)
               AND (? IS NULL OR EXISTS (
                 SELECT 1 FROM todo_records l
                 WHERE l.uid = ? AND l.id = ? AND l.kind = 'list' AND l.deleted_at IS NULL
               ))`,
            )
            .bind(
              preserveGroupFlag,
              rawValueJson,
              rawValueJson,
              rawValueJson,
              mutation.listId,
              nowIso,
              nowIso,
              rawValueJson,
              uid,
              attemptId,
              uid,
              mutation.id,
              mutation.kind,
              mutation.version,
              uid,
              mutation.mutationId,
              mutation.listId,
              uid,
              mutation.listId,
            )
        }
        else {
          writeStmt = db
            .prepare(
              `UPDATE todo_records
             SET version = version + 1,
                 value_json = NULL,
                 list_id = NULL,
                 updated_at = ?,
                 deleted_at = ?,
                 change_seq = (SELECT last_seq FROM todo_user_seq WHERE uid = ?),
                 attempt_id = ?
             WHERE uid = ?
               AND id = ?
               AND kind = ?
               AND version = ?
               AND deleted_at IS NULL
               AND NOT EXISTS (SELECT 1 FROM todo_mutations WHERE uid = ? AND mutation_id = ?)
               AND (? != 'list' OR NOT EXISTS (
                 SELECT 1 FROM todo_records t
                 WHERE t.uid = ? AND t.kind = 'task' AND t.list_id = ? AND t.deleted_at IS NULL
               ))`,
            )
            .bind(
              nowIso,
              nowIso,
              uid,
              attemptId,
              uid,
              mutation.id,
              mutation.kind,
              mutation.version,
              uid,
              mutation.mutationId,
              mutation.kind,
              uid,
              mutation.id,
            )
        }

        const receiptInsertStmt = db
          .prepare(
            `INSERT INTO todo_mutations (uid, mutation_id, record_id, kind, request_hash, response_json, created_at)
           SELECT r.uid, ?, r.id, r.kind, ?,
             json_patch(json_object(
               'id', r.id,
               'kind', r.kind,
               'version', r.version,
               'value', CASE WHEN r.value_json IS NULL THEN NULL ELSE json(r.value_json) END,
               'createdAt', r.created_at,
               'updatedAt', r.updated_at,
               'deletedAt', r.deleted_at
             ), CASE WHEN r.kind = 'task' THEN json_object('lastActivityAt', COALESCE(r.last_activity_at, r.updated_at)) ELSE '{}' END),
             ?
           FROM todo_records r
           WHERE r.uid = ? AND r.id = ? AND r.attempt_id = ?`,
          )
          .bind(mutation.mutationId, mutation.requestHash, nowIso, uid, mutation.id, attemptId)

        const readMutStmt = db
          .prepare(
            `SELECT uid, mutation_id, record_id, kind, request_hash, response_json, created_at
           FROM todo_mutations WHERE uid = ? AND mutation_id = ?`,
          )
          .bind(uid, mutation.mutationId)

        const readRecordStmt = db
          .prepare(
            `SELECT uid, id, kind, version, value_json, list_id, created_at, updated_at, last_activity_at, deleted_at, change_seq, attempt_id
           FROM todo_records WHERE uid = ? AND id = ?`,
          )
          .bind(uid, mutation.id)

        const checkListOrEmptyStmt = mutation.value === null && mutation.kind === 'list'
          ? db
              .prepare(
                `SELECT EXISTS (
                 SELECT 1 FROM todo_records WHERE uid = ? AND kind = 'task' AND list_id = ? AND deleted_at IS NULL
               ) AS flag`,
              )
              .bind(uid, mutation.id)
          : db
              .prepare(
                `SELECT CASE WHEN ? IS NULL THEN 1 ELSE EXISTS (
                 SELECT 1 FROM todo_records WHERE uid = ? AND id = ? AND kind = 'list' AND deleted_at IS NULL
               ) END AS flag`,
              )
              .bind(mutation.listId, uid, mutation.listId)

        const pruneMutationsStmt = db
          .prepare(PRUNE_TODO_MUTATIONS_FOR_ATTEMPT_SQL)
          .bind(
            uid,
            subtractDaysIso(nowIso, TODO_MUTATIONS_RETENTION_DAYS),
            uid,
            TODO_MUTATIONS_MAX_ROWS_PER_USER,
            uid,
            mutation.id,
            attemptId,
          )

        const baseStatements = [
          seqStmt,
          writeStmt,
          receiptInsertStmt,
          readMutStmt,
          readRecordStmt,
          checkListOrEmptyStmt,
          pruneMutationsStmt,
          ...(isLimitedNewTask
            ? [
                db
                  .prepare(
                    `SELECT COUNT(*) AS cnt FROM todo_records
                     WHERE uid = ? AND kind = 'task' AND deleted_at IS NULL`,
                  )
                  .bind(uid),
              ]
            : []),
        ]
        let batchResults: Awaited<ReturnType<typeof db.batch>>
        if (rawValueJson === null && mutation.kind === 'task') {
          const markAttachmentsStmt = db
            .prepare(
              `UPDATE todo_attachments
               SET status = 'deleted', deleted_at = COALESCE(deleted_at, ?), updated_at = ?
               WHERE uid = ? AND task_id = ? AND status IN ('reserved', 'committed')
                 AND EXISTS (
                   SELECT 1 FROM todo_records r
                   WHERE r.uid = ? AND r.id = ? AND r.attempt_id = ? AND r.kind = 'task' AND r.deleted_at IS NOT NULL
                 )`,
            )
            .bind(nowIso, nowIso, uid, mutation.id.toLowerCase(), uid, mutation.id, attemptId)
          try {
            batchResults = await db.batch([...baseStatements, markAttachmentsStmt])
          }
          catch (err) {
            const msg = err instanceof Error
              ? err.message
              : String(err)
            if (!/no such table:\s*todo_attachments/i.test(msg))
              throw err
            batchResults = await db.batch(baseStatements)
          }
        }
        else {
          batchResults = await db.batch(baseStatements)
        }

        const mutRow = batchResults[3]?.results?.[0] as RawMutationRow | undefined
        if (mutRow) {
          if (mutRow.request_hash === mutation.requestHash) {
            const cachedRecord = JSON.parse(mutRow.response_json) as TodoRecord
            const freshRow = batchResults[4]?.results?.[0] as RawTodoRecordRow | undefined
            const isFreshWrite = Boolean(freshRow && freshRow.attempt_id === attemptId)
            if (freshRow && Number(freshRow.version) === cachedRecord.version) {
              return {
                status: 'ok',
                record: mapTodoRow(freshRow),
                replayed: !isFreshWrite,
              }
            }
            return {
              status: 'ok',
              record: {
                ...cachedRecord,
                createdAt: cachedRecord.createdAt ?? null,
              },
              replayed: !isFreshWrite,
            }
          }
          return { status: 'conflict', error: 'mutation_reused' }
        }

        const recordRow = batchResults[4]?.results?.[0] as RawTodoRecordRow | undefined
        const flag = Number((batchResults[5]?.results?.[0] as { flag?: number } | undefined)?.flag ?? 0)
        const currentRecord = recordRow
          ? mapTodoRow(recordRow)
          : null

        if (mutation.version === 0) {
          if (currentRecord)
            return { status: 'conflict', error: 'version_conflict', record: currentRecord }
          if (mutation.listId !== null && flag === 0)
            return { status: 'conflict', error: 'list_not_found' }
          if (isLimitedNewTask && maxTasks !== null) {
            const liveCount = Number((batchResults[7]?.results?.[0] as { cnt?: number } | undefined)?.cnt ?? 0)
            if (liveCount >= maxTasks)
              return { status: 'limit_exceeded', limit: maxTasks }
          }
          return { status: 'conflict', error: 'version_conflict', record: null }
        }

        if (
          !recordRow
          || recordRow.kind !== mutation.kind
          || Number(recordRow.version) !== mutation.version
          || recordRow.deleted_at !== null
        ) {
          return { status: 'conflict', error: 'version_conflict', record: currentRecord }
        }

        if (mutation.value !== null && mutation.listId !== null && flag === 0)
          return { status: 'conflict', error: 'list_not_found' }

        if (mutation.value === null && mutation.kind === 'list' && flag === 1)
          return { status: 'conflict', error: 'list_not_empty' }

        return { status: 'conflict', error: 'version_conflict', record: currentRecord }
      })
    },

    async exportLiveRecords(uid: string): Promise<TodoRecord[]> {
      return withD1Guard(async () => {
        const chunkSize = 200
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const seqBeforeRow = await db
            .prepare(`SELECT last_seq FROM todo_user_seq WHERE uid = ?`)
            .bind(uid)
            .first<{ last_seq: number }>()
          const seqBefore = Number(seqBeforeRow?.last_seq ?? 0)

          const allRecords: TodoRecord[] = []
          let lastKind = ''
          let lastId = ''

          while (true) {
            const { results } = await db
              .prepare(
                `SELECT uid, id, kind, version, value_json, list_id, created_at, updated_at, last_activity_at, deleted_at, change_seq, attempt_id
               FROM todo_records
               WHERE uid = ?
                 AND deleted_at IS NULL
                 AND (kind > ? OR (kind = ? AND id > ?))
               ORDER BY kind ASC, id ASC
               LIMIT ?`,
              )
              .bind(uid, lastKind, lastKind, lastId, chunkSize)
              .all<RawTodoRecordRow>()

            if (!results.length)
              break
            for (const row of results)
              allRecords.push(mapTodoRow(row))

            const tail = results[results.length - 1]
            lastKind = tail.kind
            lastId = tail.id
            if (results.length < chunkSize)
              break
          }

          const seqAfterRow = await db
            .prepare(`SELECT last_seq FROM todo_user_seq WHERE uid = ?`)
            .bind(uid)
            .first<{ last_seq: number }>()
          const seqAfter = Number(seqAfterRow?.last_seq ?? 0)
          if (seqBefore === seqAfter)
            return allRecords
        }
        throw new ExportSnapshotConflictError()
      })
    },

    async getUsageSummary(uid: string): Promise<TodoUsageSummary> {
      return withD1Guard(async () => {
        const row = await db
          .prepare(
            `SELECT
               COALESCE(SUM(CASE WHEN kind = 'task' AND COALESCE(json_extract(value_json, '$.status'), '') != 'completed' THEN 1 ELSE 0 END), 0) AS active_tasks,
               COALESCE(SUM(CASE WHEN kind = 'task' THEN 1 ELSE 0 END), 0) AS total_live_tasks,
               COALESCE(SUM(CASE WHEN kind = 'list' THEN 1 ELSE 0 END), 0) AS total_live_lists
             FROM todo_records
             WHERE uid = ? AND deleted_at IS NULL`,
          )
          .bind(uid)
          .first<{ active_tasks?: number, total_live_tasks?: number, total_live_lists?: number }>()
        return {
          activeTasks: Number(row?.active_tasks ?? 0),
          totalLiveTasks: Number(row?.total_live_tasks ?? 0),
          totalLiveLists: Number(row?.total_live_lists ?? 0),
        }
      })
    },

    async importBatch(
      uid: string,
      items: ValidatedImportRecord[],
      applyChanges: boolean,
      nowIso: string = new Date().toISOString(),
      options?: TodoMutationStoreOptions,
    ): Promise<TodoImportResult> {
      return withD1Guard(async () => {
        const ordered = [...items].sort((a, b) => {
          if (a.kind === b.kind)
            return 0
          return a.kind === 'list'
            ? -1
            : 1
        })
        const maxTasks = options?.maxTasks ?? null
        const hasTask = ordered.some(item => item.kind === 'task')

        async function loadBatchState(targetItems: ValidatedImportRecord[]) {
          const recordIds = [
            ...new Set([
              ...targetItems.map(item => item.id),
              ...targetItems.flatMap(item => item.listId
                ? [item.listId]
                : []),
            ]),
          ]
          const mutationIds = [
            ...new Set(targetItems.map(item => item.mutationId)),
          ]

          const chunkSize = 45
          const readStmts: S[] = []
          const recordChunkCount = Math.ceil(recordIds.length / chunkSize)

          for (let i = 0; i < recordIds.length; i += chunkSize) {
            const slice = recordIds.slice(i, i + chunkSize)
            const placeholders = slice.map(() => '?').join(', ')
            readStmts.push(
              db
                .prepare(
                  `SELECT uid, id, kind, version, value_json, list_id, created_at, updated_at, last_activity_at, deleted_at, change_seq, attempt_id
                   FROM todo_records WHERE uid = ? AND id IN (${placeholders})`,
                )
                .bind(uid, ...slice),
            )
          }

          for (let i = 0; i < mutationIds.length; i += chunkSize) {
            const slice = mutationIds.slice(i, i + chunkSize)
            const placeholders = slice.map(() => '?').join(', ')
            readStmts.push(
              db
                .prepare(`SELECT mutation_id FROM todo_mutations WHERE uid = ? AND mutation_id IN (${placeholders})`)
                .bind(uid, ...slice),
            )
          }

          const readResults = readStmts.length
            ? await db.batch(readStmts)
            : []

          const existingRecords = new Map<string, RawTodoRecordRow>()
          for (let i = 0; i < recordChunkCount; i += 1) {
            for (const row of (readResults[i]?.results ?? []) as unknown as RawTodoRecordRow[])
              existingRecords.set(row.id, row)
          }

          const existingMutations = new Set<string>()
          for (let i = recordChunkCount; i < readResults.length; i += 1) {
            for (const row of (readResults[i]?.results ?? []) as Array<{ mutation_id: string }>)
              existingMutations.add(row.mutation_id)
          }

          return { existingRecords, existingMutations }
        }

        function evaluateItemStatus(
          item: ValidatedImportRecord,
          state: { existingRecords: Map<string, RawTodoRecordRow>, existingMutations: Set<string> },
        ): Exclude<TodoImportItemResult['status'], 'created' | 'ready'> | null {
          const existing = state.existingRecords.get(item.id)
          if (existing) {
            if (existing.kind !== item.kind)
              return 'conflict'
            if (existing.deleted_at !== null)
              return 'deleted'
            const existingCanonical = existing.value_json
              ? canonicalJsonStringify(JSON.parse(existing.value_json))
              : ''
            return existingCanonical === canonicalJsonStringify(item.value)
              ? 'existing'
              : 'conflict'
          }
          if (state.existingMutations.has(item.mutationId))
            return 'conflict'
          return null
        }

        const initialState = await loadBatchState(ordered)
        let liveTaskCount = 0
        if (maxTasks !== null && hasTask) {
          const liveRow = await db
            .prepare(
              `SELECT COUNT(*) AS cnt FROM todo_records
               WHERE uid = ? AND kind = 'task' AND deleted_at IS NULL`,
            )
            .bind(uid)
            .first<{ cnt?: number }>()
          liveTaskCount = Number(liveRow?.cnt ?? 0)
        }

        const results: TodoImportItemResult[] = []
        const toInsert: Array<{ resultIdx: number, item: ValidatedImportRecord }> = []
        const readyOrPlannedListIds = new Set<string>()

        for (const item of ordered) {
          const settled = evaluateItemStatus(item, initialState)
          let status: TodoImportItemResult['status']

          const isTask = item.kind === 'task'

          if (settled) {
            status = settled
          }
          else if (item.listId) {
            const parent = initialState.existingRecords.get(item.listId)
            const hasLiveParent = Boolean(parent && parent.kind === 'list' && parent.deleted_at === null)
            const createdInSameBatch = readyOrPlannedListIds.has(item.listId)
            if (!hasLiveParent && !createdInSameBatch) {
              status = 'missing_list'
            }
            else if (maxTasks !== null && isTask && liveTaskCount >= maxTasks) {
              status = 'limit_exceeded'
            }
            else if (applyChanges) {
              if (isTask)
                liveTaskCount += 1
              toInsert.push({ resultIdx: results.length, item })
              status = 'created'
            }
            else {
              if (isTask)
                liveTaskCount += 1
              status = 'ready'
            }
          }
          else if (maxTasks !== null && isTask && liveTaskCount >= maxTasks) {
            status = 'limit_exceeded'
          }
          else if (applyChanges) {
            if (item.kind === 'list')
              readyOrPlannedListIds.add(item.id)
            if (isTask)
              liveTaskCount += 1
            toInsert.push({ resultIdx: results.length, item })
            status = 'created'
          }
          else {
            if (item.kind === 'list')
              readyOrPlannedListIds.add(item.id)
            if (isTask)
              liveTaskCount += 1
            status = 'ready'
          }

          results.push({ id: item.id, status })
        }

        if (!applyChanges || !toInsert.length)
          return { items: results }

        const attemptId = `import-${crypto.randomUUID()}`
        const writeStmts: S[] = [
          db.prepare(`INSERT OR IGNORE INTO todo_user_seq (uid, last_seq) VALUES (?, 0)`).bind(uid),
        ]
        const plannedMeta: Array<{ stmtIdx: number, resultIdx: number, item: ValidatedImportRecord }> = []

        for (const entry of toInsert) {
          const { item, resultIdx } = entry
          const valueJson = JSON.stringify(item.value)
          const resolvedTs = resolveImportRecordTimestamps(item, nowIso)
          const finalRecord: TodoRecord = {
            id: item.id,
            kind: item.kind,
            version: 1,
            value: item.value,
            createdAt: resolvedTs.createdAt,
            updatedAt: resolvedTs.updatedAt,
            ...(item.kind === 'task'
              ? { lastActivityAt: resolvedTs.lastActivityAt }
              : {}),
            deletedAt: null,
          }
          const finalJson = JSON.stringify(finalRecord)

          writeStmts.push(
            db
              .prepare(`UPDATE todo_user_seq SET last_seq = last_seq + 1 WHERE uid = ?`)
              .bind(uid),
          )
          plannedMeta.push({ stmtIdx: writeStmts.length, resultIdx, item })
          const isLimitedItem = Boolean(maxTasks !== null && item.kind === 'task')
          const itemLimitSql = isLimitedItem
            ? ` AND (SELECT COUNT(*) FROM todo_records t WHERE t.uid = ? AND t.kind = 'task' AND t.deleted_at IS NULL) < ?`
            : ''
          const insertBindings: unknown[] = [
            uid,
            item.id,
            item.kind,
            valueJson,
            item.listId,
            resolvedTs.createdAt,
            resolvedTs.updatedAt,
            item.lastActivityAt ? resolvedTs.lastActivityAt : null,
            uid,
            attemptId,
            uid,
            item.id,
            uid,
            item.mutationId,
            item.listId,
            uid,
            item.listId,
          ]
          if (isLimitedItem)
            insertBindings.push(uid, maxTasks)

          writeStmts.push(
            db
              .prepare(
                `INSERT INTO todo_records (uid, id, kind, version, value_json, list_id, created_at, updated_at, last_activity_at, deleted_at, change_seq, attempt_id)
                 SELECT ?, ?, ?, 1, ?, ?, ?, ?, ?, NULL, (SELECT last_seq FROM todo_user_seq WHERE uid = ?), ?
                 WHERE NOT EXISTS (SELECT 1 FROM todo_records WHERE uid = ? AND id = ?)
                   AND NOT EXISTS (SELECT 1 FROM todo_mutations WHERE uid = ? AND mutation_id = ?)
                   AND (? IS NULL OR EXISTS (SELECT 1 FROM todo_records WHERE uid = ? AND id = ? AND kind = 'list' AND deleted_at IS NULL))${itemLimitSql}
                 RETURNING id`,
              )
              .bind(...insertBindings),
          )
          writeStmts.push(
            db
              .prepare(
                `INSERT INTO todo_mutations (uid, mutation_id, record_id, kind, request_hash, response_json, created_at)
                 SELECT ?, ?, ?, ?, ?, ?, ?
                 WHERE EXISTS (SELECT 1 FROM todo_records WHERE uid = ? AND id = ? AND version = 1 AND attempt_id = ?)
                   AND NOT EXISTS (SELECT 1 FROM todo_mutations WHERE uid = ? AND mutation_id = ?)`,
              )
              .bind(
                uid,
                item.mutationId,
                item.id,
                item.kind,
                item.requestHash,
                finalJson,
                nowIso,
                uid,
                item.id,
                attemptId,
                uid,
                item.mutationId,
              ),
          )
        }

        writeStmts.push(
          db
            .prepare(PRUNE_TODO_MUTATIONS_SQL)
            .bind(
              uid,
              subtractDaysIso(nowIso, TODO_MUTATIONS_RETENTION_DAYS),
              uid,
              TODO_MUTATIONS_MAX_ROWS_PER_USER,
            ),
        )

        const writeRes = await db.batch(writeStmts)
        const collided = plannedMeta.filter(meta => (writeRes[meta.stmtIdx]?.results?.length ?? 0) === 0)
        if (collided.length) {
          const postState = await loadBatchState(collided.map(c => c.item))
          let postLiveCount = 0
          if (maxTasks !== null) {
            const liveRow = await db
              .prepare(
                `SELECT COUNT(*) AS cnt FROM todo_records
                 WHERE uid = ? AND kind = 'task' AND deleted_at IS NULL`,
              )
              .bind(uid)
              .first<{ cnt?: number }>()
            postLiveCount = Number(liveRow?.cnt ?? 0)
          }
          for (const entry of collided) {
            const settled = evaluateItemStatus(entry.item, postState)
            if (settled) {
              results[entry.resultIdx] = { id: entry.item.id, status: settled }
            }
            else if (entry.item.listId) {
              const parent = postState.existingRecords.get(entry.item.listId)
              const hasLiveParent = Boolean(parent && parent.kind === 'list' && parent.deleted_at === null)
              if (!hasLiveParent) {
                results[entry.resultIdx] = { id: entry.item.id, status: 'missing_list' }
              }
              else if (maxTasks !== null && entry.item.kind === 'task' && postLiveCount >= maxTasks) {
                results[entry.resultIdx] = { id: entry.item.id, status: 'limit_exceeded' }
              }
              else {
                results[entry.resultIdx] = { id: entry.item.id, status: 'conflict' }
              }
            }
            else if (maxTasks !== null && entry.item.kind === 'task' && postLiveCount >= maxTasks) {
              results[entry.resultIdx] = { id: entry.item.id, status: 'limit_exceeded' }
            }
            else {
              results[entry.resultIdx] = { id: entry.item.id, status: 'conflict' }
            }
          }
        }

        return { items: results }
      })
    },

    async repairRecordTimestamps(
      uid: string,
      repairs: TodoTimestampRepairItem[],
      nowIso: string = new Date().toISOString(),
    ): Promise<TodoTimestampRepairResult> {
      if (!repairs.length)
        return { repairedIds: [], skippedIds: [] }
      const nowMs = Date.parse(nowIso)
      const maxSkewMs = 5 * 60 * 1000
      return withD1Guard(async () => {
        const repairedIds: string[] = []
        const skippedIds: string[] = []
        const uniqueIds = [
          ...new Set(repairs.map(item => item.id.toLowerCase())),
        ]
        const rowsById = new Map<string, RawTodoRecordRow>()
        for (let i = 0; i < uniqueIds.length; i += 45) {
          const slice = uniqueIds.slice(i, i + 45)
          const placeholders = slice.map(() => '?').join(', ')
          const { results } = await db
            .prepare(
              `SELECT uid, id, kind, version, value_json, list_id, created_at, updated_at, last_activity_at, deleted_at, change_seq, attempt_id
               FROM todo_records WHERE uid = ? AND deleted_at IS NULL AND id IN (${placeholders})`,
            )
            .bind(uid, ...slice)
            .all<RawTodoRecordRow>()
          for (const row of results)
            rowsById.set(row.id.toLowerCase(), row)
        }

        const planned: Array<{
          id: string
          expectedVersion: number
          expectedCreatedAt: string | null
          expectedUpdatedAt: string
          nextCreatedAt: string | null
          nextUpdatedAt: string
        }> = []

        for (const item of repairs) {
          const recordId = item.id.toLowerCase()
          const row = rowsById.get(recordId)
          if (!row) {
            skippedIds.push(recordId)
            continue
          }
          const origCreatedAt = row.created_at ?? null
          let nextCreatedAt: string | null = origCreatedAt
          if (nextCreatedAt === null && typeof item.createdAt === 'string' && item.createdAt.trim()) {
            const ms = Date.parse(item.createdAt)
            if (Number.isFinite(ms)) {
              if (!Number.isFinite(nowMs) || ms <= nowMs)
                nextCreatedAt = new Date(ms).toISOString()
              else if (ms <= nowMs + maxSkewMs)
                nextCreatedAt = new Date(nowMs).toISOString()
            }
          }
          let nextUpdatedAt = row.updated_at
          const versionOk = item.updateUpdatedAtOnlyIfVersion === undefined
            || item.updateUpdatedAtOnlyIfVersion === null
            || Number(row.version) === item.updateUpdatedAtOnlyIfVersion
          if (versionOk && typeof item.updatedAt === 'string' && item.updatedAt.trim()) {
            const ms = Date.parse(item.updatedAt)
            if (Number.isFinite(ms)) {
              if (!Number.isFinite(nowMs) || ms <= nowMs)
                nextUpdatedAt = new Date(ms).toISOString()
              else if (ms <= nowMs + maxSkewMs)
                nextUpdatedAt = new Date(nowMs).toISOString()
            }
          }
          if (nextCreatedAt !== null) {
            const createdMs = Date.parse(nextCreatedAt)
            const updatedMs = Date.parse(nextUpdatedAt)
            if (Number.isFinite(createdMs) && Number.isFinite(updatedMs) && createdMs > updatedMs) {
              if (origCreatedAt === null)
                nextCreatedAt = nextUpdatedAt
              else
                nextUpdatedAt = nextCreatedAt
            }
          }
          if (nextCreatedAt === origCreatedAt && nextUpdatedAt === row.updated_at) {
            skippedIds.push(recordId)
            continue
          }
          planned.push({
            id: recordId,
            expectedVersion: Number(row.version),
            expectedCreatedAt: origCreatedAt,
            expectedUpdatedAt: row.updated_at,
            nextCreatedAt,
            nextUpdatedAt,
          })
          // Reflect staged update for duplicate IDs within the same batch.
          rowsById.set(recordId, {
            ...row,
            created_at: nextCreatedAt,
            updated_at: nextUpdatedAt,
          })
        }

        if (planned.length > 0) {
          const stmts: S[] = []
          for (const p of planned) {
            stmts.push(
              db
                .prepare(`INSERT INTO todo_user_seq(uid, last_seq) VALUES (?, 1) ON CONFLICT(uid) DO UPDATE SET last_seq = last_seq + 1`)
                .bind(uid),
              db
                .prepare(
                  `UPDATE todo_records
                   SET created_at = ?, updated_at = ?, change_seq = (SELECT last_seq FROM todo_user_seq WHERE uid = ?)
                   WHERE uid = ? AND id = ? AND deleted_at IS NULL AND version = ?
                     AND ((created_at IS NULL AND ? IS NULL) OR created_at = ?)
                     AND updated_at = ?`,
                )
                .bind(
                  p.nextCreatedAt,
                  p.nextUpdatedAt,
                  uid,
                  uid,
                  p.id,
                  p.expectedVersion,
                  p.expectedCreatedAt,
                  p.expectedCreatedAt,
                  p.expectedUpdatedAt,
                ),
            )
          }
          const batchRes = await db.batch(stmts)
          for (let i = 0; i < planned.length; i += 1) {
            const changes = batchRes[i * 2 + 1]?.meta?.changes ?? 0
            if (changes > 0)
              repairedIds.push(planned[i].id)
            else
              skippedIds.push(planned[i].id)
          }
        }

        return { repairedIds, skippedIds }
      })
    },

    async cleanupCompletedTasks(
      uid: string,
      input: ValidatedCompletedCleanupInput,
      nowIso: string = new Date().toISOString(),
    ): Promise<CompletedCleanupResult> {
      const cutoffIso = computeCompletedCleanupCutoffIso(input.mode, input.olderThanDays, nowIso)
      const cutoffMs = cutoffIso
        ? Date.parse(cutoffIso)
        : null

      return withD1Guard(async () => {
        const candidateRows = await db
          .prepare(SELECT_COMPLETED_CLEANUP_CANDIDATES_SQL)
          .bind(uid)
          .all<RawCompletedCleanupCandidateRow>()

        const matched = selectCompletedCleanupMatches(candidateRows.results ?? [], cutoffMs)

        const matchedCount = matched.length
        let deletedCount = 0
        let affectedAttachmentCount = 0
        let cursorVal = 0

        const chunkSize = 25

        if (input.dryRun) {
          const allIds = matched.map(item => item.id.toLowerCase())
          if (allIds.length > 0) {
            try {
              for (let i = 0; i < allIds.length; i += chunkSize) {
                const slice = allIds.slice(i, i + chunkSize)
                const placeholders = slice.map(() => '?').join(', ')
                const attRow = await db
                  .prepare(
                    `SELECT COUNT(*) AS cnt FROM todo_attachments
                     WHERE uid = ? AND task_id IN (${placeholders}) AND status IN ('reserved', 'committed')`,
                  )
                  .bind(uid, ...slice)
                  .first<{ cnt?: number }>()
                affectedAttachmentCount += Number(attRow?.cnt ?? 0)
              }
            }
            catch (err) {
              if (!isMissingAttachmentsTableError(err))
                throw err
            }
          }
          const seqRow = await db
            .prepare(`SELECT last_seq FROM todo_user_seq WHERE uid = ?`)
            .bind(uid)
            .first<{ last_seq?: number }>()
          cursorVal = Number(seqRow?.last_seq ?? 0)
        }
        else {
          const targets = matched.slice(0, input.limit)
          if (targets.length > 0) {
            await db.prepare(`INSERT OR IGNORE INTO todo_user_seq (uid, last_seq) VALUES (?, 0)`).bind(uid).run()
            const deletedIds: string[] = []
            for (let i = 0; i < targets.length; i += chunkSize) {
              const slice = targets.slice(i, i + chunkSize)
              const stmts: S[] = []
              for (const target of slice) {
                stmts.push(
                  db
                    .prepare(`UPDATE todo_user_seq SET last_seq = last_seq + 1 WHERE uid = ?`)
                    .bind(uid),
                )
                stmts.push(
                  db
                    .prepare(
                      `UPDATE todo_records
                       SET version = version + 1,
                           value_json = NULL,
                           list_id = NULL,
                           updated_at = ?,
                           deleted_at = ?,
                           change_seq = (SELECT last_seq FROM todo_user_seq WHERE uid = ?)
                       WHERE uid = ?
                         AND id = ?
                         AND kind = 'task'
                         AND version = ?
                         AND deleted_at IS NULL
                         AND json_extract(value_json, '$.status') = 'completed'
                       RETURNING id`,
                    )
                    .bind(nowIso, nowIso, uid, uid, target.id, target.version),
                )
              }
              const batchRes = await db.batch(stmts)
              for (let j = 1; j < batchRes.length; j += 2) {
                const returned = (batchRes[j]?.results ?? []) as Array<{ id?: string }>
                if (returned[0]?.id)
                  deletedIds.push(returned[0].id.toLowerCase())
              }
            }
            deletedCount = deletedIds.length
            if (deletedIds.length > 0) {
              try {
                for (let i = 0; i < deletedIds.length; i += chunkSize) {
                  const slice = deletedIds.slice(i, i + chunkSize)
                  const placeholders = slice.map(() => '?').join(', ')
                  const attRes = await db
                    .prepare(
                      `UPDATE todo_attachments
                       SET status = 'deleted', deleted_at = COALESCE(deleted_at, ?), updated_at = ?
                       WHERE uid = ? AND task_id IN (${placeholders}) AND status IN ('reserved', 'committed')
                       RETURNING id`,
                    )
                    .bind(nowIso, nowIso, uid, ...slice)
                    .all<{ id?: string }>()
                  affectedAttachmentCount += (attRes.results ?? []).length
                }
              }
              catch (err) {
                if (!isMissingAttachmentsTableError(err))
                  throw err
              }
            }
          }
          const seqRow = await db
            .prepare(`SELECT last_seq FROM todo_user_seq WHERE uid = ?`)
            .bind(uid)
            .first<{ last_seq?: number }>()
          cursorVal = Number(seqRow?.last_seq ?? 0)
        }

        const usageRow = await db
          .prepare(SELECT_TODO_USAGE_SUMMARY_SQL)
          .bind(uid)
          .first<RawTodoUsageSummaryRow>()

        return buildCompletedCleanupResult({
          input,
          cutoffIso,
          matchedCount,
          deletedCount,
          affectedAttachmentCount,
          cursor: cursorVal,
          usageRow,
        })
      })
    },

    async ensureAdminUser(input): Promise<void> {
      const existingCheck = await db.batch([
        db.prepare(`SELECT id FROM users WHERE bootstrap_key = 'admin'`).bind(),
        db.prepare(`SELECT value FROM auth_meta WHERE key = 'admin_reset_token'`).bind(),
      ])
      const existingAdminId = (existingCheck[0]?.results?.[0] as { id?: string } | undefined)?.id
      const appliedResetToken = (existingCheck[1]?.results?.[0] as { value?: string } | undefined)?.value

      const needsSeed = !existingAdminId
      const needsReset = Boolean(input.resetToken && input.resolveResetHash && appliedResetToken !== input.resetToken)
      if (!needsSeed && !needsReset)
        return

      const nowMs = input.nowMs ?? Date.now()
      const nowIso = new Date(nowMs).toISOString()
      const stmts: S[] = []

      if (needsSeed) {
        const adminId = crypto.randomUUID()
        const initialHash = await input.resolveInitialHash()
        stmts.push(
          db
            .prepare(
              `INSERT OR IGNORE INTO users (
                 id, username, display_name, password_hash, role, bootstrap_key, created_at, updated_at
               ) VALUES (?, ?, ?, ?, 'admin', 'admin', ?, ?)`,
            )
            .bind(adminId, input.username, '管理员', initialHash, nowIso, nowIso),
        )
      }

      if (needsReset && input.resetToken && input.resolveResetHash) {
        const resetHash = await input.resolveResetHash()
        stmts.push(
          db
            .prepare(
              `UPDATE users
               SET password_hash = ?, auth_version = auth_version + 1, updated_at = ?
               WHERE bootstrap_key = 'admin'
                 AND NOT EXISTS (
                   SELECT 1 FROM auth_meta WHERE key = 'admin_reset_token' AND value = ?
                 )`,
            )
            .bind(resetHash, nowIso, input.resetToken),
          db
            .prepare(
              `INSERT INTO auth_meta (key, value, updated_at)
               VALUES ('admin_reset_token', ?, ?)
               ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
            )
            .bind(input.resetToken, nowIso),
          db
            .prepare(`DELETE FROM auth_sessions WHERE uid IN (SELECT id FROM users WHERE bootstrap_key = 'admin')`)
            .bind(),
          db
            .prepare(`UPDATE oauth_codes SET used_at = ? WHERE used_at IS NULL AND uid IN (SELECT id FROM users WHERE bootstrap_key = 'admin')`)
            .bind(nowMs),
          db
            .prepare(`UPDATE oauth_refresh_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE uid IN (SELECT id FROM users WHERE bootstrap_key = 'admin')`)
            .bind(nowMs),
        )
      }

      if (stmts.length)
        await db.batch(stmts)
    },

    async findUserByUsername(username: string): Promise<StoredUser | null> {
      const row = await db
        .prepare(`SELECT id, username, display_name, password_hash, role, auth_version, disabled_at, created_at, updated_at FROM users WHERE username = ?`)
        .bind(username.toLowerCase())
        .first<RawUserRow>()
      return row
        ? mapUserRow(row)
        : null
    },

    async findUserById(id: string): Promise<StoredUser | null> {
      const row = await db
        .prepare(`SELECT id, username, display_name, password_hash, role, auth_version, disabled_at, created_at, updated_at FROM users WHERE id = ?`)
        .bind(id)
        .first<RawUserRow>()
      return row
        ? mapUserRow(row)
        : null
    },

    async createUserWithLimit(input) {
      const nowIso = new Date().toISOString()
      const normalizedUsername = input.username.trim().toLowerCase()
      const batch = await db.batch([
        db
          .prepare(
            `INSERT INTO users (id, username, display_name, password_hash, role, created_at, updated_at)
             SELECT ?, ?, ?, ?, 'member', ?, ?
             WHERE NOT EXISTS (SELECT 1 FROM users WHERE username = ?)
               AND (SELECT COUNT(*) FROM users) < ?`,
          )
          .bind(input.id, normalizedUsername, input.displayName, input.passwordHash, nowIso, nowIso, normalizedUsername, input.maxUsers),
        db
          .prepare(`SELECT id, username, display_name, password_hash, role, auth_version, disabled_at, created_at, updated_at FROM users WHERE id = ?`)
          .bind(input.id),
        db
          .prepare(`SELECT EXISTS (SELECT 1 FROM users WHERE username = ?) AS taken`)
          .bind(normalizedUsername),
      ])

      const createdRow = batch[1]?.results?.[0] as RawUserRow | undefined
      if (createdRow) {
        return {
          status: 'created',
          user: mapUserRow(createdRow),
        }
      }

      const taken = Number((batch[2]?.results?.[0] as { taken?: number } | undefined)?.taken ?? 0)
      return {
        status: taken === 1
          ? 'username_taken'
          : 'user_limit_reached',
      }
    },

    async updateUserProfileAndPassword(input): Promise<StoredUser | null> {
      const stmts: S[] = []
      if (input.displayName !== undefined && input.passwordHash !== undefined) {
        stmts.push(
          db
            .prepare(`UPDATE users SET display_name = ?, password_hash = ?, updated_at = ? WHERE id = ?`)
            .bind(input.displayName, input.passwordHash, input.nowIso, input.uid),
        )
      }
      else if (input.displayName !== undefined) {
        stmts.push(
          db
            .prepare(`UPDATE users SET display_name = ?, updated_at = ? WHERE id = ?`)
            .bind(input.displayName, input.nowIso, input.uid),
        )
      }
      else if (input.passwordHash !== undefined) {
        stmts.push(
          db
            .prepare(`UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?`)
            .bind(input.passwordHash, input.nowIso, input.uid),
        )
      }

      if (input.revokeAllAuth) {
        const preservedHash = input.newSession?.idHash ?? input.keepSessionHash ?? null
        stmts.push(
          db
            .prepare(`UPDATE users SET auth_version = auth_version + 1, updated_at = ? WHERE id = ?`)
            .bind(input.nowIso, input.uid),
          db
            .prepare(`DELETE FROM auth_sessions WHERE uid = ? AND (? IS NULL OR id_hash != ?)`)
            .bind(input.uid, preservedHash, preservedHash),
          ...(input.newSession
            ? [
                db
                  .prepare(`INSERT INTO auth_sessions (id_hash, uid, expires_at, created_at) VALUES (?, ?, ?, ?)`)
                  .bind(input.newSession.idHash, input.newSession.uid, input.newSession.expiresAt, input.newSession.createdAt),
              ]
            : []),
          db
            .prepare(`UPDATE oauth_codes SET used_at = ? WHERE uid = ? AND used_at IS NULL`)
            .bind(input.nowMs, input.uid),
          db
            .prepare(`UPDATE oauth_refresh_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE uid = ?`)
            .bind(input.nowMs, input.uid),
        )
      }

      stmts.push(
        db
          .prepare(`SELECT id, username, display_name, password_hash, role, auth_version, disabled_at, created_at, updated_at FROM users WHERE id = ?`)
          .bind(input.uid),
      )

      const res = await db.batch(stmts)
      const userRow = res[res.length - 1]?.results?.[0] as RawUserRow | undefined
      return userRow
        ? mapUserRow(userRow)
        : null
    },

    async checkAndConsumeRateLimit(bucket: string, limit: number, windowMs: number, nowMs: number): Promise<boolean> {
      const cutoff = nowMs - windowMs
      const staleRateCutoff = nowMs - RATE_LIMIT_RETENTION_MS
      const res = await db.batch([
        db
          .prepare(`DELETE FROM auth_rate_limits WHERE bucket IN (SELECT bucket FROM auth_rate_limits WHERE window_start < ? LIMIT 50)`)
          .bind(staleRateCutoff),
        db
          .prepare(
            `INSERT INTO auth_rate_limits (bucket, attempts, window_start)
             VALUES (?, 1, ?)
             ON CONFLICT(bucket) DO UPDATE SET
               attempts = CASE WHEN window_start < ? THEN 1 ELSE attempts + 1 END,
               window_start = CASE WHEN window_start < ? THEN ? ELSE window_start END`,
          )
          .bind(bucket, nowMs, cutoff, cutoff, nowMs),
        db
          .prepare(`SELECT attempts FROM auth_rate_limits WHERE bucket = ?`)
          .bind(bucket),
      ])
      const attempts = Number((res[2]?.results?.[0] as { attempts?: number } | undefined)?.attempts ?? 1)
      return attempts <= limit
    },

    async createAuthSession(session: AuthSessionRecord, expectedAuthVersion?: number): Promise<boolean> {
      const res = await db.batch([
        db
          .prepare(`DELETE FROM auth_sessions WHERE id_hash IN (SELECT id_hash FROM auth_sessions WHERE expires_at <= ? LIMIT 50)`)
          .bind(session.createdAt),
        db
          .prepare(
            `INSERT INTO auth_sessions (id_hash, uid, expires_at, created_at)
             SELECT ?, ?, ?, ?
             WHERE (? IS NULL OR EXISTS (SELECT 1 FROM users WHERE id = ? AND disabled_at IS NULL AND auth_version = ?))
             RETURNING id_hash`,
          )
          .bind(
            session.idHash,
            session.uid,
            session.expiresAt,
            session.createdAt,
            expectedAuthVersion ?? null,
            session.uid,
            expectedAuthVersion ?? null,
          ),
      ])
      return (res[1]?.results?.length ?? 0) > 0
    },

    async getAuthSession(idHash: string, nowMs: number): Promise<AuthSessionRecord | null> {
      const row = await db
        .prepare(`SELECT id_hash, uid, expires_at, created_at FROM auth_sessions WHERE id_hash = ? AND expires_at > ?`)
        .bind(idHash, nowMs)
        .first<{ id_hash: string, uid: string, expires_at: number, created_at: number }>()
      if (!row)
        return null
      return {
        idHash: row.id_hash,
        uid: row.uid,
        expiresAt: Number(row.expires_at),
        createdAt: Number(row.created_at),
      }
    },

    async deleteAuthSession(idHash: string): Promise<void> {
      await db.prepare(`DELETE FROM auth_sessions WHERE id_hash = ?`).bind(idHash).run()
    },

    async createAuthorizeTx(tx: OAuthAuthorizeTransaction): Promise<void> {
      await db.batch([
        db
          .prepare(`DELETE FROM oauth_authorize_tx WHERE id IN (SELECT id FROM oauth_authorize_tx WHERE expires_at <= ? LIMIT 50)`)
          .bind(tx.createdAt),
        db
          .prepare(
            `INSERT INTO oauth_authorize_tx (
               id, session_hash, client_id, redirect_uri, resource, scope, state, nonce, code_challenge, prompt, csrf_token, expires_at, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            tx.id,
            tx.sessionHash,
            tx.clientId,
            tx.redirectUri,
            tx.resource,
            tx.scope,
            tx.state,
            tx.nonce,
            tx.codeChallenge,
            tx.prompt,
            tx.csrfToken,
            tx.expiresAt,
            tx.createdAt,
          ),
      ])
    },

    async consumeAuthorizeTx(txId: string, nowMs: number): Promise<OAuthAuthorizeTransaction | null> {
      const res = await db.batch([
        db
          .prepare(
            `SELECT id, session_hash, client_id, redirect_uri, resource, scope, state, nonce, code_challenge, prompt, csrf_token, expires_at, created_at
             FROM oauth_authorize_tx
             WHERE id = ? AND expires_at > ?`,
          )
          .bind(txId, nowMs),
        db
          .prepare(`DELETE FROM oauth_authorize_tx WHERE id = ?`)
          .bind(txId),
      ])
      const row = res[0]?.results?.[0] as {
        id: string
        session_hash: string
        client_id: string
        redirect_uri: string
        resource: string
        scope: string
        state: string
        nonce: string
        code_challenge: string
        prompt: string | null
        csrf_token: string
        expires_at: number
        created_at: number
      } | undefined
      if (!row)
        return null
      return {
        id: row.id,
        sessionHash: row.session_hash,
        clientId: row.client_id,
        redirectUri: row.redirect_uri,
        resource: row.resource,
        scope: row.scope,
        state: row.state,
        nonce: row.nonce,
        codeChallenge: row.code_challenge,
        prompt: row.prompt ?? null,
        csrfToken: row.csrf_token,
        expiresAt: Number(row.expires_at),
        createdAt: Number(row.created_at),
      }
    },

    async saveOAuthCode(code: OAuthCodeRecord, expectedAuthVersion?: number): Promise<boolean> {
      const res = await db.batch([
        db
          .prepare(`DELETE FROM oauth_codes WHERE code_hash IN (SELECT code_hash FROM oauth_codes WHERE expires_at <= ? LIMIT 50)`)
          .bind(code.createdAt - REFRESH_RETENTION_MS),
        db
          .prepare(
            `INSERT INTO oauth_codes (
               code_hash, uid, client_id, redirect_uri, resource, scope, code_challenge, nonce, expires_at, used_at, created_at
             )
             SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
             WHERE (? IS NULL OR EXISTS (SELECT 1 FROM users WHERE id = ? AND disabled_at IS NULL AND auth_version = ?))
             RETURNING code_hash`,
          )
          .bind(
            code.codeHash,
            code.uid,
            code.clientId,
            code.redirectUri,
            code.resource,
            code.scope,
            code.codeChallenge,
            code.nonce,
            code.expiresAt,
            code.usedAt,
            code.createdAt,
            expectedAuthVersion ?? null,
            code.uid,
            expectedAuthVersion ?? null,
          ),
      ])
      return (res[1]?.results?.length ?? 0) > 0
    },

    async exchangeOAuthCodeForRefreshToken(input) {
      const res = await db.batch([
        db
          .prepare(
            `UPDATE oauth_codes
             SET used_at = ?, used_token_hash = ?
             WHERE code_hash = ?
               AND client_id = ?
               AND redirect_uri = ?
               AND resource = ?
               AND code_challenge = ?
               AND used_at IS NULL
               AND expires_at > ?
               AND EXISTS (SELECT 1 FROM users WHERE id = oauth_codes.uid AND disabled_at IS NULL)
             RETURNING code_hash, uid, client_id, redirect_uri, resource, scope, code_challenge, nonce, expires_at, used_at, created_at`,
          )
          .bind(
            input.nowMs,
            input.refreshToken.tokenHash,
            input.codeHash,
            input.clientId,
            input.redirectUri,
            input.resource,
            input.expectedChallenge,
            input.nowMs,
          ),
        db
          .prepare(
            `INSERT INTO oauth_refresh_tokens (
               token_hash, family_id, uid, client_id, resource, scope, expires_at, revoked_at, replaced_by_hash, created_at
             )
             SELECT ?, ?, c.uid, c.client_id, c.resource, c.scope, ?, NULL, NULL, ?
             FROM oauth_codes c
             JOIN users u ON u.id = c.uid
             WHERE c.code_hash = ? AND c.used_token_hash = ? AND u.disabled_at IS NULL`,
          )
          .bind(
            input.refreshToken.tokenHash,
            input.refreshToken.familyId,
            input.refreshToken.expiresAt,
            input.nowMs,
            input.codeHash,
            input.refreshToken.tokenHash,
          ),
        db
          .prepare(
            `SELECT u.id, u.username, u.display_name, u.password_hash, u.role, u.auth_version, u.disabled_at, u.created_at, u.updated_at
             FROM users u
             JOIN oauth_codes c ON c.uid = u.id
             WHERE c.code_hash = ? AND c.used_token_hash = ? AND u.disabled_at IS NULL`,
          )
          .bind(input.codeHash, input.refreshToken.tokenHash),
      ])
      const row = res[0]?.results?.[0] as {
        code_hash: string
        uid: string
        client_id: string
        redirect_uri: string
        resource: string
        scope: string
        code_challenge: string
        nonce: string
        expires_at: number
        used_at: number | null
        created_at: number
      } | undefined
      const userRow = res[2]?.results?.[0] as RawUserRow | undefined
      if (!row || !userRow)
        return null
      return {
        code: {
          codeHash: row.code_hash,
          uid: row.uid,
          clientId: row.client_id,
          redirectUri: row.redirect_uri,
          resource: row.resource,
          scope: row.scope,
          codeChallenge: row.code_challenge,
          nonce: row.nonce,
          expiresAt: Number(row.expires_at),
          usedAt: row.used_at !== null
            ? Number(row.used_at)
            : null,
          createdAt: Number(row.created_at),
        },
        user: mapUserRow(userRow),
      }
    },

    async saveRefreshToken(record: OAuthRefreshTokenRecord): Promise<void> {
      await db.batch([
        db
          .prepare(`DELETE FROM oauth_refresh_tokens WHERE token_hash IN (SELECT token_hash FROM oauth_refresh_tokens WHERE expires_at <= ? LIMIT 50)`)
          .bind(record.createdAt - REFRESH_RETENTION_MS),
        db
          .prepare(
            `INSERT INTO oauth_refresh_tokens (
               token_hash, family_id, uid, client_id, resource, scope, expires_at, revoked_at, replaced_by_hash, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            record.tokenHash,
            record.familyId,
            record.uid,
            record.clientId,
            record.resource,
            record.scope,
            record.expiresAt,
            record.revokedAt,
            record.replacedByHash,
            record.createdAt,
          ),
      ])
    },

    async rotateRefreshToken(input) {
      // Single atomic D1 batch: claim active token, insert successor, revoke family on replay, and capture auth_version.
      const batch = await db.batch([
        db
          .prepare(
            `UPDATE oauth_refresh_tokens
             SET revoked_at = ?, replaced_by_hash = ?
             WHERE token_hash = ?
               AND client_id = ?
               AND resource = ?
               AND revoked_at IS NULL
               AND expires_at > ?
               AND EXISTS (SELECT 1 FROM users u WHERE u.id = oauth_refresh_tokens.uid AND u.disabled_at IS NULL)
             RETURNING token_hash, family_id, uid, client_id, resource, scope, expires_at, revoked_at, replaced_by_hash, created_at`,
          )
          .bind(
            input.nowMs,
            input.nextRecord.tokenHash,
            input.tokenHash,
            input.clientId,
            input.resource,
            input.nowMs,
          ),
        db
          .prepare(
            `INSERT INTO oauth_refresh_tokens (
               token_hash, family_id, uid, client_id, resource, scope, expires_at, revoked_at, replaced_by_hash, created_at
             )
             SELECT ?, c.family_id, c.uid, c.client_id, c.resource, c.scope, ?, NULL, NULL, ?
             FROM oauth_refresh_tokens c
             JOIN users u ON u.id = c.uid
             WHERE c.token_hash = ? AND c.replaced_by_hash = ? AND c.revoked_at = ? AND u.disabled_at IS NULL`,
          )
          .bind(
            input.nextRecord.tokenHash,
            input.nextRecord.expiresAt,
            input.nextRecord.createdAt,
            input.tokenHash,
            input.nextRecord.tokenHash,
            input.nowMs,
          ),
        db
          .prepare(
            `UPDATE oauth_refresh_tokens
             SET revoked_at = COALESCE(revoked_at, ?)
             WHERE family_id = (
               SELECT family_id
               FROM oauth_refresh_tokens
               WHERE token_hash = ?
                 AND revoked_at IS NOT NULL
                 AND NOT (replaced_by_hash = ? AND revoked_at = ?)
             )
             RETURNING family_id`,
          )
          .bind(
            input.nowMs,
            input.tokenHash,
            input.nextRecord.tokenHash,
            input.nowMs,
          ),
        db
          .prepare(
            `SELECT u.auth_version
             FROM users u
             JOIN oauth_refresh_tokens rt ON rt.uid = u.id
             WHERE rt.token_hash = ? AND rt.replaced_by_hash = ? AND rt.revoked_at = ? AND u.disabled_at IS NULL`,
          )
          .bind(input.tokenHash, input.nextRecord.tokenHash, input.nowMs),
      ])

      const claimed = batch[0]?.results?.[0] as {
        token_hash: string
        family_id: string
        uid: string
        client_id: string
        resource: string
        scope: string
        expires_at: number
        revoked_at: number | null
        replaced_by_hash: string | null
        created_at: number
      } | undefined
      const authRow = batch[3]?.results?.[0] as { auth_version?: number } | undefined

      if (claimed && authRow) {
        const nextRow: OAuthRefreshTokenRecord = {
          ...input.nextRecord,
          familyId: claimed.family_id,
          uid: claimed.uid,
          clientId: claimed.client_id,
          resource: claimed.resource,
          scope: claimed.scope,
        }
        return {
          status: 'rotated',
          authVersion: Number(authRow.auth_version),
          previous: {
            tokenHash: claimed.token_hash,
            familyId: claimed.family_id,
            uid: claimed.uid,
            clientId: claimed.client_id,
            resource: claimed.resource,
            scope: claimed.scope,
            expiresAt: Number(claimed.expires_at),
            revokedAt: claimed.revoked_at !== null
              ? Number(claimed.revoked_at)
              : null,
            replacedByHash: claimed.replaced_by_hash,
            createdAt: Number(claimed.created_at),
          },
          next: nextRow,
        }
      }

      if ((batch[2]?.results?.length ?? 0) > 0)
        return { status: 'reused_revoked' }

      return { status: 'invalid' }
    },

    async revokeAllUserAuth(uid: string, nowMs: number, keepSessionHash?: string): Promise<void> {
      const nowIso = new Date(nowMs).toISOString()
      await db.batch([
        db
          .prepare(`UPDATE users SET auth_version = auth_version + 1, updated_at = ? WHERE id = ?`)
          .bind(nowIso, uid),
        db
          .prepare(`DELETE FROM auth_sessions WHERE uid = ? AND (? IS NULL OR id_hash != ?)`)
          .bind(uid, keepSessionHash ?? null, keepSessionHash ?? null),
        db
          .prepare(`UPDATE oauth_codes SET used_at = ? WHERE uid = ? AND used_at IS NULL`)
          .bind(nowMs, uid),
        db
          .prepare(`UPDATE oauth_refresh_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE uid = ?`)
          .bind(nowMs, uid),
      ])
    },

    async checkOrBindIssuer(issuerKey: string, allowSwitch: boolean): Promise<boolean> {
      const nowIso = new Date().toISOString()
      const res = await db.batch([
        db
          .prepare(`INSERT OR IGNORE INTO auth_meta (key, value, updated_at) VALUES ('bound_issuer', ?, ?)`)
          .bind(issuerKey, nowIso),
        db
          .prepare(`SELECT value FROM auth_meta WHERE key = 'bound_issuer'`)
          .bind(),
      ])
      const stored = (res[1]?.results?.[0] as { value?: string } | undefined)?.value
      if (!stored || stored === issuerKey)
        return true
      if (!allowSwitch)
        return false
      await db
        .prepare(`UPDATE auth_meta SET value = ?, updated_at = ? WHERE key = 'bound_issuer'`)
        .bind(issuerKey, nowIso)
        .run()
      return true
    },

    async listUserIntegrations(uid: string): Promise<StoredIntegration[]> {
      return withD1IntegrationGuard(async () => {
        const { results } = await db
          .prepare(
            `SELECT uid, provider, enabled, config_json, secret_ciphertext, last_pushed_at, last_error, updated_at
             FROM user_integrations
             WHERE uid = ?
             ORDER BY provider ASC`,
          )
          .bind(uid)
          .all<RawD1IntegrationRow>()
        return results.map(mapD1IntegrationRow)
      })
    },

    async getUserIntegration(uid: string, provider: string): Promise<StoredIntegration | null> {
      return withD1IntegrationGuard(async () => {
        const row = await db
          .prepare(
            `SELECT uid, provider, enabled, config_json, secret_ciphertext, last_pushed_at, last_error, updated_at
             FROM user_integrations
             WHERE uid = ? AND provider = ?`,
          )
          .bind(uid, provider)
          .first<RawD1IntegrationRow>()
        return row
          ? mapD1IntegrationRow(row)
          : null
      })
    },

    async upsertUserIntegration(record: StoredIntegration): Promise<void> {
      return withD1IntegrationGuard(async () => {
        await db
          .prepare(
            `INSERT INTO user_integrations (
               uid, provider, enabled, config_json, secret_ciphertext, last_pushed_at, last_error, updated_at
             )
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (uid, provider) DO UPDATE SET
               enabled = excluded.enabled,
               config_json = excluded.config_json,
               secret_ciphertext = excluded.secret_ciphertext,
               last_pushed_at = excluded.last_pushed_at,
               last_error = excluded.last_error,
               updated_at = excluded.updated_at`,
          )
          .bind(
            record.uid,
            record.provider,
            record.enabled ? 1 : 0,
            record.configJson,
            record.secretCiphertext,
            record.lastPushedAt,
            record.lastError,
            record.updatedAt,
          )
          .run()
      })
    },

    async deleteUserIntegration(uid: string, provider: string): Promise<void> {
      return withD1IntegrationGuard(async () => {
        await db
          .prepare(`DELETE FROM user_integrations WHERE uid = ? AND provider = ?`)
          .bind(uid, provider)
          .run()
      })
    },

    async updateIntegrationPushStatus(
      uid: string,
      provider: string,
      status: { lastPushedAt?: string | null, lastError: string | null, updatedAt: string },
    ): Promise<void> {
      return withD1IntegrationGuard(async () => {
        if (status.lastPushedAt === undefined) {
          await db
            .prepare(
              `UPDATE user_integrations
               SET last_error = ?, updated_at = ?
               WHERE uid = ? AND provider = ?`,
            )
            .bind(status.lastError, status.updatedAt, uid, provider)
            .run()
        }
        else {
          await db
            .prepare(
              `UPDATE user_integrations
               SET last_pushed_at = ?, last_error = ?, updated_at = ?
               WHERE uid = ? AND provider = ?`,
            )
            .bind(status.lastPushedAt, status.lastError, status.updatedAt, uid, provider)
            .run()
        }
      })
    },

    async getMicrosoftConnection(uid: string): Promise<StoredMicrosoftConnection | null> {
      return withD1Guard(async () => {
        const row = await db
          .prepare(
            `SELECT uid, encrypted_refresh_token, include_completed, list_id_mapping_json, connected_at, last_synced_at, last_sync_summary_json, updated_at
             FROM ms_todo_connections WHERE uid = ?`,
          )
          .bind(uid)
          .first<RawMicrosoftConnectionRow>()
        return row
          ? mapMicrosoftConnectionRow(row)
          : null
      })
    },

    async upsertMicrosoftConnection(conn: StoredMicrosoftConnection): Promise<void> {
      return withD1Guard(async () => {
        await db
          .prepare(
            `INSERT INTO ms_todo_connections (
               uid, encrypted_refresh_token, include_completed, list_id_mapping_json, connected_at, last_synced_at, last_sync_summary_json, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(uid) DO UPDATE SET
               encrypted_refresh_token = excluded.encrypted_refresh_token,
               include_completed = excluded.include_completed,
               list_id_mapping_json = excluded.list_id_mapping_json,
               connected_at = excluded.connected_at,
               last_synced_at = excluded.last_synced_at,
               last_sync_summary_json = excluded.last_sync_summary_json,
               updated_at = excluded.updated_at`,
          )
          .bind(
            conn.uid,
            conn.encryptedRefreshToken,
            conn.includeCompleted ? 1 : 0,
            JSON.stringify(conn.listIdMapping),
            conn.connectedAt,
            conn.lastSyncedAt,
            conn.lastSyncSummary
              ? JSON.stringify(conn.lastSyncSummary)
              : null,
            conn.updatedAt,
          )
          .run()
      })
    },

    async updateMicrosoftConnectionIfConnected(
      conn: StoredMicrosoftConnection,
      expectedConnectedAt: string | null,
    ): Promise<boolean> {
      return withD1Guard(async () => {
        const res = await db
          .prepare(
            `UPDATE ms_todo_connections
             SET encrypted_refresh_token = ?,
                 include_completed = ?,
                 list_id_mapping_json = ?,
                 last_synced_at = ?,
                 last_sync_summary_json = ?,
                 updated_at = ?
             WHERE uid = ?
               AND encrypted_refresh_token IS NOT NULL
               AND connected_at IS ?`,
          )
          .bind(
            conn.encryptedRefreshToken,
            conn.includeCompleted ? 1 : 0,
            JSON.stringify(conn.listIdMapping),
            conn.lastSyncedAt,
            conn.lastSyncSummary
              ? JSON.stringify(conn.lastSyncSummary)
              : null,
            conn.updatedAt,
            conn.uid,
            expectedConnectedAt,
          )
          .run()
        return Number(res?.meta?.changes ?? 0) > 0
      })
    },

    async completeMicrosoftOAuthConnection(
      completionStateHash: string,
      conn: StoredMicrosoftConnection,
      nowMs: number,
    ): Promise<boolean> {
      return withD1Guard(async () => {
        const res = await db.batch([
          db
            .prepare(
              `INSERT INTO ms_todo_connections (
                 uid, encrypted_refresh_token, include_completed, list_id_mapping_json, connected_at, last_synced_at, last_sync_summary_json, updated_at
               ) SELECT ?, ?, ?, ?, ?, ?, ?, ?
               WHERE EXISTS (
                 SELECT 1 FROM ms_todo_oauth_states
                 WHERE state_hash = ? AND uid = ? AND expires_at > ?
               )
               ON CONFLICT(uid) DO UPDATE SET
                 encrypted_refresh_token = excluded.encrypted_refresh_token,
                 include_completed = excluded.include_completed,
                 list_id_mapping_json = ms_todo_connections.list_id_mapping_json,
                 connected_at = COALESCE(ms_todo_connections.connected_at, excluded.connected_at),
                 last_synced_at = COALESCE(ms_todo_connections.last_synced_at, excluded.last_synced_at),
                 last_sync_summary_json = COALESCE(ms_todo_connections.last_sync_summary_json, excluded.last_sync_summary_json),
                 updated_at = excluded.updated_at`,
            )
            .bind(
              conn.uid,
              conn.encryptedRefreshToken,
              conn.includeCompleted ? 1 : 0,
              JSON.stringify(conn.listIdMapping),
              conn.connectedAt,
              conn.lastSyncedAt,
              conn.lastSyncSummary
                ? JSON.stringify(conn.lastSyncSummary)
                : null,
              conn.updatedAt,
              completionStateHash,
              conn.uid,
              nowMs,
            ),
          db
            .prepare(`DELETE FROM ms_todo_oauth_states WHERE state_hash = ? AND uid = ?`)
            .bind(completionStateHash, conn.uid),
        ])
        return Number(res[0]?.meta?.changes ?? 0) > 0
      })
    },

    async deleteMicrosoftConnection(uid: string): Promise<void> {
      return withD1Guard(async () => {
        await db.batch([
          db.prepare(`DELETE FROM ms_todo_oauth_states WHERE uid = ?`).bind(uid),
          db.prepare(`DELETE FROM ms_todo_connections WHERE uid = ?`).bind(uid),
        ])
      })
    },

    async saveMicrosoftOAuthState(state: StoredMicrosoftOAuthState): Promise<void> {
      return withD1Guard(async () => {
        await db.batch([
          db
            .prepare(`DELETE FROM ms_todo_oauth_states WHERE expires_at <= ?`)
            .bind(state.createdAt),
          db
            .prepare(
              `INSERT INTO ms_todo_oauth_states (
                 state_hash, uid, code_verifier, return_to, include_completed, auto_sync, expires_at, created_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .bind(
              state.stateHash,
              state.uid,
              state.codeVerifier,
              state.returnTo,
              state.includeCompleted ? 1 : 0,
              state.autoSync ? 1 : 0,
              state.expiresAt,
              state.createdAt,
            ),
        ])
      })
    },

    async consumeMicrosoftOAuthState(stateHash: string, nowMs: number): Promise<StoredMicrosoftOAuthState | null> {
      return withD1Guard(async () => {
        const res = await db.batch([
          db
            .prepare(
              `SELECT state_hash, uid, code_verifier, return_to, include_completed, auto_sync, expires_at, created_at
               FROM ms_todo_oauth_states
               WHERE state_hash = ? AND expires_at > ?`,
            )
            .bind(stateHash, nowMs),
          db
            .prepare(
              `INSERT OR REPLACE INTO ms_todo_oauth_states (
                 state_hash, uid, code_verifier, return_to, include_completed, auto_sync, expires_at, created_at
               ) SELECT ?, uid, '', NULL, include_completed, auto_sync, ?, ?
               FROM ms_todo_oauth_states
               WHERE state_hash = ? AND expires_at > ?`,
            )
            .bind(
              `${MICROSOFT_COMPLETION_LEASE_PREFIX}${stateHash}`,
              nowMs + MICROSOFT_COMPLETION_LEASE_TTL_MS,
              nowMs,
              stateHash,
              nowMs,
            ),
          db
            .prepare(`DELETE FROM ms_todo_oauth_states WHERE state_hash = ?`)
            .bind(stateHash),
          db
            .prepare(`DELETE FROM ms_todo_oauth_states WHERE expires_at <= ?`)
            .bind(nowMs),
        ])
        const row = res[0]?.results?.[0] as RawMicrosoftOAuthStateRow | undefined
        if (!row)
          return null
        return mapMicrosoftOAuthStateRow(row)
      })
    },

    async getAttachmentUsage(uid: string, nowIso = new Date().toISOString()): Promise<AttachmentUsageSummary> {
      return withD1Guard(async () => {
        const res = await db.batch([
          db
            .prepare(
              `UPDATE todo_attachments
               SET status = 'expired', updated_at = ?
               WHERE uid = ? AND status = 'reserved' AND reservation_expires_at IS NOT NULL AND reservation_expires_at <= ?`,
            )
            .bind(nowIso, uid, nowIso),
          db
            .prepare(
              `SELECT
                 COALESCE(SUM(CASE WHEN status = 'committed' OR (status IN ('deleted', 'expired') AND cos_deleted_at IS NULL) THEN size_bytes ELSE 0 END), 0) AS used_bytes,
                 COALESCE(SUM(CASE WHEN status = 'reserved' THEN size_bytes ELSE 0 END), 0) AS reserved_bytes
               FROM todo_attachments
               WHERE uid = ? AND (status IN ('committed', 'reserved') OR (status IN ('deleted', 'expired') AND cos_deleted_at IS NULL))`,
            )
            .bind(uid),
        ])
        const row = res[1]?.results?.[0] as { used_bytes?: number, reserved_bytes?: number } | undefined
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
      return withD1Guard(async () => {
        const taskId = input.taskId.toLowerCase()
        const mutationId = input.mutationId.toLowerCase()
        const res = await db.batch([
          db
            .prepare(
              `UPDATE todo_attachments
               SET status = 'expired', updated_at = ?
               WHERE uid = ? AND status = 'reserved' AND reservation_expires_at IS NOT NULL AND reservation_expires_at <= ?`,
            )
            .bind(nowIso, uid, nowIso),
          db
            .prepare(
              `DELETE FROM todo_attachments
               WHERE uid = ? AND id = ? AND status = 'expired' AND cos_deleted_at IS NOT NULL AND mutation_id != ?`,
            )
            .bind(uid, input.id, mutationId),
          db
            .prepare(
              `INSERT INTO todo_attachments (
                 uid, id, task_id, mutation_id, status, name, content_type, size_bytes, sha256,
                 width, height, object_key, staging_key, reservation_expires_at, created_at, committed_at, deleted_at, cos_deleted_at, updated_at
               )
               SELECT ?, ?, ?, ?, 'reserved', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?
               WHERE NOT EXISTS (SELECT 1 FROM todo_attachments WHERE uid = ? AND mutation_id = ?)
                 AND EXISTS (SELECT 1 FROM todo_records WHERE uid = ? AND id = ? AND kind = 'task' AND deleted_at IS NULL)
                 AND (SELECT COUNT(*) FROM todo_attachments WHERE uid = ? AND task_id = ? AND status IN ('reserved', 'committed')) < ?
                 AND COALESCE((SELECT SUM(size_bytes) FROM todo_attachments WHERE uid = ? AND (status IN ('reserved', 'committed') OR (status IN ('deleted', 'expired') AND cos_deleted_at IS NULL))), 0) + ? <= ?`,
            )
            .bind(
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
              nowIso,
              uid,
              mutationId,
              uid,
              taskId,
              uid,
              taskId,
              MAX_ATTACHMENTS_PER_TASK,
              uid,
              input.sizeBytes,
              quotaLimitBytes,
            ),
          db
            .prepare(`SELECT * FROM todo_attachments WHERE uid = ? AND mutation_id = ?`)
            .bind(uid, mutationId),
          db
            .prepare(`SELECT kind, deleted_at FROM todo_records WHERE uid = ? AND id = ?`)
            .bind(uid, taskId),
          db
            .prepare(
              `SELECT COUNT(*) AS cnt FROM todo_attachments
               WHERE uid = ? AND task_id = ? AND status IN ('reserved', 'committed')`,
            )
            .bind(uid, taskId),
        ])

        const row = res[3]?.results?.[0] as unknown as RawAttachmentRow | undefined
        if (row) {
          const mapped = mapAttachmentRow(row)
          const insertedNow = (res[2]?.meta?.changes ?? 0) > 0
          if (insertedNow)
            return { status: 'reserved', attachment: mapped, deduped: false }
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

        const taskRow = res[4]?.results?.[0] as { kind?: string, deleted_at?: string | null } | undefined
        if (!taskRow || taskRow.kind !== 'task' || taskRow.deleted_at !== null)
          return { status: 'conflict', error: 'task_not_found' }

        const countRow = res[5]?.results?.[0] as { cnt?: number } | undefined
        if (Number(countRow?.cnt ?? 0) >= MAX_ATTACHMENTS_PER_TASK)
          return { status: 'conflict', error: 'attachment_limit_exceeded' }

        return { status: 'conflict', error: 'quota_exceeded' }
      })
    },

    async getAttachment(uid: string, attachmentId: string): Promise<StoredAttachmentRecord | null> {
      return withD1Guard(async () => {
        const row = await db
          .prepare(
            `SELECT a.*, CASE WHEN r.id IS NULL OR r.deleted_at IS NOT NULL THEN 1 ELSE 0 END AS task_deleted
             FROM todo_attachments a
             LEFT JOIN todo_records r ON r.uid = a.uid AND r.id = a.task_id
             WHERE a.uid = ? AND a.id = ?`,
          )
          .bind(uid, attachmentId)
          .first<RawAttachmentRow>()
        return row
          ? mapAttachmentRow(row)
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
      return withD1Guard(async () => {
        const taskId = taskIdRaw.toLowerCase()
        const mutationId = mutationIdRaw.toLowerCase()

        for (let attempt = 0; attempt < 3; attempt += 1) {
          const readRes = await db.batch([
            db.prepare(`SELECT * FROM todo_attachments WHERE uid = ? AND id = ?`).bind(uid, attachmentId),
            db.prepare(`SELECT * FROM todo_records WHERE uid = ? AND id = ?`).bind(uid, taskId),
          ])
          const existingAttRow = readRes[0]?.results?.[0] as unknown as RawAttachmentRow | undefined
          if (!existingAttRow)
            return { status: 'conflict', error: 'not_found' }
          const attachment = mapAttachmentRow(existingAttRow)
          if (attachment.taskId !== taskId)
            return { status: 'conflict', error: 'not_found' }
          if (attachment.mutationId !== mutationId)
            return { status: 'conflict', error: 'mutation_reused' }

          const taskRow = readRes[1]?.results?.[0] as unknown as RawTodoRecordRow | undefined
          if (!taskRow || taskRow.kind !== 'task' || taskRow.deleted_at !== null || !taskRow.value_json)
            return { status: 'conflict', error: 'task_not_found' }

          if (attachment.status === 'committed') {
            return {
              status: 'ok',
              attachment: toCloudAttachmentMeta(attachment),
              record: mapTodoRow(taskRow),
              deduped: true,
            }
          }
          if (attachment.status !== 'reserved') {
            return {
              status: 'conflict',
              error: attachment.status === 'expired'
                ? 'reservation_expired'
                : 'not_found',
            }
          }
          if (attachment.reservationExpiresAt && attachment.reservationExpiresAt <= nowIso) {
            await db
              .prepare(`UPDATE todo_attachments SET status = 'expired', updated_at = ? WHERE uid = ? AND id = ? AND status = 'reserved'`)
              .bind(nowIso, uid, attachmentId)
              .run()
            return { status: 'conflict', error: 'reservation_expired' }
          }

          const nextWidth = verifiedDims
            ? verifiedDims.width
            : attachment.width
          const nextHeight = verifiedDims
            ? verifiedDims.height
            : attachment.height
          const parsedValue = JSON.parse(taskRow.value_json) as Record<string, unknown>
          const committedMeta = toCloudAttachmentMeta({
            ...attachment,
            width: nextWidth,
            height: nextHeight,
            committedAt: nowIso,
          })
          const updatedValue = appendAttachmentToTaskValue(parsedValue, committedMeta)
          if (!updatedValue.ok)
            return { status: 'conflict', error: updatedValue.error }

          const expectedVersion = Number(taskRow.version)
          const updateRecordSql = options?.preserveTaskUpdatedAt
            ? `UPDATE todo_records
                 SET version = version + 1,
                     value_json = ?,
                     change_seq = (SELECT last_seq FROM todo_user_seq WHERE uid = ?)
                 WHERE uid = ? AND id = ? AND version = ? AND deleted_at IS NULL
                   AND EXISTS (
                     SELECT 1 FROM todo_attachments
                     WHERE uid = ? AND id = ? AND status = 'reserved'
                       AND (reservation_expires_at IS NULL OR reservation_expires_at > ?)
                   )`
            : `UPDATE todo_records
                 SET version = version + 1,
                     value_json = ?,
                     last_activity_at = NULL,
                     updated_at = ?,
                     change_seq = (SELECT last_seq FROM todo_user_seq WHERE uid = ?)
                 WHERE uid = ? AND id = ? AND version = ? AND deleted_at IS NULL
                   AND EXISTS (
                     SELECT 1 FROM todo_attachments
                     WHERE uid = ? AND id = ? AND status = 'reserved'
                       AND (reservation_expires_at IS NULL OR reservation_expires_at > ?)
                   )`
          const updateRecordArgs = options?.preserveTaskUpdatedAt
            ? [
                updatedValue.serializedJson,
                uid,
                uid,
                taskId,
                expectedVersion,
                uid,
                attachmentId,
                nowIso,
              ]
            : [
                updatedValue.serializedJson,
                nowIso,
                uid,
                uid,
                taskId,
                expectedVersion,
                uid,
                attachmentId,
                nowIso,
              ]
          const writeRes = await db.batch([
            db
              .prepare(`INSERT INTO todo_user_seq(uid, last_seq) VALUES (?, 1) ON CONFLICT(uid) DO UPDATE SET last_seq = last_seq + 1`)
              .bind(uid),
            db.prepare(updateRecordSql).bind(...updateRecordArgs),
            db
              .prepare(
                `UPDATE todo_attachments
                 SET status = 'committed', width = ?, height = ?, committed_at = ?, updated_at = ?
                 WHERE uid = ? AND id = ? AND status = 'reserved'
                   AND (reservation_expires_at IS NULL OR reservation_expires_at > ?)
                   AND EXISTS (
                     SELECT 1 FROM todo_records
                     WHERE uid = ? AND id = ? AND version = ? AND value_json = ? AND deleted_at IS NULL
                   )`,
              )
              .bind(nextWidth, nextHeight, nowIso, nowIso, uid, attachmentId, nowIso, uid, taskId, expectedVersion + 1, updatedValue.serializedJson),
            db
              .prepare(`SELECT * FROM todo_records WHERE uid = ? AND id = ?`)
              .bind(uid, taskId),
          ])

          if ((writeRes[1]?.meta?.changes ?? 0) === 1 && (writeRes[2]?.meta?.changes ?? 0) === 1) {
            const nextTask = writeRes[3]?.results?.[0] as unknown as RawTodoRecordRow
            return {
              status: 'ok',
              attachment: committedMeta,
              record: mapTodoRow(nextTask),
              deduped: false,
            }
          }
        }
        throw new ExportSnapshotConflictError('提交附件时待办状态发生并发变更，请重试')
      })
    },

    async deleteAttachment(
      uid: string,
      taskIdRaw: string,
      attachmentId: string,
      nowIso = new Date().toISOString(),
    ): Promise<DeleteAttachmentResult> {
      return withD1Guard(async () => {
        const taskId = taskIdRaw.toLowerCase()
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const readRes = await db.batch([
            db.prepare(`SELECT * FROM todo_attachments WHERE uid = ? AND id = ? AND task_id = ?`).bind(uid, attachmentId, taskId),
            db.prepare(`SELECT * FROM todo_records WHERE uid = ? AND id = ?`).bind(uid, taskId),
          ])
          const existingAttRow = readRes[0]?.results?.[0] as unknown as RawAttachmentRow | undefined
          const taskRow = readRes[1]?.results?.[0] as unknown as RawTodoRecordRow | undefined
          if (!taskRow || taskRow.kind !== 'task' || taskRow.deleted_at !== null || !taskRow.value_json)
            return { status: 'conflict', error: 'task_not_found' }
          if (!existingAttRow)
            return { status: 'conflict', error: 'not_found' }

          const existingAtt = mapAttachmentRow(existingAttRow)
          if (existingAtt.status === 'deleted') {
            return {
              status: 'ok',
              record: mapTodoRow(taskRow),
              deletedObjectKey: existingAtt.cosDeletedAt ? null : existingAtt.objectKey,
              deletedStagingKey: existingAtt.cosDeletedAt ? null : existingAtt.stagingKey,
            }
          }
          if (existingAtt.status === 'expired')
            return { status: 'conflict', error: 'not_found' }

          const parsedValue = JSON.parse(taskRow.value_json) as Record<string, unknown>
          const updatedValue = removeAttachmentFromTaskValue(parsedValue, attachmentId)
          if (!updatedValue.ok)
            return { status: 'conflict', error: updatedValue.error }

          const expectedVersion = Number(taskRow.version)
          const hasInRecord = Array.isArray(parsedValue.attachments)
            && parsedValue.attachments.some(item => item && typeof item === 'object' && (item as { id?: unknown }).id === attachmentId)

          if (!hasInRecord) {
            const attRes = existingAtt.status === 'reserved'
              ? await db
                  .prepare(
                    `UPDATE todo_attachments
                     SET status = 'expired', updated_at = ?
                     WHERE uid = ? AND id = ? AND status = 'reserved'
                       AND EXISTS (
                         SELECT 1 FROM todo_records
                         WHERE uid = ? AND id = ? AND version = ? AND value_json = ? AND deleted_at IS NULL
                       )`,
                  )
                  .bind(nowIso, uid, attachmentId, uid, taskId, expectedVersion, taskRow.value_json)
                  .run()
              : await db
                  .prepare(
                    `UPDATE todo_attachments
                     SET status = 'deleted', deleted_at = ?, updated_at = ?
                     WHERE uid = ? AND id = ? AND status = 'committed'
                       AND EXISTS (
                         SELECT 1 FROM todo_records
                         WHERE uid = ? AND id = ? AND version = ? AND value_json = ? AND deleted_at IS NULL
                       )`,
                  )
                  .bind(nowIso, nowIso, uid, attachmentId, uid, taskId, expectedVersion, taskRow.value_json)
                  .run()
            if ((attRes?.meta?.changes ?? 0) === 1) {
              return {
                status: 'ok',
                record: mapTodoRow(taskRow),
                deletedObjectKey: existingAtt.objectKey,
                deletedStagingKey: existingAtt.stagingKey,
              }
            }
            continue
          }

          const writeRes = await db.batch([
            db
              .prepare(`INSERT INTO todo_user_seq(uid, last_seq) VALUES (?, 1) ON CONFLICT(uid) DO UPDATE SET last_seq = last_seq + 1`)
              .bind(uid),
            db
              .prepare(
                `UPDATE todo_records
                 SET version = version + 1,
                     value_json = ?,
                     last_activity_at = NULL,
                     updated_at = ?,
                     change_seq = (SELECT last_seq FROM todo_user_seq WHERE uid = ?)
                 WHERE uid = ? AND id = ? AND version = ? AND deleted_at IS NULL
                   AND EXISTS (SELECT 1 FROM todo_attachments WHERE uid = ? AND id = ? AND status IN ('reserved', 'committed'))`,
              )
              .bind(updatedValue.serializedJson, nowIso, uid, uid, taskId, expectedVersion, uid, attachmentId),
            db
              .prepare(
                `UPDATE todo_attachments
                 SET status = 'deleted', deleted_at = ?, updated_at = ?
                 WHERE uid = ? AND id = ? AND status IN ('reserved', 'committed')
                   AND EXISTS (
                     SELECT 1 FROM todo_records
                     WHERE uid = ? AND id = ? AND version = ? AND value_json = ? AND deleted_at IS NULL
                   )`,
              )
              .bind(nowIso, nowIso, uid, attachmentId, uid, taskId, expectedVersion + 1, updatedValue.serializedJson),
            db
              .prepare(`SELECT * FROM todo_records WHERE uid = ? AND id = ?`)
              .bind(uid, taskId),
          ])

          if ((writeRes[1]?.meta?.changes ?? 0) === 1 && (writeRes[2]?.meta?.changes ?? 0) === 1) {
            const nextTask = writeRes[3]?.results?.[0] as unknown as RawTodoRecordRow
            return {
              status: 'ok',
              record: mapTodoRow(nextTask),
              deletedObjectKey: existingAtt.objectKey,
              deletedStagingKey: existingAtt.stagingKey,
            }
          }
        }
        throw new ExportSnapshotConflictError('删除附件时待办状态发生并发变更，请重试')
      })
    },

    async releaseReservedAttachment(
      uid: string,
      taskIdRaw: string,
      attachmentId: string,
      mutationId: string,
      nowIso = new Date().toISOString(),
    ): Promise<{ released: boolean, objectKey: string | null }> {
      return withD1Guard(async () => {
        const taskId = taskIdRaw.toLowerCase()
        const normalizedMutationId = mutationId.toLowerCase()
        const row = await db
          .prepare(
            `UPDATE todo_attachments
             SET status = 'expired', updated_at = ?
             WHERE uid = ? AND id = ? AND task_id = ? AND status = 'reserved' AND mutation_id = ?
             RETURNING object_key`,
          )
          .bind(nowIso, uid, attachmentId, taskId, normalizedMutationId)
          .first<{ object_key: string }>()
        return row
          ? { released: true, objectKey: row.object_key }
          : { released: false, objectKey: null }
      })
    },

    async markTaskAttachmentsDeleted(uid: string, taskIdRaw: string, nowIso = new Date().toISOString()): Promise<PendingCosDeleteItem[]> {
      try {
        return await withD1Guard(async () => {
          const taskId = taskIdRaw.toLowerCase()
          const res = await db.batch([
            db
              .prepare(
                `SELECT id, object_key, staging_key FROM todo_attachments
                 WHERE uid = ? AND task_id = ?
                   AND (status IN ('reserved', 'committed') OR (status IN ('deleted', 'expired') AND cos_deleted_at IS NULL))`,
              )
              .bind(uid, taskId),
            db
              .prepare(
                `UPDATE todo_attachments
                 SET status = 'deleted', deleted_at = ?, updated_at = ?
                 WHERE uid = ? AND task_id = ? AND status IN ('reserved', 'committed')`,
              )
              .bind(nowIso, nowIso, uid, taskId),
          ])
          const rows = (res[0]?.results ?? []) as Array<{ id: string, object_key: string, staging_key: string | null }>
          return rows.map(r => ({
            id: r.id,
            objectKey: r.object_key,
            stagingKey: r.staging_key ?? null,
          }))
        })
      }
      catch (error) {
        const msg = error instanceof Error
          ? error.message
          : String(error)
        if (/no such table/i.test(msg))
          return []
        throw error
      }
    },

    async listPendingCosDeletes(uid: string, limit = 10, nowIso = new Date().toISOString()): Promise<PendingCosDeleteItem[]> {
      return withD1Guard(async () => {
        const safeLimit = Math.max(1, Math.min(50, limit))
        const res = await db.batch([
          db
            .prepare(
              `UPDATE todo_attachments
               SET status = 'expired', updated_at = ?
               WHERE uid = ? AND status = 'reserved' AND reservation_expires_at IS NOT NULL AND reservation_expires_at <= ?`,
            )
            .bind(nowIso, uid, nowIso),
          db
            .prepare(
              `SELECT id, object_key, staging_key FROM todo_attachments
               WHERE uid = ? AND status IN ('deleted', 'expired') AND cos_deleted_at IS NULL
               ORDER BY updated_at ASC
               LIMIT ?`,
            )
            .bind(uid, safeLimit),
        ])
        const rows = (res[1]?.results ?? []) as Array<{ id: string, object_key: string, staging_key: string | null }>
        return rows.map(r => ({
          id: r.id,
          objectKey: r.object_key,
          stagingKey: r.staging_key ?? null,
        }))
      })
    },

    async markAttachmentCosDeleted(uid: string, attachmentId: string, nowIso = new Date().toISOString()): Promise<void> {
      await withD1Guard(async () => {
        await db
          .prepare(
            `UPDATE todo_attachments
             SET cos_deleted_at = ?, updated_at = ?
             WHERE uid = ? AND id = ? AND status IN ('deleted', 'expired')`,
          )
          .bind(nowIso, nowIso, uid, attachmentId)
          .run()
      })
    },
  }
}

interface RawD1IntegrationRow {
  uid: string
  provider: string
  enabled: number
  config_json: string
  secret_ciphertext: string | null
  last_pushed_at: string | null
  last_error: string | null
  updated_at: string
}

function mapD1IntegrationRow(row: RawD1IntegrationRow): StoredIntegration {
  return {
    uid: row.uid,
    provider: row.provider,
    enabled: Boolean(row.enabled),
    configJson: row.config_json,
    secretCiphertext: row.secret_ciphertext,
    lastPushedAt: row.last_pushed_at,
    lastError: row.last_error,
    updatedAt: row.updated_at,
  }
}

async function withD1IntegrationGuard<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  }
  catch (error) {
    if (
      error instanceof ExportSnapshotConflictError
      || error instanceof StoreBadRequestError
      || error instanceof StoreUnavailableError
      || error instanceof IntegrationStorageNotReadyError
    ) {
      throw error
    }
    const msg = error instanceof Error
      ? error.message
      : String(error)
    if (/no such table(?::\s*user_integrations)?/i.test(msg))
      throw new IntegrationStorageNotReadyError()
    throw new StoreUnavailableError('Cloudflare D1 存储服务暂不可用')
  }
}
