import Foundation

nonisolated enum TodoStatus: String, Codable, Sendable, CaseIterable {
    case notStarted
    case inProgress
    case completed
    case waitingOnOthers
    case deferred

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
    case setChecked(id: String, isChecked: Bool)
    case removed(id: String)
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

nonisolated struct TodoCategoryMergeResult: Equatable, Sendable {
    let next: [String]
    let error: String?
}

nonisolated struct TodoCategoryCount: Equatable, Hashable, Sendable {
    let label: String
    let count: Int
}

nonisolated enum TodoCategoryHelper {
    static let maxCount = 10
    static let maxLength = 32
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

    static func normalizeSingle(_ raw: String, maxCodePoints: Int? = nil) -> String {
        let nfc = stripUnsafeCharacters(raw).precomposedStringWithCanonicalMapping
        let collapsed = nfc.replacingOccurrences(of: "[\\r\\n\\t]+", with: " ", options: .regularExpression)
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

    /// Losslessly read stored/imported categories without truncating legacy lengths.
    static func readTaskCategories(_ raw: [String]) -> [String] {
        var result: [String] = []
        var seen: Set<String> = []
        for item in raw {
            let nfc = stripUnsafeCharacters(item).precomposedStringWithCanonicalMapping
            let cleaned = nfc
                .replacingOccurrences(of: "[\\r\\n\\t]+", with: " ", options: .regularExpression)
                .trimmingCharacters(in: .whitespacesAndNewlines)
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
        stripUnsafeCharacters(raw)
            .precomposedStringWithCanonicalMapping
            .replacingOccurrences(of: "[\\r\\n\\t]+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
    }

    static func canonicalKey(_ raw: String) -> String {
        normalizeSingle(raw, maxCodePoints: nil).lowercased()
    }

    static func mergeNewCategory(existing: [String], rawInput: String) -> TodoCategoryMergeResult {
        if containsUnsafeCharacters(rawInput) {
            return TodoCategoryMergeResult(next: existing, error: "标签包含无效字符")
        }
        let cleaned = normalizeSingle(rawInput, maxCodePoints: nil)
        guard !cleaned.isEmpty else {
            return TodoCategoryMergeResult(next: existing, error: nil)
        }
        if cleaned.unicodeScalars.count > maxLength {
            return TodoCategoryMergeResult(next: existing, error: "单个标签不能超过 \(maxLength) 个字符")
        }
        let key = cleaned.lowercased()
        if existing.contains(where: { tagKey($0) == key }) {
            return TodoCategoryMergeResult(next: existing, error: nil)
        }
        if existing.count >= maxCount {
            return TodoCategoryMergeResult(next: existing, error: "每条待办最多添加 \(maxCount) 个标签")
        }
        return TodoCategoryMergeResult(next: existing + [cleaned], error: nil)
    }

    static func matchesSearch(categories: [String], query: String) -> Bool {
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
        return readTaskCategories(categories).contains { $0.lowercased().contains(needle) }
    }

    static func categoryCountsFromLists(_ categoryLists: [[String]]) -> [TodoCategoryCount] {
        var counts: [String: TodoCategoryCount] = [:]
        for list in categoryLists {
            for tag in readTaskCategories(list) {
                let key = tag.lowercased()
                if let existing = counts[key] {
                    counts[key] = TodoCategoryCount(label: existing.label, count: existing.count + 1)
                } else {
                    counts[key] = TodoCategoryCount(label: tag, count: 1)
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

    static func availableCategories(from tasks: [TodoTaskItem]) -> [String] {
        categoryCountsFromLists(tasks.map(\.value.categories)).map(\.label)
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
    var recurrence: TodoRecurrence?
    var myDayDate: String?
    var categories: [String] = []
    var checklistItems: [TodoChecklistItem] = []
    var linkedResources: [TodoLinkedResource] = []
    var attachments: [TodoCloudAttachment] = []
    var sortOrder: Double? = nil
    var hasNote: Bool = false
    var rawJson: String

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

    func isTodayOrMyDay(today: Date = Date()) -> Bool {
        isInMyDay(today: today) || TodoDateUtils.isDueTodayOrOverdue(dueDateKey, today: today)
    }
}

nonisolated struct TodoRecord: Equatable, Hashable, Sendable {
    var id: String
    var kind: TodoRecordKind
    var version: Int
    var valueJson: String?
    var updatedAt: String
    var deletedAt: String?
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

nonisolated struct SyncPageResponse: Equatable, Sendable {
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
    var pulledCount: Int
    var flushedCount: Int
    var notices: [SyncNotice]
    var meta: PartitionMeta
}

nonisolated struct TodoListItem: Equatable, Hashable, Sendable, Identifiable {
    var id: String
    var version: Int
    var value: TodoListValue
    var updatedAt: String
}

nonisolated struct TodoTaskItem: Equatable, Hashable, Sendable, Identifiable {
    var id: String
    var version: Int
    var value: TodoTaskValue
    var updatedAt: String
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

nonisolated enum TodoSortMode: String, CaseIterable, Sendable {
    case `default` = "default"
    case manual = "manual"
    case dueDate = "due"
    case importance = "importance"
    case updated = "updated"

    var label: String {
        switch self {
        case .default: return "默认排序"
        case .manual: return "自定义排序"
        case .dueDate: return "按截止日期"
        case .importance: return "按重要性"
        case .updated: return "按最近更新"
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

nonisolated struct TodoEntitlementsSnapshot: Equatable, Sendable {
    var tier: String // "self_hosted" | "member" | "free"
    var membershipActive: Bool
    var membershipStatus: String // "not_applicable" | "active" | "inactive" | "unavailable"
    var limits: TodoEntitlementsLimits
    var usage: TodoEntitlementsUsage
    var attachments: TodoEntitlementsAttachments
}
