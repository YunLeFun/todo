import type { AiPointsConfig } from './ai-runtime.js'
import {
  DEFAULT_ATTACHMENT_MEMBER_QUOTA_BYTES,
  DEFAULT_ATTACHMENT_USER_QUOTA_BYTES,
} from './attachments/types.js'
import { DEFAULT_EXTERNAL_ALLOWED_CLIENT_IDS } from './auth/default-clients.js'
import {
  DEFAULT_DOT_FREE_MANUAL_PUSH_COOLDOWN_SECONDS,
  DEFAULT_FREE_MAX_TASKS,
} from './entitlements/types.js'

export { DEFAULT_EXTERNAL_ALLOWED_CLIENT_IDS }

export type AuthMode = 'external' | 'self-hosted'

export interface OAuthClientRegistration {
  clientId: string
  redirectUris: string[]
  displayName: string
}

export interface SmartAddVisionConfig {
  apiKey: string
  baseUrl: string
  model: string
}

export interface ServerConfig {
  authMode: AuthMode
  publicOrigin: string
  publicOriginExplicit: boolean
  authOrigin: string
  todoResource: string
  corsOrigins: string[]
  webClientIds: string[]
  trustProxy: boolean
  allowIssuerSwitch: boolean
  databaseUrl: string
  databaseCa: string
  requireDatabaseUrl: boolean

  // External OIDC / official YunLeFun mode
  externalAuthIssuer: string
  expectedAuthIssuer: string
  externalJwksUrl: string
  externalAuthAlgs: string[]
  externalAuthTyp: string | null
  externalMaxTokenAgeSeconds: number
  externalAllowedClientIds: string[]
  externalRequireAzpMatch: boolean
  externalAllowUserinfoAud: boolean
  externalAccountStatusUrl: string
  externalAccountStatusSecret: string
  externalRequireStatusCheck: boolean
  externalDelegateClientAdmission: boolean
  allowedSubjects: string[]
  requireSubjectAllowlist: boolean

  // Integration secret encryption
  integrationEncryptionKey: string

  // Self-hosted single-user / family mode
  jwtSecret: string
  adminUsername: string
  adminPassword: string
  adminPasswordHash: string
  adminPasswordResetToken: string
  inviteCode: string
  maxUsers: number
  allowedWebOrigins: string[]
  androidRedirectUri: string
  iosRedirectUri: string
  devAllowLocalhost: boolean
  registeredClients: OAuthClientRegistration[]

  // Microsoft To Do integration
  msTodoClientId: string
  msTodoClientSecret: string
  msTodoTenant: string
  msTodoTokenEncryptionKey: string
  msTodoGraphOrigin: string
  msTodoAuthOrigin: string
  msTodoCallbackUrl: string
  msTodoEnabled: boolean

  // COS attachments & per-user storage quota
  attachmentCosBucket: string
  attachmentCosRegion: string
  attachmentCosSecretId: string
  attachmentCosSecretKey: string
  attachmentCosSessionToken: string
  attachmentCosPublicHost: string
  attachmentUserQuotaBytes: number
  attachmentMemberQuotaBytes: number
  attachmentQuotaUrl: string
  attachmentQuotaSecret: string
  attachmentsEnabled: boolean

  // Membership & entitlements policy
  enforceMembership: boolean
  freeMaxTasks: number
  dotFreeManualPushCooldownSeconds: number
  deepSeekApiKey?: string
  todoPoints?: AiPointsConfig
  todoVisionPoints?: AiPointsConfig
  smartAddVision?: SmartAddVisionConfig
  membershipUrl: string
  membershipAuthorityUrl: string
  membershipAuthoritySecret: string

  // Shared project lists operational limits (deployment-wide anti-abuse caps)
  sharedListsMaxOwned: number
  sharedListsMaxJoined: number
  sharedListsMaxMembersPerList: number
  sharedListsMaxTasksPerList: number
  sharedListsMaxActiveInvitesPerList: number

  // First-party YunBot delegation (external mode only, private network)
  botDelegationSecret: string
  botDelegationAllowedClients: string[]
}

