import SwiftUI

/// iOS 底部输入区（个人清单快速添加、共享清单快速添加、智能添加操作栏）的统一外观。
///
/// - iOS 26+：列表内容一直滚到屏幕底部，底栏通过 `safeAreaBar` 承载并配合 soft 滚动边缘效果，
///   输入框与快捷 chip 本身使用 Liquid Glass，不再铺一整条与页面底色不同的色带。
/// - iOS 17–25：保留系统 `.bar` 材质 + 顶部分割线的经典工具栏外观。
extension View {
    /// 在底部挂载输入栏。iOS 26+ 使用 `safeAreaBar`，让滚动边缘效果延伸到输入栏下方。
    @ViewBuilder
    func bottomComposerBar<Bar: View>(@ViewBuilder _ bar: () -> Bar) -> some View {
        let content = bar()
        if #available(iOS 26.0, *) {
            self
                .scrollEdgeEffectStyle(.soft, for: .bottom)
                .safeAreaBar(edge: .bottom, spacing: 0) { content }
        } else {
            self.safeAreaInset(edge: .bottom, spacing: 0) { content }
        }
    }

    /// 输入栏整体背景：iOS 26+ 透明（由滚动边缘效果过渡），旧系统使用 `.bar` 材质 + 分割线。
    @ViewBuilder
    func bottomComposerBarSurface() -> some View {
        if #available(iOS 26.0, *) {
            self
        } else {
            self
                .background(.bar)
                .overlay(alignment: .top) {
                    Divider()
                }
        }
    }

    /// 输入框胶囊背景。
    @ViewBuilder
    func composerFieldSurface() -> some View {
        let shape = RoundedRectangle(cornerRadius: 20, style: .continuous)
        if #available(iOS 26.0, *) {
            self.glassEffect(.regular, in: shape)
        } else {
            self.background(Color(.tertiarySystemFill), in: shape)
        }
    }

    /// 快捷 chip（我的一天 / 截止 / 重要 / 清单 / 标签）背景。
    /// - Parameters:
    ///   - tint: 选中态强调色；`nil` 表示未选中的中性样式。
    ///   - interactive: 是否为可点击控件（仅展示用的标签预览传 `false`）。
    @ViewBuilder
    func composerChipSurface(tint: Color? = nil, interactive: Bool = true) -> some View {
        if #available(iOS 26.0, *) {
            self.glassEffect(
                .regular.tint(tint.map { $0.opacity(0.2) }).interactive(interactive),
                in: Capsule()
            )
        } else {
            self.background(tint.map { $0.opacity(0.16) } ?? Color(.secondarySystemBackground), in: Capsule())
        }
    }

    /// 输入栏旁的圆形辅助按钮（例如收起键盘）。旧系统保持无背景。
    @ViewBuilder
    func composerCircleSurface() -> some View {
        if #available(iOS 26.0, *) {
            self.glassEffect(.regular.interactive(), in: Circle())
        } else {
            self
        }
    }
}

/// iOS 26+ 下把相邻的玻璃控件放进同一个 `GlassEffectContainer`，
/// 让输入框与收起键盘按钮之间的出现/消失可以自然融合；旧系统直接渲染内容。
struct ComposerGlassGroup<Content: View>: View {
    var spacing: CGFloat = 8
    @ViewBuilder let content: () -> Content

    var body: some View {
        if #available(iOS 26.0, *) {
            GlassEffectContainer(spacing: spacing) {
                content()
            }
        } else {
            content()
        }
    }
}
