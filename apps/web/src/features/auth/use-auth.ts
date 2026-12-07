import type { AuthPrompt } from '@yunlefun/auth'
import { buildLogoutUrl, hasAuthHintCookie, isSilentAuthError, sanitizeReturnPath } from '@yunlefun/auth'
import { computed, ref } from 'vue'
import { getDeploymentId, getDeploymentStorageSuffix, getTodoConfig, isRuntimeConfigDegraded } from '@/config/env'
import { buildAuthorizeUrl, exchangeAuthorizationCode, extractJwtScopes, fetchUserInfo } from './oauth-client'
import { computeCodeChallenge, consumePendingAuthFlow, generateRandomToken, savePendingAuthFlow } from './pkce'
import { createTokenManager } from './token-manager'

const PROFILE_TTL_MS = 15 * 60 * 1000
const AUTO_LOGIN_ATTEMPT_KEY = 'ylf:todo:auto-login:v1'
const SILENT_SKIP_PATHS = new Set(['/auth/callback', '/import/microsoft/callback'])

const config = getTodoConfig()
export const sharedTokenManager = createTokenManager({ config })

const snapshot = ref(sharedTokenManager.getSnapshot())
sharedTokenManager.subscribe((next) => {
  snapshot.value = next
})

let inFlightProfileRefresh: { key: string, promise: Promise<void> } | null = null

export type CallbackResult
  = | { outcome: 'authenticated', subject: string, returnTo: string, silent: boolean }
    | { outcome: 'silent_ignored', returnTo: string }

export class UpgradeAuthAbortedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UpgradeAuthAbortedError'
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

/**
 * Reactive authentication composable for the Todo Web SPA.
 */
