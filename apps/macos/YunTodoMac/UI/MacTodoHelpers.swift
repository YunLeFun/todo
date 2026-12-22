import AppKit
import SwiftUI

enum MacTodoSelection: Hashable, Sendable {
    case personalTask(String)
    case sharedTask(listId: String, taskId: String)
}

// Native selection can highlight the row before the route binding changes.
struct MacRowTint: ShapeStyle {
    let color: Color

    func resolve(in environment: EnvironmentValues) -> Color {
        environment.backgroundProminence == .increased ? .primary : color
    }
}

// Keep native list selection, keyboard navigation and accessibility. Only replace
// the table's emphasized fill so task metadata can retain its semantic colors.
private struct MacTaskTableStyle: NSViewRepresentable {
    final class Marker: NSView {
        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            guard window != nil else { return }
            var ancestor = superview
            while let view = ancestor {
                if let table = view as? NSTableView {
                    if table.selectionHighlightStyle != .none {
                        table.selectionHighlightStyle = .none
                    }
                    return
                }
                ancestor = view.superview
            }
        }
    }

    func makeNSView(context: Context) -> Marker { Marker() }
    func updateNSView(_ nsView: Marker, context: Context) {}
}

extension View {
    func macTaskListStyle(showsTagBar: Bool) -> some View {
        listStyle(.inset)
            // Keep the full native inset below the filter bar and its divider.
            .padding(.top, showsTagBar ? 0 : -6)
    }
}

struct MacTaskRowHighlight: ViewModifier {
    let selected: Bool
    let focused: Bool
    @State private var hovered = false
    @Environment(\.colorScheme) private var scheme
    @Environment(\.colorSchemeContrast) private var contrast

    private var opacity: Double {
        let dark = scheme == .dark
        guard selected else { return hovered ? (dark ? 0.06 : 0.035) : 0 }
        if contrast == .increased { return focused ? 0.24 : 0.18 }
        if focused { return dark ? 0.16 : 0.10 }
        return dark ? 0.12 : 0.07
    }

    func body(content: Content) -> some View {
        content
            .background(MacTaskTableStyle().allowsHitTesting(false))
            .onHover { hovered = $0 }
            .listRowSeparator(.hidden)
            .listRowBackground(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(Color.primary.opacity(opacity))
                    .padding(.horizontal, 10)
                    .padding(.vertical, 1.5)
            )
    }
}

enum MacTaskRowMetrics {
    static let checkboxSize: CGFloat = 18
    static let controlSize: CGFloat = 32
}

struct MacTaskStarLabel: View {
    let isImportant: Bool

    var body: some View {
        Image(systemName: isImportant ? "star.fill" : "star")
            .font(.system(size: 16))
            .foregroundStyle(MacRowTint(color: isImportant ? TodoColors.importantAmber : .secondary))
            .contentTransition(.symbolEffect(.replace))
            .frame(width: MacTaskRowMetrics.controlSize, height: MacTaskRowMetrics.controlSize)
            .contentShape(Rectangle())
    }
}

enum MacTodoFilterHelper {
    static func tint(for filter: TodoFilter) -> Color {
        switch filter {
        case .today: return TodoColors.todayGreen
        case .important: return TodoColors.importantAmber
        case .planned: return TodoColors.plannedPurple
        case .inbox: return TodoColors.inboxTeal
        case .all: return TodoColors.accent
        case .customList: return TodoColors.accent
        }
    }
}

struct MacGlassSurfaceModifier: ViewModifier {
    let cornerRadius: CGFloat

    func body(content: Content) -> some View {
        if #available(macOS 26, *) {
            content
                .glassEffect(.regular, in: RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
        } else {
            content
                .background(.regularMaterial, in: RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
                .overlay {
                    RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                        .strokeBorder(.quaternary, lineWidth: 1)
                }
        }
    }
}

struct MacBottomSafeAreaBarModifier<BarContent: View>: ViewModifier {
    @ViewBuilder let barContent: () -> BarContent

    func body(content: Content) -> some View {
        if #available(macOS 26, *) {
            content
                .scrollEdgeEffectStyle(.soft, for: .bottom)
                .safeAreaBar(edge: .bottom, spacing: 8) {
                    barContent()
                }
        } else {
            content
                .safeAreaInset(edge: .bottom, spacing: 8) {
                    barContent()
                }
        }
    }
}

extension View {
    func macGlassSurface(cornerRadius: CGFloat = 12) -> some View {
        modifier(MacGlassSurfaceModifier(cornerRadius: cornerRadius))
    }

    func macBottomSafeAreaBar<BarContent: View>(@ViewBuilder content: @escaping () -> BarContent) -> some View {
        modifier(MacBottomSafeAreaBarModifier(barContent: content))
    }

    /// 浮在快速添加输入框上方的 chip（例如标签补全）。macOS 26+ 使用可交互玻璃，
    /// 避免内容滚到底栏下方时与平涂底色叠在一起看不清；旧系统保持原有淡色胶囊。
    @ViewBuilder
    func macFloatingChipSurface() -> some View {
        if #available(macOS 26, *) {
            self.glassEffect(.regular.interactive(), in: Capsule())
        } else {
            self.background(Color.secondary.opacity(0.14), in: Capsule())
        }
    }

    func macInputSurface(isFocused: Bool) -> some View {
        macGlassSurface(cornerRadius: 24)
            .overlay {
                if isFocused {
                    Capsule()
                        .strokeBorder(Color.accentColor.opacity(0.75), lineWidth: 2)
                        .allowsHitTesting(false)
                }
            }
    }

    @ViewBuilder
    func macGlassProminentButtonStyle() -> some View {
        if #available(macOS 26, *) {
            self.buttonStyle(.glassProminent)
        } else {
            self.buttonStyle(.borderedProminent)
        }
    }

    @ViewBuilder
    func macGlassButtonStyle() -> some View {
        if #available(macOS 26, *) {
            self.buttonStyle(.glass)
        } else {
            self.buttonStyle(.bordered)
        }
    }
}
