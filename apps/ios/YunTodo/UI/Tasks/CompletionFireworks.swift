import SwiftUI

nonisolated enum CompletionFireworkParticleKind: Equatable, Sendable {
    case cloud
    case fourPointStar
    case fivePointStar
    case stardust
}

nonisolated enum CompletionFireworkColorToken: Equatable, Sendable {
    case accent
    case skyCyan
    case cloudMist
    case gold
    case softGold
    case violet
}

nonisolated struct CompletionFireworkParticleState: Equatable, Sendable {
    let offset: CGSize
    let scale: CGFloat
    let opacity: Double
    let rotation: Double
}

nonisolated struct CompletionFireworkParticle: Equatable, Sendable {
    let kind: CompletionFireworkParticleKind
    let colorToken: CompletionFireworkColorToken
    let angle: Double
    let speed: Double
    let drag: Double
    let gravity: Double
    let biasX: Double
    let biasY: Double
    let size: Double
    let initialRotation: Double
    let angularVelocity: Double
    let delay: Double
    let lifetime: Double
    let twinklePhase: Double
    let twinkleFrequency: Double

    func state(at elapsed: Double) -> CompletionFireworkParticleState? {
        guard elapsed >= delay else { return nil }
        let localT = elapsed - delay
        guard localT < lifetime, lifetime > 0 else { return nil }

        let progress = localT / lifetime
        let safeDrag = max(0.25, drag)
        let dist = (speed / safeDrag) * (1.0 - exp(-safeDrag * localT))
        let biasFactor = min(1.0, progress * 1.4)

        let dx = cos(angle) * dist + biasX * biasFactor
        let dy = sin(angle) * dist + 0.5 * gravity * localT * localT + biasY * biasFactor

        let baseScale: Double
        if progress < 0.18 {
            let t = progress / 0.18
            let eased = 1.0 - pow(1.0 - t, 2.5)
            baseScale = 0.22 + (1.08 - 0.22) * eased
        } else {
            let t = (progress - 0.18) / 0.82
            let endScale = (kind == .cloud) ? 0.88 : 0.55
            baseScale = 1.08 + (endScale - 1.08) * t
        }

        let twinkleMultiplier: Double
        if kind == .fourPointStar || kind == .fivePointStar {
            twinkleMultiplier = 1.0 + 0.14 * sin(twinklePhase + localT * twinkleFrequency)
        } else {
            twinkleMultiplier = 1.0
        }

        let opacity: Double
        if progress < 0.10 {
            opacity = progress / 0.10
        } else if progress <= 0.60 {
            opacity = 1.0
        } else {
            let fadeProgress = (progress - 0.60) / 0.40
            opacity = max(0.0, pow(1.0 - fadeProgress, 1.5))
        }

        return CompletionFireworkParticleState(
            offset: CGSize(width: dx, height: dy),
            scale: CGFloat(baseScale * twinkleMultiplier),
            opacity: opacity,
            rotation: initialRotation + angularVelocity * localT
        )
    }
}

