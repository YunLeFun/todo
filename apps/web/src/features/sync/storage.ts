import type { PartitionMeta, QueuedMutation, TodoRecord } from './types'

const DB_NAME = 'yunlefun-todo-v1'
const DB_VERSION = 1

export interface DroppedMutationReconciliation {
  deleteRecordId?: string
  upsertRecord?: TodoRecord
  resetCursor?: boolean
}

export interface TodoStorage {
  getRecord?: (uid: string, id: string) => Promise<TodoRecord | null>
  listRecords: (uid: string) => Promise<TodoRecord[]>
  putRecords: (uid: string, records: TodoRecord[]) => Promise<void>
  deleteRecord: (uid: string, id: string) => Promise<void>
  listMutations: (uid: string) => Promise<QueuedMutation[]>
  putMutation: (mutation: QueuedMutation) => Promise<void>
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
export function createIndexedDbStorage(): TodoStorage {
  let dbPromise: Promise<IDBDatabase> | null = null

  function openDb(): Promise<IDBDatabase> {
    if (!dbPromise) {
      dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, DB_VERSION)
        request.onupgradeneeded = () => {
          const db = request.result
          if (!db.objectStoreNames.contains('records')) {
            const records = db.createObjectStore('records', {
              keyPath: ['uid', 'id'],
            })
            records.createIndex('by_uid', 'uid', { unique: false })
          }
          if (!db.objectStoreNames.contains('mutations')) {
            const mutations = db.createObjectStore('mutations', {
              keyPath: ['uid', 'mutationId'],
            })
            mutations.createIndex('by_uid', 'uid', { unique: false })
          }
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
      tx.objectStore('mutations').delete([uid, mutationId])
      if (reconciliation.deleteRecordId)
        tx.objectStore('records').delete([uid, reconciliation.deleteRecordId])
      if (reconciliation.upsertRecord) {
        tx.objectStore('records').put({
          ...cloneJson(reconciliation.upsertRecord),
          uid,
        })
      }
      if (reconciliation.resetCursor)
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
      mutationsByUid.get(uid)?.delete(mutationId)
      if (reconciliation.deleteRecordId)
        recordsByUid.get(uid)?.delete(reconciliation.deleteRecordId)
      if (reconciliation.upsertRecord)
        getRecordMap(uid).set(reconciliation.upsertRecord.id, stripUid(reconciliation.upsertRecord))
      if (reconciliation.resetCursor)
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
export function createDefaultStorage(): TodoStorage {
  if (typeof indexedDB !== 'undefined')
    return createIndexedDbStorage()
  return createMemoryStorage()
}
