package `fun`.yunle.todo.auth

import android.content.Context
import android.net.Uri
import `fun`.yunle.auth.AuthRedirect
import `fun`.yunle.auth.PendingSignInRequest
import `fun`.yunle.auth.YunleAuthBrowser
import `fun`.yunle.todo.config.TodoConfig
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.util.UUID

class TodoAuthManager(
    private val storage: AuthSessionStorage,
    private val oauthClient: OAuthClient = OAuthClient(),
    private val nowMs: () -> Long = { System.currentTimeMillis() },
    private val deploymentId: String = TodoConfig.DEPLOYMENT_ID,
) {
    private val authLock = Any()
    private val refreshMutex = Mutex()
    private val profileRefreshMutex = Mutex()
    private var callbackGeneration: Long = 0L
    private var sessionGeneration: Long = 0L
    private var memoryAccessToken: MemoryAccessToken? = null

    private val _snapshot = MutableStateFlow(readInitialSnapshot())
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
                    synchronized(authLock) {
                        val failureState = res.state
                        if (failureState != null) {
                            // Only surface & clear busy if this error matches the active pending flow.
                            if (storage.consumePendingFlow(failureState) != null) {
                                _snapshot.value = _snapshot.value.copy(busy = false, errorMessage = res.message)
                            }
                        } else if (!_snapshot.value.busy) {
                            val diagnostic = if (res.isProviderError) {
                                "授权回调缺少状态校验，请重新发起登录"
                            } else {
                                res.message
                            }
                            _snapshot.value = _snapshot.value.copy(errorMessage = diagnostic)
                        }
                    }
                    return Result.failure(IllegalArgumentException(res.message))
                }
                is CallbackParseResult.Success -> res
            }

            synchronized(authLock) {
                val consumed = storage.consumePendingFlow(parsed.state)
                val flowDeployment = consumed?.deploymentId?.takeIf { it.isNotBlank() } ?: TodoConfig.OFFICIAL_DEPLOYMENT_ID
                if (consumed == null || flowDeployment != deploymentId) {
                    val msg = "授权会话已过期或状态不匹配，请重新发起登录"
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
                ?: throw OAuthTokenException(502, "missing_refresh_token", "认证服务未返回离线刷新令牌")

            val sessionId = UUID.randomUUID().toString()
            val capturedGeneration: Long
            synchronized(authLock) {
                if (callbackGeneration != startGeneration) {
                    return Result.failure(SessionSwitchedException())
                }
                callbackGeneration += 1L
                sessionGeneration += 1L
                capturedGeneration = sessionGeneration
                storage.writeSession(
                    PersistedAuthSession(
                        uid = uid,
                        sessionId = sessionId,
                        deploymentId = deploymentId,
                        refreshToken = refreshToken,
                        reauthRequired = false,
                        updatedAt = nowMs(),
                    ),
                )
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
                val current = readMatchingSession()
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
                    runCatching {
                        storage.writeSession(
                            current.copy(
                                displayName = nextDisplayName,
                                avatarUrl = nextAvatarUrl,
                                profileUpdatedAt = profileUpdatedAt,
                            ),
                        )
                    }
                }
                val publishedSnapshot = AuthSnapshot(
                    status = if (current.reauthRequired) AuthStatus.REAUTH_REQUIRED else AuthStatus.AUTHENTICATED,
                    uid = uid,
                    sessionId = sessionId,
                    displayName = nextDisplayName,
                    avatarUrl = nextAvatarUrl,
                    profileUpdatedAt = profileUpdatedAt,
                )
                _snapshot.value = publishedSnapshot
                return Result.success(publishedSnapshot)
            }
        } catch (e: CancellationException) {
            synchronized(authLock) {
                if (_snapshot.value.busy) {
                    _snapshot.value = readInitialSnapshot().copy(busy = false)
                }
            }
            throw e
        } catch (e: Exception) {
            synchronized(authLock) {
                if (_snapshot.value.busy) {
                    _snapshot.value = readInitialSnapshot().copy(
                        busy = false,
                        errorMessage = e.message ?: "登录失败，请稍后重试",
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
        synchronized(authLock) {
            val session = readMatchingSession() ?: throw ReauthRequiredException("尚未登录云乐坊账号")
            assertSessionMatches(session, expectedUid, expectedSessionId)
            if (session.reauthRequired || session.refreshToken.isBlank()) {
                throw ReauthRequiredException()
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
        }

        return refreshMutex.withLock {
            val capturedUid: String
            val capturedSessionId: String
            val capturedRefreshToken: String
            val capturedGeneration: Long

            synchronized(authLock) {
                val latestSession = readMatchingSession() ?: throw ReauthRequiredException("尚未登录云乐坊账号")
                assertSessionMatches(latestSession, expectedUid, expectedSessionId)
                if (latestSession.reauthRequired || latestSession.refreshToken.isBlank()) {
                    throw ReauthRequiredException()
                }
                val latestMemory = memoryAccessToken
                if (
                    !forceRefresh &&
                    latestMemory != null &&
                    latestMemory.uid == latestSession.uid &&
                    latestMemory.sessionId == latestSession.sessionId &&
                    latestMemory.expiresAtMs - TOKEN_SKEW_MS > nowMs()
                ) {
                    return@withLock latestMemory.token
                }
                capturedUid = latestSession.uid
                capturedSessionId = latestSession.sessionId
                capturedRefreshToken = latestSession.refreshToken
                capturedGeneration = sessionGeneration
            }

            try {
                val refreshed = oauthClient.refreshAccessToken(capturedRefreshToken)
                synchronized(authLock) {
                    val currentAfterNetwork = readMatchingSession()
                    if (
                        sessionGeneration != capturedGeneration ||
                        currentAfterNetwork == null ||
                        currentAfterNetwork.uid != capturedUid ||
                        currentAfterNetwork.sessionId != capturedSessionId
                    ) {
                        throw SessionSwitchedException()
                    }
                    val nextRefresh = refreshed.refreshToken ?: currentAfterNetwork.refreshToken
                    storage.writeSession(
                        currentAfterNetwork.copy(
                            refreshToken = nextRefresh,
                            reauthRequired = false,
                            updatedAt = nowMs(),
                        ),
                    )
                    memoryAccessToken = MemoryAccessToken(
                        uid = capturedUid,
                        sessionId = capturedSessionId,
                        token = refreshed.accessToken,
                        expiresAtMs = nowMs() + refreshed.expiresIn * 1000L,
                    )
                    _snapshot.value = AuthSnapshot(
                        status = AuthStatus.AUTHENTICATED,
                        uid = capturedUid,
                        sessionId = capturedSessionId,
                        displayName = currentAfterNetwork.displayName,
                        avatarUrl = currentAfterNetwork.avatarUrl,
                        profileUpdatedAt = currentAfterNetwork.profileUpdatedAt,
                    )
                    return@withLock refreshed.accessToken
                }
            } catch (e: OAuthTokenException) {
                synchronized(authLock) {
                    val currentAfterNetwork = readMatchingSession()
                    if (
                        sessionGeneration != capturedGeneration ||
                        currentAfterNetwork == null ||
                        currentAfterNetwork.uid != capturedUid ||
                        currentAfterNetwork.sessionId != capturedSessionId
                    ) {
                        throw SessionSwitchedException()
                    }
                    if (
                        allowReauthOnFailure &&
                        (e.status == 400 || e.status == 401 || e.status == 403 || e.code == "invalid_grant" || e.code == "unauthorized_client")
                    ) {
                        markReauthRequiredLocked(
                            errorMessage = e.message,
                            expectedUid = capturedUid,
                            expectedSessionId = capturedSessionId,
                        )
                        throw ReauthRequiredException()
                    }
                }
                throw e
            }
        }
    }

    suspend fun refreshProfileIfNeeded(force: Boolean = false) {
        profileRefreshMutex.withLock {
            val capturedUid: String
            val capturedSessionId: String
            val capturedGeneration: Long

            synchronized(authLock) {
                val session = readMatchingSession() ?: return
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
                val latest = readMatchingSession() ?: return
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
                storage.writeSession(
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
    ) {
        synchronized(authLock) {
            markReauthRequiredLocked(errorMessage, expectedUid, expectedSessionId)
        }
    }

    private fun markReauthRequiredLocked(
        errorMessage: String?,
        expectedUid: String?,
        expectedSessionId: String?,
    ) {
        val existing = readMatchingSession() ?: return
        if (expectedUid != null && existing.uid != expectedUid) return
        if (expectedSessionId != null && existing.sessionId != expectedSessionId) return

        memoryAccessToken = null
        storage.writeSession(existing.copy(reauthRequired = true, updatedAt = nowMs()))
        _snapshot.value = AuthSnapshot(
            status = AuthStatus.REAUTH_REQUIRED,
            uid = existing.uid,
            sessionId = existing.sessionId,
            displayName = existing.displayName,
            avatarUrl = existing.avatarUrl,
            profileUpdatedAt = existing.profileUpdatedAt,
            errorMessage = errorMessage,
        )
    }

    fun clearError() {
        synchronized(authLock) {
            _snapshot.value = _snapshot.value.copy(errorMessage = null)
        }
    }

    fun signOut() {
        synchronized(authLock) {
            callbackGeneration += 1L
            sessionGeneration += 1L
            memoryAccessToken = null
            storage.clearPendingFlow()
            storage.writeSession(null)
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

    private fun readMatchingSession(): PersistedAuthSession? {
        val persisted = runCatching { storage.readSession() }.getOrNull() ?: return null
        val sessionDeployment = persisted.deploymentId?.takeIf { it.isNotBlank() }
            ?: TodoConfig.OFFICIAL_DEPLOYMENT_ID
        if (sessionDeployment != deploymentId) return null
        return persisted
    }

    private fun readInitialSnapshot(): AuthSnapshot {
        val persisted = readMatchingSession()
            ?: return AuthSnapshot(status = AuthStatus.GUEST)
        return if (persisted.reauthRequired || persisted.refreshToken.isBlank()) {
            AuthSnapshot(
                status = AuthStatus.REAUTH_REQUIRED,
                uid = persisted.uid,
                sessionId = persisted.sessionId,
                displayName = persisted.displayName,
                avatarUrl = persisted.avatarUrl,
                profileUpdatedAt = persisted.profileUpdatedAt,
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
