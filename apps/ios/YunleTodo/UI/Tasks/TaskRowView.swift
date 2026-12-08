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
        onTap: @escaping () -> Void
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
                            isDeferredDraft: hasDeferredError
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

nonisolated private struct FlowLayout: Layout {
    var spacing: CGFloat = 8
    var lineSpacing: CGFloat = 4

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache _: inout ()) -> CGSize {
        let maxWidth = proposal.width ?? .infinity
        let childProposal = ProposedViewSize(width: maxWidth.isFinite ? maxWidth : nil, height: nil)
        var currentX: CGFloat = 0
        var currentY: CGFloat = 0
        var lineHeight: CGFloat = 0
        var measuredWidth: CGFloat = 0

        for subview in subviews {
            let rawSize = subview.sizeThatFits(childProposal)
            let itemWidth = maxWidth.isFinite ? min(rawSize.width, maxWidth) : rawSize.width
            if currentX > 0 && currentX + itemWidth > maxWidth {
                measuredWidth = max(measuredWidth, currentX - spacing)
                currentX = 0
                currentY += lineHeight + lineSpacing
                lineHeight = 0
            }
            currentX += itemWidth + spacing
            lineHeight = max(lineHeight, rawSize.height)
        }
        measuredWidth = max(measuredWidth, max(0, currentX - spacing))
        return CGSize(
            width: proposal.width ?? measuredWidth,
            height: currentY + lineHeight
        )
    }

    func placeSubviews(in bounds: CGRect, proposal _: ProposedViewSize, subviews: Subviews, cache _: inout ()) {
        let availableWidth = bounds.width
        let childProposal = ProposedViewSize(width: availableWidth, height: nil)
        var currentX = bounds.minX
        var currentY = bounds.minY
        var lineHeight: CGFloat = 0

        for subview in subviews {
            let rawSize = subview.sizeThatFits(childProposal)
            let itemWidth = min(rawSize.width, availableWidth)
            if currentX > bounds.minX && currentX + itemWidth > bounds.maxX {
                currentX = bounds.minX
                currentY += lineHeight + lineSpacing
                lineHeight = 0
            }
            subview.place(
                at: CGPoint(x: currentX, y: currentY),
                anchor: .topLeading,
                proposal: ProposedViewSize(width: itemWidth, height: rawSize.height)
            )
            currentX += itemWidth + spacing
            lineHeight = max(lineHeight, rawSize.height)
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
    let isDeferredDraft: Bool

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
