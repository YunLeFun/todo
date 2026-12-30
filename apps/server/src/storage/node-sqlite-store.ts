import type { DatabaseSync } from 'node:sqlite'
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
  MICROSOFT_COMPLETION_LEASE_PREFIX,
  MICROSOFT_COMPLETION_LEASE_TTL_MS,
  StoreBadRequestError,
  StoreUnavailableError,
} from '../todo/store.js'
import { canonicalJsonStringify, measurePgJsonbTextBytes } from '../todo/validation.js'
import { decodePatchReceipt, patchReceiptQuery } from './patch-receipt.js'
import { createNodeSqliteSharedStore } from './shared-sqlite-store.js'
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

function isSqliteAvailabilityError(error: unknown): boolean {
  const err = error as { errcode?: number, code?: string, message?: string } | null
  const msg = String(err?.message ?? '')
  return (
    err?.code === 'ERR_SQLITE_ERROR'
    || err?.errcode === 5
    || err?.errcode === 6
    || err?.errcode === 10
    || /SQLITE_(?:BUSY|LOCKED|IOERR|READONLY)/i.test(msg)
  )
}

function withSqliteGuard<T>(fn: () => T): T {
  try {
    return fn()
  }
  catch (error) {
    if (error instanceof StoreUnavailableError || error instanceof StoreBadRequestError || error instanceof SharedStorageNotReadyError)
      throw error
    if (isSqliteAvailabilityError(error))
      throw new StoreUnavailableError('SQLite 数据库暂不可用')
    throw error
  }
}

function runImmediate<T>(db: DatabaseSync, fn: () => T): T {
  return withSqliteGuard(() => {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    }
    catch (error) {
      try {
        db.exec('ROLLBACK')
      }
      catch {
        // Ignore rollback failures if transaction was already closed.
      }
      throw error
    }
  })
}

/**
 * Apply repository schema migrations onto a Node 24 `node:sqlite` DatabaseSync instance.
 */
