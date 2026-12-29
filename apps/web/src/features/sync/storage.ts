import type { PartitionMeta, QueuedMutation, TodoRecord, TodoTaskValue } from './types'
import { optimisticActivity } from './task-activity'

const DB_NAME = 'yunlefun-todo-v1'
const DB_VERSION = 2

export interface DroppedMutationReconciliation {
  deleteRecordId?: string
  upsertRecord?: TodoRecord
  resetCursor?: boolean
  cancelDependents?: boolean
  cancelTargetRecordEdits?: boolean
}

export interface EnqueueCreateOnlyResult {
  created: boolean
  mutation: QueuedMutation | null
  record: TodoRecord | null
}

export interface StorageBatchItem {
  mutation: QueuedMutation
  optimisticRecord: TodoRecord
  createOnly?: boolean
  requireActiveListId?: string
  requireEmptyList?: boolean
  buildValue?: (persisted: TodoRecord | null) => TodoRecord['value'] | undefined
}

export interface SyncPageApplyResult {
  pulledCount: number
  hasSkippedPending: boolean
  meta: PartitionMeta
}

export interface TodoStorage {
  getRecord?: (uid: string, id: string) => Promise<TodoRecord | null>
  listRecords: (uid: string) => Promise<TodoRecord[]>
  putRecords: (uid: string, records: TodoRecord[]) => Promise<void>
  applySyncPage?: (
    uid: string,
    pageRecords: TodoRecord[],
    candidateCursor: string,
    hasSkippedPriorPages: boolean,
    syncedAtMs: number,
  ) => Promise<SyncPageApplyResult>
  deleteRecord: (uid: string, id: string) => Promise<void>
  listMutations: (uid: string) => Promise<QueuedMutation[]>
  putMutation: (mutation: QueuedMutation) => Promise<void>
  enqueueCreateOnlyMutation: (
    mutation: QueuedMutation,
    optimisticRecord: TodoRecord,
    options?: { localOnly?: boolean },
  ) => Promise<EnqueueCreateOnlyResult>
  enqueueMutationBatch?: (
    uid: string,
    items: StorageBatchItem[],
    options?: { localOnly?: boolean },
  ) => Promise<EnqueueCreateOnlyResult[]>
  deleteMutation: (uid: string, mutationId: string) => Promise<void>
  confirmMutation: (
    uid: string,
    mutationId: string,
    confirmedRecord: TodoRecord,
  ) => Promise<void>
  resolveDroppedMutation: (
    uid: string,
    mutationId: string,
    reconciliation: DroppedMutationReconciliation,
  ) => Promise<void>
  getMeta: (uid: string) => Promise<PartitionMeta>
  putMeta: (meta: PartitionMeta) => Promise<void>
}

interface StoredRecordRow extends TodoRecord {
  uid: string
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function stripUid(row: TodoRecord & { uid?: string }): TodoRecord {
  const { uid: _uid, ...record } = cloneJson(row)
  return record
}

function stripUidShallow(row: StoredRecordRow): TodoRecord {
  const { uid: _uid, ...record } = row
  return record
}

function requestPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'))
  })
}

function transactionPromise(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'))
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'))
  })
}

/**
 * Create an IndexedDB-backed TodoStorage partitioned strictly by user UID.
 */
