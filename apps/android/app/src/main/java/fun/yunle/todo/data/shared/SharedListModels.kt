package `fun`.yunle.todo.data.shared

import `fun`.yunle.todo.config.TodoConfig
import `fun`.yunle.todo.data.model.TodoTagHelper
import `fun`.yunle.todo.data.model.TodoImportance
import `fun`.yunle.todo.data.model.TodoStatus
import `fun`.yunle.todo.data.model.TodoTaskItem
import org.json.JSONArray
import org.json.JSONObject
import java.net.URI
import java.net.URLDecoder
import java.time.Instant
import java.time.OffsetDateTime
import java.time.ZoneId
import java.util.UUID
import kotlin.math.ceil

enum class SharedListRole(val wireValue: String) {
    OWNER("owner"),
    EDITOR("editor"),
    ;

    companion object {
        fun fromWire(value: String?): SharedListRole =
            entries.firstOrNull { it.wireValue == value } ?: EDITOR
    }
}

data class SharedMemberPreview(
    val uid: String,
    val displayName: String? = null,
    val avatarUrl: String? = null,
    val role: SharedListRole,
    val isAdmin: Boolean = false,
)

data class SharedListSummary(
    val id: String,
    val title: String,
    val ownerUid: String,
    val role: SharedListRole,
    val isAdmin: Boolean = false,
    val membershipInstanceId: String,
    val listRevision: String,
    val allowCollaboratorDelete: Boolean = false,
    val groupTags: List<String> = emptyList(),
    val activeTaskCount: Int,
    val completedTaskCount: Int,
    val memberCount: Int,
    val membersPreview: List<SharedMemberPreview>,
    val updatedAt: String,
)

data class SharedListMember(
    val uid: String,
    val displayName: String? = null,
    val avatarUrl: String? = null,
    val role: SharedListRole? = null,
    val isAdmin: Boolean = false,
    val active: Boolean,
    val joinedAt: String? = null,
)

data class SharedProfileSyncResult(
    val displayName: String,
    val avatarUrl: String? = null,
)

data class SharedRenameTagResult(
    val list: SharedListSummary,
    val fromTag: String,
    val toTag: String,
    val updatedTaskCount: Int,
)

data class SharedListHeader(
    val id: String,
    val title: String,
    val ownerUid: String,
    val role: SharedListRole,
    val isAdmin: Boolean = false,
    val membershipInstanceId: String,
    val listRevision: String,
    val allowCollaboratorDelete: Boolean = false,
    val groupTags: List<String> = emptyList(),
    val updatedAt: String,
) {
    fun canDeleteTask(task: SharedTaskRecord, currentUid: String?): Boolean {
        if (role == SharedListRole.OWNER || isAdmin || allowCollaboratorDelete) return true
        return !currentUid.isNullOrBlank() && task.createdByUid == currentUid
    }
}

data class SharedTaskBody(
    val content: String,
    val contentType: String = "text",
)

data class SharedTaskDueDate(
    val dateTime: String,
    val timeZone: String? = null,
)

data class SharedChecklistItem(
    val id: String,
    val displayName: String,
    val isChecked: Boolean,
)

data class SharedLinkedResource(
    val id: String? = null,
    val webUrl: String,
    val displayName: String? = null,
) {
    val stableKey: String
        get() = id?.takeIf { it.isNotBlank() } ?: "$webUrl::${displayName.orEmpty()}"

    val safeHttpUrl: String?
        get() = safeSharedHttpUrl(webUrl)
}

data class SharedTaskValue(
    val title: String,
    val status: String,
    val importance: String = "normal",
    val body: SharedTaskBody? = null,
    val dueDateTime: SharedTaskDueDate? = null,
    val checklistItems: List<SharedChecklistItem>? = null,
    val linkedResources: List<SharedLinkedResource>? = null,
    val assigneeUid: String? = null,
    val tags: List<String>? = null,
) {
    val todoStatus: TodoStatus
        get() = TodoStatus.fromWire(status)

    val isCompleted: Boolean
        get() = status == "completed"

    val isImportant: Boolean
        get() = importance == "high"

    val dueDateKey: String?
        get() {
            val raw = dueDateTime?.dateTime ?: return null
            if (raw.length < 10) return null
            val prefix = raw.substring(0, 10)
            return if (prefix[4] == '-' && prefix[7] == '-') prefix else null
        }

    val safeLinkedResources: List<SharedLinkedResource>
        get() = linkedResources.orEmpty().filter { it.safeHttpUrl != null }
}

data class SharedTaskRecord(
    val id: String,
    val version: Int,
    val value: SharedTaskValue?,
    val createdByUid: String,
    val updatedByUid: String,
    val completedByUid: String? = null,
    val completedAt: String? = null,
    val createdAt: String,
    val updatedAt: String,
    val deletedAt: String? = null,
    val lastActivityAt: String? = null,
)

