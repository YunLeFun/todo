import SwiftUI
#if os(iOS)
import UIKit
#elseif os(macOS)
import AppKit
#endif

nonisolated enum TodoColors {
    static let accent = adaptiveColor(
        light: 0x2563EB,
        dark: 0x60A5FA,
        highContrastLight: 0x1D4ED8,
        highContrastDark: 0x93C5FD
    )
    static let prominentActionAccent = adaptiveColor(
        light: 0x2563EB,
        dark: 0x2563EB,
        highContrastLight: 0x1D4ED8,
        highContrastDark: 0x1D4ED8
    )
    static let overdueRed = adaptiveColor(
        light: 0xDC2626,
        dark: 0xF87171,
        highContrastLight: 0xB91C1C,
        highContrastDark: 0xFCA5A5
    )
    static let importantAmber = adaptiveColor(
        light: 0xF59E0B,
        dark: 0xFBBF24,
        highContrastLight: 0xB45309,
        highContrastDark: 0xFCD34D
    )
    static let plannedPurple = adaptiveColor(
        light: 0x7C3AED,
        dark: 0xA78BFA,
        highContrastLight: 0x5B21B6,
        highContrastDark: 0xC4B5FD
    )
    static let inboxTeal = adaptiveColor(
        light: 0x0D9488,
        dark: 0x2DD4BF,
        highContrastLight: 0x0F766E,
        highContrastDark: 0x5EEAD4
    )
    static let todayGreen = adaptiveColor(
        light: 0x16A34A,
        dark: 0x4ADE80,
        highContrastLight: 0x15803D,
        highContrastDark: 0x86EFAC
    )

    static let fireworkCloudFill = adaptiveColor(
        light: 0xB8E3FF,
        dark: 0xE6F7FF,
        highContrastLight: 0x8ED1FC,
        highContrastDark: 0xFFFFFF
    )
    static let fireworkCloudStroke = adaptiveColor(
        light: 0x2563EB,
        dark: 0x8FD6FF,
        highContrastLight: 0x1D4ED8,
        highContrastDark: 0xBAE6FD
    )
    static let fireworkSkyCyan = adaptiveColor(
        light: 0x38BDF8,
        dark: 0x61D1FF,
        highContrastLight: 0x0284C7,
        highContrastDark: 0x7DD3FC
    )
    static let fireworkGold = adaptiveColor(
        light: 0xF59E0B,
        dark: 0xFABF24,
        highContrastLight: 0xD97706,
        highContrastDark: 0xFDE047
    )
    static let fireworkSoftGold = adaptiveColor(
        light: 0xFCE68A,
        dark: 0xFDE68A,
        highContrastLight: 0xF59E0B,
        highContrastDark: 0xFEF08A
    )
    static let fireworkViolet = adaptiveColor(
        light: 0x7D3BED,
        dark: 0xA68CFA,
        highContrastLight: 0x6D28D9,
        highContrastDark: 0xC4B5FD
    )
    static let memberRose = adaptiveColor(
        light: 0xE11D48,
        dark: 0xFB7185,
        highContrastLight: 0xBE123C,
        highContrastDark: 0xFDA4AF
    )
    static let statusInProgress = adaptiveColor(
        light: 0x1D4ED8,
        dark: 0x60A5FA,
        highContrastLight: 0x1E40AF,
        highContrastDark: 0x93C5FD
    )
    static let statusWaitingOnOthers = adaptiveColor(
        light: 0xB45309,
        dark: 0xFBBF24,
        highContrastLight: 0x92400E,
        highContrastDark: 0xFDE047
    )
    static let statusDeferred = adaptiveColor(
        light: 0x475569,
        dark: 0xCBD5E1,
        highContrastLight: 0x334155,
        highContrastDark: 0xE2E8F0
    )

    static let tagPalette: [Color] = [
        adaptiveColor(light: 0xE11D48, dark: 0xFB7185, highContrastLight: 0xBE123C, highContrastDark: 0xFDA4AF),
        adaptiveColor(light: 0xEA580C, dark: 0xFB923C, highContrastLight: 0xC2410C, highContrastDark: 0xFDBA74),
        adaptiveColor(light: 0xCA8A04, dark: 0xFACC15, highContrastLight: 0xA16207, highContrastDark: 0xFDE047),
        adaptiveColor(light: 0x16A34A, dark: 0x4ADE80, highContrastLight: 0x15803D, highContrastDark: 0x86EFAC),
        adaptiveColor(light: 0x2563EB, dark: 0x60A5FA, highContrastLight: 0x1D4ED8, highContrastDark: 0x93C5FD),
        adaptiveColor(light: 0x7C3AED, dark: 0xA78BFA, highContrastLight: 0x5B21B6, highContrastDark: 0xC4B5FD),
    ]

    @MainActor static func tagAccentColor(for name: String) -> Color {
        tagPalette[TagColorPreferences.shared.colorIndex(for: name)]
    }

    static let memberAvatarPalette: [Color] = [
        accent,
        todayGreen,
        importantAmber,
        fireworkSkyCyan,
        plannedPurple,
        memberRose,
    ]

    static func memberAvatarColor(for uid: String, displayName: String? = nil) -> Color {
        let index = SharedPresentationFormatter.avatarToneIndex(uid: uid, displayName: displayName)
        return memberAvatarPalette[index]
    }

    private static func adaptiveColor(
        light: UInt32,
        dark: UInt32,
        highContrastLight: UInt32? = nil,
        highContrastDark: UInt32? = nil
    ) -> Color {
        #if os(iOS)
        return Color(uiColor: UIColor { traits in
            let isDark = traits.userInterfaceStyle == .dark
            let isHighContrast = traits.accessibilityContrast == .high
            let hex: UInt32 = if isDark {
                isHighContrast ? (highContrastDark ?? dark) : dark
            } else {
                isHighContrast ? (highContrastLight ?? light) : light
            }
            let r = CGFloat((hex >> 16) & 0xFF) / 255.0
            let g = CGFloat((hex >> 8) & 0xFF) / 255.0
            let b = CGFloat(hex & 0xFF) / 255.0
            return UIColor(red: r, green: g, blue: b, alpha: 1.0)
        })
        #elseif os(macOS)
        return Color(nsColor: NSColor(name: nil) { appearance in
            let best = appearance.bestMatch(from: [
                .aqua,
                .darkAqua,
                .vibrantDark,
                .accessibilityHighContrastAqua,
                .accessibilityHighContrastDarkAqua,
                .accessibilityHighContrastVibrantLight,
                .accessibilityHighContrastVibrantDark,
            ])
            let isDark = best == .darkAqua
                || best == .vibrantDark
                || best == .accessibilityHighContrastDarkAqua
                || best == .accessibilityHighContrastVibrantDark
            let isHighContrast = best == .accessibilityHighContrastAqua
                || best == .accessibilityHighContrastDarkAqua
                || best == .accessibilityHighContrastVibrantLight
                || best == .accessibilityHighContrastVibrantDark
            let hex: UInt32 = if isDark {
                isHighContrast ? (highContrastDark ?? dark) : dark
            } else {
                isHighContrast ? (highContrastLight ?? light) : light
            }
            let r = CGFloat((hex >> 16) & 0xFF) / 255.0
            let g = CGFloat((hex >> 8) & 0xFF) / 255.0
            let b = CGFloat(hex & 0xFF) / 255.0
            return NSColor(srgbRed: r, green: g, blue: b, alpha: 1.0)
        })
        #endif
    }
}

