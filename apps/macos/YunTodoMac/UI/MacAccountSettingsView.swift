import AppKit
import Observation
import SwiftUI
import UniformTypeIdentifiers
import YunleAccountUI
import YunleAuth
import YunleSupportUI

enum MacSettingsTab: String, CaseIterable, Hashable, Identifiable {
    case general
    case account
    case data
    case about

    var id: String { rawValue }

    var title: String {
        switch self {
        case .general: return "通用"
        case .account: return "账号与同步"
        case .data: return "数据与集成"
        case .about: return "关于"
        }
    }

    var systemImage: String {
        switch self {
        case .general: return "gearshape"
        case .account: return "person.crop.circle"
        case .data: return "externaldrive"
        case .about: return "info.circle"
        }
    }

    var accessibilityIdentifier: String {
        "mac_settings_tab_\(rawValue)"
    }

    var idealHeight: CGFloat {
        switch self {
        case .general: return 390
        case .account: return 530
        case .data: return 460
        case .about: return 520
        }
    }
}

@MainActor
@Observable
final class MacSettingsNavigation {
    var selectedTab: MacSettingsTab = .general

    func select(_ tab: MacSettingsTab) {
        selectedTab = tab
    }
}

private struct TodoBackupJsonDocument: FileDocument {
    static var readableContentTypes: [UTType] { [.json] }
    var text: String

    init(text: String) {
        self.text = text
    }

    init(configuration: ReadConfiguration) throws {
        guard let data = configuration.file.regularFileContents,
              let decoded = String(data: data, encoding: .utf8)
        else {
            throw CocoaError(.fileReadCorruptFile)
        }
        self.text = decoded
    }

    func fileWrapper(configuration: WriteConfiguration) throws -> FileWrapper {
        FileWrapper(regularFileWithContents: Data(text.utf8))
    }
}

struct MacAccountSettingsView: View {
    static let contentWidth: CGFloat = 540

    @Bindable var container: TodoAppContainer
    @Bindable var navigation: MacSettingsNavigation

    @Environment(\.openURL) private var openURL

    @State private var showingFeedback = false
    @State private var isAccountDeletionPresented = false
    @State private var isConfirmingSignOut = false
    @State private var migrationToast: String?
    @State private var isExporterPresented = false
    @State private var isImporterPresented = false
    @State private var pendingImportTarget: (uid: String, sessionId: String?)?
    @State private var exportDocument = TodoBackupJsonDocument(text: "")
    @State private var backupFeedback: String?
    @State private var backupIsError = false
    @State private var copiedOfficialAccountName: String?
    @State private var isCleanupSheetPresented = false
    @State private var copiedLoginLink = false
    @State private var copiedLoginLinkResetTask: Task<Void, Never>?

    @AppStorage(StartupViewStorageKeys.preferenceKey) private var startupViewRaw: String?
    @AppStorage(MyDayDisplayStrategyStorageKeys.preferenceKey, store: TodoConfig.sharedDefaults)
    private var myDayStrategyRaw: String = MyDayDisplayStrategy.includeOverdue.rawValue
    @AppStorage(TodoFeedbackPreferences.soundEnabledKey) private var completionSoundEnabled: Bool = true
    @AppStorage(TodoFeedbackPreferences.hapticsEnabledKey) private var completionHapticsEnabled: Bool = true

    init(container: TodoAppContainer, navigation: MacSettingsNavigation = MacSettingsNavigation()) {
        self.container = container
        self.navigation = navigation
    }

