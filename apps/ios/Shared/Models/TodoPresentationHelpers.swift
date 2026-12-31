import Foundation

/// Only show an action for a complete Yunzhan draft reference.
nonisolated func writingDraftURL(in note: String) -> URL? {
    for line in note.split(whereSeparator: \.isNewline) {
        if line.wholeMatch(of: /yunzhan:\/\/cloud\/[a-f0-9]{64}/) != nil {
            return URL(string: String(line))
        }
        #if os(macOS)
        guard line.wholeMatch(of: /yunzhan:\/\/article\/[a-f0-9]{64}/) != nil else { continue }
        #else
        guard line.wholeMatch(of: /yunzhan:\/\/draft\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/) != nil else { continue }
        #endif
        return URL(string: String(line))
    }
    return nil
}

/// Cache by local date only within one pass, so changing days or time zones
/// never reuses an earlier result. Explicit My Day choices remain per task.
nonisolated struct TodoTaskDateLookup {
    let today: Date
    let strategy: MyDayDisplayStrategy
    private var dueMatches: [String: Bool] = [:]
    private var horizons: [String: PlannedHorizon] = [:]

    init(today: Date, strategy: MyDayDisplayStrategy) {
        self.today = today
        self.strategy = strategy
    }

    mutating func matchesMyDay(_ task: TodoTaskValue) -> Bool {
        if task.myDayDate != nil || task.isCompleted { return task.matchesMyDayStrategy(strategy, today: today) }
        guard strategy != .manualOnly, let key = task.dueDateKey else { return false }
        if let match = dueMatches[key] { return match }
        let match = task.matchesMyDayStrategy(strategy, today: today)
        dueMatches[key] = match
        return match
    }

    mutating func horizon(for key: String?) -> PlannedHorizon? {
        guard let key else { return nil }
        if let horizon = horizons[key] { return horizon }
        let horizon = TodoDateUtils.bucketForDueDate(key, today: today)
        horizons[key] = horizon
        return horizon
    }
}

nonisolated extension TodoFilter {
    func displayTitle(lists: [TodoListItem]) -> String {
        switch self {
        case .today: return "我的一天"
        case .important: return "重要"
        case .planned: return "计划内"
        case .inbox: return "收集箱"
        case .all: return "全部待办"
        case .customList(let id):
            let normalized = id.lowercased()
            return lists.first(where: { $0.id == normalized })?.value.title ?? "清单"
        }
    }

    var symbolName: String {
        switch self {
        case .today: return "sun.max.fill"
        case .important: return "star.fill"
        case .planned: return "calendar"
        case .inbox: return "tray.fill"
        case .all: return "checklist"
        case .customList: return "list.bullet"
        }
    }

    func filterTasks(
        _ tasks: [TodoTaskItem],
        today: Date = Date(),
        myDayStrategy: MyDayDisplayStrategy = .includeOverdue
    ) -> [TodoTaskItem] {
        switch self {
        case .today:
            var dates = TodoTaskDateLookup(today: today, strategy: myDayStrategy)
            return tasks.filter { dates.matchesMyDay($0.value) }
        case .important:
            return tasks.filter { $0.value.isImportant }
        case .planned:
            return tasks.filter { $0.value.dueDateKey != nil }
        case .inbox:
            return tasks.filter { $0.value.listId == nil }
        case .all:
            return tasks
        case .customList(let id):
            let normalized = id.lowercased()
            return tasks.filter { $0.value.listId == normalized }
        }
    }
}

/// One pass for the overview, including counts for individual lists and collapsed groups.
nonisolated struct TodoOverviewCounts {
    var today = 0
    var important = 0
    var planned = 0
    var hasOverdue = false
    var inbox = 0
    var all = 0
    var byList: [String: Int] = [:]

    init(tasks: [TodoTaskItem], today date: Date, myDayStrategy: MyDayDisplayStrategy = .includeOverdue) {
        var dates = TodoTaskDateLookup(today: date, strategy: myDayStrategy)
        for item in tasks where !item.value.isCompleted {
            let task = item.value
            all += 1
            if dates.matchesMyDay(task) { today += 1 }
            if task.isImportant { important += 1 }
            if let due = task.dueDateKey {
                planned += 1
                if !hasOverdue {
                    hasOverdue = dates.horizon(for: due) == .overdue
                }
            }
            if let id = task.listId {
                byList[id, default: 0] += 1
            } else {
                inbox += 1
            }
        }
    }
}

nonisolated protocol TodoSortableTask {
    var id: String { get }
    var taskImportant: Bool { get }
    var taskDue: String? { get }
    var taskOrder: Double? { get }
    var sortCreatedAt: String? { get }
    var updatedAt: String { get }
    var lastActivityAt: String? { get }
}

nonisolated extension TodoTaskItem: TodoSortableTask {
    var taskImportant: Bool { value.isImportant }
    var taskDue: String? { value.dueDateKey }
    var taskOrder: Double? { value.sortOrder }
    var sortCreatedAt: String? { createdAt }
}

