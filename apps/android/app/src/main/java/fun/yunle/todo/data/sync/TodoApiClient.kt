package `fun`.yunle.todo.data.sync

import `fun`.yunle.todo.config.TodoConfig
import `fun`.yunle.todo.data.model.CompletedCleanupMode
import `fun`.yunle.todo.data.model.CompletedCleanupRequest
import `fun`.yunle.todo.data.model.CompletedCleanupResponse
import `fun`.yunle.todo.data.model.MutationSuccessResponse
import `fun`.yunle.todo.data.model.QueuedMutation
import `fun`.yunle.todo.data.model.SmartAddDraft
import `fun`.yunle.todo.data.model.SyncPageResponse
import `fun`.yunle.todo.data.model.TodoAttachmentQuota
import `fun`.yunle.todo.data.model.TodoEntitlementsAttachments
import `fun`.yunle.todo.data.model.TodoEntitlementsLimits
import `fun`.yunle.todo.data.model.TodoEntitlementsSnapshot
import `fun`.yunle.todo.data.model.TodoEntitlementsUsage
import `fun`.yunle.todo.data.model.TodoJson
import `fun`.yunle.todo.data.model.TodoRecord
import `fun`.yunle.todo.data.model.TodoSmartAddImageCapability
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder

class SubjectMismatchException(
    val expectedUid: String,
    val actualUid: String?,
) : RuntimeException("待办接口返回的主体 UID (${actualUid ?: "无"}) 与当前会话 ($expectedUid) 不一致")

class TodoApiException(
    val status: Int,
    val code: String,
    override val message: String,
    val conflictRecord: TodoRecord? = null,
) : RuntimeException(message)

interface TodoApiClient {
    suspend fun sync(
        cursor: String,
        limit: Int = 100,
        expectedUid: String? = null,
        expectedSessionId: String? = null,
    ): SyncPageResponse

    suspend fun syncSidebar(cursor: String, uid: String, session: String?, revision: Long, body: String?): SyncPageResponse =
        sync(cursor, 100, uid, session)

    suspend fun applyMutation(
        mutation: QueuedMutation,
        expectedUid: String? = mutation.uid,
        expectedSessionId: String? = null,
    ): MutationSuccessResponse

    suspend fun getEntitlements(
        refresh: Boolean = false,
        expectedUid: String? = null,
        expectedSessionId: String? = null,
    ): TodoEntitlementsSnapshot {
        throw UnsupportedOperationException("getEntitlements not implemented")
    }

    suspend fun cleanupCompletedTasks(
        request: CompletedCleanupRequest,
        expectedUid: String? = null,
        expectedSessionId: String? = null,
    ): CompletedCleanupResponse {
        throw UnsupportedOperationException("cleanupCompletedTasks not implemented")
    }

    suspend fun fetchLegacyMicrosoftConnected(
        expectedUid: String? = null,
        expectedSessionId: String? = null,
    ): Boolean = false

    suspend fun disconnectLegacyMicrosoft(
        expectedUid: String? = null,
        expectedSessionId: String? = null,
    ) {}

    suspend fun smartAdd(
        text: String?,
        today: String,
        requestId: String,
        expectedUid: String? = null,
        expectedSessionId: String? = null,
        image: String? = null,
    ): List<SmartAddDraft> {
        throw UnsupportedOperationException("smartAdd not implemented")
    }
}

