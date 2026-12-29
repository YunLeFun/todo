import SwiftUI
import UniformTypeIdentifiers

// Keep list drags separate so only lists can activate a folder's "move into" target.
// Conforming to public.data would also advertise a file promise to the outline view.
nonisolated struct SidebarListDrag: Codable, Transferable {
    let listId: String
    let uid: String

    static let contentType = UTType(exportedAs: "fun.yunle.todo.sidebar-list", conformingTo: .item)

    static var transferRepresentation: some TransferRepresentation {
        CodableRepresentation(contentType: contentType)
            .visibility(.ownProcess)
    }
}

nonisolated enum SidebarDrag: Codable, Transferable {
    case group(id: String, uid: String)
    case list(SidebarListDrag)

    static let groupType = UTType(exportedAs: "fun.yunle.todo.sidebar-group", conformingTo: .item)

    static var transferRepresentation: some TransferRepresentation {
        CodableRepresentation(contentType: groupType)
            .visibility(.ownProcess)
        ProxyRepresentation(importing: { (drag: SidebarListDrag) in .list(drag) })
    }

    var id: ListSidebarItemID {
        switch self {
        case .group(let id, _): .group(id)
        case .list(let drag): .list(drag.listId)
        }
    }

    private var uid: String {
        switch self {
        case .group(_, let uid): uid
        case .list(let drag): drag.uid
        }
    }

    @MainActor
    @discardableResult
    func move(to groupId: String? = nil, before next: ListSidebarItemID?, repository: TodoRepository) -> Bool {
        repository.moveSidebarItem(id, toGroupId: groupId, before: next, expectedUid: uid)
    }
}

nonisolated struct ListSidebarLayout {
    enum Row: Identifiable {
        case group(TodoListGroupBucket)
        case list(TodoListItem)

        var id: ListSidebarItemID {
            switch self {
            case .group(let bucket): .group(bucket.id)
            case .list(let list): .list(list.id)
            }
        }

        var parentId: String? {
            guard case .list(let list) = self else { return nil }
            return list.sidebarGroup?.id
        }
    }

    let groups: [TodoListGroupBucket]
    let roots: [ListSidebarItemID]
    let rows: [Row]

    init(snapshot: TodoUiSnapshot) {
        let prefs = snapshot.groupPreferences
        groups = ListGroupPreferencesStore.buildBuckets(lists: snapshot.lists, prefs: prefs)
        let ungrouped = snapshot.ungroupedLists
        roots = prefs.orderedRootItems(groups: groups, ungrouped: ungrouped)
        let folders = Dictionary(uniqueKeysWithValues: groups.map { ($0.id, $0) })
        let lists = Dictionary(uniqueKeysWithValues: ungrouped.map { ($0.id, $0) })
        var visible: [Row] = []
        for root in roots {
            switch root {
            case .group(let id):
                guard let bucket = folders[id] else { continue }
                visible.append(.group(bucket))
                if !bucket.isCollapsed {
                    visible.append(contentsOf: bucket.lists.map(Row.list))
                }
            case .list(let id):
                if let list = lists[id] { visible.append(.list(list)) }
            }
        }
        rows = visible
    }

    func itemAfterGroup(_ groupId: String) -> ListSidebarItemID? {
        guard let index = roots.firstIndex(of: .group(groupId)), index + 1 < roots.count else { return nil }
        return roots[index + 1]
    }

    func siblings(in groupId: String?) -> [ListSidebarItemID] {
        guard let groupId else { return roots }
        return groups.first { $0.id == groupId }?.lists.map { .list($0.id) } ?? []
    }

    struct Destination: Equatable {
        let groupId: String?
        let before: ListSidebarItemID?
    }

    struct Drop: Equatable {
        enum Edge { case before, after, inside }
        let target: Destination
        let marker: ListSidebarItemID
        let edge: Edge
    }

    func drop(over row: Row, draggingList: Bool, fraction: CGFloat) -> Drop? {
        if draggingList, case .group(let bucket) = row, (0.3...0.7).contains(fraction) {
            return Drop(target: .init(groupId: bucket.id, before: nil), marker: row.id, edge: .inside)
        }
        var parent = row.parentId
        var anchor = row.id
        if let id = parent, !draggingList || (fraction > 0.78 && siblings(in: id).last == row.id) {
            parent = nil
            anchor = .group(id)
        } else if fraction < 0.5 {
            return Drop(target: .init(groupId: parent, before: anchor), marker: row.id, edge: .before)
        }
        let siblings = siblings(in: parent)
        guard let index = siblings.firstIndex(of: anchor) else { return nil }
        let next = index + 1 < siblings.count ? siblings[index + 1] : nil
        var marker = anchor
        if let group = groups.first(where: { $0.id == anchor.groupID }), !group.isCollapsed,
           let last = group.lists.last {
            marker = .list(last.id)
        }
        return Drop(target: .init(groupId: parent, before: next), marker: marker, edge: .after)
    }

    // SwiftUI includes the source row in the offset. The row below the line
    // determines its depth, including the gap after a folder's last child.
    func destination(for item: ListSidebarItemID, at offset: Int) -> Destination? {
        guard (0...rows.count).contains(offset) else { return nil }
        let next = offset < rows.count ? rows[offset] : nil
        if case .group = item, let parent = next?.parentId {
            // A group always moves as a unit and can never become another group's child.
            return Destination(groupId: nil, before: itemAfterGroup(parent))
        }
        return Destination(groupId: next?.parentId, before: next?.id)
    }

    @MainActor
    @discardableResult
    func insert(_ drag: SidebarDrag, at offset: Int, repository: TodoRepository) -> Bool {
        guard let target = destination(for: drag.id, at: offset) else { return false }
        return drag.move(to: target.groupId, before: target.before, repository: repository)
    }
}
