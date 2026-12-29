import type { AuthStore, TodoStore } from './todo/store.js'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { serve } from '@hono/node-server'
import { createServerApp, resolveAttachmentClient } from './app.js'
import { resolveServerConfig } from './config.js'
import { createSimulationServer } from './simulation-control.js'
import { createNodeSqliteStore, initNodeSqliteSchema } from './storage/node-sqlite-store.js'
import { createPostgresTodoStore } from './storage/postgres-store.js'
import { todoSimulation } from './todo-simulation.js'

const MIME_TYPES = new Map<string, string>([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'application/javascript; charset=utf-8'],
  ['.mjs', 'application/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.webmanifest', 'application/manifest+json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.ico', 'image/x-icon'],
  ['.woff2', 'font/woff2'],
  ['.txt', 'text/plain; charset=utf-8'],
])

function resolveStaticContentType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase()
  return MIME_TYPES.get(ext) ?? 'application/octet-stream'
}

function buildSpaCsp(
  authOrigin: string,
  apiOrigin: string,
  publicOrigin: string,
  extraConnectOrigins: string[] = [],
): string {
  const connectSources = [
    ...new Set([
      '\'self\'',
      authOrigin,
      apiOrigin,
      'https://login.microsoftonline.com',
      'https://graph.microsoft.com',
      ...extraConnectOrigins,
    ]),
  ]
  const parts = [
    'default-src \'self\'',
    'base-uri \'self\'',
    'object-src \'none\'',
    'frame-ancestors \'none\'',
    'form-action \'none\'',
    'script-src \'self\'',
    'style-src \'self\' \'unsafe-inline\'',
    'font-src \'self\' data:',
    'img-src \'self\' data: blob: https:',
    `connect-src ${connectSources.join(' ')}`,
    'worker-src \'self\'',
    'manifest-src \'self\'',
  ]
  if (publicOrigin.startsWith('https://'))
    parts.push('upgrade-insecure-requests')
  return parts.join('; ')
}

export interface NodeServerHandle {
  url: string
  port: number
  close: () => Promise<void>
}

function readDefaultMigrationSql(): string {
  const dirCandidates = [
    fileURLToPath(new URL('../migrations', import.meta.url).href),
    path.resolve(process.cwd(), 'apps/server/migrations'),
    path.resolve(process.cwd(), 'migrations'),
  ]
  for (const dir of dirCandidates) {
    if (!existsSync(dir) || !statSync(dir).isDirectory())
      continue
    const files = readdirSync(dir)
      .filter(name => /^\d+_.*\.sql$/.test(name))
      .sort()
    if (files.length > 0)
      return files.map(file => readFileSync(path.join(dir, file), 'utf8')).join('\n\n')
  }
  throw new Error('Could not locate SQL migrations directory')
}

/**
 * Start the standalone Node HTTP + SQLite server (with optional static SPA hosting for Docker All-in-One).
 */