class HttpTodoApiClient(
    private val apiOrigin: String = TodoConfig.API_ORIGIN,
    private val tokenProvider: suspend (forceRefresh: Boolean, expectedUid: String?, expectedSessionId: String?) -> String?,
    private val connectionFactory: (URL) -> HttpURLConnection = { it.openConnection() as HttpURLConnection },
    private val retryDelaysMs: List<Long> = listOf(300L, 800L),
) : TodoApiClient {

    override suspend fun sync(
        cursor: String,
        limit: Int,
        expectedUid: String?,
        expectedSessionId: String?,
    ): SyncPageResponse = pull(cursor, limit, expectedUid, expectedSessionId, null, null)

    override suspend fun syncSidebar(cursor: String, uid: String, session: String?, revision: Long, body: String?) =
        pull(cursor, 100, uid, session, revision, body)

    private suspend fun pull(cursor: String, limit: Int, expectedUid: String?, expectedSessionId: String?,
                             revision: Long?, body: String?): SyncPageResponse = withContext(Dispatchers.IO) {
        val encodedCursor = URLEncoder.encode(cursor, Charsets.UTF_8.name())
        val path = "/v1/todos/sync?cursor=$encodedCursor&limit=$limit"
        val url = if (revision == null) path else "$path&sidebar=$revision"
        val response = requestWithAuth(url, if (body == null) "GET" else "POST", body, expectedUid, expectedSessionId)
        if (body != null && response.status in listOf(404, 405)) {
            return@withContext sync(cursor, limit, expectedUid, expectedSessionId)
        }
        if (response.status !in 200..299) {
            throw parseApiError(response.status, response.body)
        }

        val subject = response.subjectHeader?.trim()?.takeIf { it.isNotEmpty() }
        if (expectedUid != null && subject != expectedUid) {
            throw SubjectMismatchException(expectedUid, subject)
        }

        val obj = JSONObject(response.body)
        val arr = obj.getJSONArray("records")
        val records = buildList(arr.length()) {
            for (i in 0 until arr.length()) {
                add(TodoJson.parseRecord(arr.getJSONObject(i)))
            }
        }
        SyncPageResponse(
            sidebar = obj.optJSONObject("sidebar"),
            records = records,
            cursor = obj.getString("cursor"),
            hasMore = obj.optBoolean("hasMore", false),
        )
    }

    override suspend fun applyMutation(
        mutation: QueuedMutation,
        expectedUid: String?,
        expectedSessionId: String?,
    ): MutationSuccessResponse = withContext(Dispatchers.IO) {
        val payload = JSONObject().apply {
            put("mutationId", mutation.mutationId)
            put("id", mutation.id)
            put("kind", mutation.kind.wireValue)
            put("version", mutation.version)
            put("value", mutation.valueJson?.let { JSONObject(it) } ?: JSONObject.NULL)
            if (mutation.removeGroup) {
                put("removeGroup", true)
            }
        }.toString()

        val response = requestWithAuth("/v1/todos/mutations", "POST", payload, expectedUid, expectedSessionId)
        if (response.status !in 200..299) {
            throw parseApiError(response.status, response.body)
        }

        val obj = JSONObject(response.body)
        MutationSuccessResponse(record = TodoJson.parseRecord(obj.getJSONObject("record")))
    }

    override suspend fun getEntitlements(
        refresh: Boolean,
        expectedUid: String?,
        expectedSessionId: String?,
    ): TodoEntitlementsSnapshot = withContext(Dispatchers.IO) {
        val path = if (refresh) "/v1/todos/entitlements?refresh=1" else "/v1/todos/entitlements"
        val response = requestWithAuth(path, "GET", null, expectedUid, expectedSessionId)
        if (response.status !in 200..299) {
            throw parseApiError(response.status, response.body)
        }

        val subject = response.subjectHeader?.trim()?.takeIf { it.isNotEmpty() }
        if (expectedUid != null && subject != expectedUid) {
            throw SubjectMismatchException(expectedUid, subject)
        }

        val obj = JSONObject(response.body)
        val limitsObj = obj.getJSONObject("limits")
        val usageObj = obj.getJSONObject("usage")
        val attObj = obj.getJSONObject("attachments")
        val quotaObj = if (attObj.isNull("quota")) null else attObj.optJSONObject("quota")

        val smartAddImage = parseSmartAddImageCapability(obj)

        TodoEntitlementsSnapshot(
            tier = obj.getString("tier"),
            membershipActive = obj.optBoolean("membershipActive", false),
            membershipStatus = obj.getString("membershipStatus"),
            limits = TodoEntitlementsLimits(
                maxTasks = if (limitsObj.isNull("maxTasks")) null else limitsObj.optInt("maxTasks"),
            ),
            smartAddImage = smartAddImage,
            usage = TodoEntitlementsUsage(
                activeTasks = usageObj.optInt("activeTasks", 0),
                totalLiveTasks = usageObj.optInt("totalLiveTasks", 0),
                totalLiveLists = usageObj.optInt("totalLiveLists", 0),
            ),
            attachments = TodoEntitlementsAttachments(
                enabled = attObj.optBoolean("enabled", false),
                maxUploadBytes = attObj.optLong("maxUploadBytes", 0L),
                maxPerTask = attObj.optInt("maxPerTask", 0),
                quotaUnavailable = attObj.optBoolean("quotaUnavailable", false),
                quota = quotaObj?.let { q ->
                    TodoAttachmentQuota(
                        quotaBytes = q.optLong("quotaBytes", 0L),
                        usedBytes = q.optLong("usedBytes", 0L),
                        todoUsedBytes = q.optLong("todoUsedBytes", 0L),
                        externalUsedBytes = q.optLong("externalUsedBytes", 0L),
                        reservedBytes = q.optLong("reservedBytes", 0L),
                        availableBytes = q.optLong("availableBytes", 0L),
                        isOverQuota = q.optBoolean("isOverQuota", false),
                    )
                },
            ),
        )
    }

    override suspend fun cleanupCompletedTasks(
        request: CompletedCleanupRequest,
        expectedUid: String?,
        expectedSessionId: String?,
    ): CompletedCleanupResponse = withContext(Dispatchers.IO) {
        val payload = JSONObject().apply {
            put("mode", request.mode.wireValue)
            put("dryRun", request.dryRun)
            if (request.mode == CompletedCleanupMode.OLDER_THAN_DAYS && request.olderThanDays != null) {
                put("olderThanDays", request.olderThanDays)
            }
            if (request.limit != null) {
                put("limit", request.limit)
            }
        }
        val response = requestWithAuth("/v1/todos/completed/cleanup", "POST", payload.toString(), expectedUid, expectedSessionId)
        if (response.status !in 200..299) {
            throw parseApiError(response.status, response.body)
        }
        val subject = response.subjectHeader?.trim()?.takeIf { it.isNotEmpty() }
        if (expectedUid != null && subject != expectedUid) {
            throw SubjectMismatchException(expectedUid, subject)
        }
        val obj = JSONObject(response.body)
        val usageObj = obj.getJSONObject("usage")
        CompletedCleanupResponse(
            mode = CompletedCleanupMode.fromWire(obj.optString("mode")),
            olderThanDays = if (obj.isNull("olderThanDays")) null else obj.optInt("olderThanDays"),
            cutoffIso = if (obj.isNull("cutoffIso")) null else obj.optString("cutoffIso"),
            dryRun = obj.optBoolean("dryRun", request.dryRun),
            matchedCount = obj.optInt("matchedCount", 0),
            deletedCount = obj.optInt("deletedCount", 0),
            remainingCount = obj.optInt("remainingCount", 0),
            hasMore = obj.optBoolean("hasMore", false),
            affectedAttachmentCount = obj.optInt("affectedAttachmentCount", 0),
            cursor = obj.optString("cursor", "0"),
            usage = TodoEntitlementsUsage(
                activeTasks = usageObj.optInt("activeTasks", 0),
                totalLiveTasks = usageObj.optInt("totalLiveTasks", 0),
                totalLiveLists = usageObj.optInt("totalLiveLists", 0),
            ),
        )
    }

    override suspend fun fetchLegacyMicrosoftConnected(
        expectedUid: String?,
        expectedSessionId: String?,
    ): Boolean = withContext(Dispatchers.IO) {
        val response = requestWithAuth("/v1/integrations/microsoft-todo/status", "GET", null, expectedUid, expectedSessionId)
        if (response.status !in 200..299) {
            throw parseApiError(response.status, response.body)
        }
        val subject = response.subjectHeader?.trim()?.takeIf { it.isNotEmpty() }
        if (expectedUid != null && subject != expectedUid) {
            throw SubjectMismatchException(expectedUid, subject)
        }
        JSONObject(response.body).optBoolean("connected", false)
    }

    override suspend fun disconnectLegacyMicrosoft(
        expectedUid: String?,
        expectedSessionId: String?,
    ) {
        withContext(Dispatchers.IO) {
            val response = requestWithAuth("/v1/integrations/microsoft-todo", "DELETE", null, expectedUid, expectedSessionId)
            if (response.status !in 200..299) {
                throw parseApiError(response.status, response.body)
            }
            val subject = response.subjectHeader?.trim()?.takeIf { it.isNotEmpty() }
            if (expectedUid != null && subject != expectedUid) {
                throw SubjectMismatchException(expectedUid, subject)
            }
        }
    }

    override suspend fun smartAdd(
        text: String?,
        today: String,
        requestId: String,
        expectedUid: String?,
        expectedSessionId: String?,
        image: String?,
    ): List<SmartAddDraft> = withContext(Dispatchers.IO) {
        val payload = JSONObject().apply {
            val trimmed = text?.trim()
            if (!trimmed.isNullOrEmpty()) {
                put("text", trimmed)
            }
            if (!image.isNullOrEmpty()) {
                put("image", image)
            }
            put("today", today)
            put("requestId", requestId)
        }.toString()

        val response = requestWithAuth(
            path = "/v1/todos/smart-add",
            method = "POST",
            jsonBody = payload,
            expectedUid = expectedUid,
            expectedSessionId = expectedSessionId,
            readTimeoutMs = if (!image.isNullOrEmpty()) 65_000 else 45_000,
            retryOnIoException = false,
            followRedirects = false,
        )
        if (response.status !in 200..299) {
            throw parseApiError(response.status, response.body)
        }
        val subject = response.subjectHeader?.trim()?.takeIf { it.isNotEmpty() }
        if (expectedUid != null && subject != expectedUid) {
            throw SubjectMismatchException(expectedUid, subject)
        }
        val arr = try {
            JSONObject(response.body).optJSONArray("tasks")
        } catch (_: Exception) {
            null
        }
        if (arr == null || arr.length() == 0 || arr.length() > 20) {
            throw TodoApiException(502, "invalid_response", "未能识别有效待办，请稍后重试")
        }
        buildList(arr.length()) {
            for (i in 0 until arr.length()) {
                val item = arr.optJSONObject(i)
                    ?: throw TodoApiException(502, "invalid_response", "未能识别有效待办，请稍后重试")
                val draft = SmartAddDraft(
                    title = item.optString("title", ""),
                    date = if (item.isNull("date")) "" else item.optString("date", ""),
                    time = if (item.isNull("time")) "" else item.optString("time", ""),
                    important = item.optBoolean("important", false),
                )
                if (!draft.isValid()) {
                    throw TodoApiException(502, "invalid_response", "未能识别有效待办，请稍后重试")
                }
                add(draft)
            }
        }
    }

    private suspend fun requestWithAuth(
        path: String,
        method: String,
        jsonBody: String?,
        expectedUid: String?,
        expectedSessionId: String?,
        readTimeoutMs: Int = 20_000,
        retryOnIoException: Boolean = true,
        followRedirects: Boolean = true,
    ): HttpResponse {
        val token = tokenProvider(false, expectedUid, expectedSessionId)
            ?: throw TodoApiException(401, "unauthenticated", "尚未登录云乐坊账号")
        val first = executeWithRetry(path, method, token, jsonBody, readTimeoutMs, retryOnIoException, followRedirects)
        if (first.status == 401) {
            val refreshed = tokenProvider(true, expectedUid, expectedSessionId) ?: return first
            return executeWithRetry(path, method, refreshed, jsonBody, readTimeoutMs, retryOnIoException, followRedirects)
        }
        return first
    }

    private suspend fun executeWithRetry(
        path: String,
        method: String,
        token: String,
        jsonBody: String?,
        readTimeoutMs: Int = 20_000,
        retryOnIoException: Boolean = true,
        followRedirects: Boolean = true,
    ): HttpResponse {
        var attempt = 0
        while (true) {
            try {
                return execute(path, method, token, jsonBody, readTimeoutMs, followRedirects)
            } catch (e: CancellationException) {
                throw e
            } catch (e: IOException) {
                if (!retryOnIoException || attempt >= retryDelaysMs.size) {
                    throw e
                }
                val delayMs = retryDelaysMs[attempt]
                attempt += 1
                if (delayMs > 0L) {
                    delay(delayMs)
                }
            }
        }
    }

    private fun execute(
        path: String,
        method: String,
        token: String,
        jsonBody: String?,
        readTimeoutMs: Int = 20_000,
        followRedirects: Boolean = true,
    ): HttpResponse {
        val url = URL("${apiOrigin.trimEnd('/')}$path")
        val conn = connectionFactory(url).apply {
            requestMethod = method
            instanceFollowRedirects = followRedirects
            connectTimeout = 12_000
            readTimeout = readTimeoutMs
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
            if (!followRedirects && code in 300..399) {
                throw TodoApiException(code, "redirect_not_allowed", "服务端重定向已被拒绝")
            }
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val body = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }.orEmpty()
            val subjectHeader = conn.getHeaderField("Yunle-Todo-Subject")
            HttpResponse(status = code, body = body, subjectHeader = subjectHeader)
        } catch (e: IOException) {
            throw e
        } finally {
            conn.disconnect()
        }
    }

    private fun parseApiError(status: Int, body: String): TodoApiException {
        return try {
            val obj = JSONObject(body)
            val code = obj.optString("error", "http_$status").ifBlank { "http_$status" }
            val msg = obj.optString("message", code).ifBlank { code }
            val recordObj = obj.optJSONObject("record")
            val record = recordObj?.let { TodoJson.parseRecord(it) }
            TodoApiException(status = status, code = code, message = msg, conflictRecord = record)
        } catch (_: Exception) {
            TodoApiException(status = status, code = "http_$status", message = "请求失败 (HTTP $status)")
        }
    }

    private data class HttpResponse(
        val status: Int,
        val body: String,
        val subjectHeader: String?,
    )

    companion object {
        internal fun parseSmartAddImageCapability(obj: JSONObject): TodoSmartAddImageCapability? {
            val img = obj.opt("smartAddImage") as? JSONObject ?: return null
            val enabled = img.opt("enabled") == true
            val rawMaxBytes: Any? = img.opt("maxImageBytes")
            val maxImageBytes = (rawMaxBytes as? Number)?.takeIf { it is Int || it is Long }?.toLong() ?: 1_048_576L
            return TodoSmartAddImageCapability(
                enabled = enabled,
                maxImageBytes = maxImageBytes,
            )
        }
    }
}
