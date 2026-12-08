import type { Context } from 'hono'
import type { CosAttachmentClient } from './attachments/cos-client.js'
import type { AttachmentQuotaResolver } from './attachments/quota.js'
import type { TodoAttachmentStore } from './attachments/types.js'
import type { AccountStatusDecision } from './auth/external-verifier.js'
import type { AuthVerifier } from './auth/types.js'
import type { ServerConfig } from './config.js'
import type { IntegrationProvider, IntegrationStore } from './integrations/types.js'
import type { AuthStore, MicrosoftIntegrationStore, TodoStore } from './todo/store.js'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { createCosAttachmentClient } from './attachments/cos-client.js'
import { createAttachmentQuotaResolver } from './attachments/quota.js'
import { createAttachmentRoutes } from './attachments/routes.js'
import { createExternalAuthVerifier, createHttpAccountStatusChecker } from './auth/external-verifier.js'
import { createSelfHostedAuthRoutes } from './auth/self-hosted-routes.js'
import { createSelfHostedAuthVerifier } from './auth/self-hosted-verifier.js'
import { BodyTooLargeError, InvalidBodyEncodingError } from './http-utils.js'
import { createIntegrationDispatcher } from './integrations/dispatcher.js'
import { createMicrosoftTodoRoutes } from './integrations/microsoft-todo-routes.js'
import { createIntegrationRoutes } from './integrations/routes.js'
import { buildOpenApiSpec, renderScalarDocsHtml, SCALAR_SCRIPT_URL } from './openapi.js'
import { createTodoEventHub } from './todo/events.js'
import { createTodoRoutes } from './todo/routes.js'

export interface CreateServerAppOptions {
  config: ServerConfig
  store: TodoStore & Partial<AuthStore> & Partial<IntegrationStore> & Partial<MicrosoftIntegrationStore> & Partial<TodoAttachmentStore>
  authVerifier?: AuthVerifier
  checkAccountStatus?: (uid: string, clientId: string) => Promise<AccountStatusDecision>
  cosClient?: CosAttachmentClient
  quotaResolver?: AttachmentQuotaResolver
  fetchImpl?: typeof fetch
  now?: () => number
  serveRuntimeConfig?: boolean
  integrationStore?: IntegrationStore
  integrationFetch?: typeof fetch
  integrationProviders?: Array<IntegrationProvider<any>>
  integrationDebounceMs?: number
  sseHeartbeatMs?: number
  dotApiBaseUrl?: string
  callbackSyncTimeoutMs?: number
}

function isAttachmentStore(store: unknown): store is TodoAttachmentStore {
  if (!store || typeof store !== 'object')
    return false
  const candidate = store as Partial<TodoAttachmentStore>
  return (
    typeof candidate.getAttachmentUsage === 'function'
    && typeof candidate.reserveAttachment === 'function'
    && typeof candidate.getAttachment === 'function'
    && typeof candidate.commitAttachment === 'function'
    && typeof candidate.deleteAttachment === 'function'
    && typeof candidate.markTaskAttachmentsDeleted === 'function'
  )
}

