package `fun`.yunle.todo.data.model

import `fun`.yunle.todo.data.TodoDateUtils
import java.net.URI
import java.text.Normalizer
import java.time.LocalDate
import java.time.ZoneId
import java.util.Locale
import java.util.UUID

enum class TodoStatus(val wireValue: String) {
    NOT_STARTED("notStarted"),
    IN_PROGRESS("inProgress"),
    COMPLETED("completed"),
    WAITING_ON_OTHERS("waitingOnOthers"),
    DEFERRED("deferred"),
    ;

    val displayLabel: String
        get() = when (this) {
            NOT_STARTED -> "未开始"
            IN_PROGRESS -> "进行中"
            COMPLETED -> "已完成"
            WAITING_ON_OTHERS -> "等待他人"
            DEFERRED -> "已推迟"
        }

    val secondaryStatusLabel: String?
        get() = when (this) {
            IN_PROGRESS, WAITING_ON_OTHERS, DEFERRED -> displayLabel
            NOT_STARTED, COMPLETED -> null
        }

    companion object {
        fun fromWire(value: String?): TodoStatus = entries.firstOrNull { it.wireValue == value } ?: NOT_STARTED

        fun resolveDisplayStatus(status: TodoStatus, isVisuallyCompleted: Boolean): TodoStatus =
            if (isVisuallyCompleted) COMPLETED else status
    }
}

enum class TodoImportance(val wireValue: String) {
    LOW("low"),
    NORMAL("normal"),
    HIGH("high"),
    ;

    companion object {
        fun fromWire(value: String?): TodoImportance = entries.firstOrNull { it.wireValue == value } ?: NORMAL
    }
}

enum class TodoRecordKind(val wireValue: String) {
    LIST("list"),
    TASK("task"),
    ;

    companion object {
        fun fromWire(value: String): TodoRecordKind = entries.firstOrNull { it.wireValue == value }
            ?: error("Unknown TodoRecordKind: $value")
    }
}

enum class TodoRecurrencePreset(val key: String, val label: String) {
    NONE("none", "不重复"),
    DAILY("daily", "每天"),
    WEEKDAYS("weekdays", "工作日"),
    WEEKLY("weekly", "每周"),
    MONTHLY("monthly", "每月"),
    YEARLY("yearly", "每年"),
}

data class TodoRecurrencePattern(
    val type: String,
    val interval: Int,
    val daysOfWeek: List<String> = emptyList(),
    val dayOfMonth: Int? = null,
    val month: Int? = null,
    val index: String? = null,
    val firstDayOfWeek: String? = null,
)

data class TodoRecurrenceRange(
    val type: String,
    val startDate: String? = null,
    val endDate: String? = null,
    val numberOfOccurrences: Int? = null,
)

data class TodoRecurrence(
    val pattern: TodoRecurrencePattern,
    val range: TodoRecurrenceRange? = null,
    val rawJson: String,
) {
    val displayLabel: String
        get() {
            val interval = maxOf(1, pattern.interval)
            val rawDays = pattern.daysOfWeek.map { it.lowercase() }
            val normalizedDays = rawDays.toSet()
            val orderedShort = ORDERED_WEEKDAYS
                .filter { normalizedDays.contains(it.first) }
                .joinToString("、") { it.second }

            val base = when (pattern.type.lowercase()) {
                "daily" -> if (interval == 1) "每天" else "每 $interval 天"
                "weekly" -> {
                    if (interval == 1 && normalizedDays == WEEKDAYS_SET) {
                        "工作日"
                    } else if (orderedShort.isNotEmpty() && (normalizedDays.size > 1 || interval > 1)) {
                        if (interval == 1) "每周$orderedShort" else "每 $interval 周的周$orderedShort"
                    } else if (interval == 1) {
                        "每周"
                    } else {
                        "每 $interval 周"
                    }
                }
                "absolutemonthly" -> if (interval == 1) "每月" else "每 $interval 个月"
                "relativemonthly" -> {
                    val prefix = if (interval == 1) "每月" else "每 $interval 个月"
                    val firstShort = rawDays.firstOrNull()?.let { WEEKDAY_SHORT_MAP[it] }
                    if (firstShort != null) {
                        "$prefix${formatRelativeIndex(pattern.index)}周$firstShort"
                    } else {
                        prefix
                    }
                }
                "absoluteyearly" -> if (interval == 1) "每年" else "每 $interval 年"
                "relativeyearly" -> {
                    val prefix = if (interval == 1) "每年" else "每 $interval 年"
                    val monthPart = pattern.month?.takeIf { it in 1..12 }?.let { " $it 月" } ?: ""
                    val firstShort = rawDays.firstOrNull()?.let { WEEKDAY_SHORT_MAP[it] }
                    if (firstShort != null) {
                        "$prefix$monthPart${formatRelativeIndex(pattern.index)}周$firstShort"
                    } else {
                        prefix
                    }
                }
                else -> "重复"
            }

            return when (range?.type?.lowercase()) {
                "enddate" -> {
                    val end = range?.endDate?.takeIf { it.isNotBlank() }
                    if (end != null) "$base · 至 $end" else base
                }
                "numbered" -> {
                    val count = range?.numberOfOccurrences
                    if (count != null) "$base · 共 $count 次" else base
                }
                else -> base
            }
        }

    val preset: TodoRecurrencePreset
        get() {
            if (range != null && !range.type.equals("noEnd", ignoreCase = true)) {
                return TodoRecurrencePreset.NONE
            }
            val interval = maxOf(1, pattern.interval)
            if (interval != 1) return TodoRecurrencePreset.NONE
            val normalizedDays = pattern.daysOfWeek.map { it.lowercase() }.toSet()
            return when (pattern.type.lowercase()) {
                "daily" -> TodoRecurrencePreset.DAILY
                "weekly" -> when {
                    normalizedDays == WEEKDAYS_SET -> TodoRecurrencePreset.WEEKDAYS
                    normalizedDays.size <= 1 -> TodoRecurrencePreset.WEEKLY
                    else -> TodoRecurrencePreset.NONE
                }
                "absolutemonthly" -> TodoRecurrencePreset.MONTHLY
                "absoluteyearly" -> TodoRecurrencePreset.YEARLY
                else -> TodoRecurrencePreset.NONE
            }
        }

    val isCustom: Boolean
        get() = preset == TodoRecurrencePreset.NONE

    companion object {
        private val WEEKDAYS_SET = setOf("monday", "tuesday", "wednesday", "thursday", "friday")
        private val ORDERED_WEEKDAYS = listOf(
            "monday" to "一",
            "tuesday" to "二",
            "wednesday" to "三",
            "thursday" to "四",
            "friday" to "五",
            "saturday" to "六",
            "sunday" to "日",
        )
        private val WEEKDAY_SHORT_MAP = ORDERED_WEEKDAYS.toMap()

        private fun formatRelativeIndex(index: String?): String = when (index?.lowercase()) {
            "second" -> "第 2 个"
            "third" -> "第 3 个"
            "fourth" -> "第 4 个"
            "last" -> "最后一个"
            else -> "第 1 个"
        }
    }
}

