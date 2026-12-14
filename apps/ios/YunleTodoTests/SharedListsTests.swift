import Foundation
import XCTest
@testable import YunTodo

nonisolated final class SharedListsTests: XCTestCase {
    private final class MockSharedListApiClient: SharedListApiClientProtocol, @unchecked Sendable {
        var listsToReturn: [SharedListSummary] = []
        var snapshotHandler: ((_ listId: String, _ knownRevision: String?) async throws -> SharedSnapshotFetchResult)?
        var mutateHandler: ((_ listId: String, _ mutationId: String, _ taskId: String, _ membershipInstanceId: String, _ expectedVersion: Int, _ value: SharedTaskValue?) async throws -> SharedMutationOutcome)?
        var lastKnownRevisionSent: String?

        func upsertProfile(displayName: String, expectedUid _: String?, expectedSessionId _: String?) async throws -> String {
            displayName
        }

        func listSharedLists(expectedUid _: String?, expectedSessionId _: String?) async throws -> [SharedListSummary] {
            listsToReturn
        }

        func createSharedList(id: String?, title: String, displayName _: String?, expectedUid: String?, expectedSessionId _: String?) async throws -> SharedListSummary {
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

        func renameSharedList(listId: String, title: String, expectedUid _: String?, expectedSessionId _: String?) async throws -> SharedListSummary {
            SharedListSummary(
                id: listId,
                title: title,
                ownerUid: "u1",
                role: .owner,
                membershipInstanceId: "m-1",
                listRevision: "2",
                activeTaskCount: 0,
                completedTaskCount: 0,
                memberCount: 1,
                membersPreview: [],
                updatedAt: "2026-12-14T00:00:00Z"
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
        func removeMember(listId _: String, targetUid _: String, expectedUid _: String?, expectedSessionId _: String?) async throws {}

        func previewInvite(token _: String, expectedUid _: String?, expectedSessionId _: String?) async throws -> SharedInvitePreview {
            fatalError("unused")
        }

        func joinInvite(token _: String, displayName _: String?, expectedUid _: String?, expectedSessionId _: String?) async throws -> JoinSharedInviteResult {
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
    func testMutationDoesNotAdvanceETagAndPreventsStaleReplayResurrection() async throws {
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
            { "uid": "uid-1", "displayName": "Owner", "role": "owner", "active": true, "joinedAt": "2026-12-14T00:00:00Z" },
            { "uid": "uid-2", "displayName": "Former", "role": null, "active": false, "joinedAt": null }
          ],
          "tasks": []
        }
        """
        let decoded = try JSONDecoder().decode(SharedListSnapshot.self, from: Data(json.utf8))
        XCTAssertEqual(decoded.members.count, 2)
        XCTAssertNil(decoded.members[1].role)
        XCTAssertNil(decoded.members[1].joinedAt)

        // Verify URLSessionSharedListApiClient hits `/me/profile` and decodes top-level preview payload.
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubURLProtocol.self]
        let stubSession = URLSession(configuration: config)
        var capturedPaths: [String] = []
        StubURLProtocol.handler = { req in
            let url = req.url!
            capturedPaths.append(url.path)
            if url.path == "/v1/shared-lists/me/profile" {
                let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Yunle-Todo-Subject": "uid-1"])!
                return (Data(#"{"displayName":"Alice"}"#.utf8), resp)
            }
            if url.path == "/v1/shared-invites/preview" {
                let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Yunle-Todo-Subject": "uid-1"])!
                return (Data(#"{"listId":"list-1","listTitle":"项目","ownerDisplayName":"Bob","memberCount":2,"maxMembers":20,"alreadyMember":false,"expiresAt":"2026-12-21T00:00:00Z"}"#.utf8), resp)
            }
            throw URLError(.badURL)
        }

        let api = URLSessionSharedListApiClient(
            apiOrigin: "https://todo-api.yunle.fun",
            session: stubSession,
            tokenProvider: { _, _, _ in "tok-1" }
        )
        let savedName = try await api.upsertProfile(displayName: "Alice", expectedUid: "uid-1", expectedSessionId: "s-1")
        XCTAssertEqual(savedName, "Alice")
        let preview = try await api.previewInvite(token: "AbCdEfGhIjKlMnOpQrStUv", expectedUid: "uid-1", expectedSessionId: "s-1")
        XCTAssertEqual(preview.listId, "list-1")
        XCTAssertEqual(preview.listTitle, "项目")
        XCTAssertEqual(capturedPaths, ["/v1/shared-lists/me/profile", "/v1/shared-invites/preview"])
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

    func testSharedTaskValueCategoriesEncodingAndProjectionFallbackDrop() throws {
        let encoder = JSONEncoder()
        let preservedData = try encoder.encode(SharedTaskValue(title: "保留标签", status: "notStarted", categories: nil))
        let preservedObj = try XCTUnwrap(JSONSerialization.jsonObject(with: preservedData) as? [String: Any])
        XCTAssertNil(preservedObj["categories"])

        let clearedData = try encoder.encode(SharedTaskValue(title: "清空标签", status: "notStarted", categories: []))
        let clearedObj = try XCTUnwrap(JSONSerialization.jsonObject(with: clearedData) as? [String: Any])
        XCTAssertEqual(clearedObj["categories"] as? [String], [])

        let taggedData = try encoder.encode(SharedTaskValue(title: "带标签", status: "notStarted", categories: ["工作", "P0"]))
        let decodedTagged = try JSONDecoder().decode(SharedTaskValue.self, from: taggedData)
        XCTAssertEqual(decodedTagged.categories, ["工作", "P0"])

        let manyCats = (0..<12).map { "Tag\($0)" }
        let normalTask = TodoTaskItem(
            id: "t-cats",
            version: 1,
            value: TodoTaskValue(title: "超多标签", status: .notStarted, categories: manyCats, rawJson: "{}"),
            updatedAt: "2026-12-14T00:00:00Z"
        )
        let nearLimitTask = TodoTaskItem(
            id: "t-near-limit",
            version: 1,
            value: TodoTaskValue(
                title: "临界体积",
                status: .notStarted,
                body: TodoBody(content: String(repeating: "x", count: 32580), contentType: "text"),
                categories: [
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
        XCTAssertEqual(projected.included[0].value.categories?.count, TodoCategoryHelper.maxCount)
        XCTAssertNil(projected.included[1].value.categories)
        XCTAssertEqual(projected.categoriesTrimmedCount, 2)
        XCTAssertTrue(projected.downgradeSummaryLines.contains { $0.contains("标签") })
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
