import SwiftUI
import UIKit
import WidgetKit

struct QuickAddWidget: Widget {
    let kind: String = "fun.yunle.todo.widget.quickadd"

    var body: some WidgetConfiguration {
        StaticConfiguration(kind: kind, provider: TodoWidgetTimelineProvider()) { entry in
            QuickAddWidgetView(entry: entry)
                .containerBackground(for: .widget) {
                    Color(uiColor: .secondarySystemGroupedBackground)
                }
                .widgetURL(URL(string: "\(TodoConfig.widgetScheme)://quick-add"))
        }
        .configurationDisplayName("快速添加待办")
        .description("一键打开云待办快速记录。")
        .supportedFamilies([.systemSmall, .accessoryCircular])
    }
}

struct SmartAddWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "fun.yunle.todo.widget.smartadd", provider: TodoWidgetTimelineProvider()) { entry in
            QuickAddWidgetView(entry: entry, smart: true)
                .containerBackground(for: .widget) {
                    Color(uiColor: .secondarySystemGroupedBackground)
                }
                .widgetURL(URL(string: "\(TodoConfig.widgetScheme)://smart-add"))
        }
        .configurationDisplayName("智能添加")
        .description("用文字、语音或图片一次添加多条待办。")
        .supportedFamilies([.systemSmall, .accessoryCircular])
    }
}

private struct QuickAddWidgetView: View {
    let entry: TodoWidgetEntry
    var smart = false
    @Environment(\.widgetFamily) private var family

    var body: some View {
        if family == .accessoryCircular {
            ZStack {
                AccessoryWidgetBackground()
                VStack(spacing: 1) {
                    Image(systemName: smart ? "sparkles" : "plus")
                        .font(.headline.weight(.bold))
                    Text("\(entry.totalRemaining)")
                        .font(.caption2.monospacedDigit())
                }
            }
        } else {
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Image(systemName: smart ? "sparkles" : "plus.circle.fill")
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
                Text(smart ? "智能添加" : "快速记待办")
                    .font(.headline)
                Text(smart ? "文字、语音或图片" : "轻点立即记录")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
    }
}
