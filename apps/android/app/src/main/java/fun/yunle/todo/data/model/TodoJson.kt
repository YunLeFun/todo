package `fun`.yunle.todo.data.model

import org.json.JSONObject
import java.time.Instant

/**
 * Lossless JSON codec for `/v1/todos` wire payloads.
 * Preserves unknown fields (e.g. `checklistItems`, `linkedResources`, `recurrence`, `group`) across round-trips.
 */
object TodoJson {
    private val HTML_BR_REGEX = Regex("<br\\s*/?>", RegexOption.IGNORE_CASE)
    private val HTML_BLOCK_BREAK_REGEX = Regex("</(?:p|div|li|h[1-6]|tr|blockquote)>", RegexOption.IGNORE_CASE)
    private val HTML_TAG_REGEX = Regex("<[^>]+>")
    private val MULTI_NEWLINE_REGEX = Regex("\\n{3,}")

    fun parseListValue(rawJson: String): TodoListValue {
        val obj = JSONObject(rawJson)
        val groupObj = obj.optJSONObject("group")
        return TodoListValue(
            title = obj.optString("title", ""),
            groupId = groupObj?.optString("id")?.takeIf { it.isNotBlank() },
            groupName = groupObj?.optString("name")?.takeIf { it.isNotBlank() },
            rawJson = rawJson,
        )
    }

    fun parseTaskValue(rawJson: String): TodoTaskValue {
        val obj = JSONObject(rawJson)
        val body = parseBody(obj.opt("body"))
        return TodoTaskValue(
            title = obj.optString("title", ""),
            status = TodoStatus.fromWire(obj.optString("status", "")),
            listId = obj.optString("listId", "").takeIf { it.isNotBlank() },
            importance = TodoImportance.fromWire(obj.optString("importance", "")),
            body = body,
            dueDateTime = parseDateTime(obj.optJSONObject("dueDateTime")),
            completedDateTime = parseDateTime(obj.optJSONObject("completedDateTime")),
            rawJson = rawJson,
        )
    }

    fun buildListJson(title: String, existingRawJson: String? = null): String {
        val obj = existingRawJson?.let { JSONObject(it) } ?: JSONObject()
        obj.put("title", title.trim())
        return obj.toString()
    }

    fun buildNewTaskJson(
        title: String,
        listId: String? = null,
        importance: TodoImportance = TodoImportance.NORMAL,
        dueDateKey: String? = null,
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
        noteText: OptionalPatch<String?> = OptionalPatch.Unchanged,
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

    fun parseRecord(obj: JSONObject): TodoRecord {
        val valueRaw = obj.opt("value")
        val valueJson = when {
            valueRaw == null || valueRaw == JSONObject.NULL -> null
            valueRaw is JSONObject -> valueRaw.toString()
            else -> valueRaw.toString()
        }
        val deletedRaw = obj.opt("deletedAt")
        val deletedAt = if (deletedRaw == null || deletedRaw == JSONObject.NULL) null else deletedRaw.toString()
        return TodoRecord(
            id = obj.getString("id").lowercase(),
            kind = TodoRecordKind.fromWire(obj.getString("kind")),
            version = obj.getInt("version"),
            valueJson = valueJson,
            updatedAt = obj.getString("updatedAt"),
            deletedAt = deletedAt,
        )
    }

    fun recordToJson(record: TodoRecord): JSONObject = JSONObject().apply {
        put("id", record.id)
        put("kind", record.kind.wireValue)
        put("version", record.version)
        put("value", record.valueJson?.let { JSONObject(it) } ?: JSONObject.NULL)
        put("updatedAt", record.updatedAt)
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
