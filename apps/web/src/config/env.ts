import type { AuthConfig } from '@/features/auth/types'

export const DEFAULT_AUTH_ORIGIN = 'https://auth.yunle.fun'
export const DEFAULT_API_ORIGIN = 'https://todo-api.yunle.fun'
export const DEFAULT_RESOURCE = DEFAULT_API_ORIGIN
export const TODO_RESOURCE = DEFAULT_RESOURCE
export const TODO_SCOPES = 'openid profile offline_access todos:read todos:write'
export const DEFAULT_CLIENT_ID = 'todo-web'
export const OFFICIAL_DEPLOYMENT_ID = `${DEFAULT_AUTH_ORIGIN}|${DEFAULT_API_ORIGIN}|${DEFAULT_CLIENT_ID}|${DEFAULT_RESOURCE}`

export const DEFAULT_LANDING_URL = 'https://www.yunle.fun/apps/todo'
export const DEFAULT_DOCS_URL = 'https://docs.yunle.fun/apps/todo'
export const DEFAULT_GITHUB_REPO_URL = 'https://github.com/YunLeFun/todo'
export const DEFAULT_GITHUB_RELEASES_URL = 'https://github.com/YunLeFun/todo/releases'
export const DEFAULT_IOS_TESTFLIGHT_URL = 'https://testflight.apple.com/join/5hP2TQn8'
export const DEFAULT_MEMBERSHIP_URL = 'https://www.yunle.fun/pricing'

const RUNTIME_CONFIG_CACHE_KEY = 'yunlefun.todo.runtime-config.v1'

export interface RuntimeTodoConfigOverride {
  authOrigin?: string
  apiOrigin?: string
  resource?: string
  clientId?: string
  appSubtitle?: string
  landingUrl?: string
  docsUrl?: string
  githubRepoUrl?: string
  githubReleasesUrl?: string
  iosAppStoreUrl?: string
  iosTestFlightUrl?: string
  macosAppStoreUrl?: string
  macosDmgUrl?: string
  windowsStoreUrl?: string
  windowsMsixUrl?: string
  androidApkUrl?: string
  membershipUrl?: string
}

export interface TodoClientDownloadsConfig {
  landingUrl: string | null
  docsUrl: string | null
  githubRepoUrl: string | null
  githubReleasesUrl: string | null
  iosAppStoreUrl: string | null
  iosTestFlightUrl: string | null
  macosAppStoreUrl: string | null
  macosDmgUrl: string | null
  windowsStoreUrl: string | null
  windowsMsixUrl: string | null
  androidApkUrl: string | null
  membershipUrl: string | null
}

let activeRuntimeOverride: RuntimeTodoConfigOverride | null = null
let runtimeConfigLoadFailedWithoutCache = false

function normalizeHttpOrigin(raw: unknown): string | undefined {
  if (typeof raw !== 'string')
    return undefined
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!trimmed)
    return undefined
  try {
    const url = new URL(trimmed)
    if (url.protocol !== 'http:' && url.protocol !== 'https:')
      return undefined
    return url.origin
  }
  catch {
    return undefined
  }
}

function normalizeResource(raw: unknown): string | undefined {
  if (typeof raw !== 'string')
    return undefined
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!trimmed)
    return undefined
  try {
    const url = new URL(trimmed)
    if (url.protocol !== 'http:' && url.protocol !== 'https:')
      return undefined
    return trimmed
  }
  catch {
    return undefined
  }
}

function normalizeHttpUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string')
    return undefined
  const trimmed = raw.trim()
  if (!trimmed)
    return undefined
  try {
    const url = new URL(trimmed)
    if (url.protocol !== 'http:' && url.protocol !== 'https:')
      return undefined
    return url.href
  }
  catch {
    return undefined
  }
}

