package `fun`.yunle.todo.data.shared

import `fun`.yunle.todo.config.TodoConfig
import `fun`.yunle.todo.data.sync.SubjectMismatchException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder

class SharedApiException(
    val status: Int,
    val code: String,
    override val message: String,
    val conflictTask: SharedTaskRecord? = null,
    val listRevision: String? = null,
) : RuntimeException(message)

interface SharedListApiClient {
    suspend fun upsertProfile(
        displayName: String,
        avatarUrl: String? = null,
        updateAvatar: Boolean = false,
        expectedUid: String?,
        expectedSessionId: String?,
    ): SharedProfileSyncResult

    suspend fun listSharedLists(
        expectedUid: String?,
        expectedSessionId: String?,
    ): List<SharedListSummary>

    suspend fun createSharedList(
        id: String?,
        title: String,
        displayName: String?,
        avatarUrl: String? = null,
        expectedUid: String?,
        expectedSessionId: String?,
    ): SharedListSummary

    suspend fun updateSharedList(
        listId: String,
        title: String? = null,
        allowCollaboratorDelete: Boolean? = null,
        groupTags: List<String>? = null,
        expectedUid: String?,
        expectedSessionId: String?,
    ): SharedListSummary

    suspend fun renameSharedListTag(
        listId: String,
        fromTag: String,
        toTag: String,
        expectedUid: String?,
        expectedSessionId: String?,
    ): SharedRenameTagResult

    suspend fun renameSharedList(
        listId: String,
        title: String,
        expectedUid: String?,
        expectedSessionId: String?,
    ): SharedListSummary

    suspend fun dissolveSharedList(
        listId: String,
        expectedUid: String?,
        expectedSessionId: String?,
    )

    suspend fun fetchSnapshot(
        listId: String,
        knownRevision: String?,
        expectedUid: String?,
        expectedSessionId: String?,
    ): SharedSnapshotFetchResult

    suspend fun mutateTask(
        listId: String,
        mutationId: String,
        taskId: String,
        membershipInstanceId: String,
        expectedVersion: Int,
        value: SharedTaskValue?,
        expectedUid: String?,
        expectedSessionId: String?,
    ): SharedMutationOutcome

    suspend fun listInvites(
        listId: String,
        expectedUid: String?,
        expectedSessionId: String?,
    ): List<SharedInviteSummary>

    suspend fun createInvite(
        listId: String,
        expiresInHours: Int?,
        maxUses: Int?,
        expectedUid: String?,
        expectedSessionId: String?,
    ): CreatedSharedInvite

    suspend fun revokeInvite(
        listId: String,
        inviteId: String,
        expectedUid: String?,
        expectedSessionId: String?,
    )

    suspend fun setAdmin(
        listId: String,
        targetUid: String,
        isAdmin: Boolean,
        listRevision: String,
        expectedUid: String?,
        expectedSessionId: String?,
    )

    suspend fun removeMember(
        listId: String,
        targetUid: String,
        expectedUid: String?,
        expectedSessionId: String?,
    )

    suspend fun previewInvite(
        token: String,
        expectedUid: String?,
        expectedSessionId: String?,
    ): SharedInvitePreview

    suspend fun joinInvite(
        token: String,
        displayName: String?,
        avatarUrl: String? = null,
        expectedUid: String?,
        expectedSessionId: String?,
    ): JoinSharedInviteResult
}

