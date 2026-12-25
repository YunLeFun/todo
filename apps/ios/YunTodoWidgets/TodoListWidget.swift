import AppIntents
import SwiftUI
import UIKit
import WidgetKit

struct TodoListWidget: Widget {
    let kind: String = "fun.yunle.todo.widget.list"

    var body: some WidgetConfiguration {
        StaticConfiguration(kind: kind, provider: TodoWidgetTimelineProvider()) { entry in
            TodoListWidgetView(entry: entry)
                .containerBackground(for: .widget) {
                    WidgetColors.cardSurface
                }
        }
        .contentMarginsDisabled()
        .configurationDisplayName("云待办")
        .description("随时查看并勾选今日与待办清单任务。")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge])
    }
}

private enum WidgetColors {
    static let cardSurface = adaptive(light: 0xFFFFFF, dark: 0x1C1F24)
    static let headerBackground = adaptive(light: 0x2563EB, dark: 0x1D4ED8)
    static let divider = Color(uiColor: UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(white: 1, alpha: 0.14)
            : UIColor(white: 0, alpha: 0.10)
    })
    static let headerDivider = Color(uiColor: UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(white: 1, alpha: 0.15)
            : UIColor(white: 0, alpha: 0.08)
    })
    static let importantAmber = adaptive(light: 0xF59E0B, dark: 0xFBBF24)
    static let overdueRed = adaptive(light: 0xDC2626, dark: 0xF87171)
    static let todayBlue = adaptive(light: 0x2563EB, dark: 0x60A5FA)

    private static func adaptive(light: UInt32, dark: UInt32) -> Color {
        Color(uiColor: UIColor { traits in
            let hex = traits.userInterfaceStyle == .dark ? dark : light
            let r = CGFloat((hex >> 16) & 0xFF) / 255.0
            let g = CGFloat((hex >> 8) & 0xFF) / 255.0
            let b = CGFloat(hex & 0xFF) / 255.0
            return UIColor(red: r, green: g, blue: b, alpha: 1.0)
        })
    }
}

private struct TodoListWidgetView: View {
    let entry: TodoWidgetEntry
    @Environment(\.widgetFamily) private var family

    private var maxVisibleRows: Int {
        switch family {
        case .systemSmall: return 3
        case .systemMedium: return 3
        case .systemLarge: return 6
        default: return 4
        }
    }

    private var horizontalPadding: CGFloat {
        family == .systemSmall ? 12 : 14
    }

    private var visibleTasks: [TodoTaskItem] {
        Array(entry.tasks.prefix(maxVisibleRows))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            WidgetHeaderView(
                entry: entry,
                family: family,
                horizontalPadding: horizontalPadding
            )

            Rectangle()
                .fill(WidgetColors.headerDivider)
                .frame(height: 0.5)

            if entry.needsAppOpen {
                WidgetStatusMessageView(
                    title: "请打开云待办确认账号状态",
                    subtitle: "小组件需要与主应用同步当前登录身份",
                    horizontalPadding: horizontalPadding
                )
            } else if visibleTasks.isEmpty {
                WidgetStatusMessageView(
                    title: "暂无待办",
                    subtitle: "点击右上角 + 记一条",
                    horizontalPadding: horizontalPadding
                )
            } else {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(visibleTasks.enumerated()), id: \.element.id) { index, task in
                        WidgetTaskRow(
                            task: task,
                            uid: entry.uid,
                            today: entry.date,
                            family: family,
                            horizontalPadding: horizontalPadding
                        )
                        if index < visibleTasks.count - 1 {
                            Rectangle()
                                .fill(WidgetColors.divider)
                                .frame(height: 0.5)
                                .padding(.horizontal, horizontalPadding)
                        }
                    }
                }
                Spacer(minLength: 0)
            }
        }
    }
}

private struct WidgetHeaderView: View {
    let entry: TodoWidgetEntry
    let family: WidgetFamily
    let horizontalPadding: CGFloat
    @Environment(\.widgetRenderingMode) private var renderingMode

    private var isFullColor: Bool {
        renderingMode == .fullColor
    }

    private var headerBackground: Color {
        isFullColor ? WidgetColors.headerBackground : Color.accentColor.opacity(0.16)
    }

    private var foregroundPrimary: Color {
        isFullColor ? .white : .primary
    }

    private var foregroundSecondary: Color {
        isFullColor ? Color.white.opacity(0.84) : .secondary
    }

    private var addButtonBackground: Color {
        isFullColor ? Color.white.opacity(0.22) : Color.accentColor.opacity(0.18)
    }

    private var addButtonForeground: Color {
        isFullColor ? .white : Color.accentColor
    }

    private var iconTint: Color {
        isFullColor ? .white : Color.accentColor
    }