export function createIndexedDbStorage(dbName: string = DB_NAME): TodoStorage {
  let dbPromise: Promise<IDBDatabase> | null = null

  function openDb(): Promise<IDBDatabase> {
    if (!dbPromise) {
      dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(dbName, DB_VERSION)
        request.onupgradeneeded = () => {
          const db = request.result
          if (!db.objectStoreNames.contains('records')) {
            const records = db.createObjectStore('records', {
              keyPath: ['uid', 'id'],
            })
            records.createIndex('by_uid', 'uid', { unique: false })
          }
          const mutations = db.objectStoreNames.contains('mutations')
            ? request.transaction!.objectStore('mutations')
            : db.createObjectStore('mutations', {
                keyPath: ['uid', 'mutationId'],
              })
          if (!mutations.indexNames.contains('by_uid'))
            mutations.createIndex('by_uid', 'uid', { unique: false })
          if (!mutations.indexNames.contains('by_uid_id'))
            mutations.createIndex('by_uid_id', ['uid', 'id'], { unique: false })
          if (!mutations.indexNames.contains('by_uid_createdAt'))
            mutations.createIndex('by_uid_createdAt', ['uid', 'createdAt'], { unique: false })
          if (!db.objectStoreNames.contains('meta'))
            db.createObjectStore('meta', { keyPath: 'uid' })
        }
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error ?? new Error('Failed to open IndexedDB'))
      }).catch((error) => {
        dbPromise = null
        throw error
      })
    }
    return dbPromise
  }

  return {
    async getRecord(uid, id) {
      const db = await openDb()
      const tx = db.transaction('records', 'readonly')
      const row = (await requestPromise(tx.objectStore('records').get([uid, id]))) as StoredRecordRow | undefined
      return row
        ? stripUidShallow(row)
        : null
    },

    async listRecords(uid) {
      const db = await openDb()
      const tx = db.transaction('records', 'readonly')
      const index = tx.objectStore('records').index('by_uid')
      const rows = (await requestPromise(index.getAll(uid))) as StoredRecordRow[]
      return rows.map(row => stripUidShallow(row))
    },

    async putRecords(uid, records) {
      if (!records.length)
        return
      const db = await openDb()
      const tx = db.transaction('records', 'readwrite')
      const store = tx.objectStore('records')
      for (const record of records) {
        store.put({
          ...cloneJson(record),
          uid,
        })
      }
      await transactionPromise(tx)
    },

    async applySyncPage(uid, pageRecords, candidateCursor, hasSkippedPriorPages, syncedAtMs) {
      const db = await openDb()
      const tx = db.transaction(['records', 'mutations', 'meta'], 'readwrite')
      const recordsStore = tx.objectStore('records')
      const mutationsStore = tx.objectStore('mutations')
      const metaStore = tx.objectStore('meta')

      const currentMutations = (await requestPromise(mutationsStore.index('by_uid').getAll(uid))) as QueuedMutation[]
      const pendingIds = new Set(currentMutations.map(m => m.id))

      let pulledCount = 0
      let hasSkippedPending = false
      for (const record of pageRecords) {
        if (pendingIds.has(record.id)) {
          hasSkippedPending = true
          continue
        }
        const existing = (await requestPromise(recordsStore.get([uid, record.id]))) as StoredRecordRow | undefined
        if (existing && existing.version > record.version)
          continue
        recordsStore.put({
          ...cloneJson(record),
          uid,
        })
        pulledCount += 1
      }

      const existingMeta = (await requestPromise(metaStore.get(uid))) as PartitionMeta | undefined
      const baseCursor = existingMeta?.cursor ?? '0'
      const parseCursor = (cursor: string): bigint => {
        try {
          return /^\d+$/.test(cursor)
            ? BigInt(cursor)
            : 0n
        }
        catch {
          return 0n
        }
      }
      const nextCursor = (!hasSkippedPriorPages && !hasSkippedPending && parseCursor(candidateCursor) > parseCursor(baseCursor))
        ? candidateCursor
        : baseCursor
      const nextMeta: PartitionMeta = {
        uid,
        cursor: nextCursor,
        lastSyncedAt: syncedAtMs,
      }
      metaStore.put(nextMeta)
      await transactionPromise(tx)
      return {
        pulledCount,
        hasSkippedPending,
        meta: nextMeta,
      }
    },

    async deleteRecord(uid, id) {
      const db = await openDb()
      const tx = db.transaction('records', 'readwrite')
      tx.objectStore('records').delete([uid, id])
      await transactionPromise(tx)
    },

    async listMutations(uid) {
      const db = await openDb()
      const tx = db.transaction('mutations', 'readonly')
      const index = tx.objectStore('mutations').index('by_uid')
      const rows = (await requestPromise(index.getAll(uid))) as QueuedMutation[]
      return rows.sort((a, b) => a.createdAt - b.createdAt)
    },

    async putMutation(mutation) {
      const db = await openDb()
      const tx = db.transaction('mutations', 'readwrite')
      tx.objectStore('mutations').put(cloneJson(mutation))
      await transactionPromise(tx)
    },

    async enqueueCreateOnlyMutation(mutation, optimisticRecord, options) {
      const db = await openDb()
      const tx = db.transaction(['records', 'mutations'], 'readwrite')
      const recordsStore = tx.objectStore('records')
      const mutationsStore = tx.objectStore('mutations')

      const existingRecord = (await requestPromise(recordsStore.get([mutation.uid, optimisticRecord.id]))) as StoredRecordRow | undefined
      if (existingRecord) {
        await transactionPromise(tx)
        return { created: false, mutation: null, record: null }
      }

      const existingMutationKey = await requestPromise(
        mutationsStore.index('by_uid_id').getKey([mutation.uid, optimisticRecord.id]),
      )
      if (existingMutationKey !== undefined) {
        await transactionPromise(tx)
        return { created: false, mutation: null, record: null }
      }

      const maxCursor = await requestPromise(
        mutationsStore
          .index('by_uid_createdAt')
          .openKeyCursor(IDBKeyRange.bound([mutation.uid, -Infinity], [mutation.uid, Infinity]), 'prev'),
      )
      const maxCreatedAt = maxCursor && Array.isArray(maxCursor.key) && typeof maxCursor.key[1] === 'number'
        ? maxCursor.key[1]
        : 0
      const nextMutation: QueuedMutation = {
        ...cloneJson(mutation),
        createdAt: Math.max(mutation.createdAt, maxCreatedAt + 1),
      }
      const nextRecord = cloneJson(optimisticRecord)

      if (!options?.localOnly)
        mutationsStore.put(nextMutation)

      recordsStore.put({
        ...nextRecord,
        uid: mutation.uid,
      })

      await transactionPromise(tx)
      return {
        created: true,
        mutation: nextMutation,
        record: nextRecord,
      }
    },

    async enqueueMutationBatch(uid, items, options) {
      if (!items.length)
        return []
      const db = await openDb()
      const tx = db.transaction(['records', 'mutations'], 'readwrite')
      const recordsStore = tx.objectStore('records')
      const mutationsStore = tx.objectStore('mutations')

      try {
        const maxCursor = await requestPromise(
          mutationsStore
            .index('by_uid_createdAt')
            .openKeyCursor(IDBKeyRange.bound([uid, -Infinity], [uid, Infinity]), 'prev'),
        )
        let nextCreatedAt = maxCursor && Array.isArray(maxCursor.key) && typeof maxCursor.key[1] === 'number'
          ? maxCursor.key[1]
          : 0

        const skippedMutationIds = new Set<string>()
        const batchWrittenIds = new Set<string>()
        const results: EnqueueCreateOnlyResult[] = []

        for (const item of items) {
          if (item.mutation.dependsOnMutationId && skippedMutationIds.has(item.mutation.dependsOnMutationId)) {
            skippedMutationIds.add(item.mutation.mutationId)
            results.push({ created: false, mutation: null, record: null })
            continue
          }

          if (item.createOnly) {
            const existingRecord = batchWrittenIds.has(item.optimisticRecord.id)
              || Boolean(await requestPromise(recordsStore.get([uid, item.optimisticRecord.id])))
            if (existingRecord) {
              skippedMutationIds.add(item.mutation.mutationId)
              results.push({ created: false, mutation: null, record: null })
              continue
            }
            const existingMutationKey = await requestPromise(
              mutationsStore.index('by_uid_id').getKey([uid, item.optimisticRecord.id]),
            )
            if (existingMutationKey !== undefined) {
              skippedMutationIds.add(item.mutation.mutationId)
              results.push({ created: false, mutation: null, record: null })
              continue
            }

            nextCreatedAt = Math.max(item.mutation.createdAt, nextCreatedAt + 1)
            const nextMutation: QueuedMutation = {
              ...cloneJson(item.mutation),
              createdAt: nextCreatedAt,
            }
            const nextRecord = cloneJson(item.optimisticRecord)
            if (!options?.localOnly)
              mutationsStore.put(nextMutation)
            recordsStore.put({
              ...nextRecord,
              uid,
            })
            batchWrittenIds.add(nextRecord.id)
            results.push({ created: true, mutation: nextMutation, record: nextRecord })
            continue
          }

          if (item.requireActiveListId) {
            const listRow = (await requestPromise(recordsStore.get([
              uid,
              item.requireActiveListId.toLowerCase(),
            ]))) as StoredRecordRow | undefined
            if (!listRow || listRow.kind !== 'list' || listRow.deletedAt !== null) {
              skippedMutationIds.add(item.mutation.mutationId)
              results.push({ created: false, mutation: null, record: null })
              continue
            }
          }

          if (item.requireEmptyList) {
            const targetListId = item.optimisticRecord.id.toLowerCase()
            const allUidRows = (await requestPromise(recordsStore.index('by_uid').getAll(uid))) as StoredRecordRow[]
            const hasActiveMember = allUidRows.some(
              row => row.kind === 'task'
                && row.deletedAt === null
                && row.value !== null
                && typeof (row.value as TodoTaskValue).listId === 'string'
                && (row.value as TodoTaskValue).listId!.toLowerCase() === targetListId,
            )
            if (hasActiveMember) {
              skippedMutationIds.add(item.mutation.mutationId)
              results.push({ created: false, mutation: null, record: null })
              continue
            }
          }

          const persistedRow = (await requestPromise(recordsStore.get([uid, item.optimisticRecord.id]))) as StoredRecordRow | undefined
          const persisted = persistedRow
            ? stripUidShallow(persistedRow)
            : null
          const effectiveVersion = persisted && persisted.version > item.mutation.version
            ? persisted.version
            : item.mutation.version
          const resolvedValue = item.buildValue
            ? item.buildValue(persisted
                ? cloneJson(persisted)
                : null)
            : item.mutation.value
          if (resolvedValue === undefined) {
            skippedMutationIds.add(item.mutation.mutationId)
            results.push({ created: false, mutation: null, record: null })
            continue
          }

          nextCreatedAt = Math.max(item.mutation.createdAt, nextCreatedAt + 1)
          const nextMutation: QueuedMutation = {
            ...cloneJson(item.mutation),
            version: effectiveVersion,
            value: resolvedValue
              ? cloneJson(resolvedValue)
              : null,
            createdAt: nextCreatedAt,
          }
          const nextRecord: TodoRecord = {
            ...cloneJson(item.optimisticRecord),
            version: options?.localOnly
              ? effectiveVersion + 1
              : effectiveVersion,
            value: nextMutation.value,
            ...optimisticActivity(persisted, nextMutation.value, item.optimisticRecord.updatedAt),
            createdAt: effectiveVersion === 0
              ? (item.optimisticRecord.createdAt ?? item.optimisticRecord.updatedAt)
              : (persisted?.createdAt ?? null),
            deletedAt: nextMutation.value === null
              ? item.optimisticRecord.updatedAt
              : null,
          }
          if (!options?.localOnly)
            mutationsStore.put(nextMutation)
          recordsStore.put({
            ...nextRecord,
            uid,
          })
          batchWrittenIds.add(nextRecord.id)
          results.push({ created: true, mutation: nextMutation, record: nextRecord })
        }

        await transactionPromise(tx)
        return results
      }
      catch (error) {
        try {
          tx.abort()
        }
        catch {
          // Ignore if transaction already aborted/finished
        }
        throw error
      }
    },

    async deleteMutation(uid, mutationId) {
      const db = await openDb()
      const tx = db.transaction('mutations', 'readwrite')
      tx.objectStore('mutations').delete([uid, mutationId])
      await transactionPromise(tx)
    },

    async confirmMutation(uid, mutationId, confirmedRecord) {
      const db = await openDb()
      const tx = db.transaction(['mutations', 'records'], 'readwrite')
      const mutationsStore = tx.objectStore('mutations')
      const recordsStore = tx.objectStore('records')
      mutationsStore.delete([uid, mutationId])
      const allMutations = (await requestPromise(mutationsStore.index('by_uid').getAll(uid))) as QueuedMutation[]
      const followups = allMutations.filter(m => m.mutationId !== mutationId && m.id === confirmedRecord.id)
      for (const next of followups) {
        next.version = confirmedRecord.version
        mutationsStore.put({
          ...cloneJson(next),
          uid,
        })
      }
      if (!followups.length) {
        recordsStore.put({
          ...cloneJson(confirmedRecord),
          uid,
        })
      }
      await transactionPromise(tx)
    },

    async resolveDroppedMutation(uid, mutationId, reconciliation) {
      const db = await openDb()
      const tx = db.transaction(['mutations', 'records', 'meta'], 'readwrite')
      const mutationsStore = tx.objectStore('mutations')
      const recordsStore = tx.objectStore('records')
      mutationsStore.delete([uid, mutationId])
      if (reconciliation.deleteRecordId)
        recordsStore.delete([uid, reconciliation.deleteRecordId])
      if (reconciliation.upsertRecord) {
        recordsStore.put({
          ...cloneJson(reconciliation.upsertRecord),
          uid,
        })
      }
      let needsCursorReset = Boolean(reconciliation.resetCursor)
      const protectedUpsertId = reconciliation.upsertRecord?.id
      if (reconciliation.cancelDependents) {
        const allMutations = (await requestPromise(mutationsStore.index('by_uid').getAll(uid))) as QueuedMutation[]
        const droppedMutationIds = new Set<string>([mutationId])
        const cancelledRecordIds = new Set<string>(
          reconciliation.deleteRecordId
            ? [reconciliation.deleteRecordId]
            : [],
        )
        const cancelEditsForIds = new Set<string>(
          reconciliation.cancelTargetRecordEdits && protectedUpsertId
            ? [protectedUpsertId]
            : [],
        )
        let changed = true
        while (changed) {
          changed = false
          for (const candidate of allMutations) {
            if (droppedMutationIds.has(candidate.mutationId))
              continue
            const dependsOnDropped = Boolean(
              candidate.dependsOnMutationId && droppedMutationIds.has(candidate.dependsOnMutationId),
            )
            const targetsCancelledRecord = cancelledRecordIds.has(candidate.id)
              || cancelEditsForIds.has(candidate.id)
            if (dependsOnDropped || targetsCancelledRecord) {
              droppedMutationIds.add(candidate.mutationId)
              if (candidate.version === 0 && !cancelEditsForIds.has(candidate.id))
                cancelledRecordIds.add(candidate.id)
              else
                needsCursorReset = true
              changed = true
            }
          }
        }
        for (const droppedId of droppedMutationIds) {
          if (droppedId !== mutationId)
            mutationsStore.delete([uid, droppedId])
        }
        for (const recId of cancelledRecordIds) {
          if (recId === reconciliation.deleteRecordId || recId === protectedUpsertId)
            continue
          const depRecord = (await requestPromise(recordsStore.get([uid, recId]))) as StoredRecordRow | undefined
          if (depRecord && depRecord.version === 0)
            recordsStore.delete([uid, recId])
        }
        if (cancelledRecordIds.size > 0)
          needsCursorReset = true
      }
      if (needsCursorReset)
        tx.objectStore('meta').put({ uid, cursor: '0', lastSyncedAt: null })
      await transactionPromise(tx)
    },

    async getMeta(uid) {
      const db = await openDb()
      const tx = db.transaction('meta', 'readonly')
      const found = (await requestPromise(tx.objectStore('meta').get(uid))) as PartitionMeta | undefined
      return found ?? { uid, cursor: '0', lastSyncedAt: null }
    },

    async putMeta(meta) {
      const db = await openDb()
      const tx = db.transaction('meta', 'readwrite')
      tx.objectStore('meta').put(cloneJson(meta))
      await transactionPromise(tx)
    },
  }
}

