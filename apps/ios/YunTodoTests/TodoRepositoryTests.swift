import Foundation
import XCTest
@testable import YunTodo

nonisolated final class TodoRepositoryTests: XCTestCase {
    func testWritingDraftLinkRequiresAnExactReference() {
        let link = "yunzhan://draft/37a1e3cd-a4ca-498a-b9ec-cd8f02547773"
        XCTAssertEqual(writingDraftURL(in: "备注\n" + link)?.absoluteString, link)
        XCTAssertNil(writingDraftURL(in: link + "?path=/tmp/private.md"))
        XCTAssertNil(writingDraftURL(in: link + "/more"))
        let cloud = "yunzhan://cloud/" + String(repeating: "a", count: 64)
        XCTAssertEqual(writingDraftURL(in: cloud)?.absoluteString, cloud)
        XCTAssertNil(writingDraftURL(in: cloud + "?site=other"))
        XCTAssertNil(writingDraftURL(in: String(cloud.dropLast())))
        XCTAssertNil(writingDraftURL(in: "https://example.org/" + link))
    }

    func testFormatDetailTimestampHandlesSameYearPreviousYearAndInvalid() {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 0)!
        let now = ISO8601DateFormatter().date(from: "2026-12-24T10:00:00Z")!

        XCTAssertEqual(
            TodoTimestampFormatter.formatDetailTimestamp("2026-12-20T08:15:00.000Z", now: now, calendar: calendar),
            "12月20日 08:15"
        )
        XCTAssertEqual(
            TodoTimestampFormatter.formatDetailTimestamp("2024-03-01T09:05:00Z", now: now, calendar: calendar),
            "2024年3月1日 09:05"
        )
        XCTAssertNil(TodoTimestampFormatter.formatDetailTimestamp(nil, now: now, calendar: calendar))
        XCTAssertNil(TodoTimestampFormatter.formatDetailTimestamp("not-a-timestamp", now: now, calendar: calendar))
    }

    @MainActor
    private func makeRepo(
        waitForSession: Bool = false,
        onChanged: @escaping @MainActor () -> Void = {}
    ) throws -> (TodoRepository, SqliteTodoLocalStore, UserDefaults, String, URL) {
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("yunle-todo-repo-\(UUID().uuidString.lowercased()).sqlite")
        let suiteName = "fun.yunle.todo.tests.\(UUID().uuidString.lowercased())"
        let defaults = UserDefaults(suiteName: suiteName)!
        let store = try SqliteTodoLocalStore(databaseURL: url)
        let noopApi = MockTodoApiClient(
            onSync: { cursor, _, _, _ in SyncPageResponse(records: [], cursor: cursor, hasMore: false) },
            onApply: { mutation, _, _ in
                MutationSuccessResponse(
                    record: TodoRecord(
                        id: mutation.id,
                        kind: mutation.kind,
                        version: mutation.version + 1,
                        valueJson: mutation.valueJson,
                        updatedAt: "2026-12-01T12:00:00Z"
                    )
                )
            }
        )
        let repo = TodoRepository(
            localStore: store,
            syncEngine: TodoSyncEngine(localStore: store, apiClient: noopApi),
            activeUidDefaults: defaults,
            waitForSession: waitForSession,
            onDataChanged: onChanged
        )
        return (repo, store, defaults, suiteName, url)
    }

    @MainActor
    func testStepChimeRespectsSoundSettingAndUncheck() throws {
        let (repo, _, defaults, suite, url) = try makeRepo()
        defer {
            defaults.removePersistentDomain(forName: suite)
            try? FileManager.default.removeItem(at: url)
        }
        var plays = 0
        let feedback = TodoFeedbackEngine(defaults: defaults) { plays += 1 }
        repo.onStepCompleted = { feedback.playSubtaskCompleted() }
        let taskId = try XCTUnwrap(repo.createTask(title: "测试提示音")).id
        let task = try XCTUnwrap(repo.addChecklistItem(taskId: taskId, displayName: "步骤"))
        let stepId = try XCTUnwrap(task.value.checklistItems.first?.id)
        func check(_ checked: Bool) {
            _ = repo.updateTask(taskId: taskId, checklistChanges: [.setChecked(id: stepId, isChecked: checked)])
        }
        _ = repo.updateTask(taskId: "missing", checklistChanges: [.setChecked(id: stepId, isChecked: true)])
        XCTAssertEqual(plays, 0)
        check(true)
        XCTAssertEqual(plays, 1)
        check(true)
        check(false)
        defaults.set(false, forKey: TodoFeedbackPreferences.soundEnabledKey)
        check(true)
        XCTAssertEqual(plays, 1)
    }

    @MainActor
    func testChimeOnlyForSuccessfulLocalCompletion() throws {
        let (repo, store, defaults, suite, url) = try makeRepo()
        defer {
            defaults.removePersistentDomain(forName: suite)
            try? FileManager.default.removeItem(at: url)
        }
        var plays = 0
        let feedback = TodoFeedbackEngine(defaults: defaults) { plays += 1 }
        repo.onTaskCompleted = { feedback.playCompletionSound() }
        let id = try XCTUnwrap(repo.createTask(title: "测试提示音")).id
        XCTAssertNotNil(repo.toggleTaskCompleted(taskId: id))
        XCTAssertEqual(plays, 1)
        repo.setTaskStatus(taskId: id, status: .completed)
        _ = repo.toggleTaskCompleted(taskId: id)
        XCTAssertTrue(repo.undoStatusTransition(taskId: id, previousStatus: .completed, spawnedChildId: nil))
        XCTAssertNil(repo.toggleTaskCompleted(taskId: "missing"))
        XCTAssertEqual(plays, 1)

        defaults.set(false, forKey: TodoFeedbackPreferences.soundEnabledKey)
        repo.setTaskStatus(taskId: id, status: .notStarted)
        repo.setTaskStatus(taskId: id, status: .completed)
        defaults.set(true, forKey: TodoFeedbackPreferences.soundEnabledKey)
        repo.setActiveSession(uid: "other", sessionId: "new")
        let remote = TodoRecord(
            id: "remote", kind: .task, version: 1,
            valueJson: #"{"title":"同步完成","status":"completed"}"#,
            updatedAt: "2026-12-01T12:00:00Z"
        )
        try store.putRecords(uid: "other", records: [remote])
        repo.refreshSnapshot()
        XCTAssertTrue(repo.getTask(taskId: "remote")?.value.isCompleted == true)
        repo.setActiveSession(uid: TodoConfig.localUid, sessionId: nil)
        XCTAssertEqual(plays, 1)
    }

    @MainActor
    func testLaunchLoadsOnlyResolvedPartitionAndNotifiesWidgetsOnce() throws {
        var changes = 0
        let (repo, store, defaults, suite, url) = try makeRepo(waitForSession: true) { changes += 1 }
        defer {
            defaults.removePersistentDomain(forName: suite)
            try? FileManager.default.removeItem(at: url)
        }
        for uid in [TodoConfig.localUid, "signed-in"] {
            let record = TodoRecord(
                id: uid, kind: .task, version: 1, valueJson: #"{"title":"Test"}"#,
                updatedAt: "2026-04-01T00:00:00Z"
            )
            try store.putRecords(uid: uid, records: [record])
        }
        repo.refreshSnapshot(notifyWidgets: true)
        XCTAssertTrue(repo.snapshot.tasks.isEmpty)
        XCTAssertEqual(changes, 0)

        repo.setActiveSession(uid: "signed-in", sessionId: "session")
        repo.setActiveSession(uid: "signed-in", sessionId: "session")
        XCTAssertEqual(repo.snapshot.tasks.map(\.id), ["signed-in"])
        XCTAssertEqual(TodoConfig.readSharedActiveUidStrict(defaults: defaults), "signed-in")
        XCTAssertEqual(changes, 1)

        repo.setUnresolvedSession()
        repo.refreshSnapshot(notifyWidgets: true)
        XCTAssertTrue(repo.snapshot.tasks.isEmpty)
        XCTAssertNil(TodoConfig.readSharedActiveUidStrict(defaults: defaults))
        XCTAssertEqual(changes, 2)
        repo.setActiveSession(uid: TodoConfig.localUid, sessionId: nil)
        XCTAssertEqual(repo.snapshot.tasks.map(\.id), [TodoConfig.localUid])
        XCTAssertEqual(changes, 3)
    }

    @MainActor
    func testCreateToggleUpdateAndDeleteTaskUpdatesSnapshotAndNotifiesWidgets() throws {
        var changeCount = 0
        let (repo, _, defaults, suite, url) = try makeRepo { changeCount += 1 }
        defer {
            defaults.removePersistentDomain(forName: suite)
            try? FileManager.default.removeItem(at: url)
        }

        XCTAssertEqual(TodoConfig.readSharedActiveUid(defaults: defaults), TodoConfig.localUid)

        let todayKey = TodoDateUtils.todayKey()
        let created = try XCTUnwrap(
            repo.createTask(title: "买牛奶", important: true, dueDateKey: todayKey, noteText: "全脂两盒")
        )
        XCTAssertEqual(changeCount, 1)
        XCTAssertEqual(repo.snapshot.tasks.count, 1)
        XCTAssertTrue(created.value.isImportant)
        XCTAssertEqual(created.value.dueDateKey, todayKey)

        let completed = try XCTUnwrap(repo.toggleTaskCompleted(taskId: created.id))
        XCTAssertTrue(completed.value.isCompleted)
        XCTAssertNotNil(completed.value.completedDateTime)

        let uncompleted = try XCTUnwrap(repo.toggleTaskCompleted(taskId: created.id))
        XCTAssertFalse(uncompleted.value.isCompleted)
        XCTAssertNil(uncompleted.value.completedDateTime)

        let updated = try XCTUnwrap(
            repo.updateTask(
                taskId: created.id,
                title: "买燕麦奶",
                dueDateKey: .set(nil),
                noteText: .set("")
            )
        )
        XCTAssertEqual(updated.value.title, "买燕麦奶")
        XCTAssertNil(updated.value.dueDateKey)
        XCTAssertNil(updated.value.body)

        repo.deleteTask(taskId: created.id)
        XCTAssertTrue(repo.snapshot.tasks.isEmpty)
    }

    @MainActor
    func testDeletingListDetachesTasksWithoutDeletingThem() throws {
        let (repo, _, defaults, suite, url) = try makeRepo()
        defer {
            defaults.removePersistentDomain(forName: suite)
            try? FileManager.default.removeItem(at: url)
        }

        let list = try XCTUnwrap(repo.createList(title: "工作"))
        let task = try XCTUnwrap(repo.createTask(title: "写周报", listId: list.id))
        XCTAssertEqual(repo.getTask(taskId: task.id)?.value.listId, list.id)

        repo.deleteList(listId: list.id)
        XCTAssertTrue(repo.snapshot.lists.isEmpty)
        let remaining = try XCTUnwrap(repo.getTask(taskId: task.id))
        XCTAssertNil(remaining.value.listId)
    }

    @MainActor
    func testDeletingListWithDeleteTasksAndBatchActions() throws {
        let (repo, _, defaults, suite, url) = try makeRepo()
        defer {
            defaults.removePersistentDomain(forName: suite)
            try? FileManager.default.removeItem(at: url)
        }

        let listA = try XCTUnwrap(repo.createList(title: "A"))
        let listB = try XCTUnwrap(repo.createList(title: "B"))
        let t1 = try XCTUnwrap(repo.createTask(title: "一", listId: listA.id))
        let t2 = try XCTUnwrap(repo.createTask(title: "二"))
        let t3 = try XCTUnwrap(repo.createTask(title: "三", listId: listB.id))

        XCTAssertEqual(repo.batchMoveTasksToList(taskIds: [t1.id], targetListId: "99999999-9999-4999-8999-999999999999"), 0)
        XCTAssertEqual(repo.batchMoveTasksToList(taskIds: [t1.id, t2.id, t3.id], targetListId: listB.id), 2)
        XCTAssertEqual(repo.getTask(taskId: t1.id)?.value.listId, listB.id)

        XCTAssertEqual(repo.batchSetTasksImportant(taskIds: [t1.id, t2.id], important: true), 2)
        XCTAssertTrue(repo.getTask(taskId: t1.id)?.value.isImportant == true)
        XCTAssertEqual(repo.batchSetTasksImportant(taskIds: [t1.id, t2.id], important: false), 2)

        XCTAssertEqual(repo.batchSetTasksMyDay(taskIds: [t1.id, t2.id], inMyDay: true), 2)
        XCTAssertTrue(repo.getTask(taskId: t1.id)?.value.isInMyDay() == true)
        XCTAssertEqual(repo.batchSetTasksMyDay(taskIds: [t1.id, t2.id], inMyDay: false), 2)

        XCTAssertEqual(repo.batchSetTasksCompleted(taskIds: [t1.id, t2.id], completed: true), 2)
        XCTAssertTrue(repo.getTask(taskId: t1.id)?.value.isCompleted == true)
        XCTAssertEqual(repo.batchSetTasksCompleted(taskIds: [t1.id], completed: false), 1)
        XCTAssertFalse(repo.getTask(taskId: t1.id)?.value.isCompleted == true)

        repo.deleteList(listId: listB.id, deleteTasks: true)
        XCTAssertNil(repo.getTask(taskId: t1.id))
        XCTAssertNil(repo.getTask(taskId: t2.id))
        XCTAssertNil(repo.getTask(taskId: t3.id))

        let kept = try XCTUnwrap(repo.createTask(title: "单独删"))
        XCTAssertEqual(repo.batchDeleteTasks(taskIds: [kept.id]), 1)
        XCTAssertNil(repo.getTask(taskId: kept.id))
    }

    @MainActor
    func testAsyncBatchActionsAndDeleteListAsync() async throws {
        let (repo, _, defaults, suite, url) = try makeRepo()
        defer {
            defaults.removePersistentDomain(forName: suite)
            try? FileManager.default.removeItem(at: url)
        }

        let listA = try XCTUnwrap(repo.createList(title: "AsyncA"))
        let listB = try XCTUnwrap(repo.createList(title: "AsyncB"))
        let t1 = try XCTUnwrap(repo.createTask(title: "异步一", listId: listA.id))
        let t2 = try XCTUnwrap(repo.createTask(title: "异步二"))

        let movedMissing = await repo.batchMoveTasksToListAsync(taskIds: [t1.id], targetListId: "99999999-9999-4999-8999-999999999999")
        XCTAssertEqual(movedMissing, 0)
        let movedCount = await repo.batchMoveTasksToListAsync(taskIds: [t1.id, t2.id], targetListId: listB.id)
        XCTAssertEqual(movedCount, 2)
        XCTAssertEqual(repo.getTask(taskId: t1.id)?.value.listId, listB.id)
        XCTAssertEqual(repo.getTask(taskId: t2.id)?.value.listId, listB.id)

        let importantCount = await repo.batchSetTasksImportantAsync(taskIds: [t1.id, t2.id], important: true)
        XCTAssertEqual(importantCount, 2)
        XCTAssertTrue(repo.getTask(taskId: t1.id)?.value.isImportant == true)

        let myDayCount = await repo.batchSetTasksMyDayAsync(taskIds: [t1.id, t2.id], inMyDay: true)
        XCTAssertEqual(myDayCount, 2)
        XCTAssertTrue(repo.getTask(taskId: t2.id)?.value.isInMyDay() == true)

        let completedCount = await repo.batchSetTasksCompletedAsync(taskIds: [t1.id, t2.id], completed: true)
        XCTAssertEqual(completedCount, 2)
        XCTAssertTrue(repo.getTask(taskId: t1.id)?.value.isCompleted == true)

        let wrongUidDeleted = await repo.deleteListAsync(listId: listB.id, deleteTasks: true, expectedUid: "wrong-uid")
        XCTAssertFalse(wrongUidDeleted)
        XCTAssertNotNil(repo.getTask(taskId: t1.id))

        let deletedList = await repo.deleteListAsync(listId: listB.id, deleteTasks: true, expectedUid: repo.activeUid)
        XCTAssertTrue(deletedList)
        XCTAssertNil(repo.getTask(taskId: t1.id))
        XCTAssertNil(repo.getTask(taskId: t2.id))

        let extra = try XCTUnwrap(repo.createTask(title: "异步删除"))
        let deletedTasks = await repo.batchDeleteTasksAsync(taskIds: [extra.id])
        XCTAssertEqual(deletedTasks, 1)
        XCTAssertNil(repo.getTask(taskId: extra.id))
    }

    @MainActor
    func testWidgetTasksPrioritizeMyDayAndTodayBeforeFutureAndImportant() throws {
        let (repo, _, defaults, suite, url) = try makeRepo()
        defer {
            defaults.removePersistentDomain(forName: suite)
            try? FileManager.default.removeItem(at: url)
        }

        let todayKey = TodoDateUtils.todayKey()
        let tomorrowKey = TodoDateUtils.tomorrowKey()

        let normalTomorrow = try XCTUnwrap(repo.createTask(title: "明天普通", dueDateKey: tomorrowKey))
        let importantNoDate = try XCTUnwrap(repo.createTask(title: "无日期重要", important: true))
        let todayTask = try XCTUnwrap(repo.createTask(title: "今天待办", dueDateKey: todayKey))
        let myDayPinned = try XCTUnwrap(repo.createTask(title: "我的一天置顶", myDayDate: todayKey))
        let doneToday = try XCTUnwrap(repo.createTask(title: "已完成今日", dueDateKey: todayKey))
        repo.toggleTaskCompleted(taskId: doneToday.id)

        let widgetTasks = repo.getWidgetTasks(limit: 10)
        XCTAssertEqual(widgetTasks.map(\.id), [todayTask.id, myDayPinned.id, normalTomorrow.id, importantNoDate.id])

        let manualWidgetTasks = repo.getWidgetTasks(limit: 10, myDayStrategy: .manualOnly)
        XCTAssertEqual(manualWidgetTasks.first?.id, myDayPinned.id)
    }

    @MainActor
    func testBatchUpdateOverdueDueDateAndRestore() throws {
        let (repo, _, defaults, suite, url) = try makeRepo()
        defer {
            defaults.removePersistentDomain(forName: suite)
            try? FileManager.default.removeItem(at: url)
        }

        let cal = TodoDateUtils.gregorianCalendar()
        let today = Date()
        let todayKey = TodoDateUtils.todayKey(today: today, calendar: cal)
        let yesterdayKey = TodoDateUtils.dateKey(from: cal.date(byAdding: .day, value: -1, to: today)!, calendar: cal)
        let twoDaysAgoKey = TodoDateUtils.dateKey(from: cal.date(byAdding: .day, value: -2, to: today)!, calendar: cal)
        let tomorrowKey = TodoDateUtils.tomorrowKey(today: today, calendar: cal)

        let overdue1 = try XCTUnwrap(repo.createTask(title: "逾期1", dueDateKey: yesterdayKey))
        let overdue2 = try XCTUnwrap(repo.createTask(title: "逾期2", dueDateKey: twoDaysAgoKey))
        let completedOverdue = try XCTUnwrap(repo.createTask(title: "已完成逾期", dueDateKey: yesterdayKey))
        repo.toggleTaskCompleted(taskId: completedOverdue.id)
        let future = try XCTUnwrap(repo.createTask(title: "未来", dueDateKey: tomorrowKey))

        let changed = repo.batchUpdateOverdueDueDate(
            taskIds: [overdue1.id, overdue2.id, completedOverdue.id, future.id],
            dueDateKey: todayKey,
            today: today
        )
        XCTAssertEqual(Set(changed.map(\.taskId)), Set([overdue1.id, overdue2.id]))
        XCTAssertEqual(repo.getTask(taskId: overdue1.id)?.value.dueDateKey, todayKey)
        XCTAssertEqual(repo.getTask(taskId: overdue2.id)?.value.dueDateKey, todayKey)
        XCTAssertEqual(repo.getTask(taskId: completedOverdue.id)?.value.dueDateKey, yesterdayKey)
        XCTAssertEqual(repo.getTask(taskId: future.id)?.value.dueDateKey, tomorrowKey)

        let restoredCount = repo.restoreTaskDueDates(changed)
        XCTAssertEqual(restoredCount, 2)
        XCTAssertEqual(repo.getTask(taskId: overdue1.id)?.value.dueDateKey, yesterdayKey)
        XCTAssertEqual(repo.getTask(taskId: overdue2.id)?.value.dueDateKey, twoDaysAgoKey)

        let cleared = repo.batchUpdateOverdueDueDate(taskIds: [overdue1.id], dueDateKey: nil, today: today)
        XCTAssertEqual(cleared.count, 1)
        XCTAssertNil(repo.getTask(taskId: overdue1.id)?.value.dueDateKey)
        repo.restoreTaskDueDates(cleared)
        XCTAssertEqual(repo.getTask(taskId: overdue1.id)?.value.dueDateKey, yesterdayKey)
    }

    @MainActor
    func testRejectsTitlesExceedingMaxLengthAndOversizedPayloadsWithError() throws {
        let (repo, _, defaults, suite, url) = try makeRepo()
        defer {
            defaults.removePersistentDomain(forName: suite)
            try? FileManager.default.removeItem(at: url)
        }

        let tooLong = String(repeating: "a", count: TodoRepository.maxTitleLength + 1)
        XCTAssertNil(repo.createTask(title: tooLong))
        XCTAssertNotNil(repo.lastActionError)
        repo.clearActionError()
        XCTAssertNil(repo.createList(title: tooLong))

        let hugeNote = String(repeating: "x", count: TodoRepository.maxRecordBytes + 100)
        XCTAssertTrue(TodoRepository.exceedsRecordSizeLimit(title: "正常标题", noteText: hugeNote))
        XCTAssertNil(repo.createTask(title: "正常标题", noteText: hugeNote))
        XCTAssertNotNil(repo.lastActionError)
        XCTAssertTrue(repo.snapshot.tasks.isEmpty)
    }

    @MainActor
    func testMyDayResetsNextDayAndRecurringTaskSpawnsNextOccurrenceIdempotently() throws {
        let (repo, _, defaults, suite, url) = try makeRepo()
        defer {
            defaults.removePersistentDomain(forName: suite)
            try? FileManager.default.removeItem(at: url)
        }

        let cal = TodoDateUtils.gregorianCalendar()
        let day1 = try XCTUnwrap(TodoDateUtils.date(fromKey: "2026-12-01", calendar: cal))
        let day2 = try XCTUnwrap(TodoDateUtils.date(fromKey: "2026-12-02", calendar: cal))
        let recur = try XCTUnwrap(TodoRecurrenceEngine.buildRecurrence(preset: .daily, baseDateKey: "2026-12-01", today: day1))
        let reminder = TodoDateTime(dateTime: "2026-12-01T09:00:00", timeZone: TimeZone.current.identifier)

        let task = try XCTUnwrap(
            repo.createTask(
                title: "每日站会",
                dueDateKey: "2026-12-01",
                reminderDateTime: reminder,
                isReminderOn: true,
                recurrence: recur,
                myDayDate: "2026-12-01"
            )
        )
        XCTAssertTrue(task.value.isInMyDay(today: day1))
        XCTAssertFalse(task.value.isInMyDay(today: day2))

        repo.addChecklistItem(taskId: task.id, displayName: "准备议题")
        repo.toggleChecklistItem(taskId: task.id, itemIndex: 0)

        let completed = try XCTUnwrap(repo.toggleTaskCompleted(taskId: task.id, today: day1))
        XCTAssertTrue(completed.value.isCompleted)
        XCTAssertEqual(repo.snapshot.tasks.count, 2)

        let nextTask = try XCTUnwrap(repo.snapshot.tasks.first { $0.id != task.id })
        XCTAssertEqual(nextTask.value.dueDateKey, "2026-12-02")
        XCTAssertFalse(nextTask.value.isCompleted)
        XCTAssertTrue(nextTask.value.isReminderOn)
        XCTAssertTrue(nextTask.value.reminderDateTime?.dateTime.hasPrefix("2026-12-02T09:00:00") == true)
        XCTAssertEqual(nextTask.value.checklistTotal, 1)
        XCTAssertEqual(nextTask.value.checklistDone, 0)

        // Uncompleting & re-completing parent must not duplicate the next occurrence.
        repo.toggleTaskCompleted(taskId: task.id, today: day1)
        repo.toggleTaskCompleted(taskId: task.id, today: day1)
        XCTAssertEqual(repo.snapshot.tasks.count, 2)
    }

    @MainActor
    func testChecklistConcurrentMergeByIdPreservesRemoteAddedStep() throws {
        let (repo, _, defaults, suite, url) = try makeRepo()
        defer {
            defaults.removePersistentDomain(forName: suite)
            try? FileManager.default.removeItem(at: url)
        }

        let task = try XCTUnwrap(repo.createTask(title: "版本发布"))
        let withStep1 = try XCTUnwrap(repo.addChecklistItem(taskId: task.id, displayName: "步骤一"))
        let step1Id = try XCTUnwrap(withStep1.value.checklistItems.first?.id)

        // Simulate a second device adding Step 2 while Detail sheet only holds local diff for Step 1.
        _ = repo.addChecklistItem(taskId: task.id, displayName: "远程新增步骤")

        let localStep3 = TodoChecklistItem(id: "local-step-3", displayName: "本地新增步骤", isChecked: false)
        let updated = try XCTUnwrap(
            repo.updateTask(
                taskId: task.id,
                checklistChanges: [
                    .setChecked(id: step1Id, isChecked: true),
                    .added(localStep3),
                ]
            )
        )
        XCTAssertEqual(updated.value.checklistItems.map(\.displayName), ["步骤一", "远程新增步骤", "本地新增步骤"])
        XCTAssertTrue(updated.value.checklistItems[0].isChecked)
    }

    @MainActor
    func testChecklistCrudAndListGroupsTrackRemoveGroupFlags() throws {
        let (repo, store, defaults, suite, url) = try makeRepo()
        defer {
            defaults.removePersistentDomain(forName: suite)
            try? FileManager.default.removeItem(at: url)
        }

        let task = try XCTUnwrap(repo.createTask(title: "准备发布"))
        let added1 = try XCTUnwrap(repo.addChecklistItem(taskId: task.id, displayName: "跑单元测试"))
        XCTAssertEqual(added1.value.checklistTotal, 1)
        let toggled = try XCTUnwrap(repo.toggleChecklistItem(taskId: task.id, itemIndex: 0))
        XCTAssertEqual(toggled.value.checklistDone, 1)
        let removed = try XCTUnwrap(repo.removeChecklistItem(taskId: task.id, itemIndex: 0))
        XCTAssertEqual(removed.value.checklistTotal, 0)

        repo.setActiveSession(uid: "user-sync", sessionId: "sess-1")
        let listA = try XCTUnwrap(repo.createList(title: "研发"))
        let listB = try XCTUnwrap(repo.createList(title: "设计"))
        let group = TodoListGroupRef(id: "grp-work", name: "工作")

        repo.setListGroup(listId: listA.id, group: group)
        repo.setListGroup(listId: listB.id, group: group)
        XCTAssertEqual(repo.renameListGroup(groupId: "grp-work", newName: "事业部"), 2)
        XCTAssertTrue(repo.snapshot.lists.allSatisfy { $0.value.groupName == "事业部" })

        repo.setListGroup(listId: listA.id, group: nil)
        let afterUnassign = store.listMutations(uid: "user-sync")
        XCTAssertEqual(afterUnassign.filter { $0.id == listA.id && $0.removeGroup }.count, 1)

        XCTAssertEqual(repo.ungroupLists(groupId: "grp-work"), 1)
        XCTAssertTrue(repo.snapshot.lists.allSatisfy { $0.value.groupId == nil })
    }

    @MainActor
    func testMigratesLocalTasksDeterministicallyAndPreservesGuestCopy() async throws {
        let (repo, store, defaults, suite, url) = try makeRepo()
        defer {
            defaults.removePersistentDomain(forName: suite)
            try? FileManager.default.removeItem(at: url)
        }

        let localList = try XCTUnwrap(repo.createList(title: "本机清单"))
        let localTask = try XCTUnwrap(repo.createTask(title: "离线待办一", listId: localList.id))

        repo.setActiveSession(uid: "uid-cloud-1", sessionId: "sess-1")
        XCTAssertEqual(repo.localGuestTaskCount(), 1)
        XCTAssertTrue(repo.snapshot.tasks.isEmpty)

        XCTAssertEqual(repo.migrateLocalTasksToActiveAccount(), 1)
        XCTAssertEqual(repo.localGuestTaskCount(), 0)
        XCTAssertEqual(repo.snapshot.tasks.count, 1)
        XCTAssertEqual(repo.snapshot.lists.count, 1)
        XCTAssertEqual(repo.snapshot.pendingMutationCount, 2)

        XCTAssertEqual(repo.migrateLocalTasksToActiveAccount(), 0)
        XCTAssertNotNil(store.getRecord(uid: TodoConfig.localUid, id: localTask.id))

        let syncResult = try await repo.syncNow().get()
        XCTAssertEqual(syncResult.flushedCount, 2)
        XCTAssertEqual(repo.snapshot.pendingMutationCount, 0)
    }

    @MainActor
    func testDuplicateQueryKeysDoNotCrashDeepLinkParser() {
        let id = UUID().uuidString
        let shared = TodoAppContainer.SharedTaskLink(["scope": "shared", "listId": id, "taskId": id])
        XCTAssertEqual(shared?.taskId, id.lowercased())
        XCTAssertNil(TodoAppContainer.SharedTaskLink(["scope": "shared", "taskId": id]))
        XCTAssertNil(TodoAppContainer.SharedTaskLink(["scope": "personal", "listId": id, "taskId": id]))
        let badUrl = URL(string: "fun.yunle.todo://open?taskId=a&taskId=b")!
        XCTAssertNil(TodoAppContainer.parseUniqueQueryParams(from: badUrl))

        let valuelessDupUrl = URL(string: "fun.yunle.todo://open?taskId&taskId=abc")!
        XCTAssertNil(TodoAppContainer.parseUniqueQueryParams(from: valuelessDupUrl))

        let goodUrl = URL(string: "fun.yunle.todo://open?taskId=abc-123")!
        XCTAssertEqual(TodoAppContainer.parseUniqueQueryParams(from: goodUrl)?["taskId"], "abc-123")
    }

    @MainActor
    func testUndoRecurringCompletionDeletesSpawnedChildAndDeleteReturnsFalseForMissing() throws {
        let (repo, _, defaults, suite, url) = try makeRepo()
        defer {
            defaults.removePersistentDomain(forName: suite)
            try? FileManager.default.removeItem(at: url)
        }

        let recurrence = try XCTUnwrap(TodoRecurrenceEngine.buildRecurrence(preset: .daily, baseDateKey: "2026-12-01"))
        let parent = try XCTUnwrap(
            repo.createTask(
                title: "每天复盘",
                dueDateKey: "2026-12-01",
                recurrence: recurrence
            )
        )

        let outcome = try XCTUnwrap(repo.toggleTaskCompletedWithOutcome(taskId: parent.id))
        let childId = try XCTUnwrap(outcome.spawnedNextId)
        XCTAssertNotNil(repo.getTask(taskId: childId))

        XCTAssertTrue(repo.undoStatusTransition(taskId: parent.id, previousStatus: .notStarted, spawnedChildId: childId))
        XCTAssertEqual(repo.getTask(taskId: parent.id)?.value.isCompleted, false)
        XCTAssertNil(repo.getTask(taskId: childId))

        // Guard: if parent changed to waitingOnOthers after completion, stale undo must NOT overwrite it.
        let waitingParent = try XCTUnwrap(
            repo.createTask(
                title: "每天检查状态",
                dueDateKey: "2026-12-01",
                recurrence: recurrence
            )
        )
        let waitingOutcome = try XCTUnwrap(repo.toggleTaskCompletedWithOutcome(taskId: waitingParent.id))
        let waitingChildId = try XCTUnwrap(waitingOutcome.spawnedNextId)
        _ = repo.setTaskStatus(taskId: waitingParent.id, status: .waitingOnOthers)
        XCTAssertFalse(
            repo.undoStatusTransition(
                taskId: waitingParent.id,
                previousStatus: .notStarted,
                spawnedChildId: waitingChildId,
                expectedCurrentVersion: waitingOutcome.task.version,
                expectedCurrentUpdatedAt: waitingOutcome.task.updatedAt,
                expectedChildVersion: waitingOutcome.spawnedNextVersion,
                expectedChildUpdatedAt: waitingOutcome.spawnedNextUpdatedAt
            )
        )
        XCTAssertEqual(repo.getTask(taskId: waitingParent.id)?.value.status, .waitingOnOthers)
        XCTAssertNotNil(repo.getTask(taskId: waitingChildId))

        // Guard: if spawned successor was started (inProgress), undoing parent restores parent without deleting child.
        let startedParent = try XCTUnwrap(
            repo.createTask(
                title: "每天子任务保护",
                dueDateKey: "2026-12-01",
                recurrence: recurrence
            )
        )
        let startedOutcome = try XCTUnwrap(repo.toggleTaskCompletedWithOutcome(taskId: startedParent.id))
        let startedChildId = try XCTUnwrap(startedOutcome.spawnedNextId)
        _ = repo.setTaskStatus(taskId: startedChildId, status: .inProgress)
        XCTAssertTrue(
            repo.undoStatusTransition(
                taskId: startedParent.id,
                previousStatus: .notStarted,
                spawnedChildId: startedChildId,
                expectedCurrentVersion: startedOutcome.task.version,
                expectedCurrentUpdatedAt: startedOutcome.task.updatedAt,
                expectedChildVersion: startedOutcome.spawnedNextVersion,
                expectedChildUpdatedAt: startedOutcome.spawnedNextUpdatedAt
            )
        )
        XCTAssertEqual(repo.getTask(taskId: startedParent.id)?.value.status, .notStarted)
        XCTAssertEqual(repo.getTask(taskId: startedChildId)?.value.status, .inProgress)

        XCTAssertFalse(repo.deleteTask(taskId: "non-existent-task-id"))
    }

    @MainActor
    func testGuestMigratableCountIncludesEmptyListsAndIdlessChecklistFullArrayUpdate() throws {
        let (repo, _, defaults, suite, url) = try makeRepo()
        defer {
            defaults.removePersistentDomain(forName: suite)
            try? FileManager.default.removeItem(at: url)
        }

        let emptyList = try XCTUnwrap(repo.createList(title: "空清单"))
        repo.setActiveSession(uid: "uid-cloud-empty", sessionId: "sess-1")
        XCTAssertEqual(repo.localGuestTaskCount(), 0)
        XCTAssertEqual(repo.localGuestMigratableCount(), 1)
        let outcome = repo.migrateLocalGuestDataToActiveAccount()
        XCTAssertEqual(outcome.listsMigrated, 1)
        XCTAssertEqual(outcome.tasksMigrated, 0)
        XCTAssertEqual(repo.localGuestMigratableCount(), 0)
        XCTAssertEqual(repo.snapshot.lists.first?.value.title, emptyList.value.title)

        // Checklist items without `id` persist when edited via full array replacement
        let rawNoId = #"{"title":"带无ID子步骤","status":"notStarted","checklistItems":[{"displayName":"步骤1","isChecked":false},{"displayName":"步骤2","isChecked":false}]}"#
        let task = try XCTUnwrap(
            try repo.createTask(title: "临时")
        )
        let edited = repo.updateTask(
            taskId: task.id,
            checklistItems: .set([
                TodoChecklistItem(id: nil, displayName: "步骤1", isChecked: true),
            ])
        )
        XCTAssertEqual(edited?.value.checklistItems.count, 1)
        XCTAssertEqual(edited?.value.checklistItems.first?.isChecked, true)
        _ = rawNoId
    }

    @MainActor
    func testImportBackupJsonRestoresListsAndTasksDeduplicatesAndRejectsMalformed() throws {
        let (repo, _, defaults, suite, url) = try makeRepo()
        defer {
            defaults.removePersistentDomain(forName: suite)
            try? FileManager.default.removeItem(at: url)
        }

        let workList = try XCTUnwrap(repo.createList(title: "工作清单"))
        let task = try XCTUnwrap(repo.createTask(title: "核对备份", listId: workList.id, important: true))
        let backupJson = repo.exportBackupJson()
        XCTAssertFalse(backupJson.isEmpty)

        // Switch to a clean cloud account partition and import the exported backup.
        repo.setActiveSession(uid: "uid-backup-restore", sessionId: "sess-restore")
        XCTAssertTrue(repo.snapshot.lists.isEmpty)
        XCTAssertTrue(repo.snapshot.tasks.isEmpty)

        let firstImport = try repo.importBackupJson(
            backupJson,
            expectedUid: "uid-backup-restore",
            expectedSessionId: "sess-restore"
        )
        XCTAssertEqual(firstImport, BackupImportOutcome(listsImported: 1, tasksImported: 1, skipped: 0))
        XCTAssertEqual(repo.snapshot.lists.first?.value.title, "工作清单")
        XCTAssertEqual(repo.getTask(taskId: task.id)?.value.listId, workList.id)

        // Repeating the import is idempotent and skips existing records.
        let secondImport = try repo.importBackupJson(backupJson)
        XCTAssertEqual(secondImport, BackupImportOutcome(listsImported: 0, tasksImported: 0, skipped: 2))

        // Invalid records fail atomically without writing anything, and dangling listId falls back to Inbox.
        let malformedJson = #"{"format":"yunlefun/todo-backup","records":[{"id":"t-ok","kind":"task","value":{"title":"有效任务"}},{"id":"t-bad","kind":"task","value":{"title":"坏任务","body":{"content":123}}}]}"#
        XCTAssertThrowsError(try repo.importBackupJson(malformedJson))
        XCTAssertNil(repo.getTask(taskId: "t-ok"))

        let danglingListJson = #"{"format":"yunlefun/todo-backup","records":[{"id":"t-orphan","kind":"task","value":{"title":"孤儿清单任务","listId":"missing-list-id"}}]}"#
        let orphanOutcome = try repo.importBackupJson(danglingListJson)
        XCTAssertEqual(orphanOutcome, BackupImportOutcome(listsImported: 0, tasksImported: 1, skipped: 0))
        XCTAssertNil(repo.getTask(taskId: "t-orphan")?.value.listId)
    }

    @MainActor
    func testReorderTasksPersistsSortOrderAndUsesMidpoint() throws {
        let (repo, _, defaults, suite, url) = try makeRepo()
        defer {
            defaults.removePersistentDomain(forName: suite)
            try? FileManager.default.removeItem(at: url)
        }

        let t1 = try XCTUnwrap(repo.createTask(title: "第一条"))
        let t2 = try XCTUnwrap(repo.createTask(title: "第二条"))
        let t3 = try XCTUnwrap(repo.createTask(title: "第三条"))

        // Initial reorder moves index 2 -> 0, assigning 1024, 2048, 3072
        XCTAssertTrue(repo.reorderTasks(orderedTasks: [t1, t2, t3], fromOffsets: IndexSet(integer: 2), toOffset: 0))
        let afterFirst = [t3, t1, t2].compactMap { repo.getTask(taskId: $0.id) }
        XCTAssertEqual(afterFirst.map { $0.value.sortOrder }, [1024, 2048, 3072])

        // Moving first task between t1 (2048) and t2 (3072) only updates the moved task to 2560
        let versionsBefore = afterFirst.map(\.version)
        XCTAssertTrue(repo.reorderTasks(orderedTasks: afterFirst, fromOffsets: IndexSet(integer: 0), toOffset: 2))
        XCTAssertEqual(repo.getTask(taskId: t3.id)?.value.sortOrder, 2560)
        XCTAssertEqual(repo.getTask(taskId: t1.id)?.version, versionsBefore[1])
        XCTAssertEqual(repo.getTask(taskId: t2.id)?.version, versionsBefore[2])
        XCTAssertGreaterThan(repo.getTask(taskId: t3.id)?.version ?? 0, versionsBefore[0])
    }

    @MainActor
    func testCreateTaskTagsRecurringInheritanceAndBackupTagValidation() throws {
        let (repo, _, defaults, suite, url) = try makeRepo()
        defer {
            defaults.removePersistentDomain(forName: suite)
            try? FileManager.default.removeItem(at: url)
        }

        let today = Calendar(identifier: .gregorian).date(from: DateComponents(year: 2026, month: 12, day: 10))!
        let rec = TodoRecurrenceEngine.buildRecurrence(preset: .weekly, baseDateKey: "2026-12-10", today: today)
        let created = try XCTUnwrap(repo.createTask(
            title: "带标签周报",
            dueDateKey: "2026-12-10",
            recurrence: rec,
            tags: ["工作", "P0"]
        ))
        XCTAssertEqual(created.value.tags, ["工作", "P0"])

        let completion = try XCTUnwrap(repo.toggleTaskCompletedWithOutcome(taskId: created.id, today: today))
        let spawnedId = try XCTUnwrap(completion.spawnedNextId)
        let spawned = try XCTUnwrap(repo.getTask(taskId: spawnedId))
        XCTAssertEqual(spawned.value.tags, ["工作", "P0"])

        let legacyBackup = #"{"format":"yunlefun/todo-backup","records":[{"id":"t-tag-legacy","kind":"task","value":{"title":"旧备份标签","categories":["历史","工作"]}}]}"#
        let outcome = try repo.importBackupJson(legacyBackup)
        XCTAssertEqual(outcome.tasksImported, 1)
        let importedLegacy = try XCTUnwrap(repo.getTask(taskId: "t-tag-legacy"))
        XCTAssertEqual(importedLegacy.value.tags, ["历史", "工作"])
        let importedObj = try XCTUnwrap(TodoJson.jsonObject(from: importedLegacy.value.rawJson))
        XCTAssertEqual(importedObj["tags"] as? [String], ["历史", "工作"])
        XCTAssertNil(importedObj["categories"])

        let badNonString = #"{"format":"yunlefun/todo-backup","records":[{"id":"t-tag-bad","kind":"task","value":{"title":"坏标签","tags":[123]}}]}"#
        XCTAssertThrowsError(try repo.importBackupJson(badNonString))
        XCTAssertNil(repo.getTask(taskId: "t-tag-bad"))

        let badNul = #"{"format":"yunlefun/todo-backup","records":[{"id":"t-tag-nul","kind":"task","value":{"title":"空字符","tags":["bad\u0000tag"]}}]}"#
        XCTAssertThrowsError(try repo.importBackupJson(badNul))
        XCTAssertNil(repo.getTask(taskId: "t-tag-nul"))
    }

    @MainActor
    func testApplyAuthoritativeServerRecordPreservesPendingEditsMergesAttachmentsAndRebasesVersion() throws {
        let (repo, store, defaults, suite, url) = try makeRepo()
        defer {
            defaults.removePersistentDomain(forName: suite)
            try? FileManager.default.removeItem(at: url)
        }

        let uid = "uid-att-rebase"
        repo.setActiveSession(uid: uid, sessionId: "sess-1")
        let taskId = "11111111-1111-4111-8111-111111111111"
        let initialRecord = TodoRecord(
            id: taskId,
            kind: .task,
            version: 1,
            valueJson: #"{"title":"原始标题","status":"notStarted","importance":"normal"}"#,
            updatedAt: "2026-12-14T00:00:00Z"
        )
        try store.putRecords(uid: uid, records: [initialRecord])
        repo.refreshSnapshot()

        // User edits title locally (enqueues queued mutation at version 1)
        _ = repo.updateTask(taskId: taskId, title: "用户本地新标题")
        let pendingBefore = store.listMutations(uid: uid)
        XCTAssertEqual(pendingBefore.count, 1)
        XCTAssertEqual(pendingBefore[0].version, 1)

        // Meanwhile server commits an attachment and returns authoritative record at version 2 (with old title)
        let serverAttRecord = TodoRecord(
            id: taskId,
            kind: .task,
            version: 2,
            valueJson: #"{"title":"原始标题","status":"notStarted","importance":"normal","attachments":[{"id":"att_1","name":"pic.png","contentType":"image/png","size":123,"sha256":"abc"}]}"#,
            updatedAt: "2026-12-14T00:01:00Z"
        )
        XCTAssertTrue(repo.applyAuthoritativeServerRecord(uid: uid, record: serverAttRecord))

        // Local record must preserve user's unsynced title AND adopt server's attachment + bumped version
        let mergedTask = try XCTUnwrap(repo.getTask(taskId: taskId))
        XCTAssertEqual(mergedTask.version, 2)
        XCTAssertEqual(mergedTask.value.title, "用户本地新标题")
        XCTAssertEqual(mergedTask.value.attachments.map(\.id), ["att_1"])

        // Pending mutation must carry rotated mutationId, version=2, updated baseValueJson AND merged attachments while keeping new title
        let pendingAfter = store.listMutations(uid: uid)
        XCTAssertEqual(pendingAfter.count, 1)
        XCTAssertNotEqual(pendingAfter[0].mutationId, pendingBefore[0].mutationId)
        XCTAssertEqual(pendingAfter[0].version, 2)
        XCTAssertEqual(pendingAfter[0].baseValueJson, serverAttRecord.valueJson)
        let mutParsed = try XCTUnwrap(pendingAfter[0].valueJson.flatMap { TodoJson.parseTaskValue($0) })
        XCTAssertEqual(mutParsed.title, "用户本地新标题")
        XCTAssertEqual(mutParsed.attachments.map(\.id), ["att_1"])

        // 1) When another device modified a non-attachment field before attachment commit (even if version == +1),
        // queued_mutations MUST stay completely immutable (same mutationId, version, valueJson, baseValueJson).
        let remoteConflictAtNextVersion = TodoRecord(
            id: taskId,
            kind: .task,
            version: 3,
            valueJson: #"{"title":"另一台设备同版本修改","status":"notStarted","importance":"normal","attachments":[{"id":"att_1","name":"pic.png","contentType":"image/png","size":123,"sha256":"abc"},{"id":"att_2","name":"pic2.png","contentType":"image/png","size":456,"sha256":"def"}]}"#,
            updatedAt: "2026-12-14T00:02:00Z"
        )
        XCTAssertTrue(repo.applyAuthoritativeServerRecord(uid: uid, record: remoteConflictAtNextVersion))
        let pendingAfterConflict = store.listMutations(uid: uid)
        XCTAssertEqual(pendingAfterConflict, pendingAfter)
        let localAfterConflict = try XCTUnwrap(repo.getTask(taskId: taskId))
        XCTAssertEqual(localAfterConflict.version, 2)
        XCTAssertEqual(localAfterConflict.value.title, "用户本地新标题")
        XCTAssertEqual(localAfterConflict.value.attachments.map(\.id), ["att_1", "att_2"])

        // 2) When another device modified the task before attachment commit (serverRecord.version > pending.version + 1),
        // version must NOT be promoted so the pending edit still triggers 409 conflict checks instead of overwriting remote edits.
        let skippedVerRecord = TodoRecord(
            id: taskId,
            kind: .task,
            version: 5,
            valueJson: #"{"title":"另一台设备的更新","status":"notStarted","importance":"normal","attachments":[{"id":"att_1","name":"pic.png","contentType":"image/png","size":123,"sha256":"abc"},{"id":"att_2","name":"pic2.png","contentType":"image/png","size":456,"sha256":"def"}]}"#,
            updatedAt: "2026-12-14T00:05:00Z"
        )
        XCTAssertTrue(repo.applyAuthoritativeServerRecord(uid: uid, record: skippedVerRecord))
        let stillPending = store.listMutations(uid: uid)
        XCTAssertEqual(stillPending, pendingAfter)
        let localAfterSkip = try XCTUnwrap(repo.getTask(taskId: taskId))
        XCTAssertEqual(localAfterSkip.version, 2)
        XCTAssertEqual(localAfterSkip.value.title, "用户本地新标题")
        XCTAssertEqual(localAfterSkip.value.attachments.map(\.id), ["att_1", "att_2"])

        // 3) Already-attempted pending mutation (attempts > 0) must stay completely immutable even on attachment-only +1
        var attemptedMut = pendingAfter[0]
        attemptedMut.attempts = 1
        try store.putMutation(attemptedMut)
        let nextAttachmentOnlyRecord = TodoRecord(
            id: taskId,
            kind: .task,
            version: 3,
            valueJson: #"{"title":"原始标题","status":"notStarted","importance":"normal","attachments":[{"id":"att_1","name":"pic.png","contentType":"image/png","size":123,"sha256":"abc"},{"id":"att_3","name":"pic3.png","contentType":"image/png","size":789,"sha256":"ghi"}]}"#,
            updatedAt: "2026-12-14T00:06:00Z"
        )
        XCTAssertTrue(repo.applyAuthoritativeServerRecord(uid: uid, record: nextAttachmentOnlyRecord))
        XCTAssertEqual(store.listMutations(uid: uid), [attemptedMut])
        let localAfterAttempted = try XCTUnwrap(repo.getTask(taskId: taskId))
        XCTAssertEqual(localAfterAttempted.version, 2)
        XCTAssertEqual(localAfterAttempted.value.attachments.map(\.id), ["att_1", "att_3"])
    }

    @MainActor
    func testListGroupCollapseOrderPersistenceUidIsolationAutoExpandAndUngroupCleanup() throws {
        let (repo, store, defaults, suite, url) = try makeRepo()
        defer {
            defaults.removePersistentDomain(forName: suite)
            try? FileManager.default.removeItem(at: url)
        }

        let groupA = TodoListGroupRef(id: "grp-a", name: "A-归档项目")
        let groupB = TodoListGroupRef(id: "grp-b", name: "B-核心任务")
        let groupC = TodoListGroupRef(id: "grp-c", name: "C-灵感收集")
        let listA = try XCTUnwrap(repo.createList(title: "旧项目", group: groupA))
        _ = try XCTUnwrap(repo.createList(title: "主线任务", group: groupB))
        _ = try XCTUnwrap(repo.createList(title: "点子", group: groupC))

        repo.toggleListGroupCollapsed(groupId: groupA.id)
        XCTAssertTrue(repo.snapshot.groupPreferences.collapsedSet.contains(groupA.id))

        repo.moveListGroup(groupId: groupC.id, direction: -1)
        repo.moveListGroup(groupId: groupA.id, direction: -1) // already at index 0 -> no-op
        var buckets = ListGroupPreferencesStore.buildBuckets(
            lists: repo.snapshot.lists,
            prefs: repo.snapshot.groupPreferences
        )
        XCTAssertEqual(buckets.map(\.group.id), ["grp-a", "grp-c", "grp-b"])
        XCTAssertEqual(buckets.map(\.isCollapsed), [true, false, false])

        repo.reorderListGroups(orderedIds: ["grp-b", "grp-a"])
        buckets = ListGroupPreferencesStore.buildBuckets(
            lists: repo.snapshot.lists,
            prefs: repo.snapshot.groupPreferences
        )
        XCTAssertEqual(buckets.map(\.group.id), ["grp-b", "grp-a", "grp-c"])

        // Reload repository -> persisted collapse & order survive.
        let reloaded = TodoRepository(
            localStore: store,
            syncEngine: TodoSyncEngine(
                localStore: store,
                apiClient: MockTodoApiClient(
                    onSync: { cursor, _, _, _ in SyncPageResponse(records: [], cursor: cursor, hasMore: false) },
                    onApply: { mutation, _, _ in
                        MutationSuccessResponse(
                            record: TodoRecord(
                                id: mutation.id,
                                kind: mutation.kind,
                                version: mutation.version + 1,
                                valueJson: mutation.valueJson,
                                updatedAt: "2026-12-01T12:00:00Z"
                            )
                        )
                    }
                )
            ),
            activeUidDefaults: defaults
        )
        let reloadedBuckets = ListGroupPreferencesStore.buildBuckets(
            lists: reloaded.snapshot.lists,
            prefs: reloaded.snapshot.groupPreferences
        )
        XCTAssertEqual(reloadedBuckets.map(\.group.id), ["grp-b", "grp-a", "grp-c"])
        XCTAssertEqual(reloadedBuckets.first { $0.group.id == "grp-a" }?.isCollapsed, true)

        // UID isolation: switching UID loads clean prefs, switching back restores local prefs.
        reloaded.setActiveSession(uid: "uid-other", sessionId: "sess-other")
        XCTAssertTrue(reloaded.snapshot.groupPreferences.collapsedGroupIds.isEmpty)
        XCTAssertTrue(reloaded.snapshot.groupPreferences.groupOrder.isEmpty)

        reloaded.setActiveSession(uid: TodoConfig.localUid, sessionId: nil)
        XCTAssertTrue(reloaded.snapshot.groupPreferences.collapsedSet.contains(groupA.id))

        // Creating a list inside a collapsed group auto-expands it.
        _ = try XCTUnwrap(reloaded.createList(title: "新归档项", group: groupA))
        XCTAssertFalse(reloaded.snapshot.groupPreferences.collapsedSet.contains(groupA.id))

        // Assigning an existing list into a collapsed group auto-expands it.
        reloaded.setListGroupCollapsed(groupId: groupA.id, collapsed: true)
        XCTAssertTrue(reloaded.snapshot.groupPreferences.collapsedSet.contains(groupA.id))
        let orphan = try XCTUnwrap(reloaded.createList(title: "临时清单"))
        _ = reloaded.setListGroup(listId: orphan.id, group: groupA)
        XCTAssertFalse(reloaded.snapshot.groupPreferences.collapsedSet.contains(groupA.id))

        // Ungrouping removes groupId from both collapsed & order prefs.
        reloaded.setListGroupCollapsed(groupId: groupA.id, collapsed: true)
        XCTAssertGreaterThan(reloaded.ungroupLists(groupId: groupA.id), 0)
        XCTAssertFalse(reloaded.snapshot.groupPreferences.collapsedSet.contains(groupA.id))
        XCTAssertFalse(reloaded.snapshot.groupPreferences.groupOrder.contains(groupA.id))
        _ = listA
    }
}

