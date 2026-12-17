import BackgroundTasks
import Foundation

@MainActor
protocol BackgroundSyncScheduling: AnyObject {
    func isRegistered(identifier: String) -> Bool

    @discardableResult
    func register(
        identifier: String,
        launchHandler: @escaping @MainActor (BGTask) -> Void
    ) -> Bool

    func submit(request: BGTaskRequest) throws
    func cancel(identifier: String)
}

@MainActor
final class SystemBackgroundSyncScheduler: BackgroundSyncScheduling {
    static let shared = SystemBackgroundSyncScheduler()

    private var registeredIdentifiers: Set<String> = []
    private var launchHandlers: [String: @MainActor (BGTask) -> Void] = [:]

    private init() {}

    func isRegistered(identifier: String) -> Bool {
        registeredIdentifiers.contains(identifier)
    }

    @discardableResult
    func register(
        identifier: String,
        launchHandler: @escaping @MainActor (BGTask) -> Void
    ) -> Bool {
        launchHandlers[identifier] = launchHandler
        if registeredIdentifiers.contains(identifier) {
            return true
        }
        // Pass `.main` explicitly so `MainActor.assumeIsolated` executes on the main queue.
        let registered = BGTaskScheduler.shared.register(
            forTaskWithIdentifier: identifier,
            using: .main
        ) { @Sendable task in
            nonisolated(unsafe) let isolatedTask = task
            MainActor.assumeIsolated {
                if let handler = SystemBackgroundSyncScheduler.shared.launchHandlers[identifier] {
                    handler(isolatedTask)
                } else {
                    isolatedTask.setTaskCompleted(success: false)
                }
            }
        }
        if registered {
            registeredIdentifiers.insert(identifier)
        }
        return registered
    }

    func submit(request: BGTaskRequest) throws {
        guard isRegistered(identifier: request.identifier) else { return }
        try BGTaskScheduler.shared.submit(request)
    }

    func cancel(identifier: String) {
        guard isRegistered(identifier: identifier) else { return }
        BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: identifier)
    }
}
