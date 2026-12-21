import Foundation
import WidgetKit

struct TodoWidgetEntry: TimelineEntry {
    let date: Date
    let uid: String
    let tasks: [TodoTaskItem]
    let totalRemaining: Int
    let needsAppOpen: Bool

    init(
        date: Date,
        uid: String,
        tasks: [TodoTaskItem],
        totalRemaining: Int,
        needsAppOpen: Bool = false
    ) {
        self.date = date
        self.uid = uid
        self.tasks = tasks
        self.totalRemaining = totalRemaining
        self.needsAppOpen = needsAppOpen
    }
}

struct TodoWidgetTimelineProvider: TimelineProvider {
    func placeholder(in context: Context) -> TodoWidgetEntry {
        TodoWidgetEntry(
            date: Date(),
            uid: TodoConfig.localUid,
            tasks: [
                TodoTaskItem(
                    id: "placeholder-1",
                    version: 1,
                    value: TodoTaskValue(
                        title: "整理今日待办事项",
                        status: .notStarted,
                        importance: .high,
                        rawJson: "{}"
                    ),
                    updatedAt: ""
                ),
                TodoTaskItem(
                    id: "placeholder-2",
                    version: 1,
                    value: TodoTaskValue(
                        title: "确认本周工作节奏",
                        status: .notStarted,
                        rawJson: "{}"
                    ),
                    updatedAt: ""
                ),
            ],
            totalRemaining: 2
        )
    }

    func getSnapshot(in context: Context, completion: @escaping (TodoWidgetEntry) -> Void) {
        completion(loadEntry())
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<TodoWidgetEntry>) -> Void) {
        let entry = loadEntry()
        let cal = TodoDateUtils.gregorianCalendar()
        let tomorrowStart = cal.startOfDay(
            for: cal.date(byAdding: .day, value: 1, to: Date()) ?? Date().addingTimeInterval(86_400)
        )
        completion(Timeline(entries: [entry], policy: .after(tomorrowStart)))
    }

    private func loadEntry() -> TodoWidgetEntry {
        let today = Date()
        guard let uid = TodoConfig.readSharedActiveUidStrict() else {
            return TodoWidgetEntry(
                date: today,
                uid: TodoConfig.localUid,
                tasks: [],
                totalRemaining: 0,
                needsAppOpen: true
            )
        }
        guard let store = try? SqliteTodoLocalStore.openShared(),
              let records = try? store.tryListRecords(uid: uid)
        else {
            return TodoWidgetEntry(date: today, uid: uid, tasks: [], totalRemaining: 0)
        }
        let tasks: [TodoTaskItem] = records.compactMap { record in
            guard record.kind == .task,
                  record.deletedAt == nil,
                  let raw = record.valueJson,
                  let parsed = TodoJson.parseTaskValue(raw)
            else {
                return nil
            }
            return TodoTaskItem(id: record.id, version: record.version, value: parsed, updatedAt: record.updatedAt)
        }
        let activeCount = tasks.filter { !$0.value.isCompleted }.count
        let strategy = MyDayDisplayStrategyPreferences.current()
        let sorted = TodoRepository.sortTasksForWidget(tasks, today: today, limit: 8, myDayStrategy: strategy)
        return TodoWidgetEntry(date: today, uid: uid, tasks: sorted, totalRemaining: activeCount)
    }
}
