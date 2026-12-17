import SwiftUI
import UIKit
import YunleSupportUI

struct AboutView: View {
    @Environment(\.openURL) private var openURL

    @State private var copiedOfficialAccountName: String?

    static var appVersionText: String? {
        let info = Bundle.main.infoDictionary
        let short = info?["CFBundleShortVersionString"] as? String
        let build = info?["CFBundleVersion"] as? String
        switch (short, build) {
        case let (s?, b?) where !s.isEmpty && !b.isEmpty:
            return "\(s) (\(b))"
        case let (s?, _) where !s.isEmpty:
            return s
        default:
            return nil
        }
    }

    var body: some View {
        List {
            Section("云待办") {
                if let appVersion = Self.appVersionText {
                    LabeledContent {
                        Text(appVersion)
                            .monospacedDigit()
                    } label: {
                        HStack(spacing: 12) {
                            SettingsIconBadge(
                                systemImage: "info.circle.fill",
                                color: Color(.systemGray)
                            )
                            Text("版本")
                        }
                    }
                }

                if !TodoConfig.webOrigin.isEmpty, let webUrl = URL(string: TodoConfig.webOrigin) {
                    Button {
                        openURL(webUrl)
                    } label: {
                        HStack(spacing: 12) {
                            SettingsIconBadge(
                                systemImage: "globe",
                                color: TodoColors.inboxTeal
                            )
                            VStack(alignment: .leading, spacing: 2) {
                                Text("访问网页版")
                                    .foregroundStyle(.primary)
                                Text(webUrl.host ?? TodoConfig.webOrigin)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                            Spacer()
                            SettingsExternalLinkTrailing()
                        }
                    }
                    .foregroundStyle(.primary)
                }

                if !TodoConfig.privacyPolicyUrl.isEmpty, let privacyUrl = URL(string: TodoConfig.privacyPolicyUrl) {
                    Button {
                        openURL(privacyUrl)
                    } label: {
                        HStack(spacing: 12) {
                            SettingsIconBadge(
                                systemImage: "hand.raised.fill",
                                color: TodoColors.accent
                            )
                            Text("隐私政策")
                                .foregroundStyle(.primary)
                            Spacer()
                            SettingsExternalLinkTrailing()
                        }
                    }
                    .foregroundStyle(.primary)
                }
            }

            SupportAppsSection(currentProductID: "todo") { url in
                openURL(url)
            }

            SupportSocialSection(
                openWebsite: { url in openURL(url) },
                copyOfficialAccount: { name in
                    UIPasteboard.general.string = name
                    TodoFeedbackEngine.shared.playLightTap()
                    withAnimation(.snappy) {
                        copiedOfficialAccountName = name
                    }
                }
            )

            if let copiedOfficialAccountName {
                Section {
                    SettingsSectionNoticeRow(
                        systemImage: "checkmark.circle.fill",
                        text: "已复制「\(copiedOfficialAccountName)」，可在微信中搜索关注。",
                        color: TodoColors.todayGreen
                    )
                }
            }
        }
        .listStyle(.insetGrouped)
        .listSectionSpacing(.compact)
        .navigationTitle("关于")
        .navigationBarTitleDisplayMode(.inline)
    }
}
