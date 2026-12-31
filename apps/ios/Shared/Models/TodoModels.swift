import Foundation

nonisolated enum TodoStatus: String, Codable, Sendable, CaseIterable {
    case notStarted
    case inProgress
    case completed
    case waitingOnOthers
    case deferred

    var displayLabel: String {
        switch self {
        case .notStarted: "未开始"
        case .inProgress: "进行中"
        case .completed: "已完成"
        case .waitingOnOthers: "等待他人"
        case .deferred: "已推迟"
        }
    }

    var secondaryStatusLabel: String? {
        switch self {
        case .inProgress, .waitingOnOthers, .deferred:
            displayLabel
        case .notStarted, .completed:
            nil
        }
    }

    var secondaryStatusSymbolName: String? {
        switch self {
        case .inProgress: "play.circle"
        case .waitingOnOthers: "hourglass"
        case .deferred: "pause.circle"
        case .notStarted, .completed: nil
        }
    }

    static func resolvedDisplayStatus(_ status: TodoStatus, isVisuallyCompleted: Bool) -> TodoStatus {
        isVisuallyCompleted ? .completed : status
    }

    static func fromWire(_ value: String?) -> TodoStatus {
        guard let value else { return .notStarted }
        return TodoStatus(rawValue: value) ?? .notStarted
    }
}

nonisolated enum TodoImportance: String, Codable, Sendable, CaseIterable {
    case low
    case normal
    case high

    static func fromWire(_ value: String?) -> TodoImportance {
        guard let value else { return .normal }
        return TodoImportance(rawValue: value) ?? .normal
    }
}

nonisolated enum TodoRecordKind: String, Codable, Sendable {
    case list
    case task

    static func fromWire(_ value: String) -> TodoRecordKind? {
        TodoRecordKind(rawValue: value)
    }
}

nonisolated struct TodoDateTime: Equatable, Hashable, Sendable {
    var dateTime: String
    var timeZone: String?
}

nonisolated struct TodoReminderEntry: Equatable, Hashable, Sendable, Identifiable {
    nonisolated static let primaryId = "primary"
    nonisolated static let maxPerTask = 5

    var id: String
    var dateTime: String
    var timeZone: String?

    var asDateTime: TodoDateTime {
        TodoDateTime(dateTime: dateTime, timeZone: timeZone)
    }
}

nonisolated enum TodoReminderNormalizer {
    struct NormalizedResult: Equatable, Sendable {
        var isReminderOn: Bool
        var primary: TodoDateTime?
        var additional: [TodoReminderEntry]
    }

    static func effectiveReminders(
        isReminderOn: Bool,
        reminderDateTime: TodoDateTime?,
        additionalReminders: [TodoReminderEntry]
    ) -> [TodoReminderEntry] {
        guard isReminderOn else { return [] }
        var candidates: [(entry: TodoReminderEntry, order: Int, instant: Date?, fallbackKey: String)] = []
        var order = 0

        if let reminderDateTime {
            let dt = reminderDateTime.dateTime.trimmingCharacters(in: .whitespacesAndNewlines)
            if !dt.isEmpty {
                let tz = reminderDateTime.timeZone?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty
                let parsed = TodoDateUtils.parseLocalDateTime(TodoDateTime(dateTime: dt, timeZone: tz))
                candidates.append((
                    TodoReminderEntry(id: TodoReminderEntry.primaryId, dateTime: dt, timeZone: tz),
                    order,
                    parsed,
                    "\(dt)|\(tz ?? "")"
                ))
                order += 1
            }
        }

        for raw in additionalReminders {
            let dt = raw.dateTime.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !dt.isEmpty else { continue }
            let tz = raw.timeZone?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty
            let trimmedId = raw.id.trimmingCharacters(in: .whitespacesAndNewlines)
            let id = (!trimmedId.isEmpty && trimmedId.lowercased() != TodoReminderEntry.primaryId)
                ? trimmedId
                : "rem-\(order + 1)"
            let parsed = TodoDateUtils.parseLocalDateTime(TodoDateTime(dateTime: dt, timeZone: tz))
            candidates.append((
                TodoReminderEntry(id: id, dateTime: dt, timeZone: tz),
                order,
                parsed,
                "\(dt)|\(tz ?? "")"
            ))
            order += 1
        }

        return dedupAndSort(candidates).prefix(TodoReminderEntry.maxPerTask).map(\.entry)
    }

    static func normalize(_ entries: [TodoReminderEntry]) -> NormalizedResult {
        var candidates: [(entry: TodoReminderEntry, order: Int, instant: Date?, fallbackKey: String)] = []
        var order = 0
        for raw in entries {
            let dt = raw.dateTime.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !dt.isEmpty else { continue }
            let tz = raw.timeZone?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty
            let trimmedId = raw.id.trimmingCharacters(in: .whitespacesAndNewlines)
            let parsed = TodoDateUtils.parseLocalDateTime(TodoDateTime(dateTime: dt, timeZone: tz))
            candidates.append((
                TodoReminderEntry(id: trimmedId, dateTime: dt, timeZone: tz),
                order,
                parsed,
                "\(dt)|\(tz ?? "")"
            ))
            order += 1
        }

        let ordered = Array(dedupAndSort(candidates).prefix(TodoReminderEntry.maxPerTask))
        guard let first = ordered.first else {
            return NormalizedResult(isReminderOn: false, primary: nil, additional: [])
        }
        let primary = TodoDateTime(dateTime: first.entry.dateTime, timeZone: first.entry.timeZone)
        if ordered.count == 1 {
            return NormalizedResult(isReminderOn: true, primary: primary, additional: [])
        }

        var usedIds = Set<String>([TodoReminderEntry.primaryId])
        let additional = ordered.dropFirst().map { item -> TodoReminderEntry in
            var id = item.entry.id
            if id.isEmpty || id.lowercased() == TodoReminderEntry.primaryId || usedIds.contains(id) || id.unicodeScalars.count > 64 {
                id = UUID().uuidString.lowercased()
            }
            usedIds.insert(id)
            return TodoReminderEntry(id: id, dateTime: item.entry.dateTime, timeZone: item.entry.timeZone)
        }
        return NormalizedResult(isReminderOn: true, primary: primary, additional: additional)
    }

    private static func dedupAndSort(
        _ candidates: [(entry: TodoReminderEntry, order: Int, instant: Date?, fallbackKey: String)]
    ) -> [(entry: TodoReminderEntry, order: Int, instant: Date?, fallbackKey: String)] {
        var seenInstants = Set<Int64>()
        var seenFallback = Set<String>()
        var deduped: [(entry: TodoReminderEntry, order: Int, instant: Date?, fallbackKey: String)] = []
        for item in candidates {
            if let instant = item.instant {
                let bucketMs = Int64((instant.timeIntervalSince1970 * 1000.0).rounded())
                if !seenInstants.insert(bucketMs).inserted { continue }
            } else {
                if !seenFallback.insert(item.fallbackKey).inserted { continue }
            }
            deduped.append(item)
        }
        return deduped.sorted { lhs, rhs in
            switch (lhs.instant, rhs.instant) {
            case let (l?, r?) where l != r: return l < r
            case (_?, nil): return true
            case (nil, _?): return false
            default: return lhs.order < rhs.order
            }
        }
    }
}

