import SwiftUI
import UniformTypeIdentifiers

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
    let onSignOut: () -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL

    @State private var migrationToast: String?
    @State private var exportedFileURL: URL?
    @State private var exportErrorMessage: String?
    @State private var isBackupImporterPresented = false
    @State private var importFeedbackMessage: String?
    @State private var importFeedbackIsError = false
    @State private var pendingImportTarget: (uid: String, sessionId: String?)?
    @State private var pendingSignOutTarget: (uid: String?, sessionId: String?)?
    @AppStorage(TodoFeedbackPreferences.soundEnabledKey) private var completionSoundEnabled: Bool = true
    @AppStorage(TodoFeedbackPreferences.hapticsEnabledKey) private var completionHapticsEnabled: Bool = true

    var body: some View {
        NavigationStack {
            List {
                Section("账号状态") {
                    HStack(spacing: 12) {
                        AccountAvatarView(
                            authSnapshot: authSnapshot,
                            tint: statusColor,
                            fallbackIcon: statusIcon,
                            size: 42
                        )
                        VStack(alignment: .leading, spacing: 3) {
                            Text(statusTitle)
                                .font(.headline)
                            Text(statusDescription)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                    .padding(.vertical, 4)

                    if let authError = authSnapshot.errorMessage, !authError.isEmpty {
                        Text(authError)
                            .font(.caption)
                            .foregroundStyle(TodoColors.overdueRed)
                    }

                    switch authSnapshot.status {
                    case .guest:
                        Button {
                            Task { await onStartLogin(false) }
                        } label: {
                            Label("登录云乐坊账号", systemImage: "person.badge.key.fill")
                        }
                        .disabled(authSnapshot.busy)

                    case .authenticated:
                        if authSnapshot.needsProfileScopeUpgrade {
                            Button {
                                Task { await onUpgradeProfileScope() }
                            } label: {
                                Label("同步昵称与头像（升级授权）", systemImage: "person.crop.circle.badge.plus")
                                    .foregroundStyle(TodoColors.accent)
                            }
                            .disabled(authSnapshot.busy)
                        }

                        Button {
                            Task { await onSyncNow() }
                        } label: {
                            HStack {
                                Label("立即云端同步", systemImage: "arrow.triangle.2.circlepath")
                                Spacer()
                                if syncState.isSyncing {
                                    ProgressView()
                                        .controlSize(.small)
                                }
                            }
                        }
                        .disabled(syncState.isSyncing)

                        Button {
                            Task { await onStartLogin(true) }
                        } label: {
                            Label("切换账号", systemImage: "person.2")
                        }
                        .disabled(authSnapshot.busy)

                        Button {
                            if let url = URL(string: TodoConfig.accountManagementUrl) {
                                openURL(url)
                            }
                        } label: {
                            HStack {
                                Label("账号管理与注销", systemImage: "person.crop.circle.badge.checkmark")
                                    .foregroundStyle(.primary)
                                Spacer()
                                Image(systemName: "arrow.up.right.square")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }

                        Button("退出登录（保留本机离线数据）", role: .destructive) {
                            pendingSignOutTarget = (uid: authSnapshot.uid, sessionId: authSnapshot.sessionId)
                        }
                        .disabled(authSnapshot.busy)

                    case .reauthRequired:
                        Button {
                            Task { await onStartLogin(false) }
                        } label: {
                            Label("重新授权恢复同步", systemImage: "arrow.clockwise.icloud")
                        }
                        .disabled(authSnapshot.busy)
                        Button("切换账号") {
                            Task { await onStartLogin(true) }
                        }
                        .disabled(authSnapshot.busy)
                        Button("退出登录", role: .destructive) {
                            pendingSignOutTarget = (uid: authSnapshot.uid, sessionId: authSnapshot.sessionId)
                        }
                        .disabled(authSnapshot.busy)
                    }
                }

                if authSnapshot.status == .authenticated && guestMigratableCount > 0 {
                    Section {
                        Button {
                            TodoFeedbackEngine.shared.playLightTap()
                            let outcome = onMigrateLocalData()
                            withAnimation(.snappy) {
                                migrationToast = "已迁移 \(outcome.listsMigrated) 个清单和 \(outcome.tasksMigrated) 条待办至云端队列"
                            }
                        } label: {
                            Label("导入本机离线数据（\(guestMigratableCount) 项）", systemImage: "square.and.arrow.down.on.square")
                        }
                    } header: {
                        Text("离线数据迁移")
                    } footer: {
                        Text("检测到本机离线模式下有 \(guestMigratableCount) 项未迁移数据（清单或待办），可一键导入当前云乐坊账号（支持幂等去重）。")
                    }
                }

                if let migrationToast {
                    Section {
                        Text(migrationToast)
                            .font(.caption)
                            .foregroundStyle(TodoColors.todayGreen)
                    }
                }

                if !TodoConfig.webOrigin.isEmpty, let webUrl = URL(string: TodoConfig.webOrigin) {
                    Section {
                        Button {
                            openURL(webUrl)
                        } label: {
                            HStack {
                                Label("从微软 To Do 一键导入（网页版）", systemImage: "arrow.down.doc")
                                    .foregroundStyle(.primary)
                                Spacer()
                                Image(systemName: "arrow.up.right.square")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }

                        Button {
                            openURL(webUrl)
                        } label: {
                            HStack {
                                Label("Dot. 墨水屏外部集成（网页版）", systemImage: "rectangle.inset.filled")
                                    .foregroundStyle(.primary)
                                Spacer()
                                Image(systemName: "arrow.up.right.square")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }
                    } header: {
                        Text("网页版扩展工具")
                    } footer: {
                        Text("在网页版「外部集成（墨水屏）」绑定设备后，手机端变更待办将自动异步推送至 Dot. 墨水屏。")
                    }
                }

                Section {
                    Toggle(isOn: $completionSoundEnabled) {
                        Label("完成音效", systemImage: "speaker.wave.2")
                    }
                    .tint(TodoColors.accent)
                    .onChange(of: completionSoundEnabled) { _, newValue in
                        if newValue {
                            TodoFeedbackEngine.shared.playCompletionSoundPreview()
                        }
                    }

                    Toggle(isOn: $completionHapticsEnabled) {
                        Label("触感反馈", systemImage: "iphone.radiowaves.left.and.right")
                    }
                    .tint(TodoColors.accent)
                    .onChange(of: completionHapticsEnabled) { _, newValue in
                        if newValue {
                            TodoFeedbackEngine.shared.playHapticPreview()
                        }
                    }
                } header: {
                    Text("交互反馈")
                } footer: {
                    Text("完成音效遵循设备静音键设置，并会与正在播放的音乐或播客自然混音。")
                }

                Section("同步与备份") {
                    LabeledContent("待发送变更") {
                        Text("\(snapshot.pendingMutationCount) 项")
                            .monospacedDigit()
                    }
                    LabeledContent("上次同步", value: formattedLastSync)
                    if let url = exportedFileURL {
                        ShareLink(item: url) {
                            Label("分享 / 保存备份 JSON", systemImage: "square.and.arrow.up")
                        }
                    } else {
                        Button {
                            prepareBackupFile()
                        } label: {
                            Label("导出当前分区 JSON 备份", systemImage: "doc.badge.arrow.up")
                        }
                    }
                    Button {
                        pendingImportTarget = (uid: snapshot.activeUid, sessionId: authSnapshot.sessionId)
                        isBackupImporterPresented = true
                    } label: {
                        Label("导入 JSON 备份恢复", systemImage: "square.and.arrow.down")
                    }
                    if let importFeedbackMessage {
                        Text(importFeedbackMessage)
                            .font(.caption)
                            .foregroundStyle(importFeedbackIsError ? TodoColors.overdueRed : TodoColors.todayGreen)
                    }
                    if let exportErrorMessage {
                        Text(exportErrorMessage)
                            .font(.caption)
                            .foregroundStyle(TodoColors.overdueRed)
                    }
                }

                Section("隐私与关于") {
                    Button {
                        if let url = URL(string: TodoConfig.privacyPolicyUrl) {
                            openURL(url)
                        }
                    } label: {
                        HStack {
                            Label("隐私政策", systemImage: "hand.raised")
                                .foregroundStyle(.primary)
                            Spacer()
                            Image(systemName: "arrow.up.right.square")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }

                    if let appVersion = appVersionText {
                        LabeledContent("版本", value: appVersion)
                    }
                }
            }
            .listStyle(.insetGrouped)
            .navigationTitle("账号与云同步")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("完成") { dismiss() }
                        .fontWeight(.semibold)
                }
            }
            .confirmationDialog(
                "退出当前账号？",
                isPresented: Binding(
                    get: { pendingSignOutTarget != nil },
                    set: { if !$0 { pendingSignOutTarget = nil } }
                ),
                titleVisibility: .visible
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
                    clearPreparedBackup()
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
            .onChange(of: snapshot.activeUid) { _, _ in
                clearPreparedBackup()
                migrationToast = nil
                importFeedbackMessage = nil
                pendingSignOutTarget = nil
            }
            .onChange(of: authSnapshot.uid) { _, _ in
                clearPreparedBackup()
                pendingSignOutTarget = nil
            }
            .onChange(of: authSnapshot.sessionId) { _, _ in
                pendingSignOutTarget = nil
            }
            .onDisappear {
                clearPreparedBackup()
            }
            .fileImporter(
                isPresented: $isBackupImporterPresented,
                allowedContentTypes: [.json],
                allowsMultipleSelection: false
            ) { result in
                handleBackupImportResult(result)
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

    private var statusTitle: String {
        switch authSnapshot.status {
        case .authenticated:
            if let name = authSnapshot.displayName, !name.isEmpty {
                return name
            }
            return "已连接云乐坊"
        case .reauthRequired:
            if let name = authSnapshot.displayName, !name.isEmpty {
                return "\(name)（需重新授权）"
            }
            return "需要重新授权"
        case .guest:
            return "本地离线模式"
        }
    }

    private var statusDescription: String {
        switch authSnapshot.status {
        case .authenticated:
            if authSnapshot.needsProfileScopeUpgrade {
                return "UID：\(authSnapshot.uid ?? "-") · 旧会话未授予资料权限，升级授权后即可显示昵称与头像"
            }
            return "UID：\(authSnapshot.uid ?? "-")"
        case .reauthRequired:
            return "刷新令牌已失效，本地未提交改动已安全保留"
        case .guest:
            return "当前数据仅保存在本机，登录后可与 Web / Android / 云生多端同步"
        }
    }

    private var formattedLastSync: String {
        guard let ms = snapshot.lastSyncedAt else { return "尚未同步" }
        let date = Date(timeIntervalSince1970: TimeInterval(ms) / 1000.0)
        let formatter = RelativeDateTimeFormatter()
        formatter.locale = Locale(identifier: "zh_CN")
        formatter.unitsStyle = .short
        return formatter.localizedString(for: date, relativeTo: Date())
    }

    private func prepareBackupFile() {
        clearPreparedBackup()
        let json = onExportBackupJson()
        guard !json.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            exportErrorMessage = "导出备份失败，请检查本地数据库状态后重试"
            return
        }
        let uniqueSuffix = UUID().uuidString.prefix(8).lowercased()
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("yunle-todo-backup-\(TodoDateUtils.todayKey())-\(uniqueSuffix).json")
        do {
            try json.write(to: url, atomically: true, encoding: .utf8)
            withAnimation(.snappy) {
                exportedFileURL = url
            }
        } catch {
            exportErrorMessage = "写入临时备份文件失败：\(error.localizedDescription)"
        }
    }

    private func handleBackupImportResult(_ result: Result<[URL], Error>) {
        let target = pendingImportTarget ?? (uid: snapshot.activeUid, sessionId: authSnapshot.sessionId)
        pendingImportTarget = nil
        switch result {
        case .failure(let error):
            importFeedbackIsError = true
            importFeedbackMessage = "读取备份失败：\(error.localizedDescription)"
        case .success(let urls):
            guard let url = urls.first else { return }
            let didAccess = url.startAccessingSecurityScopedResource()
            defer {
                if didAccess {
                    url.stopAccessingSecurityScopedResource()
                }
            }
            do {
                let attrs = try url.resourceValues(forKeys: [.fileSizeKey])
                if let fileSize = attrs.fileSize, fileSize > 10 * 1024 * 1024 {
                    importFeedbackIsError = true
                    importFeedbackMessage = "导入备份失败：文件超过 10 MB 上限"
                    return
                }
                let data = try Data(contentsOf: url)
                guard data.count <= 10 * 1024 * 1024 else {
                    importFeedbackIsError = true
                    importFeedbackMessage = "导入备份失败：文件超过 10 MB 上限"
                    return
                }
                guard let rawJson = String(data: data, encoding: .utf8) else {
                    importFeedbackIsError = true
                    importFeedbackMessage = "导入备份失败：仅支持 UTF-8 编码的 JSON 文件"
                    return
                }
                let outcome = try onImportBackupJson(rawJson, target.uid, target.sessionId)
                importFeedbackIsError = false
                if outcome.listsImported == 0 && outcome.tasksImported == 0 && outcome.skipped > 0 {
                    importFeedbackMessage = "备份内 \(outcome.skipped) 条记录均已存在，无需重复导入"
                } else {
                    importFeedbackMessage = "已导入 \(outcome.listsImported) 个清单和 \(outcome.tasksImported) 条待办（跳过 \(outcome.skipped) 项已存在）"
                }
            } catch {
                importFeedbackIsError = true
                let detail = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
                importFeedbackMessage = "导入备份失败：\(detail)"
            }
        }
    }

    private func clearPreparedBackup() {
        exportErrorMessage = nil
        if let existing = exportedFileURL {
            try? FileManager.default.removeItem(at: existing)
            exportedFileURL = nil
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
