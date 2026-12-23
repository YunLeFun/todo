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
            return tasks.filter { $0.value.matchesMyDayStrategy(myDayStrategy, today: today) }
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

nonisolated extension TodoSortMode {
    private static func compareTimestampDescending(_ lhs: TodoTaskItem, _ rhs: TodoTaskItem, lhsTs: String?, rhsTs: String?) -> Bool {
        let lDate = CompletedCleanupTimestampHelper.parseIsoTimestamp(lhsTs ?? lhs.updatedAt) ?? Date(timeIntervalSince1970: 0)
        let rDate = CompletedCleanupTimestampHelper.parseIsoTimestamp(rhsTs ?? rhs.updatedAt) ?? Date(timeIntervalSince1970: 0)
        if lDate != rDate { return lDate > rDate }
        return lhs.id < rhs.id
    }

    func sortTasks(_ tasks: [TodoTaskItem]) -> [TodoTaskItem] {
        switch self {
        case .default:
            return tasks.sorted { lhs, rhs in
                if lhs.value.isImportant != rhs.value.isImportant {
                    return lhs.value.isImportant
                }
                let lDate = lhs.value.dueDateKey ?? "9999-99-99"
                let rDate = rhs.value.dueDateKey ?? "9999-99-99"
                if lDate != rDate { return lDate < rDate }
                return Self.compareTimestampDescending(lhs, rhs, lhsTs: lhs.updatedAt, rhsTs: rhs.updatedAt)
            }
        case .manual:
            return tasks.sorted { lhs, rhs in
                let lOrder = lhs.value.sortOrder.flatMap { $0.isFinite ? $0 : nil } ?? Double.infinity
                let rOrder = rhs.value.sortOrder.flatMap { $0.isFinite ? $0 : nil } ?? Double.infinity
                if lOrder != rOrder {
                    return lOrder < rOrder
                }
                return Self.compareTimestampDescending(lhs, rhs, lhsTs: lhs.updatedAt, rhsTs: rhs.updatedAt)
            }
        case .dueDate:
            return tasks.sorted { lhs, rhs in
                let lDate = lhs.value.dueDateKey ?? "9999-99-99"
                let rDate = rhs.value.dueDateKey ?? "9999-99-99"
                if lDate != rDate { return lDate < rDate }
                if lhs.value.isImportant != rhs.value.isImportant {
                    return lhs.value.isImportant
                }
                return Self.compareTimestampDescending(lhs, rhs, lhsTs: lhs.updatedAt, rhsTs: rhs.updatedAt)
            }
        case .importance:
            return tasks.sorted { lhs, rhs in
                if lhs.value.isImportant != rhs.value.isImportant {
                    return lhs.value.isImportant
                }
                return Self.compareTimestampDescending(lhs, rhs, lhsTs: lhs.updatedAt, rhsTs: rhs.updatedAt)
            }
        case .updated:
            return tasks.sorted { lhs, rhs in
                Self.compareTimestampDescending(lhs, rhs, lhsTs: lhs.updatedAt, rhsTs: rhs.updatedAt)
            }
        case .created:
            return tasks.sorted { lhs, rhs in
                Self.compareTimestampDescending(lhs, rhs, lhsTs: lhs.createdAt, rhsTs: rhs.createdAt)
            }
        }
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
        case status(taskId: String, previousStatus: TodoStatus, spawnedChildId: String?)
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
        var myDayOpenCount = 0
        var overdueCount = 0
        var dockBadgeCount = 0
        var totalOpenCount = 0

        for item in tasks where !item.value.isCompleted {
            totalOpenCount += 1
            let isMyDay = item.value.isInMyDay(today: today)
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
            todayKey: TodoDateUtils.todayKey(today: today),
            updatedAt: TodoDateUtils.iso8601NowString(from: today)
        )
    }
}
