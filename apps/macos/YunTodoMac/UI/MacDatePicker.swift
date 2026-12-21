import SwiftUI

nonisolated enum MacCalendarGrid {
    nonisolated struct DayCell: Identifiable, Equatable, Sendable {
        let id: String
        let date: Date
        let dayNumber: Int
        let isInDisplayedMonth: Bool
        let isToday: Bool
        let isSelected: Bool
    }

    static func displayCalendar(
        timeZone: TimeZone = .current,
        firstWeekday: Int = Calendar.current.firstWeekday
    ) -> Calendar {
        var calendar = TodoDateUtils.gregorianCalendar(timeZone: timeZone)
        calendar.firstWeekday = min(7, max(1, firstWeekday))
        return calendar
    }

    static func weekdaySymbols(firstWeekday: Int = Calendar.current.firstWeekday) -> [String] {
        let base = ["日", "一", "二", "三", "四", "五", "六"]
        let clamped = min(7, max(1, firstWeekday))
        let offset = clamped - 1
        return Array(base[offset...]) + Array(base[..<offset])
    }

    static func startOfMonth(for date: Date, calendar: Calendar) -> Date {
        let comps = calendar.dateComponents([.year, .month], from: date)
        var start = DateComponents()
        start.calendar = calendar
        start.timeZone = calendar.timeZone
        start.year = comps.year ?? 1970
        start.month = comps.month ?? 1
        start.day = 1
        start.hour = 0
        start.minute = 0
        start.second = 0
        return calendar.date(from: start) ?? calendar.startOfDay(for: date)
    }

    static func shiftMonth(_ monthStart: Date, by offset: Int, calendar: Calendar) -> Date {
        let base = startOfMonth(for: monthStart, calendar: calendar)
        let shifted = calendar.date(byAdding: .month, value: offset, to: base) ?? base
        return startOfMonth(for: shifted, calendar: calendar)
    }

    static func monthTitle(for monthStart: Date, calendar: Calendar) -> String {
        let comps = calendar.dateComponents([.year, .month], from: monthStart)
        let year = comps.year ?? 1970
        let month = comps.month ?? 1
        return "\(year)年\(month)月"
    }

    static func monthCells(
        for monthStart: Date,
        selectedDate: Date?,
        today: Date = Date(),
        calendar: Calendar
    ) -> [DayCell] {
        let firstOfMonth = startOfMonth(for: monthStart, calendar: calendar)
        let displayedComps = calendar.dateComponents([.year, .month], from: firstOfMonth)
        let firstWeekdayOfMonth = calendar.component(.weekday, from: firstOfMonth)
        let leadingDays = (firstWeekdayOfMonth - calendar.firstWeekday + 7) % 7
        let gridStart = calendar.date(byAdding: .day, value: -leadingDays, to: firstOfMonth) ?? firstOfMonth

        let todayKey = TodoDateUtils.dateKey(from: today, calendar: calendar)
        let selectedKey = selectedDate.map { TodoDateUtils.dateKey(from: $0, calendar: calendar) }

        var cells: [DayCell] = []
        cells.reserveCapacity(42)
        for index in 0..<42 {
            let rawDate = calendar.date(byAdding: .day, value: index, to: gridStart) ?? gridStart
            let dayDate = calendar.startOfDay(for: rawDate)
            let comps = calendar.dateComponents([.year, .month, .day], from: dayDate)
            let key = TodoDateUtils.dateKey(from: dayDate, calendar: calendar)
            let inMonth = comps.year == displayedComps.year && comps.month == displayedComps.month
            cells.append(
                DayCell(
                    id: key,
                    date: dayDate,
                    dayNumber: comps.day ?? 1,
                    isInDisplayedMonth: inMonth,
                    isToday: key == todayKey,
                    isSelected: key == selectedKey
                )
            )
        }
        return cells
    }

    static func replacingCalendarDay(of baseDate: Date, with pickedDay: Date, calendar: Calendar) -> Date {
        let dayComps = calendar.dateComponents([.year, .month, .day], from: pickedDay)
        let timeComps = calendar.dateComponents([.hour, .minute, .second], from: baseDate)
        var merged = DateComponents()
        merged.calendar = calendar
        merged.timeZone = calendar.timeZone
        merged.year = dayComps.year
        merged.month = dayComps.month
        merged.day = dayComps.day
        merged.hour = timeComps.hour
        merged.minute = timeComps.minute
        merged.second = timeComps.second
        return calendar.date(from: merged) ?? pickedDay
    }

    static func presetDate(
        daysFromToday: Int,
        hour: Int,
        minute: Int,
        now: Date = Date(),
        calendar: Calendar
    ) -> Date {
        let todayStart = TodoDateUtils.startOfLocalDay(for: now, calendar: calendar)
        let targetDay = calendar.date(byAdding: .day, value: daysFromToday, to: todayStart) ?? todayStart
        var comps = calendar.dateComponents([.year, .month, .day], from: targetDay)
        comps.calendar = calendar
        comps.timeZone = calendar.timeZone
        comps.hour = hour
        comps.minute = minute
        comps.second = 0
        return calendar.date(from: comps) ?? targetDay
    }

    static func formattedButtonLabel(
        for date: Date,
        today: Date = Date(),
        usesRelativeLabels: Bool = true,
        calendar: Calendar
    ) -> String {
        let targetKey = TodoDateUtils.dateKey(from: date, calendar: calendar)
        if usesRelativeLabels {
            if targetKey == TodoDateUtils.todayKey(today: today, calendar: calendar) {
                return "今天"
            }
            if targetKey == TodoDateUtils.tomorrowKey(today: today, calendar: calendar) {
                return "明天"
            }
        }
        let todayYear = calendar.component(.year, from: today)
        let comps = calendar.dateComponents([.year, .month, .day], from: date)
        let year = comps.year ?? todayYear
        let month = comps.month ?? 1
        let day = comps.day ?? 1
        if year == todayYear {
            return "\(month)月\(day)日"
        }
        return usesRelativeLabels ? "\(year)/\(month)/\(day)" : "\(year)年\(month)月\(day)日"
    }
}

