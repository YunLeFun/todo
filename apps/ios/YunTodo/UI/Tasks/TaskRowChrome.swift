import SwiftUI

struct TaskRowChrome<Metadata: View>: View {
    let title: String
    let isCompleted: Bool
    let isImportant: Bool
    let isLingeringCompleted: Bool
    let hasMeta: Bool
    let celebrationTrigger: Int
    let checkboxAccessibilityLabel: String
    let starAccessibilityLabel: String
    let checkboxSize: CGFloat
    let checkboxHitTargetSize: CGFloat
    let isMultiSelectMode: Bool
    let isMultiSelected: Bool
    let onToggleMultiSelect: (() -> Void)?
    let onToggleComplete: () -> Void
    let onToggleImportant: () -> Void
    let onTap: (() -> Void)?
    @ViewBuilder let metadata: () -> Metadata

    @ScaledMetric(relativeTo: .body) private var starIconSize: CGFloat = 18

    init(
        title: String,
        isCompleted: Bool,
        isImportant: Bool,
        isLingeringCompleted: Bool = false,
        hasMeta: Bool = true,
        celebrationTrigger: Int = 0,
        checkboxAccessibilityLabel: String? = nil,
        starAccessibilityLabel: String? = nil,
        checkboxSize: CGFloat? = nil,
        checkboxHitTargetSize: CGFloat? = nil,
        isMultiSelectMode: Bool = false,
        isMultiSelected: Bool = false,
        onToggleMultiSelect: (() -> Void)? = nil,
        onToggleComplete: @escaping () -> Void,
        onToggleImportant: @escaping () -> Void,
        onTap: (() -> Void)? = nil,
        @ViewBuilder metadata: @escaping () -> Metadata
    ) {
        self.title = title
        self.isCompleted = isCompleted
        self.isImportant = isImportant
        self.isLingeringCompleted = isLingeringCompleted
        self.hasMeta = hasMeta
        self.celebrationTrigger = celebrationTrigger
        self.checkboxAccessibilityLabel = checkboxAccessibilityLabel ?? title
        self.starAccessibilityLabel = starAccessibilityLabel ?? (isImportant ? "取消「\(title)」重要标记" : "将「\(title)」标为重要")
        #if os(iOS)
        self.checkboxSize = checkboxSize ?? 22
        self.checkboxHitTargetSize = checkboxHitTargetSize ?? 44
        #else
        self.checkboxSize = checkboxSize ?? MacTaskRowMetrics.checkboxSize
        self.checkboxHitTargetSize = checkboxHitTargetSize ?? MacTaskRowMetrics.controlSize
        #endif
        self.isMultiSelectMode = isMultiSelectMode
        self.isMultiSelected = isMultiSelected
        self.onToggleMultiSelect = onToggleMultiSelect
        self.onToggleComplete = onToggleComplete
        self.onToggleImportant = onToggleImportant
        self.onTap = onTap
        self.metadata = metadata
    }

    private var isVisuallyCompleted: Bool {
        isCompleted || isLingeringCompleted
    }

    var body: some View {
        #if os(iOS)
        let horizontalSpacing: CGFloat = 4
        let contentSpacing: CGFloat = 5
        let titleLineLimit = 3
        #else
        let horizontalSpacing: CGFloat = 10
        let contentSpacing: CGFloat = 3
        let titleLineLimit = 2
        #endif

        let titleAndMeta = VStack(alignment: .leading, spacing: contentSpacing) {
            Text(title)
                .font(.body)
                .foregroundStyle(isVisuallyCompleted ? .secondary : .primary)
                .strikethrough(isVisuallyCompleted, color: .secondary)
                .lineLimit(titleLineLimit)
                .frame(maxWidth: .infinity, alignment: .leading)
                .animation(.easeInOut(duration: 0.22), value: isVisuallyCompleted)

            if hasMeta {
                metadata()
            }
        }
        #if os(iOS)
        .padding(.vertical, 10)
        #endif
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())

