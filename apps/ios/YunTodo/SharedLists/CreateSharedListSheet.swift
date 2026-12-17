import SwiftUI

struct CreateSharedListSheet: View {
    @Bindable var store: SharedListsStore
    let personalLists: [TodoListItem]
    let personalTasks: [TodoTaskItem]
    let request: CreateSharedListRequest?
    let onCreated: (_ listId: String, _ fromQuickCopy: Bool, _ isPartial: Bool) -> Void

    @Environment(\.dismiss) private var dismiss

    @State private var title: String
    @State private var selectedSourceListId: String
    @State private var lastAutoPrefilledTitle: String
    @State private var missingSourceWarning: Bool
    @State private var includeCompletedTasks: Bool = false
    @State private var isSubmitting: Bool = false
    @State private var errorMessage: String?
    @State private var pendingCreateId: String = UUID().uuidString.lowercased()
    @State private var retryPlan: RetryPlan?

    private struct RetryPlan {
        let uid: String
        let sessionId: String?
        let origin: CreateSharedOrigin
        let listId: String
        var listCreated: Bool
        let title: String
        let tasks: [SharedProjectedTask]
        var nextTaskIndex: Int
    }

    init(
        store: SharedListsStore,
        personalLists: [TodoListItem],
        personalTasks: [TodoTaskItem],
        request: CreateSharedListRequest? = nil,
        onCreated: @escaping (_ listId: String, _ fromQuickCopy: Bool, _ isPartial: Bool) -> Void
    ) {
        self.store = store
        self.personalLists = personalLists
        self.personalTasks = personalTasks
        self.request = request
        self.onCreated = onCreated

        if let requestedSourceId = request?.sourceListId {
            if let found = personalLists.first(where: { $0.id == requestedSourceId }) {
                let prefilled = SharedCopyProjection.buildSharedCopyTitle(found.value.title)
                _selectedSourceListId = State(initialValue: found.id)
                _title = State(initialValue: prefilled)
                _lastAutoPrefilledTitle = State(initialValue: prefilled)
                _missingSourceWarning = State(initialValue: false)
            } else {
                _selectedSourceListId = State(initialValue: "")
                _title = State(initialValue: "")
                _lastAutoPrefilledTitle = State(initialValue: "")
                _missingSourceWarning = State(initialValue: true)
            }
        } else {
            _selectedSourceListId = State(initialValue: "")
            _title = State(initialValue: "")
            _lastAutoPrefilledTitle = State(initialValue: "")
            _missingSourceWarning = State(initialValue: false)
        }
    }

    private var inputsLocked: Bool {
        isSubmitting || retryPlan?.listCreated == true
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
            List {
                Section {
                    VStack(spacing: 10) {
                        ZStack {
                            Circle()
                                .fill(TodoColors.accent.opacity(0.14))
                                .frame(width: 50, height: 50)
                            Image(systemName: "person.2.badge.plus")
                                .font(.title2.weight(.semibold))
                                .foregroundStyle(TodoColors.accent)
                        }

                        Text(selectedSourceListId.isEmpty ? "新建共享清单" : "复制为共享清单")
                            .font(.title3.weight(.bold))

                        Text("独立协作空间，原个人清单保持不变")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 4)
                }
                .listRowBackground(Color.clear)
                .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 4, trailing: 16))

                Section("共享清单名称") {
                    TextField("例如：旅行筹备、装修采购、项目冲刺", text: $title)
                        .disabled(inputsLocked)
                        .onChange(of: title) { _, _ in
                            if !inputsLocked && retryPlan?.listCreated != true {
                                retryPlan = nil
                                pendingCreateId = UUID().uuidString.lowercased()
                            }
                        }
                }