nonisolated enum MacCalendarPresetMode: Equatable, Sendable {
    case standard
    case todayOnly
}

struct MacCalendarPickerView: View {
    let selectedDate: Date?
    let presetMode: MacCalendarPresetMode
    let onClear: (() -> Void)?
    let onSelect: (Date) -> Void

    @State private var displayedMonth: Date
    @State private var hoveredCellId: String?
    @State private var hoveredNavButton: NavButton?
    @Environment(\.colorScheme) private var colorScheme

    private enum NavButton {
        case previous
        case next
    }

    private let gridColumns = Array(repeating: GridItem(.flexible(), spacing: 2), count: 7)

    init(
        selectedDate: Date?,
        presetMode: MacCalendarPresetMode = .standard,
        onClear: (() -> Void)? = nil,
        onSelect: @escaping (Date) -> Void
    ) {
        self.selectedDate = selectedDate
        self.presetMode = presetMode
        self.onClear = onClear
        self.onSelect = onSelect
        let calendar = MacCalendarGrid.displayCalendar()
        _displayedMonth = State(initialValue: MacCalendarGrid.startOfMonth(for: selectedDate ?? Date(), calendar: calendar))
    }

    private var calendar: Calendar {
        MacCalendarGrid.displayCalendar()
    }

    private var selectedDateKey: String? {
        selectedDate.map { TodoDateUtils.dateKey(from: $0, calendar: calendar) }
    }

    var body: some View {
        let cal = calendar
        let today = Date()
        let cells = MacCalendarGrid.monthCells(
            for: displayedMonth,
            selectedDate: selectedDate,
            today: today,
            calendar: cal
        )
        let symbols = MacCalendarGrid.weekdaySymbols(firstWeekday: cal.firstWeekday)

        VStack(alignment: .leading, spacing: 8) {
            headerBar(calendar: cal)
            weekdayRow(symbols: symbols)
            dayGrid(cells: cells, calendar: cal)
            footerBar(today: today, calendar: cal)
        }
        .onChange(of: selectedDateKey) { _, _ in
            guard let selectedDate else { return }
            displayedMonth = MacCalendarGrid.startOfMonth(for: selectedDate, calendar: cal)
        }
    }