nonisolated struct TodoBody: Equatable, Hashable, Sendable {
    var content: String
    var contentType: String

    init(content: String, contentType: String = "text") {
        self.content = content
        self.contentType = contentType
    }
}

nonisolated struct TodoChecklistItem: Equatable, Hashable, Sendable, Identifiable {
    var localIdentity: String {
        if let id, !id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return id
        }
        return "\(displayName)::\(isChecked)"
    }

    var id: String?
    var displayName: String
    var isChecked: Bool
    var rawJson: String?

    init(
        id: String? = nil,
        displayName: String,
        isChecked: Bool = false,
        rawJson: String? = nil
    ) {
        self.id = id
        self.displayName = displayName
        self.isChecked = isChecked
        self.rawJson = rawJson
    }
}

nonisolated enum TodoChecklistChange: Sendable, Equatable {
    case added(TodoChecklistItem)
    case renamed(id: String, displayName: String)
    case setChecked(id: String, isChecked: Bool)
    case removed(id: String)
    case reordered(orderedIds: [String])
}

nonisolated struct TodoCloudAttachment: Codable, Equatable, Hashable, Sendable, Identifiable {
    var id: String
    var name: String
    var contentType: String
    var size: Int64
    var sha256: String
    var width: Int?
    var height: Int?
    var createdAt: String?
}

nonisolated struct TodoLinkedResource: Equatable, Hashable, Sendable {
    var id: String?
    var webUrl: String?
    var applicationName: String?
    var displayName: String?
    var externalId: String?

    var safeHttpsURL: URL? {
        guard let raw = webUrl?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty,
              let components = URLComponents(string: raw),
              components.scheme?.lowercased() == "https",
              let host = components.host, !host.isEmpty
        else {
            return nil
        }
        return components.url
    }
}

nonisolated enum TodoRecurrencePreset: String, CaseIterable, Sendable, Identifiable {
    case none
    case daily
    case weekdays
    case weekly
    case monthly
    case yearly

    var id: String { rawValue }

    var label: String {
        switch self {
        case .none: return "不重复"
        case .daily: return "每天"
        case .weekdays: return "工作日"
        case .weekly: return "每周"
        case .monthly: return "每月"
        case .yearly: return "每年"
        }
    }
}

nonisolated struct TodoRecurrencePattern: Equatable, Hashable, Sendable {
    var type: String // daily | weekly | absoluteMonthly | relativeMonthly | absoluteYearly | relativeYearly
    var interval: Int
    var daysOfWeek: [String]
    var dayOfMonth: Int?
    var month: Int?
    var index: String?
    var firstDayOfWeek: String?

    init(
        type: String,
        interval: Int,
        daysOfWeek: [String] = [],
        dayOfMonth: Int? = nil,
        month: Int? = nil,
        index: String? = nil,
        firstDayOfWeek: String? = nil
    ) {
        self.type = type
        self.interval = interval
        self.daysOfWeek = daysOfWeek
        self.dayOfMonth = dayOfMonth
        self.month = month
        self.index = index
        self.firstDayOfWeek = firstDayOfWeek
    }
}

nonisolated struct TodoRecurrenceRange: Equatable, Hashable, Sendable {
    var type: String // noEnd | endDate | numbered
    var startDate: String?
    var endDate: String?
    var numberOfOccurrences: Int?
}

nonisolated struct TodoRecurrence: Equatable, Hashable, Sendable {
    var pattern: TodoRecurrencePattern
    var range: TodoRecurrenceRange?
    var rawJson: String

    private static let orderedWeekdays: [(String, String)] = [
        ("monday", "一"),
        ("tuesday", "二"),
        ("wednesday", "三"),
        ("thursday", "四"),
        ("friday", "五"),
        ("saturday", "六"),
        ("sunday", "日"),
    ]

    private static let weekdayShortMap: [String: String] = Dictionary(
        uniqueKeysWithValues: orderedWeekdays
    )

    private static func formatRelativeIndex(_ index: String?) -> String {
        switch index?.lowercased() {
        case "second": return "第 2 个"
        case "third": return "第 3 个"
        case "fourth": return "第 4 个"
        case "last": return "最后一个"
        default: return "第 1 个"
        }
    }

    var displayLabel: String {
        let interval = max(1, pattern.interval)
        let rawDays = pattern.daysOfWeek.map { $0.lowercased() }
        let normalizedDays = Set(rawDays)
        let orderedShort = Self.orderedWeekdays
            .filter { normalizedDays.contains($0.0) }
            .map(\.1)
            .joined(separator: "、")

        let base: String
        switch pattern.type.lowercased() {
        case "daily":
            base = interval == 1 ? "每天" : "每 \(interval) 天"
        case "weekly":
            if interval == 1 && normalizedDays == ["monday", "tuesday", "wednesday", "thursday", "friday"] {
                base = "工作日"
            } else if !orderedShort.isEmpty && (normalizedDays.count > 1 || interval > 1) {
                base = interval == 1 ? "每周\(orderedShort)" : "每 \(interval) 周的周\(orderedShort)"
            } else {
                base = interval == 1 ? "每周" : "每 \(interval) 周"
            }
        case "absolutemonthly":
            base = interval == 1 ? "每月" : "每 \(interval) 个月"
        case "relativemonthly":
            let prefix = interval == 1 ? "每月" : "每 \(interval) 个月"
            if let first = rawDays.first, let short = Self.weekdayShortMap[first] {
                base = "\(prefix)\(Self.formatRelativeIndex(pattern.index))周\(short)"
            } else {
                base = prefix
            }
        case "absoluteyearly":
            base = interval == 1 ? "每年" : "每 \(interval) 年"
        case "relativeyearly":
            let prefix = interval == 1 ? "每年" : "每 \(interval) 年"
            let monthPart = (pattern.month.map { (1...12).contains($0) ? " \($0) 月" : "" }) ?? ""
            if let first = rawDays.first, let short = Self.weekdayShortMap[first] {
                base = "\(prefix)\(monthPart)\(Self.formatRelativeIndex(pattern.index))周\(short)"
            } else {
                base = prefix
            }
        default:
            base = "重复"
        }

        if let range {
            switch range.type.lowercased() {
            case "enddate":
                if let end = range.endDate, !end.isEmpty {
                    return "\(base) · 至 \(end)"
                }
            case "numbered":
                if let count = range.numberOfOccurrences {
                    return "\(base) · 共 \(count) 次"
                }
            default:
                break
            }
        }
        return base
    }

    var preset: TodoRecurrencePreset {
        if let range, range.type.lowercased() != "noend" {
            return .none
        }
        let interval = max(1, pattern.interval)
        let normalizedDays = Set(pattern.daysOfWeek.map { $0.lowercased() })
        guard interval == 1 else { return .none }
        switch pattern.type.lowercased() {
        case "daily": return .daily
        case "weekly":
            if normalizedDays == ["monday", "tuesday", "wednesday", "thursday", "friday"] {
                return .weekdays
            }
            if normalizedDays.count <= 1 {
                return .weekly
            }
            return .none
        case "absolutemonthly": return .monthly
        case "absoluteyearly": return .yearly
        default: return .none
        }
    }

    var isCustom: Bool {
        preset == .none
    }
}

