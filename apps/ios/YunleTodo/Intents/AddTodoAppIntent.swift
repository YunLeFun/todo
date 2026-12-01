import AppIntents
import Foundation
#if canImport(WidgetKit)
import WidgetKit
#endif

struct AddTodoIntent: AppIntent {
    static let title: LocalizedStringResource = "添加待办"
    static let description = IntentDescription("快速将一条待办保存到云乐坊待办。")
    static let openAppWhenRun: Bool = false

    @Parameter(title: "标题", requestValueDialog: "想记下什么待办？")
    var title: String

    @Parameter(title: "设为今天", default: true)
    var dueToday: Bool

    @Parameter(title: "标为重要", default: false)
    var important: Bool

    init() {}

    init(title: String, dueToday: Bool = true, important: Bool = false) {
        self.title = title
        self.dueToday = dueToday
        self.important = important
    }

    func perform() async throws -> some IntentResult & ProvidesDialog {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return .result(dialog: "待办标题不能为空。")
        }
        guard trimmed.unicodeScalars.count <= TodoRepository.maxTitleLength else {
            return .result(dialog: "待办标题不能超过 \(TodoRepository.maxTitleLength) 个字符。")
        }

        guard let uid = TodoConfig.readSharedActiveUidStrict() else {
            return .result(dialog: "账号状态暂未就绪，请先打开云乐坊待办确认登录状态。")
        }
        let localOnly = (uid == TodoConfig.localUid)
        let today = Date()
        let dueKey = dueToday ? TodoDateUtils.todayKey(today: today) : nil
        let myDayKey = dueToday ? TodoDateUtils.todayKey(today: today) : nil
        let valueJson = TodoJson.buildNewTaskJson(
            title: trimmed,
            listId: nil,
            importance: important ? .high : .normal,
            dueDateKey: dueKey,
            noteText: nil,
            myDayDate: myDayKey
        )
        guard TodoJson.fitsMutationPayloadLimit(valueJson) else {
            return .result(dialog: "待办内容过长，无法保存。")
        }

        do {
            let store = try SqliteTodoLocalStore.openShared()
            let now = Date()
            let id = UUID().uuidString.lowercased()
            let saved = try store.mutateRecordAndEnqueue(
                uid: uid,
                id: id,
                kind: .task,
                localOnly: localOnly,
                createdAt: TodoDateUtils.currentEpochMillis(from: now),
                nowIso: TodoDateUtils.iso8601NowString(from: now)
            ) { _ in
                .apply(valueJson: valueJson)
            }
            guard saved != nil else {
                return .result(dialog: "保存待办失败，请打开应用重试。")
            }
        } catch {
            return .result(dialog: "本地数据库暂时不可用，无法保存待办。")
        }

        TodoConfig.postExternalStoreChangeNotification()
        #if canImport(WidgetKit)
        WidgetCenter.shared.reloadAllTimelines()
        #endif

        return .result(dialog: "已记下「\(trimmed)」")
    }
}

struct TodoAppShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: AddTodoIntent(),
            phrases: [
                "用\(.applicationName)记一条待办",
                "在\(.applicationName)添加待办",
            ],
            shortTitle: "添加待办",
            systemImageName: "checkmark.circle.badge.plus"
        )
    }
}