data class SharedListSnapshot(
    val list: SharedListHeader,
    val members: List<SharedListMember>,
    val tasks: List<SharedTaskRecord>,
)

sealed interface SharedSnapshotFetchResult {
    data class NotModified(val etag: String?) : SharedSnapshotFetchResult
    data class Updated(val snapshot: SharedListSnapshot, val etag: String?) : SharedSnapshotFetchResult
}

data class SharedInviteSummary(
    val id: String,
    val expiresAt: String,
    val maxUses: Int,
    val useCount: Int,
    val createdAt: String,
)

data class CreatedSharedInvite(
    val invite: SharedInviteSummary,
    val token: String,
)

data class SharedInvitePreview(
    val listId: String,
    val listTitle: String,
    val ownerDisplayName: String? = null,
    val ownerAvatarUrl: String? = null,
    val memberCount: Int,
    val maxMembers: Int,
    val alreadyMember: Boolean,
    val expiresAt: String,
)

data class JoinSharedInviteResult(
    val status: String,
    val list: SharedListSummary,
)

data class SharedMutationOutcome(
    val task: SharedTaskRecord?,
    val listRevision: String,
)

data class SharedConflictState(
    val listId: String,
    val taskId: String,
    val code: String,
    val message: String,
    val serverTask: SharedTaskRecord? = null,
)

data class SharedProjectedTask(
    val taskId: String,
    val mutationId: String,
    val value: SharedTaskValue,
)

data class SharedCopyProjectionResult(
    val included: List<SharedProjectedTask>,
    val skippedTitles: List<String>,
    val truncatedTaskCount: Int = 0,
    val droppedRecurrenceCount: Int,
    val droppedMyDayCount: Int,
    val droppedHtmlBodyCount: Int,
    val droppedInvalidLinkCount: Int,
    val truncatedLinkCount: Int = 0,
    val truncatedChecklistCount: Int,
    val tagsTrimmedCount: Int = 0,
    val truncatedBodyCount: Int = 0,
    val droppedAttachmentsCount: Int = 0,
) {
    val downgradeSummaryLines: List<String>
        get() = buildList {
            if (truncatedTaskCount > 0) {
                add("超出单次 ${SharedCopyProjection.MAX_COPY_TASKS} 项复制上限，剩余 $truncatedTaskCount 项未纳入本次复制")
            }
            if (droppedAttachmentsCount > 0) {
                add("${droppedAttachmentsCount} 项任务的私有图片附件不会带入共享清单")
            }
            if (droppedRecurrenceCount > 0) {
                add("${droppedRecurrenceCount} 项任务的重复规则与本地提醒不会带入共享清单")
            }
            if (droppedMyDayCount > 0) {
                add("${droppedMyDayCount} 项任务的「我的一天」标记不会带入")
            }
            if (droppedHtmlBodyCount > 0) {
                add("${droppedHtmlBodyCount} 项任务的 HTML 备注已转为纯文本")
            }
            if (truncatedBodyCount > 0) {
                add("${truncatedBodyCount} 项任务的备注超过 20,000 个字符，已自动截断")
            }
            if (droppedInvalidLinkCount > 0) {
                add("${droppedInvalidLinkCount} 个非 HTTP(S) 链接或不支持的资源已过滤")
            }
            if (truncatedLinkCount > 0) {
                add("${truncatedLinkCount} 个超出单任务 ${SharedCopyProjection.MAX_LINKED_RESOURCES} 条上限的链接未带入")
            }
            if (truncatedChecklistCount > 0) {
                add("${truncatedChecklistCount} 项任务的超长或超出 ${SharedCopyProjection.MAX_CHECKLIST_ITEMS} 条上限的子步骤已裁剪")
            }
            if (tagsTrimmedCount > 0) {
                add("${tagsTrimmedCount} 条待办的超限标签已按共享规范裁剪或略过")
            }
            if (skippedTitles.isNotEmpty()) {
                add("${skippedTitles.size} 项任务超过 32 KB 单条体积限制，未纳入复制")
            }
        }
}

object SharedInviteTokenParser {
    private val rawTokenRegex = Regex("^[A-Za-z0-9_-]{16,}$")

    fun extractToken(rawInput: String): String? {
        val trimmed = rawInput.trim()
        if (trimmed.isEmpty()) return null

        if (rawTokenRegex.matches(trimmed)) {
            return trimmed
        }

        if (trimmed.startsWith("#")) {
            return extractTokenFromFragment(trimmed)
        }

        if (trimmed.startsWith("/join#") || trimmed.startsWith("/join/#")) {
            val hashIdx = trimmed.indexOf('#')
            return extractTokenFromFragment(trimmed.substring(hashIdx + 1))
        }

        if (trimmed.contains("://")) {
            return extractTokenFromUri(trimmed, allowedWebOrigin = null)
        }

        return null
    }

