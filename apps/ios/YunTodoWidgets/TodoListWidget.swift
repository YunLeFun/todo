import AppIntents
import SwiftUI
import WidgetKit

struct TodoListWidget: Widget {
    let kind: String = "fun.yunle.todo.widget.list"

    var body: some WidgetConfiguration {
        StaticConfiguration(kind: kind, provider: TodoWidgetTimelineProvider()) { entry in
            TodoListWidgetView(entry: entry)
                .containerBackground(.fill.tertiary, for: .widget)
        }
        .configurationDisplayName("云待办")
        .description("随时查看并勾选今日与待办清单任务。")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge])
    }
}

private struct TodoListWidgetView: View {
    let entry: TodoWidgetEntry
    @Environment(\.widgetFamily) private var family

    private var maxVisibleRows: Int {
        switch family {
        case .systemSmall: return 3
        case .systemMedium: return 3
        case .systemLarge: return 7
        default: return 4
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .center) {
                HStack(spacing: 5) {
                    Image(systemName: "checkmark.circle.fill")
                        .foregroundStyle(Color.accentColor)
                    Text("待办")
                        .font(.subheadline.weight(.semibold))
                    if entry.totalRemaining > 0 {
                        Text("\(entry.totalRemaining)")
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(.secondary)
                    }
                }
                Spacer()
                if let quickAddURL = URL(string: "\(TodoConfig.callbackScheme)://quick-add") {
                    Link(destination: quickAddURL) {
                        Image(systemName: "plus.circle.fill")
                            .font(.title3)
                            .foregroundStyle(Color.accentColor)
                    }
                    .accessibilityLabel("快速添加待办")
                }
            }

            if entry.needsAppOpen {
                Spacer()
                VStack(alignment: .leading, spacing: 4) {
                    Text("请打开云待办确认账号状态")
                        .font(.subheadline.weight(.medium))
                    Text("小组件需要与主应用同步当前登录身份")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                Spacer()
            } else if entry.tasks.isEmpty {
                Spacer()
                VStack(alignment: .leading, spacing: 4) {
                    Text("暂无待办")
                        .font(.subheadline.weight(.medium))
                    Text("点击右上角 + 记一条")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                Spacer()
            } else {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(entry.tasks.prefix(maxVisibleRows)) { task in
                        WidgetTaskRow(
                            task: task,
                            uid: entry.uid,
                            today: entry.date,
                            compact: family == .systemSmall
                        )
                    }
                }
                Spacer(minLength: 0)
            }
        }
    }
}

private struct WidgetTaskRow: View {
    let task: TodoTaskItem
    let uid: String
    let today: Date
    let compact: Bool

    var body: some View {
        let dueDisplay = TodoDateUtils.formatDueDisplay(task.value.dueDateKey, today: today)
        HStack(spacing: 6) {
            Button(
                intent: ToggleTaskWidgetIntent(
                    taskId: task.id,
                    expectedUid: uid,
                    targetCompleted: true
                )
            ) {
                Image(systemName: task.value.isCompleted ? "checkmark.circle.fill" : "circle")
                    .font(.system(size: 16))
                    .foregroundStyle(task.value.isCompleted ? Color.accentColor : Color.secondary)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("完成 \(task.value.title)")

            if let openURL = URL(string: "\(TodoConfig.callbackScheme)://open?taskId=\(task.id)") {
                Link(destination: openURL) {
                    HStack(spacing: 4) {
                        Text(task.value.title)
                            .font(.caption.weight(.medium))
                            .lineLimit(1)
                            .foregroundStyle(.primary)
                        Spacer(minLength: 2)
                        if !compact, let dueDisplay {
                            Text(dueDisplay.label)
                                .font(.caption2)
                                .foregroundStyle(dueDisplay.tone == .overdue ? .red : .secondary)
                        }
                    }
                }
            }
        }
    }
}
