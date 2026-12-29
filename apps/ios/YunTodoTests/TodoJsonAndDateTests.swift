import CoreGraphics
import Foundation
import ImageIO
import Observation
#if os(iOS)
import UIKit
#endif
import UniformTypeIdentifiers
import XCTest
@testable import YunTodo

nonisolated final class TodoJsonAndDateTests: XCTestCase {
    func testSmartAddCloudAccessDenialIsDistinctFromMembershipAndBalance() {
        let denied = TodoApiError(status: 403, code: "ai_authorization_required", message: "请先授权云待办使用 AI 点数")
        XCTAssertTrue(SmartAddSubmissionPolicy.isCloudAccessDenied(denied))
        for (status, code) in [(403, "membership_required"), (402, "ai_points_insufficient"), (503, "ai_unavailable")] {
            XCTAssertFalse(SmartAddSubmissionPolicy.isCloudAccessDenied(
                TodoApiError(status: status, code: code, message: denied.message)
            ))
        }
    }

    func testSmartDraftEnableReminderAutoFillsDateAndValidatesWhitespace() throws {
        var draft = SmartDraft(title: "   ", date: "", time: "")
        XCTAssertFalse(draft.valid)
        draft.title = "  开会  "
        XCTAssertTrue(draft.valid)
        let day = try XCTUnwrap(TodoDateUtils.date(fromKey: "2026-12-18"))
        draft.enableReminder(defaultDate: day)
        XCTAssertEqual(draft.date, "2026-12-18")
        XCTAssertEqual(draft.time, "09:00")
        XCTAssertTrue(draft.valid)
        XCTAssertEqual(draft.reminder?.dateTime, "2026-12-18T09:00:00")
    }

    func testSmartDraftIgnoresModelDestinationAndUsesLocalMatching() throws {
        let draft = try JSONDecoder().decode(SmartDraft.self, from: Data(
            #"{"title":"修复 iOS 闪退","date":"","time":"","listId":"team","membership":"m","inherited":["私密"]}"#.utf8
        ))
        XCTAssertNil(draft.listId)
        XCTAssertNil(draft.membership)
        XCTAssertTrue(draft.inherited.isEmpty)
        XCTAssertTrue(SmartDraft.matches(draft.title, "Bug"))
        XCTAssertTrue(SmartDraft.matches(draft.title, "ios"))
        XCTAssertFalse(SmartDraft.matches(draft.title, "购物"))
    }

    func testSmartDraftImportanceCanBeOverridden() throws {
        var draft = try JSONDecoder().decode(SmartDraft.self, from: Data(
            #"{"title":"开会","date":"","time":"","important":true}"#.utf8
        ))
        XCTAssertTrue(draft.isImportant)
        draft.isImportant.toggle()
        XCTAssertFalse(draft.isImportant)
    }

    func testSmartDraftRequiresValidLocalDateForReminder() throws {
        var draft = try JSONDecoder().decode(SmartDraft.self, from: Data(
            #"{"title":"开会","date":"","time":""}"#.utf8
        ))
        XCTAssertTrue(draft.valid)
        XCTAssertFalse(draft.isImportant)
        XCTAssertNil(draft.reminder)
        draft.time = "09:00"
        XCTAssertFalse(draft.valid)
        draft.date = "2026-02-29"
        XCTAssertFalse(draft.valid)
        draft.date = "2028-02-29"
        XCTAssertTrue(draft.valid)
        XCTAssertEqual(draft.reminder?.dateTime, "2028-02-29T09:00:00")
        draft.time = "24:00"
        XCTAssertFalse(draft.valid)
    }

    func testParsesAndUpdatesChecklistItemsWhilePreservingUnknownFields() throws {
        let raw = """
        {
          "title": "写月报",
          "status": "inProgress",
          "checklistItems": [
            {"id": "step-1", "displayName": "收集数据", "isChecked": true, "createdDateTime": "2026-12-01T08:00:00Z", "extraMeta": "keep-edited"},
            {"id": "step-2", "displayName": "   ", "isChecked": false, "hiddenCode": 42},
            {"id": "step-sib", "displayName": "核对数据", "isChecked": false, "createdDateTime": "2026-12-01T09:00:00Z", "siblingTag": "keep-sibling"}
          ],
          "linkedResources": [
            {"id": "r1", "webUrl": "https://life.yunle.fun/note/1", "displayName": "云生笔记"},
            {"id": "r2", "webUrl": "http://insecure.example.com", "displayName": "Insecure"},
            {"id": "r3", "webUrl": "javascript:alert(1)", "displayName": "XSS"}
          ],
          "recurrence": {"pattern": {"type": "weekly", "interval": 1, "daysOfWeek": ["tuesday"]}, "range": {"type": "noEnd", "startDate": "2026-12-01"}},
          "reminderDateTime": {"dateTime": "2026-12-02T09:00:00", "timeZone": "Asia/Shanghai"},
          "isReminderOn": true,
          "myDayDate": "2026-12-01"
        }
        """

        let parsed = try XCTUnwrap(TodoJson.parseTaskValue(raw))
        XCTAssertEqual(parsed.checklistTotal, 2)
        XCTAssertEqual(parsed.checklistDone, 1)
        XCTAssertEqual(parsed.checklistItems[0].displayName, "收集数据")
        XCTAssertEqual(parsed.linkedResources.count, 3)
        XCTAssertEqual(parsed.safeLinkedResources.count, 1)
        XCTAssertEqual(parsed.safeLinkedResources.first?.safeHttpsURL?.absoluteString, "https://life.yunle.fun/note/1")
        XCTAssertTrue(parsed.isReminderOn)
        XCTAssertEqual(parsed.reminderDateTime?.dateTime, "2026-12-02T09:00:00")
        XCTAssertEqual(parsed.recurrence?.preset, .weekly)
        XCTAssertEqual(parsed.myDayDate, "2026-12-01")

        var editedFirst = parsed.checklistItems[0]
        editedFirst.isChecked = false
        let sibling = parsed.checklistItems[1]

        let updatedJson = TodoJson.updateTaskJson(
            existingRawJson: raw,
            checklistItems: .set([
                editedFirst,
                sibling,
                TodoChecklistItem(id: "step-3", displayName: "发送邮件", isChecked: false),
            ])
        )
        let obj = try XCTUnwrap(TodoJson.jsonObject(from: updatedJson))
        let arr = try XCTUnwrap(obj["checklistItems"] as? [[String: Any]])
        XCTAssertEqual(arr.count, 4)
        XCTAssertEqual(arr[0]["extraMeta"] as? String, "keep-edited")
        XCTAssertEqual(arr[0]["createdDateTime"] as? String, "2026-12-01T08:00:00Z")
        XCTAssertEqual(arr[0]["isChecked"] as? Bool, false)
        XCTAssertEqual(arr[1]["siblingTag"] as? String, "keep-sibling")
        XCTAssertEqual((arr[3]["hiddenCode"] as? NSNumber)?.intValue, 42)
        XCTAssertNotNil(obj["recurrence"])
        XCTAssertNotNil(obj["reminderDateTime"])
        XCTAssertNotNil(obj["linkedResources"])

        let simpleRaw = #"{"title":"无隐藏项","status":"notStarted","checklistItems":[{"id":"s1","displayName":"唯一","isChecked":false}]}"#
        let clearedJson = TodoJson.updateTaskJson(existingRawJson: simpleRaw, checklistItems: .set([]))
        let clearedObj = try XCTUnwrap(TodoJson.jsonObject(from: clearedJson))
        XCTAssertNil(clearedObj["checklistItems"])
    }

    func testPgJsonbSizeCheckAllows61KbNoteAndRejectsDenseChecklistOver65536Bytes() throws {
        let note61k = String(repeating: "a", count: 61_000)
        let validJson = TodoJson.buildNewTaskJson(title: "大备注测试", noteText: note61k)
        XCTAssertTrue(TodoJson.fitsMutationPayloadLimit(validJson))

        let denseItems = (1 ... 1205).map { i in
            TodoChecklistItem(id: "\(i)", displayName: "a", isChecked: false)
        }
        let denseTask = TodoJson.updateTaskJson(
            existingRawJson: TodoJson.buildNewTaskJson(title: "清单"),
            checklistItems: .set(denseItems)
        )
        let compactBytes = denseTask.utf8.count
        let pgJsonbBytes = try XCTUnwrap(TodoJson.estimatePgJsonbTextBytes(denseTask))
        XCTAssertLessThanOrEqual(compactBytes, 60_000)
        XCTAssertGreaterThan(pgJsonbBytes, 65_536)
        XCTAssertFalse(TodoJson.fitsMutationPayloadLimit(denseTask))
    }

    func testBuildListJsonPreservesExactGroupIdWhitespaceAndRestrictsKeys() throws {
        let paddedId = " grp-spaced "
        let initialRaw = #"{"title":"旧清单","extraKey":"should-drop","group":{"id":"\#(paddedId)","name":"工作"}}"#

        let renamedKeepGroup = try XCTUnwrap(TodoJson.jsonObject(from: TodoJson.buildListJson(title: "新清单", existingRawJson: initialRaw)))
        XCTAssertEqual(renamedKeepGroup["title"] as? String, "新清单")
        XCTAssertNil(renamedKeepGroup["extraKey"])
        XCTAssertEqual((renamedKeepGroup["group"] as? [String: Any])?["id"] as? String, paddedId)
        XCTAssertEqual((renamedKeepGroup["group"] as? [String: Any])?["name"] as? String, "工作")

        let emojiId = String(repeating: "🚀", count: 128)
        XCTAssertEqual(emojiId.unicodeScalars.count, 128)
        let unicodeList = try XCTUnwrap(
            TodoJson.jsonObject(
                from: TodoJson.buildListJson(
                    title: "Unicode",
                    group: .set(TodoListGroupRef(id: emojiId, name: "分组"))
                )
            )
        )
        XCTAssertEqual((unicodeList["group"] as? [String: Any])?["id"] as? String, emojiId)

        let ungrouped = try XCTUnwrap(
            TodoJson.jsonObject(
                from: TodoJson.buildListJson(title: "新清单", existingRawJson: initialRaw, group: .set(nil))
            )
        )
        XCTAssertEqual(ungrouped["title"] as? String, "新清单")
        XCTAssertNil(ungrouped["group"])
    }

    func testDateBucketsUseGregorianEvenWhenPassedBuddhistCalendar() throws {
        var buddhist = Calendar(identifier: .buddhist)
        buddhist.timeZone = TimeZone(identifier: "Asia/Bangkok")!
        let gregorian = TodoDateUtils.gregorianCalendar(timeZone: buddhist.timeZone)
        let today = try XCTUnwrap(TodoDateUtils.date(fromKey: "2026-12-01", calendar: gregorian))

        // Passing a non-Gregorian calendar must still produce Gregorian YYYY-MM-DD (not 2569-12-01).
        XCTAssertEqual(TodoDateUtils.dateKey(from: today, calendar: buddhist), "2026-12-01")
        XCTAssertEqual(TodoDateUtils.todayKey(today: today, calendar: buddhist), "2026-12-01")
        XCTAssertEqual(TodoDateUtils.tomorrowKey(today: today, calendar: buddhist), "2026-12-02")

        XCTAssertEqual(TodoDateUtils.bucketForDueDate("2026-11-30", today: today, calendar: buddhist), .overdue)
        XCTAssertEqual(TodoDateUtils.bucketForDueDate("2026-12-01", today: today, calendar: buddhist), .today)
        XCTAssertEqual(TodoDateUtils.bucketForDueDate("2026-12-02", today: today, calendar: buddhist), .tomorrow)
        XCTAssertEqual(TodoDateUtils.bucketForDueDate("2026-12-03", today: today, calendar: buddhist), .later)
        XCTAssertNil(TodoDateUtils.bucketForDueDate(nil, today: today, calendar: buddhist))

        let dayAfterTomorrow = TodoDateUtils.formatDueDisplay("2026-12-03", today: today, calendar: buddhist)
        XCTAssertEqual(dayAfterTomorrow?.label, "后天")
        XCTAssertEqual(dayAfterTomorrow?.tone, .upcoming)

        XCTAssertEqual(TodoDateUtils.formatHeaderDate(today: today, calendar: buddhist), "12月1日 周二")
    }

    func testRecurrenceEngineComputesNextOccurrencesAndShiftsReminders() throws {
        let friday = "2026-12-04"
        let weekdays = try XCTUnwrap(TodoRecurrenceEngine.buildRecurrence(preset: .weekdays, baseDateKey: friday))
        // Friday -> Monday
        XCTAssertEqual(TodoRecurrenceEngine.nextDueDateKey(from: friday, recurrence: weekdays), "2026-12-07")

        let daily = try XCTUnwrap(TodoRecurrenceEngine.buildRecurrence(preset: .daily, baseDateKey: "2026-12-31"))
        XCTAssertEqual(TodoRecurrenceEngine.nextDueDateKey(from: "2026-12-31", recurrence: daily), "2027-01-01")

        let monthly = try XCTUnwrap(TodoRecurrenceEngine.buildRecurrence(preset: .monthly, baseDateKey: "2026-01-31"))
        XCTAssertEqual(TodoRecurrenceEngine.nextDueDateKey(from: "2026-01-31", recurrence: monthly), "2026-02-28")

        let reminder = TodoDateTime(dateTime: "2026-12-04T09:30:00", timeZone: TimeZone.current.identifier)
        let shifted = try XCTUnwrap(
            TodoRecurrenceEngine.shiftedReminderDateTime(
                from: reminder,
                oldDueKey: "2026-12-04",
                nextDueKey: "2026-12-07"
            )
        )
        XCTAssertTrue(shifted.dateTime.hasPrefix("2026-12-07T09:30:00"))
    }

    func testRecurrenceEndDateNumberedRelativeMonthlyYearlyFirstDayAndLeadReminder() throws {
        // 1) endDate stops after final occurrence (inclusive)
        let endDateRec = TodoRecurrence(
            pattern: TodoRecurrencePattern(type: "daily", interval: 2),
            range: TodoRecurrenceRange(type: "endDate", startDate: "2026-12-01", endDate: "2026-12-05", numberOfOccurrences: nil),
            rawJson: #"{"pattern":{"type":"daily","interval":2},"range":{"type":"endDate","startDate":"2026-12-01","endDate":"2026-12-05"}}"#
        )
        XCTAssertEqual(TodoRecurrenceEngine.nextDueDateKey(from: "2026-12-03", recurrence: endDateRec), "2026-12-05")
        XCTAssertNil(TodoRecurrenceEngine.nextDueDateKey(from: "2026-12-05", recurrence: endDateRec))

        // 2) numbered stops after final occurrence
        let numberedRec = TodoRecurrence(
            pattern: TodoRecurrencePattern(type: "daily", interval: 1),
            range: TodoRecurrenceRange(type: "numbered", startDate: "2026-12-01", endDate: nil, numberOfOccurrences: 3),
            rawJson: #"{"pattern":{"type":"daily","interval":1},"range":{"type":"numbered","startDate":"2026-12-01","numberOfOccurrences":3}}"#
        )
        XCTAssertEqual(TodoRecurrenceEngine.nextDueDateKey(from: "2026-12-02", recurrence: numberedRec), "2026-12-03")
        XCTAssertNil(TodoRecurrenceEngine.nextDueDateKey(from: "2026-12-03", recurrence: numberedRec))

        // 3) relativeMonthly: 2nd Monday of next month (Jan 2027 -> Feb 2027)
        let relMonthly = TodoRecurrence(
            pattern: TodoRecurrencePattern(type: "relativeMonthly", interval: 1, daysOfWeek: ["monday"], index: "second"),
            range: nil,
            rawJson: #"{"pattern":{"type":"relativeMonthly","interval":1,"daysOfWeek":["monday"],"index":"second"}}"#
        )
        // Jan 11 2027 -> 2nd Monday of Feb 2027 is Feb 8, 2027
        XCTAssertEqual(TodoRecurrenceEngine.nextDueDateKey(from: "2027-01-11", recurrence: relMonthly), "2027-02-08")

        // 4) relativeYearly: last Friday of November
        let relYearly = TodoRecurrence(
            pattern: TodoRecurrencePattern(type: "relativeYearly", interval: 1, daysOfWeek: ["friday"], month: 11, index: "last"),
            range: nil,
            rawJson: #"{"pattern":{"type":"relativeYearly","interval":1,"daysOfWeek":["friday"],"month":11,"index":"last"}}"#
        )
        // 2026 -> Nov 26, 2027 is last Friday of Nov 2027
        XCTAssertEqual(TodoRecurrenceEngine.nextDueDateKey(from: "2026-11-27", recurrence: relYearly), "2027-11-26")

        // 5) multi-week weekly with firstDayOfWeek = monday
        // Sunday 2026-12-06 is the LAST day of Mon..Sun week, so interval=2 jumps to Wednesday 2026-12-16
        let biweeklyMon = TodoRecurrence(
            pattern: TodoRecurrencePattern(
                type: "weekly",
                interval: 2,
                daysOfWeek: ["sunday", "wednesday"],
                firstDayOfWeek: "monday"
            ),
            range: nil,
            rawJson: #"{"pattern":{"type":"weekly","interval":2,"daysOfWeek":["sunday","wednesday"],"firstDayOfWeek":"monday"}}"#
        )
        XCTAssertEqual(TodoRecurrenceEngine.nextDueDateKey(from: "2026-12-06", recurrence: biweeklyMon), "2026-12-16")
        XCTAssertTrue(biweeklyMon.isCustom)
        XCTAssertEqual(biweeklyMon.preset, .none)
        XCTAssertEqual(biweeklyMon.displayLabel, "每 2 周的周三、日")

        XCTAssertTrue(endDateRec.isCustom)
        XCTAssertEqual(endDateRec.preset, .none)
        XCTAssertEqual(endDateRec.displayLabel, "每 2 天 · 至 2026-12-05")

        XCTAssertTrue(numberedRec.isCustom)
        XCTAssertEqual(numberedRec.preset, .none)
        XCTAssertEqual(numberedRec.displayLabel, "每天 · 共 3 次")

        XCTAssertTrue(relMonthly.isCustom)
        XCTAssertEqual(relMonthly.preset, .none)
        XCTAssertEqual(relMonthly.displayLabel, "每月第 2 个周一")

        XCTAssertTrue(relYearly.isCustom)
        XCTAssertEqual(relYearly.preset, .none)
        XCTAssertEqual(relYearly.displayLabel, "每年 11 月最后一个周五")

        let multiDayWeekly = TodoRecurrence(
            pattern: TodoRecurrencePattern(type: "weekly", interval: 1, daysOfWeek: ["monday", "wednesday", "friday"]),
            range: nil,
            rawJson: #"{"pattern":{"type":"weekly","interval":1,"daysOfWeek":["monday","wednesday","friday"]}}"#
        )
        XCTAssertTrue(multiDayWeekly.isCustom)
        XCTAssertEqual(multiDayWeekly.preset, .none)
        XCTAssertEqual(multiDayWeekly.displayLabel, "每周一、三、五")

        // Verify updatingRange preserves unknown keys on range when decrementing occurrences without startDate
        let numberedWithExtra = TodoRecurrence(
            pattern: TodoRecurrencePattern(type: "daily", interval: 1),
            range: TodoRecurrenceRange(type: "numbered", startDate: nil, endDate: nil, numberOfOccurrences: 3),
            rawJson: #"{"pattern":{"type":"daily","interval":1},"range":{"type":"numbered","numberOfOccurrences":3,"recurrenceTimeZone":"Asia/Shanghai"}}"#
        )
        let advancedNumbered = try XCTUnwrap(TodoRecurrenceEngine.nextOccurrence(from: "2026-12-01", recurrence: numberedWithExtra))
        let advancedObj = try XCTUnwrap(TodoJson.jsonObject(from: advancedNumbered.nextRecurrence.rawJson))
        let advancedRange = try XCTUnwrap(advancedObj["range"] as? [String: Any])
        XCTAssertEqual(advancedRange["recurrenceTimeZone"] as? String, "Asia/Shanghai")
        XCTAssertEqual((advancedRange["numberOfOccurrences"] as? NSNumber)?.intValue, 2)

        // 6) reminder lead time (-1 day) preserved + Windows time zone resolution
        let leadReminder = TodoDateTime(dateTime: "2026-12-06T09:00:00", timeZone: "China Standard Time")
        let shiftedLead = try XCTUnwrap(
            TodoRecurrenceEngine.shiftedReminderDateTime(
                from: leadReminder,
                oldDueKey: "2026-12-07",
                nextDueKey: "2026-12-14"
            )
        )
        let cal = TodoDateUtils.gregorianCalendar()
        let shiftedInstant = try XCTUnwrap(TodoDateUtils.parseLocalDateTime(shiftedLead))
        XCTAssertEqual(TodoDateUtils.dateKey(from: shiftedInstant, calendar: cal), "2026-12-13")
        XCTAssertNotNil(TodoDateUtils.parseLocalDateTime(TodoDateTime(dateTime: "2026-12-06T09:00:00", timeZone: "Pacific Standard Time")))
    }

    func testResolveSharedDatabaseURLThrowsWhenAppGroupRequiredButUnavailable() {
        XCTAssertThrowsError(
            try TodoConfig.resolveSharedDatabaseURL(
                fileName: "test.sqlite",
                requireAppGroup: true,
                containerURLProvider: { _ in nil }
            )
        ) { error in
            guard case TodoSharedStorageError.appGroupUnavailable = error else {
                XCTFail("Expected appGroupUnavailable, got \(error)")
                return
            }
        }
    }

    func testUnresolvedActiveUidAndDstSafeReminderAndOver2000NumberedSeries() throws {
        // 1) Unresolved active UID must return nil from strict reader
        let suite = "yunle.todo.test.strict.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        TodoConfig.writeSharedActiveUidUnresolved(defaults: defaults)
        XCTAssertNil(TodoConfig.readSharedActiveUidStrict(defaults: defaults))
        TodoConfig.writeSharedActiveUid("uid-real-1", defaults: defaults)
        XCTAssertEqual(TodoConfig.readSharedActiveUidStrict(defaults: defaults), "uid-real-1")

        // 2) DST transition in America/New_York (spring forward on 2027-03-14) preserves 09:00 NY time
        let nyReminder = TodoDateTime(dateTime: "2027-03-08T09:00:00", timeZone: "America/New_York")
        let shiftedNY = try XCTUnwrap(
            TodoRecurrenceEngine.shiftedReminderDateTime(
                from: nyReminder,
                oldDueKey: "2027-03-08",
                nextDueKey: "2027-03-15"
            )
        )
        XCTAssertEqual(shiftedNY.dateTime, "2027-03-15T09:00:00")
        XCTAssertEqual(shiftedNY.timeZone, "America/New_York")

        // 3) Numbered series > 2000 occurrences terminates accurately at final occurrence
        let longNumbered = TodoRecurrence(
            pattern: TodoRecurrencePattern(type: "daily", interval: 1),
            range: TodoRecurrenceRange(type: "numbered", startDate: "2026-01-01", endDate: nil, numberOfOccurrences: 2005),
            rawJson: #"{"pattern":{"type":"daily","interval":1},"range":{"type":"numbered","startDate":"2026-01-01","numberOfOccurrences":2005}}"#
        )
        // Occurrence 2005 for startDate 2026-01-01 (+2004 days): 2031-06-28
        let cal = TodoDateUtils.gregorianCalendar()
        let start = try XCTUnwrap(TodoDateUtils.date(fromKey: "2026-01-01", calendar: cal))
        let lastOccDate = try XCTUnwrap(cal.date(byAdding: .day, value: 2004, to: start))
        let prevOccDate = try XCTUnwrap(cal.date(byAdding: .day, value: 2003, to: start))
        let prevKey = TodoDateUtils.dateKey(from: prevOccDate, calendar: cal)
        let lastKey = TodoDateUtils.dateKey(from: lastOccDate, calendar: cal)
        XCTAssertEqual(TodoRecurrenceEngine.nextDueDateKey(from: prevKey, recurrence: longNumbered), lastKey)
        XCTAssertNil(TodoRecurrenceEngine.nextDueDateKey(from: lastKey, recurrence: longNumbered))
    }

    func testReminderRequestCategoryUidEveningRolloverAndCustomRecurrenceLabel() throws {
        let task = TodoTaskItem(
            id: "task-reminder-1",
            version: 1,
            value: TodoTaskValue(title: "检查发布清单", status: .notStarted, rawJson: "{}"),
            updatedAt: "2026-12-04T10:00:00Z"
        )
        let cal = TodoDateUtils.gregorianCalendar()
        let fireDate = Date(timeIntervalSince1970: 1_800_000_000)
        let req = SharedReminderHelper.makeRequest(for: task, fireDate: fireDate, uid: "uid-notify-1")
        XCTAssertEqual(req.content.categoryIdentifier, SharedReminderHelper.categoryIdentifier)
        XCTAssertEqual(req.content.userInfo["uid"] as? String, "uid-notify-1")
        XCTAssertEqual(req.content.userInfo["taskId"] as? String, "task-reminder-1")

        let beforeEvening = try XCTUnwrap(cal.date(from: DateComponents(year: 2026, month: 12, day: 4, hour: 19, minute: 30)))
        let sameDayPreset = TodoDateUtils.nextEveningReminderPreset(now: beforeEvening, calendar: cal)
        XCTAssertEqual(sameDayPreset.label, "今晚 20:00")
        XCTAssertEqual(TodoDateUtils.dateKey(from: sameDayPreset.date, calendar: cal), "2026-12-04")
        XCTAssertEqual(cal.component(.hour, from: sameDayPreset.date), 20)

        let afterEvening = try XCTUnwrap(cal.date(from: DateComponents(year: 2026, month: 12, day: 4, hour: 20, minute: 15)))
        let nextDayPreset = TodoDateUtils.nextEveningReminderPreset(now: afterEvening, calendar: cal)
        XCTAssertEqual(nextDayPreset.label, "明晚 20:00")
        XCTAssertEqual(TodoDateUtils.dateKey(from: nextDayPreset.date, calendar: cal), "2026-12-05")
        XCTAssertEqual(cal.component(.hour, from: nextDayPreset.date), 20)

        let customRecurrence = TodoRecurrence(
            pattern: TodoRecurrencePattern(type: "daily", interval: 2),
            range: nil,
            rawJson: #"{"pattern":{"type":"daily","interval":2}}"#
        )
        XCTAssertEqual(customRecurrence.preset, .none)
        XCTAssertEqual(customRecurrence.displayLabel, "每 2 天")

        let now = try XCTUnwrap(cal.date(from: DateComponents(year: 2026, month: 12, day: 28, hour: 10, minute: 0)))
        let futureReminder = TodoDateTime(dateTime: "2027-01-14T12:30:00", timeZone: cal.timeZone.identifier)
        XCTAssertEqual(
            TodoDateUtils.formatReminderDisplay(futureReminder, now: now, omitDateMatchingDueKey: "2027-01-14"),
            "12:30"
        )
        XCTAssertEqual(
            TodoDateUtils.formatReminderDisplay(futureReminder, now: now, omitDateMatchingDueKey: "2027-01-15"),
            "2027/1/14 12:30"
        )
        XCTAssertEqual(
            TodoDateUtils.formatReminderDisplay(futureReminder, now: now, omitDateMatchingDueKey: nil),
            "2027/1/14 12:30"
        )

        let multiTask = TodoTaskValue(
            title: "多提醒",
            status: .notStarted,
            reminderDateTime: TodoDateTime(dateTime: "2027-01-14T18:30:00", timeZone: cal.timeZone.identifier),
            isReminderOn: true,
            additionalReminders: [
                TodoReminderEntry(id: "rem-noon", dateTime: "2027-01-14T12:30:00", timeZone: cal.timeZone.identifier),
                TodoReminderEntry(id: "rem-dup", dateTime: "2027-01-14T12:30:00", timeZone: cal.timeZone.identifier),
            ],
            rawJson: "{}"
        )
        XCTAssertEqual(multiTask.effectiveReminders.count, 2)
        XCTAssertEqual(multiTask.effectiveReminders[0].dateTime, "2027-01-14T12:30:00")
        XCTAssertEqual(
            TodoDateUtils.formatTaskRemindersDisplay(for: multiTask, now: now, omitDateMatchingDueKey: "2027-01-14"),
            "12:30 +1"
        )
        let req2 = SharedReminderHelper.makeRequest(for: task, fireDate: fireDate, reminderId: "rem-2", uid: "uid-notify-1")
        XCTAssertEqual(req2.identifier, "yunle-todo-reminder-task-reminder-1-rem-2")
        XCTAssertEqual(req2.content.userInfo["reminderId"] as? String, "rem-2")
        XCTAssertTrue(SharedReminderHelper.identifierMatchesTask(req2.identifier, taskId: task.id))
        XCTAssertEqual(SharedReminderHelper.reminderIdentifier(forTaskId: task.id), "yunle-todo-reminder-task-reminder-1")

        let roundTripRaw = TodoJson.buildNewTaskJson(
            title: "双提醒",
            reminderDateTime: TodoDateTime(dateTime: "2027-01-14T12:30:00", timeZone: "Asia/Shanghai"),
            isReminderOn: true,
            additionalReminders: [
                TodoReminderEntry(id: "rem-eve", dateTime: "2027-01-14T18:30:00", timeZone: "Asia/Shanghai"),
            ]
        )
        let roundTripParsed = try XCTUnwrap(TodoJson.parseTaskValue(roundTripRaw))
        XCTAssertEqual(roundTripParsed.additionalReminders.count, 1)
        XCTAssertEqual(roundTripParsed.additionalReminders[0].id, "rem-eve")

        let singleUpdatedRaw = TodoJson.updateTaskJson(
            existingRawJson: roundTripRaw,
            reminders: .set([TodoReminderEntry(id: "rem-eve", dateTime: "2027-01-14T18:30:00", timeZone: "Asia/Shanghai")])
        )
        let singleUpdatedObj = try XCTUnwrap(TodoJson.jsonObject(from: singleUpdatedRaw))
        XCTAssertNil(singleUpdatedObj["additionalReminders"])
        XCTAssertEqual((singleUpdatedObj["reminderDateTime"] as? [String: Any])?["dateTime"] as? String, "2027-01-14T18:30:00")
    }

    func testTagsNormalizationJsonRoundTripSearchAndCustomRecurrenceBuilder() throws {
        let longTag = String(repeating: "a", count: 40)
        let normalized = TodoTagHelper.normalize(["  工作 ", "", "Work", "work", longTag, "采购"])
        XCTAssertEqual(normalized, ["工作", "Work", String(repeating: "a", count: 32), "采购"])

        let tooMany = (1...25).map { "tag-\($0)" }
        XCTAssertEqual(TodoTagHelper.normalize(tooMany).count, TodoTagHelper.maxCount)

        let rawTask = #"{"title":"标签测试","status":"notStarted","customTagExtra":9,"tags":[" Work ","work","买菜"]}"#
        let parsedTask = try XCTUnwrap(TodoJson.parseTaskValue(rawTask))
        XCTAssertEqual(parsedTask.tags, [" Work ", "work", "买菜"])
        XCTAssertEqual(TodoTagHelper.readTaskTags(parsedTask.tags), ["Work", "买菜"])

        let legacyRawTask = #"{"title":"旧标签","status":"notStarted","categories":["Legacy","work"]}"#
        let parsedLegacyTask = try XCTUnwrap(TodoJson.parseTaskValue(legacyRawTask))
        XCTAssertEqual(parsedLegacyTask.tags, ["Legacy", "work"])
        let migratedUnchangedRaw = TodoJson.updateTaskJson(existingRawJson: legacyRawTask, title: "新标题")
        let migratedUnchangedObj = try XCTUnwrap(TodoJson.jsonObject(from: migratedUnchangedRaw))
        XCTAssertEqual(migratedUnchangedObj["tags"] as? [String], ["Legacy", "work"])
        XCTAssertNil(migratedUnchangedObj["categories"])

        let exportedLegacyObj = TodoJson.recordToJsonObject(
            TodoRecord(
                id: "legacy-rec",
                kind: .task,
                version: 1,
                valueJson: legacyRawTask,
                updatedAt: "2026-12-10T00:00:00Z",
                deletedAt: nil
            )
        )
        let exportedValue = try XCTUnwrap(exportedLegacyObj["value"] as? [String: Any])
        XCTAssertEqual(exportedValue["tags"] as? [String], ["Legacy", "work"])
        XCTAssertNil(exportedValue["categories"])

        let updatedRaw = TodoJson.updateTaskJson(existingRawJson: rawTask, tags: .set(["  ", "生活", "LIFE"]))
        let updatedObj = try XCTUnwrap(TodoJson.jsonObject(from: updatedRaw))
        XCTAssertEqual(updatedObj["customTagExtra"] as? Int, 9)
        XCTAssertEqual(updatedObj["tags"] as? [String], ["生活", "LIFE"])
        XCTAssertNil(updatedObj["categories"])

        let clearedRaw = TodoJson.updateTaskJson(existingRawJson: updatedRaw, tags: .set([]))
        let clearedObj = try XCTUnwrap(TodoJson.jsonObject(from: clearedRaw))
        XCTAssertNil(clearedObj["tags"])
        XCTAssertNil(clearedObj["categories"])
        XCTAssertEqual(clearedObj["customTagExtra"] as? Int, 9)

        let taskItem = TodoTaskItem(
            id: "task-cat",
            version: 1,
            value: parsedTask,
            updatedAt: "2026-12-10T00:00:00Z"
        )
        XCTAssertTrue(TodoSearchHelper.matches(taskItem, query: "买菜", listTitles: [:]))
        XCTAssertFalse(TodoSearchHelper.matches(taskItem, query: "不存在", listTitles: [:]))

        let prev = TodoRecurrence(
            pattern: TodoRecurrencePattern(type: "relativeMonthly", interval: 1, daysOfWeek: ["monday"], index: "second"),
            range: TodoRecurrenceRange(type: "numbered", startDate: "2026-12-01", numberOfOccurrences: 5),
            rawJson: #"{"rootExtra":1,"pattern":{"type":"relativeMonthly","interval":1,"daysOfWeek":["monday"],"index":"second","patternExtra":"keep"},"range":{"type":"numbered","startDate":"2026-12-01","numberOfOccurrences":5,"rangeExtra":"tz"}}"#
        )
        let customWeekly = TodoRecurrenceEngine.buildCustomRecurrence(
            unit: .weekly,
            interval: 2,
            daysOfWeek: ["friday", "monday"],
            endMode: .endDate,
            endDateKey: "2027-01-31",
            baseDateKey: "2026-12-01",
            existing: prev
        )
        XCTAssertEqual(customWeekly.pattern.type, "weekly")
        XCTAssertEqual(customWeekly.pattern.interval, 2)
        XCTAssertEqual(customWeekly.pattern.daysOfWeek, ["monday", "friday"])
        XCTAssertTrue(customWeekly.isCustom)
        XCTAssertEqual(customWeekly.displayLabel, "每 2 周的周一、五 · 至 2027-01-31")
        let customObj = try XCTUnwrap(TodoJson.jsonObject(from: customWeekly.rawJson))
        XCTAssertEqual(customObj["rootExtra"] as? Int, 1)
        let customPattern = try XCTUnwrap(customObj["pattern"] as? [String: Any])
        XCTAssertEqual(customPattern["patternExtra"] as? String, "keep")
        XCTAssertNil(customPattern["index"])
        let customRange = try XCTUnwrap(customObj["range"] as? [String: Any])
        XCTAssertEqual(customRange["rangeExtra"] as? String, "tz")
        XCTAssertNil(customRange["numberOfOccurrences"])
        XCTAssertEqual(customRange["endDate"] as? String, "2027-01-31")

        let customNumbered = TodoRecurrenceEngine.buildCustomRecurrence(
            unit: .monthly,
            interval: 150,
            endMode: .numbered,
            numberOfOccurrences: 1200,
            baseDateKey: "2026-12-15",
            existing: customWeekly
        )
        XCTAssertEqual(customNumbered.pattern.interval, 99)
        XCTAssertEqual(customNumbered.pattern.dayOfMonth, 15)
        XCTAssertEqual(customNumbered.pattern.daysOfWeek, [])
        XCTAssertEqual(customNumbered.range?.type, "numbered")
        XCTAssertEqual(customNumbered.range?.numberOfOccurrences, 999)
        XCTAssertEqual(customNumbered.displayLabel, "每 99 个月 · 共 999 次")

        // Editing a 31st-of-month recurrence on Feb 28 preserves dayOfMonth=31
        let monthly31 = TodoRecurrence(
            pattern: TodoRecurrencePattern(type: "absoluteMonthly", interval: 1, dayOfMonth: 31),
            range: TodoRecurrenceRange(type: "noEnd", startDate: "2026-01-31"),
            rawJson: #"{"pattern":{"type":"absoluteMonthly","interval":1,"dayOfMonth":31},"range":{"type":"noEnd","startDate":"2026-01-31"}}"#
        )
        let editedFeb28 = TodoRecurrenceEngine.buildCustomRecurrence(
            unit: .monthly,
            interval: 2,
            endMode: .noEnd,
            baseDateKey: "2026-02-28",
            existing: monthly31
        )
        XCTAssertEqual(editedFeb28.pattern.type, "absoluteMonthly")
        XCTAssertEqual(editedFeb28.pattern.dayOfMonth, 31)
        XCTAssertEqual(editedFeb28.pattern.interval, 2)

        // Editing end condition on a relativeMonthly recurrence preserves relativeMonthly pattern
        let relPrev = TodoRecurrence(
            pattern: TodoRecurrencePattern(type: "relativeMonthly", interval: 1, daysOfWeek: ["monday"], index: "second"),
            range: TodoRecurrenceRange(type: "noEnd", startDate: "2026-12-01"),
            rawJson: #"{"pattern":{"type":"relativeMonthly","interval":1,"daysOfWeek":["monday"],"index":"second"},"range":{"type":"noEnd","startDate":"2026-12-01"}}"#
        )
        let relEdited = TodoRecurrenceEngine.buildCustomRecurrence(
            unit: .monthly,
            interval: 1,
            endMode: .endDate,
            endDateKey: "2027-06-30",
            baseDateKey: "2026-12-01",
            existing: relPrev
        )
        XCTAssertEqual(relEdited.pattern.type, "relativeMonthly")
        XCTAssertEqual(relEdited.pattern.index, "second")
        XCTAssertEqual(relEdited.pattern.daysOfWeek, ["monday"])
        XCTAssertEqual(relEdited.range?.endDate, "2027-06-30")

        // Editing end condition on a Sunday-anchored weekly recurrence preserves firstDayOfWeek: "sunday"
        let sundayWeekly = TodoRecurrence(
            pattern: TodoRecurrencePattern(type: "weekly", interval: 2, daysOfWeek: ["sunday", "monday"], firstDayOfWeek: "sunday"),
            range: TodoRecurrenceRange(type: "noEnd", startDate: "2026-12-01"),
            rawJson: #"{"pattern":{"type":"weekly","interval":2,"daysOfWeek":["sunday","monday"],"firstDayOfWeek":"sunday"},"range":{"type":"noEnd","startDate":"2026-12-01"}}"#
        )
        let sundayEdited = TodoRecurrenceEngine.buildCustomRecurrence(
            unit: .weekly,
            interval: 2,
            daysOfWeek: ["sunday", "monday"],
            endMode: .endDate,
            endDateKey: "2027-02-01",
            baseDateKey: "2026-12-06",
            existing: sundayWeekly
        )
        XCTAssertEqual(sundayEdited.pattern.firstDayOfWeek, "sunday")
        XCTAssertEqual(sundayEdited.pattern.daysOfWeek, ["monday", "sunday"])

        // Editing end condition when existing weekly recurrence omits firstDayOfWeek preserves absence & Sunday-week semantics
        let noFirstDayWeekly = TodoRecurrence(
            pattern: TodoRecurrencePattern(type: "weekly", interval: 2, daysOfWeek: ["monday"], firstDayOfWeek: nil),
            range: TodoRecurrenceRange(type: "noEnd", startDate: "2026-12-01"),
            rawJson: #"{"pattern":{"type":"weekly","interval":2,"daysOfWeek":["monday"]},"range":{"type":"noEnd","startDate":"2026-12-01"}}"#
        )
        let noFirstDayEdited = TodoRecurrenceEngine.buildCustomRecurrence(
            unit: .weekly,
            interval: 2,
            daysOfWeek: ["monday"],
            endMode: .endDate,
            endDateKey: "2027-02-01",
            baseDateKey: "2026-12-13",
            existing: noFirstDayWeekly
        )
        XCTAssertNil(noFirstDayEdited.pattern.firstDayOfWeek)
        let noFirstDayObj = try XCTUnwrap(TodoJson.jsonObject(from: noFirstDayEdited.rawJson))
        let noFirstDayPattern = try XCTUnwrap(noFirstDayObj["pattern"] as? [String: Any])
        XCTAssertNil(noFirstDayPattern["firstDayOfWeek"])
        XCTAssertEqual(
            TodoRecurrenceEngine.nextOccurrence(from: "2026-12-13", recurrence: noFirstDayEdited)?.dueDateKey,
            "2026-12-14"
        )
    }

    func testTagHelperHashPrefixesUnicodeNfcLegacyReadAndColors() throws {
        XCTAssertEqual(
            TodoTagHelper.normalize([" ＃ #Work ", "Work", "Cafe\u{0301}", "Caf\u{00E9}", "#  "]),
            ["Work", "Caf\u{00E9}"]
        )

        let p32 = String(repeating: "a", count: 32)
        XCTAssertEqual(TodoTagHelper.normalize(["\(p32)1", "\(p32)2"]), [p32])

        XCTAssertFalse(TodoTagHelper.matchesSearch(tags: ["Work"], query: "#"))
        XCTAssertFalse(TodoTagHelper.matchesSearch(tags: ["Work"], query: "  ＃ "))
        XCTAssertTrue(TodoTagHelper.matchesSearch(tags: ["Work"], query: "#wor"))

        XCTAssertEqual(TodoTagHelper.colorIndex(for: "红色类别"), 0)
        XCTAssertEqual(TodoTagHelper.colorIndex(for: "Red category"), 0)
        XCTAssertEqual(TodoTagHelper.colorIndex(for: "blue"), 4)
        XCTAssertEqual(TodoTagHelper.colorIndex(for: "工作"), TodoTagHelper.colorIndex(for: "#工作"))

        let legacyLong = String(repeating: "旧", count: 40)
        let parsedLegacy = try XCTUnwrap(TodoJson.parseTaskValue(
            #"{"title":"旧标签","status":"notStarted","categories":["\#(legacyLong)","Work"]}"#
        ))
        XCTAssertEqual(parsedLegacy.tags, [legacyLong, "Work"])

        let tooLongAdd = TodoTagHelper.mergeNewTag(
            existing: parsedLegacy.tags,
            rawInput: String(repeating: "新", count: 33)
        )
        XCTAssertNotNil(tooLongAdd.error)
        XCTAssertEqual(tooLongAdd.next, parsedLegacy.tags)

        let validAdd = TodoTagHelper.mergeNewTag(
            existing: parsedLegacy.tags,
            rawInput: " #P0 "
        )
        XCTAssertNil(validAdd.error)
        XCTAssertEqual(validAdd.next, [legacyLong, "Work", "P0"])
    }

    func testQuickAddTagParsingAutocompleteAndGroupTasksByTag() {
        XCTAssertEqual(
            TodoTagHelper.parseQuickAddTags("修复崩溃 #iOS #后端"),
            TodoQuickAddParseResult(title: "修复崩溃", tags: ["iOS", "后端"])
        )
        XCTAssertEqual(
            TodoTagHelper.parseQuickAddTags("准备发布 ＃iOS #Release", presetTags: ["ios"]),
            TodoQuickAddParseResult(title: "准备发布", tags: ["ios", "Release"])
        )
        XCTAssertEqual(
            TodoTagHelper.parseQuickAddTags("看 https://a.com#x 与 C# 文档 #Dev"),
            TodoQuickAddParseResult(title: "看 https://a.com#x 与 C# 文档", tags: ["Dev"])
        )
        XCTAssertEqual(
            TodoTagHelper.parseQuickAddTags("  #工作  ", presetTags: ["P0"]),
            TodoQuickAddParseResult(title: "#工作", tags: ["P0"])
        )

        let trailing = TodoTagHelper.detectTrailingTagQuery("Task #io")
        XCTAssertEqual(trailing?.query, "io")
        XCTAssertNil(TodoTagHelper.detectTrailingTagQuery("Check https://a.com#io"))
        XCTAssertEqual(
            TodoTagHelper.autocompleteCandidates(
                query: "io",
                groupTags: ["Android", "iOS"],
                existingTags: ["iOS", "ios-ci", "Work"],
                excludeTags: ["Android"]
            ),
            ["iOS", "ios-ci"]
        )
        XCTAssertEqual(TodoTagHelper.applyTagAutocomplete("Task #io", selectedTag: "iOS"), "Task #iOS ")

        struct Item {
            let id: String
            let tags: [String]
        }
        let buckets = TodoTagHelper.groupTasksByTag(
            [
                Item(id: "1", tags: ["Work", "iOS"]),
                Item(id: "2", tags: ["Frontend"]),
                Item(id: "3", tags: []),
            ],
            tagsForItem: \.tags,
            groupTags: ["iOS", "P1"],
            tagFilter: .all
        )
        let colors = TodoTagHelper.groupTasksByTag(
            ["蓝色类别", "Work", "红色类别", "iOS", "红色类别"].enumerated().map { Item(id: String($0.offset), tags: [$0.element]) },
            tagsForItem: \.tags, groupTags: ["iOS"]
        )
        XCTAssertEqual(colors.map(\.label), ["iOS", "红色类别", "蓝色类别", "Work"])
        XCTAssertEqual(colors[1].items.map(\.id), ["2", "4"])
        XCTAssertEqual(buckets.map(\.label), ["iOS", "P1", "Frontend", "未分类"])
        XCTAssertEqual(buckets.map { $0.items.map(\.id) }, [["1"], [], ["2"], ["3"]])
        XCTAssertEqual(buckets.map(\.isPinned), [true, true, false, false])
        XCTAssertEqual(buckets.map(\.isUncategorized), [false, false, false, true])
    }
}