    fun extractTokenFromUri(
        rawUrl: String,
        allowedWebOrigin: String? = TodoConfig.WEB_ORIGIN,
        callbackScheme: String = TodoConfig.CALLBACK_SCHEME,
    ): String? {
        val uri = runCatching { URI(rawUrl.trim()) }.getOrNull() ?: return null
        val fragment = uri.rawFragment?.takeIf { it.isNotEmpty() } ?: return null
        val scheme = uri.scheme?.lowercase() ?: return null
        when (scheme) {
            "http", "https" -> {
                val path = uri.path.orEmpty()
                if (path != "/join" && path != "/join/") return null
                if (allowedWebOrigin != null) {
                    val allowed = runCatching { URI(allowedWebOrigin.trimEnd('/')) }.getOrNull() ?: return null
                    if (!scheme.equals(allowed.scheme, ignoreCase = true) ||
                        !uri.host.equals(allowed.host, ignoreCase = true) ||
                        effectivePort(uri) != effectivePort(allowed)
                    ) {
                        return null
                    }
                }
            }
            callbackScheme.lowercase() -> {
                if (!uri.host.equals("join", ignoreCase = true)) return null
            }
            else -> return null
        }
        return extractTokenFromFragment(fragment)
    }

    private fun effectivePort(uri: URI): Int {
        if (uri.port != -1) return uri.port
        return when (uri.scheme?.lowercase()) {
            "https" -> 443
            "http" -> 80
            else -> -1
        }
    }

    fun buildInviteShareUrl(token: String, webOrigin: String = TodoConfig.WEB_ORIGIN): String {
        val base = webOrigin.trimEnd('/')
        return "$base/join#token=$token"
    }

    private fun extractTokenFromFragment(fragment: String): String? {
        val cleaned = fragment.removePrefix("#")
        for (pair in cleaned.split('&')) {
            val eq = pair.indexOf('=')
            if (eq <= 0) continue
            val key = pair.substring(0, eq)
            if (key != "token") continue
            val rawVal = pair.substring(eq + 1)
            val decoded = runCatching { URLDecoder.decode(rawVal, "UTF-8") }.getOrDefault(rawVal).trim()
            if (rawTokenRegex.matches(decoded)) {
                return decoded
            }
        }
        return null
    }
}

fun safeSharedHttpUrl(raw: String?): String? {
    val trimmed = raw?.trim()?.takeIf { it.isNotEmpty() } ?: return null
    val uri = runCatching { URI(trimmed) }.getOrNull() ?: return null
    val scheme = uri.scheme?.lowercase() ?: return null
    if (scheme != "http" && scheme != "https") return null
    if (uri.host.isNullOrBlank()) return null
    return uri.toString()
}

object SharedCopyProjection {
    const val MAX_PAYLOAD_BYTES = 32 * 1024
    const val MAX_COPY_TASKS = 50
    const val MAX_CHECKLIST_ITEMS = 100
    const val MAX_LINKED_RESOURCES = 20
    const val MAX_LIST_TITLE_CODE_POINTS = 200
    const val MAX_LINK_DISPLAY_NAME_CODE_POINTS = 256
    const val MAX_BODY_CODE_POINTS = 20_000

    fun prefixCodePoints(raw: String, limit: Int): String {
        if (limit <= 0 || raw.isEmpty()) return ""
        val total = raw.codePointCount(0, raw.length)
        if (total <= limit) return raw
        val endIndex = raw.offsetByCodePoints(0, limit)
        return raw.substring(0, endIndex)
    }

    fun buildSharedCopyTitle(sourceTitle: String, suffix: String = "（共享）"): String {
        val cleanSource = sourceTitle.replace("\u0000", "").trim()
        if (cleanSource.isEmpty()) return ""
        val suffixCount = suffix.codePointCount(0, suffix.length)
        val maxBaseCount = maxOf(1, MAX_LIST_TITLE_CODE_POINTS - suffixCount)
        if (cleanSource.codePointCount(0, cleanSource.length) <= maxBaseCount) {
            return "$cleanSource$suffix"
        }
        val base = prefixCodePoints(cleanSource, maxBaseCount).trimEnd()
        return "$base$suffix"
    }

