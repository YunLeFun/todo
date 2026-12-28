import Foundation
@preconcurrency import UserNotifications

nonisolated enum SharedReminderHelper {
    static let identifierPrefix = "yunle-todo-reminder-"
    static let categoryIdentifier = "TODO_REMINDER"
    static let completeActionIdentifier = "COMPLETE_TASK"
    static let snoozeActionIdentifier = "SNOOZE_15M"
    static let maxScheduledReminders = 60

    static func reminderIdentifier(forTaskId id: String, reminderId: String = TodoReminderEntry.primaryId) -> String {
        let base = "\(identifierPrefix)\(id.lowercased())"
        let trimmed = reminderId.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty || trimmed.lowercased() == TodoReminderEntry.primaryId {
            return base
        }
        return "\(base)-\(trimmed)"
    }

    static func identifierMatchesTask(_ identifier: String, taskId: String) -> Bool {
        let base = "\(identifierPrefix)\(taskId.lowercased())"
        return identifier == base || identifier.hasPrefix("\(base)-")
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
        reminderId: String = TodoReminderEntry.primaryId,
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
            "reminderId": reminderId,
            "uid": uid,
        ]

        let comps = cal.dateComponents([.year, .month, .day, .hour, .minute, .second], from: fireDate)
        let trigger = UNCalendarNotificationTrigger(dateMatching: comps, repeats: false)
        return UNNotificationRequest(
            identifier: reminderIdentifier(forTaskId: task.id, reminderId: reminderId),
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
            await syncTaskReminders(parentTask, uid: uid, center: center, now: now)
        } else {
            let pending = await center.pendingNotificationRequests()
            let ids = pending.map(\.identifier).filter { identifierMatchesTask($0, taskId: parentId) }
            if !ids.isEmpty {
                center.removePendingNotificationRequests(withIdentifiers: ids)
            }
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
            await syncTaskReminders(childTask, uid: uid, center: center, now: now)
        }
    }

    private static func syncTaskReminders(
        _ task: TodoTaskItem,
        uid: String,
        center: UNUserNotificationCenter,
        now: Date
    ) async {
        let pendingBefore = await center.pendingNotificationRequests()
        let oldIds = pendingBefore.map(\.identifier).filter { identifierMatchesTask($0, taskId: task.id) }
        if !oldIds.isEmpty {
            center.removePendingNotificationRequests(withIdentifiers: oldIds)
        }
        guard !task.value.isCompleted else { return }
        let futureReminders: [(id: String, date: Date)] = task.value.effectiveReminders.compactMap { entry in
            guard let fireDate = TodoDateUtils.parseLocalDateTime(entry.asDateTime), fireDate > now else {
                return nil
            }
            return (entry.id, fireDate)
        }.sorted { $0.date < $1.date }
        guard !futureReminders.isEmpty else { return }

        let settings = await center.notificationSettings()
        guard isNotificationAuthorized(settings.authorizationStatus) else { return }
        let pending = await center.pendingNotificationRequests()
        guard TodoConfig.readSharedActiveUidStrict() == uid else { return }
        var activeCount = pending.filter { $0.identifier.hasPrefix(identifierPrefix) }.count
        for rem in futureReminders {
            guard activeCount < maxScheduledReminders else { break }
            let request = makeRequest(for: task, fireDate: rem.date, reminderId: rem.id, uid: uid)
            try? await center.add(request)
            activeCount += 1
        }
    }
}
