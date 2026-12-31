import type { AuthPrompt } from '@yunlefun/auth'
import { buildLogoutUrl, hasAuthHintCookie, isSilentAuthError, sanitizeReturnPath } from '@yunlefun/auth'
import { computed, hasInjectionContext, inject, provide, ref } from 'vue'
import { getDeploymentId, getDeploymentStorageSuffix, getTodoConfig, isRuntimeConfigDegraded } from '@/config/env'
import {
  formatAdmissionError,
  formatAuthUiText,
  formatCallbackError,
  formatCodeExchangeError,
} from './error-messages'
import { buildAuthorizeUrl, exchangeAuthorizationCode, extractJwtScopes, fetchUserInfo, OAuthTokenError } from './oauth-client'
import { computeCodeChallenge, consumePendingAuthFlow, generateRandomToken, savePendingAuthFlow } from './pkce'
import { createTokenManager } from './token-manager'

export const PROFILE_VERSION_COOKIE = 'ylf_profile_v'
const PROFILE_TTL_MS = 15 * 60 * 1000
const PROFILE_TTL_WITH_HINT_MS = 6 * 60 * 60 * 1000
const PROFILE_FAILURE_COOLDOWN_MS = 30 * 1000
const PROFILE_HINT_VALUE_RE = /^[\w.-]{1,64}$/
const AUTO_LOGIN_ATTEMPT_KEY = 'ylf:todo:auto-login:v1'
const GUEST_MIGRATION_PROMPT_KEY = 'ylf:todo:guest-migration-prompt:v1'
const SILENT_SKIP_PATHS = new Set(['/auth/callback', '/import/microsoft/callback', '/join'])

export interface PendingGuestMigrationTarget {
  uid: string
  sessionId: string | null
}

/**
 * Read and sanitize the parent-domain profile version cookie (`ylf_profile_v`).
 *
 * @param cookieString - Optional cookie header/string; defaults to `document.cookie`
 * @returns Validated opaque profile version token, or `null` if absent/invalid
 */
export function readProfileVersionCookie(cookieString?: string | null): string | null {
  const fallbackCookie = typeof document !== 'undefined'
    ? document.cookie
    : ''
  const raw = cookieString ?? fallbackCookie
  if (typeof raw !== 'string' || !raw)
    return null
  for (const segment of raw.split(';')) {
    const eqIndex = segment.indexOf('=')
    if (eqIndex <= 0)
      continue
    const name = segment.slice(0, eqIndex).trim()
    if (name !== PROFILE_VERSION_COOKIE)
      continue
    const rawValue = segment.slice(eqIndex + 1).trim()
    if (!rawValue)
      return null
    let decoded = rawValue
    try {
      decoded = decodeURIComponent(rawValue).trim()
    }
    catch {
      decoded = rawValue
    }
    return PROFILE_HINT_VALUE_RE.test(decoded)
      ? decoded
      : null
  }
  return null
}

function shouldSkipSilentLogin(pathname: string): boolean {
  const normalized = normalizeRoutePath(pathname)
  return SILENT_SKIP_PATHS.has(normalized) || normalized.startsWith('/join/')
}

const config = getTodoConfig()
export const sharedTokenManager = createTokenManager({ config })

const callbackRetryReturnTo = ref<string>()
const snapshot = ref(sharedTokenManager.getSnapshot())
sharedTokenManager.subscribe((next) => {
  const prev = snapshot.value
  snapshot.value = next
  if (prev.uid !== next.uid || prev.sessionId !== next.sessionId || prev.status !== next.status)
    callbackRetryReturnTo.value = undefined
})

const profileRefreshing = ref(false)
let inFlightProfileRefresh: { key: string, fetchesProfile: boolean, promise: Promise<void> } | null = null
let lastProfileFailure: { key: string, at: number } | null = null

export type CallbackResult
  = | { outcome: 'authenticated', subject: string, returnTo: string, silent: boolean }
    | { outcome: 'silent_ignored', returnTo: string }

export class UpgradeAuthAbortedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UpgradeAuthAbortedError'
  }
}

export class AccountAccessDeniedError extends Error {
  constructor(message: string, readonly title = '此账号暂无访问权限') {
    super(message)
    this.name = 'AccountAccessDeniedError'
  }
}

