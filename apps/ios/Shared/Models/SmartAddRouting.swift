import Foundation

nonisolated enum SmartDraftTarget: Equatable, Hashable, Sendable {
    case inbox
    case personal(listId: String)
    case shared(listId: String, membershipInstanceId: String)
}

nonisolated enum DirectDraftParseError: Error, Equatable, Sendable {
    case empty
    case tooManyLines
    case lineTooLong

    var message: String {
        switch self {
        case .empty:
            return "请输入待办内容"
        case .tooManyLines:
            return "直接添加一次最多支持 20 条待办，请减少行数或使用智能识别"
        case .lineTooLong:
            return "单条待办标题不能超过 200 个字符，请换行拆分或使用智能识别"
        }
    }
}

nonisolated enum SmartAddRouting {
    static let maxDirectDrafts = 20
    static let maxDirectTitleLength = 200
    // <smart-add-topics:start>
    static let topics: [[String]] = [
        ["购物", "采购", "买", "超市"],
        ["工作", "开会", "会议", "周报", "月报", "季度报告", "汇报"],
        ["运动", "健身", "跑步", "游泳", "训练"],
        ["bug", "闪退", "崩溃", "修复"],
        ["学习", "复习", "背单词", "课程"],
    ]
    // <smart-add-topics:end>

    private static func isAsciiAlphaNum(_ scalar: Unicode.Scalar) -> Bool {
        (scalar.value >= 97 && scalar.value <= 122) || (scalar.value >= 48 && scalar.value <= 57)
    }

    static func containsToken(_ haystack: String, _ needle: String) -> Bool {
        let text = haystack
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .precomposedStringWithCanonicalMapping
            .lowercased()
        let token = needle
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .precomposedStringWithCanonicalMapping
            .lowercased()
        guard !text.isEmpty, !token.isEmpty else { return false }

        let textScalars = Array(text.unicodeScalars)
        let tokenScalars = Array(token.unicodeScalars)
        guard tokenScalars.count <= textScalars.count else { return false }

        let startsAscii = isAsciiAlphaNum(tokenScalars[0])
        let endsAscii = isAsciiAlphaNum(tokenScalars[tokenScalars.count - 1])
        if !startsAscii && !endsAscii {
            return text.contains(token)
        }

        let limit = textScalars.count - tokenScalars.count
        for idx in 0...limit {
            var matched = true
            for offset in 0..<tokenScalars.count where textScalars[idx + offset] != tokenScalars[offset] {
                matched = false
                break
            }
            guard matched else { continue }
            let after = idx + tokenScalars.count
            let leftOk = !startsAscii || idx == 0 || !isAsciiAlphaNum(textScalars[idx - 1])
            let rightOk = !endsAscii || after == textScalars.count || !isAsciiAlphaNum(textScalars[after])
            if leftOk && rightOk {
                return true
            }
        }
        return false
    }

    static func matchesTopic(_ title: String, _ name: String) -> Bool {
        let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanTitle.isEmpty, !cleanName.isEmpty else { return false }
        if containsToken(cleanTitle, cleanName) {
            return true
        }
        let lowerName = cleanName.precomposedStringWithCanonicalMapping.lowercased()
        return topics.contains { words in
            words.contains { $0.lowercased() == lowerName }
                && words.contains { containsToken(cleanTitle, $0) }
        }
    }

    static func suggestList(title: String, personalLists: [(id: String, title: String)]) -> String? {
        let matches = personalLists.filter { matchesTopic(title, $0.title) }
        return matches.count == 1 ? matches[0].id : nil
    }

    static func suggestTags(
        title: String,
        candidateTags: [String],
        explicitTags: [String] = [],
        presetTag: String? = nil
    ) -> [String] {
        let explicitKeys = Set(
            explicitTags
                .map { TodoTagHelper.normalizeSingle($0, maxCodePoints: nil).lowercased() }
                .filter { !$0.isEmpty }
        )

        let cleanPreset: String? = presetTag.flatMap { raw in
            let clean = TodoTagHelper.normalizeSingle(raw, maxCodePoints: nil)
            guard !clean.isEmpty,
                  clean.unicodeScalars.count <= TodoTagHelper.maxLength,
                  !explicitKeys.contains(clean.lowercased())
            else { return nil }
            return clean
        }
        let presetKey = cleanPreset?.lowercased()

        var suggestions: [String] = []
        var seen: Set<String> = []
        for raw in candidateTags {
            let clean = TodoTagHelper.normalizeSingle(raw, maxCodePoints: nil)
            guard !clean.isEmpty, clean.unicodeScalars.count <= TodoTagHelper.maxLength else { continue }
            let key = clean.lowercased()
            if explicitKeys.contains(key) || key == presetKey || seen.contains(key) {
                continue
            }
            seen.insert(key)
            if matchesTopic(title, clean) {
                suggestions.append(clean)
                if suggestions.count >= 2 {
                    break
                }
            }
        }

        let combined = cleanPreset.map { [$0] + suggestions } ?? suggestions
        return Array(combined.prefix(TodoTagHelper.maxCount))
    }

    static func normalizeCombinedTags(explicitTags: [String], inheritedTags: [String]) -> [String] {
        TodoTagHelper.normalize(
            explicitTags + inheritedTags,
            maxItems: TodoTagHelper.maxCount,
            maxCodePoints: TodoTagHelper.maxLength
        )
    }

    static func formatPartialSaveError(savedCount: Int, remainingCount: Int, detail: String) -> String {
        if savedCount > 0 {
            return "已保存前 \(savedCount) 条待办，剩余 \(remainingCount) 条未保存：\(detail)"
        }
        return detail
    }

    static func parseDirectDraftTitles(_ raw: String) -> Result<[String], DirectDraftParseError> {
        let normalized = raw
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        let titles = normalized
            .components(separatedBy: "\n")
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        guard !titles.isEmpty else {
            return .failure(.empty)
        }
        guard titles.count <= maxDirectDrafts else {
            return .failure(.tooManyLines)
        }
        guard titles.allSatisfy({ $0.utf16.count <= maxDirectTitleLength }) else {
            return .failure(.lineTooLong)
        }
        return .success(titles)
    }
}
