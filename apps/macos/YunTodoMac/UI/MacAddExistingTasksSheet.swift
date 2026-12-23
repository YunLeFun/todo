import SwiftUI

struct MacAddExistingTasksSheet: View {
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
        VStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 6) {
                Text("添加已有待办到「\(targetList.value.title)」")
                    .font(.headline)
                Text("勾选收集箱或其他清单中的待办，批量移入当前清单。")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                TextField("搜索待办标题、来源清单或 #标签…", text: $searchQuery)
                    .textFieldStyle(.roundedBorder)
                    .padding(.top, 4)
                    .accessibilityIdentifier("mac_add_existing_search")
                HStack {
                    Toggle("显示已完成", isOn: $includeCompleted)
                        .toggleStyle(.checkbox)
                        .accessibilityIdentifier("mac_add_existing_toggle_completed")
                    Spacer()
                    Button(allFilteredSelected ? "取消全选" : "全选当前筛选 (\(filteredIds.count))") {
                        if allFilteredSelected {
                            selectedIds.subtract(filteredIds)
                        } else {
                            selectedIds.formUnion(filteredIds)
                        }
                    }
                    .buttonStyle(.borderless)
                    .disabled(filteredIds.isEmpty)
                    .accessibilityIdentifier("mac_add_existing_select_all")
                }
                .padding(.top, 4)
            }
            .padding(16)

            Divider()

            if candidates.isEmpty {
                ContentUnavailableView(
                    searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                        ? "没有可移入的已有待办"
                        : "没有匹配的待办",
                    systemImage: "tray"
                )
                .frame(maxWidth: .infinity, minHeight: 200, maxHeight: .infinity)
            } else {
                List(candidates) { task in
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
                        HStack(spacing: 10) {
                            Image(systemName: isSelected ? "checkmark.circle.fill" : "circle")
                                .foregroundStyle(isSelected ? TodoColors.accent : .secondary)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(task.value.title)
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
                    .accessibilityIdentifier("mac_add_existing_row_\(task.id)")
                }
                .frame(minHeight: 220, maxHeight: 340)
            }

            Divider()

            HStack {
                Spacer()
                Button("取消") { dismiss() }
                    .keyboardShortcut(.cancelAction)
                Button("移入清单 (\(selectedIds.count))") {
                    onConfirmMove(Array(selectedIds))
                    dismiss()
                }
                .buttonStyle(.borderedProminent)
                .disabled(selectedIds.isEmpty)
                .keyboardShortcut(.defaultAction)
                .accessibilityIdentifier("mac_add_existing_confirm")
            }
            .padding(14)
        }
        .frame(width: 460)
    }
}
