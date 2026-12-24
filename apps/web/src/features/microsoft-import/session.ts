import type {
  MsConnectionMetadata,
  MsFlashToastNotice,
  MsLastSyncSummary,
  MsSyncPreferences,
  MsTokenResponse,
} from './types'
import type { MicrosoftImportConfig } from '@/config/env'
import { getDeploymentStorageSuffix, getTodoConfig } from '@/config/env'

const MS_CONNECTION_PREFIX = 'yunlefun.todo.ms-sync.connection.v1'
const MS_FLASH_TOAST_PREFIX = 'yunlefun.todo.ms-sync.flash.v1'
const ACCESS_TOKEN_SKEW_MS = 60_000
const FLASH_TOAST_TTL_MS = 2 * 60 * 1000
const DEFAULT_EXPIRES_IN_SECONDS = 3600

interface StoredMsConnectionState {
  connectedAt: number | null
  lastSyncedAt: number | null
  lastSyncSummary: MsLastSyncSummary | null
  includeCompleted: boolean
}

interface MemoryMsAccessToken {
  token: string
  expiresAt: number
}

const memoryTokens = new Map<string, MemoryMsAccessToken>()

function getDeploymentSuffix(): string {
  return getDeploymentStorageSuffix(getTodoConfig())
}

function getMemoryTokenKey(uid: string): string {
  return `${getDeploymentSuffix()}:${uid}`
}

export function getMsConnectionStorageKey(uid: string): string {
  return `${MS_CONNECTION_PREFIX}${getDeploymentSuffix()}:${uid}`
}

export function getMsFlashToastStorageKey(): string {
  return `${MS_FLASH_TOAST_PREFIX}${getDeploymentSuffix()}`
}

function getDefaultLocalStorage(): Storage | undefined {
  if (typeof window === 'undefined' || !window.localStorage)
    return undefined
  return window.localStorage
}

function getDefaultSessionStorage(): Storage | undefined {
  if (typeof window === 'undefined' || !window.sessionStorage)
    return undefined
  return window.sessionStorage
}

function sanitizeLastSyncSummary(raw: unknown): MsLastSyncSummary | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    return null
  const candidate = raw as Partial<MsLastSyncSummary>
  if (
    typeof candidate.syncedAt !== 'number'
    || !Number.isFinite(candidate.syncedAt)
    || typeof candidate.newLists !== 'number'
    || typeof candidate.newTasks !== 'number'
    || typeof candidate.skippedDuplicates !== 'number'
    || typeof candidate.filteredCompleted !== 'number'
    || typeof candidate.oversizedTasks !== 'number'
    || typeof candidate.cloudSynced !== 'boolean'
  ) {
    return null
  }
  return {
    syncedAt: candidate.syncedAt,
    newLists: candidate.newLists,
    newTasks: candidate.newTasks,
    skippedDuplicates: candidate.skippedDuplicates,
    filteredCompleted: candidate.filteredCompleted,
    oversizedTasks: candidate.oversizedTasks,
    cloudSynced: candidate.cloudSynced,
    ...(typeof candidate.repairedTasks === 'number' && Number.isFinite(candidate.repairedTasks)
      ? { repairedTasks: candidate.repairedTasks }
      : {}),
    ...(typeof candidate.importedAttachments === 'number' && Number.isFinite(candidate.importedAttachments)
      ? { importedAttachments: candidate.importedAttachments }
      : {}),
    ...(typeof candidate.skippedAttachments === 'number' && Number.isFinite(candidate.skippedAttachments)
      ? { skippedAttachments: candidate.skippedAttachments }
      : {}),
  }
}

function readStoredState(uid: string, storage: Storage | undefined = getDefaultLocalStorage()): StoredMsConnectionState {
  const empty: StoredMsConnectionState = {
    connectedAt: null,
    lastSyncedAt: null,
    lastSyncSummary: null,
    includeCompleted: false,
  }
  if (!storage || !uid)
    return empty

  try {
    const raw = storage.getItem(getMsConnectionStorageKey(uid))
    if (!raw)
      return empty
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return empty
    const cleaned: StoredMsConnectionState = {
      connectedAt: typeof parsed.connectedAt === 'number' && Number.isFinite(parsed.connectedAt)
        ? parsed.connectedAt
        : null,
      lastSyncedAt: typeof parsed.lastSyncedAt === 'number' && Number.isFinite(parsed.lastSyncedAt)
        ? parsed.lastSyncedAt
        : null,
      lastSyncSummary: sanitizeLastSyncSummary(parsed.lastSyncSummary),
      includeCompleted: typeof parsed.includeCompleted === 'boolean'
        ? parsed.includeCompleted
        : false,
    }
    // Actively scrub legacy refreshToken entries from localStorage so no persistent Microsoft credentials remain.
    if (Object.hasOwn(parsed, 'refreshToken'))
      writeStoredState(uid, cleaned, storage)
    return cleaned
  }
  catch {
    return empty
  }
}