extension TodoJsonAndDateTests {
    @MainActor
    func testTagColorPreferenceFollowsAccountAndCanReset() throws {
        let suite = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let prefs = TagColorPreferences(defaults: defaults)
        prefs.activate("a")
        let automatic = TodoTagHelper.colorIndex(for: "Work")
        XCTAssertEqual(prefs.colorIndex(for: "Work"), automatic)
        XCTAssertNil(prefs.selection("Work"))
        let edited = expectation(description: "The matching tag refreshes")
        withObservationTracking {
            _ = prefs.colorIndex(for: "work")
        } onChange: {
            edited.fulfill()
        }
        prefs.set(0, for: "Work", owner: "a")
        wait(for: [edited], timeout: 1)
        XCTAssertEqual(prefs.selection("work"), 0)
        XCTAssertEqual(prefs.colorIndex(for: "WORK"), 0)
        XCTAssertNil(prefs.selection("#Work"))
        XCTAssertEqual(prefs.colorIndex(for: "#Work"), automatic)
        let switched = expectation(description: "Switching accounts refreshes the tag")
        withObservationTracking {
            _ = prefs.colorIndex(for: "Work")
        } onChange: {
            switched.fulfill()
        }
        prefs.activate("b")
        wait(for: [switched], timeout: 1)
        prefs.set(3, for: "Work", owner: "a")
        XCTAssertNil(prefs.selection("work"))
        XCTAssertEqual(prefs.colorIndex(for: "Work"), automatic)
        prefs.activate("a")
        XCTAssertEqual(prefs.selection("WORK"), 0)
        prefs.set(nil, for: "work", owner: "a")
        XCTAssertNil(prefs.selection("Work"))
        XCTAssertEqual(prefs.colorIndex(for: "WORK"), automatic)
        withObservationTracking {
            _ = prefs.colorIndex(for: "Work")
        } onChange: {
            XCTFail("Duplicate and unrelated changes should not invalidate the Work tag")
        }
        prefs.set(nil, for: "WORK", owner: "a")
        prefs.set(1, for: "Home", owner: "a")
    }

