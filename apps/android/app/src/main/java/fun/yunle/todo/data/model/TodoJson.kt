package `fun`.yunle.todo.data.model

import org.json.JSONArray
import org.json.JSONObject
import java.math.BigDecimal
import java.time.Instant

/**
 * Lossless JSON codec for `/v1/todos` wire payloads.
 * Preserves unknown fields (e.g. `checklistItems`, `linkedResources`, `recurrence`, `group`) across round-trips.
 */
object TodoJson {
    const val MAX_MUTATION_JSONB_BYTES = 65_536
    const val MAX_TASK_PAYLOAD_BYTES = MAX_MUTATION_JSONB_BYTES

    private val HTML_BR_REGEX = Regex("<br\\s*/?>", RegexOption.IGNORE_CASE)
    private val HTML_BLOCK_BREAK_REGEX = Regex("</(?:p|div|li|h[1-6]|tr|blockquote)>", RegexOption.IGNORE_CASE)
    private val HTML_TAG_REGEX = Regex("<[^>]+>")
    private val MULTI_NEWLINE_REGEX = Regex("\\n{3,}")

    /**
     * Exact byte length of PostgreSQL `record_value::text` (`jsonb::text` with `": "` and `", "`,
     * without escaping `/`). Used by all `/v1/todos/mutations` size guards.
     */
    fun estimatePgJsonbTextBytes(json: String): Int =
        estimateValueBytes(JSONObject(json))

    fun fitsMutationPayloadLimit(json: String): Boolean =
        runCatching { estimatePgJsonbTextBytes(json) <= MAX_MUTATION_JSONB_BYTES }.getOrDefault(false)

    fun fitsTaskPayloadLimit(json: String): Boolean = fitsMutationPayloadLimit(json)

    private fun estimateValueBytes(value: Any?): Int = when (value) {
        null, JSONObject.NULL -> 4
        is JSONObject -> {
            var total = 2
            var first = true
            val keys = value.keys()
            while (keys.hasNext()) {
                val key = keys.next()
                if (!first) total += 2
                first = false
                total += pgJsonStringBytes(key) + 2 + estimateValueBytes(value.opt(key))
            }
            total
        }
        is JSONArray -> {
            var total = 2
            val len = value.length()
            for (i in 0 until len) {
                if (i > 0) total += 2
                total += estimateValueBytes(value.opt(i))
            }
            total
        }
        is String -> pgJsonStringBytes(value)
        is Boolean -> if (value) 4 else 5
        is Number -> JSONObject.numberToString(value).toByteArray(Charsets.UTF_8).size
        else -> pgJsonStringBytes(value.toString())
    }

    private fun pgJsonStringBytes(s: String): Int {
        var bytes = 2
        var i = 0
        while (i < s.length) {
            val cp = s.codePointAt(i)
            val charCount = Character.charCount(cp)
            bytes += when {
                cp == '"'.code || cp == '\\'.code ||
                    cp == '\b'.code || cp == '\u000C'.code ||
                    cp == '\n'.code || cp == '\r'.code || cp == '\t'.code -> 2
                cp < 0x20 -> 6
                cp < 0x80 -> 1
                cp < 0x800 -> 2
                cp < 0x10000 -> 3
                else -> 4
            }
            i += charCount
        }
        return bytes
    }

    fun parseListValue(rawJson: String): TodoListValue {
        val obj = JSONObject(rawJson)
        val groupObj = obj.optJSONObject("group")
        return TodoListValue(
            title = obj.optString("title", ""),
            groupId = groupObj?.optString("id")?.takeIf { it.trim().isNotEmpty() },
            groupName = groupObj?.optString("name")?.takeIf { it.trim().isNotEmpty() },
            rawJson = rawJson,
        )
    }