nonisolated struct TodoListGroupRef: Equatable, Hashable, Sendable, Identifiable {
    var id: String
    var name: String
}

nonisolated struct TodoListValue: Equatable, Hashable, Sendable {
    var title: String
    var groupId: String?
    var groupName: String?
    var rawJson: String
}

nonisolated struct TodoTagMergeResult: Equatable, Sendable {
    let next: [String]
    let error: String?
}

nonisolated struct TodoTagCount: Equatable, Hashable, Sendable {
    let label: String
    let count: Int
}

nonisolated enum TodoTagFilter: Equatable, Hashable, Sendable {
    case all
    case uncategorized
    case tag(String)

    var selectedTagString: String? {
        if case let .tag(value) = self { return value }
        return nil
    }
}

nonisolated enum TodoTaskViewMode: String, Codable, CaseIterable, Sendable {
    case flat
    case byTag
}

nonisolated struct TodoQuickAddParseResult: Equatable, Sendable {
    let title: String
    let tags: [String]
}

nonisolated struct TodoTrailingTagQuery: Equatable, Sendable {
    let query: String
    let tokenRange: Range<String.Index>
}

nonisolated struct TodoTagGroupBucket<Item>: Identifiable {
    let id: String
    let label: String
    let tag: String?
    let isPinned: Bool
    let isUncategorized: Bool
    var items: [Item]
}

