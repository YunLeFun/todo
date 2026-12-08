#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const rootDir = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const migrationsDir = path.join(rootDir, 'apps', 'server', 'migrations', 'postgres')
const serverPkgPath = path.join(rootDir, 'apps', 'server', 'package.json')

function parseArgs(argv) {
  const args = {
    dryRun: false,
    track: false,
    baseline: false,
    only: '',
    url: '',
    ca: '',
  }

  for (let i = 2; i < argv.length; i += 1) {
    const flag = argv[i]
    if (flag === '--')
      continue
    if (flag === '--dry-run')
      args.dryRun = true
    else if (flag === '--track')
      args.track = true
    else if (flag === '--baseline')
      args.baseline = true
    else if (flag === '--only' && argv[i + 1])
      args.only = argv[++i].trim()
    else if (flag === '--url' && argv[i + 1])
      args.url = argv[++i].trim()
    else if (flag === '--ca' && argv[i + 1])
      args.ca = argv[++i].trim()
    else if (flag === '--help' || flag === '-h')
      printHelpAndExit(0)
    else
      throw new Error(`未知参数: ${flag}`)
  }

  return args
}

function printHelpAndExit(code) {
  console.log(`Usage: node scripts/migrate-postgres.mjs [options]

Options:
  --dry-run             List ordered migrations (or pending migrations if DB URL is set) without applying
  --only <filename>     Select a single migration file (e.g. 20261208170000_todo_entitlements_limit.sql)
  --track               Record and skip applied files in todo_sync.schema_migrations
  --baseline            Record selected migrations in todo_sync.schema_migrations without executing SQL
  --url <dsn>           PostgreSQL connection URL (defaults to TODO_SYNC_DATABASE_URL / DATABASE_URL)
  --ca <path-or-pem>    CA certificate file path or PEM string (defaults to TODO_SYNC_DATABASE_CA / DATABASE_CA)
`)
  process.exit(code)
}

function resolveCaCertificate(rawCa) {
  const trimmed = String(rawCa || '').trim()
  if (!trimmed)
    return undefined
  if (trimmed.includes('BEGIN CERTIFICATE'))
    return trimmed.replace(/\\n/g, '\n')
  if (existsSync(trimmed))
    return readFileSync(trimmed, 'utf8')
  throw new Error(`找不到 CA 证书文件: ${trimmed}`)
}

function sanitizeDbTarget(connectionString) {
  try {
    const parsed = new URL(connectionString)
    return {
      host: parsed.hostname || 'unknown',
      port: parsed.port || '5432',
      database: parsed.pathname.replace(/^\/+/, '') || 'postgres',
      user: parsed.username || 'unknown',
    }
  }
  catch {
    return {
      host: 'unknown',
      port: 'unknown',
      database: 'unknown',
      user: 'unknown',
    }
  }
}

function discoverMigrations(onlyFilter) {
  const files = readdirSync(migrationsDir)
    .filter(name => /^\d+_.*\.sql$/.test(name))
    .sort()

  if (!onlyFilter)
    return files

  const matched = files.filter(name => name === onlyFilter || name.replace(/\.sql$/, '') === onlyFilter)
  if (matched.length === 0)
    throw new Error(`未找到匹配的迁移文件: ${onlyFilter}`)
  return matched
}

function loadPgPoolConstructor() {
  const require = createRequire(serverPkgPath)
  const { Pool } = require('pg')
  return Pool
}

async function hasTodoSyncSchema(pool) {
  const res = await pool.query('select 1 from pg_namespace where nspname = \'todo_sync\'')
  return res.rows.length > 0
}

async function ensureMigrationsTable(pool) {
  await pool.query(`
    create table if not exists todo_sync.schema_migrations (
      filename text primary key,
      applied_at timestamptz not null default now()
    )
  `)
}

async function loadAppliedMigrations(pool) {
  const tableRes = await pool.query(
    'select 1 from pg_tables where schemaname = \'todo_sync\' and tablename = \'schema_migrations\'',
  )
  if (tableRes.rows.length === 0)
    return new Set()
  const rowsRes = await pool.query('select filename from todo_sync.schema_migrations order by filename')
  return new Set(rowsRes.rows.map(row => String(row.filename)))
}

async function main() {
  const args = parseArgs(process.argv)
  const files = discoverMigrations(args.only)
  const databaseUrl = (args.url || process.env.TODO_SYNC_DATABASE_URL || process.env.DATABASE_URL || '').trim()
  const caCert = resolveCaCertificate(args.ca || process.env.TODO_SYNC_DATABASE_CA || process.env.DATABASE_CA || '')

  if (!databaseUrl) {
    if (!args.dryRun)
      throw new Error('缺少数据库连接串，请设置 TODO_SYNC_DATABASE_URL / DATABASE_URL 或通过 --url 传入（若仅查看清单请加 --dry-run）')

    console.log(JSON.stringify({
      mode: 'dry-run (no database connection)',
      tracking: args.track || args.baseline,
      migrationsDir,
      files,
    }, null, 2))
    return
  }

  const target = sanitizeDbTarget(databaseUrl)
  const Pool = loadPgPoolConstructor()
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 1,
    connectionTimeoutMillis: 10_000,
    application_name: 'yunlefun-todo-migrate',
    ...(caCert
      ? {
          ssl: {
            ca: caCert,
            rejectUnauthorized: true,
          },
        }
      : {}),
  })

  try {
    const schemaExists = await hasTodoSyncSchema(pool)
    const applied = (args.track || args.baseline) && schemaExists
      ? await loadAppliedMigrations(pool)
      : new Set()
    const pending = files.filter(file => !applied.has(file))

    if (args.dryRun) {
      console.log(JSON.stringify({
        mode: 'dry-run',
        target,
        tracking: args.track || args.baseline,
        alreadyApplied: [...applied],
        pending,
      }, null, 2))
      return
    }

    if (args.baseline) {
      if (!schemaExists)
        throw new Error('todo_sync schema 不存在，无法执行 --baseline')
      await ensureMigrationsTable(pool)
      for (const file of pending) {
        await pool.query(
          'insert into todo_sync.schema_migrations (filename) values ($1) on conflict (filename) do nothing',
          [file],
        )
      }
      console.log(JSON.stringify({
        mode: 'baseline',
        target,
        recorded: pending,
      }, null, 2))
      return
    }

    const executed = []
    for (const file of pending) {
      const sql = readFileSync(path.join(migrationsDir, file), 'utf8')
      await pool.query(sql)
      executed.push(file)
      if (args.track) {
        await ensureMigrationsTable(pool)
        await pool.query(
          'insert into todo_sync.schema_migrations (filename) values ($1) on conflict (filename) do nothing',
          [file],
        )
      }
    }

    console.log(JSON.stringify({
      mode: 'apply',
      target,
      tracking: args.track,
      executed,
      skipped: files.filter(file => applied.has(file)),
    }, null, 2))
  }
  finally {
    await pool.end()
  }
}

main().catch((error) => {
  console.error(error instanceof Error
    ? error.message
    : String(error))
  process.exit(1)
})