function writeStoredState(
  uid: string,
  state: StoredMsConnectionState,
  storage: Storage | undefined = getDefaultLocalStorage(),
): void {
  if (!storage || !uid)
    return
  try {
    const cleanState: StoredMsConnectionState = {
      connectedAt: state.connectedAt,
      lastSyncedAt: state.lastSyncedAt,
      lastSyncSummary: state.lastSyncSummary,
      includeCompleted: state.includeCompleted,
    }
    storage.setItem(getMsConnectionStorageKey(uid), JSON.stringify(cleanState))
  }
  catch {
    // Ignore storage quota or private browsing errors.
  }
}

/**
 * Read non-secret Microsoft To Do migration metadata for the given YunLeFun partition UID.
 */
export function getMsConnectionMetadata(
  uid: string,
  storage: Storage | undefined = getDefaultLocalStorage(),
  now: number = Date.now(),
): MsConnectionMetadata {
  const stored = readStoredState(uid, storage)
  const mem = uid
    ? memoryTokens.get(getMemoryTokenKey(uid))
    : undefined
  const hasMemoryToken = Boolean(mem && mem.expiresAt > now + 5_000)
  return {
    connected: hasMemoryToken,
    hasRefreshToken: false,
    connectedAt: stored.connectedAt,
    lastSyncedAt: stored.lastSyncedAt,
    lastSyncSummary: stored.lastSyncSummary,
    includeCompleted: stored.includeCompleted,
  }
}

export interface SaveMsTokensOptions {
  storage?: Storage
  now?: number
  preserveRefreshTokenIfOmitted?: boolean
}

/**
 * Cache short-lived access token strictly in memory (never persisting refresh tokens to localStorage).
 */
export function saveMsTokens(
  uid: string,
  tokenRes: MsTokenResponse,
  options: SaveMsTokensOptions = {},
): void {
  if (!uid)
    return
  const storage = options.storage ?? getDefaultLocalStorage()
  const now = options.now ?? Date.now()
  const expiresInSec = typeof tokenRes.expires_in === 'number' && Number.isFinite(tokenRes.expires_in) && tokenRes.expires_in > 0
    ? tokenRes.expires_in
    : DEFAULT_EXPIRES_IN_SECONDS

  memoryTokens.set(getMemoryTokenKey(uid), {
    token: tokenRes.access_token,
    expiresAt: now + expiresInSec * 1000,
  })

  const current = readStoredState(uid, storage)
  writeStoredState(
    uid,
    {
      ...current,
      connectedAt: current.connectedAt ?? now,
    },
    storage,
  )
}

export interface GetValidMsAccessTokenOptions {
  forceRefresh?: boolean
  storage?: Storage
  fetchImpl?: typeof fetch
  now?: () => number
  locks?: Pick<LockManager, 'request'> | null
}

/**
 * Return an active in-memory Microsoft Graph access token if still valid; returns `null` when absent or expired.
 */
export async function getValidMsAccessToken(
  config: MicrosoftImportConfig,
  uid: string,
  options: GetValidMsAccessTokenOptions = {},
): Promise<string | null> {
  if (!uid || !config.clientId || options.forceRefresh)
    return null

  const nowFn = options.now ?? (() => Date.now())
  const key = getMemoryTokenKey(uid)
  const cached = memoryTokens.get(key)
  if (cached && cached.expiresAt > nowFn() + ACCESS_TOKEN_SKEW_MS)
    return cached.token
  return null
}

/**
 * Persist Microsoft sync preferences (such as `includeCompleted`) for a YunLeFun account partition.
 */
export function saveMsSyncPreferences(
  uid: string,
  prefs: Partial<MsSyncPreferences>,
  storage: Storage | undefined = getDefaultLocalStorage(),
): void {
  if (!uid)
    return
  const current = readStoredState(uid, storage)
  writeStoredState(
    uid,
    {
      ...current,
      ...(typeof prefs.includeCompleted === 'boolean'
        ? { includeCompleted: prefs.includeCompleted }
        : {}),
    },
    storage,
  )
}