data class TodoDateTime(
    val dateTime: String,
    val timeZone: String? = null,
)

data class TodoBody(
    val content: String,
    val contentType: String = "text",
)

data class TodoChecklistItem(
    val id: String? = null,
    val displayName: String,
    val isChecked: Boolean = false,
    val rawJson: String? = null,
)

sealed interface TodoChecklistChange {
    data class Added(val item: TodoChecklistItem) : TodoChecklistChange
    data class Renamed(val id: String, val displayName: String) : TodoChecklistChange
    data class SetChecked(val id: String, val isChecked: Boolean) : TodoChecklistChange
    data class Removed(val id: String) : TodoChecklistChange
    data class Reordered(val orderedIds: List<String>) : TodoChecklistChange
}

data class TodoLinkedResource(
    val id: String? = null,
    val webUrl: String? = null,
    val applicationName: String? = null,
    val displayName: String? = null,
    val externalId: String? = null,
) {
    val safeHttpsUrl: String?
        get() {
            val raw = webUrl?.trim()?.takeIf { it.isNotEmpty() } ?: return null
            val uri = runCatching { URI(raw) }.getOrNull() ?: return null
            if (!uri.scheme.equals("https", ignoreCase = true)) return null
            if (uri.host.isNullOrBlank()) return null
            return uri.toString()
        }
}

data class TodoListGroupRef(
    val id: String,
    val name: String,
)

data class TodoListValue(
    val title: String,
    val groupId: String? = null,
    val groupName: String? = null,
    val rawJson: String,
)

data class TodoCloudAttachment(
    val id: String,
    val name: String,
    val contentType: String,
    val size: Long,
    val sha256: String,
    val width: Int? = null,
    val height: Int? = null,
    val createdAt: String? = null,
)

object TodoTagHelper {
    const val MAX_COUNT = 10
    const val MAX_LENGTH = 32
    const val MAX_GROUP_TAGS = 50
    const val UNCATEGORIZED_LABEL = "未分类"
    const val MAX_IMPORT_COUNT = 20
    const val MAX_IMPORT_LENGTH = 64

    sealed interface TagFilter {
        data object All : TagFilter
        data object Uncategorized : TagFilter
        data class Tag(val tag: String) : TagFilter

        val selectedTagString: String?
            get() = (this as? Tag)?.tag
    }

    enum class TaskViewMode(val wireValue: String) {
        FLAT("flat"),
        BY_TAG("byTag"),
        ;

        companion object {
            fun fromWire(value: String?): TaskViewMode =
                entries.firstOrNull { it.wireValue == value } ?: FLAT
        }
    }

    data class QuickAddParseResult(
        val title: String,
        val tags: List<String>,
    )

    data class TrailingTagQuery(
        val query: String,
        val rangeStart: Int,
        val rangeEnd: Int,
    )

    data class TagGroupBucket<T>(
        val id: String,
        val label: String,
        val tag: String?,
        val isPinned: Boolean,
        val isUncategorized: Boolean,
        val items: List<T>,
    )

    private val QUICK_ADD_TAG_TOKEN_REGEX = Regex("(?:^|\\s)([#＃][^\\s#＃]+)")
    private val TRAILING_TAG_QUERY_REGEX = Regex("(?:^|\\s)([#＃]([^\\s#＃]*))$")
    private val TRAILING_WHITESPACE_REGEX = Regex("\\s+$")
    private val MULTI_SPACE_REGEX = Regex("[ \\t]{2,}")

    val PRESETS: List<String> = listOf(
        "红色类别",
        "橙色类别",
        "黄色类别",
        "绿色类别",
        "蓝色类别",
        "紫色类别",
    )

    data class MergeResult(
        val next: List<String>,
        val error: String? = null,
    )

    private val LEADING_HASH_WHITESPACE_REGEX = Regex("^[\\s#＃]+")
    private val CONTROL_SPACE_REGEX = Regex("[\\r\\n\\t]+")

