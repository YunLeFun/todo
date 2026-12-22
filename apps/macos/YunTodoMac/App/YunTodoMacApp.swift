import AppKit
import SwiftUI

extension FocusedValues {
    @Entry var macFocusSearch: (() -> Void)?
    @Entry var macFocusQuickAdd: (() -> Void)?
    @Entry var macCreateNewList: (() -> Void)?
    @Entry var macSyncNow: (() -> Void)?
    @Entry var macToggleInspector: (() -> Void)?
    @Entry var macJoinSharedList: (() -> Void)?
    @Entry var macSelectFilter: ((TodoFilter) -> Void)?
}

@main
struct YunTodoMacApp: App {
    @State private var container = TodoAppContainer()
    @State private var settingsNavigation = MacSettingsNavigation()
    @Environment(\.openWindow) private var openWindow

    var body: some Scene {
        Window("云待办", id: "main") {
            MacTodoRootView(container: container)
                .environment(settingsNavigation)
                .frame(minWidth: 820, minHeight: 540)
                .completionFireworksHost()
                .handlesExternalEvents(preferring: Set(["*"]), allowing: Set(["*"]))
                .onOpenURL { url in
                    container.handleIncomingURL(url)
                }
                .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
                    container.onBecomeActive()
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
            MacAccountSettingsView(container: container, navigation: settingsNavigation)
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