function sanitizeRuntimeOverride(raw: unknown): RuntimeTodoConfigOverride | null {
  if (!raw || typeof raw !== 'object')
    return null
  const candidate = raw as Record<string, unknown>
  const authOrigin = normalizeHttpOrigin(candidate.authOrigin)
  const apiOrigin = normalizeHttpOrigin(candidate.apiOrigin)
  const resource = normalizeResource(candidate.resource)
  const clientId = typeof candidate.clientId === 'string' && candidate.clientId.trim()
    ? candidate.clientId.trim()
    : undefined
  const appSubtitle = typeof candidate.appSubtitle === 'string' && candidate.appSubtitle.trim()
    ? candidate.appSubtitle.trim()
    : undefined
  const landingUrl = normalizeHttpUrl(candidate.landingUrl)
  const docsUrl = normalizeHttpUrl(candidate.docsUrl)
  const githubRepoUrl = normalizeHttpUrl(candidate.githubRepoUrl)
  const githubReleasesUrl = normalizeHttpUrl(candidate.githubReleasesUrl)
  const iosAppStoreUrl = normalizeHttpUrl(candidate.iosAppStoreUrl)
  const iosTestFlightUrl = normalizeHttpUrl(candidate.iosTestFlightUrl)
  const macosAppStoreUrl = normalizeHttpUrl(candidate.macosAppStoreUrl)
  const macosDmgUrl = normalizeHttpUrl(candidate.macosDmgUrl)
  const windowsStoreUrl = normalizeHttpUrl(candidate.windowsStoreUrl)
  const windowsMsixUrl = normalizeHttpUrl(candidate.windowsMsixUrl)
  const androidApkUrl = normalizeHttpUrl(candidate.androidApkUrl)
  const membershipUrl = normalizeHttpUrl(candidate.membershipUrl)
  if (
    !authOrigin
    && !apiOrigin
    && !resource
    && !clientId
    && !appSubtitle
    && !landingUrl
    && !docsUrl
    && !githubRepoUrl
    && !githubReleasesUrl
    && !iosAppStoreUrl
    && !iosTestFlightUrl
    && !macosAppStoreUrl
    && !macosDmgUrl
    && !windowsStoreUrl
    && !windowsMsixUrl
    && !androidApkUrl
    && !membershipUrl
  ) {
    return null
  }
  return {
    ...(authOrigin
      ? { authOrigin }
      : {}),
    ...(apiOrigin
      ? { apiOrigin }
      : {}),
    ...(resource
      ? { resource }
      : {}),
    ...(clientId
      ? { clientId }
      : {}),
    ...(appSubtitle
      ? { appSubtitle }
      : {}),
    ...(landingUrl
      ? { landingUrl }
      : {}),
    ...(docsUrl
      ? { docsUrl }
      : {}),
    ...(githubRepoUrl
      ? { githubRepoUrl }
      : {}),
    ...(githubReleasesUrl
      ? { githubReleasesUrl }
      : {}),
    ...(iosAppStoreUrl
      ? { iosAppStoreUrl }
      : {}),
    ...(iosTestFlightUrl
      ? { iosTestFlightUrl }
      : {}),
    ...(macosAppStoreUrl
      ? { macosAppStoreUrl }
      : {}),
    ...(macosDmgUrl
      ? { macosDmgUrl }
      : {}),
    ...(windowsStoreUrl
      ? { windowsStoreUrl }
      : {}),
    ...(windowsMsixUrl
      ? { windowsMsixUrl }
      : {}),
    ...(androidApkUrl
      ? { androidApkUrl }
      : {}),
    ...(membershipUrl
      ? { membershipUrl }
      : {}),
  }
}

function readCachedRuntimeOverride(): RuntimeTodoConfigOverride | null {
  if (typeof window === 'undefined' || !window.localStorage)
    return null
  try {
    const raw = window.localStorage.getItem(RUNTIME_CONFIG_CACHE_KEY)
    if (!raw)
      return null
    return sanitizeRuntimeOverride(JSON.parse(raw))
  }
  catch {
    return null
  }
}

function writeCachedRuntimeOverride(override: RuntimeTodoConfigOverride): void {
  if (typeof window === 'undefined' || !window.localStorage)
    return
  try {
    window.localStorage.setItem(RUNTIME_CONFIG_CACHE_KEY, JSON.stringify(override))
  }
  catch {
    // Ignore storage quota/security errors.
  }
}

/**
 * Override runtime config in tests. Pass `null` to clear any active override.
 */
export function setRuntimeConfigOverride(override: RuntimeTodoConfigOverride | null): void {
  activeRuntimeOverride = override
    ? sanitizeRuntimeOverride(override)
    : null
  runtimeConfigLoadFailedWithoutCache = false
}

/**
 * Load optional runtime deployment config for Docker / single-container deployments.
 * Static official/EdgeOne builds leave `VITE_RUNTIME_CONFIG_ENDPOINT` unset and skip this fetch.
 */
