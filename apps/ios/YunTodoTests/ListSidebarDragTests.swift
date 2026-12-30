import SwiftUI
import UniformTypeIdentifiers
import XCTest
@testable import YunTodo

nonisolated final class ListSidebarDragTests: XCTestCase {
    func testSidebarUpgradeAndInFlightMove() throws {
        var prefs = ListGroupPreferences(collapsedGroupIds: ["g"], groupOrder: ["g"])
        let body = try XCTUnwrap(prefs.sidebarBody())
        let seed = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
        XCTAssertEqual(seed["moved"] as? [String], [])
        let remote = SidebarResponse(revision: 3, order: ["root": ["list:b", "group:g"], "group:g": ["list:a"]])
        let sent = prefs
        prefs.accept(remote, sent: sent)
        XCTAssertNil(try prefs.sidebarBody())
        XCTAssertEqual(prefs.collapsedGroupIds, ["g"])
        let previous = prefs
        prefs.markMoved(["list:b"])
        prefs.accept(remote, sent: previous)
        let restored = try JSONDecoder().decode(ListGroupPreferences.self, from: JSONEncoder().encode(prefs))
        XCTAssertEqual(restored.sidebarMoves, ["list:b"])
        XCTAssertNotNil(try restored.sidebarBody())
    }

    @MainActor
    func testInsertionSlotsInBothDirectionsKeepRecordQueueUnchanged() throws {
        let container = TodoAppContainer(isXCTest: true)
        let repo = container.repository
        let store = try XCTUnwrap(container.localStore)
        repo.setActiveSession(uid: "owner", sessionId: nil)
        let a = try XCTUnwrap(repo.createList(title: "A"))
        let b = try XCTUnwrap(repo.createList(title: "B"))
        let c = try XCTUnwrap(repo.createList(title: "C"))
        let d = try XCTUnwrap(repo.createList(title: "D"))
        let before = repo.snapshot
        let mutations = store.listMutations(uid: repo.activeUid)
        let drag = SidebarListDrag(listId: b.id, uid: repo.activeUid)
        func insert(_ index: Int) -> Bool {
            ListSidebarLayout(snapshot: repo.snapshot).insert(.list(drag), at: index, repository: repo)
        }

        for offset in [-1, 1, 2, 5] {
            XCTAssertFalse(insert(offset))
            XCTAssertEqual(repo.snapshot, before)
        }
        XCTAssertTrue(insert(3))
        XCTAssertEqual(repo.snapshot.ungroupedLists.map(\.id), [a.id, c.id, b.id, d.id])
        XCTAssertTrue(insert(4))
        XCTAssertEqual(repo.snapshot.ungroupedLists.map(\.id), [a.id, c.id, d.id, b.id])
        XCTAssertTrue(insert(0))
        XCTAssertEqual(repo.snapshot.ungroupedLists.map(\.id), [b.id, a.id, c.id, d.id])
        XCTAssertEqual(repo.snapshot.lists, before.lists)
        XCTAssertEqual(store.listMutations(uid: repo.activeUid), mutations)

        repo.setActiveSession(uid: "other", sessionId: nil)
        XCTAssertEqual(repo.snapshot.groupPreferences, ListGroupPreferences())
        repo.setActiveSession(uid: "owner", sessionId: nil)
        XCTAssertEqual(repo.snapshot.ungroupedLists.map(\.id), [b.id, a.id, c.id, d.id])
    }

    @MainActor
    func testCrossGroupInsertionAndMovingBackToUngroupedSyncOnlyMembership() throws {
        let container = TodoAppContainer(isXCTest: true)
        let repo = container.repository
        let store = try XCTUnwrap(container.localStore)
        repo.setActiveSession(uid: "owner", sessionId: nil)
        let source = TodoListGroupRef(id: "source", name: "工作")
        let target = TodoListGroupRef(id: "target", name: "日常")
        let a = try XCTUnwrap(repo.createList(title: "A", group: target))
        let b = try XCTUnwrap(repo.createList(title: "B", group: target))
        let c = try XCTUnwrap(repo.createList(title: "C", group: source))
        let d = try XCTUnwrap(repo.createList(title: "D"))
        let drag = SidebarListDrag(listId: c.id, uid: repo.activeUid)
        func targetBucket() throws -> TodoListGroupBucket {
            let buckets = ListGroupPreferencesStore.buildBuckets(lists: repo.snapshot.lists, prefs: repo.snapshot.groupPreferences)
            return try XCTUnwrap(buckets.first { $0.id == target.id })
        }

        let originalCount = repo.snapshot.pendingMutationCount
        repo.setListGroupCollapsed(groupId: target.id, collapsed: true)
        XCTAssertTrue(SidebarDrag.list(drag).move(to: target.id, before: .list(b.id), repository: repo))
        XCTAssertEqual(try targetBucket().lists.map(\.id), [a.id, c.id, b.id])
        XCTAssertFalse(try targetBucket().isCollapsed)
        XCTAssertEqual(repo.snapshot.pendingMutationCount, originalCount + 1)
        let membership = try XCTUnwrap(store.listMutations(uid: repo.activeUid).last)
        XCTAssertEqual(membership.id, c.id)
        XCTAssertFalse(membership.removeGroup)
        XCTAssertEqual(TodoJson.parseListValue(try XCTUnwrap(membership.valueJson))?.groupId, target.id)

        XCTAssertTrue(SidebarDrag.list(drag).move(to: target.id, before: .list(a.id), repository: repo))
        XCTAssertEqual(try targetBucket().lists.map(\.id), [c.id, a.id, b.id])
        XCTAssertEqual(repo.snapshot.pendingMutationCount, originalCount + 1)
        XCTAssertTrue(SidebarDrag.list(drag).move(before: nil, repository: repo))
        XCTAssertEqual(repo.snapshot.ungroupedLists.map(\.id), [d.id, c.id])
        XCTAssertEqual(try targetBucket().lists.map(\.id), [a.id, b.id])
        XCTAssertEqual(repo.snapshot.pendingMutationCount, originalCount + 2)
        XCTAssertEqual(store.listMutations(uid: repo.activeUid).last?.removeGroup, true)
    }

    @MainActor
    func testStaleDragsDoNotChangeMembershipOrOrder() throws {
        let container = TodoAppContainer(isXCTest: true)
        let repo = container.repository
        let group = TodoListGroupRef(id: "group", name: "工作")
        let a = try XCTUnwrap(repo.createList(title: "A", group: group))
        let b = try XCTUnwrap(repo.createList(title: "B"))
        let drag = SidebarListDrag(listId: a.id, uid: repo.activeUid)
        let stale = SidebarListDrag(listId: a.id, uid: "previous")
        XCTAssertTrue(repo.deleteList(listId: b.id))
        let snapshot = repo.snapshot
        XCTAssertFalse(SidebarDrag.list(stale).move(before: nil, repository: repo))
        XCTAssertFalse(SidebarDrag.list(drag).move(before: .list(b.id), repository: repo))
        XCTAssertFalse(SidebarDrag.list(drag).move(to: "missing", before: nil, repository: repo))
        XCTAssertFalse(repo.moveSidebarItem(.list(b.id), toGroupId: group.id, before: .list(a.id), expectedUid: repo.activeUid))
        XCTAssertEqual(repo.snapshot, snapshot)
    }

    @MainActor
    func testManualOrderSurvivesRenamesNewListsAndGroupPreferenceChanges() throws {
        let container = TodoAppContainer(isXCTest: true)
        let repo = container.repository
        let group = TodoListGroupRef(id: "g", name: "工作")
        let a = try XCTUnwrap(repo.createList(title: "A", group: group))
        let b = try XCTUnwrap(repo.createList(title: "B", group: group))
        let c = try XCTUnwrap(repo.createList(title: "C", group: group))
        XCTAssertTrue(repo.moveSidebarItem(.list(c.id), toGroupId: group.id, before: .list(a.id), expectedUid: repo.activeUid))
        repo.setListGroupCollapsed(groupId: group.id, collapsed: true)
        repo.reorderListGroups(orderedIds: [group.id])
        _ = try XCTUnwrap(repo.renameList(listId: a.id, title: "Z"))
        let added = try XCTUnwrap(repo.createList(title: "AA", group: group))
        let second = try XCTUnwrap(repo.createList(title: "00", group: group))
        repo.refreshSnapshot()
        func order() -> [String] {
            ListGroupPreferencesStore.buildBuckets(lists: repo.snapshot.lists, prefs: repo.snapshot.groupPreferences)
                .first?.lists.map(\.id) ?? []
        }
        XCTAssertEqual(order(), [c.id, a.id, b.id, second.id, added.id])
        XCTAssertTrue(repo.deleteList(listId: a.id))
        XCTAssertEqual(order(), [c.id, b.id, second.id, added.id])
    }

    @MainActor
    func testDropAboveCollapsedArchiveRemovesMembershipAndPersistsAtRoot() throws {
        let container = TodoAppContainer(isXCTest: true)
        let repo = container.repository
        let store = try XCTUnwrap(container.localStore)
        repo.setActiveSession(uid: "owner", sessionId: nil)
        let archive = TodoListGroupRef(id: "archive", name: "归档")
        let source = TodoListGroupRef(id: "source", name: "其他")
        _ = try XCTUnwrap(repo.createList(title: "旧资料", group: archive))
        _ = try XCTUnwrap(repo.createList(title: "保留", group: source))
        let ai = try XCTUnwrap(repo.createList(title: "AI 自动化", group: source))
        let loose = try XCTUnwrap(repo.createList(title: "备忘"))
        repo.reorderListGroups(orderedIds: [archive.id, source.id])
        repo.setListGroupCollapsed(groupId: archive.id, collapsed: true)
        let original = store.listMutations(uid: repo.activeUid)
        let drag = SidebarDrag.list(SidebarListDrag(listId: ai.id, uid: repo.activeUid))
        func layout() -> ListSidebarLayout { ListSidebarLayout(snapshot: repo.snapshot) }

        XCTAssertEqual(layout().rows.first?.id, .group(archive.id))
        XCTAssertTrue(layout().insert(drag, at: 0, repository: repo))
        let expected: [ListSidebarItemID] = [.list(ai.id), .group(archive.id), .group(source.id), .list(loose.id)]
        XCTAssertEqual(layout().roots, expected)
        XCTAssertNil(try XCTUnwrap(repo.snapshot.lists.first { $0.id == ai.id }).value.groupId)
        XCTAssertTrue(repo.snapshot.groupPreferences.collapsedSet.contains(archive.id))
        let mutations = store.listMutations(uid: repo.activeUid)
        XCTAssertEqual(mutations.count, original.count + 1)
        XCTAssertEqual(mutations.last?.id, ai.id)
        XCTAssertEqual(mutations.last?.removeGroup, true)

        // The same gap is now a no-op. The next folder boundary must stay outside too.
        XCTAssertFalse(layout().insert(drag, at: 1, repository: repo))
        XCTAssertTrue(layout().insert(drag, at: 2, repository: repo))
        XCTAssertEqual(layout().roots, [.group(archive.id), .list(ai.id), .group(source.id), .list(loose.id)])
        XCTAssertTrue(drag.move(before: .group(archive.id), repository: repo))
        XCTAssertEqual(store.listMutations(uid: repo.activeUid), mutations)
        repo.setActiveSession(uid: "other", sessionId: nil)
        XCTAssertTrue(layout().roots.isEmpty)
        repo.setActiveSession(uid: "owner", sessionId: nil)
        XCTAssertEqual(layout().roots, expected)
        XCTAssertEqual(repo.renameListGroup(groupId: archive.id, newName: "旧项目"), 1)
        XCTAssertEqual(layout().roots, expected)
        XCTAssertTrue(repo.snapshot.groupPreferences.collapsedSet.contains(archive.id))
    }

    @MainActor
    func testWholeGroupCanCrossListsAndGroupsWithoutNestingOrMutatingChildren() throws {
        let container = TodoAppContainer(isXCTest: true)
        let repo = container.repository
        let store = try XCTUnwrap(container.localStore)
        repo.setActiveSession(uid: "owner", sessionId: nil)
        let a = TodoListGroupRef(id: "a", name: "A")
        let b = TodoListGroupRef(id: "b", name: "B")
        let a1 = try XCTUnwrap(repo.createList(title: "A1", group: a))
        let a2 = try XCTUnwrap(repo.createList(title: "A2", group: a))
        let b1 = try XCTUnwrap(repo.createList(title: "B1", group: b))
        let c = try XCTUnwrap(repo.createList(title: "C"))
        let d = try XCTUnwrap(repo.createList(title: "D"))
        let original = store.listMutations(uid: repo.activeUid)
        repo.setListGroupCollapsed(groupId: b.id, collapsed: true)
        let drag = SidebarDrag.group(id: a.id, uid: repo.activeUid)
        func layout() -> ListSidebarLayout { ListSidebarLayout(snapshot: repo.snapshot) }
        XCTAssertEqual(layout().rows.map(\.id), [.group(a.id), .list(a1.id), .list(a2.id), .group(b.id), .list(c.id), .list(d.id)])
        XCTAssertFalse(layout().insert(drag, at: 2, repository: repo))
        XCTAssertTrue(layout().insert(drag, at: 5, repository: repo))
        XCTAssertEqual(layout().rows.map(\.id), [.group(b.id), .list(c.id), .group(a.id), .list(a1.id), .list(a2.id), .list(d.id)])
        XCTAssertTrue(layout().insert(drag, at: layout().rows.count, repository: repo))
        XCTAssertEqual(layout().roots, [.group(b.id), .list(c.id), .list(d.id), .group(a.id)])
        XCTAssertTrue(layout().insert(drag, at: 0, repository: repo))
        XCTAssertEqual(layout().roots, [.group(a.id), .group(b.id), .list(c.id), .list(d.id)])

        let folded = SidebarDrag.group(id: b.id, uid: repo.activeUid)
        XCTAssertTrue(layout().insert(folded, at: 0, repository: repo))
        XCTAssertTrue(repo.snapshot.groupPreferences.collapsedSet.contains(b.id))
        XCTAssertFalse(drag.move(to: b.id, before: .list(b1.id), repository: repo))
        XCTAssertFalse(SidebarDrag.group(id: b.id, uid: "other").move(before: nil, repository: repo))
        XCTAssertFalse(SidebarDrag.group(id: "missing", uid: repo.activeUid).move(before: nil, repository: repo))
        XCTAssertFalse(drag.move(before: .group("missing"), repository: repo))
        XCTAssertEqual(layout().roots, [.group(b.id), .group(a.id), .list(c.id), .list(d.id)])
        XCTAssertTrue(layout().insert(folded, at: 3, repository: repo))
        repo.refreshSnapshot()
        XCTAssertEqual(layout().rows.map(\.id), [.group(a.id), .list(a1.id), .list(a2.id), .group(b.id), .list(c.id), .list(d.id)])
        XCTAssertEqual(store.listMutations(uid: repo.activeUid), original)
    }

    @MainActor
    func testGroupSheetKeepsIndependentSlotsAndLastChildCanLeaveAtFolderBoundary() throws {
        let container = TodoAppContainer(isXCTest: true)
        let repo = container.repository
        let a = TodoListGroupRef(id: "a", name: "A")
        let b = TodoListGroupRef(id: "b", name: "B")
        let a1 = try XCTUnwrap(repo.createList(title: "A1", group: a))
        let b1 = try XCTUnwrap(repo.createList(title: "B1", group: b))
        let loose = try XCTUnwrap(repo.createList(title: "C"))
        let item = SidebarDrag.list(SidebarListDrag(listId: loose.id, uid: repo.activeUid))
        func layout() -> ListSidebarLayout { ListSidebarLayout(snapshot: repo.snapshot) }
        // The gap following an expanded group's last child is at root level.
        XCTAssertTrue(layout().insert(item, at: 2, repository: repo))
        XCTAssertEqual(layout().roots, [.group(a.id), .list(loose.id), .group(b.id)])
        repo.reorderListGroups(orderedIds: [b.id, a.id])
        XCTAssertEqual(layout().roots, [.group(b.id), .list(loose.id), .group(a.id)])
        let last = SidebarDrag.list(SidebarListDrag(listId: b1.id, uid: repo.activeUid))
        XCTAssertTrue(layout().insert(last, at: 2, repository: repo))
        XCTAssertEqual(layout().roots, [.list(b1.id), .list(loose.id), .group(a.id)])
        XCTAssertEqual(repo.snapshot.groupPreferences.groupOrder, [a.id])
        XCTAssertTrue(layout().insert(item, at: 3, repository: repo))
        XCTAssertEqual(layout().roots, [.list(b1.id), .group(a.id)])
        XCTAssertEqual(layout().groups.first?.lists.map(\.id), [loose.id, a1.id])
        XCTAssertTrue(layout().insert(item, at: layout().rows.count, repository: repo))
        XCTAssertEqual(layout().roots, [.list(b1.id), .group(a.id), .list(loose.id)])
    }

    @MainActor
    func testRowEdgesAndGroupCenterUseDifferentDestinations() throws {
        let container = TodoAppContainer(isXCTest: true)
        let repo = container.repository
        let group = TodoListGroupRef(id: "archive", name: "归档")
        let a = try XCTUnwrap(repo.createList(title: "A", group: group))
        let b = try XCTUnwrap(repo.createList(title: "B", group: group))
        let loose = try XCTUnwrap(repo.createList(title: "AI 自动化"))
        let layout = ListSidebarLayout(snapshot: repo.snapshot)
        let header = try XCTUnwrap(layout.rows.first)
        let top = layout.drop(over: header, draggingList: true, fraction: 0.1)
        XCTAssertEqual(top?.target, .init(groupId: nil, before: .group(group.id)))
        XCTAssertEqual(top?.edge, .before)
        let middle = layout.drop(over: header, draggingList: true, fraction: 0.5)
        XCTAssertEqual(middle?.target, .init(groupId: group.id, before: nil))
        XCTAssertEqual(middle?.edge, .inside)
        let bottom = layout.drop(over: header, draggingList: true, fraction: 0.9)
        XCTAssertEqual(bottom?.marker, .list(b.id))
        XCTAssertEqual(bottom?.target, .init(groupId: nil, before: .list(loose.id)))
        XCTAssertEqual(layout.drop(over: .list(a), draggingList: false, fraction: 0.1), bottom)
        XCTAssertEqual(layout.drop(over: .list(b), draggingList: true, fraction: 0.95), bottom)
        XCTAssertEqual(layout.drop(over: .list(a), draggingList: true, fraction: 0.6)?.target,
                       .init(groupId: group.id, before: .list(b.id)))
        XCTAssertEqual(layout.drop(over: .list(b), draggingList: true, fraction: 0.6)?.target,
                       .init(groupId: group.id, before: nil))
        repo.setListGroupCollapsed(groupId: group.id, collapsed: true)
        let folded = ListSidebarLayout(snapshot: repo.snapshot)
        XCTAssertEqual(folded.drop(over: folded.rows[0], draggingList: false, fraction: 0.9)?.marker, .group(group.id))
    }

    func testListDragCanDropOnAGroupButDoesNotOfferTextToTaskTargets() async throws {
        let provider = NSItemProvider()
        provider.register(SidebarListDrag(listId: "a", uid: "owner"))
        XCTAssertFalse(provider.canLoadObject(ofClass: NSString.self))
        XCTAssertFalse(provider.hasItemConformingToTypeIdentifier(UTType.data.identifier))
        let group = NSItemProvider()
        group.register(SidebarDrag.group(id: "b", uid: "owner"))
        XCTAssertFalse(group.hasItemConformingToTypeIdentifier(UTType.data.identifier))
        XCTAssertTrue(Set(group.registeredTypeIdentifiers).isDisjoint(with: provider.registeredTypeIdentifiers))
        let item: SidebarDrag = try await withCheckedThrowingContinuation { continuation in
            _ = provider.loadTransferable(type: SidebarDrag.self) { continuation.resume(with: $0) }
        }
        guard case .list(let drag) = item else { return XCTFail("Expected a list on the group header") }
        XCTAssertEqual(drag.listId, "a")
        XCTAssertEqual(drag.uid, "owner")
    }

    func testIncompleteGroupMetadataStillDisplaysEachListOnce() {
        let child = TodoListItem(id: "child", version: 1,
            value: .init(title: "出行", groupId: " archive ", groupName: "归档", rawJson: "{}"), updatedAt: "")
        let loose = TodoListItem(id: "loose", version: 1,
            value: .init(title: "AI 自动化", groupId: "archive", groupName: " ", rawJson: "{}"), updatedAt: "")
        var snapshot = TodoUiSnapshot(lists: [child, loose])
        snapshot.groupPreferences.setSidebarOrder([.list(loose.id), .group("archive")], in: nil, currentLists: snapshot.lists)
        let layout = ListSidebarLayout(snapshot: snapshot)
        XCTAssertEqual(layout.rows.map(\.id), [.list(loose.id), .group("archive"), .list(child.id)])
        XCTAssertEqual(layout.rows.map(\.parentId), [nil, nil, "archive"])
    }

    func testLegacyPreferencesKeepGroupOrderAndCollapse() throws {
        let legacy = Data(#"{"groupOrder":["b","a"],"collapsedGroupIds":["a"]}"#.utf8)
        let prefs = try JSONDecoder().decode(ListGroupPreferences.self, from: legacy)
        XCTAssertEqual(prefs, ListGroupPreferences(collapsedGroupIds: ["a"], groupOrder: ["b", "a"]))
    }
}