    fun parseTaskValue(rawJson: String): TodoTaskValue {
        val obj = JSONObject(rawJson)
        val body = parseBody(obj.opt("body"))
        val reminderDateTime = parseDateTime(obj.optJSONObject("reminderDateTime"))
        val additionalReminders = parseAdditionalReminders(obj.optJSONArray("additionalReminders"))
        val isReminderOn = if (obj.has("isReminderOn") && !obj.isNull("isReminderOn")) {
            obj.optBoolean("isReminderOn", false)
        } else {
            reminderDateTime != null || additionalReminders.isNotEmpty()
        }
        val checklistItems = parseChecklistItems(obj.optJSONArray("checklistItems"))
        val linkedResources = parseLinkedResources(obj.optJSONArray("linkedResources"))
        val attachments = parseAttachments(obj.optJSONArray("attachments"))
        val sortOrder = (obj.opt("sortOrder") as? Number)?.toDouble()?.takeIf { it.isFinite() }
        val tags = (obj.optJSONArray("tags") ?: obj.optJSONArray("categories"))?.let { arr ->
            buildList(arr.length()) {
                for (i in 0 until arr.length()) {
                    val str = arr.optString(i, "").takeIf { !arr.isNull(i) }
                    if (str != null) add(str)
                }
            }
        }.orEmpty()
        return TodoTaskValue(
            title = obj.optString("title", ""),
            status = TodoStatus.fromWire(obj.optString("status", "")),
            listId = obj.optString("listId", "").takeIf { it.isNotBlank() },
            importance = TodoImportance.fromWire(obj.optString("importance", "")),
            body = body,
            dueDateTime = parseDateTime(obj.optJSONObject("dueDateTime")),
            completedDateTime = parseDateTime(obj.optJSONObject("completedDateTime")),
            reminderDateTime = reminderDateTime,
            isReminderOn = isReminderOn,
            additionalReminders = additionalReminders,
            recurrence = parseRecurrence(obj.optJSONObject("recurrence")),
            myDayDate = obj.optString("myDayDate", "").trim().takeIf { it.isNotEmpty() },
            tags = tags,
            checklistItems = checklistItems,
            linkedResources = linkedResources,
            attachments = attachments,
            sortOrder = sortOrder,
            rawJson = rawJson,
        )
    }

    fun buildListJson(
        title: String,
        existingRawJson: String? = null,
        group: OptionalPatch<TodoListGroupRef?> = OptionalPatch.Unchanged,
    ): String {
        val out = JSONObject()
        out.put("title", title.trim())
        val resolvedGroup = when (group) {
            is OptionalPatch.Set -> group.value?.let { ref ->
                val name = ref.name.trim()
                if (ref.id.trim().isNotEmpty() && name.isNotEmpty()) TodoListGroupRef(id = ref.id, name = name) else null
            }
            OptionalPatch.Unchanged -> existingRawJson?.let { raw ->
                runCatching { JSONObject(raw).optJSONObject("group") }.getOrNull()?.let { g ->
                    val id = g.optString("id", "")
                    val name = g.optString("name", "")
                    if (id.trim().isNotEmpty() && name.trim().isNotEmpty()) TodoListGroupRef(id = id, name = name) else null
                }
            }
        }
        if (resolvedGroup != null) {
            out.put(
                "group",
                JSONObject().apply {
                    put("id", resolvedGroup.id)
                    put("name", resolvedGroup.name)
                },
            )
        }
        return out.toString()
    }

