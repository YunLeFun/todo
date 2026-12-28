import EventKit
import SwiftUI
import YunleSupportUI

nonisolated struct CalendarEntry: Equatable, Sendable {
    let title: String
    let start: Date
    let end: Date
    let allDay: Bool

    init?(_ task: TodoTaskValue) {
        guard !task.isCompleted else { return nil }
        title = task.title
        if let firstReminder = task.effectiveReminders.first,
           let date = TodoDateUtils.parseLocalDateTime(firstReminder.asDateTime) {
            start = date
            end = date.addingTimeInterval(1800)
            allDay = false
        } else if let key = task.dueDateKey, let date = TodoDateUtils.date(fromKey: key),
                  let tomorrow = TodoDateUtils.gregorianCalendar().date(byAdding: .day, value: 1, to: date) {
            start = date
            end = tomorrow
            allDay = true
        } else {
            return nil
        }
    }
}

nonisolated enum CalendarSchedule: Codable, Equatable, Sendable {
    case day(String)
    case minute(Int)

    init(start: Date, allDay: Bool) {
        self = allDay ? .day(TodoDateUtils.dateKey(from: start))
                      : .minute(Int(floor(start.timeIntervalSince1970 / 60)))
    }
}

nonisolated struct CalendarBaseline: Codable, Equatable, Sendable {
    let title: String
    let schedule: CalendarSchedule

    init(title: String, start: Date, allDay: Bool) {
        self.title = title.trimmingCharacters(in: .whitespacesAndNewlines)
        schedule = CalendarSchedule(start: start, allDay: allDay)
    }

    init(_ entry: CalendarEntry) {
        self.init(title: entry.title, start: entry.start, allDay: entry.allDay)
    }

    func changes(task: CalendarBaseline, event: CalendarBaseline) -> CalendarEdit? {
        // Merge each field independently. A concurrent task edit wins that field.
        let rename = task.title == title && event.title != title && !event.title.isEmpty
            && event.title.unicodeScalars.count <= TodoRepository.maxTitleLength
        let sameKind: Bool = switch (schedule, event.schedule) {
        case (.day, .day), (.minute, .minute): true
        default: false
        }
        let move = sameKind && task.schedule == schedule && event.schedule != schedule
        guard rename || move else { return nil }
        return CalendarEdit(title: rename ? event.title : nil, schedule: move ? event.schedule : nil)
    }
}

nonisolated struct CalendarEdit: Sendable, Equatable {
    let title: String?
    let schedule: CalendarSchedule?

    @MainActor
    func apply(to id: String, repository: TodoRepository) -> Bool {
        var due: OptionalPatch<String?> = .unchanged
        var reminder: OptionalPatch<TodoDateTime?> = .unchanged
        switch schedule {
        case .day(let key): due = .set(key)
        case .minute(let minute):
            reminder = .set(TodoDateUtils.encodeLocalReminderDateTime(Date(timeIntervalSince1970: Double(minute) * 60)))
        case nil: break
        }
        return repository.updateTask(taskId: id, title: title, dueDateKey: due, reminderDateTime: reminder) != nil
    }
}

nonisolated struct CalendarDetachments: Codable {
    private var schedules: [String: CalendarSchedule] = [:]

    mutating func detach(_ id: String, schedule: CalendarSchedule) {
        schedules[id] = schedule
    }

    mutating func filter(_ entries: inout [String: CalendarEntry]) {
        schedules = schedules.filter { id, schedule in
            entries[id].map { CalendarBaseline($0).schedule } == schedule
        }
        for id in schedules.keys { entries[id] = nil }
    }
}

nonisolated enum CalendarSessionAction {
    case pause, sync, cleanup

    static func resolve(reauthRequired: Bool, ownsCalendar: Bool) -> Self {
        // A temporarily unresolved session is not a sign-out.
        if reauthRequired { return .pause }
        return ownsCalendar ? .sync : .cleanup
    }
}

private enum CalendarSyncError: Error { case unavailable, missingCalendar, invalidEvent }

