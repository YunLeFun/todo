import type { AuthConfig, AuthProfile, AuthSnapshot, OAuthTokenResponse, PersistedAuthSession } from './types'
import { getDeploymentId, getDeploymentStorageSuffix, OFFICIAL_DEPLOYMENT_ID } from '@/config/env'
import { extractJwtScopes, OAuthTokenError, refreshAccessToken, sanitizeAvatarUrl } from './oauth-client'

const SESSION_KEY = 'yunlefun.todo.session.v1'
const CHANNEL_NAME = 'yunlefun-todo-auth'
const LOCK_NAME = 'yunlefun-todo-refresh'
const TOKEN_SKEW_MS = 15_000
const PROFILE_HINT_VALUE_RE = /^[\w.-]{1,64}$/

export class ReauthRequiredError extends Error {
  constructor(message = '需要重新授权云乐坊账号') {
    super(message)
    this.name = 'ReauthRequiredError'
  }
}

export interface TokenManagerOptions {
  config: AuthConfig
  storage?: Storage
  locks?: Pick<LockManager, 'request'> | null
  createChannel?: (name: string) => BroadcastChannel
  fetchImpl?: typeof fetch
  now?: () => number
}

interface MemoryAccessToken {
  token: string
  expiresAt: number
  uid: string
  sessionId: string
}

type AuthBroadcastMessage
  = | { type: 'session-updated', uid: string, sessionId: string, deploymentId: string }
    | { type: 'reauth-required', uid: string, sessionId: string, deploymentId: string }
    | { type: 'session-cleared', deploymentId: string }

export interface GetAccessTokenOptions {
  forceRefresh?: boolean
  expectedUid?: string
  expectedSessionId?: string
}

export interface TokenManager {
  getSnapshot: () => AuthSnapshot
  getAccessToken: (options?: GetAccessTokenOptions) => Promise<string>
  setSession: (uid: string, tokenResponse: OAuthTokenResponse, profile?: AuthProfile | null) => void
  updateProfile: (uid: string, expectedSessionId: string, profile: AuthProfile | null) => boolean
  updateProfileScopeGranted: (
    uid: string,
    expectedSessionId: string,
    granted: boolean,
    options?: { onlyIfUnknown?: boolean },
  ) => boolean
  markReauthRequired: (uid?: string, expectedSessionId?: string) => void
  clearSession: () => void
  subscribe: (listener: (snapshot: AuthSnapshot) => void) => () => void
  dispose: () => void
}

function resolveProfileScopeGranted(
  tokenResponse: Pick<OAuthTokenResponse, 'access_token' | 'scope'>,
  configuredScopes: string,
): boolean | undefined {
  if (!configuredScopes.split(/\s+/).includes('profile'))
    return true
  const jwtScopes = extractJwtScopes(tokenResponse.access_token)
  if (jwtScopes !== null)
    return jwtScopes.includes('profile')
  const responseScopes = tokenResponse.scope?.trim().split(/\s+/).filter(Boolean)
  if (responseScopes && responseScopes.length > 0)
    return responseScopes.includes('profile')
  return undefined
}

/**
 * Manage short-lived in-memory access tokens and multi-tab serialized refresh token rotation.
 */
