import Foundation
import SwiftUI
import XCTest
@testable import YunleTodo

nonisolated final class TodoCompletionFeedbackTests: XCTestCase {
    private func makeTask(
        id: String,
        title: String,
        status: TodoStatus = .notStarted,
        dueDateKey: String? = nil
    ) -> TodoTaskItem {
        var rawJson = TodoJson.buildNewTaskJson(
            title: title,
            dueDateKey: dueDateKey
        )
        if status != .notStarted {
            rawJson = TodoJson.updateTaskJson(existingRawJson: rawJson, status: status)
        }
        let parsed = TodoJson.parseTaskValue(rawJson)!
        return TodoTaskItem(
            id: id,
            version: 1,
            value: parsed,
            updatedAt: "2026-12-07T12:00:00Z"
        )
    }

    private func readUInt16LE(_ data: Data, offset: Int) -> UInt16 {
        UInt16(data[offset]) | (UInt16(data[offset + 1]) << 8)
    }

    private func readUInt32LE(_ data: Data, offset: Int) -> UInt32 {
        UInt32(data[offset])
            | (UInt32(data[offset + 1]) << 8)
            | (UInt32(data[offset + 2]) << 16)
            | (UInt32(data[offset + 3]) << 24)
    }

    private func readInt16LE(_ data: Data, offset: Int) -> Int16 {
        Int16(bitPattern: readUInt16LE(data, offset: offset))
    }

    func testCompletionChimeWavFormatAndSafety() {
        let wav = CompletionChimeSynthesizer.makeChimeWavData()
        XCTAssertGreaterThan(wav.count, 44)

        XCTAssertEqual(String(data: wav.subdata(in: 0..<4), encoding: .ascii), "RIFF")
        XCTAssertEqual(String(data: wav.subdata(in: 8..<12), encoding: .ascii), "WAVE")
        XCTAssertEqual(String(data: wav.subdata(in: 12..<16), encoding: .ascii), "fmt ")
        XCTAssertEqual(readUInt32LE(wav, offset: 16), 16)
        XCTAssertEqual(readUInt16LE(wav, offset: 20), 1) // PCM
        XCTAssertEqual(readUInt16LE(wav, offset: 22), 1) // Mono
        XCTAssertEqual(readUInt32LE(wav, offset: 24), UInt32(CompletionChimeSynthesizer.sampleRate))
        XCTAssertEqual(readUInt16LE(wav, offset: 34), 16) // Bits per sample
        XCTAssertEqual(String(data: wav.subdata(in: 36..<40), encoding: .ascii), "data")

        let dataSize = Int(readUInt32LE(wav, offset: 40))
        XCTAssertEqual(wav.count, 44 + dataSize)
        XCTAssertEqual(readUInt32LE(wav, offset: 4), UInt32(36 + dataSize))

        let sampleCount = dataSize / 2
        let expectedSamples = Int((Double(CompletionChimeSynthesizer.sampleRate) * 0.36).rounded())
        XCTAssertEqual(sampleCount, expectedSamples)

        var maxAbsSample: Int = 0
        var sumSquares: Double = 0
        for idx in 0..<sampleCount {
            let s = Int(readInt16LE(wav, offset: 44 + idx * 2))
            maxAbsSample = max(maxAbsSample, abs(s))
            sumSquares += Double(s) * Double(s)
        }

        XCTAssertGreaterThan(maxAbsSample, 1_000, "Chime audio should contain audible signal")
        XCTAssertLessThanOrEqual(maxAbsSample, 30_000, "Chime audio should not clip Int16 range")
        XCTAssertGreaterThan(sumSquares, 0)

        let lastSample = abs(Int(readInt16LE(wav, offset: 44 + (sampleCount - 1) * 2)))
        XCTAssertLessThanOrEqual(lastSample, 5, "Tail should fade cleanly to near-zero")
    }

    @MainActor
    func testFeedbackPreferencesDefaultTrueAndPersist() {
        let suiteName = "fun.yunle.todo.tests.feedback.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        XCTAssertTrue(TodoFeedbackPreferences.isSoundEnabled(defaults: defaults))
        XCTAssertTrue(TodoFeedbackPreferences.isHapticsEnabled(defaults: defaults))

        defaults.set(false, forKey: TodoFeedbackPreferences.soundEnabledKey)
        defaults.set(false, forKey: TodoFeedbackPreferences.hapticsEnabledKey)
        XCTAssertFalse(TodoFeedbackPreferences.isSoundEnabled(defaults: defaults))
        XCTAssertFalse(TodoFeedbackPreferences.isHapticsEnabled(defaults: defaults))

        defaults.set(true, forKey: TodoFeedbackPreferences.soundEnabledKey)
        defaults.set(true, forKey: TodoFeedbackPreferences.hapticsEnabledKey)
        XCTAssertTrue(TodoFeedbackPreferences.isSoundEnabled(defaults: defaults))
        XCTAssertTrue(TodoFeedbackPreferences.isHapticsEnabled(defaults: defaults))
    }

    func testLingerStorePreservesExactSlotAndHidesFromCompleted() {
        let t1 = makeTask(id: "t1", title: "One")
        let t2 = makeTask(id: "t2", title: "Two", status: .completed)
        let t3 = makeTask(id: "t3", title: "Three")
        let allTasksById = ["t1": t1, "t2": t2, "t3": t3]

        var store = TaskCompletionLingerStore()
        let token = store.begin(
            taskId: "t2",
            previousStatus: .notStarted,
            insertAfterId: "t1",
            plannedHorizon: nil,
            spawnedNextId: nil
        )

        let activeDuringLinger = store.displayedActiveTasks(
            baseActive: [t1, t3],
            allTasksById: allTasksById
        )
        XCTAssertEqual(activeDuringLinger.map(\.id), ["t1", "t2", "t3"])

        let completedDuringLinger = store.displayedCompletedTasks(baseCompleted: [t2])
        XCTAssertTrue(completedDuringLinger.isEmpty)

        XCTAssertTrue(store.finish(taskId: "t2", token: token))
        XCTAssertTrue(store.isEmpty)

        let activeAfterFinish = store.displayedActiveTasks(
            baseActive: [t1, t3],
            allTasksById: allTasksById
        )
        XCTAssertEqual(activeAfterFinish.map(\.id), ["t1", "t3"])

        let completedAfterFinish = store.displayedCompletedTasks(baseCompleted: [t2])
        XCTAssertEqual(completedAfterFinish.map(\.id), ["t2"])

        // Also verify completing the first item (insertAfterId == nil)
        let t1Completed = makeTask(id: "t1", title: "One", status: .completed)
        let firstToken = store.begin(
            taskId: "t1",
            previousStatus: .notStarted,
            insertAfterId: nil,
            plannedHorizon: nil,
            spawnedNextId: nil
        )
        let activeFirstLinger = store.displayedActiveTasks(
            baseActive: [t3],
            allTasksById: ["t1": t1Completed, "t3": t3]
        )
        XCTAssertEqual(activeFirstLinger.map(\.id), ["t1", "t3"])
        XCTAssertTrue(store.finish(taskId: "t1", token: firstToken))
    }

    func testLingerStoreHandlesRapidMultipleCompletionsInSequence() {
        let t1 = makeTask(id: "t1", title: "One")
        let t2 = makeTask(id: "t2", title: "Two", status: .completed)
        let t3 = makeTask(id: "t3", title: "Three", status: .completed)
        let t4 = makeTask(id: "t4", title: "Four")
        let allTasksById = ["t1": t1, "t2": t2, "t3": t3, "t4": t4]

        var store = TaskCompletionLingerStore()
        let token2 = store.begin(
            taskId: "t2",
            previousStatus: .notStarted,
            insertAfterId: "t1",
            plannedHorizon: nil,
            spawnedNextId: nil
        )
        let token3 = store.begin(
            taskId: "t3",
            previousStatus: .notStarted,
            insertAfterId: "t2",
            plannedHorizon: nil,
            spawnedNextId: nil
        )

        let displayed = store.displayedActiveTasks(
            baseActive: [t1, t4],
            allTasksById: allTasksById
        )
        XCTAssertEqual(displayed.map(\.id), ["t1", "t2", "t3", "t4"])

        XCTAssertTrue(store.finish(taskId: "t2", token: token2))
        let afterFirstFinish = store.displayedActiveTasks(
            baseActive: [t1, t4],
            allTasksById: allTasksById
        )
        XCTAssertEqual(afterFirstFinish.map(\.id), ["t1", "t3", "t4"])
        XCTAssertTrue(store.finish(taskId: "t3", token: token3))
        XCTAssertTrue(store.isEmpty)
    }

    func testLingerStoreRelinksAdjacentChainAcrossFinishCancelAndPrune() {
        let t1 = makeTask(id: "t1", title: "One")
        let t2 = makeTask(id: "t2", title: "Two", status: .completed)
        let t3Active = makeTask(id: "t3", title: "Three", status: .notStarted)
        let t3Completed = makeTask(id: "t3", title: "Three", status: .completed)
        let t4 = makeTask(id: "t4", title: "Four", status: .completed)
        let t5 = makeTask(id: "t5", title: "Five")

        // 1. Undo/cancel keeps dependent pointing at the restored active task (no swap)
        var undoStore = TaskCompletionLingerStore()
        let undoTok2 = undoStore.begin(taskId: "t2", previousStatus: .notStarted, insertAfterId: "t1", plannedHorizon: nil, spawnedNextId: nil)
        _ = undoStore.begin(taskId: "t3", previousStatus: .notStarted, insertAfterId: "t2", plannedHorizon: nil, spawnedNextId: nil)
        _ = undoStore.begin(taskId: "t4", previousStatus: .notStarted, insertAfterId: "t3", plannedHorizon: nil, spawnedNextId: nil)

        _ = undoStore.cancel(taskId: "t3")
        XCTAssertEqual(undoStore.entry(for: "t4")?.insertAfterId, "t3")
        let afterUndoDisplayed = undoStore.displayedActiveTasks(
            baseActive: [t1, t3Active, t5],
            allTasksById: ["t1": t1, "t2": t2, "t3": t3Active, "t4": t4, "t5": t5]
        )
        XCTAssertEqual(afterUndoDisplayed.map(\.id), ["t1", "t2", "t3", "t4", "t5"])
        XCTAssertTrue(undoStore.finish(taskId: "t2", token: undoTok2))
        let afterT2FinishWithUndo = undoStore.displayedActiveTasks(
            baseActive: [t1, t3Active, t5],
            allTasksById: ["t1": t1, "t2": t2, "t3": t3Active, "t4": t4, "t5": t5]
        )
        XCTAssertEqual(afterT2FinishWithUndo.map(\.id), ["t1", "t3", "t4", "t5"])

        // 2. Delete/discard and finish relink dependents
        var discardStore = TaskCompletionLingerStore()
        let tok2 = discardStore.begin(taskId: "t2", previousStatus: .notStarted, insertAfterId: "t1", plannedHorizon: nil, spawnedNextId: nil)
        _ = discardStore.begin(taskId: "t3", previousStatus: .notStarted, insertAfterId: "t2", plannedHorizon: nil, spawnedNextId: nil)
        _ = discardStore.begin(taskId: "t4", previousStatus: .notStarted, insertAfterId: "t3", plannedHorizon: nil, spawnedNextId: nil)

        _ = discardStore.discard(taskId: "t3")
        XCTAssertEqual(discardStore.entry(for: "t4")?.insertAfterId, "t2")
        XCTAssertTrue(discardStore.finish(taskId: "t2", token: tok2))
        XCTAssertEqual(discardStore.entry(for: "t4")?.insertAfterId, "t1")
        let remaining = discardStore.displayedActiveTasks(
            baseActive: [t1, t5],
            allTasksById: ["t1": t1, "t2": t2, "t3": t3Completed, "t4": t4, "t5": t5]
        )
        XCTAssertEqual(remaining.map(\.id), ["t1", "t4", "t5"])

        // 3. Prune relinks deleted tasks (absent from activeTaskIds) while preserving active undo targets
        var chainStore = TaskCompletionLingerStore()
        _ = chainStore.begin(taskId: "t2", previousStatus: .notStarted, insertAfterId: "t1", plannedHorizon: nil, spawnedNextId: nil)
        _ = chainStore.begin(taskId: "t3", previousStatus: .notStarted, insertAfterId: "t2", plannedHorizon: nil, spawnedNextId: nil)
        let tok4Chain = chainStore.begin(taskId: "t4", previousStatus: .notStarted, insertAfterId: "t3", plannedHorizon: nil, spawnedNextId: nil)
        _ = chainStore.prune(validCompletedTaskIds: Set(["t4"]), activeTaskIds: Set(["t1", "t5"]))
        XCTAssertEqual(chainStore.entry(for: "t4")?.insertAfterId, "t1")
        XCTAssertTrue(chainStore.finish(taskId: "t4", token: tok4Chain))

        var activePruneStore = TaskCompletionLingerStore()
        _ = activePruneStore.begin(taskId: "t2", previousStatus: .notStarted, insertAfterId: "t1", plannedHorizon: nil, spawnedNextId: nil)
        _ = activePruneStore.begin(taskId: "t3", previousStatus: .notStarted, insertAfterId: "t2", plannedHorizon: nil, spawnedNextId: nil)
        _ = activePruneStore.prune(validCompletedTaskIds: Set(["t3"]), activeTaskIds: Set(["t1", "t2", "t5"]))
        XCTAssertEqual(activePruneStore.entry(for: "t3")?.insertAfterId, "t2")
    }

    func testLingerStoreBottomUpRapidCompletionsPreserveOrder() {
        let t1 = makeTask(id: "t1", title: "One")
        let t2Active = makeTask(id: "t2", title: "Two")
        let t2Done = makeTask(id: "t2", title: "Two", status: .completed)
        let t3Done = makeTask(id: "t3", title: "Three", status: .completed)
        let t4 = makeTask(id: "t4", title: "Four")
        let allTasksById = ["t1": t1, "t2": t2Done, "t3": t3Done, "t4": t4]

        // Bottom-up middle pair: [t1, t2, t3, t4] -> tap t3 first (after t2), then tap t2 (after t1)
        var store = TaskCompletionLingerStore()
        _ = store.begin(taskId: "t3", previousStatus: .notStarted, insertAfterId: "t2", plannedHorizon: nil, spawnedNextId: nil)
        _ = store.begin(taskId: "t2", previousStatus: .notStarted, insertAfterId: "t1", plannedHorizon: nil, spawnedNextId: nil)

        let displayed = store.displayedActiveTasks(baseActive: [t1, t4], allTasksById: allTasksById)
        XCTAssertEqual(displayed.map(\.id), ["t1", "t2", "t3", "t4"])

        // Bottom-up top edge: [t1, t2, t3] -> tap t2 first (after t1), then tap t1 (insertAfterId nil)
        var topStore = TaskCompletionLingerStore()
        let t1Done = makeTask(id: "t1", title: "One", status: .completed)
        _ = topStore.begin(taskId: "t2", previousStatus: .notStarted, insertAfterId: "t1", plannedHorizon: nil, spawnedNextId: nil)
        _ = topStore.begin(taskId: "t1", previousStatus: .notStarted, insertAfterId: nil, plannedHorizon: nil, spawnedNextId: nil)

        let topDisplayed = topStore.displayedActiveTasks(
            baseActive: [t4],
            allTasksById: ["t1": t1Done, "t2": t2Done, "t4": t4]
        )
        XCTAssertEqual(topDisplayed.map(\.id), ["t1", "t2", "t4"])
        _ = t2Active
    }

    @MainActor
    func testTaskCompletionCoordinatorLifecycleAndCancellation() async {
        let clock = ManualTestClock()
        let coordinator = TaskCompletionCoordinator(clock: clock)

        var tasks = [
            makeTask(id: "t1", title: "One"),
            makeTask(id: "t2", title: "Two"),
            makeTask(id: "t3", title: "Three"),
        ]

        func toggleRepo(_ task: TodoTaskItem) -> TaskCompletionOutcome? {
            guard let idx = tasks.firstIndex(where: { $0.id == task.id }) else { return nil }
            let nextStatus: TodoStatus = tasks[idx].value.isCompleted ? .notStarted : .completed
            tasks[idx] = makeTask(id: task.id, title: task.value.title, status: nextStatus)
            return TaskCompletionOutcome(task: tasks[idx], spawnedNextId: nil)
        }

        func undoRepo(taskId: String, previousStatus: TodoStatus, spawnedChildId _: String?) {
            guard let idx = tasks.firstIndex(where: { $0.id == taskId }) else { return }
            tasks[idx] = makeTask(id: taskId, title: tasks[idx].value.title, status: previousStatus)
        }

        // Complete t2 -> starts lingering immediately
        coordinator.toggleComplete(
            tasks[1],
            inDisplayedSlice: tasks,
            plannedHorizon: nil,
            skipLinger: false,
            onToggleComplete: toggleRepo,
            onUndoStatus: undoRepo
        )
        XCTAssertTrue(coordinator.lingerStore.contains("t2"))
        XCTAssertFalse(coordinator.completedHeaderHighlighted)

        // Rapid double-tap on lingering t2 cancels linger and restores status
        coordinator.toggleComplete(
            tasks[1],
            inDisplayedSlice: tasks,
            plannedHorizon: nil,
            skipLinger: false,
            onToggleComplete: toggleRepo,
            onUndoStatus: undoRepo
        )
        XCTAssertFalse(coordinator.lingerStore.contains("t2"))
        XCTAssertEqual(tasks[1].value.status, .notStarted)

        // Complete t2 again and advance clock deterministically through linger -> highlight -> fade-out
        coordinator.toggleComplete(
            tasks[1],
            inDisplayedSlice: tasks,
            plannedHorizon: nil,
            skipLinger: false,
            onToggleComplete: toggleRepo,
            onUndoStatus: undoRepo
        )
        XCTAssertTrue(coordinator.lingerStore.contains("t2"))

        await clock.advance(by: .milliseconds(560), waitingForAtLeast: 1)
        XCTAssertFalse(coordinator.lingerStore.contains("t2"))
        XCTAssertFalse(coordinator.completedHeaderHighlighted)

        await clock.advance(by: .milliseconds(160), waitingForAtLeast: 2)
        XCTAssertTrue(coordinator.completedHeaderHighlighted)
        XCTAssertEqual(coordinator.recentlyLandedCompletedId, "t2")

        await clock.advance(by: .milliseconds(420), waitingForAtLeast: 2)
        XCTAssertFalse(coordinator.completedHeaderHighlighted)

        await clock.advance(by: .milliseconds(200), waitingForAtLeast: 1)
        XCTAssertNil(coordinator.recentlyLandedCompletedId)

        // skipLinger (Reduce Motion / VoiceOver) skips linger and triggers highlight immediately
        coordinator.toggleComplete(
            tasks[0],
            inDisplayedSlice: tasks,
            plannedHorizon: nil,
            skipLinger: true,
            onToggleComplete: toggleRepo,
            onUndoStatus: undoRepo
        )
        XCTAssertFalse(coordinator.lingerStore.contains("t1"))
        await clock.waitForWaiters(atLeast: 2)
        XCTAssertTrue(coordinator.completedHeaderHighlighted)
        XCTAssertEqual(coordinator.recentlyLandedCompletedId, "t1")

        coordinator.clearAll()
        XCTAssertTrue(coordinator.lingerStore.isEmpty)
        XCTAssertFalse(coordinator.completedHeaderHighlighted)
        XCTAssertNil(coordinator.recentlyLandedCompletedId)
    }

    func testParsedTaskPrecomputesHasNoteAcrossFormats() {
        let emptyRaw = TodoJson.buildNewTaskJson(title: "Empty", noteText: nil)
        XCTAssertFalse(TodoJson.parseTaskValue(emptyRaw)?.hasNote ?? true)

        let whitespaceRaw = TodoJson.buildNewTaskJson(title: "Spaces", noteText: "   \n  ")
        XCTAssertFalse(TodoJson.parseTaskValue(whitespaceRaw)?.hasNote ?? true)

        let plainRaw = TodoJson.buildNewTaskJson(title: "Note", noteText: "记得带伞")
        XCTAssertTrue(TodoJson.parseTaskValue(plainRaw)?.hasNote ?? false)

        let htmlWithText = #"{"title":"HTML","status":"notStarted","body":{"content":"<p>第一行<br/>第二行</p>","contentType":"html"}}"#
        XCTAssertTrue(TodoJson.parseTaskValue(htmlWithText)?.hasNote ?? false)

        let htmlEmptyTags = #"{"title":"EmptyHTML","status":"notStarted","body":{"content":"<p><br/></p>","contentType":"html"}}"#
        XCTAssertFalse(TodoJson.parseTaskValue(htmlEmptyTags)?.hasNote ?? true)
    }

    func testLingerStoreHoldsBackRecurringSpawnedChildUntilFinish() {
        let parent = makeTask(id: "parent", title: "Daily Habit", status: .completed)
        let spawned = makeTask(id: "child", title: "Daily Habit", status: .notStarted)
        let other = makeTask(id: "other", title: "Other", status: .notStarted)
        let allTasksById = ["parent": parent, "child": spawned, "other": other]

        var store = TaskCompletionLingerStore()
        let token = store.begin(
            taskId: "parent",
            previousStatus: .notStarted,
            insertAfterId: nil,
            plannedHorizon: nil,
            spawnedNextId: "child"
        )

        let duringLinger = store.displayedActiveTasks(
            baseActive: [spawned, other],
            allTasksById: allTasksById
        )
        XCTAssertEqual(duringLinger.map(\.id), ["parent", "other"])

        XCTAssertTrue(store.finish(taskId: "parent", token: token))

        let afterFinish = store.displayedActiveTasks(
            baseActive: [spawned, other],
            allTasksById: allTasksById
        )
        XCTAssertEqual(afterFinish.map(\.id), ["child", "other"])
    }

    func testLingerStorePlannedHorizonIsolation() {
        let todayTask = makeTask(id: "today-1", title: "Today", status: .completed, dueDateKey: "2026-12-07")
        let overdueTask = makeTask(id: "overdue-1", title: "Overdue", status: .notStarted, dueDateKey: "2026-12-06")
        let laterTask = makeTask(id: "later-1", title: "Later", status: .notStarted, dueDateKey: "2026-12-15")
        let allTasksById = [
            "today-1": todayTask,
            "overdue-1": overdueTask,
            "later-1": laterTask,
        ]

        var store = TaskCompletionLingerStore()
        _ = store.begin(
            taskId: "today-1",
            previousStatus: .notStarted,
            insertAfterId: nil,
            plannedHorizon: .today,
            spawnedNextId: nil
        )

        let todayBucket = store.displayedActiveTasks(
            baseActive: [],
            allTasksById: allTasksById,
            plannedHorizon: .today,
            matchAnyHorizon: false
        )
        let overdueBucket = store.displayedActiveTasks(
            baseActive: [overdueTask],
            allTasksById: allTasksById,
            plannedHorizon: .overdue,
            matchAnyHorizon: false
        )
        let laterBucket = store.displayedActiveTasks(
            baseActive: [laterTask],
            allTasksById: allTasksById,
            plannedHorizon: .later,
            matchAnyHorizon: false
        )

        XCTAssertEqual(todayBucket.map(\.id), ["today-1"])
        XCTAssertEqual(overdueBucket.map(\.id), ["overdue-1"])
        XCTAssertEqual(laterBucket.map(\.id), ["later-1"])
    }

    func testLingerStoreIgnoresStaleTokenAndPrunesUndoneTasks() {
        let t2 = makeTask(id: "t2", title: "Two", status: .completed)

        var store = TaskCompletionLingerStore()
        let firstToken = store.begin(
            taskId: "t1",
            previousStatus: .notStarted,
            insertAfterId: nil,
            plannedHorizon: nil,
            spawnedNextId: nil
        )
        let secondToken = store.begin(
            taskId: "t1",
            previousStatus: .inProgress,
            insertAfterId: nil,
            plannedHorizon: nil,
            spawnedNextId: nil
        )
        _ = store.begin(
            taskId: "t2",
            previousStatus: .notStarted,
            insertAfterId: "t1",
            plannedHorizon: nil,
            spawnedNextId: nil
        )

        XCTAssertFalse(store.finish(taskId: "t1", token: firstToken))
        XCTAssertTrue(store.contains("t1"))

        let pruned = store.prune(validCompletedTaskIds: Set([t2.id]))
        XCTAssertEqual(pruned, ["t1"])
        XCTAssertFalse(store.contains("t1"))
        XCTAssertTrue(store.contains("t2"))

        // Second token for t1 is no longer present after prune
        XCTAssertFalse(store.finish(taskId: "t1", token: secondToken))
    }

    func testCompletionFireworkBurstContainsCloudsStarsAndStardust() {
        let burst = CompletionFireworkBurst.make(
            origin: CGPoint(x: 32, y: 120),
            createdAt: 100.0,
            isImportant: false,
            seed: 42
        )

        XCTAssertEqual(burst.origin, CGPoint(x: 32, y: 120))
        XCTAssertFalse(burst.isImportant)
        XCTAssertFalse(burst.isFinished(at: 100.25))
        XCTAssertTrue(burst.isFinished(at: 100.0 + burst.duration))

        let kinds = burst.particles.map(\.kind)
        XCTAssertTrue(kinds.contains(.cloud))
        XCTAssertTrue(kinds.contains(.fourPointStar))
        XCTAssertTrue(kinds.contains(.fivePointStar))
        XCTAssertTrue(kinds.contains(.stardust))
    }

    func testImportantTaskFireworkIsRicherAndMoreGolden() {
        let normal = CompletionFireworkBurst.make(
            origin: CGPoint(x: 40, y: 100),
            createdAt: 10.0,
            isImportant: false,
            seed: 7
        )
        let important = CompletionFireworkBurst.make(
            origin: CGPoint(x: 40, y: 100),
            createdAt: 10.0,
            isImportant: true,
            seed: 7
        )

        XCTAssertGreaterThan(important.particles.count, normal.particles.count)

        let normalGoldenStars = normal.particles.filter {
            ($0.kind == .fourPointStar || $0.kind == .fivePointStar)
                && ($0.colorToken == .gold || $0.colorToken == .softGold)
        }.count
        let importantGoldenStars = important.particles.filter {
            ($0.kind == .fourPointStar || $0.kind == .fivePointStar)
                && ($0.colorToken == .gold || $0.colorToken == .softGold)
        }.count
        XCTAssertGreaterThan(importantGoldenStars, normalGoldenStars)
    }

    func testFireworkPhysicsCloudsFloatUpwardAndFadeCleanly() {
        let burst = CompletionFireworkBurst.make(
            origin: .zero,
            createdAt: 0,
            isImportant: false,
            seed: 99
        )

        let clouds = burst.particles.filter { $0.kind == .cloud }
        XCTAssertFalse(clouds.isEmpty)
        for cloud in clouds {
            XCTAssertLessThan(cloud.gravity, 0, "Clouds should puff lightly upward")
            let midTime = cloud.delay + cloud.lifetime * 0.4
            let midState = cloud.state(at: midTime)
            XCTAssertNotNil(midState)
            XCTAssertGreaterThan(midState?.opacity ?? 0, 0.5)
            XCTAssertNil(cloud.state(at: cloud.delay + cloud.lifetime + 0.01))
        }
    }

    func testFireworkVectorShapesProduceValidPaths() {
        let cloudRect = CGRect(x: 0, y: 0, width: 24, height: 16)
        let starRect = CGRect(x: 0, y: 0, width: 16, height: 16)

        let cloud = CompletionFireworksShapes.cloudPath(in: cloudRect)
        let fourStar = CompletionFireworksShapes.fourPointStarPath(in: starRect)
        let fiveStar = CompletionFireworksShapes.fivePointStarPath(in: starRect)

        XCTAssertFalse(cloud.isEmpty)
        XCTAssertFalse(fourStar.isEmpty)
        XCTAssertFalse(fiveStar.isEmpty)

        XCTAssertTrue(cloudRect.insetBy(dx: -0.5, dy: -0.5).contains(cloud.boundingRect))
        XCTAssertTrue(starRect.insetBy(dx: -0.5, dy: -0.5).contains(fourStar.boundingRect))
        XCTAssertTrue(starRect.insetBy(dx: -0.5, dy: -0.5).contains(fiveStar.boundingRect))
    }
}

