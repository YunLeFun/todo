import type { AuthReauthReason } from './error-messages'
import type { AuthConfig, AuthProfile, AuthSnapshot, OAuthTokenResponse, PersistedAuthSession } from './types'
import { getDeploymentId, getDeploymentStorageSuffix, OFFICIAL_DEPLOYMENT_ID } from '@/config/env'
import {
  classifyRefreshFailure,
  formatAuthUiText,
  formatReauthReasonMessage,
  isAuthReauthReason,
  isTerminalRefreshFailure,
} from './error-messages'
import { extractJwtScopes, OAuthTokenError, refreshAccessToken, sanitizeAvatarUrl } from './oauth-client'

const SESSION_KEY = 'yunlefun.todo.session.v1'
const CHANNEL_NAME = 'yunlefun-todo-auth'
const LOCK_NAME = 'yunlefun-todo-refresh'
const TOKEN_SKEW_MS = 15_000
const PROFILE_HINT_VALUE_RE = /^[\w.-]{1,64}$/

export class ReauthRequiredError extends Error {
  readonly reason?: AuthReauthReason

  constructor(message = formatReauthReasonMessage('session_expired'), reason?: AuthReauthReason) {
    super(message)
    this.name = 'ReauthRequiredError'
    this.reason = reason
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
    | { type: 'refresh-unpersisted', uid: string, sessionId: string, deploymentId: string }
    | { type: 'reauth-required', uid: string, sessionId: string, deploymentId: string, reason?: AuthReauthReason }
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
  markReauthRequired: (uid?: string, expectedSessionId?: string, reason?: AuthReauthReason) => void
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
  let pendingPersistedSession: PersistedAuthSession | null = null
  let peerUnpersistedKey: string | null = null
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
        ...(isAuthReauthReason(parsed.reauthReason)
          ? { reauthReason: parsed.reauthReason }
          : {}),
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

  function writePersistedStrict(session: PersistedAuthSession | null): void {
    if (!storage)
      return
    if (!session)
      storage.removeItem(sessionKey)
    else
      storage.setItem(sessionKey, JSON.stringify(session))
  }

  function tryWritePersisted(session: PersistedAuthSession | null): boolean {
    if (!storage)
      return true
    try {
      writePersistedStrict(session)
      return true
    }
    catch {
      return false
    }
  }

  function isPendingSupersededBy(stored: PersistedAuthSession, pending: PersistedAuthSession): boolean {
    return stored.uid !== pending.uid
      || stored.sessionId !== pending.sessionId
      || stored.updatedAt > pending.updatedAt
      || (stored.reauthRequired && !pending.reauthRequired)
  }

  function readEffectivePersisted(): PersistedAuthSession | null {
    const stored = readPersisted()
    if (!pendingPersistedSession)
      return stored
    // Pending writes only represent updates to an already-persisted session;
    // if another tab deleted storage, drop the pending update so logout cannot be undone.
    if (!stored || isPendingSupersededBy(stored, pendingPersistedSession)) {
      pendingPersistedSession = null
      return stored
    }
    return pendingPersistedSession
  }

  function flushPendingPersisted(): void {
    const pending = pendingPersistedSession
    if (!pending)
      return
    const stored = readPersisted()
    if (!stored || isPendingSupersededBy(stored, pending)) {
      pendingPersistedSession = null
      return
    }
    if (tryWritePersisted(pending)) {
      pendingPersistedSession = null
      if (!pending.reauthRequired && pending.refreshToken) {
        broadcast({
          type: 'session-updated',
          uid: pending.uid,
          sessionId: pending.sessionId,
          deploymentId: currentDeploymentId,
        })
      }
    }
  }

  function persistSessionState(session: PersistedAuthSession): boolean {
    if (tryWritePersisted(session)) {
      pendingPersistedSession = null
      return true
    }
    pendingPersistedSession = session
    return false
  }

  function getSnapshot(): AuthSnapshot {
    const persisted = readEffectivePersisted()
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
        reauthReason: persisted.reauthReason ?? 'session_expired',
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
    if (msg?.type === 'session-cleared') {
      pendingPersistedSession = null
      peerUnpersistedKey = null
      memoryToken = null
      notify()
      return
    }
    if (msg?.type === 'reauth-required') {
      const key = `${msg.uid}:${msg.sessionId}`
      if (peerUnpersistedKey === key)
        peerUnpersistedKey = null
      if (
        pendingPersistedSession
        && pendingPersistedSession.uid === msg.uid
        && pendingPersistedSession.sessionId === msg.sessionId
        && pendingPersistedSession.reauthRequired
      ) {
        if (msg.reason && (!pendingPersistedSession.reauthReason || pendingPersistedSession.reauthReason === 'session_expired')) {
          pendingPersistedSession = {
            ...pendingPersistedSession,
            reauthReason: msg.reason,
          }
        }
      }
      else {
        const stored = readPersisted()
        const effective = readEffectivePersisted()
        if (
          effective
          && effective.uid === msg.uid
          && effective.sessionId === msg.sessionId
          && !stored?.reauthRequired
        ) {
          pendingPersistedSession = {
            uid: effective.uid,
            sessionId: effective.sessionId,
            deploymentId: currentDeploymentId,
            refreshToken: '',
            reauthRequired: true,
            reauthReason: msg.reason ?? effective.reauthReason ?? 'session_expired',
            updatedAt: now(),
            profile: effective.profile ?? null,
            ...(typeof effective.profileScopeGranted === 'boolean'
              ? { profileScopeGranted: effective.profileScopeGranted }
              : {}),
          }
        }
      }
      memoryToken = null
      notify()
      return
    }
    if (msg?.type === 'refresh-unpersisted') {
      peerUnpersistedKey = `${msg.uid}:${msg.sessionId}`
      return
    }
    // Same-session refresh token rotation leaves existing stateless JWT access tokens valid;
    // only drop cached memoryToken when the session identity changes or expires.
    if (msg?.type === 'session-updated' && peerUnpersistedKey === `${msg.uid}:${msg.sessionId}`)
      peerUnpersistedKey = null
    if (
      msg?.type === 'session-updated'
      && memoryToken
      && memoryToken.uid === msg.uid
      && memoryToken.sessionId === msg.sessionId
    ) {
      readEffectivePersisted()
      notify()
      return
    }
    if (
      msg?.type === 'session-updated'
      && pendingPersistedSession
      && (pendingPersistedSession.uid !== msg.uid || pendingPersistedSession.sessionId !== msg.sessionId)
    ) {
      pendingPersistedSession = null
    }
    memoryToken = null
    notify()
  }

  if (channel)
    channel.addEventListener('message', onBroadcast)

  const onStorage = (event: StorageEvent) => {
    if (event.key !== sessionKey)
      return
    if (event.newValue === null) {
      pendingPersistedSession = null
      peerUnpersistedKey = null
    }
    const persisted = readEffectivePersisted()
    if (persisted && peerUnpersistedKey === `${persisted.uid}:${persisted.sessionId}`)
      peerUnpersistedKey = null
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
    const ui = formatAuthUiText()
    if (!session)
      throw new ReauthRequiredError(ui.notSignedIn)
    if (opts?.expectedUid && session.uid !== opts.expectedUid)
      throw new ReauthRequiredError(ui.accountSwitched)
    if (opts?.expectedSessionId && session.sessionId !== opts.expectedSessionId)
      throw new ReauthRequiredError(ui.sessionChangedSync)
    if (session.reauthRequired || !session.refreshToken) {
      const reason = session.reauthReason ?? 'session_expired'
      throw new ReauthRequiredError(formatReauthReasonMessage(reason), reason)
    }
    return session
  }

  async function getAccessToken(opts?: GetAccessTokenOptions): Promise<string> {
    flushPendingPersisted()
    const observed = assertExpectedSession(readEffectivePersisted(), opts)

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
      flushPendingPersisted()
      const latest = assertExpectedSession(readEffectivePersisted(), opts)
      if (latest.sessionId !== observed.sessionId) {
        if (memoryToken?.sessionId === observed.sessionId)
          memoryToken = null
        throw new ReauthRequiredError(formatAuthUiText().sessionChangedRetry)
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

      if (!pendingPersistedSession && peerUnpersistedKey === `${latest.uid}:${latest.sessionId}`)
        throw new Error(formatAuthUiText().pendingPeerCredentials)

      try {
        const refreshed = await refreshAccessToken(options.config, latest.refreshToken, fetchImpl)
        const after = readEffectivePersisted()
        if (!after || after.uid !== latest.uid || after.sessionId !== latest.sessionId) {
          if (memoryToken?.sessionId === latest.sessionId)
            memoryToken = null
          throw new ReauthRequiredError(formatAuthUiText().accountStateChanged)
        }
        const nextRefreshToken = refreshed.refresh_token || latest.refreshToken
        const profileScopeGranted = resolveProfileScopeGranted(refreshed, options.config.scopes)
          ?? after.profileScopeGranted
          ?? latest.profileScopeGranted
        const nextSession: PersistedAuthSession = {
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
        }
        // Retain rotated credentials in memory before persisting so transient storage errors never lose them.
        memoryToken = {
          token: refreshed.access_token,
          expiresAt: now() + (refreshed.expires_in ?? 300) * 1000,
          uid: latest.uid,
          sessionId: latest.sessionId,
        }
        const durable = persistSessionState(nextSession)
        if (durable) {
          peerUnpersistedKey = null
          broadcast({
            type: 'session-updated',
            uid: latest.uid,
            sessionId: latest.sessionId,
            deploymentId: currentDeploymentId,
          })
        }
        else {
          broadcast({
            type: 'refresh-unpersisted',
            uid: latest.uid,
            sessionId: latest.sessionId,
            deploymentId: currentDeploymentId,
          })
        }
        notify()
        return refreshed.access_token
      }
      catch (error) {
        if (error instanceof OAuthTokenError && isTerminalRefreshFailure(error.status, error.code)) {
          const reason = classifyRefreshFailure(error.status, error.code, error.message)
          const after = readEffectivePersisted()
          if (after && after.uid === latest.uid && after.sessionId === latest.sessionId) {
            memoryToken = null
            peerUnpersistedKey = null
            persistSessionState({
              uid: latest.uid,
              sessionId: latest.sessionId,
              deploymentId: currentDeploymentId,
              refreshToken: '',
              reauthRequired: true,
              reauthReason: reason,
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
              reason,
            })
            notify()
          }
          throw new ReauthRequiredError(formatReauthReasonMessage(reason), reason)
        }
        throw error
      }
    })
  }