export function createTokenManager(options: TokenManagerOptions): TokenManager {
  const storage = options.storage ?? (typeof window !== 'undefined'
    ? window.localStorage
    : undefined)
  const locks = options.locks === undefined
    ? (typeof navigator !== 'undefined' && navigator.locks
        ? navigator.locks
        : null)
    : options.locks
  const fetchImpl = options.fetchImpl ?? fetch
  const now = options.now ?? (() => Date.now())
  const currentDeploymentId = getDeploymentId(options.config)
  const deploymentSuffix = getDeploymentStorageSuffix(options.config)
  const sessionKey = `${SESSION_KEY}${deploymentSuffix}`
  const channelName = `${CHANNEL_NAME}${deploymentSuffix}`
  const lockName = `${LOCK_NAME}${deploymentSuffix}`

  let memoryToken: MemoryAccessToken | null = null
  let inProcessMutex: Promise<void> = Promise.resolve()
  const listeners = new Set<(snapshot: AuthSnapshot) => void>()

  let channel: BroadcastChannel | null = null
  if (options.createChannel) {
    channel = options.createChannel(channelName)
  }
  else if (typeof BroadcastChannel !== 'undefined') {
    channel = new BroadcastChannel(channelName)
  }

  function sanitizeStoredProfile(raw: unknown): AuthProfile | null {
    if (!raw || typeof raw !== 'object')
      return null
    const candidate = raw as Partial<AuthProfile>
    const name = typeof candidate.name === 'string' && candidate.name.trim()
      ? candidate.name.trim()
      : undefined
    const preferredUsername = typeof candidate.preferredUsername === 'string' && candidate.preferredUsername.trim()
      ? candidate.preferredUsername.trim()
      : undefined
    const avatarUrl = sanitizeAvatarUrl(candidate.avatarUrl, options.config.authOrigin)
    const rawHintVersion = typeof candidate.hintVersion === 'string'
      ? candidate.hintVersion.trim()
      : ''
    const hintVersion = PROFILE_HINT_VALUE_RE.test(rawHintVersion)
      ? rawHintVersion
      : undefined
    const updatedAt = typeof candidate.updatedAt === 'number' && Number.isFinite(candidate.updatedAt)
      ? candidate.updatedAt
      : 0
    if (!name && !preferredUsername && !avatarUrl && updatedAt <= 0)
      return null
    return {
      ...(name
        ? { name }
        : {}),
      ...(preferredUsername
        ? { preferredUsername }
        : {}),
      ...(avatarUrl
        ? { avatarUrl }
        : {}),
      ...(hintVersion
        ? { hintVersion }
        : {}),
      updatedAt,
    }
  }

  function readPersisted(): PersistedAuthSession | null {
    if (!storage)
      return null
    const raw = storage.getItem(sessionKey)
    if (!raw)
      return null
    try {
      const parsed = JSON.parse(raw) as Partial<PersistedAuthSession>
      if (typeof parsed.uid !== 'string' || !parsed.uid || typeof parsed.refreshToken !== 'string')
        return null
      const storedDeploymentId = typeof parsed.deploymentId === 'string' && parsed.deploymentId.trim()
        ? parsed.deploymentId.trim()
        : OFFICIAL_DEPLOYMENT_ID
      if (storedDeploymentId !== currentDeploymentId)
        return null
      return {
        uid: parsed.uid,
        sessionId: typeof parsed.sessionId === 'string' && parsed.sessionId
          ? parsed.sessionId
          : 'legacy',
        deploymentId: storedDeploymentId,
        refreshToken: parsed.refreshToken,
        reauthRequired: Boolean(parsed.reauthRequired),
        updatedAt: typeof parsed.updatedAt === 'number'
          ? parsed.updatedAt
          : 0,
        profile: sanitizeStoredProfile(parsed.profile),
        ...(typeof parsed.profileScopeGranted === 'boolean'
          ? { profileScopeGranted: parsed.profileScopeGranted }
          : {}),
      }
    }
    catch {
      return null
    }
  }

  function writePersisted(session: PersistedAuthSession | null): void {
    if (!storage)
      return
    if (!session)
      storage.removeItem(sessionKey)
    else
      storage.setItem(sessionKey, JSON.stringify(session))
  }

  function getSnapshot(): AuthSnapshot {
    const persisted = readPersisted()
    if (!persisted) {
      return {
        status: 'guest',
        uid: null,
        sessionId: null,
        profile: null,
        profileScopeGranted: null,
      }
    }
    const profile = persisted.profile ?? null
    const profileScopeGranted = persisted.profileScopeGranted ?? null
    if (persisted.reauthRequired || !persisted.refreshToken) {
      return {
        status: 'reauth_required',
        uid: persisted.uid,
        sessionId: persisted.sessionId,
        profile,
        profileScopeGranted,
      }
    }
    return {
      status: 'authenticated',
      uid: persisted.uid,
      sessionId: persisted.sessionId,
      profile,
      profileScopeGranted,
    }
  }

  function notify(): void {
    const snapshot = getSnapshot()
    for (const listener of listeners)
      listener(snapshot)
  }

  function broadcast(message: AuthBroadcastMessage): void {
    channel?.postMessage(message)
  }

  const onBroadcast = (event: MessageEvent<AuthBroadcastMessage>) => {
    const msg = event.data
    if (msg?.deploymentId && msg.deploymentId !== currentDeploymentId)
      return
    // Same-session refresh token rotation leaves existing stateless JWT access tokens valid;
    // only drop cached memoryToken when the session identity changes or expires.
    if (
      msg?.type === 'session-updated'
      && memoryToken
      && memoryToken.uid === msg.uid
      && memoryToken.sessionId === msg.sessionId
    ) {
      notify()
      return
    }
    memoryToken = null
    notify()
  }

  if (channel)
    channel.addEventListener('message', onBroadcast)

  const onStorage = (event: StorageEvent) => {
    if (event.key !== sessionKey)
      return
    const persisted = readPersisted()
    if (
      !persisted
      || !memoryToken
      || persisted.uid !== memoryToken.uid
      || persisted.sessionId !== memoryToken.sessionId
      || persisted.reauthRequired
      || !persisted.refreshToken
    ) {
      memoryToken = null
    }
    notify()
  }

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function')
    window.addEventListener('storage', onStorage)

  async function runWithLock<T>(task: () => Promise<T>): Promise<T> {
    if (locks)
      return locks.request(lockName, task)

    let release!: () => void
    const prev = inProcessMutex
    inProcessMutex = new Promise<void>((resolve) => {
      release = resolve
    })
    await prev
    try {
      return await task()
    }
    finally {
      release()
    }
  }

  function assertExpectedSession(session: PersistedAuthSession | null, opts?: GetAccessTokenOptions): PersistedAuthSession {
    if (!session)
      throw new ReauthRequiredError('尚未登录云乐坊账号')
    if (opts?.expectedUid && session.uid !== opts.expectedUid)
      throw new ReauthRequiredError('账号已切换，请使用当前会话重试')
    if (opts?.expectedSessionId && session.sessionId !== opts.expectedSessionId)
      throw new ReauthRequiredError('登录会话已变更，请重新同步')
    if (session.reauthRequired || !session.refreshToken)
      throw new ReauthRequiredError('登录凭据已失效，请重新授权')
    return session
  }

  async function getAccessToken(opts?: GetAccessTokenOptions): Promise<string> {
    const observed = assertExpectedSession(readPersisted(), opts)

    if (
      !opts?.forceRefresh
      && memoryToken
      && memoryToken.uid === observed.uid
      && memoryToken.sessionId === observed.sessionId
      && memoryToken.expiresAt - now() > TOKEN_SKEW_MS
    ) {
      return memoryToken.token
    }

    return runWithLock(async () => {
      const latest = assertExpectedSession(readPersisted(), opts)
      if (latest.sessionId !== observed.sessionId) {
        if (memoryToken?.sessionId === observed.sessionId)
          memoryToken = null
        throw new ReauthRequiredError('登录会话已变更，请重新操作')
      }

      if (
        !opts?.forceRefresh
        && memoryToken
        && memoryToken.uid === latest.uid
        && memoryToken.sessionId === latest.sessionId
        && memoryToken.expiresAt - now() > TOKEN_SKEW_MS
      ) {
        return memoryToken.token
      }

      try {
        const refreshed = await refreshAccessToken(options.config, latest.refreshToken, fetchImpl)
        const after = readPersisted()
        if (!after || after.uid !== latest.uid || after.sessionId !== latest.sessionId) {
          if (memoryToken?.sessionId === latest.sessionId)
            memoryToken = null
          throw new ReauthRequiredError('账号状态已变更，请重新登录')
        }
        const nextRefreshToken = refreshed.refresh_token || latest.refreshToken
        const profileScopeGranted = resolveProfileScopeGranted(refreshed, options.config.scopes)
          ?? after.profileScopeGranted
          ?? latest.profileScopeGranted
        writePersisted({
          uid: latest.uid,
          sessionId: latest.sessionId,
          deploymentId: currentDeploymentId,
          refreshToken: nextRefreshToken,
          reauthRequired: false,
          updatedAt: now(),
          profile: after.profile ?? latest.profile ?? null,
          ...(typeof profileScopeGranted === 'boolean'
            ? { profileScopeGranted }
            : {}),
        })
        memoryToken = {
          token: refreshed.access_token,
          expiresAt: now() + (refreshed.expires_in ?? 300) * 1000,
          uid: latest.uid,
          sessionId: latest.sessionId,
        }
        broadcast({
          type: 'session-updated',
          uid: latest.uid,
          sessionId: latest.sessionId,
          deploymentId: currentDeploymentId,
        })
        notify()
        return refreshed.access_token
      }
      catch (error) {
        if (error instanceof OAuthTokenError && (error.status === 400 || error.status === 401 || error.status === 403)) {
          const after = readPersisted()
          if (after && after.uid === latest.uid && after.sessionId === latest.sessionId) {
            memoryToken = null
            writePersisted({
              uid: latest.uid,
              sessionId: latest.sessionId,
              deploymentId: currentDeploymentId,
              refreshToken: '',
              reauthRequired: true,
              updatedAt: now(),
              profile: after.profile ?? latest.profile ?? null,
              ...(typeof (after.profileScopeGranted ?? latest.profileScopeGranted) === 'boolean'
                ? { profileScopeGranted: after.profileScopeGranted ?? latest.profileScopeGranted }
                : {}),
            })
            broadcast({
              type: 'reauth-required',
              uid: latest.uid,
              sessionId: latest.sessionId,
              deploymentId: currentDeploymentId,
            })
            notify()
          }
          throw new ReauthRequiredError(error.message)
        }
        throw error
      }
    })
  }

  function setSession(uid: string, tokenResponse: OAuthTokenResponse, profile?: AuthProfile | null): void {
    const sessionId = crypto.randomUUID()
    const refreshToken = tokenResponse.refresh_token ?? ''
    const profileScopeGranted = resolveProfileScopeGranted(tokenResponse, options.config.scopes)
    memoryToken = {
      token: tokenResponse.access_token,
      expiresAt: now() + (tokenResponse.expires_in ?? 300) * 1000,
      uid,
      sessionId,
    }
    writePersisted({
      uid,
      sessionId,
      deploymentId: currentDeploymentId,
      refreshToken,
      reauthRequired: !refreshToken,
      updatedAt: now(),
      profile: sanitizeStoredProfile(profile),
      ...(typeof profileScopeGranted === 'boolean'
        ? { profileScopeGranted }
        : {}),
    })
    broadcast({
      type: 'session-updated',
      uid,
      sessionId,
      deploymentId: currentDeploymentId,
    })
    notify()
  }

  function updateProfile(uid: string, expectedSessionId: string, profile: AuthProfile | null): boolean {
    const current = readPersisted()
    if (!current || current.uid !== uid || current.sessionId !== expectedSessionId)
      return false
    writePersisted({
      ...current,
      deploymentId: currentDeploymentId,
      profile: sanitizeStoredProfile(profile),
    })
    broadcast({
      type: 'session-updated',
      uid,
      sessionId: expectedSessionId,
      deploymentId: currentDeploymentId,
    })
    notify()
    return true
  }

  function updateProfileScopeGranted(
    uid: string,
    expectedSessionId: string,
    granted: boolean,
    updateOptions?: { onlyIfUnknown?: boolean },
  ): boolean {
    const current = readPersisted()
    if (!current || current.uid !== uid || current.sessionId !== expectedSessionId)
      return false
    if (updateOptions?.onlyIfUnknown && typeof current.profileScopeGranted === 'boolean')
      return false
    if (current.profileScopeGranted === granted)
      return true
    writePersisted({
      ...current,
      deploymentId: currentDeploymentId,
      profileScopeGranted: granted,
    })
    broadcast({
      type: 'session-updated',
      uid,
      sessionId: expectedSessionId,
      deploymentId: currentDeploymentId,
    })
    notify()
    return true
  }

  function markReauthRequired(uid?: string, expectedSessionId?: string): void {
    const current = readPersisted()
    if (!current)
      return
    if (uid && current.uid !== uid)
      return
    if (expectedSessionId && current.sessionId !== expectedSessionId)
      return
    memoryToken = null
    writePersisted({
      uid: current.uid,
      sessionId: current.sessionId,
      deploymentId: currentDeploymentId,
      refreshToken: '',
      reauthRequired: true,
      updatedAt: now(),
      profile: current.profile ?? null,
      ...(typeof current.profileScopeGranted === 'boolean'
        ? { profileScopeGranted: current.profileScopeGranted }
        : {}),
    })
    broadcast({
      type: 'reauth-required',
      uid: current.uid,
      sessionId: current.sessionId,
      deploymentId: currentDeploymentId,
    })
    notify()
  }

  function clearSession(): void {
    memoryToken = null
    writePersisted(null)
    broadcast({ type: 'session-cleared', deploymentId: currentDeploymentId })
    notify()
  }

  function subscribe(listener: (snapshot: AuthSnapshot) => void): () => void {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  function dispose(): void {
    channel?.removeEventListener('message', onBroadcast)
    channel?.close()
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function')
      window.removeEventListener('storage', onStorage)
    listeners.clear()
  }

  return {
    getSnapshot,
    getAccessToken,
    setSession,
    updateProfile,
    updateProfileScopeGranted,
    markReauthRequired,
    clearSession,
    subscribe,
    dispose,
  }
}
