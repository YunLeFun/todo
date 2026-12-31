import SwiftUI

struct TaskRowView: View {
    let task: TodoTaskItem
    let listTitle: String?
    let showListChip: Bool
    let showMyDayBadge: Bool
    let isLingeringCompleted: Bool
    let deferredError: String?
    let celebrationTrigger: Int
    let isMultiSelectMode: Bool
    let isMultiSelected: Bool
    let onToggleMultiSelect: (() -> Void)?
    let onToggleComplete: () -> Void
    let onToggleImportant: () -> Void
    let onTap: () -> Void
    var onSelectTag: ((String) -> Void)? = nil

    init(
        task: TodoTaskItem,
        listTitle: String?,
        showListChip: Bool,
        showMyDayBadge: Bool = true,
        isLingeringCompleted: Bool = false,
        deferredError: String? = nil,
        celebrationTrigger: Int = 0,
        isMultiSelectMode: Bool = false,
        isMultiSelected: Bool = false,
        onToggleMultiSelect: (() -> Void)? = nil,
        onToggleComplete: @escaping () -> Void,
        onToggleImportant: @escaping () -> Void,
        onTap: @escaping () -> Void,
        onSelectTag: ((String) -> Void)? = nil
    ) {
        self.task = task
        self.listTitle = listTitle
        self.showListChip = showListChip
        self.showMyDayBadge = showMyDayBadge
        self.isLingeringCompleted = isLingeringCompleted
        self.deferredError = deferredError
        self.celebrationTrigger = celebrationTrigger
        self.isMultiSelectMode = isMultiSelectMode
        self.isMultiSelected = isMultiSelected
        self.onToggleMultiSelect = onToggleMultiSelect
        self.onToggleComplete = onToggleComplete
        self.onToggleImportant = onToggleImportant
        self.onTap = onTap
        self.onSelectTag = onSelectTag
    }

    var body: some View {
        let isCompleted = task.value.isCompleted
        let isVisuallyCompleted = isCompleted || isLingeringCompleted
        let displayedStatus = TodoStatus.resolvedDisplayStatus(task.value.status, isVisuallyCompleted: isVisuallyCompleted)
        let dueDisplay = TodoDateUtils.formatDueDisplay(task.value.dueDateKey)
        let reminderDisplay = TodoDateUtils.formatTaskRemindersDisplay(
            for: task.value,
            omitDateMatchingDueKey: dueDisplay != nil ? task.value.dueDateKey : nil
        )
        let recurrenceLabel = task.value.recurrence?.displayLabel
        let inMyDay = showMyDayBadge && task.value.isInMyDay()
        let hasNote = task.value.hasNote
        let checklistTotal = task.value.checklistTotal
        let checklistDone = task.value.checklistDone
        let linkCount = task.value.safeLinkedResources.count
        let tags = TodoTagHelper.readTaskTags(task.value.tags)

        let hasDeferredError = !(deferredError?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        let hasMeta = TodoTaskRowMetaHelper.hasPersonalMeta(
            displayedStatus: displayedStatus,
            hasDue: dueDisplay != nil,
            hasReminder: reminderDisplay != nil,
            hasRecurrence: recurrenceLabel != nil,
            inMyDay: inMyDay,
            hasListTitle: showListChip && listTitle != nil,
            checklistTotal: checklistTotal,
            hasNote: hasNote,
            linkCount: linkCount,
            hasTags: !tags.isEmpty,
            hasDeferredError: hasDeferredError
        )

        TaskRowChrome(
            title: task.value.title,
            isCompleted: isCompleted,
            isImportant: task.value.isImportant,
            isLingeringCompleted: isLingeringCompleted,
            hasMeta: hasMeta,
            celebrationTrigger: celebrationTrigger,
            isMultiSelectMode: isMultiSelectMode,
            isMultiSelected: isMultiSelected,
            onToggleMultiSelect: onToggleMultiSelect,
            onToggleComplete: onToggleComplete,
            onToggleImportant: onToggleImportant,
            onTap: onTap
        ) {
            FlowMetaRow(
                displayedStatus: displayedStatus,
                dueDisplay: dueDisplay,
                reminderDisplay: reminderDisplay,
                recurrenceLabel: recurrenceLabel,
                inMyDay: inMyDay,
                isCompleted: isVisuallyCompleted,
                listTitle: showListChip ? listTitle : nil,
                checklistDone: checklistDone,
                checklistTotal: checklistTotal,
                hasNote: hasNote,
                linkCount: linkCount,
                tags: tags,
                isDeferredDraft: hasDeferredError,
                onSelectTag: onSelectTag
            )
        }
    }
}

private struct FlowMetaRow: View {
    let displayedStatus: TodoStatus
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
    let tags: [String]
    let isDeferredDraft: Bool
    var onSelectTag: ((String) -> Void)? = nil

    var body: some View {
        FlowLayout(spacing: 8, lineSpacing: 4) {
            if displayedStatus.secondaryStatusLabel != nil {
                TaskStatusBadge(status: displayedStatus, compact: true)
            }

            if inMyDay {
                metaTag("我的一天", systemImage: "sun.max", tint: TodoColors.accent)
            }

            if let dueDisplay {
                metaTag(dueDisplay.label, systemImage: "calendar", tint: dueColor(dueDisplay.tone))
            }

            if let reminderDisplay {
                metaTag(reminderDisplay, systemImage: "bell", tint: .secondary)
            }

            if let recurrenceLabel {
                metaTag(recurrenceLabel, systemImage: "repeat", tint: .secondary)
            }

            if let listTitle, !listTitle.isEmpty {
                metaTag(listTitle, systemImage: "list.bullet", tint: .secondary)
            }

            if checklistTotal > 0 {
                metaTag("\(checklistDone)/\(checklistTotal)", systemImage: "checklist", tint: .secondary)
            }

            if hasNote {
                Image(systemName: "doc.text")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }

            if linkCount > 0 {
                metaTag("\(linkCount)", systemImage: "link", tint: .secondary)
            }

            ForEach(Array(tags.prefix(3)), id: \.self) { tag in
                let dotColor = TodoColors.tagAccentColor(for: tag)
                HStack(spacing: 4) {
                    Circle()
                        .fill(dotColor)
                        .frame(width: 6, height: 6)
                    Text("#\(tag)")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                .padding(.horizontal, 7)
                .padding(.vertical, 2)
                .background(Color(.tertiarySystemFill), in: Capsule())
                .contentShape(Capsule())
                .onTapGesture {
                    onSelectTag?(tag)
                }
            }

            if tags.count > 3 {
                Text("+\(tags.count - 3)")
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(.secondary)
            }

            if isDeferredDraft {
                metaTag("仅本地暂存", systemImage: "icloud.slash", tint: TodoColors.importantAmber)
            }
        }
    }

    private func metaTag(_ text: String, systemImage: String, tint: Color) -> some View {
        HStack(spacing: 3) {
            Image(systemName: systemImage)
                .font(.caption2)
            Text(text)
                .font(.caption)
                .lineLimit(1)
        }
        .foregroundStyle(tint)
    }

    private func dueColor(_ tone: DueTone) -> Color {
        if isCompleted { return .secondary }
        switch tone {
        case .overdue: return TodoColors.overdueRed
        case .today: return TodoColors.accent
        case .tomorrow: return TodoColors.plannedPurple
        case .upcoming: return .secondary
        }
    }
}