nonisolated struct CompletionFireworkBurst: Identifiable, Equatable, Sendable {
    let id: UUID
    let origin: CGPoint
    let createdAt: TimeInterval
    let duration: Double
    let isImportant: Bool
    let particles: [CompletionFireworkParticle]

    func isFinished(at now: TimeInterval) -> Bool {
        (now - createdAt) >= duration
    }

    private struct SplitMix64 {
        private var state: UInt64

        init(seed: UInt64) {
            self.state = seed == 0 ? 0x9E37_79B9_7F4A_7C15 : seed
        }

        mutating func nextUInt64() -> UInt64 {
            state &+= 0x9E37_79B9_7F4A_7C15
            var z = state
            z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
            z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
            return z ^ (z >> 31)
        }

        mutating func unitDouble() -> Double {
            Double(nextUInt64() >> 11) / Double(1 << 53)
        }

        mutating func range(_ lower: Double, _ upper: Double) -> Double {
            lower + (upper - lower) * unitDouble()
        }
    }

    static func make(
        origin: CGPoint,
        createdAt: TimeInterval,
        isImportant: Bool,
        seed: UInt64? = nil
    ) -> CompletionFireworkBurst {
        let resolvedSeed = seed ?? UInt64.random(in: 1...UInt64.max)
        var rng = SplitMix64(seed: resolvedSeed)

        let speedScale = isImportant ? 1.12 : 1.0
        let sizeScale = isImportant ? 1.08 : 1.0
        let duration = isImportant ? 0.74 : 0.68
        var particles: [CompletionFireworkParticle] = []

        // 1. Fluffy clouds (puff lightly upward with negative gravity)
        let cloudBaseAnglesDeg: [Double] = isImportant
            ? [-138, -72, -16, 26]
            : [-125, -45, 20]
        for baseDeg in cloudBaseAnglesDeg {
            let deg = baseDeg + rng.range(-16, 16)
            particles.append(
                CompletionFireworkParticle(
                    kind: .cloud,
                    colorToken: .cloudMist,
                    angle: deg * .pi / 180.0,
                    speed: rng.range(70, 104) * speedScale,
                    drag: 3.0,
                    gravity: -30.0,
                    biasX: 8.0,
                    biasY: -4.0,
                    size: rng.range(13.0, 16.5) * sizeScale,
                    initialRotation: rng.range(-0.14, 0.14),
                    angularVelocity: rng.range(-0.22, 0.22),
                    delay: rng.range(0.0, 0.03),
                    lifetime: rng.range(0.54, 0.64),
                    twinklePhase: 0,
                    twinkleFrequency: 0
                )
            )
        }

        // 2. Four-point sparkles around the full circle
        let fourPointCount = isImportant ? 6 : 5
        let fourPointColors: [CompletionFireworkColorToken] = [.gold, .skyCyan, .accent, .softGold]
        let fourPointStep = (2.0 * .pi) / Double(fourPointCount)
        let fourPointOffset = rng.range(0, 2.0 * .pi)
        for index in 0..<fourPointCount {
            let angle = fourPointOffset + Double(index) * fourPointStep + rng.range(-0.26, 0.26)
            let token = fourPointColors[index % fourPointColors.count]
            particles.append(
                CompletionFireworkParticle(
                    kind: .fourPointStar,
                    colorToken: token,
                    angle: angle,
                    speed: rng.range(105, 158) * speedScale,
                    drag: 3.4,
                    gravity: 34.0,
                    biasX: 10.0,
                    biasY: -2.0,
                    size: rng.range(8.5, 12.5) * sizeScale,
                    initialRotation: rng.range(-0.25, 0.25),
                    angularVelocity: rng.range(-1.4, 1.4),
                    delay: rng.range(0.01, 0.05),
                    lifetime: rng.range(0.48, 0.62),
                    twinklePhase: rng.range(0, 2.0 * .pi),
                    twinkleFrequency: rng.range(14.0, 20.0)
                )
            )
        }

        // 3. Five-point stars (extra golden stars for important tasks)
        let fivePointBaseAnglesDeg: [Double] = isImportant
            ? [-145, -92, -36, 8, 52]
            : [-120, -48, 16]
        let fivePointColors: [CompletionFireworkColorToken] = isImportant
            ? [.gold, .softGold, .gold, .accent, .softGold]
            : [.gold, .softGold, .accent]
        for (index, baseDeg) in fivePointBaseAnglesDeg.enumerated() {
            let deg = baseDeg + rng.range(-15, 15)
            particles.append(
                CompletionFireworkParticle(
                    kind: .fivePointStar,
                    colorToken: fivePointColors[index % fivePointColors.count],
                    angle: deg * .pi / 180.0,
                    speed: rng.range(95, 148) * speedScale,
                    drag: 3.1,
                    gravity: 42.0,
                    biasX: 10.0,
                    biasY: -2.0,
                    size: rng.range(8.0, 11.0) * sizeScale,
                    initialRotation: rng.range(-0.35, 0.35),
                    angularVelocity: rng.range(-2.2, 2.2),
                    delay: rng.range(0.02, 0.06),
                    lifetime: rng.range(0.52, 0.65),
                    twinklePhase: rng.range(0, 2.0 * .pi),
                    twinkleFrequency: rng.range(12.0, 18.0)
                )
            )
        }

        // 4. Stardust radial sparks
        let stardustCount = isImportant ? 8 : 6
        let stardustColors: [CompletionFireworkColorToken] = [.skyCyan, .gold, .accent, .violet]
        let stardustStep = (2.0 * .pi) / Double(stardustCount)
        let stardustOffset = rng.range(0, 2.0 * .pi)
        for index in 0..<stardustCount {
            let angle = stardustOffset + Double(index) * stardustStep + rng.range(-0.22, 0.22)
            particles.append(
                CompletionFireworkParticle(
                    kind: .stardust,
                    colorToken: stardustColors[index % stardustColors.count],
                    angle: angle,
                    speed: rng.range(130, 195) * speedScale,
                    drag: 4.2,
                    gravity: 48.0,
                    biasX: 8.0,
                    biasY: 0.0,
                    size: rng.range(2.8, 4.4) * sizeScale,
                    initialRotation: 0,
                    angularVelocity: 0,
                    delay: rng.range(0.0, 0.03),
                    lifetime: rng.range(0.36, 0.48),
                    twinklePhase: 0,
                    twinkleFrequency: 0
                )
            )
        }

        return CompletionFireworkBurst(
            id: UUID(),
            origin: origin,
            createdAt: createdAt,
            duration: duration,
            isImportant: isImportant,
            particles: particles
        )
    }
}

