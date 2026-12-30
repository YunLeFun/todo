import Foundation

extension TodoListItem {
    // An incomplete group reference must not hide its list or produce a second sidebar row.
    nonisolated var sidebarGroup: TodoListGroupRef? {
        guard let id = value.groupId?.trimmingCharacters(in: .whitespacesAndNewlines), !id.isEmpty,
              let name = value.groupName?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty
        else { return nil }
        return TodoListGroupRef(id: id, name: name)
    }
}

// A list and a group can have the same raw ID. Keep them distinct in the sidebar.
nonisolated enum ListSidebarItemID: Codable, Hashable, Sendable {
    case group(String)
    case list(String)

    var wireKey: String {
        switch self {
        case .group(let id): "group:" + id
        case .list(let id): "list:" + id
        }
    }

    var groupID: String? {
        guard case .group(let id) = self else { return nil }
        return id
    }

    var listID: String? {
        guard case .list(let id) = self else { return nil }
        return id
    }
}

nonisolated struct ListGroupPreferences: Codable, Equatable, Sendable {
    var sidebarRevision: Int?
    var sidebarToken: String?
    var sidebarMoves: [String]?

    mutating func markMoved(_ keys: [String]) {
        sidebarToken = UUID().uuidString
        sidebarMoves = Array(Set((sidebarMoves ?? []) + keys)).sorted()
    }

    func sidebarBody() throws -> Data? {
        guard sidebarToken != nil || sidebarRevision == nil else { return nil }
        var order = [String: [String]]()
        let roots = rootOrder.isEmpty ? groupOrder.map { "group:" + $0 } + (listOrderByGroup[""] ?? []).map { "list:" + $0 } : rootOrder.map(\.wireKey)
        if !roots.isEmpty { order["root"] = roots }
        for (id, lists) in listOrderByGroup where !id.isEmpty && !lists.isEmpty {
            order["group:" + id] = lists.map { "list:" + $0 }
        }
        guard !order.isEmpty else { return nil }
        let live = Set(order.values.joined())
        let moved = (sidebarMoves ?? []).filter { live.contains($0) }
        if sidebarRevision != nil && !moved.isEmpty {
            let touched = Set(moved)
            order = order.filter { !touched.isDisjoint(with: $0.value) }
        }
        return try JSONSerialization.data(withJSONObject: ["order": order, "moved": moved, "token": sidebarToken ?? UUID().uuidString])
    }

    mutating func accept(_ remote: SidebarResponse, sent: ListGroupPreferences) {
        guard sidebarToken == sent.sidebarToken, sidebarRevision == sent.sidebarRevision else { return }
        sidebarRevision = remote.revision
        sidebarToken = nil
        sidebarMoves = nil
        rootOrder = (remote.order["root"] ?? []).map { key in
            key.hasPrefix("group:") ? .group(String(key.dropFirst(6))) : .list(String(key.dropFirst(5)))
        }
        groupOrder = rootOrder.compactMap(\.groupID)
        listOrderByGroup = [:]
        for (key, items) in remote.order {
            listOrderByGroup[key == "root" ? "" : String(key.dropFirst(6))] =
                items.filter { $0.hasPrefix("list:") }.map { String($0.dropFirst(5)) }
        }
    }

    var collapsedGroupIds: [String]
    var groupOrder: [String]
    // Preserve the two legacy projections for clients that render groups separately.
    // The empty key holds the ungrouped lists. Only rootOrder interleaves them with folders.
    private var listOrderByGroup: [String: [String]] = [:]
    private var rootOrder: [ListSidebarItemID] = []

    init(collapsedGroupIds: [String] = [], groupOrder: [String] = []) {
        self.collapsedGroupIds = Self.normalizeIds(collapsedGroupIds)
        self.groupOrder = Self.normalizeIds(groupOrder)
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let collapsed = try container.decodeIfPresent([String].self, forKey: .collapsedGroupIds) ?? []
        let order = try container.decodeIfPresent([String].self, forKey: .groupOrder) ?? []
        self.init(collapsedGroupIds: collapsed, groupOrder: order)
        sidebarRevision = try container.decodeIfPresent(Int.self, forKey: .sidebarRevision)
        sidebarToken = try container.decodeIfPresent(String.self, forKey: .sidebarToken)
        sidebarMoves = try container.decodeIfPresent([String].self, forKey: .sidebarMoves)
        listOrderByGroup = try container.decodeIfPresent([String: [String]].self, forKey: .listOrderByGroup) ?? [:]
        rootOrder = try container.decodeIfPresent([ListSidebarItemID].self, forKey: .rootOrder) ?? []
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
        var next = self
        next.collapsedGroupIds = nextCollapsed
        return next
    }

    func removing(groupId: String) -> ListGroupPreferences {
        guard let normalized = Self.normalizeId(groupId) else { return self }
        var next = self
        next.collapsedGroupIds.removeAll { $0 == normalized }
        next.groupOrder.removeAll { $0 == normalized }
        next.rootOrder.removeAll { $0 == .group(normalized) }
        next.listOrderByGroup[normalized] = nil
        return next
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
        var next = self
        next.groupOrder = normalizedIncoming + trailing
        // The group-only reorder sheet keeps independent lists in their current slots.
        if !rootOrder.isEmpty {
            var groups = normalizedIncoming.makeIterator()
            next.rootOrder = rootOrder.compactMap { item in
                guard let id = item.groupID else { return item }
                guard incomingSet.contains(id) else { return nil }
                return groups.next().map(ListSidebarItemID.group)
            }
            next.rootOrder.append(contentsOf: groups.map(ListSidebarItemID.group))
        }
        return next
    }

    func orderedRootItems(groups: [TodoListGroupBucket], ungrouped: [TodoListItem]) -> [ListSidebarItemID] {
        let items = groups.map { ListSidebarItemID.group($0.id) } + ungrouped.map { .list($0.id) }
        guard !rootOrder.isEmpty else { return items }
        var remaining = Set(items)
        let saved = rootOrder.filter { remaining.remove($0) != nil }
        return saved + items.filter { remaining.contains($0) }
    }

    /// Preserve the default name order for lists that have never been positioned.
    func orderedLists(_ lists: [TodoListItem], in groupId: String?) -> [TodoListItem] {
        guard let ids = listOrderByGroup[groupId ?? ""], !ids.isEmpty else { return lists }
        var remaining = Dictionary(uniqueKeysWithValues: lists.map { ($0.id, $0) })
        let ordered = ids.compactMap { remaining.removeValue(forKey: $0) }
        return ordered + lists.filter { remaining[$0.id] != nil }
    }

    mutating func setSidebarOrder(_ items: [ListSidebarItemID], in groupId: String?, currentLists: [TodoListItem]) {
        // Discard deleted lists and stale positions left by moves between groups.
        let membership = Dictionary(uniqueKeysWithValues: currentLists.map { ($0.id, $0.sidebarGroup?.id ?? "") })
        let groups = Set(membership.values)
        if groupId == nil { rootOrder = items }
        rootOrder.removeAll { item in
            switch item {
            case .group(let id): !groups.contains(id)
            case .list(let id): membership[id] != ""
            }
        }
        if groupId == nil { groupOrder = rootOrder.compactMap(\.groupID) }
        groupOrder.removeAll { !groups.contains($0) }
        listOrderByGroup[groupId ?? ""] = items.compactMap(\.listID)
        for (key, order) in listOrderByGroup {
            let live = order.filter { membership[$0] == key }
            listOrderByGroup[key] = live.isEmpty ? nil : live
        }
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

    func openTaskCount(listCounts: [String: Int]) -> Int {
        lists.reduce(0) { $0 + listCounts[$1.id, default: 0] }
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
            guard let group = list.sidebarGroup else { continue }
            if var existing = grouped[group.id] {
                existing.lists.append(list)
                if list.updatedAt > existing.updatedAt || (list.updatedAt == existing.updatedAt && list.id < existing.sourceListId) {
                    existing.name = group.name
                    existing.updatedAt = list.updatedAt
                    existing.sourceListId = list.id
                }
                grouped[group.id] = existing
            } else {
                grouped[group.id] = GroupAggregate(
                    name: group.name,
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
                    lists: prefs.orderedLists(sortedLists, in: gid),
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
