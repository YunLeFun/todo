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

    var displayLabel: String {
        let interval = max(1, pattern.interval)
        let normalizedDays = Set(pattern.daysOfWeek.map { $0.lowercased() })
        switch pattern.type.lowercased() {
        case "daily":
            return interval == 1 ? "每天" : "每 \(interval) 天"
        case "weekly":
            if interval == 1 && normalizedDays == ["monday", "tuesday", "wednesday", "thursday", "friday"] {
                return "工作日"
            }
            return interval == 1 ? "每周" : "每 \(interval) 周"
        case "absolutemonthly", "relativemonthly":
            return interval == 1 ? "每月" : "每 \(interval) 个月"
        case "absoluteyearly", "relativeyearly":
            return interval == 1 ? "每年" : "每 \(interval) 年"
        default:
            return "重复"
        }
    }

    var preset: TodoRecurrencePreset {
        let interval = max(1, pattern.interval)
        let normalizedDays = Set(pattern.daysOfWeek.map { $0.lowercased() })
        guard interval == 1 else { return .none }
        switch pattern.type.lowercased() {
        case "daily": return .daily
        case "weekly":
            if normalizedDays == ["monday", "tuesday", "wednesday", "thursday", "friday"] {
                return .weekdays
            }
            return .weekly
        case "absolutemonthly", "relativemonthly": return .monthly
        case "absoluteyearly", "relativeyearly": return .yearly
        default: return .none
        }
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
    var checklistItems: [TodoChecklistItem] = []
    var linkedResources: [TodoLinkedResource] = []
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