@MainActor @Observable
final class TagColorPreferences {
    static let shared = TagColorPreferences()

    private struct Lookup {
        let key: String
        let automatic: Int
        let colorPath: KeyPath<TagColorPreferences, Int?>
    }

    private let defaults: UserDefaults
    private(set) var uid: String?
    @ObservationIgnored private var colors: [String: Int] = [:]
    @ObservationIgnored private var lookups: [String: Lookup] = [:]

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
    }

    func activate(_ uid: String) {
        guard self.uid != uid else { return }
        self.uid = uid
        lookups.removeAll()
        let saved = defaults.dictionary(forKey: "tagColors.v1.\(uid)") as? [String: Int] ?? [:]
        colors = saved.filter { TodoColors.tagPalette.indices.contains($0.value) }
    }

    private func lookup(_ tag: String) -> Lookup {
        if let cached = lookups[tag] { return cached }
        let key = TodoTagHelper.tagKey(tag)
        let result = Lookup(key: key, automatic: TodoTagHelper.colorIndex(for: tag), colorPath: \.colors[key])
        if lookups.count >= 512 { lookups.removeAll(keepingCapacity: true) }
        lookups[tag] = result
        return result
    }

    // Observe the account and just this tag, even when the tag has no override yet.
    private func selection(_ info: Lookup) -> Int? {
        guard uid != nil else { return nil }
        access(keyPath: info.colorPath)
        return colors[info.key]
    }

    func colorIndex(for tag: String) -> Int {
        let info = lookup(tag)
        return selection(info) ?? info.automatic
    }

    func selection(_ tag: String) -> Int? {
        selection(lookup(tag))
    }

    func set(_ index: Int?, for tag: String, owner: String?) {
        guard let uid, owner == uid else { return }
        if let index, !TodoColors.tagPalette.indices.contains(index) { return }
        let info = lookup(tag)
        guard colors[info.key] != index else { return }
        withMutation(keyPath: info.colorPath) { colors[info.key] = index }
        defaults.set(colors, forKey: "tagColors.v1.\(uid)")
    }
}

struct TagColorMenu: View {
    let tag: String
    private let preferences = TagColorPreferences.shared
    private let names = ["红色", "橙色", "黄色", "绿色", "蓝色", "紫色"]

    var body: some View {
        if TodoTagHelper.presets.contains(tag) {
            label
        } else {
            let owner = preferences.uid
            Menu {
                Picker("标签颜色", selection: Binding(
                    get: { preferences.selection(tag) },
                    set: { preferences.set($0, for: tag, owner: owner) }
                )) {
                    Text("自动").tag(nil as Int?)
                    ForEach(names.indices, id: \.self) { index in
                        Label {
                            Text(names[index])
                        } icon: {
                            Image(systemName: "circle.fill")
                                .symbolRenderingMode(.palette)
                                .foregroundStyle(TodoColors.tagPalette[index])
                        }
                        .tag(Optional(index))
                    }
                }
                .pickerStyle(.inline)
            } label: {
                label
            }
            #if os(macOS)
            // The borderless menu style drops the color dot from the custom label.
            .menuStyle(.button)
            #endif
            .menuIndicator(.hidden)
            .buttonStyle(.plain)
            .accessibilityLabel("设置标签 \(tag) 的颜色")
            .accessibilityValue(preferences.selection(tag).map { names[$0] } ?? "自动")
            .help("设置本机同名标签的颜色")
        }
    }

    private var label: some View {
        HStack(spacing: 5) {
            Circle().fill(TodoColors.tagAccentColor(for: tag)).frame(width: 8, height: 8)
            Text(tag.hasPrefix("#") ? tag : "#\(tag)")
                .font(.caption.weight(.medium))
                .lineLimit(1)
        }
        #if os(iOS)
        .frame(minHeight: 32)
        #endif
        .contentShape(Rectangle())
    }
}
