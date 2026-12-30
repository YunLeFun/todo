import AVFoundation
import Foundation
import os
#if os(iOS)
import UIKit
#elseif os(macOS)
import AppKit
#endif

nonisolated private let feedbackLogger = Logger(subsystem: "fun.yunle.todo", category: "Feedback")

nonisolated enum CompletionChimeSynthesizer {
    static let sampleRate: Int = 44_100
    static let durationSeconds: Double = 0.36

    static func makeChimeWavData() -> Data {
        let totalSamples = Int((Double(sampleRate) * durationSeconds).rounded())
        var floatSamples = [Double](repeating: 0, count: totalSamples)

        let note1Start = 0.0
        let note1Attack = 0.0015
        let note1Decay = 0.029
        let note1End = 0.15

        let note2Start = 0.074
        let note2Attack = 0.0015
        let note2Decay = 0.076

        let twoPi = 2.0 * Double.pi
        var peak = 0.0

        for i in 0..<totalSamples {
            let t = Double(i) / Double(sampleRate)
            var value = 0.0

            // Note 1: E6 (1318.51 Hz) with gentle 2nd and 3rd harmonics
            if t >= note1Start && t <= note1End {
                let localT = t - note1Start
                let attackEnv = localT < note1Attack
                    ? 0.5 - 0.5 * cos(Double.pi * localT / note1Attack)
                    : 1.0
                let decayEnv = exp(-localT / note1Decay)
                let env = attackEnv * decayEnv
                let wave = sin(twoPi * 1318.51 * localT)
                    + 0.28 * sin(twoPi * 2637.02 * localT)
                    + 0.05 * sin(twoPi * 3955.53 * localT)
                value += 0.49 * env * wave
            }

            // Note 2: B6 (1975.53 Hz) with gentle 2nd harmonic
            if t >= note2Start {
                let localT = t - note2Start
                let attackEnv = localT < note2Attack
                    ? 0.5 - 0.5 * cos(Double.pi * localT / note2Attack)
                    : 1.0
                let decayEnv = exp(-localT / note2Decay)
                let env = attackEnv * decayEnv
                let wave = sin(twoPi * 1975.53 * localT)
                    + 0.24 * sin(twoPi * 3951.07 * localT)
                value += 0.58 * env * wave
            }

            // Smooth 15ms tail fade-out so the final sample reaches zero cleanly
            let fadeDuration = 0.015
            let remaining = durationSeconds - t
            if remaining < fadeDuration {
                let u = max(0.0, min(1.0, remaining / fadeDuration))
                let tailEnv = 0.5 - 0.5 * cos(Double.pi * u)
                value *= tailEnv
            }

            floatSamples[i] = value
            peak = max(peak, abs(value))
        }

        let targetPeak = 0.72
        let scale = peak > targetPeak ? (targetPeak / peak) : 1.0

        let dataSize = totalSamples * MemoryLayout<Int16>.size
        let byteRate = sampleRate * 2
        let blockAlign: UInt16 = 2
        let bitsPerSample: UInt16 = 16
        let chunkSize = UInt32(36 + dataSize)

        var data = Data(capacity: 44 + dataSize)
        data.append(contentsOf: "RIFF".utf8)
        appendLittleEndian(chunkSize, to: &data)
        data.append(contentsOf: "WAVE".utf8)
        data.append(contentsOf: "fmt ".utf8)
        appendLittleEndian(UInt32(16), to: &data) // PCM subchunk size
        appendLittleEndian(UInt16(1), to: &data) // PCM format
        appendLittleEndian(UInt16(1), to: &data) // Mono
        appendLittleEndian(UInt32(sampleRate), to: &data)
        appendLittleEndian(UInt32(byteRate), to: &data)
        appendLittleEndian(blockAlign, to: &data)
        appendLittleEndian(bitsPerSample, to: &data)
        data.append(contentsOf: "data".utf8)
        appendLittleEndian(UInt32(dataSize), to: &data)

        for i in 0..<totalSamples {
            let clamped = max(-1.0, min(1.0, floatSamples[i] * scale))
            let pcm = Int16((clamped * Double(Int16.max)).rounded())
            appendLittleEndian(pcm, to: &data)
        }

        return data
    }

    private static func appendLittleEndian<T: FixedWidthInteger>(_ value: T, to data: inout Data) {
        var little = value.littleEndian
        withUnsafeBytes(of: &little) { buffer in
            data.append(contentsOf: buffer)
        }
    }
}