  function setSession(uid: string, tokenResponse: OAuthTokenResponse, profile?: AuthProfile | null): void {
    const sessionId = crypto.randomUUID()
    const refreshToken = tokenResponse.refresh_token ?? ''
    const profileScopeGranted = resolveProfileScopeGranted(tokenResponse, options.config.scopes)
    const nextSession: PersistedAuthSession = {
      uid,
      sessionId,
      deploymentId: currentDeploymentId,
      refreshToken,
      reauthRequired: !refreshToken,
      ...(!refreshToken
        ? { reauthReason: 'session_expired' as const }
        : {}),
      updatedAt: now(),
      profile: sanitizeStoredProfile(profile),
      ...(typeof profileScopeGranted === 'boolean'
        ? { profileScopeGranted }
        : {}),
    }
    // Require durable persistence on login/account switch so callers never report success for an unpersisted account.
    writePersistedStrict(nextSession)
    pendingPersistedSession = null
    memoryToken = {
      token: tokenResponse.access_token,
      expiresAt: now() + (tokenResponse.expires_in ?? 300) * 1000,
      uid,
      sessionId,
    }
    broadcast({
      type: 'session-updated',
      uid,
      sessionId,
      deploymentId: currentDeploymentId,
    })
    notify()
  }

  function updateProfile(uid: string, expectedSessionId: string, profile: AuthProfile | null): boolean {
    const current = readEffectivePersisted()
    if (!current || current.uid !== uid || current.sessionId !== expectedSessionId)
      return false
    // Optional profile enrichment must never overwrite pendingPersistedSession on quota failure.
    if (!tryWritePersisted({
      ...current,
      deploymentId: currentDeploymentId,
      profile: sanitizeStoredProfile(profile),
    })) {
      return false
    }
    if (
      pendingPersistedSession
      && pendingPersistedSession.uid === uid
      && pendingPersistedSession.sessionId === expectedSessionId
    ) {
      pendingPersistedSession = null
    }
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
    const current = readEffectivePersisted()
    if (!current || current.uid !== uid || current.sessionId !== expectedSessionId)
      return false
    if (updateOptions?.onlyIfUnknown && typeof current.profileScopeGranted === 'boolean')
      return false
    if (current.profileScopeGranted === granted)
      return true
    persistSessionState({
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

  function markReauthRequired(uid?: string, expectedSessionId?: string, reason?: AuthReauthReason): void {
    const current = readEffectivePersisted()
    if (!current)
      return
    if (uid && current.uid !== uid)
      return
    if (expectedSessionId && current.sessionId !== expectedSessionId)
      return
    const nextReason: AuthReauthReason = reason ?? current.reauthReason ?? 'session_expired'
    memoryToken = null
    peerUnpersistedKey = null
    persistSessionState({
      uid: current.uid,
      sessionId: current.sessionId,
      deploymentId: currentDeploymentId,
      refreshToken: '',
      reauthRequired: true,
      reauthReason: nextReason,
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
      reason: nextReason,
    })
    notify()
  }

  function clearSession(): void {
    writePersistedStrict(null)
    pendingPersistedSession = null
    peerUnpersistedKey = null
    memoryToken = null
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
