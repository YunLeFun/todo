package `fun`.yunle.todo.data.sync

import android.graphics.BitmapFactory
import android.media.ExifInterface
import `fun`.yunle.todo.config.TodoConfig
import `fun`.yunle.todo.data.model.TodoCloudAttachment
import `fun`.yunle.todo.data.model.TodoJson
import `fun`.yunle.todo.data.model.TodoRecord
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.Locale
import java.util.UUID

data class TodoAttachmentPresignResponse(
    val attachmentId: String,
    val uploadUrl: String,
    val method: String,
    val headers: Map<String, String>,
    val expiresAt: String,
)

data class TodoAttachmentCommitResponse(
    val attachment: TodoCloudAttachment,
    val record: TodoRecord,
)

data class TodoAttachmentDownloadResponse(
    val downloadUrl: String,
    val expiresAt: String,
)

data class TodoAttachmentUiState(
    val uploadingTaskIds: Set<String> = emptySet(),
    val deletingAttachmentIds: Set<String> = emptySet(),
    val loadingAttachmentIds: Set<String> = emptySet(),
    val cachedPathsById: Map<String, String> = emptyMap(),
    val lastError: String? = null,
)

object TodoAttachmentImageInspector {
    const val MAX_UPLOAD_BYTES: Long = 10L * 1024L * 1024L
    const val MAX_DIMENSION: Int = 16_384

    fun detectContentType(bytes: ByteArray): String? {
        if (bytes.isEmpty()) return null
        if (
            bytes.size >= 8 &&
            bytes[0] == 0x89.toByte() &&
            bytes[1] == 0x50.toByte() &&
            bytes[2] == 0x4E.toByte() &&
            bytes[3] == 0x47.toByte() &&
            bytes[4] == 0x0D.toByte() &&
            bytes[5] == 0x0A.toByte() &&
            bytes[6] == 0x1A.toByte() &&
            bytes[7] == 0x0A.toByte()
        ) {
            return "image/png"
        }
        if (
            bytes.size >= 3 &&
            bytes[0] == 0xFF.toByte() &&
            bytes[1] == 0xD8.toByte() &&
            bytes[2] == 0xFF.toByte()
        ) {
            return "image/jpeg"
        }
        if (
            bytes.size >= 12 &&
            bytes[0] == 0x52.toByte() &&
            bytes[1] == 0x49.toByte() &&
            bytes[2] == 0x46.toByte() &&
            bytes[3] == 0x46.toByte() &&
            bytes[8] == 0x57.toByte() &&
            bytes[9] == 0x45.toByte() &&
            bytes[10] == 0x42.toByte() &&
            bytes[11] == 0x50.toByte()
        ) {
            return "image/webp"
        }
        if (
            bytes.size >= 6 &&
            bytes[0] == 0x47.toByte() &&
            bytes[1] == 0x49.toByte() &&
            bytes[2] == 0x46.toByte() &&
            bytes[3] == 0x38.toByte() &&
            (bytes[4] == 0x37.toByte() || bytes[4] == 0x39.toByte()) &&
            bytes[5] == 0x61.toByte()
        ) {
            return "image/gif"
        }
        if (
            bytes.size >= 12 &&
            bytes[4] == 0x66.toByte() &&
            bytes[5] == 0x74.toByte() &&
            bytes[6] == 0x79.toByte() &&
            bytes[7] == 0x70.toByte()
        ) {
            val brand = String(bytes, 8, 4, Charsets.US_ASCII)
            if (brand in setOf("heic", "heix", "hevc", "hevx", "mif1", "msf1")) {
                return "image/heic"
            }
        }
        return null
    }

    fun extensionForContentType(contentType: String): String = when (contentType.lowercase(Locale.US)) {
        "image/png" -> "png"
        "image/jpeg" -> "jpg"
        "image/webp" -> "webp"
        "image/gif" -> "gif"
        "image/heic" -> "heic"
        else -> "img"
    }