nonisolated extension TodoSortMode {
    private struct SortKey {
        let index: Int
        let important: Bool
        let due: String
        let order: Double
        let timestamp: Int64
    }

    static func timestampMillis(_ raw: String) -> Int64? {
        // Wire values are UTC with seconds or milliseconds. Check yyyy-MM-ddTHH:mm:ss
        // because ISO8601FormatStyle can silently roll invalid times into the next day.
        let length = raw.utf8.count
        if (length == 20 || length == 24), raw.hasSuffix("Z"),
           let date = try? Date.ISO8601FormatStyle(includingFractionalSeconds: length == 24).parse(raw),
           date.formatted(.iso8601).prefix(19) == raw.prefix(19) {
            return TodoDateUtils.currentEpochMillis(from: date)
        }
        // Preserve legacy validation and sub-millisecond truncation for imports.
        guard let date = CompletedCleanupTimestampHelper.parseIsoTimestamp(raw) else { return nil }
        return TodoDateUtils.currentEpochMillis(from: date)
    }

    func sortTasks<T: TodoSortableTask>(_ tasks: [T], ignoreOrganizing: Bool = false) -> [T] {
        guard tasks.count > 1 else { return tasks }
        let needsDue = self == .default || self == .dueDate
        // Parse each key just once and sort indices instead of moving full task payloads.
        var keys = tasks.indices.map { index in
            let task = tasks[index]
            let preferred: String?
            switch self {
            case .created: preferred = task.sortCreatedAt
            case .updated where ignoreOrganizing: preferred = task.lastActivityAt
            default: preferred = nil
            }
            return SortKey(
                index: index,
                important: task.taskImportant,
                due: needsDue ? (task.taskDue ?? "9999-99-99") : "",
                order: task.taskOrder.flatMap { $0.isFinite ? $0 : nil } ?? .infinity,
                timestamp: preferred.flatMap(Self.timestampMillis) ?? Self.timestampMillis(task.updatedAt) ?? 0
            )
        }
        keys.sort { lhs, rhs in
            switch self {
            case .default:
                if lhs.important != rhs.important { return lhs.important }
                if lhs.due != rhs.due { return lhs.due < rhs.due }
            case .manual:
                if lhs.order != rhs.order { return lhs.order < rhs.order }
            case .dueDate:
                if lhs.due != rhs.due { return lhs.due < rhs.due }
                if lhs.important != rhs.important { return lhs.important }
            case .importance:
                if lhs.important != rhs.important { return lhs.important }
            case .updated, .created:
                break
            }
            if lhs.timestamp != rhs.timestamp { return lhs.timestamp > rhs.timestamp }
            return tasks[lhs.index].id < tasks[rhs.index].id
        }
        return keys.map { tasks[$0.index] }
    }
}

nonisolated enum TodoSearchHelper {
    static func matches(
        _ task: TodoTaskItem,
        query: String,
        listTitles: [String: String]
    ) -> Bool {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return true }
        let needle = trimmed.lowercased()
        if task.value.title.lowercased().contains(needle) { return true }
        if let note = task.value.body?.content, note.lowercased().contains(needle) { return true }
        if task.value.checklistItems.contains(where: { $0.displayName.lowercased().contains(needle) }) {
            return true
        }
        if TodoTagHelper.matchesSearch(tags: task.value.tags, query: trimmed) {
            return true
        }
        if task.value.attachments.contains(where: { $0.name.lowercased().contains(needle) }) {
            return true
        }
        if let listId = task.value.listId,
           let listName = listTitles[listId],
           listName.lowercased().contains(needle)
        {
            return true
        }
        return false
    }
}

nonisolated enum TodoTimestampFormatter {
    static func formatDetailTimestamp(
        _ iso: String?,
        now: Date = Date(),
        calendar: Calendar = .current
    ) -> String? {
        guard let date = CompletedCleanupTimestampHelper.parseIsoTimestamp(iso) else {
            return nil
        }
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "zh_CN")
        formatter.calendar = calendar
        formatter.timeZone = calendar.timeZone
        let sameYear = calendar.component(.year, from: date) == calendar.component(.year, from: now)
        formatter.dateFormat = sameYear ? "M月d日 HH:mm" : "yyyy年M月d日 HH:mm"
        return formatter.string(from: date)
    }
}

nonisolated struct TaskDueDateUndoItem: Equatable, Sendable {
    let taskId: String
    let previousDueDateKey: String?
}

nonisolated struct UndoBannerPayload: Equatable, Identifiable, Sendable {
    let id = UUID()
    let originatingUid: String
    let message: String
    let restoreAction: UndoKind

    enum UndoKind: Equatable, Sendable {
        case status(
            taskId: String,
            previousStatus: TodoStatus,
            spawnedChildId: String?,
            expectedParentVersion: Int? = nil,
            expectedParentUpdatedAt: String? = nil,
            expectedChildVersion: Int? = nil,
            expectedChildUpdatedAt: String? = nil
        )
        case deletedTask(TodoTaskItem)
        case movedList(taskId: String, previousListId: String?)
        case dueDates([TaskDueDateUndoItem])
    }
}