    private val PRESET_COLOR_ALIASES: Map<String, Int> = mapOf(
        "红色类别" to 0,
        "red category" to 0,
        "red" to 0,
        "红色" to 0,
        "橙色类别" to 1,
        "orange category" to 1,
        "orange" to 1,
        "橙色" to 1,
        "黄色类别" to 2,
        "yellow category" to 2,
        "yellow" to 2,
        "黄色" to 2,
        "绿色类别" to 3,
        "green category" to 3,
        "green" to 3,
        "绿色" to 3,
        "蓝色类别" to 4,
        "blue category" to 4,
        "blue" to 4,
        "蓝色" to 4,
        "紫色类别" to 5,
        "purple category" to 5,
        "purple" to 5,
        "紫色" to 5,
    )

    private val PALETTE_HEX: LongArray = longArrayOf(
        0xFFE11D48L,
        0xFFEA580CL,
        0xFFCA8A04L,
        0xFF16A34AL,
        0xFF2563EBL,
        0xFF7C3AEDL,
    )

    fun hasUnpairedSurrogate(str: String): Boolean {
        var i = 0
        while (i < str.length) {
            val ch = str[i]
            if (Character.isHighSurrogate(ch)) {
                if (i + 1 < str.length && Character.isLowSurrogate(str[i + 1])) {
                    i += 2
                    continue
                }
                return true
            }
            if (Character.isLowSurrogate(ch)) return true
            i += 1
        }
        return false
    }

    fun stripUnsafeCharacters(str: String): String {
        val sb = StringBuilder(str.length)
        var i = 0
        while (i < str.length) {
            val ch = str[i]
            if (ch == '\u0000') {
                i += 1
                continue
            }
            if (Character.isHighSurrogate(ch)) {
                if (i + 1 < str.length && Character.isLowSurrogate(str[i + 1])) {
                    sb.append(ch).append(str[i + 1])
                    i += 2
                } else {
                    i += 1
                }
                continue
            }
            if (Character.isLowSurrogate(ch)) {
                i += 1
                continue
            }
            sb.append(ch)
            i += 1
        }
        return sb.toString()
    }

    private fun truncateByCodePoints(str: String, maxCodePoints: Int): String {
        val total = str.codePointCount(0, str.length)
        if (total <= maxCodePoints) return str
        val endOffset = str.offsetByCodePoints(0, maxCodePoints)
        return str.substring(0, endOffset).trimEnd()
    }

    fun normalizeSingle(raw: String, maxCodePoints: Int? = null): String {
        val safe = stripUnsafeCharacters(raw)
        val nfc = Normalizer.normalize(safe, Normalizer.Form.NFC)
        val cleaned = nfc
            .replace(CONTROL_SPACE_REGEX, " ")
            .replace(LEADING_HASH_WHITESPACE_REGEX, "")
            .trim()
        if (cleaned.isEmpty()) return ""
        return if (maxCodePoints != null) truncateByCodePoints(cleaned, maxCodePoints) else cleaned
    }

    /**
     * Losslessly read stored/imported tags without truncating legacy lengths.
     */
    fun readTaskTags(raw: List<String>): List<String> {
        val result = ArrayList<String>()
        val seen = HashSet<String>()
        for (item in raw) {
            val safe = stripUnsafeCharacters(item)
            val cleaned = Normalizer.normalize(safe, Normalizer.Form.NFC)
                .replace(CONTROL_SPACE_REGEX, " ")
                .trim()
            if (cleaned.isEmpty()) continue
            val key = cleaned.lowercase(Locale.ROOT)
            if (!seen.add(key)) continue
            result.add(cleaned)
        }
        return result
    }

    fun normalize(
        raw: List<String>,
        maxItems: Int = MAX_COUNT,
        maxCodePoints: Int? = MAX_LENGTH,
    ): List<String> {
        val result = ArrayList<String>()
        val seen = HashSet<String>()
        for (item in raw) {
            val cleaned = normalizeSingle(item, maxCodePoints = maxCodePoints)
            if (cleaned.isEmpty()) continue
            val key = cleaned.lowercase(Locale.ROOT)
            if (!seen.add(key)) continue
            result.add(cleaned)
            if (result.size >= maxItems) break
        }
        return result
    }

    /**
     * Exact lowercase key for stored/legacy tags without stripping leading '#'.
     */
    fun tagKey(raw: String): String {
        val safe = stripUnsafeCharacters(raw)
        return Normalizer.normalize(safe, Normalizer.Form.NFC)
            .replace(CONTROL_SPACE_REGEX, " ")
            .trim()
            .lowercase(Locale.ROOT)
    }

    fun mergeNewTag(existing: List<String>, rawInput: String): MergeResult {
        val cleaned = normalizeSingle(rawInput, maxCodePoints = null)
        if (cleaned.isEmpty()) return MergeResult(existing)
        if (cleaned.codePointCount(0, cleaned.length) > MAX_LENGTH) {
            return MergeResult(existing, "单个标签不能超过 $MAX_LENGTH 个字符")
        }
        val key = cleaned.lowercase(Locale.ROOT)
        if (existing.any { tagKey(it) == key }) {
            return MergeResult(existing)
        }
        if (existing.size >= MAX_COUNT) {
            return MergeResult(existing, "每条待办最多添加 $MAX_COUNT 个标签")
        }
        return MergeResult(existing + cleaned)
    }

    fun canonicalKey(raw: String): String = normalizeSingle(raw, maxCodePoints = null).lowercase(Locale.ROOT)

