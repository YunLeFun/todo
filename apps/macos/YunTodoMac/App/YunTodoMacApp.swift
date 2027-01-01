import AppKit
import Darwin
import OSLog
import SwiftUI

private let macTerminationLogger = Logger(subsystem: "fun.yunle.todo", category: "auth-shutdown")

@MainActor
final class MacTerminationCoordinator {
    private let timeout: Duration
    private let prepare: @MainActor () -> Void
    private let beginTermination: @Sendable () -> TerminationRefreshCapture
    private let drain: @Sendable (TerminationRefreshCapture, Duration) async -> AuthShutdownDrainOutcome
    private var terminationInProgress = false
    private var hasReplied = false

    init(
        timeout: Duration = .seconds(12),
        prepare: @escaping @MainActor () -> Void,
        beginTermination: @escaping @Sendable () -> TerminationRefreshCapture,
        drain: @escaping @Sendable (TerminationRefreshCapture, Duration) async -> AuthShutdownDrainOutcome
    ) {
        self.timeout = timeout
        self.prepare = prepare
        self.beginTermination = beginTermination
        self.drain = drain
    }

    func handleTerminate(reply: @escaping @MainActor (Bool) -> Void) -> NSApplication.TerminateReply {
        if terminationInProgress {
            return .terminateLater
        }
        prepare()
        let capture = beginTermination()
        guard capture.hasWork else {
            return .terminateNow
        }
        terminationInProgress = true
        let startedAt = ContinuousClock.now
        let drainFn = drain
        let deadline = timeout
        Task.detached(priority: .userInitiated) { [weak self] in
            let outcome = await drainFn(capture, deadline)
            let elapsed = ContinuousClock.now - startedAt
            let elapsedMs = Int(elapsed.components.seconds * 1000) + Int(elapsed.components.attoseconds / 1_000_000_000_000_000)
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    macTerminationLogger.info("Auth refresh shutdown drain finished: outcome=\(String(describing: outcome), privacy: .public) elapsedMs=\(elapsedMs)")
                    guard let self else {
                        reply(true)
                        return
                    }
                    guard !self.hasReplied else { return }
                    self.hasReplied = true
                    reply(true)
                }
            }
        }
        return .terminateLater
    }
}

@MainActor
final class YunTodoMacAppDelegate: NSObject, NSApplicationDelegate {
    private var _container: TodoAppContainer?

    var container: TodoAppContainer {
        if let _container {
            return _container
        }
        let created = TodoAppContainer()
        _container = created
        return created
    }

    private lazy var terminationCoordinator: MacTerminationCoordinator = {
        let appContainer = container
        let authManager = appContainer.authManager
        return MacTerminationCoordinator(
            prepare: {
                appContainer.prepareForTermination()
            },
            beginTermination: {
                authManager.beginTermination()
            },
            drain: { capture, timeout in
                await authManager.drainAfterTerminationCapture(capture, timeout: timeout)
            }
        )
    }()

    func applicationDidBecomeActive(_ notification: Notification) {
        container.onBecomeActive()
    }

    func applicationWillResignActive(_ notification: Notification) {
        container.onWillResignActive()
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        terminationCoordinator.handleTerminate { shouldTerminate in
            sender.reply(toApplicationShouldTerminate: shouldTerminate)
        }
    }
}

extension FocusedValues {
    @Entry var macFocusSearch: (() -> Void)?
    @Entry var macFocusQuickAdd: (() -> Void)?
    @Entry var macCreateNewList: (() -> Void)?
    @Entry var macSyncNow: (() -> Void)?
    @Entry var macToggleInspector: (() -> Void)?
    @Entry var macJoinSharedList: (() -> Void)?
    @Entry var macSelectFilter: ((TodoFilter) -> Void)?
}

// Both installation directories share one sandbox and one rotating Keychain session.
// Keep the descriptor open for the lifetime of the process, including termination drain.
nonisolated final class MacSessionOwner {
    private let descriptor: Int32

    init?(file: URL) throws {
        let fd = open(file.path, O_CREAT | O_RDWR | O_EXLOCK | O_NONBLOCK | O_CLOEXEC | O_NOFOLLOW, 0o600)
        guard fd >= 0 else {
            let code = errno
            if code == EWOULDBLOCK { return nil }
            throw POSIXError(POSIXErrorCode(rawValue: code) ?? .EIO)
        }
        descriptor = fd
    }

    deinit { close(descriptor) }
}