extension TodoRepositoryTests {
    @MainActor
    func testCalendarEditsPreserveIndependentDueDateAndQueueChanges() throws {
        let (repo, _, defaults, suite, url) = try makeRepo()
        defer {
            defaults.removePersistentDomain(forName: suite)
            try? FileManager.default.removeItem(at: url)
        }
        repo.setActiveSession(uid: "calendar-user", sessionId: "calendar-session")
        let date = Date(timeIntervalSince1970: 1_800_000_000)
        let task = try XCTUnwrap(repo.createTask(
            title: "提交", dueDateKey: "2027-01-22", noteText: "保留备注",
            reminderDateTime: TodoDateUtils.encodeLocalReminderDateTime(date), isReminderOn: true
        ))
        let move = CalendarEdit(title: "提交终稿", schedule: .minute(30_000_060))
        XCTAssertTrue(move.apply(to: task.id, repository: repo))
        let edited = try XCTUnwrap(repo.getTask(taskId: task.id)).value
        XCTAssertEqual(edited.title, "提交终稿")
        XCTAssertEqual(edited.dueDateKey, "2027-01-22")
        XCTAssertEqual(edited.body?.content, "保留备注")
        XCTAssertEqual(TodoDateUtils.parseLocalDateTime(edited.reminderDateTime), date.addingTimeInterval(3600))
        XCTAssertTrue(edited.isReminderOn)
        XCTAssertGreaterThan(repo.snapshot.pendingMutationCount, 0)
        let day = try XCTUnwrap(repo.createTask(title: "归档", dueDateKey: "2027-01-23"))
        XCTAssertTrue(CalendarEdit(title: nil, schedule: .day("2027-01-24")).apply(to: day.id, repository: repo))
        let updated = try XCTUnwrap(repo.getTask(taskId: day.id)).value
        XCTAssertEqual(updated.dueDateKey, "2027-01-24")
        XCTAssertFalse(updated.isReminderOn)
    }