private actor CalendarWriter {
    private nonisolated struct Link: Codable {
        var id: String
        var externalID: String?
        var baseline: CalendarBaseline
        var start: Date
    }

    private nonisolated struct State: Codable {
        var calendarID: String?
        var token = UUID().uuidString
        var links: [String: Link] = [:]
        var detached = CalendarDetachments()
    }

    private let store = EKEventStore()
    private let defaults = UserDefaults.standard

    private func lookup(_ link: Link, url: URL, calendar: EKCalendar) -> EKEvent? {
        func matches(_ event: EKEvent) -> Bool {
            event.calendar.calendarIdentifier == calendar.calendarIdentifier && event.url == url
        }
        if let event = store.event(withIdentifier: link.id), matches(event) { return event }
        if let external = link.externalID,
           let event = store.calendarItems(withExternalIdentifier: external).compactMap({ $0 as? EKEvent }).first(where: matches) {
            return event
        }
        let predicate = store.predicateForEvents(
            withStart: link.start.addingTimeInterval(-86400),
            end: link.start.addingTimeInterval(86400), calendars: [calendar]
        )
        return store.events(matching: predicate).first(where: matches)
    }

    private func canReadBack(_ event: EKEvent) -> Bool {
        guard !event.hasRecurrenceRules, !event.hasAttendees, event.organizer == nil,
              !event.isDetached, let start = event.startDate, let end = event.endDate, end > start else { return false }
        // A normal 30-minute reminder can span midnight.
        if !event.isAllDay && end.timeIntervalSince(start) <= 1800 { return true }
        return TodoDateUtils.gregorianCalendar().isDate(start, inSameDayAs: end.addingTimeInterval(-1))
    }

    func apply(owner: String, tasks: [TodoTaskItem]?, bidirectional: Bool, rebuild: Bool) throws -> [String: CalendarEdit] {
        let key = "calendar.state." + owner
        let previous = defaults.data(forKey: key)
        var state = try previous.map { try JSONDecoder().decode(State.self, from: $0) } ?? State()
        var entries: [String: CalendarEntry] = [:]
        if let tasks {
            for task in tasks { entries[task.id] = CalendarEntry(task.value) }
            state.detached.filter(&entries)
        }
        let calendar: EKCalendar
        if let id = state.calendarID, let existing = store.calendar(withIdentifier: id) {
            calendar = existing
        } else {
            if state.calendarID != nil && !rebuild { throw CalendarSyncError.missingCalendar }
            guard !entries.isEmpty else {
                if rebuild { defaults.removeObject(forKey: key) }
                return [:]
            }
            guard let source = store.defaultCalendarForNewEvents?.source else { throw CalendarSyncError.unavailable }
            calendar = EKCalendar(for: .event, eventStore: store)
            calendar.source = source
            calendar.title = "云待办"
            try store.saveCalendar(calendar, commit: true)
            state.calendarID = calendar.calendarIdentifier
            state.links.removeAll()
        }
        guard calendar.allowsContentModifications else { throw CalendarSyncError.unavailable }
        defer {
            let encoder = JSONEncoder()
            encoder.outputFormatting = .sortedKeys
            if let data = try? encoder.encode(state), data != previous { defaults.set(data, forKey: key) }
        }
        var edits: [String: CalendarEdit] = [:]
        for id in Set(state.links.keys).union(entries.keys) {
            guard EKEventStore.authorizationStatus(for: .event) == .fullAccess else { throw CalendarSyncError.unavailable }
            var components = URLComponents()
            components.scheme = TodoConfig.callbackScheme
            components.host = "open"
            components.queryItems = [.init(name: "taskId", value: id), .init(name: "calendar", value: state.token)]
            guard let url = components.url else { continue }
            let link = state.links[id]
            let existing = link.flatMap { lookup($0, url: url, calendar: calendar) }
            guard let entry = entries[id] else {
                if let existing, !existing.hasAttendees, !existing.hasRecurrenceRules, !existing.isDetached {
                    try store.remove(existing, span: .thisEvent)
                }
                state.links[id] = nil
                continue
            }
            let task = CalendarBaseline(entry)
            if let link, existing == nil {
                // A deleted or moved event stays unlinked even after a title edit.
                state.links[id] = nil
                if link.baseline.schedule == task.schedule {
                    state.detached.detach(id, schedule: task.schedule)
                    continue
                }
            }
            if let existing, let link {
                guard let start = existing.startDate else { continue }
                let event = CalendarBaseline(title: existing.title ?? "", start: start, allDay: existing.isAllDay)
                guard !existing.hasRecurrenceRules, !existing.hasAttendees, !existing.isDetached else { continue }
                if bidirectional {
                    guard canReadBack(existing) else { continue }
                    if let edit = link.baseline.changes(task: task, event: event) {
                        // Only advance the baseline once the repository reflects the edit.
                        edits[id] = edit
                        continue
                    }
                    if task.schedule == link.baseline.schedule && event.schedule != task.schedule {
                        // Leave conversions between all-day and timed events alone.
                        continue
                    }
                }
                if task == event {
                    state.links[id] = Link(id: existing.eventIdentifier, externalID: existing.calendarItemExternalIdentifier,
                                           baseline: task, start: start)
                    continue
                }
            }
            let event = existing ?? EKEvent(eventStore: store)
            event.calendar = calendar
            event.url = url
            event.title = entry.title
            if existing == nil || link?.baseline.schedule != task.schedule || !bidirectional {
                event.isAllDay = entry.allDay
                event.startDate = entry.start
                event.endDate = entry.end
            }
            if existing == nil, calendar.supportedEventAvailabilities.contains(.free) { event.availability = .free }
            try store.save(event, span: .thisEvent)
            guard let eventID = event.eventIdentifier else { throw CalendarSyncError.invalidEvent }
            state.links[id] = Link(id: eventID, externalID: event.calendarItemExternalIdentifier,
                                   baseline: task, start: entry.start)
        }
        return edits
    }
}

