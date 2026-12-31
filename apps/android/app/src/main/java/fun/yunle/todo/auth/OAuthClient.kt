package `fun`.yunle.todo.auth

import android.net.Uri
import `fun`.yunle.auth.AuthPromptToken
import `fun`.yunle.auth.AuthRedirect
import `fun`.yunle.auth.CallbackParseResult as SdkCallbackParseResult
import `fun`.yunle.auth.OAuthHttpClient
import `fun`.yunle.auth.OAuthProtocol
import `fun`.yunle.auth.YunleAuthConfig
import `fun`.yunle.auth.YunleAuthException
import `fun`.yunle.todo.config.TodoConfig
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.supervisorScope
import kotlinx.coroutines.withContext
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.atomic.AtomicReference

sealed interface CallbackParseResult {
    data class Success(val code: String, val state: String) : CallbackParseResult
    data class Failure(
        val message: String,
        val code: String? = null,
        val state: String? = null,
        val isProviderError: Boolean = false,
    ) : CallbackParseResult
}

class OAuthClient(
    private val authOrigin: String = TodoConfig.AUTH_ORIGIN,
    private val apiOrigin: String = TodoConfig.API_ORIGIN,
    private val clientId: String = TodoConfig.CLIENT_ID,
    private val resource: String = TodoConfig.TODO_RESOURCE,
    private val scopes: String = TodoConfig.TODO_SCOPES,
    private val callbackScheme: String = TodoConfig.CALLBACK_SCHEME,
    private val callbackPath: String = TodoConfig.CALLBACK_PATH,
    private val connectionFactory: (URL) -> HttpURLConnection = { it.openConnection() as HttpURLConnection },
    private val retryDelaysMs: List<Long> = DEFAULT_REFRESH_RETRY_DELAYS_MS,
    private val refreshRetryBudgetMs: Long = DEFAULT_REFRESH_RETRY_BUDGET_MS,
    private val nowMs: () -> Long = { System.nanoTime() / 1_000_000L },
    private val retryDelay: suspend (Long) -> Unit = { delay(it) },
) {
    companion object {
        val DEFAULT_REFRESH_RETRY_DELAYS_MS: List<Long> = listOf(300L, 800L)
        const val DEFAULT_REFRESH_RETRY_BUDGET_MS: Long = 10_000L
    }
    private val normalizedAuthOrigin = authOrigin.trimEnd('/')
    private val normalizedApiOrigin = apiOrigin.trimEnd('/')
    private val expectedIssuer = "$normalizedAuthOrigin/api/auth"

    private val sdkConfig = YunleAuthConfig(
        issuer = expectedIssuer,
        clientId = clientId,
        redirect = AuthRedirect.CustomScheme(callbackScheme, callbackPath),
        resource = resource,
        scopes = scopes.trim().split(Regex("\\s+")).filter { it.isNotEmpty() },
        storageNamespace = "todo",
        requireIss = false,
        allowLocalhostHttp = isLoopbackOrigin(normalizedAuthOrigin),
    )

    // HttpURLConnection can block in read even after its coroutine is cancelled.
    internal suspend fun <T> withAccountClient(
        request: suspend (`fun`.yunle.auth.YunleAccountClient) -> T,
    ): T = supervisorScope {
        val active = AtomicReference<HttpURLConnection?>()
        val client = `fun`.yunle.auth.YunleAccountClient(sdkConfig) { url ->
            check(url.protocol == "https" && url.authority == "api.yunle.fun")
            val connection = connectionFactory(url)
            active.set(connection)
            ensureActive()
            connection
        }
        val read = async { request(client) }
        try {
            read.await()
        } finally {
            if (!read.isCompleted || read.isCancelled) active.getAndSet(null)?.disconnect()
        }
    }

    private val sdkHttpClient = OAuthHttpClient(
        config = sdkConfig,
        ioDispatcher = Dispatchers.IO,
        connectionFactory = connectionFactory,
    )

    fun buildAuthorizeUrl(
        redirectUri: String = TodoConfig.REDIRECT_URI,
        state: String,
        nonce: String,
        codeChallenge: String,
        prompt: String? = null,
    ): String {
        val effectiveConfig = if (redirectUri == sdkConfig.redirect.uriString) {
            sdkConfig
        } else {
            sdkConfig.copy(redirect = parseRedirect(redirectUri, sdkConfig.redirect))
        }
        val prompts = (prompt.orEmpty())
            .trim()
            .split(Regex("\\s+"))
            .filter { it.isNotEmpty() }
            .mapNotNull { token -> AuthPromptToken.entries.firstOrNull { it.wireValue == token } }
        return OAuthProtocol.buildAuthorizeUrl(
            config = effectiveConfig,
            state = state,
            nonce = nonce,
            codeChallenge = codeChallenge,
            prompts = prompts,
        )
    }

    fun parseCallbackUri(uri: Uri): CallbackParseResult {
        return when (
            val parsed = OAuthProtocol.parseCallbackUrl(
                rawUrl = uri.toString(),
                redirect = sdkConfig.redirect,
                expectedIssuer = expectedIssuer,
                requireIss = false,
            )
        ) {
            is SdkCallbackParseResult.Success -> CallbackParseResult.Success(
                code = parsed.code,
                state = parsed.state,
            )
            is SdkCallbackParseResult.Failure -> when (val err = parsed.error) {
                is YunleAuthException.ProviderError -> CallbackParseResult.Failure(
                    message = AuthErrorMessages.callbackErrorMessage(
                        code = err.code,
                        rawMessage = err.description,
                        isProviderError = true,
                    ),
                    code = err.code,
                    state = parsed.state,
                    isProviderError = true,
                )
                is YunleAuthException.StateMismatch -> CallbackParseResult.Failure(
                    message = AuthErrorMessages.callbackErrorMessage("state_mismatch", err.message, isProviderError = false),
                    code = "state_mismatch",
                    state = parsed.state,
                    isProviderError = false,
                )
                is YunleAuthException.IssuerMismatch -> CallbackParseResult.Failure(
                    message = AuthErrorMessages.callbackErrorMessage("issuer_mismatch", err.message, isProviderError = false),
                    code = "issuer_mismatch",
                    state = parsed.state,
                    isProviderError = false,
                )
                is YunleAuthException.MissingIssuer -> CallbackParseResult.Failure(
                    message = AuthErrorMessages.callbackErrorMessage("missing_issuer", err.message, isProviderError = false),
                    code = "missing_issuer",
                    state = parsed.state,
                    isProviderError = false,
                )
                else -> CallbackParseResult.Failure(
                    message = AuthErrorMessages.callbackErrorMessage(null, err.message, isProviderError = false),
                    code = null,
                    state = parsed.state,
                    isProviderError = false,
                )
            }
        }
    }

    suspend fun exchangeAuthorizationCode(
        code: String,
        redirectUri: String = TodoConfig.REDIRECT_URI,
        codeVerifier: String,
    ): OAuthTokenResponse {
        return try {
            val resp = sdkHttpClient.exchangeAuthorizationCode(
                code = code,
                redirectUri = redirectUri,
                codeVerifier = codeVerifier,
            )
            OAuthTokenResponse(
                accessToken = resp.accessToken,
                refreshToken = resp.refreshToken,
                tokenType = resp.tokenType,
                expiresIn = resp.expiresIn,
            )
        } catch (e: YunleAuthException) {
            throw mapTokenException(e)
        }
    }

    suspend fun refreshAccessToken(refreshToken: String): OAuthTokenResponse {
        val startedAtMs = nowMs()
        var attempt = 0
        while (true) {
            try {
                val resp = sdkHttpClient.refreshAccessToken(refreshToken)
                return OAuthTokenResponse(
                    accessToken = resp.accessToken,
                    refreshToken = resp.refreshToken,
                    tokenType = resp.tokenType,
                    expiresIn = resp.expiresIn,
                )
            } catch (e: CancellationException) {
                throw e
            } catch (e: YunleAuthException) {
                throw mapTokenException(e)
            } catch (e: IOException) {
                if (attempt >= retryDelaysMs.size) {
                    throw e
                }
                val delayMs = retryDelaysMs[attempt]
                val elapsedMs = (nowMs() - startedAtMs).coerceAtLeast(0L)
                if (elapsedMs > refreshRetryBudgetMs || delayMs > refreshRetryBudgetMs - elapsedMs) {
                    throw e
                }
                if (delayMs > 0L) {
                    retryDelay(delayMs)
                }
                attempt += 1
            }
        }
    }

    suspend fun probeSubject(accessToken: String): String = withContext(Dispatchers.IO) {
        val url = URL("$normalizedApiOrigin/v1/todos/sync?cursor=0&limit=1")
        val conn = connectionFactory(url).apply {
            requestMethod = "GET"
            connectTimeout = 12_000
            readTimeout = 20_000
            setRequestProperty("Authorization", "Bearer $accessToken")
            setRequestProperty("Accept", "application/json")
        }
        try {
            val status = conn.responseCode
            if (status !in 200..299) {
                if (status == 403) {
                    throw OAuthTokenException(403, "ACCESS_DENIED", "")
                }
                throw OAuthTokenException(status, "probe_failed", "核对账号主体失败（HTTP $status）")
            }
            val subject = conn.getHeaderField("Yunle-Todo-Subject")?.trim().orEmpty()
            if (subject.isEmpty()) {
                throw OAuthTokenException(502, "missing_subject", "同步服务未返回 Yunle-Todo-Subject 响应头")
            }
            subject
        } finally {
            conn.disconnect()
        }
    }

    suspend fun fetchUserInfo(accessToken: String): AuthUserInfo {
        return try {
            val info = sdkHttpClient.fetchUserInfo(accessToken)
            AuthUserInfo(
                sub = info.sub,
                displayName = info.displayName,
                avatarUrl = info.avatarUrl,
                hasProfileClaims = info.hasProfileClaims,
                pictureRejected = info.pictureRejected,
            )
        } catch (e: YunleAuthException) {
            throw mapTokenException(e)
        }
    }

    private fun mapTokenException(error: YunleAuthException): OAuthTokenException = when (error) {
        is YunleAuthException.TokenRequestFailed -> OAuthTokenException(error.status, error.code, error.message)
        is YunleAuthException.InactiveAccount -> OAuthTokenException(403, "inactive_account", error.message)
        else -> OAuthTokenException(502, "auth_error", error.message)
    }

    private fun parseRedirect(raw: String, fallback: AuthRedirect): AuthRedirect {
        if (raw.startsWith("https://", ignoreCase = true) || raw.startsWith("http://", ignoreCase = true)) {
            return AuthRedirect.Https(raw)
        }
        val idx = raw.indexOf(':')
        if (idx > 0 && idx < raw.length - 1) {
            return AuthRedirect.CustomScheme(raw.substring(0, idx), raw.substring(idx + 1))
        }
        return fallback
    }

    private fun isLoopbackOrigin(rawUrl: String): Boolean {
        val host = runCatching { URL(rawUrl).host?.lowercase() }.getOrNull() ?: return false
        return host == "localhost" || host == "127.0.0.1" || host == "::1" || host == "[::1]"
    }
}
