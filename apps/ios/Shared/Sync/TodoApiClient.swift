import Foundation
#if os(macOS) || TODO_FEEDBACK
import YunleFeedback
nonisolated let todoFailures = FeedbackFailures(host: "todo-api.yunle.fun")
#endif

nonisolated struct SubjectMismatchError: Error, LocalizedError, Sendable {
    let expectedUid: String
    let actualUid: String?

    var errorDescription: String? {
        "待办接口返回的主体 UID (\(actualUid ?? "无")) 与当前会话 (\(expectedUid)) 不一致"
    }
}

nonisolated struct TodoApiError: Error, LocalizedError, Sendable {
    let status: Int
    let code: String
    let message: String
    let conflictRecord: TodoRecord?

    init(status: Int, code: String, message: String, conflictRecord: TodoRecord? = nil) {
        self.status = status
        self.code = code
        self.message = message
        self.conflictRecord = conflictRecord
    }

    var errorDescription: String? { message }
}

nonisolated protocol TodoApiClientProtocol: Sendable {
    func sync(
        cursor: String,
        limit: Int,
        expectedUid: String?,
        expectedSessionId: String?, sidebar: ListGroupPreferences?
    ) async throws -> SyncPageResponse

    func applyMutation(
        _ mutation: QueuedMutation,
        expectedUid: String?,
        expectedSessionId: String?
    ) async throws -> MutationSuccessResponse

    func getEntitlements(
        refresh: Bool,
        expectedUid: String?,
        expectedSessionId: String?
    ) async throws -> TodoEntitlementsSnapshot

    func cleanupCompletedTasks(
        _ request: CompletedCleanupRequest,
        expectedUid: String?,
        expectedSessionId: String?
    ) async throws -> CompletedCleanupResponse
}

extension TodoApiClientProtocol {
    nonisolated func getEntitlements(
        refresh _: Bool,
        expectedUid _: String?,
        expectedSessionId _: String?
    ) async throws -> TodoEntitlementsSnapshot {
        throw TodoApiError(status: 501, code: "not_implemented", message: "未实现权益查询")
    }

    nonisolated func cleanupCompletedTasks(
        _ _: CompletedCleanupRequest,
        expectedUid _: String?,
        expectedSessionId _: String?
    ) async throws -> CompletedCleanupResponse {
        throw TodoApiError(status: 501, code: "not_implemented", message: "未实现批量清理")
    }
}

