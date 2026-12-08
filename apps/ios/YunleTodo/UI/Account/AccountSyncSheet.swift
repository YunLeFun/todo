import SwiftUI
import YunleAuth

struct AccountSyncSheet: View {
    let authSnapshot: AuthSnapshot
    let snapshot: TodoUiSnapshot
    let syncState: SyncUiState
    let guestMigratableCount: Int
    let onStartLogin: (_ switchAccount: Bool) async -> Void
    let onUpgradeProfileScope: () async -> Void
    let onRefreshProfileIfNeeded: (_ force: Bool) async -> Void
    let onSyncNow: () async -> Void
    let onMigrateLocalData: () -> GuestMigrationOutcome
    let onExportBackupJson: () -> String
    let onImportBackupJson: (_ rawJson: String, _ expectedUid: String, _ expectedSessionId: String?) throws -> BackupImportOutcome
    let accountClient: YunleAccountClient
    let onAccountDeletionSubmitted: () -> Void
    let onSignOut: () -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL

    @State private var migrationToast: String?
    @AppStorage(TodoFeedbackPreferences.soundEnabledKey) private var completionSoundEnabled: Bool = true
    @AppStorage(TodoFeedbackPreferences.hapticsEnabledKey) private var completionHapticsEnabled: Bool = true

    var body: some View {
        NavigationStack {
            List {
                profileSection

                Section("云同步与数据") {
                    if authSnapshot.status == .authenticated {
                        Button {
                            Task { await onSyncNow() }
                        } label: {
                            HStack(spacing: 12) {
                                SettingsIconBadge(
                                    systemImage: "icloud.fill",
                                    color: TodoColors.accent
                                )
                                VStack(alignment: .leading, spacing: 2) {
                                    Text("云端同步")
                                        .foregroundStyle(.primary)
                                    Text(syncStatusSubtitle)
                                        .font(.caption)
                                        .foregroundStyle(syncStatusSubtitleColor)
                                }
                                Spacer()
                                if syncState.isSyncing {
                                    ProgressView()
                                        .controlSize(.small)
                                } else {
                                    Text("立即同步")
                                        .font(.subheadline)
                                        .foregroundStyle(TodoColors.accent)
                                }
                            }
                        }
                        .disabled(syncState.isSyncing)
                        .accessibilityLabel("立即云端同步")

                        if let syncError = syncState.lastError, !syncError.isEmpty {
                            SettingsSectionNoticeRow(
                                systemImage: "exclamationmark.circle.fill",
                                text: syncError,
                                color: TodoColors.overdueRed
                            )
                        }

                        if guestMigratableCount > 0 {
                            Button {
                                TodoFeedbackEngine.shared.playLightTap()
                                let outcome = onMigrateLocalData()
                                withAnimation(.snappy) {
                                    migrationToast = "已迁移 \(outcome.listsMigrated) 个清单和 \(outcome.tasksMigrated) 条待办至云端队列"
                                }
                            } label: {
                                HStack(spacing: 12) {
                                    SettingsIconBadge(
                                        systemImage: "tray.and.arrow.down.fill",
                                        color: TodoColors.todayGreen
                                    )
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text("导入本机离线数据")
                                            .foregroundStyle(.primary)
                                        Text("检测到 \(guestMigratableCount) 项未迁移记录，自动去重")
                                            .font(.caption)
                                            .foregroundStyle(.secondary)
                                    }
                                    Spacer()
                                    Text("导入")
                                        .font(.subheadline)
                                        .foregroundStyle(TodoColors.accent)
                                }
                            }
                        }

                        if let migrationToast {
                            SettingsSectionNoticeRow(
                                systemImage: "checkmark.circle.fill",
                                text: migrationToast,
                                color: TodoColors.todayGreen
                            )
                        }
                    }

                    NavigationLink {
                        DataBackupView(
                            authSnapshot: authSnapshot,
                            snapshot: snapshot,
                            onExportBackupJson: onExportBackupJson,
                            onImportBackupJson: onImportBackupJson
                        )
                    } label: {
                        HStack(spacing: 12) {
                            SettingsIconBadge(
                                systemImage: "externaldrive.fill",
                                color: TodoColors.inboxTeal
                            )
                            Text("备份与导入")
                        }
                    }

                    if !TodoConfig.webOrigin.isEmpty, let webUrl = URL(string: TodoConfig.webOrigin) {
                        Button {
                            openURL(webUrl)
                        } label: {
                            HStack(spacing: 12) {
                                SettingsIconBadge(
                                    systemImage: "rectangle.inset.filled",
                                    color: TodoColors.plannedPurple
                                )
                                VStack(alignment: .leading, spacing: 2) {
                                    Text("Dot. 墨水屏")
                                        .foregroundStyle(.primary)
                                    Text("在网页版绑定后自动同步待办")
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                }
                                Spacer()
                                SettingsExternalLinkTrailing()
                            }
                        }
                    }
                }

                Section {
                    Toggle(isOn: $completionSoundEnabled) {
                        HStack(spacing: 12) {
                            SettingsIconBadge(
                                systemImage: "speaker.wave.2.fill",
                                color: .pink
                            )
                            Text("完成音效")
                        }
                    }
                    .tint(TodoColors.accent)
                    .onChange(of: completionSoundEnabled) { _, newValue in
                        if newValue {
                            TodoFeedbackEngine.shared.playCompletionSoundPreview()
                        }
                    }

                    Toggle(isOn: $completionHapticsEnabled) {
                        HStack(spacing: 12) {
                            SettingsIconBadge(
                                systemImage: "iphone.radiowaves.left.and.right",
                                color: TodoColors.importantAmber
                            )
                            Text("触感反馈")
                        }
                    }
                    .tint(TodoColors.accent)
                    .onChange(of: completionHapticsEnabled) { _, newValue in
                        if newValue {
                            TodoFeedbackEngine.shared.playHapticPreview()
                        }
                    }
                } header: {
                    Text("声音与触感")
                } footer: {
                    Text("完成音效遵循设备静音键设置，并会与正在播放的音乐或播客自然混音。")
                }

                Section("关于") {
                    Button {
                        if let url = URL(string: TodoConfig.privacyPolicyUrl) {
                            openURL(url)
                        }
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

                    if let appVersion = appVersionText {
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
                }
            }
            .listStyle(.insetGrouped)
            .listSectionSpacing(.compact)
            .navigationTitle("设置")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("完成") { dismiss() }
                        .fontWeight(.semibold)
                }
            }
            .onChange(of: snapshot.activeUid) { _, _ in
                migrationToast = nil
            }
            .task(id: "\(authSnapshot.status.rawValue)|\(authSnapshot.uid ?? "")|\(authSnapshot.sessionId ?? "")") {
                guard authSnapshot.status == .authenticated else { return }
                let hasFriendlyName = !(authSnapshot.displayName?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
                if !hasFriendlyName || authSnapshot.profileScopeGranted == nil {
                    await onRefreshProfileIfNeeded(!hasFriendlyName && authSnapshot.profileScopeGranted != false)
                }
            }
        }
        .presentationDragIndicator(.visible)
    }