nonisolated enum CompletionFireworksShapes {
    static func cloudPath(in rect: CGRect) -> Path {
        let minX = rect.minX
        let minY = rect.minY
        let w = rect.width
        let h = rect.height

        func pt(_ nx: CGFloat, _ ny: CGFloat) -> CGPoint {
            CGPoint(x: minX + nx * w, y: minY + ny * h)
        }

        var path = Path()
        // Puffy 3-lobe cloud silhouette with a smooth flat-rounded base
        path.move(to: pt(0.24, 0.86))
        path.addCurve(to: pt(0.07, 0.62), control1: pt(0.12, 0.86), control2: pt(0.07, 0.76))
        path.addCurve(to: pt(0.24, 0.42), control1: pt(0.07, 0.48), control2: pt(0.15, 0.42))
        path.addCurve(to: pt(0.50, 0.16), control1: pt(0.26, 0.24), control2: pt(0.37, 0.16))
        path.addCurve(to: pt(0.76, 0.40), control1: pt(0.64, 0.16), control2: pt(0.75, 0.25))
        path.addCurve(to: pt(0.93, 0.63), control1: pt(0.87, 0.41), control2: pt(0.93, 0.50))
        path.addCurve(to: pt(0.76, 0.86), control1: pt(0.93, 0.77), control2: pt(0.86, 0.86))
        path.addLine(to: pt(0.24, 0.86))
        path.closeSubpath()
        return path
    }

    static func fourPointStarPath(in rect: CGRect) -> Path {
        let cx = rect.midX
        let cy = rect.midY
        let rx = rect.width * 0.5
        let ry = rect.height * 0.5
        let inset: CGFloat = 0.22

        let top = CGPoint(x: cx, y: cy - ry)
        let right = CGPoint(x: cx + rx, y: cy)
        let bottom = CGPoint(x: cx, y: cy + ry)
        let left = CGPoint(x: cx - rx, y: cy)

        let cTR = CGPoint(x: cx + rx * inset, y: cy - ry * inset)
        let cBR = CGPoint(x: cx + rx * inset, y: cy + ry * inset)
        let cBL = CGPoint(x: cx - rx * inset, y: cy + ry * inset)
        let cTL = CGPoint(x: cx - rx * inset, y: cy - ry * inset)

        var path = Path()
        path.move(to: top)
        path.addQuadCurve(to: right, control: cTR)
        path.addQuadCurve(to: bottom, control: cBR)
        path.addQuadCurve(to: left, control: cBL)
        path.addQuadCurve(to: top, control: cTL)
        path.closeSubpath()
        return path
    }

    static func fivePointStarPath(in rect: CGRect) -> Path {
        let cx = rect.midX
        let cy = rect.midY
        let outerR = min(rect.width, rect.height) * 0.5
        let innerR = outerR * 0.44

        var path = Path()
        let startAngle = -Double.pi / 2.0
        let step = Double.pi / 5.0
        for index in 0..<10 {
            let r = (index % 2 == 0) ? outerR : innerR
            let angle = startAngle + Double(index) * step
            let point = CGPoint(
                x: cx + CGFloat(cos(angle)) * r,
                y: cy + CGFloat(sin(angle)) * r
            )
            if index == 0 {
                path.move(to: point)
            } else {
                path.addLine(to: point)
            }
        }
        path.closeSubpath()
        return path
    }
}