private final class RejectSmartAddRedirects: NSObject, URLSessionTaskDelegate, Sendable {
    nonisolated func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

nonisolated final class URLSessionTodoApiClient: TodoApiClientProtocol, Sendable {
    typealias TokenProvider = @Sendable (_ forceRefresh: Bool, _ expectedUid: String?, _ expectedSessionId: String?) async throws -> String?

    private static let smartAddNoRedirectDelegate = RejectSmartAddRedirects()
    private static let smartAddNoRedirectSession = URLSession(
        configuration: .ephemeral,
        delegate: smartAddNoRedirectDelegate,
        delegateQueue: nil
    )

    private let normalizedApiOrigin: String
    private let tokenProvider: TokenProvider
    private let transport: HttpTransport
    private let usesCustomTransport: Bool
    private let retryDelaysNanoseconds: [UInt64]
    private let resetConnections: @Sendable () async -> Void

    init(
        apiOrigin: String = TodoConfig.apiOrigin,
        tokenProvider: @escaping TokenProvider,
        transport: HttpTransport? = nil,
        retryDelaysNanoseconds: [UInt64] = TransientNetworkRetry.defaultDelaysNanoseconds,
        onResetConnections: (@Sendable () async -> Void)? = nil
    ) {
        self.normalizedApiOrigin = apiOrigin.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        self.tokenProvider = tokenProvider
        self.usesCustomTransport = transport != nil
        self.transport = transport ?? { request in
            try await SharedHttpSession.ephemeral.data(for: request)
        }
        self.retryDelaysNanoseconds = retryDelaysNanoseconds
        if let onResetConnections {
            self.resetConnections = onResetConnections
        } else if transport == nil {
            self.resetConnections = {
                await SharedHttpSession.resetConnections()
            }
        } else {
            self.resetConnections = {}
        }
    }

    func sync(
        cursor: String,
        limit: Int = 100,
        expectedUid: String? = nil,
        expectedSessionId: String? = nil, sidebar: ListGroupPreferences? = nil
    ) async throws -> SyncPageResponse {
        var components = URLComponents(string: "\(normalizedApiOrigin)/v1/todos/sync")!
        components.queryItems = [
            URLQueryItem(name: "cursor", value: cursor),
            URLQueryItem(name: "limit", value: String(limit)),
        ]
        if let sidebar {
            components.queryItems?.append(URLQueryItem(name: "sidebar", value: String(sidebar.sidebarRevision ?? 0)))
        }
        let body = try sidebar?.sidebarBody()
        let response = try await requestWithAuth(
            url: components.url!,
            method: body == nil ? "GET" : "POST",
            jsonBody: body,
            expectedUid: expectedUid,
            expectedSessionId: expectedSessionId
        )
        if body != nil && [404, 405].contains(response.status) {
            return try await sync(cursor: cursor, limit: limit, expectedUid: expectedUid, expectedSessionId: expectedSessionId)
        }
        guard (200 ..< 300).contains(response.status) else {
            throw parseApiError(status: response.status, data: response.data)
        }

        let subject = response.subjectHeader?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedSubject = (subject?.isEmpty == false) ? subject : nil
        if let expectedUid, resolvedSubject != expectedUid {
            throw SubjectMismatchError(expectedUid: expectedUid, actualUid: resolvedSubject)
        }

        guard let obj = try? JSONSerialization.jsonObject(with: response.data) as? [String: Any],
              let rawRecords = obj["records"] as? [Any],
              let nextCursor = obj["cursor"] as? String
        else {
            throw TodoApiError(status: 502, code: "invalid_response", message: "同步服务返回格式无效")
        }

        var records: [TodoRecord] = []
        records.reserveCapacity(rawRecords.count)
        for item in rawRecords {
            guard let dict = item as? [String: Any],
                  let parsed = TodoJson.parseRecord(from: dict)
            else {
                throw TodoApiError(status: 502, code: "invalid_record", message: "同步分页包含无法解析的记录，已暂停推进游标")
            }
            records.append(parsed)
        }
        let hasMore = (obj["hasMore"] as? Bool) ?? ((obj["hasMore"] as? NSNumber)?.boolValue ?? false)
        let remote = try obj["sidebar"].map { try JSONDecoder().decode(SidebarResponse.self, from: JSONSerialization.data(withJSONObject: $0)) }
        return SyncPageResponse(sidebar: remote, records: records, cursor: nextCursor, hasMore: hasMore)
    }

    func applyMutation(
        _ mutation: QueuedMutation,
        expectedUid: String? = nil,
        expectedSessionId: String? = nil
    ) async throws -> MutationSuccessResponse {
        var payload: [String: Any] = [
            "mutationId": mutation.mutationId,
            "id": mutation.id,
            "kind": mutation.kind.rawValue,
            "version": mutation.version,
        ]
        if let valueJson = mutation.valueJson, let valueDict = TodoJson.jsonObject(from: valueJson) {
            payload["value"] = valueDict
        } else {
            payload["value"] = NSNull()
        }
        if mutation.removeGroup {
            payload["removeGroup"] = true
        }

        let bodyData = try JSONSerialization.data(withJSONObject: payload, options: [.withoutEscapingSlashes])
        let url = URL(string: "\(normalizedApiOrigin)/v1/todos/mutations")!
        let response = try await requestWithAuth(
            url: url,
            method: "POST",
            jsonBody: bodyData,
            expectedUid: expectedUid ?? mutation.uid,
            expectedSessionId: expectedSessionId
        )
        guard (200 ..< 300).contains(response.status) else {
            throw parseApiError(status: response.status, data: response.data)
        }

        guard let obj = try? JSONSerialization.jsonObject(with: response.data) as? [String: Any],
              let recObj = obj["record"] as? [String: Any],
              let record = TodoJson.parseRecord(from: recObj)
        else {
            throw TodoApiError(status: 502, code: "invalid_response", message: "提交变更响应格式无效")
        }
        return MutationSuccessResponse(record: record)
    }

    func cleanupCompletedTasks(
        _ request: CompletedCleanupRequest,
        expectedUid: String? = nil,
        expectedSessionId: String? = nil
    ) async throws -> CompletedCleanupResponse {
        var payload: [String: Any] = [
            "mode": request.mode.rawValue,
            "dryRun": request.dryRun,
        ]
        if request.mode == .olderThanDays, let days = request.olderThanDays {
            payload["olderThanDays"] = days
        }
        if let limit = request.limit {
            payload["limit"] = limit
        }
        let body = try JSONSerialization.data(withJSONObject: payload)
        let response = try await requestWithAuth(
            url: URL(string: "\(normalizedApiOrigin)/v1/todos/completed/cleanup")!,
            method: "POST",
            jsonBody: body,
            expectedUid: expectedUid,
            expectedSessionId: expectedSessionId
        )
        guard (200 ..< 300).contains(response.status) else {
            throw parseApiError(status: response.status, data: response.data)
        }
        let subject = response.subjectHeader?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedSubject = (subject?.isEmpty == false) ? subject : nil
        if let expectedUid, resolvedSubject != expectedUid {
            throw SubjectMismatchError(expectedUid: expectedUid, actualUid: resolvedSubject)
        }
        guard let obj = try? JSONSerialization.jsonObject(with: response.data) as? [String: Any],
              let modeRaw = obj["mode"] as? String,
              let mode = CompletedCleanupMode(rawValue: modeRaw),
              let usageObj = obj["usage"] as? [String: Any]
        else {
            throw TodoApiError(status: 502, code: "invalid_response", message: "清理响应格式无效")
        }
        return CompletedCleanupResponse(
            mode: mode,
            olderThanDays: (obj["olderThanDays"] as? NSNumber)?.intValue,
            cutoffIso: obj["cutoffIso"] as? String,
            dryRun: (obj["dryRun"] as? Bool) ?? request.dryRun,
            matchedCount: (obj["matchedCount"] as? NSNumber)?.intValue ?? 0,
            deletedCount: (obj["deletedCount"] as? NSNumber)?.intValue ?? 0,
            remainingCount: (obj["remainingCount"] as? NSNumber)?.intValue ?? 0,
            hasMore: (obj["hasMore"] as? Bool) ?? false,
            affectedAttachmentCount: (obj["affectedAttachmentCount"] as? NSNumber)?.intValue ?? 0,
            cursor: (obj["cursor"] as? String) ?? "0",
            usage: TodoEntitlementsUsage(
                activeTasks: (usageObj["activeTasks"] as? NSNumber)?.intValue ?? 0,
                totalLiveTasks: (usageObj["totalLiveTasks"] as? NSNumber)?.intValue ?? 0,
                totalLiveLists: (usageObj["totalLiveLists"] as? NSNumber)?.intValue ?? 0
            )
        )
    }

    func getEntitlements(
        refresh: Bool = false,
        expectedUid: String? = nil,
        expectedSessionId: String? = nil
    ) async throws -> TodoEntitlementsSnapshot {
        var components = URLComponents(string: "\(normalizedApiOrigin)/v1/todos/entitlements")!
        if refresh {
            components.queryItems = [URLQueryItem(name: "refresh", value: "1")]
        }
        let response = try await requestWithAuth(
            url: components.url!,
            method: "GET",
            jsonBody: nil,
            expectedUid: expectedUid,
            expectedSessionId: expectedSessionId
        )
        guard (200 ..< 300).contains(response.status) else {
            throw parseApiError(status: response.status, data: response.data)
        }

        let subject = response.subjectHeader?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedSubject = (subject?.isEmpty == false) ? subject : nil
        if let expectedUid, resolvedSubject != expectedUid {
            throw SubjectMismatchError(expectedUid: expectedUid, actualUid: resolvedSubject)
        }

        guard let obj = try? JSONSerialization.jsonObject(with: response.data) as? [String: Any],
              let tier = obj["tier"] as? String,
              let membershipStatus = obj["membershipStatus"] as? String,
              let limitsObj = obj["limits"] as? [String: Any],
              let usageObj = obj["usage"] as? [String: Any],
              let attObj = obj["attachments"] as? [String: Any]
        else {
            throw TodoApiError(status: 502, code: "invalid_response", message: "权益响应格式无效")
        }

        let maxTasks = (limitsObj["maxTasks"] as? NSNumber)?.intValue
        let limits = TodoEntitlementsLimits(maxTasks: maxTasks)
        let usage = TodoEntitlementsUsage(
            activeTasks: (usageObj["activeTasks"] as? NSNumber)?.intValue ?? 0,
            totalLiveTasks: (usageObj["totalLiveTasks"] as? NSNumber)?.intValue ?? 0,
            totalLiveLists: (usageObj["totalLiveLists"] as? NSNumber)?.intValue ?? 0
        )

        var quota: TodoAttachmentQuota?
        if let quotaObj = attObj["quota"] as? [String: Any] {
            quota = TodoAttachmentQuota(
                quotaBytes: (quotaObj["quotaBytes"] as? NSNumber)?.int64Value ?? 0,
                usedBytes: (quotaObj["usedBytes"] as? NSNumber)?.int64Value ?? 0,
                todoUsedBytes: (quotaObj["todoUsedBytes"] as? NSNumber)?.int64Value ?? 0,
                externalUsedBytes: (quotaObj["externalUsedBytes"] as? NSNumber)?.int64Value ?? 0,
                reservedBytes: (quotaObj["reservedBytes"] as? NSNumber)?.int64Value ?? 0,
                availableBytes: (quotaObj["availableBytes"] as? NSNumber)?.int64Value ?? 0,
                isOverQuota: (quotaObj["isOverQuota"] as? Bool) ?? false
            )
        }

        let attachments = TodoEntitlementsAttachments(
            enabled: (attObj["enabled"] as? Bool) ?? false,
            maxUploadBytes: (attObj["maxUploadBytes"] as? NSNumber)?.int64Value ?? 0,
            maxPerTask: (attObj["maxPerTask"] as? NSNumber)?.intValue ?? 0,
            quotaUnavailable: (attObj["quotaUnavailable"] as? Bool) ?? false,
            quota: quota
        )

        let smartAddImage = Self.decodeSmartAddImageCapability(from: response.data)

        return TodoEntitlementsSnapshot(
            tier: tier,
            membershipActive: (obj["membershipActive"] as? Bool) ?? false,
            membershipStatus: membershipStatus,
            limits: limits,
            smartAddImage: smartAddImage,
            usage: usage,
            attachments: attachments
        )
    }

    private nonisolated struct SmartAddImageEnvelope: Decodable {
        let smartAddImage: RawSmartAddImageCapability?
    }

    private nonisolated struct RawSmartAddImageCapability: Decodable {
        let enabled: Bool
        let maxImageBytes: Int

        private enum CodingKeys: String, CodingKey {
            case enabled
            case maxImageBytes
        }

        init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            // Fail-closed strict boolean decoding: reject numbers (1) and strings ("true").
            enabled = (try? container.decode(Bool.self, forKey: .enabled)) ?? false
            maxImageBytes = (try? container.decode(Int.self, forKey: .maxImageBytes)) ?? 1_048_576
        }
    }

