import Foundation
@preconcurrency import UserNotifications

@MainActor
final class TodoNotificationScheduler: NSObject, UNUserNotificationCenterDelegate {
    var onOpenTask: ((String) -> Void)?
    var onCompleteTask: (@MainActor (_ taskId: String, _ uid: String?) async -> Void)?
    var onSnoozeTask: (@MainActor (_ taskId: String, _ reminderId: String, _ uid: String?) async -> Void)?
    var activeUidProvider: (() -> String)?

    private struct ReconcileRequest {
        let generation: UInt64
        let uid: String
        let tasks: [TodoTaskItem]
        let now: Date
    }

    private var generation: UInt64 = 0
    private var latestRequest: ReconcileRequest?
    private var isProcessing = false

    func configure() {
        UNUserNotificationCenter.current().delegate = self
        SharedReminderHelper.registerNotificationCategories()
    }

    func requestAuthorizationIfNeeded() async -> Bool {
        let center = UNUserNotificationCenter.current()
        let settings = await center.notificationSettings()
        switch settings.authorizationStatus {
        #if os(iOS)
        case .authorized, .provisional, .ephemeral:
            return true
        #else
        case .authorized, .provisional:
            return true
        #endif
        case .notDetermined:
            return (try? await center.requestAuthorization(options: [.alert, .sound, .badge])) ?? false
        case .denied:
            return false
        @unknown default:
            return false
        }
    }

    func invalidatePendingPasses() {
        generation &+= 1
        latestRequest = nil
    }

    func reconcileReminders(for tasks: [TodoTaskItem], uid: String? = nil, now: Date = Date()) async {
        let resolvedUid = uid ?? activeUidProvider?() ?? TodoConfig.localUid
        generation &+= 1
        latestRequest = ReconcileRequest(
            generation: generation,
            uid: resolvedUid,
            tasks: tasks,
            now: now
        )
        guard !isProcessing else { return }
        isProcessing = true
        defer { isProcessing = false }

        while let request = latestRequest {
            latestRequest = nil
            await executeReconcile(request)
        }
    }

    private func isStillValid(_ request: ReconcileRequest) -> Bool {
        guard request.generation == generation else { return false }
        if let currentUid = activeUidProvider?(), currentUid != request.uid {
            return false
        }
        return true
    }