    @MainActor
    func testLocalCompletedCleanupPreviewAndExecuteWithFallback() throws {
        let (repo, store, defaults, suite, url) = try makeRepo()
        defer {
            defaults.removePersistentDomain(forName: suite)
            try? FileManager.default.removeItem(at: url)
        }
        let now = try XCTUnwrap(CompletedCleanupTimestampHelper.parseIsoTimestamp("2026-12-22T10:00:00Z"))
        let oldRecord = TodoRecord(
            id: "clean-old-1",
            kind: .task,
            version: 1,
            valueJson: #"{"title":"旧已完成-无时区","status":"completed","completedDateTime":{"dateTime":"2026-07-01T08:00:00","timeZone":"UTC"}}"#,
            updatedAt: "2026-12-20T00:00:00Z"
        )
        let fallbackRecord = TodoRecord(
            id: "clean-old-2",
            kind: .task,
            version: 1,
            valueJson: #"{"title":"旧已完成-非法回退","status":"completed","completedDateTime":{"dateTime":"invalid-dt","timeZone":"UTC"}}"#,
            updatedAt: "2026-08-01T00:00:00Z"
        )
        let recentRecord = TodoRecord(
            id: "clean-recent-1",
            kind: .task,
            version: 1,
            valueJson: #"{"title":"近期已完成","status":"completed","completedDateTime":{"dateTime":"2026-12-10T00:00:00Z","timeZone":"UTC"}}"#,
            updatedAt: "2026-12-10T00:00:00Z"
        )
        let activeRecord = TodoRecord(
            id: "clean-active-1",
            kind: .task,
            version: 1,
            valueJson: #"{"title":"未完成","status":"notStarted"}"#,
            updatedAt: "2026-07-01T00:00:00Z"
        )
        try store.putRecords(uid: TodoConfig.localUid, records: [oldRecord, fallbackRecord, recentRecord, activeRecord])
        repo.refreshSnapshot()

        let preview = repo.previewLocalCompletedCleanup(preset: .days90, now: now)
        XCTAssertEqual(preview.matchedCount, 1)
        XCTAssertEqual(preview.deletedCount, 0)
        XCTAssertFalse(preview.isCloud)

        let executed = repo.executeLocalCompletedCleanup(preset: .days90, now: now)
        XCTAssertEqual(executed.deletedCount, 1)
        XCTAssertNil(repo.getTask(taskId: "clean-old-1"))
        XCTAssertNotNil(repo.getTask(taskId: "clean-old-2"))
        XCTAssertNotNil(repo.getTask(taskId: "clean-recent-1"))
        XCTAssertNotNil(repo.getTask(taskId: "clean-active-1"))

        let executedAll = repo.executeLocalCompletedCleanup(preset: .all, now: now)
        XCTAssertEqual(executedAll.deletedCount, 2)
        XCTAssertNil(repo.getTask(taskId: "clean-old-2"))
        XCTAssertNil(repo.getTask(taskId: "clean-recent-1"))
        XCTAssertNotNil(repo.getTask(taskId: "clean-active-1"))
    }