        HStack(alignment: centerAlignment, spacing: horizontalSpacing) {
            if isMultiSelectMode {
                Button {
                    onToggleMultiSelect?()
                } label: {
                    Image(systemName: isMultiSelected ? "checkmark.circle.fill" : "circle")
                        .font(.system(size: checkboxSize))
                        .foregroundStyle(isMultiSelected ? TodoColors.accent : Color.secondary.opacity(0.65))
                        .frame(width: checkboxHitTargetSize, height: checkboxHitTargetSize)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.borderless)
                .accessibilityLabel(isMultiSelected ? "取消选中「\(title)」" : "选中「\(title)」")

                Button {
                    onToggleMultiSelect?()
                } label: {
                    titleAndMeta
                }
                .foregroundStyle(.primary)
                .buttonStyle(.plain)
                .alignmentGuide(.listRowSeparatorLeading) { $0[.leading] }
            } else {
                TaskCompletionCheckbox(
                    isCompleted: isVisuallyCompleted,
                    accentColor: TodoColors.accent,
                    size: checkboxSize,
                    hitTargetSize: checkboxHitTargetSize,
                    isImportant: isImportant,
                    celebrationStyle: .firework,
                    celebrationTrigger: celebrationTrigger,
                    accessibilityLabel: checkboxAccessibilityLabel,
                    action: onToggleComplete
                )

                if let onTap {
                    Button(action: onTap) {
                        titleAndMeta
                    }
                    .foregroundStyle(.primary)
                    .opacity(isLingeringCompleted ? 0.62 : 1.0)
                    .animation(.easeInOut(duration: 0.24), value: isLingeringCompleted)
                    .alignmentGuide(.listRowSeparatorLeading) { $0[.leading] }
                } else {
                    titleAndMeta
                        .opacity(isLingeringCompleted ? 0.62 : 1.0)
                        .animation(.easeInOut(duration: 0.24), value: isLingeringCompleted)
                }

                Button {
                    TodoFeedbackEngine.shared.playLightTap()
                    onToggleImportant()
                } label: {
                    #if os(iOS)
                    Image(systemName: isImportant ? "star.fill" : "star")
                        .font(.system(size: min(starIconSize, 26)))
                        .foregroundStyle(isImportant ? TodoColors.importantAmber : Color.secondary.opacity(0.65))
                        .contentTransition(.symbolEffect(.replace))
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                    #else
                    MacTaskStarLabel(isImportant: isImportant)
                    #endif
                }
                #if os(macOS)
                .buttonStyle(.plain)
                #else
                .buttonStyle(.borderless)
                #endif
                .opacity(isLingeringCompleted ? 0.62 : 1.0)
                .animation(.easeInOut(duration: 0.24), value: isLingeringCompleted)
                .accessibilityLabel(starAccessibilityLabel)
                #if os(macOS)
                .help(isImportant ? "取消重要" : "标为重要")
                #endif
            }
        }
        #if os(iOS)
        .listRowInsets(EdgeInsets(top: 2, leading: 6, bottom: 2, trailing: 6))
        #else
        .padding(.vertical, 3)
        #endif
    }

    private var centerAlignment: VerticalAlignment {
        #if os(iOS)
        .top
        #else
        .center
        #endif
    }
}

struct TaskCompletedSectionHeaderView: View {
    let coordinator: TaskCompletionCoordinator
    let count: Int
    let showCompleted: Bool
    let onToggle: () -> Void

    var body: some View {
        let highlighted = coordinator.completedHeaderHighlighted
        Button(action: onToggle) {
            HStack(spacing: 6) {
                Image(systemName: "chevron.right")
                    .font(.caption2.weight(.semibold))
                    .rotationEffect(.degrees(showCompleted ? 90 : 0))
                Text("已完成")
                    .foregroundStyle(highlighted ? TodoColors.accent : .secondary)
                Text("\(count)")
                    .font(.caption.monospacedDigit().weight(.medium))
                    .foregroundStyle(highlighted ? TodoColors.accent : .secondary)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(
                        highlighted ? TodoColors.accent.opacity(0.16) : pillFillColor,
                        in: Capsule()
                    )
                    .scaleEffect(highlighted ? 1.10 : 1.0)
                Spacer()
            }
            .frame(minHeight: 28)
            .foregroundStyle(.secondary)
            .contentShape(Rectangle())
            .animation(.spring(response: 0.28, dampingFraction: 0.65), value: highlighted)
        }
        .buttonStyle(.plain)
        .textCase(nil)
    }

