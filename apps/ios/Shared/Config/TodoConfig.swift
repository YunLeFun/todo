import CryptoKit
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

/// Runtime endpoint, OAuth, and shared App Group configuration resolved from Info.plist with official defaults.
nonisolated enum TodoConfig {
    private static func infoString(_ key: String, default fallback: String, trimTrailingSlash: Bool = false) -> String {
        guard let raw = Bundle.main.object(forInfoDictionaryKey: key) as? String else {
            return trimTrailingSlash ? fallback.trimmingCharacters(in: CharacterSet(charactersIn: "/")) : fallback
        }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.contains("$(") {
            return trimTrailingSlash ? fallback.trimmingCharacters(in: CharacterSet(charactersIn: "/")) : fallback
        }
        // When the key is explicitly present in Info.plist (e.g. intentionally blank optional URL),
        // respect empty strings for optional keys while falling back if a required endpoint is empty.
        return trimTrailingSlash ? trimmed.trimmingCharacters(in: CharacterSet(charactersIn: "/")) : trimmed
    }

    private static func requiredInfoString(_ key: String, default fallback: String, trimTrailingSlash: Bool = false) -> String {
        let value = infoString(key, default: fallback, trimTrailingSlash: trimTrailingSlash)
        return value.isEmpty ? (trimTrailingSlash ? fallback.trimmingCharacters(in: CharacterSet(charactersIn: "/")) : fallback) : value
    }

    static var authOrigin: String {
        SyncServer.active ?? requiredInfoString("TodoAuthOrigin", default: "https://auth.yunle.fun", trimTrailingSlash: true)
    }

    static var apiOrigin: String {
        SyncServer.active ?? requiredInfoString("TodoApiOrigin", default: "https://todo-api.yunle.fun", trimTrailingSlash: true)
    }

    static var platformApiOrigin: String {
        SyncServer.active ?? requiredInfoString("TodoPlatformApiOrigin", default: "https://api.yunle.fun", trimTrailingSlash: true)
    }

    static var todoResource: String {
        SyncServer.active ?? requiredInfoString("TodoResource", default: apiOrigin)
    }

    static let todoScopes = "openid profile offline_access todos:read todos:write"

    static var clientId: String {
        #if os(macOS)
        requiredInfoString("TodoClientId", default: "todo-macos")
        #else
        requiredInfoString("TodoClientId", default: "todo-ios")
        #endif
    }

    static var callbackScheme: String {
        #if os(macOS)
        requiredInfoString("TodoCallbackScheme", default: "fun.yunle.todo.macos")
        #else
        requiredInfoString("TodoCallbackScheme", default: "fun.yunle.todo")
        #endif
    }

    static var widgetScheme: String { "\(appGroupId).widget" }

    static let productDeepLinkScheme = "fun.yunle.todo"

    static var authStorageNamespace: String {
        #if os(macOS)
        "todo-macos"
        #else
        "todo"
        #endif
    }

    static var redirectUri: String {
        requiredInfoString("TodoRedirectUri", default: "\(callbackScheme):/oauth/callback")
    }

    static var callbackPath: String {
        if let path = URL(string: redirectUri)?.path, !path.isEmpty {
            return path
        }
        if let colonIdx = redirectUri.firstIndex(of: ":") {
            let afterScheme = String(redirectUri[redirectUri.index(after: colonIdx)...])
            let pathOnly = String(afterScheme.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false).first ?? "")
            if !pathOnly.isEmpty {
                return pathOnly
            }
        }
        return "/oauth/callback"
    }

    static var webOrigin: String {
        SyncServer.active ?? infoString("TodoWebOrigin", default: "https://todo.yunle.fun", trimTrailingSlash: true)
    }

    static func webActionUrl(action: String, origin: String = webOrigin) -> URL? {
        let base = origin
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard !base.isEmpty,
              var components = URLComponents(string: "\(base)/")
        else {
            return nil
        }
        components.queryItems = [URLQueryItem(name: "action", value: action)]
        return components.url
    }

    static var microsoftImportUrl: URL? {
        webActionUrl(action: "microsoft-import")
    }

    static var integrationsUrl: URL? {
        webActionUrl(action: "integrations")
    }

    static var privacyPolicyUrl: String {
        infoString("TodoPrivacyPolicyUrl", default: "https://www.yunle.fun/docs/privacy-policy")
    }

    static var accountManagementUrl: String {
        SyncServer.active.map { $0 + "/api/auth/account" } ?? infoString("TodoAccountManagementUrl", default: authOrigin)
    }

    static let localUid = "local"
    static let backgroundSyncTaskIdentifier = "fun.yunle.todo.sync"
    static let darwinStoreChangedNotification = "fun.yunle.todo.storeChanged"

    #if os(macOS)
    static let officialDeploymentId = "https://auth.yunle.fun|https://todo-api.yunle.fun|todo-macos|https://todo-api.yunle.fun"
    #else
    static let officialDeploymentId = "https://auth.yunle.fun|https://todo-api.yunle.fun|todo-ios|https://todo-api.yunle.fun"
    #endif
    static var deploymentId: String {
        "\(authOrigin)|\(apiOrigin)|\(clientId)|\(todoResource)"
    }

    private static func deploymentShortHash(_ raw: String) -> String {
        let digest = SHA256.hash(data: Data(raw.utf8))
        return digest.prefix(SyncServer.active == nil ? 4 : 16).map { String(format: "%02x", $0) }.joined()
    }

    static var deploymentStorageScope: String {
        let current = deploymentId
        if current == officialDeploymentId {
            return ""
        }
        return deploymentShortHash(current)
    }

    static var defaultDatabaseFileName: String {
        let current = deploymentId
        if current == officialDeploymentId {
            return "yunle_todo.sqlite"
        }
        return "yunle_todo_\(deploymentShortHash(current)).sqlite"
    }

    private static var activeUidDefaultsKey: String {
        let current = deploymentId
        if current == officialDeploymentId {
            return "yunle.todo.activeUid"
        }
        return "yunle.todo.activeUid.\(deploymentShortHash(current))"
    }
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
        #if os(macOS)
        return ""
        #else
        #if DEBUG
        return "group.fun.yunle.todo.dev"
        #else
        return "group.fun.yunle.todo"
        #endif
        #endif
    }

    static var sharedDefaults: UserDefaults {
        if appGroupId.isEmpty {
            return .standard
        }
        return UserDefaults(suiteName: appGroupId) ?? .standard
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
        fileName: String = defaultDatabaseFileName,
        requireAppGroup: Bool = !isRunningUnderXCTest,
        containerURLProvider: ((String) -> URL?)? = nil
    ) throws -> URL {
        let fileManager = FileManager.default
        let resolvedContainer: URL? = if let containerURLProvider {
            containerURLProvider(appGroupId)
        } else if !appGroupId.isEmpty {
            fileManager.containerURL(forSecurityApplicationGroupIdentifier: appGroupId)
        } else {
            nil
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

    static func sharedDatabaseURL(fileName: String = defaultDatabaseFileName) -> URL {
        if let url = try? resolveSharedDatabaseURL(fileName: fileName, requireAppGroup: false) {
            return url
        }
        return FileManager.default.temporaryDirectory.appendingPathComponent(fileName)
    }
}