                if !personalLists.isEmpty || missingSourceWarning {
                    Section {
                        if missingSourceWarning {
                            VStack(alignment: .leading, spacing: 6) {
                                Text("来源清单已不存在，请重新选择或改为创建空白共享清单。")
                                    .font(.caption)
                                    .foregroundStyle(TodoColors.importantAmber)
                                Button("改为创建空白共享清单") {
                                    selectedSourceListId = ""
                                    missingSourceWarning = false
                                    retryPlan = nil
                                    pendingCreateId = UUID().uuidString.lowercased()
                                }
                                .font(.caption.weight(.medium))
                                .disabled(inputsLocked)
                            }
                        }
                        if !personalLists.isEmpty {
                            Picker("来源清单", selection: $selectedSourceListId) {
                                Text("创建空白共享清单").tag("")
                                ForEach(personalLists) { list in
                                    Text(list.value.title).tag(list.id)
                                }
                            }
                            .disabled(inputsLocked)
                            .onChange(of: selectedSourceListId) { _, newListId in
                                retryPlan = nil
                                pendingCreateId = UUID().uuidString.lowercased()
                                if !newListId.isEmpty {
                                    missingSourceWarning = false
                                }
                                let trimmedTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
                                if trimmedTitle.isEmpty || title == lastAutoPrefilledTitle {
                                    if let found = personalLists.first(where: { $0.id == newListId }) {
                                        let prefilled = SharedCopyProjection.buildSharedCopyTitle(found.value.title)
                                        title = prefilled
                                        lastAutoPrefilledTitle = prefilled
                                    } else if title == lastAutoPrefilledTitle {
                                        title = ""
                                        lastAutoPrefilledTitle = ""
                                    }
                                }
                            }

                            if !selectedSourceListId.isEmpty {
                                Toggle("包含已完成待办", isOn: $includeCompletedTasks)
                                    .disabled(inputsLocked)
                                    .onChange(of: includeCompletedTasks) { _, _ in
                                        retryPlan = nil
                                        pendingCreateId = UUID().uuidString.lowercased()
                                    }
                            }
                        }
                    } header: {
                        Text("从个人清单复制（可选）")
                    } footer: {
                        Text("原个人清单会保留，两份清单各自更新。")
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

                if let plan = retryPlan, plan.listCreated, plan.nextTaskIndex < plan.tasks.count {
                    Section("部分复制未完成") {
                        Text("共享清单已创建，已复制 \(plan.nextTaskIndex)/\(plan.tasks.count) 项，剩余 \(plan.tasks.count - plan.nextTaskIndex) 项可重试。")
                            .font(.caption)
                            .foregroundStyle(TodoColors.importantAmber)
                        Button("打开已创建的清单") {
                            Task { await openPartiallyCreated(plan: plan) }
                        }
                        .disabled(isSubmitting)
                    }
                }
            }
            .listStyle(.insetGrouped)
            .scrollDismissesKeyboard(.interactively)
            .interactiveDismissDisabled(inputsLocked)
            .navigationTitle(selectedSourceListId.isEmpty ? "新建共享清单" : "复制为共享清单")
            .navigationBarTitleDisplayMode(.inline)
            .onChange(of: personalLists.map(\.id)) { _, validIds in
                guard !inputsLocked, !selectedSourceListId.isEmpty else { return }
                if !validIds.contains(selectedSourceListId) {
                    selectedSourceListId = ""
                    missingSourceWarning = true
                    if title == lastAutoPrefilledTitle {
                        title = ""
                        lastAutoPrefilledTitle = ""
                    }
                }
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }
                        .disabled(isSubmitting)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(submitButtonTitle) {
                        Task { await submit(projection: projection) }
                    }
                    .fontWeight(.semibold)
                    .disabled(
                        isSubmitting
                            || (missingSourceWarning && retryPlan?.listCreated != true)
                            || (title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && retryPlan?.listCreated != true)
                    )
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

    private var submitButtonTitle: String {
        if isSubmitting {
            return "创建中…"
        }
        if retryPlan?.listCreated == true {
            return "重试未完成复制"
        }
        return selectedSourceListId.isEmpty ? "创建" : "复制并创建"
    }

    private func isExpectedSessionValid(uid: String, sessionId: String?) -> Bool {
        store.activeUid == uid && store.activeSessionId == sessionId
    }

    private func openPartiallyCreated(plan: RetryPlan) async {
        guard !isSubmitting else { return }
        guard isExpectedSessionValid(uid: plan.uid, sessionId: plan.sessionId) else {
            errorMessage = "当前登录账号已变更，无法打开原账号刚创建的清单"
            return
        }
        isSubmitting = true
        defer { isSubmitting = false }
        await store.refreshSnapshot(listId: plan.listId, force: true)
        guard isExpectedSessionValid(uid: plan.uid, sessionId: plan.sessionId) else {
            errorMessage = "当前登录账号已变更，已取消跳转"
            return
        }
        onCreated(plan.listId, false, true)
        dismiss()
    }

    private func submit(projection: SharedCopyProjectionResult) async {
        if let req = request, !isExpectedSessionValid(uid: req.uid, sessionId: req.sessionId) {
            errorMessage = "当前登录状态已变更，请关闭后重试"
            return
        }
        guard let uid = store.activeUid else {
            errorMessage = "请先登录云乐坊账号后再创建共享清单"
            return
        }
        let sessionId = store.activeSessionId

        var plan: RetryPlan
        if let existing = retryPlan, existing.listCreated {
            guard isExpectedSessionValid(uid: existing.uid, sessionId: existing.sessionId) else {
                errorMessage = "当前登录账号已变更，已中止重试以免跨账号写入"
                return
            }
            plan = existing
        } else {
            let trimmed = title.replacingOccurrences(of: "\u{0000}", with: "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return }
            guard trimmed.unicodeScalars.count <= SharedCopyProjection.maxListTitleCodePoints else {
                errorMessage = "共享清单名称不能超过 \(SharedCopyProjection.maxListTitleCodePoints) 个字符"
                return
            }
            if !selectedSourceListId.isEmpty && !personalLists.contains(where: { $0.id == selectedSourceListId }) {
                missingSourceWarning = true
                errorMessage = "来源清单已不存在，请重新选择或改为创建空白共享清单"
                return
            }
            let resolvedOrigin: CreateSharedOrigin = (request?.origin == .quickCopy && !selectedSourceListId.isEmpty) ? .quickCopy : .new
            plan = RetryPlan(
                uid: uid,
                sessionId: sessionId,
                origin: resolvedOrigin,
                listId: pendingCreateId,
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
                guard isExpectedSessionValid(uid: plan.uid, sessionId: plan.sessionId) else {
                    errorMessage = "当前登录账号已变更，已中止创建"
                    return
                }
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
                guard isExpectedSessionValid(uid: plan.uid, sessionId: plan.sessionId) else {
                    errorMessage = "当前登录账号已变更，已中止复制以免写入其他账号"
                    return
                }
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
            guard isExpectedSessionValid(uid: plan.uid, sessionId: plan.sessionId) else {
                errorMessage = "当前登录账号已变更，已取消跳转"
                return
            }
            onCreated(plan.listId, plan.origin == .quickCopy, false)
            dismiss()
        } catch {
            if plan.listCreated && plan.nextTaskIndex < plan.tasks.count {
                errorMessage = "共享清单已创建，已复制 \(plan.nextTaskIndex)/\(plan.tasks.count) 项，失败原因：\(error.localizedDescription)"
            } else {
                errorMessage = error.localizedDescription
            }
        }
    }
}
