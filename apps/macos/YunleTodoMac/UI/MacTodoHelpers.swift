import AppKit
import SwiftUI

enum MacTodoSelection: Hashable, Sendable {
    case personalTask(String)
    case sharedTask(listId: String, taskId: String)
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
}