nonisolated enum CompletionFireworksSpace {
    static let name = "yunle.todo.completionFireworks"
}

struct CompletionFireworkRequest: Sendable {
    let origin: CGPoint
    let accentColor: Color
    let isImportant: Bool
}

extension EnvironmentValues {
    @Entry var completionFireworks: CompletionFireworksController? = nil
}

struct ActiveFireworkBurst: Identifiable {
    let burst: CompletionFireworkBurst
    let accentColor: Color

    var id: UUID { burst.id }
}

@Observable
final class CompletionFireworksController {
    private(set) var activeBursts: [ActiveFireworkBurst] = []
    var reduceMotion: Bool = false
    @ObservationIgnored private var cleanupTasks: [UUID: Task<Void, Never>] = [:]

    func trigger(_ request: CompletionFireworkRequest) {
        guard !reduceMotion else { return }

        let now = Date.timeIntervalSinceReferenceDate
        let burst = CompletionFireworkBurst.make(
            origin: request.origin,
            createdAt: now,
            isImportant: request.isImportant
        )
        let active = ActiveFireworkBurst(burst: burst, accentColor: request.accentColor)

        if activeBursts.count >= 8 {
            let removed = activeBursts.removeFirst()
            cleanupTasks.removeValue(forKey: removed.id)?.cancel()
        }
        activeBursts.append(active)

        let burstId = burst.id
        let waitMillis = Int(((burst.duration + 0.08) * 1000.0).rounded())
        cleanupTasks[burstId] = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(waitMillis))
            guard !Task.isCancelled, let self else { return }
            self.cleanupTasks.removeValue(forKey: burstId)
            self.activeBursts.removeAll { $0.id == burstId }
        }
    }

    func cancelAll() {
        for task in cleanupTasks.values {
            task.cancel()
        }
        cleanupTasks.removeAll()
        activeBursts.removeAll()
    }
}

struct CompletionFireworksOverlay: View {
    let controller: CompletionFireworksController
    @State private var overlayOrigin: CGPoint = .zero

