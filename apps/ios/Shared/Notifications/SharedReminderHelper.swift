import Foundation
@preconcurrency import UserNotifications

nonisolated enum SharedReminderHelper {
    static let identifierPrefix = "yunle-todo-reminder-"
    static let categoryIdentifier = "TODO_REMINDER"
    static let completeActionIdentifier = "COMPLETE_TASK"
    static let snoozeActionIdentifier = "SNOOZE_15M"
    static let maxScheduledReminders = 60

    static func reminderIdentifier(forTaskId id: String) -> String {
        "\(identifierPrefix)\(id.lowercased())"
    }

    static func registerNotificationCategories() {
        let completeAction = UNNotificationAction(
            identifier: completeActionIdentifier,
            title: "标记完成",
            options: []
        )
        let snoozeAction = UNNotificationAction(
            identifier: snoozeActionIdentifier,
            title: "推迟 15 分钟",
            options: []
        )
        let category = UNNotificationCategory(
            identifier: categoryIdentifier,
            actions: [completeAction, snoozeAction],
            intentIdentifiers: [],
            options: []
        )
        UNUserNotificationCenter.current().setNotificationCategories([category])
    }

    static func isNotificationAuthorized(_ status: UNAuthorizationStatus) -> Bool {
        #if os(iOS)
        status == .authorized || status == .provisional || status == .ephemeral
        #else
        status == .authorized || status == .provisional
        #endif
    }

    static func makeRequest(
        for task: TodoTaskItem,
        fireDate: Date,
        uid: String = TodoConfig.readSharedActiveUid()
    ) -> UNNotificationRequest {
        let cal = TodoDateUtils.gregorianCalendar()
        let content = UNMutableNotificationContent()
        content.title = "云待办提醒"
        content.body = task.value.title
        content.sound = .default
        content.categoryIdentifier = categoryIdentifier
        content.userInfo = [
            "taskId": task.id,
            "uid": uid,
        ]

        let comps = cal.dateComponents([.year, .month, .day, .hour, .minute, .second], from: fireDate)
        let trigger = UNCalendarNotificationTrigger(dateMatching: comps, repeats: false)
        return UNNotificationRequest(
            identifier: reminderIdentifier(forTaskId: task.id),
            content: content,
            trigger: trigger
        )
    }

    static func applyCompletionTransition(
        _ result: RecurringCompletionResult,
        parentId: String,
        uid: String = TodoConfig.readSharedActiveUid(),
        now: Date = Date()
    ) async {
        let center = UNUserNotificationCenter.current()
        if let parentRaw = result.updatedParent.valueJson,
           let parentValue = TodoJson.parseTaskValue(parentRaw)
        {
            let parentTask = TodoTaskItem(
                id: result.updatedParent.id,
                version: result.updatedParent.version,
                value: parentValue,
                updatedAt: result.updatedParent.updatedAt
            )
            await syncSingleTaskReminder(parentTask, uid: uid, center: center, now: now)
        } else {
            center.removePendingNotificationRequests(withIdentifiers: [reminderIdentifier(forTaskId: parentId)])
        }

        if let successor = result.spawnedSuccessor,
           let childRaw = successor.valueJson,
           let childValue = TodoJson.parseTaskValue(childRaw)
        {
            let childTask = TodoTaskItem(
                id: successor.id,
                version: successor.version,
                value: childValue,
                updatedAt: successor.updatedAt
            )
            await syncSingleTaskReminder(childTask, uid: uid, center: center, now: now)
        }
    }

    private static func syncSingleTaskReminder(
        _ task: TodoTaskItem,
        uid: String,
        center: UNUserNotificationCenter,
        now: Date
    ) async {
        let identifier = reminderIdentifier(forTaskId: task.id)
        center.removePendingNotificationRequests(withIdentifiers: [identifier])
        guard !task.value.isCompleted,
              task.value.isReminderOn,
              let fireDate = TodoDateUtils.parseLocalDateTime(task.value.reminderDateTime),
              fireDate > now
        else {
            return
        }
        let settings = await center.notificationSettings()
        guard isNotificationAuthorized(settings.authorizationStatus) else {
            return
        }
        let pending = await center.pendingNotificationRequests()
        guard TodoConfig.readSharedActiveUidStrict() == uid else {
            return
        }
        let activeCount = pending.filter { $0.identifier.hasPrefix(identifierPrefix) }.count
        guard activeCount < maxScheduledReminders else { return }
        let request = makeRequest(for: task, fireDate: fireDate, uid: uid)
        try? await center.add(request)
    }
}