    fun buildNewTaskJson(
        title: String,
        listId: String? = null,
        importance: TodoImportance = TodoImportance.NORMAL,
        dueDateKey: String? = null,
        reminderDateTime: TodoDateTime? = null,
        isReminderOn: Boolean = false,
        additionalReminders: List<TodoReminderEntry> = emptyList(),
        recurrence: TodoRecurrence? = null,
        myDayDate: String? = null,
        tags: List<String> = emptyList(),
        noteText: String? = null,
    ): String {
        val obj = JSONObject()
        obj.put("title", title.trim())
        obj.put("status", TodoStatus.NOT_STARTED.wireValue)
        if (!listId.isNullOrBlank()) {
            obj.put("listId", listId)
        }
        if (importance != TodoImportance.NORMAL) {
            obj.put("importance", importance.wireValue)
        }
        if (!dueDateKey.isNullOrBlank()) {
            obj.put("dueDateTime", encodeDueDate(dueDateKey))
        }
        if (isReminderOn && (reminderDateTime != null || additionalReminders.isNotEmpty())) {
            val inputs = buildList {
                if (reminderDateTime != null) {
                    add(TodoReminderEntry(TodoReminderEntry.PRIMARY_ID, reminderDateTime.dateTime, reminderDateTime.timeZone))
                }
                addAll(additionalReminders)
            }
            val normalized = TodoReminderNormalizer.normalize(inputs)
            if (normalized.isReminderOn && normalized.primary != null) {
                obj.put("isReminderOn", true)
                obj.put("reminderDateTime", encodeDateTime(normalized.primary))
                if (normalized.additional.isNotEmpty()) {
                    obj.put("additionalReminders", encodeAdditionalReminders(normalized.additional))
                }
            }
        }
        if (recurrence != null) {
            runCatching { JSONObject(recurrence.rawJson) }.getOrNull()?.let {
                obj.put("recurrence", it)
            }
        }
        val trimmedMyDay = myDayDate?.trim().orEmpty()
        if (trimmedMyDay.isNotEmpty()) {
            obj.put("myDayDate", trimmedMyDay)
        }
        val normalizedTags = TodoTagHelper.readTaskTags(tags)
        if (normalizedTags.isNotEmpty()) {
            obj.put("tags", JSONArray(normalizedTags))
        }
        val trimmedNote = noteText?.trim().orEmpty()
        if (trimmedNote.isNotEmpty()) {
            obj.put("body", encodeTextBody(trimmedNote))
        }
        return obj.toString()
    }

