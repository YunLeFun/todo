import SwiftUI
import WidgetKit

struct QuickAddWidget: Widget {
    let kind: String = "fun.yunle.todo.widget.quickadd"

    var body: some WidgetConfiguration {
        StaticConfiguration(kind: kind, provider: TodoWidgetTimelineProvider()) { entry in
            QuickAddWidgetView(entry: entry)
                .containerBackground(.fill.tertiary, for: .widget)
                .widgetURL(URL(string: "\(TodoConfig.callbackScheme)://quick-add"))
        }
        .configurationDisplayName("快速添加待办")
        .description("一键打开云待办快速记录。")
        .supportedFamilies([.systemSmall, .accessoryCircular])
    }
}

private struct QuickAddWidgetView: View {
    let entry: TodoWidgetEntry
    @Environment(\.widgetFamily) private var family

    var body: some View {
        if family == .accessoryCircular {
            ZStack {
                AccessoryWidgetBackground()
                VStack(spacing: 1) {
                    Image(systemName: "plus")
                        .font(.headline.weight(.bold))
                    Text("\(entry.totalRemaining)")
                        .font(.caption2.monospacedDigit())
                }
            }
        } else {
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Image(systemName: "plus.circle.fill")
                        .font(.title2)
                        .foregroundStyle(Color.accentColor)
                    Spacer()
                    if entry.totalRemaining > 0 {
                        Text("\(entry.totalRemaining)")
                            .font(.caption.monospacedDigit().weight(.semibold))
                            .padding(.horizontal, 7)
                            .padding(.vertical, 3)
                            .background(Color.accentColor.opacity(0.14), in: Capsule())
                            .foregroundStyle(Color.accentColor)
                    }
                }
                Spacer()
                Text("快速记待办")
                    .font(.headline)
                Text("轻点立即记录")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
    }
}
