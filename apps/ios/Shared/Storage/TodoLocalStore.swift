import Foundation

nonisolated enum MutationDraft: Sendable {
    case abort
    case apply(valueJson: String?, removeGroup: Bool = false)
}

nonisolated struct PulledApplyResult: Equatable, Sendable {
    var appliedCount: Int
    var skippedCount: Int
}

nonisolated struct RecurringCompletionResult: Sendable {
    var updatedParent: TodoRecord
    var spawnedSuccessor: TodoRecord?
    var newlyCompleted: Bool = false
}

nonisolated protocol TodoLocalStore: Sendable {
    func tryListRecords(uid: String) throws -> [TodoRecord]
    func tryListActiveRecords(uid: String) throws -> [TodoRecord]
    func listRecords(uid: String) -> [TodoRecord]
    func getRecord(uid: String, id: String) -> TodoRecord?
    func putRecords(uid: String, records: [TodoRecord]) throws
    func putPulledRecordsSkippingPending(uid: String, records: [TodoRecord]) throws -> PulledApplyResult
    func applyAuthoritativeAttachmentRecord(uid: String, serverRecord: TodoRecord) throws

    func tryListMutations(uid: String) throws -> [QueuedMutation]
    func listMutations(uid: String) -> [QueuedMutation]
    func countMutations(uid: String) -> Int
    func tryPeekFirstMutation(uid: String) throws -> QueuedMutation?
    func peekFirstMutation(uid: String) -> QueuedMutation?
    func putMutation(_ mutation: QueuedMutation) throws
    func enqueueMutationAndRecord(uid: String, mutation: QueuedMutation?, record: TodoRecord) throws
    func mutateRecordAndEnqueue(
        uid: String,
        id: String,
        kind: TodoRecordKind,
        localOnly: Bool,
        createdAt: Int64,
        nowIso: String,
        mutationIdOverride: String?,
        transform: (TodoRecord?) -> MutationDraft
    ) throws -> TodoRecord?

    func applyTaskCompletionTransition(
        uid: String,
        taskId: String,
        localOnly: Bool,
        targetStatus: TodoStatus?,
        createdAt: Int64,
        nowIso: String,
        today: Date
    ) throws -> RecurringCompletionResult?

    func mutateTaskAndSpawnRecurrenceIfNeeded(
        uid: String,
        taskId: String,
        localOnly: Bool,
        createdAt: Int64,
        nowIso: String,
        today: Date,
        transform: (TodoRecord?) -> MutationDraft
    ) throws -> RecurringCompletionResult?

    func deleteList(
        uid: String,
        listId: String,
        deleteTasks: Bool,
        localOnly: Bool,
        createdAt: Int64,
        nowIso: String
    ) throws -> Bool

    func deleteListAndMoveTasksToInbox(
        uid: String,
        listId: String,
        localOnly: Bool,
        createdAt: Int64,
        nowIso: String
    ) throws -> Bool

    func batchMoveTasksToList(
        uid: String,
        taskIds: [String],
        targetListId: String?,
        localOnly: Bool,
        createdAt: Int64,
        nowIso: String
    ) throws -> Int

    func createSharedTaskValidatingList(
        uid: String,
        taskId: String,
        listId: String?,
        localOnly: Bool,
        createdAt: Int64,
        nowIso: String,
        buildValueJson: (_ validatedListId: String?) -> String?
    ) throws -> TodoRecord?

    func confirmMutation(uid: String, mutationId: String, serverRecord: TodoRecord) throws

    @discardableResult
    func resolveDroppedMutation(
        uid: String,
        mutationId: String,
        upsertRecord: TodoRecord?,
        deleteRecordId: String?,
        resetCursor: Bool,
        cancelDependents: Bool,
        expectedVersion: Int?
    ) throws -> Bool

    func getMeta(uid: String) -> PartitionMeta
    func putMeta(_ meta: PartitionMeta) throws
    func tryExportLocalSnapshotJson(uid: String) throws -> String
    func exportLocalSnapshotJson(uid: String) -> String
}

nonisolated extension TodoLocalStore {
    func mutateRecordAndEnqueue(
        uid: String,
        id: String,
        kind: TodoRecordKind,
        localOnly: Bool,
        createdAt: Int64,
        nowIso: String,
        transform: (TodoRecord?) -> MutationDraft
    ) throws -> TodoRecord? {
        try mutateRecordAndEnqueue(
            uid: uid,
            id: id,
            kind: kind,
            localOnly: localOnly,
            createdAt: createdAt,
            nowIso: nowIso,
            mutationIdOverride: nil,
            transform: transform
        )
    }

    func tryListActiveRecords(uid: String) throws -> [TodoRecord] {
        try tryListRecords(uid: uid).filter { $0.deletedAt == nil && $0.valueJson != nil }
    }

    @discardableResult
    func resolveDroppedMutation(
        uid: String,
        mutationId: String,
        upsertRecord: TodoRecord? = nil,
        deleteRecordId: String? = nil,
        resetCursor: Bool = false,
        cancelDependents: Bool = false
    ) throws -> Bool {
        try resolveDroppedMutation(
            uid: uid,
            mutationId: mutationId,
            upsertRecord: upsertRecord,
            deleteRecordId: deleteRecordId,
            resetCursor: resetCursor,
            cancelDependents: cancelDependents,
            expectedVersion: nil
        )
    }
}
