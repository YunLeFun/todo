import Foundation
import Security

nonisolated struct KeychainStorageError: Error, LocalizedError, Sendable {
    let status: OSStatus

    var errorDescription: String? {
        "安全凭据存储失败（OSStatus \(status)）"
    }
}

nonisolated protocol AuthSessionStorage: Sendable {
    func readSession() throws -> PersistedAuthSession?
    func writeSession(_ session: PersistedAuthSession?) throws
    func writePendingFlow(_ flow: PendingAuthFlow) throws
    func consumePendingFlow(state: String) throws -> PendingAuthFlow?
    func clearPendingFlow()
}

nonisolated final class KeychainAuthStorage: AuthSessionStorage, @unchecked Sendable {
    static let flowTtlMs: Int64 = 15 * 60 * 1000

    private let service: String
    private let accessGroup: String?
    private let nowMs: @Sendable () -> Int64
    private let lock = NSLock()

    #if os(macOS)
    private let sessionAccount = "todo-macos-session"
    private let pendingFlowAccount = "todo-macos-pending-flow"

    init(
        service: String = Bundle.main.bundleIdentifier ?? "fun.yunle.todo.macos",
        accessGroup: String? = nil,
        nowMs: @escaping @Sendable () -> Int64 = { TodoDateUtils.currentEpochMillis() }
    ) {
        self.service = SyncServer.active == nil ? service : service + "." + TodoConfig.deploymentStorageScope
        self.accessGroup = accessGroup
        self.nowMs = nowMs
    }
    #else
    private let sessionAccount = "todo-ios-session"
    private let pendingFlowAccount = "todo-ios-pending-flow"

    init(
        service: String = Bundle.main.bundleIdentifier ?? "fun.yunle.todo",
        accessGroup: String? = nil,
        nowMs: @escaping @Sendable () -> Int64 = { TodoDateUtils.currentEpochMillis() }
    ) {
        self.service = SyncServer.active == nil ? service : service + "." + TodoConfig.deploymentStorageScope
        self.accessGroup = accessGroup
        self.nowMs = nowMs
    }
    #endif

    func readSession() throws -> PersistedAuthSession? {
        lock.lock()
        defer { lock.unlock() }
        guard let data = try readKeychainData(account: sessionAccount) else { return nil }
        return try JSONDecoder().decode(PersistedAuthSession.self, from: data)
    }

    func writeSession(_ session: PersistedAuthSession?) throws {
        lock.lock()
        defer { lock.unlock() }
        if let session {
            let data = try JSONEncoder().encode(session)
            try saveKeychainData(data, account: sessionAccount)
        } else {
            try deleteKeychainItem(account: sessionAccount)
        }
    }

    func writePendingFlow(_ flow: PendingAuthFlow) throws {
        lock.lock()
        defer { lock.unlock() }
        let data = try JSONEncoder().encode(flow)
        try saveKeychainData(data, account: pendingFlowAccount)
    }

    func consumePendingFlow(state: String) throws -> PendingAuthFlow? {
        lock.lock()
        defer { lock.unlock() }
        guard let data = try readKeychainData(account: pendingFlowAccount) else {
            return nil
        }
        guard let flow = try? JSONDecoder().decode(PendingAuthFlow.self, from: data) else {
            try deleteKeychainItem(account: pendingFlowAccount)
            return nil
        }
        let ageMs = nowMs() - flow.createdAt
        if ageMs < 0 || ageMs > Self.flowTtlMs {
            try deleteKeychainItem(account: pendingFlowAccount)
            return nil
        }
        guard flow.state == state else {
            // Preserve newer active flow so a stale delayed callback cannot cancel it.
            return nil
        }
        try deleteKeychainItem(account: pendingFlowAccount)
        return flow
    }

    func clearPendingFlow() {
        lock.lock()
        defer { lock.unlock() }
        try? deleteKeychainItem(account: pendingFlowAccount)
    }

    private func baseQuery(account: String) -> [String: Any] {
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecAttrSynchronizable as String: false,
        ]
        if let accessGroup, !accessGroup.isEmpty {
            query[kSecAttrAccessGroup as String] = accessGroup
            #if os(macOS)
            query[kSecUseDataProtectionKeychain as String] = true
            #endif
        }
        return query
    }

    private func readKeychainData(account: String) throws -> Data? {
        var query = baseQuery(account: account)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound {
            return nil
        }
        guard status == errSecSuccess else {
            throw KeychainStorageError(status: status)
        }
        guard let data = result as? Data else {
            throw KeychainStorageError(status: errSecDecode)
        }
        return data
    }

    private func saveKeychainData(_ data: Data, account: String) throws {
        let query = baseQuery(account: account)
        let updateFields: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        let status = SecItemUpdate(query as CFDictionary, updateFields as CFDictionary)
        if status == errSecItemNotFound {
            var addQuery = query
            addQuery[kSecValueData as String] = data
            addQuery[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            let addStatus = SecItemAdd(addQuery as CFDictionary, nil)
            guard addStatus == errSecSuccess else {
                throw KeychainStorageError(status: addStatus)
            }
            return
        }
        guard status == errSecSuccess else {
            throw KeychainStorageError(status: status)
        }
    }

    private func deleteKeychainItem(account: String) throws {
        let status = SecItemDelete(baseQuery(account: account) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            throw KeychainStorageError(status: status)
        }
    }
}

nonisolated final class InMemoryAuthStorage: AuthSessionStorage, @unchecked Sendable {
    private let nowMs: @Sendable () -> Int64
    private let lock = NSLock()
    private var session: PersistedAuthSession?
    private var pendingFlow: PendingAuthFlow?
    var readError: Error?
    var writeError: Error?
    var consumeError: Error?

    init(nowMs: @escaping @Sendable () -> Int64 = { TodoDateUtils.currentEpochMillis() }) {
        self.nowMs = nowMs
    }

    func readSession() throws -> PersistedAuthSession? {
        lock.lock()
        defer { lock.unlock() }
        if let readError { throw readError }
        return session
    }

    func writeSession(_ session: PersistedAuthSession?) throws {
        lock.lock()
        defer { lock.unlock() }
        if let writeError { throw writeError }
        self.session = session
    }

    func writePendingFlow(_ flow: PendingAuthFlow) throws {
        lock.lock()
        defer { lock.unlock() }
        if let writeError { throw writeError }
        self.pendingFlow = flow
    }

    func consumePendingFlow(state: String) throws -> PendingAuthFlow? {
        lock.lock()
        defer { lock.unlock() }
        if let readError { throw readError }
        guard let flow = pendingFlow else { return nil }
        let ageMs = nowMs() - flow.createdAt
        if ageMs < 0 || ageMs > KeychainAuthStorage.flowTtlMs {
            pendingFlow = nil
            return nil
        }
        guard flow.state == state else { return nil }
        if let consumeError { throw consumeError }
        pendingFlow = nil
        return flow
    }

    func clearPendingFlow() {
        lock.lock()
        defer { lock.unlock() }
        pendingFlow = nil
    }
}
