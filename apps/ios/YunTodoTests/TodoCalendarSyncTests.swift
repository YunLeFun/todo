import Foundation
import XCTest
@testable import YunTodo

nonisolated final class TodoCalendarSyncTests: XCTestCase {
    func testSmartDraftDateAndTimeEditsDriveCalendarPreview() throws {
        var draft = try JSONDecoder().decode(SmartDraft.self, from: Data(
            #"{"title":"开会","date":"2026-12-18","time":"09:00"}"#.utf8
        ))
        let day = try XCTUnwrap(TodoDateUtils.date(fromKey: "2026-12-19"))
        draft.setDate(day)
        XCTAssertEqual(draft.time, "09:00")
        draft.setTime(day.addingTimeInterval(15 * 3600 + 5 * 60))
        XCTAssertEqual(draft.time, "15:05")
        var task = TodoTaskValue(title: draft.title, rawJson: "{}")
        task.isReminderOn = true
        task.reminderDateTime = draft.reminder
        XCTAssertEqual(CalendarEntry(task)?.start, day.addingTimeInterval(15 * 3600 + 5 * 60))
        draft.setDate(nil)
        XCTAssertNil(draft.reminder)
        XCTAssertTrue(draft.time.isEmpty)
        XCTAssertTrue(draft.valid)
    }

    func testOnlyScheduledIncompleteTasksAppear() {
        var task = TodoTaskValue(title: "交稿", rawJson: "{}")
        XCTAssertNil(CalendarEntry(task))
        task.reminderDateTime = TodoDateTime(dateTime: "2026-12-16T09:30:00", timeZone: "Asia/Shanghai")
        XCTAssertNil(CalendarEntry(task))
        task.isReminderOn = true
        XCTAssertNotNil(CalendarEntry(task))
        task.status = .completed
        XCTAssertNil(CalendarEntry(task))
    }

    func testReminderOverridesDueDayAndTracksEdits() throws {
        var task = TodoTaskValue(title: "交稿", rawJson: "{}")
        task.dueDateTime = TodoDateTime(dateTime: "2026-12-17T00:00:00", timeZone: "UTC")
        task.isReminderOn = true
        task.reminderDateTime = TodoDateTime(dateTime: "2026-12-16T09:30:00", timeZone: "Asia/Shanghai")
        let timed = try XCTUnwrap(CalendarEntry(task))
        XCTAssertFalse(timed.allDay)
        XCTAssertEqual(timed.start, ISO8601DateFormatter().date(from: "2026-12-16T01:30:00Z"))
        XCTAssertEqual(timed.end.timeIntervalSince(timed.start), 1800)
        task.title = "修改稿件"
        task.reminderDateTime = TodoDateTime(dateTime: "2026-12-16T10:30:00", timeZone: "Asia/Shanghai")
        let edited = try XCTUnwrap(CalendarEntry(task))
        XCTAssertEqual(edited.title, task.title)
        XCTAssertEqual(edited.start.timeIntervalSince(timed.start), 3600)
        task.isReminderOn = false
        let day = try XCTUnwrap(CalendarEntry(task))
        XCTAssertTrue(day.allDay)
        XCTAssertEqual(day.start, TodoDateUtils.date(fromKey: "2026-12-17"))
        XCTAssertEqual(day.end, TodoDateUtils.date(fromKey: "2026-12-18"))
        task.dueDateTime = nil
        XCTAssertNil(CalendarEntry(task))
    }
}

extension TodoCalendarSyncTests {
    func testCalendarMergeResolvesFieldsIndependently() {
        let start = Date(timeIntervalSince1970: 1_800_000_000)
        let base = CalendarBaseline(title: "初稿", start: start, allDay: false)
        let local = CalendarBaseline(title: "本机改名", start: start, allDay: false)
        let remote = CalendarBaseline(title: "日历改名", start: start.addingTimeInterval(3600), allDay: false)
        XCTAssertEqual(base.changes(task: local, event: remote), CalendarEdit(title: nil, schedule: remote.schedule))
        XCTAssertEqual(base.changes(task: remote, event: local), nil)
        XCTAssertNil(base.changes(task: base, event: base))
        XCTAssertNil(base.changes(task: remote, event: remote))
        let localMove = CalendarBaseline(title: "初稿", start: start.addingTimeInterval(7200), allDay: false)
        XCTAssertEqual(base.changes(task: localMove, event: remote), CalendarEdit(title: "日历改名", schedule: nil))
    }

    func testCalendarNormalizesTimeAndSkipsTypeChanges() throws {
        let date = try XCTUnwrap(TodoDateUtils.date(fromKey: "2026-12-17"))
        let day = CalendarBaseline(title: "初稿", start: date, allDay: true)
        let timed = CalendarBaseline(title: "初稿", start: date, allDay: false)
        XCTAssertEqual(day.schedule, .day("2026-12-17"))
        XCTAssertNil(day.changes(task: day, event: timed))
        XCTAssertNil(timed.changes(task: timed, event: day))
        XCTAssertNil(timed.changes(task: timed, event: CalendarBaseline(
            title: "  ", start: date.addingTimeInterval(30), allDay: false
        )))
        let nextDay = CalendarBaseline(title: "修改", start: try XCTUnwrap(TodoDateUtils.date(fromKey: "2026-12-18")), allDay: true)
        XCTAssertEqual(day.changes(task: day, event: nextDay), CalendarEdit(title: "修改", schedule: .day("2026-12-18")))
    }
}

extension TodoCalendarSyncTests {
    func testDeletingEventSuppressesRecreationUntilRescheduled() throws {
        var detached = CalendarDetachments()
        detached.detach("a", schedule: .day("2026-12-17"))
        let data = try JSONEncoder().encode(detached)
        var restored = try JSONDecoder().decode(CalendarDetachments.self, from: data)
        var task = TodoTaskValue(title: "改名", rawJson: "{}")
        task.dueDateTime = TodoDateTime(dateTime: "2026-12-17T00:00:00", timeZone: "UTC")
        let entry = try XCTUnwrap(CalendarEntry(task))
        var entries = ["a": entry, "b": entry]
        restored.filter(&entries)
        XCTAssertNil(entries["a"])
        XCTAssertEqual(entries["b"], entry)
        task.dueDateTime?.dateTime = "2026-12-18T00:00:00"
        entries["a"] = CalendarEntry(task)
        restored.filter(&entries)
        XCTAssertNotNil(entries["a"])
        entries["a"] = entry
        restored.filter(&entries)
        XCTAssertNotNil(entries["a"])
    }
}

extension TodoCalendarSyncTests {
    func testReauthorizationPausesWithoutDeletingEventsEvenWhenUidIsUnresolved() {
        XCTAssertEqual(CalendarSessionAction.resolve(reauthRequired: true, ownsCalendar: true), .pause)
        XCTAssertEqual(CalendarSessionAction.resolve(reauthRequired: true, ownsCalendar: false), .pause)
        XCTAssertEqual(CalendarSessionAction.resolve(reauthRequired: false, ownsCalendar: true), .sync)
        XCTAssertEqual(CalendarSessionAction.resolve(reauthRequired: false, ownsCalendar: false), .cleanup)
    }
}