    /**
     * Merge partial updates into an existing `TodoTaskValue` JSON payload while preserving unknown keys.
     */
    fun updateTaskJson(
        existingRawJson: String,
        title: String? = null,
        status: TodoStatus? = null,
        listId: OptionalPatch<String?> = OptionalPatch.Unchanged,
        importance: TodoImportance? = null,
        dueDateKey: OptionalPatch<String?> = OptionalPatch.Unchanged,
        reminderDateTime: OptionalPatch<TodoDateTime?> = OptionalPatch.Unchanged,
        isReminderOn: OptionalPatch<Boolean> = OptionalPatch.Unchanged,
        additionalReminders: OptionalPatch<List<TodoReminderEntry>> = OptionalPatch.Unchanged,
        reminders: OptionalPatch<List<TodoReminderEntry>> = OptionalPatch.Unchanged,
        recurrence: OptionalPatch<TodoRecurrence?> = OptionalPatch.Unchanged,
        myDayDate: OptionalPatch<String?> = OptionalPatch.Unchanged,
        tags: OptionalPatch<List<String>> = OptionalPatch.Unchanged,
        noteText: OptionalPatch<String?> = OptionalPatch.Unchanged,
        checklistItems: OptionalPatch<List<TodoChecklistItem>> = OptionalPatch.Unchanged,
        sortOrder: OptionalPatch<Double?> = OptionalPatch.Unchanged,
        nowIso: String = Instant.now().toString(),
    ): String {
        val obj = JSONObject(existingRawJson)

        if (title != null) {
            obj.put("title", title.trim())
        }

        if (status != null) {
            obj.put("status", status.wireValue)
            if (status == TodoStatus.COMPLETED) {
                if (obj.optJSONObject("completedDateTime") == null) {
                    obj.put(
                        "completedDateTime",
                        JSONObject().apply {
                            put("dateTime", nowIso)
                            put("timeZone", "UTC")
                        },
                    )
                }
            } else {
                obj.remove("completedDateTime")
            }
        }

        when (listId) {
            is OptionalPatch.Set -> {
                if (listId.value.isNullOrBlank()) {
                    obj.remove("listId")
                } else {
                    obj.put("listId", listId.value)
                }
            }
            OptionalPatch.Unchanged -> Unit
        }

        if (importance != null) {
            obj.put("importance", importance.wireValue)
        }

        when (dueDateKey) {
            is OptionalPatch.Set -> {
                if (dueDateKey.value.isNullOrBlank()) {
                    obj.remove("dueDateTime")
                } else {
                    obj.put("dueDateTime", encodeDueDate(dueDateKey.value))
                }
            }
            OptionalPatch.Unchanged -> Unit
        }

        when (reminders) {
            is OptionalPatch.Set -> {
                val normalized = TodoReminderNormalizer.normalize(reminders.value)
                if (normalized.isReminderOn && normalized.primary != null) {
                    obj.put("isReminderOn", true)
                    obj.put("reminderDateTime", encodeDateTime(normalized.primary))
                    if (normalized.additional.isNotEmpty()) {
                        obj.put("additionalReminders", encodeAdditionalReminders(normalized.additional))
                    } else {
                        obj.remove("additionalReminders")
                    }
                } else {
                    obj.remove("isReminderOn")
                    obj.remove("reminderDateTime")
                    obj.remove("additionalReminders")
                }
            }
            OptionalPatch.Unchanged -> {
                when (reminderDateTime) {
                    is OptionalPatch.Set -> {
                        val dt = reminderDateTime.value
                        if (dt == null) {
                            obj.remove("reminderDateTime")
                        } else {
                            obj.put("reminderDateTime", encodeDateTime(dt))
                        }
                    }
                    OptionalPatch.Unchanged -> Unit
                }

                when (additionalReminders) {
                    is OptionalPatch.Set -> {
                        if (additionalReminders.value.isNotEmpty()) {
                            obj.put("additionalReminders", encodeAdditionalReminders(additionalReminders.value))
                        } else {
                            obj.remove("additionalReminders")
                        }
                    }
                    OptionalPatch.Unchanged -> Unit
                }

                when (isReminderOn) {
                    is OptionalPatch.Set -> {
                        if (isReminderOn.value) {
                            obj.put("isReminderOn", true)
                        } else {
                            obj.remove("isReminderOn")
                            obj.remove("reminderDateTime")
                            obj.remove("additionalReminders")
                        }
                    }
                    OptionalPatch.Unchanged -> Unit
                }
            }
        }

        when (recurrence) {
            is OptionalPatch.Set -> {
                val rec = recurrence.value
                if (rec == null) {
                    obj.remove("recurrence")
                } else {
                    val recObj = runCatching { JSONObject(rec.rawJson) }.getOrNull()
                    if (recObj != null) {
                        obj.put("recurrence", recObj)
                    } else {
                        obj.remove("recurrence")
                    }
                }
            }
            OptionalPatch.Unchanged -> Unit
        }

        when (myDayDate) {
            is OptionalPatch.Set -> {
                val value = myDayDate.value?.trim().orEmpty()
                if (value.isEmpty()) {
                    obj.remove("myDayDate")
                } else {
                    obj.put("myDayDate", value)
                }
            }
            OptionalPatch.Unchanged -> Unit
        }

        when (tags) {
            is OptionalPatch.Set -> {
                val normalized = TodoTagHelper.readTaskTags(tags.value)
                if (normalized.isEmpty()) {
                    obj.remove("tags")
                } else {
                    obj.put("tags", JSONArray(normalized))
                }
            }
            OptionalPatch.Unchanged -> {
                if (!obj.has("tags") || obj.isNull("tags")) {
                    obj.optJSONArray("categories")?.let { legacyArr ->
                        val rawLegacy = buildList<String>(legacyArr.length()) {
                            for (i in 0 until legacyArr.length()) {
                                val str = legacyArr.optString(i, "").takeIf { !legacyArr.isNull(i) }
                                if (str != null) add(str)
                            }
                        }
                        val normalized = TodoTagHelper.readTaskTags(rawLegacy)
                        if (normalized.isNotEmpty()) {
                            obj.put("tags", JSONArray(normalized))
                        }
                    }
                }
            }
        }
        obj.remove("categories")

        when (noteText) {
            is OptionalPatch.Set -> {
                val trimmed = noteText.value?.trim().orEmpty()
                if (trimmed.isEmpty()) {
                    obj.remove("body")
                } else {
                    obj.put("body", encodeTextBody(noteText.value ?: trimmed))
                }
            }
            OptionalPatch.Unchanged -> Unit
        }

        when (checklistItems) {
            is OptionalPatch.Set -> {
                val existingArr = obj.optJSONArray("checklistItems")
                val existingById = linkedMapOf<String, JSONObject>()
                val preservedHidden = mutableListOf<Any>()
                if (existingArr != null) {
                    for (i in 0 until existingArr.length()) {
                        val el = existingArr.opt(i)
                        if (el !is JSONObject) {
                            if (el != null && el != JSONObject.NULL) {
                                preservedHidden.add(el)
                            }
                            continue
                        }
                        val existingDisplayName = el.optString("displayName", "").trim()
                        if (existingDisplayName.isEmpty()) {
                            preservedHidden.add(el)
                            continue
                        }
                        val existingId = el.optString("id", "").takeIf { it.trim().isNotEmpty() }
                        if (existingId != null && !existingById.containsKey(existingId)) {
                            existingById[existingId] = el
                        }
                    }
                }

                val arr = JSONArray()
                for (item in checklistItems.value) {
                    val name = item.displayName.trim()
                    if (name.isEmpty()) continue
                    val exactId = item.id?.takeIf { it.trim().isNotEmpty() }
                    val itemObj = item.rawJson?.let { raw -> runCatching { JSONObject(raw) }.getOrNull() }
                        ?: exactId?.let { id -> existingById[id]?.let { existing -> JSONObject(existing.toString()) } }
                        ?: JSONObject()
                    if (exactId != null) {
                        itemObj.put("id", exactId)
                    }
                    itemObj.put("displayName", name)
                    itemObj.put("isChecked", item.isChecked)
                    arr.put(itemObj)
                }
                for (hidden in preservedHidden) {
                    arr.put(hidden)
                }

                if (arr.length() == 0) {
                    obj.remove("checklistItems")
                } else {
                    obj.put("checklistItems", arr)
                }
            }
            OptionalPatch.Unchanged -> Unit
        }

        when (sortOrder) {
            is OptionalPatch.Set -> {
                val nextOrder = sortOrder.value
                if (nextOrder != null && nextOrder.isFinite()) {
                    obj.put("sortOrder", nextOrder)
                } else {
                    obj.remove("sortOrder")
                }
            }
            OptionalPatch.Unchanged -> Unit
        }

        return obj.toString()
    }

