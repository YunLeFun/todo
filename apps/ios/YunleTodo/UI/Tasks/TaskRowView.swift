import SwiftUI

struct TaskRowView: View {
    let task: TodoTaskItem
    let listTitle: String?
    let showListChip: Bool
    let showMyDayBadge: Bool
    let onToggleComplete: () -> Void
    let onToggleImportant: () -> Void
    let onTap: () -> Void

    @Environment(\.colorScheme) private var colorScheme

    init(
        task: TodoTaskItem,
        listTitle: String?,
        showListChip: Bool,
        showMyDayBadge: Bool = true,
        onToggleComplete: @escaping () -> Void,
        onToggleImportant: @escaping () -> Void,
        onTap: @escaping () -> Void
    ) {
        self.task = task
        self.listTitle = listTitle
        self.showListChip = showListChip
        self.showMyDayBadge = showMyDayBadge
        self.onToggleComplete = onToggleComplete
        self.onToggleImportant = onToggleImportant
        self.onTap = onTap
    }

    var body: some View {
        let isCompleted = task.value.isCompleted
        let dueDisplay = TodoDateUtils.formatDueDisplay(task.value.dueDateKey)
        let reminderDisplay = task.value.isReminderOn ? TodoDateUtils.formatReminderDisplay(task.value.reminderDateTime) : nil
        let recurrenceLabel = task.value.recurrence?.displayLabel
        let inMyDay = showMyDayBadge && task.value.isInMyDay()
        let notePreview = TodoJson.extractPlainTextNote(task.value.body)
        let checklistTotal = task.value.checklistTotal
        let checklistDone = task.value.checklistDone
        let linkCount = task.value.safeLinkedResources.count

        HStack(alignment: .center, spacing: 6) {
            Button {
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                onToggleComplete()
            } label: {
                Image(systemName: isCompleted ? "checkmark.circle.fill" : "circle")
                    .font(.system(size: 22))
                    .foregroundStyle(isCompleted ? TodoColors.accent(for: colorScheme) : Color.secondary)
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(isCompleted ? "将「\(task.value.title)」标为未完成" : "完成「\(task.value.title)」")

            VStack(alignment: .leading, spacing: 5) {
                Text(task.value.title)
                    .font(.body)
                    .foregroundStyle(isCompleted ? .secondary : .primary)
                    .strikethrough(isCompleted, color: .secondary)
                    .lineLimit(3)
                    .frame(maxWidth: .infinity, alignment: .leading)

                let hasMeta = dueDisplay != nil
                    || reminderDisplay != nil
                    || recurrenceLabel != nil
                    || inMyDay
                    || (showListChip && listTitle != nil)
                    || checklistTotal > 0
                    || !notePreview.isEmpty
                    || linkCount > 0
                if hasMeta {
                    FlowMetaRow(
                        dueDisplay: dueDisplay,
                        reminderDisplay: reminderDisplay,
                        recurrenceLabel: recurrenceLabel,
                        inMyDay: inMyDay,
                        isCompleted: isCompleted,
                        listTitle: showListChip ? listTitle : nil,
                        checklistDone: checklistDone,
                        checklistTotal: checklistTotal,
                        hasNote: !notePreview.isEmpty,
                        linkCount: linkCount
                    )
                }
            }
            .padding(.vertical, 6)
            .contentShape(Rectangle())
            .onTapGesture {
                onTap()
            }

            Button {
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                onToggleImportant()
            } label: {
                Image(systemName: task.value.isImportant ? "star.fill" : "star")
                    .font(.system(size: 18))
                    .foregroundStyle(task.value.isImportant ? TodoColors.importantAmber : Color.secondary.opacity(0.65))
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(task.value.isImportant ? "取消「\(task.value.title)」重要标记" : "将「\(task.value.title)」标为重要")
        }
        .listRowInsets(EdgeInsets(top: 2, leading: 6, bottom: 2, trailing: 6))
        .contentShape(Rectangle())
        .onTapGesture {
            onTap()
        }
    }
}

private struct FlowMetaRow: View {
    let dueDisplay: DueDisplay?
    let reminderDisplay: String?
    let recurrenceLabel: String?
    let inMyDay: Bool
    let isCompleted: Bool
    let listTitle: String?
    let checklistDone: Int
    let checklistTotal: Int
    let hasNote: Bool
    let linkCount: Int

    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        HStack(spacing: 8) {
            if inMyDay {
                Label("我的一天", systemImage: "sun.max")
                    .font(.caption)
                    .foregroundStyle(TodoColors.accent(for: colorScheme))
                    .lineLimit(1)
            }

            if let dueDisplay {
                Label(dueDisplay.label, systemImage: "calendar")
                    .font(.caption)
                    .foregroundStyle(dueColor(dueDisplay.tone))
                    .lineLimit(1)
            }

            if let reminderDisplay {
                Label(reminderDisplay, systemImage: "bell")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }

            if let recurrenceLabel {
                Label(recurrenceLabel, systemImage: "repeat")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }

            if let listTitle, !listTitle.isEmpty {
                Label(listTitle, systemImage: "list.bullet")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }

            if checklistTotal > 0 {
                Label("\(checklistDone)/\(checklistTotal)", systemImage: "checklist")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }

            if hasNote {
                Image(systemName: "doc.text")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }

            if linkCount > 0 {
                Label("\(linkCount)", systemImage: "link")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
    }

    private func dueColor(_ tone: DueTone) -> Color {
        if isCompleted { return .secondary }
        switch tone {
        case .overdue: return TodoColors.overdueRed
        case .today: return TodoColors.accent(for: colorScheme)
        case .tomorrow: return TodoColors.plannedPurple
        case .upcoming: return .secondary
        }
    }
}