    var body: some View {
        let activeBursts = controller.activeBursts
        TimelineView(.animation(paused: activeBursts.isEmpty)) { timeline in
            let now = timeline.date.timeIntervalSinceReferenceDate
            Canvas { context, _ in
                for item in activeBursts {
                    let elapsed = max(0.0, now - item.burst.createdAt)
                    guard elapsed < item.burst.duration else { continue }

                    let localOrigin = CGPoint(
                        x: item.burst.origin.x - overlayOrigin.x,
                        y: item.burst.origin.y - overlayOrigin.y
                    )

                    drawShockwaveRing(
                        in: &context,
                        origin: localOrigin,
                        elapsed: elapsed,
                        accentColor: item.accentColor,
                        isImportant: item.burst.isImportant
                    )

                    for particle in item.burst.particles {
                        guard let state = particle.state(at: elapsed) else { continue }
                        drawParticle(
                            particle,
                            state: state,
                            origin: localOrigin,
                            accentColor: item.accentColor,
                            in: &context
                        )
                    }
                }
            }
        }
        .onGeometryChange(for: CGPoint.self) { proxy in
            proxy.frame(in: .named(CompletionFireworksSpace.name)).origin
        } action: { newOrigin in
            overlayOrigin = newOrigin
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }

    private func drawShockwaveRing(
        in context: inout GraphicsContext,
        origin: CGPoint,
        elapsed: Double,
        accentColor: Color,
        isImportant: Bool
    ) {
        let ringDuration = 0.34
        guard elapsed < ringDuration else { return }
        let t = elapsed / ringDuration
        let eased = 1.0 - pow(1.0 - t, 2.5)
        let radius = 10.0 + 24.0 * eased
        let rect = CGRect(
            x: origin.x - radius,
            y: origin.y - radius,
            width: radius * 2.0,
            height: radius * 2.0
        )
        let ringColor = isImportant ? TodoColors.fireworkGold : accentColor

        var ringContext = context
        ringContext.opacity = 0.55 * (1.0 - t)
        ringContext.stroke(
            Path(ellipseIn: rect),
            with: .color(ringColor),
            lineWidth: max(0.8, 1.8 * (1.0 - 0.5 * t))
        )
    }

    private func drawParticle(
        _ particle: CompletionFireworkParticle,
        state: CompletionFireworkParticleState,
        origin: CGPoint,
        accentColor: Color,
        in context: inout GraphicsContext
    ) {
        var particleContext = context
        particleContext.opacity = state.opacity
        particleContext.translateBy(
            x: origin.x + state.offset.width,
            y: origin.y + state.offset.height
        )
        particleContext.rotate(by: Angle(radians: state.rotation))
        particleContext.scaleBy(x: state.scale, y: state.scale)

        switch particle.kind {
        case .cloud:
            let w = particle.size * 1.48
            let h = particle.size
            let rect = CGRect(x: -w * 0.5, y: -h * 0.5, width: w, height: h)
            let path = CompletionFireworksShapes.cloudPath(in: rect)
            particleContext.fill(path, with: .color(TodoColors.fireworkCloudFill))
            particleContext.stroke(path, with: .color(TodoColors.fireworkCloudStroke.opacity(0.48)), lineWidth: 0.85)

        case .fourPointStar:
            let s = particle.size
            let rect = CGRect(x: -s * 0.5, y: -s * 0.5, width: s, height: s)
            let path = CompletionFireworksShapes.fourPointStarPath(in: rect)
            let color = resolveColor(particle.colorToken, accentColor: accentColor)
            particleContext.fill(path, with: .color(color))
            if particle.colorToken == .gold && s >= 9.0 {
                let innerRect = rect.insetBy(dx: s * 0.27, dy: s * 0.27)
                particleContext.fill(
                    CompletionFireworksShapes.fourPointStarPath(in: innerRect),
                    with: .color(Color.white.opacity(0.55))
                )
            }

        case .fivePointStar:
            let s = particle.size
            let rect = CGRect(x: -s * 0.5, y: -s * 0.5, width: s, height: s)
            let path = CompletionFireworksShapes.fivePointStarPath(in: rect)
            let color = resolveColor(particle.colorToken, accentColor: accentColor)
            particleContext.fill(path, with: .color(color))
            if (particle.colorToken == .gold || particle.colorToken == .softGold) && s >= 8.5 {
                let innerRect = rect.insetBy(dx: s * 0.28, dy: s * 0.28)
                particleContext.fill(
                    CompletionFireworksShapes.fivePointStarPath(in: innerRect),
                    with: .color(Color.white.opacity(0.42))
                )
            }

        case .stardust:
            let s = particle.size
            let rect = CGRect(x: -s * 0.5, y: -s * 0.5, width: s, height: s)
            let color = resolveColor(particle.colorToken, accentColor: accentColor)
            particleContext.fill(Path(ellipseIn: rect), with: .color(color))
        }
    }

    private func resolveColor(_ token: CompletionFireworkColorToken, accentColor: Color) -> Color {
        switch token {
        case .accent:
            return accentColor
        case .skyCyan:
            return TodoColors.fireworkSkyCyan
        case .cloudMist:
            return TodoColors.fireworkCloudFill
        case .gold:
            return TodoColors.fireworkGold
        case .softGold:
            return TodoColors.fireworkSoftGold
        case .violet:
            return TodoColors.fireworkViolet
        }
    }
}

private struct CompletionFireworksHostModifier: ViewModifier {
    @State private var controller = CompletionFireworksController()
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func body(content: Content) -> some View {
        content
            .coordinateSpace(name: CompletionFireworksSpace.name)
            .environment(\.completionFireworks, controller)
            .overlay {
                CompletionFireworksOverlay(controller: controller)
                    .ignoresSafeArea()
            }
            .onChange(of: reduceMotion, initial: true) { _, isReduced in
                controller.reduceMotion = isReduced
            }
            .onDisappear {
                controller.cancelAll()
            }
    }
}

extension View {
    func completionFireworksHost() -> some View {
        modifier(CompletionFireworksHostModifier())
    }
}
