import BackgroundTasks
import YunleFeedback
import SwiftUI
import UIKit

nonisolated final class IOSBackgroundExecutionProtector: @unchecked Sendable {
    typealias BeginTask = @MainActor (_ name: String, _ expirationHandler: @escaping @Sendable () -> Void) -> UIBackgroundTaskIdentifier
    typealias EndTask = @MainActor (_ identifier: UIBackgroundTaskIdentifier) -> Void

    private final class TaskState: @unchecked Sendable {
        private let lock = NSLock()
        private var taskId: UIBackgroundTaskIdentifier = .invalid
        private var ended = false
        private let endTask: EndTask

        init(endTask: @escaping EndTask) {
            self.endTask = endTask
        }

        func assign(_ id: UIBackgroundTaskIdentifier) {
            let shouldEndImmediately: Bool = {
                lock.lock()
                defer { lock.unlock() }
                if id == .invalid {
                    ended = true
                    return false
                }
                if ended {
                    return true
                }
                taskId = id
                return false
            }()
            if shouldEndImmediately {
                endOnMain(id)
            }
        }

        func endOnce() {
            let toEnd: UIBackgroundTaskIdentifier? = {
                lock.lock()
                defer { lock.unlock() }
                guard !ended else { return nil }
                ended = true
                guard taskId != .invalid else { return nil }
                let id = taskId
                taskId = .invalid
                return id
            }()
            if let toEnd {
                endOnMain(toEnd)
            }
        }

        private func endOnMain(_ id: UIBackgroundTaskIdentifier) {
            let endTask = self.endTask
            if Thread.isMainThread {
                MainActor.assumeIsolated {
                    endTask(id)
                }
            } else {
                DispatchQueue.main.async {
                    MainActor.assumeIsolated {
                        endTask(id)
                    }
                }
            }
        }
    }

    private let beginTask: BeginTask
    private let endTask: EndTask

    init(
        beginTask: @escaping BeginTask = { name, expiration in
            UIApplication.shared.beginBackgroundTask(withName: name, expirationHandler: expiration)
        },
        endTask: @escaping EndTask = { identifier in
            UIApplication.shared.endBackgroundTask(identifier)
        }
    ) {
        self.beginTask = beginTask
        self.endTask = endTask
    }

    func makeProtector() -> BackgroundExecutionProtector {
        let beginTask = self.beginTask
        let endTask = self.endTask
        return { name in
            let state = TaskState(endTask: endTask)
            let start = {
                MainActor.assumeIsolated {
                    let id = beginTask(name) {
                        state.endOnce()
                    }
                    state.assign(id)
                }
            }
            if Thread.isMainThread {
                start()
            } else {
                DispatchQueue.main.async(execute: start)
            }
            return {
                state.endOnce()
            }
        }
    }
}

@MainActor
final class YunTodoAppDelegate: NSObject, UIApplicationDelegate {
    private let backgroundProtector = IOSBackgroundExecutionProtector()
    private var _container: TodoAppContainer?

    var container: TodoAppContainer {
        if let _container {
            return _container
        }
        let created = TodoAppContainer(backgroundExecutionProtector: backgroundProtector.makeProtector())
        _container = created
        return created
    }

    func application(
        _ application: UIApplication,
        configurationForConnecting session: UISceneSession,
        options: UIScene.ConnectionOptions
    ) -> UISceneConfiguration {
        if let shortcut = options.shortcutItem {
            container.openAddShortcut(shortcut.type)
        }
        let configuration = UISceneConfiguration(name: nil, sessionRole: session.role)
        configuration.delegateClass = TodoShortcutSceneDelegate.self
        return configuration
    }

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        if !TodoConfig.isRunningUnderXCTest {
            AutomaticIncidents.shared.start(.todo)
            SystemBackgroundSyncScheduler.shared.register(
                identifier: TodoConfig.backgroundSyncTaskIdentifier
            ) { [weak self] task in
                guard let self else {
                    task.setTaskCompleted(success: false)
                    return
                }
                self.container.handleBackgroundSyncTask(task)
            }
            TodoShortcutSceneDelegate.container = container
        }
        return true
    }
}

// SwiftUI owns the scene delegate. All windows share the app's container.
final class TodoShortcutSceneDelegate: NSObject, UIWindowSceneDelegate {
    static weak var container: TodoAppContainer?

    func windowScene(
        _ windowScene: UIWindowScene,
        performActionFor shortcutItem: UIApplicationShortcutItem,
        completionHandler: @escaping (Bool) -> Void
    ) {
        completionHandler(Self.container?.openAddShortcut(shortcutItem.type) ?? false)
    }
}

@main
struct YunTodoApp: App {
    @UIApplicationDelegateAdaptor(YunTodoAppDelegate.self) private var appDelegate
    @Environment(\.scenePhase) private var scenePhase
    @State private var lastScenePhase: ScenePhase?

    var body: some Scene {
        let container = appDelegate.container
        WindowGroup {
            TodoRootView(container: container)
                .onOpenURL { url in
                    container.handleIncomingURL(url)
                }
        }
        .onChange(of: scenePhase) { _, newPhase in
            guard lastScenePhase != newPhase else { return }
            lastScenePhase = newPhase
            switch newPhase {
            case .active:
                container.onBecomeActive()
            case .inactive:
                container.onWillResignActive()
            case .background:
                container.onEnterBackground()
            @unknown default:
                break
            }
        }
    }
}