nonisolated enum TodoTagHelper {
    static let maxCount = 10
    static let maxLength = 32
    static let maxGroupTags = 50
    static let uncategorizedLabel = "未分类"
    static let viewModeDefaultsKey = "yunle.todo.viewModeByKey.v1"
    static let presets: [String] = [
        "红色类别",
        "橙色类别",
        "黄色类别",
        "绿色类别",
        "蓝色类别",
        "紫色类别",
    ]

    private static let presetColorAliases: [String: Int] = [
        "红色类别": 0,
        "red category": 0,
        "red": 0,
        "红色": 0,
        "橙色类别": 1,
        "orange category": 1,
        "orange": 1,
        "橙色": 1,
        "黄色类别": 2,
        "yellow category": 2,
        "yellow": 2,
        "黄色": 2,
        "绿色类别": 3,
        "green category": 3,
        "green": 3,
        "绿色": 3,
        "蓝色类别": 4,
        "blue category": 4,
        "blue": 4,
        "蓝色": 4,
        "紫色类别": 5,
        "purple category": 5,
        "purple": 5,
        "紫色": 5,
    ]

    static func containsUnsafeCharacters(_ raw: String) -> Bool {
        raw.unicodeScalars.contains { $0.value == 0 }
    }

    static func stripUnsafeCharacters(_ raw: String) -> String {
        guard containsUnsafeCharacters(raw) else { return raw }
        return String(String.UnicodeScalarView(raw.unicodeScalars.filter { $0.value != 0 }))
    }

    private static func truncateByCodePoints(_ str: String, maxCodePoints: Int) -> String {
        let scalars = str.unicodeScalars
        guard scalars.count > maxCodePoints else { return str }
        let prefix = String(String.UnicodeScalarView(scalars.prefix(maxCodePoints)))
        return prefix.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func singleLineTag(_ raw: String) -> String {
        let nfc = stripUnsafeCharacters(raw).precomposedStringWithCanonicalMapping
        // Most stored tags already fit on one line. Avoid a regex search on every list render.
        guard nfc.utf8.contains(where: { $0 == 9 || $0 == 10 || $0 == 13 }) else { return nfc }
        return nfc.replacingOccurrences(of: "[\\r\\n\\t]+", with: " ", options: .regularExpression)
    }

    static func normalizeSingle(_ raw: String, maxCodePoints: Int? = nil) -> String {
        let collapsed = singleLineTag(raw)
        let strippedLeading = collapsed.drop(while: { ch in
            ch == "#" || ch == "＃" || ch.unicodeScalars.allSatisfy { CharacterSet.whitespacesAndNewlines.contains($0) }
        })
        let cleaned = String(strippedLeading).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty else { return "" }
        if let maxCodePoints {
            return truncateByCodePoints(cleaned, maxCodePoints: maxCodePoints)
        }
        return cleaned
    }

    /// Losslessly read stored/imported tags without truncating legacy lengths.
    static func readTaskTags(_ raw: [String]) -> [String] {
        var result: [String] = []
        var seen: Set<String> = []
        for item in raw {
            let cleaned = singleLineTag(item).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !cleaned.isEmpty else { continue }
            let key = cleaned.lowercased()
            guard !seen.contains(key) else { continue }
            seen.insert(key)
            result.append(cleaned)
        }
        return result
    }

    static func normalize(
        _ raw: [String],
        maxItems: Int = maxCount,
        maxCodePoints: Int? = maxLength
    ) -> [String] {
        var result: [String] = []
        var seen: Set<String> = []
        for item in raw {
            let cleaned = normalizeSingle(item, maxCodePoints: maxCodePoints)
            guard !cleaned.isEmpty else { continue }
            let key = cleaned.lowercased()
            guard !seen.contains(key) else { continue }
            seen.insert(key)
            result.append(cleaned)
            if result.count >= maxItems {
                break
            }
        }
        return result
    }

    /// Exact lowercase key for stored/legacy tags without stripping leading '#'.
    static func tagKey(_ raw: String) -> String {
        singleLineTag(raw).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    static func canonicalKey(_ raw: String) -> String {
        normalizeSingle(raw, maxCodePoints: nil).lowercased()
    }

    static func mergeNewTag(existing: [String], rawInput: String) -> TodoTagMergeResult {
        if containsUnsafeCharacters(rawInput) {
            return TodoTagMergeResult(next: existing, error: "标签包含无效字符")
        }
        let cleaned = normalizeSingle(rawInput, maxCodePoints: nil)
        guard !cleaned.isEmpty else {
            return TodoTagMergeResult(next: existing, error: nil)
        }
        if cleaned.unicodeScalars.count > maxLength {
            return TodoTagMergeResult(next: existing, error: "单个标签不能超过 \(maxLength) 个字符")
        }
        let key = cleaned.lowercased()
        if existing.contains(where: { tagKey($0) == key }) {
            return TodoTagMergeResult(next: existing, error: nil)
        }
        if existing.count >= maxCount {
            return TodoTagMergeResult(next: existing, error: "每条待办最多添加 \(maxCount) 个标签")
        }
        return TodoTagMergeResult(next: existing + [cleaned], error: nil)
    }

    static func matchesSearch(tags: [String], query: String) -> Bool {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        let nfc = stripUnsafeCharacters(trimmed).precomposedStringWithCanonicalMapping
        let needle = String(
            nfc.drop(while: { ch in
                ch == "#" || ch == "＃" || ch.unicodeScalars.allSatisfy { CharacterSet.whitespacesAndNewlines.contains($0) }
            })
        )
        .trimmingCharacters(in: .whitespacesAndNewlines)
        .lowercased()
        guard !needle.isEmpty else { return false }
        return readTaskTags(tags).contains { $0.lowercased().contains(needle) }
    }

    static func tagCountsFromLists(_ tagLists: [[String]]) -> [TodoTagCount] {
        var counts: [String: TodoTagCount] = [:]
        for list in tagLists {
            for tag in readTaskTags(list) {
                let key = tag.lowercased()
                if let existing = counts[key] {
                    counts[key] = TodoTagCount(label: existing.label, count: existing.count + 1)
                } else {
                    counts[key] = TodoTagCount(label: tag, count: 1)
                }
            }
        }
        return counts.values.sorted { lhs, rhs in
            if lhs.count != rhs.count {
                return lhs.count > rhs.count
            }
            return lhs.label.localizedStandardCompare(rhs.label) == .orderedAscending
        }
    }

    static func availableTags(from tasks: [TodoTaskItem]) -> [String] {
        tagCountsFromLists(tasks.map(\.value.tags)).map(\.label)
    }

    static func colorIndex(for name: String) -> Int {
        let canonical = canonicalKey(name)
        let key = canonical.isEmpty ? tagKey(name) : canonical
        if let presetIndex = presetColorAliases[key] {
            return presetIndex
        }
        var hash: UInt32 = 0
        for unit in key.utf16 {
            hash = hash &* 31 &+ UInt32(unit)
        }
        return Int(hash % 6)
    }

    static func normalizeGroupTags(_ rawTags: [String]) -> [String] {
        normalize(rawTags, maxItems: maxGroupTags, maxCodePoints: maxLength)
    }

    static func viewMode(forKey viewKey: String, defaults: UserDefaults = .standard) -> TodoTaskViewMode {
        guard let map = defaults.dictionary(forKey: viewModeDefaultsKey) as? [String: String],
              let raw = map[viewKey],
              let mode = TodoTaskViewMode(rawValue: raw)
        else {
            return .flat
        }
        return mode
    }

    static func setViewMode(_ mode: TodoTaskViewMode, forKey viewKey: String, defaults: UserDefaults = .standard) {
        var map = (defaults.dictionary(forKey: viewModeDefaultsKey) as? [String: String]) ?? [:]
        map[viewKey] = mode.rawValue
        defaults.set(map, forKey: viewModeDefaultsKey)
    }

    private static let quickAddTagTokenRegex = try! NSRegularExpression(pattern: "(?:^|\\s)([#＃][^\\s#＃]+)")
    private static let trailingTagQueryRegex = try! NSRegularExpression(pattern: "(?:^|\\s)([#＃]([^\\s#＃]*))$")

    static func parseQuickAddTags(
        _ rawInput: String,
        presetTags: [String] = []
    ) -> TodoQuickAddParseResult {
        let trimmed = rawInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return TodoQuickAddParseResult(title: "", tags: readTaskTags(presetTags))
        }

        let nsRange = NSRange(trimmed.startIndex..<trimmed.endIndex, in: trimmed)
        let matches = quickAddTagTokenRegex.matches(in: trimmed, range: nsRange)
        if matches.isEmpty {
            return TodoQuickAddParseResult(title: trimmed, tags: readTaskTags(presetTags))
        }

        var extracted: [String] = []
        var stripped = trimmed
        for match in matches.reversed() {
            guard let tokenRange = Range(match.range(at: 1), in: stripped) else { continue }
            let token = String(stripped[tokenRange])
            let clean = normalizeSingle(token, maxCodePoints: maxLength)
            if !clean.isEmpty {
                extracted.insert(clean, at: 0)
                stripped.removeSubrange(tokenRange)
            }
        }

        let collapsedTitle = stripped
            .replacingOccurrences(of: "[ \\t]{2,}", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)

        guard !collapsedTitle.isEmpty else {
            return TodoQuickAddParseResult(title: trimmed, tags: readTaskTags(presetTags))
        }

        let normalizedExtracted = normalize(extracted, maxItems: maxCount, maxCodePoints: maxLength)
        let merged = mergePresetAndExtractedTags(presetTags: presetTags, extractedTags: normalizedExtracted)
        return TodoQuickAddParseResult(title: collapsedTitle, tags: merged)
    }

    private static func mergePresetAndExtractedTags(presetTags: [String], extractedTags: [String]) -> [String] {
        var result = readTaskTags(presetTags)
        var seen = Set(result.map { tagKey($0) })
        for tag in extractedTags {
            let key = tag.lowercased()
            if !seen.contains(key) {
                seen.insert(key)
                result.append(tag)
                if result.count >= maxCount {
                    break
                }
            }
        }
        return result
    }

    static func detectTrailingTagQuery(_ rawInput: String) -> TodoTrailingTagQuery? {
        let nsRange = NSRange(rawInput.startIndex..<rawInput.endIndex, in: rawInput)
        guard let match = trailingTagQueryRegex.firstMatch(in: rawInput, range: nsRange),
              let tokenRange = Range(match.range(at: 1), in: rawInput),
              let queryRange = Range(match.range(at: 2), in: rawInput)
        else {
            return nil
        }
        let query = normalizeSingle(String(rawInput[queryRange]), maxCodePoints: nil)
        return TodoTrailingTagQuery(query: query, tokenRange: tokenRange)
    }

    static func autocompleteCandidates(
        query: String,
        groupTags: [String] = [],
        existingTags: [String] = [],
        excludeTags: [String] = [],
        limit: Int = 8
    ) -> [String] {
        let needle = normalizeSingle(query, maxCodePoints: nil).lowercased()
        let excluded = Set(excludeTags.map { tagKey($0) }.filter { !$0.isEmpty })
        var seen: Set<String> = []
        var result: [String] = []
        for raw in groupTags + existingTags + presets {
            let clean = normalizeSingle(raw, maxCodePoints: nil)
            guard !clean.isEmpty else { continue }
            let key = clean.lowercased()
            guard !seen.contains(key), !excluded.contains(key) else { continue }
            if !needle.isEmpty && !key.contains(needle) { continue }
            seen.insert(key)
            result.append(clean)
            if result.count >= limit { break }
        }
        return result
    }

    static func applyTagAutocomplete(_ rawInput: String, selectedTag: String) -> String {
        let cleanTag = normalizeSingle(selectedTag, maxCodePoints: maxLength)
        guard !cleanTag.isEmpty else { return rawInput }
        guard let trailing = detectTrailingTagQuery(rawInput) else {
            let prefix = rawInput.replacingOccurrences(of: "\\s+$", with: "", options: .regularExpression)
            return prefix.isEmpty ? "#\(cleanTag) " : "\(prefix) #\(cleanTag) "
        }
        var next = rawInput
        next.replaceSubrange(trailing.tokenRange, with: "#\(cleanTag) ")
        return next
    }

    static func groupTasksByTag<Item>(
        _ items: [Item],
        tagsForItem: (Item) -> [String],
        groupTags: [String] = [],
        tagFilter: TodoTagFilter = .all,
        searchQuery: String = ""
    ) -> [TodoTagGroupBucket<Item>] {
        let pinned = normalizeGroupTags(groupTags)
        var pinnedKeys: [String] = []
        var unpinnedKeys: [String] = []
        var bucketMap: [String: TodoTagGroupBucket<Item>] = [:]

        for tag in pinned {
            let key = tagKey(tag)
            guard !key.isEmpty, bucketMap[key] == nil else { continue }
            pinnedKeys.append(key)
            bucketMap[key] = TodoTagGroupBucket(
                id: "tag:\(key)",
                label: tag,
                tag: tag,
                isPinned: true,
                isUncategorized: false,
                items: []
            )
        }

        var uncategorized: [Item] = []

        for item in items {
            let cleanTags = readTaskTags(tagsForItem(item))
            guard !cleanTags.isEmpty else {
                uncategorized.append(item)
                continue
            }

            if let matchedPinned = pinnedKeys.first(where: { pKey in
                cleanTags.contains { tagKey($0) == pKey }
            }) {
                bucketMap[matchedPinned]?.items.append(item)
                continue
            }

            let firstTag = cleanTags[0]
            let firstKey = tagKey(firstTag)
            if bucketMap[firstKey] == nil {
                unpinnedKeys.append(firstKey)
                bucketMap[firstKey] = TodoTagGroupBucket(
                    id: "tag:\(firstKey)",
                    label: firstTag,
                    tag: firstTag,
                    isPinned: false,
                    isUncategorized: false,
                    items: []
                )
            }
            bucketMap[firstKey]?.items.append(item)
        }

        let hasSearch = !searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        // Preserve the explicit pinned order, independent of the newest task.
        let bucketOrder = pinnedKeys + unpinnedKeys.sorted { left, right in
            let a = presetColorAliases[left] ?? Int.max
            let b = presetColorAliases[right] ?? Int.max
            return a == b ? left.utf16.lexicographicallyPrecedes(right.utf16) : a < b
        }
        var result: [TodoTagGroupBucket<Item>] = []
        if tagFilter == .all && !hasSearch {
            for key in bucketOrder {
                guard let bucket = bucketMap[key] else { continue }
                if bucket.isPinned || !bucket.items.isEmpty {
                    result.append(bucket)
                }
            }
        } else {
            let filterKey = tagFilter.selectedTagString.map { tagKey($0) }
            for key in bucketOrder {
                guard let bucket = bucketMap[key] else { continue }
                if !bucket.items.isEmpty {
                    result.append(bucket)
                } else if !hasSearch, let filterKey, bucket.isPinned, bucket.tag.map({ tagKey($0) }) == filterKey {
                    result.append(bucket)
                }
            }
        }

        if !uncategorized.isEmpty {
            result.append(TodoTagGroupBucket(
                id: "uncategorized",
                label: uncategorizedLabel,
                tag: nil,
                isPinned: false,
                isUncategorized: true,
                items: uncategorized
            ))
        }

        return result
    }
}

nonisolated struct TodoTaskValue: Equatable, Hashable, Sendable {
    var title: String
    var status: TodoStatus = .notStarted
    var listId: String?
    var importance: TodoImportance = .normal
    var body: TodoBody?
    var dueDateTime: TodoDateTime?
    var completedDateTime: TodoDateTime?
    var reminderDateTime: TodoDateTime?
    var isReminderOn: Bool = false
    var additionalReminders: [TodoReminderEntry] = []
    var recurrence: TodoRecurrence?
    var myDayDate: String?
    var tags: [String] = []
    var checklistItems: [TodoChecklistItem] = []
    var linkedResources: [TodoLinkedResource] = []
    var attachments: [TodoCloudAttachment] = []
    var sortOrder: Double? = nil
    var hasNote: Bool = false
    var rawJson: String

    var effectiveReminders: [TodoReminderEntry] {
        TodoReminderNormalizer.effectiveReminders(
            isReminderOn: isReminderOn,
            reminderDateTime: reminderDateTime,
            additionalReminders: additionalReminders
        )
    }

    var hasActiveReminder: Bool {
        !effectiveReminders.isEmpty
    }

    var isCompleted: Bool { status == .completed }
    var isImportant: Bool { importance == .high }
    var checklistTotal: Int { checklistItems.count }
    var checklistDone: Int { checklistItems.filter(\.isChecked).count }
    var safeLinkedResources: [TodoLinkedResource] {
        linkedResources.filter { $0.safeHttpsURL != nil }
    }

    /// Extract YYYY-MM-DD local date key from dueDateTime if present.
    var dueDateKey: String? {
        guard let raw = dueDateTime?.dateTime, raw.count >= 10 else { return nil }
        let prefix = String(raw.prefix(10))
        let chars = Array(prefix)
        guard chars.count == 10, chars[4] == "-", chars[7] == "-" else { return nil }
        return prefix
    }

    func isInMyDay(today: Date = Date()) -> Bool {
        guard let myDayDate else { return false }
        return myDayDate == TodoDateUtils.todayKey(today: today)
    }

    func isCompletedToday(today: Date = Date(), calendar: Calendar? = nil) -> Bool {
        guard isCompleted, let completedAt = TodoDateUtils.parseCompletedDateTime(completedDateTime) else {
            return false
        }
        let cal = calendar ?? TodoDateUtils.gregorianCalendar()
        return TodoDateUtils.dateKey(from: completedAt, calendar: cal) == TodoDateUtils.todayKey(today: today, calendar: cal)
    }

    func matchesMyDayStrategy(_ strategy: MyDayDisplayStrategy, today: Date = Date()) -> Bool {
        if isInMyDay(today: today) { return true }
        switch strategy {
        case .includeOverdue:
            if TodoDateUtils.isDueToday(dueDateKey, today: today) { return true }
            guard TodoDateUtils.isDueTodayOrOverdue(dueDateKey, today: today) else { return false }
            return !isCompleted || isCompletedToday(today: today)
        case .todayOnly:
            return TodoDateUtils.isDueToday(dueDateKey, today: today)
        case .manualOnly:
            return false
        }
    }

    func isTodayOrMyDay(today: Date = Date()) -> Bool {
        matchesMyDayStrategy(.includeOverdue, today: today)
    }
}

nonisolated struct TodoRecord: Equatable, Hashable, Sendable {
    var id: String
    var kind: TodoRecordKind
    var version: Int
    var valueJson: String?
    var createdAt: String? = nil
    var updatedAt: String
    var deletedAt: String?
    var lastActivityAt: String? = nil
}

nonisolated struct QueuedMutation: Equatable, Hashable, Sendable {
    var uid: String
    var mutationId: String
    var id: String
    var kind: TodoRecordKind
    var version: Int
    var valueJson: String?
    var createdAt: Int64
    var attempts: Int = 0
    var lastError: String?
    var removeGroup: Bool = false
    var dependsOnMutationId: String? = nil
    var baseValueJson: String? = nil
}

nonisolated struct PartitionMeta: Equatable, Hashable, Sendable {
    var uid: String
    var cursor: String = "0"
    var lastSyncedAt: Int64?
}

nonisolated struct SidebarResponse: Decodable, Equatable, Sendable {
    var revision: Int
    var order: [String: [String]]
}

nonisolated struct SyncPageResponse: Equatable, Sendable {
    var sidebar: SidebarResponse? = nil
    var records: [TodoRecord]
    var cursor: String
    var hasMore: Bool
}

nonisolated struct MutationSuccessResponse: Equatable, Sendable {
    var record: TodoRecord
}

nonisolated struct SyncNotice: Equatable, Hashable, Sendable, Identifiable {
    enum Kind: String, Sendable {
        case conflict
        case error
    }

    var id: String
    var kind: Kind
    var message: String
}

nonisolated struct SyncRunResult: Equatable, Sendable {
    var sidebar: SidebarResponse? = nil
    var pulledCount: Int
    var flushedCount: Int
    var notices: [SyncNotice]
    var meta: PartitionMeta
}

nonisolated struct TodoListItem: Equatable, Hashable, Sendable, Identifiable {
    var id: String
    var version: Int
    var value: TodoListValue
    var createdAt: String? = nil
    var updatedAt: String
}

nonisolated struct TodoTaskItem: Equatable, Hashable, Sendable, Identifiable {
    var id: String
    var version: Int
    var value: TodoTaskValue
    var createdAt: String? = nil
    var updatedAt: String
    var lastActivityAt: String? = nil
}

nonisolated enum OptionalPatch<T: Sendable>: Sendable {
    case unchanged
    case set(T)
}

nonisolated enum TodoFilter: Hashable, Sendable {
    case today
    case important
    case planned
    case inbox
    case all
    case customList(String)

    var storageKey: String {
        switch self {
        case .today: return "today"
        case .important: return "important"
        case .planned: return "planned"
        case .inbox: return "inbox"
        case .all: return "all"
        case .customList(let id): return "list:\(id)"
        }
    }

    static func from(storageKey: String, validListIds: Set<String>) -> TodoFilter {
        switch storageKey {
        case "today": return .today
        case "important": return .important
        case "planned": return .planned
        case "inbox": return .inbox
        case "all": return .all
        default:
            if storageKey.hasPrefix("list:") {
                let id = String(storageKey.dropFirst("list:".count)).lowercased()
                if validListIds.contains(id) {
                    return .customList(id)
                }
                return .all
            }
            return .today
        }
    }
}

nonisolated enum MyDayDisplayStrategy: String, CaseIterable, Identifiable, Sendable {
    case includeOverdue
    case todayOnly
    case manualOnly

    var id: String { rawValue }

    var displayTitle: String {
        switch self {
        case .includeOverdue: return "手动 + 今日 + 逾期"
        case .todayOnly: return "手动 + 仅今日到期"
        case .manualOnly: return "仅手动加入"
        }
    }

    var shortTitle: String {
        displayTitle
    }

    var detailDescription: String {
        switch self {
        case .includeOverdue: return "手动加入、今天到期与已逾期（默认）"
        case .todayOnly: return "手动加入与今天到期（不含历史逾期）"
        case .manualOnly: return "仅显示手动加入「我的一天」的待办"
        }
    }

    static func fromRaw(_ raw: String?) -> MyDayDisplayStrategy {
        guard let raw, let value = MyDayDisplayStrategy(rawValue: raw) else {
            return .includeOverdue
        }
        return value
    }
}

nonisolated enum MyDayDisplayStrategyStorageKeys {
    static let preferenceKey = "todo.myDayDisplayStrategy.v1"
}

nonisolated enum MyDayDisplayStrategyPreferences {
    static func current(defaults: UserDefaults = TodoConfig.sharedDefaults) -> MyDayDisplayStrategy {
        MyDayDisplayStrategy.fromRaw(defaults.string(forKey: MyDayDisplayStrategyStorageKeys.preferenceKey))
    }

    static func set(_ strategy: MyDayDisplayStrategy, defaults: UserDefaults = TodoConfig.sharedDefaults) {
        defaults.set(strategy.rawValue, forKey: MyDayDisplayStrategyStorageKeys.preferenceKey)
    }
}

nonisolated enum StartupViewOption: String, CaseIterable, Identifiable, Sendable {
    case today
    case last
    case overview
    case all
    case inbox
    case important
    case planned

    var id: String { rawValue }

    static var platformOptions: [StartupViewOption] {
        #if os(iOS)
        return allCases
        #else
        return allCases.filter { $0 != .overview }
        #endif
    }

    var displayTitle: String {
        switch self {
        case .today: return "我的一天"
        case .last: return "上次打开的视图"
        case .overview: return "清单总览"
        case .all: return "全部待办"
        case .inbox: return "收集箱"
        case .important: return "重要"
        case .planned: return "计划内"
        }
    }

    static func fromRaw(_ raw: String?) -> StartupViewOption {
        guard let raw else { return .last }
        return StartupViewOption(rawValue: raw) ?? .today
    }
}

nonisolated enum StartupViewStorageKeys {
    static let preferenceKey = "todo.startupView.v1"

    static func lastViewKey(uid: String, serverOrigin: String? = SyncServer.active) -> String {
        "todo.lastView.v1.\(serverOrigin ?? "official").\(uid)"
    }
}

nonisolated struct ResolvedStartupTarget: Equatable, Sendable {
    var filter: TodoFilter
    var showOverview: Bool
    var pendingSharedListId: String?
}

nonisolated enum StartupViewPreferences {
    static func option(defaults: UserDefaults = .standard) -> StartupViewOption {
        StartupViewOption.fromRaw(defaults.string(forKey: StartupViewStorageKeys.preferenceKey))
    }

    static func setOption(_ option: StartupViewOption, defaults: UserDefaults = .standard) {
        defaults.set(option.rawValue, forKey: StartupViewStorageKeys.preferenceKey)
    }

    static func saveLastViewKey(
        _ key: String,
        uid: String,
        serverOrigin: String? = SyncServer.active,
        defaults: UserDefaults = .standard
    ) {
        let trimmed = key.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        defaults.set(trimmed, forKey: StartupViewStorageKeys.lastViewKey(uid: uid, serverOrigin: serverOrigin))
    }

    static func loadLastViewKey(
        uid: String,
        serverOrigin: String? = SyncServer.active,
        defaults: UserDefaults = .standard
    ) -> String? {
        defaults.string(forKey: StartupViewStorageKeys.lastViewKey(uid: uid, serverOrigin: serverOrigin))
    }

    static func resolve(
        option: StartupViewOption,
        lastViewKey: String?,
        validListIds: Set<String>,
        isAuthenticated: Bool,
        supportsOverview: Bool
    ) -> ResolvedStartupTarget {
        switch option {
        case .today:
            return ResolvedStartupTarget(filter: .today, showOverview: false, pendingSharedListId: nil)
        case .all:
            return ResolvedStartupTarget(filter: .all, showOverview: false, pendingSharedListId: nil)
        case .inbox:
            return ResolvedStartupTarget(filter: .inbox, showOverview: false, pendingSharedListId: nil)
        case .important:
            return ResolvedStartupTarget(filter: .important, showOverview: false, pendingSharedListId: nil)
        case .planned:
            return ResolvedStartupTarget(filter: .planned, showOverview: false, pendingSharedListId: nil)
        case .overview:
            return ResolvedStartupTarget(filter: .today, showOverview: supportsOverview, pendingSharedListId: nil)
        case .last:
            guard let raw = lastViewKey?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
                return ResolvedStartupTarget(filter: .today, showOverview: false, pendingSharedListId: nil)
            }
            if raw == "overview" {
                return ResolvedStartupTarget(filter: .today, showOverview: supportsOverview, pendingSharedListId: nil)
            }
            if raw.hasPrefix("shared:") {
                let sharedId = String(raw.dropFirst("shared:".count)).trimmingCharacters(in: .whitespacesAndNewlines)
                if isAuthenticated && !sharedId.isEmpty {
                    return ResolvedStartupTarget(filter: .today, showOverview: false, pendingSharedListId: sharedId)
                }
                return ResolvedStartupTarget(filter: .today, showOverview: false, pendingSharedListId: nil)
            }
            if raw.hasPrefix("list:") {
                let normalized = String(raw.dropFirst("list:".count)).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                let normalizedValid = Set(validListIds.map { $0.lowercased() })
                if !normalized.isEmpty && normalizedValid.contains(normalized) {
                    return ResolvedStartupTarget(filter: .customList(normalized), showOverview: false, pendingSharedListId: nil)
                }
                return ResolvedStartupTarget(filter: .today, showOverview: false, pendingSharedListId: nil)
            }
            switch raw {
            case "today":
                return ResolvedStartupTarget(filter: .today, showOverview: false, pendingSharedListId: nil)
            case "important":
                return ResolvedStartupTarget(filter: .important, showOverview: false, pendingSharedListId: nil)
            case "planned":
                return ResolvedStartupTarget(filter: .planned, showOverview: false, pendingSharedListId: nil)
            case "inbox":
                return ResolvedStartupTarget(filter: .inbox, showOverview: false, pendingSharedListId: nil)
            case "all":
                return ResolvedStartupTarget(filter: .all, showOverview: false, pendingSharedListId: nil)
            default:
                return ResolvedStartupTarget(filter: .today, showOverview: false, pendingSharedListId: nil)
            }
        }
    }
}

