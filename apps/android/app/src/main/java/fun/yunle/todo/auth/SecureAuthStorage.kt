package `fun`.yunle.todo.auth

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONObject
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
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
 * Persists OAuth refresh credentials encrypted via AndroidKeyStore AES-256-GCM.
 * Fails closed with [SecurityException] if hardware/OS keystore encryption is unavailable.
 */
class KeystoreAuthSessionStorage(
    context: Context,
    private val nowMs: () -> Long = { System.currentTimeMillis() },
) : AuthSessionStorage {
    private val appContext = context.applicationContext
    private val sessionPrefs = appContext.getSharedPreferences(PREFS_SESSION, Context.MODE_PRIVATE)
    private val flowPrefs = appContext.getSharedPreferences(PREFS_FLOW, Context.MODE_PRIVATE)

    @Synchronized
    override fun readSession(): PersistedAuthSession? {
        val raw = sessionPrefs.getString(KEY_SESSION_BLOB, null) ?: return null
        if (raw.startsWith("plain:v1:")) {
            // Remove recoverable plaintext credentials written by pre-hardening builds.
            sessionPrefs.edit().remove(KEY_SESSION_BLOB).apply()
            return null
        }
        val json = decryptString(raw) ?: return null
        return runCatching {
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
    }

    @Synchronized
    override fun writeSession(session: PersistedAuthSession?) {
        if (session == null) {
            sessionPrefs.edit().remove(KEY_SESSION_BLOB).apply()
            return
        }
        val json = JSONObject().apply {
            put("uid", session.uid)
            put("sessionId", session.sessionId)
            if (!session.deploymentId.isNullOrBlank()) put("deploymentId", session.deploymentId)
            put("refreshToken", session.refreshToken)
            put("reauthRequired", session.reauthRequired)
            put("updatedAt", session.updatedAt)
            if (!session.displayName.isNullOrBlank()) put("displayName", session.displayName)
            if (!session.avatarUrl.isNullOrBlank()) put("avatarUrl", session.avatarUrl)
            if (session.profileUpdatedAt != null) put("profileUpdatedAt", session.profileUpdatedAt)
        }.toString()
        val encrypted = encryptString(json)
        sessionPrefs.edit().putString(KEY_SESSION_BLOB, encrypted).apply()
    }

    @Synchronized
    override fun consumePendingFlow(state: String): PendingAuthFlow? {
        val raw = flowPrefs.getString(KEY_PENDING_FLOW, null) ?: return null
        val parsed = runCatching {
            val obj = JSONObject(raw)
            PendingAuthFlow(
                state = obj.getString("state"),
                nonce = obj.getString("nonce"),
                codeVerifier = obj.getString("codeVerifier"),
                redirectUri = obj.getString("redirectUri"),
                deploymentId = obj.optString("deploymentId", "").takeIf { it.isNotBlank() },
                createdAt = obj.getLong("createdAt"),
            )
        }.getOrNull()
        if (parsed == null) {
            flowPrefs.edit().remove(KEY_PENDING_FLOW).apply()
            return null
        }

        val ageMs = nowMs() - parsed.createdAt
        if (ageMs < 0L || ageMs > FLOW_TTL_MS) {
            flowPrefs.edit().remove(KEY_PENDING_FLOW).apply()
            return null
        }
        if (parsed.state != state) {
            // Preserve the active flow so an older delayed callback cannot cancel a newer login.
            return null
        }
        flowPrefs.edit().remove(KEY_PENDING_FLOW).apply()
        return parsed
    }

    @Synchronized
    override fun writePendingFlow(flow: PendingAuthFlow) {
        val json = JSONObject().apply {
            put("state", flow.state)
            put("nonce", flow.nonce)
            put("codeVerifier", flow.codeVerifier)
            put("redirectUri", flow.redirectUri)
            if (!flow.deploymentId.isNullOrBlank()) put("deploymentId", flow.deploymentId)
            put("createdAt", flow.createdAt)
        }.toString()
        flowPrefs.edit().putString(KEY_PENDING_FLOW, json).apply()
    }

    @Synchronized
    override fun clearPendingFlow() {
        flowPrefs.edit().remove(KEY_PENDING_FLOW).apply()
    }

    private fun encryptString(plaintext: String): String {
        val secretKey = getOrCreateSecretKey()
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, secretKey)
        val iv = cipher.iv
        val ciphertext = cipher.doFinal(plaintext.toByteArray(Charsets.UTF_8))
        val combined = ByteArray(iv.size + ciphertext.size)
        System.arraycopy(iv, 0, combined, 0, iv.size)
        System.arraycopy(ciphertext, 0, combined, iv.size, ciphertext.size)
        return PREFIX_GCM + Base64.encodeToString(combined, Base64.NO_WRAP)
    }

    private fun decryptString(blob: String): String? {
        if (!blob.startsWith(PREFIX_GCM)) return null
        return runCatching {
            val secretKey = getOrCreateSecretKey()
            val combined = Base64.decode(blob.removePrefix(PREFIX_GCM), Base64.NO_WRAP)
            if (combined.size <= GCM_IV_LENGTH) return@runCatching null
            val iv = combined.copyOfRange(0, GCM_IV_LENGTH)
            val ciphertext = combined.copyOfRange(GCM_IV_LENGTH, combined.size)
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, secretKey, GCMParameterSpec(GCM_TAG_BITS, iv))
            cipher.doFinal(ciphertext).toString(Charsets.UTF_8)
        }.getOrNull()
    }

    private fun getOrCreateSecretKey(): SecretKey {
        try {
            val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
            val existing = keyStore.getKey(KEY_ALIAS, null) as? SecretKey
            if (existing != null) return existing

            val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
            generator.init(
                KeyGenParameterSpec.Builder(
                    KEY_ALIAS,
                    KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
                )
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .setKeySize(256)
                    .build(),
            )
            return generator.generateKey()
        } catch (e: Exception) {
            throw SecurityException("AndroidKeyStore 不可用，无法安全保存登录凭据", e)
        }
    }

    companion object {
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        private const val KEY_ALIAS = "yunle_todo_auth_key_v1"
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
        private const val GCM_IV_LENGTH = 12
        private const val GCM_TAG_BITS = 128
        private const val PREFIX_GCM = "gcm:v1:"
        private const val PREFS_SESSION = "yunle_todo_auth_secure"
        private const val PREFS_FLOW = "yunle_todo_auth_flow"
        private const val KEY_SESSION_BLOB = "session_v1"
        private const val KEY_PENDING_FLOW = "pending_flow_v1"
        private const val FLOW_TTL_MS = 15 * 60 * 1000L
    }
}
