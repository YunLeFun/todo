import SwiftUI

struct CleanupCompletedSheet: View {
    let container: TodoAppContainer
    var onCleaned: ((CompletedCleanupExecutionSummary) -> Void)? = nil

    @Environment(\.dismiss) private var dismiss

    @State private var selectedPreset: CompletedCleanupPreset = .days90
    @State private var previewSummary: CompletedCleanupExecutionSummary?
    @State private var isLoadingPreview = false
    @State private var previewError: String?
    @State private var isCleaning = false
    @State private var executeError: String?
    @State private var requestSeq = 0

    private var isAuthenticated: Bool {
        container.authSnapshot.status == .authenticated
    }

    private var localCompletedCount: Int {
        container.repository.snapshot.tasks.filter { $0.value.status == .completed }.count
    }

    private var canConfirm: Bool {
        !isCleaning
            && !isLoadingPreview
            && previewError == nil
            && (previewSummary?.matchedCount ?? 0) > 0
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    if isAuthenticated, let entitlements = container.entitlements {
                        let used = entitlements.usage.totalLiveTasks
                        let completed = max(0, used - entitlements.usage.activeTasks)
                        if let maxTasks = entitlements.limits.maxTasks {
                            LabeledContent("当前待办用量") {
                                Text("\(used) / \(maxTasks)")
                                    .monospacedDigit()
                            }
                        } else {
                            LabeledContent("当前待办数量") {
                                Text("\(used)")
                                    .monospacedDigit()
                            }
                        }
                        LabeledContent("其中已完成") {
                            Text("\(completed) 条")
                                .monospacedDigit()
                        }
                    } else {
                        LabeledContent("本地已完成待办") {
                            Text("\(localCompletedCount) 条")
                                .monospacedDigit()
                        }
                    }
                } header: {
                    Text("用量概览")
                }

                Section {
                    Picker("清理范围", selection: $selectedPreset) {
                        ForEach(CompletedCleanupPreset.allCases) { preset in
                            Text(preset.title).tag(preset)
                        }
                    }
                    #if os(iOS)
                    .pickerStyle(.inline)
                    #else
                    .pickerStyle(.radioGroup)
                    #endif
                    .labelsHidden()
                    .disabled(isCleaning)
                    .accessibilityIdentifier("cleanup_completed_preset_picker")
                } header: {
                    Text("选择清理范围")
                } footer: {
                    Text(selectedPreset.subtitle)
                }

                Section {
                    if isLoadingPreview {
                        HStack(spacing: 8) {
                            ProgressView()
                                .controlSize(.small)
                            Text("正在统计预计清理数量…")
                                .foregroundStyle(.secondary)
                        }
                    } else if let previewError {
                        Text(previewError)
                            .foregroundStyle(TodoColors.overdueRed)
                            .font(.callout)
                    } else if let previewSummary {
                        VStack(alignment: .leading, spacing: 4) {
                            if previewSummary.affectedAttachmentCount > 0 {
                                Text("预计清理 \(previewSummary.matchedCount) 条已完成待办，以及 \(previewSummary.affectedAttachmentCount) 个关联图片附件。")
                                    .monospacedDigit()
                            } else {
                                Text("预计清理 \(previewSummary.matchedCount) 条已完成待办。")
                                    .monospacedDigit()
                            }
                            if previewSummary.matchedCount == 0 {
                                Text("当前时间范围内没有可清理的已完成待办。")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }
                        .accessibilityIdentifier("cleanup_completed_preview_text")
                    }
                } header: {
                    Text("预计影响")
                }

                Section {
                    VStack(alignment: .leading, spacing: 6) {
                        if isAuthenticated {
                            Text("• 清理结果会同步删除所有设备上的对应记录，且无法撤销。")
                        } else {
                            Text("• 将永久删除当前本地分区中符合条件的已完成待办，且无法撤销。")
                        }
                        Text("• 关联图片附件将同步删除并释放存储空间。")
                        Text("• 如需留档，请先在「数据与集成」中导出 JSON 备份（JSON 备份仅包含任务文本与附件元数据，不包含图片文件本身）。")
                    }
                    .font(.caption)
                    .foregroundStyle(.secondary)

                    if let executeError {
                        Text(executeError)
                            .font(.caption)
                            .foregroundStyle(TodoColors.overdueRed)
                    }
                } header: {
                    Text("删除前请确认")
                }
            }
            #if os(macOS)
            .formStyle(.grouped)
            .frame(minWidth: 440, minHeight: 420)
            #endif
            .navigationTitle("清理已完成待办")
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") {
                        dismiss()
                    }
                    .disabled(isCleaning)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(role: .destructive) {
                        Task { await runCleanup() }
                    } label: {
                        if isCleaning {
                            ProgressView()
                                .controlSize(.small)
                        } else {
                            Text("确认清理")
                        }
                    }
                    .disabled(!canConfirm)
                    .accessibilityIdentifier("cleanup_completed_confirm_button")
                }
            }
            .task(id: "\(selectedPreset.rawValue)|\(container.authSnapshot.uid ?? "")|\(container.authSnapshot.sessionId ?? "")") {
                await loadPreview()
            }
        }
    }

    private func loadPreview() async {
        requestSeq += 1
        let seq = requestSeq
        isLoadingPreview = true
        previewError = nil
        executeError = nil
        defer {
            if seq == requestSeq {
                isLoadingPreview = false
            }
        }
        do {
            let summary = try await container.previewCompletedCleanup(preset: selectedPreset)
            if seq == requestSeq {
                previewSummary = summary
            }
        } catch {
            if seq == requestSeq {
                previewSummary = nil
                previewError = (error as? LocalizedError)?.errorDescription ?? "无法获取预计清理数量，请稍后重试"
            }
        }
    }

    private func runCleanup() async {
        guard canConfirm else { return }
        isCleaning = true
        executeError = nil
        defer { isCleaning = false }
        do {
            let summary = try await container.executeCompletedCleanup(preset: selectedPreset)
            onCleaned?(summary)
            dismiss()
        } catch {
            executeError = (error as? LocalizedError)?.errorDescription ?? "清理已完成待办失败，请稍后重试"
        }
    }
}
