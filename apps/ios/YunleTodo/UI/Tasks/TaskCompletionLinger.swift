import Foundation

nonisolated struct TaskCompletionLingerEntry: Equatable, Sendable {
    let taskId: String
    let previousStatus: TodoStatus
    var insertAfterId: String?
    let plannedHorizon: PlannedHorizon?
    let spawnedNextId: String?
    let seq: Int
    let token: UUID
}

nonisolated struct TaskCompletionLingerStore: Equatable, Sendable {
    private(set) var entries: [String: TaskCompletionLingerEntry] = [:]
    private var nextSeq: Int = 0

    var isEmpty: Bool {
        entries.isEmpty
    }

    func contains(_ taskId: String) -> Bool {
        entries[taskId] != nil
    }

    func entry(for taskId: String) -> TaskCompletionLingerEntry? {
        entries[taskId]
    }

    var spawnedChildIds: Set<String> {
        var ids = Set<String>()
        for entry in entries.values {
            if let spawnedNextId = entry.spawnedNextId {
                ids.insert(spawnedNextId)
            }
        }
        return ids
    }

    mutating func begin(
        taskId: String,
        previousStatus: TodoStatus,
        insertAfterId: String?,
        plannedHorizon: PlannedHorizon?,
        spawnedNextId: String?
    ) -> UUID {
        let token = UUID()
        let seq = nextSeq
        nextSeq += 1
        entries[taskId] = TaskCompletionLingerEntry(
            taskId: taskId,
            previousStatus: previousStatus,
            insertAfterId: insertAfterId,
            plannedHorizon: plannedHorizon,
            spawnedNextId: spawnedNextId,
            seq: seq,
            token: token
        )
        return token
    }

    @discardableResult
    mutating func finish(taskId: String, token: UUID) -> Bool {
        guard let existing = entries[taskId], existing.token == token else {
            return false
        }
        entries.removeValue(forKey: taskId)
        relinkDependents(of: existing)
        return true
    }

    @discardableResult
    mutating func cancel(taskId: String) -> TaskCompletionLingerEntry? {
        // Undo restores the task to the active list, so dependent entries keep pointing at it.
        entries.removeValue(forKey: taskId)
    }

    @discardableResult
    mutating func discard(taskId: String) -> TaskCompletionLingerEntry? {
        guard let removed = entries.removeValue(forKey: taskId) else {
            return nil
        }
        relinkDependents(of: removed)
        return removed
    }

    mutating func clearAll() {
        entries.removeAll()
    }

    @discardableResult
    mutating func prune(
        validCompletedTaskIds: Set<String>,
        activeTaskIds: Set<String> = []
    ) -> [String] {
        let staleEntries = entries.values
            .filter { !validCompletedTaskIds.contains($0.taskId) }
            .sorted { $0.seq < $1.seq }
        var removed: [String] = []
        for entry in staleEntries {
            guard let removedEntry = entries.removeValue(forKey: entry.taskId) else { continue }
            if !activeTaskIds.contains(removedEntry.taskId) {
                relinkDependents(of: removedEntry)
            }
            removed.append(removedEntry.taskId)
        }
        return removed
    }

    private mutating func relinkDependents(of removed: TaskCompletionLingerEntry) {
        for key in entries.keys where entries[key]?.insertAfterId == removed.taskId {
            entries[key]?.insertAfterId = removed.insertAfterId
        }
    }

    func displayedActiveTasks(
        baseActive: [TodoTaskItem],
        allTasksById: [String: TodoTaskItem],
        plannedHorizon: PlannedHorizon? = nil,
        matchAnyHorizon: Bool = true
    ) -> [TodoTaskItem] {
        displayedActiveItems(
            baseActive: baseActive,
            allItemsById: allTasksById,
            plannedHorizon: plannedHorizon,
            matchAnyHorizon: matchAnyHorizon
        )
    }

    func displayedCompletedTasks(baseCompleted: [TodoTaskItem]) -> [TodoTaskItem] {
        displayedCompletedItems(baseCompleted: baseCompleted)
    }

    func displayedActiveItems<Item: Identifiable>(
        baseActive: [Item],
        allItemsById: [String: Item],
        plannedHorizon: PlannedHorizon? = nil,
        matchAnyHorizon: Bool = true
    ) -> [Item] where Item.ID == String {
        let spawnedIds = spawnedChildIds
        var result = baseActive.filter { !entries.keys.contains($0.id) && !spawnedIds.contains($0.id) }

        var pending: [(entry: TaskCompletionLingerEntry, item: Item)] = entries.values
            .sorted { $0.seq < $1.seq }
            .compactMap { entry in
                if !matchAnyHorizon && entry.plannedHorizon != plannedHorizon {
                    return nil
                }
                guard let item = allItemsById[entry.taskId] else {
                    return nil
                }
                return (entry, item)
            }

        var madeProgress = true
        while madeProgress && !pending.isEmpty {
            madeProgress = false
            var remaining: [(entry: TaskCompletionLingerEntry, item: Item)] = []
            for item in pending {
                if let afterId = item.entry.insertAfterId {
                    if let afterIndex = result.firstIndex(where: { $0.id == afterId }) {
                        result.insert(item.item, at: afterIndex + 1)
                        madeProgress = true
                    } else {
                        remaining.append(item)
                    }
                } else {
                    result.insert(item.item, at: 0)
                    madeProgress = true
                }
            }
            pending = remaining
        }

        for item in pending {
            result.insert(item.item, at: 0)
        }

        return result
    }

    func displayedCompletedItems<Item: Identifiable>(baseCompleted: [Item]) -> [Item] where Item.ID == String {
        guard !entries.isEmpty else { return baseCompleted }
        return baseCompleted.filter { entries[$0.id] == nil }
    }
}