@MainActor
final class TodoCalendarSync: ObservableObject {
    @Published private(set) var message: String?
    @Published private(set) var requesting = false
    @Published private(set) var needsPermission = false
    @Published private(set) var missingCalendar = false
    @Published private(set) var bidirectional = UserDefaults.standard.bool(forKey: "calendar.twoWay")
    @Published private var owner = UserDefaults.standard.string(forKey: "calendar.owner")
    private lazy var writer = CalendarWriter()
    private var revision = 0
    private let defaults = UserDefaults.standard

    private func account(_ uid: String) -> String { TodoConfig.deploymentStorageScope + ":" + uid }
    func enabled(for uid: String) -> Bool { owner == account(uid) }

    func shouldOffer(_ uid: String) -> Bool {
        !enabled(for: uid) && !defaults.bool(forKey: "calendar.offered." + account(uid))
            && EKEventStore.authorizationStatus(for: .event) != .denied
            && EKEventStore.authorizationStatus(for: .event) != .restricted
    }

    func dismissOffer(_ uid: String) {
        defaults.set(true, forKey: "calendar.offered." + account(uid))
    }

    func setEnabled(_ enabled: Bool, uid: String, container: TodoAppContainer) async {
        guard uid == container.repository.activeUid else { return }
        let session = container.repository.activeSessionId
        let key = account(uid)
        guard !requesting, container.authSnapshot.status != .reauthRequired else { return }
        dismissOffer(uid)
        requesting = true
        defer { requesting = false }
        if enabled {
            do {
                guard try await EKEventStore().requestFullAccessToEvents() else { showPermissionError(); return }
            } catch {
                showPermissionError()
                return
            }
            guard key == account(container.repository.activeUid), session == container.repository.activeSessionId,
                  container.authSnapshot.status != .reauthRequired else { return }
        }
        if let owner, owner != key || !enabled {
            defaults.set(owner, forKey: "calendar.cleanup")
        }
        owner = enabled ? key : nil
        defaults.set(owner, forKey: "calendar.owner")
        bidirectional = false
        defaults.set(false, forKey: "calendar.twoWay")
        message = nil
        needsPermission = false
        missingCalendar = false
        await reconcile(container: container)
    }

    func setBidirectional(_ value: Bool, uid: String, container: TodoAppContainer) async {
        guard uid == container.repository.activeUid, enabled(for: uid), !requesting,
              container.authSnapshot.status != .reauthRequired else { return }
        bidirectional = value
        defaults.set(value, forKey: "calendar.twoWay")
        await reconcile(container: container)
    }