    nonisolated static func decodeSmartAddImageCapability(from responseData: Data) -> TodoSmartAddImageCapability? {
        guard let envelope = try? JSONDecoder().decode(SmartAddImageEnvelope.self, from: responseData),
              let raw = envelope.smartAddImage else {
            return nil
        }
        return TodoSmartAddImageCapability(enabled: raw.enabled, maxImageBytes: raw.maxImageBytes)
    }

    private struct HttpResponseData {
        let status: Int
        let data: Data
        let subjectHeader: String?
    }

    func smartAdd(
        text: String?,
        imageDataURL: String? = nil,
        today: String,
        uid: String,
        sessionId: String,
        requestId: String = UUID().uuidString.lowercased()
    ) async throws -> Data {
        var body: [String: Any] = [
            "today": today,
            "requestId": requestId,
        ]
        if let trimmedText = text?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmedText.isEmpty {
            body["text"] = trimmedText
        }
        if let imageDataURL, !imageDataURL.isEmpty {
            body["image"] = imageDataURL
        }
        let jsonBody = try JSONSerialization.data(withJSONObject: body, options: [.withoutEscapingSlashes])
        let response = try await requestWithAuth(
            url: URL(string: "\(normalizedApiOrigin)/v1/todos/smart-add")!,
            method: "POST",
            jsonBody: jsonBody,
            expectedUid: uid,
            expectedSessionId: sessionId,
            isImageSmartAdd: imageDataURL != nil
        )
        guard (200 ..< 300).contains(response.status) else {
            throw parseApiError(status: response.status, data: response.data)
        }
        guard response.subjectHeader == uid else {
            throw SubjectMismatchError(expectedUid: uid, actualUid: response.subjectHeader)
        }
        return response.data
    }