    var body: some View {
        HStack(alignment: .center, spacing: 6) {
            VStack(alignment: .leading, spacing: 1) {
                HStack(spacing: 5) {
                    Image(systemName: "checkmark.circle.fill")
                        .font(.system(size: family == .systemSmall ? 14 : 15, weight: .semibold))
                        .foregroundStyle(iconTint)
                    Text("待办")
                        .font(.system(size: family == .systemSmall ? 13.5 : 15, weight: .semibold))
                        .foregroundStyle(foregroundPrimary)
                    if entry.totalRemaining > 0 {
                        Text("\(entry.totalRemaining)")
                            .font(.caption2.monospacedDigit().weight(.semibold))
                            .foregroundStyle(foregroundPrimary)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(
                                isFullColor ? Color.white.opacity(0.20) : Color.accentColor.opacity(0.16),
                                in: Capsule()
                            )
                    }
                }
                if family == .systemMedium || family == .systemLarge {
                    Text(TodoDateUtils.formatHeaderDate(today: entry.date))
                        .font(.system(size: 10.5))
                        .foregroundStyle(foregroundSecondary)
                }
            }
            Spacer(minLength: 4)
            if let quickAddURL = URL(string: "\(TodoConfig.callbackScheme)://quick-add") {
                Link(destination: quickAddURL) {
                    Image(systemName: "plus")
                        .font(.system(size: 12, weight: .bold))
                        .foregroundStyle(addButtonForeground)
                        .frame(width: 24, height: 24)
                        .background(addButtonBackground, in: Circle())
                }
                .accessibilityLabel("快速添加待办")
            }
        }
        .padding(.horizontal, horizontalPadding)
        .padding(.vertical, family == .systemSmall ? 9 : 10)
        .background(headerBackground)
    }
}

private struct WidgetStatusMessageView: View {
    let title: String
    let subtitle: String
    let horizontalPadding: CGFloat

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Spacer(minLength: 0)
            Text(title)
                .font(.subheadline.weight(.medium))
                .foregroundStyle(.primary)
            Text(subtitle)
                .font(.caption)
                .foregroundStyle(.secondary)
            Spacer(minLength: 0)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, horizontalPadding)
        .padding(.vertical, 10)
    }
}

private struct WidgetTaskRow: View {
    let task: TodoTaskItem
    let uid: String
    let today: Date
    let family: WidgetFamily
    let horizontalPadding: CGFloat

    private var dueDisplay: DueDisplay? {
        TodoDateUtils.formatDueDisplay(task.value.dueDateKey, today: today)
    }

    private var verticalPadding: CGFloat {
        family == .systemLarge ? 8 : 6
    }

    private var titleFontSize: CGFloat {
        family == .systemSmall ? 12.5 : 13.5
    }

    private var checkboxSize: CGFloat {
        family == .systemSmall ? 16 : 17
    }

    private var hasNote: Bool {
        !(task.value.body?.content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
    }

    private var checklistDone: Int {
        task.value.checklistItems.filter(\.isChecked).count
    }

    private var hasLargeMeta: Bool {
        dueDisplay != nil || task.value.checklistTotal > 0 || hasNote
    }

    var body: some View {
        HStack(spacing: 7) {
            Button(
                intent: ToggleTaskWidgetIntent(
                    taskId: task.id,
                    expectedUid: uid,
                    targetCompleted: true
                )
            ) {
                Image(systemName: task.value.isCompleted ? "checkmark.circle.fill" : "circle")
                    .font(.system(size: checkboxSize))
                    .foregroundStyle(task.value.isCompleted ? Color.accentColor : Color.secondary)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("完成 \(task.value.title)")

            if let openURL = URL(string: "\(TodoConfig.callbackScheme)://open?taskId=\(task.id)") {
                Link(destination: openURL) {
                    rowContent
                }
            } else {
                rowContent
            }
        }
        .padding(.horizontal, horizontalPadding)
        .padding(.vertical, verticalPadding)
    }

    private var rowContent: some View {
        HStack(spacing: 6) {
            VStack(alignment: .leading, spacing: 2) {
                Text(task.value.title)
                    .font(.system(size: titleFontSize, weight: .medium))
                    .lineLimit(1)
                    .foregroundStyle(task.value.isCompleted ? .secondary : .primary)

                if family == .systemLarge, hasLargeMeta {
                    WidgetTaskMetaLine(
                        dueDisplay: dueDisplay,
                        checklistDone: checklistDone,
                        checklistTotal: task.value.checklistTotal,
                        hasNote: hasNote
                    )
                }
            }

            Spacer(minLength: 2)

            if family == .systemMedium, let dueDisplay {
                Text(dueDisplay.label)
                    .font(.system(size: 11))
                    .foregroundStyle(dueColor(for: dueDisplay.tone))
                    .lineLimit(1)
            }

            if task.value.isImportant {
                Image(systemName: "star.fill")
                    .font(.system(size: 11))
                    .foregroundStyle(WidgetColors.importantAmber)
            }
        }
    }

    private func dueColor(for tone: DueTone) -> Color {
        switch tone {
        case .overdue: return WidgetColors.overdueRed
        case .today: return WidgetColors.todayBlue
        case .tomorrow, .upcoming: return .secondary
        }
    }
}

private struct WidgetTaskMetaLine: View {
    let dueDisplay: DueDisplay?
    let checklistDone: Int
    let checklistTotal: Int
    let hasNote: Bool

    var body: some View {
        HStack(spacing: 6) {
            if let dueDisplay {
                Text(dueDisplay.label)
                    .font(.system(size: 10.5))
                    .foregroundStyle(dueColor(for: dueDisplay.tone))
                    .lineLimit(1)
            }
            if checklistTotal > 0 {
                Text("✓ \(checklistDone)/\(checklistTotal)")
                    .font(.system(size: 10.5).monospacedDigit())
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            if hasNote {
                Image(systemName: "doc.text")
                    .font(.system(size: 9.5))
                    .foregroundStyle(.secondary)
            }
        }
    }

    private func dueColor(for tone: DueTone) -> Color {
        switch tone {
        case .overdue: return WidgetColors.overdueRed
        case .today: return WidgetColors.todayBlue
        case .tomorrow, .upcoming: return .secondary
        }
    }
}
