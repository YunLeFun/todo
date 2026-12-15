import SwiftUI

nonisolated private struct CheckmarkShape: Shape {
    func path(in rect: CGRect) -> Path {
        let w = rect.width
        let h = rect.height
        var path = Path()
        path.move(to: CGPoint(x: 0.26 * w, y: 0.52 * h))
        path.addLine(to: CGPoint(x: 0.44 * w, y: 0.70 * h))
        path.addLine(to: CGPoint(x: 0.76 * w, y: 0.34 * h))
        return path
    }
}

nonisolated private struct FourPointSparkleShape: Shape {
    func path(in rect: CGRect) -> Path {
        CompletionFireworksShapes.fourPointStarPath(in: rect)
    }
}

private struct CheckboxPressStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? 0.86 : 1.0)
            .animation(.spring(response: 0.2, dampingFraction: 0.65), value: configuration.isPressed)
    }
}

struct TaskCompletionCheckbox: View {
    enum CelebrationStyle {
        case firework
        case subtle
    }

    let isCompleted: Bool
    let accentColor: Color
    let size: CGFloat
    let hitTargetSize: CGFloat
    let isImportant: Bool
    let celebrationStyle: CelebrationStyle
    let celebrationTrigger: Int
    let triggersCelebrationOnTap: Bool
    let accessibilityLabel: String
    let action: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.completionFireworks) private var fireworksController

    @ScaledMetric private var scaledBaseSize: CGFloat
    @State private var checkTrim: CGFloat
    @State private var popTrigger: Int = 0
    @State private var burstProgress: CGFloat = 1.0
    @State private var showLocalBurst: Bool = false
    @State private var burstCleanupTask: Task<Void, Never>?
    @State private var fireworkOrigin: CGPoint?

    init(
        isCompleted: Bool,
        accentColor: Color,
        size: CGFloat = 22,
        hitTargetSize: CGFloat = 44,
        isImportant: Bool = false,
        celebrationStyle: CelebrationStyle = .firework,
        celebrationTrigger: Int = 0,
        triggersCelebrationOnTap: Bool = true,
        accessibilityLabel: String,
        action: @escaping () -> Void
    ) {
        self.isCompleted = isCompleted
        self.accentColor = accentColor
        self.size = size
        self.hitTargetSize = hitTargetSize
        self.isImportant = isImportant
        self.celebrationStyle = celebrationStyle
        self.celebrationTrigger = celebrationTrigger
        self.triggersCelebrationOnTap = triggersCelebrationOnTap
        self.accessibilityLabel = accessibilityLabel
        self.action = action
        _scaledBaseSize = ScaledMetric(wrappedValue: size, relativeTo: .body)
        _checkTrim = State(initialValue: isCompleted ? 1.0 : 0.0)
    }

    #if os(macOS)
    @Environment(\.backgroundProminence) private var backgroundProminence
    #endif

    private var ringColor: Color {
        #if os(macOS)
        if backgroundProminence == .increased { return .primary.opacity(0.85) }
        #endif
        return isCompleted ? accentColor : Color.secondary.opacity(0.65)
    }

    private var effectiveSize: CGFloat {
        min(scaledBaseSize, size * 1.45)
    }

    private var effectiveHitTarget: CGFloat {
        max(hitTargetSize, effectiveSize + 14)
    }

    var body: some View {
        let visualSize = effectiveSize
        let isReduceMotion = reduceMotion

        Button {
            if !isCompleted && triggersCelebrationOnTap {
                playCelebration()
            }
            action()
        } label: {
            ZStack {
                if showLocalBurst && !reduceMotion {
                    Circle()
                        .stroke(accentColor.opacity(0.55 * (1.0 - burstProgress)), lineWidth: 1.4)
                        .frame(width: visualSize, height: visualSize)
                        .scaleEffect(0.85 + 0.78 * burstProgress)

                    ForEach(0..<4, id: \.self) { index in
                        let angle = (Double(index) * (Double.pi / 2.0)) + (Double.pi / 4.0)
                        let radius = visualSize * (0.46 + 0.40 * burstProgress)
                        let starScale = max(0.35, 1.0 - 0.55 * burstProgress)
                        FourPointSparkleShape()
                            .fill(accentColor.opacity(max(0.0, 1.0 - burstProgress)))
                            .frame(width: 6, height: 6)
                            .scaleEffect(starScale)
                            .offset(
                                x: CGFloat(cos(angle)) * radius,
                                y: CGFloat(sin(angle)) * radius
                            )
                    }
                }

                Circle()
                    .strokeBorder(ringColor, lineWidth: 1.75)
                    .frame(width: visualSize, height: visualSize)

                ZStack {
                    Circle()
                        .fill(accentColor)
                        .frame(width: visualSize, height: visualSize)
                        .scaleEffect(isCompleted ? 1.0 : 0.01)
                        .opacity(isCompleted ? 1.0 : 0.0)

                    CheckmarkShape()
                        .trim(from: 0.0, to: checkTrim)
                        .stroke(
                            Color.white,
                            style: StrokeStyle(
                                lineWidth: max(2.0, visualSize * 0.105),
                                lineCap: .round,
                                lineJoin: .round
                            )
                        )
                        .frame(width: visualSize, height: visualSize)
                }
                .keyframeAnimator(initialValue: CGFloat(1.0), trigger: popTrigger) { content, scale in
                    content.scaleEffect(isReduceMotion ? 1.0 : scale)
                } keyframes: { _ in
                    KeyframeTrack {
                        SpringKeyframe(0.76, duration: 0.06, spring: .snappy)
                        SpringKeyframe(1.12, duration: 0.14, spring: .bouncy)
                        SpringKeyframe(1.0, duration: 0.18, spring: .smooth)
                    }
                }
            }
            .frame(width: effectiveHitTarget, height: effectiveHitTarget)
            .contentShape(Rectangle())
            .onGeometryChange(for: CGPoint.self) { proxy in
                let frame = proxy.frame(in: .named(CompletionFireworksSpace.name))
                return CGPoint(x: frame.midX, y: frame.midY)
            } action: { newOrigin in
                fireworkOrigin = newOrigin
            }
        }
        .buttonStyle(CheckboxPressStyle())
        .accessibilityLabel(accessibilityLabel)
        .accessibilityValue(isCompleted ? "已完成" : "未完成")
        .accessibilityHint(isCompleted ? "轻点两下标为未完成" : "轻点两下标为完成")
        .accessibilityAddTraits(.isToggle)
        .onChange(of: celebrationTrigger) { oldValue, newValue in
            guard newValue != oldValue, newValue > 0 else { return }
            playCelebration()
        }
        .onChange(of: isCompleted) { oldValue, newValue in
            guard oldValue != newValue else { return }
            if newValue {
                if checkTrim < 1.0 {
                    withAnimation(.easeInOut(duration: 0.16)) {
                        checkTrim = 1.0
                    }
                }
            } else {
                burstCleanupTask?.cancel()
                burstCleanupTask = nil
                showLocalBurst = false
                withAnimation(.easeOut(duration: 0.16)) {
                    checkTrim = 0.0
                }
            }
        }
        .onDisappear {
            burstCleanupTask?.cancel()
            burstCleanupTask = nil
        }
    }

    private func playCelebration() {
        burstCleanupTask?.cancel()
        burstCleanupTask = nil

        if reduceMotion {
            showLocalBurst = false
            withAnimation(.easeInOut(duration: 0.16)) {
                checkTrim = 1.0
            }
            return
        }

        checkTrim = 0.0
        withAnimation(.easeOut(duration: 0.24).delay(0.03)) {
            checkTrim = 1.0
        }
        popTrigger += 1

        if celebrationStyle == .firework,
           let fireworksController,
           let origin = fireworkOrigin
        {
            showLocalBurst = false
            fireworksController.trigger(
                CompletionFireworkRequest(
                    origin: origin,
                    accentColor: accentColor,
                    isImportant: isImportant
                )
            )
        } else {
            burstProgress = 0.0
            showLocalBurst = true
            withAnimation(.easeOut(duration: 0.36)) {
                burstProgress = 1.0
            }
            burstCleanupTask = Task { [self] in
                try? await Task.sleep(for: .milliseconds(400))
                guard !Task.isCancelled else { return }
                showLocalBurst = false
                burstCleanupTask = nil
            }
        }
    }
}
