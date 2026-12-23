import SwiftUI

struct AddExistingTasksSheet: View {
    let targetList: TodoListItem
    let tasks: [TodoTaskItem]
    let lists: [TodoListItem]
    let onConfirmMove: ([String]) -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var searchQuery: String = ""
    @State private var includeCompleted: Bool = false
    @State private var selectedIds: Set<String> = []

    private var listTitlesById: [String: String] {
        Dictionary(lists.map { ($0.id, $0.value.title) }, uniquingKeysWith: { _, latest in latest })
    }

    private var candidates: [TodoTaskItem] {
        let trimmed = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        return tasks.filter { task in
            if task.value.listId == targetList.id { return false }
            if !includeCompleted && task.value.isCompleted { return false }
            guard !trimmed.isEmpty else { return true }
            if task.value.title.localizedCaseInsensitiveContains(trimmed) { return true }
            let sourceName = task.value.listId.flatMap { listTitlesById[$0] } ?? "收集箱"
            if sourceName.localizedCaseInsensitiveContains(trimmed) { return true }
            return TodoTagHelper.matchesSearch(tags: task.value.tags, query: trimmed)
        }
        .sorted { lhs, rhs in
            if lhs.value.isCompleted != rhs.value.isCompleted {
                return !lhs.value.isCompleted
            }
            return lhs.updatedAt > rhs.updatedAt
        }
    }

    private var filteredIds: Set<String> {
        Set(candidates.map(\.id))
    }

    private var allFilteredSelected: Bool {
        !filteredIds.isEmpty && filteredIds.isSubset(of: selectedIds)
    }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    Toggle("显示已完成", isOn: $includeCompleted)
                        .accessibilityIdentifier("ios_add_existing_toggle_completed")
                    if !filteredIds.isEmpty {
                        Button(allFilteredSelected ? "取消全选" : "全选当前筛选 (\(filteredIds.count))") {
                            if allFilteredSelected {
                                selectedIds.subtract(filteredIds)
                            } else {
                                selectedIds.formUnion(filteredIds)
                            }
                        }
                        .accessibilityIdentifier("ios_add_existing_select_all")
                    }
                }

                if candidates.isEmpty {
                    Section {
                        ContentUnavailableView(
                            searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                                ? "没有可移入的已有待办"
                                : "没有匹配的待办",
                            systemImage: "tray"
                        )
                        .listRowBackground(Color.clear)
                    }
                } else {
                    Section {
                        ForEach(candidates) { task in
                            let isSelected = selectedIds.contains(task.id)
                            let sourceLabel = task.value.listId.flatMap { listTitlesById[$0] } ?? "收集箱"
                            let dueLabel = TodoDateUtils.formatDueDisplay(task.value.dueDateKey)?.label
                            let meta = [sourceLabel, dueLabel].compactMap { $0 }.joined(separator: " · ")

                            Button {
                                if isSelected {
                                    selectedIds.remove(task.id)
                                } else {
                                    selectedIds.insert(task.id)
                                }
                            } label: {
                                HStack(spacing: 12) {
                                    Image(systemName: isSelected ? "checkmark.circle.fill" : "circle")
                                        .font(.title3)
                                        .foregroundStyle(isSelected ? TodoColors.accent : .secondary)

                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(task.value.title)
                                            .font(.body)
                                            .strikethrough(task.value.isCompleted)
                                            .foregroundStyle(task.value.isCompleted ? .secondary : .primary)
                                            .lineLimit(1)
                                        Text(meta)
                                            .font(.caption)
                                            .foregroundStyle(.secondary)
                                            .lineLimit(1)
                                    }
                                    Spacer()
                                }
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("ios_add_existing_row_\(task.id)")
                        }
                    }
                }
            }
            .searchable(text: $searchQuery, prompt: "搜索待办标题、来源清单或 #标签…")
            .navigationTitle("添加到「\(targetList.value.title)」")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("移入 (\(selectedIds.count))") {
                        onConfirmMove(Array(selectedIds))
                        dismiss()
                    }
                    .fontWeight(.semibold)
                    .disabled(selectedIds.isEmpty)
                    .accessibilityIdentifier("ios_add_existing_confirm")
                }
            }
        }
    }
}
