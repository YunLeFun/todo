import AuthenticationServices
#if os(iOS)
import BackgroundTasks
#else
protocol BackgroundSyncScheduling: AnyObject {}
#endif
#if os(macOS)
import AppKit
#endif
import Foundation
import Network
import Observation
import SwiftUI
import YunleAuth
#if os(iOS) && canImport(WidgetKit)
import WidgetKit
#endif

nonisolated struct NetworkPathSignature: Equatable, Sendable {
    let isSatisfied: Bool
    let interfaceSignature: [String]
    let isExpensive: Bool
    let isConstrained: Bool

    init(
        isSatisfied: Bool,
        interfaceSignature: [String],
        isExpensive: Bool = false,
        isConstrained: Bool = false
    ) {
        self.isSatisfied = isSatisfied
        self.interfaceSignature = interfaceSignature
        self.isExpensive = isExpensive
        self.isConstrained = isConstrained
    }

    init(path: NWPath) {
        self.isSatisfied = (path.status == .satisfied)
        self.interfaceSignature = path.availableInterfaces
            .map { "\(Self.interfaceTypeLabel($0.type)):\($0.name)" }
            .sorted()
        self.isExpensive = path.isExpensive
        self.isConstrained = path.isConstrained
    }

    private static func interfaceTypeLabel(_ type: NWInterface.InterfaceType) -> String {
        switch type {
        case .wifi: "wifi"
        case .cellular: "cellular"
        case .wiredEthernet: "wired"
        case .loopback: "loopback"
        case .other: "other"
        @unknown default: "unknown"
        }
    }
}

nonisolated struct GuestMigrationPrompt: Equatable, Identifiable, Sendable {
    let uid: String
    let sessionId: String?
    let listsCount: Int
    let tasksCount: Int

    var id: String { "\(uid)|\(sessionId ?? "")" }

    var formattedSummary: String {
        switch (listsCount > 0, tasksCount > 0) {
        case (true, true):
            return "\(listsCount) 个清单和 \(tasksCount) 条待办"
        case (false, true):
            return "\(tasksCount) 条待办"
        case (true, false):
            return "\(listsCount) 个清单"
        case (false, false):
            return "离线数据"
        }
    }

    var alertMessage: String {
        "检测到本机离线模式中有 \(formattedSummary)（自动去重）。是否合并并同步到当前账号？选择暂不导入也会安全保留在本机，后续可随时在「设置」中导入。"
    }
}

nonisolated struct SmartAddSavedNotice: Equatable, Identifiable, Sendable {
    let id: UUID
    let count: Int
    let hasDatedTask: Bool
    let uid: String

    init(id: UUID = UUID(), count: Int, hasDatedTask: Bool, uid: String) {
        self.id = id
        self.count = count
        self.hasDatedTask = hasDatedTask
        self.uid = uid
    }
}

@MainActor
@Observable
final class TodoAppContainer {
    #if os(iOS)
    private let backgroundSyncScheduler: BackgroundSyncScheduling
    private let enableBackgroundSync: Bool
    #endif
    private let isXCTest: Bool
    private let autoSyncEnabled: Bool
    private let foregroundActivationDebounce: Duration
    private let foregroundActivationSleep: @Sendable (Duration) async throws -> Void
    private let backgroundExecutionProtector: BackgroundExecutionProtector?
    private let macBadgeSnapshotURL: URL?
    @ObservationIgnored private var launchSnapshot: (revision: SqliteTodoLocalStore.Revision, auth: AuthSnapshot, day: String)?
    private let sharedHintStore: any YunleSharedAccountHintStorage
    private let onNetworkRouteChanged: @Sendable () async -> Void

    private(set) var localStore: SqliteTodoLocalStore?
    private(set) var authManager: TodoAuthManager
    private(set) var apiClient: URLSessionTodoApiClient?
    private(set) var syncEngine: TodoSyncEngine?
    let notificationScheduler = TodoNotificationScheduler()
    #if os(iOS)
    let calendarSync = TodoCalendarSync()
    #endif
    private(set) var repository: TodoRepository
    private(set) var sharedListsStore: SharedListsStore
    private(set) var attachmentManager: TodoAttachmentManager
    private(set) var microsoftSyncStore: MicrosoftTodoSyncStore
    private let webAuthPresenter: WebAuthSessionPresenter

    private(set) var storageUnavailableError: String?
    private(set) var authSnapshot: AuthSnapshot
    private(set) var sharedHint: YunleSharedAccountHint?
    private(set) var entitlements: TodoEntitlementsSnapshot?
    private(set) var isLoadingEntitlements: Bool = false
    private(set) var pendingGuestMigrationPrompt: GuestMigrationPrompt?
    private(set) var pendingLoginURL: URL? = nil
    var smartAddSavedNotice: SmartAddSavedNotice?
    struct SharedTaskLink: Equatable {
        let id = UUID()
        let listId: String
        let taskId: String

        init?(_ query: [String: String]) {
            guard query["scope"] == "shared", query["view"] == nil,
                  let list = UUID(uuidString: query["listId"] ?? ""),
                  let task = UUID(uuidString: query["taskId"] ?? "") else { return nil }
            listId = list.uuidString.lowercased()
            taskId = task.uuidString.lowercased()
        }
    }

    var sharedLinkError: String?
    var pendingSharedTaskLink: SharedTaskLink?
    private var sharedLinkRequest: UUID?
    var pendingDeepLinkTaskId: String?
    var pendingSharedInviteInput: String?
    var isQuickAddPresented: Bool = false
    var isAccountSheetPresented: Bool = false
    var requestedFilterKey: String?

    static let foregroundSyncCooldownSeconds: TimeInterval = 3

    private var syncTask: Task<Void, Never>?
    private var activeSyncTaskId: UUID?
    private var syncTaskIsDebounced: Bool = false
    private var foregroundActivationTask: Task<Void, Never>?
    private var hasConsumedInitialActivation = false
    private var startupSyncScheduledAt: Date?
    private var isTerminating = false
    var hasPendingForegroundActivation: Bool { foregroundActivationTask != nil }
    private var lastAutoSyncFinishedAt: Date?
    private let nowProvider: () -> Date
    private var authObserverId: UUID?
    private var lastAppliedAuthKey: (status: AuthStatus, uid: String?, sessionId: String?)?
    private var activeLoginAttemptId: UUID? = nil
    private var activeLoginState: String? = nil
    private var pathMonitor: NWPathMonitor?
    var isOffline: Bool { lastNetworkPath?.isSatisfied == false }
    private var lastNetworkPath: NetworkPathSignature?

