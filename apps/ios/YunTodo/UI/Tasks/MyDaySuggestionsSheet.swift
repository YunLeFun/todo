import SwiftUI

struct MyDaySuggestionsSheet: View {
    let tasks: [TodoTaskItem]
    let lists: [TodoListItem]
    let onAddToMyDay: (TodoTaskItem) -> Void

    @Environment(\.dismiss) private var dismiss
    @AppStorage(MyDayDisplayStrategyStorageKeys.preferenceKey, store: TodoConfig.sharedDefaults)
    private var myDayStrategyRaw: String = MyDayDisplayStrategy.includeOverdue.rawValue

    var body: some View {
        let today = Date()
        let myDayStrategy = MyDayDisplayStrategy.fromRaw(myDayStrategyRaw)
        let listTitles = Dictionary(lists.map { ($0.id, $0.value.title) }, uniquingKeysWith: { _, latest in latest })
        let bundle = MyDaySuggestionsBuilder.build(tasks: tasks, today: today, myDayStrategy: myDayStrategy)
        let importantSuggestions = bundle.important
        let upcomingSuggestions = bundle.upcoming
        let otherSuggestions = bundle.other

        NavigationStack {
            Group {
                if bundle.isEmpty {
                    ContentUnavailableView {
                        Label("暂时没有更多建议", systemImage: "sun.max")
                    } description: {
                        Text(MyDaySuggestionsBuilder.emptyMessage(for: myDayStrategy))
                    }
                } else {
                    List {
                        if !importantSuggestions.isEmpty {
                            Section("重要待办") {
                                ForEach(importantSuggestions) { task in
                                    suggestionRow(task, listTitle: task.value.listId.flatMap { listTitles[$0] }, today: today)
                                }
                            }
                        }

                        if !upcomingSuggestions.isEmpty {
                            Section("即将到期") {
                                ForEach(upcomingSuggestions) { task in
                                    suggestionRow(task, listTitle: task.value.listId.flatMap { listTitles[$0] }, today: today)
                                }
                            }
                        }

                        if !otherSuggestions.isEmpty {
                            Section("最近添加") {
                                ForEach(otherSuggestions.prefix(15)) { task in
                                    suggestionRow(task, listTitle: task.value.listId.flatMap { listTitles[$0] }, today: today)
                                }
                            }
                        }
                    }
                    .listStyle(.insetGrouped)
                }
            }
            .navigationTitle("今日建议")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("完成") { dismiss() }
                        .fontWeight(.semibold)
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }

    private func suggestionRow(_ task: TodoTaskItem, listTitle: String?, today: Date) -> some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
                Text(task.value.title)
                    .font(.body)
                    .lineLimit(2)
                HStack(spacing: 8) {
                    if let due = TodoDateUtils.formatDueDisplay(task.value.dueDateKey, today: today) {
                        HStack(spacing: 3) {
                            Image(systemName: "calendar")
                                .font(.caption2)
                            Text(due.label)
                                .font(.caption)
                        }
                        .foregroundStyle(due.tone == .overdue ? TodoColors.overdueRed : .secondary)
                    }
                    if let listTitle {
                        HStack(spacing: 3) {
                            Image(systemName: "list.bullet")
                                .font(.caption2)
                            Text(listTitle)
                                .font(.caption)
                        }
                        .foregroundStyle(.secondary)
                    }
                }
            }
            Spacer()
            Button {
                TodoFeedbackEngine.shared.playLightTap()
                withAnimation(.snappy) {
                    onAddToMyDay(task)
                }
            } label: {
                Image(systemName: "plus.circle.fill")
                    .font(.title3)
                    .foregroundStyle(TodoColors.accent)
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.borderless)
            .accessibilityLabel("将「\(task.value.title)」加入我的一天")
        }
        .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 6, trailing: 8))
    }
}
