import Foundation

nonisolated enum DueTone: Sendable, Equatable {
    case overdue
    case today
    case tomorrow
    case upcoming
}

nonisolated enum PlannedHorizon: String, CaseIterable, Sendable {
    case overdue
    case today
    case tomorrow
    case later

    var label: String {
        switch self {
        case .overdue: return "已逾期"
        case .today: return "今天"
        case .tomorrow: return "明天"
        case .later: return "更晚"
        }
    }
}

nonisolated struct DueDisplay: Equatable, Sendable {
    var label: String
    var tone: DueTone
}

nonisolated enum TodoDateUtils {
    /// Always use a Gregorian calendar in the active (or specified) timezone for wire `YYYY-MM-DD` keys,
    /// regardless of the device's regional calendar (e.g. Buddhist or Japanese).
    static func gregorianCalendar(timeZone: TimeZone = .current) -> Calendar {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = timeZone
        cal.locale = Locale(identifier: "zh_CN")
        return cal
    }

    static func startOfLocalDay(for date: Date = Date(), calendar: Calendar? = nil) -> Date {
        let cal = ensureGregorian(calendar)
        return cal.startOfDay(for: date)
    }

    static func dateKey(from date: Date, calendar: Calendar? = nil) -> String {
        let cal = ensureGregorian(calendar)
        let comps = cal.dateComponents([.year, .month, .day], from: date)
        let y = comps.year ?? 1970
        let m = comps.month ?? 1
        let d = comps.day ?? 1
        return String(format: "%04d-%02d-%02d", y, m, d)
    }

    static func date(fromKey key: String, calendar: Calendar? = nil) -> Date? {
        let cal = ensureGregorian(calendar)
        let parts = key.split(separator: "-")
        guard parts.count == 3,
              parts[0].count == 4, parts[1].count == 2, parts[2].count == 2,
              let year = Int(parts[0]),
              let month = Int(parts[1]),
              let day = Int(parts[2])
        else {
            return nil
        }
        var comps = DateComponents()
        comps.calendar = cal
        comps.timeZone = cal.timeZone
        comps.year = year
        comps.month = month
        comps.day = day
        guard let date = cal.date(from: comps) else { return nil }
        let check = cal.dateComponents([.year, .month, .day], from: date)
        guard check.year == year, check.month == month, check.day == day else { return nil }
        return date
    }

    static func todayKey(today: Date = Date(), calendar: Calendar? = nil) -> String {
        dateKey(from: today, calendar: ensureGregorian(calendar))
    }

    static func tomorrowKey(today: Date = Date(), calendar: Calendar? = nil) -> String {
        let cal = ensureGregorian(calendar)
        let start = startOfLocalDay(for: today, calendar: cal)
        let next = cal.date(byAdding: .day, value: 1, to: start) ?? start
        return dateKey(from: next, calendar: cal)
    }

    static func nextMondayKey(today: Date = Date(), calendar: Calendar? = nil) -> String {
        let cal = ensureGregorian(calendar)
        let start = startOfLocalDay(for: today, calendar: cal)
        let weekday = cal.component(.weekday, from: start) // 1 = Sun, 2 = Mon, ...
        let daysUntilMonday = ((9 - weekday) % 7) == 0 ? 7 : ((9 - weekday) % 7)
        let next = cal.date(byAdding: .day, value: daysUntilMonday, to: start) ?? start
        return dateKey(from: next, calendar: cal)
    }

    static func isDueTodayOrOverdue(_ dueDateKey: String?, today: Date = Date(), calendar: Calendar? = nil) -> Bool {
        let cal = ensureGregorian(calendar)
        guard let dueDateKey, !dueDateKey.isEmpty,
              let target = date(fromKey: dueDateKey, calendar: cal)
        else {
            return false
        }
        let todayStart = startOfLocalDay(for: today, calendar: cal)
        return target <= todayStart
    }

    static func isDueToday(_ dueDateKey: String?, today: Date = Date(), calendar: Calendar? = nil) -> Bool {
        bucketForDueDate(dueDateKey, today: today, calendar: calendar) == .today
    }

    static func bucketForDueDate(_ dueDateKey: String?, today: Date = Date(), calendar: Calendar? = nil) -> PlannedHorizon? {
        let cal = ensureGregorian(calendar)
        guard let dueDateKey, !dueDateKey.isEmpty,
              let target = date(fromKey: dueDateKey, calendar: cal)
        else {
            return nil
        }
        let todayStart = startOfLocalDay(for: today, calendar: cal)
        let delta = cal.dateComponents([.day], from: todayStart, to: target).day ?? 0
        if delta < 0 { return .overdue }
        if delta == 0 { return .today }
        if delta == 1 { return .tomorrow }
        return .later
    }

    static func formatHeaderDate(today: Date = Date(), calendar: Calendar? = nil) -> String {
        let cal = ensureGregorian(calendar)
        let comps = cal.dateComponents([.month, .day, .weekday], from: today)
        let month = comps.month ?? 1
        let day = comps.day ?? 1
        let weekdayCn: String
        switch comps.weekday {
        case 2: weekdayCn = "周一"
        case 3: weekdayCn = "周二"
        case 4: weekdayCn = "周三"
        case 5: weekdayCn = "周四"
        case 6: weekdayCn = "周五"
        case 7: weekdayCn = "周六"
        default: weekdayCn = "周日"
        }
        return "\(month)月\(day)日 \(weekdayCn)"
    }

    static func formatDueDisplay(_ dueDateKey: String?, today: Date = Date(), calendar: Calendar? = nil) -> DueDisplay? {
        let cal = ensureGregorian(calendar)
        guard let dueDateKey, !dueDateKey.isEmpty,
              let target = date(fromKey: dueDateKey, calendar: cal)
        else {
            return nil
        }
        let todayStart = startOfLocalDay(for: today, calendar: cal)
        let delta = cal.dateComponents([.day], from: todayStart, to: target).day ?? 0
        if delta < 0 {
            let overdueDays = -delta
            let label = overdueDays == 1 ? "昨天" : "逾期 \(overdueDays) 天"
            return DueDisplay(label: label, tone: .overdue)
        }
        if delta == 0 {
            return DueDisplay(label: "今天", tone: .today)
        }
        if delta == 1 {
            return DueDisplay(label: "明天", tone: .tomorrow)
        }
        if delta == 2 {
            return DueDisplay(label: "后天", tone: .upcoming)
        }
        let todayYear = cal.component(.year, from: todayStart)
        let targetComps = cal.dateComponents([.year, .month, .day], from: target)
        let tYear = targetComps.year ?? todayYear
        let tMonth = targetComps.month ?? 1
        let tDay = targetComps.day ?? 1
        let label = tYear == todayYear ? "\(tMonth)月\(tDay)日" : "\(tYear)/\(tMonth)/\(tDay)"
        return DueDisplay(label: label, tone: .upcoming)
    }

    private static let windowsTimeZoneToIANA: [String: String] = [
        "utc": "UTC",
        "coordinated universal time": "UTC",
        "china standard time": "Asia/Shanghai",
        "taipei standard time": "Asia/Taipei",
        "singapore standard time": "Asia/Singapore",
        "tokyo standard time": "Asia/Tokyo",
        "korea standard time": "Asia/Seoul",
        "india standard time": "Asia/Kolkata",
        "pacific standard time": "America/Los_Angeles",
        "mountain standard time": "America/Denver",
        "central standard time": "America/Chicago",
        "eastern standard time": "America/New_York",
        "atlantic standard time": "America/Halifax",
        "gmt standard time": "Europe/London",
        "greenwich standard time": "Atlantic/Reykjavik",
        "w. europe standard time": "Europe/Berlin",
        "central europe standard time": "Europe/Budapest",
        "central european standard time": "Europe/Warsaw",
        "romance standard time": "Europe/Paris",
        "russian standard time": "Europe/Moscow",
        "aus eastern standard time": "Australia/Sydney",
        "cen. australia standard time": "Australia/Adelaide",
        "w. australia standard time": "Australia/Perth",
        "new zealand standard time": "Pacific/Auckland",
        "hawaiian standard time": "Pacific/Honolulu",
        "alaskan standard time": "America/Anchorage",
    ]

    static func resolveTimeZone(_ identifier: String?) -> TimeZone {
        guard let tzId = identifier?.trimmingCharacters(in: .whitespacesAndNewlines), !tzId.isEmpty else {
            return .current
        }
        if tzId.caseInsensitiveCompare("UTC") == .orderedSame
            || tzId.caseInsensitiveCompare("Etc/UTC") == .orderedSame
            || tzId.caseInsensitiveCompare("Coordinated Universal Time") == .orderedSame
        {
            return TimeZone(secondsFromGMT: 0) ?? .current
        }
        if let direct = TimeZone(identifier: tzId) {
            return direct
        }
        if let mappedIANA = windowsTimeZoneToIANA[tzId.lowercased()],
           let mapped = TimeZone(identifier: mappedIANA)
        {
            return mapped
        }
        return .current
    }

    static func parseLocalDateTime(_ dt: TodoDateTime?, calendar: Calendar? = nil) -> Date? {
        guard let rawInput = dt?.dateTime.trimmingCharacters(in: .whitespacesAndNewlines), !rawInput.isEmpty else {
            return nil
        }
        let raw = rawInput.replacingOccurrences(of: " ", with: "T")
        let tz = resolveTimeZone(dt?.timeZone)
        let iso = ISO8601DateFormatter()
        iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let parsed = iso.date(from: raw) {
            return parsed
        }
        iso.formatOptions = [.withInternetDateTime]
        if let parsed = iso.date(from: raw) {
            return parsed
        }
        let normalizedRaw: String = {
            guard let tIdx = raw.firstIndex(of: "T"),
                  let dotIdx = raw[tIdx...].firstIndex(of: ".")
            else {
                return raw
            }
            let fracStart = raw.index(after: dotIdx)
            let frac = raw[fracStart...]
            guard !frac.isEmpty, frac.allSatisfy(\.isNumber) else {
                return raw
            }
            return String(raw[..<dotIdx])
        }()
        let formatter = DateFormatter()
        formatter.calendar = gregorianCalendar(timeZone: tz)
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = tz
        for format in ["yyyy-MM-dd'T'HH:mm:ss", "yyyy-MM-dd'T'HH:mm"] {
            formatter.dateFormat = format
            if let date = formatter.date(from: normalizedRaw) {
                return date
            }
        }
        return nil
    }

    static func parseCompletedDateTime(_ dt: TodoDateTime?) -> Date? {
        guard let raw = dt?.dateTime.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return nil
        }
        let normalizedTz = dt?.timeZone?.trimmingCharacters(in: .whitespacesAndNewlines)
        let effective = TodoDateTime(
            dateTime: raw.replacingOccurrences(of: " ", with: "T"),
            timeZone: (normalizedTz?.isEmpty == false) ? normalizedTz : "UTC"
        )
        return parseLocalDateTime(effective) ?? CompletedCleanupTimestampHelper.parseIsoTimestamp(raw)
    }

    static func encodeLocalReminderDateTime(
        _ date: Date,
        timeZone: TimeZone = .current,
        preferredIdentifier: String? = nil
    ) -> TodoDateTime {
        let formatter = DateFormatter()
        formatter.calendar = gregorianCalendar(timeZone: timeZone)
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = timeZone
        formatter.dateFormat = "yyyy-MM-dd'T'HH:mm:ss"
        let trimmed = preferredIdentifier?.trimmingCharacters(in: .whitespacesAndNewlines)
        let tzLabel = (trimmed?.isEmpty == false) ? trimmed! : timeZone.identifier
        return TodoDateTime(dateTime: formatter.string(from: date), timeZone: tzLabel)
    }

    static func formatReminderDisplay(
        _ dt: TodoDateTime?,
        now: Date = Date(),
        omitDateMatchingDueKey: String? = nil
    ) -> String? {
        guard let date = parseLocalDateTime(dt) else { return nil }
        let cal = gregorianCalendar()
        let key = dateKey(from: date, calendar: cal)
        let todayKey = dateKey(from: now, calendar: cal)
        let tomorrowKey = tomorrowKey(today: now, calendar: cal)
        let timeFormatter = DateFormatter()
        timeFormatter.calendar = cal
        timeFormatter.locale = Locale(identifier: "zh_CN")
        timeFormatter.dateFormat = "HH:mm"
        let timeStr = timeFormatter.string(from: date)
        if let omitDateMatchingDueKey, !omitDateMatchingDueKey.isEmpty, key == omitDateMatchingDueKey {
            return timeStr
        }
        if key == todayKey { return "今天 \(timeStr)" }
        if key == tomorrowKey { return "明天 \(timeStr)" }
        let dayLabel = formatDueDisplay(key, today: now, calendar: cal)?.label ?? key
        return "\(dayLabel) \(timeStr)"
    }

    static func formatTaskRemindersDisplay(
        for task: TodoTaskValue,
        now: Date = Date(),
        omitDateMatchingDueKey: String? = nil
    ) -> String? {
        let reminders = task.effectiveReminders
        guard !reminders.isEmpty else { return nil }
        let chosen = reminders.first { entry in
            guard let date = parseLocalDateTime(entry.asDateTime) else { return false }
            return date > now
        } ?? reminders.last!
        guard let base = formatReminderDisplay(
            chosen.asDateTime,
            now: now,
            omitDateMatchingDueKey: omitDateMatchingDueKey
        ) else {
            return nil
        }
        return reminders.count > 1 ? "\(base) +\(reminders.count - 1)" : base
    }

    static func nextEveningReminderPreset(
        now: Date = Date(),
        calendar: Calendar? = nil
    ) -> (label: String, date: Date) {
        let cal = ensureGregorian(calendar)
        let hour = cal.component(.hour, from: now)
        let daysOffset = hour >= 20 ? 1 : 0
        let label = hour >= 20 ? "明晚 20:00" : "今晚 20:00"
        let base = cal.date(byAdding: .day, value: daysOffset, to: startOfLocalDay(for: now, calendar: cal)) ?? now
        var comps = cal.dateComponents([.year, .month, .day], from: base)
        comps.hour = 20
        comps.minute = 0
        comps.second = 0
        return (label, cal.date(from: comps) ?? now)
    }

    static func iso8601NowString(from date: Date = Date()) -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        formatter.timeZone = TimeZone(secondsFromGMT: 0)
        return formatter.string(from: date)
    }

    static func currentEpochMillis(from date: Date = Date()) -> Int64 {
        Int64((date.timeIntervalSince1970 * 1000.0).rounded())
    }

    private static func ensureGregorian(_ calendar: Calendar?) -> Calendar {
        guard let calendar else { return gregorianCalendar() }
        if calendar.identifier == .gregorian { return calendar }
        return gregorianCalendar(timeZone: calendar.timeZone)
    }
}
