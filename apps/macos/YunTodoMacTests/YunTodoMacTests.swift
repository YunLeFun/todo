import Foundation
import SwiftUI
import XCTest
import class YunleAuth.InMemorySharedAccountHintStorage
@testable import YunTodo

nonisolated final class YunTodoMacTests: XCTestCase {
    func testWritingDraftLinkRequiresAnExactReference() {
        let link = "yunzhan://article/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        XCTAssertEqual(writingDraftURL(in: "备注\n" + link)?.absoluteString, link)
        XCTAssertNil(writingDraftURL(in: link + "?path=/tmp/private.md"))
        XCTAssertNil(writingDraftURL(in: link + "/more"))
        let cloud = "yunzhan://cloud/" + String(repeating: "a", count: 64)
        XCTAssertEqual(writingDraftURL(in: cloud)?.absoluteString, cloud)
        XCTAssertNil(writingDraftURL(in: cloud + "?site=other"))
        XCTAssertNil(writingDraftURL(in: String(cloud.dropLast())))
        XCTAssertNil(writingDraftURL(in: "https://example.org/" + link))
    }

    private actor MockTodoApiClient: TodoApiClientProtocol {
        var failNextMutationWith402TaskId: String?
        private var nextApplyError: Error?

        func failNextApply(with error: Error) {
            nextApplyError = error
        }

        var appliedMutationIds: [String] = []

        func setFailNextMutation402(taskId: String?) {
            failNextMutationWith402TaskId = taskId
        }

        func getAppliedMutationIds() -> [String] {
            appliedMutationIds
        }

        func sync(
            cursor: String,
            limit: Int,
            expectedUid: String?,
            expectedSessionId: String?, sidebar: ListGroupPreferences?
        ) async throws -> SyncPageResponse {
            SyncPageResponse(records: [], cursor: cursor, hasMore: false)
        }

        func applyMutation(
            _ mutation: QueuedMutation,
            expectedUid: String?,
            expectedSessionId: String?
        ) async throws -> MutationSuccessResponse {
            if let error = nextApplyError {
                nextApplyError = nil
                throw error
            }
            if mutation.id == failNextMutationWith402TaskId, mutation.kind == .task {
                throw TodoApiError(status: 402, code: "task_limit_exceeded", message: "任务数量已达上限")
            }
            appliedMutationIds.append(mutation.id)
            return MutationSuccessResponse(
                record: TodoRecord(
                    id: mutation.id,
                    kind: mutation.kind,
                    version: mutation.version + 1,
                    valueJson: mutation.valueJson,
                    updatedAt: TodoDateUtils.iso8601NowString(),
                    deletedAt: mutation.valueJson == nil ? TodoDateUtils.iso8601NowString() : nil
                )
            )
        }

        func getEntitlements(
            refresh: Bool,
            expectedUid: String?,
            expectedSessionId: String?
        ) async throws -> TodoEntitlementsSnapshot {
            TodoEntitlementsSnapshot(
                tier: "free",
                membershipActive: false,
                membershipStatus: "inactive",
                limits: TodoEntitlementsLimits(maxTasks: 2000),
                usage: TodoEntitlementsUsage(activeTasks: 0, totalLiveTasks: 0, totalLiveLists: 0),
                attachments: TodoEntitlementsAttachments(enabled: false, maxUploadBytes: 0, maxPerTask: 0, quotaUnavailable: true, quota: nil)
            )
        }
    }

    func testMacOSTodoConfigDefaultsAndSandboxStorage() throws {
        XCTAssertEqual(TodoConfig.clientId, "todo-macos")
        XCTAssertEqual(TodoConfig.callbackScheme, "fun.yunle.todo.macos")
        XCTAssertEqual(TodoConfig.redirectUri, "fun.yunle.todo.macos:/oauth/callback")
        XCTAssertEqual(TodoConfig.authStorageNamespace, "todo-macos")
        XCTAssertEqual(TodoConfig.productDeepLinkScheme, "fun.yunle.todo")
        XCTAssertEqual(TodoConfig.appGroupId, "")

        let url = try TodoConfig.resolveSharedDatabaseURL(
            fileName: "yunle_todo_test.sqlite",
            requireAppGroup: false
        )
        XCTAssertTrue(url.path.contains("Application Support/YunleTodo/yunle_todo_test.sqlite"))
    }

    @MainActor
    func testStepChimeRespectsSoundSettingAndUncheck() throws {
        let suite = "fun.yunle.todo.step.tests.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        var plays = 0
        let feedback = TodoFeedbackEngine(defaults: defaults) { plays += 1 }
        feedback.playSubtaskCompleted()
        XCTAssertEqual(plays, 1)
        feedback.playSubtaskUncompleted()
        defaults.set(false, forKey: TodoFeedbackPreferences.soundEnabledKey)
        feedback.playSubtaskCompleted()
        XCTAssertEqual(plays, 1)
    }

    @MainActor
    func testChimeOnlyForSuccessfulLocalCompletion() throws {
        let suite = "fun.yunle.todo.mac.tests.\(UUID().uuidString.lowercased())"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        let dbUrl = FileManager.default.temporaryDirectory
            .appendingPathComponent("yunle-mac-chime-\(UUID().uuidString.lowercased()).sqlite")
        defer {
            defaults.removePersistentDomain(forName: suite)
            try? FileManager.default.removeItem(at: dbUrl)
        }

        let store = try SqliteTodoLocalStore(databaseURL: dbUrl)
        let api = MockTodoApiClient()
        let repo = TodoRepository(
            localStore: store,
            syncEngine: TodoSyncEngine(localStore: store, apiClient: api),
            activeUidDefaults: defaults, onDataChanged: {}
        )

        var plays = 0
        let feedback = TodoFeedbackEngine(defaults: defaults) { plays += 1 }
        repo.onTaskCompleted = { feedback.playCompletionSound() }
        let id = try XCTUnwrap(repo.createTask(title: "测试提示音")).id
        XCTAssertNotNil(repo.toggleTaskCompleted(taskId: id))
        XCTAssertEqual(plays, 1)
        repo.setTaskStatus(taskId: id, status: .completed)
        _ = repo.toggleTaskCompleted(taskId: id)
        XCTAssertTrue(repo.undoStatusTransition(taskId: id, previousStatus: .completed, spawnedChildId: nil))
        XCTAssertNil(repo.toggleTaskCompleted(taskId: "missing"))
        XCTAssertEqual(plays, 1)

        defaults.set(false, forKey: TodoFeedbackPreferences.soundEnabledKey)
        repo.setTaskStatus(taskId: id, status: .notStarted)
        repo.setTaskStatus(taskId: id, status: .completed)
        defaults.set(true, forKey: TodoFeedbackPreferences.soundEnabledKey)
        repo.setActiveSession(uid: "other", sessionId: "new")
        let remote = TodoRecord(
            id: "remote", kind: .task, version: 1,
            valueJson: #"{"title":"同步完成","status":"completed"}"#,
            updatedAt: "2026-12-01T12:00:00Z"
        )
        try store.putRecords(uid: "other", records: [remote])
        repo.refreshSnapshot()
        XCTAssertTrue(repo.getTask(taskId: "remote")?.value.isCompleted == true)
        repo.setActiveSession(uid: TodoConfig.localUid, sessionId: nil)
        XCTAssertEqual(plays, 1)
    }

    @MainActor
    func testOfflineGuestCrudAndMergeOnSignIn() throws {
        let now = TodoDateUtils.currentEpochMillis()
        let authStorage = InMemoryAuthStorage(nowMs: { now })
        let container = TodoAppContainer(
            authStorage: authStorage,
            sharedHintStore: InMemorySharedAccountHintStorage(),
            isXCTest: true
        )

        XCTAssertEqual(container.authSnapshot.status, .guest)
        XCTAssertEqual(container.repository.activeUid, TodoConfig.localUid)

        let list = try XCTUnwrap(container.repository.createList(title: "Mac 离线清单"))
        let task = try XCTUnwrap(container.repository.createTask(title: "离线待办 A", listId: list.id))
        XCTAssertEqual(container.repository.snapshot.tasks.count, 1)
        XCTAssertEqual(container.repository.snapshot.lists.count, 1)

        try authStorage.writeSession(
            PersistedAuthSession(
                uid: "uid-mac-1",
                sessionId: "sess-mac-1",
                deploymentId: TodoConfig.deploymentId,
                refreshToken: "rt-mac-1",
                reauthRequired: false,
                updatedAt: now,
                displayName: "Mac 测试账号",
                avatarUrl: nil,
                profileUpdatedAt: now
            )
        )
        container.authManager.reloadSessionFromStorage()

        let promptExp = expectation(description: "wait guest migration prompt")
        DispatchQueue.main.async {
            promptExp.fulfill()
        }
        wait(for: [promptExp], timeout: 2.0)

        XCTAssertEqual(container.authSnapshot.status, .authenticated)
        XCTAssertEqual(container.pendingGuestMigrationPrompt?.tasksCount, 1)
        XCTAssertEqual(container.pendingGuestMigrationPrompt?.listsCount, 1)

        let outcome = try XCTUnwrap(container.confirmPendingGuestMigration())
        XCTAssertEqual(outcome.listsMigrated, 1)
        XCTAssertEqual(outcome.tasksMigrated, 1)
        let migratedTaskId = TodoRepository.deterministicMigrationId(namespace: "uid-mac-1", sourceId: task.id)
        XCTAssertTrue(container.repository.snapshot.tasks.contains { $0.id == migratedTaskId && $0.value.title == "离线待办 A" })
        XCTAssertEqual(container.repository.localGuestTaskCount(), 0)
    }

    @MainActor
    func testIncomingUrlRoutingSeparatesOAuthAndProductDeepLinks() throws {
        let container = TodoAppContainer(
            authStorage: InMemoryAuthStorage(),
            sharedHintStore: InMemorySharedAccountHintStorage(),
            isXCTest: true
        )

        container.handleIncomingURL(URL(string: "fun.yunle.todo://open?view=important&taskId=TASK-123")!)
        XCTAssertEqual(container.requestedFilterKey, "important")
        XCTAssertEqual(container.pendingDeepLinkTaskId, "task-123")
        container.handleIncomingURL(URL(string: "fun.yunle.todo://open?scope=shared&listId=\(UUID())&taskId=\(UUID())")!)
        XCTAssertNil(container.pendingDeepLinkTaskId)
        XCTAssertNil(container.requestedFilterKey)
        XCTAssertNil(container.pendingSharedTaskLink)
        XCTAssertNotNil(container.sharedLinkError)

        container.handleIncomingURL(URL(string: "fun.yunle.todo://quick-add")!)
        XCTAssertTrue(container.isQuickAddPresented)

        container.handleIncomingURL(URL(string: "fun.yunle.todo://join#token=abcdefghijklmnop")!)
        XCTAssertEqual(container.pendingSharedInviteInput, "abcdefghijklmnop")
    }

    @MainActor
    func testTaskLimit402DefersOverLimitTaskWithoutBlockingDelete() async throws {
        let now = TodoDateUtils.currentEpochMillis()
        let authStorage = InMemoryAuthStorage(nowMs: { now })
        try authStorage.writeSession(
            PersistedAuthSession(
                uid: "uid-cap-1",
                sessionId: "sess-cap-1",
                deploymentId: TodoConfig.deploymentId,
                refreshToken: "rt-cap-1",
                reauthRequired: false,
                updatedAt: now,
                displayName: "Cap User",
                avatarUrl: nil,
                profileUpdatedAt: now
            )
        )
        let api = MockTodoApiClient()
        let container = TodoAppContainer(
            authStorage: authStorage,
            apiClient: api,
            sharedHintStore: InMemorySharedAccountHintStorage(),
            isXCTest: true
        )

        let oldTask = try XCTUnwrap(container.repository.createTask(title: "旧任务"))
        _ = await container.repository.syncNow()

        let blockedTask = try XCTUnwrap(container.repository.createTask(title: "超限任务"))
        await api.setFailNextMutation402(taskId: blockedTask.id)

        XCTAssertTrue(container.repository.deleteTask(taskId: oldTask.id))

        _ = await container.repository.syncNow()

        let applied = await api.getAppliedMutationIds()
        XCTAssertTrue(applied.contains(oldTask.id))
        XCTAssertFalse(applied.contains(blockedTask.id))
        XCTAssertNotNil(container.repository.snapshot.deferredTaskErrors[blockedTask.id])
    }

    @MainActor
    func testMacOSColorsAndFeedbackEngineDoNotCrash() {
        _ = TodoColors.accent
        _ = TodoColors.overdueRed
        _ = TodoColors.fireworkCloudFill
        TodoFeedbackEngine.shared.prepare()
        TodoFeedbackEngine.shared.playLightTap()
        TodoFeedbackEngine.shared.playTaskCompleted()
    }

    func testSharedPresentationHelpersAndAttachmentParsingOnMacOS() throws {
        let raw = #"{"title":"Mac 附图任务","attachments":[{"id":"att_mac_1","name":"shot.png","contentType":"image/png","size":1024,"sha256":"\#(String(repeating: "c", count: 64))","width":120,"height":80}]}"#
        let value = try XCTUnwrap(TodoJson.parseTaskValue(raw))
        XCTAssertEqual(value.attachments.count, 1)
        XCTAssertEqual(value.attachments.first?.name, "shot.png")

        let item = TodoTaskItem(id: "t-mac-1", version: 1, value: value, updatedAt: "2026-12-14T10:00:00Z")
        XCTAssertTrue(TodoSearchHelper.matches(item, query: "shot.png", listTitles: [:]))
        XCTAssertEqual(TodoFilter.all.filterTasks([item]).count, 1)
        XCTAssertEqual(TodoSortMode.default.sortTasks([item]).count, 1)
        XCTAssertFalse(MyDaySuggestionsBuilder.build(tasks: [item]).isEmpty)
    }

    func testSharedPresentationFormatterOnMacOS() throws {
        let tz = try XCTUnwrap(TimeZone(identifier: "Asia/Shanghai"))
        let now = try XCTUnwrap(SharedPresentationFormatter.parseISODate("2026-12-14T15:05:37.000+08:00"))
        XCTAssertEqual(
            SharedPresentationFormatter.formatExpiryDetail("2026-12-21T15:05:37.514+08:00", now: now, timeZone: tz),
            "剩余 7 天 · 12月21日 15:05 到期"
        )
        XCTAssertEqual(
            SharedPresentationFormatter.compactInviteURL("https://todo.yunle.fun/join#token=8Gn0fOzSRtVngHWf65LyWikNO6mlQGHC"),
            "todo.yunle.fun/join#token=8Gn0…QGHC"
        )
        XCTAssertEqual(SharedPresentationFormatter.avatarInitial(displayName: "云游君", uid: "u-1"), "云")
        XCTAssertTrue((0..<6).contains(SharedPresentationFormatter.avatarToneIndex(uid: "u-1", displayName: "云游君")))
    }

    @MainActor
    func testQuickAddDeepLinkCreatesTaskIdempotentlyAndHandlesEmptyTitle() throws {
        let container = TodoAppContainer(
            authStorage: InMemoryAuthStorage(),
            sharedHintStore: InMemorySharedAccountHintStorage(),
            isXCTest: true
        )

        container.handleIncomingURL(URL(string: "fun.yunle.todo://quick-add")!)
        XCTAssertTrue(container.isQuickAddPresented)

        container.isQuickAddPresented = false
        let quickAddURL = URL(
            string: "fun.yunle.todo://quick-add?title=%E4%B9%B0%E5%92%96%E5%95%A1&notes=%E7%AC%AC%E4%BA%8C%E8%A1%8C%E5%A4%87%E6%B3%A8&myDay=1&dueDate=2026-12-20&important=1&clientRequestId=cap-req-1&silent=1"
        )!
        container.handleIncomingURL(quickAddURL)

        XCTAssertFalse(container.isQuickAddPresented)
        XCTAssertNil(container.pendingDeepLinkTaskId)
        XCTAssertEqual(container.repository.snapshot.tasks.count, 1)

        let created = try XCTUnwrap(container.repository.snapshot.tasks.first)
        XCTAssertEqual(created.value.title, "买咖啡")
        XCTAssertEqual(created.value.body?.content, "第二行备注")
        XCTAssertTrue(created.value.isInMyDay())
        XCTAssertEqual(created.value.dueDateKey, "2026-12-20")
        XCTAssertTrue(created.value.isImportant)

        // Repeating the exact same clientRequestId must be idempotent.
        container.handleIncomingURL(quickAddURL)
        XCTAssertEqual(container.repository.snapshot.tasks.count, 1)
    }

    @MainActor
    func testMacBadgeSnapshotWritesCountsAtomically() throws {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("yunle-todo-badge-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let snapshotURL = dir.appendingPathComponent(TodoBadgeSnapshot.fileName)
        let container = TodoAppContainer(
            authStorage: InMemoryAuthStorage(),
            sharedHintStore: InMemorySharedAccountHintStorage(),
            isXCTest: true,
            macBadgeSnapshotURL: snapshotURL
        )

        let today = Date()
        let todayKey = TodoDateUtils.todayKey(today: today)
        let overdueDate = Calendar.current.date(byAdding: .day, value: -1, to: today)!
        let overdueKey = TodoDateUtils.dateKey(from: overdueDate)

        _ = try XCTUnwrap(container.repository.createTask(title: "今日秘密待办", myDayDate: todayKey))
        let overdueTask = try XCTUnwrap(container.repository.createTask(title: "逾期待办", dueDateKey: overdueKey))
        _ = try XCTUnwrap(container.repository.createTask(title: "未来待办"))
        let completedTask = try XCTUnwrap(container.repository.createTask(title: "已完成我的一天", myDayDate: todayKey))
        _ = container.repository.setTaskStatus(taskId: completedTask.id, status: .completed)

        container.publishMacBadgeSnapshot(today: today)

        let rawData = try Data(contentsOf: snapshotURL)
        let rawText = try XCTUnwrap(String(data: rawData, encoding: .utf8))
        XCTAssertFalse(rawText.contains("今日秘密待办"))

        let decoded = try JSONDecoder().decode(TodoBadgeSnapshot.self, from: rawData)
        XCTAssertEqual(decoded.schemaVersion, 1)
        XCTAssertEqual(decoded.todayKey, todayKey)
        XCTAssertEqual(decoded.myDayOpenCount, 1)
        XCTAssertEqual(decoded.overdueCount, 1)
        XCTAssertEqual(decoded.dockBadgeCount, 2)
        XCTAssertEqual(decoded.totalOpenCount, 3)

        // Complete all My Day & overdue tasks and verify badge drops to zero.
        for item in container.repository.snapshot.tasks where item.id == overdueTask.id || item.value.title == "今日秘密待办" {
            _ = container.repository.setTaskStatus(taskId: item.id, status: .completed)
        }
        container.publishMacBadgeSnapshot(today: today)

        let clearedData = try Data(contentsOf: snapshotURL)
        let cleared = try JSONDecoder().decode(TodoBadgeSnapshot.self, from: clearedData)
        XCTAssertEqual(cleared.dockBadgeCount, 0)
        XCTAssertEqual(cleared.myDayOpenCount, 0)
        XCTAssertEqual(cleared.overdueCount, 0)
        XCTAssertEqual(cleared.totalOpenCount, 1)
    }

    @MainActor
    func testSyncToolbarOnlyReportsActionableIssues() {
        var snapshot = TodoUiSnapshot(pendingMutationCount: 2)
        var state = SyncUiState()
        XCTAssertNil(MacSyncIssue(offline: false, state: state, snapshot: snapshot))
        state.lastError = "请求超时"
        XCTAssertEqual(MacSyncIssue(offline: false, state: state, snapshot: snapshot), .failed("请求超时"))
        XCTAssertEqual(MacSyncIssue(offline: true, state: state, snapshot: snapshot), .offline)
        state.isSyncing = true
        snapshot.deferredTaskErrors = ["a": "暂存本机"]
        XCTAssertNil(MacSyncIssue(offline: false, state: state, snapshot: snapshot))
        state = SyncUiState()
        XCTAssertEqual(MacSyncIssue(offline: false, state: state, snapshot: snapshot), .deferred("暂存本机"))
        snapshot.deferredTaskErrors = [:]
        XCTAssertNil(MacSyncIssue(offline: false, state: state, snapshot: snapshot))
    }

    @MainActor
    func testTaskDropPreservesVisibleOrderAndRejectsStaleScope() throws {
        let suite = "fun.yunle.todo.mac.tests.\(UUID().uuidString.lowercased())"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        let dbUrl = FileManager.default.temporaryDirectory
            .appendingPathComponent("yunle-mac-reorder-\(UUID().uuidString.lowercased()).sqlite")
        defer {
            defaults.removePersistentDomain(forName: suite)
            try? FileManager.default.removeItem(at: dbUrl)
        }

        let store = try SqliteTodoLocalStore(databaseURL: dbUrl)
        let api = MockTodoApiClient()
        let repo = TodoRepository(
            localStore: store,
            syncEngine: TodoSyncEngine(localStore: store, apiClient: api),
            activeUidDefaults: defaults, onDataChanged: {}
        )

        repo.setActiveSession(uid: "test", sessionId: "session")
        let tasks = try ["甲", "乙", "丙"].map { try XCTUnwrap(repo.createTask(title: $0)) }
        let scope = TodoTaskViewScope(uid: repo.activeUid, route: "personal:all")
        let drag = MacTaskDrag(id: tasks[2].id, uid: scope.uid, route: scope.route)
        XCTAssertFalse(drag.move(in: tasks, to: 2, scope: scope, repository: repo))
        XCTAssertFalse(drag.move(in: tasks, to: 3, scope: scope, repository: repo))
        XCTAssertFalse(drag.move(in: tasks, to: 0, scope: .init(uid: scope.uid, route: "personal:today"), repository: repo))
        XCTAssertTrue(drag.move(in: tasks, to: 0, scope: scope, repository: repo))
        let manual = TodoSortMode.manual.sortTasks(repo.snapshot.tasks)
        XCTAssertEqual(manual.map { $0.value.title }, ["丙", "甲", "乙"])
        // Display a different order with the remaining rows in reverse rank order.
        XCTAssertTrue(drag.move(in: [manual[0], manual[2], manual[1]], to: 3, scope: scope, repository: repo))
        XCTAssertEqual(TodoSortMode.manual.sortTasks(repo.snapshot.tasks).map { $0.value.title }, ["乙", "甲", "丙"])
        repo.setActiveSession(uid: "other", sessionId: "new")
        XCTAssertFalse(drag.move(in: tasks, to: 0, scope: scope, repository: repo))
    }

    @MainActor
    func testCancelledSyncKeepsCompletedTaskQueuedWithoutWarning() async throws {
        let suite = "fun.yunle.todo.mac.tests.\(UUID().uuidString.lowercased())"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        let dbUrl = FileManager.default.temporaryDirectory
            .appendingPathComponent("yunle-mac-cancel-\(UUID().uuidString.lowercased()).sqlite")
        defer {
            defaults.removePersistentDomain(forName: suite)
            try? FileManager.default.removeItem(at: dbUrl)
        }

        let store = try SqliteTodoLocalStore(databaseURL: dbUrl)
        let api = MockTodoApiClient()
        let repo = TodoRepository(
            localStore: store,
            syncEngine: TodoSyncEngine(localStore: store, apiClient: api),
            activeUidDefaults: defaults, onDataChanged: {}
        )

        repo.setActiveSession(uid: "test", sessionId: "session")
        let task = try XCTUnwrap(repo.createTask(title: "测试勾选"))
        _ = try XCTUnwrap(repo.toggleTaskCompleted(taskId: task.id))
        let notice = SyncNotice(id: "conflict", kind: .conflict, message: "冲突")
        let cancellations: [Error] = [
            URLError(.cancelled), CancellationError(),
            SyncRunFailure(underlying: URLError(.cancelled), notices: [notice])
        ]
        for error in cancellations {
            await api.failNextApply(with: error)
            if case .success = await repo.syncNow() { XCTFail("Cancelled sync reported success") }
            XCTAssertNil(repo.syncState.lastError)
            XCTAssertFalse(repo.syncState.isSyncing)
            XCTAssertTrue(repo.snapshot.deferredTaskErrors.isEmpty)
            XCTAssertTrue(try XCTUnwrap(repo.snapshot.tasks.first).value.isCompleted)
            XCTAssertGreaterThan(repo.snapshot.pendingMutationCount, 0)
        }
        XCTAssertEqual(repo.syncState.notices, [notice])

        await api.failNextApply(with: URLError(.timedOut))
        _ = await repo.syncNow()
        XCTAssertNotNil(repo.syncState.lastError)
        _ = try await repo.syncNow().get()
        XCTAssertNil(repo.syncState.lastError)
        XCTAssertEqual(repo.snapshot.pendingMutationCount, 0)
    }

    @MainActor
    func testMacListGroupCollapseAndOrderPersistPerUid() throws {
        let suite = "fun.yunle.todo.mac.tests.\(UUID().uuidString.lowercased())"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        let dbUrl = FileManager.default.temporaryDirectory
            .appendingPathComponent("yunle-mac-groups-\(UUID().uuidString.lowercased()).sqlite")
        defer {
            defaults.removePersistentDomain(forName: suite)
            try? FileManager.default.removeItem(at: dbUrl)
        }

        let store = try SqliteTodoLocalStore(databaseURL: dbUrl)
        let api = MockTodoApiClient()
        let repo = TodoRepository(
            localStore: store,
            syncEngine: TodoSyncEngine(localStore: store, apiClient: api),
            activeUidDefaults: defaults
        )

        let g1 = TodoListGroupRef(id: "grp-a", name: "Alpha")
        let g2 = TodoListGroupRef(id: "grp-b", name: "Beta")
        _ = try XCTUnwrap(repo.createList(title: "清单 A", group: g1))
        _ = try XCTUnwrap(repo.createList(title: "清单 B", group: g2))

        repo.toggleListGroupCollapsed(groupId: g1.id)
        repo.moveListGroup(groupId: g2.id, direction: -1)

        let buckets = ListGroupPreferencesStore.buildBuckets(
            lists: repo.snapshot.lists,
            prefs: repo.snapshot.groupPreferences
        )
        XCTAssertEqual(buckets.map(\.group.id), ["grp-b", "grp-a"])
        XCTAssertEqual(buckets.first { $0.group.id == "grp-a" }?.isCollapsed, true)

        // Recreate repository with same UserDefaults & DB to verify persistence across relaunch.
        let reloadedRepo = TodoRepository(
            localStore: store,
            syncEngine: TodoSyncEngine(localStore: store, apiClient: api),
            activeUidDefaults: defaults
        )
        let reloadedBuckets = ListGroupPreferencesStore.buildBuckets(
            lists: reloadedRepo.snapshot.lists,
            prefs: reloadedRepo.snapshot.groupPreferences
        )
        XCTAssertEqual(reloadedBuckets.map(\.group.id), ["grp-b", "grp-a"])
        XCTAssertEqual(reloadedBuckets.first { $0.group.id == "grp-a" }?.isCollapsed, true)
    }

    func testWebActionUrlsIncludeMicrosoftImportAndIntegrations() {
        XCTAssertEqual(
            TodoConfig.webActionUrl(action: "integrations", origin: "https://todo.yunle.fun/")?.absoluteString,
            "https://todo.yunle.fun/?action=integrations"
        )
        XCTAssertEqual(
            TodoConfig.microsoftImportUrl?.absoluteString,
            "\(TodoConfig.webOrigin)/?action=microsoft-import"
        )
        XCTAssertEqual(
            TodoConfig.integrationsUrl?.absoluteString,
            "\(TodoConfig.webOrigin)/?action=integrations"
        )
    }

    func testSmartAddRoutingWorksOnMacOS() {
        XCTAssertTrue(SmartAddRouting.matchesTopic("修复macOS闪退", "Bug"))
        XCTAssertFalse(SmartAddRouting.containsToken("build app", "UI"))
        XCTAssertEqual(
            SmartAddRouting.suggestList(title: "提交季度报告", personalLists: [("work", "工作"), ("shop", "购物")]),
            "work"
        )
        XCTAssertEqual(
            SmartAddRouting.parseDirectDraftTitles("  买牛奶 \r\n\r\n取快递\r开会\n "),
            .success(["买牛奶", "取快递", "开会"])
        )
        XCTAssertEqual(SmartAddRouting.parseDirectDraftTitles(" \n\t "), .failure(.empty))
        let tooMany = (1...21).map { "待办 \($0)" }.joined(separator: "\n")
        XCTAssertEqual(SmartAddRouting.parseDirectDraftTitles(tooMany), .failure(.tooManyLines))
        XCTAssertEqual(SmartAddRouting.parseDirectDraftTitles(String(repeating: "字", count: 201)), .failure(.lineTooLong))
    }

    func testMacStartupRestoresLastViewByDefaultAndRespectsExplicitChoice() throws {
        let suite = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }

        func target(uid: String = "uid-1", isAuthenticated: Bool = true) -> ResolvedStartupTarget {
            StartupViewPreferences.resolve(
                option: StartupViewPreferences.option(defaults: defaults),
                lastViewKey: StartupViewPreferences.loadLastViewKey(uid: uid, serverOrigin: nil, defaults: defaults),
                validListIds: ["mac-work"],
                isAuthenticated: isAuthenticated,
                supportsOverview: false
            )
        }

        let today = ResolvedStartupTarget(filter: .today, showOverview: false, pendingSharedListId: nil)
        XCTAssertFalse(StartupViewOption.platformOptions.contains(.overview))
        XCTAssertEqual(StartupViewPreferences.option(defaults: defaults), .last)
        XCTAssertEqual(target(), today)

        StartupViewPreferences.saveLastViewKey("list:mac-work", uid: "uid-1", serverOrigin: nil, defaults: defaults)
        XCTAssertEqual(target().filter, .customList("mac-work"))
        XCTAssertEqual(target(uid: "uid-2"), today)

        StartupViewPreferences.saveLastViewKey("shared:team", uid: "uid-1", serverOrigin: nil, defaults: defaults)
        XCTAssertEqual(target().pendingSharedListId, "team")
        XCTAssertEqual(target(isAuthenticated: false), today)

        for key in ["list:missing", "overview"] {
            StartupViewPreferences.saveLastViewKey(key, uid: "uid-1", serverOrigin: nil, defaults: defaults)
            XCTAssertEqual(target(), today)
        }

        StartupViewPreferences.saveLastViewKey("important", uid: "uid-1", serverOrigin: nil, defaults: defaults)
        XCTAssertEqual(target().filter, .important)
        StartupViewPreferences.setOption(.today, defaults: defaults)
        XCTAssertEqual(target(), today)
        StartupViewPreferences.setOption(.inbox, defaults: defaults)
        XCTAssertEqual(target().filter, .inbox)
    }

    func testMyDayDisplayStrategyPersistenceOnMac() throws {
        let suite = "MacMyDayStrategyTests.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }

        XCTAssertEqual(MyDayDisplayStrategyPreferences.current(defaults: defaults), .includeOverdue)
        MyDayDisplayStrategyPreferences.set(.todayOnly, defaults: defaults)
        XCTAssertEqual(MyDayDisplayStrategyPreferences.current(defaults: defaults), .todayOnly)
        MyDayDisplayStrategyPreferences.set(.manualOnly, defaults: defaults)
        XCTAssertEqual(MyDayDisplayStrategyPreferences.current(defaults: defaults), .manualOnly)
        XCTAssertEqual(MyDayDisplayStrategy.fromRaw("unknown"), .includeOverdue)
    }

    @MainActor
    func testMacSettingsTabsAndNavigationDefaults() {
        XCTAssertEqual(MacSettingsTab.allCases, [.general, .account, .data, .about])
        XCTAssertEqual(MacSettingsTab.allCases.map(\.title), ["通用", "账号与同步", "数据与集成", "关于"])
        XCTAssertEqual(
            MacSettingsTab.allCases.map(\.accessibilityIdentifier),
            [
                "mac_settings_tab_general",
                "mac_settings_tab_account",
                "mac_settings_tab_data",
                "mac_settings_tab_about",
            ]
        )
        XCTAssertTrue(MacSettingsTab.allCases.allSatisfy { $0.idealHeight > 0 && !$0.systemImage.isEmpty })

        let navigation = MacSettingsNavigation()
        XCTAssertEqual(navigation.selectedTab, .general)
        navigation.select(.account)
        XCTAssertEqual(navigation.selectedTab, .account)
        navigation.select(.data)
        XCTAssertEqual(navigation.selectedTab, .data)
    }

    @MainActor
    func testMacSystemBrowserLoginOpensBrowserIgnoresStaleCallbackAndCancelsCleanly() async throws {
        var openedURLs: [URL] = []
        let presenter = WebAuthSessionPresenter(
            openURL: { url in
                openedURLs.append(url)
                return true
            },
            timeoutSeconds: 30
        )
        let container = TodoAppContainer(
            authStorage: InMemoryAuthStorage(),
            sharedHintStore: InMemorySharedAccountHintStorage(),
            webAuthPresenter: presenter,
            isXCTest: true
        )

        let loginTask = Task {
            await container.startLogin(switchAccount: false)
        }

        for _ in 0..<20 where container.pendingLoginURL == nil {
            await Task.yield()
        }

        let authorizeURL = try XCTUnwrap(container.pendingLoginURL)
        let components = try XCTUnwrap(URLComponents(url: authorizeURL, resolvingAgainstBaseURL: false))
        XCTAssertEqual(components.queryItems?.first(where: { $0.name == "client_id" })?.value, "todo-macos")
        XCTAssertEqual(openedURLs, [authorizeURL])
        for _ in 0..<20 where !container.authSnapshot.busy {
            await Task.yield()
        }
        XCTAssertTrue(container.authSnapshot.busy)

        // Mismatched state callback must be ignored while the login attempt remains active.
        let staleCallback = try XCTUnwrap(URL(string: "fun.yunle.todo.macos:/oauth/callback?code=stale&state=wrong-state"))
        container.handleIncomingURL(staleCallback)
        XCTAssertTrue(presenter.hasActiveAttempt)
        XCTAssertEqual(container.pendingLoginURL, authorizeURL)

        // Reopen action sends the exact same authorize URL to the browser.
        XCTAssertTrue(container.reopenPendingLoginInBrowser())
        XCTAssertEqual(openedURLs, [authorizeURL, authorizeURL])

        // Cancelling clears busy state and pending URL without showing an error.
        container.cancelLogin()
        await loginTask.value
        for _ in 0..<20 where container.authSnapshot.busy {
            await Task.yield()
        }

        XCTAssertFalse(presenter.hasActiveAttempt)
        XCTAssertNil(container.pendingLoginURL)
        XCTAssertFalse(container.authSnapshot.busy)
        XCTAssertNil(container.authSnapshot.errorMessage)
    }

    @MainActor
    func testMacSystemBrowserLoginOpenFailureSetsErrorAndClearsBusy() async {
        let presenter = WebAuthSessionPresenter(
            openURL: { _ in false },
            timeoutSeconds: 30
        )
        let container = TodoAppContainer(
            authStorage: InMemoryAuthStorage(),
            sharedHintStore: InMemorySharedAccountHintStorage(),
            webAuthPresenter: presenter,
            isXCTest: true
        )

        await container.startLogin(switchAccount: false)
        await Task.yield()

        XCTAssertFalse(presenter.hasActiveAttempt)
        XCTAssertNil(container.pendingLoginURL)
        XCTAssertFalse(container.authSnapshot.busy)
        XCTAssertNotNil(container.authSnapshot.errorMessage)
    }

    @MainActor
    func testMacSystemBrowserDeliverCallbackMatchesAndResumes() async throws {
        let presenter = WebAuthSessionPresenter(
            openURL: { _ in true },
            timeoutSeconds: 30
        )
        let authURL = try XCTUnwrap(URL(string: "https://auth.yunle.fun/api/auth/oauth2/authorize?client_id=todo-macos&state=expected-123"))

        let authTask = Task {
            try await presenter.authenticate(
                url: authURL,
                callbackScheme: "fun.yunle.todo.macos",
                ephemeral: false
            )
        }

        for _ in 0..<20 where !presenter.hasActiveAttempt {
            await Task.yield()
        }
        XCTAssertTrue(presenter.hasActiveAttempt)

        let wrongScheme = try XCTUnwrap(URL(string: "fun.yunle.todo:/oauth/callback?code=c1&state=expected-123"))
        XCTAssertFalse(presenter.deliverCallback(wrongScheme))

        let wrongState = try XCTUnwrap(URL(string: "fun.yunle.todo.macos:/oauth/callback?code=c1&state=other"))
        XCTAssertFalse(presenter.deliverCallback(wrongState))

        let matching = try XCTUnwrap(URL(string: "fun.yunle.todo.macos:/oauth/callback?code=c1&state=expected-123"))
        XCTAssertTrue(presenter.deliverCallback(matching))

        let resolved = try await authTask.value
        XCTAssertEqual(resolved, matching)
        XCTAssertFalse(presenter.hasActiveAttempt)
    }

    func testMacRowHighlightOpacityHierarchy() {
        for isDark in [false, true] {
            let idle = MacRowHighlightStyle.fillOpacity(
                selected: false,
                focused: false,
                hovered: false,
                isWindowActive: true,
                isDark: isDark,
                isHighContrast: false
            )
            let hovered = MacRowHighlightStyle.fillOpacity(
                selected: false,
                focused: false,
                hovered: true,
                isWindowActive: true,
                isDark: isDark,
                isHighContrast: false
            )
            let selectedInactive = MacRowHighlightStyle.fillOpacity(
                selected: true,
                focused: false,
                hovered: false,
                isWindowActive: false,
                isDark: isDark,
                isHighContrast: false
            )
            let selectedUnfocused = MacRowHighlightStyle.fillOpacity(
                selected: true,
                focused: false,
                hovered: false,
                isWindowActive: true,
                isDark: isDark,
                isHighContrast: false
            )
            let selectedFocused = MacRowHighlightStyle.fillOpacity(
                selected: true,
                focused: true,
                hovered: false,
                isWindowActive: true,
                isDark: isDark,
                isHighContrast: false
            )
            let hcInactive = MacRowHighlightStyle.fillOpacity(
                selected: true,
                focused: false,
                hovered: false,
                isWindowActive: false,
                isDark: isDark,
                isHighContrast: true
            )
            let hcUnfocused = MacRowHighlightStyle.fillOpacity(
                selected: true,
                focused: false,
                hovered: false,
                isWindowActive: true,
                isDark: isDark,
                isHighContrast: true
            )
            let hcFocused = MacRowHighlightStyle.fillOpacity(
                selected: true,
                focused: true,
                hovered: false,
                isWindowActive: true,
                isDark: isDark,
                isHighContrast: true
            )

            XCTAssertEqual(idle, 0)
            XCTAssertGreaterThan(hovered, 0)
            XCTAssertLessThan(hovered, selectedInactive)
            XCTAssertLessThan(selectedInactive, selectedUnfocused)
            XCTAssertLessThan(selectedUnfocused, selectedFocused)
            XCTAssertLessThan(selectedFocused, hcFocused)
            XCTAssertLessThan(hcInactive, hcUnfocused)
            XCTAssertLessThan(hcUnfocused, hcFocused)
        }
    }

    @MainActor
    func testRenameChecklistStepPreservesCompletionAndSkipsChimeOnMacOS() throws {
        let suite = "fun.yunle.todo.mac.tests.\(UUID().uuidString.lowercased())"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        let dbUrl = FileManager.default.temporaryDirectory
            .appendingPathComponent("yunle-mac-rename-\(UUID().uuidString.lowercased()).sqlite")
        defer {
            defaults.removePersistentDomain(forName: suite)
            try? FileManager.default.removeItem(at: dbUrl)
        }

        let store = try SqliteTodoLocalStore(databaseURL: dbUrl)
        let api = MockTodoApiClient()
        let repo = TodoRepository(
            localStore: store,
            syncEngine: TodoSyncEngine(localStore: store, apiClient: api),
            activeUidDefaults: defaults, onDataChanged: {}
        )
        var plays = 0
        let feedback = TodoFeedbackEngine(defaults: defaults) { plays += 1 }
        repo.onTaskCompleted = { feedback.playCompletionSound() }
        let task = try XCTUnwrap(repo.createTask(title: "macOS 步骤重命名"))
        let first = try XCTUnwrap(repo.addChecklistItem(taskId: task.id, displayName: "旧步骤"))
        let stepId = try XCTUnwrap(first.value.checklistItems.first?.id)
        _ = repo.toggleChecklistItem(taskId: task.id, itemIndex: 0)
        _ = repo.addChecklistItem(taskId: task.id, displayName: "保留步骤")
        let playsBeforeRename = plays

        let renamed = try XCTUnwrap(repo.updateTask(taskId: task.id, checklistChanges: [
            .renamed(id: stepId, displayName: "新步骤"),
            .renamed(id: "missing-id", displayName: "不应插入"),
        ]))
        XCTAssertEqual(renamed.value.checklistItems.map(\.displayName), ["新步骤", "保留步骤"])
        XCTAssertEqual(renamed.value.checklistItems.map(\.isChecked), [true, false])
        XCTAssertEqual(renamed.value.checklistItems.first?.id, stepId)
        XCTAssertEqual(plays, playsBeforeRename)
    }

    @MainActor
    func testChecklistStepScalarLengthBoundaryAndDuplicateIdFallback() throws {
        let suite = "fun.yunle.todo.mac.tests.\(UUID().uuidString.lowercased())"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        let dbUrl = FileManager.default.temporaryDirectory
            .appendingPathComponent("yunle-mac-step-dup-\(UUID().uuidString.lowercased()).sqlite")
        defer {
            defaults.removePersistentDomain(forName: suite)
            try? FileManager.default.removeItem(at: dbUrl)
        }

        let store = try SqliteTodoLocalStore(databaseURL: dbUrl)
        let api = MockTodoApiClient()
        let repo = TodoRepository(
            localStore: store,
            syncEngine: TodoSyncEngine(localStore: store, apiClient: api),
            activeUidDefaults: defaults, onDataChanged: {}
        )
        let task = try XCTUnwrap(repo.createTask(title: "边界检查"))
        let seeded: [TodoChecklistItem] = [
            TodoChecklistItem(id: "dup", displayName: "重复一", isChecked: false),
            TodoChecklistItem(id: "dup", displayName: "重复二", isChecked: true),
            TodoChecklistItem(id: nil, displayName: "无ID", isChecked: false),
        ]
        _ = try XCTUnwrap(repo.updateTask(taskId: task.id, checklistItems: .set(seeded)))
        var items = try XCTUnwrap(repo.getTask(taskId: task.id)?.value.checklistItems)
        let exactly512 = String(repeating: "😀", count: 512)
        XCTAssertEqual(exactly512.unicodeScalars.count, 512)
        items[1].displayName = exactly512
        let updated = try XCTUnwrap(repo.updateTask(taskId: task.id, checklistItems: .set(items)))
        XCTAssertEqual(updated.value.checklistItems.map(\.displayName), ["重复一", exactly512, "无ID"])
        XCTAssertEqual(updated.value.checklistItems.map(\.isChecked), [false, true, false])

        // Directly verify MacPersonalChecklistHelper reconciliation and target resolution (M3/S8)
        let dupInitial: [TodoChecklistItem] = [
            TodoChecklistItem(id: "dup", displayName: "第一", isChecked: false),
            TodoChecklistItem(id: "dup", displayName: "第二", isChecked: true),
        ]
        let originSecond = MacPersonalChecklistHelper.captureOrigin(items: dupInitial, index: 1)
        XCTAssertFalse(originSecond.wasUniqueId)
        XCTAssertEqual(originSecond.occurrence, 1)
        // Second duplicate deleted -> surviving first must NOT be targeted
        let dupAfterDelete = [dupInitial[0]]
        XCTAssertNil(MacPersonalChecklistHelper.resolveTargetIndex(items: dupAfterDelete, origin: originSecond))

        // ID-less remote deletion preserves identity by displayName, not index
        let idlessInitial: [TodoChecklistItem] = [
            TodoChecklistItem(id: nil, displayName: "甲", isChecked: false),
            TodoChecklistItem(id: nil, displayName: "乙", isChecked: false),
        ]
        let rowsBefore = MacPersonalChecklistHelper.buildDraftRows(from: idlessInitial, preserving: [])
        let rowsAfter = MacPersonalChecklistHelper.buildDraftRows(from: [idlessInitial[1]], preserving: rowsBefore)
        XCTAssertEqual(rowsAfter.count, 1)
        XCTAssertEqual(rowsAfter[0].id, rowsBefore[1].id)
        XCTAssertNotEqual(rowsAfter[0].id, rowsBefore[0].id)

        // Unique ID reordered still resolves correctly
        let uniqueInitial: [TodoChecklistItem] = [
            TodoChecklistItem(id: "u1", displayName: "一", isChecked: false),
            TodoChecklistItem(id: "u2", displayName: "二", isChecked: false),
        ]
        let uniqueOrigin = MacPersonalChecklistHelper.captureOrigin(items: uniqueInitial, index: 0)
        let resolved = MacPersonalChecklistHelper.resolveTargetIndex(items: [uniqueInitial[1], uniqueInitial[0]], origin: uniqueOrigin)
        XCTAssertEqual(resolved?.index, 1)
        XCTAssertEqual(resolved?.useUniqueId, "u1")
    }

    func testSubStatusBadgesAndMetaVisibility() {
        XCTAssertNil(TodoStatus.notStarted.secondaryStatusLabel)
        XCTAssertNil(TodoStatus.completed.secondaryStatusLabel)
        XCTAssertEqual(TodoStatus.inProgress.secondaryStatusLabel, "进行中")
        XCTAssertEqual(TodoStatus.inProgress.secondaryStatusSymbolName, "play.circle")
        XCTAssertEqual(TodoStatus.waitingOnOthers.secondaryStatusLabel, "等待他人")
        XCTAssertEqual(TodoStatus.waitingOnOthers.secondaryStatusSymbolName, "hourglass")
        XCTAssertEqual(TodoStatus.deferred.secondaryStatusLabel, "已推迟")
        XCTAssertEqual(TodoStatus.deferred.secondaryStatusSymbolName, "pause.circle")

        XCTAssertEqual(TodoStatus.resolvedDisplayStatus(.waitingOnOthers, isVisuallyCompleted: true), .completed)
        XCTAssertEqual(SharedTaskValue(title: "共享", status: "deferred").todoStatus, .deferred)

        XCTAssertTrue(TodoTaskRowMetaHelper.hasPersonalMeta(
            displayedStatus: .deferred,
            hasDue: false, hasReminder: false, hasRecurrence: false, inMyDay: false,
            hasListTitle: false, checklistTotal: 0, hasNote: false, linkCount: 0,
            hasTags: false, hasDeferredError: false
        ))
        XCTAssertTrue(TodoTaskRowMetaHelper.hasPersonalMeta(
            displayedStatus: .notStarted,
            hasDue: false, hasReminder: false, hasRecurrence: false, inMyDay: false,
            hasListTitle: false, checklistTotal: 0, hasNote: false, linkCount: 0,
            hasTags: false, hasDeferredError: true
        ))
        XCTAssertFalse(TodoTaskRowMetaHelper.hasSharedMeta(
            displayedStatus: .completed,
            hasDue: false, hasAssignee: false, hasChecklist: false, hasTags: false
        ))
        XCTAssertTrue(TodoTaskRowMetaHelper.hasSharedMeta(
            displayedStatus: .inProgress,
            hasDue: false, hasAssignee: false, hasChecklist: false, hasTags: false
        ))
    }
}
