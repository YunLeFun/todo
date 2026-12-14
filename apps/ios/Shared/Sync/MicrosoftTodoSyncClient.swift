import Foundation
import Observation

nonisolated struct MicrosoftTodoSyncSummary: Codable, Equatable, Sendable {
    var syncedAt: String?
    var newLists: Int
    var newTasks: Int
    var skippedDuplicates: Int
    var filteredCompleted: Int
    var oversizedTasks: Int
    var importedAttachments: Int?
    var skippedAttachments: Int?

    init(
        syncedAt: String? = nil,
        newLists: Int = 0,
        newTasks: Int = 0,
        skippedDuplicates: Int = 0,
        filteredCompleted: Int = 0,
        oversizedTasks: Int = 0,
        importedAttachments: Int? = nil,
        skippedAttachments: Int? = nil
    ) {
        self.syncedAt = syncedAt
        self.newLists = newLists
        self.newTasks = newTasks
        self.skippedDuplicates = skippedDuplicates
        self.filteredCompleted = filteredCompleted
        self.oversizedTasks = oversizedTasks
        self.importedAttachments = importedAttachments
        self.skippedAttachments = skippedAttachments
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.syncedAt = try container.decodeIfPresent(String.self, forKey: .syncedAt)
        self.newLists = try container.decodeIfPresent(Int.self, forKey: .newLists) ?? 0
        self.newTasks = try container.decodeIfPresent(Int.self, forKey: .newTasks) ?? 0
        self.skippedDuplicates = try container.decodeIfPresent(Int.self, forKey: .skippedDuplicates) ?? 0
        self.filteredCompleted = try container.decodeIfPresent(Int.self, forKey: .filteredCompleted) ?? 0
        self.oversizedTasks = try container.decodeIfPresent(Int.self, forKey: .oversizedTasks) ?? 0
        self.importedAttachments = try container.decodeIfPresent(Int.self, forKey: .importedAttachments)
        self.skippedAttachments = try container.decodeIfPresent(Int.self, forKey: .skippedAttachments)
    }
}

nonisolated struct MicrosoftTodoStatusSnapshot: Codable, Equatable, Sendable {
    var enabled: Bool
    var connected: Bool
    var includeCompleted: Bool
    var connectedAt: String?
    var lastSyncedAt: String?
    var lastSyncSummary: MicrosoftTodoSyncSummary?
    var managedSyncAllowed: Bool?
    var membershipRequired: Bool?
    var membershipStatus: String?

    init(
        enabled: Bool = false,
        connected: Bool = false,
        includeCompleted: Bool = false,
        connectedAt: String? = nil,
        lastSyncedAt: String? = nil,
        lastSyncSummary: MicrosoftTodoSyncSummary? = nil,
        managedSyncAllowed: Bool? = nil,
        membershipRequired: Bool? = nil,
        membershipStatus: String? = nil
    ) {
        self.enabled = enabled
        self.connected = connected
        self.includeCompleted = includeCompleted
        self.connectedAt = connectedAt
        self.lastSyncedAt = lastSyncedAt
        self.lastSyncSummary = lastSyncSummary
        self.managedSyncAllowed = managedSyncAllowed
        self.membershipRequired = membershipRequired
        self.membershipStatus = membershipStatus
    }
}

nonisolated protocol MicrosoftTodoSyncApiProtocol: Sendable {
    func getStatus(expectedUid: String?, expectedSessionId: String?) async throws -> MicrosoftTodoStatusSnapshot
    func connect(
        includeCompleted: Bool,
        switchAccount: Bool,
        expectedUid: String?,
        expectedSessionId: String?
    ) async throws -> URL
    func syncNow(
        includeCompleted: Bool?,
        expectedUid: String?,
        expectedSessionId: String?
    ) async throws -> MicrosoftTodoSyncSummary
    func updatePreferences(
        includeCompleted: Bool,
        expectedUid: String?,
        expectedSessionId: String?
    ) async throws -> MicrosoftTodoStatusSnapshot
    func disconnect(expectedUid: String?, expectedSessionId: String?) async throws
}

