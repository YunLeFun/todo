import CryptoKit
import Foundation

nonisolated enum TodoRecurrenceEngine {
    private static let weekdayMap: [String: Int] = [
        "sunday": 1,
        "monday": 2,
        "tuesday": 3,
        "wednesday": 4,
        "thursday": 5,
        "friday": 6,
        "saturday": 7,
    ]

    private static let weekdayNameByNumber: [Int: String] = [
        1: "sunday",
        2: "monday",
        3: "tuesday",
        4: "wednesday",
        5: "thursday",
        6: "friday",
        7: "saturday",
    ]

    static func buildRecurrence(
        preset: TodoRecurrencePreset,
        baseDateKey: String?,
        today: Date = Date()
    ) -> TodoRecurrence? {
        let cal = TodoDateUtils.gregorianCalendar()
        let anchorDate = baseDateKey.flatMap { TodoDateUtils.date(fromKey: $0, calendar: cal) }
            ?? TodoDateUtils.startOfLocalDay(for: today, calendar: cal)
        let anchorKey = TodoDateUtils.dateKey(from: anchorDate, calendar: cal)
        let comps = cal.dateComponents([.year, .month, .day, .weekday], from: anchorDate)
        let weekdayName = weekdayNameByNumber[comps.weekday ?? 2] ?? "monday"

        let patternDict: [String: Any]
        let pattern: TodoRecurrencePattern

        switch preset {
        case .none:
            return nil
        case .daily:
            pattern = TodoRecurrencePattern(type: "daily", interval: 1, daysOfWeek: [], dayOfMonth: nil, month: nil)
            patternDict = ["type": "daily", "interval": 1]
        case .weekdays:
            let days = ["monday", "tuesday", "wednesday", "thursday", "friday"]
            pattern = TodoRecurrencePattern(type: "weekly", interval: 1, daysOfWeek: days, dayOfMonth: nil, month: nil)
            patternDict = ["type": "weekly", "interval": 1, "daysOfWeek": days, "firstDayOfWeek": "monday"]
        case .weekly:
            let days = [weekdayName]
            pattern = TodoRecurrencePattern(type: "weekly", interval: 1, daysOfWeek: days, dayOfMonth: nil, month: nil)
            patternDict = ["type": "weekly", "interval": 1, "daysOfWeek": days, "firstDayOfWeek": "monday"]
        case .monthly:
            let dayOfMonth = comps.day ?? 1
            pattern = TodoRecurrencePattern(type: "absoluteMonthly", interval: 1, daysOfWeek: [], dayOfMonth: dayOfMonth, month: nil)
            patternDict = ["type": "absoluteMonthly", "interval": 1, "dayOfMonth": dayOfMonth]
        case .yearly:
            let dayOfMonth = comps.day ?? 1
            let month = comps.month ?? 1
            pattern = TodoRecurrencePattern(type: "absoluteYearly", interval: 1, daysOfWeek: [], dayOfMonth: dayOfMonth, month: month)
            patternDict = ["type": "absoluteYearly", "interval": 1, "dayOfMonth": dayOfMonth, "month": month]
        }

        let range = TodoRecurrenceRange(type: "noEnd", startDate: anchorKey, endDate: nil, numberOfOccurrences: nil)
        let rangeDict: [String: Any] = ["type": "noEnd", "startDate": anchorKey]
        let rawObj: [String: Any] = ["pattern": patternDict, "range": rangeDict]
        let rawJson = TodoJson.jsonString(from: rawObj) ?? "{}"
        return TodoRecurrence(pattern: pattern, range: range, rawJson: rawJson)
    }

    nonisolated struct NextOccurrenceResult: Equatable, Sendable {
        var dueDateKey: String
        var nextRecurrence: TodoRecurrence
    }

    static func nextOccurrence(
        from baseDateKey: String?,
        recurrence: TodoRecurrence,
        today: Date = Date()
    ) -> NextOccurrenceResult? {
        let cal = TodoDateUtils.gregorianCalendar()
        let baseDate = baseDateKey.flatMap { TodoDateUtils.date(fromKey: $0, calendar: cal) }
            ?? TodoDateUtils.startOfLocalDay(for: today, calendar: cal)
        let currentKey = TodoDateUtils.dateKey(from: baseDate, calendar: cal)

        let nextDate = stepDate(from: baseDate, pattern: recurrence.pattern, calendar: cal)
        let nextKey = TodoDateUtils.dateKey(from: nextDate, calendar: cal)

        var updatedRecurrence = recurrence
        if let range = recurrence.range {
            switch range.type.lowercased() {
            case "enddate":
                if let endDate = range.endDate?.trimmingCharacters(in: .whitespacesAndNewlines),
                   !endDate.isEmpty,
                   nextKey > endDate
                {
                    return nil
                }
            case "numbered":
                guard let totalCount = range.numberOfOccurrences, totalCount > 0 else {
                    return nil
                }
                if let startKey = range.startDate?.trimmingCharacters(in: .whitespacesAndNewlines),
                   !startKey.isEmpty,
                   let startDate = TodoDateUtils.date(fromKey: startKey, calendar: cal),
                   startKey <= currentKey
                {
                    var occIndex = 1
                    var cursor = startDate
                    let maxIterations = min(totalCount + 1, 500_000)
                    while TodoDateUtils.dateKey(from: cursor, calendar: cal) < currentKey, occIndex < maxIterations {
                        cursor = stepDate(from: cursor, pattern: recurrence.pattern, calendar: cal)
                        occIndex += 1
                    }
                    if occIndex + 1 > totalCount {
                        return nil
                    }
                } else {
                    if totalCount <= 1 {
                        return nil
                    }
                    let remaining = totalCount - 1
                    var newRange = range
                    newRange.numberOfOccurrences = remaining
                    updatedRecurrence = updatingRange(recurrence, range: newRange)
                }
            default:
                break
            }
        }

        return NextOccurrenceResult(dueDateKey: nextKey, nextRecurrence: updatedRecurrence)
    }

    static func nextDueDateKey(
        from baseDateKey: String?,
        recurrence: TodoRecurrence,
        today: Date = Date()
    ) -> String? {
        nextOccurrence(from: baseDateKey, recurrence: recurrence, today: today)?.dueDateKey
    }

    private static func stepDate(
        from baseDate: Date,
        pattern: TodoRecurrencePattern,
        calendar cal: Calendar
    ) -> Date {
        let interval = max(1, pattern.interval)
        switch pattern.type.lowercased() {
        case "daily":
            return cal.date(byAdding: .day, value: interval, to: baseDate) ?? baseDate

        case "weekly":
            let targetWeekdays = Set(pattern.daysOfWeek.compactMap { weekdayMap[$0.lowercased()] })
            guard !targetWeekdays.isEmpty else {
                return cal.date(byAdding: .day, value: interval * 7, to: baseDate) ?? baseDate
            }
            let firstWeekday = pattern.firstDayOfWeek
                .flatMap { weekdayMap[$0.lowercased()] } ?? 1
            let currentWeekday = cal.component(.weekday, from: baseDate)
            let currentOffset = (currentWeekday - firstWeekday + 7) % 7
            let weekStart = cal.date(byAdding: .day, value: -currentOffset, to: baseDate) ?? baseDate

            let laterOffsets = targetWeekdays
                .map { ($0 - firstWeekday + 7) % 7 }
                .filter { $0 > currentOffset }
            if let nextOffset = laterOffsets.min() {
                return cal.date(byAdding: .day, value: nextOffset, to: weekStart) ?? baseDate
            }
            let minTargetOffset = targetWeekdays
                .map { ($0 - firstWeekday + 7) % 7 }
                .min() ?? currentOffset
            let targetWeekStart = cal.date(byAdding: .day, value: interval * 7, to: weekStart) ?? weekStart
            return cal.date(byAdding: .day, value: minTargetOffset, to: targetWeekStart) ?? targetWeekStart

        case "absolutemonthly":
            let monthStart = firstDayOfMonth(containing: baseDate, calendar: cal)
            let targetMonth = cal.date(byAdding: .month, value: interval, to: monthStart) ?? monthStart
            let preferredDay = pattern.dayOfMonth ?? cal.component(.day, from: baseDate)
            return clampedDate(inMonth: targetMonth, day: max(1, preferredDay), calendar: cal)

        case "relativemonthly":
            let monthStart = firstDayOfMonth(containing: baseDate, calendar: cal)
            let targetMonth = cal.date(byAdding: .month, value: interval, to: monthStart) ?? monthStart
            if let resolved = resolveRelativeWeekdayDate(
                inMonth: targetMonth,
                daysOfWeek: pattern.daysOfWeek,
                index: pattern.index,
                calendar: cal
            ) {
                return resolved
            }
            let preferredDay = pattern.dayOfMonth ?? cal.component(.day, from: baseDate)
            return clampedDate(inMonth: targetMonth, day: max(1, preferredDay), calendar: cal)

        case "absoluteyearly":
            var comps = cal.dateComponents([.year, .month, .day], from: baseDate)
            comps.year = (comps.year ?? 2026) + interval
            if let preferredMonth = pattern.month, (1 ... 12).contains(preferredMonth) {
                comps.month = preferredMonth
            }
            comps.day = 1
            let targetMonth = cal.date(from: comps) ?? baseDate
            let preferredDay = pattern.dayOfMonth ?? cal.component(.day, from: baseDate)
            return clampedDate(inMonth: targetMonth, day: max(1, preferredDay), calendar: cal)

        case "relativeyearly":
            var comps = cal.dateComponents([.year, .month], from: baseDate)
            comps.year = (comps.year ?? 2026) + interval
            if let preferredMonth = pattern.month, (1 ... 12).contains(preferredMonth) {
                comps.month = preferredMonth
            }
            comps.day = 1
            let targetMonth = cal.date(from: comps) ?? baseDate
            if let resolved = resolveRelativeWeekdayDate(
                inMonth: targetMonth,
                daysOfWeek: pattern.daysOfWeek,
                index: pattern.index,
                calendar: cal
            ) {
                return resolved
            }
            let preferredDay = pattern.dayOfMonth ?? cal.component(.day, from: baseDate)
            return clampedDate(inMonth: targetMonth, day: max(1, preferredDay), calendar: cal)

        default:
            return cal.date(byAdding: .day, value: interval, to: baseDate) ?? baseDate
        }
    }

    private static func firstDayOfMonth(containing date: Date, calendar cal: Calendar) -> Date {
        var comps = cal.dateComponents([.year, .month], from: date)
        comps.day = 1
        return cal.date(from: comps) ?? date
    }

    private static func clampedDate(inMonth monthStart: Date, day: Int, calendar cal: Calendar) -> Date {
        var comps = cal.dateComponents([.year, .month], from: monthStart)
        let range = cal.range(of: .day, in: .month, for: monthStart)
        comps.day = min(max(1, day), range?.count ?? 28)
        return cal.date(from: comps) ?? monthStart
    }

    private static func resolveRelativeWeekdayDate(
        inMonth monthStart: Date,
        daysOfWeek: [String],
        index: String?,
        calendar cal: Calendar
    ) -> Date? {
        let targetWeekdays = Set(daysOfWeek.compactMap { weekdayMap[$0.lowercased()] })
        guard !targetWeekdays.isEmpty,
              let dayRange = cal.range(of: .day, in: .month, for: monthStart)
        else {
            return nil
        }
        var comps = cal.dateComponents([.year, .month], from: monthStart)
        var matching: [Date] = []
        for day in dayRange {
            comps.day = day
            if let candidate = cal.date(from: comps),
               targetWeekdays.contains(cal.component(.weekday, from: candidate))
            {
                matching.append(candidate)
            }
        }
        guard !matching.isEmpty else { return nil }
        switch index?.lowercased() {
        case "second":
            return matching[min(1, matching.count - 1)]
        case "third":
            return matching[min(2, matching.count - 1)]
        case "fourth":
            return matching[min(3, matching.count - 1)]
        case "last":
            return matching.last
        default:
            return matching.first
        }
    }

    private static func updatingRange(_ recurrence: TodoRecurrence, range: TodoRecurrenceRange) -> TodoRecurrence {
        var rawObj = TodoJson.jsonObject(from: recurrence.rawJson) ?? [:]
        var rangeDict: [String: Any] = ["type": range.type]
        if let startDate = range.startDate { rangeDict["startDate"] = startDate }
        if let endDate = range.endDate { rangeDict["endDate"] = endDate }
        if let count = range.numberOfOccurrences { rangeDict["numberOfOccurrences"] = count }
        rawObj["range"] = rangeDict
        let rawJson = TodoJson.jsonString(from: rawObj) ?? recurrence.rawJson
        return TodoRecurrence(pattern: recurrence.pattern, range: range, rawJson: rawJson)
    }

    static func shiftedReminderDateTime(
        from reminder: TodoDateTime?,
        oldDueKey: String?,
        nextDueKey: String
    ) -> TodoDateTime? {
        guard let reminder,
              let originalDate = TodoDateUtils.parseLocalDateTime(reminder)
        else {
            return nil
        }
        let reminderTz = TodoDateUtils.resolveTimeZone(reminder.timeZone)
        let reminderCal = TodoDateUtils.gregorianCalendar(timeZone: reminderTz)
        guard let nextDueDate = TodoDateUtils.date(fromKey: nextDueKey, calendar: reminderCal) else {
            return nil
        }
        let dayOffset: Int
        if let oldDueKey, let oldDueDate = TodoDateUtils.date(fromKey: oldDueKey, calendar: reminderCal) {
            let originalReminderDay = reminderCal.startOfDay(for: originalDate)
            dayOffset = reminderCal.dateComponents([.day], from: oldDueDate, to: originalReminderDay).day ?? 0
        } else {
            dayOffset = 0
        }
        let targetDate = reminderCal.date(byAdding: .day, value: dayOffset, to: nextDueDate) ?? nextDueDate
        let timeComps = reminderCal.dateComponents([.hour, .minute, .second], from: originalDate)
        var targetComps = reminderCal.dateComponents([.year, .month, .day], from: targetDate)
        targetComps.hour = timeComps.hour
        targetComps.minute = timeComps.minute
        targetComps.second = timeComps.second
        guard let shiftedDate = reminderCal.date(from: targetComps) else { return nil }
        return TodoDateUtils.encodeLocalReminderDateTime(
            shiftedDate,
            timeZone: reminderTz,
            preferredIdentifier: reminder.timeZone
        )
    }

    static func deterministicNextTaskId(parentTaskId: String, nextDueKey: String, attempt: Int = 0) -> String {
        let input = attempt <= 0
            ? "yunle-todo-recur-v1:\(parentTaskId.lowercased()):\(nextDueKey)"
            : "yunle-todo-recur-v1:\(parentTaskId.lowercased()):\(nextDueKey):\(attempt)"
        let digest = SHA256.hash(data: Data(input.utf8))
        var bytes = Array(digest.prefix(16))
        bytes[6] = (bytes[6] & 0x0F) | 0x50
        bytes[8] = (bytes[8] & 0x3F) | 0x80
        let uuid = UUID(uuid: (
            bytes[0], bytes[1], bytes[2], bytes[3],
            bytes[4], bytes[5], bytes[6], bytes[7],
            bytes[8], bytes[9], bytes[10], bytes[11],
            bytes[12], bytes[13], bytes[14], bytes[15]
        ))
        return uuid.uuidString.lowercased()
    }

    static func deterministicChildMutationId(
        uid: String,
        parentTaskId: String,
        nextDueKey: String,
        attempt: Int = 0
    ) -> String {
        let input = attempt <= 0
            ? "yunle-todo-migrate-v1:\(uid):recur-mut:\(nextDueKey):\(parentTaskId)"
            : "yunle-todo-migrate-v1:\(uid):recur-mut:\(nextDueKey):\(parentTaskId):\(attempt)"
        let digest = SHA256.hash(data: Data(input.utf8))
        var bytes = Array(digest.prefix(16))
        bytes[6] = (bytes[6] & 0x0F) | 0x50
        bytes[8] = (bytes[8] & 0x3F) | 0x80
        let uuid = UUID(uuid: (
            bytes[0], bytes[1], bytes[2], bytes[3],
            bytes[4], bytes[5], bytes[6], bytes[7],
            bytes[8], bytes[9], bytes[10], bytes[11],
            bytes[12], bytes[13], bytes[14], bytes[15]
        ))
        return uuid.uuidString.lowercased()
    }
}
