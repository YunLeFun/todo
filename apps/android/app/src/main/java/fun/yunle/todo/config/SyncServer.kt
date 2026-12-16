package `fun`.yunle.todo.config

import android.content.Context
import java.net.HttpURLConnection
import java.net.URI
import org.json.JSONObject

internal object SyncServer {
    private const val KEY = "origin"

    private fun preferences(context: Context) = context.getSharedPreferences("sync_server", Context.MODE_PRIVATE)

    fun normalize(input: String): String? {
        val uri = runCatching { URI(input.trim()) }.getOrNull() ?: return null
        val host = uri.host?.lowercase() ?: return null
        if (!uri.scheme.equals("https", true) || uri.rawUserInfo != null || uri.rawQuery != null ||
            uri.rawFragment != null || uri.rawPath !in listOf("", "/") || '%' in host ||
            uri.rawAuthority.endsWith(':') || (uri.port != -1 && uri.port !in 1..65535)
        ) return null
        return "https://$host" + if (uri.port in listOf(-1, 443)) "" else ":${uri.port}"
    }

    fun saved(context: Context): String? = preferences(context).getString(KEY, null)?.let(::normalize)

    fun save(context: Context, origin: String?) {
        preferences(context).edit().putString(KEY, origin).apply()
    }

    fun check(origin: String): Boolean {
        val connection = URI("$origin/health").toURL().openConnection() as HttpURLConnection
        return try {
            connection.instanceFollowRedirects = false
            connection.connectTimeout = 8000
            connection.readTimeout = 8000
            if (connection.responseCode != 200) return false
            val body = connection.inputStream.bufferedReader().use { reader ->
                val buffer = CharArray(16384)
                var size = 0
                while (size < buffer.size) {
                    val n = reader.read(buffer, size, buffer.size - size)
                    if (n < 0) break
                    size += n
                }
                if (size == buffer.size) return false
                String(buffer, 0, size)
            }
            val health = JSONObject(body)
            health.optBoolean("ok") && health.optString("mode") == "self-hosted"
        } finally {
            connection.disconnect()
        }
    }
}