    fun projectPersonalTasks(
        tasks: List<TodoTaskItem>,
        timeZoneId: String = ZoneId.systemDefault().id,
    ): SharedCopyProjectionResult {
        val batch = tasks.take(MAX_COPY_TASKS)
        val truncatedTaskCount = (tasks.size - batch.size).coerceAtLeast(0)
        val included = mutableListOf<SharedProjectedTask>()
        val skippedTitles = mutableListOf<String>()
        var droppedRecurrenceCount = 0
        var droppedMyDayCount = 0
        var droppedHtmlBodyCount = 0
        var droppedInvalidLinkCount = 0
        var truncatedLinkCount = 0
        var truncatedChecklistCount = 0
        var tagsTrimmedCount = 0
        var truncatedBodyCount = 0
        var droppedAttachmentsCount = 0

        for (task in batch) {
            val v = task.value
            if (v.attachments.isNotEmpty()) {
                droppedAttachmentsCount += 1
            }
            if (v.recurrence != null || v.isReminderOn || v.reminderDateTime != null || v.additionalReminders.isNotEmpty()) {
                droppedRecurrenceCount += 1
            }
            if (v.myDayDate != null) {
                droppedMyDayCount += 1
            }

            val rawTitle = v.title.replace("\u0000", "").trim()
            val safeTitle = if (rawTitle.isEmpty()) "未命名待办" else prefixCodePoints(rawTitle, 512)
            val status = v.status.wireValue
            val importance = when (v.importance) {
                TodoImportance.LOW -> "low"
                TodoImportance.NORMAL -> "normal"
                TodoImportance.HIGH -> "high"
            }

            val bodyValue = v.body?.let { body ->
                val isHtml = body.contentType.equals("html", ignoreCase = true)
                var plain = extractPlainText(body.content, isHtml).replace("\u0000", "").trim()
                if (plain.isEmpty()) {
                    null
                } else {
                    if (isHtml) droppedHtmlBodyCount += 1
                    if (plain.codePointCount(0, plain.length) > MAX_BODY_CODE_POINTS) {
                        plain = prefixCodePoints(plain, MAX_BODY_CODE_POINTS - 1) + "…"
                        truncatedBodyCount += 1
                    }
                    SharedTaskBody(content = plain, contentType = "text")
                }
            }

            val dueValue = v.dueDateTime?.let { rawDue ->
                val cleanDateTime = rawDue.dateTime.replace("\u0000", "").trim()
                if (cleanDateTime.isNotEmpty() && cleanDateTime.length <= 64) {
                    val cleanTz = rawDue.timeZone
                        ?.replace("\u0000", "")
                        ?.trim()
                        ?.takeIf { it.isNotEmpty() }
                        ?.let { prefixCodePoints(it, 100) }
                    SharedTaskDueDate(dateTime = cleanDateTime, timeZone = cleanTz)
                } else {
                    v.dueDateKey?.let { key ->
                        SharedTaskDueDate(dateTime = "${key}T00:00:00", timeZone = timeZoneId)
                    }
                }
            } ?: v.dueDateKey?.let { key ->
                SharedTaskDueDate(dateTime = "${key}T00:00:00", timeZone = timeZoneId)
            }

            val seenChecklistIds = HashSet<String>()
            val checklist = mutableListOf<SharedChecklistItem>()
            var checklistWasTrimmed = false
            for (item in v.checklistItems) {
                val displayName = item.displayName.replace("\u0000", "").trim()
                if (displayName.isEmpty()) continue
                if (checklist.size >= MAX_CHECKLIST_ITEMS) {
                    checklistWasTrimmed = true
                    break
                }
                var cid = (item.id ?: "").replace("\u0000", "").trim()
                if (cid.isEmpty() || !seenChecklistIds.add(cid)) {
                    cid = UUID.randomUUID().toString().lowercase()
                    seenChecklistIds.add(cid)
                }
                checklist.add(
                    SharedChecklistItem(
                        id = cid,
                        displayName = prefixCodePoints(displayName, 512),
                        isChecked = item.isChecked,
                    ),
                )
            }

            val validLinks = mutableListOf<SharedLinkedResource>()
            for (link in v.linkedResources) {
                val safeUrl = safeSharedHttpUrl(link.webUrl)
                if (safeUrl == null) {
                    droppedInvalidLinkCount += 1
                    continue
                }
                if (validLinks.size >= MAX_LINKED_RESOURCES) {
                    truncatedLinkCount += 1
                    continue
                }
                val label = link.displayName
                    ?.replace("\u0000", "")
                    ?.trim()
                    ?.takeIf { it.isNotEmpty() }
                    ?.let { prefixCodePoints(it, MAX_LINK_DISPLAY_NAME_CODE_POINTS) }
                validLinks.add(
                    SharedLinkedResource(
                        id = link.id?.replace("\u0000", ""),
                        webUrl = safeUrl,
                        displayName = label,
                    ),
                )
            }

            val rawTags = TodoTagHelper.readTaskTags(v.tags)
            val projectedTags = TodoTagHelper.normalize(
                raw = rawTags,
                maxItems = TodoTagHelper.MAX_COUNT,
                maxCodePoints = TodoTagHelper.MAX_LENGTH,
            )
            var taskTagsTrimmed = rawTags != projectedTags

            var candidate = SharedTaskValue(
                title = safeTitle,
                status = status,
                importance = importance,
                body = bodyValue,
                dueDateTime = dueValue,
                checklistItems = checklist.takeIf { it.isNotEmpty() },
                linkedResources = validLinks.takeIf { it.isNotEmpty() },
                assigneeUid = null,
                tags = projectedTags.takeIf { it.isNotEmpty() },
            )

            val initialChecklist = candidate.checklistItems
            if (!initialChecklist.isNullOrEmpty() && exceedsPayloadLimit(candidate)) {
                val mutableChecklist = initialChecklist.toMutableList()
                while (mutableChecklist.isNotEmpty() && exceedsPayloadLimit(candidate)) {
                    mutableChecklist.removeAt(mutableChecklist.lastIndex)
                    candidate = candidate.copy(checklistItems = mutableChecklist.takeIf { it.isNotEmpty() })
                }
                checklistWasTrimmed = true
            }
            if (checklistWasTrimmed) {
                truncatedChecklistCount += 1
            }

            if (!candidate.tags.isNullOrEmpty() && exceedsPayloadLimit(candidate)) {
                candidate = candidate.copy(tags = null)
                taskTagsTrimmed = true
            }
            if (taskTagsTrimmed) {
                tagsTrimmedCount += 1
            }

            if (exceedsPayloadLimit(candidate)) {
                skippedTitles.add(safeTitle)
                continue
            }

            included.add(
                SharedProjectedTask(
                    taskId = UUID.randomUUID().toString().lowercase(),
                    mutationId = UUID.randomUUID().toString().lowercase(),
                    value = candidate,
                ),
            )
        }

        return SharedCopyProjectionResult(
            included = included,
            skippedTitles = skippedTitles,
            truncatedTaskCount = truncatedTaskCount,
            droppedRecurrenceCount = droppedRecurrenceCount,
            droppedMyDayCount = droppedMyDayCount,
            droppedHtmlBodyCount = droppedHtmlBodyCount,
            droppedInvalidLinkCount = droppedInvalidLinkCount,
            truncatedLinkCount = truncatedLinkCount,
            truncatedChecklistCount = truncatedChecklistCount,
            tagsTrimmedCount = tagsTrimmedCount,
            truncatedBodyCount = truncatedBodyCount,
            droppedAttachmentsCount = droppedAttachmentsCount,
        )
    }