    private func makeTestCGImage(width: Int, height: Int, opaque: Bool = false) throws -> CGImage {
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        let bitmapInfo = (opaque ? CGImageAlphaInfo.noneSkipLast : CGImageAlphaInfo.premultipliedLast).rawValue
        guard let ctx = CGContext(
            data: nil,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: colorSpace,
            bitmapInfo: bitmapInfo
        ) else {
            XCTFail("Failed to allocate test CGContext")
            throw SmartAddImageError.invalidImage
        }
        if opaque {
            ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
            ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
        } else {
            ctx.clear(CGRect(x: 0, y: 0, width: width, height: height))
        }
        ctx.setFillColor(CGColor(red: 0.1, green: 0.4, blue: 0.9, alpha: opaque ? 1.0 : 0.8))
        ctx.fill(CGRect(x: min(40, width / 4), y: min(40, height / 4), width: max(1, width - 80), height: max(1, height - 80)))
        guard let image = ctx.makeImage() else {
            XCTFail("Failed to make test CGImage")
            throw SmartAddImageError.invalidImage
        }
        return image
    }

    private func makeTestPngData(width: Int, height: Int) throws -> Data {
        let image = try makeTestCGImage(width: width, height: height, opaque: false)
        let mutable = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(mutable, UTType.png.identifier as CFString, 1, nil) else {
            XCTFail("Failed to create PNG destination")
            return Data()
        }
        CGImageDestinationAddImage(dest, image, nil)
        XCTAssertTrue(CGImageDestinationFinalize(dest))
        return mutable as Data
    }