export function initNodeSqliteSchema(db: DatabaseSync, migrationSql: string): void {
  db.exec('PRAGMA journal_mode = WAL;')
  db.exec('PRAGMA busy_timeout = 5000;')
  db.exec('PRAGMA foreign_keys = ON;')
  const columnCache = new Map<string, Set<string>>()
  const effectiveSql = migrationSql.replace(
    /ALTER\s+TABLE\s+["`]?(\w+)["`]?\s+ADD\s+(?:COLUMN\s+)?["`]?(\w+)["`]?\s[^;]*;/gi,
    (statement, tableName: string, columnName: string) => {
      const tableKey = tableName.toLowerCase()
      let cols = columnCache.get(tableKey)
      if (!cols) {
        const infoRows = db.prepare(`PRAGMA table_info("${tableName}")`).all() as Array<{ name: string }>
        cols = new Set(infoRows.map(r => r.name.toLowerCase()))
        columnCache.set(tableKey, cols)
      }
      if (cols.has(columnName.toLowerCase()))
        return ''
      cols.add(columnName.toLowerCase())
      return statement
    },
  )
  db.exec(effectiveSql)
}

/**
 * Create a Node 24 `node:sqlite` implementation of TodoStore, AuthStore, and IntegrationStore using synchronous `BEGIN IMMEDIATE` transactions.
 */
export function createNodeSqliteStore(db: DatabaseSync): TodoStore & AuthStore & IntegrationStore & MicrosoftIntegrationStore & TodoAttachmentStore & SharedListStore {
  return {
    ...createNodeSqliteSharedStore(db, runImmediate, withSqliteGuard),
    dialect: 'sqlite',
    async readSidebar(uid, known) {
      return withSqliteGuard(() => (db.prepare(readSql).get(known, uid) as unknown as SidebarRow | undefined) ?? null)
    },
    async writeSidebar(uid, revision, payload) {
      return withSqliteGuard(() => Number(db.prepare(writeSql).run(uid, payload, revision).changes) === 1)
    },
    async syncPage(uid: string, cursor: string, limit: number): Promise<SyncPage> {
      return withSqliteGuard(() => {
        const cursorBigInt = BigInt(cursor)
        const cursorParam = cursorBigInt <= BigInt(Number.MAX_SAFE_INTEGER)
          ? Number(cursorBigInt)
          : cursorBigInt
        const rows = db.prepare(
          `SELECT uid, id, kind, version, value_json, list_id, created_at, updated_at, last_activity_at, deleted_at, change_seq, attempt_id
           FROM todo_records
           WHERE uid = ? AND change_seq > ?
           ORDER BY change_seq ASC
           LIMIT ?`,
        ).all(uid, cursorParam, limit + 1) as unknown as RawTodoRecordRow[]

        const hasMore = rows.length > limit
        const pageRows = hasMore
          ? rows.slice(0, limit)
          : rows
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
      return withSqliteGuard(() => decodePatchReceipt(db.prepare(sql).get(...args), hash, Boolean(shared)))
    },

    async applyMutation(
      uid: string,
      mutation: ValidatedMutationInput,
      nowIso: string = new Date().toISOString(),
      options?: TodoMutationStoreOptions,
    ): Promise<MutationApplyResult> {
      return runImmediate(db, () => {
        const existingMut = db.prepare(
          `SELECT uid, mutation_id, record_id, kind, request_hash, response_json, created_at
           FROM todo_mutations WHERE uid = ? AND mutation_id = ?`,
        ).get(uid, mutation.mutationId) as unknown as RawMutationRow | undefined

        const existingRow = (db.prepare(
          `SELECT uid, id, kind, version, value_json, list_id, created_at, updated_at, last_activity_at, deleted_at, change_seq, attempt_id
           FROM todo_records WHERE uid = ? AND id = ?`,
        ).get(uid, mutation.id) as unknown as RawTodoRecordRow | undefined) ?? null

        if (existingMut) {
          if (existingMut.request_hash === mutation.requestHash) {
            const cachedRecord = JSON.parse(existingMut.response_json) as TodoRecord
            if (existingRow && Number(existingRow.version) === cachedRecord.version) {
              return {
                status: 'ok',
                record: mapTodoRow(existingRow),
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

        if (mutation.version === 0) {
          if (mutation.value === null || existingRow !== null) {
            return {
              status: 'conflict',
              error: 'version_conflict',
              record: existingRow
                ? mapTodoRow(existingRow)
                : null,
            }
          }
        }
        else {
          if (
            !existingRow
            || existingRow.kind !== mutation.kind
            || Number(existingRow.version) !== mutation.version
            || existingRow.deleted_at !== null
          ) {
            return {
              status: 'conflict',
              error: 'version_conflict',
              record: existingRow
                ? mapTodoRow(existingRow)
                : null,
            }
          }
        }

        if (mutation.value !== null && mutation.listId !== null) {
          const listExists = db.prepare(
            `SELECT 1 AS ok FROM todo_records WHERE uid = ? AND id = ? AND kind = 'list' AND deleted_at IS NULL`,
          ).get(uid, mutation.listId) as { ok?: number } | undefined
          if (!listExists?.ok)
            return { status: 'conflict', error: 'list_not_found' }
        }

        if (mutation.value === null && mutation.kind === 'list') {
          const hasLiveTasks = db.prepare(
            `SELECT 1 AS busy FROM todo_records WHERE uid = ? AND kind = 'task' AND list_id = ? AND deleted_at IS NULL LIMIT 1`,
          ).get(uid, mutation.id) as { busy?: number } | undefined
          if (hasLiveTasks?.busy)
            return { status: 'conflict', error: 'list_not_empty' }
        }

        const maxTasks = options?.maxTasks ?? null
        if (
          maxTasks !== null
          && mutation.version === 0
          && mutation.kind === 'task'
          && mutation.value !== null
        ) {
          const liveRow = db.prepare(
            `SELECT COUNT(*) AS cnt FROM todo_records
             WHERE uid = ? AND kind = 'task' AND deleted_at IS NULL`,
          ).get(uid) as { cnt?: number } | undefined
          if (Number(liveRow?.cnt ?? 0) >= maxTasks)
            return { status: 'limit_exceeded', limit: maxTasks }
        }

        const effectiveValueJson = buildEffectiveValueJson(mutation, existingRow)
        if (effectiveValueJson !== null && measurePgJsonbTextBytes(JSON.parse(effectiveValueJson)) > 65536)
          throw new StoreBadRequestError('待办正文与附件元数据超出大小上限')

        const seqRow = db.prepare(
          `INSERT INTO todo_user_seq(uid, last_seq) VALUES (?, 1)
           ON CONFLICT(uid) DO UPDATE SET last_seq = last_seq + 1
           RETURNING last_seq`,
        ).get(uid) as { last_seq: number }
        const seq = Number(seqRow.last_seq)

        const nextVersion = mutation.version + 1
        const deletedAt = mutation.value === null
          ? nowIso
          : null

        let lastActivityAt = nowIso
        if (mutation.version === 0) {
          db.prepare(
            `INSERT INTO todo_records (uid, id, kind, version, value_json, list_id, created_at, updated_at, deleted_at, change_seq, attempt_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL)`,
          ).run(uid, mutation.id, mutation.kind, nextVersion, effectiveValueJson, mutation.listId, nowIso, nowIso, seq)
        }
        else {
          const updated = db.prepare(
            `UPDATE todo_records
             SET version = ?, value_json = ?, list_id = ?, updated_at = ?, deleted_at = ?, change_seq = ?,
                 last_activity_at = CASE WHEN kind = 'task' THEN ${NEXT_TASK_ACTIVITY_SQL} END
             WHERE uid = ? AND id = ? RETURNING last_activity_at`,
          ).get(nextVersion, effectiveValueJson, mutation.value === null
            ? null
            : mutation.listId, nowIso, deletedAt, seq, nowIso, effectiveValueJson, uid, mutation.id)
          lastActivityAt = String(updated?.last_activity_at ?? nowIso)
        }

        if (mutation.kind === 'task' && mutation.value === null) {
          try {
            db.prepare(
              `UPDATE todo_attachments
               SET status = 'deleted', deleted_at = COALESCE(deleted_at, ?), updated_at = ?
               WHERE uid = ? AND task_id = ? AND status IN ('reserved', 'committed')`,
            ).run(nowIso, nowIso, uid, mutation.id.toLowerCase())
          }
          catch (err) {
            if (!isMissingAttachmentsTableError(err))
              throw err
          }
        }

        const finalRecord: TodoRecord = {
          id: mutation.id,
          kind: mutation.kind,
          version: nextVersion,
          value: effectiveValueJson
            ? JSON.parse(effectiveValueJson)
            : null,
          createdAt: mutation.version === 0
            ? nowIso
            : (existingRow?.created_at ?? null),
          updatedAt: nowIso,
          ...(mutation.kind === 'task'
            ? { lastActivityAt }
            : {}),
          deletedAt,
        }

        db.prepare(
          `INSERT INTO todo_mutations (uid, mutation_id, record_id, kind, request_hash, response_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run(uid, mutation.mutationId, mutation.id, mutation.kind, mutation.requestHash, JSON.stringify(finalRecord), nowIso)

        db.prepare(PRUNE_TODO_MUTATIONS_SQL)
          .run(uid, subtractDaysIso(nowIso, TODO_MUTATIONS_RETENTION_DAYS), uid, TODO_MUTATIONS_MAX_ROWS_PER_USER)

        return { status: 'ok', record: finalRecord, replayed: false }
      })
    },

    async exportLiveRecords(uid: string): Promise<TodoRecord[]> {
      return withSqliteGuard(() => {
        const rows = db.prepare(
          `SELECT uid, id, kind, version, value_json, list_id, created_at, updated_at, last_activity_at, deleted_at, change_seq, attempt_id
           FROM todo_records
           WHERE uid = ? AND deleted_at IS NULL
           ORDER BY kind ASC, id ASC`,
        ).all(uid) as unknown as RawTodoRecordRow[]
        return rows.map(mapTodoRow)
      })
    },

    async getUsageSummary(uid: string): Promise<TodoUsageSummary> {
      return withSqliteGuard(() => {
        const row = db.prepare(
          `SELECT
             COALESCE(SUM(CASE WHEN kind = 'task' AND COALESCE(json_extract(value_json, '$.status'), '') != 'completed' THEN 1 ELSE 0 END), 0) AS active_tasks,
             COALESCE(SUM(CASE WHEN kind = 'task' THEN 1 ELSE 0 END), 0) AS total_live_tasks,
             COALESCE(SUM(CASE WHEN kind = 'list' THEN 1 ELSE 0 END), 0) AS total_live_lists
           FROM todo_records
           WHERE uid = ? AND deleted_at IS NULL`,
        ).get(uid) as { active_tasks?: number, total_live_tasks?: number, total_live_lists?: number } | undefined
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
      const ordered = [...items].sort((a, b) => {
        if (a.kind === b.kind)
          return 0
        return a.kind === 'list'
          ? -1
          : 1
      })

      const maxTasks = options?.maxTasks ?? null

      const execute = (): TodoImportResult => {
        if (applyChanges) {
          db.prepare(`INSERT OR IGNORE INTO todo_user_seq (uid, last_seq) VALUES (?, 0)`).run(uid)
        }

        let liveTaskCount = 0
        if (maxTasks !== null) {
          const liveRow = db.prepare(
            `SELECT COUNT(*) AS cnt FROM todo_records
             WHERE uid = ? AND kind = 'task' AND deleted_at IS NULL`,
          ).get(uid) as { cnt?: number } | undefined
          liveTaskCount = Number(liveRow?.cnt ?? 0)
        }

        const results: TodoImportItemResult[] = []
        const readyBatchListIds = new Set<string>()

        for (const item of ordered) {
          const existing = db.prepare(
            `SELECT uid, id, kind, version, value_json, list_id, created_at, updated_at, last_activity_at, deleted_at, change_seq, attempt_id
             FROM todo_records WHERE uid = ? AND id = ?`,
          ).get(uid, item.id) as unknown as RawTodoRecordRow | undefined

          let status: TodoImportItemResult['status']

          if (existing) {
            if (existing.kind !== item.kind) {
              status = 'conflict'
            }
            else if (existing.deleted_at !== null) {
              status = 'deleted'
            }
            else {
              const existingCanonical = existing.value_json
                ? canonicalJsonStringify(JSON.parse(existing.value_json))
                : ''
              status = existingCanonical === canonicalJsonStringify(item.value)
                ? 'existing'
                : 'conflict'
            }
          }
          else if (
            db.prepare(`SELECT 1 AS ok FROM todo_mutations WHERE uid = ? AND mutation_id = ?`).get(uid, item.mutationId)
          ) {
            status = 'conflict'
          }
          else if (
            item.listId
            && !db.prepare(
              `SELECT 1 AS ok FROM todo_records WHERE uid = ? AND id = ? AND kind = 'list' AND deleted_at IS NULL`,
            ).get(uid, item.listId)
            && (applyChanges || !readyBatchListIds.has(item.listId))
          ) {
            status = 'missing_list'
          }
          else if (
            maxTasks !== null
            && item.kind === 'task'
            && liveTaskCount >= maxTasks
          ) {
            status = 'limit_exceeded'
          }
          else if (applyChanges) {
            const seqRow = db.prepare(
              `UPDATE todo_user_seq SET last_seq = last_seq + 1 WHERE uid = ? RETURNING last_seq`,
            ).get(uid) as { last_seq: number }
            const nextSeq = Number(seqRow.last_seq)
            const valueJson = JSON.stringify(item.value)
            const resolvedTs = resolveImportRecordTimestamps(item, nowIso)

            db.prepare(
              `INSERT INTO todo_records (uid, id, kind, version, value_json, list_id, created_at, updated_at, last_activity_at, deleted_at, change_seq, attempt_id)
               VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, NULL, ?, NULL)`,
            ).run(uid, item.id, item.kind, valueJson, item.listId, resolvedTs.createdAt, resolvedTs.updatedAt, item.lastActivityAt ? resolvedTs.lastActivityAt : null, nextSeq)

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
            db.prepare(
              `INSERT INTO todo_mutations (uid, mutation_id, record_id, kind, request_hash, response_json, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)`,
            ).run(uid, item.mutationId, item.id, item.kind, item.requestHash, JSON.stringify(finalRecord), nowIso)

            if (item.kind === 'task')
              liveTaskCount += 1
            status = 'created'
          }
          else {
            if (item.kind === 'list')
              readyBatchListIds.add(item.id)
            if (item.kind === 'task')
              liveTaskCount += 1
            status = 'ready'
          }

          results.push({ id: item.id, status })
        }

        if (applyChanges && results.some(item => item.status === 'created')) {
          db.prepare(PRUNE_TODO_MUTATIONS_SQL)
            .run(uid, subtractDaysIso(nowIso, TODO_MUTATIONS_RETENTION_DAYS), uid, TODO_MUTATIONS_MAX_ROWS_PER_USER)
        }

        return { items: results }
      }

      return applyChanges
        ? runImmediate(db, execute)
        : withSqliteGuard(execute)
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
      return runImmediate(db, () => {
        const repairedIds: string[] = []
        const skippedIds: string[] = []

        const selectStmt = db.prepare(
          `SELECT uid, id, kind, version, value_json, list_id, created_at, updated_at, last_activity_at, deleted_at, change_seq, attempt_id
           FROM todo_records WHERE uid = ? AND id = ? AND deleted_at IS NULL`,
        )
        const seqStmt = db.prepare(
          `INSERT INTO todo_user_seq(uid, last_seq) VALUES (?, 1)
           ON CONFLICT(uid) DO UPDATE SET last_seq = last_seq + 1
           RETURNING last_seq`,
        )
        const updateStmt = db.prepare(
          `UPDATE todo_records
           SET created_at = ?, updated_at = ?, change_seq = ?
           WHERE uid = ? AND id = ? AND deleted_at IS NULL`,
        )

        for (const item of repairs) {
          const recordId = item.id.toLowerCase()
          const row = selectStmt.get(uid, recordId) as unknown as RawTodoRecordRow | undefined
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

          const changed = nextCreatedAt !== origCreatedAt || nextUpdatedAt !== row.updated_at
          if (!changed) {
            skippedIds.push(recordId)
            continue
          }

          const seqRow = seqStmt.get(uid) as { last_seq: number }
          updateStmt.run(nextCreatedAt, nextUpdatedAt, Number(seqRow.last_seq), uid, recordId)
          repairedIds.push(recordId)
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

      const execute = (): CompletedCleanupResult => {
        const candidateRows = db.prepare(SELECT_COMPLETED_CLEANUP_CANDIDATES_SQL).all(uid) as unknown as RawCompletedCleanupCandidateRow[]
        const matched = selectCompletedCleanupMatches(candidateRows, cutoffMs)

        const matchedCount = matched.length
        let deletedCount = 0
        let affectedAttachmentCount = 0
        let cursorVal = 0

        const countAttachmentsForIds = (taskIds: string[]): number => {
          if (taskIds.length === 0)
            return 0
          let total = 0
          try {
            const stmtCache = new Map<number, ReturnType<typeof db.prepare>>()
            for (let i = 0; i < taskIds.length; i += 200) {
              const slice = taskIds.slice(i, i + 200).map(id => id.toLowerCase())
              let stmt = stmtCache.get(slice.length)
              if (!stmt) {
                const placeholders = slice.map(() => '?').join(', ')
                stmt = db.prepare(
                  `SELECT COUNT(*) AS cnt FROM todo_attachments
                   WHERE uid = ? AND task_id IN (${placeholders}) AND status IN ('reserved', 'committed')`,
                )
                stmtCache.set(slice.length, stmt)
              }
              const row = stmt.get(uid, ...slice) as { cnt?: number } | undefined
              total += Number(row?.cnt ?? 0)
            }
          }
          catch (err) {
            if (!isMissingAttachmentsTableError(err))
              throw err
          }
          return total
        }

        if (input.dryRun) {
          affectedAttachmentCount = countAttachmentsForIds(matched.map(item => item.id))
          const seqRow = db.prepare(`SELECT last_seq FROM todo_user_seq WHERE uid = ?`).get(uid) as { last_seq?: number } | undefined
          cursorVal = Number(seqRow?.last_seq ?? 0)
        }
        else {
          const targets = matched.slice(0, input.limit)
          if (targets.length > 0) {
            db.prepare(`INSERT OR IGNORE INTO todo_user_seq (uid, last_seq) VALUES (?, 0)`).run(uid)
            const seqRow = db.prepare(`SELECT last_seq FROM todo_user_seq WHERE uid = ?`).get(uid) as { last_seq?: number } | undefined
            let nextSeq = Number(seqRow?.last_seq ?? 0)
            const deleteStmt = db.prepare(
              `UPDATE todo_records
               SET version = version + 1,
                   value_json = NULL,
                   list_id = NULL,
                   updated_at = ?,
                   deleted_at = ?,
                   change_seq = ?
               WHERE uid = ?
                 AND id = ?
                 AND kind = 'task'
                 AND version = ?
                 AND deleted_at IS NULL
                 AND json_extract(value_json, '$.status') = 'completed'`,
            )
            const deletedIds: string[] = []
            for (const target of targets) {
              const candidateSeq = nextSeq + 1
              const res = deleteStmt.run(nowIso, nowIso, candidateSeq, uid, target.id, target.version)
              if (Number(res.changes ?? 0) > 0) {
                nextSeq = candidateSeq
                deletedIds.push(target.id.toLowerCase())
              }
            }
            deletedCount = deletedIds.length
            if (deletedCount > 0) {
              db.prepare(`UPDATE todo_user_seq SET last_seq = ? WHERE uid = ?`).run(nextSeq, uid)
              cursorVal = nextSeq
              try {
                for (let i = 0; i < deletedIds.length; i += 200) {
                  const slice = deletedIds.slice(i, i + 200)
                  const placeholders = slice.map(() => '?').join(', ')
                  const attRes = db.prepare(
                    `UPDATE todo_attachments
                     SET status = 'deleted', deleted_at = COALESCE(deleted_at, ?), updated_at = ?
                     WHERE uid = ? AND task_id IN (${placeholders}) AND status IN ('reserved', 'committed')`,
                  ).run(nowIso, nowIso, uid, ...slice)
                  affectedAttachmentCount += Number(attRes.changes ?? 0)
                }
              }
              catch (err) {
                if (!isMissingAttachmentsTableError(err))
                  throw err
              }
            }
            else {
              cursorVal = nextSeq
            }
          }
          else {
            const seqRow = db.prepare(`SELECT last_seq FROM todo_user_seq WHERE uid = ?`).get(uid) as { last_seq?: number } | undefined
            cursorVal = Number(seqRow?.last_seq ?? 0)
          }
        }

        const usageRow = db.prepare(SELECT_TODO_USAGE_SUMMARY_SQL).get(uid) as RawTodoUsageSummaryRow | undefined
        return buildCompletedCleanupResult({
          input,
          cutoffIso,
          matchedCount,
          deletedCount,
          affectedAttachmentCount,
          cursor: cursorVal,
          usageRow,
        })
      }

      return input.dryRun
        ? withSqliteGuard(execute)
        : runImmediate(db, execute)
    },

    async ensureAdminUser(input): Promise<void> {
      const existingAdmin = db.prepare(`SELECT id FROM users WHERE bootstrap_key = 'admin'`).get() as { id?: string } | undefined
      const existingMeta = db.prepare(`SELECT value FROM auth_meta WHERE key = 'admin_reset_token'`).get() as { value?: string } | undefined
      const needsSeed = !existingAdmin?.id
      const needsReset = Boolean(input.resetToken && input.resolveResetHash && existingMeta?.value !== input.resetToken)
      if (!needsSeed && !needsReset)
        return

      const initialHash = needsSeed
        ? await input.resolveInitialHash()
        : ''
      const resetHash = needsReset && input.resolveResetHash
        ? await input.resolveResetHash()
        : ''
      const nowMs = input.nowMs ?? Date.now()
      const nowIso = new Date(nowMs).toISOString()
      const adminId = crypto.randomUUID()

      runImmediate(db, () => {
        if (needsSeed) {
          db.prepare(
            `INSERT OR IGNORE INTO users (
               id, username, display_name, password_hash, role, bootstrap_key, created_at, updated_at
             ) VALUES (?, ?, ?, ?, 'admin', 'admin', ?, ?)`,
          ).run(adminId, input.username, '管理员', initialHash, nowIso, nowIso)
        }

        if (needsReset && input.resetToken) {
          const curMeta = db.prepare(`SELECT value FROM auth_meta WHERE key = 'admin_reset_token'`).get() as { value?: string } | undefined
          if (curMeta?.value !== input.resetToken) {
            db.prepare(`UPDATE users SET password_hash = ?, auth_version = auth_version + 1, updated_at = ? WHERE bootstrap_key = 'admin'`)
              .run(resetHash, nowIso)
            db.prepare(
              `INSERT INTO auth_meta (key, value, updated_at)
               VALUES ('admin_reset_token', ?, ?)
               ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
            ).run(input.resetToken, nowIso)
            db.prepare(`DELETE FROM auth_sessions WHERE uid IN (SELECT id FROM users WHERE bootstrap_key = 'admin')`).run()
            db.prepare(`UPDATE oauth_codes SET used_at = ? WHERE used_at IS NULL AND uid IN (SELECT id FROM users WHERE bootstrap_key = 'admin')`).run(nowMs)
            db.prepare(`UPDATE oauth_refresh_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE uid IN (SELECT id FROM users WHERE bootstrap_key = 'admin')`).run(nowMs)
          }
        }
      })
    },

    async findUserByUsername(username: string): Promise<StoredUser | null> {
      const row = db.prepare(
        `SELECT id, username, display_name, password_hash, role, auth_version, disabled_at, created_at, updated_at FROM users WHERE username = ?`,
      ).get(username.toLowerCase()) as unknown as RawUserRow | undefined
      return row
        ? mapUserRow(row)
        : null
    },

    async findUserById(id: string): Promise<StoredUser | null> {
      const row = db.prepare(
        `SELECT id, username, display_name, password_hash, role, auth_version, disabled_at, created_at, updated_at FROM users WHERE id = ?`,
      ).get(id) as unknown as RawUserRow | undefined
      return row
        ? mapUserRow(row)
        : null
    },

    async createUserWithLimit(input) {
      const nowIso = new Date().toISOString()
      const normalized = input.username.trim().toLowerCase()
      return runImmediate(db, () => {
        const existing = db.prepare(`SELECT 1 AS ok FROM users WHERE username = ?`).get(normalized) as { ok?: number } | undefined
        if (existing?.ok)
          return { status: 'username_taken' as const }
        const countRow = db.prepare(`SELECT COUNT(*) AS cnt FROM users`).get() as { cnt: number }
        if (Number(countRow.cnt) >= input.maxUsers)
          return { status: 'user_limit_reached' as const }

        db.prepare(
          `INSERT INTO users (id, username, display_name, password_hash, role, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'member', ?, ?)`,
        ).run(input.id, normalized, input.displayName, input.passwordHash, nowIso, nowIso)

        const row = db.prepare(
          `SELECT id, username, display_name, password_hash, role, auth_version, disabled_at, created_at, updated_at FROM users WHERE id = ?`,
        ).get(input.id) as unknown as RawUserRow
        return {
          status: 'created' as const,
          user: mapUserRow(row),
        }
      })
    },

    async updateUserProfileAndPassword(input): Promise<StoredUser | null> {
      return runImmediate(db, () => {
        if (input.displayName !== undefined)
          db.prepare(`UPDATE users SET display_name = ?, updated_at = ? WHERE id = ?`).run(input.displayName, input.nowIso, input.uid)
        if (input.passwordHash !== undefined)
          db.prepare(`UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?`).run(input.passwordHash, input.nowIso, input.uid)
        if (input.revokeAllAuth) {
          db.prepare(`UPDATE users SET auth_version = auth_version + 1, updated_at = ? WHERE id = ?`).run(input.nowIso, input.uid)
          const preservedHash = input.newSession?.idHash ?? input.keepSessionHash ?? null
          db.prepare(`DELETE FROM auth_sessions WHERE uid = ? AND (? IS NULL OR id_hash != ?)`)
            .run(input.uid, preservedHash, preservedHash)
          if (input.newSession) {
            db.prepare(`INSERT INTO auth_sessions (id_hash, uid, expires_at, created_at) VALUES (?, ?, ?, ?)`)
              .run(input.newSession.idHash, input.newSession.uid, input.newSession.expiresAt, input.newSession.createdAt)
          }
          db.prepare(`UPDATE oauth_codes SET used_at = ? WHERE uid = ? AND used_at IS NULL`)
            .run(input.nowMs, input.uid)
          db.prepare(`UPDATE oauth_refresh_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE uid = ?`)
            .run(input.nowMs, input.uid)
        }
        const row = db.prepare(
          `SELECT id, username, display_name, password_hash, role, auth_version, disabled_at, created_at, updated_at FROM users WHERE id = ?`,
        ).get(input.uid) as unknown as RawUserRow | undefined
        return row
          ? mapUserRow(row)
          : null
      })
    },

    async checkAndConsumeRateLimit(bucket: string, limit: number, windowMs: number, nowMs: number): Promise<boolean> {
      const cutoff = nowMs - windowMs
      const staleRateCutoff = nowMs - 24 * 3600 * 1000
      return runImmediate(db, () => {
        db.prepare(`DELETE FROM auth_rate_limits WHERE bucket IN (SELECT bucket FROM auth_rate_limits WHERE window_start < ? LIMIT 50)`).run(staleRateCutoff)
        const row = db.prepare(
          `INSERT INTO auth_rate_limits (bucket, attempts, window_start)
           VALUES (?, 1, ?)
           ON CONFLICT(bucket) DO UPDATE SET
             attempts = CASE WHEN window_start < ? THEN 1 ELSE attempts + 1 END,
             window_start = CASE WHEN window_start < ? THEN ? ELSE window_start END
           RETURNING attempts`,
        ).get(bucket, nowMs, cutoff, cutoff, nowMs) as { attempts: number }
        return Number(row.attempts) <= limit
      })
    },

    async createAuthSession(session: AuthSessionRecord, expectedAuthVersion?: number): Promise<boolean> {
      return runImmediate(db, () => {
        db.prepare(`DELETE FROM auth_sessions WHERE id_hash IN (SELECT id_hash FROM auth_sessions WHERE expires_at <= ? LIMIT 50)`).run(session.createdAt)
        if (expectedAuthVersion !== undefined) {
          const info = db.prepare(
            `INSERT INTO auth_sessions (id_hash, uid, expires_at, created_at)
             SELECT ?, ?, ?, ?
             WHERE EXISTS (SELECT 1 FROM users WHERE id = ? AND disabled_at IS NULL AND auth_version = ?)`,
          ).run(session.idHash, session.uid, session.expiresAt, session.createdAt, session.uid, expectedAuthVersion)
          return Number(info.changes) > 0
        }
        db.prepare(`INSERT INTO auth_sessions (id_hash, uid, expires_at, created_at) VALUES (?, ?, ?, ?)`)
          .run(session.idHash, session.uid, session.expiresAt, session.createdAt)
        return true
      })
    },

    async getAuthSession(idHash: string, nowMs: number): Promise<AuthSessionRecord | null> {
      const row = db.prepare(
        `SELECT id_hash, uid, expires_at, created_at FROM auth_sessions WHERE id_hash = ? AND expires_at > ?`,
      ).get(idHash, nowMs) as { id_hash: string, uid: string, expires_at: number, created_at: number } | undefined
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
      db.prepare(`DELETE FROM auth_sessions WHERE id_hash = ?`).run(idHash)
    },

    async createAuthorizeTx(tx: OAuthAuthorizeTransaction): Promise<void> {
      runImmediate(db, () => {
        db.prepare(`DELETE FROM oauth_authorize_tx WHERE id IN (SELECT id FROM oauth_authorize_tx WHERE expires_at <= ? LIMIT 50)`).run(tx.createdAt)
        db.prepare(
          `INSERT INTO oauth_authorize_tx (
             id, session_hash, client_id, redirect_uri, resource, scope, state, nonce, code_challenge, prompt, csrf_token, expires_at, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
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
        )
      })
    },

    async consumeAuthorizeTx(txId: string, nowMs: number): Promise<OAuthAuthorizeTransaction | null> {
      return runImmediate(db, () => {
        const row = db.prepare(
          `SELECT id, session_hash, client_id, redirect_uri, resource, scope, state, nonce, code_challenge, prompt, csrf_token, expires_at, created_at
           FROM oauth_authorize_tx WHERE id = ? AND expires_at > ?`,
        ).get(txId, nowMs) as {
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
        db.prepare(`DELETE FROM oauth_authorize_tx WHERE id = ?`).run(txId)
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
      })
    },

    async saveOAuthCode(code: OAuthCodeRecord, expectedAuthVersion?: number): Promise<boolean> {
      return runImmediate(db, () => {
        if (expectedAuthVersion !== undefined) {
          const info = db.prepare(
            `INSERT INTO oauth_codes (
               code_hash, uid, client_id, redirect_uri, resource, scope, code_challenge, nonce, expires_at, used_at, created_at
             )
             SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
             WHERE EXISTS (SELECT 1 FROM users WHERE id = ? AND disabled_at IS NULL AND auth_version = ?)`,
          ).run(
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
            code.uid,
            expectedAuthVersion,
          )
          return Number(info.changes) > 0
        }
        db.prepare(
          `INSERT INTO oauth_codes (
             code_hash, uid, client_id, redirect_uri, resource, scope, code_challenge, nonce, expires_at, used_at, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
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
        )
        return true
      })
    },

    async exchangeOAuthCodeForRefreshToken(input) {
      return runImmediate(db, () => {
        const row = db.prepare(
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
        ).get(
          input.nowMs,
          input.refreshToken.tokenHash,
          input.codeHash,
          input.clientId,
          input.redirectUri,
          input.resource,
          input.expectedChallenge,
          input.nowMs,
        ) as {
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
        if (!row)
          return null

        const userRow = db.prepare(
          `SELECT id, username, display_name, password_hash, role, auth_version, disabled_at, created_at, updated_at
           FROM users WHERE id = ? AND disabled_at IS NULL`,
        ).get(row.uid) as unknown as RawUserRow | undefined
        if (!userRow)
          throw new Error('User disappeared inside exchangeOAuthCodeForRefreshToken')

        db.prepare(
          `INSERT INTO oauth_refresh_tokens (
             token_hash, family_id, uid, client_id, resource, scope, expires_at, revoked_at, replaced_by_hash, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
        ).run(
          input.refreshToken.tokenHash,
          input.refreshToken.familyId,
          row.uid,
          row.client_id,
          row.resource,
          row.scope,
          input.refreshToken.expiresAt,
          input.nowMs,
        )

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
      })
    },

    async saveRefreshToken(record: OAuthRefreshTokenRecord): Promise<void> {
      db.prepare(
        `INSERT INTO oauth_refresh_tokens (
           token_hash, family_id, uid, client_id, resource, scope, expires_at, revoked_at, replaced_by_hash, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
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
      )
    },

    async rotateRefreshToken(input) {
      return runImmediate(db, () => {
        const existing = db.prepare(
          `SELECT token_hash, family_id, uid, client_id, resource, scope, expires_at, revoked_at, replaced_by_hash, created_at
           FROM oauth_refresh_tokens WHERE token_hash = ?`,
        ).get(input.tokenHash) as {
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

        if (!existing)
          return { status: 'invalid' as const }

        if (existing.revoked_at !== null) {
          db.prepare(`UPDATE oauth_refresh_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE family_id = ?`)
            .run(input.nowMs, existing.family_id)
          return { status: 'reused_revoked' as const }
        }

        if (
          existing.client_id !== input.clientId
          || existing.resource !== input.resource
          || Number(existing.expires_at) <= input.nowMs
        ) {
          return { status: 'invalid' as const }
        }

        const userRow = db.prepare(`SELECT auth_version, disabled_at FROM users WHERE id = ?`)
          .get(existing.uid) as { auth_version: number, disabled_at: string | null } | undefined
        if (!userRow || userRow.disabled_at !== null)
          return { status: 'invalid' as const }

        db.prepare(`UPDATE oauth_refresh_tokens SET revoked_at = ?, replaced_by_hash = ? WHERE token_hash = ?`)
          .run(input.nowMs, input.nextRecord.tokenHash, input.tokenHash)

        const nextRow: OAuthRefreshTokenRecord = {
          ...input.nextRecord,
          familyId: existing.family_id,
          uid: existing.uid,
          clientId: existing.client_id,
          resource: existing.resource,
          scope: existing.scope,
        }

        db.prepare(
          `INSERT INTO oauth_refresh_tokens (
             token_hash, family_id, uid, client_id, resource, scope, expires_at, revoked_at, replaced_by_hash, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
        ).run(
          nextRow.tokenHash,
          nextRow.familyId,
          nextRow.uid,
          nextRow.clientId,
          nextRow.resource,
          nextRow.scope,
          nextRow.expiresAt,
          nextRow.createdAt,
        )

        return {
          status: 'rotated' as const,
          authVersion: Number(userRow.auth_version),
          previous: {
            tokenHash: existing.token_hash,
            familyId: existing.family_id,
            uid: existing.uid,
            clientId: existing.client_id,
            resource: existing.resource,
            scope: existing.scope,
            expiresAt: Number(existing.expires_at),
            revokedAt: input.nowMs,
            replacedByHash: input.nextRecord.tokenHash,
            createdAt: Number(existing.created_at),
          },
          next: nextRow,
        }
      })
    },

    async revokeAllUserAuth(uid: string, nowMs: number, keepSessionHash?: string): Promise<void> {
      const nowIso = new Date(nowMs).toISOString()
      runImmediate(db, () => {
        db.prepare(`UPDATE users SET auth_version = auth_version + 1, updated_at = ? WHERE id = ?`)
          .run(nowIso, uid)
        db.prepare(`DELETE FROM auth_sessions WHERE uid = ? AND (? IS NULL OR id_hash != ?)`)
          .run(uid, keepSessionHash ?? null, keepSessionHash ?? null)
        db.prepare(`UPDATE oauth_codes SET used_at = ? WHERE uid = ? AND used_at IS NULL`)
          .run(nowMs, uid)
        db.prepare(`UPDATE oauth_refresh_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE uid = ?`)
          .run(nowMs, uid)
      })
    },

    async checkOrBindIssuer(issuerKey: string, allowSwitch: boolean): Promise<boolean> {
      const nowIso = new Date().toISOString()
      return runImmediate(db, () => {
        db.prepare(`INSERT OR IGNORE INTO auth_meta (key, value, updated_at) VALUES ('bound_issuer', ?, ?)`).run(issuerKey, nowIso)
        const row = db.prepare(`SELECT value FROM auth_meta WHERE key = 'bound_issuer'`).get() as { value?: string } | undefined
        if (!row?.value || row.value === issuerKey)
          return true
        if (!allowSwitch)
          return false
        db.prepare(`UPDATE auth_meta SET value = ?, updated_at = ? WHERE key = 'bound_issuer'`).run(issuerKey, nowIso)
        return true
      })
    },

    async listUserIntegrations(uid: string): Promise<StoredIntegration[]> {
      return withSqliteIntegrationGuard(() => {
        const rows = db.prepare(
          `SELECT uid, provider, enabled, config_json, secret_ciphertext, last_pushed_at, last_error, updated_at
           FROM user_integrations
           WHERE uid = ?
           ORDER BY provider ASC`,
        ).all(uid) as unknown as RawIntegrationRow[]
        return rows.map(mapIntegrationRow)
      })
    },

    async getUserIntegration(uid: string, provider: string): Promise<StoredIntegration | null> {
      return withSqliteIntegrationGuard(() => {
        const row = db.prepare(
          `SELECT uid, provider, enabled, config_json, secret_ciphertext, last_pushed_at, last_error, updated_at
           FROM user_integrations
           WHERE uid = ? AND provider = ?`,
        ).get(uid, provider) as unknown as RawIntegrationRow | undefined
        return row
          ? mapIntegrationRow(row)
          : null
      })
    },

    async upsertUserIntegration(record: StoredIntegration): Promise<void> {
      withSqliteIntegrationGuard(() => {
        db.prepare(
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
        ).run(
          record.uid,
          record.provider,
          record.enabled ? 1 : 0,
          record.configJson,
          record.secretCiphertext,
          record.lastPushedAt,
          record.lastError,
          record.updatedAt,
        )
      })
    },

    async deleteUserIntegration(uid: string, provider: string): Promise<void> {
      withSqliteIntegrationGuard(() => {
        db.prepare(`DELETE FROM user_integrations WHERE uid = ? AND provider = ?`).run(uid, provider)
      })
    },

    async updateIntegrationPushStatus(
      uid: string,
      provider: string,
      status: { lastPushedAt?: string | null, lastError: string | null, updatedAt: string },
    ): Promise<void> {
      withSqliteIntegrationGuard(() => {
        if (status.lastPushedAt === undefined) {
          db.prepare(
            `UPDATE user_integrations
             SET last_error = ?, updated_at = ?
             WHERE uid = ? AND provider = ?`,
          ).run(status.lastError, status.updatedAt, uid, provider)
        }
        else {
          db.prepare(
            `UPDATE user_integrations
             SET last_pushed_at = ?, last_error = ?, updated_at = ?
             WHERE uid = ? AND provider = ?`,
          ).run(status.lastPushedAt, status.lastError, status.updatedAt, uid, provider)
        }
      })
    },

    async getMicrosoftConnection(uid: string): Promise<StoredMicrosoftConnection | null> {
      return withSqliteGuard(() => {
        const row = db.prepare(
          `SELECT uid, encrypted_refresh_token, include_completed, list_id_mapping_json, connected_at, last_synced_at, last_sync_summary_json, updated_at
           FROM ms_todo_connections WHERE uid = ?`,
        ).get(uid) as unknown as RawMicrosoftConnectionRow | undefined
        return row
          ? mapMicrosoftConnectionRow(row)
          : null
      })
    },

    async upsertMicrosoftConnection(conn: StoredMicrosoftConnection): Promise<void> {
      runImmediate(db, () => {
        db.prepare(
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
        ).run(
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
      })
    },

    async updateMicrosoftConnectionIfConnected(
      conn: StoredMicrosoftConnection,
      expectedConnectedAt: string | null,
    ): Promise<boolean> {
      return runImmediate(db, () => {
        const res = db.prepare(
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
        ).run(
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
        return Number(res.changes ?? 0) > 0
      })
    },

    async completeMicrosoftOAuthConnection(
      completionStateHash: string,
      conn: StoredMicrosoftConnection,
      nowMs: number,
    ): Promise<boolean> {
      return runImmediate(db, () => {
        const deleted = db.prepare(
          `DELETE FROM ms_todo_oauth_states
           WHERE state_hash = ? AND uid = ? AND expires_at > ?`,
        ).run(completionStateHash, conn.uid, nowMs)
        if (Number(deleted.changes ?? 0) === 0)
          return false
        db.prepare(
          `INSERT INTO ms_todo_connections (
             uid, encrypted_refresh_token, include_completed, list_id_mapping_json, connected_at, last_synced_at, last_sync_summary_json, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(uid) DO UPDATE SET
             encrypted_refresh_token = excluded.encrypted_refresh_token,
             include_completed = excluded.include_completed,
             list_id_mapping_json = ms_todo_connections.list_id_mapping_json,
             connected_at = COALESCE(ms_todo_connections.connected_at, excluded.connected_at),
             last_synced_at = COALESCE(ms_todo_connections.last_synced_at, excluded.last_synced_at),
             last_sync_summary_json = COALESCE(ms_todo_connections.last_sync_summary_json, excluded.last_sync_summary_json),
             updated_at = excluded.updated_at`,
        ).run(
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
        return true
      })
    },

    async deleteMicrosoftConnection(uid: string): Promise<void> {
      runImmediate(db, () => {
        db.prepare(`DELETE FROM ms_todo_oauth_states WHERE uid = ?`).run(uid)
        db.prepare(`DELETE FROM ms_todo_connections WHERE uid = ?`).run(uid)
      })
    },

    async saveMicrosoftOAuthState(state: StoredMicrosoftOAuthState): Promise<void> {
      runImmediate(db, () => {
        db.prepare(`DELETE FROM ms_todo_oauth_states WHERE expires_at <= ?`).run(state.createdAt)
        db.prepare(
          `INSERT INTO ms_todo_oauth_states (
             state_hash, uid, code_verifier, return_to, include_completed, auto_sync, expires_at, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          state.stateHash,
          state.uid,
          state.codeVerifier,
          state.returnTo,
          state.includeCompleted ? 1 : 0,
          state.autoSync ? 1 : 0,
          state.expiresAt,
          state.createdAt,
        )
      })
    },

    async consumeMicrosoftOAuthState(stateHash: string, nowMs: number): Promise<StoredMicrosoftOAuthState | null> {
      return runImmediate(db, () => {
        db.prepare(`DELETE FROM ms_todo_oauth_states WHERE expires_at <= ?`).run(nowMs)
        const row = db.prepare(
          `SELECT state_hash, uid, code_verifier, return_to, include_completed, auto_sync, expires_at, created_at
           FROM ms_todo_oauth_states WHERE state_hash = ? AND expires_at > ?`,
        ).get(stateHash, nowMs) as unknown as RawMicrosoftOAuthStateRow | undefined
        if (!row)
          return null
        db.prepare(`DELETE FROM ms_todo_oauth_states WHERE state_hash = ?`).run(stateHash)
        db.prepare(
          `INSERT OR REPLACE INTO ms_todo_oauth_states (
             state_hash, uid, code_verifier, return_to, include_completed, auto_sync, expires_at, created_at
           ) VALUES (?, ?, '', NULL, ?, ?, ?, ?)`,
        ).run(
          `${MICROSOFT_COMPLETION_LEASE_PREFIX}${stateHash}`,
          row.uid,
          row.include_completed ? 1 : 0,
          row.auto_sync ? 1 : 0,
          nowMs + MICROSOFT_COMPLETION_LEASE_TTL_MS,
          nowMs,
        )
        return mapMicrosoftOAuthStateRow(row)
      })
    },

    async getAttachmentUsage(uid: string, nowIso = new Date().toISOString()): Promise<AttachmentUsageSummary> {
      return runImmediate(db, () => {
        expireSqlitePendingAttachments(db, uid, nowIso)
        const row = db.prepare(
          `SELECT
             COALESCE(SUM(CASE WHEN status = 'committed' OR (status IN ('deleted', 'expired') AND cos_deleted_at IS NULL) THEN size_bytes ELSE 0 END), 0) AS used_bytes,
             COALESCE(SUM(CASE WHEN status = 'reserved' THEN size_bytes ELSE 0 END), 0) AS reserved_bytes
           FROM todo_attachments
           WHERE uid = ? AND (status IN ('committed', 'reserved') OR (status IN ('deleted', 'expired') AND cos_deleted_at IS NULL))`,
        ).get(uid) as { used_bytes: number, reserved_bytes: number } | undefined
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
      return runImmediate(db, () => {
        expireSqlitePendingAttachments(db, uid, nowIso)
        const taskId = input.taskId.toLowerCase()
        const mutationId = input.mutationId.toLowerCase()

        const existingByMutation = db.prepare(
          `SELECT * FROM todo_attachments WHERE uid = ? AND mutation_id = ?`,
        ).get(uid, mutationId) as unknown as RawAttachmentRow | undefined
        if (existingByMutation) {
          const mapped = mapAttachmentRow(existingByMutation)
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

        const taskRow = db.prepare(
          `SELECT * FROM todo_records WHERE uid = ? AND id = ?`,
        ).get(uid, taskId) as unknown as RawTodoRecordRow | undefined
        if (!taskRow || taskRow.kind !== 'task' || taskRow.deleted_at !== null)
          return { status: 'conflict', error: 'task_not_found' }

        const countRow = db.prepare(
          `SELECT COUNT(*) AS cnt FROM todo_attachments WHERE uid = ? AND task_id = ? AND status IN ('reserved', 'committed')`,
        ).get(uid, taskId) as { cnt: number } | undefined
        if (Number(countRow?.cnt ?? 0) >= MAX_ATTACHMENTS_PER_TASK)
          return { status: 'conflict', error: 'attachment_limit_exceeded' }

        const usageRow = db.prepare(
          `SELECT COALESCE(SUM(size_bytes), 0) AS total_bytes FROM todo_attachments
           WHERE uid = ? AND (status IN ('reserved', 'committed') OR (status IN ('deleted', 'expired') AND cos_deleted_at IS NULL))`,
        ).get(uid) as { total_bytes: number } | undefined
        const currentTotal = Number(usageRow?.total_bytes ?? 0)
        if (currentTotal + input.sizeBytes > quotaLimitBytes)
          return { status: 'conflict', error: 'quota_exceeded' }

        db.prepare(
          `DELETE FROM todo_attachments
           WHERE uid = ? AND id = ? AND status = 'expired' AND cos_deleted_at IS NOT NULL AND mutation_id != ?`,
        ).run(uid, input.id, mutationId)

        db.prepare(
          `INSERT INTO todo_attachments (
             uid, id, task_id, mutation_id, status, name, content_type, size_bytes, sha256,
             width, height, object_key, staging_key, reservation_expires_at, created_at, committed_at, deleted_at, cos_deleted_at, updated_at
           ) VALUES (?, ?, ?, ?, 'reserved', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?)`,
        ).run(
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
        )

        const inserted = db.prepare(
          `SELECT * FROM todo_attachments WHERE uid = ? AND id = ?`,
        ).get(uid, input.id) as unknown as RawAttachmentRow
        return {
          status: 'reserved',
          attachment: mapAttachmentRow(inserted),
          deduped: false,
        }
      })
    },

    async getAttachment(uid: string, attachmentId: string): Promise<StoredAttachmentRecord | null> {
      return withSqliteGuard(() => {
        const row = db.prepare(
          `SELECT a.*, CASE WHEN r.id IS NULL OR r.deleted_at IS NOT NULL THEN 1 ELSE 0 END AS task_deleted
           FROM todo_attachments a
           LEFT JOIN todo_records r ON r.uid = a.uid AND r.id = a.task_id
           WHERE a.uid = ? AND a.id = ?`,
        ).get(uid, attachmentId) as unknown as RawAttachmentRow | undefined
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
      return runImmediate(db, () => {
        const taskId = taskIdRaw.toLowerCase()
        const mutationId = mutationIdRaw.toLowerCase()
        const existingRow = db.prepare(
          `SELECT * FROM todo_attachments WHERE uid = ? AND id = ?`,
        ).get(uid, attachmentId) as unknown as RawAttachmentRow | undefined
        if (!existingRow)
          return { status: 'conflict', error: 'not_found' }

        const attachment = mapAttachmentRow(existingRow)
        if (attachment.taskId !== taskId)
          return { status: 'conflict', error: 'not_found' }
        if (attachment.mutationId !== mutationId)
          return { status: 'conflict', error: 'mutation_reused' }

        const taskRow = db.prepare(
          `SELECT * FROM todo_records WHERE uid = ? AND id = ?`,
        ).get(uid, taskId) as unknown as RawTodoRecordRow | undefined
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
          db.prepare(
            `UPDATE todo_attachments SET status = 'expired', updated_at = ? WHERE uid = ? AND id = ? AND status = 'reserved'`,
          ).run(nowIso, uid, attachmentId)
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

        const transition = db.prepare(
          `UPDATE todo_attachments
           SET status = 'committed', width = ?, height = ?, committed_at = ?, updated_at = ?
           WHERE uid = ? AND id = ? AND status = 'reserved'
             AND (reservation_expires_at IS NULL OR reservation_expires_at > ?)`,
        ).run(nextWidth, nextHeight, nowIso, nowIso, uid, attachmentId, nowIso)
        if (Number(transition.changes) !== 1)
          return { status: 'conflict', error: 'reservation_expired' }

        db.prepare(
          `INSERT INTO todo_user_seq(uid, last_seq) VALUES (?, 1)
           ON CONFLICT(uid) DO UPDATE SET last_seq = last_seq + 1`,
        ).run(uid)
        if (options?.preserveTaskUpdatedAt) {
          db.prepare(
            `UPDATE todo_records
             SET version = version + 1,
                 value_json = ?,
                 change_seq = (SELECT last_seq FROM todo_user_seq WHERE uid = ?)
             WHERE uid = ? AND id = ? AND deleted_at IS NULL`,
          ).run(updatedValue.serializedJson, uid, uid, taskId)
        }
        else {
          db.prepare(
            `UPDATE todo_records
             SET version = version + 1,
                 value_json = ?,
                 last_activity_at = NULL,
                 updated_at = ?,
                 change_seq = (SELECT last_seq FROM todo_user_seq WHERE uid = ?)
             WHERE uid = ? AND id = ? AND deleted_at IS NULL`,
          ).run(updatedValue.serializedJson, nowIso, uid, uid, taskId)
        }

        const updatedTask = db.prepare(
          `SELECT * FROM todo_records WHERE uid = ? AND id = ?`,
        ).get(uid, taskId) as unknown as RawTodoRecordRow
        return {
          status: 'ok',
          attachment: committedMeta,
          record: mapTodoRow(updatedTask),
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
      return runImmediate(db, () => {
        const taskId = taskIdRaw.toLowerCase()
        const taskRow = db.prepare(
          `SELECT * FROM todo_records WHERE uid = ? AND id = ?`,
        ).get(uid, taskId) as unknown as RawTodoRecordRow | undefined
        if (!taskRow || taskRow.kind !== 'task' || taskRow.deleted_at !== null || !taskRow.value_json)
          return { status: 'conflict', error: 'task_not_found' }

        const existingAttRow = db.prepare(
          `SELECT * FROM todo_attachments WHERE uid = ? AND id = ? AND task_id = ?`,
        ).get(uid, attachmentId, taskId) as unknown as RawAttachmentRow | undefined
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

        if (existingAtt.status === 'reserved') {
          db.prepare(
            `UPDATE todo_attachments
             SET status = 'expired', updated_at = ?
             WHERE uid = ? AND id = ? AND status = 'reserved'`,
          ).run(nowIso, uid, attachmentId)
        }
        else {
          db.prepare(
            `UPDATE todo_attachments
             SET status = 'deleted', deleted_at = ?, updated_at = ?
             WHERE uid = ? AND id = ?`,
          ).run(nowIso, nowIso, uid, attachmentId)
        }

        const hasInRecord = Array.isArray(parsedValue.attachments)
          && parsedValue.attachments.some(item => item && typeof item === 'object' && (item as { id?: unknown }).id === attachmentId)

        let nextTask = taskRow
        if (hasInRecord) {
          db.prepare(
            `INSERT INTO todo_user_seq(uid, last_seq) VALUES (?, 1)
             ON CONFLICT(uid) DO UPDATE SET last_seq = last_seq + 1`,
          ).run(uid)
          db.prepare(
            `UPDATE todo_records
             SET version = version + 1,
                 value_json = ?,
                 last_activity_at = NULL,
                 updated_at = ?,
                 change_seq = (SELECT last_seq FROM todo_user_seq WHERE uid = ?)
             WHERE uid = ? AND id = ? AND deleted_at IS NULL`,
          ).run(updatedValue.serializedJson, nowIso, uid, uid, taskId)
          nextTask = db.prepare(
            `SELECT * FROM todo_records WHERE uid = ? AND id = ?`,
          ).get(uid, taskId) as unknown as RawTodoRecordRow
        }

        return {
          status: 'ok',
          record: mapTodoRow(nextTask),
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
      return runImmediate(db, () => {
        const taskId = taskIdRaw.toLowerCase()
        const normalizedMutationId = mutationId.toLowerCase()
        const row = db.prepare(
          `UPDATE todo_attachments
           SET status = 'expired', updated_at = ?
           WHERE uid = ? AND id = ? AND task_id = ? AND status = 'reserved' AND mutation_id = ?
           RETURNING object_key`,
        ).get(nowIso, uid, attachmentId, taskId, normalizedMutationId) as { object_key: string } | undefined
        return row
          ? { released: true, objectKey: row.object_key }
          : { released: false, objectKey: null }
      })
    },

    async markTaskAttachmentsDeleted(uid: string, taskIdRaw: string, nowIso = new Date().toISOString()): Promise<PendingCosDeleteItem[]> {
      try {
        return runImmediate(db, () => {
          const taskId = taskIdRaw.toLowerCase()
          const rows = db.prepare(
            `SELECT id, object_key, staging_key FROM todo_attachments
             WHERE uid = ? AND task_id = ?
               AND (status IN ('reserved', 'committed') OR (status IN ('deleted', 'expired') AND cos_deleted_at IS NULL))`,
          ).all(uid, taskId) as Array<{ id: string, object_key: string, staging_key: string | null }>
          if (rows.length === 0)
            return []
          db.prepare(
            `UPDATE todo_attachments
             SET status = 'deleted', deleted_at = ?, updated_at = ?
             WHERE uid = ? AND task_id = ? AND status IN ('reserved', 'committed')`,
          ).run(nowIso, nowIso, uid, taskId)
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
        if (/no such table:\s*todo_attachments/i.test(msg))
          return []
        throw error
      }
    },

    async listPendingCosDeletes(uid: string, limit = 10, nowIso = new Date().toISOString()): Promise<PendingCosDeleteItem[]> {
      return runImmediate(db, () => {
        expireSqlitePendingAttachments(db, uid, nowIso)
        const safeLimit = Math.max(1, Math.min(50, limit))
        const rows = db.prepare(
          `SELECT id, object_key, staging_key FROM todo_attachments
           WHERE uid = ? AND status IN ('deleted', 'expired') AND cos_deleted_at IS NULL
           ORDER BY updated_at ASC
           LIMIT ?`,
        ).all(uid, safeLimit) as Array<{ id: string, object_key: string, staging_key: string | null }>
        return rows.map(r => ({
          id: r.id,
          objectKey: r.object_key,
          stagingKey: r.staging_key ?? null,
        }))
      })
    },

    async markAttachmentCosDeleted(uid: string, attachmentId: string, nowIso = new Date().toISOString()): Promise<void> {
      runImmediate(db, () => {
        db.prepare(
          `UPDATE todo_attachments
           SET cos_deleted_at = ?, updated_at = ?
           WHERE uid = ? AND id = ? AND status IN ('deleted', 'expired')`,
        ).run(nowIso, nowIso, uid, attachmentId)
      })
    },
  }
}

function expireSqlitePendingAttachments(db: DatabaseSync, uid: string, nowIso: string): void {
  db.prepare(
    `UPDATE todo_attachments
     SET status = 'expired', updated_at = ?
     WHERE uid = ? AND status = 'reserved' AND reservation_expires_at IS NOT NULL AND reservation_expires_at <= ?`,
  ).run(nowIso, uid, nowIso)
}

interface RawIntegrationRow {
  uid: string
  provider: string
  enabled: number
  config_json: string
  secret_ciphertext: string | null
  last_pushed_at: string | null
  last_error: string | null
  updated_at: string
}

function mapIntegrationRow(row: RawIntegrationRow): StoredIntegration {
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

function withSqliteIntegrationGuard<T>(fn: () => T): T {
  try {
    return withSqliteGuard(fn)
  }
  catch (error) {
    const msg = error instanceof Error
      ? error.message
      : String(error)
    if (/no such table:\s*user_integrations/i.test(msg))
      throw new IntegrationStorageNotReadyError()
    throw error
  }
}
