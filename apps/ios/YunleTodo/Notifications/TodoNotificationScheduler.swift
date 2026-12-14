import Foundation
@preconcurrency import UserNotifications

@MainActor
final class TodoNotificationScheduler: NSObject, UNUserNotificationCenterDelegate {
    var onOpenTask: ((String) -> Void)?
    var onCompleteTask: (@MainActor (_ taskId: String, _ uid: String?) async -> Void)?
    var onSnoozeTask: (@MainActor (_ taskId: String, _ uid: String?) async -> Void)?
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

        let upcoming: [(task: TodoTaskItem, date: Date)] = request.tasks.compactMap { task in
            guard !task.value.isCompleted,
                  task.value.isReminderOn,
                  let fireDate = TodoDateUtils.parseLocalDateTime(task.value.reminderDateTime),
                  fireDate > request.now
            else {
                return nil
            }
            return (task, fireDate)
        }
        .sorted { $0.date < $1.date }

        var desiredRequests: [(id: String, request: UNNotificationRequest)] = []
        var desiredIds = Set<String>()
        for entry in upcoming.prefix(SharedReminderHelper.maxScheduledReminders) {
            let req = SharedReminderHelper.makeRequest(for: entry.task, fireDate: entry.date, uid: request.uid)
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

        let deliveredToClear: [String] = request.tasks.compactMap { task in
            if task.value.isCompleted || !task.value.isReminderOn {
                return SharedReminderHelper.reminderIdentifier(forTaskId: task.id)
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
        let uid = userInfo["uid"] as? String
        let actionId = response.actionIdentifier

        await handleNotificationAction(actionId: actionId, taskId: normalizedId, uid: uid)
    }

    private func handleNotificationAction(actionId: String, taskId: String, uid: String?) async {
        if let uid, let activeUid = activeUidProvider?(), uid != activeUid {
            return
        }
        switch actionId {
        case SharedReminderHelper.completeActionIdentifier:
            await onCompleteTask?(taskId, uid)
        case SharedReminderHelper.snoozeActionIdentifier:
            await onSnoozeTask?(taskId, uid)
        case UNNotificationDefaultActionIdentifier:
            onOpenTask?(taskId)
        default:
            break
        }
    }
}