export class PhoneVerificationRequiredError extends Error {
  readonly settingsUrl: string

  constructor(message: string, settingsUrl = 'https://www.yunle.fun/settings?tab=security') {
    super(message)
    this.name = 'PhoneVerificationRequiredError'
    this.settingsUrl = settingsUrl
  }
}

function normalizeRoutePath(pathname: string): string {
  if (pathname === '/')
    return '/'
  return pathname.replace(/\/+$/, '') || '/'
}

function autoLoginStorageKey(): string {
  return `${AUTO_LOGIN_ATTEMPT_KEY}${getDeploymentStorageSuffix(config)}`
}

function readAutoLoginFlag(): string | null {
  if (typeof window === 'undefined' || !window.sessionStorage)
    return null
  try {
    return window.sessionStorage.getItem(autoLoginStorageKey())
  }
  catch {
    return null
  }
}

function writeAutoLoginFlag(value: 'attempted' | 'logged_out'): void {
  if (typeof window === 'undefined' || !window.sessionStorage)
    return
  try {
    window.sessionStorage.setItem(autoLoginStorageKey(), value)
  }
  catch {
    // Ignore restricted sessionStorage errors.
  }
}

function clearAutoLoginFlag(): void {
  if (typeof window === 'undefined' || !window.sessionStorage)
    return
  try {
    window.sessionStorage.removeItem(autoLoginStorageKey())
  }
  catch {
    // Ignore restricted sessionStorage errors.
  }
}

function guestMigrationStorageKey(): string {
  return `${GUEST_MIGRATION_PROMPT_KEY}${getDeploymentStorageSuffix(config)}`
}

function readPendingGuestMigrationFromStorage(): PendingGuestMigrationTarget | null {
  if (typeof window === 'undefined' || !window.sessionStorage)
    return null
  try {
    const raw = window.sessionStorage.getItem(guestMigrationStorageKey())
    if (!raw)
      return null
    const parsed = JSON.parse(raw) as Partial<PendingGuestMigrationTarget>
    if (typeof parsed?.uid !== 'string' || !parsed.uid)
      return null
    return {
      uid: parsed.uid,
      sessionId: typeof parsed.sessionId === 'string'
        ? parsed.sessionId
        : null,
    }
  }
  catch {
    return null
  }
}

function writePendingGuestMigrationToStorage(target: PendingGuestMigrationTarget | null): boolean {
  if (typeof window === 'undefined' || !window.sessionStorage)
    return false
  try {
    if (target)
      window.sessionStorage.setItem(guestMigrationStorageKey(), JSON.stringify(target))
    else
      window.sessionStorage.removeItem(guestMigrationStorageKey())
    return true
  }
  catch {
    return false
  }
}

const pendingGuestMigrationTarget = ref<PendingGuestMigrationTarget | null>(readPendingGuestMigrationFromStorage())

export function markPendingGuestMigrationPrompt(uid: string, sessionId: string | null): void {
  const next: PendingGuestMigrationTarget = { uid, sessionId }
  pendingGuestMigrationTarget.value = next
  writePendingGuestMigrationToStorage(next)
}

export function clearPendingGuestMigrationPrompt(): void {
  pendingGuestMigrationTarget.value = null
  writePendingGuestMigrationToStorage(null)
}

export function consumePendingGuestMigrationPrompt(uid: string, sessionId: string | null): boolean {
  const current = readPendingGuestMigrationFromStorage() ?? pendingGuestMigrationTarget.value
  clearPendingGuestMigrationPrompt()
  if (!current)
    return false
  return current.uid === uid && current.sessionId === sessionId
}

function resolveSafeReturnTo(raw?: string): string {
  return sanitizeReturnPath(raw ?? '/', {
    fallback: '/',
    blockedPaths: ['/auth/callback', '/import/microsoft/callback'],
  })
}

function resolveHttpOrigin(raw: string): string {
  try {
    return new URL(raw).origin
  }
  catch {
    return raw.trim().replace(/\/+$/, '')
  }
}

function isLoopbackHttpOrigin(raw: string): boolean {
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)
  }
  catch {
    return false
  }
}

const loginReturnToKey = Symbol('loginReturnTo')

