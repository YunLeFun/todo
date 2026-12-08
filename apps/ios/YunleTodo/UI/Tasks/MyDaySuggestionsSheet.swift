import SwiftUI

struct MyDaySuggestionsSheet: View {
    let tasks: [TodoTaskItem]
    let lists: [TodoListItem]
    let onAddToMyDay: (TodoTaskItem) -> Void

    @Environment(\.dismiss) private var dismiss

    var body: some View {
        let today = Date()
        let listTitles = Dictionary(lists.map { ($0.id, $0.value.title) }, uniquingKeysWith: { _, latest in latest })
        let candidates = tasks.filter { !$0.value.isCompleted && !$0.value.isTodayOrMyDay(today: today) }
        let importantSuggestions = candidates.filter(\.value.isImportant)
        let upcomingSuggestions = candidates.filter { !$0.value.isImportant && $0.value.dueDateKey != nil }
            .sorted { ($0.value.dueDateKey ?? "9999-99-99") < ($1.value.dueDateKey ?? "9999-99-99") }
        let otherSuggestions = candidates.filter { !$0.value.isImportant && $0.value.dueDateKey == nil }

        NavigationStack {
            Group {
                if candidates.isEmpty {
                    ContentUnavailableView {
                        Label("暂时没有更多建议", systemImage: "sun.max")
                    } description: {
                        Text("其余未完成的待办都已经在你的「我的一天」或今日到期清单中。")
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