export async function loadRuntimeConfig(fetchImpl: typeof fetch = fetch): Promise<RuntimeTodoConfigOverride | null> {
  const endpoint = (import.meta.env.VITE_RUNTIME_CONFIG_ENDPOINT || '').trim()
  if (!endpoint)
    return activeRuntimeOverride

  const cached = readCachedRuntimeOverride()
  if (cached)
    activeRuntimeOverride = cached

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 3_000)
  try {
    const response = await fetchImpl(endpoint, {
      method: 'GET',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    })
    if (!response.ok) {
      runtimeConfigLoadFailedWithoutCache = !activeRuntimeOverride
      return activeRuntimeOverride
    }
    const parsed = sanitizeRuntimeOverride(await response.json())
    if (parsed) {
      activeRuntimeOverride = parsed
      runtimeConfigLoadFailedWithoutCache = false
      writeCachedRuntimeOverride(parsed)
    }
    else {
      runtimeConfigLoadFailedWithoutCache = !activeRuntimeOverride
    }
    return activeRuntimeOverride
  }
  catch {
    runtimeConfigLoadFailedWithoutCache = !activeRuntimeOverride
    return activeRuntimeOverride
  }
  finally {
    clearTimeout(timer)
  }
}

export function isRuntimeConfigDegraded(): boolean {
  return runtimeConfigLoadFailedWithoutCache
}