    func testSmartAddImageProcessorPreparesTransparentPngAndHonorsServerMaxBytes() throws {
        XCTAssertEqual(SmartAddImageProcessor.resolveEffectiveMaxBytes(serverMaxBytes: nil), 1_048_576)
        XCTAssertEqual(SmartAddImageProcessor.resolveEffectiveMaxBytes(serverMaxBytes: 512_000), 512_000)
        XCTAssertEqual(SmartAddImageProcessor.resolveEffectiveMaxBytes(serverMaxBytes: 9_999_999), 1_048_576)

        XCTAssertThrowsError(try SmartAddImageProcessor.prepareJPEG(from: Data()))
        XCTAssertThrowsError(try SmartAddImageProcessor.prepareJPEG(from: Data("not-an-image".utf8)))

        let png = try makeTestPngData(width: 2400, height: 1200)
        let prepared = try SmartAddImageProcessor.prepareJPEG(from: png, maxBytes: 512_000)
        XCTAssertEqual(prepared.width, 1536)
        XCTAssertEqual(prepared.height, 768)
        XCTAssertTrue(prepared.dataURL.hasPrefix("data:image/jpeg;base64,"))
        XCTAssertLessThanOrEqual(prepared.sizeBytes, 512_000)
        XCTAssertEqual([prepared.jpegData[0], prepared.jpegData[1]], [0xFF, 0xD8])
        XCTAssertEqual([prepared.jpegData[prepared.jpegData.count - 2], prepared.jpegData[prepared.jpegData.count - 1]], [0xFF, 0xD9])
    }

