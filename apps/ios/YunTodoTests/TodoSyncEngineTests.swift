import Foundation
import XCTest
@testable import YunTodo

nonisolated final class TodoSyncEngineTests: XCTestCase {
    private func makeTempStore() throws -> (SqliteTodoLocalStore, URL) {
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("yunle-todo-sync-\(UUID().uuidString.lowercased()).sqlite")
        return (try SqliteTodoLocalStore(databaseURL: url), url)
    }

    func testEnqueueMutationWritesLowercaseIdAndSyncFlushesFifo() async throws {
        let (store, url) = try makeTempStore()
        defer { try? FileManager.default.removeItem(at: url) }

        let api = MockTodoApiClient(
            onSync: { cursor, _, _, _ in
                if cursor == "0" {
                    return SyncPageResponse(
                        records: [
                            TodoRecord(
                                id: "task-abc",
                                kind: .task,
                                version: 0,
                                valueJson: TodoJson.buildNewTaskJson(title: "云端旧值"),
                                updatedAt: "2026-12-01T07:00:00Z"
                            ),
                        ],
                        cursor: "1",
                        hasMore: false
                    )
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
                        updatedAt: "2026-12-01T08:00:00Z"
                    )
                )
            }
        )

        let engine = TodoSyncEngine(localStore: store, apiClient: api)
        let optimistic = try engine.enqueueMutation(
            uid: "uid-1",
            id: "TASK-ABC",
            kind: .task,
            expectedVersion: 0,
            valueJson: TodoJson.buildNewTaskJson(title: "本地新值"),
            localOnly: false
        )
        XCTAssertEqual(optimistic.id, "task-abc")
        XCTAssertEqual(store.listMutations(uid: "uid-1").count, 1)

        let result = try await engine.syncPartition(uid: "uid-1")
        XCTAssertEqual(result.flushedCount, 1)
        XCTAssertTrue(store.listMutations(uid: "uid-1").isEmpty)
        let finalRecord = try XCTUnwrap(store.getRecord(uid: "uid-1", id: "task-abc"))
        XCTAssertEqual(finalRecord.version, 1)
        XCTAssertEqual(TodoJson.parseTaskValue(finalRecord.valueJson ?? "")?.title, "本地新值")
    }

    func testVersionConflictResolvesToServerRecordWithNotice() async throws {
        let (store, url) = try makeTempStore()
        defer { try? FileManager.default.removeItem(at: url) }

        let serverWinner = TodoRecord(
            id: "task-conflict",
            kind: .task,
            version: 3,
            valueJson: TodoJson.buildNewTaskJson(title: "云端胜出版本"),
            updatedAt: "2026-12-01T10:00:00Z"
        )

        let api = MockTodoApiClient(
            onSync: { _, _, _, _ in
                SyncPageResponse(records: [], cursor: "1", hasMore: false)
            },
            onApply: { _, _, _ in
                throw TodoApiError(
                    status: 409,
                    code: "version_conflict",
                    message: "conflict",
                    conflictRecord: serverWinner
                )
            }
        )

        let engine = TodoSyncEngine(localStore: store, apiClient: api)
        try engine.enqueueMutation(
            uid: "uid-conflict",
            id: "task-conflict",
            kind: .task,
            expectedVersion: 1,
            valueJson: TodoJson.buildNewTaskJson(title: "本地旧版本修改"),
            localOnly: false
        )

        let result = try await engine.syncPartition(uid: "uid-conflict")
        XCTAssertEqual(result.flushedCount, 0)
        XCTAssertEqual(result.notices.count, 1)
        XCTAssertEqual(result.notices.first?.kind, .conflict)
        XCTAssertTrue(store.listMutations(uid: "uid-conflict").isEmpty)
        let saved = try XCTUnwrap(store.getRecord(uid: "uid-conflict", id: "task-conflict"))
        XCTAssertEqual(saved.version, 3)
        XCTAssertEqual(TodoJson.parseTaskValue(saved.valueJson ?? "")?.title, "云端胜出版本")
    }

    func testRetriable503PreservesMutationIdAndSurfacesEarlierDroppedNotice() async throws {
        let (store, url) = try makeTempStore()
        defer { try? FileManager.default.removeItem(at: url) }

        let api = MockTodoApiClient(
            onSync: { cursor, _, _, _ in
                SyncPageResponse(records: [], cursor: cursor, hasMore: false)
            },
            onApply: { mutation, _, _ in
                if mutation.id == "task-bad" {
                    throw TodoApiError(status: 422, code: "invalid_payload", message: "标题不合法")
                }
                throw TodoApiError(status: 503, code: "service_unavailable", message: "上游暂不可用")
            }
        )

        let engine = TodoSyncEngine(localStore: store, apiClient: api)
        try engine.enqueueMutation(
            uid: "uid-retry",
            id: "task-bad",
            kind: .task,
            expectedVersion: 0,
            valueJson: TodoJson.buildNewTaskJson(title: "被拒绝的任务"),
            localOnly: false
        )
        try engine.enqueueMutation(
            uid: "uid-retry",
            id: "task-retry",
            kind: .task,
            expectedVersion: 0,
            valueJson: TodoJson.buildNewTaskJson(title: "待重试"),
            localOnly: false
        )
        let originalRetryMutId = try XCTUnwrap(store.listMutations(uid: "uid-retry").last?.mutationId)

        do {
            _ = try await engine.syncPartition(uid: "uid-retry")
            XCTFail("Expected SyncRunFailure wrapping 503")
        } catch let failure as SyncRunFailure {
            XCTAssertEqual((failure.underlying as? TodoApiError)?.status, 503)
            XCTAssertEqual(failure.notices.count, 1)
            XCTAssertEqual(failure.notices.first?.message, "标题不合法")
        }

        let after = try XCTUnwrap(store.listMutations(uid: "uid-retry").first)
        XCTAssertEqual(after.mutationId, originalRetryMutId)
        XCTAssertEqual(after.attempts, 1)
        XCTAssertEqual(after.lastError, "上游暂不可用")
    }

    func testTwoOfflineEditsToSameTaskRebaseVersionAndPreserveCompletion() async throws {
        let (store, url) = try makeTempStore()
        defer { try? FileManager.default.removeItem(at: url) }

        let tracker = VersionTracker()
        let api = MockTodoApiClient(
            onSync: { _, _, _, _ in
                SyncPageResponse(records: [], cursor: "1", hasMore: false)
            },
            onApply: { mutation, _, _ in
                await tracker.append(mutation.version)
                return MutationSuccessResponse(
                    record: TodoRecord(
                        id: mutation.id,
                        kind: mutation.kind,
                        version: mutation.version + 1,
                        valueJson: mutation.valueJson,
                        updatedAt: "2026-12-01T11:00:00Z"
                    )
                )
            }
        )

        let engine = TodoSyncEngine(localStore: store, apiClient: api)
        let createJson = TodoJson.buildNewTaskJson(title: "买咖啡")
        try engine.enqueueMutation(uid: "uid-multi", id: "task-m1", kind: .task, expectedVersion: 0, valueJson: createJson, localOnly: false)
        let completeJson = TodoJson.updateTaskJson(existingRawJson: createJson, status: .completed)
        try engine.enqueueMutation(uid: "uid-multi", id: "task-m1", kind: .task, expectedVersion: 0, valueJson: completeJson, localOnly: false)

        let result = try await engine.syncPartition(uid: "uid-multi")
        XCTAssertEqual(result.flushedCount, 2)
        let versions = await tracker.values()
        XCTAssertEqual(versions, [0, 1])
        let finalRec = try XCTUnwrap(store.getRecord(uid: "uid-multi", id: "task-m1"))
        XCTAssertEqual(finalRec.version, 2)
        XCTAssertEqual(TodoJson.parseTaskValue(finalRec.valueJson ?? "")?.isCompleted, true)
    }

    func testInflightPullDoesNotOverwriteMutationQueuedDuringHttpSync() async throws {
        let (store, url) = try makeTempStore()
        defer { try? FileManager.default.removeItem(at: url) }

        let pullGate = AsyncSignalGate()
        let pullStarted = AsyncSignalGate()

        try store.putRecords(
            uid: "uid-race",
            records: [
                TodoRecord(
                    id: "task-race",
                    kind: .task,
                    version: 1,
                    valueJson: TodoJson.buildNewTaskJson(title: "初始标题"),
                    updatedAt: "2026-12-01T07:00:00Z"
                ),
            ]
        )

        let api = MockTodoApiClient(
            onSync: { cursor, _, _, _ in
                if cursor == "0" {
                    await pullStarted.signal()
                    await pullGate.wait()
                    return SyncPageResponse(
                        records: [
                            TodoRecord(
                                id: "task-race",
                                kind: .task,
                                version: 1,
                                valueJson: TodoJson.buildNewTaskJson(title: "云端旧标题"),
                                updatedAt: "2026-12-01T08:00:00Z"
                            ),
                        ],
                        cursor: "1",
                        hasMore: false
                    )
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
                        updatedAt: "2026-12-01T09:00:00Z"
                    )
                )
            }
        )

        let engine = TodoSyncEngine(localStore: store, apiClient: api)
        let syncTask = Task {
            try await engine.syncPartition(uid: "uid-race")
        }

        await pullStarted.wait()
        try engine.enqueueMutation(
            uid: "uid-race",
            id: "task-race",
            kind: .task,
            expectedVersion: 1,
            valueJson: TodoJson.buildNewTaskJson(title: "本地并发新标题"),
            localOnly: false
        )
        await pullGate.signal()

        let res = try await syncTask.value
        XCTAssertEqual(res.flushedCount, 1)
        let finalRec = try XCTUnwrap(store.getRecord(uid: "uid-race", id: "task-race"))
        XCTAssertEqual(TodoJson.parseTaskValue(finalRec.valueJson ?? "")?.title, "本地并发新标题")
        XCTAssertEqual(finalRec.version, 2)
    }

    func testLostReceiptFollowedByRemoteTombstoneAppliesDeletionDuringReconciliation() async throws {
        let (store, url) = try makeTempStore()
        defer { try? FileManager.default.removeItem(at: url) }

        let uid = "uid-tombstone"
        let taskId = "task-gone"
        try store.putRecords(
            uid: uid,
            records: [
                TodoRecord(
                    id: taskId,
                    kind: .task,
                    version: 1,
                    valueJson: TodoJson.buildNewTaskJson(title: "原始任务"),
                    updatedAt: "2026-12-01T08:00:00Z"
                ),
            ]
        )

        let api = MockTodoApiClient(
            onSync: { cursor, _, _, _ in
                if cursor == "0" {
                    return SyncPageResponse(
                        records: [
                            TodoRecord(
                                id: taskId,
                                kind: .task,
                                version: 3,
                                valueJson: nil,
                                updatedAt: "2026-12-01T09:30:00Z",
                                deletedAt: "2026-12-01T09:30:00Z"
                            ),
                        ],
                        cursor: "5",
                        hasMore: false
                    )
                }
                return SyncPageResponse(records: [], cursor: cursor, hasMore: false)
            },
            onApply: { _, _, _ in
                MutationSuccessResponse(
                    record: TodoRecord(
                        id: taskId,
                        kind: .task,
                        version: 2,
                        valueJson: TodoJson.buildNewTaskJson(title: "本地已提交但丢失回执"),
                        updatedAt: "2026-12-01T09:00:00Z"
                    )
                )
            }
        )

        let engine = TodoSyncEngine(localStore: store, apiClient: api)
        try engine.enqueueMutation(
            uid: uid,
            id: taskId,
            kind: .task,
            expectedVersion: 1,
            valueJson: TodoJson.buildNewTaskJson(title: "本地已提交但丢失回执"),
            localOnly: false
        )
        _ = try await engine.syncPartition(uid: uid)

        let finalRec = try XCTUnwrap(store.getRecord(uid: uid, id: taskId))
        XCTAssertEqual(finalRec.version, 3)
        XCTAssertNotNil(finalRec.deletedAt)
        XCTAssertNil(finalRec.valueJson)
        XCTAssertEqual(store.getMeta(uid: uid).cursor, "5")
    }

    func testHttpClientRejectsCorruptPullRecordWithoutAdvancingCursor() async {
        let client = URLSessionTodoApiClient(
            tokenProvider: { _, _, _ in "test-token" },
            transport: { request in
                let response = HTTPURLResponse(
                    url: request.url!,
                    statusCode: 200,
                    httpVersion: nil,
                    headerFields: ["Yunle-Todo-Subject": "u1"]
                )!
                return (Data(#"{"records":[{"id":"bad-record-missing-kind"}],"cursor":"9","hasMore":false}"#.utf8), response)
            }
        )

        do {
            _ = try await client.sync(cursor: "0", limit: 100, expectedUid: "u1")
            XCTFail("Expected invalid_record error")
        } catch let error as TodoApiError {
            XCTAssertEqual(error.code, "invalid_record")
        } catch {
            XCTFail("Unexpected error: \(error)")
        }
    }

    func testHttpClientRejectsMismatchedSubjectHeaderAndRespectsRemoveGroupFlag() async throws {
        let apiMismatch = URLSessionTodoApiClient(
            tokenProvider: { _, _, _ in "test-token" },
            transport: { request in
                let response = HTTPURLResponse(
                    url: request.url!,
                    statusCode: 200,
                    httpVersion: nil,
                    headerFields: ["Yunle-Todo-Subject": "other-uid"]
                )!
                return (Data(#"{"records":[],"cursor":"0","hasMore":false}"#.utf8), response)
            }
        )

        do {
            _ = try await apiMismatch.sync(cursor: "0", limit: 100, expectedUid: "expected-uid")
            XCTFail("Expected SubjectMismatchError")
        } catch let error as SubjectMismatchError {
            XCTAssertEqual(error.expectedUid, "expected-uid")
            XCTAssertEqual(error.actualUid, "other-uid")
        }

        let bodyCapture = BodyCapture()
        let apiBodies = URLSessionTodoApiClient(
            tokenProvider: { _, _, _ in "test-token" },
            transport: { request in
                if let body = request.httpBody {
                    await bodyCapture.append(String(decoding: body, as: UTF8.self))
                }
                let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
                let payload = #"{"record":{"id":"list-1","kind":"list","version":2,"value":{"title":"清单"},"updatedAt":"2026-12-01T10:00:00Z","deletedAt":null}}"#
                return (Data(payload.utf8), response)
            }
        )

        _ = try await apiBodies.applyMutation(
            QueuedMutation(
                uid: "u1",
                mutationId: "m1",
                id: "list-1",
                kind: .list,
                version: 1,
                valueJson: TodoJson.buildListJson(title: "清单"),
                createdAt: 1,
                removeGroup: false
            ),
            expectedUid: "u1"
        )
        _ = try await apiBodies.applyMutation(
            QueuedMutation(
                uid: "u1",
                mutationId: "m2",
                id: "list-1",
                kind: .list,
                version: 2,
                valueJson: TodoJson.buildListJson(title: "清单"),
                createdAt: 2,
                removeGroup: true
            ),
            expectedUid: "u1"
        )

        let bodies = await bodyCapture.values()
        XCTAssertEqual(bodies.count, 2)
        let first = try XCTUnwrap(TodoJson.jsonObject(from: bodies[0]))
        let second = try XCTUnwrap(TodoJson.jsonObject(from: bodies[1]))
        XCTAssertNil(first["removeGroup"])
        XCTAssertEqual(second["removeGroup"] as? Bool, true)
    }

    func testCancelledSyncWaitingOnPartitionGateAbortsWithCancellationError() async throws {
        let (store, url) = try makeTempStore()
        defer { try? FileManager.default.removeItem(at: url) }

        let firstStarted = AsyncSignalGate()
        let releaseFirst = AsyncSignalGate()
        let api = MockTodoApiClient(
            onSync: { _, _, _, _ in
                await firstStarted.signal()
                await releaseFirst.wait()
                return SyncPageResponse(records: [], cursor: "0", hasMore: false)
            },
            onApply: { mut, _, _ in
                MutationSuccessResponse(record: TodoRecord(id: mut.id, kind: mut.kind, version: 1, valueJson: mut.valueJson, updatedAt: "2026-12-01T00:00:00Z"))
            }
        )
        let engine = TodoSyncEngine(localStore: store, apiClient: api)

        let firstTask = Task {
            try await engine.syncPartition(uid: "u-gate")
        }
        await firstStarted.wait()

        let waitingTask = Task {
            try await engine.syncPartition(uid: "u-gate")
        }
        try await Task.sleep(for: .milliseconds(50))
        waitingTask.cancel()

        do {
            _ = try await waitingTask.value
            XCTFail("Expected waiting task to throw CancellationError")
        } catch is CancellationError {
            // Expected
        }

        await releaseFirst.signal()
        _ = try await firstTask.value
    }

    func testParentCompletionVersionConflictCancelsDependentRecurringChildMutation() async throws {
        let (store, url) = try makeTempStore()
        defer { try? FileManager.default.removeItem(at: url) }

        let rec = try XCTUnwrap(TodoRecurrenceEngine.buildRecurrence(preset: .daily, baseDateKey: "2026-12-01"))
        let serverOpenJson = TodoJson.buildNewTaskJson(title: "未完成父任务（云端编辑过）", dueDateKey: "2026-12-01", recurrence: rec)
        let serverParent = TodoRecord(
            id: "parent-conflict-1",
            kind: .task,
            version: 2,
            valueJson: serverOpenJson,
            updatedAt: "2026-12-01T08:00:00Z",
            deletedAt: nil
        )
        try store.putRecords(uid: "u-dep", records: [
            TodoRecord(
                id: "parent-conflict-1",
                kind: .task,
                version: 1,
                valueJson: TodoJson.buildNewTaskJson(title: "未完成父任务", dueDateKey: "2026-12-01", recurrence: rec),
                updatedAt: "2026-12-01T07:00:00Z",
                deletedAt: nil
            ),
        ])

        let engine = TodoSyncEngine(
            localStore: store,
            apiClient: MockTodoApiClient(
                onSync: { _, _, _, _ in
                    SyncPageResponse(records: [], cursor: "0", hasMore: false)
                },
                onApply: { mut, _, _ in
                    if mut.id == "parent-conflict-1" {
                        throw TodoApiError(
                            status: 409,
                            code: "version_conflict",
                            message: "conflict",
                            conflictRecord: serverParent
                        )
                    }
                    XCTFail("Dependent child mutation \(mut.id) should have been cancelled before flush")
                    return MutationSuccessResponse(record: TodoRecord(id: mut.id, kind: mut.kind, version: 1, valueJson: mut.valueJson, updatedAt: "2026-12-01T09:00:00Z"))
                }
            )
        )

        let outcome = try XCTUnwrap(
            try engine.applyTaskCompletionTransition(
                uid: "u-dep",
                taskId: "parent-conflict-1",
                localOnly: false,
                targetStatus: .completed,
                today: TodoDateUtils.date(fromKey: "2026-12-01")!
            )
        )
        let spawnedChild = try XCTUnwrap(outcome.spawnedSuccessor)
        XCTAssertEqual(try store.tryListMutations(uid: "u-dep").count, 2)

        let result = try await engine.syncPartition(uid: "u-dep")
        XCTAssertEqual(result.flushedCount, 0)
        XCTAssertTrue(result.notices.contains(where: { $0.kind == .conflict }))
        XCTAssertEqual(try store.tryListMutations(uid: "u-dep").count, 0)
        XCTAssertNil(store.getRecord(uid: "u-dep", id: spawnedChild.id))
        let resolvedParent = try XCTUnwrap(store.getRecord(uid: "u-dep", id: "parent-conflict-1"))
        XCTAssertEqual(resolvedParent.version, 2)
        XCTAssertEqual(TodoJson.parseTaskValue(try XCTUnwrap(resolvedParent.valueJson))?.isCompleted, false)
    }

    func testTaskLimitExceededPreservesLocalDraftAllowsCompletionAndRetries() async throws {
        let (store, url) = try makeTempStore()
        defer { try? FileManager.default.removeItem(at: url) }

        let existingId = "existing-cap-task"
        let newTaskId = "new-cap-task"
        try store.putRecords(uid: "u-cap", records: [
            TodoRecord(
                id: existingId,
                kind: .task,
                version: 1,
                valueJson: TodoJson.buildNewTaskJson(title: "已有任务"),
                updatedAt: "2026-12-01T07:00:00Z",
                deletedAt: nil
            ),
        ])

        let capState = CapMockState(maxSlots: 1, usedSlots: 1)
        let engine = TodoSyncEngine(
            localStore: store,
            apiClient: MockTodoApiClient(
                onSync: { _, _, _, _ in
                    SyncPageResponse(records: [], cursor: "0", hasMore: false)
                },
                onApply: { mut, _, _ in
                    try await capState.handle(mut)
                }
            )
        )

        _ = try engine.enqueueMutation(
            uid: "u-cap",
            id: newTaskId,
            kind: .task,
            expectedVersion: 0,
            valueJson: TodoJson.buildNewTaskJson(title: "超限本地草稿"),
            localOnly: false
        )
        _ = try engine.enqueueMutation(
            uid: "u-cap",
            id: existingId,
            kind: .task,
            expectedVersion: 1,
            valueJson: nil,
            localOnly: false
        )

        let result = try await engine.syncPartition(uid: "u-cap")
        XCTAssertEqual(result.flushedCount, 2)
        XCTAssertEqual(try store.tryListMutations(uid: "u-cap").count, 0)
        XCTAssertEqual(store.getRecord(uid: "u-cap", id: newTaskId)?.version, 1)

        // When slot remains full, draft and pending mutation are preserved locally.
        await capState.setUsedSlots(1)
        let thirdId = "third-cap-task"
        _ = try engine.enqueueMutation(
            uid: "u-cap",
            id: thirdId,
            kind: .task,
            expectedVersion: 0,
            valueJson: TodoJson.buildNewTaskJson(title: "保留草稿"),
            localOnly: false
        )
        let blockedResult = try await engine.syncPartition(uid: "u-cap")
        let errorNotice = blockedResult.notices.first(where: { $0.kind == .error })
        XCTAssertNotNil(errorNotice)
        XCTAssertFalse(errorNotice?.message.contains("升级") ?? true)
        XCTAssertFalse(errorNotice?.message.contains("会员") ?? true)
        XCTAssertEqual(try store.tryListMutations(uid: "u-cap").count, 1)
        XCTAssertNotNil(store.getRecord(uid: "u-cap", id: thirdId))
    }

    func testAttachmentQuotaExceededUsesNeutralMessageOnIOS() throws {
        let payload = #"{"error":"quota_exceeded","message":"云盘空间已满，请删除旧附件或升级会员后继续"}"#
        let err = URLSessionTodoAttachmentApi.parseError(status: 402, data: Data(payload.utf8))
        XCTAssertEqual(err.code, "quota_exceeded")
        XCTAssertFalse(err.message.contains("升级"))
        XCTAssertFalse(err.message.contains("会员"))
    }

    func testHttpClientRetriesTransientNetworkLossOnSyncAndMutationWithConnectionReset() async throws {
        let syncCounter = AttemptCounter()
        let mutationCounter = AttemptCounter()
        let resetCounter = AttemptCounter()

        let api = URLSessionTodoApiClient(
            tokenProvider: { _, _, _ in "test-token" },
            transport: { request in
                XCTAssertFalse(request.assumesHTTP3Capable)
                let path = request.url?.path ?? ""
                if path.hasSuffix("/sync") {
                    let count = await syncCounter.increment()
                    if count == 1 {
                        throw URLError(.networkConnectionLost)
                    }
                    let resp = HTTPURLResponse(
                        url: request.url!,
                        statusCode: 200,
                        httpVersion: nil,
                        headerFields: ["Yunle-Todo-Subject": "u-retry-ok"]
                    )!
                    return (Data(#"{"records":[],"cursor":"1","hasMore":false}"#.utf8), resp)
                }
                let count = await mutationCounter.increment()
                if count == 1 {
                    throw URLError(.networkConnectionLost)
                }
                let resp = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
                let payload = #"{"record":{"id":"t1","kind":"task","version":1,"value":{"title":"恢复同步","status":"notStarted"},"updatedAt":"2026-12-01T10:00:00Z","deletedAt":null}}"#
                return (Data(payload.utf8), resp)
            },
            retryDelaysNanoseconds: [1_000_000],
            onResetConnections: {
                await resetCounter.increment()
            }
        )

        let syncPage = try await api.sync(cursor: "0", limit: 100, expectedUid: "u-retry-ok")
        XCTAssertEqual(syncPage.cursor, "1")
        let syncAttempts = await syncCounter.value()
        XCTAssertEqual(syncAttempts, 2)

        let mutationResult = try await api.applyMutation(
            QueuedMutation(
                uid: "u-retry-ok",
                mutationId: "m-retry-1",
                id: "t1",
                kind: .task,
                version: 0,
                valueJson: TodoJson.buildNewTaskJson(title: "恢复同步"),
                createdAt: 1,
                removeGroup: false
            ),
            expectedUid: "u-retry-ok"
        )
        XCTAssertEqual(mutationResult.record.version, 1)
        let mutationAttempts = await mutationCounter.value()
        let resetCalls = await resetCounter.value()
        XCTAssertEqual(mutationAttempts, 2)
        XCTAssertEqual(resetCalls, 2)
    }

    func testHttpClientDoesNotRetryCancellationAndExhaustsPersistentNetworkLoss() async {
        let cancelCounter = AttemptCounter()
        let cancelClient = URLSessionTodoApiClient(
            tokenProvider: { _, _, _ in "test-token" },
            transport: { _ in
                await cancelCounter.increment()
                throw URLError(.cancelled)
            },
            retryDelaysNanoseconds: [1_000_000, 1_000_000]
        )

        do {
            _ = try await cancelClient.sync(cursor: "0", limit: 100, expectedUid: "u1")
            XCTFail("Expected URLError.cancelled")
        } catch let error as URLError {
            XCTAssertEqual(error.code, .cancelled)
        } catch {
            XCTFail("Unexpected error: \(error)")
        }
        let cancelAttempts = await cancelCounter.value()
        XCTAssertEqual(cancelAttempts, 1)

        let lossCounter = AttemptCounter()
        let lossClient = URLSessionTodoApiClient(
            tokenProvider: { _, _, _ in "test-token" },
            transport: { _ in
                await lossCounter.increment()
                throw URLError(.networkConnectionLost)
            },
            retryDelaysNanoseconds: [1_000_000, 1_000_000]
        )

        do {
            _ = try await lossClient.sync(cursor: "0", limit: 100, expectedUid: "u1")
            XCTFail("Expected URLError.networkConnectionLost")
        } catch let error as URLError {
            XCTAssertEqual(error.code, .networkConnectionLost)
        } catch {
            XCTFail("Unexpected error: \(error)")
        }
        let lossAttempts = await lossCounter.value()
        XCTAssertEqual(lossAttempts, 3)
    }
}

private actor AttemptCounter {
    private var count = 0
    @discardableResult
    func increment() -> Int {
        count += 1
        return count
    }
    func value() -> Int { count }
}

private actor CapMockState {
    private let maxSlots: Int
    private var usedSlots: Int

    init(maxSlots: Int, usedSlots: Int) {
        self.maxSlots = maxSlots
        self.usedSlots = usedSlots
    }

    func setUsedSlots(_ value: Int) {
        usedSlots = value
    }

    func handle(_ mut: QueuedMutation) throws -> MutationSuccessResponse {
        if mut.version == 0, mut.valueJson != nil {
            if usedSlots >= maxSlots {
                throw TodoApiError(status: 402, code: "task_limit_exceeded", message: "普通用户待办条数已达 2000 条上限（含已完成），请删除旧待办或升级云乐坊会员后继续")
            }
            usedSlots += 1
            return MutationSuccessResponse(
                record: TodoRecord(id: mut.id, kind: mut.kind, version: 1, valueJson: mut.valueJson, updatedAt: "2026-12-01T10:00:00Z")
            )
        }
        if mut.valueJson == nil {
            usedSlots = max(0, usedSlots - 1)
        }
        return MutationSuccessResponse(
            record: TodoRecord(
                id: mut.id,
                kind: mut.kind,
                version: mut.version + 1,
                valueJson: mut.valueJson,
                updatedAt: "2026-12-01T10:00:00Z",
                deletedAt: mut.valueJson == nil ? "2026-12-01T10:00:00Z" : nil
            )
        )
    }
}

private actor VersionTracker {
    private var list: [Int] = []
    func append(_ v: Int) { list.append(v) }
    func values() -> [Int] { list }
}

private actor BodyCapture {
    private var list: [String] = []
    func append(_ s: String) { list.append(s) }
    func values() -> [String] { list }
}

private actor AsyncSignalGate {
    private var signaled = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

    func signal() {
        signaled = true
        for w in waiters { w.resume() }
        waiters.removeAll()
    }

    func wait() async {
        if signaled { return }
        await withCheckedContinuation { cont in
            waiters.append(cont)
        }
    }
}

nonisolated final class MockTodoApiClient: TodoApiClientProtocol, @unchecked Sendable {
    private let onSync: @Sendable (String, Int, String?, String?) async throws -> SyncPageResponse
    private let onApply: @Sendable (QueuedMutation, String?, String?) async throws -> MutationSuccessResponse

    init(
        onSync: @escaping @Sendable (String, Int, String?, String?) async throws -> SyncPageResponse,
        onApply: @escaping @Sendable (QueuedMutation, String?, String?) async throws -> MutationSuccessResponse
    ) {
        self.onSync = onSync
        self.onApply = onApply
    }

    func sync(cursor: String, limit: Int, expectedUid: String?, expectedSessionId: String?, sidebar: ListGroupPreferences?) async throws -> SyncPageResponse {
        try await onSync(cursor, limit, expectedUid, expectedSessionId)
    }

    func applyMutation(_ mutation: QueuedMutation, expectedUid: String?, expectedSessionId: String?) async throws -> MutationSuccessResponse {
        try await onApply(mutation, expectedUid, expectedSessionId)
    }
}