    @MainActor
    func testRenameChecklistStepPreservesCompletionAndOtherSteps() throws {
        let (repo, _, defaults, suite, url) = try makeRepo()
        defer {
            defaults.removePersistentDomain(forName: suite)
            try? FileManager.default.removeItem(at: url)
        }
        let task = try XCTUnwrap(repo.createTask(title: "编辑步骤"))
        let first = try XCTUnwrap(repo.addChecklistItem(taskId: task.id, displayName: "原文"))
        let id = try XCTUnwrap(first.value.checklistItems.first?.id)
        _ = repo.toggleChecklistItem(taskId: task.id, itemIndex: 0)
        _ = repo.addChecklistItem(taskId: task.id, displayName: "新增")
        let updated = try XCTUnwrap(repo.updateTask(taskId: task.id, checklistChanges: [
            .renamed(id: id, displayName: "修改后"),
            .renamed(id: "deleted", displayName: "已删除"),
        ]))
        XCTAssertEqual(updated.value.checklistItems.map(\.displayName), ["修改后", "新增"])
        XCTAssertEqual(updated.value.checklistItems.map(\.isChecked), [true, false])
        XCTAssertEqual(updated.value.checklistItems.first?.id, id)
    }

    @MainActor
    func testReorderChecklistItemsAndApplyReorderDeltaPreservesRemoteAdditions() throws {
        let (repo, store, defaults, suite, url) = try makeRepo()
        defer {
            defaults.removePersistentDomain(forName: suite)
            try? FileManager.default.removeItem(at: url)
        }
        let raw = #"{"title":"步骤重排","status":"notStarted","checklistItems":[{"id":"s1","displayName":"一","isChecked":true,"createdDateTime":"2026-01-01T00:00:00Z"},{"id":"s2","displayName":"二","isChecked":false,"createdDateTime":"2026-01-02T00:00:00Z"},{"id":"s3","displayName":"三","isChecked":false,"createdDateTime":"2026-01-03T00:00:00Z"}]}"#
        try store.putRecords(uid: TodoConfig.localUid, records: [
            TodoRecord(id: "task-step-reorder", kind: .task, version: 1, valueJson: raw, updatedAt: "2026-01-03T00:00:00Z"),
        ])
        repo.refreshSnapshot()

        let moved = try XCTUnwrap(repo.moveChecklistItem(taskId: "task-step-reorder", fromIndex: 2, toIndex: 0))
        XCTAssertEqual(moved.value.checklistItems.map(\.displayName), ["三", "一", "二"])
        XCTAssertTrue(moved.value.checklistItems[1].isChecked)
        XCTAssertTrue(moved.value.rawJson.contains("2026-01-01T00:00:00Z"))

        let movedOffsets = try XCTUnwrap(repo.reorderChecklistItems(taskId: "task-step-reorder", fromOffsets: IndexSet(integer: 0), toOffset: 3))
        XCTAssertEqual(movedOffsets.value.checklistItems.map(\.displayName), ["一", "二", "三"])

        // No-op & out-of-bounds return nil
        XCTAssertNil(repo.moveChecklistItem(taskId: "task-step-reorder", fromIndex: 1, toIndex: 1))
        XCTAssertNil(repo.moveChecklistItem(taskId: "task-step-reorder", fromIndex: -1, toIndex: 0))

        // Delta merge preserves concurrent remote addition at the tail
        let baseWithRemote = [
            TodoChecklistItem(id: "s1", displayName: "一", isChecked: false),
            TodoChecklistItem(id: "s2", displayName: "二", isChecked: false),
            TodoChecklistItem(id: "remote-4", displayName: "远程四", isChecked: false),
            TodoChecklistItem(id: "s3", displayName: "三", isChecked: false),
        ]
        let merged = TodoRepository.applyChecklistChanges(
            [.reordered(orderedIds: ["s3", "s1", "s2"]), .setChecked(id: "s3", isChecked: true)],
            to: baseWithRemote
        )
        XCTAssertEqual(merged.map(\.displayName), ["三", "一", "二", "远程四"])
        XCTAssertTrue(merged[0].isChecked)
    }

