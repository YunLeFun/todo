package `fun`.yunle.todo.auth

import android.util.Base64
import `fun`.yunle.auth.PkceUtils as SdkPkceUtils

object PkceUtils {
    fun generateRandomToken(byteCount: Int = 32): String =
        SdkPkceUtils.generateRandomToken(byteCount)

    fun computeCodeChallenge(codeVerifier: String): String =
        SdkPkceUtils.computeCodeChallenge(codeVerifier)

    fun base64UrlNoPad(bytes: ByteArray): String =
        Base64.encodeToString(bytes, Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP)
}