    private func headerBar(calendar: Calendar) -> some View {
        let comps = calendar.dateComponents([.year, .month], from: displayedMonth)
        let displayedYear = comps.year ?? 1970
        let displayedMonthNumber = comps.month ?? 1

        return HStack(spacing: 4) {
            Menu {
                ForEach(1...12, id: \.self) { month in
                    Button {
                        selectYearMonth(year: displayedYear, month: month, calendar: calendar)
                    } label: {
                        if month == displayedMonthNumber {
                            Label("\(month)月", systemImage: "checkmark")
                        } else {
                            Text("\(month)月")
                        }
                    }
                }
                Divider()
                Button("上一年（\(displayedYear - 1)年）") {
                    displayedMonth = MacCalendarGrid.shiftMonth(displayedMonth, by: -12, calendar: calendar)
                }
                Button("下一年（\(displayedYear + 1)年）") {
                    displayedMonth = MacCalendarGrid.shiftMonth(displayedMonth, by: 12, calendar: calendar)
                }
            } label: {
                HStack(spacing: 3) {
                    Text(MacCalendarGrid.monthTitle(for: displayedMonth, calendar: calendar))
                        .font(.system(size: 13, weight: .semibold).monospacedDigit())
                        .foregroundStyle(.primary)
                    Image(systemName: "chevron.down")
                        .font(.system(size: 9, weight: .semibold))
                        .foregroundStyle(.tertiary)
                }
                .contentShape(Rectangle())
            }
            .menuStyle(.borderlessButton)
            .menuIndicator(.hidden)
            .fixedSize()
            .accessibilityLabel("切换年月")
            .accessibilityIdentifier("mac_calendar_month_menu")

            Spacer(minLength: 8)

            navButton(
                systemImage: "chevron.left",
                button: .previous,
                helpText: "上个月",
                identifier: "mac_calendar_prev_month"
            ) {
                displayedMonth = MacCalendarGrid.shiftMonth(displayedMonth, by: -1, calendar: calendar)
            }

            navButton(
                systemImage: "chevron.right",
                button: .next,
                helpText: "下个月",
                identifier: "mac_calendar_next_month"
            ) {
                displayedMonth = MacCalendarGrid.shiftMonth(displayedMonth, by: 1, calendar: calendar)
            }
        }
    }

    private func navButton(
        systemImage: String,
        button: NavButton,
        helpText: String,
        identifier: String,
        action: @escaping () -> Void
    ) -> some View {
        let isHovered = hoveredNavButton == button
        return Button(action: action) {
            Image(systemName: systemImage)
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(isHovered ? .primary : .secondary)
                .frame(width: 24, height: 24)
                .background(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .fill(isHovered ? Color.primary.opacity(colorScheme == .dark ? 0.14 : 0.08) : .clear)
                )
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovering in
            if hovering {
                hoveredNavButton = button
            } else if hoveredNavButton == button {
                hoveredNavButton = nil
            }
        }
        .help(helpText)
        .accessibilityLabel(helpText)
        .accessibilityIdentifier(identifier)
    }