    fun matchesSearch(tags: List<String>, query: String): Boolean {
        val trimmed = query.trim()
        if (trimmed.isEmpty()) return false
        val needle = Normalizer.normalize(stripUnsafeCharacters(trimmed), Normalizer.Form.NFC)
            .replace(LEADING_HASH_WHITESPACE_REGEX, "")
            .trim()
            .lowercase(Locale.ROOT)
        if (needle.isEmpty()) return false
        return readTaskTags(tags).any { it.lowercase(Locale.ROOT).contains(needle) }
    }

    fun tagCountsFromLists(tagLists: Iterable<List<String>>): List<Pair<String, Int>> {
        val counts = LinkedHashMap<String, Pair<String, Int>>()
        for (list in tagLists) {
            for (tag in readTaskTags(list)) {
                val key = tag.lowercase(Locale.ROOT)
                val prev = counts[key]
                counts[key] = if (prev == null) tag to 1 else prev.first to (prev.second + 1)
            }
        }
        return counts.values.sortedWith(
            compareByDescending<Pair<String, Int>> { it.second }
                .thenBy { it.first.lowercase(Locale.ROOT) },
        )
    }

    fun availableTags(tasks: List<TodoTaskItem>): List<String> =
        tagCountsFromLists(tasks.map { it.value.tags }).map { it.first }

    fun colorIndex(name: String): Int {
        val key = canonicalKey(name).ifEmpty { tagKey(name) }
        PRESET_COLOR_ALIASES[key]?.let { return it }
        var hash = 0
        for (i in key.indices) {
            hash = hash * 31 + key[i].code
        }
        val unsigned = hash.toLong() and 0xffffffffL
        return (unsigned % PALETTE_HEX.size).toInt()
    }

    fun accentColorHex(name: String, selection: Int = -1): Long =
        PALETTE_HEX.getOrNull(selection) ?: PALETTE_HEX[colorIndex(name)]

    fun normalizeGroupTags(rawTags: List<String>): List<String> =
        normalize(rawTags, maxItems = MAX_GROUP_TAGS, maxCodePoints = MAX_LENGTH)

    fun parseQuickAddTags(
        rawInput: String,
        presetTags: List<String> = emptyList(),
    ): QuickAddParseResult {
        val trimmed = rawInput.trim()
        if (trimmed.isEmpty()) {
            return QuickAddParseResult(title = "", tags = readTaskTags(presetTags))
        }
        val matches = QUICK_ADD_TAG_TOKEN_REGEX.findAll(trimmed).toList()
        if (matches.isEmpty()) {
            return QuickAddParseResult(title = trimmed, tags = readTaskTags(presetTags))
        }

        val extracted = ArrayList<String>()
        val sb = StringBuilder(trimmed)
        for (match in matches.asReversed()) {
            val tokenGroup = match.groups[1] ?: continue
            val clean = normalizeSingle(tokenGroup.value, maxCodePoints = MAX_LENGTH)
            if (clean.isNotEmpty()) {
                extracted.add(0, clean)
                sb.delete(tokenGroup.range.first, tokenGroup.range.last + 1)
            }
        }
        val strippedTitle = sb.toString()
            .replace(MULTI_SPACE_REGEX, " ")
            .trim()
        if (strippedTitle.isEmpty()) {
            return QuickAddParseResult(title = trimmed, tags = readTaskTags(presetTags))
        }

        val normalizedExtracted = normalize(extracted, maxItems = MAX_COUNT, maxCodePoints = MAX_LENGTH)
        val resultTags = ArrayList(readTaskTags(presetTags))
        val seen = resultTags.map { tagKey(it) }.toMutableSet()
        for (tag in normalizedExtracted) {
            val key = tag.lowercase(Locale.ROOT)
            if (seen.add(key)) {
                resultTags.add(tag)
                if (resultTags.size >= MAX_COUNT) break
            }
        }
        return QuickAddParseResult(title = strippedTitle, tags = resultTags)
    }

    fun detectTrailingTagQuery(rawInput: String): TrailingTagQuery? {
        val match = TRAILING_TAG_QUERY_REGEX.find(rawInput) ?: return null
        val tokenGroup = match.groups[1] ?: return null
        val queryGroup = match.groups[2]
        val query = normalizeSingle(queryGroup?.value ?: "", maxCodePoints = null)
        return TrailingTagQuery(
            query = query,
            rangeStart = tokenGroup.range.first,
            rangeEnd = tokenGroup.range.last + 1,
        )
    }

    fun autocompleteCandidates(
        query: String,
        groupTags: List<String> = emptyList(),
        existingTags: List<String> = emptyList(),
        excludeTags: List<String> = emptyList(),
        limit: Int = 8,
    ): List<String> {
        val needle = normalizeSingle(query, maxCodePoints = null).lowercase(Locale.ROOT)
        val excluded = excludeTags.map { tagKey(it) }.filter { it.isNotEmpty() }.toSet()
        val seen = HashSet<String>()
        val result = ArrayList<String>()
        for (raw in groupTags + existingTags + PRESETS) {
            val clean = normalizeSingle(raw, maxCodePoints = null)
            if (clean.isEmpty()) continue
            val key = clean.lowercase(Locale.ROOT)
            if (key in excluded || !seen.add(key)) continue
            if (needle.isNotEmpty() && !key.contains(needle)) continue
            result.add(clean)
            if (result.size >= limit) break
        }
        return result
    }