    @ViewBuilder
    private var profileSection: some View {
        Section {
            switch authSnapshot.status {
            case .guest:
                Button {
                    Task { await onStartLogin(false) }
                } label: {
                    HStack(spacing: 14) {
                        AccountAvatarView(
                            authSnapshot: authSnapshot,
                            tint: TodoColors.accent,
                            fallbackIcon: "person.crop.circle.fill",
                            size: 54
                        )
                        VStack(alignment: .leading, spacing: 3) {
                            Text("登录云乐坊账号")
                                .font(.headline)
                                .foregroundStyle(TodoColors.accent)
                            Text("开启 Web、Android 与 iOS 多端增量同步")
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                        }
                        Spacer()
                        if authSnapshot.busy {
                            ProgressView()
                                .controlSize(.small)
                        } else {
                            Image(systemName: "chevron.right")
                                .font(.footnote.weight(.semibold))
                                .foregroundStyle(.tertiary)
                        }
                    }
                    .padding(.vertical, 4)
                    .contentShape(Rectangle())
                }
                .disabled(authSnapshot.busy)

            case .authenticated:
                NavigationLink {
                    accountDetailDestination
                } label: {
                    HStack(spacing: 14) {
                        AccountAvatarView(
                            authSnapshot: authSnapshot,
                            tint: TodoColors.accent,
                            fallbackIcon: "checkmark.icloud.fill",
                            size: 54
                        )
                        VStack(alignment: .leading, spacing: 3) {
                            Text(profileDisplayName)
                                .font(.title3.weight(.semibold))
                                .foregroundStyle(.primary)
                                .lineLimit(1)
                            Text(
                                authSnapshot.needsProfileScopeUpgrade
                                    ? "建议升级授权以同步头像与昵称"
                                    : "云乐坊账号 · 账号管理与切换"
                            )
                            .font(.footnote)
                            .foregroundStyle(
                                authSnapshot.needsProfileScopeUpgrade
                                    ? TodoColors.importantAmber
                                    : .secondary
                            )
                            .lineLimit(1)
                        }
                    }
                    .padding(.vertical, 4)
                }
                .accessibilityIdentifier("account_profile_card")

                if authSnapshot.needsProfileScopeUpgrade {
                    Button {
                        Task { await onUpgradeProfileScope() }
                    } label: {
                        HStack(spacing: 12) {
                            SettingsIconBadge(
                                systemImage: "person.crop.circle.badge.plus",
                                color: TodoColors.importantAmber
                            )
                            Text("同步昵称与头像")
                                .foregroundStyle(.primary)
                            Spacer()
                            if authSnapshot.busy {
                                ProgressView()
                                    .controlSize(.small)
                            }
                        }
                    }
                    .disabled(authSnapshot.busy)
                }

            case .reauthRequired:
                NavigationLink {
                    accountDetailDestination
                } label: {
                    HStack(spacing: 14) {
                        AccountAvatarView(
                            authSnapshot: authSnapshot,
                            tint: TodoColors.overdueRed,
                            fallbackIcon: "exclamationmark.icloud.fill",
                            size: 54
                        )
                        VStack(alignment: .leading, spacing: 3) {
                            Text(profileDisplayName)
                                .font(.title3.weight(.semibold))
                                .foregroundStyle(.primary)
                                .lineLimit(1)
                            Text("登录已过期，本地改动已安全保留")
                                .font(.footnote)
                                .foregroundStyle(TodoColors.overdueRed)
                                .lineLimit(1)
                        }
                    }
                    .padding(.vertical, 4)
                }
                .accessibilityIdentifier("account_profile_card")

                Button {
                    Task { await onStartLogin(false) }
                } label: {
                    HStack(spacing: 12) {
                        SettingsIconBadge(
                            systemImage: "arrow.clockwise.icloud.fill",
                            color: TodoColors.overdueRed
                        )
                        Text("重新授权恢复同步")
                            .foregroundStyle(.primary)
                        Spacer()
                        if authSnapshot.busy {
                            ProgressView()
                                .controlSize(.small)
                        }
                    }
                }
                .disabled(authSnapshot.busy)
            }

            if let authError = authSnapshot.errorMessage, !authError.isEmpty {
                SettingsSectionNoticeRow(
                    systemImage: "exclamationmark.triangle.fill",
                    text: authError,
                    color: TodoColors.overdueRed
                )
            }
        }
    }

