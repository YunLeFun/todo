package `fun`.yunle.todo.auth

import android.net.Uri
import `fun`.yunle.todo.config.TodoConfig
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLDecoder
import java.net.URLEncoder

sealed interface CallbackParseResult {
    data class Success(val code: String, val state: String) : CallbackParseResult
    data class Failure(
        val message: String,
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
) {
    private val normalizedAuthOrigin = authOrigin.trimEnd('/')
    private val normalizedApiOrigin = apiOrigin.trimEnd('/')
    private val expectedIssuer = "$normalizedAuthOrigin/api/auth"

    fun buildAuthorizeUrl(
        redirectUri: String = TodoConfig.REDIRECT_URI,
        state: String,
        nonce: String,
        codeChallenge: String,
        prompt: String? = null,
    ): String {
        val params = buildList {
            add("response_type" to "code")
            add("client_id" to clientId)
            add("redirect_uri" to redirectUri)
            add("resource" to resource)
            add("scope" to scopes)
            add("state" to state)
            add("nonce" to nonce)
            add("code_challenge_method" to "S256")
            add("code_challenge" to codeChallenge)
            if (!prompt.isNullOrBlank()) {
                add("prompt" to prompt)
            }
        }
        return "$normalizedAuthOrigin/api/auth/oauth2/authorize?${encodeForm(params)}"
    }

    fun parseCallbackUri(uri: Uri): CallbackParseResult {
        if (!uri.scheme.equals(callbackScheme, ignoreCase = true)) {
            return CallbackParseResult.Failure("未知的回调协议")
        }
        if (!uri.authority.isNullOrEmpty()) {
            return CallbackParseResult.Failure("回调地址格式无效")
        }
        val path = uri.path ?: uri.schemeSpecificPart?.substringBefore('?')
        if (path != callbackPath) {
            return CallbackParseResult.Failure("回调路径不匹配")
        }

        val params = parseQueryParamsSafely(uri)
            ?: return CallbackParseResult.Failure("回调参数格式无效")

        val state = params["state"]?.takeIf { it.isNotBlank() }
        val iss = params["iss"]
        if (!iss.isNullOrBlank() && iss != expectedIssuer) {
            return CallbackParseResult.Failure("授权签发方不匹配", state = state)
        }

        val oauthError = params["error"]
        if (!oauthError.isNullOrBlank()) {
            val desc = params["error_description"]?.takeIf { it.isNotBlank() } ?: oauthError
            return CallbackParseResult.Failure("授权未完成：$desc", state = state, isProviderError = true)
        }

        val code = params["code"].orEmpty()
        if (code.isBlank() || state.isNullOrBlank()) {
            return CallbackParseResult.Failure("回调参数缺少授权码或状态校验", state = state)
        }
        return CallbackParseResult.Success(code = code, state = state)
    }

    suspend fun exchangeAuthorizationCode(
        code: String,
        redirectUri: String = TodoConfig.REDIRECT_URI,
        codeVerifier: String,
    ): OAuthTokenResponse = withContext(Dispatchers.IO) {
        postTokenForm(
            listOf(
                "grant_type" to "authorization_code",
                "client_id" to clientId,
                "resource" to resource,
                "redirect_uri" to redirectUri,
                "code" to code,
                "code_verifier" to codeVerifier,
            ),
        )
    }

    suspend fun refreshAccessToken(refreshToken: String): OAuthTokenResponse = withContext(Dispatchers.IO) {
        postTokenForm(
            listOf(
                "grant_type" to "refresh_token",
                "client_id" to clientId,
                "resource" to resource,
                "refresh_token" to refreshToken,
            ),
        )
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
                    throw OAuthTokenException(403, "forbidden", "当前账号尚未开通云待办访问权限，请确认账号准入状态")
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

    suspend fun fetchUserInfo(accessToken: String): AuthUserInfo = withContext(Dispatchers.IO) {
        val url = URL("$normalizedAuthOrigin/api/auth/oauth2/userinfo")
        val conn = connectionFactory(url).apply {
            requestMethod = "GET"
            connectTimeout = 10_000
            readTimeout = 10_000
            setRequestProperty("Authorization", "Bearer $accessToken")
            setRequestProperty("Accept", "application/json")
        }
        try {
            val status = conn.responseCode
            val stream = if (status in 200..299) conn.inputStream else conn.errorStream
            val body = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }.orEmpty()
            if (status !in 200..299) {
                throw OAuthTokenException(status, "userinfo_failed", "获取账号资料失败（HTTP $status）")
            }
            val obj = JSONObject(body)
            val sub = obj.optString("sub", "").trim()
            if (sub.isEmpty()) {
                throw OAuthTokenException(502, "invalid_userinfo", "认证服务返回了无效的用户资料")
            }
            val hasProfileClaims = obj.has("name") ||
                obj.has("nickname") ||
                obj.has("preferred_username") ||
                obj.has("picture")
            val displayName = listOf("name", "nickname", "preferred_username")
                .asSequence()
                .filter { !obj.isNull(it) }
                .map { obj.optString(it, "").trim() }
                .firstOrNull { it.isNotEmpty() }
            val rawPicture = if (obj.isNull("picture")) "" else obj.optString("picture", "").trim()
            val avatarUrl = sanitizeAvatarUrl(rawPicture)
            val pictureRejected = rawPicture.isNotEmpty() && avatarUrl == null
            AuthUserInfo(
                sub = sub,
                displayName = displayName,
                avatarUrl = avatarUrl,
                hasProfileClaims = hasProfileClaims,
                pictureRejected = pictureRejected,
            )
        } finally {
            conn.disconnect()
        }
    }

    private fun sanitizeAvatarUrl(raw: String): String? {
        val trimmed = raw.trim()
        if (trimmed.isEmpty() || trimmed.length > 512) return null
        val parsed = runCatching { URL(trimmed) }.getOrNull() ?: return null
        if (!parsed.userInfo.isNullOrEmpty()) return null
        val scheme = parsed.protocol?.lowercase() ?: return null
        val host = parsed.host?.lowercase()?.takeIf { it.isNotEmpty() } ?: return null
        if (scheme == "https") return parsed.toExternalForm()
        if (scheme == "http" && isLoopbackOrigin(normalizedAuthOrigin) && isLoopbackHost(host)) {
            return parsed.toExternalForm()
        }
        return null
    }

    private fun isLoopbackOrigin(rawUrl: String): Boolean {
        val host = runCatching { URL(rawUrl).host?.lowercase() }.getOrNull() ?: return false
        return isLoopbackHost(host)
    }

    private fun isLoopbackHost(host: String): Boolean =
        host == "localhost" || host == "127.0.0.1" || host == "::1" || host == "[::1]" || host.endsWith(".localhost")

    private fun postTokenForm(params: List<Pair<String, String>>): OAuthTokenResponse {
        val url = URL("$normalizedAuthOrigin/api/auth/oauth2/token")
        val encodedBody = encodeForm(params)
        val conn = connectionFactory(url).apply {
            requestMethod = "POST"
            connectTimeout = 12_000
            readTimeout = 20_000
            doOutput = true
            setRequestProperty("Content-Type", "application/x-www-form-urlencoded")
            setRequestProperty("Accept", "application/json")
        }
        try {
            conn.outputStream.use { it.write(encodedBody.toByteArray(Charsets.UTF_8)) }
            val status = conn.responseCode
            val stream = if (status in 200..299) conn.inputStream else conn.errorStream
            val body = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }.orEmpty()
            if (status !in 200..299) {
                var code = "token_request_failed"
                var description = "HTTP $status"
                runCatching {
                    val obj = JSONObject(body)
                    obj.optString("error", "").takeIf { it.isNotBlank() }?.let { code = it }
                    obj.optString("error_description", "").takeIf { it.isNotBlank() }?.let { description = it }
                }
                throw OAuthTokenException(status, code, description)
            }
            val obj = JSONObject(body)
            val accessToken = obj.optString("access_token", "")
            val refreshToken = obj.optString("refresh_token", "").takeIf { it.isNotBlank() }
            val tokenType = obj.optString("token_type", "Bearer")
            val expiresIn = obj.optLong("expires_in", 300L)
            if (accessToken.isBlank() || expiresIn <= 0L) {
                throw OAuthTokenException(502, "invalid_token_response", "认证服务返回了无效的令牌响应")
            }
            return OAuthTokenResponse(
                accessToken = accessToken,
                refreshToken = refreshToken,
                tokenType = tokenType,
                expiresIn = expiresIn,
            )
        } finally {
            conn.disconnect()
        }
    }

    private fun parseQueryParamsSafely(uri: Uri): Map<String, String>? = runCatching {
        val rawQuery = uri.encodedQuery ?: uri.schemeSpecificPart?.substringAfter('?', "") ?: ""
        if (rawQuery.isBlank()) return@runCatching emptyMap()
        val result = linkedMapOf<String, String>()
        for (pair in rawQuery.split('&')) {
            if (pair.isBlank()) continue
            val idx = pair.indexOf('=')
            val key = decodeQueryComponent(if (idx >= 0) pair.substring(0, idx) else pair)
            val value = if (idx >= 0) decodeQueryComponent(pair.substring(idx + 1)) else ""
            if (result.containsKey(key)) return@runCatching null
            result[key] = value
        }
        result
    }.getOrNull()

    private fun decodeQueryComponent(raw: String): String =
        URLDecoder.decode(raw, Charsets.UTF_8.name())

    private fun encodeForm(params: List<Pair<String, String>>): String =
        params.joinToString("&") { (k, v) ->
            "${URLEncoder.encode(k, Charsets.UTF_8.name())}=${URLEncoder.encode(v, Charsets.UTF_8.name())}"
        }
}