    fun extractPlainTextNote(body: TodoBody?): String {
        if (body == null || body.content.isBlank()) return ""
        if (!body.contentType.equals("html", ignoreCase = true)) {
            return body.content.trim()
        }
        val normalized = body.content
            .replace(HTML_BR_REGEX, "\n")
            .replace(HTML_BLOCK_BREAK_REGEX, "\n")
            .replace(HTML_TAG_REGEX, "")
            .replace("\r\n", "\n")
            .replace(MULTI_NEWLINE_REGEX, "\n\n")
        return normalized.trim()
    }

    internal fun jsonValuesEqual(a: Any?, b: Any?): Boolean {
        val aNull = a == null || a == JSONObject.NULL
        val bNull = b == null || b == JSONObject.NULL
        if (aNull || bNull) return aNull && bNull
        return when {
            a is JSONObject && b is JSONObject -> {
                if (a.length() != b.length()) return false
                val keys = a.keys()
                while (keys.hasNext()) {
                    val key = keys.next()
                    if (!b.has(key) || !jsonValuesEqual(a.opt(key), b.opt(key))) {
                        return false
                    }
                }
                true
            }
            a is JSONArray && b is JSONArray -> {
                if (a.length() != b.length()) return false
                for (i in 0 until a.length()) {
                    if (!jsonValuesEqual(a.opt(i), b.opt(i))) return false
                }
                true
            }
            a is Number && b is Number -> runCatching {
                BigDecimal(a.toString()).compareTo(BigDecimal(b.toString())) == 0
            }.getOrElse { a == b }
            else -> a == b
        }
    }

