import Foundation
import XCTest
@testable import YunTodo

nonisolated final class SharedListsTests: XCTestCase {
    func testListReadRetriesBadGatewayOnce() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubURLProtocol.self]
        var attempts = 0
        StubURLProtocol.handler = { request in
            attempts += 1
            let status = attempts == 1 ? 502 : 200
            let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!
            let body = status == 502 ? "Bad Gateway" : #"{"lists":[]}"#
            return (Data(body.utf8), response)
        }
        defer { StubURLProtocol.handler = nil }
        let client = URLSessionSharedListApiClient(
            apiOrigin: "https://example.test",
            session: URLSession(configuration: config),
            tokenProvider: { _, _, _ in "token" }
        )
        let lists = try await client.listSharedLists(expectedUid: "uid-1", expectedSessionId: "s-1")
        XCTAssertTrue(lists.isEmpty)
        XCTAssertEqual(attempts, 2)
    }

    private final class MockSharedListApiClient: SharedListApiClientProtocol, @unchecked Sendable {
        var listsToReturn: [SharedListSummary] = []
        var snapshotHandler: ((_ listId: String, _ knownRevision: String?) async throws -> SharedSnapshotFetchResult)?
        var mutateHandler: ((_ listId: String, _ mutationId: String, _ taskId: String, _ membershipInstanceId: String, _ expectedVersion: Int, _ value: SharedTaskValue?) async throws -> SharedMutationOutcome)?
        var lastKnownRevisionSent: String?

        var upsertProfileCalls: [(displayName: String, avatarUrl: String?, updateAvatar: Bool)] = []

        func upsertProfile(
            displayName: String,
            avatarUrl: String?,
            updateAvatar: Bool,
            expectedUid _: String?,
            expectedSessionId _: String?
        ) async throws -> SharedProfileSyncResult {
            upsertProfileCalls.append((displayName, avatarUrl, updateAvatar))
            return SharedProfileSyncResult(displayName: displayName, avatarUrl: updateAvatar ? avatarUrl : nil)
        }

        func listSharedLists(expectedUid _: String?, expectedSessionId _: String?) async throws -> [SharedListSummary] {
            listsToReturn
        }

        func createSharedList(id: String?, title: String, displayName _: String?, avatarUrl _: String?, expectedUid: String?, expectedSessionId _: String?) async throws -> SharedListSummary {
            SharedListSummary(
                id: id ?? UUID().uuidString.lowercased(),
                title: title,
                ownerUid: expectedUid ?? "u1",
                role: .owner,
                membershipInstanceId: "m-1",
                listRevision: "1",
                activeTaskCount: 0,
                completedTaskCount: 0,
                memberCount: 1,
                membersPreview: [],
                updatedAt: "2026-12-14T00:00:00Z"
            )
        }

        var updateSharedListCalls: [(listId: String, title: String?, allowCollaboratorDelete: Bool?, groupTags: [String]?)] = []
        var renameTagHandler: ((_ listId: String, _ fromTag: String, _ toTag: String) async throws -> SharedRenameTagResult)?

        func updateSharedList(
            listId: String,
            title: String?,
            allowCollaboratorDelete: Bool?,
            groupTags: [String]?,
            expectedUid _: String?,
            expectedSessionId _: String?
        ) async throws -> SharedListSummary {
            updateSharedListCalls.append((listId, title, allowCollaboratorDelete, groupTags))
            return SharedListSummary(
                id: listId,
                title: title ?? "项目 A",
                ownerUid: "u1",
                role: .owner,
                membershipInstanceId: "m-1",
                listRevision: "2",
                allowCollaboratorDelete: allowCollaboratorDelete ?? false,
                groupTags: groupTags ?? [],
                activeTaskCount: 0,
                completedTaskCount: 0,
                memberCount: 1,
                membersPreview: [],
                updatedAt: "2026-12-14T00:00:00Z"
            )
        }

        func renameSharedListTag(
            listId: String,
            fromTag: String,
            toTag: String,
            expectedUid _: String?,
            expectedSessionId _: String?
        ) async throws -> SharedRenameTagResult {
            if let renameTagHandler {
                return try await renameTagHandler(listId, fromTag, toTag)
            }
            let updatedSummary = SharedListSummary(
                id: listId,
                title: "项目 A",
                ownerUid: "u1",
                role: .owner,
                membershipInstanceId: "m-1",
                listRevision: "3",
                allowCollaboratorDelete: false,
                groupTags: [toTag],
                activeTaskCount: 0,
                completedTaskCount: 0,
                memberCount: 1,
                membersPreview: [],
                updatedAt: "2026-12-14T00:00:00Z"
            )
            listsToReturn = [updatedSummary]
            return SharedRenameTagResult(
                list: updatedSummary,
                fromTag: fromTag,
                toTag: toTag,
                updatedTaskCount: 1
            )
        }

        func renameSharedList(listId: String, title: String, expectedUid: String?, expectedSessionId: String?) async throws -> SharedListSummary {
            try await updateSharedList(
                listId: listId,
                title: title,
                allowCollaboratorDelete: nil,
                groupTags: nil,
                expectedUid: expectedUid,
                expectedSessionId: expectedSessionId
            )
        }

        func dissolveSharedList(listId _: String, expectedUid _: String?, expectedSessionId _: String?) async throws {}

        func fetchSnapshot(listId: String, knownRevision: String?, expectedUid _: String?, expectedSessionId _: String?) async throws -> SharedSnapshotFetchResult {
            lastKnownRevisionSent = knownRevision
            if let snapshotHandler {
                return try await snapshotHandler(listId, knownRevision)
            }
            return .notModified(etag: knownRevision)
        }

        func mutateTask(
            listId: String,
            mutationId: String,
            taskId: String,
            membershipInstanceId: String,
            expectedVersion: Int,
            value: SharedTaskValue?,
            expectedUid _: String?,
            expectedSessionId _: String?
        ) async throws -> SharedMutationOutcome {
            if let mutateHandler {
                return try await mutateHandler(listId, mutationId, taskId, membershipInstanceId, expectedVersion, value)
            }
            return SharedMutationOutcome(task: nil, listRevision: "1")
        }

        func listInvites(listId _: String, expectedUid _: String?, expectedSessionId _: String?) async throws -> [SharedInviteSummary] { [] }

        func createInvite(listId _: String, expiresInHours _: Int?, maxUses _: Int?, expectedUid _: String?, expectedSessionId _: String?) async throws -> CreatedSharedInvite {
            fatalError("unused")
        }

        func revokeInvite(listId _: String, inviteId _: String, expectedUid _: String?, expectedSessionId _: String?) async throws {}
        func setAdmin(listId _: String, targetUid _: String, isAdmin _: Bool, listRevision _: String, expectedUid _: String?, expectedSessionId _: String?) async throws {}
        func removeMember(listId _: String, targetUid _: String, expectedUid _: String?, expectedSessionId _: String?) async throws {}

        func previewInvite(token _: String, expectedUid _: String?, expectedSessionId _: String?) async throws -> SharedInvitePreview {
            fatalError("unused")
        }

        func joinInvite(token _: String, displayName _: String?, avatarUrl _: String?, expectedUid _: String?, expectedSessionId _: String?) async throws -> JoinSharedInviteResult {
            fatalError("unused")
        }
    }

    func testInviteTokenParserFragmentOnlyAndSafeUrls() {
        XCTAssertEqual(
            SharedInviteTokenParser.extractToken(from: "https://todo.yunle.fun/join#token=AbCdEfGhIjKlMnOpQrStUv"),
            "AbCdEfGhIjKlMnOpQrStUv"
        )
        // Query-only tokens (including non-first params) must be rejected.
        XCTAssertNil(
            SharedInviteTokenParser.extractToken(from: "https://todo.yunle.fun/join?token=AbCdEfGhIjKlMnOpQrStUv")
        )
        XCTAssertNil(
            SharedInviteTokenParser.extractToken(from: "https://todo.yunle.fun/join?a=1&token=AbCdEfGhIjKlMnOpQrStUv")
        )
        XCTAssertNil(
            SharedInviteTokenParser.extractToken(from: "https://evil.example/join#token=AbCdEfGhIjKlMnOpQrStUv".replacingOccurrences(of: "#", with: "?a=1&"))
        )
        XCTAssertNil(
            SharedInviteTokenParser.extractToken(fromURL: URL(string: "https://evil.example/join#token=AbCdEfGhIjKlMnOpQrStUv")!)
        )
        XCTAssertNil(SharedInviteTokenParser.extractToken(from: "short"))
        XCTAssertNotNil(SharedInviteTokenParser.safeHttpURL("https://example.com/a"))
        XCTAssertNil(SharedInviteTokenParser.safeHttpURL("javascript:alert(1)"))
    }

    func testCopyProjectionNormalizesFieldsAndEnforcesPgJsonb32KiBLimit() {
        let task1 = TodoTaskItem(
            id: "t1",
            version: 1,
            value: TodoTaskValue(
                title: "项目对齐",
                status: .notStarted,
                listId: "l1",
                importance: .high,
                body: TodoBody(content: "<p>Hello<br>World</p>", contentType: "html"),
                dueDateTime: TodoDateTime(dateTime: "2026-12-20T00:00:00", timeZone: "Asia/Shanghai"),
                isReminderOn: true,
                recurrence: TodoRecurrence(
                    pattern: TodoRecurrencePattern(type: "daily", interval: 1),
                    range: nil,
                    rawJson: "{}"
                ),
                myDayDate: "2026-12-14",
                checklistItems: [
                    TodoChecklistItem(id: "dup", displayName: "步骤一", isChecked: false),
                    TodoChecklistItem(id: "dup", displayName: "步骤二", isChecked: true),
                ],
                linkedResources: [
                    TodoLinkedResource(id: "r1", webUrl: "https://example.com/doc", displayName: "文档"),
                    TodoLinkedResource(id: "r2", webUrl: "javascript:evil()", displayName: "坏链接"),
                ],
                rawJson: "{}"
            ),
            updatedAt: "2026-12-14T00:00:00Z"
        )

        let hugeChecklist = (0..<100).map { i in
            TodoChecklistItem(
                id: String(format: "00000000-0000-4000-8000-%012d", i),
                displayName: String(repeating: "测", count: 95),
                isChecked: false
            )
        }
        let task2 = TodoTaskItem(
            id: "t2",
            version: 1,
            value: TodoTaskValue(
                title: "接近 32KB 上限的任务",
                status: .notStarted,
                listId: "l1",
                checklistItems: hugeChecklist,
                rawJson: "{}"
            ),
            updatedAt: "2026-12-14T00:00:00Z"
        )

        let result = SharedCopyProjection.projectPersonalTasks([task1, task2], timeZoneIdentifier: "Asia/Shanghai")
        XCTAssertEqual(result.included.count, 2)
        XCTAssertEqual(result.droppedHtmlBodyCount, 1)
        XCTAssertEqual(result.droppedRecurrenceCount, 1)
        XCTAssertEqual(result.droppedMyDayCount, 1)
        XCTAssertEqual(result.droppedInvalidLinkCount, 1)

        let projected1 = result.included[0].value
        XCTAssertEqual(projected1.body?.contentType, "text")
        XCTAssertEqual(projected1.body?.content, "Hello\nWorld")
        XCTAssertEqual(projected1.linkedResources?.count, 1)
        XCTAssertEqual(projected1.checklistItems?.count, 2)
        XCTAssertNotEqual(projected1.checklistItems?[0].id, projected1.checklistItems?[1].id)

        let projected2 = result.included[1].value
        XCTAssertFalse(SharedCopyProjection.exceedsPayloadLimit(projected2))
        XCTAssertLessThanOrEqual(SharedCopyProjection.measurePgJsonbTextBytes(projected2), SharedCopyProjection.maxPayloadBytes)
    }

    @MainActor
    private func loadedSharedList() async -> (MockSharedListApiClient, SharedListsStore, SharedTaskRecord) {
        let client = MockSharedListApiClient()
        let store = SharedListsStore(apiClient: client)
        store.setSession(uid: "uid-1", sessionId: "sess-1", displayName: "Alice")

        let summary = SharedListSummary(
            id: "list-1",
            title: "项目 A",
            ownerUid: "uid-1",
            role: .owner,
            membershipInstanceId: "m-1",
            listRevision: "10",
            activeTaskCount: 1,
            completedTaskCount: 0,
            memberCount: 1,
            membersPreview: [],
            updatedAt: "2026-12-14T00:00:00Z"
        )
        client.listsToReturn = [summary]

        let initialTask = SharedTaskRecord(
            id: "task-1",
            version: 1,
            value: SharedTaskValue(title: "旧任务", status: "notStarted", importance: "normal"),
            createdByUid: "uid-1",
            updatedByUid: "uid-1",
            completedByUid: nil,
            completedAt: nil,
            createdAt: "2026-12-14T00:00:00Z",
            updatedAt: "2026-12-14T00:00:00Z",
            deletedAt: nil
        )
        client.snapshotHandler = { _, _ in
            .updated(
                snapshot: SharedListSnapshot(
                    list: SharedListHeader(
                        id: "list-1",
                        title: "项目 A",
                        ownerUid: "uid-1",
                        role: .owner,
                        membershipInstanceId: "m-1",
                        listRevision: "10",
                        updatedAt: "2026-12-14T00:00:00Z"
                    ),
                    members: [
                        SharedListMember(uid: "uid-1", displayName: "Alice", role: .owner, active: true, joinedAt: "2026-12-14T00:00:00Z")
                    ],
                    tasks: [initialTask]
                ),
                etag: "10"
            )
        }

        _ = await store.refreshInventory()
        await store.refreshSnapshot(listId: "list-1")
        XCTAssertEqual(store.snapshotsByListId["list-1"]?.list.listRevision, "10")

        return (client, store, initialTask)
    }

    @MainActor
    func testSharedLinkRequiresLiveTaskAndFreshAccess() async {
        let (client, store, task) = await loadedSharedList()
        let live = await store.canOpenSharedTask(listId: "list-1", taskId: task.id)
        XCTAssertTrue(live)
        var newer = task
        newer.version += 1
        client.mutateHandler = { _, _, _, _, _, _ in
            SharedMutationOutcome(task: newer, listRevision: "11")
        }
        _ = try? await store.mutateTask(listId: "list-1", taskId: task.id, expectedVersion: 1, value: newer.value)
        let afterStaleSnapshot = await store.canOpenSharedTask(listId: "list-1", taskId: task.id)
        XCTAssertTrue(afterStaleSnapshot)
        XCTAssertEqual(store.snapshotsByListId["list-1"]?.tasks.first?.version, newer.version)
        XCTAssertNil(client.lastKnownRevisionSent)
        let missing = await store.canOpenSharedTask(listId: "list-1", taskId: "other")
        XCTAssertFalse(missing)
        client.snapshotHandler = { _, _ in throw URLError(.notConnectedToInternet) }
        let offline = await store.canOpenSharedTask(listId: "list-1", taskId: task.id)
        XCTAssertFalse(offline)
        client.snapshotHandler = { _, _ in
            throw SharedApiError(status: 403, code: "not_a_member", message: "removed")
        }
        let revoked = await store.canOpenSharedTask(listId: "list-1", taskId: task.id)
        XCTAssertFalse(revoked)
        XCTAssertNil(store.snapshotsByListId["list-1"])
    }

    @MainActor
    func testSharedStepChimeOnlyOnConfirmedCheck() async throws {
        let (client, store, task) = await loadedSharedList()
        var plays = 0
        store.onTaskCompleted = { plays += 1 }
        var saved = task
        for (index, checked) in [false, true, true, false].enumerated() {
            saved.value?.checklistItems = [.init(id: "step", displayName: "步骤", isChecked: checked)]
            saved.version += 1
            client.mutateHandler = { [saved] _, _, _, _, _, _ in
                SharedMutationOutcome(task: saved, listRevision: String(11 + index))
            }
            _ = try await store.mutateTask(listId: "list-1", taskId: task.id, expectedVersion: saved.version - 1, value: saved.value)
            XCTAssertEqual(plays, index == 0 ? 0 : 1)
        }
    }

    @MainActor
    func testSharedChimeWaitsForSuccessfulMutationAndIgnoresReplays() async throws {
        let (client, store, task) = await loadedSharedList()
        var plays = 0
        store.onTaskCompleted = { plays += 1 }
        var completed = task
        completed.value?.status = "completed"
        completed.version += 1
        client.mutateHandler = { _, _, _, _, _, _ in throw URLError(.notConnectedToInternet) }
        do {
            _ = try await store.mutateTask(listId: "list-1", taskId: task.id, expectedVersion: 1, value: completed.value)
            XCTFail("Expected save failure")
        } catch is URLError {}
        XCTAssertEqual(plays, 0)

        client.mutateHandler = { _, _, _, _, _, _ in
            SharedMutationOutcome(task: completed, listRevision: "11")
        }
        for _ in 0..<2 {
            _ = try await store.mutateTask(listId: "list-1", taskId: task.id, expectedVersion: 1, value: completed.value)
        }
        XCTAssertEqual(plays, 1)
    }

    @MainActor
    func testMutationDoesNotAdvanceETagAndPreventsStaleReplayResurrection() async throws {
        let (client, store, initialTask) = await loadedSharedList()
        // Mutate task-1 (listRevision -> 11). ETag sent on next snapshot refresh must still be "10"!
        let deletedTask = SharedTaskRecord(
            id: "task-1",
            version: 2,
            value: nil,
            createdByUid: "uid-1",
            updatedByUid: "uid-1",
            completedByUid: nil,
            completedAt: nil,
            createdAt: "2026-12-14T00:00:00Z",
            updatedAt: "2026-12-14T00:01:00Z",
            deletedAt: "2026-12-14T00:01:00Z"
        )
        client.mutateHandler = { _, _, _, _, _, value in
            if value == nil {
                return SharedMutationOutcome(task: deletedTask, listRevision: "12")
            }
            return SharedMutationOutcome(task: initialTask, listRevision: "9")
        }

        _ = try await store.mutateTask(listId: "list-1", taskId: "task-1", expectedVersion: 1, value: nil)
        XCTAssertTrue(store.snapshotsByListId["list-1"]?.tasks.isEmpty == true)

        // Verify next snapshot request uses snapshot ETag "10", not mutation revision "12".
        await store.refreshSnapshot(listId: "list-1")
        XCTAssertEqual(client.lastKnownRevisionSent, "10")

        // Stale replayed mutation response (listRevision = 9 < 12) must not resurrect deleted task-1.
        _ = try await store.mutateTask(
            listId: "list-1",
            taskId: "task-1",
            expectedVersion: 0,
            value: SharedTaskValue(title: "不该复活", status: "notStarted")
        )
        XCTAssertTrue(store.snapshotsByListId["list-1"]?.tasks.isEmpty == true)
    }

    @MainActor
    func testUncachedNotAMemberAndSignOutReset() async {
        let client = MockSharedListApiClient()
        let store = SharedListsStore(apiClient: client)
        store.setSession(uid: "uid-1", sessionId: "sess-1", displayName: "Alice")

        client.snapshotHandler = { _, _ in
            throw SharedApiError(status: 403, code: "not_a_member", message: "removed")
        }
        await store.refreshSnapshot(listId: "list-1")
        XCTAssertEqual(store.removedListNotice, "你已不在该共享清单中，已返回个人待办")

        store.reset()
        XCTAssertNil(store.activeUid)
        XCTAssertTrue(store.lists.isEmpty)
        XCTAssertTrue(store.snapshotsByListId.isEmpty)
        XCTAssertNil(store.removedListNotice)
    }

    @MainActor
    func testDecodesRemovedCollaboratorAndContractEndpoints() async throws {
        // Removed collaborators have active=false, role=null, joinedAt=null for task attribution.
        let json = """
        {
          "list": {
            "id": "list-1",
            "title": "项目",
            "ownerUid": "uid-1",
            "role": "owner",
            "membershipInstanceId": "m-1",
            "listRevision": "5",
            "updatedAt": "2026-12-14T00:00:00Z"
          },
          "members": [
            { "uid": "uid-1", "displayName": "Owner", "avatarUrl": "https://api.yunle.fun/v1/avatars/owner.webp", "role": "owner", "active": true, "joinedAt": "2026-12-14T00:00:00Z" },
            { "uid": "uid-2", "displayName": "Former", "avatarUrl": null, "role": null, "active": false, "joinedAt": null }
          ],
          "tasks": []
        }
        """
        let decoded = try JSONDecoder().decode(SharedListSnapshot.self, from: Data(json.utf8))
        XCTAssertEqual(decoded.members.count, 2)
        XCTAssertEqual(decoded.members[0].avatarUrl, "https://api.yunle.fun/v1/avatars/owner.webp")
        XCTAssertNil(decoded.members[1].avatarUrl)
        XCTAssertNil(decoded.members[1].role)
        XCTAssertNil(decoded.members[1].joinedAt)

        // Verify URLSessionSharedListApiClient hits `/me/profile` and decodes top-level preview payload.
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubURLProtocol.self]
        let stubSession = URLSession(configuration: config)
        var capturedPaths: [String] = []
        var capturedProfileBodies: [[String: Any]] = []
        StubURLProtocol.handler = { req in
            let url = req.url!
            capturedPaths.append(url.path)
            if url.path == "/v1/shared-lists/me/profile" {
                let bodyData: Data = req.httpBody ?? {
                    guard let stream = req.httpBodyStream else { return Data() }
                    stream.open()
                    defer { stream.close() }
                    var data = Data()
                    var buffer = [UInt8](repeating: 0, count: 4096)
                    while stream.hasBytesAvailable {
                        let count = stream.read(&buffer, maxLength: buffer.count)
                        if count <= 0 { break }
                        data.append(buffer, count: count)
                    }
                    return data
                }()
                let jsonObj = (try? JSONSerialization.jsonObject(with: bodyData) as? [String: Any]) ?? [:]
                capturedProfileBodies.append(jsonObj)
                let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Yunle-Todo-Subject": "uid-1"])!
                if jsonObj["avatarUrl"] is NSNull {
                    return (Data(#"{"displayName":"Alice","avatarUrl":null}"#.utf8), resp)
                }
                return (Data(#"{"displayName":"Alice","avatarUrl":"https://api.yunle.fun/v1/avatars/alice.webp"}"#.utf8), resp)
            }
            if url.path == "/v1/shared-invites/preview" {
                let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Yunle-Todo-Subject": "uid-1"])!
                return (Data(#"{"listId":"list-1","listTitle":"项目","ownerDisplayName":"Bob","ownerAvatarUrl":"https://api.yunle.fun/v1/avatars/bob.webp","memberCount":2,"maxMembers":20,"alreadyMember":false,"expiresAt":"2026-12-21T00:00:00Z"}"#.utf8), resp)
            }
            throw URLError(.badURL)
        }

        let api = URLSessionSharedListApiClient(
            apiOrigin: "https://todo-api.yunle.fun",
            session: stubSession,
            tokenProvider: { _, _, _ in "tok-1" }
        )
        let preserved = try await api.upsertProfile(displayName: "Alice", expectedUid: "uid-1", expectedSessionId: "s-1")
        XCTAssertEqual(preserved.displayName, "Alice")
        XCTAssertNil(capturedProfileBodies[0]["avatarUrl"])

        let updated = try await api.upsertProfile(
            displayName: "Alice",
            avatarUrl: "https://api.yunle.fun/v1/avatars/alice.webp",
            updateAvatar: true,
            expectedUid: "uid-1",
            expectedSessionId: "s-1"
        )
        XCTAssertEqual(updated.avatarUrl, "https://api.yunle.fun/v1/avatars/alice.webp")
        XCTAssertEqual(capturedProfileBodies[1]["avatarUrl"] as? String, "https://api.yunle.fun/v1/avatars/alice.webp")

        let cleared = try await api.upsertProfile(
            displayName: "Alice",
            avatarUrl: nil,
            updateAvatar: true,
            expectedUid: "uid-1",
            expectedSessionId: "s-1"
        )
        XCTAssertNil(cleared.avatarUrl)
        XCTAssertTrue(capturedProfileBodies[2]["avatarUrl"] is NSNull)

        let preview = try await api.previewInvite(token: "AbCdEfGhIjKlMnOpQrStUv", expectedUid: "uid-1", expectedSessionId: "s-1")
        XCTAssertEqual(preview.listId, "list-1")
        XCTAssertEqual(preview.listTitle, "项目")
        XCTAssertEqual(preview.ownerAvatarUrl, "https://api.yunle.fun/v1/avatars/bob.webp")
        XCTAssertEqual(capturedPaths, ["/v1/shared-lists/me/profile", "/v1/shared-lists/me/profile", "/v1/shared-lists/me/profile", "/v1/shared-invites/preview"])

        // Verify store syncProfileIfNeeded deduplication & avatar clear re-sync
        let mockClient = MockSharedListApiClient()
        let store = SharedListsStore(apiClient: mockClient)
        store.setSession(uid: "uid-1", sessionId: "s-1", displayName: "Alice", avatarUrl: "https://api.yunle.fun/v1/avatars/alice.webp")
        await store.syncProfileIfNeeded(displayName: "Alice", avatarUrl: "https://api.yunle.fun/v1/avatars/alice.webp")
        await store.syncProfileIfNeeded(displayName: "Alice", avatarUrl: "https://api.yunle.fun/v1/avatars/alice.webp")
        await store.syncProfileIfNeeded(displayName: "Alice", avatarUrl: nil)
        XCTAssertEqual(mockClient.upsertProfileCalls.count, 2)
        XCTAssertEqual(mockClient.upsertProfileCalls[0].avatarUrl, "https://api.yunle.fun/v1/avatars/alice.webp")
        XCTAssertNil(mockClient.upsertProfileCalls[1].avatarUrl)
        XCTAssertTrue(mockClient.upsertProfileCalls[1].updateAvatar)
    }

    func testCopyTitleUnicodeSafeAndBatchChecklistLinkCaps() {
        let emojiTitle = String(repeating: "🚀", count: 210)
        let built = SharedCopyProjection.buildSharedCopyTitle(emojiTitle)
        XCTAssertEqual(built.unicodeScalars.count, SharedCopyProjection.maxListTitleCodePoints)
        XCTAssertTrue(built.hasSuffix("（共享）"))
        XCTAssertEqual(SharedCopyProjection.buildSharedCopyTitle("  我的清单  "), "我的清单（共享）")

        let longChecklist = (0..<110).map { i in
            TodoChecklistItem(id: "s-\(i)", displayName: "步骤 \(i)", isChecked: false)
        }
        let manyLinks = (0..<25).map { i in
            TodoLinkedResource(
                id: "l-\(i)",
                webUrl: "https://example.com/\(i)",
                displayName: String(repeating: "链", count: 280)
            )
        }
        let tasks = (0..<55).map { i in
            TodoTaskItem(
                id: "task-\(i)",
                version: 1,
                value: TodoTaskValue(
                    title: "任务 \(i)",
                    status: .notStarted,
                    listId: "l1",
                    checklistItems: i == 0 ? longChecklist : [],
                    linkedResources: i == 0 ? manyLinks : [],
                    rawJson: "{}"
                ),
                updatedAt: "2026-12-14T00:00:00Z"
            )
        }

        let result = SharedCopyProjection.projectPersonalTasks(tasks, timeZoneIdentifier: "Asia/Shanghai")
        XCTAssertEqual(result.included.count, SharedCopyProjection.maxCopyTasks)
        XCTAssertEqual(result.truncatedTaskCount, 5)
        XCTAssertEqual(result.truncatedChecklistCount, 1)
        XCTAssertEqual(result.truncatedLinkCount, 5)
        XCTAssertEqual(result.included[0].value.checklistItems?.count, SharedCopyProjection.maxChecklistItems)
        XCTAssertEqual(result.included[0].value.linkedResources?.count, SharedCopyProjection.maxLinkedResources)
        XCTAssertEqual(
            result.included[0].value.linkedResources?.first?.displayName?.unicodeScalars.count,
            SharedCopyProjection.maxLinkDisplayNameCodePoints
        )
    }

    func testSharedPresentationFormatterFormatsDatesUrlsAndAvatars() throws {
        let tz = try XCTUnwrap(TimeZone(identifier: "Asia/Shanghai"))
        let now = try XCTUnwrap(SharedPresentationFormatter.parseISODate("2026-12-14T15:05:37.000+08:00"))

        XCTAssertEqual(
            SharedPresentationFormatter.formatExpiryShort("2026-12-21T15:05:37.514+08:00", now: now, timeZone: tz),
            "12月21日 15:05"
        )
        XCTAssertEqual(
            SharedPresentationFormatter.formatExpiryDetail("2026-12-21T15:05:37.514+08:00", now: now, timeZone: tz),
            "剩余 7 天 · 12月21日 15:05 到期"
        )
        XCTAssertEqual(
            SharedPresentationFormatter.formatExpiryDetail("2026-12-14T20:05:37Z", now: now, timeZone: tz),
            "剩余 13 小时 · 12月15日 04:05 到期"
        )
        XCTAssertEqual(
            SharedPresentationFormatter.formatExpiryDetail("2026-12-14T15:30:00+08:00", now: now, timeZone: tz),
            "即将过期（不足 1 小时）"
        )
        XCTAssertEqual(
            SharedPresentationFormatter.formatExpiryDetail("2026-12-14T14:00:00+08:00", now: now, timeZone: tz),
            "已过期"
        )
        XCTAssertEqual(
            SharedPresentationFormatter.compactInviteURL("https://todo.yunle.fun/join#token=8Gn0fOzSRtVngHWf65LyWikNO6mlQGHC"),
            "todo.yunle.fun/join#token=8Gn0…QGHC"
        )
        XCTAssertEqual(SharedPresentationFormatter.avatarInitial(displayName: "云游君", uid: "u-1"), "云")
        XCTAssertEqual(SharedPresentationFormatter.avatarInitial(displayName: "  ", uid: "abc123"), "A")
        let tone1 = SharedPresentationFormatter.avatarToneIndex(uid: "owner-uid", displayName: "Alice")
        let tone2 = SharedPresentationFormatter.avatarToneIndex(uid: "owner-uid", displayName: "Alice")
        XCTAssertEqual(tone1, tone2)
        XCTAssertTrue((0..<6).contains(tone1))
    }

    func testSharedTaskValueTagsEncodingLegacyDecodeAndProjectionFallbackDrop() throws {
        let encoder = JSONEncoder()
        let preservedData = try encoder.encode(SharedTaskValue(title: "保留标签", status: "notStarted", tags: nil))
        let preservedObj = try XCTUnwrap(JSONSerialization.jsonObject(with: preservedData) as? [String: Any])
        XCTAssertNil(preservedObj["tags"])
        XCTAssertNil(preservedObj["categories"])

        let clearedData = try encoder.encode(SharedTaskValue(title: "清空标签", status: "notStarted", tags: []))
        let clearedObj = try XCTUnwrap(JSONSerialization.jsonObject(with: clearedData) as? [String: Any])
        XCTAssertEqual(clearedObj["tags"] as? [String], [])
        XCTAssertNil(clearedObj["categories"])

        let taggedData = try encoder.encode(SharedTaskValue(title: "带标签", status: "notStarted", tags: ["工作", "P0"]))
        let decodedTagged = try JSONDecoder().decode(SharedTaskValue.self, from: taggedData)
        XCTAssertEqual(decodedTagged.tags, ["工作", "P0"])

        let legacyPayload = #"{"title":"旧共享标签","status":"notStarted","categories":["Legacy","P1"]}"#.data(using: .utf8)!
        let decodedLegacy = try JSONDecoder().decode(SharedTaskValue.self, from: legacyPayload)
        XCTAssertEqual(decodedLegacy.tags, ["Legacy", "P1"])
        let reencodedLegacyObj = try XCTUnwrap(JSONSerialization.jsonObject(with: try encoder.encode(decodedLegacy)) as? [String: Any])
        XCTAssertEqual(reencodedLegacyObj["tags"] as? [String], ["Legacy", "P1"])
        XCTAssertNil(reencodedLegacyObj["categories"])

        let manyTags = (0..<12).map { "Tag\($0)" }
        let normalTask = TodoTaskItem(
            id: "t-tags",
            version: 1,
            value: TodoTaskValue(title: "超多标签", status: .notStarted, tags: manyTags, rawJson: "{}"),
            updatedAt: "2026-12-14T00:00:00Z"
        )
        let nearLimitTask = TodoTaskItem(
            id: "t-near-limit",
            version: 1,
            value: TodoTaskValue(
                title: "临界体积",
                status: .notStarted,
                body: TodoBody(content: String(repeating: "中", count: 10860), contentType: "text"),
                tags: [
                    "超长标签一二三四五六", "第二个标签名字很长", "第三个标签名字很长", "第四个标签",
                    "第五个标签", "第六个标签", "第七个标签", "第八个标签", "第九个标签", "第十个标签",
                ],
                rawJson: "{}"
            ),
            updatedAt: "2026-12-14T00:00:00Z"
        )

        let projected = SharedCopyProjection.projectPersonalTasks([normalTask, nearLimitTask])
        XCTAssertEqual(projected.included.count, 2)
        XCTAssertTrue(projected.skippedTitles.isEmpty)
        XCTAssertEqual(projected.included[0].value.tags?.count, TodoTagHelper.maxCount)
        XCTAssertNil(projected.included[1].value.tags)
        XCTAssertEqual(projected.tagsTrimmedCount, 2)
        XCTAssertTrue(projected.downgradeSummaryLines.contains { $0.contains("标签") })
    }

    @MainActor
    func testAllowCollaboratorDeleteDecodingCanDeleteMatrixAndStoreUpdate() async throws {
        // Backward-compatible decoding when allowCollaboratorDelete is omitted
        let legacySummaryJson = """
        {
          "id": "list-legacy",
          "title": "旧版清单",
          "ownerUid": "u-owner",
          "role": "editor",
          "membershipInstanceId": "m-1",
          "listRevision": "1",
          "activeTaskCount": 1,
          "completedTaskCount": 0,
          "memberCount": 2,
          "membersPreview": [],
          "updatedAt": "2026-12-14T00:00:00Z"
        }
        """
        let legacySummary = try JSONDecoder().decode(SharedListSummary.self, from: Data(legacySummaryJson.utf8))
        XCTAssertFalse(legacySummary.allowCollaboratorDelete)

        let enabledHeaderJson = """
        {
          "id": "list-new",
          "title": "新版清单",
          "ownerUid": "u-owner",
          "role": "editor",
          "membershipInstanceId": "m-1",
          "listRevision": "2",
          "allowCollaboratorDelete": true,
          "updatedAt": "2026-12-14T00:00:00Z"
        }
        """
        let enabledHeader = try JSONDecoder().decode(SharedListHeader.self, from: Data(enabledHeaderJson.utf8))
        XCTAssertTrue(enabledHeader.allowCollaboratorDelete)

        let ownerTask = SharedTaskRecord(
            id: "t-owner",
            version: 1,
            value: SharedTaskValue(title: "Owner Done", status: "completed"),
            createdByUid: "u-owner",
            updatedByUid: "u-owner",
            completedByUid: "u-owner",
            completedAt: "2026-12-14T00:00:00Z",
            createdAt: "2026-12-14T00:00:00Z",
            updatedAt: "2026-12-14T00:00:00Z",
            deletedAt: nil
        )
        let editorRestrictedHeader = SharedListHeader(
            id: "list-1",
            title: "项目 A",
            ownerUid: "u-owner",
            role: .editor,
            membershipInstanceId: "m-1",
            listRevision: "1",
            allowCollaboratorDelete: false,
            updatedAt: "2026-12-14T00:00:00Z"
        )
        XCTAssertFalse(editorRestrictedHeader.canDeleteTask(ownerTask, currentUid: "u-editor"))
        XCTAssertTrue(editorRestrictedHeader.canDeleteTask(ownerTask, currentUid: "u-owner"))
        XCTAssertTrue(enabledHeader.canDeleteTask(ownerTask, currentUid: "u-editor"))

        // Store updateSharedList syncs allowCollaboratorDelete to summary & snapshot
        let client = MockSharedListApiClient()
        let store = SharedListsStore(apiClient: client)
        store.setSession(uid: "u1", sessionId: "s1", displayName: "Owner")
        let baseSummary = SharedListSummary(
            id: "list-1",
            title: "项目 A",
            ownerUid: "u1",
            role: .owner,
            membershipInstanceId: "m-1",
            listRevision: "1",
            allowCollaboratorDelete: false,
            activeTaskCount: 0,
            completedTaskCount: 0,
            memberCount: 1,
            membersPreview: [],
            updatedAt: "2026-12-14T00:00:00Z"
        )
        client.listsToReturn = [baseSummary]
        client.snapshotHandler = { _, _ in
            .updated(
                snapshot: SharedListSnapshot(
                    list: SharedListHeader(
                        id: "list-1",
                        title: "项目 A",
                        ownerUid: "u1",
                        role: .owner,
                        membershipInstanceId: "m-1",
                        listRevision: "1",
                        allowCollaboratorDelete: false,
                        updatedAt: "2026-12-14T00:00:00Z"
                    ),
                    members: [],
                    tasks: []
                ),
                etag: "1"
            )
        }
        await store.refreshInventory()
        await store.refreshSnapshot(listId: "list-1", force: true)
        _ = try await store.updateSharedList(listId: "list-1", allowCollaboratorDelete: true)
        XCTAssertEqual(store.lists.first(where: { $0.id == "list-1" })?.allowCollaboratorDelete, true)
        XCTAssertEqual(store.snapshotsByListId["list-1"]?.list.allowCollaboratorDelete, true)
    }

    func testGenericLingerStoreSupportsSharedTaskRecordInPlaceLingerAndFinish() {
        func makeRecord(id: String, completed: Bool) -> SharedTaskRecord {
            SharedTaskRecord(
                id: id,
                version: completed ? 2 : 1,
                value: SharedTaskValue(
                    title: "Task \(id)",
                    status: completed ? "completed" : "notStarted",
                    importance: "normal"
                ),
                createdByUid: "u1",
                updatedByUid: "u1",
                completedByUid: completed ? "u1" : nil,
                completedAt: completed ? "2026-12-14T00:01:00Z" : nil,
                createdAt: "2026-12-14T00:00:00Z",
                updatedAt: "2026-12-14T00:00:00Z",
                deletedAt: nil
            )
        }

        let t1 = makeRecord(id: "t1", completed: false)
        let t2Completed = makeRecord(id: "t2", completed: true)
        let t3 = makeRecord(id: "t3", completed: false)
        let allById = ["t1": t1, "t2": t2Completed, "t3": t3]

        var linger = TaskCompletionLingerStore()
        let token = linger.begin(
            taskId: "t2",
            previousStatus: .notStarted,
            insertAfterId: "t1",
            plannedHorizon: nil,
            spawnedNextId: nil
        )

        let active = linger.displayedActiveItems(baseActive: [t1, t3], allItemsById: allById)
        XCTAssertEqual(active.map(\.id), ["t1", "t2", "t3"])
        XCTAssertTrue(linger.displayedCompletedItems(baseCompleted: [t2Completed]).isEmpty)

        XCTAssertTrue(linger.finish(taskId: "t2", token: token))
        XCTAssertEqual(linger.displayedActiveItems(baseActive: [t1, t3], allItemsById: allById).map(\.id), ["t1", "t3"])
        XCTAssertEqual(linger.displayedCompletedItems(baseCompleted: [t2Completed]).map(\.id), ["t2"])
    }

    @MainActor
    func testGroupTagsDecodingStoreUpdateAndRenameTag() async throws {
        let json = """
        {
          "id": "list-1",
          "title": "项目",
          "ownerUid": "u-owner",
          "role": "editor",
          "membershipInstanceId": "m-editor",
          "listRevision": "1",
          "groupTags": ["Bug", "Feature"],
          "activeTaskCount": 1,
          "completedTaskCount": 0,
          "memberCount": 2,
          "membersPreview": [],
          "updatedAt": "2026-12-14T00:00:00Z"
        }
        """
        let decoded = try JSONDecoder().decode(SharedListSummary.self, from: Data(json.utf8))
        XCTAssertEqual(decoded.groupTags, ["Bug", "Feature"])

        let api = MockSharedListApiClient()
        api.listsToReturn = [decoded]
        let store = SharedListsStore(apiClient: api)
        store.setSession(uid: "u-editor", sessionId: "s-1", displayName: "Editor")
        await store.refreshInventory()

        _ = try await store.updateSharedListGroupTags(listId: "list-1", groupTags: [" Feature ", "feature", "Bug"])
        XCTAssertEqual(api.updateSharedListCalls.last?.groupTags, ["Feature", "Bug"])
        XCTAssertEqual(store.lists.first?.groupTags, ["Feature", "Bug"])

        let renameRes = try await store.renameSharedListTag(listId: "list-1", fromTag: "Bug", toTag: "Defect")
        XCTAssertEqual(renameRes.toTag, "Defect")
        XCTAssertEqual(store.lists.first?.groupTags, ["Defect"])
    }

    @MainActor
    func testMutateTaskRejectsMismatchedExpectedMembershipWithoutNetworkCall() async throws {
        let api = MockSharedListApiClient()
        var networkCalled = false
        api.listsToReturn = [
            SharedListSummary(
                id: "list-1",
                title: "团队",
                ownerUid: "u1",
                role: .editor,
                membershipInstanceId: "m-2",
                listRevision: "1",
                activeTaskCount: 0,
                completedTaskCount: 0,
                memberCount: 2,
                membersPreview: [],
                updatedAt: "2026-12-14T00:00:00Z"
            ),
        ]
        api.mutateHandler = { _, _, _, _, _, _ in
            networkCalled = true
            throw SharedApiError(status: 500, code: "unexpected", message: "should not reach network")
        }

        let store = SharedListsStore(apiClient: api)
        store.setSession(uid: "u1", sessionId: "s-1", displayName: "成员")
        await store.refreshInventory()

        do {
            _ = try await store.mutateTask(
                listId: "list-1",
                taskId: "t-1",
                expectedVersion: 0,
                value: SharedTaskValue(title: "测试", status: "notStarted", importance: "normal"),
                expectedUid: "u1",
                expectedSessionId: "s-1",
                expectedMembershipInstanceId: "m-1"
            )
            XCTFail("Expected membership_changed error")
        } catch let error as SharedApiError {
            XCTAssertEqual(error.code, "membership_changed")
        }
        XCTAssertFalse(networkCalled)
    }

    func testCopyProjectionPreservesStatusesDueDateTimeAndReportsBodyTruncation() {
        let tasks: [TodoTaskItem] = [
            TodoTaskItem(
                id: "t-in-progress",
                version: 1,
                value: TodoTaskValue(
                    title: "进行中",
                    status: .inProgress,
                    body: TodoBody(content: String(repeating: "a", count: 20_001), contentType: "text"),
                    dueDateTime: TodoDateTime(dateTime: "2026-12-25T14:30:00", timeZone: "Asia/Shanghai"),
                    attachments: [TodoCloudAttachment(id: "att-1", name: "secret.png", contentType: "image/png", size: 100, sha256: "abc")],
                    rawJson: "{}"
                ),
                updatedAt: "2026-12-24T00:00:00Z"
            ),
            TodoTaskItem(
                id: "t-waiting",
                version: 1,
                value: TodoTaskValue(
                    title: "待验收",
                    status: .waitingOnOthers,
                    dueDateTime: TodoDateTime(dateTime: "2026-12-26T09:15:00Z", timeZone: "UTC"),
                    rawJson: "{}"
                ),
                updatedAt: "2026-12-24T00:00:00Z"
            ),
            TodoTaskItem(
                id: "t-deferred",
                version: 1,
                value: TodoTaskValue(
                    title: "已延期",
                    status: .deferred,
                    rawJson: "{}"
                ),
                updatedAt: "2026-12-24T00:00:00Z"
            ),
        ]

        let result = SharedCopyProjection.projectPersonalTasks(tasks, timeZoneIdentifier: "Asia/Tokyo")
        XCTAssertEqual(result.included.map(\.value.status), ["inProgress", "waitingOnOthers", "deferred"])
        XCTAssertEqual(result.included[0].value.dueDateTime?.dateTime, "2026-12-25T14:30:00")
        XCTAssertEqual(result.included[0].value.dueDateTime?.timeZone, "Asia/Shanghai")
        XCTAssertEqual(result.included[1].value.dueDateTime?.dateTime, "2026-12-26T09:15:00Z")
        XCTAssertEqual(result.included[1].value.dueDateTime?.timeZone, "UTC")
        XCTAssertEqual(result.included[0].value.body?.content.unicodeScalars.count, 20_000)
        XCTAssertTrue(result.included[0].value.body?.content.hasSuffix("…") == true)
        XCTAssertEqual(result.truncatedBodyCount, 1)
        XCTAssertEqual(result.droppedAttachmentsCount, 1)
        XCTAssertTrue(result.downgradeSummaryLines.contains { $0.contains("20,000") })
        XCTAssertTrue(result.downgradeSummaryLines.contains { $0.contains("附件") })
    }

    @MainActor
    func testRecoverableSharedDraftPreservesMetadataMembershipScopeAndUnrelatedMutations() async throws {
        let api = MockSharedListApiClient()
        let baseDue = SharedTaskDueDate(dateTime: "2026-12-30T16:30:00", timeZone: "Asia/Shanghai")
        let initialTask = SharedTaskRecord(
            id: "task-1",
            version: 2,
            value: SharedTaskValue(
                title: "原始标题",
                status: "inProgress",
                importance: "normal",
                body: SharedTaskBody(content: "原始备注", contentType: "text"),
                dueDateTime: baseDue
            ),
            createdByUid: "u1",
            updatedByUid: "u1",
            completedByUid: nil,
            completedAt: nil,
            createdAt: "2026-12-20T00:00:00Z",
            updatedAt: "2026-12-20T00:00:00Z",
            deletedAt: nil
        )
        let listV1 = SharedListSummary(
            id: "list-1",
            title: "团队",
            ownerUid: "u1",
            role: .owner,
            membershipInstanceId: "m-1",
            listRevision: "2",
            activeTaskCount: 1,
            completedTaskCount: 0,
            memberCount: 1,
            membersPreview: [],
            updatedAt: "2026-12-20T00:00:00Z"
        )
        api.listsToReturn = [listV1]
        api.snapshotHandler = { _, _ in
            .updated(
                snapshot: SharedListSnapshot(
                    list: SharedListHeader(
                        id: "list-1",
                        title: "团队",
                        ownerUid: "u1",
                        role: .owner,
                        membershipInstanceId: "m-1",
                        listRevision: "2",
                        updatedAt: "2026-12-20T00:00:00Z"
                    ),
                    members: [],
                    tasks: [initialTask]
                ),
                etag: "2"
            )
        }
        api.mutateHandler = { _, _, taskId, _, expectedVersion, value in
            if let value {
                return SharedMutationOutcome(
                    task: SharedTaskRecord(
                        id: taskId,
                        version: expectedVersion + 1,
                        value: value,
                        createdByUid: "u1",
                        updatedByUid: "u1",
                        completedByUid: nil,
                        completedAt: nil,
                        createdAt: "2026-12-20T00:00:00Z",
                        updatedAt: "2026-12-21T00:00:00Z",
                        deletedAt: nil
                    ),
                    listRevision: "3"
                )
            }
            return SharedMutationOutcome(task: nil, listRevision: "6")
        }

        let store = SharedListsStore(apiClient: api)
        store.setSession(uid: "u1", sessionId: "s1", displayName: "Owner")
        await store.refreshInventory()
        await store.refreshSnapshot(listId: "list-1", force: true)

        let draftValue = SharedTaskValue(
            title: "原始标题",
            status: "inProgress",
            importance: "normal",
            body: SharedTaskBody(content: "未保存备注", contentType: "text"),
            dueDateTime: baseDue
        )
        store.reportBackgroundSaveFailure(
            listId: "list-1",
            taskId: "task-1",
            draft: draftValue,
            expectedVersion: 2,
            membershipInstanceId: "m-1",
            originalStatus: "inProgress",
            didEditStatus: false,
            originalDueDateTime: baseDue,
            didEditDueDate: false,
            isConflict: true,
            message: nil,
            expectedUid: "u1",
            expectedSessionId: "s1"
        )

        let recovered = try XCTUnwrap(store.recoverableDraft(listId: "list-1", taskId: "task-1"))
        XCTAssertEqual(recovered.expectedVersion, 2)
        XCTAssertEqual(recovered.membershipInstanceId, "m-1")
        XCTAssertEqual(recovered.originalStatus, "inProgress")
        XCTAssertFalse(recovered.didEditStatus)
        XCTAssertEqual(recovered.originalDueDateTime, baseDue)
        XCTAssertFalse(recovered.didEditDueDate)
        XCTAssertTrue(recovered.isConflict)
        XCTAssertNil(store.lastErrorMessage)

        // Unrelated mutation on the same task must NOT wipe the recoverable draft.
        _ = try await store.mutateTask(
            listId: "list-1",
            taskId: "task-1",
            expectedVersion: 2,
            value: SharedTaskValue(title: "原始标题", status: "inProgress", importance: "high")
        )
        XCTAssertNotNil(store.recoverableDraft(listId: "list-1", taskId: "task-1"))

        // Membership change invalidates recoverable drafts from previous membership.
        api.listsToReturn = [
            SharedListSummary(
                id: "list-1",
                title: "团队",
                ownerUid: "u1",
                role: .owner,
                membershipInstanceId: "m-2",
                listRevision: "5",
                activeTaskCount: 1,
                completedTaskCount: 0,
                memberCount: 1,
                membersPreview: [],
                updatedAt: "2026-12-22T00:00:00Z"
            ),
        ]
        await store.refreshInventory()
        XCTAssertNil(store.recoverableDraft(listId: "list-1", taskId: "task-1"))

        // Re-seed draft under m-2 and verify deleting the task clears it.
        api.snapshotHandler = { _, _ in
            .updated(
                snapshot: SharedListSnapshot(
                    list: SharedListHeader(
                        id: "list-1",
                        title: "团队",
                        ownerUid: "u1",
                        role: .owner,
                        membershipInstanceId: "m-2",
                        listRevision: "5",
                        updatedAt: "2026-12-22T00:00:00Z"
                    ),
                    members: [],
                    tasks: [initialTask]
                ),
                etag: "5"
            )
        }
        await store.refreshSnapshot(listId: "list-1", force: true)
        store.reportBackgroundSaveFailure(
            listId: "list-1",
            taskId: "task-1",
            draft: draftValue,
            expectedVersion: 2,
            membershipInstanceId: "m-2",
            originalStatus: "inProgress",
            didEditStatus: false,
            originalDueDateTime: baseDue,
            didEditDueDate: false,
            isConflict: false,
            message: "保存失败",
            expectedUid: "u1",
            expectedSessionId: "s1"
        )
        XCTAssertNotNil(store.recoverableDraft(listId: "list-1", taskId: "task-1"))
        _ = try await store.mutateTask(
            listId: "list-1",
            taskId: "task-1",
            expectedVersion: 2,
            value: nil
        )
        XCTAssertNil(store.recoverableDraft(listId: "list-1", taskId: "task-1"))
    }

    @MainActor
    func testQuickRetryConflictPreservesWaitingOnOthersAndDeduplicatesCompleted() async throws {
        let api = MockSharedListApiClient()
        let initialTask = SharedTaskRecord(
            id: "task-1",
            version: 1,
            value: SharedTaskValue(title: "旧任务", status: "notStarted"),
            createdByUid: "u1",
            updatedByUid: "u1",
            completedByUid: nil,
            completedAt: nil,
            createdAt: "2026-12-30T00:00:00Z",
            updatedAt: "2026-12-30T00:00:00Z",
            deletedAt: nil
        )
        let summary = SharedListSummary(
            id: "list-1",
            title: "团队",
            ownerUid: "u1",
            role: .owner,
            membershipInstanceId: "m-1",
            listRevision: "1",
            activeTaskCount: 1,
            completedTaskCount: 0,
            memberCount: 1,
            membersPreview: [],
            updatedAt: "2026-12-30T00:00:00Z"
        )
        api.listsToReturn = [summary]
        api.snapshotHandler = { _, _ in
            .updated(
                snapshot: SharedListSnapshot(
                    list: SharedListHeader(
                        id: "list-1",
                        title: "团队",
                        ownerUid: "u1",
                        role: .owner,
                        membershipInstanceId: "m-1",
                        listRevision: "1",
                        updatedAt: "2026-12-30T00:00:00Z"
                    ),
                    members: [],
                    tasks: [initialTask]
                ),
                etag: "1"
            )
        }
        var plays = 0
        let store = SharedListsStore(apiClient: api)
        store.onTaskCompleted = { plays += 1 }
        store.setSession(uid: "u1", sessionId: "s1", displayName: "Owner")
        await store.refreshInventory()
        await store.refreshSnapshot(listId: "list-1", force: true)

        var mutateCalls = 0
        let waitingServerTask = SharedTaskRecord(
            id: "task-1",
            version: 2,
            value: SharedTaskValue(title: "等待他人", status: "waitingOnOthers"),
            createdByUid: "u1",
            updatedByUid: "u1",
            completedByUid: nil,
            completedAt: nil,
            createdAt: "2026-12-30T00:00:00Z",
            updatedAt: "2026-12-30T00:01:00Z",
            deletedAt: nil
        )
        api.mutateHandler = { _, _, _, _, _, _ in
            mutateCalls += 1
            throw SharedApiError(
                status: 409,
                code: "version_conflict",
                message: "conflict",
                conflictTask: waitingServerTask,
                listRevision: "2"
            )
        }
        let reopenOutcome = try await store.mutateTask(
            listId: "list-1",
            taskId: "task-1",
            expectedVersion: 1,
            value: SharedTaskValue(title: "旧任务", status: "notStarted"),
            allowVersionConflictQuickRetry: true
        )
        XCTAssertEqual(mutateCalls, 1)
        XCTAssertEqual(reopenOutcome.task?.value?.status, "waitingOnOthers")
        XCTAssertNil(store.conflictState)
        XCTAssertEqual(plays, 0)

        let completedServerTask = SharedTaskRecord(
            id: "task-1",
            version: 3,
            value: SharedTaskValue(title: "已完成", status: "completed"),
            createdByUid: "u1",
            updatedByUid: "u1",
            completedByUid: "u1",
            completedAt: "2026-12-30T00:02:00Z",
            createdAt: "2026-12-30T00:00:00Z",
            updatedAt: "2026-12-30T00:02:00Z",
            deletedAt: nil
        )
        mutateCalls = 0
        api.mutateHandler = { _, _, _, _, _, _ in
            mutateCalls += 1
            throw SharedApiError(
                status: 409,
                code: "version_conflict",
                message: "conflict",
                conflictTask: completedServerTask,
                listRevision: "3"
            )
        }
        let completeOutcome = try await store.mutateTask(
            listId: "list-1",
            taskId: "task-1",
            expectedVersion: 2,
            value: SharedTaskValue(title: "等待他人", status: "completed"),
            allowVersionConflictQuickRetry: true
        )
        XCTAssertEqual(mutateCalls, 1)
        XCTAssertEqual(completeOutcome.task?.value?.status, "completed")
        XCTAssertNil(store.conflictState)
        XCTAssertEqual(plays, 0)
    }
}

nonisolated private final class StubURLProtocol: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var handler: ((URLRequest) throws -> (Data, URLResponse))?

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let handler = Self.handler else {
            client?.urlProtocol(self, didFailWithError: URLError(.unknown))
            return
        }
        do {
            let (data, response) = try handler(request)
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}
}
