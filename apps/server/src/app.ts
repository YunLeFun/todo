import type { Context } from 'hono'
import type { AccountStatusDecision } from './auth/external-verifier.js'
import type { AuthVerifier } from './auth/types.js'
import type { ServerConfig } from './config.js'
import type { AuthStore, TodoStore } from './todo/store.js'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { createExternalAuthVerifier, createHttpAccountStatusChecker } from './auth/external-verifier.js'
import { createSelfHostedAuthRoutes } from './auth/self-hosted-routes.js'
import { createSelfHostedAuthVerifier } from './auth/self-hosted-verifier.js'
import { BodyTooLargeError, InvalidBodyEncodingError } from './http-utils.js'
import { buildOpenApiSpec, renderScalarDocsHtml, SCALAR_SCRIPT_URL } from './openapi.js'
import { createTodoRoutes } from './todo/routes.js'

export interface CreateServerAppOptions {
  config: ServerConfig
  store: TodoStore & Partial<AuthStore>
  authVerifier?: AuthVerifier
  checkAccountStatus?: (uid: string, clientId: string) => Promise<AccountStatusDecision>
  now?: () => number
  serveRuntimeConfig?: boolean
}

function buildCorsMiddleware(allowedOrigins: string[]) {
  const originSet = new Set(allowedOrigins)
  return cors({
    origin: (origin) => {
      if (!origin)
        return null
      return originSet.has(origin)
        ? origin
        : null
    },
    allowMethods: ['GET', 'POST', 'OPTIONS'],
    allowHeaders: ['Authorization', 'Content-Type'],
    exposeHeaders: ['Yunle-Todo-Subject', 'Content-Disposition', 'Retry-After'],
    maxAge: 86_400,
    credentials: false,
  })
}

function applyBaselineApiHeaders(c: Context): void {
  c.header('X-Content-Type-Options', 'nosniff')
  c.header('Referrer-Policy', 'no-referrer')
}

function toValidHttpOrigin(raw: string | undefined): string | null {
  if (!raw?.trim())
    return null
  try {
    const parsed = new URL(raw)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:')
      return parsed.origin
    return null
  }
  catch {
    return null
  }
}

/**
 * Assemble the Hono application with health probes, CORS, optional self-hosted auth, and `/v1/todos` sync routes.
 */
