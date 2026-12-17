import Foundation

enum AccountSyncFormatting {
    static func formattedLastSync(_ lastSyncedAt: Int64?) -> String {
        guard let ms = lastSyncedAt else { return "尚未同步" }
        let date = Date(timeIntervalSince1970: TimeInterval(ms) / 1000.0)
        let formatter = RelativeDateTimeFormatter()
        formatter.locale = Locale(identifier: "zh_CN")
        formatter.unitsStyle = .short
        return formatter.localizedString(for: date, relativeTo: Date())
    }
}