    private func requestWithAuth(
        url: URL,
        method: String,
        jsonBody: Data?,
        expectedUid: String?,
        expectedSessionId: String?,
        isImageSmartAdd: Bool = false
    ) async throws -> HttpResponseData {
        guard let token = try await tokenProvider(false, expectedUid, expectedSessionId), !token.isEmpty else {
            throw TodoApiError(status: 401, code: "unauthenticated", message: "尚未登录云乐坊账号")
        }
        let first = try await execute(
            url: url,
            method: method,
            token: token,
            jsonBody: jsonBody,
            sessionId: expectedSessionId,
            isImageSmartAdd: isImageSmartAdd
        )
        if first.status == 401 {
            guard let refreshed = try await tokenProvider(true, expectedUid, expectedSessionId), !refreshed.isEmpty else {
                return first
            }
            return try await execute(
                url: url,
                method: method,
                token: refreshed,
                jsonBody: jsonBody,
                sessionId: expectedSessionId,
                isImageSmartAdd: isImageSmartAdd
            )
        }
        return first
    }

    private func execute(
        url: URL,
        method: String,
        token: String,
        jsonBody: Data?,
        sessionId: String?,
        isImageSmartAdd: Bool = false
    ) async throws -> HttpResponseData {
        var request = URLRequest(url: url)
        request.httpMethod = method
        // A timed-out AI request may already have consumed provider tokens.
        let isSmartAdd = url.path.hasSuffix("/v1/todos/smart-add")
        request.timeoutInterval = isSmartAdd ? (isImageSmartAdd ? 65 : 45) : 20
        request.assumesHTTP3Capable = false
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let jsonBody {
            request.httpBody = jsonBody
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        let finalRequest = request
        let smartAddSession = Self.smartAddNoRedirectSession
        let defaultTransport = transport
        let forceNoRedirect = isSmartAdd && !usesCustomTransport
        let (data, response) = try await TransientNetworkRetry.run(
            delaysNanoseconds: isSmartAdd ? [] : retryDelaysNanoseconds,
            onResetConnections: resetConnections
        ) {
            if forceNoRedirect {
                return try await smartAddSession.data(for: finalRequest)
            }
            return try await defaultTransport(finalRequest)
        }
        guard let http = response as? HTTPURLResponse else {
            throw TodoApiError(status: 502, code: "invalid_response", message: "网络响应格式无效")
        }
        if isSmartAdd, (300 ..< 400).contains(http.statusCode) {
            throw TodoApiError(status: http.statusCode, code: "redirect_not_allowed", message: "服务端重定向已被拒绝")
        }
        #if os(macOS) || TODO_FEEDBACK
        if let sessionId { todoFailures.record(http, scope: sessionId) }
        #endif
        return HttpResponseData(
            status: http.statusCode,
            data: data,
            subjectHeader: http.value(forHTTPHeaderField: "Yunle-Todo-Subject")
        )
    }

    private func parseApiError(status: Int, data: Data) -> TodoApiError {
        if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            let rawCode = (obj["error"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            let code = (rawCode?.isEmpty == false) ? rawCode! : "http_\(status)"
            let rawMsg = (obj["message"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            let msg = (rawMsg?.isEmpty == false) ? rawMsg! : code
            let conflictRecord = (obj["record"] as? [String: Any]).flatMap { TodoJson.parseRecord(from: $0) }
            return TodoApiError(status: status, code: code, message: msg, conflictRecord: conflictRecord)
        }
        return TodoApiError(status: status, code: "http_\(status)", message: "请求失败 (HTTP \(status))")
    }
}
