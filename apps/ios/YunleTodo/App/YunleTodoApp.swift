import BackgroundTasks
import YunleFeedback
import SwiftUI
import UIKit

@MainActor
final class YunleTodoAppDelegate: NSObject, UIApplicationDelegate {
    private var _container: TodoAppContainer?

    var container: TodoAppContainer {
        if let _container {
            return _container
        }
        let created = TodoAppContainer()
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
struct YunleTodoApp: App {
    @UIApplicationDelegateAdaptor(YunleTodoAppDelegate.self) private var appDelegate
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        let container = appDelegate.container
        WindowGroup {
            TodoRootView(container: container)
                .onOpenURL { url in
                    container.handleIncomingURL(url)
                }
                .onChange(of: scenePhase) { _, newPhase in
                    switch newPhase {
                    case .active:
                        container.onBecomeActive()
                    case .background:
                        container.scheduleBackgroundSync()
                    default:
                        break
                    }
                }
        }
    }
}