enum TodoFeedbackPreferences {
    static let soundEnabledKey = "fun.yunle.todo.completionSoundEnabled"
    static let hapticsEnabledKey = "fun.yunle.todo.completionHapticsEnabled"

    static let soundDefaults: UserDefaults = {
        #if os(iOS)
        let shared = TodoConfig.sharedDefaults
        #if !TODO_WIDGET
        // Migrate and explicitly persist in the containing app so the widget never overrides a pre-upgrade opt-out.
        if shared.object(forKey: soundEnabledKey) == nil {
            let previous = UserDefaults.standard.object(forKey: soundEnabledKey) as? Bool
            shared.set(previous ?? true, forKey: soundEnabledKey)
        }
        #endif
        return shared
        #else
        return .standard
        #endif
    }()

    static func isSoundEnabled(defaults: UserDefaults = soundDefaults) -> Bool {
        guard defaults.object(forKey: soundEnabledKey) != nil else {
            #if TODO_WIDGET
            return false
            #else
            return true
            #endif
        }
        return defaults.bool(forKey: soundEnabledKey)
    }

    static func isHapticsEnabled(defaults: UserDefaults = .standard) -> Bool {
        guard defaults.object(forKey: hapticsEnabledKey) != nil else {
            return true
        }
        return defaults.bool(forKey: hapticsEnabledKey)
    }
}

nonisolated private final class ChimeAudioPlayer: @unchecked Sendable {
    private let audioQueue = DispatchQueue(label: "fun.yunle.todo.chime-audio", qos: .userInteractive)
    private var chimePlayers: [AVAudioPlayer] = []
    private var nextPlayerIndex = 0
    private var audioSessionConfigured = false
    #if os(iOS)
    private var mediaResetObserver: NSObjectProtocol?
    #endif

    init() {
        #if os(iOS)
        mediaResetObserver = NotificationCenter.default.addObserver(
            forName: AVAudioSession.mediaServicesWereResetNotification,
            object: nil,
            queue: nil
        ) { [weak self] _ in
            guard let self else { return }
            self.audioQueue.async {
                self.audioSessionConfigured = false
                self.chimePlayers.removeAll()
                self.nextPlayerIndex = 0
            }
        }
        #endif
    }

    deinit {
        #if os(iOS)
        if let mediaResetObserver {
            NotificationCenter.default.removeObserver(mediaResetObserver)
        }
        #endif
    }

    func prepareAsync() {
        audioQueue.async { [weak self] in
            self?.ensureReady()
        }
    }

    func playAsync() {
        audioQueue.async { [weak self] in
            guard let self else { return }
            self.ensureReady()
            guard !self.chimePlayers.isEmpty else { return }

            let player: AVAudioPlayer
            if let idle = self.chimePlayers.first(where: { !$0.isPlaying }) {
                player = idle
            } else {
                player = self.chimePlayers[self.nextPlayerIndex % self.chimePlayers.count]
                self.nextPlayerIndex = (self.nextPlayerIndex + 1) % self.chimePlayers.count
            }
            player.currentTime = 0
            player.play()
        }
    }

    private func ensureReady() {
        if !audioSessionConfigured {
            #if os(iOS)
            do {
                try AVAudioSession.sharedInstance().setCategory(.ambient, mode: .default)
                audioSessionConfigured = true
            } catch {
                feedbackLogger.error("Failed to configure ambient audio session: \(error.localizedDescription, privacy: .public)")
            }
            #else
            audioSessionConfigured = true
            #endif
        }
        guard chimePlayers.isEmpty else { return }
        let wavData = CompletionChimeSynthesizer.makeChimeWavData()
        var players: [AVAudioPlayer] = []
        for _ in 0..<3 {
            do {
                let player = try AVAudioPlayer(data: wavData, fileTypeHint: AVFileType.wav.rawValue)
                player.volume = 0.65
                player.prepareToPlay()
                players.append(player)
            } catch {
                feedbackLogger.error("Failed to create AVAudioPlayer for completion chime: \(error.localizedDescription, privacy: .public)")
            }
        }
        chimePlayers = players
    }
}

