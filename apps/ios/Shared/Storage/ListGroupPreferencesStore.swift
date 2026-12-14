import Foundation

nonisolated struct ListGroupPreferences: Codable, Equatable, Sendable {
    var collapsedGroupIds: [String]
    var groupOrder: [String]

    init(collapsedGroupIds: [String] = [], groupOrder: [String] = []) {
        self.collapsedGroupIds = Self.normalizeIds(collapsedGroupIds)
        self.groupOrder = Self.normalizeIds(groupOrder)
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let collapsed = try container.decodeIfPresent([String].self, forKey: .collapsedGroupIds) ?? []
        let order = try container.decodeIfPresent([String].self, forKey: .groupOrder) ?? []
        self.init(collapsedGroupIds: collapsed, groupOrder: order)
    }

    var collapsedSet: Set<String> {
        Set(collapsedGroupIds)
    }

    func togglingCollapsed(groupId: String) -> ListGroupPreferences {
        guard let normalized = Self.normalizeId(groupId) else { return self }
        if collapsedSet.contains(normalized) {
            return settingCollapsed(groupId: normalized, collapsed: false)
        }
        return settingCollapsed(groupId: normalized, collapsed: true)
    }

    func settingCollapsed(groupId: String, collapsed: Bool) -> ListGroupPreferences {
        guard let normalized = Self.normalizeId(groupId) else { return self }
        var nextCollapsed = collapsedGroupIds.filter { $0 != normalized }
        if collapsed {
            nextCollapsed.append(normalized)
        }
        return ListGroupPreferences(collapsedGroupIds: nextCollapsed, groupOrder: groupOrder)
    }

    func removing(groupId: String) -> ListGroupPreferences {
        guard let normalized = Self.normalizeId(groupId) else { return self }
        return ListGroupPreferences(
            collapsedGroupIds: collapsedGroupIds.filter { $0 != normalized },
            groupOrder: groupOrder.filter { $0 != normalized }
        )
    }

    func moving(groupId: String, direction: Int, currentOrderedIds: [String]) -> ListGroupPreferences {
        guard let normalized = Self.normalizeId(groupId), direction != 0 else { return self }
        let baseOrder = Self.normalizeIds(currentOrderedIds)
        guard let index = baseOrder.firstIndex(of: normalized) else { return self }
        let step = direction < 0 ? -1 : 1
        let targetIndex = index + step
        guard baseOrder.indices.contains(targetIndex) else { return self }
        var next = baseOrder
        let moved = next.remove(at: index)
        next.insert(moved, at: targetIndex)
        return reordering(orderedIds: next)
    }

    func reordering(orderedIds: [String]) -> ListGroupPreferences {
        let normalizedIncoming = Self.normalizeIds(orderedIds)
        let incomingSet = Set(normalizedIncoming)
        let trailing = groupOrder.filter { !incomingSet.contains($0) }
        return ListGroupPreferences(
            collapsedGroupIds: collapsedGroupIds,
            groupOrder: normalizedIncoming + trailing
        )
    }

    private static func normalizeId(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    private static func normalizeIds(_ ids: [String]) -> [String] {
        var seen = Set<String>()
        var result: [String] = []
        for raw in ids {
            guard let normalized = normalizeId(raw), seen.insert(normalized).inserted else {
                continue
            }
            result.append(normalized)
        }
        return result
    }
}

nonisolated struct TodoListGroupBucket: Equatable, Identifiable, Sendable {
    var id: String { group.id }
    let group: TodoListGroupRef
    let lists: [TodoListItem]
    let isCollapsed: Bool

    func openTaskCount(activeTasks: [TodoTaskItem]) -> Int {
        let listIds = Set(lists.map(\.id))
        return activeTasks.reduce(0) { partial, task in
            guard let listId = task.value.listId, listIds.contains(listId) else {
                return partial
            }
            return partial + 1
        }
    }
}

nonisolated final class ListGroupPreferencesStore: @unchecked Sendable {
    private let defaults: UserDefaults
    private let storageScope: String

    init(defaults: UserDefaults = TodoConfig.sharedDefaults, storageScope: String = TodoConfig.deploymentStorageScope) {
        self.defaults = defaults
        self.storageScope = storageScope
    }

    private func key(for uid: String) -> String {
        let trimmedUid = uid.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalizedUid = trimmedUid.isEmpty ? TodoConfig.localUid : trimmedUid
        let scopePrefix = storageScope.isEmpty ? "" : "\(storageScope)."
        return "yunle.todo.listGroupPrefs.\(scopePrefix)\(normalizedUid)"
    }

    func load(uid: String) -> ListGroupPreferences {
        guard let data = defaults.data(forKey: key(for: uid)),
              let decoded = try? JSONDecoder().decode(ListGroupPreferences.self, from: data)
        else {
            return ListGroupPreferences()
        }
        return decoded
    }

    func save(_ prefs: ListGroupPreferences, uid: String) {
        if let encoded = try? JSONEncoder().encode(prefs) {
            defaults.set(encoded, forKey: key(for: uid))
        }
    }

    static func buildBuckets(lists: [TodoListItem], prefs: ListGroupPreferences) -> [TodoListGroupBucket] {
        struct GroupAggregate {
            var name: String
            var updatedAt: String
            var sourceListId: String
            var lists: [TodoListItem]
        }

        var grouped: [String: GroupAggregate] = [:]
        for list in lists {
            guard let rawGid = list.value.groupId?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !rawGid.isEmpty,
                  let rawName = list.value.groupName?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !rawName.isEmpty
            else {
                continue
            }
            if var existing = grouped[rawGid] {
                existing.lists.append(list)
                if list.updatedAt > existing.updatedAt || (list.updatedAt == existing.updatedAt && list.id < existing.sourceListId) {
                    existing.name = rawName
                    existing.updatedAt = list.updatedAt
                    existing.sourceListId = list.id
                }
                grouped[rawGid] = existing
            } else {
                grouped[rawGid] = GroupAggregate(
                    name: rawName,
                    updatedAt: list.updatedAt,
                    sourceListId: list.id,
                    lists: [list]
                )
            }
        }

        var orderIndex: [String: Int] = [:]
        for (idx, gid) in prefs.groupOrder.enumerated() {
            orderIndex[gid] = idx
        }
        let collapsedSet = prefs.collapsedSet

        return grouped
            .map { gid, agg in
                let sortedLists = agg.lists.sorted {
                    $0.value.title.localizedCaseInsensitiveCompare($1.value.title) == .orderedAscending
                }
                return TodoListGroupBucket(
                    group: TodoListGroupRef(id: gid, name: agg.name),
                    lists: sortedLists,
                    isCollapsed: collapsedSet.contains(gid)
                )
            }
            .sorted { lhs, rhs in
                switch (orderIndex[lhs.group.id], orderIndex[rhs.group.id]) {
                case let (lIdx?, rIdx?):
                    return lIdx < rIdx
                case (_?, nil):
                    return true
                case (nil, _?):
                    return false
                case (nil, nil):
                    let cmp = lhs.group.name.localizedStandardCompare(rhs.group.name)
                    if cmp != .orderedSame {
                        return cmp == .orderedAscending
                    }
                    return lhs.group.id < rhs.group.id
                }
            }
    }
}