    fun detectDimensions(bytes: ByteArray): Pair<Int, Int>? {
        val opts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts)
        val width = opts.outWidth
        val height = opts.outHeight
        if (width <= 0 || height <= 0) return null
        val orientation = runCatching {
            ExifInterface(ByteArrayInputStream(bytes)).getAttributeInt(
                ExifInterface.TAG_ORIENTATION,
                ExifInterface.ORIENTATION_NORMAL,
            )
        }.getOrDefault(ExifInterface.ORIENTATION_NORMAL)
        return when (orientation) {
            ExifInterface.ORIENTATION_TRANSPOSE,
            ExifInterface.ORIENTATION_ROTATE_90,
            ExifInterface.ORIENTATION_TRANSVERSE,
            ExifInterface.ORIENTATION_ROTATE_270,
            -> height to width
            else -> width to height
        }
    }

    fun sha256Hex(bytes: ByteArray): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(bytes)
        return digest.joinToString("") { b -> "%02x".format(b.toInt() and 0xFF) }
    }

    fun formatFileSize(bytes: Long): String {
        if (bytes < 1024L) return "$bytes B"
        val kb = bytes.toDouble() / 1024.0
        if (kb < 1024.0) return String.format(Locale.US, "%.1f KB", kb)
        val mb = kb / 1024.0
        return String.format(Locale.US, "%.2f MB", mb)
    }
}

interface TodoAttachmentApi {
    suspend fun presignUpload(
        taskId: String,
        mutationId: String,
        filename: String,
        contentType: String,
        size: Long,
        sha256: String,
        width: Int?,
        height: Int?,
        expectedUid: String?,
        expectedSessionId: String?,
    ): TodoAttachmentPresignResponse

    suspend fun uploadBytes(
        uploadUrl: String,
        method: String,
        headers: Map<String, String>,
        bytes: ByteArray,
    )

    suspend fun commitUpload(
        taskId: String,
        attachmentId: String,
        mutationId: String,
        expectedUid: String?,
        expectedSessionId: String?,
    ): TodoAttachmentCommitResponse

    suspend fun getDownloadUrl(
        attachmentId: String,
        expectedUid: String?,
        expectedSessionId: String?,
    ): TodoAttachmentDownloadResponse

    suspend fun downloadBytes(downloadUrl: String): ByteArray

    suspend fun deleteAttachment(
        taskId: String,
        attachmentId: String,
        expectedUid: String?,
        expectedSessionId: String?,
    ): TodoRecord
}

