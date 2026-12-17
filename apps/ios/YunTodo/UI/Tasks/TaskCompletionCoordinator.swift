import Foundation
import SwiftUI

@Observable
final class TaskCompletionCoordinator {
    private(set) var lingerStore = TaskCompletionLingerStore()
    private(set) var completedHeaderHighlighted: Bool = false
    private(set) var recentlyLandedCompletedId: String?

    @ObservationIgnored private var lingerTimerTasks: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var completedHighlightTask: Task<Void, Never>?
    @ObservationIgnored private var landedHighlightTask: Task<Void, Never>?
    @ObservationIgnored private let clock: any Clock<Duration>

    init(clock: any Clock<Duration> = ContinuousClock()) {
        self.clock = clock
    }

    func toggleComplete(
        _ task: TodoTaskItem,
        inDisplayedSlice slice: [TodoTaskItem],
        plannedHorizon: PlannedHorizon?,
        skipLinger: Bool,
        onToggleComplete: (TodoTaskItem) -> TaskCompletionOutcome?,
        onUndoStatus: (_ taskId: String, _ previousStatus: TodoStatus, _ spawnedChildId: String?) -> Void
    ) {
        if let entry = lingerStore.entry(for: task.id) {
            lingerTimerTasks.removeValue(forKey: task.id)?.cancel()
            withAnimation(.default) {
                _ = lingerStore.cancel(taskId: task.id)
                onUndoStatus(entry.taskId, entry.previousStatus, entry.spawnedNextId)
            }
            return
        }

        if !task.value.isCompleted {
            let idx = slice.firstIndex { $0.id == task.id }
            let insertAfterId: String? = if let idx, idx > 0 { slice[idx - 1].id } else { nil }

            if skipLinger {
                let outcome = withAnimation(.easeInOut(duration: 0.2)) {
                    onToggleComplete(task)
                }
                if outcome?.task.value.isCompleted == true {
                    scheduleCompletedLandingHighlight(landedTaskId: task.id, delayMs: 0)
                }
                return
            }

            guard let outcome = onToggleComplete(task), outcome.task.value.isCompleted else {
                return
            }

            let token = lingerStore.begin(
                taskId: task.id,
                previousStatus: task.value.status,
                insertAfterId: insertAfterId,
                plannedHorizon: plannedHorizon,
                spawnedNextId: outcome.spawnedNextId
            )

            lingerTimerTasks.removeValue(forKey: task.id)?.cancel()
            lingerTimerTasks[task.id] = Task { [weak self] in
                guard let self else { return }
                try? await self.clock.sleep(for: .milliseconds(560))
                guard !Task.isCancelled else { return }
                self.lingerTimerTasks.removeValue(forKey: task.id)
                let moved = withAnimation(.default) {
                    self.lingerStore.finish(taskId: task.id, token: token)
                }
                if moved {
                    self.scheduleCompletedLandingHighlight(landedTaskId: task.id, delayMs: 160)
                }
            }
            return
        }

        withAnimation(.default) {
            _ = onToggleComplete(task)
        }
    }

    func discardLinger(taskId: String) {
        lingerTimerTasks.removeValue(forKey: taskId)?.cancel()
        withAnimation(.default) {
            _ = lingerStore.discard(taskId: taskId)
        }
    }

    func beginExternalLinger(
        taskId: String,
        insertAfterId: String?,
        previousStatus: TodoStatus = .notStarted
    ) {
        let token = lingerStore.begin(
            taskId: taskId,
            previousStatus: previousStatus,
            insertAfterId: insertAfterId,
            plannedHorizon: nil,
            spawnedNextId: nil
        )
        lingerTimerTasks.removeValue(forKey: taskId)?.cancel()
        lingerTimerTasks[taskId] = Task { [weak self] in
            guard let self else { return }
            try? await self.clock.sleep(for: .milliseconds(560))
            guard !Task.isCancelled else { return }
            self.lingerTimerTasks.removeValue(forKey: taskId)
            let moved = withAnimation(.default) {
                self.lingerStore.finish(taskId: taskId, token: token)
            }
            if moved {
                self.scheduleCompletedLandingHighlight(landedTaskId: taskId, delayMs: 160)
            }
        }
    }

    func cancelExternalLinger(taskId: String) {
        lingerTimerTasks.removeValue(forKey: taskId)?.cancel()
        withAnimation(.default) {
            _ = lingerStore.cancel(taskId: taskId)
        }
    }

    func prune(validCompletedTaskIds: Set<String>, activeTaskIds: Set<String> = []) {
        let prunedIds = lingerStore.prune(
            validCompletedTaskIds: validCompletedTaskIds,
            activeTaskIds: activeTaskIds
        )
        for id in prunedIds {
            lingerTimerTasks.removeValue(forKey: id)?.cancel()
        }
    }

    func clearAll() {
        for timer in lingerTimerTasks.values {
            timer.cancel()
        }
        lingerTimerTasks.removeAll()
        lingerStore.clearAll()
        completedHighlightTask?.cancel()
        completedHighlightTask = nil
        landedHighlightTask?.cancel()
        landedHighlightTask = nil
        completedHeaderHighlighted = false
        recentlyLandedCompletedId = nil
    }

    func scheduleCompletedLandingHighlight(landedTaskId: String, delayMs: Int) {
        completedHighlightTask?.cancel()
        landedHighlightTask?.cancel()

        completedHighlightTask = Task { [weak self] in
            guard let self else { return }
            if delayMs > 0 {
                try? await self.clock.sleep(for: .milliseconds(delayMs))
                guard !Task.isCancelled else { return }
            }
            self.completedHeaderHighlighted = true
            try? await self.clock.sleep(for: .milliseconds(420))
            guard !Task.isCancelled else { return }
            withAnimation(.easeOut(duration: 0.32)) {
                self.completedHeaderHighlighted = false
            }
            self.completedHighlightTask = nil
        }

        landedHighlightTask = Task { [weak self] in
            guard let self else { return }
            if delayMs > 0 {
                try? await self.clock.sleep(for: .milliseconds(delayMs))
                guard !Task.isCancelled else { return }
            }
            withAnimation(.easeOut(duration: 0.18)) {
                self.recentlyLandedCompletedId = landedTaskId
            }
            try? await self.clock.sleep(for: .milliseconds(620))
            guard !Task.isCancelled else { return }
            withAnimation(.easeOut(duration: 0.38)) {
                if self.recentlyLandedCompletedId == landedTaskId {
                    self.recentlyLandedCompletedId = nil
                }
            }
            self.landedHighlightTask = nil
        }
    }
}