function hashDeploymentString(value: string): string {
  let hash = 0x811C9DC5
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

/**
 * Return an empty suffix for the official deployment (preserving existing local storage),
 * or a deterministic deployment-scoped suffix so custom deployments never share local records.
 */
export function getDeploymentStorageSuffix(config: Pick<AuthConfig, 'authOrigin' | 'apiOrigin' | 'clientId' | 'resource'>): string {
  const deploymentId = getDeploymentId(config)
  if (deploymentId === OFFICIAL_DEPLOYMENT_ID)
    return ''
  return `-${hashDeploymentString(deploymentId)}`
}

/**
 * Build a stable deployment identity string used to partition local OAuth tokens.
 */
export function getDeploymentId(config: Pick<AuthConfig, 'authOrigin' | 'apiOrigin' | 'clientId' | 'resource'>): string {
  return `${config.authOrigin}|${config.apiOrigin}|${config.clientId}|${config.resource}`
}

/**
 * Return the sidebar display subtitle for the current host or configured deployment.
 */
export function getAppSubtitle(): string {
  if (activeRuntimeOverride?.appSubtitle)
    return activeRuntimeOverride.appSubtitle
  if (typeof window !== 'undefined' && window.location?.host)
    return window.location.host
  return 'todo.yunle.fun'
}

/**
 * Resolve runtime endpoints and OAuth client settings from runtime override or Vite env variables.
 */
export function getTodoConfig(): AuthConfig {
  const hasRuntimeEndpoint = Boolean((import.meta.env.VITE_RUNTIME_CONFIG_ENDPOINT || '').trim())
  const sameOriginFallback = hasRuntimeEndpoint && typeof window !== 'undefined' && window.location?.origin
    ? normalizeHttpOrigin(window.location.origin)
    : undefined

  const envAuthOrigin = normalizeHttpOrigin(import.meta.env.VITE_TODO_AUTH_ORIGIN) ?? sameOriginFallback ?? DEFAULT_AUTH_ORIGIN
  const envApiOrigin = normalizeHttpOrigin(import.meta.env.VITE_TODO_API_ORIGIN) ?? sameOriginFallback ?? DEFAULT_API_ORIGIN
  const envClientId = (import.meta.env.VITE_TODO_CLIENT_ID || '').trim() || DEFAULT_CLIENT_ID
  const envResource = normalizeResource(import.meta.env.VITE_TODO_RESOURCE)

  const authOrigin = activeRuntimeOverride?.authOrigin ?? envAuthOrigin
  const apiOrigin = activeRuntimeOverride?.apiOrigin ?? envApiOrigin
  const clientId = activeRuntimeOverride?.clientId ?? envClientId
  // When VITE_TODO_RESOURCE is unset, derive audience from resolved apiOrigin so self-hosted backends work out of the box.
  const resource = activeRuntimeOverride?.resource ?? envResource ?? apiOrigin

  return {
    authOrigin,
    apiOrigin,
    clientId,
    resource,
    scopes: TODO_SCOPES,
  }
}

export const MICROSOFT_GRAPH_ORIGIN = 'https://graph.microsoft.com'
export const MICROSOFT_TODO_SCOPES = 'https://graph.microsoft.com/Tasks.Read'
export const DEFAULT_MS_TODO_CLIENT_ID = 'f0724970-3af8-4449-aea0-c6f982275072'
export const DEFAULT_MS_TODO_TENANT = 'common'

function resolveDownloadUrl(
  runtimeValue: string | undefined,
  envValue: string | undefined,
  fallback?: string,
): string | null {
  if (runtimeValue)
    return runtimeValue
  if (envValue !== undefined) {
    if (envValue.trim() === '')
      return null
    return normalizeHttpUrl(envValue) ?? fallback ?? null
  }
  return fallback ?? null
}

/**
 * Resolve product landing page, documentation, and native client download URLs.
 * Setting an env var explicitly to an empty string hides that link for self-hosted builds.
 */
export function getTodoClientDownloadsConfig(): TodoClientDownloadsConfig {
  const env = import.meta.env
  const fallbackMembershipUrl = getTodoConfig().apiOrigin === DEFAULT_API_ORIGIN
    ? DEFAULT_MEMBERSHIP_URL
    : undefined
  return {
    landingUrl: resolveDownloadUrl(activeRuntimeOverride?.landingUrl, env.VITE_TODO_LANDING_URL, DEFAULT_LANDING_URL),
    docsUrl: resolveDownloadUrl(activeRuntimeOverride?.docsUrl, env.VITE_TODO_DOCS_URL, DEFAULT_DOCS_URL),
    githubRepoUrl: resolveDownloadUrl(activeRuntimeOverride?.githubRepoUrl, env.VITE_TODO_GITHUB_REPO_URL, DEFAULT_GITHUB_REPO_URL),
    githubReleasesUrl: resolveDownloadUrl(activeRuntimeOverride?.githubReleasesUrl, env.VITE_TODO_GITHUB_RELEASES_URL, DEFAULT_GITHUB_RELEASES_URL),
    iosAppStoreUrl: resolveDownloadUrl(activeRuntimeOverride?.iosAppStoreUrl, env.VITE_TODO_IOS_APP_STORE_URL),
    iosTestFlightUrl: resolveDownloadUrl(activeRuntimeOverride?.iosTestFlightUrl, env.VITE_TODO_IOS_TESTFLIGHT_URL, DEFAULT_IOS_TESTFLIGHT_URL),
    macosAppStoreUrl: resolveDownloadUrl(activeRuntimeOverride?.macosAppStoreUrl, env.VITE_TODO_MACOS_APP_STORE_URL),
    macosDmgUrl: resolveDownloadUrl(activeRuntimeOverride?.macosDmgUrl, env.VITE_TODO_MACOS_DMG_URL),
    windowsStoreUrl: resolveDownloadUrl(activeRuntimeOverride?.windowsStoreUrl, env.VITE_TODO_WINDOWS_STORE_URL),
    windowsMsixUrl: resolveDownloadUrl(activeRuntimeOverride?.windowsMsixUrl, env.VITE_TODO_WINDOWS_MSIX_URL),
    androidApkUrl: resolveDownloadUrl(activeRuntimeOverride?.androidApkUrl, env.VITE_TODO_ANDROID_APK_URL),
    membershipUrl: resolveDownloadUrl(activeRuntimeOverride?.membershipUrl, env.VITE_TODO_MEMBERSHIP_URL, fallbackMembershipUrl),
  }
}

export interface MicrosoftImportConfig {
  clientId: string
  tenant: string
  authority: string
  graphOrigin: string
  scopes: string
}

/**
 * Resolve Microsoft Entra ID SPA OAuth2 configuration for one-click Microsoft To Do import.
 */
export function getMicrosoftImportConfig(): MicrosoftImportConfig {
  const clientId = (import.meta.env.VITE_MS_TODO_CLIENT_ID || DEFAULT_MS_TODO_CLIENT_ID).trim() || DEFAULT_MS_TODO_CLIENT_ID
  const tenant = (import.meta.env.VITE_MS_TODO_TENANT || DEFAULT_MS_TODO_TENANT).trim() || DEFAULT_MS_TODO_TENANT

  return {
    clientId,
    tenant,
    authority: `https://login.microsoftonline.com/${encodeURIComponent(tenant)}`,
    graphOrigin: MICROSOFT_GRAPH_ORIGIN,
    scopes: MICROSOFT_TODO_SCOPES,
  }
}
