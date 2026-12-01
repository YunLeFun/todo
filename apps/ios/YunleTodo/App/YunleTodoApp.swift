import SwiftUI

@main
struct YunleTodoApp: App {
    @State private var container = TodoAppContainer()
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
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