    fun exceedsPayloadLimit(value: SharedTaskValue): Boolean {
        val json = SharedListJson.encodeTaskValue(value)
        if (json.toString().toByteArray(Charsets.UTF_8).size > MAX_PAYLOAD_BYTES) {
            return true
        }
        return measurePgJsonbTextBytes(json) > MAX_PAYLOAD_BYTES
    }

    /**
     * Mirrors PostgreSQL `jsonb::text` byte length (`": "`, `", "`, keys ordered by byte length then ASCII)
     * so client preflight agrees with `octet_length(p_value::text) <= 32768`.
     */
    fun measurePgJsonbTextBytes(json: JSONObject): Int {
        return pgJsonbFormat(json).toByteArray(Charsets.UTF_8).size
    }

    private fun pgJsonbFormat(any: Any?): String {
        return when (any) {
            null, JSONObject.NULL -> "null"
            is Boolean -> if (any) "true" else "false"
            is Number -> any.toString()
            is String -> JSONObject.quote(any)
            is JSONArray -> buildString {
                append('[')
                for (i in 0 until any.length()) {
                    if (i > 0) append(", ")
                    append(pgJsonbFormat(any.get(i)))
                }
                append(']')
            }
            is JSONObject -> {
                val keys = buildList {
                    val iter = any.keys()
                    while (iter.hasNext()) add(iter.next())
                }.sortedWith(
                    compareBy<String> { it.toByteArray(Charsets.UTF_8).size }.thenBy { it },
                )
                buildString {
                    append('{')
                    keys.forEachIndexed { idx, key ->
                        if (idx > 0) append(", ")
                        append(JSONObject.quote(key))
                        append(": ")
                        append(pgJsonbFormat(any.opt(key)))
                    }
                    append('}')
                }
            }
            else -> JSONObject.quote(any.toString())
        }
    }

