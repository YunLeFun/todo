import AppKit
import SwiftUI
import UniformTypeIdentifiers
import YunleAccountUI
import YunleAuth
import YunleSupportUI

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
    @State private var showingFeedback = false
    @Bindable var container: TodoAppContainer

    @Environment(\.openURL) private var openURL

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

    @AppStorage(StartupViewStorageKeys.preferenceKey) private var startupViewRaw: String = StartupViewOption.today.rawValue
    @AppStorage(MyDayDisplayStrategyStorageKeys.preferenceKey, store: TodoConfig.sharedDefaults)
    private var myDayStrategyRaw: String = MyDayDisplayStrategy.includeOverdue.rawValue
    @AppStorage(TodoFeedbackPreferences.soundEnabledKey) private var completionSoundEnabled: Bool = true
    @AppStorage(TodoFeedbackPreferences.hapticsEnabledKey) private var completionHapticsEnabled: Bool = true

    var body: some View {
        TabView {
            accountTab
                .tabItem {
                    Label("账号与同步", systemImage: "person.crop.circle")
                }

            backupAndPreferencesTab
                .tabItem {
                    Label("数据与体验", systemImage: "externaldrive")
                }

            aboutTab
                .tabItem {
                    Label("关于", systemImage: "info.circle")
                }
        }
        .frame(width: 560, height: 500)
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

    private var accountTab: some View {
        let auth = container.authSnapshot
        let snapshot = container.repository.snapshot
        let syncState = container.repository.syncState
        let guestCount = auth.status == .authenticated ? container.repository.localGuestMigratableCount() : 0

        return Form {
            SyncServerSettings()
            Section("当前账号") {
                if auth.status == .guest {
                    LabeledContent("运行模式", value: "本地离线模式")
                    Text("所有待办默认保存在本机安全沙箱中；登录后，可选择将本机离线数据合并同步到云端。")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Button(SyncServer.active == nil ? "登录云乐坊账号" : "登录自建账号") {
                        Task { await container.startLogin(switchAccount: false) }
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(auth.busy)
                } else {
                    LabeledContent("昵称", value: auth.displayName ?? "当前账号")
                    if let uid = auth.uid, !uid.isEmpty {
                        LabeledContent("UID", value: uid)
                    }
                    LabeledContent("同步状态", value: auth.status == .reauthRequired ? "需要重新授权" : (syncState.isSyncing ? "正在同步…" : "正常"))
                    LabeledContent("待同步变更", value: "\(snapshot.pendingMutationCount) 项")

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
                        if let maxTasks = entitlements.limits.maxTasks {
                            LabeledContent("云端任务容量", value: "\(entitlements.usage.totalLiveTasks) / \(maxTasks)")
                        } else {
                            LabeledContent("云端任务数量", value: "\(entitlements.usage.totalLiveTasks)")
                        }
                    }

                    HStack(spacing: 10) {
                        if auth.status == .reauthRequired {
                            Button("重新授权") {
                                Task { await container.startLogin(switchAccount: false) }
                            }
                            .buttonStyle(.borderedProminent)
                        } else {
                            Button("立即同步") {
                                Task { await container.syncNow() }
                            }
                            .disabled(syncState.isSyncing)
                        }

                        Button("切换账号") {
                            Task { await container.startLogin(switchAccount: true) }
                        }
                        .disabled(auth.busy)

                        Button("退出登录", role: .destructive) {
                            isConfirmingSignOut = true
                        }
                        .disabled(auth.busy)
                    }

                    if auth.needsProfileScopeUpgrade {
                        Button("同步昵称与头像（升级授权）") {
                            Task { await container.upgradeProfileScope() }
                        }
                        .disabled(auth.busy)
                    }
                }

                if let authError = auth.errorMessage, !authError.isEmpty {
                    Text(authError)
                        .font(.caption)
                        .foregroundStyle(TodoColors.overdueRed)
                }
            }

            AccountBalancesSection(container: container)

            if auth.status == .authenticated && guestCount > 0 {
                Section("本机离线数据合并") {
                    Text("检测到本机离线分区中有 \(guestCount) 项清单或待办。")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Button("合并本机离线数据到当前账号") {
                        let outcome = container.migrateLocalGuestData()
                        migrationToast = "已合并 \(outcome.listsMigrated) 个清单和 \(outcome.tasksMigrated) 条待办"
                    }
                }
            }

            if let migrationToast {
                Section {
                    Text(migrationToast)
                        .font(.caption)
                        .foregroundStyle(TodoColors.todayGreen)
                }
            }

            if auth.status != .guest {
                Section("账号管理与安全") {
                    if let url = URL(string: TodoConfig.accountManagementUrl), url.host != nil {
                        Link(destination: url) {
                            HStack {
                                Text("管理账号")
                                Spacer()
                                Image(systemName: "arrow.up.right")
                                    .foregroundStyle(.secondary)
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .help("在浏览器中修改账号资料和安全设置")
                    }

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

    private var backupAndPreferencesTab: some View {
        Form {
            Section("启动偏好") {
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
                Text("决定每次打开应用时默认进入的页面，仅保存在本机。")
                    .font(.caption)
                    .foregroundStyle(.secondary)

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
                Text(MyDayDisplayStrategy.fromRaw(myDayStrategyRaw).detailDescription)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            Section("反馈设置") {
                Toggle("完成待办提示音", isOn: $completionSoundEnabled)
                Toggle("完成待办触感反馈", isOn: $completionHapticsEnabled)
            }

            Section("JSON 本地备份") {
                Text("导出或导入当前分区（\(container.repository.activeUid == TodoConfig.localUid ? "本地离线" : "当前账号")）的清单与待办，导入时自动去重。")
                    .font(.caption)
                    .foregroundStyle(.secondary)

                HStack(spacing: 12) {
                    Button("导出 JSON 备份…") {
                        exportDocument = TodoBackupJsonDocument(text: container.repository.exportBackupJson())
                        isExporterPresented = true
                    }

                    Button("导入 JSON 备份…") {
                        pendingImportTarget = (container.repository.activeUid, container.authSnapshot.sessionId)
                        isImporterPresented = true
                    }
                }

                if let backupFeedback {
                    Text(backupFeedback)
                        .font(.caption)
                        .foregroundStyle(backupIsError ? TodoColors.overdueRed : TodoColors.todayGreen)
                }
            }

            if let migrationUrl = TodoConfig.microsoftImportUrl {
                Section("从微软 To Do 搬家") {
                    Text("通过网页版发起短时只读授权进行单向搬家（支持按清单预览、去重补录与导出迁移报告），完成后自动同步到 Mac。")
                        .font(.caption)
                        .foregroundStyle(.secondary)

                    Button("在网页版打开搬家向导") {
                        openURL(migrationUrl)
                    }

                    if container.authSnapshot.status == .authenticated {
                        let msStore = container.microsoftSyncStore
                        if msStore.status?.connected == true {
                            Button("断开并清理旧版云端授权", role: .destructive) {
                                Task { await msStore.disconnect() }
                            }
                            .disabled(msStore.isDisconnecting)
                        }
                        if let err = msStore.lastError {
                            Text(err)
                                .font(.caption)
                                .foregroundStyle(TodoColors.overdueRed)
                        }
                    }
                }
                .task(id: "\(container.authSnapshot.uid ?? "")|\(container.authSnapshot.sessionId ?? "")") {
                    if container.authSnapshot.status == .authenticated {
                        await container.microsoftSyncStore.refreshStatus()
                    }
                }
            }

            if let integrationsUrl = TodoConfig.integrationsUrl {
                Section("外部集成") {
                    Text("在网页版配置 Dot. 墨水屏后，云端会在任意端变更待办时同步刷新屏幕摘要。")
                        .font(.caption)
                        .foregroundStyle(.secondary)

                    Button("在网页版配置 Dot. 墨水屏") {
                        openURL(integrationsUrl)
                    }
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

    private var aboutTab: some View {
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.1.0"
        let build = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "1"

        return Form {
            Section("云待办 macOS") {
                LabeledContent("版本", value: "\(version) (\(build))")

                Button("问题反馈") { showingFeedback = true }
                    .sheet(isPresented: $showingFeedback) {
                        VStack {
                            TodoSupportView(sessionId: container.authSnapshot.sessionId)
                                .id(container.authSnapshot.sessionId)
                            Button("关闭") { showingFeedback = false }
                        }.padding().frame(width: 480, height: 500)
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
                    Text("已复制「\(copiedOfficialAccountName)」，可在微信中搜索关注。")
                        .font(.caption)
                        .foregroundStyle(TodoColors.todayGreen)
                }
            }
        }
        .formStyle(.grouped)
    }

    private func aboutLink(_ title: String, subtitle: String, icon: SupportMenuIcon, url: URL) -> some View {
        Link(destination: url) {
            SupportAboutLabel(title, subtitle: subtitle, icon: icon)
        }
        .buttonStyle(.plain)
    }
}