    internal fun laterTimestamp(first: String, second: String): String {
        val a = CompletedCleanupTimestampHelper.parseEpochMillis(first) ?: return second
        val b = CompletedCleanupTimestampHelper.parseEpochMillis(second) ?: return first
        return if (a > b) first else second
    }

    // Project just content fields. A change to tags, list or dates must not
    // bump the activity time when an offline edit is written to SQLite.
    private fun activityFields(raw: String): JSONArray {
        val task = JSONObject(raw)
        val body = task.optJSONObject("body")
        return JSONArray()
            .put(task.opt("title"))
            .put(task.opt("status"))
            .put(task.opt("importance") as? String ?: "normal")
            .put(body?.opt("contentType") as? String ?: "text")
            .put(body?.opt("content") as? String ?: task.opt("body") as? String ?: "")
            .put(task.optJSONArray("checklistItems") ?: JSONArray())
            .put(task.optJSONArray("linkedResources") ?: JSONArray())
            .put(task.optJSONArray("attachments") ?: JSONArray())
    }

    fun nextActivityAt(previous: TodoRecord?, valueJson: String?, now: String): String? {
        if (previous?.kind != TodoRecordKind.TASK || previous.valueJson == null || valueJson == null) return null
        val unchanged = try {
            jsonValuesEqual(activityFields(previous.valueJson), activityFields(valueJson))
        } catch (_: org.json.JSONException) {
            false
        }
        return if (unchanged) previous.lastActivityAt ?: previous.updatedAt else now
    }

    fun parseRecord(obj: JSONObject): TodoRecord {
        val valueRaw = obj.opt("value")
        val valueJson = when {
            valueRaw == null || valueRaw == JSONObject.NULL -> null
            valueRaw is JSONObject -> valueRaw.toString()
            else -> valueRaw.toString()
        }
        val createdRaw = obj.opt("createdAt")
        val createdAt = if (createdRaw == null || createdRaw == JSONObject.NULL) null else createdRaw.toString()
        val deletedRaw = obj.opt("deletedAt")
        val deletedAt = if (deletedRaw == null || deletedRaw == JSONObject.NULL) null else deletedRaw.toString()
        return TodoRecord(
            id = obj.getString("id").lowercase(),
            kind = TodoRecordKind.fromWire(obj.getString("kind")),
            version = obj.getInt("version"),
            valueJson = valueJson,
            createdAt = createdAt,
            updatedAt = obj.getString("updatedAt"),
            lastActivityAt = obj.opt("lastActivityAt") as? String,
            deletedAt = deletedAt,
        )
    }

    fun recordToJson(record: TodoRecord): JSONObject = JSONObject().apply {
        put("id", record.id)
        put("kind", record.kind.wireValue)
        put("version", record.version)
        val valueObj = record.valueJson?.let { JSONObject(it) }
        if (valueObj != null && record.kind == TodoRecordKind.TASK && valueObj.has("categories")) {
            if (!valueObj.has("tags") || valueObj.isNull("tags")) {
                valueObj.optJSONArray("categories")?.let { legacyArr ->
                    val rawLegacy = buildList<String>(legacyArr.length()) {
                        for (i in 0 until legacyArr.length()) {
                            val str = legacyArr.optString(i, "").takeIf { !legacyArr.isNull(i) }
                            if (str != null) add(str)
                        }
                    }
                    val normalized = TodoTagHelper.readTaskTags(rawLegacy)
                    if (normalized.isNotEmpty()) {
                        valueObj.put("tags", JSONArray(normalized))
                    }
                }
            }
            valueObj.remove("categories")
        }
        put("value", valueObj ?: JSONObject.NULL)
        put("createdAt", record.createdAt ?: JSONObject.NULL)
        put("updatedAt", record.updatedAt)
        record.lastActivityAt?.let { put("lastActivityAt", it) }
        put("deletedAt", record.deletedAt ?: JSONObject.NULL)
    }