    private func executeReconcile(_ request: ReconcileRequest) async {
        let center = UNUserNotificationCenter.current()
        let pending = await center.pendingNotificationRequests()
        let settings = await center.notificationSettings()
        guard isStillValid(request) else { return }

        let existingById: [String: UNNotificationRequest] = Dictionary(
            pending
                .filter { $0.identifier.hasPrefix(SharedReminderHelper.identifierPrefix) }
                .map { ($0.identifier, $0) },
            uniquingKeysWith: { first, _ in first }
        )

        guard SharedReminderHelper.isNotificationAuthorized(settings.authorizationStatus) else {
            let ids = Array(existingById.keys)
            if !ids.isEmpty {
                center.removePendingNotificationRequests(withIdentifiers: ids)
            }
            return
        }

        let upcoming: [(task: TodoTaskItem, reminderId: String, date: Date)] = request.tasks.flatMap { task -> [(task: TodoTaskItem, reminderId: String, date: Date)] in
            guard !task.value.isCompleted else { return [] }
            return task.value.effectiveReminders.compactMap { entry in
                guard let fireDate = TodoDateUtils.parseLocalDateTime(entry.asDateTime),
                      fireDate > request.now
                else {
                    return nil
                }
                return (task: task, reminderId: entry.id, date: fireDate)
            }
        }
        .sorted { $0.date < $1.date }

        var desiredRequests: [(id: String, request: UNNotificationRequest)] = []
        var desiredIds = Set<String>()
        for entry in upcoming.prefix(SharedReminderHelper.maxScheduledReminders) {
            let req = SharedReminderHelper.makeRequest(
                for: entry.task,
                fireDate: entry.date,
                reminderId: entry.reminderId,
                uid: request.uid
            )
            desiredRequests.append((req.identifier, req))
            desiredIds.insert(req.identifier)
        }

        var idsToRemove: [String] = []
        var requestsToAdd: [UNNotificationRequest] = []
        for (existingId, _) in existingById {
            if !desiredIds.contains(existingId) {
                idsToRemove.append(existingId)
            }
        }
        for (id, desiredReq) in desiredRequests {
            if let existingReq = existingById[id], requestsMatch(existingReq, desiredReq) {
                continue
            }
            if existingById[id] != nil {
                idsToRemove.append(id)
            }
            requestsToAdd.append(desiredReq)
        }

        let delivered = await center.deliveredNotifications()
        let tasksById = Dictionary(request.tasks.map { ($0.id.lowercased(), $0) }, uniquingKeysWith: { _, latest in latest })
        let deliveredToClear: [String] = delivered.compactMap { notif in
            let id = notif.request.identifier
            guard id.hasPrefix(SharedReminderHelper.identifierPrefix) else { return nil }
            guard let taskId = (notif.request.content.userInfo["taskId"] as? String)?.lowercased(),
                  let task = tasksById[taskId]
            else {
                return id
            }
            if task.value.isCompleted || !task.value.hasActiveReminder {
                return id
            }
            return nil
        }

        let activeDueOrOverdueCount = request.tasks.count { task in
            !task.value.isCompleted && TodoDateUtils.isDueTodayOrOverdue(task.value.dueDateKey, today: request.now)
        }

        guard isStillValid(request) else { return }
        if !idsToRemove.isEmpty {
            center.removePendingNotificationRequests(withIdentifiers: idsToRemove)
        }
        if !deliveredToClear.isEmpty {
            center.removeDeliveredNotifications(withIdentifiers: deliveredToClear)
        }
        for req in requestsToAdd {
            guard isStillValid(request) else { return }
            try? await center.add(req)
        }
        try? await center.setBadgeCount(activeDueOrOverdueCount)
    }

    private func requestsMatch(_ existing: UNNotificationRequest, _ desired: UNNotificationRequest) -> Bool {
        guard existing.content.title == desired.content.title,
              existing.content.body == desired.content.body,
              existing.content.categoryIdentifier == desired.content.categoryIdentifier,
              (existing.content.userInfo["uid"] as? String) == (desired.content.userInfo["uid"] as? String),
              (existing.content.userInfo["reminderId"] as? String) == (desired.content.userInfo["reminderId"] as? String),
              let existingTrigger = existing.trigger as? UNCalendarNotificationTrigger,
              let desiredTrigger = desired.trigger as? UNCalendarNotificationTrigger
        else {
            return false
        }
        return existingTrigger.dateComponents == desiredTrigger.dateComponents
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        [.banner, .sound]
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse
    ) async {
        let userInfo = response.notification.request.content.userInfo
        guard let taskId = userInfo["taskId"] as? String, !taskId.isEmpty else { return }
        let normalizedId = taskId.lowercased()
        let rawReminderId = (userInfo["reminderId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let reminderId = (rawReminderId?.isEmpty == false) ? rawReminderId! : TodoReminderEntry.primaryId
        let uid = userInfo["uid"] as? String
        let actionId = response.actionIdentifier

        await handleNotificationAction(actionId: actionId, taskId: normalizedId, reminderId: reminderId, uid: uid)
    }

    private func handleNotificationAction(actionId: String, taskId: String, reminderId: String, uid: String?) async {
        if let uid, let activeUid = activeUidProvider?(), uid != activeUid {
            return
        }
        switch actionId {
        case SharedReminderHelper.completeActionIdentifier:
            await onCompleteTask?(taskId, uid)
        case SharedReminderHelper.snoozeActionIdentifier:
            await onSnoozeTask?(taskId, reminderId, uid)
        case UNNotificationDefaultActionIdentifier:
            onOpenTask?(taskId)
        default:
            break
        }
    }
}
