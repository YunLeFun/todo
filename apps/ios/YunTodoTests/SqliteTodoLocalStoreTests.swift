import Foundation
import SQLite3
import XCTest
@testable import YunTodo

nonisolated final class SqliteTodoLocalStoreTests: XCTestCase {
    private func makeTempDBURL() -> URL {
        FileManager.default.temporaryDirectory
            .appendingPathComponent("yunle-todo-test-\(UUID().uuidString.lowercased()).sqlite")
    }

    func testActivitySurvivesOfflineOrganizationAndSqliteRoundTrip() throws {
        let url = makeTempDBURL()
        defer { try? FileManager.default.removeItem(at: url) }
        let store = try SqliteTodoLocalStore(databaseURL: url)
        let old = "2022-11-22T06:00:00Z"
        let moved = "2025-02-01T06:00:00Z"
        let edited = "2025-03-01T06:00:00Z"
        let prior = TodoRecord(id: "old", kind: .task, version: 1,
                               valueJson: #"{"title":"旧任务","status":"notStarted","checklistItems":[{"displayName":"确认","isChecked":false}]}"#,
                               updatedAt: old)
        try store.putRecords(uid: "a", records: [prior])
        let organized = #"{"status":"notStarted","title":"旧任务","tags":["蓝色"],"importance":"normal","checklistItems":[{"isChecked":false,"displayName":"确认"}]}"#
        let result = try store.mutateRecordAndEnqueue(uid: "a", id: prior.id, kind: .task, localOnly: true,
                                                     createdAt: 1, nowIso: moved, mutationIdOverride: nil) { _ in
            .apply(valueJson: organized)
        }
        XCTAssertEqual(result?.updatedAt, moved)
        XCTAssertEqual(result?.lastActivityAt, old)
        let reopened = try SqliteTodoLocalStore(databaseURL: url)
        let stored = try XCTUnwrap(reopened.listRecords(uid: "a").first)
        XCTAssertEqual(stored.lastActivityAt, old)
        XCTAssertEqual(TodoJson.parseRecord(from: TodoJson.recordToJsonObject(stored))?.lastActivityAt, old)
        let updated = try reopened.mutateRecordAndEnqueue(uid: "a", id: prior.id, kind: .task, localOnly: false,
                                                         createdAt: 2, nowIso: edited, mutationIdOverride: nil) { _ in
            .apply(valueJson: organized.replacingOccurrences(of: "false", with: "true"))
        }
        XCTAssertEqual(updated?.lastActivityAt, edited)

        let value = try XCTUnwrap(TodoJson.parseTaskValue(organized))
        let tasks = [TodoTaskItem(id: "old", version: 1, value: value, updatedAt: moved, lastActivityAt: old),
                     TodoTaskItem(id: "recent", version: 1, value: value, updatedAt: "2024-01-01T00:00:00Z")]
        XCTAssertEqual(TodoJson.laterTimestamp("2025-02-01T06:00:00.500Z", moved), "2025-02-01T06:00:00.500Z")
        var invalid = tasks
        invalid[0].lastActivityAt = "invalid"
        XCTAssertEqual(TodoSortMode.updated.sortTasks(invalid, ignoreOrganizing: true).first?.id, "old")
        XCTAssertEqual(TodoSortMode.updated.sortTasks(tasks).first?.id, "old")
        XCTAssertEqual(TodoSortMode.updated.sortTasks(tasks, ignoreOrganizing: true).first?.id, "recent")
        XCTAssertEqual(TodoSortMode.created.sortTasks(tasks, ignoreOrganizing: true).first?.id, "old")
    }

    @MainActor
    func testViewPreferencesAreLocalToAccountAndList() throws {
        let name = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: name))
        defer { defaults.removePersistentDomain(forName: name) }
        let scope = TodoTaskViewScope(uid: "a", route: "personal:all")
        TodoTagHelper.setViewMode(.byTag, forKey: scope.route, defaults: defaults)
        XCTAssertEqual(scope.load(defaults: defaults).group, .byTag)
        XCTAssertFalse(scope.load(defaults: defaults).ignoreOrganizing)
        let pref = TodoTaskViewPreferences(group: .byTag, sort: .updated, ignoreOrganizing: true)
        scope.save(pref, defaults: defaults)
        XCTAssertEqual(scope.load(defaults: defaults), pref)
        let other = TodoTaskViewScope(uid: "b", route: scope.route).load(defaults: defaults)
        XCTAssertFalse(other.ignoreOrganizing)
        XCTAssertEqual(other.group, .flat)
        XCTAssertFalse(TodoTaskViewScope(uid: "a", route: "shared:all").load(defaults: defaults).ignoreOrganizing)
    }

    func testPersistsRecordsAcrossTwoConnectionsAndIsolatesPartitionsByUid() throws {
        let dbURL = makeTempDBURL()
        defer { try? FileManager.default.removeItem(at: dbURL) }

        let storeA = try SqliteTodoLocalStore(databaseURL: dbURL)
        let storeB = try SqliteTodoLocalStore(databaseURL: dbURL)
        let recordA = TodoRecord(
            id: "task-1",
            kind: .task,
            version: 1,
            valueJson: TodoJson.buildNewTaskJson(title: "用户 A 的待办"),
            updatedAt: "2026-12-01T08:00:00Z"
        )
        let recordB = TodoRecord(
            id: "task-1",
            kind: .task,
            version: 2,
            valueJson: TodoJson.buildNewTaskJson(title: "用户 B 的待办"),
            updatedAt: "2026-12-01T09:00:00Z"
        )

        try storeA.putRecords(uid: "user-a", records: [recordA])
        try storeB.putRecords(uid: "user-b", records: [recordB])
        try storeA.putMeta(PartitionMeta(uid: "user-a", cursor: "42", lastSyncedAt: 123_456))

        let loadedA = try XCTUnwrap(storeB.getRecord(uid: "user-a", id: "TASK-1"))
        let loadedB = try XCTUnwrap(storeA.getRecord(uid: "user-b", id: "task-1"))
        XCTAssertEqual(TodoJson.parseTaskValue(loadedA.valueJson ?? "")?.title, "用户 A 的待办")
        XCTAssertEqual(TodoJson.parseTaskValue(loadedB.valueJson ?? "")?.title, "用户 B 的待办")
        XCTAssertEqual(storeB.getMeta(uid: "user-a").cursor, "42")
        XCTAssertEqual(storeA.getMeta(uid: "user-b").cursor, "0")
    }

    func testConfirmsAndDropsMutationsTransactionally() throws {
        let dbURL = makeTempDBURL()
        defer { try? FileManager.default.removeItem(at: dbURL) }

        let store = try SqliteTodoLocalStore(databaseURL: dbURL)
        let uid = "user-1"
        let valueJson = TodoJson.buildNewTaskJson(title: "离线任务")
        let mut1 = QueuedMutation(
            uid: uid,
            mutationId: "mut-1",
            id: "task-1",
            kind: .task,
            version: 0,
            valueJson: valueJson,
            createdAt: 100
        )
        try store.putMutation(mut1)
        try store.putRecords(
            uid: uid,
            records: [
                TodoRecord(id: "task-1", kind: .task, version: 0, valueJson: valueJson, updatedAt: "2026-12-01T08:00:00Z"),
            ]
        )
        XCTAssertEqual(store.countMutations(uid: uid), 1)
        XCTAssertEqual(store.peekFirstMutation(uid: uid)?.mutationId, "mut-1")

        let serverRecord = TodoRecord(
            id: "task-1",
            kind: .task,
            version: 1,
            valueJson: valueJson,
            updatedAt: "2026-12-01T08:00:01Z"
        )
        try store.confirmMutation(uid: uid, mutationId: "mut-1", serverRecord: serverRecord)
        XCTAssertEqual(store.countMutations(uid: uid), 0)
        XCTAssertNil(store.peekFirstMutation(uid: uid))
        XCTAssertEqual(store.getRecord(uid: uid, id: "task-1")?.version, 1)

        var mut2 = mut1
        mut2.mutationId = "mut-2"
        mut2.id = "task-2"
        mut2.createdAt = 200
        try store.putMutation(mut2)
        try store.putRecords(
            uid: uid,
            records: [
                TodoRecord(id: "task-2", kind: .task, version: 0, valueJson: valueJson, updatedAt: "2026-12-01T08:05:00Z"),
            ]
        )
        try store.resolveDroppedMutation(uid: uid, mutationId: "mut-2", deleteRecordId: "task-2", resetCursor: true)
        XCTAssertTrue(store.listMutations(uid: uid).isEmpty)
        XCTAssertNil(store.getRecord(uid: uid, id: "task-2"))
        XCTAssertEqual(store.getMeta(uid: uid).cursor, "0")
    }

    func testOrdersMutationsByDurableSequenceEvenAfterClockRollback() throws {
        let dbURL = makeTempDBURL()
        defer { try? FileManager.default.removeItem(at: dbURL) }

        let store = try SqliteTodoLocalStore(databaseURL: dbURL)
        let uid = "uid-seq"
        let mutFirst = QueuedMutation(
            uid: uid,
            mutationId: "m-first",
            id: "list-1",
            kind: .list,
            version: 0,
            valueJson: TodoJson.buildListJson(title: "清单"),
            createdAt: 5_000_000
        )
        let recFirst = TodoRecord(id: "list-1", kind: .list, version: 0, valueJson: mutFirst.valueJson, updatedAt: "2026-12-01T08:00:00Z")
        try store.enqueueMutationAndRecord(uid: uid, mutation: mutFirst, record: recFirst)

        let mutSecond = QueuedMutation(
            uid: uid,
            mutationId: "m-second",
            id: "task-1",
            kind: .task,
            version: 0,
            valueJson: TodoJson.buildNewTaskJson(title: "子任务", listId: "list-1"),
            createdAt: 1_000
        )
        let recSecond = TodoRecord(id: "task-1", kind: .task, version: 0, valueJson: mutSecond.valueJson, updatedAt: "2026-12-01T07:00:00Z")
        try store.enqueueMutationAndRecord(uid: uid, mutation: mutSecond, record: recSecond)

        let ordered = store.listMutations(uid: uid)
        XCTAssertEqual(ordered.map(\.mutationId), ["m-first", "m-second"])
        XCTAssertEqual(store.peekFirstMutation(uid: uid)?.mutationId, "m-first")
    }

    func testPersistsRemoveGroupFlagAcrossReopen() throws {
        let dbURL = makeTempDBURL()
        defer { try? FileManager.default.removeItem(at: dbURL) }

        let store = try SqliteTodoLocalStore(databaseURL: dbURL)
        let mut = QueuedMutation(
            uid: "u-grp",
            mutationId: "m-ungroup",
            id: "list-1",
            kind: .list,
            version: 2,
            valueJson: TodoJson.buildListJson(title: "工作"),
            createdAt: 500,
            removeGroup: true
        )
        try store.putMutation(mut)

        let reopened = try SqliteTodoLocalStore(databaseURL: dbURL)
        let loaded = try XCTUnwrap(reopened.listMutations(uid: "u-grp").first)
        XCTAssertTrue(loaded.removeGroup)
    }

    func testThrowsOnWriteToReadOnlyDatabaseWithoutSilentSuccess() throws {
        let dbURL = makeTempDBURL()
        defer {
            try? FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: dbURL.path)
            try? FileManager.default.removeItem(at: dbURL)
        }
        let writable = try SqliteTodoLocalStore(databaseURL: dbURL)
        try writable.putRecords(
            uid: "u1",
            records: [
                TodoRecord(id: "t1", kind: .task, version: 1, valueJson: TodoJson.buildNewTaskJson(title: "初始"), updatedAt: "2026-12-01T08:00:00Z"),
            ]
        )
        try FileManager.default.setAttributes([.posixPermissions: 0o444], ofItemAtPath: dbURL.path)
        let roStore = try SqliteTodoLocalStore(databaseURL: dbURL)
        XCTAssertThrowsError(
            try roStore.putRecords(
                uid: "u1",
                records: [TodoRecord(id: "t2", kind: .task, version: 1, valueJson: TodoJson.buildNewTaskJson(title: "失败"), updatedAt: "2026-12-01T09:00:00Z")]
            )
        )
    }

    func testThrowingReadsPropagateSqliteErrorsAndAtomicRecurringCompletionCommitsTogether() throws {
        let dbURL = makeTempDBURL()
        defer { try? FileManager.default.removeItem(at: dbURL) }

        let store = try SqliteTodoLocalStore(databaseURL: dbURL)
        let rec = try XCTUnwrap(TodoRecurrenceEngine.buildRecurrence(preset: .daily, baseDateKey: "2026-12-01"))
        let parentJson = TodoJson.buildNewTaskJson(title: "原子循环", dueDateKey: "2026-12-01", recurrence: rec)
        _ = try store.mutateRecordAndEnqueue(
            uid: "u-atomic",
            id: "task-atomic-1",
            kind: .task,
            localOnly: false,
            createdAt: 100,
            nowIso: "2026-12-01T08:00:00Z"
        ) { _ in .apply(valueJson: parentJson) }

        let result = try XCTUnwrap(
            store.applyTaskCompletionTransition(
                uid: "u-atomic",
                taskId: "task-atomic-1",
                localOnly: false,
                targetStatus: .completed,
                createdAt: 200,
                nowIso: "2026-12-01T09:00:00Z",
                today: TodoDateUtils.date(fromKey: "2026-12-01")!
            )
        )
        XCTAssertNotNil(result.spawnedSuccessor)
        let child = try XCTUnwrap(result.spawnedSuccessor)
        let records = try store.tryListRecords(uid: "u-atomic")
        XCTAssertEqual(records.count, 2)
        let mutations = try store.tryListMutations(uid: "u-atomic")
        // Initial create + parent completion + child create
        XCTAssertEqual(mutations.count, 3)
        XCTAssertEqual(mutations.last?.id, child.id)

        // Verify read errors propagate instead of looking like empty results
        var rawDb: OpaquePointer?
        XCTAssertEqual(sqlite3_open_v2(dbURL.path, &rawDb, SQLITE_OPEN_READWRITE, nil), SQLITE_OK)
        defer { if let rawDb { sqlite3_close(rawDb) } }
        XCTAssertEqual(sqlite3_exec(rawDb, "DROP TABLE queued_mutations; DROP TABLE todo_records;", nil, nil, nil), SQLITE_OK)

        XCTAssertThrowsError(try store.tryListRecords(uid: "u-atomic"))
        XCTAssertThrowsError(try store.tryPeekFirstMutation(uid: "u-atomic"))
        XCTAssertThrowsError(try store.tryExportLocalSnapshotJson(uid: "u-atomic"))
    }

    func testRecurringTombstoneRecompletionSpawnsAttempt1AndPreservesHtmlAndTags() throws {
        let dbURL = makeTempDBURL()
        defer { try? FileManager.default.removeItem(at: dbURL) }

        let store = try SqliteTodoLocalStore(databaseURL: dbURL)
        let importedJson = #"{"title":"月报归档","status":"notStarted","dueDateTime":{"dateTime":"2026-12-01T00:00:00.0000000","timeZone":"UTC"},"body":{"content":"<p>详情 <a href=\"https://yunle.fun\">链接</a></p>","contentType":"html"},"tags":["工作","重要"],"recurrence":{"pattern":{"type":"daily","interval":1},"range":{"type":"noEnd","startDate":"2026-12-01"}}}"#
        _ = try store.mutateRecordAndEnqueue(
            uid: "u-recur",
            id: "task-parent-html",
            kind: .task,
            localOnly: false,
            createdAt: 10,
            nowIso: "2026-12-01T08:00:00Z"
        ) { _ in .apply(valueJson: importedJson) }

        // Complete once -> spawns attempt 0
        let firstOutcome = try XCTUnwrap(
            store.applyTaskCompletionTransition(
                uid: "u-recur",
                taskId: "task-parent-html",
                localOnly: false,
                targetStatus: .completed,
                createdAt: 20,
                nowIso: "2026-12-01T09:00:00Z",
                today: TodoDateUtils.date(fromKey: "2026-12-01")!
            )
        )
        let firstChild = try XCTUnwrap(firstOutcome.spawnedSuccessor)
        let childObj = try XCTUnwrap(TodoJson.jsonObject(from: try XCTUnwrap(firstChild.valueJson)))
        XCTAssertEqual((childObj["body"] as? [String: Any])?["contentType"] as? String, "html")
        XCTAssertEqual(childObj["tags"] as? [String], ["工作", "重要"])
        XCTAssertNil(childObj["categories"])

        // Undo -> reopen parent and tombstone child
        _ = try store.applyTaskCompletionTransition(
            uid: "u-recur",
            taskId: "task-parent-html",
            localOnly: false,
            targetStatus: .notStarted,
            createdAt: 30,
            nowIso: "2026-12-01T09:01:00Z",
            today: TodoDateUtils.date(fromKey: "2026-12-01")!
        )
        _ = try store.mutateRecordAndEnqueue(
            uid: "u-recur",
            id: firstChild.id,
            kind: .task,
            localOnly: false,
            createdAt: 31,
            nowIso: "2026-12-01T09:01:01Z"
        ) { _ in .apply(valueJson: nil) }

        // Complete again -> skips tombstoned attempt 0 and spawns attempt 1
        let secondOutcome = try XCTUnwrap(
            store.applyTaskCompletionTransition(
                uid: "u-recur",
                taskId: "task-parent-html",
                localOnly: false,
                targetStatus: .completed,
                createdAt: 40,
                nowIso: "2026-12-01T09:02:00Z",
                today: TodoDateUtils.date(fromKey: "2026-12-01")!
            )
        )
        let secondChild = try XCTUnwrap(secondOutcome.spawnedSuccessor)
        XCTAssertNotEqual(secondChild.id, firstChild.id)
        XCTAssertEqual(
            secondChild.id,
            TodoRecurrenceEngine.deterministicNextTaskId(parentTaskId: "task-parent-html", nextDueKey: "2026-12-02", attempt: 1)
        )
    }

    func testRecurringCompletionShiftsMultipleRemindersPreservingAdditionalIds() throws {
        let dbURL = makeTempDBURL()
        defer { try? FileManager.default.removeItem(at: dbURL) }
        let store = try SqliteTodoLocalStore(databaseURL: dbURL)
        let parentJson = TodoJson.buildNewTaskJson(
            title: "吃药",
            dueDateKey: "2027-01-14",
            reminderDateTime: TodoDateTime(dateTime: "2027-01-14T12:30:00", timeZone: "Asia/Shanghai"),
            isReminderOn: true,
            additionalReminders: [
                TodoReminderEntry(id: "rem-eve", dateTime: "2027-01-14T18:30:00", timeZone: "Asia/Shanghai"),
            ],
            recurrence: TodoRecurrenceEngine.buildRecurrence(preset: .monthly, baseDateKey: "2027-01-14")
        )
        _ = try store.mutateRecordAndEnqueue(
            uid: "u-multi",
            id: "task-multi-rem",
            kind: .task,
            localOnly: false,
            createdAt: 10,
            nowIso: "2027-01-14T00:00:00Z"
        ) { _ in .apply(valueJson: parentJson) }

        let outcome = try XCTUnwrap(
            store.applyTaskCompletionTransition(
                uid: "u-multi",
                taskId: "task-multi-rem",
                localOnly: false,
                targetStatus: .completed,
                createdAt: 20,
                nowIso: "2027-01-14T12:00:00Z",
                today: TodoDateUtils.date(fromKey: "2027-01-14")!
            )
        )
        let child = try XCTUnwrap(outcome.spawnedSuccessor)
        let parsedChild = try XCTUnwrap(TodoJson.parseTaskValue(try XCTUnwrap(child.valueJson)))
        XCTAssertTrue(parsedChild.isReminderOn)
        XCTAssertEqual(parsedChild.reminderDateTime?.dateTime, "2027-02-14T12:30:00")
        XCTAssertEqual(parsedChild.additionalReminders.count, 1)
        XCTAssertEqual(parsedChild.additionalReminders[0].id, "rem-eve")
        XCTAssertEqual(parsedChild.additionalReminders[0].dateTime, "2027-02-14T18:30:00")
    }

    func testAtomicListDeleteMovesTasksAndShareValidatesDeletedList() throws {
        let dbURL = makeTempDBURL()
        defer { try? FileManager.default.removeItem(at: dbURL) }

        let store = try SqliteTodoLocalStore(databaseURL: dbURL)
        _ = try store.mutateRecordAndEnqueue(
            uid: "u-list",
            id: "list-a",
            kind: .list,
            localOnly: false,
            createdAt: 10,
            nowIso: "2026-12-01T08:00:00Z"
        ) { _ in .apply(valueJson: TodoJson.buildListJson(title: "项目A")) }
        _ = try store.mutateRecordAndEnqueue(
            uid: "u-list",
            id: "task-a",
            kind: .task,
            localOnly: false,
            createdAt: 11,
            nowIso: "2026-12-01T08:01:00Z"
        ) { _ in .apply(valueJson: TodoJson.buildNewTaskJson(title: "在项目A", listId: "list-a")) }

        XCTAssertTrue(
            try store.deleteListAndMoveTasksToInbox(
                uid: "u-list",
                listId: "list-a",
                localOnly: false,
                createdAt: 20,
                nowIso: "2026-12-01T08:05:00Z"
            )
        )
        let movedTask = try XCTUnwrap(store.getRecord(uid: "u-list", id: "task-a"))
        XCTAssertNil(TodoJson.parseTaskValue(try XCTUnwrap(movedTask.valueJson))?.listId)
        XCTAssertNotNil(store.getRecord(uid: "u-list", id: "list-a")?.deletedAt)

        // Capturing to deleted list falls back cleanly to Inbox (listId == nil)
        let shared = try XCTUnwrap(
            store.createSharedTaskValidatingList(
                uid: "u-list",
                taskId: "task-shared",
                listId: "list-a",
                localOnly: false,
                createdAt: 30,
                nowIso: "2026-12-01T08:06:00Z"
            ) { validatedListId in
                TodoJson.buildNewTaskJson(title: "分享任务", listId: validatedListId)
            }
        )
        XCTAssertNil(TodoJson.parseTaskValue(try XCTUnwrap(shared.valueJson))?.listId)
    }

    func testDeleteListWithDeleteTasksQueuesTaskDeletesBeforeListDelete() throws {
        let dbURL = makeTempDBURL()
        defer { try? FileManager.default.removeItem(at: dbURL) }

        let store = try SqliteTodoLocalStore(databaseURL: dbURL)
        let uid = "u-purge"
        let listId = "11111111-1111-4111-8111-111111111111"
        let taskId = "22222222-2222-4222-8222-222222222222"
        let otherId = "33333333-3333-4333-8333-333333333333"

        try store.putRecords(uid: uid, records: [
            TodoRecord(id: listId, kind: .list, version: 1, valueJson: TodoJson.buildListJson(title: "待删"), updatedAt: "2026-12-01T08:00:00Z"),
            TodoRecord(id: taskId, kind: .task, version: 2, valueJson: TodoJson.buildNewTaskJson(title: "成员", listId: listId), updatedAt: "2026-12-01T08:01:00Z"),
            TodoRecord(id: otherId, kind: .task, version: 1, valueJson: TodoJson.buildNewTaskJson(title: "保留"), updatedAt: "2026-12-01T08:02:00Z"),
        ])

        XCTAssertTrue(
            try store.deleteList(
                uid: uid,
                listId: listId,
                deleteTasks: true,
                localOnly: false,
                createdAt: 100,
                nowIso: "2026-12-02T00:00:00Z"
            )
        )

        let mutations = store.listMutations(uid: uid)
        XCTAssertEqual(mutations.count, 2)
        XCTAssertEqual(mutations.map(\.kind), [.task, .list])
        XCTAssertTrue(mutations.allSatisfy { $0.valueJson == nil })
        XCTAssertEqual(mutations.last?.id, listId)
        XCTAssertNotNil(store.getRecord(uid: uid, id: taskId)?.deletedAt)
        XCTAssertNotNil(store.getRecord(uid: uid, id: listId)?.deletedAt)
        XCTAssertNil(store.getRecord(uid: uid, id: otherId)?.deletedAt)
    }

    func testResolveDroppedMutationSkipsWhenVersionRebasedInQueue() throws {
        let dbURL = makeTempDBURL()
        defer { try? FileManager.default.removeItem(at: dbURL) }

        let store = try SqliteTodoLocalStore(databaseURL: dbURL)
        let uid = "u-rebase-drop"
        let valueJson = TodoJson.buildNewTaskJson(title: "附件并发")
        let mut = QueuedMutation(
            uid: uid,
            mutationId: "mut-rebase",
            id: "task-rebase",
            kind: .task,
            version: 2,
            valueJson: valueJson,
            createdAt: 100
        )
        let localRec = TodoRecord(
            id: "task-rebase",
            kind: .task,
            version: 2,
            valueJson: valueJson,
            updatedAt: "2026-12-01T08:05:00Z"
        )
        try store.enqueueMutationAndRecord(uid: uid, mutation: mut, record: localRec)

        let conflictServerRec = TodoRecord(
            id: "task-rebase",
            kind: .task,
            version: 1,
            valueJson: TodoJson.buildNewTaskJson(title: "旧版冲突"),
            updatedAt: "2026-12-01T08:01:00Z"
        )
        let dropped = try store.resolveDroppedMutation(
            uid: uid,
            mutationId: "mut-rebase",
            upsertRecord: conflictServerRec,
            deleteRecordId: nil,
            resetCursor: false,
            cancelDependents: true,
            expectedVersion: 1
        )
        XCTAssertFalse(dropped)
        XCTAssertEqual(store.listMutations(uid: uid).map(\.version), [2])
        XCTAssertEqual(store.getRecord(uid: uid, id: "task-rebase")?.version, 2)
    }

    func testBatchMoveTasksToListChecksDestinationInsideTransaction() throws {
        let dbURL = makeTempDBURL()
        defer { try? FileManager.default.removeItem(at: dbURL) }

        let store = try SqliteTodoLocalStore(databaseURL: dbURL)
        let uid = "u-batch-move"
        _ = try store.mutateRecordAndEnqueue(
            uid: uid,
            id: "list-dest",
            kind: .list,
            localOnly: false,
            createdAt: 1,
            nowIso: "2026-12-01T08:00:00Z"
        ) { _ in .apply(valueJson: #"{"title":"目标清单"}"#) }
        _ = try store.mutateRecordAndEnqueue(
            uid: uid,
            id: "task-1",
            kind: .task,
            localOnly: false,
            createdAt: 2,
            nowIso: "2026-12-01T08:00:01Z"
        ) { _ in .apply(valueJson: TodoJson.buildNewTaskJson(title: "待办一")) }
        _ = try store.mutateRecordAndEnqueue(
            uid: uid,
            id: "task-2",
            kind: .task,
            localOnly: false,
            createdAt: 3,
            nowIso: "2026-12-01T08:00:02Z"
        ) { _ in .apply(valueJson: TodoJson.buildNewTaskJson(title: "待办二")) }

        let moved = try store.batchMoveTasksToList(
            uid: uid,
            taskIds: ["task-1", "task-2", "task-missing"],
            targetListId: "list-dest",
            localOnly: false,
            createdAt: 10,
            nowIso: "2026-12-01T08:01:00Z"
        )
        XCTAssertEqual(moved, 2)
        XCTAssertEqual(TodoJson.parseTaskValue(try XCTUnwrap(store.getRecord(uid: uid, id: "task-1")?.valueJson))?.listId, "list-dest")
        XCTAssertEqual(TodoJson.parseTaskValue(try XCTUnwrap(store.getRecord(uid: uid, id: "task-2")?.valueJson))?.listId, "list-dest")

        let movedAgain = try store.batchMoveTasksToList(
            uid: uid,
            taskIds: ["task-1"],
            targetListId: "list-dest",
            localOnly: false,
            createdAt: 20,
            nowIso: "2026-12-01T08:02:00Z"
        )
        XCTAssertEqual(movedAgain, 0)

        // Deleted list cannot receive moved tasks.
        _ = try store.deleteList(
            uid: uid,
            listId: "list-dest",
            deleteTasks: false,
            localOnly: false,
            createdAt: 30,
            nowIso: "2026-12-01T08:03:00Z"
        )
        let movedIntoDeleted = try store.batchMoveTasksToList(
            uid: uid,
            taskIds: ["task-1"],
            targetListId: "list-dest",
            localOnly: false,
            createdAt: 40,
            nowIso: "2026-12-01T08:04:00Z"
        )
        XCTAssertEqual(movedIntoDeleted, 0)
        XCTAssertNil(TodoJson.parseTaskValue(try XCTUnwrap(store.getRecord(uid: uid, id: "task-1")?.valueJson))?.listId)
    }
}
