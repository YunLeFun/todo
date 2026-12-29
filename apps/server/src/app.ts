import type { Context } from 'hono'
import type { CosAttachmentClient } from './attachments/cos-client.js'
import type { AttachmentQuotaResolver } from './attachments/quota.js'
import type { TodoAttachmentStore } from './attachments/types.js'
import type { AccountStatusDecision } from './auth/external-verifier.js'
import type { AuthVerifier } from './auth/types.js'
import type { ServerConfig } from './config.js'
import type { EntitlementResolver, MembershipCheckStatus } from './entitlements/types.js'
import type { IntegrationProvider, IntegrationStore } from './integrations/types.js'
import type { SharedListStore } from './shared/types.js'
import type { AuthStore, MicrosoftIntegrationStore, TodoStore } from './todo/store.js'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { createCosAttachmentClient } from './attachments/cos-client.js'
import { AttachmentQuotaUnavailableError, createAttachmentQuotaResolver } from './attachments/quota.js'
import { createAttachmentRoutes, createInternalStorageRoutes } from './attachments/routes.js'
import { createExternalAuthVerifier, createHttpAccountStatusChecker } from './auth/external-verifier.js'
import { createSelfHostedAuthRoutes } from './auth/self-hosted-routes.js'
import { createSelfHostedAuthVerifier } from './auth/self-hosted-verifier.js'
import { createMembershipAuthorityChecker } from './entitlements/membership-authority.js'
import { createEntitlementResolver } from './entitlements/resolver.js'
import { createEntitlementRoutes } from './entitlements/routes.js'
import { BodyTooLargeError, InvalidBodyEncodingError } from './http-utils.js'
import { createBotDelegationRoutes } from './integrations/bot-delegation-routes.js'
import { createIntegrationDispatcher } from './integrations/dispatcher.js'
import { createMicrosoftTodoRoutes } from './integrations/microsoft-todo-routes.js'
import { createIntegrationRoutes } from './integrations/routes.js'
import { createTodoMcpRoutes } from './mcp/todo-mcp.js'
import { buildOpenApiSpec, renderScalarDocsHtml, SCALAR_SCRIPT_URL } from './openapi.js'
import { createSharedRoutes } from './shared/routes.js'
import { isLoopbackOrigin } from './shared/validation.js'
import { createTodoEventHub } from './todo/events.js'
import { createTodoRoutes } from './todo/routes.js'

