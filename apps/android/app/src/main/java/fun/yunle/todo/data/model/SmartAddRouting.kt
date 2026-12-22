package `fun`.yunle.todo.data.model

import java.text.Normalizer
import java.util.Locale

enum class DirectDraftParseErrorReason {
    EMPTY,
    TOO_MANY_LINES,
    LINE_TOO_LONG,
}

sealed interface DirectDraftParseResult {
    data class Success(val titles: List<String>) : DirectDraftParseResult
    data class Error(
        val reason: DirectDraftParseErrorReason,
        val message: String,
    ) : DirectDraftParseResult
}

object SmartAddRouting {
    const val MAX_DIRECT_DRAFTS = 20
    const val MAX_DIRECT_TITLE_LENGTH = 200
    // <smart-add-topics:start>
    val topics: List<List<String>> = listOf(
        listOf("购物", "采购", "买", "超市"),
        listOf("工作", "开会", "会议", "周报", "月报", "季度报告", "汇报"),
        listOf("运动", "健身", "跑步", "游泳", "训练"),
        listOf("bug", "闪退", "崩溃", "修复"),
        listOf("学习", "复习", "背单词", "课程"),
    )
    // <smart-add-topics:end>

    private fun isAsciiAlphaNum(codePoint: Int): Boolean =
        (codePoint in 97..122) || (codePoint in 48..57)

    fun containsToken(haystack: String, needle: String): Boolean {
        val text = Normalizer.normalize(haystack.trim(), Normalizer.Form.NFC).lowercase(Locale.ROOT)
        val token = Normalizer.normalize(needle.trim(), Normalizer.Form.NFC).lowercase(Locale.ROOT)
        if (text.isEmpty() || token.isEmpty()) return false
        if (token.length > text.length) return false

        val startsAscii = isAsciiAlphaNum(token.codePointAt(0))
        val endsAscii = isAsciiAlphaNum(token.codePointBefore(token.length))
        if (!startsAscii && !endsAscii) {
            return text.contains(token)
        }

        var startIndex = 0
        while (startIndex <= text.length - token.length) {
            val idx = text.indexOf(token, startIndex)
            if (idx < 0) return false
            val after = idx + token.length
            val leftOk = !startsAscii || idx == 0 || !isAsciiAlphaNum(text.codePointBefore(idx))
            val rightOk = !endsAscii || after == text.length || !isAsciiAlphaNum(text.codePointAt(after))
            if (leftOk && rightOk) return true
            startIndex = idx + 1
        }
        return false
    }

    fun matchesTopic(title: String, name: String): Boolean {
        val cleanTitle = title.trim()
        val cleanName = name.trim()
        if (cleanTitle.isEmpty() || cleanName.isEmpty()) return false
        if (containsToken(cleanTitle, cleanName)) return true
        val lowerName = Normalizer.normalize(cleanName, Normalizer.Form.NFC).lowercase(Locale.ROOT)
        return topics.any { words ->
            words.any { it.lowercase(Locale.ROOT) == lowerName } &&
                words.any { containsToken(cleanTitle, it) }
        }
    }

    fun suggestList(title: String, personalLists: List<Pair<String, String>>): String? {
        val matches = personalLists.filter { (_, listTitle) -> matchesTopic(title, listTitle) }
        return if (matches.size == 1) matches[0].first else null
    }

    fun suggestTags(
        title: String,
        candidateTags: List<String>,
        explicitTags: List<String> = emptyList(),
        presetTag: String? = null,
    ): List<String> {
        val explicitKeys = explicitTags
            .mapNotNull { raw ->
                TodoTagHelper.normalizeSingle(raw, maxCodePoints = null)
                    .takeIf { it.isNotEmpty() }
                    ?.lowercase(Locale.ROOT)
            }
            .toSet()

        val cleanPreset = presetTag?.let { raw ->
            TodoTagHelper.normalizeSingle(raw, maxCodePoints = null).takeIf { clean ->
                clean.isNotEmpty() &&
                    clean.codePointCount(0, clean.length) <= TodoTagHelper.MAX_LENGTH &&
                    clean.lowercase(Locale.ROOT) !in explicitKeys
            }
        }
        val presetKey = cleanPreset?.lowercase(Locale.ROOT)

        val suggestions = ArrayList<String>()
        val seen = HashSet<String>()
        for (raw in candidateTags) {
            val clean = TodoTagHelper.normalizeSingle(raw, maxCodePoints = null)
            if (clean.isEmpty() || clean.codePointCount(0, clean.length) > TodoTagHelper.MAX_LENGTH) {
                continue
            }
            val key = clean.lowercase(Locale.ROOT)
            if (key in explicitKeys || key == presetKey || !seen.add(key)) {
                continue
            }
            if (matchesTopic(title, clean)) {
                suggestions.add(clean)
                if (suggestions.size >= 2) break
            }
        }

        val combined = if (cleanPreset != null) listOf(cleanPreset) + suggestions else suggestions
        return combined.take(TodoTagHelper.MAX_COUNT)
    }

    fun normalizeCombinedTags(
        explicitTags: List<String>,
        inheritedTags: List<String>,
    ): List<String> = TodoTagHelper.normalize(
        raw = explicitTags + inheritedTags,
        maxItems = TodoTagHelper.MAX_COUNT,
        maxCodePoints = TodoTagHelper.MAX_LENGTH,
    )

    fun formatPartialSaveError(
        savedCount: Int,
        remainingCount: Int,
        detail: String,
    ): String = if (savedCount > 0) {
        "已保存前 $savedCount 条待办，剩余 $remainingCount 条未保存：$detail"
    } else {
        detail
    }

    fun parseDirectDraftTitles(raw: String): DirectDraftParseResult {
        val titles = raw
            .replace("\r\n", "\n")
            .replace("\r", "\n")
            .split('\n')
            .map { it.trim() }
            .filter { it.isNotEmpty() }
        return when {
            titles.isEmpty() -> DirectDraftParseResult.Error(
                reason = DirectDraftParseErrorReason.EMPTY,
                message = "请输入待办内容",
            )
            titles.size > MAX_DIRECT_DRAFTS -> DirectDraftParseResult.Error(
                reason = DirectDraftParseErrorReason.TOO_MANY_LINES,
                message = "直接添加一次最多支持 20 条待办，请减少行数或使用智能识别",
            )
            titles.any { it.length > MAX_DIRECT_TITLE_LENGTH } -> DirectDraftParseResult.Error(
                reason = DirectDraftParseErrorReason.LINE_TOO_LONG,
                message = "单条待办标题不能超过 200 个字符，请换行拆分或使用智能识别",
            )
            else -> DirectDraftParseResult.Success(titles)
        }
    }
}