const DEFAULT_PUBLIC_ORIGIN = 'http://localhost:8787'
const OFFICIAL_EXTERNAL_ISSUER = 'https://auth.yunle.fun/api/auth'
const OFFICIAL_TODO_RESOURCE = 'https://todo-api.yunle.fun'
const OFFICIAL_MEMBERSHIP_URL = 'https://www.yunle.fun/pricing'

function parseCsvList(raw?: string): string[] {
  if (!raw)
    return []
  return raw
    .split(',')
    .map(item => item.trim())
    .filter(Boolean)
}

function normalizeHttpOrigin(raw: string | undefined, fallback: string): string {
  const candidate = raw?.trim().replace(/\/+$/, '') || fallback
  const url = new URL(candidate)
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    throw new Error(`Invalid URL protocol in origin: ${candidate}`)
  return url.origin
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname.endsWith('.localhost')
}

function normalizeStrictCorsOrigin(entry: string): string {
  let url: URL
  try {
    url = new URL(entry)
  }
  catch {
    throw new Error(`Invalid CORS origin entry: ${entry}`)
  }
  if (url.origin !== entry || (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackHost(url.hostname))))
    throw new Error(`Invalid CORS origin entry: ${entry}`)
  return entry
}

function parseBool(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === '')
    return fallback
  const lower = raw.trim().toLowerCase()
  if (lower === 'true' || lower === '1' || lower === 'yes')
    return true
  if (lower === 'false' || lower === '0' || lower === 'no')
    return false
  return fallback
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw || !raw.trim())
    return fallback
  const parsed = Number.parseInt(raw.trim(), 10)
  if (!Number.isFinite(parsed) || parsed <= 0)
    return fallback
  return parsed
}

function parseNonNegativeInt(raw: string | undefined, fallback: number): number {
  if (!raw || !raw.trim())
    return fallback
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed))
    return fallback
  const parsed = Number.parseInt(trimmed, 10)
  if (!Number.isSafeInteger(parsed) || parsed < 0)
    return fallback
  return parsed
}

/**
 * Resolve normalized server runtime configuration from environment variables or Cloudflare Worker bindings.
 */