function isIntegrationStore(store: unknown): store is IntegrationStore {
  if (!store || typeof store !== 'object')
    return false
  const candidate = store as Partial<IntegrationStore>
  return (
    typeof candidate.listUserIntegrations === 'function'
    && typeof candidate.getUserIntegration === 'function'
    && typeof candidate.upsertUserIntegration === 'function'
    && typeof candidate.deleteUserIntegration === 'function'
    && typeof candidate.updateIntegrationPushStatus === 'function'
  )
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
    allowMethods: [
      'GET',
      'POST',
      'PUT',
      'PATCH',
      'DELETE',
      'OPTIONS',
    ],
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

  const membershipCache = new Map<string, { active: boolean, updatedAt: number }>()
  let httpStatusChecker: ((uid: string, clientId: string) => Promise<AccountStatusDecision>) | undefined

  if (config.authMode === 'external' && config.externalAccountStatusUrl && config.externalAccountStatusSecret) {
    httpStatusChecker = createHttpAccountStatusChecker({
      url: config.externalAccountStatusUrl,
      secret: config.externalAccountStatusSecret,
      fetchImpl: options.fetchImpl,
      onStatusResolved: (uid, _clientId, membershipActive) => {
        const nowMs = options.now
          ? options.now()
          : Date.now()
        if (typeof membershipActive === 'boolean') {
          if (membershipCache.size >= 1024) {
            const oldestKey = membershipCache.keys().next().value
            if (oldestKey)
              membershipCache.delete(oldestKey)
          }
          membershipCache.set(uid, { active: membershipActive, updatedAt: nowMs })
        }
        else {
          membershipCache.delete(uid)
        }
      },
    })
  }

  let authVerifier = options.authVerifier
  if (!authVerifier) {
    if (config.authMode === 'external') {
      const checkAccountStatus = options.checkAccountStatus ?? httpStatusChecker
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

  const resolvedIntegrationStore = options.integrationStore
    ?? (isIntegrationStore(store)
      ? store
      : undefined)
  const integrationDispatcher = resolvedIntegrationStore
    ? createIntegrationDispatcher({
        store,
        integrationStore: resolvedIntegrationStore,
        providers: options.integrationProviders,
        encryptionKey: config.integrationEncryptionKey,
        dotApiBaseUrl: options.dotApiBaseUrl,
        fetchImpl: options.integrationFetch,
        now: options.now
          ? () => new Date(options.now!())
          : undefined,
        debounceMs: options.integrationDebounceMs,
      })
    : undefined

  const eventHub = createTodoEventHub()
  const resolvedCosClient = options.cosClient ?? (
    config.attachmentsEnabled
      ? createCosAttachmentClient({
          bucket: config.attachmentCosBucket,
          region: config.attachmentCosRegion,
          secretId: config.attachmentCosSecretId,
          secretKey: config.attachmentCosSecretKey,
          sessionToken: config.attachmentCosSessionToken || undefined,
          publicHost: config.attachmentCosPublicHost || undefined,
          fetchImpl: options.fetchImpl,
          now: options.now,
        })
      : undefined
  )

  const resolvedQuotaResolver: AttachmentQuotaResolver = options.quotaResolver ?? createAttachmentQuotaResolver({
    userQuotaBytes: config.attachmentUserQuotaBytes,
    memberQuotaBytes: config.attachmentMemberQuotaBytes,
    quotaUrl: config.attachmentQuotaUrl || undefined,
    quotaSecret: config.attachmentQuotaSecret || undefined,
    resolveMembershipActive: httpStatusChecker
      ? async (uid, clientId) => {
        const nowMs = options.now
          ? options.now()
          : Date.now()
        const cached = membershipCache.get(uid)
        if (cached && nowMs - cached.updatedAt < 10 * 60 * 1000)
          return cached.active
        membershipCache.delete(uid)
        await httpStatusChecker!(uid, clientId)
        return membershipCache.get(uid)?.active ?? false
      }
      : undefined,
    fetchImpl: options.fetchImpl,
  })

  const attachmentStore = isAttachmentStore(store)
    ? store
    : undefined
  const todoRoutes = createTodoRoutes({
    store,
    authVerifier,
    webClientIds: config.webClientIds,
    eventHub,
    sseHeartbeatMs: options.sseHeartbeatMs,
    onTodosChanged: integrationDispatcher
      ? (uid, waitUntil) => integrationDispatcher.schedulePushForUser(uid, waitUntil)
      : undefined,
    onTaskDeleted: resolvedCosClient && attachmentStore
      ? async (uid, taskId, waitUntil) => {
        const currentIso = new Date(options.now
          ? options.now()
          : Date.now()).toISOString()
        const items = await attachmentStore.markTaskAttachmentsDeleted(uid, taskId, currentIso)
        if (items.length === 0)
          return
        const cleanup = Promise.allSettled(
          items.map(async (item) => {
            await resolvedCosClient.deleteObject(item.objectKey)
            if (item.stagingKey)
              await resolvedCosClient.deleteObject(item.stagingKey)
            await attachmentStore.markAttachmentCosDeleted?.(uid, item.id, currentIso)
          }),
        )
        if (waitUntil)
          waitUntil(cleanup)
        else
          await cleanup
      }
      : undefined,
  })
  app.route('/v1/todos', todoRoutes)

  const attachmentRoutes = createAttachmentRoutes({
    store,
    authVerifier,
    cosClient: resolvedCosClient,
    quotaResolver: resolvedQuotaResolver,
    now: options.now,
  })
  app.route('/v1/todos', attachmentRoutes)

  // Mount Microsoft To Do routes before `/v1/integrations/:provider` so `DELETE /v1/integrations/microsoft-todo` is not matched as a provider param.
  const microsoftTodoRoutes = createMicrosoftTodoRoutes({
    config,
    store,
    authVerifier,
    attachmentImporter: resolvedCosClient && attachmentStore
      ? {
          store: attachmentStore,
          cosClient: resolvedCosClient,
          quotaResolver: resolvedQuotaResolver,
        }
      : undefined,
    fetchImpl: options.fetchImpl,
    now: options.now,
    callbackSyncTimeoutMs: options.callbackSyncTimeoutMs,
  })
  app.route('/v1/integrations/microsoft-todo', microsoftTodoRoutes)

  if (integrationDispatcher) {
    const integrationRoutes = createIntegrationRoutes({
      dispatcher: integrationDispatcher,
      authVerifier,
    })
    app.route('/v1/integrations', integrationRoutes)
  }
  else {
    app.all('/v1/integrations/*', (c) => {
      c.header('Cache-Control', 'private, no-store')
      return c.json({
        statusCode: 503,
        error: 'integration_store_unavailable',
        message: '当前存储后端不支持外部集成配置',
      }, 503)
    })
    app.all('/v1/integrations', (c) => {
      c.header('Cache-Control', 'private, no-store')
      return c.json({
        statusCode: 503,
        error: 'integration_store_unavailable',
        message: '当前存储后端不支持外部集成配置',
      }, 503)
    })
  }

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
