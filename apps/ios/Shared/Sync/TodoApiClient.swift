import Foundation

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
        expectedSessionId: String?
    ) async throws -> SyncPageResponse

    func applyMutation(
        _ mutation: QueuedMutation,
        expectedUid: String?,
        expectedSessionId: String?
    ) async throws -> MutationSuccessResponse
}

nonisolated final class URLSessionTodoApiClient: TodoApiClientProtocol, Sendable {
    typealias TokenProvider = @Sendable (_ forceRefresh: Bool, _ expectedUid: String?, _ expectedSessionId: String?) async throws -> String?

    private let normalizedApiOrigin: String
    private let tokenProvider: TokenProvider
    private let transport: HttpTransport

    init(
        apiOrigin: String = TodoConfig.apiOrigin,
        tokenProvider: @escaping TokenProvider,
        transport: HttpTransport? = nil
    ) {
        self.normalizedApiOrigin = apiOrigin.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        self.tokenProvider = tokenProvider
        self.transport = transport ?? { request in
            try await SharedHttpSession.ephemeral.data(for: request)
        }
    }

    func sync(
        cursor: String,
        limit: Int = 100,
        expectedUid: String? = nil,
        expectedSessionId: String? = nil
    ) async throws -> SyncPageResponse {
        var components = URLComponents(string: "\(normalizedApiOrigin)/v1/todos/sync")!
        components.queryItems = [
            URLQueryItem(name: "cursor", value: cursor),
            URLQueryItem(name: "limit", value: String(limit)),
        ]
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
        return SyncPageResponse(records: records, cursor: nextCursor, hasMore: hasMore)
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

    private struct HttpResponseData {
        let status: Int
        let data: Data
        let subjectHeader: String?
    }

    private func requestWithAuth(
        url: URL,
        method: String,
        jsonBody: Data?,
        expectedUid: String?,
        expectedSessionId: String?
    ) async throws -> HttpResponseData {
        guard let token = try await tokenProvider(false, expectedUid, expectedSessionId), !token.isEmpty else {
            throw TodoApiError(status: 401, code: "unauthenticated", message: "尚未登录云乐坊账号")
        }
        let first = try await execute(url: url, method: method, token: token, jsonBody: jsonBody)
        if first.status == 401 {
            guard let refreshed = try await tokenProvider(true, expectedUid, expectedSessionId), !refreshed.isEmpty else {
                return first
            }
            return try await execute(url: url, method: method, token: refreshed, jsonBody: jsonBody)
        }
        return first
    }

    private func execute(
        url: URL,
        method: String,
        token: String,
        jsonBody: Data?
    ) async throws -> HttpResponseData {
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.timeoutInterval = 20
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let jsonBody {
            request.httpBody = jsonBody
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        let (data, response) = try await transport(request)
        guard let http = response as? HTTPURLResponse else {
            throw TodoApiError(status: 502, code: "invalid_response", message: "网络响应格式无效")
        }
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
