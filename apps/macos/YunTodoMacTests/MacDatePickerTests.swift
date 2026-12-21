import Foundation
import XCTest
@testable import YunTodo

nonisolated final class MacDatePickerTests: XCTestCase {
    private func makeDate(
        year: Int,
        month: Int,
        day: Int,
        hour: Int = 0,
        minute: Int = 0,
        second: Int = 0,
        calendar: Calendar
    ) -> Date {
        var comps = DateComponents()
        comps.calendar = calendar
        comps.timeZone = calendar.timeZone
        comps.year = year
        comps.month = month
        comps.day = day
        comps.hour = hour
        comps.minute = minute
        comps.second = second
        return calendar.date(from: comps)!
    }

    func testWeekdaySymbolsRotateForSundayAndMondayFirst() {
        XCTAssertEqual(MacCalendarGrid.weekdaySymbols(firstWeekday: 1), ["日", "一", "二", "三", "四", "五", "六"])
        XCTAssertEqual(MacCalendarGrid.weekdaySymbols(firstWeekday: 2), ["一", "二", "三", "四", "五", "六", "日"])
        XCTAssertEqual(MacCalendarGrid.weekdaySymbols(firstWeekday: 0), ["日", "一", "二", "三", "四", "五", "六"])
        XCTAssertEqual(MacCalendarGrid.weekdaySymbols(firstWeekday: 9), ["六", "日", "一", "二", "三", "四", "五"])
    }

    func testMonthCellsAlwaysReturn42DaysAndAlignLeadingTrailingDates() {
        let tz = TimeZone(identifier: "Asia/Shanghai")!
        let sundayFirst = MacCalendarGrid.displayCalendar(timeZone: tz, firstWeekday: 1)
        let jan2026 = makeDate(year: 2026, month: 1, day: 1, calendar: sundayFirst)
        let selectedNonMidnight = makeDate(year: 2026, month: 1, day: 19, hour: 15, minute: 30, calendar: sundayFirst)
        let today = makeDate(year: 2026, month: 1, day: 10, hour: 9, minute: 0, calendar: sundayFirst)

        let sundayCells = MacCalendarGrid.monthCells(
            for: jan2026,
            selectedDate: selectedNonMidnight,
            today: today,
            calendar: sundayFirst
        )
        XCTAssertEqual(sundayCells.count, 42)
        // 2026-01-01 is Thursday; Sunday-first leads with 2025-12-28..31 (4 days)
        XCTAssertEqual(sundayCells.first?.id, "2025-12-28")
        XCTAssertFalse(sundayCells.first!.isInDisplayedMonth)
        XCTAssertEqual(sundayCells[4].id, "2026-01-01")
        XCTAssertTrue(sundayCells[4].isInDisplayedMonth)
        XCTAssertEqual(sundayCells.last?.id, "2026-02-07")
        XCTAssertFalse(sundayCells.last!.isInDisplayedMonth)
        XCTAssertEqual(sundayCells.filter(\.isInDisplayedMonth).count, 31)
        XCTAssertEqual(sundayCells.filter(\.isToday).map(\.id), ["2026-01-10"])
        XCTAssertEqual(sundayCells.filter(\.isSelected).map(\.id), ["2026-01-19"])

        let mondayFirst = MacCalendarGrid.displayCalendar(timeZone: tz, firstWeekday: 2)
        let mondayCells = MacCalendarGrid.monthCells(
            for: jan2026,
            selectedDate: selectedNonMidnight,
            today: today,
            calendar: mondayFirst
        )
        XCTAssertEqual(mondayCells.count, 42)
        // 2026-01-01 is Thursday; Monday-first leads with 2025-12-29..31 (3 days)
        XCTAssertEqual(mondayCells.first?.id, "2025-12-29")
        XCTAssertEqual(mondayCells[3].id, "2026-01-01")
        XCTAssertEqual(mondayCells.last?.id, "2026-02-08")
        XCTAssertEqual(mondayCells.filter(\.isSelected).map(\.id), ["2026-01-19"])
    }

    func testLeapYearAndCommonYearFebruaryCells() {
        let tz = TimeZone(identifier: "Asia/Shanghai")!
        let cal = MacCalendarGrid.displayCalendar(timeZone: tz, firstWeekday: 1)

        let leapFeb = makeDate(year: 2024, month: 2, day: 1, calendar: cal)
        let leapCells = MacCalendarGrid.monthCells(for: leapFeb, selectedDate: nil, today: leapFeb, calendar: cal)
        XCTAssertEqual(leapCells.count, 42)
        XCTAssertEqual(leapCells.filter(\.isInDisplayedMonth).count, 29)
        XCTAssertEqual(leapCells.filter(\.isInDisplayedMonth).last?.id, "2024-02-29")

        let commonFeb = makeDate(year: 2026, month: 2, day: 1, calendar: cal)
        let commonCells = MacCalendarGrid.monthCells(for: commonFeb, selectedDate: nil, today: commonFeb, calendar: cal)
        XCTAssertEqual(commonCells.count, 42)
        XCTAssertEqual(commonCells.filter(\.isInDisplayedMonth).count, 28)
        XCTAssertEqual(commonCells.filter(\.isInDisplayedMonth).last?.id, "2026-02-28")
    }

    func testShiftMonthCrossesYearBoundaries() {
        let tz = TimeZone(identifier: "Asia/Shanghai")!
        let cal = MacCalendarGrid.displayCalendar(timeZone: tz, firstWeekday: 1)

        let jan2026 = makeDate(year: 2026, month: 1, day: 1, calendar: cal)
        let dec2025 = MacCalendarGrid.shiftMonth(jan2026, by: -1, calendar: cal)
        XCTAssertEqual(MacCalendarGrid.monthTitle(for: dec2025, calendar: cal), "2025年12月")

        let dec2026 = makeDate(year: 2026, month: 12, day: 1, calendar: cal)
        let jan2027 = MacCalendarGrid.shiftMonth(dec2026, by: 1, calendar: cal)
        XCTAssertEqual(MacCalendarGrid.monthTitle(for: jan2027, calendar: cal), "2027年1月")
    }

    func testReplacingCalendarDayPreservesTimeOfDay() {
        let tz = TimeZone(identifier: "Asia/Shanghai")!
        let cal = MacCalendarGrid.displayCalendar(timeZone: tz, firstWeekday: 1)
        let base = makeDate(year: 2026, month: 1, day: 10, hour: 14, minute: 35, second: 22, calendar: cal)
        let picked = makeDate(year: 2026, month: 3, day: 5, hour: 0, minute: 0, second: 0, calendar: cal)

        let merged = MacCalendarGrid.replacingCalendarDay(of: base, with: picked, calendar: cal)
        let comps = cal.dateComponents([.year, .month, .day, .hour, .minute, .second], from: merged)
        XCTAssertEqual(comps.year, 2026)
        XCTAssertEqual(comps.month, 3)
        XCTAssertEqual(comps.day, 5)
        XCTAssertEqual(comps.hour, 14)
        XCTAssertEqual(comps.minute, 35)
        XCTAssertEqual(comps.second, 22)
    }

    func testPresetDateComputesTomorrowMorning() {
        let tz = TimeZone(identifier: "Asia/Shanghai")!
        let cal = MacCalendarGrid.displayCalendar(timeZone: tz, firstWeekday: 1)
        let now = makeDate(year: 2026, month: 12, day: 31, hour: 22, minute: 15, second: 40, calendar: cal)

        let result = MacCalendarGrid.presetDate(daysFromToday: 1, hour: 9, minute: 0, now: now, calendar: cal)
        let comps = cal.dateComponents([.year, .month, .day, .hour, .minute, .second], from: result)
        XCTAssertEqual(comps.year, 2027)
        XCTAssertEqual(comps.month, 1)
        XCTAssertEqual(comps.day, 1)
        XCTAssertEqual(comps.hour, 9)
        XCTAssertEqual(comps.minute, 0)
        XCTAssertEqual(comps.second, 0)
    }

    func testFormattedButtonLabelRelativeAndAbsolute() {
        let tz = TimeZone(identifier: "Asia/Shanghai")!
        let cal = MacCalendarGrid.displayCalendar(timeZone: tz, firstWeekday: 1)
        let today = makeDate(year: 2026, month: 5, day: 10, hour: 12, minute: 0, calendar: cal)
        let tomorrow = makeDate(year: 2026, month: 5, day: 11, calendar: cal)
        let sameYear = makeDate(year: 2026, month: 8, day: 3, calendar: cal)
        let nextYear = makeDate(year: 2027, month: 2, day: 14, calendar: cal)

        XCTAssertEqual(MacCalendarGrid.formattedButtonLabel(for: today, today: today, usesRelativeLabels: true, calendar: cal), "今天")
        XCTAssertEqual(MacCalendarGrid.formattedButtonLabel(for: tomorrow, today: today, usesRelativeLabels: true, calendar: cal), "明天")
        XCTAssertEqual(MacCalendarGrid.formattedButtonLabel(for: sameYear, today: today, usesRelativeLabels: true, calendar: cal), "8月3日")
        XCTAssertEqual(MacCalendarGrid.formattedButtonLabel(for: nextYear, today: today, usesRelativeLabels: true, calendar: cal), "2027/2/14")

        XCTAssertEqual(MacCalendarGrid.formattedButtonLabel(for: today, today: today, usesRelativeLabels: false, calendar: cal), "5月10日")
        XCTAssertEqual(MacCalendarGrid.formattedButtonLabel(for: sameYear, today: today, usesRelativeLabels: false, calendar: cal), "8月3日")
        XCTAssertEqual(MacCalendarGrid.formattedButtonLabel(for: nextYear, today: today, usesRelativeLabels: false, calendar: cal), "2027年2月14日")
    }
}