    #if os(iOS)
    func testSmartAddImageProcessorEncodesOpaqueAndTransparentUIImages() throws {
        let opaqueCG = try makeTestCGImage(width: 2000, height: 1000, opaque: true)
        let opaqueImage = UIImage(cgImage: opaqueCG)
        let opaqueEncoded = try SmartAddImageProcessor.encodeUIImageForPreparation(opaqueImage)
        XCTAssertEqual([opaqueEncoded[0], opaqueEncoded[1]], [0xFF, 0xD8])
        let preparedOpaque = try SmartAddImageProcessor.prepareJPEG(from: opaqueEncoded)
        XCTAssertEqual(preparedOpaque.width, 1536)
        XCTAssertEqual(preparedOpaque.height, 768)

        let smallAlphaCG = try makeTestCGImage(width: 200, height: 100, opaque: false)
        let smallAlphaImage = UIImage(cgImage: smallAlphaCG)
        let smallAlphaEncoded = try SmartAddImageProcessor.encodeUIImageForPreparation(smallAlphaImage)
        let preparedSmallAlpha = try SmartAddImageProcessor.prepareJPEG(from: smallAlphaEncoded)
        XCTAssertEqual(preparedSmallAlpha.width, 200)
        XCTAssertEqual(preparedSmallAlpha.height, 100)
        XCTAssertEqual([preparedSmallAlpha.jpegData[0], preparedSmallAlpha.jpegData[1]], [0xFF, 0xD8])

        let largeAlphaCG = try makeTestCGImage(width: 2000, height: 1000, opaque: false)
        let largeAlphaImage = UIImage(cgImage: largeAlphaCG)
        let largeAlphaEncoded = try SmartAddImageProcessor.encodeUIImageForPreparation(largeAlphaImage)
        XCTAssertEqual([largeAlphaEncoded[0], largeAlphaEncoded[1]], [0xFF, 0xD8])
        let preparedLargeAlpha = try SmartAddImageProcessor.prepareJPEG(from: largeAlphaEncoded)
        XCTAssertEqual(preparedLargeAlpha.width, 1536)
        XCTAssertEqual(preparedLargeAlpha.height, 768)
    }
    #endif

