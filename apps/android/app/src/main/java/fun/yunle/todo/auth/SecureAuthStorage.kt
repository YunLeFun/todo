package `fun`.yunle.todo.auth

import android.content.Context
import android.util.Base64
import `fun`.yunle.auth.AuthSessionStorage as SdkAuthSessionStorage
import `fun`.yunle.auth.KeystoreAuthStorage as SdkKeystoreAuthStorage
import `fun`.yunle.auth.PendingAuthFlow as SdkPendingAuthFlow
import `fun`.yunle.auth.PersistedAuthSession as SdkPersistedAuthSession
import `fun`.yunle.auth.YunleAuthException
import `fun`.yunle.todo.config.TodoConfig
import org.json.JSONObject
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

interface AuthSessionStorage {
    fun readSession(): PersistedAuthSession?
    fun writeSession(session: PersistedAuthSession?)
    fun consumePendingFlow(state: String): PendingAuthFlow?
    fun writePendingFlow(flow: PendingAuthFlow)
    fun clearPendingFlow()
}

/**
 * Persists OAuth refresh credentials and pending PKCE flows via `fun.yunle:auth`'s
 * [SdkKeystoreAuthStorage] (AES-256-GCM inside `noBackupFilesDir`, bound to namespace AAD).
 *
 * Includes an idempotent one-time migrator from the legacy `yunle_todo_auth_secure`
 * SharedPreferences store (`yunle_todo_auth_key_v1`) and deletes any legacy plaintext records.
 */
