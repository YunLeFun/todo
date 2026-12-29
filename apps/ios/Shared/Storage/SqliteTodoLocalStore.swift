import Foundation
import SQLite3

private nonisolated let sqliteTransient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

nonisolated enum SqliteStoreError: Error, LocalizedError {
    case openFailed(String)
    case prepareFailed(String)
    case executeFailed(String)

    var errorDescription: String? {
        switch self {
        case .openFailed(let msg): return "无法打开本地数据库：\(msg)"
        case .prepareFailed(let msg): return "数据库语句准备失败：\(msg)"
        case .executeFailed(let msg): return "数据库写入失败：\(msg)"
        }
    }
}

/// Thread-safe, extension-safe SQLite3 store with WAL mode, atomic transactions, and per-UID partitioning.
nonisolated final class SqliteTodoLocalStore: TodoLocalStore, @unchecked Sendable {
    private let dbPath: String
    private let lock = NSLock()
    private var db: OpaquePointer?

    static func openShared(requireAppGroup: Bool = !TodoConfig.isRunningUnderXCTest) throws -> SqliteTodoLocalStore {
        let url = try TodoConfig.resolveSharedDatabaseURL(requireAppGroup: requireAppGroup)
        return try SqliteTodoLocalStore(databaseURL: url)
    }

    init(databaseURL: URL) throws {
        self.dbPath = databaseURL.path
        let parentDir = databaseURL.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: parentDir, withIntermediateDirectories: true)
        try openAndMigrate()
    }

    deinit {
        lock.lock()
        if let db {
            sqlite3_close(db)
            self.db = nil
        }
        lock.unlock()
    }

    private func openAndMigrate() throws {
        var handle: OpaquePointer?
        let flags = SQLITE_OPEN_CREATE | SQLITE_OPEN_READWRITE | SQLITE_OPEN_FULLMUTEX
        let rc = sqlite3_open_v2(dbPath, &handle, flags, nil)
        guard rc == SQLITE_OK, let handle else {
            let msg = handle.flatMap { String(cString: sqlite3_errmsg($0)) } ?? "code \(rc)"
            if let handle { sqlite3_close(handle) }
            throw SqliteStoreError.openFailed(msg)
        }
        self.db = handle

        try executeUnprepared("PRAGMA journal_mode = WAL;")
        try executeUnprepared("PRAGMA synchronous = NORMAL;")
        try executeUnprepared("PRAGMA busy_timeout = 5000;")

        try executeUnprepared("""
        CREATE TABLE IF NOT EXISTS todo_records (
            uid TEXT NOT NULL,
            id TEXT NOT NULL,
            kind TEXT NOT NULL,
            version INTEGER NOT NULL,
            value_json TEXT,
            created_at TEXT,
            updated_at TEXT NOT NULL,
            last_activity_at TEXT,
            deleted_at TEXT,
            PRIMARY KEY (uid, id)
        );
        """)
        try ensureColumnExists(table: "todo_records", column: "created_at", definition: "TEXT")
        try ensureColumnExists(table: "todo_records", column: "last_activity_at", definition: "TEXT")
        try executeUnprepared("""
        CREATE INDEX IF NOT EXISTS idx_records_uid_kind ON todo_records(uid, kind, deleted_at);
        """)
        try executeUnprepared("""
        CREATE TABLE IF NOT EXISTS queued_mutations (
            uid TEXT NOT NULL,
            mutation_id TEXT PRIMARY KEY,
            id TEXT NOT NULL,
            kind TEXT NOT NULL,
            version INTEGER NOT NULL,
            value_json TEXT,
            created_at INTEGER NOT NULL,
            seq INTEGER NOT NULL DEFAULT 0,
            attempts INTEGER NOT NULL DEFAULT 0,
            last_error TEXT,
            remove_group INTEGER NOT NULL DEFAULT 0,
            depends_on_mutation_id TEXT,
            base_value_json TEXT
        );
        """)
        try ensureColumnExists(table: "queued_mutations", column: "depends_on_mutation_id", definition: "TEXT")
        try ensureColumnExists(table: "queued_mutations", column: "base_value_json", definition: "TEXT")
        try executeUnprepared("""
        CREATE INDEX IF NOT EXISTS idx_mutations_uid_seq ON queued_mutations(uid, seq, created_at);
        """)
        try executeUnprepared("""
        CREATE TABLE IF NOT EXISTS partition_meta (
            uid TEXT PRIMARY KEY,
            cursor TEXT NOT NULL DEFAULT '0',
            last_synced_at INTEGER
        );
        """)
    }

    // MARK: - TodoLocalStore

    /// Only compare revisions from the same connection. data_version covers commits
    /// by other connections, while total_changes covers writes through this one.
    struct Revision: Equatable {
        let dataVersion: Int64
        let totalChanges: Int64
    }

    func revision() -> Revision? {
        withLockedDatabase { db in
            guard let stmt = try? prepare("PRAGMA data_version") else { return nil }
            defer { sqlite3_finalize(stmt) }
            guard sqlite3_step(stmt) == SQLITE_ROW else { return nil }
            return Revision(dataVersion: sqlite3_column_int64(stmt, 0), totalChanges: sqlite3_total_changes64(db))
        }
    }

    func tryListRecords(uid: String) throws -> [TodoRecord] {
        try withLockedDatabase { _ in
            let sql = "SELECT id, kind, version, value_json, created_at, updated_at, deleted_at, last_activity_at FROM todo_records WHERE uid = ?;"
            let stmt = try prepare(sql)
            defer { sqlite3_finalize(stmt) }
            bindText(stmt, index: 1, value: uid)
            var out: [TodoRecord] = []
            while true {
                let rc = sqlite3_step(stmt)
                if rc == SQLITE_ROW {
                    if let rec = readRecordRow(stmt) {
                        out.append(rec)
                    }
                } else if rc == SQLITE_DONE {
                    break
                } else {
                    throw lastSqliteError()
                }
            }
            return out
        }
    }

    func tryListActiveRecords(uid: String) throws -> [TodoRecord] {
        try withLockedDatabase { _ in
            let sql = "SELECT id, kind, version, value_json, created_at, updated_at, deleted_at, last_activity_at FROM todo_records WHERE uid = ? AND deleted_at IS NULL AND value_json IS NOT NULL;"
            let stmt = try prepare(sql)
            defer { sqlite3_finalize(stmt) }
            bindText(stmt, index: 1, value: uid)
            var out: [TodoRecord] = []
            while true {
                let rc = sqlite3_step(stmt)
                if rc == SQLITE_ROW {
                    if let rec = readRecordRow(stmt) {
                        out.append(rec)
                    }
                } else if rc == SQLITE_DONE {
                    break
                } else {
                    throw lastSqliteError()
                }
            }
            return out
        }
    }

    func listRecords(uid: String) -> [TodoRecord] {
        (try? tryListRecords(uid: uid)) ?? []
    }

    func getRecord(uid: String, id: String) -> TodoRecord? {
        withLockedDatabase { _ in
            try? readRecord(uid: uid, id: id)
        }
    }

    func putRecords(uid: String, records: [TodoRecord]) throws {
        guard !records.isEmpty else { return }
        try withTransaction {
            for record in records {
                try upsertRecord(uid: uid, record: record)
            }
        }
    }

    func putPulledRecordsSkippingPending(uid: String, records: [TodoRecord]) throws -> PulledApplyResult {
        guard !records.isEmpty else { return PulledApplyResult(appliedCount: 0, skippedCount: 0) }
        var applied = 0
        var skipped = 0
        try withTransaction {
            var pendingIds = Set<String>()
            let stmt = try prepare("SELECT DISTINCT id FROM queued_mutations WHERE uid = ?;")
            defer { sqlite3_finalize(stmt) }
            bindText(stmt, index: 1, value: uid)
            while true {
                let rc = sqlite3_step(stmt)
                if rc == SQLITE_ROW {
                    if let pendingId = columnText(stmt, index: 0) {
                        pendingIds.insert(pendingId.lowercased())
                    }
                } else if rc == SQLITE_DONE {
                    break
                } else {
                    throw lastSqliteError()
                }
            }

            for record in records {
                let normalizedId = record.id.lowercased()
                if pendingIds.contains(normalizedId) {
                    skipped += 1
                    continue
                }
                if let existing = try readRecord(uid: uid, id: normalizedId), record.version < existing.version {
                    continue
                }
                try upsertRecord(uid: uid, record: record)
                applied += 1
            }
        }
        return PulledApplyResult(appliedCount: applied, skippedCount: skipped)
    }

    func applyAuthoritativeAttachmentRecord(uid: String, serverRecord: TodoRecord) throws {
        let normalizedId = serverRecord.id.lowercased()
        try withTransaction {
            var pending: [QueuedMutation] = []
            let mutStmt = try prepare(
                """
                SELECT uid, mutation_id, id, kind, version, value_json, created_at, attempts, last_error, remove_group, depends_on_mutation_id, base_value_json
                FROM queued_mutations
                WHERE uid = ? AND id = ?
                ORDER BY seq ASC, created_at ASC;
                """
            )
            defer { sqlite3_finalize(mutStmt) }
            bindText(mutStmt, index: 1, value: uid)
            bindText(mutStmt, index: 2, value: normalizedId)
            while true {
                let rc = sqlite3_step(mutStmt)
                if rc == SQLITE_ROW {
                    if let mut = readMutationRow(mutStmt) {
                        pending.append(mut)
                    }
                } else if rc == SQLITE_DONE {
                    break
                } else {
                    throw lastSqliteError()
                }
            }

            if pending.isEmpty {
                if let existing = try readRecord(uid: uid, id: normalizedId), serverRecord.version < existing.version {
                    return
                }
                try upsertRecord(uid: uid, record: serverRecord)
                return
            }

            let serverAttachments = serverRecord.valueJson
                .flatMap { TodoJson.jsonObject(from: $0)?["attachments"] as? [Any] }

            func spliceAttachments(into rawJson: String) -> String {
                var obj = TodoJson.jsonObject(from: rawJson) ?? [:]
                if let serverAttachments, !serverAttachments.isEmpty {
                    obj["attachments"] = serverAttachments
                } else {
                    obj.removeValue(forKey: "attachments")
                }
                return TodoJson.jsonString(from: obj) ?? rawJson
            }

            func canonicalObjectWithoutAttachments(_ rawJson: String) -> Data? {
                guard var obj = TodoJson.jsonObject(from: rawJson) else { return nil }
                obj.removeValue(forKey: "attachments")
                guard JSONSerialization.isValidJSONObject(obj) else { return nil }
                return try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys])
            }

            let canSafelyRebase: Bool = {
                guard serverRecord.deletedAt == nil,
                      let serverValueJson = serverRecord.valueJson,
                      let serverCanonical = canonicalObjectWithoutAttachments(serverValueJson)
                else {
                    return false
                }
                return pending.allSatisfy { mut in
                    guard mut.version > 0,
                          mut.version + 1 == serverRecord.version,
                          mut.attempts == 0,
                          mut.valueJson != nil,
                          let baseJson = mut.baseValueJson,
                          let baseCanonical = canonicalObjectWithoutAttachments(baseJson)
                    else {
                        return false
                    }
                    return baseCanonical == serverCanonical
                }
            }()

            if canSafelyRebase {
                for mut in pending {
                    guard let mutValueJson = mut.valueJson else { continue }
                    let newMutationId = UUID().uuidString.lowercased()
                    let nextValueJson = spliceAttachments(into: mutValueJson)

                    let updMut = try prepare(
                        """
                        UPDATE queued_mutations
                        SET mutation_id = ?, version = ?, value_json = ?, base_value_json = ?
                        WHERE uid = ? AND mutation_id = ?;
                        """
                    )
                    defer { sqlite3_finalize(updMut) }
                    bindText(updMut, index: 1, value: newMutationId)
                    sqlite3_bind_int(updMut, 2, Int32(serverRecord.version))
                    bindText(updMut, index: 3, value: nextValueJson)
                    bindOptionalText(updMut, index: 4, value: serverRecord.valueJson)
                    bindText(updMut, index: 5, value: uid)
                    bindText(updMut, index: 6, value: mut.mutationId)
                    try stepDone(updMut)

                    let updDeps = try prepare(
                        """
                        UPDATE queued_mutations
                        SET depends_on_mutation_id = ?
                        WHERE uid = ? AND depends_on_mutation_id = ?;
                        """
                    )
                    defer { sqlite3_finalize(updDeps) }
                    bindText(updDeps, index: 1, value: newMutationId)
                    bindText(updDeps, index: 2, value: uid)
                    bindText(updDeps, index: 3, value: mut.mutationId)
                    try stepDone(updDeps)
                }
            }

            if let existing = try readRecord(uid: uid, id: normalizedId) {
                let nextValueJson = (existing.deletedAt == nil)
                    ? existing.valueJson.map { spliceAttachments(into: $0) }
                    : existing.valueJson
                let mergedRecord = TodoRecord(
                    id: existing.id,
                    kind: existing.kind,
                    version: canSafelyRebase ? max(existing.version, serverRecord.version) : existing.version,
                    valueJson: nextValueJson,
                    createdAt: existing.createdAt ?? serverRecord.createdAt,
                    updatedAt: TodoJson.laterTimestamp(existing.updatedAt, serverRecord.updatedAt),
                    deletedAt: existing.deletedAt,
                    lastActivityAt: TodoJson.laterTimestamp(
                        existing.lastActivityAt ?? existing.updatedAt, serverRecord.lastActivityAt ?? serverRecord.updatedAt
                    )
                )
                try upsertRecord(uid: uid, record: mergedRecord)
            } else if canSafelyRebase {
                try upsertRecord(uid: uid, record: serverRecord)
            }
        }
    }

    func tryListMutations(uid: String) throws -> [QueuedMutation] {
        try withLockedDatabase { _ in
            let sql = """
            SELECT uid, mutation_id, id, kind, version, value_json, created_at, attempts, last_error, remove_group, depends_on_mutation_id, base_value_json
            FROM queued_mutations
            WHERE uid = ?
            ORDER BY seq ASC, created_at ASC;
            """
            let stmt = try prepare(sql)
            defer { sqlite3_finalize(stmt) }
            bindText(stmt, index: 1, value: uid)
            var list: [QueuedMutation] = []
            while true {
                let rc = sqlite3_step(stmt)
                if rc == SQLITE_ROW {
                    if let mut = readMutationRow(stmt) {
                        list.append(mut)
                    }
                } else if rc == SQLITE_DONE {
                    break
                } else {
                    throw lastSqliteError()
                }
            }
            return list
        }
    }

    func listMutations(uid: String) -> [QueuedMutation] {
        (try? tryListMutations(uid: uid)) ?? []
    }

    func countMutations(uid: String) -> Int {
        withLockedDatabase { _ in
            guard let stmt = try? prepare("SELECT COUNT(*) FROM queued_mutations WHERE uid = ?;") else { return 0 }
            defer { sqlite3_finalize(stmt) }
            bindText(stmt, index: 1, value: uid)
            if sqlite3_step(stmt) == SQLITE_ROW {
                return Int(sqlite3_column_int(stmt, 0))
            }
            return 0
        }
    }

    func tryPeekFirstMutation(uid: String) throws -> QueuedMutation? {
        try withLockedDatabase { _ in
            let sql = """
            SELECT uid, mutation_id, id, kind, version, value_json, created_at, attempts, last_error, remove_group, depends_on_mutation_id, base_value_json
            FROM queued_mutations
            WHERE uid = ?
            ORDER BY seq ASC, created_at ASC
            LIMIT 1;
            """
            let stmt = try prepare(sql)
            defer { sqlite3_finalize(stmt) }
            bindText(stmt, index: 1, value: uid)
            let rc = sqlite3_step(stmt)
            if rc == SQLITE_ROW {
                return readMutationRow(stmt)
            }
            if rc == SQLITE_DONE {
                return nil
            }
            throw lastSqliteError()
        }
    }

    func peekFirstMutation(uid: String) -> QueuedMutation? {
        (try? tryPeekFirstMutation(uid: uid)) ?? nil
    }

    func putMutation(_ mutation: QueuedMutation) throws {
        try withTransaction {
            let seq = try resolveSequenceForMutation(mutation)
            try insertOrReplaceMutation(mutation, seq: seq)
        }
    }

    func enqueueMutationAndRecord(uid: String, mutation: QueuedMutation?, record: TodoRecord) throws {
        try withTransaction {
            if let mutation {
                let nextSeq = try allocateNextSequence(uid: uid)
                try insertOrReplaceMutation(mutation, seq: nextSeq)
            }
            try upsertRecord(uid: uid, record: record)
        }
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
        let normalizedId = id.lowercased()
        return try withTransaction {
            let persisted = try readRecord(uid: uid, id: normalizedId)
            let draft = transform(persisted)
            guard case let .apply(valueJson, removeGroup) = draft else {
                return nil
            }

            let effectiveVersion = try effectiveRecordVersion(
                uid: uid,
                normalizedId: normalizedId,
                persistedVersion: persisted?.version ?? 0
            )

            if !localOnly {
                let baseValueJson = try resolveBaseValueJson(
                    uid: uid,
                    normalizedId: normalizedId,
                    fallback: persisted?.valueJson
                )
                let mutation = QueuedMutation(
                    uid: uid,
                    mutationId: mutationIdOverride ?? UUID().uuidString.lowercased(),
                    id: normalizedId,
                    kind: kind,
                    version: effectiveVersion,
                    valueJson: valueJson,
                    createdAt: createdAt,
                    attempts: 0,
                    lastError: nil,
                    removeGroup: removeGroup,
                    baseValueJson: baseValueJson
                )
                let nextSeq = try allocateNextSequence(uid: uid)
                try insertOrReplaceMutation(mutation, seq: nextSeq)
            }

            let optimisticRecord = TodoRecord(
                id: normalizedId,
                kind: kind,
                version: localOnly ? effectiveVersion + 1 : effectiveVersion,
                valueJson: valueJson,
                createdAt: persisted == nil ? nowIso : persisted?.createdAt,
                updatedAt: nowIso,
                deletedAt: valueJson == nil ? nowIso : nil,
                lastActivityAt: TodoJson.nextActivityAt(previous: persisted, valueJson: valueJson, now: nowIso)
            )
            try upsertRecord(uid: uid, record: optimisticRecord)
            return optimisticRecord
        }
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
        let normalizedId = taskId.lowercased()
        var alreadyAtTarget: TodoRecord?
        let result = try mutateTaskAndSpawnRecurrenceIfNeeded(
            uid: uid,
            taskId: normalizedId,
            localOnly: localOnly,
            createdAt: createdAt,
            nowIso: nowIso,
            today: today
        ) { persisted in
            guard let persisted, persisted.deletedAt == nil,
                  let rawJson = persisted.valueJson,
                  let parsed = TodoJson.parseTaskValue(rawJson)
            else {
                return .abort
            }
            let resolvedTarget: TodoStatus = targetStatus ?? (parsed.isCompleted ? .notStarted : .completed)
            if targetStatus != nil && parsed.status == resolvedTarget {
                alreadyAtTarget = persisted
                return .abort
            }
            let nextJson = TodoJson.updateTaskJson(existingRawJson: rawJson, status: resolvedTarget)
            guard TodoJson.fitsMutationPayloadLimit(nextJson) else {
                return .abort
            }
            return .apply(valueJson: nextJson)
        }
        if let result {
            return result
        }
        if let alreadyAtTarget {
            return RecurringCompletionResult(updatedParent: alreadyAtTarget, spawnedSuccessor: nil)
        }
        return nil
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
        let normalizedId = taskId.lowercased()
        return try withTransaction {
            let persisted = try readRecord(uid: uid, id: normalizedId)
            let wasCompleted: Bool = if let persisted,
                                        persisted.deletedAt == nil,
                                        let raw = persisted.valueJson,
                                        let prev = TodoJson.parseTaskValue(raw)
            {
                prev.isCompleted
            } else {
                false
            }

            let draft = transform(persisted)
            guard case let .apply(valueJson, removeGroup) = draft else {
                return nil
            }

            let effectiveVersion = try effectiveRecordVersion(
                uid: uid,
                normalizedId: normalizedId,
                persistedVersion: persisted?.version ?? 0
            )

            var parentMutationId: String?
            if !localOnly {
                let mutId = UUID().uuidString.lowercased()
                parentMutationId = mutId
                let baseValueJson = try resolveBaseValueJson(
                    uid: uid,
                    normalizedId: normalizedId,
                    fallback: persisted?.valueJson
                )
                let parentMutation = QueuedMutation(
                    uid: uid,
                    mutationId: mutId,
                    id: normalizedId,
                    kind: .task,
                    version: effectiveVersion,
                    valueJson: valueJson,
                    createdAt: createdAt,
                    attempts: 0,
                    lastError: nil,
                    removeGroup: removeGroup,
                    baseValueJson: baseValueJson
                )
                let nextSeq = try allocateNextSequence(uid: uid)
                try insertOrReplaceMutation(parentMutation, seq: nextSeq)
            }

            let updatedParent = TodoRecord(
                id: normalizedId,
                kind: .task,
                version: localOnly ? effectiveVersion + 1 : effectiveVersion,
                valueJson: valueJson,
                createdAt: persisted?.createdAt,
                updatedAt: nowIso,
                deletedAt: valueJson == nil ? nowIso : nil,
                lastActivityAt: TodoJson.nextActivityAt(previous: persisted, valueJson: valueJson, now: nowIso)
            )
            try upsertRecord(uid: uid, record: updatedParent)

            var spawnedSuccessor: TodoRecord?
            let updatedValue = valueJson.flatMap { TodoJson.parseTaskValue($0) }
            let newlyCompleted = !wasCompleted && updatedValue?.isCompleted == true
            if newlyCompleted,
               let valueJson,
               let parsed = updatedValue,
               let recurrence = parsed.recurrence,
               let nextOcc = TodoRecurrenceEngine.nextOccurrence(
                   from: parsed.dueDateKey,
                   recurrence: recurrence,
                   today: today
               )
            {
                let parentId = persisted?.id ?? normalizedId
                var chosenId: String?
                var chosenAttempt = 0
                for attempt in 0 ..< 64 {
                    let candidateId = TodoRecurrenceEngine.deterministicNextTaskId(
                        parentTaskId: parentId,
                        nextDueKey: nextOcc.dueDateKey,
                        attempt: attempt
                    )
                    let existing = try readRecord(uid: uid, id: candidateId)
                    if existing == nil {
                        chosenId = candidateId
                        chosenAttempt = attempt
                        break
                    }
                    if existing?.deletedAt == nil, existing?.valueJson != nil {
                        // Active successor already exists for this occurrence.
                        break
                    }
                    // Tombstone (e.g. from Undo); probe next deterministic attempt slot.
                }

                if let nextId = chosenId {
                    let shiftedEntries: [TodoReminderEntry] = parsed.effectiveReminders.compactMap { entry in
                        guard let shifted = TodoRecurrenceEngine.shiftedReminderDateTime(
                            from: entry.asDateTime,
                            oldDueKey: parsed.dueDateKey,
                            nextDueKey: nextOcc.dueDateKey
                        ) else {
                            return nil
                        }
                        return TodoReminderEntry(id: entry.id, dateTime: shifted.dateTime, timeZone: shifted.timeZone)
                    }
                    let uncheckedSteps = parsed.checklistItems.map { item in
                        TodoChecklistItem(
                            id: UUID().uuidString.lowercased(),
                            displayName: item.displayName,
                            isChecked: false
                        )
                    }
                    let childJson = TodoJson.updateTaskJson(
                        existingRawJson: valueJson,
                        status: .notStarted,
                        dueDateKey: .set(nextOcc.dueDateKey),
                        reminders: .set(shiftedEntries),
                        recurrence: .set(nextOcc.nextRecurrence),
                        myDayDate: .set(nil),
                        checklistItems: .set(uncheckedSteps),
                        nowIso: nowIso
                    )
                    if TodoJson.fitsMutationPayloadLimit(childJson) {
                        if !localOnly {
                            let childMutation = QueuedMutation(
                                uid: uid,
                                mutationId: TodoRecurrenceEngine.deterministicChildMutationId(
                                    uid: uid,
                                    parentTaskId: parentId,
                                    nextDueKey: nextOcc.dueDateKey,
                                    attempt: chosenAttempt
                                ),
                                id: nextId,
                                kind: .task,
                                version: 0,
                                valueJson: childJson,
                                createdAt: createdAt + 1,
                                attempts: 0,
                                lastError: nil,
                                removeGroup: false,
                                dependsOnMutationId: parentMutationId
                            )
                            let childSeq = try allocateNextSequence(uid: uid)
                            try insertOrReplaceMutation(childMutation, seq: childSeq)
                        }
                        let childRecord = TodoRecord(
                            id: nextId,
                            kind: .task,
                            version: localOnly ? 1 : 0,
                            valueJson: childJson,
                            createdAt: nowIso,
                            updatedAt: nowIso,
                            deletedAt: nil
                        )
                        try upsertRecord(uid: uid, record: childRecord)
                        spawnedSuccessor = childRecord
                    }
                }
            }

            return RecurringCompletionResult(
                updatedParent: updatedParent,
                spawnedSuccessor: spawnedSuccessor,
                newlyCompleted: newlyCompleted
            )
        }
    }

    func deleteListAndMoveTasksToInbox(
        uid: String,
        listId: String,
        localOnly: Bool,
        createdAt: Int64,
        nowIso: String
    ) throws -> Bool {
        try deleteList(
            uid: uid,
            listId: listId,
            deleteTasks: false,
            localOnly: localOnly,
            createdAt: createdAt,
            nowIso: nowIso
        )
    }

    func deleteList(
        uid: String,
        listId: String,
        deleteTasks: Bool,
        localOnly: Bool,
        createdAt: Int64,
        nowIso: String
    ) throws -> Bool {
        let normalizedListId = listId.lowercased()
        return try withTransaction {
            guard let existingList = try readRecord(uid: uid, id: normalizedListId),
                  existingList.kind == .list,
                  existingList.deletedAt == nil
            else {
                return false
            }

            var memberTasks: [TodoRecord] = []
            let taskStmt = try prepare("SELECT id, kind, version, value_json, created_at, updated_at, deleted_at, last_activity_at FROM todo_records WHERE uid = ? AND kind = 'task' AND deleted_at IS NULL AND value_json IS NOT NULL;")
            defer { sqlite3_finalize(taskStmt) }
            bindText(taskStmt, index: 1, value: uid)
            while true {
                let rc = sqlite3_step(taskStmt)
                if rc == SQLITE_ROW {
                    if let rec = readRecordRow(taskStmt) {
                        memberTasks.append(rec)
                    }
                } else if rc == SQLITE_DONE {
                    break
                } else {
                    throw lastSqliteError()
                }
            }

            var nextTimestamp = createdAt
            for task in memberTasks {
                guard let raw = task.valueJson,
                      let parsed = TodoJson.parseTaskValue(raw),
                      parsed.listId == normalizedListId
                else {
                    continue
                }
                let taskVer = try effectiveRecordVersion(uid: uid, normalizedId: task.id, persistedVersion: task.version)
                if deleteTasks {
                    if !localOnly {
                        let taskMut = QueuedMutation(
                            uid: uid,
                            mutationId: UUID().uuidString.lowercased(),
                            id: task.id,
                            kind: .task,
                            version: taskVer,
                            valueJson: nil,
                            createdAt: nextTimestamp,
                            attempts: 0,
                            lastError: nil,
                            removeGroup: false
                        )
                        nextTimestamp += 1
                        let seq = try allocateNextSequence(uid: uid)
                        try insertOrReplaceMutation(taskMut, seq: seq)
                    }
                    let deletedTask = TodoRecord(
                        id: task.id,
                        kind: .task,
                        version: localOnly ? taskVer + 1 : taskVer,
                        valueJson: nil,
                        createdAt: task.createdAt,
                        updatedAt: nowIso,
                        deletedAt: nowIso
                    )
                    try upsertRecord(uid: uid, record: deletedTask)
                } else {
                    let nextJson = TodoJson.updateTaskJson(existingRawJson: raw, listId: .set(nil), nowIso: nowIso)
                    if !localOnly {
                        let baseValueJson = try resolveBaseValueJson(
                            uid: uid,
                            normalizedId: task.id,
                            fallback: raw
                        )
                        let taskMut = QueuedMutation(
                            uid: uid,
                            mutationId: UUID().uuidString.lowercased(),
                            id: task.id,
                            kind: .task,
                            version: taskVer,
                            valueJson: nextJson,
                            createdAt: nextTimestamp,
                            attempts: 0,
                            lastError: nil,
                            removeGroup: false,
                            baseValueJson: baseValueJson
                        )
                        nextTimestamp += 1
                        let seq = try allocateNextSequence(uid: uid)
                        try insertOrReplaceMutation(taskMut, seq: seq)
                    }
                    let updatedTask = TodoRecord(
                        id: task.id,
                        kind: .task,
                        version: localOnly ? taskVer + 1 : taskVer,
                        valueJson: nextJson,
                        createdAt: task.createdAt,
                        updatedAt: nowIso,
                        deletedAt: nil,
                        lastActivityAt: task.lastActivityAt ?? task.updatedAt
                    )
                    try upsertRecord(uid: uid, record: updatedTask)
                }
            }

            let listVer = try effectiveRecordVersion(uid: uid, normalizedId: normalizedListId, persistedVersion: existingList.version)
            if !localOnly {
                let listMut = QueuedMutation(
                    uid: uid,
                    mutationId: UUID().uuidString.lowercased(),
                    id: normalizedListId,
                    kind: .list,
                    version: listVer,
                    valueJson: nil,
                    createdAt: nextTimestamp,
                    attempts: 0,
                    lastError: nil,
                    removeGroup: false
                )
                let seq = try allocateNextSequence(uid: uid)
                try insertOrReplaceMutation(listMut, seq: seq)
            }
            let tombstonedList = TodoRecord(
                id: normalizedListId,
                kind: .list,
                version: localOnly ? listVer + 1 : listVer,
                valueJson: nil,
                createdAt: existingList.createdAt,
                updatedAt: nowIso,
                deletedAt: nowIso
            )
            try upsertRecord(uid: uid, record: tombstonedList)
            return true
        }
    }

    func batchMoveTasksToList(
        uid: String,
        taskIds: [String],
        targetListId: String?,
        localOnly: Bool,
        createdAt: Int64,
        nowIso: String
    ) throws -> Int {
        var seen = Set<String>()
        var uniqueIds: [String] = []
        uniqueIds.reserveCapacity(taskIds.count)
        for raw in taskIds {
            let normalized = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if !normalized.isEmpty && seen.insert(normalized).inserted {
                uniqueIds.append(normalized)
            }
        }
        guard !uniqueIds.isEmpty else { return 0 }

        let normalizedTarget: String? = targetListId.flatMap { raw in
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            return trimmed.isEmpty ? nil : trimmed
        }

        return try withTransaction {
            if let normalizedTarget {
                guard let targetList = try readRecord(uid: uid, id: normalizedTarget),
                      targetList.kind == .list,
                      targetList.deletedAt == nil
                else {
                    return 0
                }
            }

            var moved = 0
            var nextTimestamp = createdAt
            for taskId in uniqueIds {
                guard let persisted = try readRecord(uid: uid, id: taskId),
                      persisted.kind == .task,
                      persisted.deletedAt == nil,
                      let rawJson = persisted.valueJson,
                      let parsed = TodoJson.parseTaskValue(rawJson)
                else {
                    continue
                }
                let currentListId: String? = parsed.listId.flatMap { raw in
                    let lowered = raw.lowercased()
                    return lowered.isEmpty ? nil : lowered
                }
                if currentListId == normalizedTarget {
                    continue
                }
                let nextJson = TodoJson.updateTaskJson(existingRawJson: rawJson, listId: .set(normalizedTarget), nowIso: nowIso)
                guard TodoJson.fitsMutationPayloadLimit(nextJson) else {
                    continue
                }
                let taskVer = try effectiveRecordVersion(uid: uid, normalizedId: taskId, persistedVersion: persisted.version)
                if !localOnly {
                    let baseValueJson = try resolveBaseValueJson(
                        uid: uid,
                        normalizedId: taskId,
                        fallback: rawJson
                    )
                    let taskMut = QueuedMutation(
                        uid: uid,
                        mutationId: UUID().uuidString.lowercased(),
                        id: taskId,
                        kind: .task,
                        version: taskVer,
                        valueJson: nextJson,
                        createdAt: nextTimestamp,
                        attempts: 0,
                        lastError: nil,
                        removeGroup: false,
                        baseValueJson: baseValueJson
                    )
                    nextTimestamp += 1
                    let seq = try allocateNextSequence(uid: uid)
                    try insertOrReplaceMutation(taskMut, seq: seq)
                }
                let updatedTask = TodoRecord(
                    id: taskId,
                    kind: .task,
                    version: localOnly ? taskVer + 1 : taskVer,
                    valueJson: nextJson,
                    createdAt: persisted.createdAt,
                    updatedAt: nowIso,
                    deletedAt: nil,
                    lastActivityAt: persisted.lastActivityAt ?? persisted.updatedAt
                )
                try upsertRecord(uid: uid, record: updatedTask)
                moved += 1
            }
            return moved
        }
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
        let normalizedTaskId = taskId.lowercased()
        return try withTransaction {
            let validatedListId: String?
            if let rawListId = listId?.trimmingCharacters(in: .whitespacesAndNewlines), !rawListId.isEmpty {
                if let listRec = try readRecord(uid: uid, id: rawListId.lowercased()),
                   listRec.kind == .list,
                   listRec.deletedAt == nil,
                   listRec.valueJson != nil
                {
                    validatedListId = listRec.id
                } else {
                    validatedListId = nil
                }
            } else {
                validatedListId = nil
            }

            guard let valueJson = buildValueJson(validatedListId) else {
                return nil
            }

            let effectiveVersion = try effectiveRecordVersion(uid: uid, normalizedId: normalizedTaskId, persistedVersion: 0)
            if !localOnly {
                let mutation = QueuedMutation(
                    uid: uid,
                    mutationId: UUID().uuidString.lowercased(),
                    id: normalizedTaskId,
                    kind: .task,
                    version: effectiveVersion,
                    valueJson: valueJson,
                    createdAt: createdAt,
                    attempts: 0,
                    lastError: nil,
                    removeGroup: false
                )
                let seq = try allocateNextSequence(uid: uid)
                try insertOrReplaceMutation(mutation, seq: seq)
            }
            let record = TodoRecord(
                id: normalizedTaskId,
                kind: .task,
                version: localOnly ? effectiveVersion + 1 : effectiveVersion,
                valueJson: valueJson,
                createdAt: nowIso,
                updatedAt: nowIso,
                deletedAt: nil
            )
            try upsertRecord(uid: uid, record: record)
            return record
        }
    }

    private func resolveBaseValueJson(uid: String, normalizedId: String, fallback: String?) throws -> String? {
        let stmt = try prepare(
            "SELECT base_value_json FROM queued_mutations WHERE uid = ? AND id = ? ORDER BY seq ASC, created_at ASC LIMIT 1;"
        )
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, index: 1, value: uid)
        bindText(stmt, index: 2, value: normalizedId)
        let rc = sqlite3_step(stmt)
        if rc == SQLITE_ROW {
            return columnText(stmt, index: 0)
        }
        if rc != SQLITE_DONE {
            throw lastSqliteError()
        }
        return fallback
    }

    private func effectiveRecordVersion(uid: String, normalizedId: String, persistedVersion: Int) throws -> Int {
        var maxQueuedVersion = 0
        let verStmt = try prepare("SELECT COALESCE(MAX(version), 0) FROM queued_mutations WHERE uid = ? AND id = ?;")
        defer { sqlite3_finalize(verStmt) }
        bindText(verStmt, index: 1, value: uid)
        bindText(verStmt, index: 2, value: normalizedId)
        let rc = sqlite3_step(verStmt)
        if rc == SQLITE_ROW {
            maxQueuedVersion = Int(sqlite3_column_int(verStmt, 0))
        } else if rc != SQLITE_DONE {
            throw lastSqliteError()
        }
        return max(persistedVersion, maxQueuedVersion)
    }

    func confirmMutation(uid: String, mutationId: String, serverRecord: TodoRecord) throws {
        let normalizedId = serverRecord.id.lowercased()
        try withTransaction {
            let del = try prepare("DELETE FROM queued_mutations WHERE uid = ? AND mutation_id = ?;")
            defer { sqlite3_finalize(del) }
            bindText(del, index: 1, value: uid)
            bindText(del, index: 2, value: mutationId)
            try stepDone(del)

            var followupsCount = 0
            let cntStmt = try prepare("SELECT COUNT(*) FROM queued_mutations WHERE uid = ? AND id = ?;")
            defer { sqlite3_finalize(cntStmt) }
            bindText(cntStmt, index: 1, value: uid)
            bindText(cntStmt, index: 2, value: normalizedId)
            let rc = sqlite3_step(cntStmt)
            if rc == SQLITE_ROW {
                followupsCount = Int(sqlite3_column_int(cntStmt, 0))
            } else if rc != SQLITE_DONE {
                throw lastSqliteError()
            }

            if followupsCount > 0 {
                let rebaseMut = try prepare("UPDATE queued_mutations SET version = ?, base_value_json = ? WHERE uid = ? AND id = ?;")
                defer { sqlite3_finalize(rebaseMut) }
                sqlite3_bind_int(rebaseMut, 1, Int32(serverRecord.version))
                bindOptionalText(rebaseMut, index: 2, value: serverRecord.valueJson)
                bindText(rebaseMut, index: 3, value: uid)
                bindText(rebaseMut, index: 4, value: normalizedId)
                try stepDone(rebaseMut)

                let rebaseRec = try prepare("UPDATE todo_records SET version = ? WHERE uid = ? AND id = ?;")
                defer { sqlite3_finalize(rebaseRec) }
                sqlite3_bind_int(rebaseRec, 1, Int32(serverRecord.version))
                bindText(rebaseRec, index: 2, value: uid)
                bindText(rebaseRec, index: 3, value: normalizedId)
                try stepDone(rebaseRec)
            } else {
                try upsertRecord(uid: uid, record: serverRecord)
            }
        }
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
        try withTransaction {
            if let expectedVersion {
                let verStmt = try prepare("SELECT version FROM queued_mutations WHERE uid = ? AND mutation_id = ?;")
                defer { sqlite3_finalize(verStmt) }
                bindText(verStmt, index: 1, value: uid)
                bindText(verStmt, index: 2, value: mutationId)
                let rc = sqlite3_step(verStmt)
                if rc == SQLITE_ROW {
                    let currentVersion = Int(sqlite3_column_int64(verStmt, 0))
                    if currentVersion > expectedVersion {
                        return false
                    }
                } else if rc == SQLITE_DONE {
                    return false
                } else {
                    throw lastSqliteError()
                }
            }

            let del = try prepare("DELETE FROM queued_mutations WHERE uid = ? AND mutation_id = ?;")
            defer { sqlite3_finalize(del) }
            bindText(del, index: 1, value: uid)
            bindText(del, index: 2, value: mutationId)
            try stepDone(del)

            if let upsertRecord {
                try self.upsertRecord(uid: uid, record: upsertRecord)
            }
            if let deleteRecordId, !deleteRecordId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                let delRec = try prepare("DELETE FROM todo_records WHERE uid = ? AND id = ?;")
                defer { sqlite3_finalize(delRec) }
                bindText(delRec, index: 1, value: uid)
                bindText(delRec, index: 2, value: deleteRecordId.lowercased())
                try stepDone(delRec)
            }
            if cancelDependents {
                var dependentIds: [String] = []
                let depStmt = try prepare("SELECT id FROM queued_mutations WHERE uid = ? AND depends_on_mutation_id = ?;")
                defer { sqlite3_finalize(depStmt) }
                bindText(depStmt, index: 1, value: uid)
                bindText(depStmt, index: 2, value: mutationId)
                while true {
                    let rc = sqlite3_step(depStmt)
                    if rc == SQLITE_ROW {
                        if let depId = columnText(depStmt, index: 0) {
                            dependentIds.append(depId.lowercased())
                        }
                    } else if rc == SQLITE_DONE {
                        break
                    } else {
                        throw lastSqliteError()
                    }
                }

                let delDepMut = try prepare("DELETE FROM queued_mutations WHERE uid = ? AND depends_on_mutation_id = ?;")
                defer { sqlite3_finalize(delDepMut) }
                bindText(delDepMut, index: 1, value: uid)
                bindText(delDepMut, index: 2, value: mutationId)
                try stepDone(delDepMut)

                for depId in dependentIds {
                    let delDepRec = try prepare("DELETE FROM todo_records WHERE uid = ? AND id = ? AND version = 0;")
                    defer { sqlite3_finalize(delDepRec) }
                    bindText(delDepRec, index: 1, value: uid)
                    bindText(delDepRec, index: 2, value: depId)
                    try stepDone(delDepRec)
                }
            }
            if resetCursor {
                let existing = readMeta(uid: uid)
                try upsertMeta(PartitionMeta(uid: uid, cursor: "0", lastSyncedAt: existing.lastSyncedAt))
            }
            return true
        }
    }

    func getMeta(uid: String) -> PartitionMeta {
        withLockedDatabase { _ in
            readMeta(uid: uid)
        }
    }

    func putMeta(_ meta: PartitionMeta) throws {
        try withTransaction {
            try upsertMeta(meta)
        }
    }

    func tryExportLocalSnapshotJson(uid: String) throws -> String {
        let active = try tryListRecords(uid: uid)
            .filter { $0.deletedAt == nil && $0.valueJson != nil }
            .sorted {
                if $0.kind.rawValue != $1.kind.rawValue {
                    return $0.kind.rawValue < $1.kind.rawValue
                }
                return $0.id < $1.id
            }

        let root: [String: Any] = [
            "format": "yunlefun/todo-backup",
            "version": 1,
            "exportedAt": TodoDateUtils.iso8601NowString(),
            "records": active.map { TodoJson.recordToJsonObject($0) },
        ]
        let data = try JSONSerialization.data(withJSONObject: root, options: [.prettyPrinted, .withoutEscapingSlashes])
        guard let text = String(data: data, encoding: .utf8) else {
            throw SqliteStoreError.executeFailed("无法编码导出数据")
        }
        return text
    }

    func exportLocalSnapshotJson(uid: String) -> String {
        (try? tryExportLocalSnapshotJson(uid: uid)) ?? "{}"
    }

    // MARK: - Internal SQL helpers (must be called under lock)

    private func withLockedDatabase<T>(_ body: (OpaquePointer) throws -> T) rethrows -> T {
        lock.lock()
        defer { lock.unlock() }
        guard let db else {
            fatalError("SQLite database is closed")
        }
        return try body(db)
    }

    private func withTransaction<T>(_ body: () throws -> T) throws -> T {
        lock.lock()
        defer { lock.unlock() }
        guard db != nil else {
            throw SqliteStoreError.openFailed("数据库已关闭")
        }
        try executeUnprepared("BEGIN IMMEDIATE TRANSACTION;")
        do {
            let result = try body()
            try executeUnprepared("COMMIT;")
            return result
        } catch {
            try? executeUnprepared("ROLLBACK;")
            throw error
        }
    }

    private func executeUnprepared(_ sql: String) throws {
        guard let db else { throw SqliteStoreError.openFailed("数据库已关闭") }
        var errMsg: UnsafeMutablePointer<CChar>?
        let rc = sqlite3_exec(db, sql, nil, nil, &errMsg)
        if rc != SQLITE_OK {
            let msg = errMsg.map { String(cString: $0) } ?? String(cString: sqlite3_errmsg(db))
            if let errMsg { sqlite3_free(errMsg) }
            throw SqliteStoreError.executeFailed(msg)
        }
    }

    private func prepare(_ sql: String) throws -> OpaquePointer {
        guard let db else { throw SqliteStoreError.openFailed("数据库已关闭") }
        var stmt: OpaquePointer?
        let rc = sqlite3_prepare_v2(db, sql, -1, &stmt, nil)
        guard rc == SQLITE_OK, let stmt else {
            throw SqliteStoreError.prepareFailed(String(cString: sqlite3_errmsg(db)))
        }
        return stmt
    }

    private func stepDone(_ stmt: OpaquePointer) throws {
        let rc = sqlite3_step(stmt)
        guard rc == SQLITE_DONE else {
            throw lastSqliteError()
        }
    }

    private func lastSqliteError() -> SqliteStoreError {
        let msg = db.map { String(cString: sqlite3_errmsg($0)) } ?? "sqlite error"
        return .executeFailed(msg)
    }

    private func readRecord(uid: String, id: String) throws -> TodoRecord? {
        let normalizedId = id.lowercased()
        let sql = "SELECT id, kind, version, value_json, created_at, updated_at, deleted_at, last_activity_at FROM todo_records WHERE uid = ? AND id = ? LIMIT 1;"
        let stmt = try prepare(sql)
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, index: 1, value: uid)
        bindText(stmt, index: 2, value: normalizedId)
        let rc = sqlite3_step(stmt)
        if rc == SQLITE_ROW {
            return readRecordRow(stmt)
        }
        if rc == SQLITE_DONE {
            return nil
        }
        throw lastSqliteError()
    }

    private func upsertRecord(uid: String, record: TodoRecord) throws {
        let sql = """
        INSERT OR REPLACE INTO todo_records (uid, id, kind, version, value_json, created_at, updated_at, deleted_at, last_activity_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);
        """
        let stmt = try prepare(sql)
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, index: 1, value: uid)
        bindText(stmt, index: 2, value: record.id.lowercased())
        bindText(stmt, index: 3, value: record.kind.rawValue)
        sqlite3_bind_int(stmt, 4, Int32(record.version))
        bindOptionalText(stmt, index: 5, value: record.valueJson)
        bindOptionalText(stmt, index: 6, value: record.createdAt)
        bindText(stmt, index: 7, value: record.updatedAt)
        bindOptionalText(stmt, index: 8, value: record.deletedAt)
        bindOptionalText(stmt, index: 9, value: record.lastActivityAt)
        try stepDone(stmt)
    }

    private func resolveSequenceForMutation(_ mutation: QueuedMutation) throws -> Int64 {
        let stmt = try prepare("SELECT seq FROM queued_mutations WHERE mutation_id = ? LIMIT 1;")
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, index: 1, value: mutation.mutationId)
        let rc = sqlite3_step(stmt)
        if rc == SQLITE_ROW {
            return sqlite3_column_int64(stmt, 0)
        }
        if rc != SQLITE_DONE {
            throw lastSqliteError()
        }
        return try allocateNextSequence(uid: mutation.uid)
    }

    private func allocateNextSequence(uid: String) throws -> Int64 {
        let stmt = try prepare("SELECT COALESCE(MAX(seq), 0) + 1 FROM queued_mutations WHERE uid = ?;")
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, index: 1, value: uid)
        let rc = sqlite3_step(stmt)
        if rc == SQLITE_ROW {
            return sqlite3_column_int64(stmt, 0)
        }
        if rc != SQLITE_DONE {
            throw lastSqliteError()
        }
        return 1
    }

    private func insertOrReplaceMutation(_ mutation: QueuedMutation, seq: Int64) throws {
        let sql = """
        INSERT OR REPLACE INTO queued_mutations
        (uid, mutation_id, id, kind, version, value_json, created_at, seq, attempts, last_error, remove_group, depends_on_mutation_id, base_value_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
        """
        let stmt = try prepare(sql)
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, index: 1, value: mutation.uid)
        bindText(stmt, index: 2, value: mutation.mutationId)
        bindText(stmt, index: 3, value: mutation.id.lowercased())
        bindText(stmt, index: 4, value: mutation.kind.rawValue)
        sqlite3_bind_int(stmt, 5, Int32(mutation.version))
        bindOptionalText(stmt, index: 6, value: mutation.valueJson)
        sqlite3_bind_int64(stmt, 7, mutation.createdAt)
        sqlite3_bind_int64(stmt, 8, seq)
        sqlite3_bind_int(stmt, 9, Int32(mutation.attempts))
        bindOptionalText(stmt, index: 10, value: mutation.lastError)
        sqlite3_bind_int(stmt, 11, mutation.removeGroup ? 1 : 0)
        bindOptionalText(stmt, index: 12, value: mutation.dependsOnMutationId)
        bindOptionalText(stmt, index: 13, value: mutation.baseValueJson)
        try stepDone(stmt)
    }

    private func ensureColumnExists(table: String, column: String, definition: String) throws {
        let stmt = try prepare("PRAGMA table_info(\(table));")
        defer { sqlite3_finalize(stmt) }
        var found = false
        while true {
            let rc = sqlite3_step(stmt)
            if rc == SQLITE_ROW {
                if let name = columnText(stmt, index: 1), name.caseInsensitiveCompare(column) == .orderedSame {
                    found = true
                    break
                }
            } else if rc == SQLITE_DONE {
                break
            } else {
                throw lastSqliteError()
            }
        }
        if !found {
            try executeUnprepared("ALTER TABLE \(table) ADD COLUMN \(column) \(definition);")
        }
    }

    private func readMeta(uid: String) -> PartitionMeta {
        let sql = "SELECT uid, cursor, last_synced_at FROM partition_meta WHERE uid = ? LIMIT 1;"
        guard let stmt = try? prepare(sql) else { return PartitionMeta(uid: uid) }
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, index: 1, value: uid)
        guard sqlite3_step(stmt) == SQLITE_ROW else {
            return PartitionMeta(uid: uid)
        }
        let cursor = columnText(stmt, index: 1) ?? "0"
        let syncedAt: Int64? = sqlite3_column_type(stmt, 2) == SQLITE_NULL ? nil : sqlite3_column_int64(stmt, 2)
        return PartitionMeta(uid: uid, cursor: cursor, lastSyncedAt: syncedAt)
    }

    private func upsertMeta(_ meta: PartitionMeta) throws {
        let sql = "INSERT OR REPLACE INTO partition_meta (uid, cursor, last_synced_at) VALUES (?, ?, ?);"
        let stmt = try prepare(sql)
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, index: 1, value: meta.uid)
        bindText(stmt, index: 2, value: meta.cursor)
        if let syncedAt = meta.lastSyncedAt {
            sqlite3_bind_int64(stmt, 3, syncedAt)
        } else {
            sqlite3_bind_null(stmt, 3)
        }
        try stepDone(stmt)
    }

    private func readRecordRow(_ stmt: OpaquePointer) -> TodoRecord? {
        guard let id = columnText(stmt, index: 0),
              let kindRaw = columnText(stmt, index: 1),
              let kind = TodoRecordKind.fromWire(kindRaw),
              let updatedAt = columnText(stmt, index: 5)
        else {
            return nil
        }
        let version = Int(sqlite3_column_int(stmt, 2))
        let valueJson = columnText(stmt, index: 3)
        let createdAt = columnText(stmt, index: 4)
        let deletedAt = columnText(stmt, index: 6)
        return TodoRecord(
            id: id,
            kind: kind,
            version: version,
            valueJson: valueJson,
            createdAt: createdAt,
            updatedAt: updatedAt,
            deletedAt: deletedAt,
            lastActivityAt: columnText(stmt, index: 7)
        )
    }

    private func readMutationRow(_ stmt: OpaquePointer) -> QueuedMutation? {
        guard let uid = columnText(stmt, index: 0),
              let mutationId = columnText(stmt, index: 1),
              let id = columnText(stmt, index: 2),
              let kindRaw = columnText(stmt, index: 3),
              let kind = TodoRecordKind.fromWire(kindRaw)
        else {
            return nil
        }
        return QueuedMutation(
            uid: uid,
            mutationId: mutationId,
            id: id,
            kind: kind,
            version: Int(sqlite3_column_int(stmt, 4)),
            valueJson: columnText(stmt, index: 5),
            createdAt: sqlite3_column_int64(stmt, 6),
            attempts: Int(sqlite3_column_int(stmt, 7)),
            lastError: columnText(stmt, index: 8),
            removeGroup: sqlite3_column_int(stmt, 9) != 0,
            dependsOnMutationId: columnText(stmt, index: 10),
            baseValueJson: columnText(stmt, index: 11)
        )
    }

    private func bindText(_ stmt: OpaquePointer, index: Int32, value: String) {
        sqlite3_bind_text(stmt, index, value, -1, sqliteTransient)
    }

    private func bindOptionalText(_ stmt: OpaquePointer, index: Int32, value: String?) {
        if let value {
            sqlite3_bind_text(stmt, index, value, -1, sqliteTransient)
        } else {
            sqlite3_bind_null(stmt, index)
        }
    }

    private func columnText(_ stmt: OpaquePointer, index: Int32) -> String? {
        guard sqlite3_column_type(stmt, index) != SQLITE_NULL,
              let cStr = sqlite3_column_text(stmt, index)
        else {
            return nil
        }
        return String(cString: cStr)
    }
}
