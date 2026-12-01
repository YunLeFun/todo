import SwiftUI

enum TodoColors {
    static let brandBlue = Color(red: 0x25 / 255.0, green: 0x63 / 255.0, blue: 0xEB / 255.0)
    static let brandBlueDark = Color(red: 0x60 / 255.0, green: 0xA5 / 255.0, blue: 0xFA / 255.0)
    static let overdueRed = Color(red: 0xDC / 255.0, green: 0x26 / 255.0, blue: 0x26 / 255.0)
    static let importantAmber = Color(red: 0xF5 / 255.0, green: 0x9E / 255.0, blue: 0x0B / 255.0)
    static let plannedPurple = Color(red: 0x7C / 255.0, green: 0x3A / 255.0, blue: 0xED / 255.0)
    static let inboxTeal = Color(red: 0x0D / 255.0, green: 0x94 / 255.0, blue: 0x88 / 255.0)
    static let todayGreen = Color(red: 0x16 / 255.0, green: 0xA3 / 255.0, blue: 0x4A / 255.0)

    static func accent(for colorScheme: ColorScheme) -> Color {
        colorScheme == .dark ? brandBlueDark : brandBlue
    }
}