export interface CreateServerAppOptions {
  config: ServerConfig
  store: TodoStore & Partial<AuthStore> & Partial<IntegrationStore> & Partial<MicrosoftIntegrationStore> & Partial<TodoAttachmentStore> & Partial<SharedListStore>
  authVerifier?: AuthVerifier
  checkAccountStatus?: (uid: string, clientId: string) => Promise<AccountStatusDecision>
  cosClient?: CosAttachmentClient
  quotaResolver?: AttachmentQuotaResolver
  entitlementResolver?: EntitlementResolver
  fetchImpl?: typeof fetch
  now?: () => number
  serveRuntimeConfig?: boolean
  integrationStore?: IntegrationStore
  integrationFetch?: typeof fetch
  integrationProviders?: Array<IntegrationProvider<any>>
  integrationDebounceMs?: number
  sseHeartbeatMs?: number
  shutdownSignal?: AbortSignal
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

function isSharedListStore(store: unknown): store is SharedListStore {
  if (!store || typeof store !== 'object')
    return false
  const candidate = store as Partial<SharedListStore>
  return (
    typeof candidate.upsertSharedProfile === 'function'
    && typeof candidate.listSharedLists === 'function'
    && typeof candidate.createSharedList === 'function'
    && typeof candidate.getSharedListSnapshot === 'function'
    && typeof candidate.applySharedTaskMutation === 'function'
    && typeof candidate.createSharedInvite === 'function'
    && typeof candidate.previewSharedInvite === 'function'
    && typeof candidate.joinSharedInvite === 'function'
    && typeof candidate.removeSharedMember === 'function'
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
    allowHeaders: [
      'Authorization',
      'Content-Type',
      'If-None-Match',
      'MCP-Protocol-Version',
      'Mcp-Session-Id',
    ],
    exposeHeaders: [
      'Yunle-Todo-Subject',
      'Content-Disposition',
      'Retry-After',
      'ETag',
      'WWW-Authenticate',
    ],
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

export function resolveAttachmentClient(options: Pick<CreateServerAppOptions, 'config' | 'cosClient' | 'fetchImpl' | 'now'>) {
  const { config } = options
  return options.cosClient ?? (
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
        ...(config.membershipUrl
          ? { membershipUrl: config.membershipUrl }
          : {}),
      })
    })
  }

  const corsMiddleware = buildCorsMiddleware(config.corsOrigins)
  app.use('/v1/*', async (c, next) => {
    const started = Date.now()
    const requestId = crypto.randomUUID()
    await next()
    c.header('X-Request-Id', requestId)
    if (c.res.status >= 400) {
      // Never log user-supplied path segments, task text, query strings or headers.
      console.warn(JSON.stringify({
        service: 'todo-api',
        requestId,
        status: c.res.status,
        method: c.req.method,
        durationMs: Date.now() - started,
      }))
    }
  })
  app.use('/v1/*', corsMiddleware)
  app.use('/v1/*', async (c, next) => {
    await next()
    applyBaselineApiHeaders(c)
  })
  app.use('/.well-known/*', corsMiddleware)
  app.use('/api/auth/oauth2/token', corsMiddleware)
  app.use('/api/auth/oauth2/userinfo', corsMiddleware)

  const selfHostedIssuer = `${config.authOrigin.replace(/\/+$/, '')}/api/auth`
  const protectedResourceMetadata = () => ({
    resource: config.todoResource,
    authorization_servers: [
      config.authMode === 'external'
        ? config.externalAuthIssuer
        : selfHostedIssuer,
    ],
    scopes_supported: ['todos:read', 'todos:write'],
    bearer_methods_supported: ['header'],
  })
  const authServerMetadata = () => (
    config.authMode === 'self-hosted'
      ? {
          issuer: selfHostedIssuer,
          authorization_endpoint: `${selfHostedIssuer}/oauth2/authorize`,
          token_endpoint: `${selfHostedIssuer}/oauth2/token`,
          userinfo_endpoint: `${selfHostedIssuer}/oauth2/userinfo`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'],
          scopes_supported: [
            'openid',
            'profile',
            'offline_access',
            'todos:read',
            'todos:write',
          ],
          token_endpoint_auth_methods_supported: ['none'],
        }
      : {
          issuer: config.externalAuthIssuer,
          authorization_endpoint: `${config.externalAuthIssuer}/oauth2/authorize`,
          token_endpoint: `${config.externalAuthIssuer}/oauth2/token`,
          jwks_uri: config.externalJwksUrl,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'],
          scopes_supported: [
            'openid',
            'profile',
            'offline_access',
            'todos:read',
            'todos:write',
          ],
          token_endpoint_auth_methods_supported: ['none'],
        }
  )
  app.get('/.well-known/oauth-protected-resource', (c) => {
    c.header('Cache-Control', 'public, max-age=300')
    applyBaselineApiHeaders(c)
    return c.json(protectedResourceMetadata(), 200)
  })
  app.get('/.well-known/oauth-protected-resource/v1/todo/mcp', (c) => {
    c.header('Cache-Control', 'public, max-age=300')
    applyBaselineApiHeaders(c)
    return c.json(protectedResourceMetadata(), 200)
  })
  app.get('/.well-known/oauth-authorization-server', (c) => {
    c.header('Cache-Control', 'public, max-age=300')
    applyBaselineApiHeaders(c)
    return c.json(authServerMetadata(), 200)
  })
  app.get('/.well-known/oauth-authorization-server/api/auth', (c) => {
    c.header('Cache-Control', 'public, max-age=300')
    applyBaselineApiHeaders(c)
    return c.json(authServerMetadata(), 200)
  })

  const rawStatusMembership = new Map<string, boolean | undefined>()
  let entitlementResolverRef: EntitlementResolver | undefined
  let httpStatusChecker: ((uid: string, clientId: string) => Promise<AccountStatusDecision>) | undefined
  const membershipAuthorityChecker = (
    config.authMode === 'external'
    && config.membershipAuthorityUrl
    && config.membershipAuthoritySecret
  )
    ? createMembershipAuthorityChecker({
        url: config.membershipAuthorityUrl,
        secret: config.membershipAuthoritySecret,
        fetchImpl: options.fetchImpl,
        now: options.now,
      })
    : undefined

  if (config.authMode === 'external' && config.externalAccountStatusUrl && config.externalAccountStatusSecret) {
    httpStatusChecker = createHttpAccountStatusChecker({
      url: config.externalAccountStatusUrl,
      secret: config.externalAccountStatusSecret,
      fetchImpl: options.fetchImpl,
      onStatusResolved: (uid, _clientId, membershipActive) => {
        if (!rawStatusMembership.has(uid) && rawStatusMembership.size >= 1024) {
          const oldestKey = rawStatusMembership.keys().next().value
          if (oldestKey)
            rawStatusMembership.delete(oldestKey)
        }
        rawStatusMembership.set(uid, membershipActive)
        if (!membershipAuthorityChecker && typeof membershipActive === 'boolean')
          entitlementResolverRef?.recordMembershipHint(uid, membershipActive)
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

  const eventHub = createTodoEventHub()
  const resolvedCosClient = resolveAttachmentClient(options)

  let resolvedQuotaResolver: AttachmentQuotaResolver
  const resolvedEntitlementResolver: EntitlementResolver = options.entitlementResolver ?? createEntitlementResolver({
    enforceMembership: config.enforceMembership,
    freeMaxTasks: config.freeMaxTasks,
    dotFreeManualPushCooldownSeconds: config.dotFreeManualPushCooldownSeconds,
    now: options.now,
    resolveMembershipStatus: async (uid, clientId): Promise<MembershipCheckStatus> => {
      if (membershipAuthorityChecker)
        return await membershipAuthorityChecker(uid)

      if (httpStatusChecker) {
        const decision = await httpStatusChecker(uid, clientId)
        if (decision === 'unavailable')
          return 'unavailable'
        const active = rawStatusMembership.get(uid)
        if (typeof active === 'boolean') {
          return active
            ? 'active'
            : 'inactive'
        }
        if (config.attachmentQuotaUrl && config.attachmentQuotaSecret) {
          try {
            const quota = await resolvedQuotaResolver(uid, clientId)
            return quota.membershipActive
              ? 'active'
              : 'inactive'
          }
          catch {
            return 'unavailable'
          }
        }
        return 'unavailable'
      }

      if (config.attachmentQuotaUrl && config.attachmentQuotaSecret) {
        try {
          const quota = await resolvedQuotaResolver(uid, clientId)
          return quota.membershipActive
            ? 'active'
            : 'inactive'
        }
        catch {
          return 'unavailable'
        }
      }

      return 'unavailable'
    },
  })
  entitlementResolverRef = resolvedEntitlementResolver

  resolvedQuotaResolver = options.quotaResolver ?? createAttachmentQuotaResolver({
    userQuotaBytes: config.attachmentUserQuotaBytes,
    memberQuotaBytes: config.attachmentMemberQuotaBytes,
    quotaUrl: config.attachmentQuotaUrl || undefined,
    quotaSecret: config.attachmentQuotaSecret || undefined,
    resolveMembershipActive: (membershipAuthorityChecker || httpStatusChecker)
      ? async (uid, clientId) => {
        const entitlements = await resolvedEntitlementResolver.resolve(uid, clientId)
        if (entitlements.membershipStatus === 'unavailable')
          throw new AttachmentQuotaUnavailableError()
        return entitlements.membershipActive
      }
      : undefined,
    fetchImpl: options.fetchImpl,
  })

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
        entitlementResolver: resolvedEntitlementResolver,
        dotApiBaseUrl: options.dotApiBaseUrl,
        fetchImpl: options.integrationFetch,
        now: options.now
          ? () => new Date(options.now!())
          : undefined,
        debounceMs: options.integrationDebounceMs,
      })
    : undefined

  const attachmentStore = isAttachmentStore(store)
    ? store
    : undefined
  const sweepDeletedAttachments = async (
    uid: string,
    items: Array<{ id: string, objectKey: string, stagingKey?: string | null }>,
    currentIso: string,
    waitUntil?: (promise: Promise<unknown>) => void,
  ): Promise<void> => {
    if (!resolvedCosClient || !attachmentStore || items.length === 0)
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

  const listPendingCosDeletes = attachmentStore?.listPendingCosDeletes
  const todoRoutes = createTodoRoutes({
    store,
    authVerifier,
    webClientIds: config.webClientIds,
    eventHub,
    sseHeartbeatMs: options.sseHeartbeatMs,
    shutdownSignal: options.shutdownSignal,
    entitlementResolver: resolvedEntitlementResolver,
    onTodosChanged: integrationDispatcher
      ? (uid, waitUntil) => integrationDispatcher.schedulePushForUser(uid, waitUntil)
      : undefined,
    onTaskDeleted: resolvedCosClient && attachmentStore
      ? async (uid, taskId, waitUntil) => {
        const currentIso = new Date(options.now
          ? options.now()
          : Date.now()).toISOString()
        const items = await attachmentStore.markTaskAttachmentsDeleted(uid, taskId, currentIso)
        await sweepDeletedAttachments(uid, items, currentIso, waitUntil)
      }
      : undefined,
    onTasksCleanedUp: resolvedCosClient && listPendingCosDeletes && attachmentStore?.markAttachmentCosDeleted
      ? async (uid, deletedAttachmentCount, waitUntil) => {
        const currentIso = new Date(options.now
          ? options.now()
          : Date.now()).toISOString()
        const maxPerBatch = Math.min(Math.max(deletedAttachmentCount, 10), 50)
        const pending = await listPendingCosDeletes(uid, maxPerBatch, currentIso)
        await sweepDeletedAttachments(uid, pending, currentIso, waitUntil)
      }
      : undefined,
  })
  app.route('/v1/todos', todoRoutes)

  const entitlementRoutes = createEntitlementRoutes({
    deepSeekApiKey: config.deepSeekApiKey,
    todoPoints: config.todoPoints,
    todoVisionPoints: config.todoVisionPoints,
    smartAddVision: config.smartAddVision,
    fetchImpl: options.fetchImpl,
    store,
    authVerifier,
    entitlementResolver: resolvedEntitlementResolver,
    quotaResolver: resolvedQuotaResolver,
    attachmentStore,
    attachmentsEnabled: Boolean(resolvedCosClient && attachmentStore),
    now: options.now,
  })
  app.route('/v1/todos', entitlementRoutes)

  const attachmentRoutes = createAttachmentRoutes({
    store,
    authVerifier,
    cosClient: resolvedCosClient,
    quotaResolver: resolvedQuotaResolver,
    now: options.now,
  })
  app.route('/v1/todos', attachmentRoutes)

  const sharedLimits = {
    maxOwnedLists: config.sharedListsMaxOwned,
    maxJoinedLists: config.sharedListsMaxJoined,
    maxMembersPerList: config.sharedListsMaxMembersPerList,
    maxTasksPerList: config.sharedListsMaxTasksPerList,
    maxActiveInvitesPerList: config.sharedListsMaxActiveInvitesPerList,
  }

  const mcpDiscoveryOrigin = (() => {
    if (config.publicOriginExplicit || config.authMode !== 'external')
      return config.publicOrigin
    try {
      return new URL(config.todoResource).origin
    }
    catch {
      return config.publicOrigin
    }
  })()

  const todoMcpRoutes = createTodoMcpRoutes({
    store,
    sharedStore: isSharedListStore(store)
      ? store
      : undefined,
    sharedLimits,
    authVerifier,
    allowedOrigins: [
      ...new Set([
        ...config.corsOrigins,
        config.publicOrigin,
        mcpDiscoveryOrigin,
      ]),
    ],
    resourceMetadataUrl: `${mcpDiscoveryOrigin}/.well-known/oauth-protected-resource`,
    entitlementResolver: resolvedEntitlementResolver,
    eventHub,
    onTodosChanged: integrationDispatcher
      ? (uid, waitUntil) => integrationDispatcher.schedulePushForUser(uid, waitUntil)
      : undefined,
    now: options.now,
  })
  app.route('/v1/todo/mcp', todoMcpRoutes)

  if (isSharedListStore(store)) {
    const sharedRoutes = createSharedRoutes({
      store,
      authVerifier,
      authStore: store,
      limits: sharedLimits,
      eventHub,
      allowLoopbackAvatarHttp: isLoopbackOrigin(config.publicOrigin) || isLoopbackOrigin(config.externalAuthIssuer),
      now: options.now,
    })
    app.route('/v1/shared-lists', sharedRoutes.listRoutes)
    app.route('/v1/shared-invites', sharedRoutes.inviteRoutes)
  }
  else {
    const unavailableHandler = (c: Context) => {
      c.header('Cache-Control', 'private, no-store')
      return c.json({
        statusCode: 503,
        error: 'shared_lists_unavailable',
        message: '当前存储后端不支持共享清单',
      }, 503)
    }
    app.all('/v1/shared-lists', unavailableHandler)
    app.all('/v1/shared-lists/*', unavailableHandler)
    app.all('/v1/shared-invites', unavailableHandler)
    app.all('/v1/shared-invites/*', unavailableHandler)
  }

  if (config.attachmentQuotaSecret) {
    const internalStorageRoutes = createInternalStorageRoutes({
      store,
      secret: config.attachmentQuotaSecret,
      cosClient: resolvedCosClient,
      now: options.now,
    })
    app.route('/internal/storage', internalStorageRoutes)
  }

  if (config.authMode === 'external' && config.botDelegationSecret) {
    const botDelegationRoutes = createBotDelegationRoutes({
      store,
      sharedStore: isSharedListStore(store)
        ? store
        : undefined,
      sharedLimits,
      secret: config.botDelegationSecret,
      allowedClients: config.botDelegationAllowedClients,
      allowedSubjects: config.allowedSubjects,
      requireSubjectAllowlist: config.requireSubjectAllowlist,
      requireAccountStatusCheck: config.externalRequireStatusCheck,
      checkAccountStatus: options.checkAccountStatus ?? httpStatusChecker,
      entitlementResolver: resolvedEntitlementResolver,
      eventHub,
      onTodosChanged: integrationDispatcher
        ? (uid, waitUntil) => integrationDispatcher.schedulePushForUser(uid, waitUntil)
        : undefined,
      now: options.now,
    })
    app.route('/internal/bot/todos', botDelegationRoutes)
  }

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
    entitlementResolver: resolvedEntitlementResolver,
    eventHub,
    onTodosChanged: integrationDispatcher
      ? (uid, waitUntil) => integrationDispatcher.schedulePushForUser(uid, waitUntil)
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
      entitlementResolver: resolvedEntitlementResolver,
      now: options.now,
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
    // The request middleware records the status and ID. Error messages may contain user data.
    return c.json({ error: 'internal_error', message: '服务端内部错误' }, 500)
  })

  return app
}