@main
struct YunTodoMacApp: App {
    @NSApplicationDelegateAdaptor(YunTodoMacAppDelegate.self) private var appDelegate
    @State private var settingsNavigation = MacSettingsNavigation()
    @Environment(\.openWindow) private var openWindow

    private static let sessionOwner: MacSessionOwner? = {
        guard !TodoConfig.isRunningUnderXCTest, let id = Bundle.main.bundleIdentifier else { return nil }
        do {
            let directory = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
            if let owner = try MacSessionOwner(file: directory.appendingPathComponent(id + ".lock")) {
                return owner
            }
            let other = NSRunningApplication.runningApplications(withBundleIdentifier: id)
                .first { $0.processIdentifier != ProcessInfo.processInfo.processIdentifier }
            other?.activate(options: [.activateAllWindows])
            exit(EXIT_SUCCESS)
        } catch {
            macTerminationLogger.error("Unable to acquire the session lock")
            return nil
        }
    }()

    init() {
        _ = Self.sessionOwner
    }

    var body: some Scene {
        let container = appDelegate.container
        Window("云待办", id: "main") {
            MacTodoRootView(container: container)
                .environment(settingsNavigation)
                .frame(minWidth: 820, minHeight: 540)
                .completionFireworksHost()
                .handlesExternalEvents(preferring: Set(["*"]), allowing: Set(["*"]))
                .onOpenURL { url in
                    container.handleIncomingURL(url)
                }
                .task {
                    TodoFeedbackEngine.shared.prepare()
                }
        }
        .defaultSize(width: 1120, height: 740)
        .handlesExternalEvents(matching: Set(["*"]))
        .commands {
            CommandGroup(replacing: .newItem) {
                Button("新建待办") {
                    focusQuickAddOrOpenWindow()
                }
                .keyboardShortcut("n", modifiers: [.command])

                Button("新建清单") {
                    createNewListAction?()
                }
                .keyboardShortcut("n", modifiers: [.command, .shift])
                .disabled(createNewListAction == nil)
            }

            CommandGroup(after: .pasteboard) {
                Button("搜索待办") { focusSearchAction?() }
                    .keyboardShortcut("f")
                    .disabled(focusSearchAction == nil)
            }

            CommandGroup(after: .sidebar) {
                Button("切换详情栏") {
                    toggleInspectorAction?()
                }
                .keyboardShortcut("i", modifiers: [.command, .option])
                .disabled(toggleInspectorAction == nil)

                Divider()

                Button("立即同步") {
                    syncNowAction?()
                }
                .keyboardShortcut("r", modifiers: [.command])
                .disabled(syncNowAction == nil)

                Button("通过链接加入共享清单…") {
                    joinSharedListAction?()
                }
                .keyboardShortcut("j", modifiers: [.command, .shift])
                .disabled(joinSharedListAction == nil)
            }

            CommandMenu("视图") {
                Button("我的一天") { selectFilterAction?(.today) }
                    .keyboardShortcut("1", modifiers: [.command])
                Button("重要") { selectFilterAction?(.important) }
                    .keyboardShortcut("2", modifiers: [.command])
                Button("计划内") { selectFilterAction?(.planned) }
                    .keyboardShortcut("3", modifiers: [.command])
                Button("全部") { selectFilterAction?(.all) }
                    .keyboardShortcut("4", modifiers: [.command])
                Button("收集箱") { selectFilterAction?(.inbox) }
                    .keyboardShortcut("5", modifiers: [.command])
            }
        }

        Settings {
            MacAccountSettingsView(container: appDelegate.container, navigation: settingsNavigation)
        }
        .windowResizability(.contentSize)
    }

    @FocusedValue(\.macFocusSearch) private var focusSearchAction
    @FocusedValue(\.macFocusQuickAdd) private var focusQuickAddAction
    @FocusedValue(\.macCreateNewList) private var createNewListAction
    @FocusedValue(\.macSyncNow) private var syncNowAction
    @FocusedValue(\.macToggleInspector) private var toggleInspectorAction
    @FocusedValue(\.macJoinSharedList) private var joinSharedListAction
    @FocusedValue(\.macSelectFilter) private var selectFilterAction

    private func focusQuickAddOrOpenWindow() {
        if let focusQuickAddAction {
            focusQuickAddAction()
        } else {
            openWindow(id: "main")
        }
    }
}
