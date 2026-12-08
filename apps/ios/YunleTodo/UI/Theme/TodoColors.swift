import SwiftUI
import UIKit

nonisolated enum TodoColors {
    static let accent = adaptiveColor(
        light: 0x2563EB,
        dark: 0x60A5FA,
        highContrastLight: 0x1D4ED8,
        highContrastDark: 0x93C5FD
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

    private static func adaptiveColor(
        light: UInt32,
        dark: UInt32,
        highContrastLight: UInt32? = nil,
        highContrastDark: UInt32? = nil
    ) -> Color {
        Color(uiColor: UIColor { traits in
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
    }
}