    private func weekdayRow(symbols: [String]) -> some View {
        LazyVGrid(columns: gridColumns, spacing: 0) {
            ForEach(Array(symbols.enumerated()), id: \.offset) { _, symbol in
                Text(symbol)
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity)
                    .frame(height: 20)
            }
        }
    }

    private func dayGrid(cells: [MacCalendarGrid.DayCell], calendar: Calendar) -> some View {
        LazyVGrid(columns: gridColumns, spacing: 2) {
            ForEach(cells) { cell in
                dayCellButton(cell, calendar: calendar)
            }
        }
    }

    private func dayCellButton(_ cell: MacCalendarGrid.DayCell, calendar: Calendar) -> some View {
        let isHovered = hoveredCellId == cell.id
        let textColor: Color = if cell.isSelected {
            .white
        } else if cell.isToday {
            TodoColors.accent
        } else if cell.isInDisplayedMonth {
            .primary
        } else {
            .secondary.opacity(colorScheme == .dark ? 0.45 : 0.5)
        }
        let fontWeight: Font.Weight = (cell.isSelected || cell.isToday) ? .semibold : .regular
        let fillColor: Color = if cell.isSelected {
            TodoColors.prominentActionAccent
        } else if isHovered {
            Color.primary.opacity(colorScheme == .dark ? 0.12 : 0.08)
        } else if cell.isToday {
            TodoColors.accent.opacity(colorScheme == .dark ? 0.18 : 0.12)
        } else {
            .clear
        }
        let strokeColor: Color = (cell.isToday && !cell.isSelected) ? TodoColors.accent.opacity(0.5) : .clear
        let comps = calendar.dateComponents([.year, .month, .day], from: cell.date)
        let baseLabel = "\(comps.year ?? 1970)年\(comps.month ?? 1)月\(comps.day ?? 1)日"
        let a11yLabel = cell.isToday ? "\(baseLabel)，今天" : baseLabel

        return Button {
            if !cell.isInDisplayedMonth {
                displayedMonth = MacCalendarGrid.startOfMonth(for: cell.date, calendar: calendar)
            }
            onSelect(cell.date)
        } label: {
            Text("\(cell.dayNumber)")
                .font(.system(size: 12, weight: fontWeight).monospacedDigit())
                .foregroundStyle(textColor)
                .frame(width: 28, height: 28)
                .background(Circle().fill(fillColor))
                .overlay(Circle().strokeBorder(strokeColor, lineWidth: 1))
                .frame(width: 30, height: 30)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .onHover { hovering in
            if hovering {
                hoveredCellId = cell.id
            } else if hoveredCellId == cell.id {
                hoveredCellId = nil
            }
        }
        .accessibilityLabel(a11yLabel)
        .accessibilityAddTraits(cell.isSelected ? .isSelected : [])
        .accessibilityIdentifier("mac_calendar_day_\(cell.id)")
    }

    private func footerBar(today: Date, calendar: Calendar) -> some View {
        VStack(spacing: 8) {
            Divider()
                .opacity(0.6)
            HStack(spacing: 6) {
                Button("今天") {
                    selectKey(TodoDateUtils.todayKey(today: today, calendar: calendar), calendar: calendar)
                }
                .buttonStyle(.bordered)
                .controlSize(.small)

                if presetMode == .standard {
                    Button("明天") {
                        selectKey(TodoDateUtils.tomorrowKey(today: today, calendar: calendar), calendar: calendar)
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)

                    Button("下周一") {
                        selectKey(TodoDateUtils.nextMondayKey(today: today, calendar: calendar), calendar: calendar)
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }

                Spacer(minLength: 0)

                if presetMode == .standard, let onClear {
                    Button("清除") {
                        onClear()
                    }
                    .buttonStyle(.borderless)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                }
            }
        }
    }

    private func selectYearMonth(year: Int, month: Int, calendar: Calendar) {
        var comps = DateComponents()
        comps.calendar = calendar
        comps.timeZone = calendar.timeZone
        comps.year = year
        comps.month = month
        comps.day = 1
        if let target = calendar.date(from: comps) {
            displayedMonth = MacCalendarGrid.startOfMonth(for: target, calendar: calendar)
        }
    }

    private func selectKey(_ key: String, calendar: Calendar) {
        guard let date = TodoDateUtils.date(fromKey: key, calendar: calendar) else { return }
        displayedMonth = MacCalendarGrid.startOfMonth(for: date, calendar: calendar)
        onSelect(date)
    }
}

struct MacDatePickerButton: View {
    @Binding var selection: Date
    var usesRelativeLabels: Bool = true
    var presetMode: MacCalendarPresetMode = .standard
    var preservesTimeOfDay: Bool = false
    var arrowEdge: Edge = .leading
    var dismissToken: String? = nil
    var accessibilityIdentifier: String? = nil
    var onClear: (() -> Void)? = nil

    @State private var isPresented: Bool = false

    private var calendar: Calendar {
        MacCalendarGrid.displayCalendar()
    }

    var body: some View {
        let label = MacCalendarGrid.formattedButtonLabel(
            for: selection,
            usesRelativeLabels: usesRelativeLabels,
            calendar: calendar
        )

        buttonContent(label: label)
            .popover(isPresented: $isPresented, arrowEdge: arrowEdge) {
                MacCalendarPickerView(
                    selectedDate: selection,
                    presetMode: presetMode,
                    onClear: onClear.map { clearAction in
                        {
                            isPresented = false
                            clearAction()
                        }
                    }
                ) { picked in
                    let resolved = preservesTimeOfDay
                        ? MacCalendarGrid.replacingCalendarDay(of: selection, with: picked, calendar: calendar)
                        : picked
                    selection = resolved
                    isPresented = false
                }
                .padding(12)
                .frame(width: 268)
            }
            .onChange(of: dismissToken) { _, _ in
                isPresented = false
            }
    }

    @ViewBuilder
    private func buttonContent(label: String) -> some View {
        let button = Button {
            isPresented.toggle()
        } label: {
            HStack(spacing: 5) {
                Image(systemName: "calendar")
                    .font(.system(size: 11))
                Text(label)
                    .monospacedDigit()
                    .lineLimit(1)
            }
        }
        .buttonStyle(.bordered)
        .controlSize(.small)

        if let accessibilityIdentifier {
            button.accessibilityIdentifier(accessibilityIdentifier)
        } else {
            button
        }
    }
}

struct MacDatePickerRow: View {
    let title: String
    @Binding var selection: Date
    var usesRelativeLabels: Bool = false
    var presetMode: MacCalendarPresetMode = .todayOnly
    var arrowEdge: Edge = .leading
    var dismissToken: String? = nil
    var accessibilityIdentifier: String? = nil

    var body: some View {
        HStack {
            Text(title)
            Spacer()
            MacDatePickerButton(
                selection: $selection,
                usesRelativeLabels: usesRelativeLabels,
                presetMode: presetMode,
                arrowEdge: arrowEdge,
                dismissToken: dismissToken,
                accessibilityIdentifier: accessibilityIdentifier
            )
        }
    }
}

struct MacDueDatePickerBlock: View {
    let dueDateKey: String?
    let today: Date
    @Binding var isPopoverPresented: Bool
    let accessibilityPrefix: String
    let onSelectDateKey: (String?) -> Void

    private var calendar: Calendar {
        MacCalendarGrid.displayCalendar()
    }

    var body: some View {
        let cal = calendar
        let todayKey = TodoDateUtils.todayKey(today: today, calendar: cal)
        let tomorrowKey = TodoDateUtils.tomorrowKey(today: today, calendar: cal)
        let currentDueDisplay = TodoDateUtils.formatDueDisplay(dueDateKey, today: today, calendar: cal)
        let isTodaySelected = dueDateKey == todayKey
        let isTomorrowSelected = dueDateKey == tomorrowKey
        let isCustomSelected = (dueDateKey != nil && !isTodaySelected && !isTomorrowSelected) || isPopoverPresented
        let selectedDate = dueDateKey.flatMap { TodoDateUtils.date(fromKey: $0, calendar: cal) }

        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("截止日期")
                Spacer()
                if let currentDueDisplay {
                    Button {
                        isPopoverPresented = true
                    } label: {
                        Text(currentDueDisplay.label)
                            .font(.caption)
                            .foregroundStyle(currentDueDisplay.tone == .overdue ? TodoColors.overdueRed : .secondary)
                    }
                    .buttonStyle(.plain)
                    .help("选择截止日期")
                } else {
                    Text("未设置")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }

            HStack(spacing: 6) {
                Button {
                    isPopoverPresented = false
                    onSelectDateKey(todayKey)
                } label: {
                    Text("今天")
                        .foregroundStyle(isTodaySelected ? TodoColors.accent : .primary)
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .accessibilityIdentifier("\(accessibilityPrefix)_today")

                Button {
                    isPopoverPresented = false
                    onSelectDateKey(tomorrowKey)
                } label: {
                    Text("明天")
                        .foregroundStyle(isTomorrowSelected ? TodoColors.accent : .primary)
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .accessibilityIdentifier("\(accessibilityPrefix)_tomorrow")

                Button {
                    isPopoverPresented.toggle()
                } label: {
                    Text("自选")
                        .foregroundStyle(isCustomSelected ? TodoColors.accent : .primary)
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .accessibilityIdentifier("\(accessibilityPrefix)_custom")
                .popover(isPresented: $isPopoverPresented, arrowEdge: .leading) {
                    MacCalendarPickerView(
                        selectedDate: selectedDate,
                        presetMode: .standard,
                        onClear: dueDateKey != nil ? {
                            isPopoverPresented = false
                            onSelectDateKey(nil)
                        } : nil
                    ) { picked in
                        let key = TodoDateUtils.dateKey(from: picked, calendar: cal)
                        isPopoverPresented = false
                        onSelectDateKey(key)
                    }
                    .padding(12)
                    .frame(width: 268)
                }

                if dueDateKey != nil {
                    Button("清除") {
                        isPopoverPresented = false
                        onSelectDateKey(nil)
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .accessibilityIdentifier("\(accessibilityPrefix)_clear")
                }
            }
        }
    }
}