    private fun parseDateTime(obj: JSONObject?): TodoDateTime? {
        if (obj == null) return null
        val dt = obj.optString("dateTime", "").takeIf { it.isNotBlank() } ?: return null
        val tz = obj.optString("timeZone", "").takeIf { it.isNotBlank() }
        return TodoDateTime(dateTime = dt, timeZone = tz)
    }

    private fun parseBody(raw: Any?): TodoBody? {
        return when (raw) {
            is JSONObject -> {
                val content = raw.optString("content", "")
                val contentType = raw.optString("contentType", "text")
                TodoBody(content = content, contentType = contentType)
            }
            is String -> {
                val type = if (raw.contains('<') && raw.contains('>')) "html" else "text"
                TodoBody(content = raw, contentType = type)
            }
            else -> null
        }
    }

    private fun parseChecklistItems(arr: JSONArray?): List<TodoChecklistItem> {
        if (arr == null || arr.length() == 0) return emptyList()
        return buildList(arr.length()) {
            for (i in 0 until arr.length()) {
                val obj = arr.optJSONObject(i) ?: continue
                val displayName = obj.optString("displayName", "").trim()
                if (displayName.isEmpty()) continue
                add(
                    TodoChecklistItem(
                        id = obj.optString("id", "").takeIf { it.trim().isNotEmpty() },
                        displayName = displayName,
                        isChecked = obj.optBoolean("isChecked", false),
                        rawJson = obj.toString(),
                    ),
                )
            }
        }
    }

    private fun parseLinkedResources(arr: JSONArray?): List<TodoLinkedResource> {
        if (arr == null || arr.length() == 0) return emptyList()
        return buildList(arr.length()) {
            for (i in 0 until arr.length()) {
                val obj = arr.optJSONObject(i) ?: continue
                add(
                    TodoLinkedResource(
                        id = obj.optString("id", "").takeIf { it.isNotBlank() },
                        webUrl = obj.optString("webUrl", "").takeIf { it.isNotBlank() },
                        applicationName = obj.optString("applicationName", "").takeIf { it.isNotBlank() },
                        displayName = obj.optString("displayName", "").takeIf { it.isNotBlank() },
                        externalId = obj.optString("externalId", "").takeIf { it.isNotBlank() },
                    ),
                )
            }
        }
    }

    private fun encodeDateTime(dt: TodoDateTime): JSONObject = JSONObject().apply {
        put("dateTime", dt.dateTime)
        put("timeZone", dt.timeZone?.takeIf { it.isNotBlank() } ?: "UTC")
    }

    fun parseAttachments(arr: JSONArray?): List<TodoCloudAttachment> {
        if (arr == null || arr.length() == 0) return emptyList()
        return buildList(arr.length()) {
            for (i in 0 until arr.length()) {
                val obj = arr.optJSONObject(i) ?: continue
                val id = obj.optString("id", "").trim().takeIf { it.isNotEmpty() } ?: continue
                val name = obj.optString("name", "").trim().takeIf { it.isNotEmpty() } ?: continue
                val contentType = obj.optString("contentType", "").trim().takeIf { it.isNotEmpty() } ?: continue
                val sha256 = obj.optString("sha256", "").trim().takeIf { it.isNotEmpty() } ?: continue
                val size = (obj.opt("size") as? Number)?.toLong() ?: continue
                add(
                    TodoCloudAttachment(
                        id = id,
                        name = name,
                        contentType = contentType,
                        size = size,
                        sha256 = sha256,
                        width = (obj.opt("width") as? Number)?.toInt(),
                        height = (obj.opt("height") as? Number)?.toInt(),
                        createdAt = obj.optString("createdAt", "").trim().takeIf { it.isNotEmpty() },
                    ),
                )
            }
        }
    }