nonisolated private final class ManualTestClock: Clock, @unchecked Sendable {
    typealias Instant = ContinuousClock.Instant

    private struct Waiter {
        let id: UUID
        let deadline: ContinuousClock.Instant
        let continuation: CheckedContinuation<Void, any Error>
    }

    private let lock = NSLock()
    private var currentNow: ContinuousClock.Instant = ContinuousClock().now
    private var waiters: [Waiter] = []

    var now: ContinuousClock.Instant {
        lock.withLock { currentNow }
    }

    var minimumResolution: Duration { .milliseconds(1) }

    func sleep(until deadline: ContinuousClock.Instant, tolerance _: Duration?) async throws {
        try Task.checkCancellation()
        let waiterId = UUID()
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                lock.lock()
                if deadline <= currentNow {
                    lock.unlock()
                    continuation.resume()
                    return
                }
                waiters.append(Waiter(id: waiterId, deadline: deadline, continuation: continuation))
                lock.unlock()
            }
        } onCancel: {
            lock.lock()
            let cancelled = waiters.first { $0.id == waiterId }
            waiters.removeAll { $0.id == waiterId }
            lock.unlock()
            cancelled?.continuation.resume(throwing: CancellationError())
        }
    }

    @MainActor
    func waitForWaiters(atLeast count: Int) async {
        for _ in 0..<200 {
            let ready = lock.withLock { waiters.count >= count }
            if ready { return }
            await Task.yield()
            if !(lock.withLock { waiters.count >= count }) {
                try? await ContinuousClock().sleep(for: .milliseconds(1))
            }
        }
    }

    @MainActor
    func advance(by duration: Duration, waitingForAtLeast expectedWaiters: Int = 1) async {
        if expectedWaiters > 0 {
            await waitForWaiters(atLeast: expectedWaiters)
        }

        let dueWaiters: [Waiter] = lock.withLock {
            currentNow = currentNow.advanced(by: duration)
            let due = waiters.filter { $0.deadline <= currentNow }
            waiters.removeAll { $0.deadline <= currentNow }
            return due
        }

        for waiter in dueWaiters {
            waiter.continuation.resume()
        }

        for _ in 0..<6 {
            await Task.yield()
        }
    }
}