nonisolated enum TodoSortMode: String, CaseIterable, Sendable {
    case `default` = "default"
    case manual = "manual"
    case dueDate = "due"
    case importance = "importance"
    case updated = "updated"
    case created = "created"

    var label: String {
        switch self {
        case .default: return "默认排序"
        case .manual: return "手动排序"
        case .dueDate: return "按截止日期"
        case .importance: return "按重要性"
        case .updated: return "最近更新"
        case .created: return "按创建时间"
        }
    }
}

nonisolated struct TodoAttachmentQuota: Equatable, Sendable {
    var quotaBytes: Int64
    var usedBytes: Int64
    var todoUsedBytes: Int64
    var externalUsedBytes: Int64
    var reservedBytes: Int64
    var availableBytes: Int64
    var isOverQuota: Bool
}

nonisolated struct TodoEntitlementsAttachments: Equatable, Sendable {
    var enabled: Bool
    var maxUploadBytes: Int64
    var maxPerTask: Int
    var quotaUnavailable: Bool
    var quota: TodoAttachmentQuota?
}

nonisolated struct TodoEntitlementsLimits: Equatable, Sendable {
    var maxTasks: Int?
}

nonisolated struct TodoEntitlementsUsage: Equatable, Sendable {
    var activeTasks: Int
    var totalLiveTasks: Int
    var totalLiveLists: Int
}