    @MainActor
    func testSnoozeTaskReminderUpdatesOnlyTargetedReminder() throws {
        let (repo, store, defaults, suite, url) = try makeRepo()
        defer {
            defaults.removePersistentDomain(forName: suite)
            try? FileManager.default.removeItem(at: url)
        }
        let raw = #"{"title":"吃药","status":"notStarted","isReminderOn":true,"reminderDateTime":{"dateTime":"2027-01-14T04:30:00Z","timeZone":"UTC"},"additionalReminders":[{"id":"rem-eve","dateTime":"2027-01-14T10:30:00Z","timeZone":"UTC"}]}"#
        try store.putRecords(uid: TodoConfig.localUid, records: [
            TodoRecord(id: "task-multi-snooze", kind: .task, version: 1, valueJson: raw, updatedAt: "2027-01-14T00:00:00Z"),
        ])
        repo.refreshSnapshot()

        let snoozeDate = ISO8601DateFormatter().date(from: "2027-01-14T11:00:00Z")!
        let updated = try XCTUnwrap(repo.snoozeTaskReminder(taskId: "task-multi-snooze", reminderId: "rem-eve", snoozeUntil: snoozeDate))
        XCTAssertEqual(updated.value.effectiveReminders.count, 2)
        XCTAssertEqual(updated.value.reminderDateTime?.dateTime, "2027-01-14T04:30:00Z")
        XCTAssertEqual(updated.value.additionalReminders.count, 1)
        XCTAssertEqual(updated.value.additionalReminders[0].id, "rem-eve")
        XCTAssertEqual(TodoDateUtils.parseLocalDateTime(updated.value.additionalReminders[0].asDateTime), snoozeDate)
    }
}