class KeystoreAuthSessionStorage(
    context: Context,
    private val nowMs: () -> Long = { System.currentTimeMillis() },
) : AuthSessionStorage {
    private val appContext = context.applicationContext
    private val sdkStorage = SdkKeystoreAuthStorage(
        context = appContext,
        flowTtlMs = FLOW_TTL_MS,
        nowMs = nowMs,
    )
    private val namespace: String = TodoConfig.DEPLOYMENT_ID

    @Synchronized
    override fun readSession(): PersistedAuthSession? {
        migrateLegacySessionIfNeeded()
        return try {
            sdkStorage.readSession(namespace)?.toTodoSession()
        } catch (e: YunleAuthException) {
            throw SecurityException(e.message, e)
        }
    }

    @Synchronized
    override fun writeSession(session: PersistedAuthSession?) {
        try {
            sdkStorage.writeSession(session?.toSdkSession(namespace), namespace)
            persistReauthReasonMeta(appContext, session, namespace)
        } catch (e: YunleAuthException) {
            throw SecurityException(e.message, e)
        }
    }

    @Synchronized
    override fun consumePendingFlow(state: String): PendingAuthFlow? {
        clearLegacyPlaintextFlowPrefs()
        return runCatching { sdkStorage.consumePendingFlow(state, namespace) }.getOrNull()?.toTodoFlow()
    }

    @Synchronized
    override fun writePendingFlow(flow: PendingAuthFlow) {
        clearLegacyPlaintextFlowPrefs()
        try {
            sdkStorage.writePendingFlow(flow.toSdkFlow(namespace), namespace)
        } catch (e: YunleAuthException) {
            throw SecurityException(e.message, e)
        }
    }

    @Synchronized
    override fun clearPendingFlow() {
        clearLegacyPlaintextFlowPrefs()
        runCatching { sdkStorage.clearPendingFlow(namespace) }
    }

    private fun migrateLegacySessionIfNeeded() {
        val legacyPrefs = appContext.getSharedPreferences(LEGACY_PREFS_SESSION, Context.MODE_PRIVATE)
        val raw = legacyPrefs.getString(LEGACY_KEY_SESSION_BLOB, null) ?: return
        if (raw.startsWith("plain:v1:")) {
            legacyPrefs.edit().remove(LEGACY_KEY_SESSION_BLOB).apply()
            return
        }
        val decryptedJson = decryptLegacyGcm(raw) ?: return
        val legacySession = parseLegacyJson(decryptedJson) ?: return
        val targetNamespace = legacySession.deploymentId?.takeIf { it.isNotBlank() }
            ?: TodoConfig.OFFICIAL_DEPLOYMENT_ID
        val migrated = legacySession.copy(deploymentId = targetNamespace).toSdkSession(targetNamespace)
        val wrote = runCatching {
            sdkStorage.writeSession(migrated, targetNamespace)
            true
        }.getOrDefault(false)
        if (wrote) {
            legacyPrefs.edit().remove(LEGACY_KEY_SESSION_BLOB).apply()
            clearLegacyPlaintextFlowPrefs()
        }
    }

    private fun clearLegacyPlaintextFlowPrefs() {
        val legacyFlowPrefs = appContext.getSharedPreferences(LEGACY_PREFS_FLOW, Context.MODE_PRIVATE)
        if (legacyFlowPrefs.contains(LEGACY_KEY_PENDING_FLOW)) {
            legacyFlowPrefs.edit().remove(LEGACY_KEY_PENDING_FLOW).apply()
        }
    }

    private fun decryptLegacyGcm(blob: String): String? {
        if (!blob.startsWith(LEGACY_PREFIX_GCM)) return null
        return runCatching {
            val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
            val secretKey = keyStore.getKey(LEGACY_KEY_ALIAS, null) as? SecretKey ?: return@runCatching null
            val combined = Base64.decode(blob.removePrefix(LEGACY_PREFIX_GCM), Base64.NO_WRAP)
            if (combined.size <= GCM_IV_LENGTH) return@runCatching null
            val iv = combined.copyOfRange(0, GCM_IV_LENGTH)
            val ciphertext = combined.copyOfRange(GCM_IV_LENGTH, combined.size)
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, secretKey, GCMParameterSpec(GCM_TAG_BITS, iv))
            cipher.doFinal(ciphertext).toString(Charsets.UTF_8)
        }.getOrNull()
    }

    private fun parseLegacyJson(json: String): PersistedAuthSession? = runCatching {
        val obj = JSONObject(json)
        val uid = obj.optString("uid", "").trim()
        val refreshToken = obj.optString("refreshToken", "")
        val sessionId = obj.optString("sessionId", "").ifBlank { "legacy" }
        if (uid.isEmpty()) return@runCatching null
        PersistedAuthSession(
            uid = uid,
            sessionId = sessionId,
            deploymentId = obj.optString("deploymentId", "").takeIf { it.isNotBlank() },
            refreshToken = refreshToken,
            reauthRequired = obj.optBoolean("reauthRequired", false),
            updatedAt = obj.optLong("updatedAt", 0L),
            displayName = obj.optString("displayName", "").takeIf { it.isNotBlank() },
            avatarUrl = obj.optString("avatarUrl", "").takeIf { it.isNotBlank() },
            profileUpdatedAt = if (obj.has("profileUpdatedAt") && !obj.isNull("profileUpdatedAt")) {
                obj.optLong("profileUpdatedAt")
            } else {
                null
            },
        )
    }.getOrNull()

    private fun PersistedAuthSession.toSdkSession(ns: String) = SdkPersistedAuthSession(
        uid = uid,
        sessionId = sessionId,
        namespace = deploymentId?.takeIf { it.isNotBlank() } ?: ns,
        issuer = "${TodoConfig.AUTH_ORIGIN}/api/auth",
        clientId = TodoConfig.CLIENT_ID,
        resource = TodoConfig.TODO_RESOURCE,
        refreshToken = refreshToken,
        reauthRequired = reauthRequired,
        updatedAtMs = updatedAt,
        displayName = displayName,
        avatarUrl = avatarUrl,
        profileUpdatedAtMs = profileUpdatedAt,
    )

    private fun SdkPersistedAuthSession.toTodoSession() = PersistedAuthSession(
        uid = uid,
        sessionId = sessionId,
        deploymentId = namespace,
        refreshToken = refreshToken,
        reauthRequired = reauthRequired,
        reauthReason = if (reauthRequired) readReauthReasonMeta(appContext, namespace, uid, sessionId) else null,
        updatedAt = updatedAtMs,
        displayName = displayName,
        avatarUrl = avatarUrl,
        profileUpdatedAt = profileUpdatedAtMs,
    )

    private fun PendingAuthFlow.toSdkFlow(ns: String) = SdkPendingAuthFlow(
        attemptId = state,
        state = state,
        nonce = nonce,
        codeVerifier = codeVerifier,
        redirectUri = redirectUri,
        issuer = "${TodoConfig.AUTH_ORIGIN}/api/auth",
        clientId = TodoConfig.CLIENT_ID,
        resource = TodoConfig.TODO_RESOURCE,
        namespace = deploymentId?.takeIf { it.isNotBlank() } ?: ns,
        createdAtMs = createdAt,
    )

    private fun SdkPendingAuthFlow.toTodoFlow() = PendingAuthFlow(
        state = state,
        nonce = nonce,
        codeVerifier = codeVerifier,
        redirectUri = redirectUri,
        deploymentId = namespace,
        createdAt = createdAtMs,
    )

    companion object {
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        private const val LEGACY_KEY_ALIAS = "yunle_todo_auth_key_v1"
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
        private const val GCM_IV_LENGTH = 12
        private const val GCM_TAG_BITS = 128
        private const val LEGACY_PREFIX_GCM = "gcm:v1:"
        private const val LEGACY_PREFS_SESSION = "yunle_todo_auth_secure"
        private const val LEGACY_PREFS_FLOW = "yunle_todo_auth_flow"
        private const val PREFS_AUTH_META = "yunle_todo_auth_meta"
        private const val LEGACY_KEY_SESSION_BLOB = "session_v1"
        private const val LEGACY_KEY_PENDING_FLOW = "pending_flow_v1"
        private const val FLOW_TTL_MS = SdkAuthSessionStorage.DEFAULT_FLOW_TTL_MS

        internal fun persistReauthReasonMeta(
            context: Context,
            session: PersistedAuthSession?,
            defaultNamespace: String,
        ) {
            val prefs = context.getSharedPreferences(PREFS_AUTH_META, Context.MODE_PRIVATE)
            val ns = session?.deploymentId?.takeIf { it.isNotBlank() } ?: defaultNamespace
            val keyPrefix = "reauth:$ns:"
            val editor = prefs.edit()
            if (session != null && session.reauthRequired && session.reauthReason != null) {
                editor
                    .putString("${keyPrefix}uid", session.uid)
                    .putString("${keyPrefix}sessionId", session.sessionId)
                    .putString("${keyPrefix}reason", session.reauthReason.name)
            } else {
                editor
                    .remove("${keyPrefix}uid")
                    .remove("${keyPrefix}sessionId")
                    .remove("${keyPrefix}reason")
            }
            editor.commit()
        }

        internal fun readReauthReasonMeta(
            context: Context,
            ns: String,
            uid: String,
            sessionId: String,
        ): AuthReauthReason? {
            val prefs = context.getSharedPreferences(PREFS_AUTH_META, Context.MODE_PRIVATE)
            val keyPrefix = "reauth:$ns:"
            if (prefs.getString("${keyPrefix}uid", null) != uid) return null
            if (prefs.getString("${keyPrefix}sessionId", null) != sessionId) return null
            val raw = prefs.getString("${keyPrefix}reason", null) ?: return null
            return runCatching { AuthReauthReason.valueOf(raw) }.getOrNull()
        }
    }
}