    fun applyTagAutocomplete(rawInput: String, selectedTag: String): String {
        val cleanTag = normalizeSingle(selectedTag, maxCodePoints = MAX_LENGTH)
        if (cleanTag.isEmpty()) return rawInput
        val trailing = detectTrailingTagQuery(rawInput) ?: run {
            val prefix = rawInput.replace(TRAILING_WHITESPACE_REGEX, "")
            return if (prefix.isEmpty()) "#$cleanTag " else "$prefix #$cleanTag "
        }
        return rawInput.substring(0, trailing.rangeStart) + "#$cleanTag "
    }

    fun <T> groupTasksByTag(
        items: List<T>,
        tagsForItem: (T) -> List<String>,
        groupTags: List<String> = emptyList(),
        tagFilter: TagFilter = TagFilter.All,
        searchQuery: String = "",
    ): List<TagGroupBucket<T>> {
        val pinned = normalizeGroupTags(groupTags)
        val pinnedKeys = ArrayList<String>()
        val unpinnedKeys = ArrayList<String>()
        val bucketMap = LinkedHashMap<String, MutableList<T>>()
        val bucketMeta = LinkedHashMap<String, Pair<String, Boolean>>()

        for (tag in pinned) {
            val key = tagKey(tag)
            if (key.isEmpty() || bucketMap.containsKey(key)) continue
            pinnedKeys.add(key)
            bucketMap[key] = ArrayList()
            bucketMeta[key] = tag to true
        }

        val uncategorized = ArrayList<T>()
        for (item in items) {
            val cleanTags = readTaskTags(tagsForItem(item))
            if (cleanTags.isEmpty()) {
                uncategorized.add(item)
                continue
            }
            val matchedPinned = pinnedKeys.firstOrNull { pKey ->
                cleanTags.any { tagKey(it) == pKey }
            }
            if (matchedPinned != null) {
                bucketMap[matchedPinned]?.add(item)
                continue
            }
            val firstTag = cleanTags[0]
            val firstKey = tagKey(firstTag)
            val list = bucketMap.getOrPut(firstKey) {
                unpinnedKeys.add(firstKey)
                bucketMeta[firstKey] = firstTag to false
                ArrayList()
            }
            list.add(item)
        }

        val hasSearch = searchQuery.trim().isNotEmpty()
        val result = ArrayList<TagGroupBucket<T>>()
        val filterKey = tagFilter.selectedTagString?.let { tagKey(it) }
        val bucketOrder = pinnedKeys + unpinnedKeys.sortedWith(
            compareBy<String> { PRESET_COLOR_ALIASES[it] ?: Int.MAX_VALUE }.thenBy { it },
        )
        for (key in bucketOrder) {
            val bucketItems = bucketMap[key] ?: continue
            val (label, isPinned) = bucketMeta[key] ?: continue
            val include = if (tagFilter == TagFilter.All && !hasSearch) {
                isPinned || bucketItems.isNotEmpty()
            } else {
                bucketItems.isNotEmpty() || (!hasSearch && isPinned && filterKey != null && tagKey(label) == filterKey)
            }
            if (include) {
                result.add(
                    TagGroupBucket(
                        id = "tag:$key",
                        label = label,
                        tag = label,
                        isPinned = isPinned,
                        isUncategorized = false,
                        items = bucketItems,
                    ),
                )
            }
        }
        if (uncategorized.isNotEmpty()) {
            result.add(
                TagGroupBucket(
                    id = "uncategorized",
                    label = UNCATEGORIZED_LABEL,
                    tag = null,
                    isPinned = false,
                    isUncategorized = true,
                    items = uncategorized,
                ),
            )
        }
        return result
    }
}

data class TodoTaskValue(
    val title: String,
    val status: TodoStatus = TodoStatus.NOT_STARTED,
    val listId: String? = null,
    val importance: TodoImportance = TodoImportance.NORMAL,
    val body: TodoBody? = null,
    val dueDateTime: TodoDateTime? = null,
    val completedDateTime: TodoDateTime? = null,
    val reminderDateTime: TodoDateTime? = null,
    val isReminderOn: Boolean = false,
    val additionalReminders: List<TodoReminderEntry> = emptyList(),
    val recurrence: TodoRecurrence? = null,
    val myDayDate: String? = null,
    val tags: List<String> = emptyList(),
    val checklistItems: List<TodoChecklistItem> = emptyList(),
    val linkedResources: List<TodoLinkedResource> = emptyList(),
    val attachments: List<TodoCloudAttachment> = emptyList(),
    val sortOrder: Double? = null,
    val rawJson: String,
) {
    val isCompleted: Boolean get() = status == TodoStatus.COMPLETED
    val isImportant: Boolean get() = importance == TodoImportance.HIGH
    val checklistTotal: Int get() = checklistItems.size
    val checklistDone: Int get() = checklistItems.count { it.isChecked }
    val safeLinkedResources: List<TodoLinkedResource>
        get() = linkedResources.filter { it.safeHttpsUrl != null }

    fun effectiveReminders(): List<TodoReminderEntry> =
        TodoReminderNormalizer.effectiveReminders(
            isReminderOn = isReminderOn,
            reminderDateTime = reminderDateTime,
            additionalReminders = additionalReminders,
        )

    val hasActiveReminder: Boolean get() = effectiveReminders().isNotEmpty()

    /**
     * Extract YYYY-MM-DD local date key from dueDateTime if present.
     */
    val dueDateKey: String?
        get() = dueDateTime?.dateTime?.take(10)?.takeIf { it.length == 10 && it[4] == '-' && it[7] == '-' }

    fun isInMyDay(today: LocalDate = LocalDate.now()): Boolean =
        myDayDate == TodoDateUtils.todayKey(today)

    fun isCompletedToday(
        today: LocalDate = LocalDate.now(),
        zone: ZoneId = ZoneId.systemDefault(),
    ): Boolean {
        if (!isCompleted) return false
        val completedAt = TodoDateUtils.parseCompletedDateTime(completedDateTime) ?: return false
        return completedAt.withZoneSameInstant(zone).toLocalDate() == today
    }

    fun matchesMyDayMode(mode: MyDayDisplayMode, today: LocalDate = LocalDate.now()): Boolean {
        if (isInMyDay(today)) return true
        return when (mode) {
            MyDayDisplayMode.INCLUDE_OVERDUE -> {
                if (TodoDateUtils.isDueToday(dueDateKey, today)) {
                    true
                } else if (TodoDateUtils.isDueTodayOrOverdue(dueDateKey, today)) {
                    !isCompleted || isCompletedToday(today)
                } else {
                    false
                }
            }
            MyDayDisplayMode.TODAY_ONLY -> TodoDateUtils.isDueToday(dueDateKey, today)
            MyDayDisplayMode.MANUAL_ONLY -> false
        }
    }

    fun isTodayOrMyDay(today: LocalDate = LocalDate.now()): Boolean =
        matchesMyDayMode(MyDayDisplayMode.INCLUDE_OVERDUE, today)
}

