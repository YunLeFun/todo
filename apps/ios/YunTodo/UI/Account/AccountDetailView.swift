import SwiftUI
import UIKit
import YunleAccountUI
import YunleAuth
import YunleSupportUI

struct AccountDetailView: View {
    let authSnapshot: AuthSnapshot
    let snapshot: TodoUiSnapshot
    let syncState: SyncUiState
    let accountClient: YunleAccountClient
    let onStartLogin: (_ switchAccount: Bool) async -> Void
    let onUpgradeProfileScope: () async -> Void
    let onAccountDeletionSubmitted: () -> Void
    let onSignOut: () -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL

    @State private var pendingSignOutTarget: (uid: String?, sessionId: String?)?
    @State private var isAccountDeletionPresented = false
    @State private var didCopyUid = false
    @State private var copyResetTask: Task<Void, Never>?

    var body: some View {
        List {
            Section {
                YunleAccountHeaderView(
                    displayName: displayName,
                    subtitle: statusSubtitle,
                    subtitleColor: authSnapshot.status == .reauthRequired ? TodoColors.overdueRed : .secondary,
                    avatarURL: AccountAvatarView.validatedAvatarURL(for: authSnapshot),
                    avatarSize: 76,
                    isBusy: authSnapshot.busy,
                    fallbackSymbol: statusIcon,
                    fallbackText: AccountAvatarView.avatarInitial(for: authSnapshot),
                    fallbackColor: statusColor
                ) {
                    if let uid = authSnapshot.uid, !uid.isEmpty {
                        Button {
                            copyUid(uid)
                        } label: {
                            HStack(spacing: 5) {
                                Text(didCopyUid ? "已复制 UID" : "UID：\(uid)")
                                    .font(.caption.monospacedDigit())
                                Image(systemName: didCopyUid ? "checkmark" : "doc.on.doc")
                                    .font(.caption2)
                            }
                            .foregroundStyle(didCopyUid ? TodoColors.todayGreen : .secondary)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(.secondary.opacity(0.12), in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("复制用户 UID")
                    }
                }
            }
            .listRowBackground(Color.clear)
            .listRowInsets(EdgeInsets(top: 8, leading: 16, bottom: 4, trailing: 16))

            Section("同步与授权") {
                if authSnapshot.status == .reauthRequired {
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
                    .foregroundStyle(.primary)
                    .disabled(authSnapshot.busy)
                }

                if authSnapshot.needsProfileScopeUpgrade {
                    Button {
                        Task { await onUpgradeProfileScope() }
                    } label: {
                        HStack(spacing: 12) {
                            SettingsIconBadge(
                                systemImage: "person.crop.circle.badge.plus",
                                color: TodoColors.importantAmber
                            )
                            Text("同步昵称与头像（升级授权）")
                                .foregroundStyle(.primary)
                            Spacer()
                            if authSnapshot.busy {
                                ProgressView()
                                    .controlSize(.small)
                            }
                        }
                    }
                    .foregroundStyle(.primary)
                    .disabled(authSnapshot.busy)
                }

                if authSnapshot.status == .authenticated {
                    LabeledContent {
                        Text(syncStatusText)
                            .monospacedDigit()
                    } label: {
                        HStack(spacing: 12) {
                            SettingsIconBadge(
                                systemImage: "checkmark.icloud.fill",
                                color: TodoColors.todayGreen
                            )
                            Text("同步状态")
                        }
                    }

                    LabeledContent {
                        Text(AccountSyncFormatting.formattedLastSync(snapshot.lastSyncedAt))
                    } label: {
                        HStack(spacing: 12) {
                            SettingsIconBadge(
                                systemImage: "clock.fill",
                                color: Color(.systemGray)
                            )
                            Text("上次同步")
                        }
                    }
                }

                if let authError = authSnapshot.errorMessage, !authError.isEmpty {
                    SettingsSectionNoticeRow(
                        systemImage: "exclamationmark.triangle.fill",
                        text: authError,
                        color: TodoColors.overdueRed
                    )
                }
            }

            Section("账号管理") {
                Button {
                    Task { await onStartLogin(true) }
                } label: {
                    HStack(spacing: 12) {
                        SettingsIconBadge(systemImage: "person.2.fill", color: TodoColors.accent)
                        Text("切换账号")
                            .foregroundStyle(.primary)
                    }
                }
                .disabled(authSnapshot.busy)
                .foregroundStyle(.primary)

                Button {
                    if let url = URL(string: TodoConfig.accountManagementUrl) {
                        openURL(url)
                    }
                } label: {
                    HStack(spacing: 12) {
                        SettingsIconBadge(
                            systemImage: "person.crop.circle.badge.checkmark",
                            color: TodoColors.inboxTeal
                        )
                        Text("管理账号与安全设置")
                            .foregroundStyle(.primary)
                        Spacer()
                        SettingsExternalLinkTrailing()
                    }
                }
                .foregroundStyle(.primary)

                if let uid = authSnapshot.uid, !uid.isEmpty {
                    Button {
                        isAccountDeletionPresented = true
                    } label: {
                        HStack(spacing: 12) {
                            SettingsIconBadge(
                                systemImage: "person.crop.circle.badge.xmark",
                                color: TodoColors.overdueRed
                            )
                            VStack(alignment: .leading, spacing: 2) {
                                Text("注销账号")
                                    .foregroundStyle(TodoColors.overdueRed)
                                Text(SyncServer.active == nil ? "永久注销整个云乐坊统一账号（30 天冷静期）" : "注销当前自建服务的账号")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                            Spacer()
                            Image(systemName: "chevron.right")
                                .font(.footnote.weight(.semibold))
                                .foregroundStyle(.tertiary)
                        }
                    }
                    .foregroundStyle(.primary)
                    .disabled(authSnapshot.busy)
                }
            }

            Section {
                Button(role: .destructive) {
                    pendingSignOutTarget = (uid: authSnapshot.uid, sessionId: authSnapshot.sessionId)
                } label: {
                    Text("退出登录")
                        .frame(maxWidth: .infinity)
                }
                .disabled(authSnapshot.busy)
            } footer: {
                Text("退出登录后将切换回本地离线模式，本机离线数据与未同步变更仍会安全保留。")
            }
        }
        .listStyle(.insetGrouped)
        .listSectionSpacing(.compact)
        .navigationTitle(SyncServer.active == nil ? "云乐坊账号" : "自建账号")
        .navigationBarTitleDisplayMode(.inline)
        .alert(
            "退出当前账号？",
            isPresented: Binding(
                get: { pendingSignOutTarget != nil },
                set: { if !$0 { pendingSignOutTarget = nil } }
            )
        ) {
            Button("退出登录", role: .destructive) {
                let target = pendingSignOutTarget
                pendingSignOutTarget = nil
                guard let target,
                      authSnapshot.uid == target.uid,
                      authSnapshot.sessionId == target.sessionId
                else {
                    return
                }
                onSignOut()
            }
            Button("取消", role: .cancel) {
                pendingSignOutTarget = nil
            }
        } message: {
            if snapshot.pendingMutationCount > 0 {
                Text("当前有 \(snapshot.pendingMutationCount) 项变更尚未同步到云端，退出后它们仍会安全保留在本机该账号分区中，下次登录同一账号会自动继续同步。")
            } else {
                Text("退出登录后将切换回本地离线模式，本机离线数据仍会安全保留。")
            }
        }
        .onChange(of: authSnapshot.uid) { _, _ in
            pendingSignOutTarget = nil
        }
        .onChange(of: authSnapshot.sessionId) { _, _ in
            pendingSignOutTarget = nil
        }
        .onChange(of: authSnapshot.status) { _, newStatus in
            if newStatus == .guest {
                isAccountDeletionPresented = false
                dismiss()
            }
        }
        .sheet(isPresented: $isAccountDeletionPresented) {
            if let uid = authSnapshot.uid, !uid.isEmpty {
                NavigationStack {
                    YunleAccountDeletionView(
                        client: accountClient,
                        configuration: YunleAccountDeletionConfiguration(
                            appName: "云待办",
                            currentUID: uid,
                            displayName: authSnapshot.displayName,
                            localDataNote: "本机已保存的离线待办与未同步记录不会被自动删除，退出登录后仍安全保留在本机。"
                        ),
                        onSignOutInstead: {
                            isAccountDeletionPresented = false
                            pendingSignOutTarget = (uid: authSnapshot.uid, sessionId: authSnapshot.sessionId)
                        },
                        onDeletionSubmitted: { _ in
                            onAccountDeletionSubmitted()
                        }
                    )
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button("取消") {
                                isAccountDeletionPresented = false
                            }
                        }
                    }
                }
            }
        }
        .onDisappear {
            copyResetTask?.cancel()
        }
    }

    private var displayName: String {
        if let name = authSnapshot.displayName?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty {
            return name
        }
        return SyncServer.active == nil ? "云乐坊账号" : "自建账号"
    }

    private var statusSubtitle: String {
        switch authSnapshot.status {
        case .reauthRequired:
            return TodoAuthErrorLocalization.reauthAccountDetailSubtitle()
        case .authenticated, .guest:
            return SyncServer.active == nil ? "云乐坊账号" : "自建账号"
        }
    }

    private var statusIcon: String {
        switch authSnapshot.status {
        case .authenticated: return "checkmark.icloud.fill"
        case .reauthRequired: return "exclamationmark.icloud.fill"
        case .guest: return "icloud.slash"
        }
    }

    private var statusColor: Color {
        switch authSnapshot.status {
        case .authenticated: return TodoColors.accent
        case .reauthRequired: return TodoColors.overdueRed
        case .guest: return .secondary
        }
    }

    private var syncStatusText: String {
        if syncState.isSyncing {
            return "同步中…"
        }
        if snapshot.pendingMutationCount > 0 {
            return "待同步 \(snapshot.pendingMutationCount) 项"
        }
        return "已同步"
    }

    private func copyUid(_ uid: String) {
        UIPasteboard.general.string = uid
        TodoFeedbackEngine.shared.playLightTap()
        copyResetTask?.cancel()
        withAnimation(.snappy) {
            didCopyUid = true
        }
        copyResetTask = Task { @MainActor in
            try? await Task.sleep(for: .seconds(1.8))
            guard !Task.isCancelled else { return }
            withAnimation(.snappy) {
                didCopyUid = false
            }
        }
    }
}