export function useAuth() {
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
  const needsProfileScopeUpgrade = computed(
    () => snapshot.value.status === 'authenticated' && snapshot.value.profileScopeGranted === false,
  )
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
      throw new Error('未能加载服务端运行配置，请刷新页面后重试')
    const isSilent = extra?.silent === true || prompt === 'none'
    if (!isSilent)
      clearAutoLoginFlag()

    const redirectUri = `${window.location.origin}/auth/callback`
    const state = generateRandomToken(24)
    const nonce = generateRandomToken(24)
    const codeVerifier = generateRandomToken(32)
    const codeChallenge = await computeCodeChallenge(codeVerifier)
    const returnTo = resolveSafeReturnTo(
      extra?.returnTo ?? `${window.location.pathname}${window.location.search}${window.location.hash}`,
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

  async function startLogin(): Promise<void> {
    return beginAuthFlow()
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
    if (SILENT_SKIP_PATHS.has(normalizeRoutePath(window.location.pathname)))
      return false

    if (options?.force !== true) {
      if (!hasAuthHintCookie(document.cookie))
        return false
      if (readAutoLoginFlag())
        return false
    }

    writeAutoLoginFlag('attempted')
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

  async function switchAccount(): Promise<void> {
    return beginAuthFlow('login select_account')
  }

  async function completeCallback(searchParams: URLSearchParams): Promise<CallbackResult> {
    if (isRuntimeConfigDegraded())
      throw new Error('未能加载服务端运行配置，请刷新页面后重试')

    const expectedIssuer = `${config.authOrigin}/api/auth`
    const iss = searchParams.get('iss')?.trim()
    if (iss && iss !== expectedIssuer)
      throw new Error('授权签发方不匹配，请重新发起登录')

    const oauthError = searchParams.get('error')
    const state = searchParams.get('state') || ''
    if (oauthError) {
      if (state && isSilentAuthError(oauthError)) {
        const silentFlow = consumePendingAuthFlow(
          state,
          window.sessionStorage,
          Date.now(),
          getDeploymentStorageSuffix(config),
          getDeploymentId(config),
        )
        if (silentFlow?.silent) {
          return {
            outcome: 'silent_ignored',
            returnTo: resolveSafeReturnTo(silentFlow.returnTo),
          }
        }
      }
      const description = searchParams.get('error_description') || oauthError
      throw new Error(`授权未完成：${description}`)
    }

    const code = searchParams.get('code') || ''
    if (!code || !state)
      throw new Error('回调参数缺少授权码或状态校验')

    const flow = consumePendingAuthFlow(
      state,
      window.sessionStorage,
      Date.now(),
      getDeploymentStorageSuffix(config),
      getDeploymentId(config),
    )
    if (!flow)
      throw new Error('授权会话已过期或状态不匹配，请重新发起登录')

    const tokens = await exchangeAuthorizationCode(config, {
      code,
      redirectUri: flow.redirectUri,
      codeVerifier: flow.codeVerifier,
    })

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
        throw new Error('当前账号尚未开通云待办访问权限，请确认生产白名单或账号状态')
      throw new Error(`核对账号主体失败（HTTP ${probe.status}）`)
    }

    const subject = probe.headers.get('Yunle-Todo-Subject')?.trim()
    if (!subject)
      throw new Error('同步服务未返回 Yunle-Todo-Subject 响应头，请检查服务端 CORS exposedHeaders 配置')

    if (flow.expectedUpgradeUid && flow.expectedUpgradeUid !== subject)
      throw new UpgradeAuthAbortedError(`当前云乐坊登录账号（${subject}）与待升级账号（${flow.expectedUpgradeUid}）不一致，已取消切换；请返回菜单并使用「切换云乐坊账号」`)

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
      try {
        const userInfo = await fetchUserInfo(config, tokens.access_token)
        if (userInfo.sub === subject)
          resolvedProfile = userInfo.profile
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
        throw new UpgradeAuthAbortedError('授权期间当前账号已退出或已在其他标签页切换，已取消本次授权升级')
      }
    }

    clearAutoLoginFlag()
    sharedTokenManager.setSession(subject, tokens, resolvedProfile)
    return {
      outcome: 'authenticated',
      subject,
      returnTo: resolveSafeReturnTo(flow.returnTo),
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

    const lastUpdated = current.profile?.updatedAt ?? 0
    const age = Date.now() - lastUpdated
    const profileFresh = lastUpdated > 0 && age >= 0 && age < PROFILE_TTL_MS
    const grantUnknown = current.profileScopeGranted === null
    if (!force && !grantUnknown && profileFresh)
      return

    const expectedUid = current.uid
    const expectedSessionId = current.sessionId
    const refreshKey = `${expectedUid}:${expectedSessionId}`

    if (inFlightProfileRefresh?.key === refreshKey)
      return inFlightProfileRefresh.promise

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

        const info = await fetchUserInfo(config, accessToken)
        if (info.sub !== expectedUid)
          return

        const latest = sharedTokenManager.getSnapshot()
        if (latest.uid !== expectedUid || latest.sessionId !== expectedSessionId)
          return

        const hasClaims = Boolean(info.profile.name || info.profile.preferredUsername || info.profile.avatarUrl)
        const nextProfile = hasClaims
          ? info.profile
          : {
              ...(latest.profile ?? {}),
              updatedAt: info.profile.updatedAt,
            }
        sharedTokenManager.updateProfile(expectedUid, expectedSessionId, nextProfile)
      }
      catch {
        // Silently ignore transient or legacy pre-profile errors.
      }
      finally {
        if (inFlightProfileRefresh?.key === refreshKey)
          inFlightProfileRefresh = null
      }
    })()

    inFlightProfileRefresh = { key: refreshKey, promise }
    return promise
  }

  function signOut(): void {
    writeAutoLoginFlag('logged_out')
    sharedTokenManager.clearSession()
  }

  function signOutGlobal(options?: { postLogoutRedirectUri?: string }): void {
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
    needsProfileScopeUpgrade,
    canGlobalSignOut,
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