data class TodoReminderEntry(
    val id: String,
    val dateTime: String,
    val timeZone: String? = null,
) {
    fun asDateTime(): TodoDateTime = TodoDateTime(dateTime = dateTime, timeZone = timeZone)

    companion object {
        const val PRIMARY_ID = "primary"
        const val MAX_PER_TASK = 5
    }
}

object TodoReminderNormalizer {
    data class NormalizedResult(
        val isReminderOn: Boolean,
        val primary: TodoDateTime?,
        val additional: List<TodoReminderEntry>,
    )

    private data class Candidate(
        val entry: TodoReminderEntry,
        val order: Int,
        val instantMillis: Long?,
        val fallbackKey: String,
    )

    fun effectiveReminders(
        isReminderOn: Boolean,
        reminderDateTime: TodoDateTime?,
        additionalReminders: List<TodoReminderEntry>,
    ): List<TodoReminderEntry> {
        if (!isReminderOn) return emptyList()
        val candidates = ArrayList<Candidate>()
        var order = 0
        if (reminderDateTime != null && reminderDateTime.dateTime.isNotBlank()) {
            val dt = reminderDateTime.dateTime.trim()
            val tz = reminderDateTime.timeZone?.trim()?.takeIf { it.isNotEmpty() }
            val instant = TodoDateUtils.parseLocalDateTime(TodoDateTime(dt, tz))?.toInstant()?.toEpochMilli()
            candidates.add(Candidate(TodoReminderEntry(TodoReminderEntry.PRIMARY_ID, dt, tz), order++, instant, "$dt|${tz.orEmpty()}"))
        }
        for (raw in additionalReminders) {
            val dt = raw.dateTime.trim()
            if (dt.isEmpty()) continue
            val tz = raw.timeZone?.trim()?.takeIf { it.isNotEmpty() }
            val rawId = raw.id.trim()
            val id = if (rawId.isNotEmpty() && !rawId.equals(TodoReminderEntry.PRIMARY_ID, ignoreCase = true)) {
                rawId
            } else {
                "rem-${order + 1}"
            }
            val instant = TodoDateUtils.parseLocalDateTime(TodoDateTime(dt, tz))?.toInstant()?.toEpochMilli()
            candidates.add(Candidate(TodoReminderEntry(id, dt, tz), order++, instant, "$dt|${tz.orEmpty()}"))
        }
        return dedupAndSort(candidates).take(TodoReminderEntry.MAX_PER_TASK).map { it.entry }
    }

    fun normalize(entries: List<TodoReminderEntry>): NormalizedResult {
        val candidates = ArrayList<Candidate>()
        var order = 0
        for (raw in entries) {
            val dt = raw.dateTime.trim()
            if (dt.isEmpty()) continue
            val tz = raw.timeZone?.trim()?.takeIf { it.isNotEmpty() }
            val rawId = raw.id.trim()
            val instant = TodoDateUtils.parseLocalDateTime(TodoDateTime(dt, tz))?.toInstant()?.toEpochMilli()
            candidates.add(Candidate(TodoReminderEntry(rawId, dt, tz), order++, instant, "$dt|${tz.orEmpty()}"))
        }
        val ordered = dedupAndSort(candidates).take(TodoReminderEntry.MAX_PER_TASK)
        if (ordered.isEmpty()) {
            return NormalizedResult(isReminderOn = false, primary = null, additional = emptyList())
        }
        val first = ordered.first().entry
        val primary = TodoDateTime(first.dateTime, first.timeZone)
        if (ordered.size == 1) {
            return NormalizedResult(isReminderOn = true, primary = primary, additional = emptyList())
        }
        val usedIds = mutableSetOf(TodoReminderEntry.PRIMARY_ID)
        val additional = ordered.drop(1).map { candidate ->
            var id = candidate.entry.id
            if (id.isEmpty() || id.equals(TodoReminderEntry.PRIMARY_ID, ignoreCase = true) || id in usedIds || id.codePointCount(0, id.length) > 64) {
                id = UUID.randomUUID().toString().lowercase(Locale.US)
            }
            usedIds.add(id)
            TodoReminderEntry(id = id, dateTime = candidate.entry.dateTime, timeZone = candidate.entry.timeZone)
        }
        return NormalizedResult(isReminderOn = true, primary = primary, additional = additional)
    }