final class TodoFeedbackEngine {
    static let shared = TodoFeedbackEngine()

    #if os(iOS)
    private let notificationGenerator = UINotificationFeedbackGenerator()
    private let lightImpactGenerator = UIImpactFeedbackGenerator(style: .light)
    private let mediumImpactGenerator = UIImpactFeedbackGenerator(style: .medium)
    #endif
    private let chimeAudioPlayer = ChimeAudioPlayer()

    private let soundDefaults: UserDefaults
    private let playSound: () -> Void

    init(defaults: UserDefaults = TodoFeedbackPreferences.soundDefaults, playSound: (() -> Void)? = nil) {
        self.soundDefaults = defaults
        let player = chimeAudioPlayer
        self.playSound = playSound ?? {
            guard !TodoConfig.isRunningUnderXCTest else { return }
            player.playAsync()
        }
    }

    func prepare() {
        #if os(iOS)
        notificationGenerator.prepare()
        lightImpactGenerator.prepare()
        mediumImpactGenerator.prepare()
        #endif

        guard !TodoConfig.isRunningUnderXCTest else { return }
        chimeAudioPlayer.prepareAsync()
    }

    func playTaskCompleted() {
        if TodoFeedbackPreferences.isHapticsEnabled() {
            #if os(iOS)
            notificationGenerator.notificationOccurred(.success)
            notificationGenerator.prepare()
            #elseif os(macOS)
            NSHapticFeedbackManager.defaultPerformer.perform(.generic, performanceTime: .default)
            #endif
        }
        playCompletionSound()
    }

    func playCompletionSound() {
        if TodoFeedbackPreferences.isSoundEnabled(defaults: soundDefaults) {
            playSound()
        }
    }

    func playTaskUncompleted() {
        guard TodoFeedbackPreferences.isHapticsEnabled() else { return }
        #if os(iOS)
        lightImpactGenerator.impactOccurred(intensity: 0.85)
        lightImpactGenerator.prepare()
        #elseif os(macOS)
        NSHapticFeedbackManager.defaultPerformer.perform(.generic, performanceTime: .default)
        #endif
    }

    func playSubtaskCompleted() {
        playCompletionSound()
        guard TodoFeedbackPreferences.isHapticsEnabled() else { return }
        #if os(iOS)
        mediumImpactGenerator.impactOccurred(intensity: 0.65)
        mediumImpactGenerator.prepare()
        #elseif os(macOS)
        NSHapticFeedbackManager.defaultPerformer.perform(.generic, performanceTime: .default)
        #endif
    }

    func playSubtaskUncompleted() {
        guard TodoFeedbackPreferences.isHapticsEnabled() else { return }
        #if os(iOS)
        lightImpactGenerator.impactOccurred(intensity: 0.7)
        lightImpactGenerator.prepare()
        #elseif os(macOS)
        NSHapticFeedbackManager.defaultPerformer.perform(.generic, performanceTime: .default)
        #endif
    }

    func playLightTap() {
        guard TodoFeedbackPreferences.isHapticsEnabled() else { return }
        #if os(iOS)
        lightImpactGenerator.impactOccurred()
        lightImpactGenerator.prepare()
        #elseif os(macOS)
        NSHapticFeedbackManager.defaultPerformer.perform(.generic, performanceTime: .default)
        #endif
    }

    func playMediumTap() {
        guard TodoFeedbackPreferences.isHapticsEnabled() else { return }
        #if os(iOS)
        mediumImpactGenerator.impactOccurred()
        mediumImpactGenerator.prepare()
        #elseif os(macOS)
        NSHapticFeedbackManager.defaultPerformer.perform(.generic, performanceTime: .default)
        #endif
    }

    func playHapticPreview() {
        #if os(iOS)
        notificationGenerator.notificationOccurred(.success)
        notificationGenerator.prepare()
        #elseif os(macOS)
        NSHapticFeedbackManager.defaultPerformer.perform(.generic, performanceTime: .default)
        #endif
    }
}