class HttpSharedListApiClient(
    private val apiOrigin: String = TodoConfig.API_ORIGIN,
    private val tokenProvider: suspend (forceRefresh: Boolean, expectedUid: String?, expectedSessionId: String?) -> String?,
    private val connectionFactory: (URL) -> HttpURLConnection = { it.openConnection() as HttpURLConnection },
    private val retryDelaysMs: List<Long> = listOf(300L, 800L),
) : SharedListApiClient {

    override suspend fun upsertProfile(
        displayName: String,
        avatarUrl: String?,
        updateAvatar: Boolean,
        expectedUid: String?,
        expectedSessionId: String?,
    ): SharedProfileSyncResult = withContext(Dispatchers.IO) {
        val payload = JSONObject().apply {
            put("displayName", displayName)
            if (updateAvatar) {
                put("avatarUrl", avatarUrl?.trim()?.takeIf { it.isNotEmpty() } ?: JSONObject.NULL)
            }
        }.toString()
        val res = requestChecked("/v1/shared-lists/me/profile", "PUT", payload, emptyMap(), expectedUid, expectedSessionId)
        val obj = JSONObject(res.body)
        val savedName = obj.optString("displayName", displayName)
        val savedAvatar = if (obj.isNull("avatarUrl")) {
            null
        } else {
            obj.optString("avatarUrl", "").trim().takeIf { it.isNotEmpty() }
        }
        SharedProfileSyncResult(displayName = savedName, avatarUrl = savedAvatar)
    }

    override suspend fun listSharedLists(
        expectedUid: String?,
        expectedSessionId: String?,
    ): List<SharedListSummary> = withContext(Dispatchers.IO) {
        val res = requestChecked("/v1/shared-lists", "GET", null, emptyMap(), expectedUid, expectedSessionId)
        val arr = JSONObject(res.body).getJSONArray("lists")
        buildList(arr.length()) {
            for (i in 0 until arr.length()) {
                add(SharedListJson.parseListSummary(arr.getJSONObject(i)))
            }
        }
    }

    override suspend fun createSharedList(
        id: String?,
        title: String,
        displayName: String?,
        avatarUrl: String?,
        expectedUid: String?,
        expectedSessionId: String?,
    ): SharedListSummary = withContext(Dispatchers.IO) {
        val payload = JSONObject().apply {
            if (!id.isNullOrBlank()) put("id", id)
            put("title", title)
            if (!displayName.isNullOrBlank()) put("displayName", displayName)
            if (!avatarUrl.isNullOrBlank()) put("avatarUrl", avatarUrl.trim())
        }.toString()
        val res = requestChecked("/v1/shared-lists", "POST", payload, emptyMap(), expectedUid, expectedSessionId)
        SharedListJson.parseListSummary(JSONObject(res.body).getJSONObject("list"))
    }

    override suspend fun updateSharedList(
        listId: String,
        title: String?,
        allowCollaboratorDelete: Boolean?,
        groupTags: List<String>?,
        expectedUid: String?,
        expectedSessionId: String?,
    ): SharedListSummary = withContext(Dispatchers.IO) {
        val encoded = encodePathSegment(listId)
        val payload = JSONObject().apply {
            if (title != null) put("title", title)
            if (allowCollaboratorDelete != null) put("allowCollaboratorDelete", allowCollaboratorDelete)
            if (groupTags != null) put("groupTags", JSONArray(groupTags))
        }.toString()
        val res = requestChecked("/v1/shared-lists/$encoded", "PATCH", payload, emptyMap(), expectedUid, expectedSessionId)
        SharedListJson.parseListSummary(JSONObject(res.body).getJSONObject("list"))
    }

    override suspend fun renameSharedListTag(
        listId: String,
        fromTag: String,
        toTag: String,
        expectedUid: String?,
        expectedSessionId: String?,
    ): SharedRenameTagResult = withContext(Dispatchers.IO) {
        val encoded = encodePathSegment(listId)
        val payload = JSONObject().apply {
            put("fromTag", fromTag)
            put("toTag", toTag)
        }.toString()
        val res = requestChecked("/v1/shared-lists/$encoded/tags/rename", "POST", payload, emptyMap(), expectedUid, expectedSessionId)
        val obj = JSONObject(res.body)
        SharedRenameTagResult(
            list = SharedListJson.parseListSummary(obj.getJSONObject("list")),
            fromTag = obj.optString("fromTag", fromTag),
            toTag = obj.optString("toTag", toTag),
            updatedTaskCount = obj.optInt("updatedTaskCount", 0),
        )
    }

    override suspend fun renameSharedList(
        listId: String,
        title: String,
        expectedUid: String?,
        expectedSessionId: String?,
    ): SharedListSummary = updateSharedList(
        listId = listId,
        title = title,
        allowCollaboratorDelete = null,
        groupTags = null,
        expectedUid = expectedUid,
        expectedSessionId = expectedSessionId,
    )

    override suspend fun dissolveSharedList(
        listId: String,
        expectedUid: String?,
        expectedSessionId: String?,
    ) {
        withContext(Dispatchers.IO) {
            val encoded = encodePathSegment(listId)
            requestChecked("/v1/shared-lists/$encoded", "DELETE", null, emptyMap(), expectedUid, expectedSessionId)
        }
    }

    override suspend fun fetchSnapshot(
        listId: String,
        knownRevision: String?,
        expectedUid: String?,
        expectedSessionId: String?,
    ): SharedSnapshotFetchResult = withContext(Dispatchers.IO) {
        val encoded = encodePathSegment(listId)
        val headers = if (!knownRevision.isNullOrBlank()) {
            mapOf("If-None-Match" to "\"$knownRevision\"")
        } else {
            emptyMap()
        }
        val res = requestChecked("/v1/shared-lists/$encoded/snapshot", "GET", null, headers, expectedUid, expectedSessionId)
        val etag = normalizeETag(res.etagHeader)
        if (res.status == 304) {
            SharedSnapshotFetchResult.NotModified(etag = etag)
        } else {
            val snapshot = SharedListJson.parseSnapshot(JSONObject(res.body))
            SharedSnapshotFetchResult.Updated(
                snapshot = snapshot,
                etag = etag ?: snapshot.list.listRevision,
            )
        }
    }

    override suspend fun mutateTask(
        listId: String,
        mutationId: String,
        taskId: String,
        membershipInstanceId: String,
        expectedVersion: Int,
        value: SharedTaskValue?,
        expectedUid: String?,
        expectedSessionId: String?,
    ): SharedMutationOutcome = withContext(Dispatchers.IO) {
        val encoded = encodePathSegment(listId)
        val payload = JSONObject().apply {
            put("mutationId", mutationId)
            put("taskId", taskId)
            put("membershipInstanceId", membershipInstanceId)
            put("expectedVersion", expectedVersion)
            put("value", value?.let { SharedListJson.encodeTaskValue(it) } ?: JSONObject.NULL)
        }.toString()
        val res = requestChecked("/v1/shared-lists/$encoded/mutations", "POST", payload, emptyMap(), expectedUid, expectedSessionId)
        val obj = JSONObject(res.body)
        val taskObj = if (obj.isNull("task")) null else obj.optJSONObject("task")
        SharedMutationOutcome(
            task = taskObj?.let { SharedListJson.parseTaskRecord(it) },
            listRevision = obj.optString("listRevision", "0"),
        )
    }

    override suspend fun listInvites(
        listId: String,
        expectedUid: String?,
        expectedSessionId: String?,
    ): List<SharedInviteSummary> = withContext(Dispatchers.IO) {
        val encoded = encodePathSegment(listId)
        val res = requestChecked("/v1/shared-lists/$encoded/invites", "GET", null, emptyMap(), expectedUid, expectedSessionId)
        val arr = JSONObject(res.body).getJSONArray("invites")
        buildList(arr.length()) {
            for (i in 0 until arr.length()) {
                add(SharedListJson.parseInviteSummary(arr.getJSONObject(i)))
            }
        }
    }

    override suspend fun createInvite(
        listId: String,
        expiresInHours: Int?,
        maxUses: Int?,
        expectedUid: String?,
        expectedSessionId: String?,
    ): CreatedSharedInvite = withContext(Dispatchers.IO) {
        val encoded = encodePathSegment(listId)
        val payload = JSONObject().apply {
            if (expiresInHours != null) put("expiresInHours", expiresInHours)
            if (maxUses != null) put("maxUses", maxUses)
        }.toString()
        val res = requestChecked("/v1/shared-lists/$encoded/invites", "POST", payload, emptyMap(), expectedUid, expectedSessionId)
        val obj = JSONObject(res.body)
        CreatedSharedInvite(
            invite = SharedListJson.parseInviteSummary(obj.getJSONObject("invite")),
            token = obj.getString("token"),
        )
    }

    override suspend fun revokeInvite(
        listId: String,
        inviteId: String,
        expectedUid: String?,
        expectedSessionId: String?,
    ) {
        withContext(Dispatchers.IO) {
            val encodedListId = encodePathSegment(listId)
            val encodedInviteId = encodePathSegment(inviteId)
            requestChecked("/v1/shared-lists/$encodedListId/invites/$encodedInviteId", "DELETE", null, emptyMap(), expectedUid, expectedSessionId)
        }
    }

    override suspend fun setAdmin(
        listId: String,
        targetUid: String,
        isAdmin: Boolean,
        listRevision: String,
        expectedUid: String?,
        expectedSessionId: String?,
    ) {
        withContext(Dispatchers.IO) {
            val encodedListId = encodePathSegment(listId)
            val encodedTarget = encodePathSegment(targetUid)
            val payload = JSONObject().put("isAdmin", isAdmin).put("listRevision", listRevision).toString()
            requestChecked("/v1/shared-lists/$encodedListId/members/$encodedTarget", "PATCH", payload, emptyMap(), expectedUid, expectedSessionId)
        }
    }

    override suspend fun removeMember(
        listId: String,
        targetUid: String,
        expectedUid: String?,
        expectedSessionId: String?,
    ) {
        withContext(Dispatchers.IO) {
            val encodedListId = encodePathSegment(listId)
            val encodedTarget = encodePathSegment(targetUid)
            requestChecked("/v1/shared-lists/$encodedListId/members/$encodedTarget", "DELETE", null, emptyMap(), expectedUid, expectedSessionId)
        }
    }

    override suspend fun previewInvite(
        token: String,
        expectedUid: String?,
        expectedSessionId: String?,
    ): SharedInvitePreview = withContext(Dispatchers.IO) {
        val payload = JSONObject().put("token", token).toString()
        val res = requestChecked("/v1/shared-invites/preview", "POST", payload, emptyMap(), expectedUid, expectedSessionId)
        SharedListJson.parseInvitePreview(JSONObject(res.body))
    }

    override suspend fun joinInvite(
        token: String,
        displayName: String?,
        avatarUrl: String?,
        expectedUid: String?,
        expectedSessionId: String?,
    ): JoinSharedInviteResult = withContext(Dispatchers.IO) {
        val payload = JSONObject().apply {
            put("token", token)
            if (!displayName.isNullOrBlank()) put("displayName", displayName)
            if (!avatarUrl.isNullOrBlank()) put("avatarUrl", avatarUrl.trim())
        }.toString()
        val res = requestChecked("/v1/shared-invites/join", "POST", payload, emptyMap(), expectedUid, expectedSessionId)
        val obj = JSONObject(res.body)
        JoinSharedInviteResult(
            status = obj.getString("status"),
            list = SharedListJson.parseListSummary(obj.getJSONObject("list")),
        )
    }

    private suspend fun requestChecked(
        path: String,
        method: String,
        jsonBody: String?,
        extraHeaders: Map<String, String>,
        expectedUid: String?,
        expectedSessionId: String?,
    ): HttpResponse {
        var refreshed = false
        var forceRefresh = false
        var retriedGateway = false
        var response: HttpResponse
        while (true) {
            val token = tokenProvider(forceRefresh, expectedUid, expectedSessionId)
                ?: throw SharedApiException(401, "not_authenticated", if (forceRefresh) "登录状态已过期，请重新登录" else "请先登录账号后再使用共享清单")
            response = executeWithRetry(path, method, token, jsonBody, extraHeaders)
            forceRefresh = false
            if (response.status == 401 && !refreshed) {
                refreshed = true
                forceRefresh = true
                continue
            }
            if (method == "GET" && response.status == 502 && !retriedGateway) {
                retriedGateway = true
                delay(750)
                continue
            }
            break
        }
        if (response.status in 200..399 && !expectedUid.isNullOrBlank()) {
            val actualUid = response.subjectHeader?.trim()?.takeIf { it.isNotEmpty() }
            if (actualUid != null && actualUid != expectedUid) {
                throw SubjectMismatchException(expectedUid, actualUid)
            }
        }
        if (response.status in 200..299 || response.status == 304) {
            return response
        }
        throw parseApiError(response.status, response.body)
    }

    private suspend fun executeWithRetry(
        path: String,
        method: String,
        token: String,
        jsonBody: String?,
        extraHeaders: Map<String, String>,
    ): HttpResponse {
        var attempt = 0
        while (true) {
            try {
                return execute(path, method, token, jsonBody, extraHeaders)
            } catch (e: CancellationException) {
                throw e
            } catch (e: IOException) {
                if (attempt >= retryDelaysMs.size) {
                    throw e
                }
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
        extraHeaders: Map<String, String>,
    ): HttpResponse {
        val url = URL("${apiOrigin.trimEnd('/')}$path")
        val conn = connectionFactory(url).apply {
            requestMethod = method
            connectTimeout = 12_000
            readTimeout = 25_000
            setRequestProperty("Authorization", "Bearer $token")
            setRequestProperty("Accept", "application/json")
            for ((k, v) in extraHeaders) {
                setRequestProperty(k, v)
            }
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
            val etagHeader = conn.getHeaderField("ETag")
            HttpResponse(status = code, body = body, subjectHeader = subjectHeader, etagHeader = etagHeader)
        } finally {
            conn.disconnect()
        }
    }

    private fun parseApiError(status: Int, body: String): SharedApiException {
        return try {
            val obj = JSONObject(body)
            val code = obj.optString("error", "http_$status").ifBlank { "http_$status" }
            val msg = if (!obj.isNull("message")) {
                obj.optString("message", "").takeIf { it.isNotBlank() }
            } else {
                null
            } ?: humanReadableError(code, status)
            val taskObj = if (!obj.isNull("task")) obj.optJSONObject("task") else null
            val listRev = if (!obj.isNull("listRevision")) obj.optString("listRevision", "").takeIf { it.isNotEmpty() } else null
            SharedApiException(
                status = status,
                code = code,
                message = msg,
                conflictTask = taskObj?.let { SharedListJson.parseTaskRecord(it) },
                listRevision = listRev,
            )
        } catch (_: Exception) {
            SharedApiException(status = status, code = "http_$status", message = humanReadableError("http_$status", status))
        }
    }

    private fun humanReadableError(code: String, status: Int): String = when (code) {
        "not_a_member" -> "你已不再是该共享清单成员，或清单已被解散"
        "version_conflict" -> "该待办刚被协作成员更新，请查看最新版本后再保存"
        "membership_changed" -> "你的成员资格已变更，请刷新后重试"
        "mutation_reused" -> "同步请求编号重复，请重新提交"
        "invalid_assignee" -> "所选负责人已不在该共享清单中"
        "forbidden_delete" -> "只有清单创建者或该待办创建者可以删除（拥有者可在共享设置中开启协作者删除权限）"
        "owner_required" -> "仅清单拥有者可修改该设置"
        "owned_list_limit_reached" -> "你创建的共享清单数量已达上限"
        "joined_list_limit_reached" -> "你参与的共享清单数量已达上限"
        "list_task_limit_reached" -> "该共享清单待办数量已达上限"
        "invite_limit_reached" -> "该清单有效邀请链接数量已达上限"
        "invite_invalid" -> "邀请链接无效"
        "invite_revoked" -> "该邀请链接已被撤销"
        "invite_expired" -> "该邀请链接已过期"
        "invite_exhausted" -> "该邀请链接使用次数已满"
        "owner_cannot_leave" -> "清单拥有者不能直接退出，可先解散清单"
        "payload_too_large" -> "待办内容超过 32 KB 上限"
        else -> "请求失败 (HTTP $status)"
    }

    private fun encodePathSegment(segment: String): String =
        URLEncoder.encode(segment, Charsets.UTF_8.name()).replace("+", "%20")

    private fun normalizeETag(raw: String?): String? {
        val trimmed = raw?.trim()?.takeIf { it.isNotEmpty() } ?: return null
        val stripped = if (trimmed.startsWith("W/")) trimmed.substring(2) else trimmed
        return if (stripped.startsWith("\"") && stripped.endsWith("\"") && stripped.length >= 2) {
            stripped.substring(1, stripped.length - 1)
        } else {
            stripped
        }
    }

    private data class HttpResponse(
        val status: Int,
        val body: String,
        val subjectHeader: String?,
        val etagHeader: String?,
    )
}
