import CryptoKit
import Foundation
#if os(iOS) && TODO_FEEDBACK
import YunleFeedback
#endif
import Observation
#if canImport(WidgetKit)
import WidgetKit
#endif

nonisolated struct TodoUiSnapshot: Equatable, Sendable {
    var activeUid: String = TodoConfig.localUid
    var lists: [TodoListItem] = []
    var tasks: [TodoTaskItem] = []
    var groupPreferences: ListGroupPreferences = ListGroupPreferences()
    var pendingMutationCount: Int = 0
    var deferredTaskErrors: [String: String] = [:]
    var lastSyncedAt: Int64?

    var quickAddLists: [TodoListItem] {
        guard lists.count > 1 else { return lists }
        var latest: [String: Int64] = [:]
        func record(_ id: String, _ createdAt: String?) {
            guard let time = createdAt.flatMap(TodoSortMode.timestampMillis) else { return }
            latest[id] = max(latest[id] ?? .min, time)
        }
        for list in lists { record(list.id, list.createdAt) }
        for task in tasks {
            if let id = task.value.listId { record(id, task.createdAt) }
        }
        return lists.sorted { (latest[$0.id] ?? .min) > (latest[$1.id] ?? .min) }
    }

    var ungroupedLists: [TodoListItem] {
        groupPreferences.orderedLists(lists.filter { $0.sidebarGroup == nil }, in: nil)
    }

    func listTitle(byId listId: String?) -> String? {
        guard let listId = listId?.trimmingCharacters(in: .whitespacesAndNewlines), !listId.isEmpty else {
            return nil
        }
        let normalized = listId.lowercased()
        return lists.first { $0.id == normalized }?.value.title
    }
}

nonisolated struct SyncUiState: Equatable, Sendable {
    var isSyncing: Bool = false
    var lastError: String?
    var notices: [SyncNotice] = []
}

nonisolated struct TaskCompletionOutcome: Equatable, Sendable {
    var task: TodoTaskItem
    var spawnedNextId: String?
    var spawnedNextVersion: Int? = nil
    var spawnedNextUpdatedAt: String? = nil
}

nonisolated struct GuestMigrationOutcome: Equatable, Sendable {
    var listsMigrated: Int
    var tasksMigrated: Int
}

nonisolated struct BackupImportOutcome: Equatable, Sendable {
    var listsImported: Int
    var tasksImported: Int
    var skipped: Int
}

nonisolated enum BackupImportError: LocalizedError, Sendable {
    case invalidJson
    case unsupportedFormat
    case invalidRecords(Int)

    var errorDescription: String? {
        switch self {
        case .invalidJson:
            return "备份文件不是有效的 JSON 格式"
        case .unsupportedFormat:
            return "不支持的备份格式（需为 yunlefun/todo-backup）"
        case .invalidRecords(let count):
            return "备份文件中包含 \(count) 条格式无效或超出大小限制的记录"
        }
    }
}

@MainActor
@Observable
final class TodoRepository {
    nonisolated static let maxTitleLength = 512
    nonisolated static let maxGroupIdLength = 128
    nonisolated static let maxRecordBytes = TodoJson.maxMutationJsonbBytes

    private let localStore: TodoLocalStore
    private let syncEngine: TodoSyncEngine
    private let activeUidDefaults: UserDefaults
    private let groupPreferencesStore: ListGroupPreferencesStore
    @ObservationIgnored var onTaskCompleted: () -> Void = {}
    @ObservationIgnored var onStepCompleted: () -> Void = {}
    private let onDataChanged: () -> Void
    private let onSyncRequested: () -> Void
    private let onReauthRequired: (_ message: String?, _ uid: String, _ sessionId: String?) -> Void

    private(set) var snapshot: TodoUiSnapshot = TodoUiSnapshot()
    private(set) var syncState: SyncUiState = SyncUiState()
    private(set) var activeUid: String = TodoConfig.localUid
    private(set) var activeSessionId: String?
    private(set) var lastActionError: String?

    private struct CachedListEntry {
        let version: Int
        let createdAt: String?
        let updatedAt: String
        let valueJson: String
        let item: TodoListItem
    }

    private struct CachedTaskEntry {
        let version: Int
        let createdAt: String?
        let updatedAt: String
        let valueJson: String
        let item: TodoTaskItem
    }

    @ObservationIgnored private var syncGeneration = 0
    @ObservationIgnored private var hasResolvedSession: Bool
    @ObservationIgnored private var parsedCacheUid: String?
    @ObservationIgnored private var parsedListCache: [String: CachedListEntry] = [:]
    @ObservationIgnored private var parsedTaskCache: [String: CachedTaskEntry] = [:]

    private var isLocalOnly: Bool {
        activeUid == TodoConfig.localUid
    }

    init(
        localStore: TodoLocalStore,
        syncEngine: TodoSyncEngine,
        activeUidDefaults: UserDefaults? = nil,
        waitForSession: Bool = false,
        onDataChanged: @escaping () -> Void = {
            #if canImport(WidgetKit)
            WidgetCenter.shared.reloadAllTimelines()
            #endif
        },
        onSyncRequested: @escaping () -> Void = {},
        onReauthRequired: @escaping (_ message: String?, _ uid: String, _ sessionId: String?) -> Void = { _, _, _ in }
    ) {
        self.localStore = localStore
        self.syncEngine = syncEngine
        let defaults = activeUidDefaults ?? TodoConfig.sharedDefaults
        self.activeUidDefaults = defaults
        self.groupPreferencesStore = ListGroupPreferencesStore(defaults: defaults)
        self.onDataChanged = onDataChanged
        self.onSyncRequested = onSyncRequested
        self.onReauthRequired = onReauthRequired
        // The app resolves auth immediately. Avoid decoding the guest partition
        // before we know which account (if any) is allowed to display its data.
        self.hasResolvedSession = !waitForSession
        if !waitForSession { refreshSnapshot() }
    }

    func setUnresolvedSession() {
        hasResolvedSession = false
        parsedCacheUid = nil
        parsedListCache.removeAll()
        parsedTaskCache.removeAll()
        TodoConfig.writeSharedActiveUidUnresolved(defaults: activeUidDefaults)
        activeUid = TodoConfig.localUid
        activeSessionId = nil
        #if os(iOS) && TODO_FEEDBACK
        AutomaticIncidents.shared.syncFailed(false)
        #endif
        syncState = SyncUiState()
        lastActionError = nil
        snapshot = TodoUiSnapshot(activeUid: TodoConfig.localUid)
        onDataChanged()
    }

    func clearActionError() {
        lastActionError = nil
    }

    func setActiveSession(uid: String, sessionId: String?) {
        let targetUid = uid.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? TodoConfig.localUid : uid
        let normalizedSessionId = targetUid == TodoConfig.localUid ? nil : sessionId
        TodoConfig.writeSharedActiveUid(targetUid, defaults: activeUidDefaults)
        if hasResolvedSession && activeUid == targetUid && activeSessionId == normalizedSessionId {
            return
        }
        hasResolvedSession = true
        activeUid = targetUid
        activeSessionId = normalizedSessionId
        #if os(iOS) && TODO_FEEDBACK
        AutomaticIncidents.shared.syncFailed(false)
        #endif
        syncState = SyncUiState()
        lastActionError = nil
        snapshot = buildSnapshot(uid: targetUid)
        onDataChanged()
    }

    func refreshSnapshot(notifyWidgets: Bool = false) {
        guard hasResolvedSession else { return }
        snapshot = buildSnapshot(uid: activeUid)
        if notifyWidgets {
            onDataChanged()
        }
    }

    @discardableResult
    func applyAuthoritativeServerRecord(uid: String, record: TodoRecord) -> Bool {
        guard activeUid == uid else { return false }
        do {
            try localStore.applyAuthoritativeAttachmentRecord(uid: uid, serverRecord: record)
            snapshot = buildSnapshot(uid: uid)
            onDataChanged()
            return true
        } catch {
            lastActionError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            return false
        }
    }

    func clearSyncNotices() {
        syncState.lastError = nil
        syncState.notices = []
    }

    @discardableResult
    func syncNow() async -> Result<SyncRunResult, Error> {
        let uid = activeUid
        let sessionId = activeSessionId
        if uid == TodoConfig.localUid {
            return .failure(NSError(domain: "YunTodo", code: 0, userInfo: [NSLocalizedDescriptionKey: "当前处于本地离线模式"]))
        }

        syncGeneration += 1
        let generation = syncGeneration
        syncState.isSyncing = true
        syncState.lastError = nil

        do {
            let sent = groupPreferencesStore.load(uid: uid)
            let result = try await syncEngine.syncPartition(uid: uid, expectedSessionId: sessionId, sidebar: sent)
            if activeUid == uid && activeSessionId == sessionId {
                if let remote = result.sidebar {
                    var latest = groupPreferencesStore.load(uid: uid)
                    latest.accept(remote, sent: sent)
                    groupPreferencesStore.save(latest, uid: uid)
                }
                #if os(iOS) && TODO_FEEDBACK
                AutomaticIncidents.shared.syncFailed(false)
                #endif
                snapshot = buildSnapshot(uid: uid)
                syncState = SyncUiState(
                    isSyncing: false,
                    lastError: nil,
                    notices: result.notices
                )
                onDataChanged()
            }
            return .success(result)
        } catch where TodoSyncEngine.isCancellation(error) {
            if activeUid == uid && activeSessionId == sessionId {
                if generation == syncGeneration {
                    snapshot = buildSnapshot(uid: uid)
                    syncState.isSyncing = false
                }
                if let failure = error as? SyncRunFailure {
                    syncState.notices.append(contentsOf: failure.notices)
                }
            }
            return .failure(error)
        } catch let failure as SyncRunFailure {
            let underlying = failure.underlying
            if underlying is SessionSwitchedError {
                return .failure(underlying)
            }
            if let reauth = underlying as? ReauthRequiredError {
                onReauthRequired(reauth.message, uid, sessionId)
            } else if let mismatch = underlying as? SubjectMismatchError {
                onReauthRequired(mismatch.errorDescription, uid, sessionId)
            } else if let apiError = underlying as? TodoApiError, apiError.status == 401 {
                onReauthRequired(apiError.message, uid, sessionId)
            }
            #if os(iOS) && TODO_FEEDBACK
            recordSyncIncident(underlying, uid: uid, sessionId: sessionId)
            #endif
            updateSyncFailureIfActive(
                uid: uid,
                sessionId: sessionId,
                errorMessage: failure.errorDescription,
                additionalNotices: failure.notices
            )
            return .failure(failure)
        } catch let error as SessionSwitchedError {
            return .failure(error)
        } catch let error as ReauthRequiredError {
            onReauthRequired(error.message, uid, sessionId)
            updateSyncFailureIfActive(uid: uid, sessionId: sessionId, errorMessage: error.message)
            return .failure(error)
        } catch let error as SubjectMismatchError {
            onReauthRequired(error.errorDescription, uid, sessionId)
            updateSyncFailureIfActive(uid: uid, sessionId: sessionId, errorMessage: error.errorDescription)
            return .failure(error)
        } catch let error as TodoApiError {
            if error.status == 401 {
                onReauthRequired(error.message, uid, sessionId)
            }
            updateSyncFailureIfActive(uid: uid, sessionId: sessionId, errorMessage: error.message)
            return .failure(error)
        } catch {
            #if os(iOS) && TODO_FEEDBACK
            recordSyncIncident(error, uid: uid, sessionId: sessionId)
            #endif
            let message = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            updateSyncFailureIfActive(uid: uid, sessionId: sessionId, errorMessage: message)
            return .failure(error)
        }
    }