    private func showPermissionError() {
        needsPermission = true
        message = "请在系统设置中允许完全访问日历，以便更新和移除日程。"
    }

    func reconcile(container: TodoAppContainer, rebuild: Bool = false) async {
        let pending = defaults.string(forKey: "calendar.cleanup")
        let granted = EKEventStore.authorizationStatus(for: .event) == .fullAccess
        if needsPermission && granted { needsPermission = false; message = nil }
        guard owner != nil || pending != nil else { return }
        revision += 1
        let current = revision
        guard granted else { showPermissionError(); return }
        let repository = container.repository
        let uid = repository.activeUid
        let session = repository.activeSessionId
        let tasks = repository.snapshot.tasks
        let action = CalendarSessionAction.resolve(
            reauthRequired: container.authSnapshot.status == .reauthRequired,
            ownsCalendar: enabled(for: uid)
        )
        guard action != .pause else { return }
        let active = action == .sync
        do {
            if let pending {
                do {
                    _ = try await writer.apply(owner: pending, tasks: nil, bidirectional: false, rebuild: false)
                } catch CalendarSyncError.missingCalendar {
                    // No calendar remains to clean up.
                }
                guard current == revision else { return }
                defaults.removeObject(forKey: "calendar.cleanup")
            }
            if owner == nil { message = nil; return }
            guard let owner, repository.activeUid == uid, session == repository.activeSessionId else { return }
            let edits = try await writer.apply(owner: owner, tasks: active ? tasks : nil,
                                               bidirectional: active && bidirectional, rebuild: active && rebuild)
            guard current == revision else { return }
            message = nil
            missingCalendar = false
            guard active, bidirectional, container.repository === repository, repository.activeUid == uid,
                  session == repository.activeSessionId, account(uid) == owner, container.authSnapshot.status != .reauthRequired,
                  repository.snapshot.tasks == tasks, EKEventStore.authorizationStatus(for: .event) == .fullAccess else { return }
            for (id, edit) in edits {
                if !edit.apply(to: id, repository: repository) {
                    message = "部分日历修改未能保存，下次同步时将重试。"
                    break
                }
            }
        } catch CalendarSyncError.missingCalendar {
            if current == revision && active {
                missingCalendar = true
                message = "找不到专属日历，已暂停同步。请先确认日历账户已连接，再决定是否重建。"
            }
        } catch {
            if current == revision { message = "日历更新失败，请检查默认日历账户是否可写。下次打开应用时会重试。" }
        }
    }
}

struct CalendarSyncSection: View {
    let container: TodoAppContainer
    @ObservedObject var sync: TodoCalendarSync
    let uid: String
    @Environment(\.openURL) private var openURL

    var body: some View {
        Section {
            Toggle(isOn: Binding(
                get: { sync.enabled(for: uid) },
                set: { enabled in Task { await sync.setEnabled(enabled, uid: uid, container: container) } }
            )) {
                HStack(spacing: 12) {
                    SettingsIconBadge(systemImage: "calendar", color: .red)
                    Text("同步到系统日历")
                }
            }
            if sync.enabled(for: uid) {
                Toggle("允许日历修改待办", isOn: Binding(
                    get: { sync.bidirectional },
                    set: { value in Task { await sync.setBidirectional(value, uid: uid, container: container) } }
                ))
                if sync.missingCalendar {
                    Button("重建专属日历") {
                        Task {
                            guard uid == container.repository.activeUid, sync.enabled(for: uid) else { return }
                            await sync.reconcile(container: container, rebuild: true)
                        }
                    }
                }
            }
            if let message = sync.message {
                Text(message).font(.caption).foregroundStyle(.secondary)
            }
            if sync.needsPermission, let url = URL(string: UIApplication.openSettingsURLString) {
                Button("前往系统设置") { openURL(url) }
            }
        } footer: {
            Text("在默认日历账户中创建“云待办”日历。提醒显示为 30 分钟日程，仅有截止日期时显示为全天。删除日程会保留待办，修改日期或时间后重新关联。\n允许日历修改后，改名和同类型改期会同步到待办及云端。建议同一日历账户只在一台设备开启。")
        }
        .disabled(sync.requesting || container.authSnapshot.status == .reauthRequired)
        .tint(TodoColors.accent)
    }
}