export async function startNodeServer(env: Record<string, string | undefined> = process.env): Promise<NodeServerHandle> {
  const config = resolveServerConfig(env)
  const port = Number.parseInt(env.PORT || '8787', 10) || 8787
  const hostname = (env.TODO_SYNC_BIND || env.HOST || '0.0.0.0').trim()
  const sqlitePath = (env.SQLITE_PATH || './data/todo.sqlite').trim()
  const staticDirRaw = (env.STATIC_DIR || '').trim()
  const staticDir = staticDirRaw
    ? path.resolve(staticDirRaw)
    : null

  const cosClient = resolveAttachmentClient({ config })
  let control: ReturnType<typeof createSimulationServer> | undefined
  let store: TodoStore & Partial<AuthStore>
  let closeStore: () => Promise<void>

  if (config.databaseUrl) {
    const pgStore = createPostgresTodoStore({
      connectionString: config.databaseUrl,
      sslCa: config.databaseCa || undefined,
    })
    store = pgStore
    if (env.NODE_ENV === 'production' && config.authMode === 'external'
      && config.externalAuthIssuer === 'https://auth.yunle.fun/api/auth' && config.todoResource === 'https://todo-api.yunle.fun') {
      control = createSimulationServer('todo', todoSimulation(pgStore, cosClient))
    }
    closeStore = () => pgStore.close()
  }
  else {
    if (sqlitePath !== ':memory:')
      mkdirSync(path.dirname(path.resolve(sqlitePath)), { recursive: true })

    const db = new DatabaseSync(sqlitePath)
    initNodeSqliteSchema(db, readDefaultMigrationSql())
    store = createNodeSqliteStore(db)
    closeStore = async () => {
      db.close()
    }
  }

  const issuerKey = `${config.authMode}:${config.authMode === 'external'
    ? config.externalAuthIssuer
    : config.authOrigin}`
  if (store.checkOrBindIssuer) {
    let issuerBound = false
    try {
      issuerBound = await store.checkOrBindIssuer(issuerKey, config.allowIssuerSwitch)
    }
    catch (error) {
      await closeStore().catch(() => undefined)
      throw error
    }
    if (!issuerBound) {
      await closeStore().catch(() => undefined)
      throw new Error(`Database is already bound to a different issuer (expected match for ${issuerKey}); set ALLOW_ISSUER_SWITCH=true only after intentional migration.`)
    }
  }

  const shutdownController = new AbortController()
  const app = createServerApp({
    config,
    store,
    cosClient,
    serveRuntimeConfig: Boolean(staticDir),
    shutdownSignal: shutdownController.signal,
  })

  if (staticDir && existsSync(staticDir)) {
    const indexPath = path.join(staticDir, 'index.html')
    const cosConnectOrigins = config.attachmentsEnabled
      ? [
          `https://${(config.attachmentCosPublicHost || `${config.attachmentCosBucket}.cos.${config.attachmentCosRegion}.myqcloud.com`).toLowerCase()}`,
        ]
      : []
    const csp = buildSpaCsp(config.authOrigin, config.publicOrigin, config.publicOrigin, cosConnectOrigins)

    app.get('*', async (c, next) => {
      const reqPath = c.req.path
      const normalizedReqPath = reqPath.length > 1
        ? reqPath.replace(/\/+$/, '')
        : reqPath
      if (
        normalizedReqPath.startsWith('/api/')
        || normalizedReqPath.startsWith('/.well-known/oauth-')
        || normalizedReqPath.startsWith('/v1/')
        || normalizedReqPath.startsWith('/internal/')
        || normalizedReqPath === '/health'
        || normalizedReqPath === '/healthz'
        || normalizedReqPath === '/openapi.json'
        || normalizedReqPath === '/docs'
        || normalizedReqPath === '/runtime-config.json'
      ) {
        return next()
      }

      const safeRelPath = reqPath.replace(/^\/+/, '')
      const resolvedFile = safeRelPath
        ? path.resolve(staticDir, safeRelPath)
        : indexPath
      const insideStatic = resolvedFile === staticDir || resolvedFile.startsWith(`${staticDir}${path.sep}`)
      let targetFile: string | null = null
      if (insideStatic && existsSync(resolvedFile) && statSync(resolvedFile).isFile())
        targetFile = resolvedFile
      else if (!path.extname(reqPath) && existsSync(indexPath))
        targetFile = indexPath

      if (!targetFile)
        return c.text('Not Found', 404)

      const content = readFileSync(targetFile)
      const isHtml = targetFile.endsWith('.html')
      const cacheControl = reqPath.startsWith('/assets/')
        ? 'public, max-age=31536000, immutable'
        : reqPath === '/sw.js' || reqPath === '/manifest.webmanifest'
          ? 'public, max-age=0, must-revalidate'
          : reqPath.startsWith('/auth/callback') || reqPath.startsWith('/import/microsoft/callback') || normalizedReqPath === '/join' || normalizedReqPath.startsWith('/join/') || isHtml
            ? 'no-store'
            : 'public, max-age=3600'

      c.header('Content-Type', resolveStaticContentType(targetFile))
      c.header('Cache-Control', cacheControl)
      if (normalizedReqPath === '/join' || normalizedReqPath.startsWith('/join/'))
        c.header('X-Robots-Tag', 'noindex, nofollow, noarchive')
      c.header('X-Content-Type-Options', 'nosniff')
      c.header('X-Frame-Options', 'DENY')
      c.header('Referrer-Policy', 'no-referrer')
      c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()')
      c.header('Content-Security-Policy', csp)
      if (config.publicOrigin.startsWith('https://'))
        c.header('Strict-Transport-Security', 'max-age=31536000')
      return c.body(content, 200)
    })
  }

  if (control) {
    const listener = control
    await new Promise<void>((resolve, reject) => {
      listener.once('error', reject)
      listener.listen(3796, hostname, () => {
        listener.removeListener('error', reject)
        resolve()
      })
    }).catch(async (error) => {
      await closeStore()
      throw error
    })
  }
  return new Promise((resolve) => {
    const server = serve(
      {
        fetch: app.fetch,
        port,
        hostname,
      },
      (info) => {
        const displayHost = hostname === '0.0.0.0'
          ? '127.0.0.1'
          : hostname
        resolve({
          url: `http://${displayHost}:${info.port}`,
          port: info.port,
          close: () =>
            new Promise<void>((closeResolve, closeReject) => {
              shutdownController.abort()
              const closeIdle = () => {
                if ('closeIdleConnections' in server && typeof server.closeIdleConnections === 'function')
                  server.closeIdleConnections()
                if (control && 'closeIdleConnections' in control && typeof control.closeIdleConnections === 'function')
                  control.closeIdleConnections()
              }
              // Reap keep-alive sockets as in-flight responses (e.g. SSE streams ending via abort) finish.
              const idleSweepTimer = setInterval(closeIdle, 100)
              idleSweepTimer.unref()
              const forceCloseTimer = setTimeout(() => {
                if ('closeAllConnections' in server && typeof server.closeAllConnections === 'function')
                  server.closeAllConnections()
                if (control && 'closeAllConnections' in control && typeof control.closeAllConnections === 'function')
                  control.closeAllConnections()
              }, 5_000)
              forceCloseTimer.unref()
              server.close(async (err) => {
                clearInterval(idleSweepTimer)
                clearTimeout(forceCloseTimer)
                try {
                  if (control) {
                    if ('closeIdleConnections' in control && typeof control.closeIdleConnections === 'function')
                      control.closeIdleConnections()
                    await new Promise<void>(resolve => control!.close(() => resolve()))
                  }
                  await closeStore()
                }
                catch (closeError) {
                  closeReject(closeError)
                  return
                }
                if (err)
                  closeReject(err)
                else
                  closeResolve()
              })
              closeIdle()
            }),
        })
      },
    )
  })
}