nonisolated struct TodoSmartAddImageCapability: Equatable, Sendable {
    var enabled: Bool
    var maxImageBytes: Int
}

nonisolated struct TodoEntitlementsSnapshot: Equatable, Sendable {
    var tier: String // "self_hosted" | "member" | "free"
    var membershipActive: Bool
    var membershipStatus: String // "not_applicable" | "active" | "inactive" | "unavailable"
    var limits: TodoEntitlementsLimits
    var smartAddImage: TodoSmartAddImageCapability?
    var usage: TodoEntitlementsUsage
    var attachments: TodoEntitlementsAttachments

    init(
        tier: String,
        membershipActive: Bool,
        membershipStatus: String,
        limits: TodoEntitlementsLimits,
        smartAddImage: TodoSmartAddImageCapability? = nil,
        usage: TodoEntitlementsUsage,
        attachments: TodoEntitlementsAttachments
    ) {
        self.tier = tier
        self.membershipActive = membershipActive
        self.membershipStatus = membershipStatus
        self.limits = limits
        self.smartAddImage = smartAddImage
        self.usage = usage
        self.attachments = attachments
    }
}

nonisolated enum CompletedCleanupMode: String, Codable, Sendable {
    case olderThanDays = "older_than_days"
    case all
}

nonisolated enum CompletedCleanupPreset: String, CaseIterable, Identifiable, Sendable {
    case days30 = "30d"
    case days90 = "90d"
    case days365 = "365d"
    case all

    var id: String { rawValue }

    var title: String {
        switch self {
        case .days30: return "30 天前已完成"
        case .days90: return "90 天前已完成"
        case .days365: return "1 年前已完成"
        case .all: return "全部已完成"
        }
    }

    var subtitle: String {
        switch self {
        case .days30: return "保留近一个月的完成记录"
        case .days90: return "推荐：保留近一季度的完成记录"
        case .days365: return "保留近一年的完成记录"
        case .all: return "清空所有已勾选完成的待办"
        }
    }

    var mode: CompletedCleanupMode {
        self == .all ? .all : .olderThanDays
    }

    var olderThanDays: Int? {
        switch self {
        case .days30: return 30
        case .days90: return 90
        case .days365: return 365
        case .all: return nil
        }
    }
}