    init(
        authStorage: AuthSessionStorage? = nil,
        oauthClient: OAuthClient = OAuthClient(),
        apiClient overrideApiClient: (any TodoApiClientProtocol)? = nil,
        sharedHintStore: (any YunleSharedAccountHintStorage)? = nil,
        webAuthPresenter: WebAuthSessionPresenter = WebAuthSessionPresenter(),
        backgroundSyncScheduler: BackgroundSyncScheduling? = nil,
        onNetworkRouteChanged: (@Sendable () async -> Void)? = nil,
        isXCTest: Bool = TodoConfig.isRunningUnderXCTest,
        enableAutomaticNetworkSync: Bool? = nil,
        foregroundActivationDebounce: Duration = .milliseconds(400),
        foregroundActivationSleep: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) },
        backgroundExecutionProtector: BackgroundExecutionProtector? = nil,
        macBadgeSnapshotURL: URL? = nil,
        nowProvider: @escaping () -> Date = Date.init
    ) {
        self.nowProvider = nowProvider
        self.webAuthPresenter = webAuthPresenter
        let resolvedAuthStorage: AuthSessionStorage = authStorage ?? (isXCTest ? InMemoryAuthStorage() : KeychainAuthStorage())
        let resolvedSharedHintStore: any YunleSharedAccountHintStorage = sharedHintStore ?? ((authStorage == nil && !isXCTest && SyncServer.active == nil) ? KeychainSharedAccountHintStore() : InMemorySharedAccountHintStorage())
        self.sharedHintStore = resolvedSharedHintStore
        #if os(iOS)
        let resolvedBackgroundScheduler: BackgroundSyncScheduling = backgroundSyncScheduler ?? SystemBackgroundSyncScheduler.shared
        self.backgroundSyncScheduler = resolvedBackgroundScheduler
        self.enableBackgroundSync = (backgroundSyncScheduler != nil) || !isXCTest
        #endif
        self.isXCTest = isXCTest
        self.autoSyncEnabled = enableAutomaticNetworkSync ?? !isXCTest
        self.foregroundActivationDebounce = foregroundActivationDebounce
        self.foregroundActivationSleep = foregroundActivationSleep
        self.backgroundExecutionProtector = backgroundExecutionProtector
        self.macBadgeSnapshotURL = macBadgeSnapshotURL
        if let onNetworkRouteChanged {
            self.onNetworkRouteChanged = onNetworkRouteChanged
        } else if isXCTest {
            self.onNetworkRouteChanged = { @Sendable in }
        } else {
            self.onNetworkRouteChanged = { @Sendable in
                await SharedHttpSession.resetConnections()
            }
        }
        let authManager = TodoAuthManager(
            storage: resolvedAuthStorage,
            oauthClient: oauthClient,
            backgroundExecutionProtector: backgroundExecutionProtector
        )
        self.authManager = authManager
        let initialAuth = authManager.snapshot
        self.authSnapshot = initialAuth
        // Guest and authenticated sessions read or publish their hint in syncSharedHint.
        self.sharedHint = initialAuth.status == .reauthRequired ? resolvedSharedHintStore.readHint() : nil

        let initResult = Self.openDurableStore(
            authManager: authManager,
            overrideApiClient: overrideApiClient,
            isXCTest: isXCTest
        )
        self.localStore = initResult.store
        self.apiClient = initResult.apiClient
        self.syncEngine = initResult.engine
        self.storageUnavailableError = initResult.error
        if isXCTest {
            self.sharedListsStore = SharedListsStore(
                apiClient: URLSessionSharedListApiClient(tokenProvider: { _, _, _ in nil })
            )
            self.attachmentManager = TodoAttachmentManager(
                api: URLSessionTodoAttachmentApi(tokenProvider: { _, _, _ in nil })
            )
            self.microsoftSyncStore = MicrosoftTodoSyncStore(
                api: URLSessionMicrosoftTodoSyncApi(tokenProvider: { _, _, _ in nil })
            )
        } else {
            let sharedTokenProvider: @Sendable (_ forceRefresh: Bool, _ expectedUid: String?, _ expectedSessionId: String?) async throws -> String? = { [weak authManager] forceRefresh, expectedUid, expectedSessionId in
                try await authManager?.getAccessToken(
                    forceRefresh: forceRefresh,
                    expectedUid: expectedUid,
                    expectedSessionId: expectedSessionId
                )
            }
            self.sharedListsStore = SharedListsStore(
                apiClient: URLSessionSharedListApiClient(tokenProvider: sharedTokenProvider)
            )
            self.attachmentManager = TodoAttachmentManager(
                api: URLSessionTodoAttachmentApi(tokenProvider: sharedTokenProvider)
            )
            self.microsoftSyncStore = MicrosoftTodoSyncStore(
                api: URLSessionMicrosoftTodoSyncApi(tokenProvider: sharedTokenProvider)
            )
        }

        let isolatedDefaults: UserDefaults? = isXCTest
            ? UserDefaults(suiteName: "fun.yunle.todo.xctest.\(UUID().uuidString)")
            : nil

        var syncHandler: (@MainActor () -> Void)?
        var notifyReconcileHandler: (@MainActor () -> Void)?

        if let store = initResult.store, let engine = initResult.engine {
            // Sample before the first read so a write during initialization also invalidates it.
            if let revision = store.revision() {
                launchSnapshot = (revision, initialAuth, TodoDateUtils.todayKey(today: nowProvider()))
            }
            self.repository = TodoRepository(
                localStore: store,
                syncEngine: engine,
                activeUidDefaults: isolatedDefaults,
                waitForSession: true,
                onDataChanged: {
                    #if os(iOS) && canImport(WidgetKit)
                    if !isXCTest { WidgetCenter.shared.reloadAllTimelines() }
                    #endif
                    notifyReconcileHandler?()
                },
                onSyncRequested: {
                    syncHandler?()
                },
                onReauthRequired: { [weak authManager] message, uid, sessionId in
                    authManager?.markReauthRequired(
                        errorMessage: message,
                        expectedUid: uid,
                        expectedSessionId: sessionId
                    )
                }
            )
        } else {
            let noopStore = InMemoryFallbackTodoStore()
            let noopApi = URLSessionTodoApiClient(tokenProvider: { _, _, _ in nil })
            self.repository = TodoRepository(
                localStore: noopStore,
                syncEngine: TodoSyncEngine(localStore: noopStore, apiClient: noopApi),
                activeUidDefaults: isolatedDefaults,
                waitForSession: true,
                onDataChanged: {},
                onSyncRequested: {}
            )
        }

        _ = TodoFeedbackPreferences.soundDefaults
        repository.onTaskCompleted = { TodoFeedbackEngine.shared.playTaskCompleted() }
        repository.onStepCompleted = { TodoFeedbackEngine.shared.playSubtaskCompleted() }
        sharedListsStore.onTaskCompleted = { TodoFeedbackEngine.shared.playTaskCompleted() }
        syncHandler = { [weak self] in
            self?.scheduleSync(debounced: true)
        }
        notificationScheduler.activeUidProvider = { [weak self] in
            self?.repository.activeUid ?? TodoConfig.localUid
        }
        notificationScheduler.onOpenTask = { [weak self] taskId in
            self?.pendingDeepLinkTaskId = taskId
        }
        notificationScheduler.onCompleteTask = { [weak self] taskId, uid in
            guard let self else { return }
            if let uid, uid != self.repository.activeUid {
                return
            }
            _ = self.repository.setTaskStatus(taskId: taskId, status: .completed)
            await self.reconcileLocalRemindersAsync()
        }
        notificationScheduler.onSnoozeTask = { [weak self] taskId, reminderId, uid in
            guard let self else { return }
            if let uid, uid != self.repository.activeUid {
                return
            }
            let snoozeDate = Date().addingTimeInterval(15 * 60)
            _ = self.repository.snoozeTaskReminder(taskId: taskId, reminderId: reminderId, snoozeUntil: snoozeDate)
            await self.reconcileLocalRemindersAsync()
        }
        if !isXCTest {
            notificationScheduler.configure()
        }

        #if os(iOS)
        if enableBackgroundSync {
            registerBackgroundSync()
        }
        #endif

        applyAuthSnapshotToRepository(initialAuth)
        syncSharedHint(for: initialAuth)

        // Applying the initial session already reconciled the first snapshot.
        notifyReconcileHandler = { [weak self] in
            self?.reconcileLocalReminders()
            #if os(macOS)
            self?.publishMacBadgeSnapshot()
            #endif
        }

        self.authObserverId = authManager.observeSnapshot { [weak self] snapshot in
            Task { @MainActor [weak self] in
                // observeSnapshot immediately replays the current session on registration.
                guard let self, self.authSnapshot != snapshot else { return }
                if self.authSnapshot.uid != snapshot.uid || self.authSnapshot.sessionId != snapshot.sessionId || snapshot.status != .authenticated {
                    self.pendingSharedTaskLink = nil
                    self.sharedLinkRequest = nil
                }
                self.authSnapshot = snapshot
                self.applyAuthSnapshotToRepository(snapshot)
                self.syncSharedHint(for: snapshot)
            }
        }

        if !isXCTest {
            startNetworkMonitor()
            startExternalStoreObserver()
        }
    }

    deinit {
        CFNotificationCenterRemoveEveryObserver(
            CFNotificationCenterGetDarwinNotifyCenter(),
            Unmanaged.passUnretained(self).toOpaque()
        )
    }

    func retryOpenStorage() {
        launchSnapshot = nil
        let isXCTest = TodoConfig.isRunningUnderXCTest
        let reopened = Self.openDurableStore(authManager: authManager, isXCTest: isXCTest)
        self.localStore = reopened.store
        self.apiClient = reopened.apiClient
        self.syncEngine = reopened.engine
        self.storageUnavailableError = reopened.error
        guard let store = reopened.store, let engine = reopened.engine else { return }

        self.repository = TodoRepository(
            localStore: store,
            syncEngine: engine,
            waitForSession: true,
            onDataChanged: { [weak self] in
                #if os(iOS) && canImport(WidgetKit)
                WidgetCenter.shared.reloadAllTimelines()
                #endif
                self?.reconcileLocalReminders()
                #if os(macOS)
                self?.publishMacBadgeSnapshot()
                #endif
            },
            onSyncRequested: { [weak self] in
                self?.scheduleSync(debounced: true)
            },
            onReauthRequired: { [weak authManager] message, uid, sessionId in
                authManager?.markReauthRequired(
                    errorMessage: message,
                    expectedUid: uid,
                    expectedSessionId: sessionId
                )
            }
        )
        _ = TodoFeedbackPreferences.soundDefaults
        repository.onTaskCompleted = { TodoFeedbackEngine.shared.playTaskCompleted() }
        repository.onStepCompleted = { TodoFeedbackEngine.shared.playSubtaskCompleted() }
        lastAppliedAuthKey = nil
        applyAuthSnapshotToRepository(authSnapshot)
    }

    private static func openDurableStore(
        authManager: TodoAuthManager,
        overrideApiClient: (any TodoApiClientProtocol)? = nil,
        isXCTest: Bool = TodoConfig.isRunningUnderXCTest
    ) -> (store: SqliteTodoLocalStore?, engine: TodoSyncEngine?, apiClient: URLSessionTodoApiClient?, error: String?) {
        do {
            let store: SqliteTodoLocalStore
            let defaultApiClient: URLSessionTodoApiClient?
            if isXCTest {
                let tempURL = FileManager.default.temporaryDirectory
                    .appendingPathComponent("yunle-todo-xctest-host-\(UUID().uuidString).sqlite")
                store = try SqliteTodoLocalStore(databaseURL: tempURL)
                defaultApiClient = overrideApiClient as? URLSessionTodoApiClient
                    ?? (overrideApiClient == nil ? URLSessionTodoApiClient(tokenProvider: { _, _, _ in nil }) : nil)
            } else {
                #if os(iOS)
                let requireAppGroup = true
                #else
                let requireAppGroup = false
                #endif
                store = try SqliteTodoLocalStore.openShared(requireAppGroup: requireAppGroup)
                defaultApiClient = overrideApiClient as? URLSessionTodoApiClient
                    ?? (overrideApiClient == nil ? URLSessionTodoApiClient(tokenProvider: { [weak authManager] forceRefresh, expectedUid, expectedSessionId in
                        try await authManager?.getAccessToken(
                            forceRefresh: forceRefresh,
                            expectedUid: expectedUid,
                            expectedSessionId: expectedSessionId
                        )
                    }) : nil)
            }
            let syncApiClient: any TodoApiClientProtocol = overrideApiClient ?? defaultApiClient!
            let engine = TodoSyncEngine(localStore: store, apiClient: syncApiClient)
            return (store, engine, defaultApiClient, nil)
        } catch {
            let msg = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            return (nil, nil, nil, msg)
        }
    }

    private func applyAuthSnapshotToRepository(_ snapshot: AuthSnapshot) {
        let nextKey: (status: AuthStatus, uid: String?, sessionId: String?) = (snapshot.status, snapshot.uid, snapshot.sessionId)
        if let last = lastAppliedAuthKey,
           last.status == nextKey.status && last.uid == nextKey.uid && last.sessionId == nextKey.sessionId
        {
            // Token refresh re-emits `.authenticated` for the same `(uid, sessionId)`; do not cancel in-flight sync.
            if snapshot.status == .authenticated, let uid = snapshot.uid, !uid.isEmpty {
                sharedListsStore.setSession(
                    uid: uid,
                    sessionId: snapshot.sessionId,
                    displayName: snapshot.displayName,
                    avatarUrl: snapshot.avatarUrl
                )
                if autoSyncEnabled && !isTerminating {
                    Task { [weak self] in
                        guard let self, !self.isTerminating else { return }
                        await self.sharedListsStore.syncProfileIfNeeded(
                            displayName: snapshot.displayName,
                            avatarUrl: snapshot.avatarUrl
                        )
                    }
                }
            }
            return
        }
        let previousStatus = lastAppliedAuthKey?.status
        lastAppliedAuthKey = nextKey
        cancelScheduledSync()
        lastAutoSyncFinishedAt = nil
        pendingGuestMigrationPrompt = nil
        smartAddSavedNotice = nil
        notificationScheduler.invalidatePendingPasses()
        entitlements = nil

        switch snapshot.status {
        case .authenticated:
            if let uid = snapshot.uid, !uid.isEmpty {
                repository.setActiveSession(uid: uid, sessionId: snapshot.sessionId)
                if previousStatus == .guest {
                    let listsCount = repository.localGuestListCount()
                    let tasksCount = repository.localGuestTaskCount()
                    if listsCount + tasksCount > 0 {
                        pendingGuestMigrationPrompt = GuestMigrationPrompt(
                            uid: uid,
                            sessionId: snapshot.sessionId,
                            listsCount: listsCount,
                            tasksCount: tasksCount
                        )
                    }
                }
                sharedListsStore.setSession(
                    uid: uid,
                    sessionId: snapshot.sessionId,
                    displayName: snapshot.displayName,
                    avatarUrl: snapshot.avatarUrl
                )
                attachmentManager.setSession(uid: uid, sessionId: snapshot.sessionId)
                microsoftSyncStore.setSession(uid: uid, sessionId: snapshot.sessionId)
                if autoSyncEnabled && !isTerminating {
                    startupSyncScheduledAt = nowProvider()
                    Task { [weak self] in
                        guard let self, !self.isTerminating else { return }
                        await self.sharedListsStore.syncProfileIfNeeded(
                            displayName: snapshot.displayName,
                            avatarUrl: snapshot.avatarUrl
                        )
                        guard !self.isTerminating else { return }
                        _ = await self.sharedListsStore.refreshInventory()
                    }
                    scheduleSync(debounced: false)
                    Task { [weak self, weak authManager] in
                        guard let self, !self.isTerminating else { return }
                        await authManager?.refreshProfileIfNeeded()
                    }
                }
                scheduleBackgroundSync()
            } else {
                repository.setActiveSession(uid: TodoConfig.localUid, sessionId: nil)
                sharedListsStore.reset()
                attachmentManager.reset()
                microsoftSyncStore.reset()
            }
        case .reauthRequired:
            sharedListsStore.reset()
            attachmentManager.reset()
            microsoftSyncStore.reset()
            if let uid = snapshot.uid, !uid.isEmpty {
                repository.setActiveSession(uid: uid, sessionId: snapshot.sessionId)
            } else {
                repository.setUnresolvedSession()
            }
        case .guest:
            sharedListsStore.reset()
            attachmentManager.reset()
            microsoftSyncStore.reset()
            repository.setActiveSession(uid: TodoConfig.localUid, sessionId: nil)
        }
        reconcileLocalReminders()
        #if os(macOS)
        publishMacBadgeSnapshot()
        #endif
    }

    private func refreshOnActivation() {
        if let launch = launchSnapshot {
            launchSnapshot = nil
            if launch.auth == authSnapshot, repository.lastActionError == nil,
               launch.day == TodoDateUtils.todayKey(today: nowProvider()),
               launch.revision == localStore?.revision() {
                return
            }
        }
        // Applying the launch session already notified widgets and reconciled reminders.
        repository.refreshSnapshot(notifyWidgets: true)
    }

    func onBecomeActive() {
        if authSnapshot.status == .reauthRequired && authSnapshot.uid == nil {
            authManager.reloadSessionFromStorage()
        }
        guard storageUnavailableError == nil else { return }
        refreshOnActivation()
        let isFirstActivation = !hasConsumedInitialActivation
        hasConsumedInitialActivation = true
        guard autoSyncEnabled, !isTerminating, authSnapshot.status == .authenticated else {
            return
        }
        if isFirstActivation && lastAppliedAuthKey?.status == .authenticated {
            let now = nowProvider()
            let startupIsRecent = startupSyncScheduledAt.map {
                let elapsed = now.timeIntervalSince($0)
                return elapsed >= 0 && elapsed < Self.foregroundSyncCooldownSeconds
            } ?? false
            let syncIsActive = repository.syncState.isSyncing || activeSyncTaskId != nil
            let recentlySynced = lastAutoSyncFinishedAt.map {
                let elapsed = now.timeIntervalSince($0)
                return elapsed >= 0 && elapsed < Self.foregroundSyncCooldownSeconds
            } ?? false
            let needsRetry = repository.syncState.lastError != nil
                || repository.snapshot.pendingMutationCount > 0
                || repository.snapshot.groupPreferences.sidebarToken != nil
            if !needsRetry && (syncIsActive || recentlySynced || startupIsRecent) {
                return
            }
        }
        let capturedUid = authSnapshot.uid
        let capturedSessionId = authSnapshot.sessionId
        let debounce = foregroundActivationDebounce
        let sleepFn = foregroundActivationSleep
        foregroundActivationTask?.cancel()
        foregroundActivationTask = Task { @MainActor [weak self] in
            if debounce > .zero {
                do {
                    try await sleepFn(debounce)
                } catch {
                    return
                }
            }
            guard !Task.isCancelled,
                  let self,
                  !self.isTerminating,
                  self.authSnapshot.status == .authenticated,
                  self.authSnapshot.uid == capturedUid,
                  self.authSnapshot.sessionId == capturedSessionId
            else {
                return
            }
            self.foregroundActivationTask = nil
            if self.shouldScheduleForegroundSync() {
                self.scheduleSync(debounced: false)
            }
            Task { [weak self] in
                guard let self, !self.isTerminating else { return }
                await self.sharedListsStore.refreshInventory()
            }
            Task { [weak self, weak authManager = self.authManager] in
                guard let self, !self.isTerminating else { return }
                await authManager?.refreshProfileIfNeeded()
            }
        }
    }

    func onWillResignActive() {
        foregroundActivationTask?.cancel()
        foregroundActivationTask = nil
    }

    func prepareForTermination() {
        isTerminating = true
        foregroundActivationTask?.cancel()
        foregroundActivationTask = nil
        cancelScheduledSync()
    }

    func onEnterBackground() {
        onWillResignActive()
        scheduleBackgroundSync()
        #if os(iOS)
        guard !isXCTest else { return }
        let capture = authManager.captureInFlightWorkNonblocking()
        guard capture.hasWork else { return }
        let endProtection = backgroundExecutionProtector?("FinishAuthRefreshOnBackground")
        let manager = authManager
        Task.detached(priority: .userInitiated) {
            _ = await manager.drainAfterTerminationCapture(capture, timeout: .seconds(10))
            endProtection?()
        }
        #endif
    }

    func reconcileLocalReminders() {
        guard storageUnavailableError == nil else { return }
        Task { @MainActor [weak self] in
            await self?.reconcileLocalRemindersAsync()
        }
    }

    func reconcileLocalRemindersAsync() async {
        guard storageUnavailableError == nil else { return }
        let uid = repository.activeUid
        let tasks = repository.snapshot.tasks
        await notificationScheduler.reconcileReminders(for: tasks, uid: uid)
        #if os(iOS)
        if !isXCTest, storageUnavailableError == nil {
            await calendarSync.reconcile(container: self)
        }
        #endif
    }

    private func startExternalStoreObserver() {
        let center = CFNotificationCenterGetDarwinNotifyCenter()
        let observerPtr = Unmanaged.passUnretained(self).toOpaque()
        CFNotificationCenterAddObserver(
            center,
            observerPtr,
            { _, observer, _, _, _ in
                guard let observer else { return }
                let container = Unmanaged<TodoAppContainer>.fromOpaque(observer).takeUnretainedValue()
                Task { @MainActor in
                    container.handleExternalStoreChange()
                }
            },
            TodoConfig.darwinStoreChangedNotification as CFString,
            nil,
            .deliverImmediately
        )
    }

    private func handleExternalStoreChange() {
        guard storageUnavailableError == nil else { return }
        repository.refreshSnapshot(notifyWidgets: false)
        reconcileLocalReminders()
        #if os(macOS)
        publishMacBadgeSnapshot()
        #endif
        if authSnapshot.status == .authenticated && !isTerminating {
            scheduleSync(debounced: true)
        }
    }

    #if os(macOS)
    func publishMacBadgeSnapshot(today: Date = Date()) {
        let badge = TodoBadgeSnapshot.compute(tasks: repository.snapshot.tasks, today: today)
        let targetURL = macBadgeSnapshotURL
            ?? (isXCTest ? nil : TodoConfig.sharedDatabaseURL(fileName: TodoBadgeSnapshot.fileName))

        if let targetURL {
            do {
                let dir = targetURL.deletingLastPathComponent()
                try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
                let data = try JSONEncoder().encode(badge)
                try data.write(to: targetURL, options: .atomic)
            } catch {
                // Best-effort badge publish should never block UI or sync.
            }
        }

        if !isXCTest {
            NSApplication.shared.dockTile.badgeLabel = badge.dockBadgeCount > 0 ? "\(badge.dockBadgeCount)" : nil
            DistributedNotificationCenter.default().postNotificationName(
                Notification.Name(TodoBadgeSnapshot.distributedNotificationName),
                object: nil,
                userInfo: nil,
                deliverImmediately: false
            )
        }
    }
    #endif

    func notifySmartAddSaved(count: Int, hasDatedTask: Bool, uid: String) {
        guard count > 0, repository.activeUid == uid else { return }
        smartAddSavedNotice = SmartAddSavedNotice(count: count, hasDatedTask: hasDatedTask, uid: uid)
    }

    private func cancelScheduledSync() {
        syncTask?.cancel()
        syncTask = nil
        activeSyncTaskId = nil
        syncTaskIsDebounced = false
    }

    func shouldScheduleForegroundSync(now: Date? = nil) -> Bool {
        guard storageUnavailableError == nil, authSnapshot.status == .authenticated else {
            return false
        }
        if repository.syncState.isSyncing || (activeSyncTaskId != nil && !syncTaskIsDebounced) {
            return false
        }
        if repository.snapshot.pendingMutationCount > 0 || repository.snapshot.groupPreferences.sidebarToken != nil || repository.syncState.lastError != nil {
            return true
        }
        if let lastFinished = lastAutoSyncFinishedAt {
            let elapsed = (now ?? nowProvider()).timeIntervalSince(lastFinished)
            if elapsed >= 0 && elapsed < Self.foregroundSyncCooldownSeconds {
                return false
            }
        }
        return true
    }

    func scheduleSync(debounced: Bool) {
        guard autoSyncEnabled, !isTerminating, storageUnavailableError == nil, authSnapshot.status == .authenticated else { return }
        cancelScheduledSync()
        let taskId = UUID()
        activeSyncTaskId = taskId
        syncTaskIsDebounced = debounced
        syncTask = Task { @MainActor [weak self] in
            defer {
                if let self, self.activeSyncTaskId == taskId {
                    self.activeSyncTaskId = nil
                    self.syncTask = nil
                    self.syncTaskIsDebounced = false
                }
            }
            if debounced {
                try? await Task.sleep(for: .milliseconds(700))
            }
            guard !Task.isCancelled, let self else { return }
            if self.activeSyncTaskId == taskId {
                self.syncTaskIsDebounced = false
            }
            let result = await self.repository.syncNow()
            if case .success = result {
                self.lastAutoSyncFinishedAt = self.nowProvider()
            }
            await self.refreshEntitlements(force: false)
        }
    }

    func syncNow() async {
        guard storageUnavailableError == nil, authSnapshot.status == .authenticated else { return }
        cancelScheduledSync()
        let shouldForceProfile = authSnapshot.profileScopeGranted != false
        Task { [authManager] in
            await authManager.refreshProfileIfNeeded(force: shouldForceProfile)
        }
        let result = await repository.syncNow()
        if case .success = result {
            lastAutoSyncFinishedAt = nowProvider()
        }
        await refreshEntitlements(force: true)
        _ = await sharedListsStore.refreshInventory()
    }

    func refreshEntitlements(force: Bool = false) async {
        guard storageUnavailableError == nil,
              authSnapshot.status == .authenticated,
              let uid = authSnapshot.uid, !uid.isEmpty,
              let apiClient
        else {
            entitlements = nil
            return
        }
        if !force && entitlements != nil {
            return
        }
        let targetSessionId = authSnapshot.sessionId
        isLoadingEntitlements = true
        defer { isLoadingEntitlements = false }
        do {
            let fetched = try await apiClient.getEntitlements(
                refresh: force,
                expectedUid: uid,
                expectedSessionId: targetSessionId
            )
            if authSnapshot.status == .authenticated && authSnapshot.uid == uid {
                entitlements = fetched
            }
        } catch {
            // Keep prior snapshot or nil if transient error occurs
        }
    }

    func refreshProfileIfNeeded(force: Bool = false) async {
        guard authSnapshot.status == .authenticated else { return }
        await authManager.refreshProfileIfNeeded(force: force)
    }

    func previewCompletedCleanup(preset: CompletedCleanupPreset) async throws -> CompletedCleanupExecutionSummary {
        if authSnapshot.status == .authenticated,
           let uid = authSnapshot.uid, !uid.isEmpty,
           let apiClient
        {
            let response = try await apiClient.cleanupCompletedTasks(
                CompletedCleanupRequest(
                    mode: preset.mode,
                    olderThanDays: preset.olderThanDays,
                    dryRun: true,
                    limit: nil
                ),
                expectedUid: uid,
                expectedSessionId: authSnapshot.sessionId
            )
            return CompletedCleanupExecutionSummary(
                matchedCount: response.matchedCount,
                deletedCount: 0,
                affectedAttachmentCount: response.affectedAttachmentCount,
                isCloud: true
            )
        }
        return repository.previewLocalCompletedCleanup(preset: preset)
    }

    func executeCompletedCleanup(preset: CompletedCleanupPreset) async throws -> CompletedCleanupExecutionSummary {
        if authSnapshot.status == .authenticated,
           let uid = authSnapshot.uid, !uid.isEmpty,
           let apiClient
        {
            let sessionId = authSnapshot.sessionId
            _ = await repository.syncNow()

            var matchedCount = 0
            var deletedCount = 0
            var affectedAttachmentCount = 0
            for round in 0 ..< 100 {
                guard authSnapshot.status == .authenticated, authSnapshot.uid == uid else {
                    throw TodoApiError(status: 409, code: "session_changed", message: "账号已切换，已停止清理")
                }
                let response = try await apiClient.cleanupCompletedTasks(
                    CompletedCleanupRequest(
                        mode: preset.mode,
                        olderThanDays: preset.olderThanDays,
                        dryRun: false,
                        limit: 200
                    ),
                    expectedUid: uid,
                    expectedSessionId: sessionId
                )
                if round == 0 {
                    matchedCount = response.matchedCount
                }
                deletedCount += response.deletedCount
                affectedAttachmentCount += response.affectedAttachmentCount
                if !response.hasMore || response.deletedCount == 0 {
                    break
                }
            }

            _ = await repository.syncNow()
            await refreshEntitlements(force: true)
            return CompletedCleanupExecutionSummary(
                matchedCount: matchedCount,
                deletedCount: deletedCount,
                affectedAttachmentCount: affectedAttachmentCount,
                isCloud: true
            )
        }
        return repository.executeLocalCompletedCleanup(preset: preset)
    }

    #if os(iOS)
    func continueLogin(with hint: YunleSharedAccountHint, native: Bool) async {
        let manager = authManager
        guard SyncServer.active == nil, manager.snapshot.status == .guest, !manager.snapshot.busy,
              sharedHintStore.readHint()?.uid == hint.uid else {
            reloadSharedHint()
            return
        }
        manager.clearError()
        manager.setBusy(true)
        defer { manager.setBusy(false) }
        guard let url = manager.beginAuthUrl(expectedLoginUid: hint.uid),
              let state = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "state" })?.value
        else { return }
        defer { manager.cancelLogin(state: state) }
        guard native else {
            await performWebAuth(url: url, ephemeral: false)
            return
        }
        do {
            let callback = try await YunleNativeContinuation.redeem(uid: hint.uid, authorizationURL: url)
            guard manager === authManager, SyncServer.active == nil, !Task.isCancelled,
                  sharedHintStore.readHint()?.uid == hint.uid else { return }
            _ = try await manager.completeCallback(url: callback).get()
        } catch is CancellationError {
            reloadSharedHint()
        } catch {
            guard manager === authManager, manager.snapshot.status == .guest else { return }
            if manager.snapshot.errorMessage == nil {
                manager.setAuthError(YunleNativeContinuation.available(uid: hint.uid)
                    ? "快速登录未完成，请检查网络后重试。" : "快速登录已失效，请使用网页登录。")
            }
        }
    }
    #endif

    func startLogin(switchAccount: Bool = false) async {
        await beginWebLogin(ephemeral: switchAccount) {
            authManager.beginAuthUrl(switchAccount: switchAccount)
        }
    }

    func upgradeProfileScope() async {
        await beginWebLogin(ephemeral: false) {
            authManager.beginProfileUpgradeAuthUrl()
        }
    }

    func cancelLogin() {
        let state = activeLoginState
        activeLoginAttemptId = nil
        activeLoginState = nil
        pendingLoginURL = nil
        webAuthPresenter.cancel()
        if let state {
            authManager.cancelLogin(state: state)
        }
        authManager.setBusy(false)
    }

    @discardableResult
    func reopenPendingLoginInBrowser() -> Bool {
        webAuthPresenter.reopenActiveURL()
    }

    private func beginWebLogin(ephemeral: Bool, buildURL: () -> URL?) async {
        if activeLoginAttemptId != nil {
            cancelLogin()
        }
        let attemptId = UUID()
        activeLoginAttemptId = attemptId
        authManager.clearError()
        authManager.setBusy(true)
        defer {
            if activeLoginAttemptId == attemptId {
                activeLoginAttemptId = nil
                activeLoginState = nil
                pendingLoginURL = nil
                authManager.setBusy(false)
            }
        }
        guard let url = buildURL() else { return }
        let state = URLComponents(url: url, resolvingAgainstBaseURL: false)?
            .queryItems?
            .first(where: { $0.name == "state" })?
            .value
        activeLoginState = state
        await performWebAuth(url: url, ephemeral: ephemeral, attemptId: attemptId, state: state)
    }

    private func performWebAuth(url: URL, ephemeral: Bool, attemptId: UUID? = nil, state: String? = nil) async {
        pendingLoginURL = url
        do {
            let callbackURL = try await webAuthPresenter.authenticate(
                url: url,
                callbackScheme: TodoConfig.callbackScheme,
                ephemeral: ephemeral
            )
            if attemptId == nil || activeLoginAttemptId == attemptId {
                pendingLoginURL = nil
            }
            guard attemptId == nil || activeLoginAttemptId == attemptId else { return }
            let outcome = await authManager.completeCallback(url: callbackURL)
            if case .failure(let error) = outcome,
               !(error is SessionSwitchedError),
               authManager.snapshot.errorMessage == nil
            {
                let msg = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
                authManager.setAuthError(msg)
            }
        } catch let authError as ASWebAuthenticationSessionError where authError.code == .canceledLogin {
            if attemptId == nil || activeLoginAttemptId == attemptId {
                pendingLoginURL = nil
                if let state {
                    authManager.cancelLogin(state: state)
                }
            }
        } catch {
            if attemptId == nil || activeLoginAttemptId == attemptId {
                pendingLoginURL = nil
                if let state {
                    authManager.cancelLogin(state: state)
                }
                authManager.setAuthError(error.localizedDescription)
            }
        }
    }

    func reloadSharedHint() {
        guard authSnapshot.status != .authenticated else { return }
        sharedHint = sharedHintStore.readHint()
    }

    private func syncSharedHint(for snapshot: AuthSnapshot) {
        if snapshot.status == .authenticated,
           let uid = snapshot.uid?.trimmingCharacters(in: .whitespacesAndNewlines),
           !uid.isEmpty
        {
            let trimmedName = snapshot.displayName?.trimmingCharacters(in: .whitespacesAndNewlines)
            let resolvedName = (trimmedName?.isEmpty == false) ? trimmedName! : "云乐坊用户"
            let hint = YunleSharedAccountHint(
                uid: uid,
                displayName: resolvedName,
                avatarURL: snapshot.avatarUrl,
                sourceApp: "todo"
            )
            sharedHintStore.writeHint(hint)
            sharedHint = hint
        } else if snapshot.status == .guest {
            reloadSharedHint()
        }
    }

    func signOut() {
        let currentUID = authSnapshot.uid
        pendingGuestMigrationPrompt = nil
        guard authManager.signOut() else { return }
        if let existing = sharedHintStore.readHint(), currentUID == nil || existing.uid == currentUID {
            sharedHintStore.writeHint(nil)
            sharedHint = nil
        }
        cancelScheduledSync()
        lastAutoSyncFinishedAt = nil
        notificationScheduler.invalidatePendingPasses()
        #if os(iOS)
        if enableBackgroundSync {
            backgroundSyncScheduler.cancel(identifier: TodoConfig.backgroundSyncTaskIdentifier)
        }
        #endif
        repository.setActiveSession(uid: TodoConfig.localUid, sessionId: nil)
        sharedListsStore.reset()
        attachmentManager.reset()
        microsoftSyncStore.reset()
    }

    @discardableResult
    func uploadTaskAttachment(taskId: String, data: Data, filename: String) async -> Bool {
        guard authSnapshot.status == .authenticated, let uid = authSnapshot.uid, !uid.isEmpty else {
            attachmentManager.lastError = "请先登录后再上传云端图片附件。"
            return false
        }
        let sessionId = authSnapshot.sessionId
        let normalizedTaskId = taskId.lowercased()
        let currentTask = repository.snapshot.tasks.first(where: { $0.id == normalizedTaskId })
        if (currentTask?.version ?? 0) <= 0 {
            _ = await repository.syncNow()
            guard authSnapshot.status == .authenticated,
                  authSnapshot.uid == uid,
                  authSnapshot.sessionId == sessionId,
                  repository.activeUid == uid
            else {
                return false
            }
            let syncedVersion = repository.snapshot.tasks.first(where: { $0.id == normalizedTaskId })?.version ?? 0
            guard syncedVersion > 0 else {
                attachmentManager.lastError = "待办尚未同步到云端（请检查网络或配额后重试）。"
                return false
            }
        }
        guard let updatedRecord = await attachmentManager.uploadImage(data: data, filename: filename, taskId: taskId) else {
            return false
        }
        _ = repository.applyAuthoritativeServerRecord(uid: uid, record: updatedRecord)
        await refreshEntitlements(force: true)
        return true
    }

    @discardableResult
    func deleteTaskAttachment(taskId: String, attachmentId: String) async -> Bool {
        guard authSnapshot.status == .authenticated, let uid = authSnapshot.uid, !uid.isEmpty else {
            return false
        }
        guard let updatedRecord = await attachmentManager.deleteAttachment(taskId: taskId, attachmentId: attachmentId) else {
            return false
        }
        _ = repository.applyAuthoritativeServerRecord(uid: uid, record: updatedRecord)
        await refreshEntitlements(force: true)
        return true
    }

    func dismissPendingGuestMigrationPrompt() {
        pendingGuestMigrationPrompt = nil
    }

    @discardableResult
    func confirmPendingGuestMigration() -> GuestMigrationOutcome? {
        guard let prompt = pendingGuestMigrationPrompt else { return nil }
        pendingGuestMigrationPrompt = nil
        guard authSnapshot.status == .authenticated,
              authSnapshot.uid == prompt.uid,
              authSnapshot.sessionId == prompt.sessionId,
              repository.activeUid == prompt.uid
        else {
            return nil
        }
        let outcome = repository.migrateLocalGuestDataToActiveAccount()
        if outcome.listsMigrated + outcome.tasksMigrated > 0 {
            scheduleSync(debounced: false)
        }
        return outcome
    }

    @discardableResult
    func migrateLocalGuestData() -> GuestMigrationOutcome {
        pendingGuestMigrationPrompt = nil
        let outcome = repository.migrateLocalGuestDataToActiveAccount()
        if outcome.listsMigrated + outcome.tasksMigrated > 0 {
            scheduleSync(debounced: false)
        }
        return outcome
    }

    func makeAccountClient() -> YunleAccountClient {
        let trimmedAuth = TodoConfig.authOrigin.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let allowLocalhost = Self.isLoopbackOrigin(trimmedAuth)
        let scopeList = TodoConfig.todoScopes.split(whereSeparator: \.isWhitespace).map(String.init)
        let config = YunleAuthConfig(
            issuerURL: "\(trimmedAuth)/api/auth",
            clientID: TodoConfig.clientId,
            redirect: .customScheme(scheme: TodoConfig.callbackScheme, path: TodoConfig.callbackPath),
            resource: TodoConfig.todoResource,
            scopes: scopeList,
            storageNamespace: TodoConfig.authStorageNamespace,
            requireIss: true,
            allowLocalhostHttp: allowLocalhost
        )
        return YunleAccountClient(
            config: config,
            platformAPIOrigin: TodoConfig.platformApiOrigin,
            transport: { request in
                try await SharedHttpSession.ephemeral.data(for: request)
            }
        )
    }

    func handleAccountDeletionSubmitted() {
        signOut()
    }

    private static func isLoopbackOrigin(_ rawOrigin: String) -> Bool {
        guard let host = URL(string: rawOrigin)?.host?.lowercased() else { return false }
        return host == "localhost" || host == "127.0.0.1" || host == "::1" || host == "[::1]" || host.hasSuffix(".localhost")
    }

    #if os(iOS)
    var isSmartAddPresented = false

    @discardableResult
    func openAddShortcut(_ action: String) -> Bool {
        guard storageUnavailableError == nil else { return false }
        // Keep an open editor and its unsaved draft intact.
        switch action {
        case "smart-add" where !isQuickAddPresented:
            isSmartAddPresented = true
        case "quick-add" where !isSmartAddPresented:
            isQuickAddPresented = true
        default:
            return false
        }
        return true
    }
    #endif

    func handleIncomingURL(_ url: URL) {
        if let token = SharedInviteTokenParser.extractToken(fromURL: url),
           (url.scheme?.caseInsensitiveCompare("https") == .orderedSame || url.scheme?.caseInsensitiveCompare("http") == .orderedSame)
        {
            pendingSharedInviteInput = token
            return
        }

        guard let scheme = url.scheme else {
            return
        }

        #if os(iOS)
        // Debug and Release share the OAuth scheme but have distinct widget targets.
        if scheme.caseInsensitiveCompare(TodoConfig.widgetScheme) == .orderedSame {
            openAddShortcut(url.host?.lowercased() ?? "")
            return
        }
        #endif

        let isOAuthScheme = scheme.caseInsensitiveCompare(TodoConfig.callbackScheme) == .orderedSame
        let isProductScheme = scheme.caseInsensitiveCompare(TodoConfig.productDeepLinkScheme) == .orderedSame
        guard isOAuthScheme || isProductScheme else {
            return
        }

        if isOAuthScheme, (url.host == nil || url.host?.isEmpty == true), url.path == TodoConfig.callbackPath {
            #if os(macOS)
            if !isXCTest {
                NSApp.activate(ignoringOtherApps: true)
                (NSApp.mainWindow ?? NSApp.windows.first(where: \.isVisible))?.makeKeyAndOrderFront(nil)
            }
            if webAuthPresenter.deliverCallback(url) {
                return
            }
            if webAuthPresenter.hasActiveAttempt {
                // Ignore stale/mismatched callbacks while an active login flow is awaiting its state.
                return
            }
            #endif
            Task {
                await authManager.completeCallback(url: url)
            }
            return
        }

        guard storageUnavailableError == nil else { return }

        let host = url.host?.lowercased() ?? ""
        let query = Self.parseUniqueQueryParams(from: url)

        switch host {
        case "quick-add":
            handleQuickAddDeepLink(query: query)
        case "open":
            sharedLinkRequest = nil
            pendingSharedTaskLink = nil
            sharedLinkError = nil
            if URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.contains(where: { $0.name == "scope" }) == true,
               query?["scope"] != "personal" {
                pendingDeepLinkTaskId = nil
                requestedFilterKey = nil
                guard let query, let link = SharedTaskLink(query) else {
                    sharedLinkError = "共享待办链接无效"
                    return
                }
                guard authSnapshot.status == .authenticated, let uid = authSnapshot.uid,
                      sharedListsStore.activeUid == uid else {
                    sharedLinkError = "请登录后重新打开共享待办链接"
                    return
                }
                sharedLinkRequest = link.id
                Task { [weak self] in
                    guard let self else { return }
                    let available = await sharedListsStore.canOpenSharedTask(listId: link.listId, taskId: link.taskId)
                    guard sharedLinkRequest == link.id, authSnapshot.uid == uid else { return }
                    sharedLinkRequest = nil
                    if available {
                        pendingSharedTaskLink = link
                    } else if sharedListsStore.removedListNotice == nil {
                        sharedLinkError = "共享待办不可用，请检查网络或清单访问权限"
                    }
                }
                return
            }
            if let view = query?["view"]?.trimmingCharacters(in: .whitespacesAndNewlines), !view.isEmpty {
                requestedFilterKey = view
            } else if let listId = query?["listId"]?.trimmingCharacters(in: .whitespacesAndNewlines), !listId.isEmpty {
                requestedFilterKey = listId
            }
            if let taskId = query?["taskId"]?.trimmingCharacters(in: .whitespacesAndNewlines), !taskId.isEmpty {
                pendingDeepLinkTaskId = taskId.lowercased()
            }
        case "filter":
            if let key = query?["key"]?.trimmingCharacters(in: .whitespacesAndNewlines), !key.isEmpty {
                requestedFilterKey = key
            }
        case "join":
            if let token = SharedInviteTokenParser.extractToken(fromURL: url, allowedWebOrigin: nil) {
                pendingSharedInviteInput = token
            } else {
                pendingSharedInviteInput = ""
            }
        case "sync":
            isAccountSheetPresented = true
        default:
            break
        }
    }

    private func handleQuickAddDeepLink(query: [String: String]?) {
        guard let rawTitle = query?["title"]?.trimmingCharacters(in: .whitespacesAndNewlines),
              !rawTitle.isEmpty
        else {
            isQuickAddPresented = true
            return
        }

        let isTruthy: (String?) -> Bool = { raw in
            guard let normalized = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() else {
                return false
            }
            return normalized == "1" || normalized == "true" || normalized == "yes"
        }

        let notes: String? = {
            guard let raw = query?["notes"]?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !raw.isEmpty
            else {
                return nil
            }
            return raw
        }()

        let listId: String? = {
            guard let raw = query?["listId"]?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !raw.isEmpty
            else {
                return nil
            }
            return repository.snapshot.lists.first(where: { $0.id.caseInsensitiveCompare(raw) == .orderedSame })?.id
        }()

        let dueDateKey: String? = {
            guard let raw = query?["dueDate"]?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !raw.isEmpty,
                  TodoDateUtils.date(fromKey: raw) != nil
            else {
                return nil
            }
            return raw
        }()

        let myDayDate = isTruthy(query?["myDay"]) ? TodoDateUtils.todayKey() : nil
        let important = isTruthy(query?["important"])

        let explicitId: String? = {
            guard let requestId = query?["clientRequestId"]?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !requestId.isEmpty
            else {
                return nil
            }
            return TodoRepository.deterministicMigrationId(
                namespace: "deep-link-quick-add:\(repository.activeUid)",
                sourceId: requestId
            )
        }()

        guard let created = repository.createTask(
            title: rawTitle,
            listId: listId,
            important: important,
            dueDateKey: dueDateKey,
            noteText: notes,
            myDayDate: myDayDate,
            explicitId: explicitId
        ) else {
            return
        }

        reconcileLocalReminders()
        #if os(macOS)
        publishMacBadgeSnapshot()
        #endif
        if authSnapshot.status == .authenticated && !isTerminating {
            scheduleSync(debounced: true)
        }
        if !isTruthy(query?["silent"]), isTruthy(query?["open"]) {
            pendingDeepLinkTaskId = created.id
        }
    }

    nonisolated static func parseUniqueQueryParams(from url: URL) -> [String: String]? {
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
            return nil
        }
        var seenKeys = Set<String>()
        var result: [String: String] = [:]
        for item in components.queryItems ?? [] {
            if !seenKeys.insert(item.name).inserted {
                return nil
            }
            if let value = item.value {
                result[item.name] = value
            }
        }
        return result
    }

    func handleNetworkPathChange(_ signature: NetworkPathSignature) {
        guard let previous = lastNetworkPath else {
            lastNetworkPath = signature
            return
        }
        guard signature.isSatisfied else {
            lastNetworkPath = signature
            return
        }

        let recoveredFromOffline = isOffline
        let routeChanged = (previous != signature)
        lastNetworkPath = signature
        guard recoveredFromOffline || routeChanged else { return }
        guard !isTerminating else { return }

        let resetHook = onNetworkRouteChanged
        Task {
            await resetHook()
        }

        if storageUnavailableError == nil,
           !isTerminating,
           authSnapshot.status == .authenticated,
           recoveredFromOffline || repository.snapshot.pendingMutationCount > 0 || repository.snapshot.groupPreferences.sidebarToken != nil || repository.syncState.lastError != nil
        {
            scheduleSync(debounced: true)
        }
    }

    private func startNetworkMonitor() {
        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { [weak self] path in
            let signature = NetworkPathSignature(path: path)
            Task { @MainActor [weak self] in
                self?.handleNetworkPathChange(signature)
            }
        }
        monitor.start(queue: DispatchQueue(label: "fun.yunle.todo.network-monitor"))
        self.pathMonitor = monitor
    }

    #if os(iOS)
    private func registerBackgroundSync() {
        _ = backgroundSyncScheduler.register(
            identifier: TodoConfig.backgroundSyncTaskIdentifier
        ) { [weak self] task in
            guard let self else {
                task.setTaskCompleted(success: false)
                return
            }
            self.handleBackgroundSyncTask(task)
        }
    }

    func handleBackgroundSyncTask(_ task: BGTask) {
        guard let refreshTask = task as? BGAppRefreshTask else {
            task.setTaskCompleted(success: false)
            return
        }
        scheduleBackgroundSync()
        let expirationFlag = BackgroundExpirationFlag()
        let bgWork = Task { @MainActor in
            guard self.storageUnavailableError == nil,
                  self.authSnapshot.status == .authenticated
            else {
                return true
            }
            let result = await self.repository.syncNow()
            return (try? result.get()) != nil
        }
        refreshTask.expirationHandler = { @Sendable in
            expirationFlag.markExpired()
            bgWork.cancel()
        }
        Task { @MainActor in
            let ok = await bgWork.value
            guard !expirationFlag.isExpired else {
                refreshTask.setTaskCompleted(success: false)
                return
            }
            await self.reconcileLocalRemindersAsync()
            refreshTask.setTaskCompleted(success: ok)
        }
    }

    func scheduleBackgroundSync() {
        guard enableBackgroundSync,
              storageUnavailableError == nil,
              authSnapshot.status == .authenticated,
              backgroundSyncScheduler.isRegistered(identifier: TodoConfig.backgroundSyncTaskIdentifier)
        else {
            return
        }
        let request = BGAppRefreshTaskRequest(identifier: TodoConfig.backgroundSyncTaskIdentifier)
        request.earliestBeginDate = Date(timeIntervalSinceNow: 15 * 60)
        try? backgroundSyncScheduler.submit(request: request)
    }
    #else
    func scheduleBackgroundSync() {}
    #endif
}