const isDirectEntry = process.argv[1]
  && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url

/**
 * Run a non-binding runtime smoke check verifying production imports, SQL migrations,
 * external OIDC verifier wiring, and core health/auth routes without opening a socket.
 */
export async function runNodeBootCheck(): Promise<void> {
  const requiredFns: Array<[string, unknown]> = [
    ['serve', serve],
    ['createServerApp', createServerApp],
    ['resolveServerConfig', resolveServerConfig],
    ['createPostgresTodoStore', createPostgresTodoStore],
    ['createNodeSqliteStore', createNodeSqliteStore],
    ['initNodeSqliteSchema', initNodeSqliteSchema],
  ]
  for (const [name, fn] of requiredFns) {
    if (typeof fn !== 'function')
      throw new TypeError(`Expected runtime export "${name}" to be a function`)
  }

  const migrationSql = readDefaultMigrationSql()
  if (!migrationSql.trim())
    throw new Error('SQL migrations are empty')

  const db = new DatabaseSync(':memory:')
  try {
    initNodeSqliteSchema(db, migrationSql)
    const store = createNodeSqliteStore(db)
    const config = resolveServerConfig({
      AUTH_MODE: 'external',
      REQUIRE_DATABASE_URL: 'false',
      EXTERNAL_AUTH_ISSUER: 'https://auth.yunle.fun/api/auth',
      AUTH_STATUS_URL: 'http://127.0.0.1:3001/internal/account-status',
      AUTH_STATUS_SECRET: 'boot-check-placeholder-secret',
      ALLOWED_SUBJECTS: 'boot-check-uid',
    })
    const app = createServerApp({ config, store })

    const healthRes = await app.request('/health')
    if (healthRes.status !== 200)
      throw new Error(`Boot check /health returned HTTP ${healthRes.status}`)
    const healthPayload = await healthRes.json() as { ok?: unknown, mode?: unknown }
    if (healthPayload.ok !== true || healthPayload.mode !== 'external')
      throw new Error(`Boot check /health returned unexpected payload: ${JSON.stringify(healthPayload)}`)

    const syncRes = await app.request('/v1/todos/sync')
    if (syncRes.status !== 401)
      throw new Error(`Boot check anonymous /v1/todos/sync returned HTTP ${syncRes.status}, expected 401`)

    const preview = await app.request('/v1/todos/smart-add', { method: 'POST' })
    if (preview.status !== 401)
      throw new Error(`Boot check anonymous /v1/todos/smart-add returned HTTP ${preview.status}, expected 401`)
  }
  finally {
    db.close()
  }
}

if (isDirectEntry && process.argv.includes('--check')) {
  runNodeBootCheck()
    .then(() => {
      process.stdout.write('[yunle-todo-server] boot check ok\n')
    })
    .catch((error) => {
      console.error('[yunle-todo-server] boot check failed:', error)
      process.exitCode = 1
    })
}
else if (isDirectEntry) {
  startNodeServer()
    .then((handle) => {
      process.stdout.write(`[yunle-todo-server] listening on ${handle.url}\n`)
      let shuttingDown = false
      const shutdown = (signal: NodeJS.Signals) => {
        if (shuttingDown)
          return
        shuttingDown = true
        process.stdout.write(`[yunle-todo-server] received ${signal}, shutting down\n`)
        const forceTimer = setTimeout(() => {
          console.error('[yunle-todo-server] forced shutdown after timeout')
          process.exit(1)
        }, 25_000)
        forceTimer.unref()
        handle.close()
          .then(() => {
            clearTimeout(forceTimer)
            process.exit(0)
          })
          .catch((error) => {
            clearTimeout(forceTimer)
            console.error('[yunle-todo-server] shutdown failed:', error)
            process.exit(1)
          })
      }
      process.once('SIGTERM', () => shutdown('SIGTERM'))
      process.once('SIGINT', () => shutdown('SIGINT'))
    })
    .catch((error) => {
      console.error('[yunle-todo-server] startup failed:', error)
      process.exitCode = 1
    })
}
