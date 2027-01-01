import Foundation
import Synchronization
import XCTest
import protocol YunleAuth.YunleSharedAccountHintStorage
import struct YunleAuth.YunleSharedAccountHint
@testable import YunTodo

nonisolated final class MacStartupTests: XCTestCase {
    func testOnlyOneCopyCanOwnTheSessionUntilExit() throws {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: file) }
        do {
            let first = try XCTUnwrap(MacSessionOwner(file: file))
            defer { withExtendedLifetime(first) {} }
            XCTAssertNil(try MacSessionOwner(file: file))
        }
        XCTAssertNotNil(try MacSessionOwner(file: file))
    }

    func testDelayedRefreshCannotInvalidateOrReplaceRotatedKeychainSession() async throws {
        for status in [400, 200] {
            let storage = InMemoryAuthStorage(nowMs: { 1_000 })
            try storage.writeSession(PersistedAuthSession(uid: "u", sessionId: "s", refreshToken: "old", updatedAt: 1_000))
            let client = OAuthClient(transport: { request in
                // A second copy saved the rotation while this request was in flight.
                try storage.writeSession(PersistedAuthSession(uid: "u", sessionId: "s", refreshToken: "new", updatedAt: 2_000))
                let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!
                let body = status == 400
                    ? #"{"error":"invalid_grant","error_description":"session not found"}"#
                    : #"{"access_token":"late","refresh_token":"late","token_type":"Bearer","expires_in":300}"#
                return (Data(body.utf8), response)
            })
            let manager = TodoAuthManager(storage: storage, oauthClient: client, nowMs: { 3_000 })
            do {
                _ = try await manager.getAccessToken()
                XCTFail("Accepted a stale refresh result")
            } catch is SessionSwitchedError {}
            catch { XCTFail("Unexpected error: \(error)") }
            let current = try XCTUnwrap(storage.readSession())
            XCTAssertEqual(current.refreshToken, "new")
            XCTAssertFalse(current.reauthRequired)
        }
    }

    private func task(
        _ id: String,
        updated: String,
        created: String? = nil,
        important: Bool = false,
        due: String? = nil,
        order: Double? = nil
    ) -> TodoTaskItem {
        TodoTaskItem(
            id: id,
            version: 1,
            value: TodoTaskValue(
                title: id,
                importance: important ? .high : .normal,
                dueDateTime: due.map { TodoDateTime(dateTime: $0, timeZone: "UTC") },
                sortOrder: order,
                rawJson: "{}"
            ),
            createdAt: created,
            updatedAt: updated
        )
    }

    func testStartupSortPreservesPriorityDueDateAndManualOrder() {
        let tasks = [
            task("a", updated: "2026-04-01T00:00:00Z", important: true, order: .nan),
            task("b", updated: "2026-04-02T00:00:00Z", due: "2026-04-10", order: 2),
            task("c", updated: "2026-04-03T00:00:00Z", important: true, due: "2026-04-11", order: 2),
            task("d", updated: "2026-04-04T00:00:00Z", created: "2026-03-01T00:00:00Z", order: -.infinity),
            task("e", updated: "2026-04-01T00:00:00Z", important: true, due: "2026-04-10", order: 1)
        ]
        XCTAssertEqual(TodoSortMode.default.sortTasks(tasks).map(\.id), ["e", "c", "a", "b", "d"])
        XCTAssertEqual(TodoSortMode.dueDate.sortTasks(tasks).map(\.id), ["e", "b", "c", "a", "d"])
        XCTAssertEqual(TodoSortMode.importance.sortTasks(tasks).map(\.id), ["c", "a", "e", "d", "b"])
        XCTAssertEqual(TodoSortMode.manual.sortTasks(tasks).map(\.id), ["e", "c", "b", "d", "a"])
        XCTAssertEqual(TodoSortMode.updated.sortTasks(tasks).map(\.id), ["d", "c", "b", "a", "e"])
        XCTAssertEqual(TodoSortMode.created.sortTasks(tasks).map(\.id), ["c", "b", "a", "e", "d"])
    }

    func testStartupSortUsesAbsoluteTimeAndBreaksMillisecondTiesById() {
        let tasks = [
            task("z", updated: "2026-04-01T00:00:00.910987Z"),
            task("c", updated: "2026-04-01T08:00:00.910+08:00"),
            task("b", updated: "2026-04-01T00:00:00.910Z"),
            task("a", updated: "2026-04-01 00:00:00.910"),
            task("early", updated: "2026-04-01T00:00:00Z"),
            task("latest", updated: "2026-04-01T00:00:00.911Z"),
            task("broken", updated: "invalid"),
            task("epoch", updated: "1970-01-01T00:00:00.000Z")
        ]
        for mode in TodoSortMode.allCases {
            XCTAssertEqual(
                mode.sortTasks(tasks).map(\.id),
                ["latest", "a", "b", "c", "z", "early", "broken", "epoch"],
                "\(mode)"
            )
        }
    }

    func testTagCountsStillNormalizeImportedTags() {
        let tags = [" 项目\t\r\n一 ", "项目 一", "#Cafe\u{301}", "#CAFÉ", "\0"]
        XCTAssertEqual(TodoTagHelper.readTaskTags(tags), ["项目 一", "#Café"])
        XCTAssertEqual(TodoTagHelper.tagKey(" #A\r\n\tB "), "#a b")
        XCTAssertEqual(TodoTagHelper.normalizeSingle(" #A\r\n\tB "), "A B")
    }

    func testStartupSortDoesNotRollInvalidTimesIntoTheNextDay() {
        let tasks = [
            task("hour", updated: "2026-12-31T25:00:00Z"),
            task("minute", updated: "2026-12-31T23:60:00.000Z"),
            task("second", updated: "2026-12-31T23:59:60Z"),
            task("valid", updated: "2026-12-31T23:59:59.999Z"),
            task("epoch", updated: "1970-01-01T00:00:00Z")
        ]
        XCTAssertEqual(TodoSortMode.updated.sortTasks(tasks).map(\.id), ["valid", "epoch", "hour", "minute", "second"])
    }

    @MainActor
    func testListCacheFollowsChangesToDayRouteFiltersAndAccount() throws {
        let cache = TodoTaskListState.Cache()
        let time = "2026-04-10T00:00:00Z"
        var first = task("first", updated: time, due: "2026-04-10", order: 2)
        first.value.tags = ["Work", "Next"]
        let next = task("next", updated: time, due: "2026-04-11", order: 1)
        var input = TodoTaskListState.Input(
            snapshot: TodoUiSnapshot(tasks: [first, next]),
            filter: .today, sortMode: .default, searchText: "", tagFilter: .all,
            viewMode: .flat, myDayStrategy: .todayOnly,
            today: try XCTUnwrap(TodoDateUtils.date(fromKey: "2026-04-10")),
            lingering: TaskCompletionLingerStore(), isMultiSelectMode: false,
            showCompleted: false, selectedTaskIds: []
        )
        XCTAssertEqual(cache.state(for: input).activeTasks.map(\.id), ["first"])
        XCTAssertTrue(cache.state(for: input).hasSelectableTasks)
        XCTAssertTrue(cache.state(for: input).visibleSelectableTaskIds.isEmpty)
        input.today = try XCTUnwrap(TodoDateUtils.date(fromKey: "2026-04-11"))
        XCTAssertEqual(cache.state(for: input).activeTasks.map(\.id), ["next"])
        input.myDayStrategy = .includeOverdue
        XCTAssertEqual(cache.state(for: input).todayOverdueTargets.map(\.id), ["first"])
        input.filter = .planned
        XCTAssertEqual(cache.state(for: input).plannedBuckets.map(\.horizon), [.overdue, .today])
        input.filter = .all
        input.sortMode = .manual
        XCTAssertEqual(cache.state(for: input).activeTasks.map(\.id), ["next", "first"])
        input.searchText = "firs"
        XCTAssertEqual(cache.state(for: input).activeTasks.map(\.id), ["first"])
        input.searchText = ""
        input.tagFilter = .uncategorized
        XCTAssertEqual(cache.state(for: input).activeTasks.map(\.id), ["next"])
        input.tagFilter = .tag("Work")
        XCTAssertEqual(cache.state(for: input).activeTasks.map(\.id), ["first"])
        input.tagFilter = .all
        input.viewMode = .byTag
        input.isMultiSelectMode = true
        input.selectedTaskIds = ["first", "next"]
        let grouped = cache.state(for: input)
        XCTAssertTrue(grouped.isTagGrouped)
        XCTAssertEqual(grouped.visibleSelectableTaskIds.count, 2)
        XCTAssertTrue(grouped.allVisibleSelected)
        input.snapshot.tasks[0].value.status = .completed
        XCTAssertEqual(cache.state(for: input).visibleSelectableTaskIds, ["next"])
        input.showCompleted = true
        XCTAssertEqual(cache.state(for: input).visibleSelectableTaskIds, ["next", "first"])
        _ = input.lingering.begin(
            taskId: first.id, previousStatus: .notStarted, insertAfterId: nil,
            plannedHorizon: nil, spawnedNextId: nil
        )
        XCTAssertTrue(cache.state(for: input).displayedCompleted.isEmpty)
        XCTAssertTrue(cache.state(for: input).displayedActive.contains { $0.id == first.id })
        input.lingering.clearAll()
        input.snapshot = TodoUiSnapshot(activeUid: "other")
        let other = cache.state(for: input)
        XCTAssertTrue(other.isEmpty)
        XCTAssertTrue(other.currentViewTags.isEmpty)
        XCTAssertTrue(other.visibleSelectableTaskIds.isEmpty)
    }

    nonisolated private final class HintStore: YunleSharedAccountHintStorage {
        private let readCount = Mutex(0)
        var reads: Int { readCount.withLock { $0 } }

        func readHint() -> YunleSharedAccountHint? {
            readCount.withLock { $0 += 1 }
            return nil
        }

        func writeHint(_ hint: YunleSharedAccountHint?) {}
    }

    @MainActor
    func testGuestStartupReadsAccountHintOnlyOnce() async {
        let store = HintStore()
        let container = TodoAppContainer(authStorage: InMemoryAuthStorage(), sharedHintStore: store, isXCTest: true)
        await Task.yield()
        XCTAssertEqual(container.authSnapshot.status, .guest)
        XCTAssertEqual(store.reads, 1)
        container.reloadSharedHint()
        XCTAssertEqual(store.reads, 2)
    }

    func testStartupRevisionDetectsWritesFromEitherDatabaseConnection() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: dir) }
        let url = dir.appendingPathComponent("tasks.sqlite")
        let reader = try SqliteTodoLocalStore(databaseURL: url)
        let writer = try SqliteTodoLocalStore(databaseURL: url)
        let original = try XCTUnwrap(reader.revision())
        XCTAssertEqual(reader.revision(), original)
        var record = TodoRecord(
            id: "one", kind: .task, version: 1, valueJson: #"{"title":"First"}"#,
            updatedAt: "2026-04-01T00:00:00Z"
        )
        try writer.putRecords(uid: TodoConfig.localUid, records: [record])
        let external = try XCTUnwrap(reader.revision())
        XCTAssertNotEqual(external, original)
        record.id = "two"
        try reader.putRecords(uid: TodoConfig.localUid, records: [record])
        XCTAssertNotEqual(try XCTUnwrap(reader.revision()), external)
    }

    @MainActor
    func testOnlyFirstUnchangedActivationCanReuseLaunchSnapshot() throws {
        let badgeURL = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: badgeURL) }
        let container = TodoAppContainer(authStorage: InMemoryAuthStorage(), isXCTest: true, macBadgeSnapshotURL: badgeURL)
        let original = Date(timeIntervalSince1970: 1_700_000_000)
        try FileManager.default.setAttributes([.modificationDate: original], ofItemAtPath: badgeURL.path)
        func lastWrite() throws -> Date {
            let attributes = try FileManager.default.attributesOfItem(atPath: badgeURL.path)
            return try XCTUnwrap(attributes[.modificationDate] as? Date)
        }
        container.onBecomeActive()
        XCTAssertEqual(try lastWrite(), original)
        container.onBecomeActive()
        XCTAssertNotEqual(try lastWrite(), original)
    }

    @MainActor
    func testFirstActivationPicksUpExternalChangesAndRefreshesBadge() throws {
        let badgeURL = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: badgeURL) }
        let container = TodoAppContainer(authStorage: InMemoryAuthStorage(), isXCTest: true, macBadgeSnapshotURL: badgeURL)
        func badge() throws -> TodoBadgeSnapshot {
            try JSONDecoder().decode(TodoBadgeSnapshot.self, from: Data(contentsOf: badgeURL))
        }
        XCTAssertEqual(try badge().totalOpenCount, 0)
        let store = try XCTUnwrap(container.localStore)
        let record = TodoRecord(
            id: "external",
            kind: .task,
            version: 1,
            valueJson: #"{"title":"External change","status":"notStarted"}"#,
            updatedAt: "2026-04-01T00:00:00Z"
        )
        try store.putRecords(uid: TodoConfig.localUid, records: [record])
        XCTAssertTrue(container.repository.snapshot.tasks.isEmpty)
        container.onBecomeActive()
        XCTAssertEqual(container.repository.snapshot.tasks.map(\.id), [record.id])
        XCTAssertEqual(try badge().totalOpenCount, 1)
    }

    @MainActor
    func testParsedSnapshotCacheInvalidatesOnUpdateDeleteAndAccountSwitchAndSpeedsUpRefresh() throws {
        let badgeURL = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: badgeURL) }
        let container = TodoAppContainer(authStorage: InMemoryAuthStorage(), isXCTest: true, macBadgeSnapshotURL: badgeURL)
        let store = try XCTUnwrap(container.localStore)

        var seed: [TodoRecord] = []
        for idx in 0..<1_000 {
            let id = String(format: "00000000-0000-4000-8000-%012d", idx)
            let steps = (0..<5).map { stepIdx in
                #"{"id":"s-\#(stepIdx)","displayName":"Step \#(stepIdx)","isChecked":false}"#
            }.joined(separator: ",")
            seed.append(TodoRecord(
                id: id,
                kind: .task,
                version: 1,
                valueJson: #"{"title":"Task \#(idx)","status":"notStarted","checklistItems":[\#(steps)]}"#,
                updatedAt: "2026-12-28T00:00:00Z"
            ))
        }
        try store.putRecords(uid: TodoConfig.localUid, records: seed)

        let coldStart = CFAbsoluteTimeGetCurrent()
        container.repository.refreshSnapshot()
        let coldMs = (CFAbsoluteTimeGetCurrent() - coldStart) * 1000.0
        XCTAssertEqual(container.repository.snapshot.tasks.count, 1_000)

        let editedId = "00000000-0000-4000-8000-000000000001"
        try store.putRecords(uid: TodoConfig.localUid, records: [
            TodoRecord(
                id: editedId,
                kind: .task,
                version: 2,
                valueJson: #"{"title":"Task 1 Updated","status":"notStarted","checklistItems":[]}"#,
                updatedAt: "2026-12-28T01:00:00Z"
            ),
        ])
        let warmStart = CFAbsoluteTimeGetCurrent()
        container.repository.refreshSnapshot()
        let warmMs = (CFAbsoluteTimeGetCurrent() - warmStart) * 1000.0
        print(String(format: "[Perf] TodoRepository.refreshSnapshot 1000 tasks: cold=%.2fms warm=%.2fms speedup=%.2fx", coldMs, warmMs, coldMs / max(warmMs, 0.01)))

        XCTAssertEqual(container.repository.snapshot.tasks.first(where: { $0.id == editedId })?.value.title, "Task 1 Updated")

        // Delete removes evicted entry from snapshot.
        try store.putRecords(uid: TodoConfig.localUid, records: [
            TodoRecord(
                id: editedId,
                kind: .task,
                version: 3,
                valueJson: nil,
                updatedAt: "2026-12-28T02:00:00Z",
                deletedAt: "2026-12-28T02:00:00Z"
            ),
        ])
        container.repository.refreshSnapshot()
        XCTAssertEqual(container.repository.snapshot.tasks.count, 999)
        XCTAssertNil(container.repository.snapshot.tasks.first(where: { $0.id == editedId }))

        // Switching account clears previous account cache.
        container.repository.setActiveSession(uid: "other-account-uid", sessionId: "sess-2")
        XCTAssertTrue(container.repository.snapshot.tasks.isEmpty)
    }

    @MainActor
    func testMacTerminationCoordinatorRepliesOnceAndHandlesIdleActiveAndReentry() async {
        // 1. Idle -> terminateNow immediately.
        var idlePrepared = false
        let idle = MacTerminationCoordinator(
            prepare: { idlePrepared = true },
            beginTermination: {
                let manager = TodoAuthManager(storage: InMemoryAuthStorage())
                return manager.beginTermination()
            },
            drain: { _, _ in .persisted }
        )
        var idleReplied = 0
        XCTAssertEqual(idle.handleTerminate { _ in idleReplied += 1 }, .terminateNow)
        XCTAssertTrue(idlePrepared)
        XCTAssertEqual(idleReplied, 0)

        // 2. Active work + repeated termination requests -> terminateLater, single reply.
        let replyReceived = expectation(description: "single termination reply")
        let storage = InMemoryAuthStorage()
        try? storage.writeSession(PersistedAuthSession(uid: "u1", sessionId: "s1", refreshToken: "rt-1", updatedAt: 100))
        let refreshStarted = expectation(description: "refresh started")
        let releaseGate = DispatchSemaphore(value: 0)
        let client = OAuthClient(transport: { req in
            refreshStarted.fulfill()
            await withCheckedContinuation { cont in
                DispatchQueue.global().async {
                    releaseGate.wait()
                    cont.resume()
                }
            }
            let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
            return (Data(#"{"access_token":"a2","refresh_token":"rt-2","token_type":"Bearer","expires_in":300}"#.utf8), resp)
        })
        let manager = TodoAuthManager(storage: storage, oauthClient: client)
        let caller = Task { try? await manager.getAccessToken(forceRefresh: true) }
        await fulfillment(of: [refreshStarted], timeout: 2)

        var replyCount = 0
        let active = MacTerminationCoordinator(
            timeout: .seconds(2),
            prepare: {},
            beginTermination: { manager.beginTermination() },
            drain: { capture, timeout in
                await manager.drainAfterTerminationCapture(capture, timeout: timeout)
            }
        )
        XCTAssertEqual(active.handleTerminate { _ in
            replyCount += 1
            replyReceived.fulfill()
        }, .terminateLater)
        // Re-entrant Cmd+Q / window-close request must also return .terminateLater without double-replying.
        XCTAssertEqual(active.handleTerminate { _ in
            replyCount += 1
        }, .terminateLater)

        releaseGate.signal()
        await fulfillment(of: [replyReceived], timeout: 3)
        _ = await caller.value
        XCTAssertEqual(replyCount, 1)
        XCTAssertEqual(try? storage.readSession()?.refreshToken, "rt-2")
    }

    @MainActor
    func testForegroundActivationDebounceSkipsInitialDuplicateAndCancelsOnResign() async throws {
        let storage = InMemoryAuthStorage()
        try storage.writeSession(
            PersistedAuthSession(uid: "uid-deb", sessionId: "sess-deb", refreshToken: "rt-1", updatedAt: 100)
        )
        let sleepCalls = Mutex(0)
        let container = TodoAppContainer(
            authStorage: storage,
            isXCTest: true,
            enableAutomaticNetworkSync: true,
            foregroundActivationDebounce: .milliseconds(300),
            foregroundActivationSleep: { _ in
                sleepCalls.withLock { $0 += 1 }
                try await Task.sleep(for: .seconds(10))
            }
        )

        // First activation immediately after authenticated init skips duplicate startup sync.
        container.onBecomeActive()
        XCTAssertFalse(container.hasPendingForegroundActivation)
        XCTAssertEqual(sleepCalls.withLock { $0 }, 0)

        // Subsequent activation schedules debounce, cancelled cleanly on willResignActive.
        container.onBecomeActive()
        XCTAssertTrue(container.hasPendingForegroundActivation)
        container.onWillResignActive()
        XCTAssertFalse(container.hasPendingForegroundActivation)

        // Subsequent activation cancelled cleanly on prepareForTermination.
        container.onBecomeActive()
        XCTAssertTrue(container.hasPendingForegroundActivation)
        container.prepareForTermination()
        XCTAssertFalse(container.hasPendingForegroundActivation)
    }
}