#if os(iOS)
private nonisolated final class BackgroundExpirationFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var expired = false

    func markExpired() {
        lock.lock()
        expired = true
        lock.unlock()
    }

    var isExpired: Bool {
        lock.lock()
        defer { lock.unlock() }
        return expired
    }
}
#endif

private nonisolated final class InMemoryFallbackTodoStore: TodoLocalStore, @unchecked Sendable {
    private var unavailableError: SqliteStoreError {
        .openFailed("本地数据库暂不可用")
    }

    func tryListRecords(uid: String) throws -> [TodoRecord] { throw unavailableError }
    func listRecords(uid: String) -> [TodoRecord] { [] }
    func getRecord(uid: String, id: String) -> TodoRecord? { nil }
    func putRecords(uid: String, records: [TodoRecord]) throws { throw unavailableError }
    func putPulledRecordsSkippingPending(uid: String, records: [TodoRecord]) throws -> PulledApplyResult {
        throw unavailableError
    }
    func applyAuthoritativeAttachmentRecord(uid: String, serverRecord: TodoRecord) throws {
        throw unavailableError
    }
    func tryListMutations(uid: String) throws -> [QueuedMutation] { throw unavailableError }
    func listMutations(uid: String) -> [QueuedMutation] { [] }
    func countMutations(uid: String) -> Int { 0 }
    func tryPeekFirstMutation(uid: String) throws -> QueuedMutation? { throw unavailableError }
    func peekFirstMutation(uid: String) -> QueuedMutation? { nil }
    func putMutation(_ mutation: QueuedMutation) throws { throw unavailableError }
    func enqueueMutationAndRecord(uid: String, mutation: QueuedMutation?, record: TodoRecord) throws {
        throw unavailableError
    }
    func mutateRecordAndEnqueue(
        uid: String,
        id: String,
        kind: TodoRecordKind,
        localOnly: Bool,
        createdAt: Int64,
        nowIso: String,
        mutationIdOverride: String?,
        transform: (TodoRecord?) -> MutationDraft
    ) throws -> TodoRecord? {
        throw unavailableError
    }
    func applyTaskCompletionTransition(
        uid: String,
        taskId: String,
        localOnly: Bool,
        targetStatus: TodoStatus?,
        createdAt: Int64,
        nowIso: String,
        today: Date
    ) throws -> RecurringCompletionResult? {
        throw unavailableError
    }
    func mutateTaskAndSpawnRecurrenceIfNeeded(
        uid: String,
        taskId: String,
        localOnly: Bool,
        createdAt: Int64,
        nowIso: String,
        today: Date,
        transform: (TodoRecord?) -> MutationDraft
    ) throws -> RecurringCompletionResult? {
        throw unavailableError
    }
    func confirmMutation(uid: String, mutationId: String, serverRecord: TodoRecord) throws { throw unavailableError }
    func deleteList(
        uid: String,
        listId: String,
        deleteTasks: Bool,
        localOnly: Bool,
        createdAt: Int64,
        nowIso: String
    ) throws -> Bool {
        throw unavailableError
    }
    func deleteListAndMoveTasksToInbox(
        uid: String,
        listId: String,
        localOnly: Bool,
        createdAt: Int64,
        nowIso: String
    ) throws -> Bool {
        throw unavailableError
    }
    func batchMoveTasksToList(
        uid: String,
        taskIds: [String],
        targetListId: String?,
        localOnly: Bool,
        createdAt: Int64,
        nowIso: String
    ) throws -> Int {
        throw unavailableError
    }
    func createSharedTaskValidatingList(
        uid: String,
        taskId: String,
        listId: String?,
        localOnly: Bool,
        createdAt: Int64,
        nowIso: String,
        buildValueJson: (_ validatedListId: String?) -> String?
    ) throws -> TodoRecord? {
        throw unavailableError
    }
    @discardableResult
    func resolveDroppedMutation(
        uid: String,
        mutationId: String,
        upsertRecord: TodoRecord?,
        deleteRecordId: String?,
        resetCursor: Bool,
        cancelDependents: Bool,
        expectedVersion: Int?
    ) throws -> Bool {
        throw unavailableError
    }
    func getMeta(uid: String) -> PartitionMeta { PartitionMeta(uid: uid) }
    func putMeta(_ meta: PartitionMeta) throws { throw unavailableError }
    func tryExportLocalSnapshotJson(uid: String) throws -> String { throw unavailableError }
    func exportLocalSnapshotJson(uid: String) -> String { "" }
}
