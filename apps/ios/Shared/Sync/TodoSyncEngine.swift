import Foundation

nonisolated struct SyncRunFailure: Error, LocalizedError, Sendable {
    let underlying: Error
    let notices: [SyncNotice]

    var errorDescription: String? {
        (underlying as? LocalizedError)?.errorDescription ?? underlying.localizedDescription
    }
}

private actor AsyncPartitionGate {
    private struct Waiter {
        let id: UUID
        let continuation: CheckedContinuation<Void, Error>
    }

    private var activePartitions = Set<String>()
    private var waiters: [String: [Waiter]] = [:]

    func acquire(uid: String) async throws {
        try Task.checkCancellation()
        if !activePartitions.contains(uid) {
            activePartitions.insert(uid)
            return
        }
        let waiterId = UUID()
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                if Task.isCancelled {
                    continuation.resume(throwing: CancellationError())
                    return
                }
                if !activePartitions.contains(uid) {
                    activePartitions.insert(uid)
                    continuation.resume()
                    return
                }
                waiters[uid, default: []].append(Waiter(id: waiterId, continuation: continuation))
            }
        } onCancel: {
            Task {
                await self.cancelWaiter(uid: uid, waiterId: waiterId)
            }
        }
        if Task.isCancelled {
            release(uid: uid)
            throw CancellationError()
        }
    }

    private func cancelWaiter(uid: String, waiterId: UUID) {
        guard var list = waiters[uid],
              let idx = list.firstIndex(where: { $0.id == waiterId })
        else {
            return
        }
        let waiter = list.remove(at: idx)
        if list.isEmpty {
            waiters.removeValue(forKey: uid)
        } else {
            waiters[uid] = list
        }
        waiter.continuation.resume(throwing: CancellationError())
    }

    func release(uid: String) {
        if var list = waiters[uid], !list.isEmpty {
            let next = list.removeFirst()
            if list.isEmpty {
                waiters.removeValue(forKey: uid)
            } else {
                waiters[uid] = list
            }
            next.continuation.resume()
            return
        }
        activePartitions.remove(uid)
    }
}

