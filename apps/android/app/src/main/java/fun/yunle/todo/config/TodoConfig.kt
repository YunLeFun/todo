package `fun`.yunle.todo.config

import `fun`.yunle.todo.BuildConfig
import java.net.URI
import java.security.MessageDigest

/**
 * Runtime endpoint and OAuth configuration injected via Gradle BuildConfig defaults/overrides.
 */
object TodoConfig {
    val AUTH_ORIGIN: String = BuildConfig.TODO_AUTH_ORIGIN.trim().trimEnd('/')
    val API_ORIGIN: String = BuildConfig.TODO_API_ORIGIN.trim().trimEnd('/')
    val TODO_RESOURCE: String = BuildConfig.TODO_RESOURCE.trim().ifEmpty { API_ORIGIN }
    const val TODO_SCOPES = "openid profile offline_access todos:read todos:write"
    val CLIENT_ID: String = BuildConfig.TODO_CLIENT_ID.trim()
    val CALLBACK_SCHEME: String = BuildConfig.TODO_CALLBACK_SCHEME.trim()
    val REDIRECT_URI: String = BuildConfig.TODO_REDIRECT_URI.trim()
    val CALLBACK_PATH: String = resolveCallbackPath(REDIRECT_URI)
    val WEB_ORIGIN: String = BuildConfig.TODO_WEB_ORIGIN.trim().trimEnd('/')
    val PRIVACY_POLICY_URL: String = BuildConfig.TODO_PRIVACY_POLICY_URL.trim()
    val ACCOUNT_MANAGEMENT_URL: String = BuildConfig.TODO_ACCOUNT_MANAGEMENT_URL.trim()
    const val LOCAL_UID = "local"

    fun webActionUrl(action: String, webOrigin: String = WEB_ORIGIN): String? {
        val base = webOrigin.trim().trimEnd('/')
        if (base.isEmpty()) return null
        return "$base/?action=$action"
    }

    fun microsoftImportUrl(): String? = webActionUrl("microsoft-import")

    fun integrationsUrl(): String? = webActionUrl("integrations")

    const val OFFICIAL_DEPLOYMENT_ID = "https://auth.yunle.fun|https://todo-api.yunle.fun|todo-android|https://todo-api.yunle.fun"
    val DEPLOYMENT_ID: String = "$AUTH_ORIGIN|$API_ORIGIN|$CLIENT_ID|$TODO_RESOURCE"
    val DATABASE_NAME: String = if (DEPLOYMENT_ID == OFFICIAL_DEPLOYMENT_ID) {
        "yunle_todo.db"
    } else {
        "yunle_todo_${shortHash(DEPLOYMENT_ID)}.db"
    }

    private fun resolveCallbackPath(redirectUri: String): String {
        val path = runCatching { URI(redirectUri).path }.getOrNull()?.takeIf { it.isNotBlank() }
        if (path != null) return path
        val afterScheme = redirectUri.substringAfter(':', "")
        return afterScheme.substringBefore('?').ifBlank { "/oauth/callback" }
    }

    private fun shortHash(raw: String): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(raw.toByteArray(Charsets.UTF_8))
        return digest.take(4).joinToString("") { "%02x".format(it) }
    }
}
