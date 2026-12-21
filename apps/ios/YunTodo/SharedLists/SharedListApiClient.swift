import Foundation

nonisolated struct SharedApiError: Error, LocalizedError, Sendable {
    let status: Int
    let code: String
    let message: String
    let conflictTask: SharedTaskRecord?
    let listRevision: String?

    init(
        status: Int,
        code: String,
        message: String,
        conflictTask: SharedTaskRecord? = nil,
        listRevision: String? = nil
    ) {
        self.status = status
        self.code = code
        self.message = message
        self.conflictTask = conflictTask
        self.listRevision = listRevision
    }

    var errorDescription: String? { message }
}

nonisolated protocol SharedListApiClientProtocol: Sendable {
    func upsertProfile(
        displayName: String,
        avatarUrl: String?,
        updateAvatar: Bool,
        expectedUid: String?,
        expectedSessionId: String?
    ) async throws -> SharedProfileSyncResult

    func listSharedLists(
        expectedUid: String?,
        expectedSessionId: String?
    ) async throws -> [SharedListSummary]

    func createSharedList(
        id: String?,
        title: String,
        displayName: String?,
        avatarUrl: String?,
        expectedUid: String?,
        expectedSessionId: String?
    ) async throws -> SharedListSummary

    func updateSharedList(
        listId: String,
        title: String?,
        allowCollaboratorDelete: Bool?,
        groupTags: [String]?,
        expectedUid: String?,
        expectedSessionId: String?
    ) async throws -> SharedListSummary

    func renameSharedListTag(
        listId: String,
        fromTag: String,
        toTag: String,
        expectedUid: String?,
        expectedSessionId: String?
    ) async throws -> SharedRenameTagResult

    func renameSharedList(
        listId: String,
        title: String,
        expectedUid: String?,
        expectedSessionId: String?
    ) async throws -> SharedListSummary

    func dissolveSharedList(
        listId: String,
        expectedUid: String?,
        expectedSessionId: String?
    ) async throws

    func fetchSnapshot(
        listId: String,
        knownRevision: String?,
        expectedUid: String?,
        expectedSessionId: String?
    ) async throws -> SharedSnapshotFetchResult

    func mutateTask(
        listId: String,
        mutationId: String,
        taskId: String,
        membershipInstanceId: String,
        expectedVersion: Int,
        value: SharedTaskValue?,
        expectedUid: String?,
        expectedSessionId: String?
    ) async throws -> SharedMutationOutcome

    func listInvites(
        listId: String,
        expectedUid: String?,
        expectedSessionId: String?
    ) async throws -> [SharedInviteSummary]

    func createInvite(
        listId: String,
        expiresInHours: Int?,
        maxUses: Int?,
        expectedUid: String?,
        expectedSessionId: String?
    ) async throws -> CreatedSharedInvite

    func revokeInvite(
        listId: String,
        inviteId: String,
        expectedUid: String?,
        expectedSessionId: String?
    ) async throws

    func setAdmin(
        listId: String,
        targetUid: String, isAdmin: Bool, listRevision: String,
        expectedUid: String?,
        expectedSessionId: String?
    ) async throws

    func removeMember(
        listId: String,
        targetUid: String,
        expectedUid: String?,
        expectedSessionId: String?
    ) async throws

    func previewInvite(
        token: String,
        expectedUid: String?,
        expectedSessionId: String?
    ) async throws -> SharedInvitePreview

    func joinInvite(
        token: String,
        displayName: String?,
        avatarUrl: String?,
        expectedUid: String?,
        expectedSessionId: String?
    ) async throws -> JoinSharedInviteResult
}

