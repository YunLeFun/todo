import SwiftUI

struct TaskRowView: View {
    let task: TodoTaskItem
    let listTitle: String?
    let showListChip: Bool
    let showMyDayBadge: Bool
    let isLingeringCompleted: Bool
    let deferredError: String?
    let celebrationTrigger: Int
    let onToggleComplete: () -> Void
    let onToggleImportant: () -> Void
    let onTap: () -> Void
    var onSelectCategory: ((String) -> Void)? = nil

    @ScaledMetric(relativeTo: .body) private var starIconSize: CGFloat = 18

    init(
        task: TodoTaskItem,
        listTitle: String?,
        showListChip: Bool,
        showMyDayBadge: Bool = true,
        isLingeringCompleted: Bool = false,
        deferredError: String? = nil,
        celebrationTrigger: Int = 0,
        onToggleComplete: @escaping () -> Void,
        onToggleImportant: @escaping () -> Void,
        onTap: @escaping () -> Void,
        onSelectCategory: ((String) -> Void)? = nil
    ) {
        self.task = task
        self.listTitle = listTitle
        self.showListChip = showListChip
        self.showMyDayBadge = showMyDayBadge
        self.isLingeringCompleted = isLingeringCompleted
        self.deferredError = deferredError
        self.celebrationTrigger = celebrationTrigger
        self.onToggleComplete = onToggleComplete
        self.onToggleImportant = onToggleImportant
        self.onTap = onTap
        self.onSelectCategory = onSelectCategory
    }

    var body: some View {
        let isCompleted = task.value.isCompleted
        let isVisuallyCompleted = isCompleted || isLingeringCompleted
        let dueDisplay = TodoDateUtils.formatDueDisplay(task.value.dueDateKey)
        let reminderDisplay = task.value.isReminderOn ? TodoDateUtils.formatReminderDisplay(task.value.reminderDateTime) : nil
        let recurrenceLabel = task.value.recurrence?.displayLabel
        let inMyDay = showMyDayBadge && task.value.isInMyDay()
        let hasNote = task.value.hasNote
        let checklistTotal = task.value.checklistTotal
        let checklistDone = task.value.checklistDone
        let linkCount = task.value.safeLinkedResources.count
        let categories = TodoCategoryHelper.readTaskCategories(task.value.categories)

        HStack(alignment: .top, spacing: 4) {
            TaskCompletionCheckbox(
                isCompleted: isVisuallyCompleted,
                accentColor: TodoColors.accent,
                size: 22,
                hitTargetSize: 44,
                isImportant: task.value.isImportant,
                celebrationStyle: .firework,
                celebrationTrigger: celebrationTrigger,
                accessibilityLabel: task.value.title,
                action: onToggleComplete
            )

            Button(action: onTap) {
                VStack(alignment: .leading, spacing: 5) {
                    Text(task.value.title)
                        .font(.body)
                        .foregroundStyle(isVisuallyCompleted ? .secondary : .primary)
                        .strikethrough(isVisuallyCompleted, color: .secondary)
                        .lineLimit(3)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .animation(.easeInOut(duration: 0.22), value: isVisuallyCompleted)

                    let hasDeferredError = !(deferredError?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
                    let hasMeta = dueDisplay != nil
                        || reminderDisplay != nil
                        || recurrenceLabel != nil
                        || inMyDay
                        || (showListChip && listTitle != nil)
                        || checklistTotal > 0
                        || hasNote
                        || linkCount > 0
                        || !categories.isEmpty
                        || hasDeferredError
                    if hasMeta {
                        FlowMetaRow(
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
                            categories: categories,
                            isDeferredDraft: hasDeferredError,
                            onSelectCategory: onSelectCategory
                        )
                    }
                }
                .padding(.vertical, 10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .foregroundStyle(.primary)
            .opacity(isLingeringCompleted ? 0.62 : 1.0)
            .animation(.easeInOut(duration: 0.24), value: isLingeringCompleted)
            .alignmentGuide(.listRowSeparatorLeading) { $0[.leading] }

            Button {
                TodoFeedbackEngine.shared.playLightTap()
                onToggleImportant()
            } label: {
                Image(systemName: task.value.isImportant ? "star.fill" : "star")
                    .font(.system(size: min(starIconSize, 26)))
                    .foregroundStyle(task.value.isImportant ? TodoColors.importantAmber : Color.secondary.opacity(0.65))
                    .contentTransition(.symbolEffect(.replace))
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.borderless)
            .opacity(isLingeringCompleted ? 0.62 : 1.0)
            .animation(.easeInOut(duration: 0.24), value: isLingeringCompleted)
            .accessibilityLabel(task.value.isImportant ? "取消「\(task.value.title)」重要标记" : "将「\(task.value.title)」标为重要")
        }
        .listRowInsets(EdgeInsets(top: 2, leading: 6, bottom: 2, trailing: 6))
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
    let categories: [String]
    let isDeferredDraft: Bool
    var onSelectCategory: ((String) -> Void)? = nil

    var body: some View {
        FlowLayout(spacing: 8, lineSpacing: 4) {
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

            ForEach(Array(categories.prefix(3)), id: \.self) { tag in
                let dotColor = TodoColors.categoryAccentColor(for: tag)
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
                .background(Color(.secondarySystemBackground), in: Capsule())
                .contentShape(Capsule())
                .onTapGesture {
                    onSelectCategory?(tag)
                }
            }

            if categories.count > 3 {
                Text("+\(categories.count - 3)")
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