    func testSmartAddClipboardHelperMergePastedText() {
        XCTAssertNil(SmartAddClipboardHelper.mergePastedText(existing: "", pasted: "  \n\t "))
        XCTAssertEqual(
            SmartAddClipboardHelper.mergePastedText(existing: "   ", pasted: "  明早买牛奶 \n"),
            "明早买牛奶"
        )
        XCTAssertEqual(
            SmartAddClipboardHelper.mergePastedText(existing: "买牛奶", pasted: "  取快递\n "),
            "买牛奶\n取快递"
        )
        XCTAssertEqual(
            SmartAddClipboardHelper.mergePastedText(existing: "买牛奶\n", pasted: "取快递"),
            "买牛奶\n取快递"
        )
    }

    func testSmartAddImageProcessorComposeOcrText() {
        XCTAssertEqual(
            SmartAddImageProcessor.composeOcrText(ocrText: "  \n ", userNote: "   "),
            .empty
        )
        XCTAssertEqual(
            SmartAddImageProcessor.composeOcrText(
                ocrText: "明早九点开会\n明早九点开会\n  周五交月报  ",
                userNote: "只提取紧急事项"
            ),
            .ready("只提取紧急事项\n\n图片文字内容：\n明早九点开会\n周五交月报")
        )

        let hugeOcr = String(repeating: "待办", count: 1100)
        let overflow = SmartAddImageProcessor.composeOcrText(
            ocrText: hugeOcr,
            userNote: "保留标题",
            maxUTF16Length: 2000
        )
        if case let .needsReview(suggested, count) = overflow {
            XCTAssertGreaterThan(count, 2000)
            XCTAssertTrue(suggested.contains("保留标题"))
            XCTAssertTrue(suggested.contains(hugeOcr))
        } else {
            XCTFail("Expected needsReview for oversized OCR text")
        }
    }