    private fun extractPlainText(raw: String, isHtml: Boolean): String {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return ""
        if (!isHtml) return trimmed
        return raw
            .replace(Regex("<br\\s*/?>", RegexOption.IGNORE_CASE), "\n")
            .replace(Regex("</(?:p|div|li|h[1-6]|tr|blockquote)>", RegexOption.IGNORE_CASE), "\n")
            .replace(Regex("<[^>]+>"), "")
            .replace("\r\n", "\n")
            .replace(Regex("\\n{3,}"), "\n\n")
            .trim()
    }
}

object SharedListJson {
    private fun optNullableString(obj: JSONObject, key: String): String? {
        if (obj.isNull(key)) return null
        val value = obj.optString(key, "")
        return value.takeIf { it.isNotEmpty() }
    }

    fun parseMemberPreview(obj: JSONObject): SharedMemberPreview {
        return SharedMemberPreview(
            uid = obj.getString("uid"),
            displayName = optNullableString(obj, "displayName"),
            avatarUrl = optNullableString(obj, "avatarUrl")?.trim()?.takeIf { it.isNotEmpty() },
            role = SharedListRole.fromWire(optNullableString(obj, "role")),
            isAdmin = obj.optBoolean("isAdmin", false),
        )
    }

    private fun parseGroupTagsArray(arr: JSONArray?): List<String> {
        if (arr == null) return emptyList()
        val raw = buildList(arr.length()) {
            for (i in 0 until arr.length()) {
                val item = arr.optString(i, "")
                if (item.isNotBlank()) add(item)
            }
        }
        return TodoTagHelper.normalizeGroupTags(raw)
    }

    fun parseListSummary(obj: JSONObject): SharedListSummary {
        val previewArr = obj.optJSONArray("membersPreview")
        val previews = if (previewArr != null) {
            buildList(previewArr.length()) {
                for (i in 0 until previewArr.length()) {
                    add(parseMemberPreview(previewArr.getJSONObject(i)))
                }
            }
        } else {
            emptyList()
        }
        return SharedListSummary(
            id = obj.getString("id"),
            title = obj.getString("title"),
            ownerUid = obj.getString("ownerUid"),
            role = SharedListRole.fromWire(obj.getString("role")),
            isAdmin = obj.optBoolean("isAdmin", false),
            membershipInstanceId = obj.getString("membershipInstanceId"),
            listRevision = obj.optString("listRevision", "0"),
            allowCollaboratorDelete = obj.optBoolean("allowCollaboratorDelete", false),
            groupTags = parseGroupTagsArray(obj.optJSONArray("groupTags")),
            activeTaskCount = obj.optInt("activeTaskCount", 0),
            completedTaskCount = obj.optInt("completedTaskCount", 0),
            memberCount = obj.optInt("memberCount", 1),
            membersPreview = previews,
            updatedAt = obj.optString("updatedAt", ""),
        )
    }

    fun parseListMember(obj: JSONObject): SharedListMember {
        return SharedListMember(
            uid = obj.getString("uid"),
            displayName = optNullableString(obj, "displayName"),
            avatarUrl = optNullableString(obj, "avatarUrl")?.trim()?.takeIf { it.isNotEmpty() },
            role = optNullableString(obj, "role")?.let { SharedListRole.fromWire(it) },
            isAdmin = obj.optBoolean("isAdmin", false),
            active = obj.optBoolean("active", true),
            joinedAt = optNullableString(obj, "joinedAt"),
        )
    }

    fun parseTaskValue(obj: JSONObject): SharedTaskValue {
        val bodyObj = obj.optJSONObject("body")
        val body = bodyObj?.let {
            SharedTaskBody(
                content = it.optString("content", ""),
                contentType = it.optString("contentType", "text"),
            )
        }
        val dueObj = obj.optJSONObject("dueDateTime")
        val due = dueObj?.let {
            SharedTaskDueDate(
                dateTime = it.optString("dateTime", ""),
                timeZone = optNullableString(it, "timeZone"),
            )
        }
        val clArr = obj.optJSONArray("checklistItems")
        val checklist = if (clArr != null) {
            buildList<SharedChecklistItem>(clArr.length()) {
                for (i in 0 until clArr.length()) {
                    val item = clArr.getJSONObject(i)
                    add(
                        SharedChecklistItem(
                            id = item.getString("id"),
                            displayName = item.optString("displayName", ""),
                            isChecked = item.optBoolean("isChecked", false),
                        ),
                    )
                }
            }
        } else {
            null
        }
        val linkArr = obj.optJSONArray("linkedResources")
        val links = if (linkArr != null) {
            buildList<SharedLinkedResource>(linkArr.length()) {
                for (i in 0 until linkArr.length()) {
                    val item = linkArr.getJSONObject(i)
                    val webUrl = item.optString("webUrl", "")
                    if (webUrl.isNotEmpty()) {
                        add(
                            SharedLinkedResource(
                                id = optNullableString(item, "id"),
                                webUrl = webUrl,
                                displayName = optNullableString(item, "displayName"),
                            ),
                        )
                    }
                }
            }
        } else {
            null
        }

        val tagArr = obj.optJSONArray("tags") ?: obj.optJSONArray("categories")
        val tags = if (tagArr != null) {
            val rawTags = buildList<String>(tagArr.length()) {
                for (i in 0 until tagArr.length()) {
                    val item = tagArr.opt(i)
                    if (item is String) add(item)
                }
            }
            TodoTagHelper.readTaskTags(rawTags).takeIf { it.isNotEmpty() }
        } else {
            null
        }

        return SharedTaskValue(
            title = obj.optString("title", ""),
            status = obj.optString("status", "notStarted"),
            importance = optNullableString(obj, "importance") ?: "normal",
            body = body,
            dueDateTime = due,
            checklistItems = checklist,
            linkedResources = links,
            assigneeUid = optNullableString(obj, "assigneeUid"),
            tags = tags,
        )
    }

