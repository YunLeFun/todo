import BackgroundTasks
import Foundation
import XCTest
import class YunleAuth.InMemorySharedAccountHintStorage
import struct YunleAuth.YunleSharedAccountHint
@testable import YunleTodo

nonisolated final class TodoAppContainerTests: XCTestCase {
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
}

private actor RouteResetRecorder {
    private var count = 0
    func increment() { count += 1 }
    func value() -> Int { count }
}
