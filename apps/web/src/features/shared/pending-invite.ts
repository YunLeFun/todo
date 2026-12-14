import type { AuthConfig } from '@/features/auth/types'
import { getDeploymentId, getDeploymentStorageSuffix, OFFICIAL_DEPLOYMENT_ID } from '@/config/env'

const PENDING_INVITE_KEY = 'yunlefun.todo.pending_invite.v1'
export const PENDING_INVITE_TTL_MS = 15 * 60 * 1000
const INVITE_TOKEN_RE = /^[\w-]{20,128}$/

export interface PendingInviteRecord {
  token: string
  deploymentId: string
  createdAt: number
}

function pendingInviteStorageKey(config: AuthConfig): string {
  return `${PENDING_INVITE_KEY}${getDeploymentStorageSuffix(config)}`
}

export function normalizeToken(raw: string | null | undefined): string | null {
  if (!raw)
    return null
  const trimmed = raw.trim()
  return INVITE_TOKEN_RE.test(trimmed)
    ? trimmed
    : null
}

function extractTokenFromHash(hash: string): string | null {
  if (!hash)
    return null
  const stripped = hash.startsWith('#')
    ? hash.slice(1)
    : hash
  if (!stripped)
    return null
  const params = new URLSearchParams(stripped)
  return normalizeToken(params.get('token'))
}

/**
 * Extract invite token from a raw token string or URL fragment (`#token=...`).
 * Any query-string parameter (including `?token=...` or `?a=1&token=...`) is rejected.
 */
export function extractInviteTokenFromInput(rawInput: string | null | undefined): string | null {
  if (!rawInput)
    return null
  const trimmed = rawInput.trim()
  if (!trimmed)
    return null
  const direct = normalizeToken(trimmed)
  if (direct)
    return direct
  if (trimmed.startsWith('#'))
    return extractTokenFromHash(trimmed)
  if (trimmed.startsWith('/join#') || trimmed.startsWith('/join/#')) {
    const hashIdx = trimmed.indexOf('#')
    return extractTokenFromHash(trimmed.slice(hashIdx))
  }
  if (trimmed.includes('://')) {
    try {
      const parsed = new URL(trimmed)
      if (!parsed.hash)
        return null
      const isHttp = parsed.protocol === 'http:' || parsed.protocol === 'https:'
      const isJoinPath = parsed.pathname === '/join' || parsed.pathname === '/join/'
      if (isHttp && !isJoinPath)
        return null
      return extractTokenFromHash(parsed.hash)
    }
    catch {
      return null
    }
  }
  return null
}

export function savePendingInvite(
  config: AuthConfig,
  token: string,
  storage: Storage | null = typeof window !== 'undefined'
    ? window.sessionStorage
    : null,
  now = Date.now(),
): PendingInviteRecord | null {
  const normalized = normalizeToken(token)
  if (!normalized || !storage)
    return null
  const record: PendingInviteRecord = {
    token: normalized,
    deploymentId: getDeploymentId(config) || OFFICIAL_DEPLOYMENT_ID,
    createdAt: now,
  }
  try {
    storage.setItem(pendingInviteStorageKey(config), JSON.stringify(record))
    return record
  }
  catch {
    return null
  }
}

export function readPendingInvite(
  config: AuthConfig,
  storage: Storage | null = typeof window !== 'undefined'
    ? window.sessionStorage
    : null,
  now = Date.now(),
): PendingInviteRecord | null {
  if (!storage)
    return null
  const key = pendingInviteStorageKey(config)
  const raw = storage.getItem(key)
  if (!raw)
    return null

  try {
    const parsed = JSON.parse(raw) as Partial<PendingInviteRecord>
    const token = normalizeToken(parsed.token)
    const expectedDeployment = getDeploymentId(config) || OFFICIAL_DEPLOYMENT_ID
    const createdAt = typeof parsed.createdAt === 'number'
      ? parsed.createdAt
      : 0
    if (
      !token
      || parsed.deploymentId !== expectedDeployment
      || !Number.isFinite(createdAt)
      || now - createdAt > PENDING_INVITE_TTL_MS
      || now < createdAt - 60_000
    ) {
      storage.removeItem(key)
      return null
    }
    return {
      token,
      deploymentId: expectedDeployment,
      createdAt,
    }
  }
  catch {
    storage.removeItem(key)
    return null
  }
}

export function clearPendingInvite(
  config: AuthConfig,
  storage: Storage | null = typeof window !== 'undefined'
    ? window.sessionStorage
    : null,
): void {
  if (!storage)
    return
  try {
    storage.removeItem(pendingInviteStorageKey(config))
  }
  catch {
    // Ignore restricted sessionStorage errors.
  }
}

/**
 * Capture a shared-list invite token from `/join#token=...` fragment ONLY,
 * persist it in deployment-scoped sessionStorage, and scrub the URL before router mount.
 */
export function capturePendingInviteFromWindow(
  config: AuthConfig,
  win: Pick<Window, 'location' | 'history' | 'sessionStorage'> | undefined = typeof window !== 'undefined'
    ? window
    : undefined,
  now = Date.now(),
): PendingInviteRecord | null {
  if (!win)
    return null

  const pathname = win.location.pathname
  const isJoinBase = pathname === '/join' || pathname === '/join/'
  if (!isJoinBase)
    return null

  const token = extractTokenFromHash(win.location.hash)

  let saved: PendingInviteRecord | null = null
  if (token)
    saved = savePendingInvite(config, token, win.sessionStorage, now)

  if (win.location.pathname !== '/join' || win.location.hash || win.location.search)
    win.history.replaceState(win.history.state, '', '/join')

  return saved
}
