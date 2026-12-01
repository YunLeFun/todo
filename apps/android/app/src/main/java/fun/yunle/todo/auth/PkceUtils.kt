package `fun`.yunle.todo.auth

import android.util.Base64
import java.security.MessageDigest
import java.security.SecureRandom

object PkceUtils {
    private val secureRandom = SecureRandom()

    fun generateRandomToken(byteCount: Int = 32): String {
        val bytes = ByteArray(byteCount)
        secureRandom.nextBytes(bytes)
        return base64UrlNoPad(bytes)
    }

    fun computeCodeChallenge(codeVerifier: String): String {
        val digest = MessageDigest.getInstance("SHA-256")
            .digest(codeVerifier.toByteArray(Charsets.US_ASCII))
        return base64UrlNoPad(digest)
    }

    fun base64UrlNoPad(bytes: ByteArray): String =
        Base64.encodeToString(bytes, Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP)
}