nonisolated struct CompletedCleanupRequest: Encodable, Sendable {
    var mode: CompletedCleanupMode
    var olderThanDays: Int?
    var dryRun: Bool
    var limit: Int?
}

nonisolated struct CompletedCleanupResponse: Equatable, Sendable {
    var mode: CompletedCleanupMode
    var olderThanDays: Int?
    var cutoffIso: String?
    var dryRun: Bool
    var matchedCount: Int
    var deletedCount: Int
    var remainingCount: Int
    var hasMore: Bool
    var affectedAttachmentCount: Int
    var cursor: String
    var usage: TodoEntitlementsUsage
}

nonisolated struct CompletedCleanupExecutionSummary: Equatable, Sendable {
    var matchedCount: Int
    var deletedCount: Int
    var affectedAttachmentCount: Int
    var isCloud: Bool
}

nonisolated enum CompletedCleanupTimestampHelper {
    static func parseIsoTimestamp(_ raw: String?) -> Date? {
        guard let raw = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return nil
        }
        let normalized = raw.replacingOccurrences(of: " ", with: "T")

        let isoWithFrac = ISO8601DateFormatter()
        isoWithFrac.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let d = isoWithFrac.date(from: normalized) { return d }

        let isoPlain = ISO8601DateFormatter()
        isoPlain.formatOptions = [.withInternetDateTime]
        if let d = isoPlain.date(from: normalized) { return d }

        let naiveFrac = DateFormatter()
        naiveFrac.locale = Locale(identifier: "en_US_POSIX")
        naiveFrac.timeZone = TimeZone(secondsFromGMT: 0)
        naiveFrac.dateFormat = "yyyy-MM-dd'T'HH:mm:ss.SSS"
        if let d = naiveFrac.date(from: normalized) { return d }

        let naivePlain = DateFormatter()
        naivePlain.locale = Locale(identifier: "en_US_POSIX")
        naivePlain.timeZone = TimeZone(secondsFromGMT: 0)
        naivePlain.dateFormat = "yyyy-MM-dd'T'HH:mm:ss"
        if let d = naivePlain.date(from: normalized) { return d }

        return nil
    }

    static func completedTimestamp(for task: TodoTaskItem) -> Date? {
        return parseIsoTimestamp(task.value.completedDateTime?.dateTime)
    }

    static func filterCompletedTasks(
        _ tasks: [TodoTaskItem],
        preset: CompletedCleanupPreset,
        now: Date = Date()
    ) -> [TodoTaskItem] {
        let cutoff: Date? = preset.olderThanDays.map { now.addingTimeInterval(-Double($0) * 86_400) }
        return tasks.filter { task in
            guard task.value.status == .completed else { return false }
            guard let cutoff else { return true }
            guard let completedAt = completedTimestamp(for: task) else { return false }
            return completedAt <= cutoff
        }
        .sorted { lhs, rhs in
            let lDate = completedTimestamp(for: lhs) ?? parseIsoTimestamp(lhs.updatedAt) ?? Date(timeIntervalSince1970: 0)
            let rDate = completedTimestamp(for: rhs) ?? parseIsoTimestamp(rhs.updatedAt) ?? Date(timeIntervalSince1970: 0)
            if lDate != rDate { return lDate < rDate }
            return lhs.id < rhs.id
        }
    }
}
