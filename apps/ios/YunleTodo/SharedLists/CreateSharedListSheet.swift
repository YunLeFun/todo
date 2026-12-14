import SwiftUI

struct CreateSharedListSheet: View {
    @Bindable var store: SharedListsStore
    let personalLists: [TodoListItem]
    let personalTasks: [TodoTaskItem]
    let onCreated: (_ listId: String) -> Void

    @Environment(\.dismiss) private var dismiss

    @State private var title: String = ""
    @State private var selectedSourceListId: String = ""
    @State private var includeCompletedTasks: Bool = false
    @State private var isSubmitting: Bool = false
    @State private var errorMessage: String?
    @State private var retryPlan: RetryPlan?

    private struct RetryPlan {
        let uid: String
        let sessionId: String?
        let listId: String
        var listCreated: Bool
        let title: String
        let tasks: [SharedProjectedTask]
        var nextTaskIndex: Int
    }

    var body: some View {
        let sourceTasks: [TodoTaskItem] = {
            guard !selectedSourceListId.isEmpty else { return [] }
            return personalTasks.filter { task in
                guard task.value.listId == selectedSourceListId else { return false }
                return includeCompletedTasks || !task.value.isCompleted
            }
        }()
        let projection = SharedCopyProjection.projectPersonalTasks(sourceTasks)

        NavigationStack {
            Form {
                Section("共享清单名称") {
                    TextField("例如：旅行筹备、装修采购、项目冲刺", text: $title)
                        .disabled(isSubmitting)
                }

                if !personalLists.isEmpty {
                    Section("从个人清单复制（可选）") {
                        Picker("来源清单", selection: $selectedSourceListId) {
                            Text("创建空白共享清单").tag("")
                            ForEach(personalLists) { list in
                                Text(list.value.title).tag(list.id)
                            }
                        }
                        .onChange(of: selectedSourceListId) { _, newListId in
                            retryPlan = nil
                            if title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                               let found = personalLists.first(where: { $0.id == newListId })
                            {
                                title = "\(found.value.title)（共享）"
                            }
                        }

                        if !selectedSourceListId.isEmpty {
                            Toggle("包含已完成待办", isOn: $includeCompletedTasks)
                                .onChange(of: includeCompletedTasks) { _, _ in
                                    retryPlan = nil
                                }
                        }
                    }

                    if !selectedSourceListId.isEmpty {
                        Section("复制预览") {
                            LabeledContent("预计带入", value: "\(projection.included.count) 项待办")
                            ForEach(projection.downgradeSummaryLines, id: \.self) { line in
                                Text("• \(line)")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }
                }
            }
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle("新建共享清单")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(isSubmitting ? "创建中…" : "创建") {
                        Task { await submit(projection: projection) }
                    }
                    .fontWeight(.semibold)
                    .disabled(isSubmitting || title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
            .alert("创建失败", isPresented: Binding(
                get: { errorMessage != nil },
                set: { if !$0 { errorMessage = nil } }
            )) {
                Button("确定", role: .cancel) { errorMessage = nil }
            } message: {
                Text(errorMessage ?? "")
            }
        }
    }

    private func submit(projection: SharedCopyProjectionResult) async {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let uid = store.activeUid else { return }
        let sessionId = store.activeSessionId

        var plan: RetryPlan
        if let existing = retryPlan,
           existing.uid == uid,
           existing.sessionId == sessionId,
           existing.title == trimmed
        {
            plan = existing
        } else {
            plan = RetryPlan(
                uid: uid,
                sessionId: sessionId,
                listId: UUID().uuidString.lowercased(),
                listCreated: false,
                title: trimmed,
                tasks: projection.included,
                nextTaskIndex: 0
            )
            retryPlan = plan
        }

        isSubmitting = true
        defer { isSubmitting = false }

        do {
            if !plan.listCreated {
                guard store.activeUid == plan.uid && store.activeSessionId == plan.sessionId else { return }
                _ = try await store.createSharedListIdempotent(
                    id: plan.listId,
                    title: plan.title,
                    expectedUid: plan.uid,
                    expectedSessionId: plan.sessionId
                )
                plan.listCreated = true
                retryPlan = plan
            }

            while plan.nextTaskIndex < plan.tasks.count {
                guard store.activeUid == plan.uid && store.activeSessionId == plan.sessionId else { return }
                let projected = plan.tasks[plan.nextTaskIndex]
                _ = try await store.mutateTask(
                    listId: plan.listId,
                    taskId: projected.taskId,
                    expectedVersion: 0,
                    value: projected.value,
                    mutationId: projected.mutationId,
                    expectedUid: plan.uid,
                    expectedSessionId: plan.sessionId
                )
                plan.nextTaskIndex += 1
                retryPlan = plan
            }

            await store.refreshSnapshot(listId: plan.listId, force: true)
            onCreated(plan.listId)
            dismiss()
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