class HttpTodoAttachmentApi(
    private val apiOrigin: String = TodoConfig.API_ORIGIN,
    private val tokenProvider: suspend (forceRefresh: Boolean, expectedUid: String?, expectedSessionId: String?) -> String?,
    private val connectionFactory: (URL) -> HttpURLConnection = { it.openConnection() as HttpURLConnection },
    private val retryDelaysMs: List<Long> = listOf(300L, 800L),
) : TodoAttachmentApi {

    override suspend fun presignUpload(
        taskId: String,
        mutationId: String,
        filename: String,
        contentType: String,
        size: Long,
        sha256: String,
        width: Int?,
        height: Int?,
        expectedUid: String?,
        expectedSessionId: String?,
    ): TodoAttachmentPresignResponse = withContext(Dispatchers.IO) {
        val payload = JSONObject().apply {
            put("mutationId", mutationId)
            put("filename", filename)
            put("contentType", contentType)
            put("size", size)
            put("sha256", sha256)
            if (width != null) put("width", width)
            if (height != null) put("height", height)
        }.toString()
        val resp = requestJsonWithAuth(
            path = "/v1/todos/tasks/$taskId/attachments/presign",
            method = "POST",
            jsonBody = payload,
            expectedUid = expectedUid,
            expectedSessionId = expectedSessionId,
        )
        val headersObj = resp.optJSONObject("headers")
        val headers = buildMap {
            if (headersObj != null) {
                val keys = headersObj.keys()
                while (keys.hasNext()) {
                    val key = keys.next()
                    val value = headersObj.optString(key, "").takeIf { it.isNotEmpty() }
                    if (value != null) put(key, value)
                }
            }
        }
        val attachmentId = resp.optString("attachmentId", "").trim()
        val uploadUrl = resp.optString("uploadUrl", "").trim()
        val method = resp.optString("method", "PUT").trim().ifEmpty { "PUT" }
        val expiresAt = resp.optString("expiresAt", "").trim()
        if (attachmentId.isEmpty() || uploadUrl.isEmpty() || expiresAt.isEmpty()) {
            throw TodoApiException(502, "invalid_response", "上传授权响应格式无效")
        }
        TodoAttachmentPresignResponse(
            attachmentId = attachmentId,
            uploadUrl = uploadUrl,
            method = method,
            headers = headers,
            expiresAt = expiresAt,
        )
    }

    override suspend fun uploadBytes(
        uploadUrl: String,
        method: String,
        headers: Map<String, String>,
        bytes: ByteArray,
    ): Unit = withContext(Dispatchers.IO) {
        val url = URL(uploadUrl)
        val conn = connectionFactory(url).apply {
            requestMethod = method.uppercase(Locale.US)
            connectTimeout = 15_000
            readTimeout = 60_000
            doOutput = true
            setFixedLengthStreamingMode(bytes.size)
            for ((key, value) in headers) {
                if (!key.equals("Content-Length", ignoreCase = true)) {
                    setRequestProperty(key, value)
                }
            }
        }
        try {
            conn.outputStream.use { it.write(bytes) }
            val code = conn.responseCode
            if (code !in 200..299) {
                conn.errorStream?.use { it.readBytes() }
                throw TodoApiException(code, "upload_failed", "图片上传失败 (HTTP $code)")
            }
            conn.inputStream?.use { it.readBytes() }
        } finally {
            conn.disconnect()
        }
    }

    override suspend fun commitUpload(
        taskId: String,
        attachmentId: String,
        mutationId: String,
        expectedUid: String?,
        expectedSessionId: String?,
    ): TodoAttachmentCommitResponse = withContext(Dispatchers.IO) {
        val payload = JSONObject().put("mutationId", mutationId).toString()
        val resp = requestJsonWithAuth(
            path = "/v1/todos/tasks/$taskId/attachments/$attachmentId/commit",
            method = "POST",
            jsonBody = payload,
            expectedUid = expectedUid,
            expectedSessionId = expectedSessionId,
        )
        val attObj = resp.optJSONObject("attachment")
        val recObj = resp.optJSONObject("record")
        val parsedAtt = attObj?.let { TodoJson.parseAttachments(org.json.JSONArray().put(it)).firstOrNull() }
        val parsedRec = recObj?.let { TodoJson.parseRecord(it) }
        if (parsedAtt == null || parsedRec == null) {
            throw TodoApiException(502, "invalid_response", "确认附件上传响应无效")
        }
        TodoAttachmentCommitResponse(attachment = parsedAtt, record = parsedRec)
    }

    override suspend fun getDownloadUrl(
        attachmentId: String,
        expectedUid: String?,
        expectedSessionId: String?,
    ): TodoAttachmentDownloadResponse = withContext(Dispatchers.IO) {
        val resp = requestJsonWithAuth(
            path = "/v1/todos/attachments/$attachmentId/download-url",
            method = "GET",
            jsonBody = null,
            expectedUid = expectedUid,
            expectedSessionId = expectedSessionId,
        )
        val urlStr = resp.optString("url", "").trim()
            .ifEmpty { resp.optString("downloadUrl", "").trim() }
        val expiresAt = resp.optString("expiresAt", "").trim()
        if (urlStr.isEmpty() || expiresAt.isEmpty()) {
            throw TodoApiException(502, "invalid_response", "获取下载链接响应无效")
        }
        TodoAttachmentDownloadResponse(downloadUrl = urlStr, expiresAt = expiresAt)
    }

    override suspend fun downloadBytes(downloadUrl: String): ByteArray = withContext(Dispatchers.IO) {
        val conn = connectionFactory(URL(downloadUrl)).apply {
            requestMethod = "GET"
            connectTimeout = 15_000
            readTimeout = 45_000
        }
        try {
            val code = conn.responseCode
            if (code !in 200..299) {
                conn.errorStream?.use { it.readBytes() }
                throw TodoApiException(code, "download_failed", "下载图片附件失败 (HTTP $code)")
            }
            conn.inputStream.use { it.readBytes() }
        } finally {
            conn.disconnect()
        }
    }

    override suspend fun deleteAttachment(
        taskId: String,
        attachmentId: String,
        expectedUid: String?,
        expectedSessionId: String?,
    ): TodoRecord = withContext(Dispatchers.IO) {
        val resp = requestJsonWithAuth(
            path = "/v1/todos/tasks/$taskId/attachments/$attachmentId",
            method = "DELETE",
            jsonBody = null,
            expectedUid = expectedUid,
            expectedSessionId = expectedSessionId,
        )
        val recObj = resp.optJSONObject("record")
            ?: throw TodoApiException(502, "invalid_response", "删除附件响应无效")
        TodoJson.parseRecord(recObj)
    }

    private suspend fun requestJsonWithAuth(
        path: String,
        method: String,
        jsonBody: String?,
        expectedUid: String?,
        expectedSessionId: String?,
    ): JSONObject {
        val token = tokenProvider(false, expectedUid, expectedSessionId)
            ?: throw TodoApiException(401, "unauthenticated", "尚未登录云乐坊账号")
        val first = executeWithRetry(path, method, token, jsonBody)
        val finalResp = if (first.status == 401) {
            val refreshed = tokenProvider(true, expectedUid, expectedSessionId)
            if (refreshed.isNullOrBlank() || refreshed == token) {
                first
            } else {
                executeWithRetry(path, method, refreshed, jsonBody)
            }
        } else {
            first
        }
        if (finalResp.status !in 200..299) {
            throw parseApiError(finalResp.status, finalResp.body)
        }
        val subject = finalResp.subjectHeader?.trim()?.takeIf { it.isNotEmpty() }
        if (expectedUid != null && subject != expectedUid) {
            throw SubjectMismatchException(expectedUid, subject)
        }
        return JSONObject(finalResp.body)
    }

    private suspend fun executeWithRetry(
        path: String,
        method: String,
        token: String,
        jsonBody: String?,
    ): RawHttpResponse {
        var attempt = 0
        while (true) {
            try {
                return execute(path, method, token, jsonBody)
            } catch (e: CancellationException) {
                throw e
            } catch (e: IOException) {
                if (attempt >= retryDelaysMs.size) throw e
                val delayMs = retryDelaysMs[attempt]
                attempt += 1
                if (delayMs > 0L) delay(delayMs)
            }
        }
    }

    private fun execute(
        path: String,
        method: String,
        token: String,
        jsonBody: String?,
    ): RawHttpResponse {
        val url = URL("${apiOrigin.trimEnd('/')}$path")
        val conn = connectionFactory(url).apply {
            requestMethod = method
            connectTimeout = 15_000
            readTimeout = 30_000
            setRequestProperty("Authorization", "Bearer $token")
            setRequestProperty("Accept", "application/json")
            if (jsonBody != null) {
                doOutput = true
                setRequestProperty("Content-Type", "application/json")
            }
        }
        return try {
            if (jsonBody != null) {
                conn.outputStream.use { it.write(jsonBody.toByteArray(Charsets.UTF_8)) }
            }
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val body = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }.orEmpty()
            val subjectHeader = conn.getHeaderField("Yunle-Todo-Subject")
            RawHttpResponse(status = code, body = body, subjectHeader = subjectHeader)
        } finally {
            conn.disconnect()
        }
    }

    private fun parseApiError(status: Int, body: String): TodoApiException {
        return try {
            val obj = JSONObject(body)
            val code = obj.optString("error", "http_$status").ifBlank { "http_$status" }
            val msg = obj.optString("message", code).ifBlank { code }
            TodoApiException(status = status, code = code, message = msg)
        } catch (_: Exception) {
            TodoApiException(status = status, code = "http_$status", message = "请求失败 (HTTP $status)")
        }
    }

    private data class RawHttpResponse(
        val status: Int,
        val body: String,
        val subjectHeader: String?,
    )
}