    fun encodeTaskValue(value: SharedTaskValue): JSONObject {
        return JSONObject().apply {
            put("title", value.title)
            put("status", value.status)
            put("importance", value.importance)
            value.body?.let { body ->
                put(
                    "body",
                    JSONObject().apply {
                        put("content", body.content)
                        put("contentType", body.contentType)
                    },
                )
            }
            value.dueDateTime?.let { due ->
                put(
                    "dueDateTime",
                    JSONObject().apply {
                        put("dateTime", due.dateTime)
                        due.timeZone?.let { put("timeZone", it) }
                    },
                )
            }
            value.checklistItems?.let { items ->
                put(
                    "checklistItems",
                    JSONArray().apply {
                        for (item in items) {
                            put(
                                JSONObject().apply {
                                    put("id", item.id)
                                    put("displayName", item.displayName)
                                    put("isChecked", item.isChecked)
                                },
                            )
                        }
                    },
                )
            }
            value.linkedResources?.let { links ->
                put(
                    "linkedResources",
                    JSONArray().apply {
                        for (link in links) {
                            put(
                                JSONObject().apply {
                                    link.id?.let { put("id", it) }
                                    put("webUrl", link.webUrl)
                                    link.displayName?.let { put("displayName", it) }
                                },
                            )
                        }
                    },
                )
            }
            put("assigneeUid", value.assigneeUid ?: JSONObject.NULL)
            value.tags?.let { tagList ->
                put("tags", JSONArray(tagList))
            }
        }
    }

    fun parseTaskRecord(obj: JSONObject): SharedTaskRecord {
        val valueObj = if (obj.isNull("value")) null else obj.optJSONObject("value")
        return SharedTaskRecord(
            id = obj.getString("id"),
            version = obj.getInt("version"),
            value = valueObj?.let(::parseTaskValue),
            createdByUid = obj.getString("createdByUid"),
            updatedByUid = obj.getString("updatedByUid"),
            completedByUid = optNullableString(obj, "completedByUid"),
            completedAt = optNullableString(obj, "completedAt"),
            createdAt = obj.optString("createdAt", ""),
            updatedAt = obj.optString("updatedAt", ""),
            deletedAt = optNullableString(obj, "deletedAt"),
            lastActivityAt = optNullableString(obj, "lastActivityAt"),
        )
    }

    fun parseSnapshot(obj: JSONObject): SharedListSnapshot {
        val listObj = obj.getJSONObject("list")
        val header = SharedListHeader(
            id = listObj.getString("id"),
            title = listObj.getString("title"),
            ownerUid = listObj.getString("ownerUid"),
            role = SharedListRole.fromWire(listObj.getString("role")),
            isAdmin = listObj.optBoolean("isAdmin", false),
            membershipInstanceId = listObj.getString("membershipInstanceId"),
            listRevision = listObj.optString("listRevision", "0"),
            allowCollaboratorDelete = listObj.optBoolean("allowCollaboratorDelete", false),
            groupTags = parseGroupTagsArray(listObj.optJSONArray("groupTags")),
            updatedAt = listObj.optString("updatedAt", ""),
        )
        val membersArr = obj.optJSONArray("members") ?: JSONArray()
        val members = buildList(membersArr.length()) {
            for (i in 0 until membersArr.length()) {
                add(parseListMember(membersArr.getJSONObject(i)))
            }
        }
        val tasksArr = obj.optJSONArray("tasks") ?: JSONArray()
        val tasks = buildList(tasksArr.length()) {
            for (i in 0 until tasksArr.length()) {
                add(parseTaskRecord(tasksArr.getJSONObject(i)))
            }
        }
        return SharedListSnapshot(list = header, members = members, tasks = tasks)
    }