export function createServerApp(options: CreateServerAppOptions): Hono {
  const { config, store } = options
  const app = new Hono()

  app.get('/health', c => c.json({ ok: true, mode: config.authMode }))
  app.get('/healthz', c => c.json({ ok: true, mode: config.authMode }))
  app.get('/openapi.json', (c) => {
    c.header('Access-Control-Allow-Origin', '*')
    c.header('Cache-Control', 'public, max-age=300')
    c.header('X-Content-Type-Options', 'nosniff')
    return c.json(buildOpenApiSpec({
      serverUrl: config.publicOriginExplicit
        ? config.publicOrigin
        : '/',
      authOrigin: config.authOrigin,
    }))
  })

  const normalizedAuthOrigin = toValidHttpOrigin(config.authOrigin)
  const docsConnectOrigins = [
    ...new Set(
      (normalizedAuthOrigin && (config.authMode === 'external' || normalizedAuthOrigin !== config.publicOrigin))
        ? [normalizedAuthOrigin]
        : [],
    ),
  ]
  const docsCsp = [
    'default-src \'self\'',
    `script-src 'self' ${SCALAR_SCRIPT_URL}`,
    'style-src \'self\' https://cdn.jsdelivr.net \'unsafe-inline\'',
    'font-src \'self\' https://cdn.jsdelivr.net https://fonts.scalar.com data:',
    'img-src \'self\' https: data:',
    `connect-src 'self'${docsConnectOrigins.length
      ? ` ${docsConnectOrigins.join(' ')}`
      : ''}`,
    'object-src \'none\'',
    'frame-ancestors \'none\'',
    'base-uri \'self\'',
  ].join('; ')

  app.get('/docs', (c) => {
    c.header('Cache-Control', 'public, max-age=300')
    c.header('X-Content-Type-Options', 'nosniff')
    c.header('X-Frame-Options', 'DENY')
    c.header('Referrer-Policy', 'no-referrer')
    c.header('Content-Security-Policy', docsCsp)
    return c.html(renderScalarDocsHtml())
  })
  app.get('/docs/', c => c.redirect('/docs', 301))

  if (options.serveRuntimeConfig) {
    app.get('/runtime-config.json', (c) => {
      c.header('Cache-Control', 'no-store')
      c.header('X-Content-Type-Options', 'nosniff')
      return c.json({
        authOrigin: config.authOrigin,
        apiOrigin: config.publicOrigin,
        resource: config.todoResource,
        clientId: 'todo-web',
        appSubtitle: new URL(config.publicOrigin).host,
      })
    })
  }

  const corsMiddleware = buildCorsMiddleware(config.corsOrigins)
  app.use('/v1/*', corsMiddleware)
  app.use('/v1/*', async (c, next) => {
    await next()
    applyBaselineApiHeaders(c)
  })
  app.use('/api/auth/oauth2/token', corsMiddleware)
  app.use('/api/auth/oauth2/userinfo', corsMiddleware)

  let authVerifier = options.authVerifier
  if (!authVerifier) {
    if (config.authMode === 'external') {
      const checkAccountStatus = options.checkAccountStatus ?? (
        config.externalAccountStatusUrl && config.externalAccountStatusSecret
          ? createHttpAccountStatusChecker({
              url: config.externalAccountStatusUrl,
              secret: config.externalAccountStatusSecret,
            })
          : undefined
      )
      authVerifier = createExternalAuthVerifier({
        issuer: config.externalAuthIssuer,
        jwksUrl: config.externalJwksUrl,
        todoResource: config.todoResource,
        algorithms: config.externalAuthAlgs,
        expectedTyp: config.externalAuthTyp,
        maxTokenAgeSeconds: config.externalMaxTokenAgeSeconds,
        allowedClientIds: config.externalAllowedClientIds,
        requireAzpMatch: config.externalRequireAzpMatch,
        allowUserinfoAud: config.externalAllowUserinfoAud,
        allowedSubjects: config.allowedSubjects,
        requireSubjectAllowlist: config.requireSubjectAllowlist,
        requireAccountStatusCheck: config.externalRequireStatusCheck,
        checkAccountStatus,
      })
    }
    else {
      authVerifier = createSelfHostedAuthVerifier({
        authOrigin: config.authOrigin,
        todoResource: config.todoResource,
        jwtSecret: config.jwtSecret,
        now: options.now,
        getUserAuthState: store.findUserById
          ? async (uid) => {
            const user = await store.findUserById!(uid)
            return user
              ? { disabled: user.disabledAt !== null, authVersion: user.authVersion }
              : null
          }
          : undefined,
      })
    }
  }

  if (config.authMode === 'self-hosted') {
    if (!store.findUserByUsername || !store.createAuthorizeTx)
      throw new Error('Self-hosted auth mode requires an AuthStore implementation')
    const authRoutes = createSelfHostedAuthRoutes({
      config,
      store: store as AuthStore,
      now: options.now,
    })
    app.route('/api/auth', authRoutes)
  }

  const todoRoutes = createTodoRoutes({
    store,
    authVerifier,
    webClientIds: config.webClientIds,
  })
  app.route('/v1/todos', todoRoutes)

  app.onError((err, c) => {
    if (err instanceof InvalidBodyEncodingError)
      return c.json({ statusCode: 400, error: err.code, message: err.message }, 400)
    if (err instanceof BodyTooLargeError)
      return c.json({ statusCode: 413, error: err.code, message: err.message }, 413)
    console.error('[todo-server] unhandled error:', err instanceof Error
      ? err.message
      : String(err))
    return c.json({ error: 'internal_error', message: '服务端内部错误' }, 500)
  })

  return app
}