class TodoAttachmentManager(
    private val api: TodoAttachmentApi,
    private val cacheRootDir: File,
) {
    private val stateLock = Any()
    private var activeUid: String? = null
    private var activeSessionId: String? = null
    private var sessionEpoch: Long = 0L

    private val _uiState = MutableStateFlow(TodoAttachmentUiState())
    val uiState: StateFlow<TodoAttachmentUiState> = _uiState.asStateFlow()

    fun setSession(uid: String?, sessionId: String?) {
        val normalizedUid = uid?.takeIf { it.isNotBlank() && it != TodoConfig.LOCAL_UID }
        synchronized(stateLock) {
            if (activeUid == normalizedUid && activeSessionId == sessionId) return
            activeUid = normalizedUid
            activeSessionId = sessionId
            sessionEpoch += 1L
            _uiState.value = TodoAttachmentUiState()
        }
    }

    fun reset() {
        synchronized(stateLock) {
            activeUid = null
            activeSessionId = null
            sessionEpoch += 1L
            _uiState.value = TodoAttachmentUiState()
        }
    }

    fun clearError() {
        synchronized(stateLock) {
            _uiState.value = _uiState.value.copy(lastError = null)
        }
    }

    suspend fun loadImageFile(attachment: TodoCloudAttachment): File? {
        val (uid, sessionId, epoch) = synchronized(stateLock) {
            Triple(activeUid, activeSessionId, sessionEpoch)
        }
        if (uid.isNullOrBlank()) return null

        val cached = cacheFile(uid, attachment)
        if (cached.isFile && cached.length() > 0L) {
            synchronized(stateLock) {
                if (sessionEpoch == epoch) {
                    _uiState.value = _uiState.value.copy(
                        cachedPathsById = _uiState.value.cachedPathsById + (attachment.id to cached.absolutePath),
                    )
                }
            }
            return cached
        }

        synchronized(stateLock) {
            if (sessionEpoch != epoch) return null
            if (_uiState.value.loadingAttachmentIds.contains(attachment.id)) return null
            _uiState.value = _uiState.value.copy(
                loadingAttachmentIds = _uiState.value.loadingAttachmentIds + attachment.id,
            )
        }

        return try {
            val dl = api.getDownloadUrl(
                attachmentId = attachment.id,
                expectedUid = uid,
                expectedSessionId = sessionId,
            )
            val data = api.downloadBytes(dl.downloadUrl)
            withContext(Dispatchers.IO) {
                cached.parentFile?.mkdirs()
                cached.writeBytes(data)
            }
            synchronized(stateLock) {
                if (sessionEpoch == epoch && activeUid == uid) {
                    _uiState.value = _uiState.value.copy(
                        cachedPathsById = _uiState.value.cachedPathsById + (attachment.id to cached.absolutePath),
                    )
                    cached
                } else {
                    null
                }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            synchronized(stateLock) {
                if (sessionEpoch == epoch) {
                    _uiState.value = _uiState.value.copy(
                        lastError = e.message ?: "无法加载图片附件",
                    )
                }
            }
            null
        } finally {
            synchronized(stateLock) {
                _uiState.value = _uiState.value.copy(
                    loadingAttachmentIds = _uiState.value.loadingAttachmentIds - attachment.id,
                )
            }
        }
    }

    suspend fun uploadImage(
        bytes: ByteArray,
        filename: String,
        taskId: String,
        expectedUid: String? = null,
        expectedSessionId: String? = null,
    ): TodoRecord? {
        val (uid, sessionId, epoch) = synchronized(stateLock) {
            Triple(activeUid, activeSessionId, sessionEpoch)
        }
        if (uid.isNullOrBlank()) {
            setErrorIfEpoch(epoch, "登录后才可上传图片附件。")
            return null
        }
        if ((expectedUid != null && uid != expectedUid) || (expectedSessionId != null && sessionId != expectedSessionId)) {
            setErrorIfEpoch(epoch, "账号会话已切换，已取消本次附件上传。")
            return null
        }
        if (bytes.isEmpty() || bytes.size.toLong() > TodoAttachmentImageInspector.MAX_UPLOAD_BYTES) {
            setErrorIfEpoch(epoch, "图片大小需在 1 B ~ 10 MiB 之间。")
            return null
        }
        val contentType = TodoAttachmentImageInspector.detectContentType(bytes)
        if (contentType == null) {
            setErrorIfEpoch(epoch, "仅支持 PNG、JPEG、WebP、GIF 或 HEIC 图片格式。")
            return null
        }
        val dims = TodoAttachmentImageInspector.detectDimensions(bytes)
        if (
            dims != null &&
            (dims.first > TodoAttachmentImageInspector.MAX_DIMENSION ||
                dims.second > TodoAttachmentImageInspector.MAX_DIMENSION)
        ) {
            setErrorIfEpoch(epoch, "图片宽高不能超过 16384 像素。")
            return null
        }

        val normalizedTaskId = taskId.lowercase(Locale.US)
        val mutationId = UUID.randomUUID().toString().lowercase(Locale.US)
        val sha256 = TodoAttachmentImageInspector.sha256Hex(bytes)
        val cleanFilename = filename.trim().ifEmpty {
            "image.${TodoAttachmentImageInspector.extensionForContentType(contentType)}"
        }

        synchronized(stateLock) {
            if (sessionEpoch != epoch) return null
            _uiState.value = _uiState.value.copy(
                lastError = null,
                uploadingTaskIds = _uiState.value.uploadingTaskIds + normalizedTaskId,
            )
        }

        return try {
            val presign = api.presignUpload(
                taskId = taskId,
                mutationId = mutationId,
                filename = cleanFilename,
                contentType = contentType,
                size = bytes.size.toLong(),
                sha256 = sha256,
                width = dims?.first,
                height = dims?.second,
                expectedUid = uid,
                expectedSessionId = sessionId,
            )
            api.uploadBytes(
                uploadUrl = presign.uploadUrl,
                method = presign.method,
                headers = presign.headers,
                bytes = bytes,
            )
            val commit = api.commitUpload(
                taskId = taskId,
                attachmentId = presign.attachmentId,
                mutationId = mutationId,
                expectedUid = uid,
                expectedSessionId = sessionId,
            )
            val destFile = cacheFile(uid, commit.attachment)
            withContext(Dispatchers.IO) {
                destFile.parentFile?.mkdirs()
                destFile.writeBytes(bytes)
            }
            synchronized(stateLock) {
                if (sessionEpoch == epoch && activeUid == uid && activeSessionId == sessionId) {
                    _uiState.value = _uiState.value.copy(
                        cachedPathsById = _uiState.value.cachedPathsById + (commit.attachment.id to destFile.absolutePath),
                    )
                    commit.record
                } else {
                    null
                }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            setErrorIfEpoch(epoch, e.message ?: "上传图片失败")
            null
        } finally {
            synchronized(stateLock) {
                _uiState.value = _uiState.value.copy(
                    uploadingTaskIds = _uiState.value.uploadingTaskIds - normalizedTaskId,
                )
            }
        }
    }

    suspend fun deleteAttachment(
        taskId: String,
        attachmentId: String,
        expectedUid: String? = null,
        expectedSessionId: String? = null,
    ): TodoRecord? {
        val (uid, sessionId, epoch) = synchronized(stateLock) {
            Triple(activeUid, activeSessionId, sessionEpoch)
        }
        if (uid.isNullOrBlank()) {
            setErrorIfEpoch(epoch, "登录后才可删除云端附件。")
            return null
        }
        if ((expectedUid != null && uid != expectedUid) || (expectedSessionId != null && sessionId != expectedSessionId)) {
            setErrorIfEpoch(epoch, "账号会话已切换，已取消删除云端附件。")
            return null
        }

        synchronized(stateLock) {
            if (sessionEpoch != epoch) return null
            _uiState.value = _uiState.value.copy(
                lastError = null,
                deletingAttachmentIds = _uiState.value.deletingAttachmentIds + attachmentId,
            )
        }

        return try {
            val updated = api.deleteAttachment(
                taskId = taskId,
                attachmentId = attachmentId,
                expectedUid = uid,
                expectedSessionId = sessionId,
            )
            val dir = userCacheDir(uid)
            withContext(Dispatchers.IO) {
                dir.listFiles()?.filter { it.name.startsWith("$attachmentId.") }?.forEach { it.delete() }
            }
            synchronized(stateLock) {
                if (sessionEpoch == epoch && activeUid == uid && activeSessionId == sessionId) {
                    _uiState.value = _uiState.value.copy(
                        cachedPathsById = _uiState.value.cachedPathsById - attachmentId,
                    )
                    updated
                } else {
                    null
                }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            setErrorIfEpoch(epoch, e.message ?: "删除图片失败")
            null
        } finally {
            synchronized(stateLock) {
                _uiState.value = _uiState.value.copy(
                    deletingAttachmentIds = _uiState.value.deletingAttachmentIds - attachmentId,
                )
            }
        }
    }

    private fun setErrorIfEpoch(epoch: Long, message: String) {
        synchronized(stateLock) {
            if (sessionEpoch == epoch) {
                _uiState.value = _uiState.value.copy(lastError = message)
            }
        }
    }

    private fun userCacheDir(uid: String): File {
        val uidHash = TodoAttachmentImageInspector.sha256Hex(uid.toByteArray(Charsets.UTF_8)).take(16)
        return File(cacheRootDir, uidHash)
    }

    private fun cacheFile(uid: String, attachment: TodoCloudAttachment): File {
        val ext = TodoAttachmentImageInspector.extensionForContentType(attachment.contentType)
        return File(userCacheDir(uid), "${attachment.id}.$ext")
    }
}