/**
 * Record the latest Microsoft sync timestamp and summary counts for a YunLeFun account partition.
 */
export function recordMsSyncResult(
  uid: string,
  summary: MsLastSyncSummary,
  storage: Storage | undefined = getDefaultLocalStorage(),
): void {
  if (!uid)
    return
  const current = readStoredState(uid, storage)
  writeStoredState(
    uid,
    {
      ...current,
      lastSyncedAt: summary.syncedAt,
      lastSyncSummary: summary,
    },
    storage,
  )
}

/**
 * Disconnect Microsoft To Do for the given YunLeFun partition, purging memory and persisted tokens.
 */
export function clearMsConnection(
  uid: string,
  storage: Storage | undefined = getDefaultLocalStorage(),
): void {
  if (!uid)
    return
  memoryTokens.delete(getMemoryTokenKey(uid))
  try {
    storage?.removeItem(getMsConnectionStorageKey(uid))
  }
  catch {
    // Ignore storage removal errors.
  }
}

/**
 * Clear cached in-memory Microsoft access tokens (either for a single partition UID or all partitions).
 */
export function clearMsMemoryTokens(uid?: string): void {
  if (uid) {
    memoryTokens.delete(getMemoryTokenKey(uid))
    return
  }
  memoryTokens.clear()
}

/**
 * Remove legacy plaintext `refreshToken` fields from all persisted Microsoft sync records on startup.
 */
export function scrubLegacyMsRefreshTokens(storage: Storage | undefined = getDefaultLocalStorage()): void {
  if (!storage)
    return
  try {
    const matchingKeys: string[] = []
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i)
      if (key && key.startsWith(MS_CONNECTION_PREFIX))
        matchingKeys.push(key)
    }
    for (const key of matchingKeys) {
      const raw = storage.getItem(key)
      if (!raw)
        continue
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      }
      catch {
        continue
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Object.hasOwn(parsed, 'refreshToken'))
        continue
      const record = parsed as Record<string, unknown>
      const cleaned: StoredMsConnectionState = {
        connectedAt: typeof record.connectedAt === 'number' && Number.isFinite(record.connectedAt)
          ? record.connectedAt
          : null,
        lastSyncedAt: typeof record.lastSyncedAt === 'number' && Number.isFinite(record.lastSyncedAt)
          ? record.lastSyncedAt
          : null,
        lastSyncSummary: sanitizeLastSyncSummary(record.lastSyncSummary),
        includeCompleted: typeof record.includeCompleted === 'boolean'
          ? record.includeCompleted
          : false,
      }
      storage.setItem(key, JSON.stringify(cleaned))
    }
  }
  catch {
    // Ignore storage enumeration errors.
  }
}

/**
 * Persist a short-lived flash toast across the OAuth redirect back into the main workspace.
 */
export function saveMsFlashToast(
  notice: MsFlashToastNotice,
  storage: Storage | undefined = getDefaultSessionStorage(),
): void {
  if (!storage)
    return
  try {
    storage.setItem(getMsFlashToastStorageKey(), JSON.stringify(notice))
  }
  catch {
    // Ignore storage quota or private browsing errors.
  }
}

/**
 * Atomically read and clear the pending Microsoft sync flash toast if it matches `expectedUid` and is fresh.
 */
export function consumeMsFlashToast(
  expectedUid: string,
  storage: Storage | undefined = getDefaultSessionStorage(),
  now: number = Date.now(),
): MsFlashToastNotice | null {
  if (!storage)
    return null
  const key = getMsFlashToastStorageKey()
  const raw = storage.getItem(key)
  if (!raw)
    return null

  try {
    storage.removeItem(key)
  }
  catch {
    return null
  }

  try {
    const parsed = JSON.parse(raw) as Partial<MsFlashToastNotice>
    if (
      typeof parsed.message !== 'string'
      || !parsed.message
      || (parsed.tone !== 'default' && parsed.tone !== 'success' && parsed.tone !== 'warning')
      || typeof parsed.createdAt !== 'number'
      || !Number.isFinite(parsed.createdAt)
      || typeof parsed.targetUid !== 'string'
    ) {
      return null
    }
    if (now - parsed.createdAt > FLASH_TOAST_TTL_MS || now < parsed.createdAt - 30_000)
      return null
    if (parsed.targetUid !== expectedUid)
      return null
    return parsed as MsFlashToastNotice
  }
  catch {
    return null
  }
}