    #if os(iOS) && TODO_FEEDBACK
    private func recordSyncIncident(_ error: Error, uid: String, sessionId: String?) {
        guard activeUid == uid, activeSessionId == sessionId,
              !(error is ReauthRequiredError), !(error is SubjectMismatchError),
              (error as? TodoApiError)?.status != 401,
              (error as? URLError)?.code != .notConnectedToInternet else { return }
        AutomaticIncidents.shared.syncFailed(true)
    }
    #endif

    private func updateSyncFailureIfActive(
        uid: String,
        sessionId: String?,
        errorMessage: String?,
        additionalNotices: [SyncNotice] = []
    ) {
        guard activeUid == uid && activeSessionId == sessionId else { return }
        snapshot = buildSnapshot(uid: uid)
        syncState.isSyncing = false
        syncState.lastError = errorMessage
        if !additionalNotices.isEmpty {
            syncState.notices.append(contentsOf: additionalNotices)
        }
    }

    // MARK: - Local -> Cloud Migration

    func localGuestListCount() -> Int {
        let targetUid = activeUid
        guard targetUid != TodoConfig.localUid else { return 0 }
        return loadSnapshotLists(uid: TodoConfig.localUid).filter { list in
            let destId = Self.deterministicMigrationId(namespace: targetUid, sourceId: list.id)
            return localStore.getRecord(uid: targetUid, id: destId) == nil
        }.count
    }

    func localGuestTaskCount() -> Int {
        let targetUid = activeUid
        guard targetUid != TodoConfig.localUid else { return 0 }
        return loadSnapshotTasks(uid: TodoConfig.localUid).filter { task in
            let destId = Self.deterministicMigrationId(namespace: targetUid, sourceId: task.id)
            return localStore.getRecord(uid: targetUid, id: destId) == nil
        }.count
    }

    func localGuestMigratableCount() -> Int {
        localGuestListCount() + localGuestTaskCount()
    }

    @discardableResult
    func migrateLocalTasksToActiveAccount() -> Int {
        migrateLocalGuestDataToActiveAccount().tasksMigrated
    }

    @discardableResult
    func migrateLocalGuestDataToActiveAccount() -> GuestMigrationOutcome {
        let targetUid = activeUid
        guard targetUid != TodoConfig.localUid else {
            return GuestMigrationOutcome(listsMigrated: 0, tasksMigrated: 0)
        }

        let localLists = loadSnapshotLists(uid: TodoConfig.localUid)
        let localTasks = loadSnapshotTasks(uid: TodoConfig.localUid)
        guard !localLists.isEmpty || !localTasks.isEmpty else {
            return GuestMigrationOutcome(listsMigrated: 0, tasksMigrated: 0)
        }

        var liveListIdMap: [String: String] = [:]
        var listsMigrated = 0
        var tasksMigrated = 0
        do {
            for list in localLists {
                let destListId = Self.deterministicMigrationId(namespace: targetUid, sourceId: list.id)
                let existing = localStore.getRecord(uid: targetUid, id: destListId)
                if existing == nil {
                    try syncEngine.enqueueMutation(
                        uid: targetUid,
                        id: destListId,
                        kind: .list,
                        expectedVersion: 0,
                        valueJson: list.value.rawJson,
                        localOnly: false,
                        mutationIdOverride: Self.deterministicMigrationId(namespace: "\(targetUid):mut", sourceId: list.id)
                    )
                    liveListIdMap[list.id] = destListId
                    listsMigrated += 1
                } else if let existing, existing.deletedAt == nil, existing.valueJson != nil {
                    liveListIdMap[list.id] = destListId
                }
            }

            for task in localTasks {
                let destTaskId = Self.deterministicMigrationId(namespace: targetUid, sourceId: task.id)
                if localStore.getRecord(uid: targetUid, id: destTaskId) != nil {
                    continue
                }
                let mappedListId = task.value.listId.flatMap { liveListIdMap[$0] }
                let valueJson: String = if task.value.listId != mappedListId {
                    TodoJson.updateTaskJson(
                        existingRawJson: task.value.rawJson,
                        listId: .set(mappedListId)
                    )
                } else {
                    task.value.rawJson
                }
                try syncEngine.enqueueMutation(
                    uid: targetUid,
                    id: destTaskId,
                    kind: .task,
                    expectedVersion: 0,
                    valueJson: valueJson,
                    localOnly: false,
                    mutationIdOverride: Self.deterministicMigrationId(namespace: "\(targetUid):mut", sourceId: task.id)
                )
                tasksMigrated += 1
            }

            snapshot = buildSnapshot(uid: targetUid)
            if listsMigrated > 0 || tasksMigrated > 0 {
                notifyMutated()
            }
            return GuestMigrationOutcome(listsMigrated: listsMigrated, tasksMigrated: tasksMigrated)
        } catch {
            lastActionError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            snapshot = buildSnapshot(uid: targetUid)
            if listsMigrated > 0 || tasksMigrated > 0 {
                notifyMutated()
            }
            return GuestMigrationOutcome(listsMigrated: listsMigrated, tasksMigrated: tasksMigrated)
        }
    }

    // MARK: - Task CRUD

    func getTask(taskId: String) -> TodoTaskItem? {
        let normalized = taskId.lowercased()
        return snapshot.tasks.first { $0.id == normalized }
            ?? loadSnapshotTasks(uid: activeUid).first { $0.id == normalized }
    }

    @discardableResult
    func createTask(
        title: String,
        listId: String? = nil,
        important: Bool = false,
        dueDateKey: String? = nil,
        noteText: String? = nil,
        reminderDateTime: TodoDateTime? = nil,
        isReminderOn: Bool = false,
        additionalReminders: [TodoReminderEntry] = [],
        recurrence: TodoRecurrence? = nil,
        myDayDate: String? = nil,
        tags: [String] = [],
        linkedResources: [TodoLinkedResource] = [],
        explicitId: String? = nil
    ) -> TodoTaskItem? {
        if let rawExplicit = explicitId?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
           !rawExplicit.isEmpty,
           let existing = getTask(taskId: rawExplicit)
        {
            lastActionError = nil
            return existing
        }

        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            lastActionError = "待办标题不能为空"
            return nil
        }
        guard trimmed.unicodeScalars.count <= Self.maxTitleLength else {
            lastActionError = "待办标题不能超过 \(Self.maxTitleLength) 个字符"
            return nil
        }
        let valueJson = TodoJson.buildNewTaskJson(
            title: trimmed,
            listId: listId,
            importance: important ? .high : .normal,
            dueDateKey: dueDateKey,
            noteText: noteText,
            reminderDateTime: reminderDateTime,
            isReminderOn: isReminderOn,
            additionalReminders: additionalReminders,
            recurrence: recurrence,
            myDayDate: myDayDate,
            tags: tags,
            linkedResources: linkedResources
        )
        guard TodoJson.fitsMutationPayloadLimit(valueJson) else {
            lastActionError = "待办内容超过云同步单条大小限制（64 KB）"
            return nil
        }

