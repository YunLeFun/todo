import AuthenticationServices
import BackgroundTasks
import Foundation
import Network
import Observation
import SwiftUI
import YunleAuth
#if canImport(WidgetKit)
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

@MainActor
@Observable
final class TodoAppContainer {
    private let backgroundSyncScheduler: BackgroundSyncScheduling
    private let enableBackgroundSync: Bool
    private let isXCTest: Bool
    private let sharedHintStore: any YunleSharedAccountHintStorage
    private let onNetworkRouteChanged: @Sendable () async -> Void

    private(set) var localStore: SqliteTodoLocalStore?
    private(set) var authManager: TodoAuthManager
    private(set) var apiClient: URLSessionTodoApiClient?
    private(set) var syncEngine: TodoSyncEngine?
    let notificationScheduler = TodoNotificationScheduler()
    private(set) var repository: TodoRepository
    private(set) var sharedListsStore: SharedListsStore
    private let webAuthPresenter = WebAuthSessionPresenter()

    private(set) var storageUnavailableError: String?
    private(set) var authSnapshot: AuthSnapshot
    private(set) var sharedHint: YunleSharedAccountHint?
    private(set) var entitlements: TodoEntitlementsSnapshot?
    private(set) var isLoadingEntitlements: Bool = false
    private(set) var pendingGuestMigrationPrompt: GuestMigrationPrompt?
    var pendingDeepLinkTaskId: String?
    var pendingSharedInviteInput: String?
    var isQuickAddPresented: Bool = false
    var isAccountSheetPresented: Bool = false
    var requestedFilterKey: String?

    private var syncTask: Task<Void, Never>?
    private var authObserverId: UUID?
    private var lastAppliedAuthKey: (status: AuthStatus, uid: String?, sessionId: String?)?
    private var pathMonitor: NWPathMonitor?
    private var wasOffline = false
    private var lastNetworkPath: NetworkPathSignature?

    init(
        authStorage: AuthSessionStorage? = nil,
        oauthClient: OAuthClient = OAuthClient(),
        apiClient overrideApiClient: (any TodoApiClientProtocol)? = nil,
        sharedHintStore: (any YunleSharedAccountHintStorage)? = nil,
        backgroundSyncScheduler: BackgroundSyncScheduling? = nil,
        onNetworkRouteChanged: (@Sendable () async -> Void)? = nil,
        isXCTest: Bool = TodoConfig.isRunningUnderXCTest
    ) {
        let resolvedAuthStorage: AuthSessionStorage = authStorage ?? (isXCTest ? InMemoryAuthStorage() : KeychainAuthStorage())
        let resolvedSharedHintStore: any YunleSharedAccountHintStorage = sharedHintStore ?? ((authStorage == nil && !isXCTest) ? KeychainSharedAccountHintStore() : InMemorySharedAccountHintStorage())
        let resolvedBackgroundScheduler: BackgroundSyncScheduling = backgroundSyncScheduler ?? SystemBackgroundSyncScheduler.shared
        self.sharedHintStore = resolvedSharedHintStore
        self.backgroundSyncScheduler = resolvedBackgroundScheduler
        self.enableBackgroundSync = (backgroundSyncScheduler != nil) || !isXCTest
        self.isXCTest = isXCTest
        if let onNetworkRouteChanged {
            self.onNetworkRouteChanged = onNetworkRouteChanged
        } else if isXCTest {
            self.onNetworkRouteChanged = { @Sendable in }
        } else {
            self.onNetworkRouteChanged = { @Sendable in
                await SharedHttpSession.resetConnections()
            }
        }
        let authManager = TodoAuthManager(storage: resolvedAuthStorage, oauthClient: oauthClient)
        self.authManager = authManager
        self.authSnapshot = authManager.snapshot
        self.sharedHint = resolvedSharedHintStore.readHint()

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
        } else {
            self.sharedListsStore = SharedListsStore(
                apiClient: URLSessionSharedListApiClient(tokenProvider: { [weak authManager] forceRefresh, expectedUid, expectedSessionId in
                    try await authManager?.getAccessToken(
                        forceRefresh: forceRefresh,
                        expectedUid: expectedUid,
                        expectedSessionId: expectedSessionId
                    )
                })
            )
        }

        let isolatedDefaults: UserDefaults? = isXCTest
            ? UserDefaults(suiteName: "fun.yunle.todo.xctest.\(UUID().uuidString)")
            : nil

