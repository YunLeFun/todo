import SwiftUI
import UniformTypeIdentifiers
import YunleSupportUI

struct DataBackupView: View {
    var container: TodoAppContainer? = nil
    let authSnapshot: AuthSnapshot
    let snapshot: TodoUiSnapshot
    let onExportBackupJson: () -> String
    let onImportBackupJson: (_ rawJson: String, _ expectedUid: String, _ expectedSessionId: String?) throws -> BackupImportOutcome
    var microsoftSyncStore: MicrosoftTodoSyncStore? = nil
    var onCloudTodosSynced: (() async -> Void)? = nil

    @Environment(\.openURL) private var openURL

    @State private var exportedFileURL: URL?
    @State private var exportErrorMessage: String?
    @State private var isBackupImporterPresented = false
    @State private var importFeedbackMessage: String?
    @State private var importFeedbackIsError = false
    @State private var pendingImportTarget: (uid: String, sessionId: String?)?
    @State private var isCleanupSheetPresented = false
    @State private var cleanupFeedbackMessage: String?

    var body: some View {
        List {
            Section {
                if let url = exportedFileURL {
                    ShareLink(item: url) {
                        HStack(spacing: 12) {
                            SettingsIconBadge(
                                systemImage: "square.and.arrow.up.fill",
                                color: TodoColors.accent
                            )
                            Text("分享 / 保存备份文件")
                        }
                    }
                    .foregroundStyle(.primary)

                    SettingsSectionNoticeRow(
                        systemImage: "checkmark.circle.fill",
                        text: "备份文件已准备就绪，轻点上方分享或保存到「文件」",
                        color: TodoColors.todayGreen
                    )
                } else {
                    Button {
                        prepareBackupFile()
                    } label: {
                        HStack(spacing: 12) {
                            SettingsIconBadge(
                                systemImage: "doc.badge.arrow.up.fill",
                                color: TodoColors.accent
                            )
                            Text("导出 JSON 备份")
                                .foregroundStyle(.primary)
                        }
                    }
                    .foregroundStyle(.primary)
                }

                Button {
                    pendingImportTarget = (uid: snapshot.activeUid, sessionId: authSnapshot.sessionId)
                    isBackupImporterPresented = true
                } label: {
                    HStack(spacing: 12) {
                        SettingsIconBadge(
                            systemImage: "square.and.arrow.down.fill",
                            color: TodoColors.inboxTeal
                        )
                        Text("导入 JSON 备份")
                            .foregroundStyle(.primary)
                    }
                }
                .foregroundStyle(.primary)

                if let importFeedbackMessage {
                    SettingsSectionNoticeRow(
                        systemImage: importFeedbackIsError ? "exclamationmark.triangle.fill" : "checkmark.circle.fill",
                        text: importFeedbackMessage,
                        color: importFeedbackIsError ? TodoColors.overdueRed : TodoColors.todayGreen
                    )
                }

                if let exportErrorMessage {
                    SettingsSectionNoticeRow(
                        systemImage: "exclamationmark.triangle.fill",
                        text: exportErrorMessage,
                        color: TodoColors.overdueRed
                    )
                }

                if container != nil {
                    Button {
                        isCleanupSheetPresented = true
                    } label: {
                        HStack(spacing: 12) {
                            SettingsIconBadge(
                                systemImage: "trash.fill",
                                color: TodoColors.overdueRed
                            )
                            Text("清理已完成待办")
                                .foregroundStyle(.primary)
                        }
                    }
                    .foregroundStyle(.primary)
                    .accessibilityIdentifier("data_backup_cleanup_completed_button")
                }

                if let cleanupFeedbackMessage {
                    SettingsSectionNoticeRow(
                        systemImage: "checkmark.circle.fill",
                        text: cleanupFeedbackMessage,
                        color: TodoColors.todayGreen
                    )
                }
            } header: {
                Text("JSON 本地备份")
            } footer: {
                Text("仅导出或恢复当前分区（\(partitionLabel)）的清单与待办，导入时自动跳过已存在记录。JSON 备份仅包含任务文本与附件元数据，不包含图片文件本身。")
            }
            .sheet(isPresented: $isCleanupSheetPresented) {
                if let container {
                    CleanupCompletedSheet(container: container) { summary in
                        let attPart = summary.affectedAttachmentCount > 0 ? "，并同步清理 \(summary.affectedAttachmentCount) 个附件" : ""
                        cleanupFeedbackMessage = "已清理 \(summary.deletedCount) 条已完成待办\(attPart)。"
                    }
                }
            }

            if let migrationUrl = TodoConfig.microsoftImportUrl {
                Section {
                    Button {
                        openURL(migrationUrl)
                    } label: {
                        HStack(spacing: 12) {
                            SettingsIconBadge(
                                systemImage: "arrow.down.doc.fill",
                                color: TodoColors.plannedPurple
                            )
                            VStack(alignment: .leading, spacing: 2) {
                                Text("在网页版打开搬家向导")
                                    .foregroundStyle(.primary)
                                Text("支持按清单预览、去重补录与导出迁移报告")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                            Spacer()
                            SettingsExternalLinkTrailing()
                        }
                    }
                    .foregroundStyle(.primary)

                    if authSnapshot.status == .authenticated,
                       let microsoftSyncStore,
                       microsoftSyncStore.status?.connected == true
                    {
                        Button("断开并清理旧版云端授权", role: .destructive) {
                            Task { await microsoftSyncStore.disconnect() }
                        }
                        .disabled(microsoftSyncStore.isDisconnecting)

                        if let err = microsoftSyncStore.lastError {
                            Text(err)
                                .font(.caption)
                                .foregroundStyle(TodoColors.overdueRed)
                        }
                    }
                } header: {
                    Text("从微软 To Do 搬家")
                } footer: {
                    Text("通过网页版发起短时只读授权进行单向搬家，不会改动微软侧原有任务；完成后自动同步到本机。")
                }
                .task(id: "\(authSnapshot.uid ?? "")|\(authSnapshot.sessionId ?? "")") {
                    if authSnapshot.status == .authenticated, let microsoftSyncStore {
                        await microsoftSyncStore.refreshStatus()
                    }
                }
            }

            if let integrationsUrl = TodoConfig.integrationsUrl {
                Section {
                    Button {
                        openURL(integrationsUrl)
                    } label: {
                        HStack(spacing: 12) {
                            SettingsIconBadge(
                                systemImage: "rectangle.inset.filled",
                                color: TodoColors.plannedPurple
                            )
                            VStack(alignment: .leading, spacing: 2) {
                                Text("Dot. 墨水屏")
                                    .foregroundStyle(.primary)
                                Text("在网页版配置后自动同步待办摘要")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                            Spacer()
                            SettingsExternalLinkTrailing()
                        }
                    }
                    .foregroundStyle(.primary)
                } header: {
                    Text("外部集成")
                } footer: {
                    Text("在网页版完成绑定后，云端会在待办变更时向 Dot. 墨水屏推送摘要。")
                }
            }
        }
        .listStyle(.insetGrouped)
        .listSectionSpacing(.compact)
        .navigationTitle("数据与集成")
        .navigationBarTitleDisplayMode(.inline)
        .fileImporter(
            isPresented: $isBackupImporterPresented,
            allowedContentTypes: [.json],
            allowsMultipleSelection: false
        ) { result in
            handleBackupImportResult(result)
        }
        .onChange(of: snapshot.activeUid) { _, _ in
            clearPreparedBackup()
            importFeedbackMessage = nil
        }
        .onChange(of: authSnapshot.uid) { _, _ in
            clearPreparedBackup()
        }
        .onDisappear {
            clearPreparedBackup()
        }
    }

    private var partitionLabel: String {
        if authSnapshot.status == .guest {
            return "本地离线"
        }
        if let name = authSnapshot.displayName?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty {
            return name
        }
        return "当前云端账号"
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