        do {
            let normalizedExplicit = explicitId?
                .trimmingCharacters(in: .whitespacesAndNewlines)
                .lowercased()
            let id = (normalizedExplicit?.isEmpty == false)
                ? normalizedExplicit!
                : UUID().uuidString.lowercased()
            let record = try syncEngine.enqueueMutation(
                uid: activeUid,
                id: id,
                kind: .task,
                expectedVersion: 0,
                valueJson: valueJson,
                localOnly: isLocalOnly
            )
            lastActionError = nil
            snapshot = buildSnapshot(uid: activeUid)
            notifyMutated()
            return toTaskItem(record)
        } catch {
            lastActionError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            return nil
        }
    }

    @discardableResult
    func toggleTaskCompleted(taskId: String, today: Date = Date()) -> TodoTaskItem? {
        toggleTaskCompletedWithOutcome(taskId: taskId, today: today)?.task
    }

    func toggleTaskCompletedWithOutcome(taskId: String, today: Date = Date()) -> TaskCompletionOutcome? {
        do {
            let result = try syncEngine.applyTaskCompletionTransition(
                uid: activeUid,
                taskId: taskId,
                localOnly: isLocalOnly,
                targetStatus: nil,
                today: today
            )
            guard let result, let parentTask = toTaskItem(result.updatedParent) else {
                lastActionError = "待办内容超出大小限制或记录不存在"
                return nil
            }
            lastActionError = nil
            snapshot = buildSnapshot(uid: activeUid)
            notifyMutated()
            if result.newlyCompleted { onTaskCompleted() }
            return TaskCompletionOutcome(
                task: parentTask,
                spawnedNextId: result.spawnedSuccessor?.id,
                spawnedNextVersion: result.spawnedSuccessor?.version,
                spawnedNextUpdatedAt: result.spawnedSuccessor?.updatedAt
            )
        } catch {
            lastActionError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            return nil
        }
    }

    @discardableResult
    func setTaskStatus(taskId: String, status: TodoStatus, today: Date = Date(), isUndo: Bool = false) -> TodoTaskItem? {
        do {
            let result = try syncEngine.applyTaskCompletionTransition(
                uid: activeUid,
                taskId: taskId,
                localOnly: isLocalOnly,
                targetStatus: status,
                today: today
            )
            guard let result, let task = toTaskItem(result.updatedParent) else {
                return nil
            }
            lastActionError = nil
            snapshot = buildSnapshot(uid: activeUid)
            notifyMutated()
            if !isUndo && result.newlyCompleted { onTaskCompleted() }
            return task
        } catch {
            lastActionError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            return nil
        }
    }

    @discardableResult
    func toggleTaskImportant(taskId: String) -> TodoTaskItem? {
        do {
            let record = try syncEngine.enqueuePatch(
                uid: activeUid,
                id: taskId,
                kind: .task,
                localOnly: isLocalOnly
            ) { persisted in
                guard let persisted, persisted.deletedAt == nil, let rawJson = persisted.valueJson,
                      let parsed = TodoJson.parseTaskValue(rawJson)
                else {
                    return .abort
                }
                let nextImportance: TodoImportance = parsed.isImportant ? .normal : .high
                let nextJson = TodoJson.updateTaskJson(existingRawJson: rawJson, importance: nextImportance)
                guard TodoJson.fitsMutationPayloadLimit(nextJson) else { return .abort }
                return .apply(valueJson: nextJson)
            }
            guard let record else {
                lastActionError = "无法更新重要状态（内容可能超出大小限制）"
                return nil
            }
            lastActionError = nil
            snapshot = buildSnapshot(uid: activeUid)
            notifyMutated()
            return toTaskItem(record)
        } catch {
            lastActionError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            return nil
        }
    }

    @discardableResult
    func toggleTaskMyDay(taskId: String, today: Date = Date()) -> TodoTaskItem? {
        let todayKey = TodoDateUtils.todayKey(today: today)
        do {
            let record = try syncEngine.enqueuePatch(
                uid: activeUid,
                id: taskId,
                kind: .task,
                localOnly: isLocalOnly
            ) { persisted in
                guard let persisted, persisted.deletedAt == nil, let rawJson = persisted.valueJson,
                      let parsed = TodoJson.parseTaskValue(rawJson)
                else {
                    return .abort
                }
                let nextMyDay: String? = parsed.isInMyDay(today: today) ? nil : todayKey
                let nextJson = TodoJson.updateTaskJson(existingRawJson: rawJson, myDayDate: .set(nextMyDay))
                guard TodoJson.fitsMutationPayloadLimit(nextJson) else { return .abort }
                return .apply(valueJson: nextJson)
            }
            guard let record else {
                lastActionError = "无法更新「我的一天」状态"
                return nil
            }
            lastActionError = nil
            snapshot = buildSnapshot(uid: activeUid)
            notifyMutated()
            return toTaskItem(record)
        } catch {
            lastActionError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            return nil
        }
    }

    @discardableResult
    func updateTask(
        taskId: String,
        title: String? = nil,
        completed: Bool? = nil,
        important: Bool? = nil,
        listId: OptionalPatch<String?> = .unchanged,
        dueDateKey: OptionalPatch<String?> = .unchanged,
        noteText: OptionalPatch<String?> = .unchanged,
        reminderDateTime: OptionalPatch<TodoDateTime?> = .unchanged,
        isReminderOn: OptionalPatch<Bool> = .unchanged,
        additionalReminders: OptionalPatch<[TodoReminderEntry]> = .unchanged,
        reminders: OptionalPatch<[TodoReminderEntry]> = .unchanged,
        recurrence: OptionalPatch<TodoRecurrence?> = .unchanged,
        myDayDate: OptionalPatch<String?> = .unchanged,
        tags: OptionalPatch<[String]> = .unchanged,
        checklistItems: OptionalPatch<[TodoChecklistItem]> = .unchanged,
        checklistChanges: [TodoChecklistChange] = [],
        sortOrder: OptionalPatch<Double?> = .unchanged,
        today: Date = Date()
    ) -> TodoTaskItem? {
        if let title {
            let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else {
                lastActionError = "待办标题不能为空"
                return nil
            }
            guard trimmed.unicodeScalars.count <= Self.maxTitleLength else {
                lastActionError = "待办标题不能超过 \(Self.maxTitleLength) 个字符"
                return nil
            }
        }

        do {
            var rejectedBySize = false
            var checkedStep = false
            let result = try syncEngine.mutateTaskAndSpawnRecurrenceIfNeeded(
                uid: activeUid,
                taskId: taskId,
                localOnly: isLocalOnly,
                today: today
            ) { persisted in
                guard let persisted, persisted.deletedAt == nil, let rawJson = persisted.valueJson,
                      let currentParsed = TodoJson.parseTaskValue(rawJson)
                else {
                    return .abort
                }

                let resolvedChecklistPatch: OptionalPatch<[TodoChecklistItem]>
                if !checklistChanges.isEmpty {
                    let merged = Self.applyChecklistChanges(checklistChanges, to: currentParsed.checklistItems)
                    resolvedChecklistPatch = .set(merged)
                } else {
                    resolvedChecklistPatch = checklistItems
                }
                if case .set(let next) = resolvedChecklistPatch {
                    // Count by identity so reordering duplicate legacy steps stays silent.
                    func key(_ item: TodoChecklistItem) -> String {
                        item.id.map { "id:" + $0 } ?? "name:" + item.displayName
                    }
                    let previous = currentParsed.checklistItems
                    let open = Set(previous.filter { !$0.isChecked }.map(key))
                    let checked = Dictionary(grouping: previous.filter(\.isChecked), by: key)
                    checkedStep = Dictionary(grouping: next.filter(\.isChecked), by: key).contains { id, items in
                        open.contains(id) && items.count > (checked[id]?.count ?? 0)
                    }
                }

                let nextJson = TodoJson.updateTaskJson(
                    existingRawJson: rawJson,
                    title: title,
                    status: completed.map { $0 ? .completed : .notStarted },
                    listId: listId,
                    importance: important.map { $0 ? .high : .normal },
                    dueDateKey: dueDateKey,
                    noteText: noteText,
                    reminderDateTime: reminderDateTime,
                    isReminderOn: isReminderOn,
                    additionalReminders: additionalReminders,
                    reminders: reminders,
                    recurrence: recurrence,
                    myDayDate: myDayDate,
                    tags: tags,
                    checklistItems: resolvedChecklistPatch,
                    sortOrder: sortOrder
                )
                guard TodoJson.fitsMutationPayloadLimit(nextJson) else {
                    rejectedBySize = true
                    return .abort
                }

                return .apply(valueJson: nextJson)
            }
            guard let result else {
                lastActionError = rejectedBySize
                    ? "保存失败：待办内容超过云同步单条大小限制（64 KB）"
                    : "保存失败：原待办记录已不存在"
                return nil
            }
            lastActionError = nil
            snapshot = buildSnapshot(uid: activeUid)
            notifyMutated()
            if result.newlyCompleted { onTaskCompleted() }
            else if checkedStep { onStepCompleted() }
            return toTaskItem(result.updatedParent)
        } catch {
            lastActionError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            return nil
        }
    }

    @discardableResult
    func snoozeTaskReminder(
        taskId: String,
        reminderId: String = TodoReminderEntry.primaryId,
        snoozeUntil: Date
    ) -> TodoTaskItem? {
        guard let existing = getTask(taskId: taskId) else { return nil }
        let snoozed = TodoDateUtils.encodeLocalReminderDateTime(snoozeUntil)
        let current = existing.value.effectiveReminders
        var replaced = false
        var nextEntries = current.map { entry -> TodoReminderEntry in
            if entry.id == reminderId {
                replaced = true
                return TodoReminderEntry(id: entry.id, dateTime: snoozed.dateTime, timeZone: snoozed.timeZone)
            }
            return entry
        }
        if !replaced {
            let newId = (reminderId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || reminderId.lowercased() == TodoReminderEntry.primaryId)
                ? TodoReminderEntry.primaryId
                : reminderId
            nextEntries.append(TodoReminderEntry(id: newId, dateTime: snoozed.dateTime, timeZone: snoozed.timeZone))
        }
        return updateTask(taskId: taskId, reminders: .set(nextEntries))
    }

    @discardableResult
    func reorderTasks(orderedTasks: [TodoTaskItem], fromOffsets: IndexSet, toOffset: Int) -> Bool {
        guard !orderedTasks.isEmpty, !fromOffsets.isEmpty else { return false }
        var reordered = orderedTasks
        reordered.move(fromOffsets: fromOffsets, toOffset: toOffset)

        let step = 1024.0
        let minGap = 1e-4
        var updates: [(id: String, sortOrder: Double)] = []

        // A drag can start in a different sort mode. A midpoint only preserves
        // the visible order when the other rows already have increasing ranks.
        let remaining = orderedTasks.enumerated().filter { !fromOffsets.contains($0.offset) }
        let ranks = remaining.compactMap { $0.element.value.sortOrder }
        if fromOffsets.count == 1, ranks.count == remaining.count, ranks.allSatisfy(\.isFinite),
           zip(ranks, ranks.dropFirst()).allSatisfy({ $0 < $1 }),
           let sourceIdx = fromOffsets.first,
           orderedTasks.indices.contains(sourceIdx)
        {
            let movedId = orderedTasks[sourceIdx].id
            if let destIndex = reordered.firstIndex(where: { $0.id == movedId }) {
                let prev = destIndex > 0 ? reordered[destIndex - 1] : nil
                let next = destIndex + 1 < reordered.count ? reordered[destIndex + 1] : nil
                let prevOrder = prev?.value.sortOrder.flatMap { $0.isFinite ? $0 : nil }
                let nextOrder = next?.value.sortOrder.flatMap { $0.isFinite ? $0 : nil }

                if prev != nil, next != nil, let prevOrder, let nextOrder, nextOrder - prevOrder >= minGap {
                    updates.append((movedId, (prevOrder + nextOrder) / 2.0))
                } else if prev == nil, let nextOrder {
                    updates.append((movedId, nextOrder - step))
                } else if next == nil, let prevOrder {
                    updates.append((movedId, prevOrder + step))
                }
            }
        }

        if updates.isEmpty {
            for (index, item) in reordered.enumerated() {
                let targetOrder = Double(index + 1) * step
                if item.value.sortOrder != targetOrder {
                    updates.append((item.id, targetOrder))
                }
            }
        }

        guard !updates.isEmpty else { return reordered != orderedTasks }
        var allOk = true
        for update in updates {
            if updateTask(taskId: update.id, sortOrder: .set(update.sortOrder)) == nil {
                allOk = false
            }
        }
        return allOk
    }

    @discardableResult
    func addChecklistItem(taskId: String, displayName: String) -> TodoTaskItem? {
        let trimmed = displayName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard isValidTitle(trimmed) else { return nil }
        return mutateTaskChecklist(taskId: taskId) { existing in
            existing + [TodoChecklistItem(id: UUID().uuidString.lowercased(), displayName: trimmed, isChecked: false)]
        }
    }

    @discardableResult
    func toggleChecklistItem(taskId: String, itemIndex: Int) -> TodoTaskItem? {
        mutateTaskChecklist(taskId: taskId) { existing in
            guard existing.indices.contains(itemIndex) else { return nil }
            var copy = existing
            copy[itemIndex].isChecked.toggle()
            return copy
        }
    }

    @discardableResult
    func removeChecklistItem(taskId: String, itemIndex: Int) -> TodoTaskItem? {
        mutateTaskChecklist(taskId: taskId) { existing in
            guard existing.indices.contains(itemIndex) else { return nil }
            var copy = existing
            copy.remove(at: itemIndex)
            return copy
        }
    }

    @discardableResult
    func reorderChecklistItems(taskId: String, fromOffsets: IndexSet, toOffset: Int) -> TodoTaskItem? {
        mutateTaskChecklist(taskId: taskId) { existing in
            guard existing.count > 1, !fromOffsets.isEmpty else { return nil }
            var copy = existing
            copy.move(fromOffsets: fromOffsets, toOffset: toOffset)
            guard copy != existing else { return nil }
            return copy
        }
    }

    @discardableResult
    func moveChecklistItem(taskId: String, fromIndex: Int, toIndex: Int) -> TodoTaskItem? {
        mutateTaskChecklist(taskId: taskId) { existing in
            guard existing.count > 1, existing.indices.contains(fromIndex) else { return nil }
            let targetIndex = min(max(0, toIndex), existing.count - 1)
            guard fromIndex != targetIndex else { return nil }
            var copy = existing
            let moved = copy.remove(at: fromIndex)
            copy.insert(moved, at: targetIndex)
            return copy
        }
    }

    private func mutateTaskChecklist(
        taskId: String,
        transform: ([TodoChecklistItem]) -> [TodoChecklistItem]?
    ) -> TodoTaskItem? {
        do {
            let record = try syncEngine.enqueuePatch(
                uid: activeUid,
                id: taskId,
                kind: .task,
                localOnly: isLocalOnly
            ) { persisted in
                guard let persisted, persisted.deletedAt == nil, let rawJson = persisted.valueJson,
                      let parsed = TodoJson.parseTaskValue(rawJson),
                      let nextItems = transform(parsed.checklistItems)
                else {
                    return .abort
                }
                let nextJson = TodoJson.updateTaskJson(
                    existingRawJson: rawJson,
                    checklistItems: .set(nextItems)
                )
                guard TodoJson.fitsMutationPayloadLimit(nextJson) else { return .abort }
                return .apply(valueJson: nextJson)
            }
            guard let record else { return nil }
            lastActionError = nil
            snapshot = buildSnapshot(uid: activeUid)
            notifyMutated()
            return toTaskItem(record)
        } catch {
            lastActionError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            return nil
        }
    }

    @discardableResult
    func deleteTask(taskId: String) -> Bool {
        do {
            let deleted = try syncEngine.enqueuePatch(
                uid: activeUid,
                id: taskId,
                kind: .task,
                localOnly: isLocalOnly
            ) { persisted in
                guard let persisted, persisted.deletedAt == nil else {
                    return .abort
                }
                return .apply(valueJson: nil)
            }
            if deleted != nil {
                lastActionError = nil
                snapshot = buildSnapshot(uid: activeUid)
                notifyMutated()
                return true
            }
            return false
        } catch {
            lastActionError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            return false
        }
    }

    func previewLocalCompletedCleanup(preset: CompletedCleanupPreset, now: Date = Date()) -> CompletedCleanupExecutionSummary {
        let matched = CompletedCleanupTimestampHelper.filterCompletedTasks(snapshot.tasks, preset: preset, now: now)
        return CompletedCleanupExecutionSummary(
            matchedCount: matched.count,
            deletedCount: 0,
            affectedAttachmentCount: 0,
            isCloud: false
        )
    }

    @discardableResult
    func executeLocalCompletedCleanup(preset: CompletedCleanupPreset, now: Date = Date()) -> CompletedCleanupExecutionSummary {
        let targets = CompletedCleanupTimestampHelper.filterCompletedTasks(snapshot.tasks, preset: preset, now: now)
        var deletedCount = 0
        for target in targets {
            if deleteTask(taskId: target.id) {
                deletedCount += 1
            }
        }
        return CompletedCleanupExecutionSummary(
            matchedCount: targets.count,
            deletedCount: deletedCount,
            affectedAttachmentCount: 0,
            isCloud: false
        )
    }

    @discardableResult
    func undoStatusTransition(
        taskId: String,
        previousStatus: TodoStatus,
        spawnedChildId: String?,
        expectedCurrentVersion: Int? = nil,
        expectedCurrentUpdatedAt: String? = nil,
        expectedChildVersion: Int? = nil,
        expectedChildUpdatedAt: String? = nil
    ) -> Bool {
        do {
            let restoredRecord = try syncEngine.enqueuePatch(
                uid: activeUid,
                id: taskId,
                kind: .task,
                localOnly: isLocalOnly
            ) { persisted in
                guard let persisted, persisted.deletedAt == nil,
                      let rawJson = persisted.valueJson,
                      let parsed = TodoJson.parseTaskValue(rawJson)
                else {
                    return .abort
                }
                if previousStatus != .completed {
                    guard parsed.status == .completed else { return .abort }
                } else {
                    guard parsed.status != .completed else { return .abort }
                }
                if let expectedCurrentVersion, persisted.version != expectedCurrentVersion {
                    return .abort
                }
                if let expectedCurrentUpdatedAt, persisted.updatedAt != expectedCurrentUpdatedAt {
                    return .abort
                }
                let nextJson = TodoJson.updateTaskJson(existingRawJson: rawJson, status: previousStatus)
                guard TodoJson.fitsMutationPayloadLimit(nextJson) else {
                    return .abort
                }
                return .apply(valueJson: nextJson)
            }
            guard let restoredRecord, let restored = toTaskItem(restoredRecord) else {
                return false
            }
            if let spawnedChildId, previousStatus != .completed {
                _ = try? syncEngine.enqueuePatch(
                    uid: activeUid,
                    id: spawnedChildId,
                    kind: .task,
                    localOnly: isLocalOnly
                ) { persisted in
                    guard let persisted, persisted.deletedAt == nil,
                          let rawJson = persisted.valueJson,
                          let parsed = TodoJson.parseTaskValue(rawJson),
                          parsed.status == .notStarted
                    else {
                        return .abort
                    }
                    if let expectedChildVersion, persisted.version != expectedChildVersion {
                        return .abort
                    }
                    if let expectedChildUpdatedAt, persisted.updatedAt != expectedChildUpdatedAt {
                        return .abort
                    }
                    return .apply(valueJson: nil)
                }
            }
            lastActionError = nil
            snapshot = buildSnapshot(uid: activeUid)
            notifyMutated()
            return restored.value.status == previousStatus
        } catch {
            lastActionError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            return false
        }
    }

    /// Restore a previously deleted task (used for undo delete).
    @discardableResult
    func restoreDeletedTask(_ task: TodoTaskItem) -> TodoTaskItem? {
        guard TodoJson.fitsMutationPayloadLimit(task.value.rawJson) else { return nil }
        do {
            let id = UUID().uuidString.lowercased()
            let record = try syncEngine.enqueueMutation(
                uid: activeUid,
                id: id,
                kind: .task,
                expectedVersion: 0,
                valueJson: task.value.rawJson,
                localOnly: isLocalOnly
            )
            snapshot = buildSnapshot(uid: activeUid)
            notifyMutated()
            return toTaskItem(record)
        } catch {
            lastActionError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            return nil
        }
    }

    // MARK: - List & Group CRUD

    @discardableResult
    func createList(title: String, group: TodoListGroupRef? = nil) -> TodoListItem? {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard isValidTitle(trimmed) else { return nil }
        var normalizedGroup: TodoListGroupRef?
        if let group {
            guard let sanitized = sanitizeGroupRef(group) else { return nil }
            normalizedGroup = sanitized
        }
        let valueJson = TodoJson.buildListJson(
            title: trimmed,
            group: normalizedGroup != nil ? .set(normalizedGroup) : .unchanged
        )
        guard TodoJson.fitsMutationPayloadLimit(valueJson) else { return nil }

        do {
            let id = UUID().uuidString.lowercased()
            let created = try syncEngine.enqueueMutation(
                uid: activeUid,
                id: id,
                kind: .list,
                expectedVersion: 0,
                valueJson: valueJson,
                localOnly: isLocalOnly
            )
            if let normalizedGroup {
                expandGroupIfCollapsed(groupId: normalizedGroup.id, uid: activeUid)
            }
            snapshot = buildSnapshot(uid: activeUid)
            notifyMutated()
            return toListItem(created)
        } catch {
            lastActionError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            return nil
        }
    }

    @discardableResult
    func renameList(listId: String, title: String) -> TodoListItem? {
        updateList(listId: listId, title: title, group: .unchanged)
    }

    @discardableResult
    func setListGroup(listId: String, group: TodoListGroupRef?) -> TodoListItem? {
        updateList(listId: listId, title: nil, group: .set(group))
    }

    /// Membership uses a list mutation. The first sync page carries the pending position.
    @discardableResult
    func moveSidebarItem(
        _ item: ListSidebarItemID,
        toGroupId groupId: String? = nil,
        before nextItem: ListSidebarItemID?,
        expectedUid: String
    ) -> Bool {
        guard expectedUid == activeUid, item != nextItem else { return false }
        // Resolve anchors and membership against the latest snapshot, even if sync ran mid-drag.
        let buckets = ListGroupPreferencesStore.buildBuckets(lists: snapshot.lists, prefs: snapshot.groupPreferences)
        let group: TodoListGroupRef?
        let siblings: [ListSidebarItemID]
        if let groupId {
            guard case .list = item, let bucket = buckets.first(where: { $0.id == groupId }) else { return false }
            group = bucket.group
            siblings = bucket.lists.map { .list($0.id) }
        } else {
            group = nil
            siblings = snapshot.groupPreferences.orderedRootItems(groups: buckets, ungrouped: snapshot.ungroupedLists)
        }

        var order = siblings.filter { $0 != item }
        if let nextItem {
            guard let index = order.firstIndex(of: nextItem) else { return false }
            order.insert(item, at: index)
        } else {
            order.append(item)
        }
        guard order != siblings else { return false }
        var membershipChanged = false
        switch item {
        case .group:
            guard siblings.contains(item) else { return false }
        case .list(let listId):
            guard let source = snapshot.lists.first(where: { $0.id == listId }) else { return false }
            if source.sidebarGroup?.id != groupId {
                guard setListGroup(listId: listId, group: group) != nil else { return false }
                membershipChanged = true
            }
        }

        // Moving the last child can remove its old folder from the snapshot.
        var prefs = snapshot.groupPreferences
        prefs.setSidebarOrder(order, in: groupId, currentLists: snapshot.lists)
        prefs.markMoved([item.wireKey])
        groupPreferencesStore.save(prefs, uid: activeUid)
        snapshot.groupPreferences = prefs
        if !membershipChanged && !isLocalOnly { onSyncRequested() }
        return true
    }

    @discardableResult
    func updateList(
        listId: String,
        title: String? = nil,
        group: OptionalPatch<TodoListGroupRef?> = .unchanged
    ) -> TodoListItem? {
        let trimmedTitle = title?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let trimmedTitle, !isValidTitle(trimmedTitle) {
            return nil
        }
        let resolvedGroupPatch: OptionalPatch<TodoListGroupRef?>
        switch group {
        case .unchanged:
            resolvedGroupPatch = .unchanged
        case .set(let value):
            if let value {
                guard let sanitized = sanitizeGroupRef(value) else { return nil }
                resolvedGroupPatch = .set(sanitized)
            } else {
                resolvedGroupPatch = .set(nil)
            }
        }

        do {
            var unchangedRecord: TodoRecord?
            let updated = try syncEngine.enqueuePatch(
                uid: activeUid,
                id: listId,
                kind: .list,
                localOnly: isLocalOnly
            ) { persisted in
                guard let persisted, persisted.deletedAt == nil, let rawJson = persisted.valueJson,
                      let parsed = TodoJson.parseListValue(rawJson)
                else {
                    return .abort
                }
                let targetTitle = trimmedTitle ?? parsed.title
                let titleChanged = trimmedTitle != nil && targetTitle != parsed.title
                let groupChanged: Bool = switch resolvedGroupPatch {
                case .unchanged: false
                case .set(let nextG):
                    parsed.groupId != nextG?.id || parsed.groupName != nextG?.name
                }
                if !titleChanged && !groupChanged {
                    unchangedRecord = persisted
                    return .abort
                }
                let nextJson = TodoJson.buildListJson(
                    title: targetTitle,
                    existingRawJson: rawJson,
                    group: resolvedGroupPatch
                )
                guard TodoJson.fitsMutationPayloadLimit(nextJson) else { return .abort }
                let removeGroup: Bool = if case .set(nil) = resolvedGroupPatch { true } else { false }
                return .apply(valueJson: nextJson, removeGroup: removeGroup)
            }

            if let updated {
                if case .set(let targetGroup?) = resolvedGroupPatch {
                    expandGroupIfCollapsed(groupId: targetGroup.id, uid: activeUid)
                }
                snapshot = buildSnapshot(uid: activeUid)
                notifyMutated()
                return toListItem(updated)
            }
            return unchangedRecord.flatMap { toListItem($0) }
        } catch {
            lastActionError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            return nil
        }
    }

    @discardableResult
    func renameListGroup(groupId: String, newName: String) -> Int {
        let trimmedName = newName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard isValidGroupId(groupId), isValidTitle(trimmedName) else { return 0 }
        let groupRef = TodoListGroupRef(id: groupId, name: trimmedName)
        let lists = loadSnapshotLists(uid: activeUid)
        var count = 0
        do {
            for list in lists where list.value.groupId == groupId {
                let patched = try syncEngine.enqueuePatch(
                    uid: activeUid,
                    id: list.id,
                    kind: .list,
                    localOnly: isLocalOnly
                ) { persisted in
                    guard let persisted, persisted.deletedAt == nil, let rawJson = persisted.valueJson,
                          let parsed = TodoJson.parseListValue(rawJson),
                          parsed.groupId == groupId
                    else {
                        return .abort
                    }
                    let nextJson = TodoJson.buildListJson(
                        title: parsed.title,
                        existingRawJson: rawJson,
                        group: .set(groupRef)
                    )
                    guard TodoJson.fitsMutationPayloadLimit(nextJson) else { return .abort }
                    return .apply(valueJson: nextJson, removeGroup: false)
                }
                if patched != nil {
                    count += 1
                }
            }
            lastActionError = nil
            if count > 0 {
                snapshot = buildSnapshot(uid: activeUid)
                notifyMutated()
            }
            return count
        } catch {
            lastActionError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            if count > 0 {
                snapshot = buildSnapshot(uid: activeUid)
                notifyMutated()
            }
            return count
        }
    }

    @discardableResult
    func ungroupLists(groupId: String) -> Int {
        guard !groupId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return 0 }
        let lists = loadSnapshotLists(uid: activeUid)
        var count = 0
        do {
            for list in lists where list.value.groupId == groupId {
                let patched = try syncEngine.enqueuePatch(
                    uid: activeUid,
                    id: list.id,
                    kind: .list,
                    localOnly: isLocalOnly
                ) { persisted in
                    guard let persisted, persisted.deletedAt == nil, let rawJson = persisted.valueJson,
                          let parsed = TodoJson.parseListValue(rawJson),
                          parsed.groupId == groupId
                    else {
                        return .abort
                    }
                    let nextJson = TodoJson.buildListJson(
                        title: parsed.title,
                        existingRawJson: rawJson,
                        group: .set(nil)
                    )
                    return .apply(valueJson: nextJson, removeGroup: true)
                }
                if patched != nil {
                    count += 1
                }
            }
            lastActionError = nil
            if count > 0 {
                let updatedPrefs = groupPreferencesStore.load(uid: activeUid).removing(groupId: groupId)
                groupPreferencesStore.save(updatedPrefs, uid: activeUid)
                snapshot = buildSnapshot(uid: activeUid)
                notifyMutated()
            }
            return count
        } catch {
            lastActionError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            if count > 0 {
                snapshot = buildSnapshot(uid: activeUid)
                notifyMutated()
            }
            return count
        }
    }

    func toggleListGroupCollapsed(groupId: String) {
        let updated = groupPreferencesStore.load(uid: activeUid).togglingCollapsed(groupId: groupId)
        groupPreferencesStore.save(updated, uid: activeUid)
        snapshot.groupPreferences = updated
    }

    func setListGroupCollapsed(groupId: String, collapsed: Bool) {
        let updated = groupPreferencesStore.load(uid: activeUid).settingCollapsed(groupId: groupId, collapsed: collapsed)
        groupPreferencesStore.save(updated, uid: activeUid)
        snapshot.groupPreferences = updated
    }

    func moveListGroup(groupId: String, direction: Int) {
        let currentPrefs = groupPreferencesStore.load(uid: activeUid)
        let currentOrderedIds = ListGroupPreferencesStore.buildBuckets(lists: snapshot.lists, prefs: currentPrefs)
            .map(\.group.id)
        var updated = currentPrefs.moving(groupId: groupId, direction: direction, currentOrderedIds: currentOrderedIds)
        guard updated != currentPrefs else { return }
        updated.markMoved(["group:" + groupId])
        groupPreferencesStore.save(updated, uid: activeUid)
        snapshot.groupPreferences = updated
        if !isLocalOnly { onSyncRequested() }
    }

    func reorderListGroups(orderedIds: [String]) {
        let currentPrefs = groupPreferencesStore.load(uid: activeUid)
        let currentOrderedIds = ListGroupPreferencesStore.buildBuckets(lists: snapshot.lists, prefs: currentPrefs)
            .map(\.group.id)
        let orderedSet = Set(orderedIds)
        let mergedOrder = orderedIds + currentOrderedIds.filter { !orderedSet.contains($0) }
        var updated = currentPrefs.reordering(orderedIds: mergedOrder)
        guard updated != currentPrefs else { return }
        updated.markMoved(mergedOrder.map { "group:" + $0 })
        groupPreferencesStore.save(updated, uid: activeUid)
        snapshot.groupPreferences = updated
        if !isLocalOnly { onSyncRequested() }
    }

    private func expandGroupIfCollapsed(groupId: String, uid: String) {
        let currentPrefs = groupPreferencesStore.load(uid: uid)
        guard currentPrefs.collapsedSet.contains(groupId) else { return }
        let updated = currentPrefs.settingCollapsed(groupId: groupId, collapsed: false)
        groupPreferencesStore.save(updated, uid: uid)
    }

    @discardableResult
    func batchUpdateOverdueDueDate(
        taskIds: [String],
        dueDateKey: String?,
        today: Date = Date()
    ) -> [TaskDueDateUndoItem] {
        var seen = Set<String>()
        let uniqueIds = taskIds.filter { !$0.isEmpty && seen.insert($0).inserted }
        guard !uniqueIds.isEmpty else { return [] }
        var changed: [TaskDueDateUndoItem] = []

        do {
            for taskId in uniqueIds {
                var capturedPrevious: String?
                let applied = try syncEngine.enqueuePatch(
                    uid: activeUid,
                    id: taskId,
                    kind: .task,
                    localOnly: isLocalOnly
                ) { persisted in
                    guard let persisted, persisted.deletedAt == nil, let rawJson = persisted.valueJson,
                          let parsed = TodoJson.parseTaskValue(rawJson),
                          !parsed.isCompleted,
                          TodoDateUtils.bucketForDueDate(parsed.dueDateKey, today: today) == .overdue
                    else {
                        return .abort
                    }
                    capturedPrevious = parsed.dueDateKey
                    let nextJson = TodoJson.updateTaskJson(
                        existingRawJson: rawJson,
                        dueDateKey: .set(dueDateKey)
                    )
                    guard TodoJson.fitsMutationPayloadLimit(nextJson) else {
                        return .abort
                    }
                    return .apply(valueJson: nextJson)
                }
                if applied != nil {
                    changed.append(TaskDueDateUndoItem(taskId: taskId, previousDueDateKey: capturedPrevious))
                }
            }
            if !changed.isEmpty {
                lastActionError = nil
                snapshot = buildSnapshot(uid: activeUid)
                notifyMutated()
            }
        } catch {
            lastActionError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            if !changed.isEmpty {
                snapshot = buildSnapshot(uid: activeUid)
                notifyMutated()
            }
        }
        return changed
    }

    @discardableResult
    func restoreTaskDueDates(_ items: [TaskDueDateUndoItem]) -> Int {
        guard !items.isEmpty else { return 0 }
        var restored = 0
        do {
            for item in items {
                let applied = try syncEngine.enqueuePatch(
                    uid: activeUid,
                    id: item.taskId,
                    kind: .task,
                    localOnly: isLocalOnly
                ) { persisted in
                    guard let persisted, persisted.deletedAt == nil, let rawJson = persisted.valueJson else {
                        return .abort
                    }
                    let nextJson = TodoJson.updateTaskJson(
                        existingRawJson: rawJson,
                        dueDateKey: .set(item.previousDueDateKey)
                    )
                    guard TodoJson.fitsMutationPayloadLimit(nextJson) else {
                        return .abort
                    }
                    return .apply(valueJson: nextJson)
                }
                if applied != nil {
                    restored += 1
                }
            }
            if restored > 0 {
                lastActionError = nil
                snapshot = buildSnapshot(uid: activeUid)
                notifyMutated()
            }
        } catch {
            lastActionError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            if restored > 0 {
                snapshot = buildSnapshot(uid: activeUid)
                notifyMutated()
            }
        }
        return restored
    }

    @discardableResult
    func deleteList(listId: String, deleteTasks: Bool = false, expectedUid: String? = nil) -> Bool {
        if let expectedUid, expectedUid != activeUid {
            return false
        }
        let result = Self.runDeleteList(
            engine: syncEngine,
            uid: activeUid,
            listId: listId,
            deleteTasks: deleteTasks,
            localOnly: isLocalOnly
        )
        if let error = result.error {
            lastActionError = error
        }
        if result.deleted {
            if result.error == nil { lastActionError = nil }
            snapshot = buildSnapshot(uid: activeUid)
            notifyMutated()
        }
        return result.deleted
    }

    @discardableResult
    func deleteListAsync(listId: String, deleteTasks: Bool = false, expectedUid: String? = nil) async -> Bool {
        let capturedUid = activeUid
        if let expectedUid, expectedUid != capturedUid {
            return false
        }
        let capturedLocalOnly = isLocalOnly
        let engine = syncEngine
        let result = await Task.detached(priority: .userInitiated) {
            Self.runDeleteList(
                engine: engine,
                uid: capturedUid,
                listId: listId,
                deleteTasks: deleteTasks,
                localOnly: capturedLocalOnly
            )
        }.value
        guard activeUid == capturedUid else { return false }
        if let error = result.error {
            lastActionError = error
        }
        if result.deleted {
            if result.error == nil { lastActionError = nil }
            snapshot = buildSnapshot(uid: activeUid)
            notifyMutated()
        }
        return result.deleted
    }

    @discardableResult
    func batchDeleteTasks(taskIds: [String]) -> Int {
        let result = Self.runBatchDelete(
            engine: syncEngine,
            uid: activeUid,
            taskIds: taskIds,
            localOnly: isLocalOnly
        )
        return applyBatchResult(result)
    }

    @discardableResult
    func batchMoveTasksToList(taskIds: [String], targetListId: String?) -> Int {
        let result = Self.runBatchMove(
            engine: syncEngine,
            uid: activeUid,
            taskIds: taskIds,
            targetListId: targetListId,
            localOnly: isLocalOnly
        )
        return applyBatchResult(result)
    }

    @discardableResult
    func batchSetTasksCompleted(taskIds: [String], completed: Bool, today: Date = Date()) -> Int {
        let result = Self.runBatchSetCompleted(
            engine: syncEngine,
            uid: activeUid,
            taskIds: taskIds,
            completed: completed,
            localOnly: isLocalOnly,
            today: today
        )
        let count = applyBatchResult(result)
        if completed && count > 0 { onTaskCompleted() }
        return count
    }

    @discardableResult
    func batchSetTasksImportant(taskIds: [String], important: Bool) -> Int {
        let result = Self.runBatchSetImportant(
            engine: syncEngine,
            uid: activeUid,
            taskIds: taskIds,
            important: important,
            localOnly: isLocalOnly
        )
        return applyBatchResult(result)
    }

    @discardableResult
    func batchSetTasksMyDay(taskIds: [String], inMyDay: Bool, today: Date = Date()) -> Int {
        let result = Self.runBatchSetMyDay(
            engine: syncEngine,
            uid: activeUid,
            taskIds: taskIds,
            inMyDay: inMyDay,
            localOnly: isLocalOnly,
            today: today
        )
        return applyBatchResult(result)
    }

    func batchDeleteTasksAsync(taskIds: [String]) async -> Int {
        let capturedUid = activeUid
        let capturedLocalOnly = isLocalOnly
        let engine = syncEngine
        let result = await Task.detached(priority: .userInitiated) {
            Self.runBatchDelete(engine: engine, uid: capturedUid, taskIds: taskIds, localOnly: capturedLocalOnly)
        }.value
        guard activeUid == capturedUid else { return 0 }
        return applyBatchResult(result)
    }

    func batchMoveTasksToListAsync(taskIds: [String], targetListId: String?) async -> Int {
        let capturedUid = activeUid
        let capturedLocalOnly = isLocalOnly
        let engine = syncEngine
        let result = await Task.detached(priority: .userInitiated) {
            Self.runBatchMove(
                engine: engine,
                uid: capturedUid,
                taskIds: taskIds,
                targetListId: targetListId,
                localOnly: capturedLocalOnly
            )
        }.value
        guard activeUid == capturedUid else { return 0 }
        return applyBatchResult(result)
    }

    func batchSetTasksCompletedAsync(taskIds: [String], completed: Bool, today: Date = Date()) async -> Int {
        let capturedSession = activeSessionId
        let capturedUid = activeUid
        let capturedLocalOnly = isLocalOnly
        let engine = syncEngine
        let result = await Task.detached(priority: .userInitiated) {
            Self.runBatchSetCompleted(
                engine: engine,
                uid: capturedUid,
                taskIds: taskIds,
                completed: completed,
                localOnly: capturedLocalOnly,
                today: today
            )
        }.value
        guard activeUid == capturedUid else { return 0 }
        let count = applyBatchResult(result)
        if completed && count > 0 && capturedSession == activeSessionId { onTaskCompleted() }
        return count
    }

    func batchSetTasksImportantAsync(taskIds: [String], important: Bool) async -> Int {
        let capturedUid = activeUid
        let capturedLocalOnly = isLocalOnly
        let engine = syncEngine
        let result = await Task.detached(priority: .userInitiated) {
            Self.runBatchSetImportant(
                engine: engine,
                uid: capturedUid,
                taskIds: taskIds,
                important: important,
                localOnly: capturedLocalOnly
            )
        }.value
        guard activeUid == capturedUid else { return 0 }
        return applyBatchResult(result)
    }

    func batchSetTasksMyDayAsync(taskIds: [String], inMyDay: Bool, today: Date = Date()) async -> Int {
        let capturedUid = activeUid
        let capturedLocalOnly = isLocalOnly
        let engine = syncEngine
        let result = await Task.detached(priority: .userInitiated) {
            Self.runBatchSetMyDay(
                engine: engine,
                uid: capturedUid,
                taskIds: taskIds,
                inMyDay: inMyDay,
                localOnly: capturedLocalOnly,
                today: today
            )
        }.value
        guard activeUid == capturedUid else { return 0 }
        return applyBatchResult(result)
    }

    private func applyBatchResult(_ result: (count: Int, error: String?)) -> Int {
        if let error = result.error {
            lastActionError = error
        }
        if result.count > 0 {
            if result.error == nil { lastActionError = nil }
            snapshot = buildSnapshot(uid: activeUid)
            notifyMutated()
        }
        return result.count
    }

    nonisolated private static func runDeleteList(
        engine: TodoSyncEngine,
        uid: String,
        listId: String,
        deleteTasks: Bool,
        localOnly: Bool
    ) -> (deleted: Bool, error: String?) {
        do {
            let deleted = try engine.deleteList(
                uid: uid,
                listId: listId,
                deleteTasks: deleteTasks,
                localOnly: localOnly
            )
            return (deleted, nil)
        } catch {
            return (false, (error as? LocalizedError)?.errorDescription ?? error.localizedDescription)
        }
    }

    nonisolated private static func runBatchDelete(
        engine: TodoSyncEngine,
        uid: String,
        taskIds: [String],
        localOnly: Bool
    ) -> (count: Int, error: String?) {
        let uniqueIds = normalizeBatchTaskIds(taskIds)
        guard !uniqueIds.isEmpty else { return (0, nil) }
        var deleted = 0
        do {
            for taskId in uniqueIds {
                let res = try engine.enqueuePatch(
                    uid: uid,
                    id: taskId,
                    kind: .task,
                    localOnly: localOnly
                ) { persisted in
                    guard let persisted, persisted.kind == .task, persisted.deletedAt == nil else {
                        return .abort
                    }
                    return .apply(valueJson: nil)
                }
                if res != nil { deleted += 1 }
            }
            return (deleted, nil)
        } catch {
            return (deleted, (error as? LocalizedError)?.errorDescription ?? error.localizedDescription)
        }
    }

    nonisolated private static func runBatchMove(
        engine: TodoSyncEngine,
        uid: String,
        taskIds: [String],
        targetListId: String?,
        localOnly: Bool
    ) -> (count: Int, error: String?) {
        let uniqueIds = normalizeBatchTaskIds(taskIds)
        guard !uniqueIds.isEmpty else { return (0, nil) }
        do {
            let moved = try engine.batchMoveTasksToList(
                uid: uid,
                taskIds: uniqueIds,
                targetListId: targetListId,
                localOnly: localOnly
            )
            return (moved, nil)
        } catch {
            return (0, (error as? LocalizedError)?.errorDescription ?? error.localizedDescription)
        }
    }

    nonisolated private static func runBatchSetCompleted(
        engine: TodoSyncEngine,
        uid: String,
        taskIds: [String],
        completed: Bool,
        localOnly: Bool,
        today: Date
    ) -> (count: Int, error: String?) {
        let uniqueIds = normalizeBatchTaskIds(taskIds)
        guard !uniqueIds.isEmpty else { return (0, nil) }
        var updated = 0
        do {
            for taskId in uniqueIds {
                let res = try engine.mutateTaskAndSpawnRecurrenceIfNeeded(
                    uid: uid,
                    taskId: taskId,
                    localOnly: localOnly,
                    today: today
                ) { persisted in
                    guard let persisted, persisted.kind == .task, persisted.deletedAt == nil,
                          let rawJson = persisted.valueJson,
                          let parsed = TodoJson.parseTaskValue(rawJson)
                    else {
                        return .abort
                    }
                    if parsed.isCompleted == completed {
                        return .abort
                    }
                    let nextJson = TodoJson.updateTaskJson(
                        existingRawJson: rawJson,
                        status: completed ? .completed : .notStarted
                    )
                    guard TodoJson.fitsMutationPayloadLimit(nextJson) else {
                        return .abort
                    }
                    return .apply(valueJson: nextJson)
                }
                if res != nil { updated += 1 }
            }
            return (updated, nil)
        } catch {
            return (updated, (error as? LocalizedError)?.errorDescription ?? error.localizedDescription)
        }
    }

    nonisolated private static func runBatchSetImportant(
        engine: TodoSyncEngine,
        uid: String,
        taskIds: [String],
        important: Bool,
        localOnly: Bool
    ) -> (count: Int, error: String?) {
        let uniqueIds = normalizeBatchTaskIds(taskIds)
        guard !uniqueIds.isEmpty else { return (0, nil) }
        var updated = 0
        do {
            for taskId in uniqueIds {
                let res = try engine.enqueuePatch(
                    uid: uid,
                    id: taskId,
                    kind: .task,
                    localOnly: localOnly
                ) { persisted in
                    guard let persisted, persisted.kind == .task, persisted.deletedAt == nil,
                          let rawJson = persisted.valueJson,
                          let parsed = TodoJson.parseTaskValue(rawJson)
                    else {
                        return .abort
                    }
                    if parsed.isImportant == important {
                        return .abort
                    }
                    let nextJson = TodoJson.updateTaskJson(
                        existingRawJson: rawJson,
                        importance: important ? .high : .normal
                    )
                    guard TodoJson.fitsMutationPayloadLimit(nextJson) else {
                        return .abort
                    }
                    return .apply(valueJson: nextJson)
                }
                if res != nil { updated += 1 }
            }
            return (updated, nil)
        } catch {
            return (updated, (error as? LocalizedError)?.errorDescription ?? error.localizedDescription)
        }
    }

    nonisolated private static func runBatchSetMyDay(
        engine: TodoSyncEngine,
        uid: String,
        taskIds: [String],
        inMyDay: Bool,
        localOnly: Bool,
        today: Date
    ) -> (count: Int, error: String?) {
        let uniqueIds = normalizeBatchTaskIds(taskIds)
        guard !uniqueIds.isEmpty else { return (0, nil) }
        let targetDate: String? = inMyDay ? TodoDateUtils.todayKey(today: today) : nil
        var updated = 0
        do {
            for taskId in uniqueIds {
                let res = try engine.enqueuePatch(
                    uid: uid,
                    id: taskId,
                    kind: .task,
                    localOnly: localOnly
                ) { persisted in
                    guard let persisted, persisted.kind == .task, persisted.deletedAt == nil,
                          let rawJson = persisted.valueJson,
                          let parsed = TodoJson.parseTaskValue(rawJson)
                    else {
                        return .abort
                    }
                    if parsed.isInMyDay(today: today) == inMyDay {
                        return .abort
                    }
                    let nextJson = TodoJson.updateTaskJson(
                        existingRawJson: rawJson,
                        myDayDate: .set(targetDate)
                    )
                    guard TodoJson.fitsMutationPayloadLimit(nextJson) else {
                        return .abort
                    }
                    return .apply(valueJson: nextJson)
                }
                if res != nil { updated += 1 }
            }
            return (updated, nil)
        } catch {
            return (updated, (error as? LocalizedError)?.errorDescription ?? error.localizedDescription)
        }
    }

    nonisolated private static func normalizeBatchTaskIds(_ taskIds: [String]) -> [String] {
        var seen = Set<String>()
        var result: [String] = []
        result.reserveCapacity(taskIds.count)
        for raw in taskIds {
            let normalized = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if !normalized.isEmpty && seen.insert(normalized).inserted {
                result.append(normalized)
            }
        }
        return result
    }

    func tryExportBackupJson() throws -> String {
        try localStore.tryExportLocalSnapshotJson(uid: activeUid)
    }

    func exportBackupJson() -> String {
        do {
            return try tryExportBackupJson()
        } catch {
            lastActionError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            return ""
        }
    }

    func importBackupJson(
        _ rawJson: String,
        expectedUid: String? = nil,
        expectedSessionId: String? = nil
    ) throws -> BackupImportOutcome {
        if let expectedUid, expectedUid != activeUid {
            throw SessionSwitchedError()
        }
        if let expectedSessionId, expectedSessionId != activeSessionId {
            throw SessionSwitchedError()
        }

        guard let data = rawJson.data(using: .utf8),
              let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else {
            throw BackupImportError.invalidJson
        }
        guard (root["format"] as? String) == "yunlefun/todo-backup",
              let rawRecords = root["records"] as? [Any]
        else {
            throw BackupImportError.unsupportedFormat
        }

        struct PreparedBackupItem {
            let id: String
            let kind: TodoRecordKind
            let valueJson: String
        }

        var listItems: [PreparedBackupItem] = []
        var taskItems: [PreparedBackupItem] = []
        var invalidCount = 0

        for entry in rawRecords {
            guard let rec = entry as? [String: Any] else {
                invalidCount += 1
                continue
            }
            if let deletedAt = rec["deletedAt"], !(deletedAt is NSNull) {
                continue
            }
            guard let rawId = rec["id"] as? String else {
                invalidCount += 1
                continue
            }
            let normalizedId = rawId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard !normalizedId.isEmpty,
                  let kindRaw = rec["kind"] as? String,
                  let kind = TodoRecordKind(rawValue: kindRaw),
                  var valueObj = rec["value"] as? [String: Any]
            else {
                invalidCount += 1
                continue
            }

            switch kind {
            case .list:
                guard let rawTitle = valueObj["title"] as? String else {
                    invalidCount += 1
                    continue
                }
                let trimmedTitle = rawTitle.trimmingCharacters(in: .whitespacesAndNewlines)
                guard isValidTitle(trimmedTitle) else {
                    invalidCount += 1
                    continue
                }
                if let rawGroup = valueObj["group"] {
                    if let groupDict = rawGroup as? [String: Any],
                       let gid = (groupDict["id"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
                       let gname = (groupDict["name"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
                       let sanitized = sanitizeGroupRef(TodoListGroupRef(id: gid, name: gname))
                    {
                        valueObj["group"] = ["id": sanitized.id, "name": sanitized.name]
                    } else {
                        valueObj.removeValue(forKey: "group")
                    }
                }
                guard let valueJson = TodoJson.jsonString(from: valueObj),
                      TodoJson.fitsMutationPayloadLimit(valueJson)
                else {
                    invalidCount += 1
                    continue
                }
                listItems.append(PreparedBackupItem(id: normalizedId, kind: .list, valueJson: valueJson))

            case .task:
                guard let rawTitle = valueObj["title"] as? String else {
                    invalidCount += 1
                    continue
                }
                let trimmedTitle = rawTitle.trimmingCharacters(in: .whitespacesAndNewlines)
                guard isValidTitle(trimmedTitle) else {
                    invalidCount += 1
                    continue
                }
                if let rawBody = valueObj["body"], !(rawBody is NSNull) {
                    if let bodyDict = rawBody as? [String: Any] {
                        guard bodyDict["content"] is String else {
                            invalidCount += 1
                            continue
                        }
                    } else if !(rawBody is String) {
                        invalidCount += 1
                        continue
                    }
                }
                if let rawStatus = valueObj["status"] {
                    guard rawStatus is String else {
                        invalidCount += 1
                        continue
                    }
                } else {
                    valueObj["status"] = TodoStatus.notStarted.rawValue
                }
                var importedTags: [String]? = nil
                if let rawTags = valueObj["tags"], !(rawTags is NSNull) {
                    guard let tagArr = rawTags as? [Any],
                          tagArr.allSatisfy({ item in
                              guard let str = item as? String else { return false }
                              return !TodoTagHelper.containsUnsafeCharacters(str)
                          })
                    else {
                        invalidCount += 1
                        continue
                    }
                    importedTags = tagArr.compactMap { $0 as? String }
                }
                if let rawCategories = valueObj["categories"], !(rawCategories is NSNull) {
                    guard let catArr = rawCategories as? [Any],
                          catArr.allSatisfy({ item in
                              guard let str = item as? String else { return false }
                              return !TodoTagHelper.containsUnsafeCharacters(str)
                          })
                    else {
                        invalidCount += 1
                        continue
                    }
                    if importedTags == nil {
                        importedTags = catArr.compactMap { $0 as? String }
                    }
                }
                valueObj.removeValue(forKey: "categories")
                if let importedTags {
                    valueObj["tags"] = importedTags
                }
                guard let valueJson = TodoJson.jsonString(from: valueObj),
                      TodoJson.fitsMutationPayloadLimit(valueJson)
                else {
                    invalidCount += 1
                    continue
                }
                taskItems.append(PreparedBackupItem(id: normalizedId, kind: .task, valueJson: valueJson))
            }
        }

        if invalidCount > 0 {
            throw BackupImportError.invalidRecords(invalidCount)
        }
        if listItems.isEmpty && taskItems.isEmpty {
            return BackupImportOutcome(listsImported: 0, tasksImported: 0, skipped: 0)
        }

        let targetUid = activeUid
        let localOnly = isLocalOnly
        var validListIds = Set(
            loadSnapshotLists(uid: targetUid).map(\.id)
        )
        for item in listItems {
            validListIds.insert(item.id)
        }

        var seenIds = Set<String>()
        var listsImported = 0
        var tasksImported = 0
        var skipped = 0

        for item in listItems {
            if !seenIds.insert(item.id).inserted || localStore.getRecord(uid: targetUid, id: item.id) != nil {
                skipped += 1
                continue
            }
            _ = try syncEngine.enqueueMutation(
                uid: targetUid,
                id: item.id,
                kind: .list,
                expectedVersion: 0,
                valueJson: item.valueJson,
                localOnly: localOnly
            )
            listsImported += 1
        }

        for item in taskItems {
            if !seenIds.insert(item.id).inserted || localStore.getRecord(uid: targetUid, id: item.id) != nil {
                skipped += 1
                continue
            }
            let parsedTask = TodoJson.parseTaskValue(item.valueJson)
            let normalizedListId = parsedTask?.listId?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let finalJson: String = if let normalizedListId, !normalizedListId.isEmpty, !validListIds.contains(normalizedListId) {
                TodoJson.updateTaskJson(existingRawJson: item.valueJson, listId: .set(nil))
            } else {
                item.valueJson
            }
            _ = try syncEngine.enqueueMutation(
                uid: targetUid,
                id: item.id,
                kind: .task,
                expectedVersion: 0,
                valueJson: finalJson,
                localOnly: localOnly
            )
            tasksImported += 1
        }

        if listsImported > 0 || tasksImported > 0 {
            lastActionError = nil
            snapshot = buildSnapshot(uid: targetUid)
            notifyMutated()
        }

        return BackupImportOutcome(
            listsImported: listsImported,
            tasksImported: tasksImported,
            skipped: skipped
        )
    }

    func getWidgetTasks(
        limit: Int = 15,
        today: Date = Date(),
        myDayStrategy: MyDayDisplayStrategy = MyDayDisplayStrategyPreferences.current()
    ) -> [TodoTaskItem] {
        Self.sortTasksForWidget(snapshot.tasks, today: today, limit: limit, myDayStrategy: myDayStrategy)
    }

    // MARK: - Helpers

    nonisolated static func applyChecklistChanges(
        _ changes: [TodoChecklistChange],
        to base: [TodoChecklistItem]
    ) -> [TodoChecklistItem] {
        var result = base
        for change in changes {
            switch change {
            case .added(let item):
                if let itemId = item.id, result.contains(where: { $0.id == itemId }) {
                    continue
                }
                result.append(item)
            case .renamed(let id, let displayName):
                if let idx = result.firstIndex(where: { $0.id == id }) {
                    result[idx].displayName = displayName
                }
            case .setChecked(let id, let isChecked):
                if let idx = result.firstIndex(where: { $0.id == id }) {
                    result[idx].isChecked = isChecked
                }
            case .removed(let id):
                result.removeAll { $0.id == id }
            case .reordered(let orderedIds):
                var remaining = result
                var reordered: [TodoChecklistItem] = []
                for id in orderedIds {
                    guard !id.isEmpty,
                          let idx = remaining.firstIndex(where: { $0.id == id })
                    else {
                        continue
                    }
                    reordered.append(remaining.remove(at: idx))
                }
                reordered.append(contentsOf: remaining)
                result = reordered
            }
        }
        return result
    }

    private func notifyMutated() {
        onDataChanged()
        if !isLocalOnly {
            onSyncRequested()
        }
    }

    private func isValidTitle(_ trimmed: String) -> Bool {
        !trimmed.isEmpty && trimmed.unicodeScalars.count <= Self.maxTitleLength
    }

    private func isValidGroupId(_ id: String) -> Bool {
        !id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && id.unicodeScalars.count <= Self.maxGroupIdLength
    }

    private func sanitizeGroupRef(_ group: TodoListGroupRef) -> TodoListGroupRef? {
        let name = group.name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard isValidGroupId(group.id), isValidTitle(name) else { return nil }
        return TodoListGroupRef(id: group.id, name: name)
    }

    private func buildSnapshot(uid: String) -> TodoUiSnapshot {
        let records: [TodoRecord]
        do {
            records = try localStore.tryListActiveRecords(uid: uid)
        } catch {
            lastActionError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            let meta = localStore.getMeta(uid: uid)
            return TodoUiSnapshot(
                activeUid: uid,
                lists: snapshot.activeUid == uid ? snapshot.lists : [],
                tasks: snapshot.activeUid == uid ? snapshot.tasks : [],
                groupPreferences: groupPreferencesStore.load(uid: uid),
                pendingMutationCount: localStore.countMutations(uid: uid),
                deferredTaskErrors: snapshot.activeUid == uid ? snapshot.deferredTaskErrors : [:],
                lastSyncedAt: meta.lastSyncedAt
            )
        }

        if parsedCacheUid != uid {
            parsedCacheUid = uid
            parsedListCache.removeAll()
            parsedTaskCache.removeAll()
        }

        var lists: [TodoListItem] = []
        var tasks: [TodoTaskItem] = []
        var nextListCache: [String: CachedListEntry] = [:]
        var nextTaskCache: [String: CachedTaskEntry] = [:]

        for record in records where record.deletedAt == nil {
            guard let rawJson = record.valueJson else { continue }
            switch record.kind {
            case .list:
                if let cached = parsedListCache[record.id],
                   cached.version == record.version,
                   cached.createdAt == record.createdAt,
                   cached.updatedAt == record.updatedAt,
                   cached.valueJson == rawJson
                {
                    lists.append(cached.item)
                    nextListCache[record.id] = cached
                } else if let item = toListItem(record) {
                    lists.append(item)
                    nextListCache[record.id] = CachedListEntry(
                        version: record.version,
                        createdAt: record.createdAt,
                        updatedAt: record.updatedAt,
                        valueJson: rawJson,
                        item: item
                    )
                }
            case .task:
                if let cached = parsedTaskCache[record.id],
                   cached.item.lastActivityAt == record.lastActivityAt,
                   cached.version == record.version,
                   cached.createdAt == record.createdAt,
                   cached.updatedAt == record.updatedAt,
                   cached.valueJson == rawJson
                {
                    tasks.append(cached.item)
                    nextTaskCache[record.id] = cached
                } else if let item = toTaskItem(record) {
                    tasks.append(item)
                    nextTaskCache[record.id] = CachedTaskEntry(
                        version: record.version,
                        createdAt: record.createdAt,
                        updatedAt: record.updatedAt,
                        valueJson: rawJson,
                        item: item
                    )
                }
            }
        }
        parsedListCache = nextListCache
        parsedTaskCache = nextTaskCache

        lists.sort { $0.value.title.localizedCaseInsensitiveCompare($1.value.title) == .orderedAscending }
        tasks.sort { $0.updatedAt > $1.updatedAt }

        let mutations = localStore.listMutations(uid: uid)
        var deferredTaskErrors: [String: String] = [:]
        for mutation in mutations where mutation.kind == .task && mutation.version == 0 {
            if let err = mutation.lastError?.trimmingCharacters(in: .whitespacesAndNewlines), !err.isEmpty {
                deferredTaskErrors[mutation.id] = err
            }
        }
        let pendingCount = mutations.count
        let meta = localStore.getMeta(uid: uid)

        return TodoUiSnapshot(
            activeUid: uid,
            lists: lists,
            tasks: tasks,
            groupPreferences: groupPreferencesStore.load(uid: uid),
            pendingMutationCount: pendingCount,
            deferredTaskErrors: deferredTaskErrors,
            lastSyncedAt: meta.lastSyncedAt
        )
    }

    private func loadSnapshotLists(uid: String) -> [TodoListItem] {
        do {
            return try localStore.tryListRecords(uid: uid)
                .filter { $0.kind == .list && $0.deletedAt == nil && $0.valueJson != nil }
                .compactMap { toListItem($0) }
        } catch {
            lastActionError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            return []
        }
    }

    private func loadSnapshotTasks(uid: String) -> [TodoTaskItem] {
        do {
            return try localStore.tryListRecords(uid: uid)
                .filter { $0.kind == .task && $0.deletedAt == nil && $0.valueJson != nil }
                .compactMap { toTaskItem($0) }
        } catch {
            lastActionError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            return []
        }
    }

    private func toListItem(_ record: TodoRecord) -> TodoListItem? {
        guard record.deletedAt == nil,
              let raw = record.valueJson,
              let parsed = TodoJson.parseListValue(raw)
        else {
            return nil
        }
        return TodoListItem(id: record.id, version: record.version, value: parsed, createdAt: record.createdAt, updatedAt: record.updatedAt)
    }

    private func toTaskItem(_ record: TodoRecord) -> TodoTaskItem? {
        guard record.deletedAt == nil,
              let raw = record.valueJson,
              let parsed = TodoJson.parseTaskValue(raw)
        else {
            return nil
        }
        return TodoTaskItem(id: record.id, version: record.version, value: parsed, createdAt: record.createdAt, updatedAt: record.updatedAt, lastActivityAt: record.lastActivityAt)
    }

    nonisolated static func deterministicMigrationId(namespace: String, sourceId: String) -> String {
        let input = "yunle-todo-migrate-v1:\(namespace):\(sourceId)"
        let digest = SHA256.hash(data: Data(input.utf8))
        var bytes = Array(digest.prefix(16))
        bytes[6] = (bytes[6] & 0x0F) | 0x50
        bytes[8] = (bytes[8] & 0x3F) | 0x80
        let uuid = UUID(uuid: (
            bytes[0], bytes[1], bytes[2], bytes[3],
            bytes[4], bytes[5], bytes[6], bytes[7],
            bytes[8], bytes[9], bytes[10], bytes[11],
            bytes[12], bytes[13], bytes[14], bytes[15]
        ))
        return uuid.uuidString.lowercased()
    }

    nonisolated static func exceedsRecordSizeLimit(
        title: String,
        noteText: String?,
        listId: String? = nil,
        important: Bool = false,
        dueDateKey: String? = nil
    ) -> Bool {
        let payload = TodoJson.buildNewTaskJson(
            title: title.trimmingCharacters(in: .whitespacesAndNewlines),
            listId: listId,
            importance: important ? .high : .normal,
            dueDateKey: dueDateKey,
            noteText: noteText
        )
        return !TodoJson.fitsMutationPayloadLimit(payload)
    }

    nonisolated static func sortTasksForWidget(
        _ tasks: [TodoTaskItem],
        today: Date = Date(),
        limit: Int = 15,
        myDayStrategy: MyDayDisplayStrategy = .includeOverdue
    ) -> [TodoTaskItem] {
        let active = tasks.filter { !$0.value.isCompleted }
        let sorted = active.sorted { lhs, rhs in
            let lFocus = lhs.value.matchesMyDayStrategy(myDayStrategy, today: today)
            let rFocus = rhs.value.matchesMyDayStrategy(myDayStrategy, today: today)
            if lFocus != rFocus { return lFocus }

            if myDayStrategy != .manualOnly {
                let lDueToday: Bool = myDayStrategy == .todayOnly
                    ? TodoDateUtils.isDueToday(lhs.value.dueDateKey, today: today)
                    : TodoDateUtils.isDueTodayOrOverdue(lhs.value.dueDateKey, today: today)
                let rDueToday: Bool = myDayStrategy == .todayOnly
                    ? TodoDateUtils.isDueToday(rhs.value.dueDateKey, today: today)
                    : TodoDateUtils.isDueTodayOrOverdue(rhs.value.dueDateKey, today: today)
                if lDueToday != rDueToday { return lDueToday }
            }

            let lDate = lhs.value.dueDateKey ?? "9999-99-99"
            let rDate = rhs.value.dueDateKey ?? "9999-99-99"
            if lDate != rDate { return lDate < rDate }

            if lhs.value.isImportant != rhs.value.isImportant {
                return lhs.value.isImportant
            }
            return lhs.updatedAt > rhs.updatedAt
        }
        return Array(sorted.prefix(limit))
    }
}