    private fun parseAdditionalReminders(arr: JSONArray?): List<TodoReminderEntry> {
        if (arr == null || arr.length() == 0) return emptyList()
        val seenIds = mutableSetOf<String>()
        val result = ArrayList<TodoReminderEntry>()
        for (i in 0 until arr.length()) {
            val obj = arr.optJSONObject(i) ?: continue
            val rawId = obj.optString("id", "").trim()
            if (rawId.isEmpty() || rawId.equals(TodoReminderEntry.PRIMARY_ID, ignoreCase = true) || rawId in seenIds) continue
            val dt = obj.optString("dateTime", "").trim()
            if (dt.isEmpty()) continue
            seenIds.add(rawId)
            val tz = if (obj.isNull("timeZone")) null else obj.optString("timeZone", "").trim().takeIf { it.isNotEmpty() }
            result.add(TodoReminderEntry(id = rawId, dateTime = dt, timeZone = tz))
            if (result.size >= TodoReminderEntry.MAX_PER_TASK - 1) break
        }
        return result
    }

    private fun encodeAdditionalReminders(entries: List<TodoReminderEntry>): JSONArray = JSONArray().apply {
        for (entry in entries) {
            put(
                JSONObject().apply {
                    put("id", entry.id)
                    put("dateTime", entry.dateTime)
                    if (!entry.timeZone.isNullOrBlank()) {
                        put("timeZone", entry.timeZone.trim())
                    }
                },
            )
        }
    }

    private fun parseRecurrence(obj: JSONObject?): TodoRecurrence? {
        if (obj == null) return null
        val patternObj = obj.optJSONObject("pattern") ?: return null
        val type = patternObj.optString("type", "").trim()
        if (type.isEmpty()) return null
        val interval = ((patternObj.opt("interval") as? Number)?.toInt() ?: 1).coerceIn(1, 10_000)
        val daysArr = patternObj.optJSONArray("daysOfWeek")
        val daysOfWeek = if (daysArr != null) {
            buildList(daysArr.length()) {
                for (i in 0 until daysArr.length()) {
                    val day = (daysArr.opt(i) as? String)?.trim()
                    if (!day.isNullOrEmpty()) add(day)
                }
            }
        } else {
            emptyList()
        }
        val dayOfMonth = (patternObj.opt("dayOfMonth") as? Number)?.toInt()
        val month = (patternObj.opt("month") as? Number)?.toInt()
        val index = patternObj.optString("index", "").trim().takeIf { it.isNotEmpty() }
        val firstDayOfWeek = patternObj.optString("firstDayOfWeek", "").trim().takeIf { it.isNotEmpty() }

        val rangeObj = obj.optJSONObject("range")
        val range = if (rangeObj != null) {
            val rangeType = rangeObj.optString("type", "").trim()
            if (rangeType.isNotEmpty()) {
                TodoRecurrenceRange(
                    type = rangeType,
                    startDate = rangeObj.optString("startDate", "").trim().takeIf { it.isNotEmpty() },
                    endDate = rangeObj.optString("endDate", "").trim().takeIf { it.isNotEmpty() },
                    numberOfOccurrences = (rangeObj.opt("numberOfOccurrences") as? Number)?.toInt(),
                )
            } else {
                null
            }
        } else {
            null
        }

        return TodoRecurrence(
            pattern = TodoRecurrencePattern(
                type = type,
                interval = interval,
                daysOfWeek = daysOfWeek,
                dayOfMonth = dayOfMonth,
                month = month,
                index = index,
                firstDayOfWeek = firstDayOfWeek,
            ),
            range = range,
            rawJson = obj.toString(),
        )
    }

    private fun encodeDueDate(dateKey: String): JSONObject = JSONObject().apply {
        put("dateTime", "${dateKey}T00:00:00.0000000")
        put("timeZone", "UTC")
    }

    private fun encodeTextBody(content: String): JSONObject = JSONObject().apply {
        put("content", content)
        put("contentType", "text")
    }
}

sealed class OptionalPatch<out T> {
    data object Unchanged : OptionalPatch<Nothing>()
    data class Set<T>(val value: T) : OptionalPatch<T>()
}