    private var accountDetailDestination: some View {
        AccountDetailView(
            authSnapshot: authSnapshot,
            snapshot: snapshot,
            syncState: syncState,
            accountClient: accountClient,
            onStartLogin: onStartLogin,
            onUpgradeProfileScope: onUpgradeProfileScope,
            onAccountDeletionSubmitted: onAccountDeletionSubmitted,
            onSignOut: onSignOut
        )
    }

    private var profileDisplayName: String {
        if let name = authSnapshot.displayName?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty {
            return name
        }
        return "云乐坊账号"
    }

    private var syncStatusSubtitle: String {
        if syncState.isSyncing {
            return "正在同步云端数据…"
        }
        let formattedLastSync = AccountSyncFormatting.formattedLastSync(snapshot.lastSyncedAt)
        if snapshot.pendingMutationCount > 0 {
            return "待同步 \(snapshot.pendingMutationCount) 项 · 上次同步 \(formattedLastSync)"
        }
        return "上次同步：\(formattedLastSync)"
    }

    private var syncStatusSubtitleColor: Color {
        if !syncState.isSyncing && snapshot.pendingMutationCount > 0 {
            return TodoColors.importantAmber
        }
        return .secondary
    }

    private var appVersionText: String? {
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
}

struct AccountAvatarView: View {
    let authSnapshot: AuthSnapshot
    let tint: Color
    let fallbackIcon: String
    var size: CGFloat = 38

    private static func isLoopbackHost(_ host: String) -> Bool {
        let lower = host.lowercased()
        return lower == "localhost" || lower == "127.0.0.1" || lower == "::1" || lower == "[::1]" || lower.hasSuffix(".localhost")
    }

    private var validAvatarURL: URL? {
        guard authSnapshot.status != .guest,
              let raw = authSnapshot.avatarUrl?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty,
              raw.count <= 512,
              let components = URLComponents(string: raw),
              components.user == nil,
              components.password == nil,
              let scheme = components.scheme?.lowercased(),
              let host = components.host?.lowercased(),
              !host.isEmpty
        else {
            return nil
        }
        if scheme == "https" {
            return components.url
        }
        if scheme == "http",
           let authHost = URL(string: TodoConfig.authOrigin)?.host,
           Self.isLoopbackHost(authHost),
           Self.isLoopbackHost(host)
        {
            return components.url
        }
        return nil
    }

    private var avatarInitial: String? {
        guard authSnapshot.status != .guest,
              let name = authSnapshot.displayName?.trimmingCharacters(in: .whitespacesAndNewlines),
              let first = name.first
        else {
            return nil
        }
        return String(first).uppercased()
    }

    var body: some View {
        ZStack {
            Circle()
                .fill(tint.opacity(0.14))
                .frame(width: size, height: size)

            if let url = validAvatarURL {
                AsyncImage(url: url) { phase in
                    switch phase {
                    case .success(let image):
                        image
                            .resizable()
                            .scaledToFill()
                    default:
                        fallbackContent
                    }
                }
                .frame(width: size, height: size)
                .clipShape(Circle())
            } else {
                fallbackContent
            }
        }
        .overlay(
            Circle()
                .strokeBorder(.separator.opacity(0.5), lineWidth: 0.5)
        )
        .frame(width: size, height: size)
    }

    @ViewBuilder
    private var fallbackContent: some View {
        if let initial = avatarInitial {
            Text(initial)
                .font(.system(size: size * 0.42, weight: .semibold))
                .foregroundStyle(tint)
        } else {
            Image(systemName: fallbackIcon)
                .font(.system(size: size * 0.44, weight: .medium))
                .foregroundStyle(tint)
        }
    }
}
