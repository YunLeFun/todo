import Foundation
@preconcurrency import UserNotifications

nonisolated enum SharedReminderHelper {
    static let identifierPrefix = "yunle-todo-reminder-"
    static let maxScheduledReminders = 60

    static func reminderIdentifier(forTaskId id: String) -> String {
        "\(identifierPrefix)\(id.lowercased())"
    }

    static func isNotificationAuthorized(_ status: UNAuthorizationStatus) -> Bool {
        status == .authorized || status == .provisional || status == .ephemeral
    }

    static func makeRequest(for task: TodoTaskItem, fireDate: Date) -> UNNotificationRequest {
        let cal = TodoDateUtils.gregorianCalendar()
        let content = UNMutableNotificationContent()
        content.title = "云乐坊待办提醒"
        content.body = task.value.title
        content.sound = .default
        content.userInfo = ["taskId": task.id]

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
            await syncSingleTaskReminder(parentTask, center: center, now: now)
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
            await syncSingleTaskReminder(childTask, center: center, now: now)
        }
    }

    private static func syncSingleTaskReminder(
        _ task: TodoTaskItem,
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
        let activeCount = pending.filter { $0.identifier.hasPrefix(identifierPrefix) }.count
        guard activeCount < maxScheduledReminders else { return }
        let request = makeRequest(for: task, fireDate: fireDate)
        try? await center.add(request)
    }
}