nonisolated final class URLSessionMicrosoftTodoSyncApi: MicrosoftTodoSyncApiProtocol, Sendable {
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

    func getStatus(expectedUid: String?, expectedSessionId: String?) async throws -> MicrosoftTodoStatusSnapshot {
        let url = URL(string: "\(normalizedApiOrigin)/v1/integrations/microsoft-todo/status")!
        let data = try await requestData(url: url, method: "GET", body: nil, expectedUid: expectedUid, expectedSessionId: expectedSessionId)
        return try JSONDecoder().decode(MicrosoftTodoStatusSnapshot.self, from: data)
    }

    func connect(
        includeCompleted: Bool,
        switchAccount: Bool,
        expectedUid: String?,
        expectedSessionId: String?
    ) async throws -> URL {
        let url = URL(string: "\(normalizedApiOrigin)/v1/integrations/microsoft-todo/connect")!
        let payload: [String: Any] = [
            "includeCompleted": includeCompleted,
            "autoSync": true,
            "switchAccount": switchAccount,
        ]
        let body = try JSONSerialization.data(withJSONObject: payload, options: [])
        let data = try await requestData(url: url, method: "POST", body: body, expectedUid: expectedUid, expectedSessionId: expectedSessionId)
        guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let authUrlStr = obj["authorizeUrl"] as? String,
              let authUrl = URL(string: authUrlStr)
        else {
            throw TodoApiError(status: 502, code: "invalid_response", message: "微软授权链接格式无效")
        }
        return authUrl
    }

    func syncNow(
        includeCompleted: Bool?,
        expectedUid: String?,
        expectedSessionId: String?
    ) async throws -> MicrosoftTodoSyncSummary {
        let url = URL(string: "\(normalizedApiOrigin)/v1/integrations/microsoft-todo/sync")!
        var payload: [String: Any] = [:]
        if let includeCompleted {
            payload["includeCompleted"] = includeCompleted
        }
        let body = try JSONSerialization.data(withJSONObject: payload, options: [])
        let data = try await requestData(url: url, method: "POST", body: body, expectedUid: expectedUid, expectedSessionId: expectedSessionId)
        return try JSONDecoder().decode(MicrosoftTodoSyncSummary.self, from: data)
    }

    func updatePreferences(
        includeCompleted: Bool,
        expectedUid: String?,
        expectedSessionId: String?
    ) async throws -> MicrosoftTodoStatusSnapshot {
        let url = URL(string: "\(normalizedApiOrigin)/v1/integrations/microsoft-todo/preferences")!
        let body = try JSONSerialization.data(withJSONObject: ["includeCompleted": includeCompleted], options: [])
        let data = try await requestData(url: url, method: "PATCH", body: body, expectedUid: expectedUid, expectedSessionId: expectedSessionId)
        return try JSONDecoder().decode(MicrosoftTodoStatusSnapshot.self, from: data)
    }

    func disconnect(expectedUid: String?, expectedSessionId: String?) async throws {
        let url = URL(string: "\(normalizedApiOrigin)/v1/integrations/microsoft-todo")!
        _ = try await requestData(url: url, method: "DELETE", body: nil, expectedUid: expectedUid, expectedSessionId: expectedSessionId)
    }

    private func requestData(
        url: URL,
        method: String,
        body: Data?,
        expectedUid: String?,
        expectedSessionId: String?
    ) async throws -> Data {
        guard let token = try await tokenProvider(false, expectedUid, expectedSessionId), !token.isEmpty else {
            throw TodoApiError(status: 401, code: "unauthenticated", message: "请先登录云乐坊账号")
        }
        var result = try await executeAuthed(url: url, method: method, token: token, body: body)
        if result.status == 401,
           let refreshed = try await tokenProvider(true, expectedUid, expectedSessionId),
           !refreshed.isEmpty
        {
            result = try await executeAuthed(url: url, method: method, token: refreshed, body: body)
        }
        guard (200..<300).contains(result.status) else {
            throw parseError(status: result.status, data: result.data)
        }
        if let expectedUid, result.subjectHeader != expectedUid {
            throw SubjectMismatchError(expectedUid: expectedUid, actualUid: result.subjectHeader)
        }
        return result.data
    }

    private func executeAuthed(
        url: URL,
        method: String,
        token: String,
        body: Data?
    ) async throws -> (status: Int, data: Data, subjectHeader: String?) {
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.timeoutInterval = 30
        request.assumesHTTP3Capable = false
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let body {
            request.httpBody = body
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        let finalRequest = request
        let currentTransport = transport
        let (data, response) = try await TransientNetworkRetry.run {
            try await currentTransport(finalRequest)
        }
        guard let http = response as? HTTPURLResponse else {
            throw TodoApiError(status: 502, code: "invalid_response", message: "网络响应格式无效")
        }
        return (http.statusCode, data, http.value(forHTTPHeaderField: "Yunle-Todo-Subject")?.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    private func parseError(status: Int, data: Data) -> TodoApiError {
        if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            let code = ((obj["error"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 } ?? "http_\(status)"
            let rawMsg = (obj["message"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            let msg = (rawMsg?.isEmpty == false) ? rawMsg! : Self.friendlyMessage(status: status, code: code)
            return TodoApiError(status: status, code: code, message: msg)
        }
        return TodoApiError(status: status, code: "http_\(status)", message: Self.friendlyMessage(status: status, code: "http_\(status)"))
    }

    private static func friendlyMessage(status: Int, code: String) -> String {
        switch (status, code) {
        case (_, "microsoft_integration_unavailable"), (501, _):
            return "当前服务端暂未配置微软 To Do 托管同步。"
        case (_, "microsoft_not_connected"):
            return "尚未绑定微软 To Do 账号，请先完成授权绑定。"
        case (_, "microsoft_reauth_required"):
            return "微软 To Do 授权已失效，请重新连接微软账号。"
        case (_, "microsoft_rate_limited"), (429, _):
            return "微软 To Do 接口请求过于频繁，请稍后重试。"
        case (402, _):
            return "当前账号暂不支持服务端托管同步。"
        default:
            return "微软同步请求失败 (HTTP \(status))"
        }
    }
}

@MainActor
@Observable
final class MicrosoftTodoSyncStore {
    private let api: any MicrosoftTodoSyncApiProtocol

    private(set) var activeUid: String?
    private(set) var activeSessionId: String?
    private(set) var status: MicrosoftTodoStatusSnapshot?
    private(set) var isLoadingStatus: Bool = false
    private(set) var isConnecting: Bool = false
    private(set) var isSyncing: Bool = false
    private(set) var isDisconnecting: Bool = false
    var lastSyncBanner: String?
    var lastError: String?

    private var sessionEpoch: Int = 0

    init(api: any MicrosoftTodoSyncApiProtocol) {
        self.api = api
    }

    func setSession(uid: String?, sessionId: String?) {
        let normalizedUid = uid?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedUid = (normalizedUid?.isEmpty == false) ? normalizedUid : nil
        if activeUid == resolvedUid && activeSessionId == sessionId {
            return
        }
        activeUid = resolvedUid
        activeSessionId = sessionId
        sessionEpoch += 1
        status = nil
        isLoadingStatus = false
        isConnecting = false
        isSyncing = false
        isDisconnecting = false
        lastSyncBanner = nil
        lastError = nil
    }

    func reset() {
        setSession(uid: nil, sessionId: nil)
    }

    func refreshStatus() async {
        guard let uid = activeUid, !uid.isEmpty else { return }
        let startEpoch = sessionEpoch
        let targetSessionId = activeSessionId
        isLoadingStatus = true
        lastError = nil
        defer {
            if sessionEpoch == startEpoch {
                isLoadingStatus = false
            }
        }
        do {
            let fetched = try await api.getStatus(expectedUid: uid, expectedSessionId: targetSessionId)
            guard sessionEpoch == startEpoch else { return }
            status = fetched
        } catch {
            if sessionEpoch == startEpoch {
                lastError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            }
        }
    }

    func requestConnectURL(includeCompleted: Bool, switchAccount: Bool = false) async -> URL? {
        guard let uid = activeUid, !uid.isEmpty else {
            lastError = "请先登录云乐坊账号。"
            return nil
        }
        let startEpoch = sessionEpoch
        let targetSessionId = activeSessionId
        isConnecting = true
        lastError = nil
        defer {
            if sessionEpoch == startEpoch {
                isConnecting = false
            }
        }
        do {
            let url = try await api.connect(
                includeCompleted: includeCompleted,
                switchAccount: switchAccount,
                expectedUid: uid,
                expectedSessionId: targetSessionId
            )
            return sessionEpoch == startEpoch ? url : nil
        } catch {
            if sessionEpoch == startEpoch {
                lastError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            }
            return nil
        }
    }

    func syncNow(onSynced: @escaping () async -> Void) async {
        guard let uid = activeUid, !uid.isEmpty else {
            lastError = "请先登录云乐坊账号。"
            return
        }
        let startEpoch = sessionEpoch
        let targetSessionId = activeSessionId
        isSyncing = true
        lastError = nil
        lastSyncBanner = nil
        defer {
            if sessionEpoch == startEpoch {
                isSyncing = false
            }
        }
        do {
            let summary = try await api.syncNow(
                includeCompleted: status?.includeCompleted,
                expectedUid: uid,
                expectedSessionId: targetSessionId
            )
            guard sessionEpoch == startEpoch else { return }
            await onSynced()
            await refreshStatus()
            guard sessionEpoch == startEpoch else { return }
            if summary.newTasks > 0 || summary.newLists > 0 {
                lastSyncBanner = "已同步 \(summary.newTasks) 条新增待办（\(summary.newLists) 个新清单）。"
            } else {
                lastSyncBanner = "已完成同步，目前暂无新增微软待办。"
            }
        } catch {
            if sessionEpoch == startEpoch {
                lastError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            }
        }
    }

    func setIncludeCompleted(_ includeCompleted: Bool) async {
        guard let uid = activeUid, !uid.isEmpty else { return }
        let startEpoch = sessionEpoch
        let targetSessionId = activeSessionId
        lastError = nil
        do {
            let updated = try await api.updatePreferences(
                includeCompleted: includeCompleted,
                expectedUid: uid,
                expectedSessionId: targetSessionId
            )
            if sessionEpoch == startEpoch {
                status = updated
            }
        } catch {
            if sessionEpoch == startEpoch {
                lastError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            }
        }
    }

    func disconnect() async {
        guard let uid = activeUid, !uid.isEmpty else { return }
        let startEpoch = sessionEpoch
        let targetSessionId = activeSessionId
        isDisconnecting = true
        lastError = nil
        lastSyncBanner = nil
        defer {
            if sessionEpoch == startEpoch {
                isDisconnecting = false
            }
        }
        do {
            try await api.disconnect(expectedUid: uid, expectedSessionId: targetSessionId)
            guard sessionEpoch == startEpoch else { return }
            await refreshStatus()
        } catch {
            if sessionEpoch == startEpoch {
                lastError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            }
        }
    }
}