nonisolated final class URLSessionSharedListApiClient: SharedListApiClientProtocol, Sendable {
    typealias TokenProvider = @Sendable (_ forceRefresh: Bool, _ expectedUid: String?, _ expectedSessionId: String?) async throws -> String?

    private let normalizedApiOrigin: String
    private let session: URLSession
    private let tokenProvider: TokenProvider

    init(
        apiOrigin: String = TodoConfig.apiOrigin,
        session: URLSession = SharedHttpSession.ephemeral,
        tokenProvider: @escaping TokenProvider
    ) {
        self.normalizedApiOrigin = apiOrigin.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        self.session = session
        self.tokenProvider = tokenProvider
    }

    func upsertProfile(
        displayName: String,
        avatarUrl: String? = nil,
        updateAvatar: Bool = false,
        expectedUid: String?,
        expectedSessionId: String?
    ) async throws -> SharedProfileSyncResult {
        struct Body: Encodable {
            let displayName: String
            let avatarUrl: String?
            let updateAvatar: Bool

            enum CodingKeys: String, CodingKey {
                case displayName
                case avatarUrl
            }

            func encode(to encoder: Encoder) throws {
                var container = encoder.container(keyedBy: CodingKeys.self)
                try container.encode(displayName, forKey: .displayName)
                if updateAvatar {
                    if let avatarUrl {
                        try container.encode(avatarUrl, forKey: .avatarUrl)
                    } else {
                        try container.encodeNil(forKey: .avatarUrl)
                    }
                }
            }
        }
        return try await requestJSON(
            method: "PUT",
            path: "/v1/shared-lists/me/profile",
            body: Body(displayName: displayName, avatarUrl: avatarUrl, updateAvatar: updateAvatar),
            expectedUid: expectedUid,
            expectedSessionId: expectedSessionId
        )
    }

    func listSharedLists(expectedUid: String?, expectedSessionId: String?) async throws -> [SharedListSummary] {
        struct Response: Decodable { let lists: [SharedListSummary] }
        let res: Response = try await requestJSON(
            method: "GET",
            path: "/v1/shared-lists",
            body: Optional<Int>.none,
            expectedUid: expectedUid,
            expectedSessionId: expectedSessionId
        )
        return res.lists
    }

    func createSharedList(
        id: String?,
        title: String,
        displayName: String?,
        avatarUrl: String? = nil,
        expectedUid: String?,
        expectedSessionId: String?
    ) async throws -> SharedListSummary {
        struct Body: Encodable {
            let id: String?
            let title: String
            let displayName: String?
            let avatarUrl: String?
        }
        struct Response: Decodable { let list: SharedListSummary }
        let res: Response = try await requestJSON(
            method: "POST",
            path: "/v1/shared-lists",
            body: Body(id: id, title: title, displayName: displayName, avatarUrl: avatarUrl),
            expectedUid: expectedUid,
            expectedSessionId: expectedSessionId
        )
        return res.list
    }

    func updateSharedList(
        listId: String,
        title: String?,
        allowCollaboratorDelete: Bool?,
        groupTags: [String]?,
        expectedUid: String?,
        expectedSessionId: String?
    ) async throws -> SharedListSummary {
        struct Body: Encodable {
            let title: String?
            let allowCollaboratorDelete: Bool?
            let groupTags: [String]?

            enum CodingKeys: String, CodingKey {
                case title
                case allowCollaboratorDelete
                case groupTags
            }

            func encode(to encoder: Encoder) throws {
                var container = encoder.container(keyedBy: CodingKeys.self)
                if let title {
                    try container.encode(title, forKey: .title)
                }
                if let allowCollaboratorDelete {
                    try container.encode(allowCollaboratorDelete, forKey: .allowCollaboratorDelete)
                }
                if let groupTags {
                    try container.encode(groupTags, forKey: .groupTags)
                }
            }
        }
        struct Response: Decodable { let list: SharedListSummary }
        let escapedId = listId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? listId
        let res: Response = try await requestJSON(
            method: "PATCH",
            path: "/v1/shared-lists/\(escapedId)",
            body: Body(title: title, allowCollaboratorDelete: allowCollaboratorDelete, groupTags: groupTags),
            expectedUid: expectedUid,
            expectedSessionId: expectedSessionId
        )
        return res.list
    }

    func renameSharedListTag(
        listId: String,
        fromTag: String,
        toTag: String,
        expectedUid: String?,
        expectedSessionId: String?
    ) async throws -> SharedRenameTagResult {
        struct Body: Encodable {
            let fromTag: String
            let toTag: String
        }
        let escapedId = listId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? listId
        return try await requestJSON(
            method: "POST",
            path: "/v1/shared-lists/\(escapedId)/tags/rename",
            body: Body(fromTag: fromTag, toTag: toTag),
            expectedUid: expectedUid,
            expectedSessionId: expectedSessionId
        )
    }

    func renameSharedList(
        listId: String,
        title: String,
        expectedUid: String?,
        expectedSessionId: String?
    ) async throws -> SharedListSummary {
        try await updateSharedList(
            listId: listId,
            title: title,
            allowCollaboratorDelete: nil,
            groupTags: nil,
            expectedUid: expectedUid,
            expectedSessionId: expectedSessionId
        )
    }

    func dissolveSharedList(listId: String, expectedUid: String?, expectedSessionId: String?) async throws {
        struct Response: Decodable { let ok: Bool }
        let escapedId = listId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? listId
        let _: Response = try await requestJSON(
            method: "DELETE",
            path: "/v1/shared-lists/\(escapedId)",
            body: Optional<Int>.none,
            expectedUid: expectedUid,
            expectedSessionId: expectedSessionId
        )
    }

    func fetchSnapshot(
        listId: String,
        knownRevision: String?,
        expectedUid: String?,
        expectedSessionId: String?
    ) async throws -> SharedSnapshotFetchResult {
        let escapedId = listId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? listId
        var extraHeaders: [String: String] = [:]
        if let knownRevision, !knownRevision.isEmpty {
            extraHeaders["If-None-Match"] = "\"\(knownRevision)\""
        }
        let (data, http) = try await performAuthenticatedRequest(
            method: "GET",
            path: "/v1/shared-lists/\(escapedId)/snapshot",
            bodyData: nil,
            extraHeaders: extraHeaders,
            expectedUid: expectedUid,
            expectedSessionId: expectedSessionId
        )
        let etag = normalizeETag(http.value(forHTTPHeaderField: "ETag"))
        if http.statusCode == 304 {
            return .notModified(etag: etag)
        }
        let snapshot = try JSONDecoder().decode(SharedListSnapshot.self, from: data)
        return .updated(snapshot: snapshot, etag: etag ?? snapshot.list.listRevision)
    }

    func mutateTask(
        listId: String,
        mutationId: String,
        taskId: String,
        membershipInstanceId: String,
        expectedVersion: Int,
        value: SharedTaskValue?,
        expectedUid: String?,
        expectedSessionId: String?
    ) async throws -> SharedMutationOutcome {
        struct MutationPayload: Encodable {
            let mutationId: String
            let taskId: String
            let membershipInstanceId: String
            let expectedVersion: Int
            let value: SharedTaskValue?

            func encode(to encoder: Encoder) throws {
                var container = encoder.container(keyedBy: CodingKeys.self)
                try container.encode(mutationId, forKey: .mutationId)
                try container.encode(taskId, forKey: .taskId)
                try container.encode(membershipInstanceId, forKey: .membershipInstanceId)
                try container.encode(expectedVersion, forKey: .expectedVersion)
                if let value {
                    try container.encode(value, forKey: .value)
                } else {
                    try container.encodeNil(forKey: .value)
                }
            }

            enum CodingKeys: String, CodingKey {
                case mutationId, taskId, membershipInstanceId, expectedVersion, value
            }
        }
        let escapedId = listId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? listId
        return try await requestJSON(
            method: "POST",
            path: "/v1/shared-lists/\(escapedId)/mutations",
            body: MutationPayload(
                mutationId: mutationId,
                taskId: taskId,
                membershipInstanceId: membershipInstanceId,
                expectedVersion: expectedVersion,
                value: value
            ),
            expectedUid: expectedUid,
            expectedSessionId: expectedSessionId
        )
    }

    func listInvites(listId: String, expectedUid: String?, expectedSessionId: String?) async throws -> [SharedInviteSummary] {
        struct Response: Decodable { let invites: [SharedInviteSummary] }
        let escapedId = listId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? listId
        let res: Response = try await requestJSON(
            method: "GET",
            path: "/v1/shared-lists/\(escapedId)/invites",
            body: Optional<Int>.none,
            expectedUid: expectedUid,
            expectedSessionId: expectedSessionId
        )
        return res.invites
    }

    func createInvite(
        listId: String,
        expiresInHours: Int?,
        maxUses: Int?,
        expectedUid: String?,
        expectedSessionId: String?
    ) async throws -> CreatedSharedInvite {
        struct Body: Encodable {
            let expiresInHours: Int?
            let maxUses: Int?
        }
        let escapedId = listId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? listId
        return try await requestJSON(
            method: "POST",
            path: "/v1/shared-lists/\(escapedId)/invites",
            body: Body(expiresInHours: expiresInHours, maxUses: maxUses),
            expectedUid: expectedUid,
            expectedSessionId: expectedSessionId
        )
    }

    func revokeInvite(listId: String, inviteId: String, expectedUid: String?, expectedSessionId: String?) async throws {
        struct Response: Decodable { let ok: Bool }
        let escapedListId = listId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? listId
        let escapedInviteId = inviteId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? inviteId
        let _: Response = try await requestJSON(
            method: "DELETE",
            path: "/v1/shared-lists/\(escapedListId)/invites/\(escapedInviteId)",
            body: Optional<Int>.none,
            expectedUid: expectedUid,
            expectedSessionId: expectedSessionId
        )
    }

    func setAdmin(listId: String, targetUid: String, isAdmin: Bool, listRevision: String, expectedUid: String?, expectedSessionId: String?) async throws {
        struct Body: Encodable { let isAdmin: Bool; let listRevision: String }
        struct Response: Decodable { let ok: Bool }
        let escapedListId = listId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? listId
        let escapedTarget = targetUid.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? targetUid
        let _: Response = try await requestJSON(
            method: "PATCH",
            path: "/v1/shared-lists/\(escapedListId)/members/\(escapedTarget)",
            body: Body(isAdmin: isAdmin, listRevision: listRevision),
            expectedUid: expectedUid,
            expectedSessionId: expectedSessionId
        )
    }

    func removeMember(listId: String, targetUid: String, expectedUid: String?, expectedSessionId: String?) async throws {
        struct Response: Decodable { let ok: Bool }
        let escapedListId = listId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? listId
        let escapedTarget = targetUid.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? targetUid
        let _: Response = try await requestJSON(
            method: "DELETE",
            path: "/v1/shared-lists/\(escapedListId)/members/\(escapedTarget)",
            body: Optional<Int>.none,
            expectedUid: expectedUid,
            expectedSessionId: expectedSessionId
        )
    }

    func previewInvite(token: String, expectedUid: String?, expectedSessionId: String?) async throws -> SharedInvitePreview {
        struct Body: Encodable { let token: String }
        return try await requestJSON(
            method: "POST",
            path: "/v1/shared-invites/preview",
            body: Body(token: token),
            expectedUid: expectedUid,
            expectedSessionId: expectedSessionId
        )
    }

    func joinInvite(
        token: String,
        displayName: String?,
        avatarUrl: String? = nil,
        expectedUid: String?,
        expectedSessionId: String?
    ) async throws -> JoinSharedInviteResult {
        struct Body: Encodable {
            let token: String
            let displayName: String?
            let avatarUrl: String?
        }
        return try await requestJSON(
            method: "POST",
            path: "/v1/shared-invites/join",
            body: Body(token: token, displayName: displayName, avatarUrl: avatarUrl),
            expectedUid: expectedUid,
            expectedSessionId: expectedSessionId
        )
    }

    // MARK: - HTTP Core

    private func requestJSON<Req: Encodable, Res: Decodable>(
        method: String,
        path: String,
        body: Req?,
        expectedUid: String?,
        expectedSessionId: String?
    ) async throws -> Res {
        let bodyData: Data?
        if let body {
            bodyData = try JSONEncoder().encode(body)
        } else {
            bodyData = nil
        }
        let (data, _) = try await performAuthenticatedRequest(
            method: method,
            path: path,
            bodyData: bodyData,
            extraHeaders: [:],
            expectedUid: expectedUid,
            expectedSessionId: expectedSessionId
        )
        return try JSONDecoder().decode(Res.self, from: data)
    }

    private func performAuthenticatedRequest(
        method: String,
        path: String,
        bodyData: Data?,
        extraHeaders: [String: String],
        expectedUid: String?,
        expectedSessionId: String?
    ) async throws -> (Data, HTTPURLResponse) {
        guard let url = URL(string: "\(normalizedApiOrigin)\(path)") else {
            throw SharedApiError(status: 0, code: "invalid_url", message: "无效请求地址：\(path)")
        }

        var refreshed = false
        var forceRefresh = false
        var retriedGateway = false
        while true {
            guard let accessToken = try await tokenProvider(forceRefresh, expectedUid, expectedSessionId),
                  !accessToken.isEmpty
            else {
                throw SharedApiError(status: 401, code: "not_authenticated", message: "请先登录账号后再使用共享清单")
            }

            let session = self.session
            let (data, response) = try await TransientNetworkRetry.run(
                onResetConnections: { await SharedHttpSession.resetConnections() }
            ) {
                var request = URLRequest(url: url)
                request.httpMethod = method
                request.timeoutInterval = 25
                request.assumesHTTP3Capable = false
                request.setValue("Bearer \(accessToken)", forHTTPHeaderField: "Authorization")
                request.setValue("application/json", forHTTPHeaderField: "Accept")
                for (k, v) in extraHeaders {
                    request.setValue(v, forHTTPHeaderField: k)
                }
                if let bodyData {
                    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
                    request.httpBody = bodyData
                }
                return try await session.data(for: request)
            }

            guard let http = response as? HTTPURLResponse else {
                throw SharedApiError(status: 0, code: "invalid_response", message: "服务端返回了无效响应")
            }

            forceRefresh = false
            if http.statusCode == 401 && !refreshed {
                refreshed = true
                forceRefresh = true
                continue
            }
            if method == "GET" && http.statusCode == 502 && !retriedGateway {
                retriedGateway = true
                try await Task.sleep(nanoseconds: 750_000_000)
                continue
            }

            if let expectedUid, !expectedUid.isEmpty, (200..<400).contains(http.statusCode) {
                let actualUid = http.value(forHTTPHeaderField: "Yunle-Todo-Subject")
                if let actualUid, actualUid != expectedUid {
                    throw SubjectMismatchError(expectedUid: expectedUid, actualUid: actualUid)
                }
            }

            if (200..<300).contains(http.statusCode) || http.statusCode == 304 {
                return (data, http)
            }

            throw parseApiError(status: http.statusCode, data: data)
        }
    }

    private func parseApiError(status: Int, data: Data) -> SharedApiError {
        struct ErrorEnvelope: Decodable {
            let error: String?
            let message: String?
            let task: SharedTaskRecord?
            let listRevision: String?
        }
        if let decoded = try? JSONDecoder().decode(ErrorEnvelope.self, from: data) {
            let code = decoded.error ?? "http_\(status)"
            let msg = decoded.message ?? humanReadableError(code: code, status: status)
            return SharedApiError(
                status: status,
                code: code,
                message: msg,
                conflictTask: decoded.task,
                listRevision: decoded.listRevision
            )
        }
        return SharedApiError(
            status: status,
            code: "http_\(status)",
            message: humanReadableError(code: "http_\(status)", status: status)
        )
    }

    private func humanReadableError(code: String, status: Int) -> String {
        switch code {
        case "not_a_member": return "你已不再是该共享清单成员，或清单已被解散"
        case "version_conflict": return "该待办刚被协作成员更新，请查看最新版本后再保存"
        case "membership_changed": return "你的成员资格已变更，请刷新后重试"
        case "mutation_reused": return "同步请求编号重复，请重新提交"
        case "invalid_assignee": return "所选负责人已不在该共享清单中"
        case "forbidden_delete": return "只有清单创建者或该待办创建者可以删除"
        case "owner_required": return "仅清单拥有者可修改该设置"
        case "owned_list_limit_reached": return "你创建的共享清单数量已达上限"
        case "joined_list_limit_reached": return "你参与的共享清单数量已达上限"
        case "list_task_limit_reached": return "该共享清单待办数量已达上限"
        case "invite_limit_reached": return "该清单有效邀请链接数量已达上限"
        case "invite_invalid": return "邀请链接无效"
        case "invite_revoked": return "该邀请链接已被撤销"
        case "invite_expired": return "该邀请链接已过期"
        case "invite_exhausted": return "该邀请链接使用次数已满"
        case "owner_cannot_leave": return "清单拥有者不能直接退出，可先解散清单"
        case "payload_too_large": return "待办内容超过 32 KB 上限"
        default: return "请求失败（HTTP \(status)）"
        }
    }

    private func normalizeETag(_ raw: String?) -> String? {
        guard let raw = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return nil
        }
        let unprefixed = raw.hasPrefix("W/") ? String(raw.dropFirst(2)) : raw
        if unprefixed.hasPrefix("\"") && unprefixed.hasSuffix("\"") && unprefixed.count >= 2 {
            return String(unprefixed.dropFirst().dropLast())
        }
        return unprefixed
    }
}
