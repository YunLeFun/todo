import BackgroundTasks
import Foundation
import XCTest
import struct YunleAuth.YunleAccountUsageSummary
import struct YunleAuth.YunleUsageTransactionPage
import class YunleAuth.InMemorySharedAccountHintStorage
import struct YunleAuth.YunleSharedAccountHint
@testable import YunTodo

nonisolated final class TodoAppContainerTests: XCTestCase {
    @MainActor
    func testFirstAndLaterActivationsPickUpStoreChanges() throws {
        let container = TodoAppContainer(isXCTest: true)
        let store = try XCTUnwrap(container.localStore)
        for index in 1...2 {
            let record = TodoRecord(
                id: "extension-\(index)", kind: .task, version: 1,
                valueJson: #"{"title":"Shared change"}"#, updatedAt: "2026-04-01T00:00:00Z"
            )
            try store.putRecords(uid: TodoConfig.localUid, records: [record])
            XCTAssertEqual(container.repository.snapshot.tasks.count, index - 1)
            container.onBecomeActive()
            XCTAssertEqual(container.repository.snapshot.tasks.count, index)
        }
    }

    @MainActor
    func testOfficialUsageHistoryAndSessionBoundary() async throws {
        XCTAssertFalse(TodoUsageHistory.isOfficial(deployment: "private", origin: "https://api.yunle.fun"))
        XCTAssertFalse(TodoUsageHistory.isOfficial(deployment: TodoConfig.officialDeploymentId, origin: "https://private.example"))
        let auth = AuthSnapshot(status: .authenticated, uid: "u", sessionId: "new")
        XCTAssertFalse(TodoUsageHistory.accepts(auth, uid: "u", session: "old"))
        let cancelled = Task { @MainActor in
            TodoUsageHistory.accepts(auth, uid: "u", session: "new")
        }
        cancelled.cancel()
        let accepted = await cancelled.value
        XCTAssertFalse(accepted)
        let decoder = JSONDecoder()
        let month = try decoder.decode(YunleAccountUsageSummary.self, from: Data(#"{"uid":"u","schemaVersion":1,"business":"todo","period":{"kind":"month","timeZone":"Asia/Shanghai","startAt":1,"endAt":2},"aiPoints":{"chargedMicroPoints":30,"refundedMicroPoints":10,"netChargedMicroPoints":20,"transactionCount":2}}"#.utf8))
        let json = #"{"uid":"u","schemaVersion":1,"business":"todo","items":[{"id":"i","type":"refund","scope":"s","taskId":null,"appId":"todo","chargedMicroPoints":-10,"availableDelta":10,"createdAt":1}],"nextCursor":"next"}"#
        let page = try decoder.decode(YunleUsageTransactionPage.self, from: Data(json.utf8))
        let last = try decoder.decode(YunleUsageTransactionPage.self, from: Data(json.replacingOccurrences(of: #""next""#, with: "null").utf8))
        var history = TodoUsageHistory()
        try history.apply(month, uid: "u")
        XCTAssertEqual(history.summary, month.aiPoints.formattedPoints)
        try history.append(page, uid: "u")
        XCTAssertEqual(history.cursor, "next")
        XCTAssertThrowsError(try history.append(last, uid: "other"))
        try history.append(last, uid: "u")
        XCTAssertEqual(history.items.count, 1)
        XCTAssertNil(history.cursor)
    }

    @MainActor
    private final class MockBackgroundSyncScheduler: BackgroundSyncScheduling {
        enum Event: Equatable {
            case register(String)
            case submit(String)
            case cancel(String)
        }

        var events: [Event] = []
        var registeredIdentifiers: Set<String> = []
        var registerResult = true
        var submittedWithoutRegistration = false

        func isRegistered(identifier: String) -> Bool {
            registeredIdentifiers.contains(identifier)
        }

        @discardableResult
        func register(
            identifier: String,
            launchHandler: @escaping @MainActor (BGTask) -> Void
        ) -> Bool {
            events.append(.register(identifier))
            if registerResult {
                registeredIdentifiers.insert(identifier)
            }
            return registerResult
        }

        func submit(request: BGTaskRequest) throws {
            if !registeredIdentifiers.contains(request.identifier) {
                submittedWithoutRegistration = true
            }
            events.append(.submit(request.identifier))
        }

        func cancel(identifier: String) {
            events.append(.cancel(identifier))
        }
    }

    private func makeAuthenticatedStorage() throws -> InMemoryAuthStorage {
        let now = TodoDateUtils.currentEpochMillis()
        let storage = InMemoryAuthStorage(nowMs: { now })
        try storage.writeSession(
            PersistedAuthSession(
                uid: "uid-test-1",
                sessionId: "sess-test-1",
                deploymentId: TodoConfig.deploymentId,
                refreshToken: "refresh-token-1",
                reauthRequired: false,
                updatedAt: now,
                displayName: "测试用户",
                avatarUrl: nil,
                profileUpdatedAt: now
            )
        )
        return storage
    }

    @MainActor
    func testAuthenticatedColdLaunchRegistersBackgroundSyncBeforeSubmitting() throws {
        let storage = try makeAuthenticatedStorage()
        let scheduler = MockBackgroundSyncScheduler()

        let container = TodoAppContainer(
            authStorage: storage,
            backgroundSyncScheduler: scheduler,
            isXCTest: true
        )

        XCTAssertEqual(container.authSnapshot.status, .authenticated)
        XCTAssertFalse(scheduler.submittedWithoutRegistration)
        XCTAssertEqual(
            scheduler.events,
            [
                .register(TodoConfig.backgroundSyncTaskIdentifier),
                .submit(TodoConfig.backgroundSyncTaskIdentifier),
            ]
        )
    }

    @MainActor
    func testFailedBackgroundSyncRegistrationNeverSubmitsTaskRequest() throws {
        let storage = try makeAuthenticatedStorage()
        let scheduler = MockBackgroundSyncScheduler()
        scheduler.registerResult = false

        let container = TodoAppContainer(
            authStorage: storage,
            backgroundSyncScheduler: scheduler,
            isXCTest: true
        )
        container.scheduleBackgroundSync()

        XCTAssertFalse(scheduler.submittedWithoutRegistration)
        XCTAssertEqual(
            scheduler.events,
            [
                .register(TodoConfig.backgroundSyncTaskIdentifier),
            ]
        )
    }

    @MainActor
    func testGuestColdLaunchDoesNotSubmitAndAuthenticatedSignOutCancels() throws {
        let guestStorage = InMemoryAuthStorage()
        let guestScheduler = MockBackgroundSyncScheduler()
        _ = TodoAppContainer(
            authStorage: guestStorage,
            backgroundSyncScheduler: guestScheduler,
            isXCTest: true
        )
        XCTAssertEqual(
            guestScheduler.events,
            [
                .register(TodoConfig.backgroundSyncTaskIdentifier),
            ]
        )

        let authStorage = try makeAuthenticatedStorage()
        let authScheduler = MockBackgroundSyncScheduler()
        let container = TodoAppContainer(
            authStorage: authStorage,
            backgroundSyncScheduler: authScheduler,
            isXCTest: true
        )
        container.signOut()

        XCTAssertEqual(
            authScheduler.events,
            [
                .register(TodoConfig.backgroundSyncTaskIdentifier),
                .submit(TodoConfig.backgroundSyncTaskIdentifier),
                .cancel(TodoConfig.backgroundSyncTaskIdentifier),
            ]
        )
    }

    @MainActor
    func testSharedAccountHintPreservesForeignHintWhenGuestAndSyncsSignedInLifecycle() throws {
        let hintStore = InMemorySharedAccountHintStorage()
        let foreignHint = YunleSharedAccountHint(
            uid: "u-life",
            displayName: "云生用户",
            avatarURL: "https://cdn.yunle.fun/life.png",
            sourceApp: "life",
            updatedAtMs: 50
        )
        hintStore.writeHint(foreignHint)

        let guestContainer = TodoAppContainer(
            authStorage: InMemoryAuthStorage(),
            sharedHintStore: hintStore,
            backgroundSyncScheduler: MockBackgroundSyncScheduler(),
            isXCTest: true
        )
        XCTAssertEqual(guestContainer.sharedHint, foreignHint)
        XCTAssertEqual(hintStore.readHint(), foreignHint)

        let authStorage = try makeAuthenticatedStorage()
        let authContainer = TodoAppContainer(
            authStorage: authStorage,
            sharedHintStore: hintStore,
            backgroundSyncScheduler: MockBackgroundSyncScheduler(),
            isXCTest: true
        )
        XCTAssertEqual(authContainer.sharedHint?.uid, "uid-test-1")
        XCTAssertEqual(authContainer.sharedHint?.displayName, "测试用户")
        XCTAssertEqual(authContainer.sharedHint?.sourceApp, "todo")
        XCTAssertEqual(hintStore.readHint()?.uid, "uid-test-1")

        authContainer.signOut()
        XCTAssertNil(authContainer.sharedHint)
        XCTAssertNil(hintStore.readHint())
    }

    @MainActor
    func testNetworkPathChangeResetsConnectionsOnVpnSwitchAndOfflineRecovery() async throws {
        let resetRecorder = RouteResetRecorder()
        let container = TodoAppContainer(
            authStorage: InMemoryAuthStorage(),
            backgroundSyncScheduler: MockBackgroundSyncScheduler(),
            onNetworkRouteChanged: {
                await resetRecorder.increment()
            },
            isXCTest: true
        )

        // Initial baseline path should not trigger connection reset.
        container.handleNetworkPathChange(
            NetworkPathSignature(isSatisfied: true, interfaceSignature: ["wifi:en0"])
        )
        try await Task.sleep(for: .milliseconds(20))
        var count = await resetRecorder.value()
        XCTAssertEqual(count, 0)

        // Switching VPN (stays satisfied, adds utun4) triggers connection reset.
        container.handleNetworkPathChange(
            NetworkPathSignature(isSatisfied: true, interfaceSignature: ["other:utun4", "wifi:en0"])
        )
        try await Task.sleep(for: .milliseconds(20))
        count = await resetRecorder.value()
        XCTAssertEqual(count, 1)

        // Identical path update should not re-trigger.
        container.handleNetworkPathChange(
            NetworkPathSignature(isSatisfied: true, interfaceSignature: ["other:utun4", "wifi:en0"])
        )
        try await Task.sleep(for: .milliseconds(20))
        count = await resetRecorder.value()
        XCTAssertEqual(count, 1)

        // Offline -> online recovery triggers connection reset.
        container.handleNetworkPathChange(
            NetworkPathSignature(isSatisfied: false, interfaceSignature: [])
        )
        container.handleNetworkPathChange(
            NetworkPathSignature(isSatisfied: true, interfaceSignature: ["other:utun4", "wifi:en0"])
        )
        try await Task.sleep(for: .milliseconds(20))
        count = await resetRecorder.value()
        XCTAssertEqual(count, 2)
    }

    private func makeMockOAuthClient(subjectProvider: @escaping @Sendable () -> String) -> OAuthClient {
        OAuthClient(transport: { request in
            let url = request.url!
            let subject = subjectProvider()
            if url.path.hasSuffix("/oauth2/token") {
                let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
                return (Data(#"{"access_token":"acc-1","refresh_token":"ref-1","token_type":"Bearer","expires_in":300}"#.utf8), resp)
            }
            if url.path.hasSuffix("/v1/todos/sync") {
                let resp = HTTPURLResponse(
                    url: url,
                    statusCode: 200,
                    httpVersion: nil,
                    headerFields: ["Yunle-Todo-Subject": subject]
                )!
                return (Data(#"{"records":[],"cursor":"0","hasMore":false}"#.utf8), resp)
            }
            if url.path.hasSuffix("/oauth2/userinfo") {
                let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
                return (Data(#"{"sub":"\#(subject)","name":"测试用户"}"#.utf8), resp)
            }
            throw URLError(.badURL)
        })
    }

    private func makeNoopTodoApiClient() -> MockTodoApiClient {
        MockTodoApiClient(
            onSync: { cursor, _, _, _ in
                SyncPageResponse(records: [], cursor: cursor, hasMore: false)
            },
            onApply: { mutation, _, _ in
                MutationSuccessResponse(
                    record: TodoRecord(
                        id: mutation.id,
                        kind: mutation.kind,
                        version: mutation.version + 1,
                        valueJson: mutation.valueJson,
                        updatedAt: "2026-12-14T00:00:00Z"
                    )
                )
            }
        )
    }

    @MainActor
    private func completeMockLogin(container: TodoAppContainer, switchAccount: Bool = false) async throws {
        let authURL = try XCTUnwrap(container.authManager.beginAuthUrl(switchAccount: switchAccount))
        let components = try XCTUnwrap(URLComponents(url: authURL, resolvingAgainstBaseURL: false))
        let state = try XCTUnwrap(components.queryItems?.first(where: { $0.name == "state" })?.value)
        let callback = URL(string: "fun.yunle.todo:/oauth/callback?code=code-1&state=\(state)&iss=https%3A%2F%2Fauth.yunle.fun%2Fapi%2Fauth")!
        _ = try await container.authManager.completeCallback(url: callback).get()
        try await Task.sleep(for: .milliseconds(30))
    }

    @MainActor
    func testGuestToAuthenticatedPromptsForMigrationAndDoesNotRePromptAfterConfirm() async throws {
        let oauthClient = makeMockOAuthClient { "uid-ios-guest-1" }
        let container = TodoAppContainer(
            authStorage: InMemoryAuthStorage(),
            oauthClient: oauthClient,
            apiClient: makeNoopTodoApiClient(),
            backgroundSyncScheduler: MockBackgroundSyncScheduler(),
            isXCTest: true
        )

        let guestList = try XCTUnwrap(container.repository.createList(title: "离线清单"))
        _ = try XCTUnwrap(container.repository.createTask(title: "离线待办", listId: guestList.id))
        XCTAssertNil(container.pendingGuestMigrationPrompt)

        try await completeMockLogin(container: container)

        let prompt = try XCTUnwrap(container.pendingGuestMigrationPrompt)
        XCTAssertEqual(prompt.uid, "uid-ios-guest-1")
        XCTAssertEqual(prompt.sessionId, container.authSnapshot.sessionId)
        XCTAssertEqual(prompt.listsCount, 1)
        XCTAssertEqual(prompt.tasksCount, 1)

        let outcome = try XCTUnwrap(container.confirmPendingGuestMigration())
        XCTAssertEqual(outcome, GuestMigrationOutcome(listsMigrated: 1, tasksMigrated: 1))
        XCTAssertNil(container.pendingGuestMigrationPrompt)
        XCTAssertEqual(container.repository.localGuestMigratableCount(), 0)
        XCTAssertEqual(container.repository.snapshot.lists.map(\.value.title), ["离线清单"])
        XCTAssertEqual(container.repository.snapshot.tasks.map(\.value.title), ["离线待办"])

        container.signOut()
        try await Task.sleep(for: .milliseconds(20))
        try await completeMockLogin(container: container)
        XCTAssertNil(container.pendingGuestMigrationPrompt)
    }

    @MainActor
    func testColdLaunchReauthSwitchAccountAndSignOutBehaviorForGuestMigrationPrompt() async throws {
        // 1. Authenticated cold launch does not trigger prompt
        let authStorage = try makeAuthenticatedStorage()
        let coldContainer = TodoAppContainer(
            authStorage: authStorage,
            oauthClient: makeMockOAuthClient { "uid-test-2" },
            apiClient: makeNoopTodoApiClient(),
            backgroundSyncScheduler: MockBackgroundSyncScheduler(),
            isXCTest: true
        )
        XCTAssertNil(coldContainer.pendingGuestMigrationPrompt)

        // 2. Guest -> authenticated prompts; signOut clears prompt
        let currentSubject = SubjectBox("uid-switch-1")
        let flowContainer = TodoAppContainer(
            authStorage: InMemoryAuthStorage(),
            oauthClient: makeMockOAuthClient { currentSubject.get() },
            apiClient: makeNoopTodoApiClient(),
            backgroundSyncScheduler: MockBackgroundSyncScheduler(),
            isXCTest: true
        )
        _ = try XCTUnwrap(flowContainer.repository.createTask(title: "切换不弹窗任务"))
        try await completeMockLogin(container: flowContainer)
        XCTAssertNotNil(flowContainer.pendingGuestMigrationPrompt)
        flowContainer.signOut()
        try await Task.sleep(for: .milliseconds(20))
        XCTAssertNil(flowContainer.pendingGuestMigrationPrompt)

        // 3. Account switch (.authenticated -> .authenticated) does not trigger prompt even with unmigrated local data
        try await completeMockLogin(container: flowContainer)
        XCTAssertNotNil(flowContainer.pendingGuestMigrationPrompt)
        flowContainer.dismissPendingGuestMigrationPrompt()
        XCTAssertGreaterThan(flowContainer.repository.localGuestMigratableCount(), 0)

        currentSubject.set("uid-switch-2")
        try await completeMockLogin(container: flowContainer, switchAccount: true)
        XCTAssertEqual(flowContainer.authSnapshot.uid, "uid-switch-2")
        XCTAssertNil(flowContainer.pendingGuestMigrationPrompt)
        XCTAssertGreaterThan(flowContainer.repository.localGuestMigratableCount(), 0)

        // 4. Reauth (.reauthRequired -> .authenticated) does not trigger prompt even with unmigrated local data
        flowContainer.authManager.markReauthRequired(
            errorMessage: "过期",
            expectedUid: flowContainer.authSnapshot.uid,
            expectedSessionId: flowContainer.authSnapshot.sessionId
        )
        try await Task.sleep(for: .milliseconds(20))
        XCTAssertEqual(flowContainer.authSnapshot.status, .reauthRequired)
        try await completeMockLogin(container: flowContainer)
        XCTAssertEqual(flowContainer.authSnapshot.status, .authenticated)
        XCTAssertNil(flowContainer.pendingGuestMigrationPrompt)
    }

    @MainActor
    func testAddShortcutsAndWidgetRoutesPreserveOpenDraft() throws {
        let container = TodoAppContainer(
            authStorage: InMemoryAuthStorage(),
            oauthClient: makeMockOAuthClient { "uid-shortcuts" },
            apiClient: makeNoopTodoApiClient(),
            backgroundSyncScheduler: MockBackgroundSyncScheduler(),
            isXCTest: true
        )
        let items = try XCTUnwrap(Bundle.main.infoDictionary?["UIApplicationShortcutItems"] as? [[String: String]])
        XCTAssertEqual(items.compactMap { $0["UIApplicationShortcutItemType"] }, ["smart-add", "quick-add"])
        let types = try XCTUnwrap(Bundle.main.infoDictionary?["CFBundleURLTypes"] as? [[String: Any]])
        XCTAssertTrue(types.contains { ($0["CFBundleURLSchemes"] as? [String])?.contains(TodoConfig.widgetScheme) == true })

        XCTAssertFalse(container.openAddShortcut("unknown"))
        container.handleIncomingURL(try XCTUnwrap(URL(string: "\(TodoConfig.widgetScheme)://smart-add")))
        XCTAssertTrue(container.isSmartAddPresented)
        XCTAssertFalse(container.openAddShortcut("quick-add"))
        XCTAssertFalse(container.isQuickAddPresented)
        container.isSmartAddPresented = false
        container.handleIncomingURL(try XCTUnwrap(URL(string: "\(TodoConfig.widgetScheme)://quick-add")))
        XCTAssertTrue(container.isQuickAddPresented)
        XCTAssertFalse(container.openAddShortcut("smart-add"))
        XCTAssertFalse(container.isSmartAddPresented)
    }

    @MainActor
    func testSmartAddSavedNoticeMatchesActiveUidAndClearsOnAuthSwitch() async throws {
        let container = TodoAppContainer(
            authStorage: InMemoryAuthStorage(),
            oauthClient: makeMockOAuthClient { "uid-smart-notice-1" },
            apiClient: makeNoopTodoApiClient(),
            backgroundSyncScheduler: MockBackgroundSyncScheduler(),
            isXCTest: true
        )

        container.notifySmartAddSaved(count: 0, hasDatedTask: false, uid: TodoConfig.localUid)
        XCTAssertNil(container.smartAddSavedNotice)

        container.notifySmartAddSaved(count: 2, hasDatedTask: true, uid: "mismatched-uid")
        XCTAssertNil(container.smartAddSavedNotice)

        container.notifySmartAddSaved(count: 2, hasDatedTask: true, uid: TodoConfig.localUid)
        let localNotice = try XCTUnwrap(container.smartAddSavedNotice)
        XCTAssertEqual(localNotice.count, 2)
        XCTAssertTrue(localNotice.hasDatedTask)
        XCTAssertEqual(localNotice.uid, TodoConfig.localUid)

        try await completeMockLogin(container: container)
        XCTAssertNil(container.smartAddSavedNotice)

        let authedUid = try XCTUnwrap(container.authSnapshot.uid)
        container.notifySmartAddSaved(count: 3, hasDatedTask: false, uid: authedUid)
        let authedNotice = try XCTUnwrap(container.smartAddSavedNotice)
        XCTAssertEqual(authedNotice.count, 3)
        XCTAssertFalse(authedNotice.hasDatedTask)
        XCTAssertEqual(authedNotice.uid, authedUid)

        container.signOut()
        try await Task.sleep(for: .milliseconds(20))
        XCTAssertNil(container.smartAddSavedNotice)
    }

    @MainActor
    func testForegroundSyncCoalescesInFlightAndAppliesShortCooldown() async throws {
        let clock = MutableClock(Date(timeIntervalSince1970: 1_700_000_000))
        let syncGate = SyncGate()

        let apiClient = MockTodoApiClient(
            onSync: { cursor, _, _, _ in
                await syncGate.enter()
                if await syncGate.shouldFail() {
                    throw URLError(.notConnectedToInternet)
                }
                return SyncPageResponse(records: [], cursor: cursor, hasMore: false)
            },
            onApply: { mutation, _, _ in
                MutationSuccessResponse(
                    record: TodoRecord(
                        id: mutation.id,
                        kind: mutation.kind,
                        version: mutation.version + 1,
                        valueJson: mutation.valueJson,
                        updatedAt: "2026-12-22T00:00:00Z"
                    )
                )
            }
        )

        // 1. Guest container never schedules foreground sync.
        let guestContainer = TodoAppContainer(
            authStorage: InMemoryAuthStorage(),
            apiClient: apiClient,
            backgroundSyncScheduler: MockBackgroundSyncScheduler(),
            isXCTest: true,
            nowProvider: { clock.get() }
        )
        XCTAssertFalse(guestContainer.shouldScheduleForegroundSync())

        // 2. Authenticated container before any sync should schedule foreground sync.
        let authStorage = try makeAuthenticatedStorage()
        let container = TodoAppContainer(
            authStorage: authStorage,
            apiClient: apiClient,
            backgroundSyncScheduler: MockBackgroundSyncScheduler(),
            isXCTest: true,
            nowProvider: { clock.get() }
        )
        XCTAssertTrue(container.shouldScheduleForegroundSync())

        // 3. While syncNow() is in-flight, shouldScheduleForegroundSync() returns false.
        await syncGate.armPause()
        let inFlight = Task { @MainActor in
            await container.syncNow()
        }
        await syncGate.waitUntilEntered()
        XCTAssertTrue(container.repository.syncState.isSyncing)
        XCTAssertFalse(container.shouldScheduleForegroundSync())
        await syncGate.resume()
        await inFlight.value
        XCTAssertFalse(container.repository.syncState.isSyncing)

        // 4. Immediately after success, cooldown suppresses foreground sync until elapsed >= cooldown.
        XCTAssertFalse(container.shouldScheduleForegroundSync())
        clock.advance(by: 1)
        XCTAssertFalse(container.shouldScheduleForegroundSync())
        clock.advance(by: TodoAppContainer.foregroundSyncCooldownSeconds)
        XCTAssertTrue(container.shouldScheduleForegroundSync())

        // Re-sync to re-enter cooldown, then test pending local mutations bypass cooldown.
        await container.syncNow()
        XCTAssertFalse(container.shouldScheduleForegroundSync())

        // 5. Pending local task bypasses cooldown.
        _ = try XCTUnwrap(container.repository.createTask(title: "本地新建待同步"))
        XCTAssertGreaterThan(container.repository.snapshot.pendingMutationCount, 0)
        XCTAssertTrue(container.shouldScheduleForegroundSync())

        // 6. Failed sync (lastError != nil) returns true even within cooldown.
        await syncGate.setShouldFail(true)
        await container.syncNow()
        XCTAssertNotNil(container.repository.syncState.lastError)
        XCTAssertTrue(container.shouldScheduleForegroundSync())

        // 7. signOut() clears cooldown and returns false while guest.
        container.signOut()
        try await Task.sleep(for: .milliseconds(20))
        XCTAssertFalse(container.shouldScheduleForegroundSync())
    }
}

nonisolated private final class MutableClock: @unchecked Sendable {
    private let lock = NSLock()
    private var current: Date

    init(_ initial: Date) {
        self.current = initial
    }

    func get() -> Date {
        lock.lock()
        defer { lock.unlock() }
        return current
    }

    func advance(by seconds: TimeInterval) {
        lock.lock()
        current = current.addingTimeInterval(seconds)
        lock.unlock()
    }
}

private actor SyncGate {
    private var pauseArmed = false
    private var fail = false
    private var enteredContinuation: CheckedContinuation<Void, Never>?
    private var pauseContinuation: CheckedContinuation<Void, Never>?
    private var hasEntered = false

    func armPause() {
        pauseArmed = true
        hasEntered = false
    }

    func setShouldFail(_ value: Bool) {
        fail = value
    }

    func shouldFail() -> Bool {
        fail
    }

    func enter() async {
        guard pauseArmed else { return }
        pauseArmed = false
        hasEntered = true
        enteredContinuation?.resume()
        enteredContinuation = nil
        await withCheckedContinuation { continuation in
            pauseContinuation = continuation
        }
    }

    func waitUntilEntered() async {
        if hasEntered { return }
        await withCheckedContinuation { continuation in
            enteredContinuation = continuation
        }
    }

    func resume() {
        pauseContinuation?.resume()
        pauseContinuation = nil
    }
}

nonisolated private final class SubjectBox: @unchecked Sendable {
    private let lock = NSLock()
    private var value: String

    init(_ initial: String) {
        self.value = initial
    }

    func get() -> String {
        lock.lock()
        defer { lock.unlock() }
        return value
    }

    func set(_ newValue: String) {
        lock.lock()
        value = newValue
        lock.unlock()
    }
}

private actor RouteResetRecorder {
    private var count = 0
    func increment() { count += 1 }
    func value() -> Int { count }
}

extension TodoAppContainerTests {
    @MainActor
    func testIOSBackgroundExecutionProtectorIsIdempotentAndIsolated() {
        var nextRaw = 10
        var expirations: [Int: @Sendable () -> Void] = [:]
        var endedIds: [Int] = []

        let protector = IOSBackgroundExecutionProtector(
            beginTask: { _, expiration in
                let raw = nextRaw
                nextRaw += 1
                if raw == 10 {
                    return .invalid
                }
                expirations[raw] = expiration
                return UIBackgroundTaskIdentifier(rawValue: raw)
            },
            endTask: { identifier in
                endedIds.append(identifier.rawValue)
            }
        ).makeProtector()

        // .invalid task never calls endTask.
        let endInvalid = protector("invalid")
        endInvalid()
        XCTAssertTrue(endedIds.isEmpty)

        // Two overlapping assertions are isolated: expiring #11 never ends #12.
        let endFirst = protector("first")
        let endSecond = protector("second")
        expirations[11]?()
        endFirst() // Duplicate end after expiration is ignored.
        XCTAssertEqual(endedIds, [11])

        endSecond()
        expirations[12]?() // Expiration after completion is ignored.
        XCTAssertEqual(endedIds, [11, 12])
    }
}
