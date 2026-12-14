import SwiftUI
import YunleAccountUI
import YunleAuth
import YunleSupportUI

struct AccountSyncSheet: View {
    let authSnapshot: AuthSnapshot
    var sharedHint: YunleSharedAccountHint? = nil
    var onReloadSharedHint: (() -> Void)? = nil
    let snapshot: TodoUiSnapshot
    let syncState: SyncUiState
    let guestMigratableCount: Int
    let entitlements: TodoEntitlementsSnapshot?
    let isLoadingEntitlements: Bool
    let onStartLogin: (_ switchAccount: Bool) async -> Void
    let onUpgradeProfileScope: () async -> Void
    let onRefreshProfileIfNeeded: @MainActor @Sendable (_ force: Bool) async -> Void
    let onRefreshEntitlements: (_ force: Bool) async -> Void
    let onSyncNow: () async -> Void
    let onMigrateLocalData: () -> GuestMigrationOutcome
    var pendingGuestMigrationPrompt: GuestMigrationPrompt? = nil
    var onConfirmGuestMigration: (() -> GuestMigrationOutcome?)? = nil
    var onDismissGuestMigration: (() -> Void)? = nil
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
                    }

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

                SupportAppsSection(currentProductID: "todo") { url in
                    openURL(url)
                }

                SupportSocialSection(
                    openWebsite: { url in openURL(url) },
                    copyOfficialAccount: { UIPasteboard.general.string = $0 }
                )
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
                if entitlements == nil {
                    await onRefreshEntitlements(false)
                }
            }
            .alert(
                "导入本机离线数据？",
                isPresented: Binding(
                    get: { pendingGuestMigrationPrompt != nil },
                    set: { if !$0 { onDismissGuestMigration?() } }
                )
            ) {
                Button("合并并同步") {
                    TodoFeedbackEngine.shared.playLightTap()
                    if let outcome = onConfirmGuestMigration?(),
                       outcome.listsMigrated + outcome.tasksMigrated > 0
                    {
                        withAnimation(.snappy) {
                            migrationToast = "已迁移 \(outcome.listsMigrated) 个清单和 \(outcome.tasksMigrated) 条待办至云端队列"
                        }
                    }
                }
                Button("暂不导入", role: .cancel) {
                    onDismissGuestMigration?()
                }
            } message: {
                Text(pendingGuestMigrationPrompt?.alertMessage ?? "")
            }
        }
        .presentationDragIndicator(.visible)
    }

    @ViewBuilder
    private var profileSection: some View {
        Section {
            switch authSnapshot.status {
            case .guest:
                Group {
                    if let hint = sharedHint {
                        Button {
                            Task { await onStartLogin(false) }
                        } label: {
                            HStack(spacing: 14) {
                                YunleAccountAvatar(
                                    url: YunleAccountAvatar.validatedAvatarURL(hint.avatarURL),
                                    size: 54,
                                    isAuthenticated: false
                                )
                                VStack(alignment: .leading, spacing: 3) {
                                    Text("继续使用「\(hint.displayName)」")
                                        .font(.headline)
                                        .foregroundStyle(TodoColors.accent)
                                    Text("已在本机其他云乐坊应用中登录")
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

                        Button("使用其他账号登录") {
                            Task { await onStartLogin(true) }
                        }
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .disabled(authSnapshot.busy)
                    } else {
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
                    }
                }
                .onAppear { onReloadSharedHint?() }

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

                if let entitlements {
                    entitlementsSummaryView(entitlements)
                } else if isLoadingEntitlements {
                    HStack(spacing: 8) {
                        ProgressView()
                            .controlSize(.small)
                        Text("正在同步账号权益与云盘配额…")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    .padding(.vertical, 4)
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

    @ViewBuilder
    private func entitlementsSummaryView(_ entitlements: TodoEntitlementsSnapshot) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Text(tierBadgeLabel(entitlements))
                    .font(.caption.weight(.medium))
                    .foregroundStyle(tierBadgeForeground(entitlements))
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(tierBadgeBackground(entitlements), in: Capsule())

                Spacer()

                Button {
                    Task {
                        async let profileRefresh: Void = onRefreshProfileIfNeeded(true)
                        await onRefreshEntitlements(true)
                        await profileRefresh
                    }
                } label: {
                    if isLoadingEntitlements {
                        ProgressView()
                            .controlSize(.mini)
                    } else {
                        Label("刷新", systemImage: "arrow.clockwise")
                            .font(.caption)
                    }
                }
                .buttonStyle(.borderless)
                .disabled(isLoadingEntitlements)
            }

            if entitlements.attachments.enabled {
                if entitlements.attachments.quotaUnavailable || entitlements.attachments.quota == nil {
                    HStack {
                        Text("共享云盘")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        Spacer()
                        Text("云盘配额暂不可用")
                            .font(.caption)
                            .foregroundStyle(TodoColors.importantAmber)
                    }
                } else if let quota = entitlements.attachments.quota {
                    let occupied = max(Int64(0), quota.usedBytes + quota.reservedBytes)
                    let progress = quota.quotaBytes > 0 ? min(1.0, Double(occupied) / Double(quota.quotaBytes)) : 1.0
                    VStack(alignment: .leading, spacing: 4) {
                        HStack {
                            Text("共享云盘")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                            Spacer()
                            Text("\(Self.formatBytes(occupied)) / \(Self.formatBytes(quota.quotaBytes))")
                                .font(.caption)
                                .monospacedDigit()
                                .foregroundStyle(quota.isOverQuota ? TodoColors.overdueRed : .primary)
                        }
                        ProgressView(value: progress, total: 1.0)
                            .tint(quota.isOverQuota ? TodoColors.overdueRed : TodoColors.accent)
                    }
                }
            }

            if let maxTasks = entitlements.limits.maxTasks {
                let count = entitlements.usage.totalLiveTasks
                let nearLimit = count >= Int(Double(maxTasks) * 0.8)
                HStack {
                    Text("待办条数")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Spacer()
                    Text("\(count) / \(maxTasks)")
                        .font(.caption)
                        .monospacedDigit()
                        .foregroundStyle(nearLimit ? TodoColors.importantAmber : .secondary)
                }
            }
        }
        .padding(.vertical, 4)
    }

    private func tierBadgeLabel(_ entitlements: TodoEntitlementsSnapshot) -> String {
        switch entitlements.tier {
        case "member": return "云乐坊会员"
        case "self_hosted": return "自托管部署"
        default:
            return entitlements.membershipStatus == "unavailable" ? "普通版（权益校验不可用）" : "免费基础版"
        }
    }

    private func tierBadgeForeground(_ entitlements: TodoEntitlementsSnapshot) -> Color {
        switch entitlements.tier {
        case "member": return TodoColors.importantAmber
        case "self_hosted": return .secondary
        default:
            return entitlements.membershipStatus == "unavailable" ? TodoColors.importantAmber : TodoColors.accent
        }
    }

    private func tierBadgeBackground(_ entitlements: TodoEntitlementsSnapshot) -> Color {
        switch entitlements.tier {
        case "member": return TodoColors.importantAmber.opacity(0.14)
        case "self_hosted": return Color(.secondarySystemFill)
        default:
            return entitlements.membershipStatus == "unavailable"
                ? TodoColors.importantAmber.opacity(0.14)
                : TodoColors.accent.opacity(0.14)
        }
    }

    private static func formatBytes(_ bytes: Int64) -> String {
        let clamped = max(Int64(0), bytes)
        if clamped < 1024 {
            return "\(clamped) B"
        }
        let kb = Double(clamped) / 1024.0
        if kb < 1024 {
            return String(format: "%.0f KB", kb)
        }
        let mb = kb / 1024.0
        if mb < 1024 {
            return String(format: mb >= 100 ? "%.0f MB" : "%.1f MB", mb)
        }
        let gb = mb / 1024.0
        return String(format: "%.1f GB", gb)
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

    private static var allowsLoopbackAvatar: Bool {
        guard let host = URL(string: TodoConfig.authOrigin)?.host?.lowercased() else { return false }
        return host == "localhost" || host == "127.0.0.1" || host == "::1" || host == "[::1]" || host.hasSuffix(".localhost")
    }

    static func validatedAvatarURL(for authSnapshot: AuthSnapshot) -> URL? {
        guard authSnapshot.status != .guest else { return nil }
        return YunleAccountAvatar.validatedAvatarURL(authSnapshot.avatarUrl, allowLoopbackHTTP: allowsLoopbackAvatar)
    }

    static func avatarInitial(for authSnapshot: AuthSnapshot) -> String? {
        guard authSnapshot.status != .guest,
              let name = authSnapshot.displayName?.trimmingCharacters(in: .whitespacesAndNewlines),
              let first = name.first
        else {
            return nil
        }
        return String(first).uppercased()
    }

    var body: some View {
        YunleAccountAvatar(
            url: Self.validatedAvatarURL(for: authSnapshot),
            size: size,
            isAuthenticated: authSnapshot.status != .guest,
            fallbackSymbol: fallbackIcon,
            fallbackText: Self.avatarInitial(for: authSnapshot),
            fallbackColor: tint
        )
        .overlay(
            Circle()
                .strokeBorder(.separator.opacity(0.5), lineWidth: 0.5)
        )
    }
}