        var syncHandler: (@MainActor () -> Void)?
        var notifyReconcileHandler: (@MainActor () -> Void)?

        if let store = initResult.store, let engine = initResult.engine {
            self.repository = TodoRepository(
                localStore: store,
                syncEngine: engine,
                activeUidDefaults: isolatedDefaults,
                publishInitialActiveUid: false,
                onDataChanged: {
                    if !isXCTest {
                        #if canImport(WidgetKit)
                        WidgetCenter.shared.reloadAllTimelines()
                        #endif
                    }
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
                publishInitialActiveUid: false,
                onDataChanged: {},
                onSyncRequested: {}
            )
        }

        syncHandler = { [weak self] in
            self?.scheduleSync(debounced: true)
        }
        notifyReconcileHandler = { [weak self] in
            self?.reconcileLocalReminders()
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
        notificationScheduler.onSnoozeTask = { [weak self] taskId, uid in
            guard let self else { return }
            if let uid, uid != self.repository.activeUid {
                return
            }
            let snoozeDate = Date().addingTimeInterval(15 * 60)
            let reminder = TodoDateUtils.encodeLocalReminderDateTime(snoozeDate)
            _ = self.repository.updateTask(
                taskId: taskId,
                reminderDateTime: .set(reminder),
                isReminderOn: .set(true)
            )
            await self.reconcileLocalRemindersAsync()
        }
        notificationScheduler.configure()

        if enableBackgroundSync {
            registerBackgroundSync()
        }

        applyAuthSnapshotToRepository(authManager.snapshot)
        syncSharedHint(for: authManager.snapshot)

        self.authObserverId = authManager.observeSnapshot { [weak self] snapshot in
            Task { @MainActor [weak self] in
                guard let self else { return }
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
            publishInitialActiveUid: false,
            onDataChanged: { [weak self] in
                #if canImport(WidgetKit)
                WidgetCenter.shared.reloadAllTimelines()
                #endif
                self?.reconcileLocalReminders()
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
                store = try SqliteTodoLocalStore.openShared(requireAppGroup: true)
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
            return
        }
        let previousStatus = lastAppliedAuthKey?.status
        lastAppliedAuthKey = nextKey
        pendingGuestMigrationPrompt = nil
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
                sharedListsStore.setSession(uid: uid, sessionId: snapshot.sessionId, displayName: snapshot.displayName)
                if !isXCTest {
                    Task { [weak self] in
                        guard let self else { return }
                        await self.sharedListsStore.syncDisplayNameIfNeeded(snapshot.displayName)
                        _ = await self.sharedListsStore.refreshInventory()
                    }
                    scheduleSync(debounced: false)
                    Task { [weak authManager] in
                        await authManager?.refreshProfileIfNeeded()
                    }
                }
                scheduleBackgroundSync()
            } else {
                repository.setActiveSession(uid: TodoConfig.localUid, sessionId: nil)
                sharedListsStore.reset()
            }
        case .reauthRequired:
            sharedListsStore.reset()
            if let uid = snapshot.uid, !uid.isEmpty {
                repository.setActiveSession(uid: uid, sessionId: snapshot.sessionId)
            } else {
                repository.setUnresolvedSession()
            }
        case .guest:
            sharedListsStore.reset()
            repository.setActiveSession(uid: TodoConfig.localUid, sessionId: nil)
        }
        reconcileLocalReminders()
    }

    func onBecomeActive() {
        if authSnapshot.status == .reauthRequired && authSnapshot.uid == nil {
            authManager.reloadSessionFromStorage()
        }
        guard storageUnavailableError == nil else { return }
        repository.refreshSnapshot(notifyWidgets: true)
        reconcileLocalReminders()
        if !isXCTest && authSnapshot.status == .authenticated {
            scheduleSync(debounced: false)
            Task { [weak self] in
                await self?.sharedListsStore.refreshInventory()
            }
            Task { [weak authManager] in
                await authManager?.refreshProfileIfNeeded()
            }
        }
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
        if authSnapshot.status == .authenticated {
            scheduleSync(debounced: true)
        }
    }

    func scheduleSync(debounced: Bool) {
        guard !isXCTest, storageUnavailableError == nil, authSnapshot.status == .authenticated else { return }
        syncTask?.cancel()
        syncTask = Task { @MainActor [weak self] in
            if debounced {
                try? await Task.sleep(for: .milliseconds(700))
            }
            guard !Task.isCancelled, let self else { return }
            _ = await self.repository.syncNow()
            await self.refreshEntitlements(force: false)
        }
    }

    func syncNow() async {
        guard storageUnavailableError == nil, authSnapshot.status == .authenticated else { return }
        syncTask?.cancel()
        let shouldForceProfile = authSnapshot.profileScopeGranted != false
        Task { [authManager] in
            await authManager.refreshProfileIfNeeded(force: shouldForceProfile)
        }
        _ = await repository.syncNow()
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

    func startLogin(switchAccount: Bool = false) async {
        authManager.clearError()
        authManager.setBusy(true)
        defer { authManager.setBusy(false) }
        guard let url = authManager.beginAuthUrl(switchAccount: switchAccount) else { return }
        await performWebAuth(url: url, ephemeral: switchAccount)
    }

    func upgradeProfileScope() async {
        authManager.clearError()
        authManager.setBusy(true)
        defer { authManager.setBusy(false) }
        guard let url = authManager.beginProfileUpgradeAuthUrl() else { return }
        await performWebAuth(url: url, ephemeral: false)
    }

    private func performWebAuth(url: URL, ephemeral: Bool) async {
        do {
            let callbackURL = try await webAuthPresenter.authenticate(
                url: url,
                callbackScheme: TodoConfig.callbackScheme,
                ephemeral: ephemeral
            )
            let outcome = await authManager.completeCallback(url: callbackURL)
            if case .failure(let error) = outcome,
               !(error is SessionSwitchedError),
               authManager.snapshot.errorMessage == nil
            {
                let msg = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
                authManager.setAuthError(msg)
            }
        } catch let authError as ASWebAuthenticationSessionError where authError.code == .canceledLogin {
            // User dismissed system login sheet
        } catch {
            authManager.setAuthError(error.localizedDescription)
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
        syncTask?.cancel()
        notificationScheduler.invalidatePendingPasses()
        if enableBackgroundSync {
            backgroundSyncScheduler.cancel(identifier: TodoConfig.backgroundSyncTaskIdentifier)
        }
        repository.setActiveSession(uid: TodoConfig.localUid, sessionId: nil)
        sharedListsStore.reset()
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
            storageNamespace: "todo",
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

    func handleIncomingURL(_ url: URL) {
        if let token = SharedInviteTokenParser.extractToken(fromURL: url),
           (url.scheme?.caseInsensitiveCompare("https") == .orderedSame || url.scheme?.caseInsensitiveCompare("http") == .orderedSame)
        {
            pendingSharedInviteInput = token
            return
        }

        guard let scheme = url.scheme,
              scheme.caseInsensitiveCompare(TodoConfig.callbackScheme) == .orderedSame
        else {
            return
        }

        if url.host == nil || url.host?.isEmpty == true, url.path == TodoConfig.callbackPath {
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
            isQuickAddPresented = true
        case "open":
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
            wasOffline = !signature.isSatisfied
            return
        }
        guard signature.isSatisfied else {
            wasOffline = true
            lastNetworkPath = signature
            return
        }

        let recoveredFromOffline = wasOffline
        let routeChanged = (previous != signature)
        wasOffline = false
        lastNetworkPath = signature
        guard recoveredFromOffline || routeChanged else { return }

        let resetHook = onNetworkRouteChanged
        Task {
            await resetHook()
        }

        if storageUnavailableError == nil,
           authSnapshot.status == .authenticated,
           recoveredFromOffline || repository.snapshot.pendingMutationCount > 0 || repository.syncState.lastError != nil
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
}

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
    func deleteListAndMoveTasksToInbox(
        uid: String,
        listId: String,
        localOnly: Bool,
        createdAt: Int64,
        nowIso: String
    ) throws -> Bool {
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
    func resolveDroppedMutation(
        uid: String,
        mutationId: String,
        upsertRecord: TodoRecord?,
        deleteRecordId: String?,
        resetCursor: Bool,
        cancelDependents: Bool
    ) throws {
        throw unavailableError
    }
    func getMeta(uid: String) -> PartitionMeta { PartitionMeta(uid: uid) }
    func putMeta(_ meta: PartitionMeta) throws { throw unavailableError }
    func tryExportLocalSnapshotJson(uid: String) throws -> String { throw unavailableError }
    func exportLocalSnapshotJson(uid: String) -> String { "" }
}