    func testSmartAddApiClientImagePayloadEntitlementsAndRedirectRejection() async throws {
        nonisolated final class Recorder: @unchecked Sendable {
            private let lock = NSLock()
            private var requests: [(path: String, body: Data?)] = []

            func append(path: String, body: Data?) -> Int {
                lock.lock()
                defer { lock.unlock() }
                requests.append((path, body))
                return requests.count
            }

            func all() -> [(path: String, body: Data?)] {
                lock.lock()
                defer { lock.unlock() }
                return requests
            }
        }
        let recorder = Recorder()

        let entitlementsJson = #"""
        {
          "tier": "member",
          "membershipActive": true,
          "membershipStatus": "active",
          "limits": { "maxTasks": null },
          "smartAddImage": { "enabled": true, "maxImageBytes": 900000 },
          "usage": { "activeTasks": 1, "totalLiveTasks": 1, "totalLiveLists": 0 },
          "attachments": { "enabled": false, "maxUploadBytes": 10485760, "maxPerTask": 20, "quota": null }
        }
        """#

        let client = URLSessionTodoApiClient(
            apiOrigin: "https://todo-api.example.com",
            tokenProvider: { forceRefresh, _, _ in
                forceRefresh ? "refreshed-token" : "initial-token"
            },
            transport: { request in
                let callIndex = recorder.append(path: request.url?.path ?? "", body: request.httpBody)

                let url = request.url!
                if url.path == "/v1/todos/entitlements" {
                    let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Yunle-Todo-Subject": "u1"])!
                    return (Data(entitlementsJson.utf8), resp)
                }
                if callIndex == 2 {
                    let resp = HTTPURLResponse(url: url, statusCode: 401, httpVersion: nil, headerFields: nil)!
                    return (Data(#"{"error":"unauthorized","message":"expired"}"#.utf8), resp)
                }
                if callIndex == 3 {
                    let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Yunle-Todo-Subject": "u1"])!
                    return (Data(#"{"tasks":[{"title":"交月报","date":"2026-12-18","time":"","important":false}]}"#.utf8), resp)
                }
                let redirectResp = HTTPURLResponse(url: url, statusCode: 307, httpVersion: nil, headerFields: ["Location": "https://evil.example.com"])!
                return (Data(), redirectResp)
            }
        )

        let access = try await client.getEntitlements(refresh: true, expectedUid: "u1", expectedSessionId: "s1")
        XCTAssertEqual(access.smartAddImage, TodoSmartAddImageCapability(enabled: true, maxImageBytes: 900_000))

        // 401 refresh preserves immutable payload and requestId without slash escaping
        _ = try await client.smartAdd(
            text: "   ",
            imageDataURL: "data:image/jpeg;base64,/9j/4AAQ",
            today: "2026-12-17",
            uid: "u1",
            sessionId: "s1",
            requestId: "00000000-0000-4000-8000-000000000123"
        )
        let recorded = recorder.all()
        XCTAssertEqual(recorded.count, 3)
        XCTAssertEqual(recorded[1].body, recorded[2].body)
        let sentBodyText = try XCTUnwrap(recorded[1].body.flatMap { String(data: $0, encoding: .utf8) })
        XCTAssertFalse(sentBodyText.contains(#"\/"#))
        XCTAssertFalse(sentBodyText.contains(#""text""#))
        XCTAssertTrue(sentBodyText.contains(#""image":"data:image/jpeg;base64,/9j/4AAQ""#))

        // 307 redirect is explicitly rejected
        do {
            _ = try await client.smartAdd(
                text: "测试",
                imageDataURL: nil,
                today: "2026-12-17",
                uid: "u1",
                sessionId: "s1"
            )
            XCTFail("Expected redirect rejection")
        } catch let apiError as TodoApiError {
            XCTAssertEqual(apiError.code, "redirect_not_allowed")
            XCTAssertEqual(apiError.status, 307)
        }
    }

    func testSmartAddImageCapabilityStrictDecoding() {
        let cases: [(String, TodoSmartAddImageCapability?)] = [
            (#"{"smartAddImage":{"enabled":true,"maxImageBytes":900000}}"#, TodoSmartAddImageCapability(enabled: true, maxImageBytes: 900_000)),
            (#"{"smartAddImage":{"enabled":false,"maxImageBytes":1048576}}"#, TodoSmartAddImageCapability(enabled: false, maxImageBytes: 1_048_576)),
            (#"{"smartAddImage":{"enabled":1,"maxImageBytes":900000}}"#, TodoSmartAddImageCapability(enabled: false, maxImageBytes: 900_000)),
            (#"{"smartAddImage":{"enabled":"true","maxImageBytes":900000}}"#, TodoSmartAddImageCapability(enabled: false, maxImageBytes: 900_000)),
            (#"{"smartAddImage":{"enabled":0}}"#, TodoSmartAddImageCapability(enabled: false, maxImageBytes: 1_048_576)),
            (#"{"smartAddImage":null}"#, nil),
            (#"{}"#, nil),
            (#"{"smartAddImage":"true"}"#, nil),
            (#"{"smartAddImage":[true]}"#, nil),
        ]

        for (json, expected) in cases {
            let decoded = URLSessionTodoApiClient.decodeSmartAddImageCapability(from: Data(json.utf8))
            XCTAssertEqual(decoded, expected, "Mismatch for JSON: \(json)")
        }
    }

    func testSmartAddSubmissionPolicyFailClosedAndNoLocalFallback() {
        XCTAssertFalse(SmartAddSubmissionPolicy.canRecognize(
            busy: false,
            imageProcessing: false,
            isAuthenticated: true,
            isNotMember: false,
            textCount: 0,
            maxInputLength: 2000,
            hasTrimmedText: false,
            hasImage: true,
            mode: .cloud,
            localAvailable: false,
            cloudImageState: .unknown
        ))
        let pendingDisclosure = SmartAddSubmissionPolicy.disclosureText(
            draftsEmpty: true,
            mode: .cloud,
            localAvailable: false,
            hasImage: true,
            cloudImageState: .unknown
        )
        XCTAssertFalse(pendingDisclosure.contains("先在本机识别图片文字"))
        XCTAssertTrue(pendingDisclosure.contains("正在确认服务端识图能力"))

        if case .blocked = SmartAddSubmissionPolicy.decideSubmission(
            mode: .cloud,
            localAvailable: false,
            hasImage: true,
            cloudImageState: .unknown
        ) {
            // expected
        } else {
            XCTFail("Unknown cloud capability must block image submission")
        }

        if case .blocked = SmartAddSubmissionPolicy.decideSubmission(
            mode: .cloud,
            localAvailable: false,
            hasImage: true,
            cloudImageState: .unavailable
        ) {
            // expected
        } else {
            XCTFail("Unavailable cloud capability must block image submission")
        }

        XCTAssertEqual(
            SmartAddSubmissionPolicy.decideSubmission(
                mode: .cloud,
                localAvailable: false,
                hasImage: true,
                cloudImageState: .resolved(TodoSmartAddImageCapability(enabled: false, maxImageBytes: 1_048_576))
            ),
            .proceed(.cloudOcrText)
        )
        XCTAssertEqual(
            SmartAddSubmissionPolicy.decideSubmission(
                mode: .cloud,
                localAvailable: false,
                hasImage: true,
                cloudImageState: .resolved(TodoSmartAddImageCapability(enabled: true, maxImageBytes: 1_048_576))
            ),
            .proceed(.cloudDirectImage)
        )

        // When user explicitly selected .local and availability flips to false, never silently fall back to cloud.
        XCTAssertFalse(SmartAddSubmissionPolicy.canRecognize(
            busy: false,
            imageProcessing: false,
            isAuthenticated: true,
            isNotMember: false,
            textCount: 4,
            maxInputLength: 2000,
            hasTrimmedText: true,
            hasImage: true,
            mode: .local,
            localAvailable: false,
            cloudImageState: .resolved(TodoSmartAddImageCapability(enabled: true, maxImageBytes: 1_048_576))
        ))
        if case .blocked(let msg) = SmartAddSubmissionPolicy.decideSubmission(
            mode: .local,
            localAvailable: false,
            hasImage: true,
            cloudImageState: .resolved(TodoSmartAddImageCapability(enabled: true, maxImageBytes: 1_048_576))
        ) {
            XCTAssertTrue(msg.contains("云端识别"))
        } else {
            XCTFail("Unavailable local model must block instead of falling back to cloud")
        }
        let localUnavailableDisclosure = SmartAddSubmissionPolicy.disclosureText(
            draftsEmpty: true,
            mode: .local,
            localAvailable: false,
            hasImage: true,
            cloudImageState: .resolved(TodoSmartAddImageCapability(enabled: true, maxImageBytes: 1_048_576))
        )
        XCTAssertTrue(localUnavailableDisclosure.contains("不会自动切换云端"))
    }

    func testSmartAddImageSelectionStateHandlesAcquisitionRacesAndCancellation() {
        var state = SmartAddImageSelectionState()
        let imgA = PreparedSmartAddImage(jpegData: Data([0x01]), dataURL: "data:image/jpeg;base64,AQ==", width: 10, height: 10, sizeBytes: 1)
        let imgB = PreparedSmartAddImage(jpegData: Data([0x02]), dataURL: "data:image/jpeg;base64,Ag==", width: 20, height: 20, sizeBytes: 1)

        // Out-of-order acquisition: A starts, B starts, B completes, A arrives late.
        let ticketA = state.beginAcquisition(uid: "u1", sessionId: "s1")
        XCTAssertTrue(state.isProcessing)
        let ticketB = state.beginAcquisition(uid: "u1", sessionId: "s1")
        XCTAssertFalse(state.isValid(ticketA, currentUid: "u1", currentSessionId: "s1"))
        XCTAssertTrue(state.completeAcquisition(ticketB, image: imgB, name: "B", currentUid: "u1", currentSessionId: "s1"))
        XCTAssertFalse(state.completeAcquisition(ticketA, image: imgA, name: "A", currentUid: "u1", currentSessionId: "s1"))
        XCTAssertEqual(state.attachedImage, imgB)
        XCTAssertEqual(state.attachedImageName, "B")
        XCTAssertFalse(state.isProcessing)

        // Removal / clear during pending acquisition prevents resurrection.
        let ticketC = state.beginAcquisition(uid: "u1", sessionId: "s1")
        state.clear()
        XCTAssertFalse(state.isProcessing)
        XCTAssertNil(state.attachedImage)
        XCTAssertFalse(state.completeAcquisition(ticketC, image: imgA, name: "C", currentUid: "u1", currentSessionId: "s1"))
        XCTAssertNil(state.attachedImage)

        // Session change rejects completion and suppresses error surfacing.
        let ticketD = state.beginAcquisition(uid: "u1", sessionId: "s1")
        XCTAssertFalse(state.completeAcquisition(ticketD, image: imgA, name: "D", currentUid: "u2", currentSessionId: "s1"))
        XCTAssertFalse(state.failOrCancelAcquisition(ticketD, currentUid: "u2", currentSessionId: "s1"))
        XCTAssertFalse(state.isProcessing)
    }

    func testSmartAddFrozenSubmissionValidationAcrossCapabilityAndAvailabilityChanges() {
        // If user saw OCR-only disclosure (.cloudOcrText) and capability flips to enabled during preflight,
        // never silently upgrade to direct image upload — OCR-only stays valid.
        XCTAssertNil(SmartAddSubmissionPolicy.validateFrozenSubmissionAfterPreflight(
            frozenMode: .cloudOcrText,
            processingMode: .cloud,
            localAvailable: false,
            cloudImageState: .resolved(TodoSmartAddImageCapability(enabled: true, maxImageBytes: 1_048_576))
        ))

        // If user authorized direct image upload and capability turns disabled/unavailable mid-flight, reject cleanly.
        XCTAssertNotNil(SmartAddSubmissionPolicy.validateFrozenSubmissionAfterPreflight(
            frozenMode: .cloudDirectImage,
            processingMode: .cloud,
            localAvailable: false,
            cloudImageState: .resolved(TodoSmartAddImageCapability(enabled: false, maxImageBytes: 1_048_576))
        ))
        XCTAssertNotNil(SmartAddSubmissionPolicy.validateFrozenSubmissionAfterPreflight(
            frozenMode: .cloudDirectImage,
            processingMode: .cloud,
            localAvailable: false,
            cloudImageState: .unavailable
        ))
        XCTAssertNil(SmartAddSubmissionPolicy.validateFrozenSubmissionAfterPreflight(
            frozenMode: .cloudDirectImage,
            processingMode: .cloud,
            localAvailable: false,
            cloudImageState: .resolved(TodoSmartAddImageCapability(enabled: true, maxImageBytes: 1_048_576))
        ))

        // If user selected local model and availability turns false mid-flight, block instead of falling back to cloud.
        let localErr = SmartAddSubmissionPolicy.validateFrozenSubmissionAfterPreflight(
            frozenMode: .localFoundationModels,
            processingMode: .local,
            localAvailable: false,
            cloudImageState: .resolved(TodoSmartAddImageCapability(enabled: true, maxImageBytes: 1_048_576))
        )
        XCTAssertNotNil(localErr)
        XCTAssertTrue(localErr?.contains("云端识别") == true)
    }

    func testSmartAddRoutingAndDraftLifecycle() {
        XCTAssertFalse(SmartAddRouting.matchesTopic("", "工作"))
        XCTAssertFalse(SmartAddRouting.matchesTopic("   ", "工作"))
        XCTAssertFalse(SmartAddRouting.matchesTopic("买牛奶", "  "))
        XCTAssertFalse(SmartAddRouting.containsToken("build app", "UI"))
        XCTAssertTrue(SmartAddRouting.containsToken("优化UI界面", "UI"))
        XCTAssertFalse(SmartAddRouting.containsToken("curious task", "iOS"))
        XCTAssertTrue(SmartAddRouting.containsToken("修复iOS闪退", "iOS"))
        XCTAssertTrue(SmartAddRouting.matchesTopic("修复iOS闪退", "Bug"))

        let personalLists = [("a", "工作"), ("b", "购物")]
        XCTAssertEqual(SmartAddRouting.suggestList(title: "买牛奶", personalLists: personalLists), "b")
        XCTAssertEqual(SmartAddRouting.suggestList(title: "提交季度报告", personalLists: personalLists), "a")
        XCTAssertNil(SmartAddRouting.suggestList(title: "买开会用的水", personalLists: personalLists))
        XCTAssertNil(SmartAddRouting.suggestList(title: "工作", personalLists: personalLists + [("c", "工作")]))

        let longTag = String(repeating: "超", count: 33)
        let tags = SmartAddRouting.suggestTags(
            title: "修复iOS闪退并优化性能 #Bug",
            candidateTags: ["iOS", "Bug", "性能", "测试", longTag],
            explicitTags: ["Bug"],
            presetTag: "客户端"
        )
        XCTAssertEqual(tags, ["客户端", "iOS", "性能"])

        let combined = SmartAddRouting.normalizeCombinedTags(
            explicitTags: ["a", "b", "c", "d", "e", "f", "g", "h"],
            inheritedTags: ["A", "i", "j", "k"]
        )
        XCTAssertEqual(combined, ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"])

        var draft = SmartDraft(title: "开会", date: "2026-12-18", time: "09:00", important: true)
        draft.inherited = ["工作"]
        let uiId = draft.id
        let originalTaskId = draft.taskId
        let originalMutationId = draft.mutationId

        draft.markContentEdited()
        XCTAssertEqual(draft.id, uiId)
        XCTAssertEqual(draft.taskId, originalTaskId)
        XCTAssertNotEqual(draft.mutationId, originalMutationId)

        let editedMutationId = draft.mutationId
        draft.applyTarget(listId: "team", membership: "m-1")
        XCTAssertEqual(draft.id, uiId)
        XCTAssertNotEqual(draft.taskId, originalTaskId)
        XCTAssertNotEqual(draft.mutationId, editedMutationId)
        XCTAssertTrue(draft.inherited.isEmpty)
        XCTAssertEqual(draft.time, "")
        draft.setDate(nil)
        XCTAssertTrue(draft.valid)

        XCTAssertEqual(SmartAddRouting.formatPartialSaveError(savedCount: 0, remainingCount: 2, detail: "失败"), "失败")
        XCTAssertEqual(
            SmartAddRouting.formatPartialSaveError(savedCount: 1, remainingCount: 2, detail: "失败"),
            "已保存前 1 条待办，剩余 2 条未保存：失败"
        )
    }

    func testSmartAddDirectDraftParsingAndSubmissionPolicy() {
        XCTAssertEqual(SmartAddRouting.parseDirectDraftTitles("  \n\t\r\n "), .failure(.empty))
        XCTAssertEqual(SmartAddRouting.parseDirectDraftTitles("买牛奶"), .success(["买牛奶"]))
        XCTAssertEqual(
            SmartAddRouting.parseDirectDraftTitles("  买牛奶 \r\n\r\n取快递\r周报\n "),
            .success(["买牛奶", "取快递", "周报"])
        )

        let twenty = (1...20).map { "待办 \($0)" }.joined(separator: "\n")
        XCTAssertEqual(
            SmartAddRouting.parseDirectDraftTitles(twenty),
            .success((1...20).map { "待办 \($0)" })
        )
        let twentyOne = (1...21).map { "待办 \($0)" }.joined(separator: "\n")
        XCTAssertEqual(SmartAddRouting.parseDirectDraftTitles(twentyOne), .failure(.tooManyLines))

        let exact200 = String(repeating: "字", count: 200)
        XCTAssertEqual(SmartAddRouting.parseDirectDraftTitles(exact200), .success([exact200]))
        XCTAssertEqual(SmartAddRouting.parseDirectDraftTitles(String(repeating: "字", count: 201)), .failure(.lineTooLong))

        XCTAssertTrue(SmartAddSubmissionPolicy.canDirectAdd(
            busy: false,
            imageProcessing: false,
            isAuthenticated: true,
            textCount: 10,
            maxInputLength: 2000,
            hasTrimmedText: true,
            hasImage: false
        ))
        XCTAssertFalse(SmartAddSubmissionPolicy.canDirectAdd(
            busy: false,
            imageProcessing: false,
            isAuthenticated: true,
            textCount: 10,
            maxInputLength: 2000,
            hasTrimmedText: true,
            hasImage: true
        ))
        XCTAssertFalse(SmartAddSubmissionPolicy.canDirectAdd(
            busy: false,
            imageProcessing: false,
            isAuthenticated: false,
            textCount: 10,
            maxInputLength: 2000,
            hasTrimmedText: true,
            hasImage: false
        ))
        XCTAssertFalse(SmartAddSubmissionPolicy.canDirectAdd(
            busy: false,
            imageProcessing: false,
            isAuthenticated: true,
            textCount: 0,
            maxInputLength: 2000,
            hasTrimmedText: false,
            hasImage: false
        ))
        XCTAssertFalse(SmartAddSubmissionPolicy.canDirectAdd(
            busy: false,
            imageProcessing: false,
            isAuthenticated: true,
            textCount: 2001,
            maxInputLength: 2000,
            hasTrimmedText: true,
            hasImage: false
        ))
    }
}