/**
 * Reactive authentication composable for the Todo Web SPA.
 */
export function useAuth(loginReturnTo?: () => string | undefined) {
  // Share the workspace target with login buttons in descendant components.
  if (loginReturnTo)
    provide(loginReturnToKey, loginReturnTo)
  const defaultReturnTo = loginReturnTo ?? (hasInjectionContext()
    ? inject<(() => string | undefined) | undefined>(loginReturnToKey, undefined)
    : undefined)
  const status = computed(() => snapshot.value.status)
  const uid = computed(() => snapshot.value.uid)
  const sessionId = computed(() => snapshot.value.sessionId)
  const profile = computed(() => snapshot.value.profile)
  const displayName = computed(() => {
    const p = snapshot.value.profile
    return p?.name || p?.preferredUsername || snapshot.value.uid
  })
  const avatarUrl = computed(() => snapshot.value.profile?.avatarUrl ?? null)
  const isAuthenticated = computed(() => snapshot.value.status === 'authenticated')
  const needsReauth = computed(() => snapshot.value.status === 'reauth_required')
  const reauthReason = computed(() => snapshot.value.reauthReason ?? null)
  const needsProfileScopeUpgrade = computed(
    () => snapshot.value.status === 'authenticated' && snapshot.value.profileScopeGranted === false,
  )
  const refreshingProfile = computed(() => profileRefreshing.value)
  const canGlobalSignOut = computed(
    () => resolveHttpOrigin(config.authOrigin) !== resolveHttpOrigin(config.apiOrigin),
  )

  async function beginAuthFlow(
    prompt?: AuthPrompt,
    extra?: {
      expectedUpgradeUid?: string
      expectedUpgradeSessionId?: string
      silent?: boolean
      returnTo?: string
    },
  ): Promise<void> {
    if (isRuntimeConfigDegraded())
      throw new Error(formatAuthUiText().runtimeConfigDegraded)
    const isSilent = extra?.silent === true || prompt === 'none'

    // Returning to local mode after a manual denial must not launch another silent flow.
    writeAutoLoginFlag('attempted')
    const redirectUri = `${window.location.origin}/auth/callback`
    const state = generateRandomToken(24)
    const nonce = generateRandomToken(24)
    const codeVerifier = generateRandomToken(32)
    const codeChallenge = await computeCodeChallenge(codeVerifier)
    const returnTo = resolveSafeReturnTo(
      extra?.returnTo ?? defaultReturnTo?.() ?? `${window.location.pathname}${window.location.search}${window.location.hash}`,
    )

    savePendingAuthFlow({
      state,
      nonce,
      codeVerifier,
      redirectUri,
      deploymentId: getDeploymentId(config),
      ...(extra?.expectedUpgradeUid
        ? { expectedUpgradeUid: extra.expectedUpgradeUid }
        : {}),
      ...(extra?.expectedUpgradeSessionId
        ? { expectedUpgradeSessionId: extra.expectedUpgradeSessionId }
        : {}),
      ...(isSilent
        ? { silent: true }
        : {}),
      returnTo,
      createdAt: Date.now(),
    }, window.sessionStorage, getDeploymentStorageSuffix(config))

    window.location.assign(buildAuthorizeUrl(config, {
      redirectUri,
      state,
      nonce,
      codeChallenge,
      prompt,
    }))
  }

  async function startLogin(options?: { returnTo?: string }): Promise<void> {
    return beginAuthFlow(undefined, options)
  }

  async function trySilentLogin(options?: { returnTo?: string, force?: boolean }): Promise<boolean> {
    if (typeof window === 'undefined' || typeof document === 'undefined')
      return false
    if (isRuntimeConfigDegraded())
      return false
    const currentStatus = sharedTokenManager.getSnapshot().status
    if (currentStatus === 'authenticated' || currentStatus === 'reauth_required')
      return false
    if (typeof navigator !== 'undefined' && navigator.onLine === false)
      return false
    if (shouldSkipSilentLogin(window.location.pathname))
      return false

    if (options?.force !== true) {
      if (!hasAuthHintCookie(document.cookie))
        return false
      if (readAutoLoginFlag())
        return false
    }

    await beginAuthFlow('none', {
      silent: true,
      returnTo: options?.returnTo,
    })
    return true
  }

  async function upgradeProfileScope(): Promise<void> {
    return beginAuthFlow(undefined, {
      expectedUpgradeUid: snapshot.value.uid ?? undefined,
      expectedUpgradeSessionId: snapshot.value.sessionId ?? undefined,
    })
  }

  async function switchAccount(options?: { returnTo?: string }): Promise<void> {
    return beginAuthFlow('login select_account', options)
  }

  async function completeCallback(searchParams: URLSearchParams): Promise<CallbackResult> {
    const ui = formatAuthUiText()
    callbackRetryReturnTo.value = undefined
    if (isRuntimeConfigDegraded())
      throw new Error(ui.runtimeConfigDegraded)

    const expectedIssuer = `${config.authOrigin}/api/auth`
    const iss = searchParams.get('iss')?.trim()
    if (iss && iss !== expectedIssuer)
      throw new Error(ui.issuerMismatch)

    const oauthError = searchParams.get('error')
    const state = searchParams.get('state') || ''
    const code = searchParams.get('code') || ''
    if (!state || (!code && !oauthError) || (code && oauthError))
      throw new Error(ui.invalidCallbackParams)

    const flow = consumePendingAuthFlow(
      state,
      window.sessionStorage,
      Date.now(),
      getDeploymentStorageSuffix(config),
      getDeploymentId(config),
    )
    if (!flow)
      throw new Error(ui.flowExpired)

    const returnTo = resolveSafeReturnTo(flow.returnTo)
    callbackRetryReturnTo.value = returnTo
    if (oauthError) {
      if (flow.silent && (isSilentAuthError(oauthError) || oauthError === 'access_denied')) {
        callbackRetryReturnTo.value = undefined
        return { outcome: 'silent_ignored', returnTo }
      }
      throw new Error(formatCallbackError(oauthError))
    }

    function handleForbidden(error?: OAuthTokenError): CallbackResult {
      if (flow?.silent) {
        callbackRetryReturnTo.value = undefined
        return { outcome: 'silent_ignored', returnTo }
      }
      const formatted = formatAdmissionError(error?.code, returnTo)
      if (formatted.kind === 'phone')
        throw new PhoneVerificationRequiredError(formatted.message)
      throw new AccountAccessDeniedError(formatted.message, formatted.title)
    }

    let tokens
    try {
      tokens = await exchangeAuthorizationCode(config, {
        code,
        redirectUri: flow.redirectUri,
        codeVerifier: flow.codeVerifier,
      })
    }
    catch (error) {
      if (error instanceof OAuthTokenError && error.status === 403)
        return handleForbidden(error)
      if (error instanceof OAuthTokenError)
        throw new Error(formatCodeExchangeError(error.status, error.code, error.message))
      throw error
    }

    // Confirm authoritative subject from GET /v1/todos/sync before binding local session & UID partition.
    const probe = await fetch(`${config.apiOrigin}/v1/todos/sync?cursor=0&limit=1`, {
      method: 'GET',
      credentials: 'omit',
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
      },
    })

    if (!probe.ok) {
      if (probe.status === 403)
        return handleForbidden()
      throw new Error(`核对账号主体失败（HTTP ${probe.status}）`)
    }

    const subject = probe.headers.get('Yunle-Todo-Subject')?.trim()
    if (!subject)
      throw new Error('同步服务未返回 Yunle-Todo-Subject 响应头，请检查服务端 CORS exposedHeaders 配置')

    if (flow.expectedUpgradeUid && flow.expectedUpgradeUid !== subject) {
      callbackRetryReturnTo.value = undefined
      throw new UpgradeAuthAbortedError(`当前云乐坊登录账号（${subject}）与待升级账号（${flow.expectedUpgradeUid}）不一致，已取消切换；请返回菜单并使用「切换云乐坊账号」`)
    }

    let resolvedProfile = null
    const jwtScopes = extractJwtScopes(tokens.access_token)
    const grantedScopes = jwtScopes
      ?? (tokens.scope?.trim()
        ? tokens.scope.trim().split(/\s+/).filter(Boolean)
        : null)
    const missingProfileScope = Boolean(
      grantedScopes
      && config.scopes.split(/\s+/).includes('profile')
      && !grantedScopes.includes('profile'),
    )
    if (!missingProfileScope) {
      const capturedHintVersion = readProfileVersionCookie()
      try {
        const userInfo = await fetchUserInfo(config, tokens.access_token)
        if (userInfo.sub === subject) {
          resolvedProfile = capturedHintVersion
            ? { ...userInfo.profile, hintVersion: capturedHintVersion }
            : userInfo.profile
        }
      }
      catch {
        // Best-effort profile enrichment must never block login completion.
      }
    }

    if (flow.expectedUpgradeUid) {
      const active = sharedTokenManager.getSnapshot()
      if (
        active.status !== 'authenticated'
        || active.uid !== flow.expectedUpgradeUid
        || (flow.expectedUpgradeSessionId && active.sessionId !== flow.expectedUpgradeSessionId)
      ) {
        callbackRetryReturnTo.value = undefined
        throw new UpgradeAuthAbortedError('授权期间当前账号已退出或已在其他标签页切换，已取消本次授权升级')
      }
    }

    callbackRetryReturnTo.value = undefined
    clearAutoLoginFlag()
    lastProfileFailure = null
    const previousStatus = sharedTokenManager.getSnapshot().status
    sharedTokenManager.setSession(subject, tokens, resolvedProfile)
    if (previousStatus === 'guest')
      markPendingGuestMigrationPrompt(subject, sharedTokenManager.getSnapshot().sessionId)
    else
      clearPendingGuestMigrationPrompt()
    return {
      outcome: 'authenticated',
      subject,
      returnTo,
      silent: flow.silent === true,
    }
  }

  async function refreshProfile(options?: { force?: boolean }): Promise<void> {
    const current = sharedTokenManager.getSnapshot()
    if (current.status !== 'authenticated' || !current.uid || !current.sessionId)
      return
    if (typeof navigator !== 'undefined' && navigator.onLine === false)
      return

    const force = options?.force === true
    if (!force && current.profileScopeGranted === false)
      return

    const currentHintVersion = readProfileVersionCookie()
    const hintMismatch = Boolean(currentHintVersion) && currentHintVersion !== current.profile?.hintVersion
    const effectiveTtlMs = currentHintVersion && !hintMismatch
      ? PROFILE_TTL_WITH_HINT_MS
      : PROFILE_TTL_MS
    const lastUpdated = current.profile?.updatedAt ?? 0
    const age = Date.now() - lastUpdated
    const profileFresh = !hintMismatch && lastUpdated > 0 && age >= 0 && age < effectiveTtlMs
    const grantUnknown = current.profileScopeGranted === null
    if (!force && !grantUnknown && profileFresh)
      return

    const expectedUid = current.uid
    const expectedSessionId = current.sessionId
    const refreshKey = `${expectedUid}:${expectedSessionId}`
    const needsFetch = force || !profileFresh

    if (!force && needsFetch && lastProfileFailure?.key === refreshKey && Date.now() - lastProfileFailure.at < PROFILE_FAILURE_COOLDOWN_MS)
      return

    if (inFlightProfileRefresh?.key === refreshKey) {
      if (needsFetch && !inFlightProfileRefresh.fetchesProfile) {
        await inFlightProfileRefresh.promise
        return refreshProfile(options)
      }
      return inFlightProfileRefresh.promise
    }

    const capturedHintVersion = currentHintVersion
    if (needsFetch)
      profileRefreshing.value = true

    const promise = (async () => {
      try {
        const accessToken = await sharedTokenManager.getAccessToken({
          expectedUid,
          expectedSessionId,
        })
        const latestBeforeFetch = sharedTokenManager.getSnapshot()
        if (latestBeforeFetch.uid !== expectedUid || latestBeforeFetch.sessionId !== expectedSessionId)
          return

        const requiresProfileScope = config.scopes.split(/\s+/).includes('profile')
        const grantedScopes = extractJwtScopes(accessToken)
        if (requiresProfileScope && grantedScopes !== null) {
          const hasProfileScope = grantedScopes.includes('profile')
          if (latestBeforeFetch.profileScopeGranted === null)
            sharedTokenManager.updateProfileScopeGranted(expectedUid, expectedSessionId, hasProfileScope, { onlyIfUnknown: true })
          if (!hasProfileScope)
            return
        }

        if (!force && profileFresh)
          return

        let info
        try {
          info = await fetchUserInfo(config, accessToken)
        }
        catch (err) {
          if (err instanceof OAuthTokenError && err.status === 401) {
            const refreshedToken = await sharedTokenManager.getAccessToken({
              forceRefresh: true,
              expectedUid,
              expectedSessionId,
            })
            const latestAfterRetryToken = sharedTokenManager.getSnapshot()
            if (latestAfterRetryToken.uid !== expectedUid || latestAfterRetryToken.sessionId !== expectedSessionId)
              return
            info = await fetchUserInfo(config, refreshedToken)
          }
          else {
            throw err
          }
        }
        if (info.sub !== expectedUid)
          return

        const latest = sharedTokenManager.getSnapshot()
        if (latest.uid !== expectedUid || latest.sessionId !== expectedSessionId)
          return

        if (lastProfileFailure?.key === refreshKey)
          lastProfileFailure = null

        const hasClaims = Boolean(info.profile.name || info.profile.preferredUsername || info.profile.avatarUrl)
        const nextProfile = hasClaims
          ? {
              ...info.profile,
              ...(capturedHintVersion
                ? { hintVersion: capturedHintVersion }
                : {}),
            }
          : {
              ...(latest.profile?.name
                ? { name: latest.profile.name }
                : {}),
              ...(latest.profile?.preferredUsername
                ? { preferredUsername: latest.profile.preferredUsername }
                : {}),
              ...(latest.profile?.avatarUrl
                ? { avatarUrl: latest.profile.avatarUrl }
                : {}),
              updatedAt: info.profile.updatedAt,
              ...(capturedHintVersion
                ? { hintVersion: capturedHintVersion }
                : {}),
            }
        sharedTokenManager.updateProfile(expectedUid, expectedSessionId, nextProfile)
      }
      catch {
        // Silently ignore transient or legacy pre-profile errors, with cooldown for non-force retries.
        if (needsFetch) {
          lastProfileFailure = {
            key: refreshKey,
            at: Date.now(),
          }
        }
      }
      finally {
        if (inFlightProfileRefresh?.key === refreshKey)
          inFlightProfileRefresh = null
        if (needsFetch)
          profileRefreshing.value = false
      }
    })()

    inFlightProfileRefresh = { key: refreshKey, fetchesProfile: needsFetch, promise }
    return promise
  }

  function signOut(): void {
    callbackRetryReturnTo.value = undefined
    lastProfileFailure = null
    clearPendingGuestMigrationPrompt()
    writeAutoLoginFlag('logged_out')
    sharedTokenManager.clearSession()
  }

  function signOutGlobal(options?: { postLogoutRedirectUri?: string }): void {
    callbackRetryReturnTo.value = undefined
    lastProfileFailure = null
    clearPendingGuestMigrationPrompt()
    writeAutoLoginFlag('logged_out')
    sharedTokenManager.clearSession()
    if (typeof window === 'undefined')
      return
    const authOrigin = resolveHttpOrigin(config.authOrigin)
    const postLogoutRedirectUri = options?.postLogoutRedirectUri ?? `${window.location.origin}/`
    const logoutUrl = buildLogoutUrl({
      clientId: config.clientId,
      issuer: `${authOrigin}/api/auth`,
      logoutEndpoint: `${authOrigin}/logout`,
      postLogoutRedirectUri,
      allowLocalhostHttp: isLoopbackHttpOrigin(authOrigin) || isLoopbackHttpOrigin(postLogoutRedirectUri),
    })
    window.location.assign(logoutUrl)
  }

  return {
    config,
    status,
    uid,
    sessionId,
    profile,
    displayName,
    avatarUrl,
    isAuthenticated,
    needsReauth,
    reauthReason,
    needsProfileScopeUpgrade,
    refreshingProfile,
    canGlobalSignOut,
    callbackRetryReturnTo,
    startLogin,
    trySilentLogin,
    upgradeProfileScope,
    switchAccount,
    completeCallback,
    refreshProfile,
    signOut,
    signOutGlobal,
  }
}
