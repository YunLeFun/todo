import type { D1DatabaseLike, D1PreparedStatementLike } from '../storage/d1-store.js'
import { DatabaseSync } from 'node:sqlite'
import { initNodeSqliteSchema } from '../storage/node-sqlite-store.js'

class SqliteD1Statement implements D1PreparedStatementLike<SqliteD1Statement> {
  private values: unknown[] = []

  constructor(
    private readonly db: DatabaseSync,
    private readonly sql: string,
  ) {}

  bind(...values: unknown[]): SqliteD1Statement {
    const clone = new SqliteD1Statement(this.db, this.sql)
    clone.values = values
    return clone
  }

  async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
    const stmt = this.db.prepare(this.sql)
    const row = stmt.get(...(this.values as Array<string | number | bigint | Uint8Array | null>)) as Record<string, unknown> | undefined
    if (!row)
      return null
    if (colName)
      return (row[colName] as T) ?? null
    return row as T
  }

  async all<T = Record<string, unknown>>(): Promise<{ results: T[] }> {
    const stmt = this.db.prepare(this.sql)
    const upper = this.sql.trimStart().toUpperCase()
    const rows = stmt.all(...(this.values as Array<string | number | bigint | Uint8Array | null>)) as T[]
    if (rows.length === 0 && (upper.startsWith('INSERT') || upper.startsWith('UPDATE') || upper.startsWith('DELETE')) && !upper.includes('RETURNING'))
      return { results: [] }
    return { results: rows }
  }

  async run(): Promise<{ success: boolean, meta?: { changes?: number } }> {
    const stmt = this.db.prepare(this.sql)
    const info = stmt.run(...(this.values as Array<string | number | bigint | Uint8Array | null>))
    return {
      success: true,
      meta: {
        changes: Number(info.changes),
      },
    }
  }

  executeInBatch(): { results: Array<Record<string, unknown>>, meta: { changes: number } } {
    const stmt = this.db.prepare(this.sql)
    const upper = this.sql.trimStart().toUpperCase()
    if (upper.startsWith('SELECT') || upper.includes('RETURNING')) {
      const rows = stmt.all(...(this.values as Array<string | number | bigint | Uint8Array | null>)) as Array<Record<string, unknown>>
      return {
        results: rows,
        meta: { changes: rows.length },
      }
    }
    const info = stmt.run(...(this.values as Array<string | number | bigint | Uint8Array | null>))
    return {
      results: [],
      meta: {
        changes: Number(info.changes),
      },
    }
  }
}

export function createD1TestDatabase(migrationSql: string): { db: DatabaseSync, d1: D1DatabaseLike<SqliteD1Statement> } {
  const db = new DatabaseSync(':memory:')
  initNodeSqliteSchema(db, migrationSql)

  const d1: D1DatabaseLike<SqliteD1Statement> = {
    prepare(query: string) {
      return new SqliteD1Statement(db, query)
    },
    async batch<T = Record<string, unknown>>(statements: SqliteD1Statement[]) {
      db.exec('BEGIN IMMEDIATE')
      try {
        const out = statements.map((stmt) => {
          const res = stmt.executeInBatch()
          return {
            results: res.results as T[],
            meta: res.meta,
          }
        })
        db.exec('COMMIT')
        return out
      }
      catch (error) {
        try {
          db.exec('ROLLBACK')
        }
        catch {
          // Ignore rollback error
        }
        throw error
      }
    },
  }

  return { db, d1 }
}
