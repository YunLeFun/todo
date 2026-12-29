import AppIntents
import Foundation
#if canImport(WidgetKit)
import WidgetKit
#endif

/// Extension-safe AppIntent used by interactive WidgetKit checkboxes to idempotently mark a task completed.
struct ToggleTaskWidgetIntent: AppIntent {
    static let title: LocalizedStringResource = "完成待办"
    static let description = IntentDescription("直接在小组件中将待办标记为已完成。")

    @Parameter(title: "待办 ID")
    var taskId: String

    @Parameter(title: "所属分区 UID")
    var expectedUid: String

    @Parameter(title: "目标状态")
    var targetCompleted: Bool

    init() {
        self.taskId = ""
        self.expectedUid = TodoConfig.localUid
        self.targetCompleted = true
    }

    init(taskId: String, expectedUid: String = TodoConfig.localUid, targetCompleted: Bool = true) {
        self.taskId = taskId
        self.expectedUid = expectedUid
        self.targetCompleted = targetCompleted
    }

    func perform() async throws -> some IntentResult {
        try await execute()
        return .result()
    }

    @discardableResult
    func execute(databaseURL: URL? = nil, now: Date = Date(), updateNotifications: Bool = true) async throws -> RecurringCompletionResult? {
        let normalizedId = taskId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !normalizedId.isEmpty else { return nil }

        guard let activeUid = TodoConfig.readSharedActiveUidStrict() else {
            #if canImport(WidgetKit)
            WidgetCenter.shared.reloadAllTimelines()
            #endif
            return nil
        }
        let targetUid = expectedUid.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !targetUid.isEmpty, targetUid == activeUid else {
            // Partition switched since timeline render; refresh widget instead of mutating wrong account.
            #if canImport(WidgetKit)
            WidgetCenter.shared.reloadAllTimelines()
            #endif
            return nil
        }

        let resolvedURL: URL
        if let databaseURL {
            resolvedURL = databaseURL
        } else {
            resolvedURL = try TodoConfig.resolveSharedDatabaseURL(requireAppGroup: !TodoConfig.isRunningUnderXCTest)
        }
        let store = try SqliteTodoLocalStore(databaseURL: resolvedURL)
        let localOnly = (targetUid == TodoConfig.localUid)
        let nowMs = TodoDateUtils.currentEpochMillis(from: now)
        let nowIso = TodoDateUtils.iso8601NowString(from: now)
        let targetStatus: TodoStatus = targetCompleted ? .completed : .notStarted

        let result = try store.applyTaskCompletionTransition(
            uid: targetUid,
            taskId: normalizedId,
            localOnly: localOnly,
            targetStatus: targetStatus,
            createdAt: nowMs,
            nowIso: nowIso,
            today: now
        )

        #if TODO_FEEDBACK || TODO_WIDGET
        if result?.newlyCompleted == true, TodoConfig.readSharedActiveUidStrict() == targetUid {
            await MainActor.run { TodoFeedbackEngine.shared.playCompletionSound() }
        }
        #endif

        if updateNotifications, let result {
            await SharedReminderHelper.applyCompletionTransition(
                result,
                parentId: normalizedId,
                uid: targetUid,
                now: now
            )
        }

        if result != nil {
            TodoConfig.postExternalStoreChangeNotification()
        }

        #if canImport(WidgetKit)
        WidgetCenter.shared.reloadAllTimelines()
        #endif
        return result
    }
}