    private fun dedupAndSort(candidates: List<Candidate>): List<Candidate> {
        val seenInstants = mutableSetOf<Long>()
        val seenFallback = mutableSetOf<String>()
        val deduped = ArrayList<Candidate>(candidates.size)
        for (item in candidates) {
            if (item.instantMillis != null) {
                if (!seenInstants.add(item.instantMillis)) continue
            } else {
                if (!seenFallback.add(item.fallbackKey)) continue
            }
            deduped.add(item)
        }
        return deduped.sortedWith { a, b ->
            when {
                a.instantMillis != null && b.instantMillis != null && a.instantMillis != b.instantMillis ->
                    a.instantMillis.compareTo(b.instantMillis)
                a.instantMillis != null && b.instantMillis == null -> -1
                a.instantMillis == null && b.instantMillis != null -> 1
                else -> a.order.compareTo(b.order)
            }
        }
    }
}

data class TodoRecord(
    val id: String,
    val kind: TodoRecordKind,
    val version: Int,
    val valueJson: String?,
    val updatedAt: String,
    val deletedAt: String? = null,
    val createdAt: String? = null,
    val lastActivityAt: String? = null,
)

data class QueuedMutation(
    val uid: String,
    val mutationId: String,
    val id: String,
    val kind: TodoRecordKind,
    val version: Int,
    val valueJson: String?,
    val createdAt: Long,
    val attempts: Int = 0,
    val lastError: String? = null,
    val removeGroup: Boolean = false,
    val dependsOnMutationId: String? = null,
    val baseValueJson: String? = null,
)

data class PartitionMeta(
    val uid: String,
    val cursor: String = "0",
    val lastSyncedAt: Long? = null,
)

data class SyncPageResponse(
    val records: List<TodoRecord>,
    val cursor: String,
    val hasMore: Boolean,
    val sidebar: org.json.JSONObject? = null,
)

data class MutationSuccessResponse(
    val record: TodoRecord,
)

data class SyncNotice(
    val id: String,
    val kind: Kind,
    val message: String,
) {
    enum class Kind {
        CONFLICT,
        ERROR,
    }
}

data class SyncRunResult(
    val pulledCount: Int,
    val flushedCount: Int,
    val notices: List<SyncNotice>,
    val meta: PartitionMeta,
    val sidebar: org.json.JSONObject? = null,
)

data class TodoListItem(
    val id: String,
    val version: Int,
    val value: TodoListValue,
    val updatedAt: String,
    val createdAt: String? = null,
)

data class TodoTaskItem(
    val id: String,
    val version: Int,
    val value: TodoTaskValue,
    val updatedAt: String,
    val createdAt: String? = null,
    val lastActivityAt: String? = null,
)

data class TodoAttachmentQuota(
    val quotaBytes: Long,
    val usedBytes: Long,
    val todoUsedBytes: Long,
    val externalUsedBytes: Long,
    val reservedBytes: Long,
    val availableBytes: Long,
    val isOverQuota: Boolean,
)

data class TodoEntitlementsAttachments(
    val enabled: Boolean,
    val maxUploadBytes: Long,
    val maxPerTask: Int,
    val quotaUnavailable: Boolean,
    val quota: TodoAttachmentQuota?,
)

data class TodoEntitlementsLimits(
    val maxTasks: Int?,
)

data class TodoEntitlementsUsage(
    val activeTasks: Int,
    val totalLiveTasks: Int,
    val totalLiveLists: Int,
)

data class TodoSmartAddImageCapability(
    val enabled: Boolean,
    val maxImageBytes: Long,
)

data class TodoEntitlementsSnapshot(
    val tier: String,
    val membershipActive: Boolean,
    val membershipStatus: String,
    val limits: TodoEntitlementsLimits,
    val smartAddImage: TodoSmartAddImageCapability? = null,
    val usage: TodoEntitlementsUsage,
    val attachments: TodoEntitlementsAttachments,
)