nonisolated struct MyDaySuggestionsBundle: Equatable, Sendable {
    let important: [TodoTaskItem]
    let upcoming: [TodoTaskItem]
    let other: [TodoTaskItem]

    var isEmpty: Bool {
        important.isEmpty && upcoming.isEmpty && other.isEmpty
    }

    var flattened: [TodoTaskItem] {
        important + upcoming + other
    }
}

nonisolated enum MyDaySuggestionsBuilder {
    static func emptyMessage(for strategy: MyDayDisplayStrategy) -> String {
        switch strategy {
        case .manualOnly:
            return "其余未完成的待办都已经在你的「我的一天」中。"
        case .todayOnly, .includeOverdue:
            return "其余未完成的待办都已经在你的「我的一天」或今日到期清单中。"
        }
    }

    static func build(
        tasks: [TodoTaskItem],
        today: Date = Date(),
        myDayStrategy: MyDayDisplayStrategy = .includeOverdue
    ) -> MyDaySuggestionsBundle {
        let candidates = tasks.filter {
            !$0.value.isCompleted && !$0.value.matchesMyDayStrategy(myDayStrategy, today: today)
        }
        let important = candidates.filter(\.value.isImportant)
        let upcoming = candidates
            .filter { !$0.value.isImportant && $0.value.dueDateKey != nil }
            .sorted { ($0.value.dueDateKey ?? "9999-99-99") < ($1.value.dueDateKey ?? "9999-99-99") }
        let other = candidates.filter { !$0.value.isImportant && $0.value.dueDateKey == nil }
        return MyDaySuggestionsBundle(important: important, upcoming: upcoming, other: other)
    }
}

nonisolated enum TodoFormatting {
    static func formatByteCount(_ bytes: Int64) -> String {
        let formatter = ByteCountFormatter()
        formatter.countStyle = .binary
        formatter.allowedUnits = [.useBytes, .useKB, .useMB, .useGB]
        return formatter.string(fromByteCount: max(0, bytes))
    }
}

/// Pure numeric badge counts published on macOS so companion launchers can show counts without duplicating auth/sync.
nonisolated struct TodoBadgeSnapshot: Codable, Equatable, Sendable {
    static let fileName = "badge-snapshot.json"
    static let distributedNotificationName = "fun.yunle.todo.badgeDidChange"

    let schemaVersion: Int
    let dockBadgeCount: Int
    let myDayOpenCount: Int
    let overdueCount: Int
    let totalOpenCount: Int
    let todayKey: String
    let updatedAt: String

    static func compute(tasks: [TodoTaskItem], today: Date = Date()) -> TodoBadgeSnapshot {
        let todayKey = TodoDateUtils.todayKey(today: today)
        var myDayOpenCount = 0
        var overdueCount = 0
        var dockBadgeCount = 0
        var totalOpenCount = 0

        for item in tasks where !item.value.isCompleted {
            totalOpenCount += 1
            let isMyDay = item.value.myDayDate == todayKey
            let isOverdue = TodoDateUtils.bucketForDueDate(item.value.dueDateKey, today: today) == .overdue
            if isMyDay {
                myDayOpenCount += 1
            }
            if isOverdue {
                overdueCount += 1
            }
            if isMyDay || isOverdue {
                dockBadgeCount += 1
            }
        }

        return TodoBadgeSnapshot(
            schemaVersion: 1,
            dockBadgeCount: dockBadgeCount,
            myDayOpenCount: myDayOpenCount,
            overdueCount: overdueCount,
            totalOpenCount: totalOpenCount,
            todayKey: todayKey,
            updatedAt: TodoDateUtils.iso8601NowString(from: today)
        )
    }
}

nonisolated enum TodoTaskRowMetaHelper {
    static func hasPersonalMeta(
        displayedStatus: TodoStatus,
        hasDue: Bool,
        hasReminder: Bool,
        hasRecurrence: Bool,
        inMyDay: Bool,
        hasListTitle: Bool,
        checklistTotal: Int,
        hasNote: Bool,
        linkCount: Int,
        hasTags: Bool,
        hasDeferredError: Bool
    ) -> Bool {
        displayedStatus.secondaryStatusLabel != nil
            || hasDue
            || hasReminder
            || hasRecurrence
            || inMyDay
            || hasListTitle
            || checklistTotal > 0
            || hasNote
            || linkCount > 0
            || hasTags
            || hasDeferredError
    }

    static func hasSharedMeta(
        displayedStatus: TodoStatus,
        hasDue: Bool,
        hasAssignee: Bool,
        hasChecklist: Bool,
        hasTags: Bool
    ) -> Bool {
        displayedStatus.secondaryStatusLabel != nil
            || hasDue
            || hasAssignee
            || hasChecklist
            || hasTags
    }
}
