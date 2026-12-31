import Foundation
import XCTest
@testable import YunTodo

nonisolated final class SharedCoreExtensionsTests: XCTestCase {
    func testOnlyHostAppPromotesPendingServerForExtensions() throws {
        let suite = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        defaults.set("https://a.example", forKey: SyncServer.preference)
        XCTAssertNil(SyncServer.resolve(defaults: defaults, isExtension: true))
        XCTAssertEqual(SyncServer.resolve(defaults: defaults, isExtension: false), "https://a.example")
        defaults.set("https://b.example", forKey: SyncServer.preference)
        XCTAssertEqual(SyncServer.resolve(defaults: defaults, isExtension: true), "https://a.example")
        XCTAssertEqual(SyncServer.resolve(defaults: defaults, isExtension: false), "https://b.example")
        defaults.set("", forKey: SyncServer.preference)
        XCTAssertNil(SyncServer.resolve(defaults: defaults, isExtension: false))
        XCTAssertNil(SyncServer.resolve(defaults: defaults, isExtension: true))
    }

    func testSyncServerRequiresHTTPSOrigin() {
        XCTAssertEqual(SyncServer.normalize(" https://NAS.example:443/ "), "https://nas.example")
        XCTAssertEqual(SyncServer.normalize("https://nas.example:8443"), "https://nas.example:8443")
        for invalid in ["http://nas", "https://user@nas", "https://nas/api", "https://nas#x", "https://nas?x", "https://nas:65536"] {
            XCTAssertNil(SyncServer.normalize(invalid))
        }
    }

    private actor MockAttachmentApi: TodoAttachmentApiProtocol {
        var uploadedBytesCount = 0
        var deletedIds: [String] = []
        let updatedRecordJson: String

        init(updatedRecordJson: String) {
            self.updatedRecordJson = updatedRecordJson
        }

        func getUploadedBytesCount() -> Int { uploadedBytesCount }
        func getDeletedIds() -> [String] { deletedIds }

        func presignUpload(
            taskId: String,
            mutationId: String,
            filename: String,
            contentType: String,
            size: Int,
            sha256: String,
            width: Int?,
            height: Int?,
            expectedUid: String?,
            expectedSessionId: String?
        ) async throws -> TodoAttachmentPresignResponse {
            TodoAttachmentPresignResponse(
                attachmentId: "att_test_1",
                uploadUrl: URL(string: "https://cos.example/staging/att_test_1.png")!,
                method: "PUT",
                headers: ["Content-Type": contentType],
                expiresAt: "2026-12-14T15:00:00Z"
            )
        }

        func uploadBytes(to uploadUrl: URL, method: String, headers: [String: String], data: Data) async throws {
            uploadedBytesCount = data.count
        }

        func commitUpload(
            taskId: String,
            attachmentId: String,
            mutationId: String,
            expectedUid: String?,
            expectedSessionId: String?
        ) async throws -> TodoAttachmentCommitResponse {
            let att = TodoCloudAttachment(
                id: attachmentId,
                name: "sample.png",
                contentType: "image/png",
                size: Int64(uploadedBytesCount),
                sha256: String(repeating: "a", count: 64),
                width: 1,
                height: 1,
                createdAt: "2026-12-14T14:50:00Z"
            )
            let rec = TodoRecord(
                id: taskId,
                kind: .task,
                version: 2,
                valueJson: updatedRecordJson,
                updatedAt: "2026-12-14T14:50:00Z",
                deletedAt: nil
            )
            return TodoAttachmentCommitResponse(attachment: att, record: rec)
        }

        func getDownloadUrl(attachmentId: String, expectedUid: String?, expectedSessionId: String?) async throws -> TodoAttachmentDownloadResponse {
            TodoAttachmentDownloadResponse(
                downloadUrl: URL(string: "https://cos.example/todo/\(attachmentId).png")!,
                expiresAt: "2026-12-14T15:00:00Z"
            )
        }

        func downloadBytes(from downloadUrl: URL) async throws -> Data {
            Data()
        }

        func deleteAttachment(taskId: String, attachmentId: String, expectedUid: String?, expectedSessionId: String?) async throws -> TodoAttachmentDeleteResponse {
            deletedIds.append(attachmentId)
            return TodoAttachmentDeleteResponse(
                record: TodoRecord(
                    id: taskId,
                    kind: .task,
                    version: 3,
                    valueJson: #"{"title":"带附件任务"}"#,
                    updatedAt: "2026-12-14T14:51:00Z",
                    deletedAt: nil
                )
            )
        }
    }

    private actor MockMicrosoftApi: MicrosoftTodoSyncApiProtocol {
        var connected = false
        var includeCompleted = false
        var syncCallCount = 0

        func getSyncCallCount() -> Int { syncCallCount }

        func getStatus(expectedUid: String?, expectedSessionId: String?) async throws -> MicrosoftTodoStatusSnapshot {
            MicrosoftTodoStatusSnapshot(
                enabled: true,
                connected: connected,
                includeCompleted: includeCompleted,
                managedSyncAllowed: true
            )
        }

        func connect(includeCompleted: Bool, switchAccount: Bool, expectedUid: String?, expectedSessionId: String?) async throws -> URL {
            URL(string: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize?state=ms1")!
        }

        func syncNow(includeCompleted: Bool?, expectedUid: String?, expectedSessionId: String?) async throws -> MicrosoftTodoSyncSummary {
            syncCallCount += 1
            connected = true
            return MicrosoftTodoSyncSummary(
                syncedAt: "2026-12-14T14:55:00Z",
                newLists: 1,
                newTasks: 3,
                skippedDuplicates: 0,
                filteredCompleted: 0,
                oversizedTasks: 0
            )
        }

        func updatePreferences(includeCompleted: Bool, expectedUid: String?, expectedSessionId: String?) async throws -> MicrosoftTodoStatusSnapshot {
            self.includeCompleted = includeCompleted
            return MicrosoftTodoStatusSnapshot(
                enabled: true,
                connected: connected,
                includeCompleted: includeCompleted,
                managedSyncAllowed: true
            )
        }

        func disconnect(expectedUid: String?, expectedSessionId: String?) async throws {
            connected = false
        }
    }

    // 1x1 transparent PNG
    private static let samplePngData = Data(base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==")!

    func testPresentationHelpersFilterSortSearchAndSuggestions() {
        let today = TodoDateUtils.date(fromKey: "2026-12-14")!
        let list = TodoListItem(id: "l1", version: 1, value: TodoListValue(title: "工作", groupId: nil, groupName: nil, rawJson: "{}"), updatedAt: "2026-12-14T00:00:00Z")
        let t1 = TodoTaskItem(
            id: "t1",
            version: 1,
            value: TodoTaskValue(title: "买咖啡", status: .notStarted, listId: "l1", importance: .high, myDayDate: "2026-12-14", rawJson: "{}"),
            updatedAt: "2026-12-14T01:00:00Z"
        )
        let t2 = TodoTaskItem(
            id: "t2",
            version: 1,
            value: TodoTaskValue(
                title: "看设计图",
                status: .notStarted,
                listId: nil,
                importance: .normal,
                dueDateTime: TodoDateTime(dateTime: "2026-12-15T00:00:00", timeZone: "UTC"),
                attachments: [TodoCloudAttachment(id: "att_1", name: "mockup-v2.png", contentType: "image/png", size: 2048, sha256: String(repeating: "b", count: 64))],
                rawJson: "{}"
            ),
            updatedAt: "2026-12-14T02:00:00Z"
        )

        var completed = t1
        completed.id = "done"
        completed.value.status = .completed
        let counts = TodoOverviewCounts(tasks: [t1, t2, completed], today: today)
        XCTAssertEqual(counts.today, 1)
        XCTAssertEqual(counts.all, 2)
        XCTAssertEqual(counts.inbox, 1)
        XCTAssertEqual(counts.planned, 1)
        XCTAssertEqual(counts.important, 1)
        XCTAssertFalse(counts.hasOverdue)
        XCTAssertEqual(counts.byList, ["l1": 1])
        let group = TodoListGroupBucket(group: .init(id: "g", name: "分组"), lists: [list], isCollapsed: true)
        XCTAssertEqual(group.openTaskCount(listCounts: counts.byList), 1)

        XCTAssertEqual(TodoFilter.today.filterTasks([t1, t2], today: today).map(\.id), ["t1"])
        XCTAssertEqual(TodoFilter.customList("l1").displayTitle(lists: [list]), "工作")
        XCTAssertEqual(TodoSortMode.default.sortTasks([t2, t1]).map(\.id), ["t1", "t2"])
        XCTAssertTrue(TodoSearchHelper.matches(t2, query: "mockup", listTitles: ["l1": "工作"]))

        let suggestions = MyDaySuggestionsBuilder.build(tasks: [t1, t2], today: today)
        XCTAssertEqual(suggestions.upcoming.map(\.id), ["t2"])
        XCTAssertFalse(TodoFormatting.formatByteCount(2048).isEmpty)
    }

    @MainActor
    func testAttachmentInspectorManagerAndAuthoritativeRecordApplication() async throws {
        let png = Self.samplePngData
        XCTAssertEqual(TodoAttachmentImageInspector.detectContentType(from: png), "image/png")
        let dims = try XCTUnwrap(TodoAttachmentImageInspector.detectDimensions(from: png))
        XCTAssertEqual(dims.width, 1)
        XCTAssertEqual(dims.height, 1)

        let tempDB = FileManager.default.temporaryDirectory.appendingPathComponent("shared-ext-att-\(UUID().uuidString).sqlite")
        let store = try SqliteTodoLocalStore(databaseURL: tempDB)
        let apiClient = URLSessionTodoApiClient(tokenProvider: { _, _, _ in nil })
        let repo = TodoRepository(
            localStore: store,
            syncEngine: TodoSyncEngine(localStore: store, apiClient: apiClient),
            activeUidDefaults: UserDefaults(suiteName: "test.\(UUID().uuidString)")
        )
        repo.setActiveSession(uid: "uid-att-1", sessionId: "sess-1")
        let task = try XCTUnwrap(repo.createTask(title: "带附件任务"))

        let updatedJson = #"{"title":"带附件任务","attachments":[{"id":"att_test_1","name":"sample.png","contentType":"image/png","size":\#(png.count),"sha256":"\#(String(repeating: "a", count: 64))","width":1,"height":1}]}"#
        let mockApi = MockAttachmentApi(updatedRecordJson: updatedJson)
        let cacheDir = FileManager.default.temporaryDirectory.appendingPathComponent("att-cache-\(UUID().uuidString)", isDirectory: true)
        let manager = TodoAttachmentManager(api: mockApi, cacheRootURL: cacheDir)
        manager.setSession(uid: "uid-att-1", sessionId: "sess-1")

        let committed = await manager.uploadImage(data: png, filename: "sample.png", taskId: task.id)
        let rec = try XCTUnwrap(committed)
        XCTAssertTrue(repo.applyAuthoritativeServerRecord(uid: "uid-att-1", record: rec))
        XCTAssertEqual(repo.getTask(taskId: task.id)?.value.attachments.first?.id, "att_test_1")

        let firstAttachment = try XCTUnwrap(repo.getTask(taskId: task.id)?.value.attachments.first)
        let cachedURL = await manager.loadImageFileURL(for: firstAttachment)
        XCTAssertNotNil(cachedURL)

        let deletedRaw = await manager.deleteAttachment(taskId: task.id, attachmentId: "att_test_1")
        let deletedRec = try XCTUnwrap(deletedRaw)
        XCTAssertTrue(repo.applyAuthoritativeServerRecord(uid: "uid-att-1", record: deletedRec))
        XCTAssertTrue(repo.getTask(taskId: task.id)?.value.attachments.isEmpty == true)
    }

    @MainActor
    func testMicrosoftTodoSyncStoreLifecycleAndSessionReset() async throws {
        let mockApi = MockMicrosoftApi()
        let store = MicrosoftTodoSyncStore(api: mockApi)
        store.setSession(uid: "uid-ms-1", sessionId: "sess-ms-1")

        await store.refreshStatus()
        XCTAssertEqual(store.status?.enabled, true)
        XCTAssertEqual(store.status?.connected, false)

        let authUrl = await store.requestConnectURL(includeCompleted: false)
        XCTAssertNotNil(authUrl)

        var syncedCallbackRan = false
        await store.syncNow {
            syncedCallbackRan = true
        }
        XCTAssertTrue(syncedCallbackRan)
        let count = await mockApi.getSyncCallCount()
        XCTAssertEqual(count, 1)
        XCTAssertTrue(store.lastSyncBanner?.contains("3 条新增待办") == true)

        await store.setIncludeCompleted(true)
        XCTAssertEqual(store.status?.includeCompleted, true)

        store.reset()
        XCTAssertNil(store.status)
        XCTAssertNil(store.lastSyncBanner)
    }

    func testURLSessionAttachmentApiParsesUrlFieldOnDownloadUrl() async throws {
        let api = URLSessionTodoAttachmentApi(
            apiOrigin: "https://todo-api.example",
            tokenProvider: { _, _, _ in "test-jwt" },
            transport: { request in
                let url = request.url!
                let http = HTTPURLResponse(
                    url: url,
                    statusCode: 200,
                    httpVersion: nil,
                    headerFields: ["Yunle-Todo-Subject": "uid-dl-1"]
                )!
                let payload = #"{"url":"https://cos.example/signed-image.png","expiresAt":"2026-12-14T16:00:00Z"}"#
                return (Data(payload.utf8), http)
            }
        )
        let res = try await api.getDownloadUrl(
            attachmentId: "att_12345678",
            expectedUid: "uid-dl-1",
            expectedSessionId: "sess-1"
        )
        XCTAssertEqual(res.downloadUrl.absoluteString, "https://cos.example/signed-image.png")
        XCTAssertEqual(res.expiresAt, "2026-12-14T16:00:00Z")
    }

    func testWebActionUrlBuildsExpectedActionLinksAndRejectsBlankOrigins() {
        XCTAssertEqual(
            TodoConfig.webActionUrl(action: "integrations", origin: "https://todo.yunle.fun")?.absoluteString,
            "https://todo.yunle.fun/?action=integrations"
        )
        XCTAssertEqual(
            TodoConfig.webActionUrl(action: "microsoft-import", origin: "https://todo.yunle.fun///")?.absoluteString,
            "https://todo.yunle.fun/?action=microsoft-import"
        )
        XCTAssertNil(TodoConfig.webActionUrl(action: "integrations", origin: "   "))
    }

    func testStartupViewPreferencesResolveAndIsolateByPartitionAndServer() throws {
        let suite = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }

        XCTAssertEqual(StartupViewPreferences.option(defaults: defaults), .last)
        XCTAssertEqual(StartupViewOption.fromRaw("invalid"), .today)
        #if os(iOS)
        XCTAssertTrue(StartupViewOption.platformOptions.contains(.overview))
        #else
        XCTAssertFalse(StartupViewOption.platformOptions.contains(.overview))
        #endif

        StartupViewPreferences.saveLastViewKey("list:WORK", uid: "uid-a", serverOrigin: nil, defaults: defaults)
        StartupViewPreferences.saveLastViewKey("shared:s-1", uid: "uid-a", serverOrigin: "https://self.example", defaults: defaults)
        XCTAssertEqual(StartupViewPreferences.loadLastViewKey(uid: "uid-a", serverOrigin: nil, defaults: defaults), "list:WORK")
        XCTAssertEqual(StartupViewPreferences.loadLastViewKey(uid: "uid-a", serverOrigin: "https://self.example", defaults: defaults), "shared:s-1")
        XCTAssertNil(StartupViewPreferences.loadLastViewKey(uid: "uid-b", serverOrigin: nil, defaults: defaults))

        func startup(_ uid: String) -> ResolvedStartupTarget {
            StartupViewPreferences.resolve(
                option: StartupViewPreferences.option(defaults: defaults),
                lastViewKey: StartupViewPreferences.loadLastViewKey(uid: uid, serverOrigin: nil, defaults: defaults),
                validListIds: ["work"],
                isAuthenticated: true,
                supportsOverview: true
            )
        }
        XCTAssertEqual(startup("uid-a").filter, .customList("work"))
        XCTAssertEqual(startup("uid-b").filter, .today)
        StartupViewPreferences.saveLastViewKey("overview", uid: "uid-a", serverOrigin: nil, defaults: defaults)
        XCTAssertTrue(startup("uid-a").showOverview)
        StartupViewPreferences.setOption(.today, defaults: defaults)
        XCTAssertEqual(startup("uid-a"), ResolvedStartupTarget(filter: .today, showOverview: false, pendingSharedListId: nil))
        StartupViewPreferences.setOption(.last, defaults: defaults)
        XCTAssertTrue(startup("uid-a").showOverview)

        XCTAssertEqual(
            StartupViewPreferences.resolve(
                option: .inbox,
                lastViewKey: "list:work",
                validListIds: ["work"],
                isAuthenticated: true,
                supportsOverview: true
            ),
            ResolvedStartupTarget(filter: .inbox, showOverview: false, pendingSharedListId: nil)
        )
        XCTAssertEqual(
            StartupViewPreferences.resolve(
                option: .overview,
                lastViewKey: nil,
                validListIds: [],
                isAuthenticated: false,
                supportsOverview: true
            ),
            ResolvedStartupTarget(filter: .today, showOverview: true, pendingSharedListId: nil)
        )
        XCTAssertEqual(
            StartupViewPreferences.resolve(
                option: .overview,
                lastViewKey: nil,
                validListIds: [],
                isAuthenticated: false,
                supportsOverview: false
            ),
            ResolvedStartupTarget(filter: .today, showOverview: false, pendingSharedListId: nil)
        )
        XCTAssertEqual(
            StartupViewPreferences.resolve(
                option: .last,
                lastViewKey: "list:WORK",
                validListIds: ["work"],
                isAuthenticated: false,
                supportsOverview: true
            ),
            ResolvedStartupTarget(filter: .customList("work"), showOverview: false, pendingSharedListId: nil)
        )
        XCTAssertEqual(
            StartupViewPreferences.resolve(
                option: .last,
                lastViewKey: "list:deleted",
                validListIds: ["work"],
                isAuthenticated: true,
                supportsOverview: true
            ),
            ResolvedStartupTarget(filter: .today, showOverview: false, pendingSharedListId: nil)
        )
        XCTAssertEqual(
            StartupViewPreferences.resolve(
                option: .last,
                lastViewKey: "shared:s-1",
                validListIds: [],
                isAuthenticated: true,
                supportsOverview: true
            ),
            ResolvedStartupTarget(filter: .today, showOverview: false, pendingSharedListId: "s-1")
        )
        XCTAssertEqual(
            StartupViewPreferences.resolve(
                option: .last,
                lastViewKey: "shared:s-1",
                validListIds: [],
                isAuthenticated: false,
                supportsOverview: true
            ),
            ResolvedStartupTarget(filter: .today, showOverview: false, pendingSharedListId: nil)
        )
    }

    @MainActor
    func testRestoredListUpdatesWhenSelectionDayOrAccountChanges() throws {
        let date = try XCTUnwrap(TodoDateUtils.date(fromKey: "2026-12-21"))
        let task = TodoTaskItem(
            id: "open", version: 1,
            value: TodoTaskValue(
                title: "计划", dueDateTime: TodoDateTime(dateTime: "2026-12-21", timeZone: "UTC"),
                tags: ["Work", "Home"], rawJson: "{}"
            ),
            updatedAt: "2026-12-21T01:00:00Z"
        )
        var completed = task
        completed.id = "done"
        completed.value.status = .completed
        let cache = TodoTaskListState.Cache()
        var input = TodoTaskListState.Input(
            snapshot: TodoUiSnapshot(tasks: [task, completed]), filter: .planned, sortMode: .default,
            searchText: "", tagFilter: .all, viewMode: .byTag, myDayStrategy: .includeOverdue,
            today: date, lingering: .init(), isMultiSelectMode: false, showCompleted: false, selectedTaskIds: []
        )
        XCTAssertEqual(cache.state(for: input).plannedBuckets.map(\.horizon), [.today])
        XCTAssertTrue(cache.state(for: input).hasSelectableTasks)
        XCTAssertTrue(cache.state(for: input).visibleSelectableTaskIds.isEmpty)
        input.today = try XCTUnwrap(TodoDateUtils.date(fromKey: "2026-12-22"))
        XCTAssertEqual(cache.state(for: input).plannedBuckets.first?.overdueTargets.map(\.id), ["open"])
        input.filter = .all
        input.isMultiSelectMode = true
        input.selectedTaskIds = ["open"]
        let grouped = cache.state(for: input)
        XCTAssertTrue(grouped.isTagGrouped)
        XCTAssertEqual(grouped.visibleSelectableTaskIds, ["open"])
        XCTAssertTrue(grouped.allVisibleSelected)
        input.showCompleted = true
        XCTAssertEqual(cache.state(for: input).visibleSelectableTaskIds, ["open", "done"])
        XCTAssertFalse(cache.state(for: input).allVisibleSelected)
        input.snapshot = TodoUiSnapshot(activeUid: "other")
        XCTAssertTrue(cache.state(for: input).isEmpty)
        XCTAssertTrue(cache.state(for: input).currentViewTags.isEmpty)
    }

    func testMyDayDisplayStrategyFilteringAndSuggestions() throws {
        let cal = TodoDateUtils.gregorianCalendar()
        let today = try XCTUnwrap(TodoDateUtils.date(fromKey: "2026-12-21", calendar: cal))
        let todayKey = "2026-12-21"
        let overdueKey = "2026-12-20"
        let futureKey = "2026-12-22"

        let manualTask = TodoTaskItem(
            id: "t-manual",
            version: 1,
            value: TodoTaskValue(title: "手动加入", myDayDate: todayKey, rawJson: "{}"),
            updatedAt: "2026-12-21T01:00:00Z"
        )
        let dueTodayTask = TodoTaskItem(
            id: "t-today",
            version: 1,
            value: TodoTaskValue(title: "今日到期", dueDateTime: TodoDateTime(dateTime: "\(todayKey)T00:00:00", timeZone: "UTC"), rawJson: "{}"),
            updatedAt: "2026-12-21T01:00:00Z"
        )
        let overdueTask = TodoTaskItem(
            id: "t-overdue",
            version: 1,
            value: TodoTaskValue(title: "已逾期", dueDateTime: TodoDateTime(dateTime: "\(overdueKey)T00:00:00", timeZone: "UTC"), rawJson: "{}"),
            updatedAt: "2026-12-21T01:00:00Z"
        )
        let futureTask = TodoTaskItem(
            id: "t-future",
            version: 1,
            value: TodoTaskValue(title: "未来", dueDateTime: TodoDateTime(dateTime: "\(futureKey)T00:00:00", timeZone: "UTC"), rawJson: "{}"),
            updatedAt: "2026-12-21T01:00:00Z"
        )
        let all = [manualTask, dueTodayTask, overdueTask, futureTask]

        var manualWithFutureDue = futureTask
        manualWithFutureDue.id = "manual-future"
        manualWithFutureDue.value.myDayDate = todayKey
        var oldManualWithDueToday = dueTodayTask
        oldManualWithDueToday.id = "old-manual"
        oldManualWithDueToday.value.myDayDate = overdueKey
        let sameDates = [futureTask, manualWithFutureDue, oldManualWithDueToday, dueTodayTask, overdueTask]
        for strategy in MyDayDisplayStrategy.allCases {
            let expected = sameDates.filter { $0.value.matchesMyDayStrategy(strategy, today: today) }
            XCTAssertEqual(TodoFilter.today.filterTasks(sameDates, today: today, myDayStrategy: strategy), expected)
            let counts = TodoOverviewCounts(tasks: sameDates, today: today, myDayStrategy: strategy)
            XCTAssertEqual(counts.today, expected.count)
            XCTAssertTrue(counts.hasOverdue)
        }

        XCTAssertTrue(TodoDateUtils.isDueToday(todayKey, today: today, calendar: cal))
        XCTAssertFalse(TodoDateUtils.isDueToday(overdueKey, today: today, calendar: cal))

        XCTAssertEqual(
            Set(TodoFilter.today.filterTasks(all, today: today, myDayStrategy: .includeOverdue).map(\.id)),
            Set(["t-manual", "t-today", "t-overdue"])
        )
        XCTAssertEqual(
            Set(TodoFilter.today.filterTasks(all, today: today, myDayStrategy: .todayOnly).map(\.id)),
            Set(["t-manual", "t-today"])
        )
        XCTAssertEqual(
            TodoFilter.today.filterTasks(all, today: today, myDayStrategy: .manualOnly).map(\.id),
            ["t-manual"]
        )

        XCTAssertEqual(
            MyDaySuggestionsBuilder.build(tasks: all, today: today, myDayStrategy: .todayOnly).upcoming.map(\.id),
            ["t-overdue", "t-future"]
        )
        XCTAssertEqual(
            MyDaySuggestionsBuilder.build(tasks: all, today: today, myDayStrategy: .manualOnly).upcoming.map(\.id),
            ["t-overdue", "t-today", "t-future"]
        )

        let suite = "MyDayStrategyTests.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        XCTAssertEqual(MyDayDisplayStrategyPreferences.current(defaults: defaults), .includeOverdue)
        MyDayDisplayStrategyPreferences.set(.todayOnly, defaults: defaults)
        XCTAssertEqual(MyDayDisplayStrategyPreferences.current(defaults: defaults), .todayOnly)
        MyDayDisplayStrategyPreferences.set(.manualOnly, defaults: defaults)
        XCTAssertEqual(MyDayDisplayStrategyPreferences.current(defaults: defaults), .manualOnly)
    }

    func testMyDayExcludesHistoricallyCompletedOverdueTasksWithoutCachePollution() throws {
        let cal = TodoDateUtils.gregorianCalendar()
        let today = try XCTUnwrap(TodoDateUtils.date(fromKey: "2026-12-28", calendar: cal))
        let todayKey = "2026-12-28"
        let overdueKey = "2026-12-20"

        func makeTask(
            id: String,
            status: TodoStatus,
            dueKey: String? = nil,
            myDayDate: String? = nil,
            completedDateTime: TodoDateTime? = nil
        ) -> TodoTaskItem {
            TodoTaskItem(
                id: id,
                version: 1,
                value: TodoTaskValue(
                    title: id,
                    status: status,
                    dueDateTime: dueKey.map { TodoDateTime(dateTime: "\($0)T00:00:00.0000000", timeZone: "UTC") },
                    completedDateTime: completedDateTime,
                    myDayDate: myDayDate,
                    rawJson: "{}"
                ),
                updatedAt: "2026-12-28T01:00:00Z"
            )
        }

        let openOverdue = makeTask(id: "open-overdue", status: .notStarted, dueKey: overdueKey)
        let oldDoneOverdue = makeTask(
            id: "old-done-overdue",
            status: .completed,
            dueKey: overdueKey,
            completedDateTime: TodoDateTime(dateTime: "2026-12-21T00:00:00.0000000", timeZone: "UTC")
        )
        let oldDoneNoTs = makeTask(id: "old-done-no-ts", status: .completed, dueKey: overdueKey)
        let doneTodayOverdue = makeTask(
            id: "done-today-overdue",
            status: .completed,
            dueKey: overdueKey,
            completedDateTime: TodoDateTime(dateTime: "2026-12-28T04:00:00Z", timeZone: "UTC")
        )
        let doneTodayDueToday = makeTask(
            id: "done-today-due-today",
            status: .completed,
            dueKey: todayKey,
            completedDateTime: TodoDateTime(dateTime: "2026-12-20T00:00:00Z", timeZone: "UTC")
        )
        let doneTodayMyDay = makeTask(
            id: "done-today-myday",
            status: .completed,
            dueKey: overdueKey,
            myDayDate: todayKey,
            completedDateTime: TodoDateTime(dateTime: "2026-12-20T00:00:00Z", timeZone: "UTC")
        )

        let forward = [openOverdue, oldDoneOverdue, oldDoneNoTs, doneTodayOverdue, doneTodayDueToday, doneTodayMyDay]
        let reversed = Array(forward.reversed())
        let expectedIncludeOverdue = Set(["open-overdue", "done-today-overdue", "done-today-due-today", "done-today-myday"])
        let expectedTodayOnly = Set(["done-today-due-today", "done-today-myday"])
        let expectedManualOnly = Set(["done-today-myday"])

        XCTAssertEqual(Set(TodoFilter.today.filterTasks(forward, today: today, myDayStrategy: .includeOverdue).map(\.id)), expectedIncludeOverdue)
        XCTAssertEqual(Set(TodoFilter.today.filterTasks(reversed, today: today, myDayStrategy: .includeOverdue).map(\.id)), expectedIncludeOverdue)
        XCTAssertEqual(Set(TodoFilter.today.filterTasks(forward, today: today, myDayStrategy: .todayOnly).map(\.id)), expectedTodayOnly)
        XCTAssertEqual(Set(TodoFilter.today.filterTasks(forward, today: today, myDayStrategy: .manualOnly).map(\.id)), expectedManualOnly)

        // Check cross-UTC-midnight local completion day conversion.
        let localTz = TimeZone.current
        let localCal = TodoDateUtils.gregorianCalendar(timeZone: localTz)
        let localTodayStart = TodoDateUtils.startOfLocalDay(for: today, calendar: localCal)
        let localTodayInstant = localTodayStart.addingTimeInterval(30 * 60)
        let iso = ISO8601DateFormatter()
        iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        iso.timeZone = TimeZone(secondsFromGMT: 0)
        let localTodayUtcTask = makeTask(
            id: "local-midnight-done",
            status: .completed,
            dueKey: overdueKey,
            completedDateTime: TodoDateTime(dateTime: iso.string(from: localTodayInstant), timeZone: "UTC")
        )
        XCTAssertTrue(localTodayUtcTask.value.isCompletedToday(today: today, calendar: localCal))
        XCTAssertTrue(localTodayUtcTask.value.matchesMyDayStrategy(.includeOverdue, today: today))
    }

    func testTodoStatusBadgeMetadataAndRowMetaHelper() {
        XCTAssertEqual(TodoStatus.notStarted.displayLabel, "未开始")
        XCTAssertEqual(TodoStatus.inProgress.displayLabel, "进行中")
        XCTAssertEqual(TodoStatus.completed.displayLabel, "已完成")
        XCTAssertEqual(TodoStatus.waitingOnOthers.displayLabel, "等待他人")
        XCTAssertEqual(TodoStatus.deferred.displayLabel, "已推迟")

        XCTAssertNil(TodoStatus.notStarted.secondaryStatusLabel)
        XCTAssertNil(TodoStatus.completed.secondaryStatusLabel)
        XCTAssertEqual(TodoStatus.inProgress.secondaryStatusLabel, "进行中")
        XCTAssertEqual(TodoStatus.waitingOnOthers.secondaryStatusLabel, "等待他人")
        XCTAssertEqual(TodoStatus.deferred.secondaryStatusLabel, "已推迟")

        XCTAssertNil(TodoStatus.notStarted.secondaryStatusSymbolName)
        XCTAssertNil(TodoStatus.completed.secondaryStatusSymbolName)
        XCTAssertEqual(TodoStatus.inProgress.secondaryStatusSymbolName, "play.circle")
        XCTAssertEqual(TodoStatus.waitingOnOthers.secondaryStatusSymbolName, "hourglass")
        XCTAssertEqual(TodoStatus.deferred.secondaryStatusSymbolName, "pause.circle")

        XCTAssertEqual(TodoStatus.resolvedDisplayStatus(.inProgress, isVisuallyCompleted: false), .inProgress)
        XCTAssertEqual(TodoStatus.resolvedDisplayStatus(.inProgress, isVisuallyCompleted: true), .completed)
        XCTAssertEqual(TodoStatus.resolvedDisplayStatus(.waitingOnOthers, isVisuallyCompleted: true), .completed)
        XCTAssertEqual(TodoStatus.resolvedDisplayStatus(.deferred, isVisuallyCompleted: true), .completed)

        XCTAssertEqual(SharedTaskValue(title: "a", status: "notStarted").todoStatus, .notStarted)
        XCTAssertEqual(SharedTaskValue(title: "b", status: "inProgress").todoStatus, .inProgress)
        XCTAssertEqual(SharedTaskValue(title: "c", status: "waitingOnOthers").todoStatus, .waitingOnOthers)
        XCTAssertEqual(SharedTaskValue(title: "d", status: "deferred").todoStatus, .deferred)
        XCTAssertEqual(SharedTaskValue(title: "e", status: "completed").todoStatus, .completed)
        XCTAssertEqual(SharedTaskValue(title: "f", status: "unknownStatus").todoStatus, .notStarted)

        XCTAssertFalse(TodoTaskRowMetaHelper.hasPersonalMeta(
            displayedStatus: .notStarted,
            hasDue: false, hasReminder: false, hasRecurrence: false, inMyDay: false,
            hasListTitle: false, checklistTotal: 0, hasNote: false, linkCount: 0,
            hasTags: false, hasDeferredError: false
        ))
        XCTAssertFalse(TodoTaskRowMetaHelper.hasPersonalMeta(
            displayedStatus: .completed,
            hasDue: false, hasReminder: false, hasRecurrence: false, inMyDay: false,
            hasListTitle: false, checklistTotal: 0, hasNote: false, linkCount: 0,
            hasTags: false, hasDeferredError: false
        ))
        XCTAssertTrue(TodoTaskRowMetaHelper.hasPersonalMeta(
            displayedStatus: .inProgress,
            hasDue: false, hasReminder: false, hasRecurrence: false, inMyDay: false,
            hasListTitle: false, checklistTotal: 0, hasNote: false, linkCount: 0,
            hasTags: false, hasDeferredError: false
        ))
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
            displayedStatus: .notStarted,
            hasDue: false, hasAssignee: false, hasChecklist: false, hasTags: false
        ))
        XCTAssertTrue(TodoTaskRowMetaHelper.hasSharedMeta(
            displayedStatus: .waitingOnOthers,
            hasDue: false, hasAssignee: false, hasChecklist: false, hasTags: false
        ))
    }
}
