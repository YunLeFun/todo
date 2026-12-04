import Foundation

nonisolated enum TodoSharedStorageError: Error, LocalizedError, Equatable {
    case appGroupUnavailable(String)
    case directoryCreationFailed(String)

    var errorDescription: String? {
        switch self {
        case .appGroupUnavailable(let groupId):
            return "无法访问共享存储容器（\(groupId)），请在真机或签名环境中检查 App Group 配置。"
        case .directoryCreationFailed(let detail):
            return "无法创建本地数据目录：\(detail)"
        }
    }
}

/// Runtime endpoint, OAuth, and shared App Group configuration aligned with `@yunlefun/todo` and `YunLeFun/api`.
nonisolated enum TodoConfig {
    static let authOrigin = "https://auth.yunle.fun"
    static let apiOrigin = "https://todo-api.yunle.fun"
    static let todoResource = "https://todo-api.yunle.fun"
    static let todoScopes = "openid profile offline_access todos:read todos:write"
    static let clientId = "todo-ios"
    static let redirectUri = "fun.yunle.todo:/oauth/callback"
    static let callbackScheme = "fun.yunle.todo"
    static let privacyPolicyUrl = "https://www.yunle.fun/privacy"
    static let accountManagementUrl = "https://auth.yunle.fun"
    static let localUid = "local"
    static let backgroundSyncTaskIdentifier = "fun.yunle.todo.sync"
    static let darwinStoreChangedNotification = "fun.yunle.todo.storeChanged"

    private static let activeUidDefaultsKey = "yunle.todo.activeUid"
    private static let unresolvedUidSentinel = "__unresolved__"

    static var isRunningUnderXCTest: Bool {
        ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil
    }

    static var appGroupId: String {
        if let configured = Bundle.main.object(forInfoDictionaryKey: "TodoAppGroup") as? String,
           !configured.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
           !configured.contains("$(")
        {
            return configured
        }
        #if DEBUG
        return "group.fun.yunle.todo.dev"
        #else
        return "group.fun.yunle.todo"
        #endif
    }

    static var sharedDefaults: UserDefaults {
        UserDefaults(suiteName: appGroupId) ?? .standard
    }

    static func readSharedActiveUidStrict(defaults: UserDefaults? = nil) -> String? {
        let store = defaults ?? sharedDefaults
        let value = store.string(forKey: activeUidDefaultsKey)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if value == unresolvedUidSentinel {
            return nil
        }
        return (value?.isEmpty == false) ? value! : localUid
    }

    static func readSharedActiveUid(defaults: UserDefaults? = nil) -> String {
        readSharedActiveUidStrict(defaults: defaults) ?? localUid
    }

    static func writeSharedActiveUid(_ uid: String, defaults: UserDefaults? = nil) {
        let store = defaults ?? sharedDefaults
        let normalized = uid.trimmingCharacters(in: .whitespacesAndNewlines)
        store.set(normalized.isEmpty ? localUid : normalized, forKey: activeUidDefaultsKey)
    }

    static func writeSharedActiveUidUnresolved(defaults: UserDefaults? = nil) {
        let store = defaults ?? sharedDefaults
        store.set(unresolvedUidSentinel, forKey: activeUidDefaultsKey)
    }

    static func postExternalStoreChangeNotification() {
        let center = CFNotificationCenterGetDarwinNotifyCenter()
        CFNotificationCenterPostNotification(
            center,
            CFNotificationName(darwinStoreChangedNotification as CFString),
            nil,
            nil,
            true
        )
    }

    static func resolveSharedDatabaseURL(
        fileName: String = "yunle_todo.sqlite",
        requireAppGroup: Bool = !isRunningUnderXCTest,
        containerURLProvider: ((String) -> URL?)? = nil
    ) throws -> URL {
        let fileManager = FileManager.default
        let resolvedContainer: URL? = if let containerURLProvider {
            containerURLProvider(appGroupId)
        } else {
            fileManager.containerURL(forSecurityApplicationGroupIdentifier: appGroupId)
        }
        if let container = resolvedContainer {
            let dir = container.appendingPathComponent("YunleTodo", isDirectory: true)
            do {
                try fileManager.createDirectory(at: dir, withIntermediateDirectories: true)
            } catch {
                throw TodoSharedStorageError.directoryCreationFailed(error.localizedDescription)
            }
            return dir.appendingPathComponent(fileName)
        }
        if requireAppGroup {
            throw TodoSharedStorageError.appGroupUnavailable(appGroupId)
        }
        guard let base = fileManager.urls(for: .applicationSupportDirectory, in: .userDomainMask).first else {
            throw TodoSharedStorageError.directoryCreationFailed("Application Support 目录不可用")
        }
        let dir = base.appendingPathComponent("YunleTodo", isDirectory: true)
        do {
            try fileManager.createDirectory(at: dir, withIntermediateDirectories: true)
        } catch {
            throw TodoSharedStorageError.directoryCreationFailed(error.localizedDescription)
        }
        return dir.appendingPathComponent(fileName)
    }

    static func sharedDatabaseURL(fileName: String = "yunle_todo.sqlite") -> URL {
        if let url = try? resolveSharedDatabaseURL(fileName: fileName, requireAppGroup: false) {
            return url
        }
        return FileManager.default.temporaryDirectory.appendingPathComponent(fileName)
    }
}