    var body: some View {
        TabView(selection: $navigation.selectedTab) {
            Tab(MacSettingsTab.general.title, systemImage: MacSettingsTab.general.systemImage, value: MacSettingsTab.general) {
                generalTab
                    .frame(width: Self.contentWidth, height: MacSettingsTab.general.idealHeight)
                    .accessibilityIdentifier(MacSettingsTab.general.accessibilityIdentifier)
            }

            Tab(MacSettingsTab.account.title, systemImage: MacSettingsTab.account.systemImage, value: MacSettingsTab.account) {
                accountTab
                    .frame(width: Self.contentWidth, height: MacSettingsTab.account.idealHeight)
                    .accessibilityIdentifier(MacSettingsTab.account.accessibilityIdentifier)
            }

            Tab(MacSettingsTab.data.title, systemImage: MacSettingsTab.data.systemImage, value: MacSettingsTab.data) {
                dataAndIntegrationsTab
                    .frame(width: Self.contentWidth, height: MacSettingsTab.data.idealHeight)
                    .accessibilityIdentifier(MacSettingsTab.data.accessibilityIdentifier)
            }

            Tab(MacSettingsTab.about.title, systemImage: MacSettingsTab.about.systemImage, value: MacSettingsTab.about) {
                aboutTab
                    .frame(width: Self.contentWidth, height: MacSettingsTab.about.idealHeight)
                    .accessibilityIdentifier(MacSettingsTab.about.accessibilityIdentifier)
            }
        }
        .sheet(isPresented: $isCleanupSheetPresented) {
            CleanupCompletedSheet(container: container) { summary in
                let attPart = summary.affectedAttachmentCount > 0 ? "，并同步清理 \(summary.affectedAttachmentCount) 个附件" : ""
                backupIsError = false
                backupFeedback = "已清理 \(summary.deletedCount) 条已完成待办\(attPart)。"
                migrationToast = backupFeedback
            }
        }
        .sheet(isPresented: $isAccountDeletionPresented) {
            if let uid = container.authSnapshot.uid, !uid.isEmpty {
                NavigationStack {
                    YunleAccountDeletionView(
                        client: container.makeAccountClient(),
                        configuration: YunleAccountDeletionConfiguration(
                            appName: "云待办",
                            currentUID: uid,
                            displayName: container.authSnapshot.displayName,
                            localDataNote: "本机已保存的离线待办与未同步记录不会被自动删除，退出登录后仍安全保留在本机。"
                        ),
                        onSignOutInstead: {
                            isAccountDeletionPresented = false
                            isConfirmingSignOut = true
                        },
                        onDeletionSubmitted: { _ in
                            isAccountDeletionPresented = false
                            container.handleAccountDeletionSubmitted()
                        }
                    )
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button("取消") { isAccountDeletionPresented = false }
                        }
                    }
                }
                .frame(width: 500, height: 540)
            }
        }
    }

    // MARK: - 通用

    private var generalTab: some View {
        let currentStrategy = MyDayDisplayStrategy.fromRaw(myDayStrategyRaw)

        return Form {
            Section {
                Picker(
                    "启动默认视图",
                    selection: Binding(
                        get: { StartupViewOption.fromRaw(startupViewRaw) },
                        set: { startupViewRaw = $0.rawValue }
                    )
                ) {
                    ForEach(StartupViewOption.platformOptions) { option in
                        Text(option.displayTitle).tag(option)
                    }
                }
                .accessibilityIdentifier("mac_settings_startup_view_picker")
            } header: {
                Text("启动")
            } footer: {
                Text("决定每次打开应用时默认进入的页面，仅保存在本机。")
            }

            Section {
                Picker(
                    "我的一天展示规则",
                    selection: Binding(
                        get: { MyDayDisplayStrategy.fromRaw(myDayStrategyRaw) },
                        set: { myDayStrategyRaw = $0.rawValue }
                    )
                ) {
                    ForEach(MyDayDisplayStrategy.allCases) { strategy in
                        Text(strategy.displayTitle).tag(strategy)
                    }
                }
                .accessibilityIdentifier("mac_settings_myday_strategy_picker")
            } header: {
                Text("视图规则")
            } footer: {
                Text(currentStrategy.detailDescription)
            }

            Section {
                Toggle("完成待办提示音", isOn: $completionSoundEnabled)
                    .accessibilityIdentifier("completion_sound_toggle")
                Toggle("完成待办触感反馈", isOn: $completionHapticsEnabled)
            } header: {
                Text("交互反馈")
            } footer: {
                Text("勾选完成待办时播放提示音，并在支持力度触控板的 Mac 上提供轻微触感反馈。")
            }
        }
        .formStyle(.grouped)
    }

    // MARK: - 账号与同步

    private var accountTab: some View {
        let auth = container.authSnapshot
        let snapshot = container.repository.snapshot
        let syncState = container.repository.syncState
        let guestCount = auth.status == .authenticated ? container.repository.localGuestMigratableCount() : 0

        return Form {
            Section {
                if auth.status == .guest {
                    LabeledContent("运行模式", value: "本地离线模式")
                    HStack {
                        Spacer()
                        Button(SyncServer.active == nil ? "登录云乐坊账号" : "登录自建账号") {
                            Task { await container.startLogin(switchAccount: false) }
                        }
                        .macGlassProminentButtonStyle()
                        .disabled(auth.busy)
                    }
                } else {
                    LabeledContent("昵称", value: auth.displayName ?? "当前账号")
                    if let uid = auth.uid, !uid.isEmpty {
                        LabeledContent("UID") {
                            Text(uid)
                                .monospacedDigit()
                                .textSelection(.enabled)
                        }
                    }

                    LabeledContent("账号版本") {
                        HStack(spacing: 8) {
                            if let entitlements = container.entitlements {
                                YunleMembershipBadgeView(
                                    tier: macMembershipTierDisplay(entitlements),
                                    accentColor: macTierBadgeAccent(entitlements)
                                )
                            } else if container.isLoadingEntitlements {
                                Text("同步中…")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            } else {
                                Text("未同步")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }

                            YunleCompactRefreshButton(
                                isLoading: container.isLoadingEntitlements,
                                accessibilityLabel: "刷新账号资料与会员状态"
                            ) {
                                Task {
                                    async let profileRefresh: Void = container.refreshProfileIfNeeded(force: true)
                                    await container.refreshEntitlements(force: true)
                                    await profileRefresh
                                }
                            }
                            .help("刷新账号资料与会员状态")
                        }
                    }
                    .task(id: "\(auth.status.rawValue)|\(auth.uid ?? "")|\(auth.sessionId ?? "")") {
                        guard auth.status == .authenticated, container.entitlements == nil else { return }
                        await container.refreshEntitlements(force: false)
                    }

                    if let entitlements = container.entitlements {
                        let completedCount = max(0, entitlements.usage.totalLiveTasks - entitlements.usage.activeTasks)
                        if let maxTasks = entitlements.limits.maxTasks {
                            LabeledContent("云端任务容量") {
                                Text("\(entitlements.usage.totalLiveTasks) / \(maxTasks)")
                                    .monospacedDigit()
                            }
                        } else {
                            LabeledContent("云端任务数量") {
                                Text("\(entitlements.usage.totalLiveTasks)")
                                    .monospacedDigit()
                            }
                        }
                        if completedCount > 0 {
                            LabeledContent("已完成待办") {
                                HStack(spacing: 8) {
                                    Text("\(completedCount) 条")
                                        .monospacedDigit()
                                        .foregroundStyle(.secondary)
                                    Button("清理已完成…") {
                                        isCleanupSheetPresented = true
                                    }
                                    .buttonStyle(.link)
                                    .accessibilityIdentifier("mac_account_cleanup_completed_button")
                                }
                            }
                        }
                    }

                    LabeledContent("同步状态") {
                        HStack(spacing: 6) {
                            Circle()
                                .fill(syncStatusColor(auth: auth, syncState: syncState))
                                .frame(width: 7, height: 7)
                                .accessibilityHidden(true)
                            Text(syncStatusText(auth: auth, syncState: syncState))
                                .foregroundStyle(auth.status == .reauthRequired ? TodoColors.overdueRed : .secondary)
                        }
                    }

                    LabeledContent("待同步变更") {
                        Text("\(snapshot.pendingMutationCount) 项")
                            .monospacedDigit()
                    }

                    HStack(spacing: 10) {
                        if auth.needsProfileScopeUpgrade {
                            Button("升级授权以同步头像") {
                                Task { await container.upgradeProfileScope() }
                            }
                            .disabled(auth.busy)
                        }

                        Spacer()

                        Button("切换账号") {
                            Task { await container.startLogin(switchAccount: true) }
                        }
                        .disabled(auth.busy)

                        if auth.status == .reauthRequired {
                            Button("重新授权") {
                                Task { await container.startLogin(switchAccount: false) }
                            }
                            .macGlassProminentButtonStyle()
                            .disabled(auth.busy)
                        } else {
                            Button("立即同步") {
                                Task { await container.syncNow() }
                            }
                            .buttonStyle(.borderedProminent)
                            .disabled(syncState.isSyncing)
                        }
                    }
                }

                if auth.busy {
                    VStack(alignment: .leading, spacing: 8) {
                        HStack(spacing: 8) {
                            ProgressView()
                                .controlSize(.small)
                            Text(container.pendingLoginURL != nil ? "请在默认浏览器中完成登录…" : "正在验证并登录…")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        if let loginURL = container.pendingLoginURL {
                            HStack(spacing: 8) {
                                Button("重新打开浏览器") {
                                    _ = container.reopenPendingLoginInBrowser()
                                }
                                .macGlassButtonStyle()
                                .controlSize(.small)

                                Button(copiedLoginLink ? "已复制" : "复制链接") {
                                    NSPasteboard.general.clearContents()
                                    NSPasteboard.general.setString(loginURL.absoluteString, forType: .string)
                                    copiedLoginLink = true
                                    copiedLoginLinkResetTask?.cancel()
                                    copiedLoginLinkResetTask = Task { @MainActor in
                                        try? await Task.sleep(for: .milliseconds(1500))
                                        guard !Task.isCancelled else { return }
                                        copiedLoginLink = false
                                    }
                                }
                                .macGlassButtonStyle()
                                .controlSize(.small)

                                Spacer()

                                Button("取消") {
                                    container.cancelLogin()
                                }
                                .controlSize(.small)
                                .accessibilityIdentifier("mac_settings_cancel_login_button")
                            }
                        }
                    }
                }

                if let authError = auth.errorMessage, !authError.isEmpty {
                    SettingsSectionNoticeRow(
                        systemImage: "exclamationmark.triangle.fill",
                        text: TodoAuthErrorLocalization.reauthDisplayMessage(for: auth),
                        color: TodoColors.overdueRed
                    )
                }
            } header: {
                Text("当前账号")
            } footer: {
                if auth.status == .guest {
                    Text("所有待办默认保存在本机安全沙箱中；登录后，可选择将本机离线数据合并同步到云端。")
                }
            }

            AccountBalancesSection(container: container)

            if auth.status == .authenticated && guestCount > 0 {
                Section {
                    LabeledContent("待合并记录") {
                        Text("\(guestCount) 项")
                            .monospacedDigit()
                    }
                    HStack {
                        Spacer()
                        Button("合并本机离线数据到当前账号") {
                            let outcome = container.migrateLocalGuestData()
                            migrationToast = "已合并 \(outcome.listsMigrated) 个清单和 \(outcome.tasksMigrated) 条待办"
                        }
                    }
                } header: {
                    Text("本机离线数据合并")
                } footer: {
                    Text("检测到本机离线分区中有待合并的清单或待办，合并时会自动去重。")
                }
            }

            if let migrationToast {
                Section {
                    SettingsSectionNoticeRow(
                        systemImage: "checkmark.circle.fill",
                        text: migrationToast,
                        color: TodoColors.todayGreen
                    )
                }
            }

            SyncServerSettings()

            if auth.status != .guest {
                Section("账号管理与安全") {
                    if let url = URL(string: TodoConfig.accountManagementUrl), url.host != nil {
                        Link(destination: url) {
                            HStack {
                                Text("管理账号")
                                    .foregroundStyle(.primary)
                                Spacer()
                                SettingsExternalLinkTrailing()
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .help("在浏览器中修改账号资料和安全设置")
                    }

                    Button("退出登录", role: .destructive) {
                        isConfirmingSignOut = true
                    }
                    .disabled(auth.busy)

                    if let uid = auth.uid, !uid.isEmpty {
                        Button("注销账号…", role: .destructive) {
                            isAccountDeletionPresented = true
                        }
                        .disabled(auth.busy)
                    }
                }
            }
        }
        .formStyle(.grouped)
        .confirmationDialog("退出当前账号？", isPresented: $isConfirmingSignOut, titleVisibility: .visible) {
            Button("退出登录", role: .destructive) {
                container.signOut()
            }
            Button("取消", role: .cancel) {}
        } message: {
            Text("退出后将切换回本地离线模式，当前账号的未同步记录仍会安全保留在本机。")
        }
    }

    // MARK: - 数据与集成

    private var dataAndIntegrationsTab: some View {
        let partitionName = container.repository.activeUid == TodoConfig.localUid ? "本地离线" : "当前账号"

        return Form {
            Section {
                LabeledContent("当前数据分区", value: partitionName)

                HStack(spacing: 10) {
                    Spacer()

                    Button("清理已完成待办…") {
                        isCleanupSheetPresented = true
                    }
                    .accessibilityIdentifier("mac_data_cleanup_completed_button")

                    Button("导入 JSON 备份…") {
                        pendingImportTarget = (container.repository.activeUid, container.authSnapshot.sessionId)
                        isImporterPresented = true
                    }

                    Button("导出 JSON 备份…") {
                        exportDocument = TodoBackupJsonDocument(text: container.repository.exportBackupJson())
                        isExporterPresented = true
                    }
                }

                if let backupFeedback {
                    SettingsSectionNoticeRow(
                        systemImage: backupIsError ? "exclamationmark.triangle.fill" : "checkmark.circle.fill",
                        text: backupFeedback,
                        color: backupIsError ? TodoColors.overdueRed : TodoColors.todayGreen
                    )
                }
            } header: {
                Text("JSON 本地备份")
            } footer: {
                Text("导出或导入当前分区（\(partitionName)）的清单与待办，导入时自动去重。JSON 备份仅包含任务文本与附件元数据，不包含图片文件本身。")
            }

            if let migrationUrl = TodoConfig.microsoftImportUrl {
                Section {
                    Button {
                        openURL(migrationUrl)
                    } label: {
                        HStack {
                            Text("在网页版打开搬家向导")
                                .foregroundStyle(.primary)
                            Spacer()
                            SettingsExternalLinkTrailing()
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)

                    if container.authSnapshot.status == .authenticated {
                        let msStore = container.microsoftSyncStore
                        if msStore.status?.connected == true {
                            Button("断开并清理旧版云端授权", role: .destructive) {
                                Task { await msStore.disconnect() }
                            }
                            .disabled(msStore.isDisconnecting)
                        }
                        if let err = msStore.lastError {
                            SettingsSectionNoticeRow(
                                systemImage: "exclamationmark.triangle.fill",
                                text: err,
                                color: TodoColors.overdueRed
                            )
                        }
                    }
                } header: {
                    Text("从微软 To Do 搬家")
                } footer: {
                    Text("通过网页版发起短时只读授权进行单向搬家（支持按清单预览、去重补录与导出迁移报告），完成后自动同步到 Mac。")
                }
                .task(id: "\(container.authSnapshot.uid ?? "")|\(container.authSnapshot.sessionId ?? "")") {
                    if container.authSnapshot.status == .authenticated {
                        await container.microsoftSyncStore.refreshStatus()
                    }
                }
            }

            if let integrationsUrl = TodoConfig.integrationsUrl {
                Section {
                    Button {
                        openURL(integrationsUrl)
                    } label: {
                        HStack {
                            Text("在网页版配置 Dot. 墨水屏")
                                .foregroundStyle(.primary)
                            Spacer()
                            SettingsExternalLinkTrailing()
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                } header: {
                    Text("外部集成")
                } footer: {
                    Text("在网页版配置 Dot. 墨水屏后，云端会在任意端变更待办时同步刷新屏幕摘要。")
                }
            }
        }
        .formStyle(.grouped)
        .fileExporter(
            isPresented: $isExporterPresented,
            document: exportDocument,
            contentType: .json,
            defaultFilename: "yunle-todo-backup"
        ) { result in
            switch result {
            case .success:
                backupIsError = false
                backupFeedback = "已成功导出 JSON 备份。"
            case .failure(let error):
                backupIsError = true
                backupFeedback = "导出失败：\(error.localizedDescription)"
            }
        }
        .fileImporter(
            isPresented: $isImporterPresented,
            allowedContentTypes: [.json],
            allowsMultipleSelection: false
        ) { result in
            let capturedTarget = pendingImportTarget
            pendingImportTarget = nil
            switch result {
            case .success(let urls):
                guard let url = urls.first else { return }
                let scoped = url.startAccessingSecurityScopedResource()
                defer { if scoped { url.stopAccessingSecurityScopedResource() } }
                do {
                    let data = try Data(contentsOf: url)
                    guard let rawJson = String(data: data, encoding: .utf8) else {
                        throw BackupImportError.invalidJson
                    }
                    let outcome = try container.repository.importBackupJson(
                        rawJson,
                        expectedUid: capturedTarget?.uid ?? container.repository.activeUid,
                        expectedSessionId: capturedTarget != nil
                            ? capturedTarget?.sessionId
                            : container.authSnapshot.sessionId
                    )
                    backupIsError = false
                    backupFeedback = "已导入 \(outcome.listsImported) 个清单和 \(outcome.tasksImported) 条待办（跳过 \(outcome.skipped) 条）。"
                } catch {
                    backupIsError = true
                    backupFeedback = error.localizedDescription
                }
            case .failure(let error):
                backupIsError = true
                backupFeedback = "选择文件失败：\(error.localizedDescription)"
            }
        }
    }

    // MARK: - 关于

    private var aboutTab: some View {
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.1.0"
        let build = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "1"

        return Form {
            Section {
                HStack(spacing: 14) {
                    if let appIcon = NSApp.applicationIconImage {
                        Image(nsImage: appIcon)
                            .resizable()
                            .scaledToFit()
                            .frame(width: 44, height: 44)
                            .accessibilityHidden(true)
                    }
                    VStack(alignment: .leading, spacing: 2) {
                        Text("云待办")
                            .font(.headline)
                        Text("版本 \(version) (\(build))")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                            .monospacedDigit()
                    }
                    Spacer()
                }
                .padding(.vertical, 2)

                Button {
                    showingFeedback = true
                } label: {
                    aboutActionLabel(
                        "问题反馈",
                        subtitle: "提交建议或排查问题",
                        systemImage: "bubble.left.and.exclamationmark.bubble.right"
                    )
                }
                .buttonStyle(.plain)
                .sheet(isPresented: $showingFeedback) {
                    VStack {
                        TodoSupportView(sessionId: container.authSnapshot.sessionId)
                            .id(container.authSnapshot.sessionId)
                        Button("关闭") { showingFeedback = false }
                    }
                    .padding()
                    .frame(width: 480, height: 500)
                }

                if let url = URL(string: TodoConfig.webOrigin), let host = url.host {
                    aboutLink("打开网页版", subtitle: host, icon: .system("safari"), url: url)
                }
                if let url = URL(string: TodoConfig.privacyPolicyUrl), let host = url.host {
                    aboutLink("隐私政策", subtitle: host, icon: .system("hand.raised"), url: url)
                }
            }

            SupportAppsSection(currentProductID: "todo") { url in
                openURL(url)
            }

            SupportSocialSection(
                openWebsite: { openURL($0) },
                copyOfficialAccount: { name in
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(name, forType: .string)
                    copiedOfficialAccountName = name
                }
            )
            .buttonStyle(.plain)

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
        .formStyle(.grouped)
    }

    // MARK: - Helpers

    private func syncStatusText(auth: AuthSnapshot, syncState: SyncUiState) -> String {
        if auth.status == .reauthRequired {
            return TodoAuthErrorLocalization.reauthStatusShort()
        }
        return syncState.isSyncing ? "正在同步…" : "正常"
    }

    private func syncStatusColor(auth: AuthSnapshot, syncState: SyncUiState) -> Color {
        if auth.status == .reauthRequired {
            return TodoColors.overdueRed
        }
        return syncState.isSyncing ? TodoColors.accent : TodoColors.todayGreen
    }

    private func macMembershipTierDisplay(_ entitlements: TodoEntitlementsSnapshot) -> YunleMembershipTierDisplay {
        switch entitlements.tier {
        case "member": return .member
        case "self_hosted": return .selfHosted
        default:
            return entitlements.membershipStatus == "unavailable" ? .unavailable : .free
        }
    }

    private func macTierBadgeAccent(_ entitlements: TodoEntitlementsSnapshot) -> Color? {
        switch entitlements.tier {
        case "member": return TodoColors.importantAmber
        case "self_hosted": return nil
        default:
            return entitlements.membershipStatus == "unavailable" ? TodoColors.importantAmber : TodoColors.accent
        }
    }

    private func aboutLink(_ title: String, subtitle: String, icon: SupportMenuIcon, url: URL) -> some View {
        Link(destination: url) {
            SupportAboutLabel(title, subtitle: subtitle, icon: icon)
        }
        .buttonStyle(.plain)
    }

    private func aboutActionLabel(_ title: String, subtitle: String, systemImage: String) -> some View {
        HStack(spacing: 12) {
            Image(systemName: systemImage)
                .font(.system(size: 18))
                .foregroundStyle(Color.accentColor)
                .frame(width: 24, height: 24)
                .frame(width: SettingsIconBadge.Metrics.containerSize)
                .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 4) {
                Text(title)
                    .font(.body)
                    .foregroundStyle(.primary)
                    .fixedSize(horizontal: false, vertical: true)
                Text(subtitle)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            Image(systemName: "chevron.right")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(.tertiary)
                .accessibilityHidden(true)
        }
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }
}
