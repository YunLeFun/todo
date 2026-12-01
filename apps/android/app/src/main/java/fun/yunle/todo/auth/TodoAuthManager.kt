package `fun`.yunle.todo.auth

import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.browser.customtabs.CustomTabsIntent
import `fun`.yunle.todo.config.TodoConfig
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
) {
    private val refreshMutex = Mutex()
    private var memoryAccessToken: MemoryAccessToken? = null

    private val _snapshot = MutableStateFlow(readInitialSnapshot())
    val snapshot: StateFlow<AuthSnapshot> = _snapshot.asStateFlow()

    fun beginAuthUrl(switchAccount: Boolean = false): String {
        val state = PkceUtils.generateRandomToken(24)
        val nonce = PkceUtils.generateRandomToken(24)
        val codeVerifier = PkceUtils.generateRandomToken(32)
        val codeChallenge = PkceUtils.computeCodeChallenge(codeVerifier)
        val redirectUri = TodoConfig.REDIRECT_URI

        storage.writePendingFlow(
            PendingAuthFlow(
                state = state,
                nonce = nonce,
                codeVerifier = codeVerifier,
                redirectUri = redirectUri,
                createdAt = nowMs(),
            ),
        )

        return oauthClient.buildAuthorizeUrl(
            redirectUri = redirectUri,
            state = state,
            nonce = nonce,
            codeChallenge = codeChallenge,
            prompt = if (switchAccount) "login select_account" else null,
        )
    }

    fun launchCustomTab(context: Context, switchAccount: Boolean = false) {
        val url = beginAuthUrl(switchAccount = switchAccount)
        val uri = Uri.parse(url)
        val customTabs = CustomTabsIntent.Builder().setShowTitle(true).build()
        runCatching {
            customTabs.launchUrl(context, uri)
        }.onFailure {
            val fallback = Intent(Intent.ACTION_VIEW, uri).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(fallback)
        }
    }

    suspend fun completeCallback(uri: Uri): Result<AuthSnapshot> {
        return try {
            val parsed = when (val res = oauthClient.parseCallbackUri(uri)) {
                is CallbackParseResult.Failure -> {
                    _snapshot.value = _snapshot.value.copy(busy = false, errorMessage = res.message)
                    return Result.failure(IllegalArgumentException(res.message))
                }
                is CallbackParseResult.Success -> res
            }

            val flow = storage.consumePendingFlow(parsed.state)
            if (flow == null) {
                val msg = "授权会话已过期或状态不匹配，请重新发起登录"
                _snapshot.value = _snapshot.value.copy(busy = false, errorMessage = msg)
                return Result.failure(IllegalStateException(msg))
            }

            _snapshot.value = _snapshot.value.copy(busy = true, errorMessage = null)
            val tokens = oauthClient.exchangeAuthorizationCode(
                code = parsed.code,
                redirectUri = flow.redirectUri,
                codeVerifier = flow.codeVerifier,
            )
            val uid = oauthClient.probeSubject(tokens.accessToken)
            val refreshToken = tokens.refreshToken
                ?: throw OAuthTokenException(502, "missing_refresh_token", "认证服务未返回离线刷新令牌")

            val sessionId = UUID.randomUUID().toString()
            storage.writeSession(
                PersistedAuthSession(
                    uid = uid,
                    sessionId = sessionId,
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
            val authenticated = AuthSnapshot(
                status = AuthStatus.AUTHENTICATED,
                uid = uid,
                sessionId = sessionId,
            )
            _snapshot.value = authenticated
            Result.success(authenticated)
        } catch (e: Exception) {
            _snapshot.value = readInitialSnapshot().copy(
                busy = false,
                errorMessage = e.message ?: "登录失败，请稍后重试",
            )
            Result.failure(e)
        }
    }

    suspend fun getAccessToken(
        forceRefresh: Boolean = false,
        expectedUid: String? = null,
        expectedSessionId: String? = null,
    ): String {
        val session = storage.readSession() ?: throw ReauthRequiredException("尚未登录云乐坊账号")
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

        return refreshMutex.withLock {
            val latestSession = storage.readSession() ?: throw ReauthRequiredException("尚未登录云乐坊账号")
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

            val capturedUid = latestSession.uid
            val capturedSessionId = latestSession.sessionId
            try {
                val refreshed = oauthClient.refreshAccessToken(latestSession.refreshToken)
                val currentAfterNetwork = storage.readSession()
                if (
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
                )
                refreshed.accessToken
            } catch (e: OAuthTokenException) {
                val currentAfterNetwork = storage.readSession()
                if (
                    currentAfterNetwork == null ||
                    currentAfterNetwork.uid != capturedUid ||
                    currentAfterNetwork.sessionId != capturedSessionId
                ) {
                    throw SessionSwitchedException()
                }
                if (e.status == 400 || e.status == 401 || e.code == "invalid_grant" || e.code == "unauthorized_client") {
                    markReauthRequired(
                        errorMessage = e.message,
                        expectedUid = capturedUid,
                        expectedSessionId = capturedSessionId,
                    )
                    throw ReauthRequiredException()
                }
                throw e
            }
        }
    }

    fun markReauthRequired(
        errorMessage: String? = null,
        expectedUid: String? = null,
        expectedSessionId: String? = null,
    ) {
        val existing = storage.readSession() ?: return
        if (expectedUid != null && existing.uid != expectedUid) return
        if (expectedSessionId != null && existing.sessionId != expectedSessionId) return

        memoryAccessToken = null
        storage.writeSession(existing.copy(reauthRequired = true, updatedAt = nowMs()))
        _snapshot.value = AuthSnapshot(
            status = AuthStatus.REAUTH_REQUIRED,
            uid = existing.uid,
            sessionId = existing.sessionId,
            errorMessage = errorMessage,
        )
    }

    fun clearError() {
        _snapshot.value = _snapshot.value.copy(errorMessage = null)
    }

    fun signOut() {
        memoryAccessToken = null
        storage.clearPendingFlow()
        storage.writeSession(null)
        _snapshot.value = AuthSnapshot(status = AuthStatus.GUEST, uid = null, sessionId = null)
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

    private fun readInitialSnapshot(): AuthSnapshot {
        val persisted = runCatching { storage.readSession() }.getOrNull()
            ?: return AuthSnapshot(status = AuthStatus.GUEST)
        return if (persisted.reauthRequired || persisted.refreshToken.isBlank()) {
            AuthSnapshot(
                status = AuthStatus.REAUTH_REQUIRED,
                uid = persisted.uid,
                sessionId = persisted.sessionId,
            )
        } else {
            AuthSnapshot(
                status = AuthStatus.AUTHENTICATED,
                uid = persisted.uid,
                sessionId = persisted.sessionId,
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
    }
}