data class SmartAddDraft(
    val id: String = UUID.randomUUID().toString(),
    val title: String,
    val date: String = "",
    val time: String = "",
    val important: Boolean = false,
    val targetList: String? = null,
    val membership: String? = null,
    val inherited: List<String> = emptyList(),
    val taskId: String = id.lowercase(Locale.ROOT),
    val mutationId: String = UUID.randomUUID().toString().lowercase(Locale.ROOT),
) {
    fun isValid(): Boolean {
        val trimmed = title.trim()
        if (trimmed.isEmpty() || trimmed.length > 200) return false
        if (date.isEmpty()) return membership != null || time.isEmpty()
        val parsedDate = runCatching { LocalDate.parse(date) }.getOrNull() ?: return false
        if (parsedDate.toString() != date) return false
        if (membership != null || time.isEmpty()) return true
        return TIME_REGEX.matches(time)
    }

    fun withDate(dateKey: String?): SmartAddDraft {
        val normalized = dateKey?.trim().orEmpty()
        val next = if (normalized.isEmpty()) {
            copy(date = "", time = "")
        } else {
            copy(date = normalized)
        }
        return if (next.date != date || next.time != time) {
            next.copy(mutationId = UUID.randomUUID().toString().lowercase(Locale.ROOT))
        } else {
            next
        }
    }

    fun withTime(timeText: String?, fallbackTodayKey: String): SmartAddDraft {
        val normalized = timeText?.trim().orEmpty()
        val next = if (normalized.isEmpty()) {
            copy(time = "")
        } else {
            val nextDate = date.ifEmpty { fallbackTodayKey }
            copy(date = nextDate, time = normalized)
        }
        return if (next.date != date || next.time != time) {
            next.copy(mutationId = UUID.randomUUID().toString().lowercase(Locale.ROOT))
        } else {
            next
        }
    }

    fun withTarget(targetList: String?, membership: String?): SmartAddDraft = copy(
        targetList = targetList,
        membership = membership,
        inherited = emptyList(),
        time = if (membership != null) "" else time,
        taskId = UUID.randomUUID().toString().lowercase(Locale.ROOT),
        mutationId = UUID.randomUUID().toString().lowercase(Locale.ROOT),
    )

    fun withEditedContent(
        title: String = this.title,
        date: String = this.date,
        time: String = this.time,
        important: Boolean = this.important,
        inherited: List<String> = this.inherited,
    ): SmartAddDraft {
        val changed = title != this.title ||
            date != this.date ||
            time != this.time ||
            important != this.important ||
            inherited != this.inherited
        return if (changed) {
            copy(
                title = title,
                date = date,
                time = time,
                important = important,
                inherited = inherited,
                mutationId = UUID.randomUUID().toString().lowercase(Locale.ROOT),
            )
        } else {
            this
        }
    }

    fun toReminderDateTime(zoneId: ZoneId = ZoneId.systemDefault()): TodoDateTime? {
        if (!isValid() || date.isEmpty() || time.isEmpty()) return null
        return TodoDateTime(
            dateTime = "${date}T${time}:00",
            timeZone = zoneId.id,
        )
    }

    fun matches(name: String): Boolean = SmartAddRouting.matchesTopic(title, name)

    companion object {
        private val TIME_REGEX = Regex("^([01]\\d|2[0-3]):[0-5]\\d$")
    }
}

enum class CompletedCleanupMode(val wireValue: String) {
    OLDER_THAN_DAYS("older_than_days"),
    ALL("all"),
    ;

    companion object {
        fun fromWire(value: String?): CompletedCleanupMode = when (value) {
            "all" -> ALL
            else -> OLDER_THAN_DAYS
        }
    }
}

enum class CompletedCleanupPreset(
    val key: String,
    val title: String,
    val subtitle: String,
    val mode: CompletedCleanupMode,
    val olderThanDays: Int?,
) {
    DAYS_30("30d", "30 天前已完成", "保留近一个月的完成记录", CompletedCleanupMode.OLDER_THAN_DAYS, 30),
    DAYS_90("90d", "90 天前已完成", "推荐：保留近一季度的完成记录", CompletedCleanupMode.OLDER_THAN_DAYS, 90),
    DAYS_365("365d", "1 年前已完成", "保留近一年的完成记录", CompletedCleanupMode.OLDER_THAN_DAYS, 365),
    ALL("all", "全部已完成", "清空所有已勾选完成的待办", CompletedCleanupMode.ALL, null),
}

data class CompletedCleanupRequest(
    val mode: CompletedCleanupMode,
    val olderThanDays: Int? = null,
    val dryRun: Boolean = false,
    val limit: Int? = null,
)

data class CompletedCleanupResponse(
    val mode: CompletedCleanupMode,
    val olderThanDays: Int?,
    val cutoffIso: String?,
    val dryRun: Boolean,
    val matchedCount: Int,
    val deletedCount: Int,
    val remainingCount: Int,
    val hasMore: Boolean,
    val affectedAttachmentCount: Int,
    val cursor: String,
    val usage: TodoEntitlementsUsage,
)

data class CompletedCleanupExecutionSummary(
    val matchedCount: Int,
    val deletedCount: Int,
    val affectedAttachmentCount: Int,
    val isCloud: Boolean,
)

object CompletedCleanupTimestampHelper {
    private val ISO_REGEX = Regex("^\\d{4}-\\d{2}-\\d{2}[Tt ]\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?([Zz]|[+-]\\d{2}:?\\d{2})?$")
    private val HAS_TZ_REGEX = Regex("([Zz]|[+-]\\d{2}:?\\d{2})$")

    fun parseEpochMillis(raw: String?): Long? {
        val trimmed = raw?.trim()?.takeIf { it.isNotEmpty() } ?: return null
        if (!ISO_REGEX.matches(trimmed)) return null
        val normalized = if (HAS_TZ_REGEX.containsMatchIn(trimmed)) {
            trimmed.replace(' ', 'T')
        } else {
            "${trimmed.replace(' ', 'T')}Z"
        }
        return runCatching { java.time.OffsetDateTime.parse(normalized).toInstant().toEpochMilli() }.getOrNull()
            ?: runCatching { java.time.Instant.parse(normalized).toEpochMilli() }.getOrNull()
    }

    fun completedEpochMillis(task: TodoTaskItem): Long? =
        parseEpochMillis(task.value.completedDateTime?.dateTime)

    fun filterCompletedTasks(
        tasks: List<TodoTaskItem>,
        preset: CompletedCleanupPreset,
        nowMillis: Long = System.currentTimeMillis(),
    ): List<TodoTaskItem> {
        val cutoffMillis = preset.olderThanDays?.let { nowMillis - it.toLong() * 86_400_000L }
        return tasks
            .filter { task ->
                if (!task.value.isCompleted) return@filter false
                if (cutoffMillis == null) return@filter true
                val completedMs = completedEpochMillis(task) ?: return@filter false
                completedMs <= cutoffMillis
            }
            .sortedWith(
                compareBy<TodoTaskItem> { completedEpochMillis(it) ?: (parseEpochMillis(it.updatedAt) ?: 0L) }
                    .thenBy { it.id },
            )
    }
}