/**
 * Create an in-memory TodoStorage for unit tests or environments without IndexedDB.
 */
export function createMemoryStorage(): TodoStorage {
  const recordsByUid = new Map<string, Map<string, TodoRecord>>()
  const mutationsByUid = new Map<string, Map<string, QueuedMutation>>()
  const metaByUid = new Map<string, PartitionMeta>()

  function getRecordMap(uid: string): Map<string, TodoRecord> {
    let map = recordsByUid.get(uid)
    if (!map) {
      map = new Map()
      recordsByUid.set(uid, map)
    }
    return map
  }

  function getMutationMap(uid: string): Map<string, QueuedMutation> {
    let map = mutationsByUid.get(uid)
    if (!map) {
      map = new Map()
      mutationsByUid.set(uid, map)
    }
    return map
  }

  return {
    async getRecord(uid, id) {
      const found = recordsByUid.get(uid)?.get(id)
      return found
        ? stripUid(found)
        : null
    },

    async listRecords(uid) {
      return [
        ...(recordsByUid.get(uid)?.values() ?? []),
      ].map(r => stripUid(r))
    },

    async putRecords(uid, records) {
      const map = getRecordMap(uid)
      for (const record of records)
        map.set(record.id, stripUid(record))
    },

    async deleteRecord(uid, id) {
      recordsByUid.get(uid)?.delete(id)
    },

    async listMutations(uid) {
      return [
        ...(mutationsByUid.get(uid)?.values() ?? []),
      ]
        .map(m => cloneJson(m))
        .sort((a, b) => a.createdAt - b.createdAt)
    },

    async putMutation(mutation) {
      getMutationMap(mutation.uid).set(mutation.mutationId, cloneJson(mutation))
    },

    async enqueueCreateOnlyMutation(mutation, optimisticRecord, options) {
      const recordMap = getRecordMap(mutation.uid)
      const mutationMap = getMutationMap(mutation.uid)
      if (recordMap.has(optimisticRecord.id))
        return { created: false, mutation: null, record: null }

      let maxCreatedAt = 0
      for (const existing of mutationMap.values()) {
        if (existing.id === optimisticRecord.id)
          return { created: false, mutation: null, record: null }
        if (existing.createdAt > maxCreatedAt)
          maxCreatedAt = existing.createdAt
      }

      const nextMutation: QueuedMutation = {
        ...cloneJson(mutation),
        createdAt: Math.max(mutation.createdAt, maxCreatedAt + 1),
      }
      const nextRecord = cloneJson(optimisticRecord)

      if (!options?.localOnly)
        mutationMap.set(nextMutation.mutationId, nextMutation)
      recordMap.set(nextRecord.id, stripUid(nextRecord))

      return {
        created: true,
        mutation: nextMutation,
        record: nextRecord,
      }
    },

    async enqueueMutationBatch(uid, items, options) {
      if (!items.length)
        return []
      const recordMap = getRecordMap(uid)
      const mutationMap = getMutationMap(uid)
      const stagedRecords = new Map(recordMap)
      const stagedMutations = new Map(mutationMap)
      let nextCreatedAt = 0
      for (const existing of stagedMutations.values()) {
        if (existing.createdAt > nextCreatedAt)
          nextCreatedAt = existing.createdAt
      }

      const skippedMutationIds = new Set<string>()
      const results: EnqueueCreateOnlyResult[] = []

      for (const item of items) {
        if (item.mutation.dependsOnMutationId && skippedMutationIds.has(item.mutation.dependsOnMutationId)) {
          skippedMutationIds.add(item.mutation.mutationId)
          results.push({ created: false, mutation: null, record: null })
          continue
        }

        if (item.createOnly) {
          if (stagedRecords.has(item.optimisticRecord.id)) {
            skippedMutationIds.add(item.mutation.mutationId)
            results.push({ created: false, mutation: null, record: null })
            continue
          }
          let pendingSameId = false
          for (const existing of stagedMutations.values()) {
            if (existing.id === item.optimisticRecord.id) {
              pendingSameId = true
              break
            }
          }
          if (pendingSameId) {
            skippedMutationIds.add(item.mutation.mutationId)
            results.push({ created: false, mutation: null, record: null })
            continue
          }

          nextCreatedAt = Math.max(item.mutation.createdAt, nextCreatedAt + 1)
          const nextMutation: QueuedMutation = {
            ...cloneJson(item.mutation),
            createdAt: nextCreatedAt,
          }
          const nextRecord = cloneJson(item.optimisticRecord)
          if (!options?.localOnly)
            stagedMutations.set(nextMutation.mutationId, nextMutation)
          stagedRecords.set(nextRecord.id, stripUid(nextRecord))
          results.push({ created: true, mutation: nextMutation, record: nextRecord })
          continue
        }

        if (item.requireActiveListId) {
          const listRec = stagedRecords.get(item.requireActiveListId.toLowerCase())
          if (!listRec || listRec.kind !== 'list' || listRec.deletedAt !== null) {
            skippedMutationIds.add(item.mutation.mutationId)
            results.push({ created: false, mutation: null, record: null })
            continue
          }
        }

        if (item.requireEmptyList) {
          const targetListId = item.optimisticRecord.id.toLowerCase()
          let hasActiveMember = false
          for (const rec of stagedRecords.values()) {
            if (
              rec.kind === 'task'
              && rec.deletedAt === null
              && rec.value !== null
              && typeof (rec.value as TodoTaskValue).listId === 'string'
              && (rec.value as TodoTaskValue).listId!.toLowerCase() === targetListId
            ) {
              hasActiveMember = true
              break
            }
          }
          if (hasActiveMember) {
            skippedMutationIds.add(item.mutation.mutationId)
            results.push({ created: false, mutation: null, record: null })
            continue
          }
        }

        const persisted = stagedRecords.get(item.optimisticRecord.id) ?? null
        const effectiveVersion = persisted && persisted.version > item.mutation.version
          ? persisted.version
          : item.mutation.version
        const resolvedValue = item.buildValue
          ? item.buildValue(persisted
              ? stripUid(persisted)
              : null)
          : item.mutation.value
        if (resolvedValue === undefined) {
          skippedMutationIds.add(item.mutation.mutationId)
          results.push({ created: false, mutation: null, record: null })
          continue
        }

        nextCreatedAt = Math.max(item.mutation.createdAt, nextCreatedAt + 1)
        const nextMutation: QueuedMutation = {
          ...cloneJson(item.mutation),
          version: effectiveVersion,
          value: resolvedValue
            ? cloneJson(resolvedValue)
            : null,
          createdAt: nextCreatedAt,
        }
        const nextRecord: TodoRecord = {
          ...cloneJson(item.optimisticRecord),
          version: options?.localOnly
            ? effectiveVersion + 1
            : effectiveVersion,
          value: nextMutation.value,
          ...optimisticActivity(persisted, nextMutation.value, item.optimisticRecord.updatedAt),
          createdAt: effectiveVersion === 0
            ? (item.optimisticRecord.createdAt ?? item.optimisticRecord.updatedAt)
            : (persisted?.createdAt ?? null),
          deletedAt: nextMutation.value === null
            ? item.optimisticRecord.updatedAt
            : null,
        }
        if (!options?.localOnly)
          stagedMutations.set(nextMutation.mutationId, nextMutation)
        stagedRecords.set(nextRecord.id, stripUid(nextRecord))
        results.push({ created: true, mutation: nextMutation, record: nextRecord })
      }

      // Commit staged entries only after all builders succeed without throwing.
      recordMap.clear()
      for (const [k, v] of stagedRecords.entries())
        recordMap.set(k, v)
      mutationMap.clear()
      for (const [k, v] of stagedMutations.entries())
        mutationMap.set(k, v)

      return results
    },

    async deleteMutation(uid, mutationId) {
      mutationsByUid.get(uid)?.delete(mutationId)
    },

    async confirmMutation(uid, mutationId, confirmedRecord) {
      const mutations = getMutationMap(uid)
      mutations.delete(mutationId)
      const followups = [
        ...mutations.values(),
      ].filter(m => m.id === confirmedRecord.id)
      for (const next of followups) {
        next.version = confirmedRecord.version
        mutations.set(next.mutationId, {
          ...cloneJson(next),
          uid,
        })
      }
      if (!followups.length)
        getRecordMap(uid).set(confirmedRecord.id, stripUid(confirmedRecord))
    },

    async resolveDroppedMutation(uid, mutationId, reconciliation) {
      const mutations = mutationsByUid.get(uid)
      const records = recordsByUid.get(uid)
      mutations?.delete(mutationId)
      if (reconciliation.deleteRecordId)
        records?.delete(reconciliation.deleteRecordId)
      if (reconciliation.upsertRecord)
        getRecordMap(uid).set(reconciliation.upsertRecord.id, stripUid(reconciliation.upsertRecord))
      let needsCursorReset = Boolean(reconciliation.resetCursor)
      const protectedUpsertId = reconciliation.upsertRecord?.id
      if (reconciliation.cancelDependents && mutations) {
        const droppedMutationIds = new Set<string>([mutationId])
        const cancelledRecordIds = new Set<string>(
          reconciliation.deleteRecordId
            ? [reconciliation.deleteRecordId]
            : [],
        )
        const cancelEditsForIds = new Set<string>(
          reconciliation.cancelTargetRecordEdits && protectedUpsertId
            ? [protectedUpsertId]
            : [],
        )
        let changed = true
        while (changed) {
          changed = false
          for (const candidate of mutations.values()) {
            if (droppedMutationIds.has(candidate.mutationId))
              continue
            const dependsOnDropped = Boolean(
              candidate.dependsOnMutationId && droppedMutationIds.has(candidate.dependsOnMutationId),
            )
            const targetsCancelledRecord = cancelledRecordIds.has(candidate.id)
              || cancelEditsForIds.has(candidate.id)
            if (dependsOnDropped || targetsCancelledRecord) {
              droppedMutationIds.add(candidate.mutationId)
              if (candidate.version === 0 && !cancelEditsForIds.has(candidate.id))
                cancelledRecordIds.add(candidate.id)
              else
                needsCursorReset = true
              changed = true
            }
          }
        }
        for (const droppedId of droppedMutationIds) {
          if (droppedId !== mutationId)
            mutations.delete(droppedId)
        }
        for (const recId of cancelledRecordIds) {
          if (recId === reconciliation.deleteRecordId || recId === protectedUpsertId)
            continue
          const depRecord = records?.get(recId)
          if (depRecord && depRecord.version === 0)
            records?.delete(recId)
        }
        if (cancelledRecordIds.size > 0)
          needsCursorReset = true
      }
      if (needsCursorReset)
        metaByUid.set(uid, { uid, cursor: '0', lastSyncedAt: null })
    },

    async getMeta(uid) {
      return cloneJson(metaByUid.get(uid) ?? { uid, cursor: '0', lastSyncedAt: null })
    },

    async putMeta(meta) {
      metaByUid.set(meta.uid, cloneJson(meta))
    },
  }
}

/**
 * Resolve IndexedDB storage in browsers with a safe in-memory fallback.
 */
export function createDefaultStorage(dbName: string = DB_NAME): TodoStorage {
  if (typeof indexedDB !== 'undefined')
    return createIndexedDbStorage(dbName)
  return createMemoryStorage()
}