/// Offline-first `/v1/todos` sync engine operating strictly inside a per-UID partition.
nonisolated final class TodoSyncEngine: @unchecked Sendable {
    static func isCancellation(_ error: Error) -> Bool {
        let cause = (error as? SyncRunFailure)?.underlying ?? error
        if cause is CancellationError { return true }
        let nsError = cause as NSError
        return nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled
    }

    private static let permanentRejectionStatuses: Set<Int> = [400, 404, 413, 422]

    private let localStore: TodoLocalStore
    private let apiClient: TodoApiClientProtocol
    private let lock = NSLock()
    private var lastCreatedAt: Int64 = 0
    private let gate = AsyncPartitionGate()

    init(localStore: TodoLocalStore, apiClient: TodoApiClientProtocol) {
        self.localStore = localStore
        self.apiClient = apiClient
    }

    private func allocateTimestamp(reserve count: Int64 = 1) -> (createdAt: Int64, nowIso: String) {
        let now = Date()
        let nowMs = TodoDateUtils.currentEpochMillis(from: now)
        lock.lock()
        let createdAt = max(nowMs, lastCreatedAt + 1)
        lastCreatedAt = createdAt + max(0, count - 1)
        lock.unlock()
        return (createdAt, TodoDateUtils.iso8601NowString(from: now))
    }

    @discardableResult
    func enqueuePatch(
        uid: String,
        id: String,
        kind: TodoRecordKind,
        localOnly: Bool = false,
        mutationIdOverride: String? = nil,
        transform: (TodoRecord?) -> MutationDraft
    ) throws -> TodoRecord? {
        let stamp = allocateTimestamp()
        return try localStore.mutateRecordAndEnqueue(
            uid: uid,
            id: id,
            kind: kind,
            localOnly: localOnly,
            createdAt: stamp.createdAt,
            nowIso: stamp.nowIso,
            mutationIdOverride: mutationIdOverride,
            transform: transform
        )
    }

    func applyTaskCompletionTransition(
        uid: String,
        taskId: String,
        localOnly: Bool,
        targetStatus: TodoStatus?,
        today: Date = Date()
    ) throws -> RecurringCompletionResult? {
        let stamp = allocateTimestamp(reserve: 2)
        return try localStore.applyTaskCompletionTransition(
            uid: uid,
            taskId: taskId,
            localOnly: localOnly,
            targetStatus: targetStatus,
            createdAt: stamp.createdAt,
            nowIso: stamp.nowIso,
            today: today
        )
    }

    func mutateTaskAndSpawnRecurrenceIfNeeded(
        uid: String,
        taskId: String,
        localOnly: Bool,
        today: Date = Date(),
        transform: (TodoRecord?) -> MutationDraft
    ) throws -> RecurringCompletionResult? {
        let stamp = allocateTimestamp(reserve: 2)
        return try localStore.mutateTaskAndSpawnRecurrenceIfNeeded(
            uid: uid,
            taskId: taskId,
            localOnly: localOnly,
            createdAt: stamp.createdAt,
            nowIso: stamp.nowIso,
            today: today,
            transform: transform
        )
    }

    func deleteList(
        uid: String,
        listId: String,
        deleteTasks: Bool = false,
        localOnly: Bool
    ) throws -> Bool {
        let stamp = allocateTimestamp(reserve: 64)
        return try localStore.deleteList(
            uid: uid,
            listId: listId,
            deleteTasks: deleteTasks,
            localOnly: localOnly,
            createdAt: stamp.createdAt,
            nowIso: stamp.nowIso
        )
    }

    func deleteListAndMoveTasksToInbox(
        uid: String,
        listId: String,
        localOnly: Bool
    ) throws -> Bool {
        try deleteList(uid: uid, listId: listId, deleteTasks: false, localOnly: localOnly)
    }

    func batchMoveTasksToList(
        uid: String,
        taskIds: [String],
        targetListId: String?,
        localOnly: Bool
    ) throws -> Int {
        let stamp = allocateTimestamp(reserve: Int64(max(1, taskIds.count)))
        return try localStore.batchMoveTasksToList(
            uid: uid,
            taskIds: taskIds,
            targetListId: targetListId,
            localOnly: localOnly,
            createdAt: stamp.createdAt,
            nowIso: stamp.nowIso
        )
    }

    @discardableResult
    func enqueueMutation(
        uid: String,
        id: String,
        kind: TodoRecordKind,
        expectedVersion _: Int,
        valueJson: String?,
        localOnly: Bool = false,
        mutationIdOverride: String? = nil,
        removeGroup: Bool = false
    ) throws -> TodoRecord {
        try enqueuePatch(
            uid: uid,
            id: id,
            kind: kind,
            localOnly: localOnly,
            mutationIdOverride: mutationIdOverride
        ) { _ in
            .apply(valueJson: valueJson, removeGroup: removeGroup)
        }!
    }

    func syncPartition(uid: String, expectedSessionId: String? = nil, sidebar: ListGroupPreferences? = nil) async throws -> SyncRunResult {
        try await gate.acquire(uid: uid)
        defer {
            Task { await gate.release(uid: uid) }
        }

        let initialPull = try await pullAll(uid: uid, expectedSessionId: expectedSessionId, sidebar: sidebar)
        let flushed = try await flushQueue(uid: uid, expectedSessionId: expectedSessionId)

        var afterPull = initialPull
        var totalPulled = initialPull.pulledCount
        if flushed.flushedCount > 0 || !flushed.notices.isEmpty || flushed.needsReconcile {
            do {
                afterPull = try await pullAll(uid: uid, expectedSessionId: expectedSessionId)
                totalPulled += afterPull.pulledCount
            } catch {
                if !flushed.notices.isEmpty {
                    throw SyncRunFailure(underlying: error, notices: flushed.notices)
                }
                throw error
            }
        }

        return SyncRunResult(
            sidebar: initialPull.sidebar,
            pulledCount: totalPulled,
            flushedCount: flushed.flushedCount,
            notices: flushed.notices,
            meta: afterPull.meta
        )
    }

    private struct PullResult {
        let sidebar: SidebarResponse?
        let pulledCount: Int
        let meta: PartitionMeta
    }

    private struct FlushResult {
        let flushedCount: Int
        let notices: [SyncNotice]
        let needsReconcile: Bool
    }

    private func pullAll(uid: String, expectedSessionId: String?, sidebar: ListGroupPreferences? = nil) async throws -> PullResult {
        var request = sidebar
        var remote: SidebarResponse?
        var meta = localStore.getMeta(uid: uid)
        var requestCursor = meta.cursor
        var persistedCursor = meta.cursor
        var encounteredSkipped = false
        var pulledCount = 0

        while true {
            try Task.checkCancellation()
            let page = try await apiClient.sync(
                cursor: requestCursor,
                limit: 100,
                expectedUid: uid,
                expectedSessionId: expectedSessionId, sidebar: request
            )
            request = nil
            remote = remote ?? page.sidebar
            // Keep persisted cursor pinned before any skipped record until pending mutations flush and reconcile.
            let applyResult = try localStore.putPulledRecordsSkippingPending(uid: uid, records: page.records)
            pulledCount += applyResult.appliedCount
            if applyResult.skippedCount > 0 {
                encounteredSkipped = true
            }
            if !encounteredSkipped {
                persistedCursor = page.cursor
            }
            meta = PartitionMeta(
                uid: uid,
                cursor: persistedCursor,
                lastSyncedAt: TodoDateUtils.currentEpochMillis()
            )
            try localStore.putMeta(meta)
            requestCursor = page.cursor
            if !page.hasMore { break }
        }

        return PullResult(sidebar: remote, pulledCount: pulledCount, meta: meta)
    }

    private func flushQueue(uid: String, expectedSessionId: String?) async throws -> FlushResult {
        var notices: [SyncNotice] = []
        var flushedCount = 0
        var needsReconcile = false
        var deferredRecordIds = Set<String>()
        var freedTaskSlot = false
        var emittedLimitNotice = false

        while true {
            try Task.checkCancellation()
            let queue = try localStore.tryListMutations(uid: uid)
            guard let mutation = queue.first(where: { !deferredRecordIds.contains($0.id) }) else {
                if !deferredRecordIds.isEmpty, freedTaskSlot {
                    deferredRecordIds.removeAll()
                    freedTaskSlot = false
                    continue
                }
                break
            }
            var inFlightMutation = mutation
            inFlightMutation.attempts += 1
            try? localStore.putMutation(inFlightMutation)

            do {
                let response = try await apiClient.applyMutation(
                    mutation,
                    expectedUid: uid,
                    expectedSessionId: expectedSessionId
                )
                try localStore.confirmMutation(uid: uid, mutationId: mutation.mutationId, serverRecord: response.record)
                if mutation.kind == .task && mutation.valueJson == nil {
                    freedTaskSlot = true
                }
                flushedCount += 1
            } catch let error as SessionSwitchedError {
                throw wrapWithNoticesIfNeeded(error, notices: notices)
            } catch let error as ReauthRequiredError {
                throw wrapWithNoticesIfNeeded(error, notices: notices)
            } catch {
                // Leave the queued edit intact when a newer sync supersedes this request.
                if Self.isCancellation(error) {
                    throw wrapWithNoticesIfNeeded(error, notices: notices)
                }
                if isRetriable(error) {
                    inFlightMutation.lastError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
                    try? localStore.putMutation(inFlightMutation)
                    throw wrapWithNoticesIfNeeded(error, notices: notices)
                }

                if let apiError = error as? TodoApiError {
                    if apiError.status == 401 || apiError.status == 403 {
                        throw wrapWithNoticesIfNeeded(apiError, notices: notices)
                    }

                    if apiError.status == 402, apiError.code == "task_limit_exceeded" {
                        #if os(iOS)
                        let msg = "当前账号待办条数已达上限（含已完成），该待办已暂存在本地；删除旧待办后将自动同步。"
                        #else
                        let msg = apiError.message.isEmpty
                            ? "当前账号待办条数已达上限（含已完成），该待办已暂存在本地；删除旧待办后将自动同步。"
                            : apiError.message
                        #endif
                        inFlightMutation.lastError = msg
                        try? localStore.putMutation(inFlightMutation)
                        deferredRecordIds.insert(mutation.id)
                        if !emittedLimitNotice {
                            emittedLimitNotice = true
                            notices.append(
                                SyncNotice(
                                    id: UUID().uuidString.lowercased(),
                                    kind: .error,
                                    message: msg
                                )
                            )
                        }
                        continue
                    }

                    if apiError.status == 409 {
                        if apiError.code == "version_conflict" {
                            let serverCompleted = apiError.conflictRecord.flatMap { rec in
                                rec.valueJson.flatMap { TodoJson.parseTaskValue($0)?.isCompleted }
                            } ?? false
                            let dropped = try localStore.resolveDroppedMutation(
                                uid: uid,
                                mutationId: mutation.mutationId,
                                upsertRecord: apiError.conflictRecord,
                                deleteRecordId: apiError.conflictRecord == nil ? mutation.id : nil,
                                resetCursor: false,
                                cancelDependents: !serverCompleted,
                                expectedVersion: mutation.version
                            )
                            if dropped {
                                notices.append(
                                    SyncNotice(
                                        id: UUID().uuidString.lowercased(),
                                        kind: .conflict,
                                        message: "检测到多端并发修改冲突，已按云端最新版本合并。"
                                    )
                                )
                            }
                        } else {
                            let shouldReset = mutation.version > 0
                                || apiError.code == "list_not_empty"
                                || apiError.code == "list_not_found"
                            try localStore.resolveDroppedMutation(
                                uid: uid,
                                mutationId: mutation.mutationId,
                                upsertRecord: nil,
                                deleteRecordId: mutation.version == 0 ? mutation.id : nil,
                                resetCursor: shouldReset,
                                cancelDependents: true
                            )
                            needsReconcile = true
                            let msg: String = switch apiError.code {
                            case "list_not_empty": "清单中仍有未完成的云端待办，已恢复该清单并同步最新状态。"
                            case "list_not_found": "目标清单已在其他设备删除，已同步最新清单状态。"
                            default: "操作冲突（\(apiError.code)），已跳过该待发送变更。"
                            }
                            notices.append(
                                SyncNotice(
                                    id: UUID().uuidString.lowercased(),
                                    kind: .conflict,
                                    message: msg
                                )
                            )
                        }
                        continue
                    }

                    if Self.permanentRejectionStatuses.contains(apiError.status) {
                        try localStore.resolveDroppedMutation(
                            uid: uid,
                            mutationId: mutation.mutationId,
                            upsertRecord: nil,
                            deleteRecordId: mutation.version == 0 ? mutation.id : nil,
                            resetCursor: mutation.version > 0,
                            cancelDependents: true
                        )
                        if mutation.version > 0 { needsReconcile = true }
                        notices.append(
                            SyncNotice(
                                id: UUID().uuidString.lowercased(),
                                kind: .error,
                                message: apiError.message.isEmpty ? "提交待办变更失败" : apiError.message
                            )
                        )
                        continue
                    }
                }

                throw wrapWithNoticesIfNeeded(error, notices: notices)
            }
        }

        return FlushResult(
            flushedCount: flushedCount,
            notices: notices,
            needsReconcile: needsReconcile
        )
    }

    private func wrapWithNoticesIfNeeded(_ error: Error, notices: [SyncNotice]) -> Error {
        guard !notices.isEmpty else { return error }
        return SyncRunFailure(underlying: error, notices: notices)
    }

    private func isRetriable(_ error: Error) -> Bool {
        if let apiError = error as? TodoApiError {
            return apiError.status == 429 || apiError.status == 503 || apiError.status >= 500
        }
        if error is URLError {
            return true
        }
        let nsError = error as NSError
        return nsError.domain == NSURLErrorDomain
    }
}
