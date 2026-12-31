package `fun`.yunle.todo.auth

import android.content.Context
import android.net.Uri
import `fun`.yunle.auth.AuthRedirect
import `fun`.yunle.auth.PendingSignInRequest
import `fun`.yunle.auth.YunleAuthBrowser
import `fun`.yunle.todo.config.TodoConfig
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.util.Locale
import java.util.UUID

class TodoAuthManager(
    private val storage: AuthSessionStorage,
    private val oauthClient: OAuthClient = OAuthClient(),
    private val nowMs: () -> Long = { System.currentTimeMillis() },
    private val deploymentId: String = TodoConfig.DEPLOYMENT_ID,
    private val localeProvider: () -> Locale = { Locale.getDefault() },
    private val refreshScope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.IO),
) {
    private sealed interface RefreshOutcome {
        data class Success(val accessToken: String, val attemptId: Long) : RefreshOutcome
        data class TokenFailure(val error: OAuthTokenException, val attemptId: Long) : RefreshOutcome
        data object SessionSwitched : RefreshOutcome
        data class ReauthAlreadyRequired(val message: String, val reason: AuthReauthReason) : RefreshOutcome
        data class OtherFailure(val error: Throwable) : RefreshOutcome
    }

    private data class InFlightRefresh(
        val generation: Long,
        val attemptId: Long,
        val uid: String,
        val sessionId: String,
        var allowReauth: Boolean,
        val deferred: Deferred<RefreshOutcome>,
    )

    private val authLock = Any()
    private val profileRefreshMutex = Mutex()
    private var callbackGeneration: Long = 0L
    private var sessionGeneration: Long = 0L
    private var nextRefreshAttemptId: Long = 0L
    private var lastSuccessfulRefreshAttemptId: Long = 0L
    private var inFlightRefresh: InFlightRefresh? = null
    private val initialSession: PersistedAuthSession? =
        runCatching { readMatchingSessionStrict() }.getOrNull()
    private var activeSessionCache: PersistedAuthSession? = initialSession
    private var pendingDurableSession: PersistedAuthSession? = null
    private var memoryAccessToken: MemoryAccessToken? = null

    private val _snapshot = MutableStateFlow(
        initialSession?.let { snapshotFromSession(it) } ?: AuthSnapshot(status = AuthStatus.GUEST),
    )
    val snapshot: StateFlow<AuthSnapshot> = _snapshot.asStateFlow()

    fun beginAuthUrl(switchAccount: Boolean = false): String {
        val state = PkceUtils.generateRandomToken(24)
        val nonce = PkceUtils.generateRandomToken(24)
        val codeVerifier = PkceUtils.generateRandomToken(32)
        val codeChallenge = PkceUtils.computeCodeChallenge(codeVerifier)
        val redirectUri = TodoConfig.REDIRECT_URI

        synchronized(authLock) {
            callbackGeneration += 1L
            storage.writePendingFlow(
                PendingAuthFlow(
                    state = state,
                    nonce = nonce,
                    codeVerifier = codeVerifier,
                    redirectUri = redirectUri,
                    deploymentId = deploymentId,
                    createdAt = nowMs(),
                ),
            )
        }

        // Unverified custom scheme requires explicit fresh consent on every authorization.
        val prompt = if (switchAccount) "login consent select_account" else "consent"
        return oauthClient.buildAuthorizeUrl(
            redirectUri = redirectUri,
            state = state,
            nonce = nonce,
            codeChallenge = codeChallenge,
            prompt = prompt,
        )
    }

    fun launchCustomTab(context: Context, switchAccount: Boolean = false) {
        val url = beginAuthUrl(switchAccount = switchAccount)
        val state = Uri.parse(url).getQueryParameter("state").orEmpty()
        YunleAuthBrowser.launch(
            context = context,
            request = PendingSignInRequest(
                attemptId = state,
                authorizationUrl = url,
                redirect = AuthRedirect.CustomScheme(TodoConfig.CALLBACK_SCHEME, TodoConfig.CALLBACK_PATH),
                state = state,
            ),
        )
    }

    suspend fun completeCallback(uri: Uri): Result<AuthSnapshot> {
        val startGeneration: Long
        val flow: PendingAuthFlow
        try {
            val parsed = when (val res = oauthClient.parseCallbackUri(uri)) {
                is CallbackParseResult.Failure -> {
                    val localized = AuthErrorMessages.callbackErrorMessage(
                        code = res.code,
                        rawMessage = res.message,
                        isProviderError = res.isProviderError,
                        locale = localeProvider(),
                    )
                    synchronized(authLock) {
                        val failureState = res.state
                        if (failureState != null) {
                            // Only surface & clear busy if this error matches the active pending flow.
                            if (storage.consumePendingFlow(failureState) != null) {
                                _snapshot.value = _snapshot.value.copy(busy = false, errorMessage = localized)
                            }
                        } else if (!_snapshot.value.busy) {
                            val diagnostic = if (res.isProviderError) {
                                AuthErrorMessages.missingStateMessage(localeProvider())
                            } else {
                                localized
                            }
                            _snapshot.value = _snapshot.value.copy(errorMessage = diagnostic)
                        }
                    }
                    return Result.failure(IllegalArgumentException(localized))
                }
                is CallbackParseResult.Success -> res
            }

            synchronized(authLock) {
                val consumed = storage.consumePendingFlow(parsed.state)
                val flowDeployment = consumed?.deploymentId?.takeIf { it.isNotBlank() } ?: TodoConfig.OFFICIAL_DEPLOYMENT_ID
                if (consumed == null || flowDeployment != deploymentId) {
                    val msg = if (consumed == null) {
                        AuthErrorMessages.stateMismatchMessage(localeProvider())
                    } else {
                        AuthErrorMessages.deploymentMismatchMessage(localeProvider())
                    }
                    if (!_snapshot.value.busy) {
                        _snapshot.value = _snapshot.value.copy(errorMessage = msg)
                    }
                    return Result.failure(IllegalStateException(msg))
                }
                flow = consumed
                startGeneration = callbackGeneration
                _snapshot.value = _snapshot.value.copy(busy = true, errorMessage = null)
            }

            val tokens = oauthClient.exchangeAuthorizationCode(
                code = parsed.code,
                redirectUri = flow.redirectUri,
                codeVerifier = flow.codeVerifier,
            )
            val uid = oauthClient.probeSubject(tokens.accessToken)
            val refreshToken = tokens.refreshToken
                ?: throw OAuthTokenException(
                    502,
                    "missing_refresh_token",
                    AuthErrorMessages.codeExchangeErrorMessage(502, "missing_refresh_token", "", localeProvider()),
                    localeProvider(),
                )

            val sessionId = UUID.randomUUID().toString()
            val capturedGeneration: Long
            synchronized(authLock) {
                if (callbackGeneration != startGeneration) {
                    return Result.failure(SessionSwitchedException())
                }
                val newSession = PersistedAuthSession(
                    uid = uid,
                    sessionId = sessionId,
                    deploymentId = deploymentId,
                    refreshToken = refreshToken,
                    reauthRequired = false,
                    updatedAt = nowMs(),
                    reauthReason = null,
                )
                // Require durable persistence before replacing an existing valid pending session.
                storage.writeSession(newSession)
                activeSessionCache = newSession
                pendingDurableSession = null
                callbackGeneration += 1L
                sessionGeneration += 1L
                inFlightRefresh = null
                lastSuccessfulRefreshAttemptId = 0L
                capturedGeneration = sessionGeneration
                memoryAccessToken = MemoryAccessToken(
                    uid = uid,
                    sessionId = sessionId,
                    token = tokens.accessToken,
                    expiresAtMs = nowMs() + tokens.expiresIn * 1000L,
                )
            }

            val matchedInfo = try {
                oauthClient.fetchUserInfo(tokens.accessToken).takeIf { it.sub == uid }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                null
            }

            synchronized(authLock) {
                val current = readMatchingSessionLocked(allowFallbackToCache = true)
                if (
                    sessionGeneration != capturedGeneration ||
                    current == null ||
                    current.uid != uid ||
                    current.sessionId != sessionId
                ) {
                    return Result.failure(SessionSwitchedException())
                }
                val profileUpdatedAt = if (matchedInfo != null) nowMs() else current.profileUpdatedAt
                val nextDisplayName = matchedInfo?.displayName ?: current.displayName
                val nextAvatarUrl = matchedInfo?.avatarUrl ?: current.avatarUrl
                if (matchedInfo != null) {
                    persistSessionLocked(
                        current.copy(
                            displayName = nextDisplayName,
                            avatarUrl = nextAvatarUrl,
                            profileUpdatedAt = profileUpdatedAt,
                        ),
                    )
                }
                val publishedSnapshot = AuthSnapshot(
                    status = if (current.reauthRequired) AuthStatus.REAUTH_REQUIRED else AuthStatus.AUTHENTICATED,
                    uid = uid,
                    sessionId = sessionId,
                    displayName = nextDisplayName,
                    avatarUrl = nextAvatarUrl,
                    profileUpdatedAt = profileUpdatedAt,
                    reauthReason = current.reauthReason,
                )
                _snapshot.value = publishedSnapshot
                return Result.success(publishedSnapshot)
            }
        } catch (e: CancellationException) {
            synchronized(authLock) {
                if (_snapshot.value.busy) {
                    _snapshot.value = snapshotFromCurrentStateLocked().copy(busy = false)
                }
            }
            throw e
        } catch (e: Exception) {
            val locale = localeProvider()
            val errorMsg = if (e is OAuthTokenException) {
                AuthErrorMessages.codeExchangeErrorMessage(e.status, e.code, e.rawMessage, locale)
            } else {
                e.message ?: AuthErrorMessages.codeExchangeErrorMessage(500, "unknown", "", locale)
            }
            synchronized(authLock) {
                if (_snapshot.value.busy) {
                    _snapshot.value = snapshotFromCurrentStateLocked().copy(
                        busy = false,
                        errorMessage = errorMsg,
                    )
                }
            }
            return Result.failure(e)
        }
    }

    suspend fun fetchBalances(uid: String, sessionId: String) =
        readAccount(uid, sessionId) { client, token -> client.fetchBalances(token, uid) }

    suspend fun fetchUsageSummary(uid: String, sessionId: String) =
        readAccount(uid, sessionId) { client, token ->
            client.fetchUsageSummary(token, uid).also { check(it.business == "todo") }
        }

    suspend fun listUsageTransactions(uid: String, sessionId: String, cursor: String?) =
        readAccount(uid, sessionId) { client, token ->
            client.listUsageTransactions(token, uid, cursor).also { check(it.business == "todo") }
        }

    private suspend fun <T> readAccount(
        uid: String, sessionId: String,
        request: suspend (`fun`.yunle.auth.YunleAccountClient, String) -> T,
    ): T {
        check(deploymentId == TodoConfig.OFFICIAL_DEPLOYMENT_ID && TodoConfig.DEPLOYMENT_ID == deploymentId)
        suspend fun read(refresh: Boolean): T {
            val token = getAccessToken(refresh, uid, sessionId, allowReauthOnFailure = false)
            val value = oauthClient.withAccountClient { client -> request(client, token) }
            val current = snapshot.value
            if (current.status != AuthStatus.AUTHENTICATED || current.uid != uid || current.sessionId != sessionId)
                throw CancellationException("Session changed")
            return value
        }
        return try {
            read(false)
        } catch (failure: `fun`.yunle.auth.YunleAuthException.TokenRequestFailed) {
            if (failure.status != 401) throw failure
            read(true)
        }
    }

    suspend fun getAccessToken(
        forceRefresh: Boolean = false,
        expectedUid: String? = null,
        expectedSessionId: String? = null,
        allowReauthOnFailure: Boolean = true,
    ): String {
        val inFlight = synchronized(authLock) {
            val session = readMatchingSessionLocked(allowFallbackToCache = true)
                ?: throw ReauthRequiredException(AuthErrorMessages.notSignedInMessage(localeProvider()))
            assertSessionMatches(session, expectedUid, expectedSessionId)
            if (session.reauthRequired || session.refreshToken.isBlank()) {
                val reason = session.reauthReason ?: AuthReauthReason.SESSION_EXPIRED
                throw ReauthRequiredException(AuthErrorMessages.reauthMessage(reason, localeProvider()), reason)
            }
            val current = memoryAccessToken
            if (
                !forceRefresh &&
                current != null &&
                current.uid == session.uid &&
                current.sessionId == session.sessionId &&
                current.expiresAtMs - TOKEN_SKEW_MS > nowMs()
            ) {
                return current.token
            }

            val existing = inFlightRefresh
            if (
                existing != null &&
                existing.generation == sessionGeneration &&
                existing.uid == session.uid &&
                existing.sessionId == session.sessionId
            ) {
                if (allowReauthOnFailure) {
                    existing.allowReauth = true
                }
                existing
            } else {
                val capturedUid = session.uid
                val capturedSessionId = session.sessionId
                val capturedRefreshToken = session.refreshToken
                val capturedGeneration = sessionGeneration
                val attemptId = ++nextRefreshAttemptId
                val deferred = refreshScope.async {
                    performRefresh(
                        capturedUid = capturedUid,
                        capturedSessionId = capturedSessionId,
                        capturedRefreshToken = capturedRefreshToken,
                        capturedGeneration = capturedGeneration,
                        attemptId = attemptId,
                    )
                }
                val created = InFlightRefresh(
                    generation = capturedGeneration,
                    attemptId = attemptId,
                    uid = capturedUid,
                    sessionId = capturedSessionId,
                    allowReauth = allowReauthOnFailure,
                    deferred = deferred,
                )
                inFlightRefresh = created
                created
            }
        }

        // Caller cancellation cancels only this await; the refresh coroutine completes and persists on refreshScope.
        val outcome = inFlight.deferred.await()

        return synchronized(authLock) {
            val currentAfter = readMatchingSessionLocked(allowFallbackToCache = true)
            if (
                sessionGeneration != inFlight.generation ||
                currentAfter == null ||
                currentAfter.uid != inFlight.uid ||
                currentAfter.sessionId != inFlight.sessionId
            ) {
                throw SessionSwitchedException()
            }
            when (outcome) {
                is RefreshOutcome.Success -> {
                    if (currentAfter.reauthRequired) {
                        val reason = currentAfter.reauthReason ?: AuthReauthReason.SESSION_EXPIRED
                        throw ReauthRequiredException(AuthErrorMessages.reauthMessage(reason, localeProvider()), reason)
                    }
                    outcome.accessToken
                }
                RefreshOutcome.SessionSwitched -> throw SessionSwitchedException()
                is RefreshOutcome.ReauthAlreadyRequired -> throw ReauthRequiredException(outcome.message, outcome.reason)
                is RefreshOutcome.TokenFailure -> {
                    val e = outcome.error
                    if (
                        allowReauthOnFailure &&
                        AuthErrorMessages.isTerminalRefreshFailure(e.status, e.code) &&
                        outcome.attemptId > lastSuccessfulRefreshAttemptId
                    ) {
                        val reason = AuthErrorMessages.classifyRefreshFailure(e.status, e.code, e.rawMessage)
                        val userMessage = AuthErrorMessages.reauthMessage(reason, localeProvider())
                        markReauthRequiredLocked(
                            errorMessage = userMessage,
                            reason = reason,
                            expectedUid = inFlight.uid,
                            expectedSessionId = inFlight.sessionId,
                        )
                        throw ReauthRequiredException(userMessage, reason)
                    }
                    if (e.status >= 500 || e.status == 429) {
                        throw OAuthTokenException(
                            status = e.status,
                            code = e.code,
                            rawMessage = AuthErrorMessages.transientRefreshMessage(localeProvider()),
                            locale = localeProvider(),
                        )
                    }
                    throw e
                }
                is RefreshOutcome.OtherFailure -> throw outcome.error
            }
        }
    }

    private suspend fun performRefresh(
        capturedUid: String,
        capturedSessionId: String,
        capturedRefreshToken: String,
        capturedGeneration: Long,
        attemptId: Long,
    ): RefreshOutcome {
        return try {
            val refreshed = oauthClient.refreshAccessToken(capturedRefreshToken)
            synchronized(authLock) {
                val currentAfterNetwork = readMatchingSessionLocked(allowFallbackToCache = true)
                if (
                    sessionGeneration != capturedGeneration ||
                    currentAfterNetwork == null ||
                    currentAfterNetwork.uid != capturedUid ||
                    currentAfterNetwork.sessionId != capturedSessionId
                ) {
                    return@synchronized RefreshOutcome.SessionSwitched
                }
                val nextRefresh = refreshed.refreshToken ?: currentAfterNetwork.refreshToken
                if (currentAfterNetwork.reauthRequired) {
                    // Retain the rotated credential durably without overriding a newer reauth decision.
                    persistSessionLocked(
                        currentAfterNetwork.copy(
                            refreshToken = nextRefresh,
                            updatedAt = nowMs(),
                        ),
                    )
                    val reason = currentAfterNetwork.reauthReason ?: AuthReauthReason.SESSION_EXPIRED
                    return@synchronized RefreshOutcome.ReauthAlreadyRequired(
                        message = AuthErrorMessages.reauthMessage(reason, localeProvider()),
                        reason = reason,
                    )
                }
                val updatedSession = currentAfterNetwork.copy(
                    refreshToken = nextRefresh,
                    reauthRequired = false,
                    reauthReason = null,
                    updatedAt = nowMs(),
                )
                // Always retain rotated credential in memory even if durable storage write fails temporarily.
                persistSessionLocked(updatedSession)
                memoryAccessToken = MemoryAccessToken(
                    uid = capturedUid,
                    sessionId = capturedSessionId,
                    token = refreshed.accessToken,
                    expiresAtMs = nowMs() + refreshed.expiresIn * 1000L,
                )
                lastSuccessfulRefreshAttemptId = maxOf(lastSuccessfulRefreshAttemptId, attemptId)
                _snapshot.value = AuthSnapshot(
                    status = AuthStatus.AUTHENTICATED,
                    uid = capturedUid,
                    sessionId = capturedSessionId,
                    displayName = currentAfterNetwork.displayName,
                    avatarUrl = currentAfterNetwork.avatarUrl,
                    profileUpdatedAt = currentAfterNetwork.profileUpdatedAt,
                    reauthReason = null,
                )
                RefreshOutcome.Success(refreshed.accessToken, attemptId)
            }
        } catch (e: OAuthTokenException) {
            synchronized(authLock) {
                val active = inFlightRefresh
                val authorizedReauth = active != null && active.attemptId == attemptId && active.allowReauth
                val current = readMatchingSessionLocked(allowFallbackToCache = true)
                if (
                    authorizedReauth &&
                    sessionGeneration == capturedGeneration &&
                    current != null &&
                    current.uid == capturedUid &&
                    current.sessionId == capturedSessionId &&
                    attemptId > lastSuccessfulRefreshAttemptId &&
                    AuthErrorMessages.isTerminalRefreshFailure(e.status, e.code)
                ) {
                    val reason = AuthErrorMessages.classifyRefreshFailure(e.status, e.code, e.rawMessage)
                    val userMessage = AuthErrorMessages.reauthMessage(reason, localeProvider())
                    markReauthRequiredLocked(
                        errorMessage = userMessage,
                        reason = reason,
                        expectedUid = capturedUid,
                        expectedSessionId = capturedSessionId,
                    )
                }
            }
            RefreshOutcome.TokenFailure(e, attemptId)
        } catch (e: Throwable) {
            if (e is Error) throw e
            RefreshOutcome.OtherFailure(e)
        } finally {
            synchronized(authLock) {
                if (inFlightRefresh?.attemptId == attemptId) {
                    inFlightRefresh = null
                }
            }
        }
    }

    suspend fun refreshProfileIfNeeded(force: Boolean = false) {
        profileRefreshMutex.withLock {
            val capturedUid: String
            val capturedSessionId: String
            val capturedGeneration: Long

            synchronized(authLock) {
                val session = readMatchingSessionLocked(allowFallbackToCache = true) ?: return
                if (session.reauthRequired || session.refreshToken.isBlank()) return
                val updatedAt = session.profileUpdatedAt
                val age = if (updatedAt != null) nowMs() - updatedAt else Long.MAX_VALUE
                if (!force && updatedAt != null && age in 0 until PROFILE_TTL_MS) {
                    return
                }
                capturedUid = session.uid
                capturedSessionId = session.sessionId
                capturedGeneration = sessionGeneration
            }

            val info = try {
                val initialToken = getAccessToken(
                    expectedUid = capturedUid,
                    expectedSessionId = capturedSessionId,
                    allowReauthOnFailure = false,
                )
                try {
                    oauthClient.fetchUserInfo(initialToken)
                } catch (e: OAuthTokenException) {
                    if (e.status != 401) throw e
                    val refreshedToken = getAccessToken(
                        forceRefresh = true,
                        expectedUid = capturedUid,
                        expectedSessionId = capturedSessionId,
                        allowReauthOnFailure = false,
                    )
                    oauthClient.fetchUserInfo(refreshedToken)
                }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                return
            }

            if (info.sub != capturedUid) return

            synchronized(authLock) {
                val latest = readMatchingSessionLocked(allowFallbackToCache = true) ?: return
                if (sessionGeneration != capturedGeneration || latest.uid != capturedUid || latest.sessionId != capturedSessionId) {
                    return
                }
                val nextDisplayName = if (info.hasProfileClaims) info.displayName else latest.displayName
                val nextAvatarUrl = if (info.hasProfileClaims) {
                    if (info.pictureRejected) latest.avatarUrl else info.avatarUrl
                } else {
                    latest.avatarUrl
                }
                val checkedAt = nowMs()
                persistSessionLocked(
                    latest.copy(
                        displayName = nextDisplayName,
                        avatarUrl = nextAvatarUrl,
                        profileUpdatedAt = checkedAt,
                    ),
                )
                _snapshot.value = _snapshot.value.copy(
                    displayName = nextDisplayName,
                    avatarUrl = nextAvatarUrl,
                    profileUpdatedAt = checkedAt,
                )
            }
        }
    }

    fun markReauthRequired(
        errorMessage: String? = null,
        expectedUid: String? = null,
        expectedSessionId: String? = null,
        reason: AuthReauthReason? = null,
    ) {
        synchronized(authLock) {
            markReauthRequiredLocked(errorMessage, expectedUid, expectedSessionId, reason)
        }
    }

    private fun markReauthRequiredLocked(
        errorMessage: String?,
        expectedUid: String?,
        expectedSessionId: String?,
        reason: AuthReauthReason? = null,
    ) {
        val existing = readMatchingSessionLocked(allowFallbackToCache = true) ?: return
        if (expectedUid != null && existing.uid != expectedUid) return
        if (expectedSessionId != null && existing.sessionId != expectedSessionId) return

        val locale = localeProvider()
        val effectiveReason = reason ?: existing.reauthReason ?: AuthReauthReason.SESSION_EXPIRED
        val trimmed = errorMessage?.trim().orEmpty()
        val effectiveMessage = if (trimmed.isNotEmpty()) {
            val lower = trimmed.lowercase(Locale.ROOT)
            if (lower.contains("session not found") || lower.contains("invalid refresh token") || lower.contains("grant revoked")) {
                AuthErrorMessages.reauthMessage(AuthReauthReason.SESSION_ENDED, locale)
            } else {
                trimmed
            }
        } else {
            AuthErrorMessages.reauthMessage(effectiveReason, locale)
        }

        memoryAccessToken = null
        // Always supersede pending authenticated writes even while storage is unavailable.
        persistSessionLocked(
            existing.copy(
                reauthRequired = true,
                reauthReason = effectiveReason,
                updatedAt = nowMs(),
            ),
        )
        _snapshot.value = AuthSnapshot(
            status = AuthStatus.REAUTH_REQUIRED,
            uid = existing.uid,
            sessionId = existing.sessionId,
            displayName = existing.displayName,
            avatarUrl = existing.avatarUrl,
            profileUpdatedAt = existing.profileUpdatedAt,
            errorMessage = effectiveMessage,
            reauthReason = effectiveReason,
        )
    }

    fun clearError() {
        synchronized(authLock) {
            _snapshot.value = _snapshot.value.copy(errorMessage = null)
        }
    }

    fun signOut() {
        synchronized(authLock) {
            storage.writeSession(null)
            storage.clearPendingFlow()
            activeSessionCache = null
            pendingDurableSession = null
            callbackGeneration += 1L
            sessionGeneration += 1L
            inFlightRefresh = null
            lastSuccessfulRefreshAttemptId = 0L
            memoryAccessToken = null
            _snapshot.value = AuthSnapshot(status = AuthStatus.GUEST, uid = null, sessionId = null)
        }
    }

    private fun assertSessionMatches(
        session: PersistedAuthSession,
        expectedUid: String?,
        expectedSessionId: String?,
    ) {
        if (expectedUid != null && session.uid != expectedUid) {
            throw SessionSwitchedException()
        }
        if (expectedSessionId != null && session.sessionId != expectedSessionId) {
            throw SessionSwitchedException()
        }
    }

    private fun flushPendingDurableSessionLocked() {
        val pending = pendingDurableSession ?: return
        if (runCatching { storage.writeSession(pending) }.isSuccess) {
            pendingDurableSession = null
        }
    }

    private fun persistSessionLocked(updated: PersistedAuthSession) {
        activeSessionCache = updated
        try {
            storage.writeSession(updated)
            pendingDurableSession = null
        } catch (_: Exception) {
            pendingDurableSession = updated
        }
    }

    private fun readMatchingSessionStrict(): PersistedAuthSession? {
        val persisted = storage.readSession() ?: return null
        val sessionDeployment = persisted.deploymentId?.takeIf { it.isNotBlank() }
            ?: TodoConfig.OFFICIAL_DEPLOYMENT_ID
        if (sessionDeployment != deploymentId) return null
        return persisted
    }

    private fun readMatchingSessionLocked(allowFallbackToCache: Boolean = false): PersistedAuthSession? {
        flushPendingDurableSessionLocked()
        pendingDurableSession?.let { pending ->
            val sessionDeployment = pending.deploymentId?.takeIf { it.isNotBlank() }
                ?: TodoConfig.OFFICIAL_DEPLOYMENT_ID
            return if (sessionDeployment == deploymentId) pending else null
        }
        return try {
            val persisted = storage.readSession()
            if (persisted == null) {
                activeSessionCache = null
                return null
            }
            val sessionDeployment = persisted.deploymentId?.takeIf { it.isNotBlank() }
                ?: TodoConfig.OFFICIAL_DEPLOYMENT_ID
            if (sessionDeployment != deploymentId) {
                activeSessionCache = null
                null
            } else {
                activeSessionCache = persisted
                persisted
            }
        } catch (_: Exception) {
            if (allowFallbackToCache) {
                activeSessionCache?.takeIf { cached ->
                    val sessionDeployment = cached.deploymentId?.takeIf { it.isNotBlank() }
                        ?: TodoConfig.OFFICIAL_DEPLOYMENT_ID
                    sessionDeployment == deploymentId
                }
            } else {
                null
            }
        }
    }

    private fun snapshotFromCurrentStateLocked(): AuthSnapshot {
        flushPendingDurableSessionLocked()
        pendingDurableSession?.let { pending ->
            val sessionDeployment = pending.deploymentId?.takeIf { it.isNotBlank() }
                ?: TodoConfig.OFFICIAL_DEPLOYMENT_ID
            return if (sessionDeployment == deploymentId) snapshotFromSession(pending) else AuthSnapshot(status = AuthStatus.GUEST)
        }
        return readInitialSnapshot()
    }

    private fun snapshotFromSession(persisted: PersistedAuthSession): AuthSnapshot {
        val locale = localeProvider()
        return if (persisted.reauthRequired || persisted.refreshToken.isBlank()) {
            val reason = persisted.reauthReason ?: AuthReauthReason.SESSION_EXPIRED
            AuthSnapshot(
                status = AuthStatus.REAUTH_REQUIRED,
                uid = persisted.uid,
                sessionId = persisted.sessionId,
                displayName = persisted.displayName,
                avatarUrl = persisted.avatarUrl,
                profileUpdatedAt = persisted.profileUpdatedAt,
                errorMessage = AuthErrorMessages.reauthMessage(reason, locale),
                reauthReason = reason,
            )
        } else {
            AuthSnapshot(
                status = AuthStatus.AUTHENTICATED,
                uid = persisted.uid,
                sessionId = persisted.sessionId,
                displayName = persisted.displayName,
                avatarUrl = persisted.avatarUrl,
                profileUpdatedAt = persisted.profileUpdatedAt,
            )
        }
    }

    private fun readInitialSnapshot(): AuthSnapshot {
        val persisted = runCatching { readMatchingSessionStrict() }.getOrNull()
            ?: return AuthSnapshot(status = AuthStatus.GUEST)
        return snapshotFromSession(persisted)
    }

    private data class MemoryAccessToken(
        val uid: String,
        val sessionId: String,
        val token: String,
        val expiresAtMs: Long,
    )

    companion object {
        private const val TOKEN_SKEW_MS = 15_000L
        private const val PROFILE_TTL_MS = 15 * 60 * 1000L
    }
}
