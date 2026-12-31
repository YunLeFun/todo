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
// the table's emphasized fill so task and sidebar metadata retain semantic colors.
private struct MacPlainTableSelectionStyle: NSViewRepresentable {
    final class Marker: NSView {
        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            apply()
        }

        func apply() {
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
    func updateNSView(_ nsView: Marker, context: Context) {
        nsView.apply()
    }
}

nonisolated enum MacRowHighlightStyle {
    static func fillOpacity(
        selected: Bool,
        focused: Bool,
        hovered: Bool,
        isWindowActive: Bool = true,
        isDark: Bool,
        isHighContrast: Bool
    ) -> Double {
        guard selected else {
            return hovered ? (isDark ? 0.06 : 0.035) : 0
        }
        if isHighContrast {
            if !isWindowActive { return 0.14 }
            return focused ? 0.24 : 0.18
        }
        if !isWindowActive {
            return isDark ? 0.085 : 0.05
        }
        if focused {
            return isDark ? 0.15 : 0.095
        }
        return isDark ? 0.115 : 0.07
    }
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
    @Environment(\.controlActiveState) private var controlActiveState

    private var opacity: Double {
        MacRowHighlightStyle.fillOpacity(
            selected: selected,
            focused: focused,
            hovered: hovered,
            isWindowActive: controlActiveState != .inactive,
            isDark: scheme == .dark,
            isHighContrast: contrast == .increased
        )
    }

    func body(content: Content) -> some View {
        content
            .background(MacPlainTableSelectionStyle().allowsHitTesting(false))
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

struct MacSidebarRowHighlight: ViewModifier {
    let selected: Bool
    let focused: Bool
    var isDropTargeted: Bool = false
    @State private var hovered = false
    @Environment(\.colorScheme) private var scheme
    @Environment(\.colorSchemeContrast) private var contrast
    @Environment(\.controlActiveState) private var controlActiveState

    private var cornerRadius: CGFloat {
        if #available(macOS 26, *) {
            return 10
        }
        return 8
    }

    private var opacity: Double {
        MacRowHighlightStyle.fillOpacity(
            selected: selected,
            focused: focused,
            hovered: hovered,
            isWindowActive: controlActiveState != .inactive,
            isDark: scheme == .dark,
            isHighContrast: contrast == .increased
        )
    }

    private var fillColor: Color {
        if isDropTargeted {
            return TodoColors.accent.opacity(scheme == .dark ? 0.22 : 0.14)
        }
        return Color.primary.opacity(opacity)
    }

    private var borderColor: Color {
        if isDropTargeted {
            return TodoColors.accent.opacity(0.6)
        }
        if selected && contrast == .increased {
            return Color.primary.opacity(0.24)
        }
        return .clear
    }

    private var borderWidth: CGFloat {
        if isDropTargeted { return 1 }
        if selected && contrast == .increased { return 0.5 }
        return 0
    }

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
        content
            .background(MacPlainTableSelectionStyle().allowsHitTesting(false))
            .onHover { hovered = $0 }
            .listRowSeparator(.hidden)
            .listRowBackground(
                shape
                    .fill(fillColor)
                    .overlay {
                        shape.strokeBorder(borderColor, lineWidth: borderWidth)
                    }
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

struct MacTopSafeAreaBarModifier<BarContent: View>: ViewModifier {
    let spacing: CGFloat
    @ViewBuilder let barContent: () -> BarContent

    func body(content: Content) -> some View {
        if #available(macOS 26, *) {
            content
                .scrollEdgeEffectStyle(.soft, for: .top)
                .safeAreaBar(edge: .top, spacing: spacing) {
                    barContent()
                }
        } else {
            VStack(spacing: spacing) {
                barContent()
                content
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

struct MacGlassButtonGroup<Content: View>: View {
    let spacing: CGFloat
    @ViewBuilder let content: () -> Content

    init(spacing: CGFloat = 10, @ViewBuilder content: @escaping () -> Content) {
        self.spacing = spacing
        self.content = content
    }

    var body: some View {
        if #available(macOS 26, *) {
            GlassEffectContainer(spacing: spacing) {
                HStack(spacing: spacing) {
                    content()
                }
            }
        } else {
            HStack(spacing: spacing) {
                content()
            }
        }
    }
}

struct MacSheetCardSurfaceModifier: ViewModifier {
    let minimumCornerRadius: CGFloat

    func body(content: Content) -> some View {
        if #available(macOS 26, *) {
            let shape = ConcentricRectangle(
                corners: .concentric(minimum: .fixed(minimumCornerRadius)),
                isUniform: true
            )
            content
                .background(Color.primary.opacity(0.045), in: shape)
                .overlay {
                    shape
                        .stroke(Color.primary.opacity(0.08), lineWidth: 1)
                        .allowsHitTesting(false)
                }
        } else {
            let shape = RoundedRectangle(cornerRadius: minimumCornerRadius, style: .continuous)
            content
                .background(Color.primary.opacity(0.045), in: shape)
                .overlay {
                    shape
                        .stroke(Color.primary.opacity(0.08), lineWidth: 1)
                        .allowsHitTesting(false)
                }
        }
    }
}

struct MacSheetInputSurfaceModifier: ViewModifier {
    let isFocused: Bool
    @Environment(\.colorScheme) private var scheme

    private var fillColor: Color {
        Color(nsColor: .textBackgroundColor).opacity(scheme == .dark ? 0.38 : 0.72)
    }

    private var borderColor: Color {
        isFocused
            ? Color.accentColor.opacity(0.75)
            : Color.primary.opacity(scheme == .dark ? 0.16 : 0.10)
    }

    private var borderWidth: CGFloat {
        isFocused ? 2 : 1
    }

    func body(content: Content) -> some View {
        if #available(macOS 26, *) {
            let shape = Capsule(style: .continuous)
            content
                .background(fillColor, in: shape)
                .overlay {
                    shape
                        .strokeBorder(borderColor, lineWidth: borderWidth)
                        .allowsHitTesting(false)
                }
        } else {
            let shape = RoundedRectangle(cornerRadius: 8, style: .continuous)
            content
                .background(fillColor, in: shape)
                .overlay {
                    shape
                        .strokeBorder(borderColor, lineWidth: borderWidth)
                        .allowsHitTesting(false)
                }
        }
    }
}

extension View {
    func macGlassSurface(cornerRadius: CGFloat = 12) -> some View {
        modifier(MacGlassSurfaceModifier(cornerRadius: cornerRadius))
    }

    func macSheetCardSurface(minimumCornerRadius: CGFloat = 12) -> some View {
        modifier(MacSheetCardSurfaceModifier(minimumCornerRadius: minimumCornerRadius))
    }

    func macSheetInputSurface(isFocused: Bool) -> some View {
        modifier(MacSheetInputSurfaceModifier(isFocused: isFocused))
    }

    func macTopSafeAreaBar<BarContent: View>(spacing: CGFloat = 0, @ViewBuilder content: @escaping () -> BarContent) -> some View {
        modifier(MacTopSafeAreaBarModifier(spacing: spacing, barContent: content))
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

    /// 浮在内容行之上的交互操作胶囊（例如子步骤 hover 操作栏）。
    /// macOS 26+ 使用原生 Liquid Glass，不再手叠描边与阴影；旧系统回退 `.regularMaterial`。
    @ViewBuilder
    func macFloatingActionCapsule() -> some View {
        if #available(macOS 26, *) {
            self.glassEffect(.regular.interactive(), in: Capsule())
        } else {
            self
                .background(.regularMaterial, in: Capsule())
                .overlay(
                    Capsule()
                        .strokeBorder(Color.primary.opacity(0.08), lineWidth: 0.5)
                )
                .shadow(color: .black.opacity(0.08), radius: 3, x: 0, y: 1)
        }
    }

    func macQuickAddSurface(isFocused: Bool) -> some View {
        // 为标签和小号“添加”按钮预留行高，避免它们出现时输入栏跳动。
        frame(minHeight: 20)
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .macInputSurface(isFocused: isFocused)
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