    private var pillFillColor: Color {
        #if os(iOS)
        Color(.tertiarySystemFill)
        #else
        Color.secondary.opacity(0.14)
        #endif
    }
}

struct TaskTagFilterChip: View {
    let title: String
    let dotColor: Color?
    let isSelected: Bool
    let compact: Bool
    let action: () -> Void

    init(
        title: String,
        dotColor: Color?,
        isSelected: Bool,
        compact: Bool = false,
        action: @escaping () -> Void
    ) {
        self.title = title
        self.dotColor = dotColor
        self.isSelected = isSelected
        self.compact = compact
        self.action = action
    }

    var body: some View {
        Button(action: action) {
            HStack(spacing: 5) {
                if let dotColor {
                    Circle()
                        .fill(dotColor)
                        .frame(width: 7, height: 7)
                }
                Text(title)
                    .font(.caption.weight(isSelected ? .semibold : .regular))
            }
            .padding(.horizontal, compact ? 10 : 12)
            .padding(.vertical, compact ? 4 : 6)
            .background(
                isSelected ? TodoColors.accent.opacity(0.16) : defaultBackgroundColor,
                in: Capsule()
            )
            .foregroundStyle(isSelected ? TodoColors.accent : .primary)
        }
        #if os(iOS)
        .buttonStyle(.borderless)
        #else
        .buttonStyle(.plain)
        #endif
    }

    private var defaultBackgroundColor: Color {
        #if os(iOS)
        Color(.secondarySystemGroupedBackground)
        #else
        Color.secondary.opacity(0.12)
        #endif
    }
}

#if os(iOS)
struct TaskCompletedLandedRowModifier: ViewModifier {
    let coordinator: TaskCompletionCoordinator
    let taskId: String

    func body(content: Content) -> some View {
        let isHighlighted = coordinator.recentlyLandedCompletedId == taskId
        content.listRowBackground(
            isHighlighted ? TodoColors.accent.opacity(0.09) : nil
        )
    }
}
#endif

struct TaskStatusBadge: View {
    let status: TodoStatus
    var compact: Bool = false

    #if os(macOS)
    @Environment(\.backgroundProminence) private var backgroundProminence
    #endif

    var body: some View {
        if let label = status.secondaryStatusLabel,
           let symbol = status.secondaryStatusSymbolName
        {
            HStack(spacing: 3) {
                Image(systemName: symbol)
                    .font(compact ? .caption2 : .caption)
                Text(label)
                    .font(compact ? .caption2.weight(.medium) : .caption.weight(.medium))
                    .lineLimit(1)
            }
            .foregroundStyle(foregroundColor)
            .padding(.horizontal, compact ? 6 : 8)
            .padding(.vertical, compact ? 1.5 : 2.5)
            .background(backgroundColor, in: Capsule())
            .fixedSize(horizontal: true, vertical: false)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("状态：\(label)")
            .accessibilityIdentifier("task_status_badge_\(status.rawValue)")
        }
    }

    private var tintColor: Color {
        switch status {
        case .inProgress: TodoColors.statusInProgress
        case .waitingOnOthers: TodoColors.statusWaitingOnOthers
        case .deferred: TodoColors.statusDeferred
        case .notStarted, .completed: .secondary
        }
    }

    private var foregroundColor: Color {
        #if os(macOS)
        return backgroundProminence == .increased ? .primary : tintColor
        #else
        return tintColor
        #endif
    }

    private var backgroundColor: Color {
        switch status {
        case .inProgress: TodoColors.statusInProgress.opacity(0.13)
        case .waitingOnOthers: TodoColors.statusWaitingOnOthers.opacity(0.15)
        case .deferred: Color.secondary.opacity(0.13)
        case .notStarted, .completed: .clear
        }
    }
}