    fun parseInviteSummary(obj: JSONObject): SharedInviteSummary {
        return SharedInviteSummary(
            id = obj.getString("id"),
            expiresAt = obj.getString("expiresAt"),
            maxUses = obj.getInt("maxUses"),
            useCount = obj.getInt("useCount"),
            createdAt = obj.getString("createdAt"),
        )
    }

    fun parseInvitePreview(obj: JSONObject): SharedInvitePreview {
        return SharedInvitePreview(
            listId = obj.getString("listId"),
            listTitle = obj.getString("listTitle"),
            ownerDisplayName = optNullableString(obj, "ownerDisplayName"),
            ownerAvatarUrl = optNullableString(obj, "ownerAvatarUrl")?.trim()?.takeIf { it.isNotEmpty() },
            memberCount = obj.getInt("memberCount"),
            maxMembers = obj.getInt("maxMembers"),
            alreadyMember = obj.optBoolean("alreadyMember", false),
            expiresAt = obj.getString("expiresAt"),
        )
    }
}

object SharedPresentationFormatter {
    fun parseIsoInstant(iso: String): Instant? {
        val trimmed = iso.trim()
        if (trimmed.isEmpty()) return null
        return runCatching { Instant.parse(trimmed) }.getOrNull()
            ?: runCatching { OffsetDateTime.parse(trimmed).toInstant() }.getOrNull()
    }

    fun formatExpiryShort(
        iso: String,
        now: Instant = Instant.now(),
        zoneId: ZoneId = ZoneId.systemDefault(),
    ): String {
        val instant = parseIsoInstant(iso) ?: return iso
        val nowZoned = now.atZone(zoneId)
        val target = instant.atZone(zoneId)
        return if (target.year == nowZoned.year) {
            String.format("%d月%d日 %02d:%02d", target.monthValue, target.dayOfMonth, target.hour, target.minute)
        } else {
            String.format("%d年%d月%d日 %02d:%02d", target.year, target.monthValue, target.dayOfMonth, target.hour, target.minute)
        }
    }

    fun formatExpiryDetail(
        iso: String,
        now: Instant = Instant.now(),
        zoneId: ZoneId = ZoneId.systemDefault(),
    ): String {
        val instant = parseIsoInstant(iso) ?: return iso
        val seconds = instant.epochSecond - now.epochSecond
        if (seconds <= 0L) {
            return "已过期"
        }
        if (seconds < 3600L) {
            return "即将过期（不足 1 小时）"
        }
        val shortDate = formatExpiryShort(iso, now = now, zoneId = zoneId)
        if (seconds < 86400L) {
            val hours = maxOf(1L, ceil(seconds / 3600.0).toLong())
            return "剩余 $hours 小时 · $shortDate 到期"
        }
        val days = maxOf(1L, ceil(seconds / 86400.0).toLong())
        return "剩余 $days 天 · $shortDate 到期"
    }

    fun compactInviteUrl(url: String): String {
        var stripped = url.trim()
        if (stripped.startsWith("https://")) {
            stripped = stripped.removePrefix("https://")
        } else if (stripped.startsWith("http://")) {
            stripped = stripped.removePrefix("http://")
        }
        val marker = "#token="
        val idx = stripped.indexOf(marker)
        if (idx < 0) return stripped
        val prefixPart = stripped.substring(0, idx + marker.length)
        val tokenPart = stripped.substring(idx + marker.length)
        if (tokenPart.length <= 10) return stripped
        return "${prefixPart}${tokenPart.take(4)}…${tokenPart.takeLast(4)}"
    }

    fun avatarInitial(displayName: String?, uid: String): String {
        val trimmedName = displayName?.trim().orEmpty()
        if (trimmedName.isNotEmpty()) {
            val firstCp = trimmedName.codePointAt(0)
            return String(Character.toChars(firstCp)).uppercase()
        }
        val trimmedUid = uid.trim()
        if (trimmedUid.isNotEmpty()) {
            val firstCp = trimmedUid.codePointAt(0)
            return String(Character.toChars(firstCp)).uppercase()
        }
        return "协"
    }

    fun avatarToneIndex(uid: String, displayName: String?): Int {
        val trimmedUid = uid.trim()
        val trimmedName = displayName?.trim().orEmpty()
        val seed = when {
            trimmedUid.isNotEmpty() -> trimmedUid
            trimmedName.isNotEmpty() -> trimmedName
            else -> "default"
        }
        var hash = 0u
        for (i in 0 until seed.length) {
            hash = hash * 31u + seed[i].code.toUInt()
        }
        return (hash % 6u).toInt()
    }
}