export function resolveServerConfig(env: Record<string, string | undefined>): ServerConfig {
  const rawMode = (env.AUTH_MODE || 'external').trim().toLowerCase()
  if (rawMode !== 'external' && rawMode !== 'self-hosted')
    throw new Error(`Unsupported AUTH_MODE: ${rawMode}. Expected "external" or "self-hosted".`)
  const authMode: AuthMode = rawMode

  const rawExternalIssuer = env.EXTERNAL_AUTH_ISSUER || env.AUTH_ISSUER || env.TODO_AUTH_ISSUER
  const externalAuthIssuer = (rawExternalIssuer?.trim().replace(/\/+$/, '') || OFFICIAL_EXTERNAL_ISSUER)
  const expectedAuthIssuer = (env.EXPECTED_AUTH_ISSUER || '').trim().replace(/\/+$/, '')
  if (authMode === 'external' && expectedAuthIssuer && externalAuthIssuer !== expectedAuthIssuer)
    throw new Error(`External auth issuer mismatch: got ${externalAuthIssuer}, expected ${expectedAuthIssuer}`)
  const externalJwksUrl = (env.EXTERNAL_JWKS_URL?.trim() || `${externalAuthIssuer}/jwks`)

  const publicOriginExplicit = Boolean(env.PUBLIC_ORIGIN?.trim())
  const publicOrigin = normalizeHttpOrigin(env.PUBLIC_ORIGIN, DEFAULT_PUBLIC_ORIGIN)
  const defaultAuthOrigin = authMode === 'external'
    ? new URL(externalAuthIssuer).origin
    : publicOrigin
  const authOrigin = normalizeHttpOrigin(env.AUTH_ORIGIN, defaultAuthOrigin)
  const todoResource = (
    env.TODO_RESOURCE?.trim().replace(/\/+$/, '')
    || (authMode === 'external'
      ? OFFICIAL_TODO_RESOURCE
      : publicOrigin)
  )

  const corsOriginParser = authMode === 'external'
    ? normalizeStrictCorsOrigin
    : (item: string) => normalizeHttpOrigin(item, item)

  const allowedWebOrigins = [
    ...new Set([
      ...(authMode === 'self-hosted'
        ? [publicOrigin]
        : []),
      ...parseCsvList(env.ALLOWED_WEB_ORIGINS).map(corsOriginParser),
    ]),
  ]

  const configuredCorsOrigins = [
    ...new Set([
      ...allowedWebOrigins,
      ...parseCsvList(env.CORS_ORIGINS).map(corsOriginParser),
      ...parseCsvList(env.TODO_SYNC_CORS_ORIGINS).map(normalizeStrictCorsOrigin),
    ]),
  ]
  const corsOrigins = configuredCorsOrigins.length
    ? configuredCorsOrigins
    : (authMode === 'external' && externalAuthIssuer === OFFICIAL_EXTERNAL_ISSUER
        ? ['https://todo.yunle.fun']
        : [])

  const databaseUrl = (env.DATABASE_URL || env.TODO_SYNC_DATABASE_URL || '').trim()
  const databaseCa = (env.DATABASE_CA || env.TODO_SYNC_DATABASE_CA || '').trim()
  const requireDatabaseUrl = parseBool(env.REQUIRE_DATABASE_URL, false)
  if (requireDatabaseUrl && !databaseUrl)
    throw new Error('REQUIRE_DATABASE_URL is enabled: set DATABASE_URL or TODO_SYNC_DATABASE_URL')

  const webClientIds = parseCsvList(env.WEB_CLIENT_IDS)
  const resolvedWebClientIds = webClientIds.length
    ? webClientIds
    : ['todo-web']

  // External mode configuration
  const parsedAlgs = parseCsvList(env.EXTERNAL_AUTH_ALGS)
  const externalAuthAlgs = (parsedAlgs.length
    ? parsedAlgs
    : ['EdDSA']).filter((alg) => {
    if (alg.toUpperCase().startsWith('HS'))
      throw new Error('EXTERNAL_AUTH_ALGS must not permit symmetric HS* algorithms')
    return true
  })
  const rawTyp = env.EXTERNAL_AUTH_TYP === undefined
    ? 'at+jwt'
    : env.EXTERNAL_AUTH_TYP.trim()
  const externalAuthTyp = rawTyp === ''
    ? null
    : rawTyp

  // Self-hosted mode configuration
  const jwtSecret = (env.JWT_SECRET || '').trim()
  const integrationEncryptionKey = (
    env.INTEGRATION_ENCRYPTION_KEY
    || env.TODO_INTEGRATION_ENCRYPTION_KEY
    || (authMode === 'self-hosted'
      ? jwtSecret
      : '')
  ).trim()
  const adminUsername = (env.ADMIN_USERNAME || 'admin').trim().toLowerCase() || 'admin'
  const adminPassword = env.ADMIN_PASSWORD || ''
  const adminPasswordHash = (env.ADMIN_PASSWORD_HASH || '').trim()
  const adminPasswordResetToken = (env.ADMIN_PASSWORD_RESET_TOKEN || '').trim()
  const inviteCode = (env.INVITE_CODE || '').trim()
  const maxUsers = parsePositiveInt(env.MAX_USERS, 10)
  const androidRedirectUri = (env.ANDROID_REDIRECT_URI || 'fun.yunle.todo:/oauth/callback').trim()
  const iosRedirectUri = (env.IOS_REDIRECT_URI || 'fun.yunle.todo:/oauth/callback').trim()
  const macosRedirectUri = (env.MACOS_REDIRECT_URI || 'fun.yunle.todo.macos:/oauth/callback').trim()
  const windowsRedirectUri = (env.WINDOWS_REDIRECT_URI || 'fun.yunle.todo.windows:/oauth/callback').trim()
  const cliRedirectUri = (env.CLI_REDIRECT_URI || 'http://127.0.0.1:43821/oauth/callback').trim()
  if (cliRedirectUri) {
    if (/\s/.test(cliRedirectUri))
      throw new Error('CLI_REDIRECT_URI must not contain whitespace')
    let parsedCliRedirect: URL
    try {
      parsedCliRedirect = new URL(cliRedirectUri)
    }
    catch {
      throw new Error('CLI_REDIRECT_URI must be a valid loopback HTTP URL')
    }
    const isLoopback = ['127.0.0.1', 'localhost', '[::1]'].includes(parsedCliRedirect.hostname)
    const portNum = Number(parsedCliRedirect.port)
    if (
      parsedCliRedirect.protocol !== 'http:'
      || !isLoopback
      || !parsedCliRedirect.port
      || !Number.isInteger(portNum)
      || portNum < 1
      || portNum > 65535
      || parsedCliRedirect.username
      || parsedCliRedirect.password
      || parsedCliRedirect.hash
    ) {
      throw new Error('CLI_REDIRECT_URI must be an http:// loopback URL with an explicit port (1-65535) and no credentials or fragment')
    }
  }
  const devAllowLocalhost = parseBool(env.DEV_ALLOW_LOCALHOST, false)
  const trustProxy = parseBool(env.TRUST_PROXY, false)
  const allowIssuerSwitch = parseBool(env.ALLOW_ISSUER_SWITCH, false)

  // Microsoft To Do integration (optional)
  const msTodoClientId = (env.MS_TODO_CLIENT_ID || '').trim()
  const msTodoClientSecret = (env.MS_TODO_CLIENT_SECRET || '').trim()
  const msTodoTenant = (env.MS_TODO_TENANT || 'common').trim() || 'common'
  const msTodoTokenEncryptionKey = (env.MS_TODO_TOKEN_ENCRYPTION_KEY || '').trim()
  if (msTodoTokenEncryptionKey && new TextEncoder().encode(msTodoTokenEncryptionKey).byteLength < 32)
    throw new Error('MS_TODO_TOKEN_ENCRYPTION_KEY must be at least 32 UTF-8 bytes')
  const msTodoGraphOrigin = normalizeHttpOrigin(env.MS_TODO_GRAPH_ORIGIN, 'https://graph.microsoft.com')
  const msTodoAuthOrigin = normalizeHttpOrigin(env.MS_TODO_AUTH_ORIGIN, 'https://login.microsoftonline.com')
  const defaultMsCallbackOrigin = publicOriginExplicit
    ? publicOrigin
    : (authMode === 'external'
        ? normalizeHttpOrigin(todoResource, publicOrigin)
        : publicOrigin)
  const msTodoCallbackUrl = (env.MS_TODO_CALLBACK_URL || '').trim()
    || `${defaultMsCallbackOrigin}/v1/integrations/microsoft-todo/callback`
  const msTodoEnabled = Boolean(msTodoClientId && msTodoClientSecret && msTodoTokenEncryptionKey)

  // COS attachments & per-user storage quota (optional)
  const attachmentCosBucket = (env.TODO_COS_BUCKET || '').trim()
  const attachmentCosRegion = (env.TODO_COS_REGION || 'ap-guangzhou').trim() || 'ap-guangzhou'
  const attachmentCosSecretId = (env.TODO_COS_SECRET_ID || '').trim()
  const attachmentCosSecretKey = (env.TODO_COS_SECRET_KEY || '').trim()
  const attachmentCosSessionToken = (env.TODO_COS_SESSION_TOKEN || '').trim()
  const attachmentCosPublicHost = (env.TODO_COS_PUBLIC_HOST || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '')
    .toLowerCase()
  const attachmentUserQuotaBytes = parsePositiveInt(env.TODO_ATTACHMENT_USER_QUOTA_BYTES, DEFAULT_ATTACHMENT_USER_QUOTA_BYTES)
  const attachmentMemberQuotaBytes = parsePositiveInt(env.TODO_ATTACHMENT_MEMBER_QUOTA_BYTES, DEFAULT_ATTACHMENT_MEMBER_QUOTA_BYTES)
  const attachmentQuotaUrl = (env.TODO_ATTACHMENT_QUOTA_URL || '').trim()
  const attachmentQuotaSecret = (env.TODO_ATTACHMENT_QUOTA_SECRET || '').trim()
  if (Boolean(attachmentQuotaUrl) !== Boolean(attachmentQuotaSecret))
    throw new Error('TODO_ATTACHMENT_QUOTA_URL and TODO_ATTACHMENT_QUOTA_SECRET must be configured together')
  const attachmentsEnabled = Boolean(attachmentCosBucket && attachmentCosSecretId && attachmentCosSecretKey)

  const externalAccountStatusUrl = (env.EXTERNAL_ACCOUNT_STATUS_URL || env.AUTH_STATUS_URL || env.TODO_AUTH_STATUS_URL || '').trim()
  const externalAccountStatusSecret = (env.EXTERNAL_ACCOUNT_STATUS_SECRET || env.AUTH_STATUS_SECRET || env.TODO_AUTH_STATUS_SECRET || '').trim()
  const membershipAuthorityUrl = (env.TODO_MEMBERSHIP_AUTHORITY_URL || env.STORAGE_MEMBERSHIP_NATIVE_URL || '').trim()
  const membershipAuthoritySecret = (env.TODO_MEMBERSHIP_AUTHORITY_SECRET || env.TODO_MEMBERSHIP_NATIVE_TOKEN || env.STORAGE_MEMBERSHIP_NATIVE_TOKEN || '').trim()
  if (Boolean(membershipAuthorityUrl) !== Boolean(membershipAuthoritySecret))
    throw new Error('TODO_MEMBERSHIP_AUTHORITY_URL and TODO_MEMBERSHIP_AUTHORITY_SECRET must be configured together')
  if (membershipAuthorityUrl && membershipAuthoritySecret) {
    let parsedAuthorityUrl: URL
    try {
      parsedAuthorityUrl = new URL(membershipAuthorityUrl)
    }
    catch {
      throw new Error('TODO_MEMBERSHIP_AUTHORITY_URL must be a valid HTTP(S) URL')
    }
    if (
      (parsedAuthorityUrl.protocol !== 'http:' && parsedAuthorityUrl.protocol !== 'https:')
      || parsedAuthorityUrl.username
      || parsedAuthorityUrl.password
      || parsedAuthorityUrl.search
      || parsedAuthorityUrl.hash
    ) {
      throw new Error('TODO_MEMBERSHIP_AUTHORITY_URL must be an HTTP(S) URL without credentials, query, or hash')
    }
    if (membershipAuthoritySecret.length < 32)
      throw new Error('TODO_MEMBERSHIP_AUTHORITY_SECRET must be at least 32 characters')
  }
  const hasMembershipSource = Boolean(externalAccountStatusUrl && externalAccountStatusSecret)
    || Boolean(membershipAuthorityUrl && membershipAuthoritySecret)
    || Boolean(attachmentQuotaUrl && attachmentQuotaSecret)
  const enforceMembership = parseBool(
    env.TODO_ENFORCE_MEMBERSHIP,
    authMode === 'external' && hasMembershipSource,
  )
  const freeMaxTasks = parseNonNegativeInt(
    env.TODO_FREE_MAX_TASKS ?? env.TODO_FREE_MAX_ACTIVE_TASKS,
    DEFAULT_FREE_MAX_TASKS,
  )
  const dotFreeManualPushCooldownSeconds = parseNonNegativeInt(
    env.TODO_DOT_FREE_MANUAL_PUSH_COOLDOWN_SECONDS,
    DEFAULT_DOT_FREE_MANUAL_PUSH_COOLDOWN_SECONDS,
  )
  const rawMembershipUrl = env.TODO_MEMBERSHIP_URL ?? env.MEMBERSHIP_URL
  const membershipUrl = rawMembershipUrl !== undefined
    ? rawMembershipUrl.trim()
    : (authMode === 'external' && externalAuthIssuer === OFFICIAL_EXTERNAL_ISSUER
        ? OFFICIAL_MEMBERSHIP_URL
        : '')

  if (authMode === 'self-hosted') {
    if (databaseUrl)
      throw new Error('DATABASE_URL / TODO_SYNC_DATABASE_URL (PostgreSQL) currently requires AUTH_MODE=external; use SQLite or D1 for self-hosted auth mode')
    const secretBytes = new TextEncoder().encode(jwtSecret).byteLength
    if (secretBytes < 32)
      throw new Error('JWT_SECRET must be set to at least 32 UTF-8 bytes in self-hosted mode')
    if (adminPasswordResetToken && adminPassword && adminPasswordHash)
      throw new Error('When ADMIN_PASSWORD_RESET_TOKEN is set, provide only ADMIN_PASSWORD or ADMIN_PASSWORD_HASH (not both)')
  }

  const webCallbacks = allowedWebOrigins.map(origin => `${origin}/auth/callback`)
  if (devAllowLocalhost) {
    for (const devOrigin of ['http://localhost:5173', 'http://127.0.0.1:5173']) {
      if (!webCallbacks.includes(`${devOrigin}/auth/callback`))
        webCallbacks.push(`${devOrigin}/auth/callback`)
      if (!corsOrigins.includes(devOrigin))
        corsOrigins.push(devOrigin)
    }
  }

  const registeredClients: OAuthClientRegistration[] = [
    {
      clientId: 'todo-web',
      redirectUris: webCallbacks,
      displayName: '云待办 Web',
    },
    {
      clientId: 'todo-android',
      redirectUris: [androidRedirectUri].filter(Boolean),
      displayName: '云待办 Android',
    },
    {
      clientId: 'todo-ios',
      redirectUris: [iosRedirectUri].filter(Boolean),
      displayName: '云待办 iOS',
    },
    {
      clientId: 'todo-macos',
      redirectUris: [macosRedirectUri].filter(Boolean),
      displayName: '云待办 macOS',
    },
    {
      clientId: 'todo-windows',
      redirectUris: [windowsRedirectUri].filter(Boolean),
      displayName: '云待办 Windows',
    },
    {
      clientId: 'todo-cli',
      redirectUris: [cliRedirectUri].filter(Boolean),
      displayName: '云待办 CLI',
    },
  ]

  const secret = env.TODO_AI_SIGNING_SECRET?.trim()
  const maxMicroPoints = Number(env.TODO_AI_MAX_MICRO_POINTS)
  if (secret || env.TODO_AI_MAX_MICRO_POINTS?.trim()) {
    if (!secret || secret.length < 32 || /\s/.test(secret) || !Number.isSafeInteger(maxMicroPoints) || maxMicroPoints < 1
      || authMode !== 'external' || externalAuthIssuer !== OFFICIAL_EXTERNAL_ISSUER || todoResource !== OFFICIAL_TODO_RESOURCE
      || env.DEEPSEEK_API_KEY?.trim()
      || [
        membershipAuthoritySecret,
        integrationEncryptionKey,
        externalAccountStatusSecret,
        env.EXTERNAL_ACCOUNT_STATUS_SECRET,
      ].includes(secret)) {
      throw new Error('Invalid or conflicting Todo AI points configuration')
    }
  }

  const visionSecret = env.TODO_AI_VISION_SIGNING_SECRET?.trim()
  const visionMaxMicroPointsRaw = env.TODO_AI_VISION_MAX_MICRO_POINTS?.trim()
  const visionMaxMicroPoints = Number(visionMaxMicroPointsRaw)
  const visionApiKey = env.SMART_ADD_VISION_API_KEY?.trim() || ''
  const visionBaseUrlRaw = env.SMART_ADD_VISION_BASE_URL?.trim() || ''
  const visionModel = env.SMART_ADD_VISION_MODEL?.trim() || ''
  const hasDirectVisionInput = Boolean(visionApiKey || visionBaseUrlRaw || visionModel)

  if (visionSecret || visionMaxMicroPointsRaw) {
    if (!visionSecret || visionSecret.length < 32 || /\s/.test(visionSecret)
      || !visionMaxMicroPointsRaw || !Number.isSafeInteger(visionMaxMicroPoints) || visionMaxMicroPoints < 1
      || authMode !== 'external' || externalAuthIssuer !== OFFICIAL_EXTERNAL_ISSUER || todoResource !== OFFICIAL_TODO_RESOURCE
      || hasDirectVisionInput
      || [
        secret,
        membershipAuthoritySecret,
        integrationEncryptionKey,
        externalAccountStatusSecret,
        env.EXTERNAL_ACCOUNT_STATUS_SECRET,
      ].includes(visionSecret)) {
      throw new Error('Invalid or conflicting Todo AI vision configuration')
    }
  }

  let smartAddVision: SmartAddVisionConfig | undefined
  if (hasDirectVisionInput) {
    if (secret || visionSecret)
      throw new Error('Invalid or conflicting Todo AI vision configuration')
    if (!visionApiKey || !visionBaseUrlRaw || !visionModel)
      throw new Error('SMART_ADD_VISION_API_KEY, SMART_ADD_VISION_BASE_URL, and SMART_ADD_VISION_MODEL must be configured together')
    let parsedVisionUrl: URL
    try {
      parsedVisionUrl = new URL(visionBaseUrlRaw)
    }
    catch {
      throw new Error('SMART_ADD_VISION_BASE_URL must be a valid URL')
    }
    if (parsedVisionUrl.username || parsedVisionUrl.password || parsedVisionUrl.search || parsedVisionUrl.hash)
      throw new Error('SMART_ADD_VISION_BASE_URL must not contain credentials, query strings, or fragments')
    const isLoopbackHttp = parsedVisionUrl.protocol === 'http:'
      && (parsedVisionUrl.hostname === '127.0.0.1' || parsedVisionUrl.hostname === 'localhost' || parsedVisionUrl.hostname === '[::1]')
    if (parsedVisionUrl.protocol !== 'https:' && !isLoopbackHttp)
      throw new Error('SMART_ADD_VISION_BASE_URL must use https or loopback http')
    if (visionModel.length > 128 || !/^[\w./:-]+$/.test(visionModel))
      throw new Error('SMART_ADD_VISION_MODEL is invalid')
    smartAddVision = {
      apiKey: visionApiKey,
      baseUrl: parsedVisionUrl.toString().replace(/\/+$/, ''),
      model: visionModel,
    }
  }

  const sharedListsMaxOwned = parsePositiveInt(env.TODO_SHARED_MAX_OWNED_LISTS, 20)
  const sharedListsMaxJoined = parsePositiveInt(env.TODO_SHARED_MAX_JOINED_LISTS, 50)
  const sharedListsMaxMembersPerList = parsePositiveInt(env.TODO_SHARED_MAX_MEMBERS_PER_LIST, 20)
  const sharedListsMaxTasksPerList = parsePositiveInt(env.TODO_SHARED_MAX_TASKS_PER_LIST, 300)
  const sharedListsMaxActiveInvitesPerList = parsePositiveInt(env.TODO_SHARED_MAX_ACTIVE_INVITES_PER_LIST, 5)
  const botDelegationSecret = env.TODO_BOT_DELEGATION_SECRET?.trim() || env.BOT_TODO_INTERNAL_SECRET?.trim() || ''
  if (botDelegationSecret && (botDelegationSecret.length < 32 || /\s/.test(botDelegationSecret)))
    throw new Error('TODO_BOT_DELEGATION_SECRET must be at least 32 characters without whitespace')
  const parsedBotDelegationClients = parseCsvList(env.TODO_BOT_DELEGATION_CLIENTS)
  const botDelegationAllowedClients = parsedBotDelegationClients.length > 0
    ? parsedBotDelegationClients
    : ['bot-todo']
  const externalRequireStatusCheck = parseBool(
    env.EXTERNAL_REQUIRE_STATUS_CHECK,
    externalAuthIssuer === OFFICIAL_EXTERNAL_ISSUER
    || Boolean(externalAccountStatusUrl)
    || Boolean(externalAccountStatusSecret),
  )
  const externalRequireAzpMatch = parseBool(env.EXTERNAL_REQUIRE_AZP_MATCH, true)
  const externalDelegateClientAdmission = parseBool(env.EXTERNAL_DELEGATE_CLIENT_ADMISSION, false)
  const delegateClientAdmission
    = externalDelegateClientAdmission
      && externalAuthIssuer === OFFICIAL_EXTERNAL_ISSUER
      && todoResource === OFFICIAL_TODO_RESOURCE
      && externalRequireStatusCheck
      && Boolean(externalAccountStatusUrl)
      && Boolean(externalAccountStatusSecret)
      && externalRequireAzpMatch

  return {
    authMode,
    publicOrigin,
    publicOriginExplicit,
    authOrigin,
    todoResource,
    corsOrigins,
    webClientIds: resolvedWebClientIds,
    trustProxy,
    allowIssuerSwitch,
    databaseUrl,
    databaseCa,
    requireDatabaseUrl,
    externalAuthIssuer,
    expectedAuthIssuer,
    externalJwksUrl,
    externalAuthAlgs,
    externalAuthTyp,
    externalMaxTokenAgeSeconds: parsePositiveInt(env.EXTERNAL_MAX_TOKEN_AGE_SECONDS, 300),
    externalAllowedClientIds: (() => {
      const parsed = parseCsvList(env.EXTERNAL_ALLOWED_CLIENT_IDS)
      if (parsed.length)
        return parsed
      return delegateClientAdmission
        ? ['*']
        : [...DEFAULT_EXTERNAL_ALLOWED_CLIENT_IDS]
    })(),
    externalRequireAzpMatch,
    externalAllowUserinfoAud: parseBool(env.EXTERNAL_ALLOW_USERINFO_AUD, true),
    externalAccountStatusUrl,
    externalAccountStatusSecret,
    externalRequireStatusCheck,
    externalDelegateClientAdmission,
    allowedSubjects: parseCsvList(env.ALLOWED_SUBJECTS || env.TODO_SYNC_ALLOWED_UIDS),
    requireSubjectAllowlist: parseBool(env.REQUIRE_SUBJECT_ALLOWLIST, true),
    integrationEncryptionKey,
    jwtSecret,
    adminUsername,
    adminPassword,
    adminPasswordHash,
    adminPasswordResetToken,
    inviteCode,
    maxUsers,
    allowedWebOrigins,
    androidRedirectUri,
    iosRedirectUri,
    devAllowLocalhost,
    registeredClients,
    msTodoClientId,
    msTodoClientSecret,
    msTodoTenant,
    msTodoTokenEncryptionKey,
    msTodoGraphOrigin,
    msTodoAuthOrigin,
    msTodoCallbackUrl,
    msTodoEnabled,
    attachmentCosBucket,
    attachmentCosRegion,
    attachmentCosSecretId,
    attachmentCosSecretKey,
    attachmentCosSessionToken,
    attachmentCosPublicHost,
    attachmentUserQuotaBytes,
    attachmentMemberQuotaBytes,
    attachmentQuotaUrl,
    attachmentQuotaSecret,
    attachmentsEnabled,
    enforceMembership,
    freeMaxTasks,
    dotFreeManualPushCooldownSeconds,
    deepSeekApiKey: env.DEEPSEEK_API_KEY?.trim(),
    todoPoints: secret
      ? { secret, maxMicroPoints }
      : undefined,
    todoVisionPoints: visionSecret
      ? { secret: visionSecret, maxMicroPoints: visionMaxMicroPoints }
      : undefined,
    smartAddVision,
    membershipUrl,
    membershipAuthorityUrl,
    membershipAuthoritySecret,
    sharedListsMaxOwned,
    sharedListsMaxJoined,
    sharedListsMaxMembersPerList,
    sharedListsMaxTasksPerList,
    sharedListsMaxActiveInvitesPerList,
    botDelegationSecret,
    botDelegationAllowedClients,
  }
}
