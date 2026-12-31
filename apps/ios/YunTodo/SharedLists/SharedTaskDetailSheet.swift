import SwiftUI

struct SharedTaskDetailSheet: View {
    let listId: String
    let initialTask: SharedTaskRecord
    let snapshot: SharedListSnapshot
    @Bindable var store: SharedListsStore
    let availableTags: [String]
    let onDeleted: () -> Void

    @Environment(\.dismiss) private var dismiss

    private enum FocusField: Hashable {
        case title
        case note
        case step(String)
    }

    private struct AutoSaveLoopResult {
        let succeeded: Bool
        let savedVersion: Int?
        let savedRevision: Int?
    }

    private enum FailedOperation {
        case save
        case delete
    }

    @FocusState private var focusedField: FocusField?

    @State private var title: String
    @State private var isCompleted: Bool
    @State private var originalStatus: String
    @State private var didEditStatus: Bool = false
    @State private var importance: String
    @State private var hasDueDate: Bool
    @State private var dueDate: Date
    @State private var originalDueDateTime: SharedTaskDueDate?
    @State private var didEditDueDate: Bool = false
    @State private var assigneeUid: String
    @State private var tags: [String]
    @State private var tagsDirty: Bool = false
    @State private var newTagText: String = ""
    @State private var noteText: String
    @State private var checklistItems: [SharedChecklistItem]
    @State private var stepNameDrafts: [String: String] = [:]
    @State private var linkedResources: [SharedLinkedResource]
    @State private var newChecklistTitle: String = ""
    @State private var newLinkUrl: String = ""
    @State private var newLinkLabel: String = ""

    @State private var capturedUid: String?
    @State private var capturedSessionId: String?
    @State private var capturedMembershipInstanceId: String?
    @State private var draftBaseVersion: Int
    @State private var draftRevision: Int = 0
    @State private var isDirty: Bool = false
    @State private var isSaving: Bool = false
    @State private var isClosing: Bool = false
    @State private var hasPendingSave: Bool = false
    @State private var pendingFinalIncludeTag: Bool = false
    @State private var pendingShowValidationError: Bool = false
    @State private var didCompleteFinalFlush: Bool = false
    @State private var didSaveOnce: Bool = false
    @State private var didDelete: Bool = false
    @State private var isSyncingFromTask: Bool = false
    @State private var debounceTask: Task<Void, Never>?
    @State private var saveLoopTask: Task<AutoSaveLoopResult, Never>?
    @State private var isConfirmingDelete: Bool = false
    @State private var failedOperation: FailedOperation = .save
    @State private var errorMessage: String?

    init(
        listId: String,
        initialTask: SharedTaskRecord,
        snapshot: SharedListSnapshot,
        store: SharedListsStore,
        availableTags: [String] = [],
        onDeleted: @escaping () -> Void
    ) {
        self.listId = listId
        self.initialTask = initialTask
        self.snapshot = snapshot
        self.store = store
        self.availableTags = availableTags
        self.onDeleted = onDeleted

        let recovered = store.recoverableDraft(listId: listId, taskId: initialTask.id)
        let val = recovered?.value ?? initialTask.value
        _title = State(initialValue: val?.title ?? "")
        _isCompleted = State(initialValue: val?.isCompleted ?? false)
        _originalStatus = State(initialValue: recovered?.originalStatus ?? val?.status ?? "notStarted")
        _didEditStatus = State(initialValue: recovered?.didEditStatus ?? false)
        _importance = State(initialValue: val?.importance ?? "normal")
        _originalDueDateTime = State(initialValue: recovered?.originalDueDateTime ?? val?.dueDateTime)
        _didEditDueDate = State(initialValue: recovered?.didEditDueDate ?? false)
        if let dueKey = val?.dueDateKey, let parsed = Self.parseDateKey(dueKey) {
            _hasDueDate = State(initialValue: true)
            _dueDate = State(initialValue: parsed)
        } else {
            _hasDueDate = State(initialValue: false)
            _dueDate = State(initialValue: Date())
        }
        _assigneeUid = State(initialValue: val?.assigneeUid ?? "")
        _tags = State(initialValue: TodoTagHelper.readTaskTags(val?.tags ?? []))
        _tagsDirty = State(initialValue: recovered != nil && val?.tags != nil)
        _noteText = State(initialValue: val?.body?.content ?? "")
        _checklistItems = State(initialValue: val?.checklistItems ?? [])
        _linkedResources = State(initialValue: val?.linkedResources ?? [])
        _draftBaseVersion = State(initialValue: recovered?.expectedVersion ?? initialTask.version)
        _capturedUid = State(initialValue: store.activeUid)
        _capturedSessionId = State(initialValue: store.activeSessionId)
        _capturedMembershipInstanceId = State(initialValue: recovered?.membershipInstanceId ?? snapshot.list.membershipInstanceId)
        _isDirty = State(initialValue: recovered != nil)
        let hasMatchingConflict = store.conflictState?.listId == listId && store.conflictState?.taskId == initialTask.id
        _errorMessage = State(initialValue: (recovered != nil && !hasMatchingConflict && recovered?.isConflict != true) ? "上次保存失败，已恢复未保存草稿，可重试" : nil)
    }

    var body: some View {
        let latestSnapshot = store.snapshotsByListId[listId] ?? snapshot
        let latestTask = latestSnapshot.tasks.first(where: { $0.id == initialTask.id }) ?? initialTask
        let activeMembers = latestSnapshot.members.filter(\.active)
        let activeConflict = (store.conflictState?.listId == listId && store.conflictState?.taskId == initialTask.id)
            ? store.conflictState
            : nil
        let canDelete = latestSnapshot.list.canDeleteTask(latestTask, currentUid: store.activeUid)

        NavigationStack {
            Form {
                if let activeConflict {
                    Section {
                        VStack(alignment: .leading, spacing: 8) {
                            Label("检测到版本冲突", systemImage: "exclamationmark.triangle.fill")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(TodoColors.overdueRed)
                            Text(activeConflict.message)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                            HStack(spacing: 10) {
                                Button("采用最新版本") {
                                    store.clearRecoverableDraft(listId: listId, taskId: initialTask.id)
                                    if let serverTask = activeConflict.serverTask {
                                        syncFromTask(serverTask)
                                    }
                                    store.clearConflict()
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.small)

                                Button("覆盖保存我的修改") {
                                    if let serverTask = activeConflict.serverTask {
                                        if !didEditStatus, let serverVal = serverTask.value {
                                            originalStatus = serverVal.status
                                            isCompleted = serverVal.isCompleted
                                        }
                                        if !didEditDueDate {
                                            originalDueDateTime = serverTask.value?.dueDateTime
                                        }
                                        draftBaseVersion = serverTask.version
                                    }
                                    store.clearConflict()
                                    scheduleAutoSave(immediate: true, showValidationError: true)
                                }
                                .buttonStyle(.borderedProminent)
                                .controlSize(.small)
                            }
                        }
                        .padding(.vertical, 4)
                    }
                }

                if let errorMessage, activeConflict == nil {
                    Section {
                        HStack(spacing: 8) {
                            Text(errorMessage)
                                .font(.caption)
                                .foregroundStyle(TodoColors.overdueRed)
                            Spacer()
                            Button("重试") {
                                if failedOperation == .delete {
                                    Task { await deleteTask() }
                                } else {
                                    scheduleAutoSave(immediate: true, showValidationError: true)
                                }
                            }
                            .font(.caption.weight(.medium))
                            .buttonStyle(.borderless)
                            Button("放弃并关闭") {
                                debounceTask?.cancel()
                                debounceTask = nil
                                store.clearRecoverableDraft(listId: listId, taskId: initialTask.id)
                                didCompleteFinalFlush = true
                                dismiss()
                            }
                            .font(.caption.weight(.medium))
                            .foregroundStyle(.secondary)
                            .buttonStyle(.borderless)
                        }
                    }
                }

                Section {
                    HStack(alignment: .top, spacing: 8) {
                        TaskCompletionCheckbox(
                            isCompleted: isCompleted,
                            accentColor: TodoColors.accent,
                            size: 24,
                            hitTargetSize: 44,
                            isImportant: importance == "high",
                            celebrationStyle: .firework,
                            accessibilityLabel: isCompleted ? "标记为未完成" : "标记为已完成"
                        ) {
                            isCompleted.toggle()
                            didEditStatus = true
                            markDirtyAndSave(immediate: true)
                            if !isCompleted {
                                TodoFeedbackEngine.shared.playTaskUncompleted()
                            }
                        }

                        TextField("待办标题", text: Binding(
                            get: { title },
                            set: { next in
                                guard !isSyncingFromTask else { return }
                                title = next
                                markDirtyAndSave(immediate: false)
                            }
                        ), axis: .vertical)
                        .font(.headline)
                        .strikethrough(isCompleted)
                        .foregroundStyle(isCompleted ? .secondary : .primary)
                        .focused($focusedField, equals: .title)
                        .submitLabel(.done)
                        .onSubmit {
                            if isDirty { scheduleAutoSave(immediate: true, showValidationError: true) }
                        }
                        .padding(.vertical, 10)

                        Button {
                            TodoFeedbackEngine.shared.playLightTap()
                            importance = (importance == "high") ? "normal" : "high"
                            markDirtyAndSave(immediate: true)
                        } label: {
                            Image(systemName: importance == "high" ? "star.fill" : "star")
                                .font(.title3)
                                .foregroundStyle(importance == "high" ? TodoColors.importantAmber : .secondary)
                                .contentTransition(.symbolEffect(.replace))
                                .frame(minWidth: 44, minHeight: 44)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.borderless)
                        .accessibilityLabel(importance == "high" ? "取消重要" : "设为重要")
                    }
                    .listRowInsets(EdgeInsets(top: 4, leading: 8, bottom: 4, trailing: 8))

                    let effectiveStatus: TodoStatus = didEditStatus
                        ? (isCompleted ? .completed : .notStarted)
                        : TodoStatus.fromWire(originalStatus)
                    if effectiveStatus.secondaryStatusLabel != nil {
                        LabeledContent("状态") {
                            TaskStatusBadge(status: effectiveStatus)
                        }
                        .accessibilityIdentifier("shared_task_detail_status_badge")
                    }
                }

                Section("协作与排期") {
                    Picker("指派成员", selection: Binding(
                        get: { assigneeUid },
                        set: { next in
                            guard !isSyncingFromTask, next != assigneeUid else { return }
                            assigneeUid = next
                            markDirtyAndSave(immediate: true)
                        }
                    )) {
                        Text("未指派").tag("")
                        ForEach(activeMembers) { member in
                            Text(displayName(for: member)).tag(member.uid)
                        }
                    }
                    Picker("重要程度", selection: Binding(
                        get: { importance },
                        set: { next in
                            guard !isSyncingFromTask, next != importance else { return }
                            importance = next
                            markDirtyAndSave(immediate: true)
                        }
                    )) {
                        Text("低").tag("low")
                        Text("普通").tag("normal")
                        Text("重要").tag("high")
                    }
                    Toggle("设置截止日期", isOn: Binding(
                        get: { hasDueDate },
                        set: { next in
                            guard !isSyncingFromTask, next != hasDueDate else { return }
                            hasDueDate = next
                            didEditDueDate = true
                            markDirtyAndSave(immediate: true)
                        }
                    ))
                    if hasDueDate {
                        DatePicker(
                            "日期",
                            selection: Binding(
                                get: { dueDate },
                                set: { next in
                                    guard !isSyncingFromTask else { return }
                                    dueDate = next
                                    didEditDueDate = true
                                    markDirtyAndSave(immediate: true)
                                }
                            ),
                            displayedComponents: .date
                        )
                    }
                }

                TaskTagsSection(
                    tags: tags,
                    availableTags: availableTags,
                    newTagText: $newTagText,
                    addTag: addTag,
                    removeTag: removeTag
                )

                Section {
                    ForEach(checklistItems) { item in
                        let rowIndex = checklistItems.firstIndex(where: { $0.id == item.id })
                        checklistRowView(for: item, rowIndex: rowIndex)
                    }
                    .onMove { source, destination in
                        checklistItems.move(fromOffsets: source, toOffset: destination)
                        markDirtyAndSave(immediate: true)
                    }

                    HStack {
                        TextField("新增子步骤…", text: $newChecklistTitle)
                            .submitLabel(.done)
                            .onSubmit { appendChecklistItem() }
                        Button("添加") { appendChecklistItem() }
                            .disabled(newChecklistTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                } header: {
                    HStack(spacing: 8) {
                        Text("子步骤")
                        if checklistItems.count > 1 {
                            Text("长按拖动排序")
                                .font(.caption2)
                                .foregroundStyle(.tertiary)
                        }
                    }
                    .textCase(nil)
                }

                Section("纯文本备注") {
                    TextEditor(text: Binding(
                        get: { noteText },
                        set: { next in
                            guard !isSyncingFromTask else { return }
                            noteText = next
                            markDirtyAndSave(immediate: false)
                        }
                    ))
                    .focused($focusedField, equals: .note)
                    .frame(minHeight: 88)
                }

                Section("参考链接（仅支持 HTTP/HTTPS）") {
                    ForEach(linkedResources, id: \.stableListId) { link in
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(link.displayName ?? link.webUrl)
                                    .font(.subheadline)
                                Text(link.webUrl)
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                            }
                            Spacer()
                            if let url = link.safeHttpURL {
                                Link(destination: url) {
                                    Image(systemName: "arrow.up.right.square")
                                }
                            }
                            Button(role: .destructive) {
                                linkedResources.removeAll { $0.stableListId == link.stableListId }
                                markDirtyAndSave(immediate: true)
                            } label: {
                                Image(systemName: "trash")
                                    .foregroundStyle(.secondary)
                            }
                            .buttonStyle(.plain)
                        }
                    }

                    TextField("链接地址 (https://...)", text: $newLinkUrl)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    HStack {
                        TextField("链接名称（可选）", text: $newLinkLabel)
                        Button("添加链接") { appendLink() }
                            .disabled(SharedInviteTokenParser.safeHttpURL(newLinkUrl) == nil)
                    }
                }

                Section("协作记录") {
                    LabeledContent("创建者", value: memberName(latestTask.createdByUid, in: latestSnapshot.members))
                    LabeledContent("最后更新", value: memberName(latestTask.updatedByUid, in: latestSnapshot.members))
                    if let completedUid = latestTask.completedByUid {
                        LabeledContent("完成者", value: memberName(completedUid, in: latestSnapshot.members))
                    }
                }

                if canDelete {
                    Section {
                        Button("删除此共享待办", role: .destructive) {
                            isConfirmingDelete = true
                        }
                        .disabled(isSaving)
                        .confirmationDialog("确认删除此待办？", isPresented: $isConfirmingDelete, titleVisibility: .visible) {
                            Button("删除待办", role: .destructive) {
                                Task { await deleteTask() }
                            }
                            Button("取消", role: .cancel) {}
                        }
                    }
                }
            }
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle("待办详情")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    if isSaving {
                        HStack(spacing: 6) {
                            ProgressView()
                                .controlSize(.small)
                            Text("保存中…")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    } else if didSaveOnce && !isDirty && errorMessage == nil && activeConflict == nil {
                        Text("已保存")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("完成") {
                        Task { @MainActor in
                            await flushAndDismiss()
                        }
                    }
                    .fontWeight(.semibold)
                    .disabled(isClosing)
                    .accessibilityIdentifier("shared_task_detail_done_button")
                }
            }
            .onChange(of: focusedField) { previous, current in
                if case .step(let stepId) = previous, current != .step(stepId) {
                    _ = commitSharedStepName(id: stepId)
                } else if previous != nil && current != previous && isDirty {
                    scheduleAutoSave(immediate: true, showValidationError: previous == .title)
                }
            }
            .onChange(of: latestTask) { _, updatedTask in
                if !isDirty && stepNameDrafts.isEmpty && !isSaving {
                    syncFromTask(updatedTask)
                }
            }
            .onDisappear {
                debounceTask?.cancel()
                debounceTask = nil
                handleDisappearFlush()
            }
        }
        .interactiveDismissDisabled(isSaving || isClosing || errorMessage != nil || activeConflict != nil)
        .completionFireworksHost()
    }

    @ViewBuilder
    private func checklistRowView(for item: SharedChecklistItem, rowIndex: Int?) -> some View {
        let stepBinding = Binding<String>(
            get: {
                stepNameDrafts[item.id] ?? checklistItems.first(where: { $0.id == item.id })?.displayName ?? item.displayName
            },
            set: { next in
                guard !isSyncingFromTask else { return }
                stepNameDrafts[item.id] = next
            }
        )
        HStack(alignment: .top, spacing: 8) {
            Button {
                if let idx = checklistItems.firstIndex(where: { $0.id == item.id }) {
                    checklistItems[idx].isChecked.toggle()
                    markDirtyAndSave(immediate: true)
                }
            } label: {
                Image(systemName: item.isChecked ? "checkmark.square.fill" : "square")
                    .foregroundStyle(item.isChecked ? TodoColors.todayGreen : .secondary)
            }
            .buttonStyle(.plain)
            .padding(.top, 2)

            TextField("子步骤", text: stepBinding, axis: .vertical)
                .focused($focusedField, equals: .step(item.id))
                .multilineTextAlignment(.leading)
                .frame(maxWidth: .infinity, alignment: .leading)
                .submitLabel(.done)
                .onSubmit {
                    if commitSharedStepName(id: item.id) {
                        focusedField = nil
                    }
                }
                .strikethrough(item.isChecked && focusedField != .step(item.id))

            Button(role: .destructive) {
                stepNameDrafts[item.id] = nil
                checklistItems.removeAll { $0.id == item.id }
                markDirtyAndSave(immediate: true)
            } label: {
                Image(systemName: "trash")
                    .foregroundStyle(.secondary)
            }
            .buttonStyle(.plain)
            .padding(.top, 2)
        }
        .accessibilityIdentifier("shared_checklist_row_\(item.id)")
        .accessibilityAction(named: "上移") {
            moveChecklistStep(id: item.id, delta: -1)
        }
        .accessibilityAction(named: "下移") {
            moveChecklistStep(id: item.id, delta: 1)
        }
        .contextMenu {
            if checklistItems.count > 1 {
                Button {
                    moveChecklistStep(id: item.id, delta: -1)
                } label: {
                    Label("上移", systemImage: "arrow.up")
                }
                .disabled((rowIndex ?? 0) <= 0)

                Button {
                    moveChecklistStep(id: item.id, delta: 1)
                } label: {
                    Label("下移", systemImage: "arrow.down")
                }
                .disabled((rowIndex ?? checklistItems.count - 1) >= checklistItems.count - 1)
            }
            Button(role: .destructive) {
                checklistItems.removeAll { $0.id == item.id }
                markDirtyAndSave(immediate: true)
            } label: {
                Label("删除", systemImage: "trash")
            }
        }
    }

    private func moveChecklistStep(id: String, delta: Int) {
        guard let idx = checklistItems.firstIndex(where: { $0.id == id }) else { return }
        let target = idx + delta
        guard checklistItems.indices.contains(target) else { return }
        checklistItems.swapAt(idx, target)
        markDirtyAndSave(immediate: true)
    }

    private func syncFromTask(_ task: SharedTaskRecord) {
        isSyncingFromTask = true
        defer { isSyncingFromTask = false }
        let val = task.value
        title = val?.title ?? ""
        isCompleted = val?.isCompleted ?? false
        originalStatus = val?.status ?? "notStarted"
        didEditStatus = false
        importance = val?.importance ?? "normal"
        originalDueDateTime = val?.dueDateTime
        didEditDueDate = false
        if let dueKey = val?.dueDateKey, let parsed = Self.parseDateKey(dueKey) {
            hasDueDate = true
            dueDate = parsed
        } else {
            hasDueDate = false
        }
        assigneeUid = val?.assigneeUid ?? ""
        tags = TodoTagHelper.readTaskTags(val?.tags ?? [])
        tagsDirty = false
        newTagText = ""
        noteText = val?.body?.content ?? ""
        checklistItems = val?.checklistItems ?? []
        stepNameDrafts.removeAll()
        linkedResources = val?.linkedResources ?? []
        draftBaseVersion = task.version
        isDirty = false
        failedOperation = .save
        errorMessage = nil
    }

    private func addTag(_ raw: String, fromSuggestion: Bool = false) {
        let merged = TodoTagHelper.mergeNewTag(existing: tags, rawInput: raw)
        if let error = merged.error {
            errorMessage = error
            return
        }
        if !fromSuggestion {
            newTagText = ""
        }
        guard merged.next != tags else { return }
        tags = merged.next
        tagsDirty = true
        markDirtyAndSave(immediate: true)
    }

    private func removeTag(_ tag: String) {
        let key = TodoTagHelper.tagKey(tag)
        let next = tags.filter { TodoTagHelper.tagKey($0) != key }
        guard next != tags else { return }
        tags = next
        tagsDirty = true
        markDirtyAndSave(immediate: true)
    }

    private var currentServerTask: SharedTaskRecord {
        let latestSnapshot = store.snapshotsByListId[listId] ?? snapshot
        return latestSnapshot.tasks.first(where: { $0.id == initialTask.id }) ?? initialTask
    }

    @discardableResult
    private func commitSharedStepName(id: String, scheduleSave: Bool = true) -> Bool {
        guard let raw = stepNameDrafts[id] else { return true }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            stepNameDrafts[id] = nil
            if !isDirty && stepNameDrafts.isEmpty {
                syncFromTask(currentServerTask)
            }
            return true
        }
        let scalarCount = trimmed.unicodeScalars.count
        if scalarCount > 512 {
            failedOperation = .save
            errorMessage = "子步骤最多 512 个字符（当前 \(scalarCount)）"
            return false
        }
        guard let idx = checklistItems.firstIndex(where: { $0.id == id }) else {
            stepNameDrafts[id] = nil
            if !isDirty && stepNameDrafts.isEmpty {
                syncFromTask(currentServerTask)
            }
            return true
        }
        if checklistItems[idx].displayName == trimmed {
            stepNameDrafts[id] = nil
            if !isDirty && stepNameDrafts.isEmpty {
                syncFromTask(currentServerTask)
            }
            return true
        }
        checklistItems[idx].displayName = trimmed
        stepNameDrafts[id] = nil
        if scheduleSave {
            markDirtyAndSave(immediate: true)
        } else {
            failedOperation = .save
            isDirty = true
            draftRevision += 1
        }
        return true
    }

    private func commitAllSharedStepDrafts(scheduleSave: Bool = false) -> Bool {
        var allValid = true
        for id in Array(stepNameDrafts.keys) {
            if !commitSharedStepName(id: id, scheduleSave: scheduleSave) {
                allValid = false
            }
        }
        return allValid
    }

    private func appendChecklistItem() {
        let trimmed = newChecklistTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let scalarCount = trimmed.unicodeScalars.count
        if scalarCount > 512 {
            failedOperation = .save
            errorMessage = "子步骤最多 512 个字符（当前 \(scalarCount)）"
            return
        }
        checklistItems.append(
            SharedChecklistItem(
                id: UUID().uuidString.lowercased(),
                displayName: trimmed,
                isChecked: false
            )
        )
        newChecklistTitle = ""
        markDirtyAndSave(immediate: true)
    }

    private func appendLink() {
        guard let safeUrl = SharedInviteTokenParser.safeHttpURL(newLinkUrl) else { return }
        let label = newLinkLabel.trimmingCharacters(in: .whitespacesAndNewlines)
        linkedResources.append(
            SharedLinkedResource(
                id: UUID().uuidString.lowercased(),
                webUrl: safeUrl.absoluteString,
                displayName: label.isEmpty ? nil : String(label.prefix(300))
            )
        )
        newLinkUrl = ""
        newLinkLabel = ""
        markDirtyAndSave(immediate: true)
    }

    private func markDirtyAndSave(immediate: Bool) {
        failedOperation = .save
        isDirty = true
        draftRevision += 1
        scheduleAutoSave(immediate: immediate, showValidationError: false)
    }

    private func scheduleAutoSave(immediate: Bool, showValidationError: Bool) {
        debounceTask?.cancel()
        debounceTask = nil
        guard !didDelete else { return }
        guard !(store.conflictState?.listId == listId && store.conflictState?.taskId == initialTask.id) else { return }
        if immediate {
            _ = startSaveLoopIfNeeded(showValidationError: showValidationError)
        } else {
            debounceTask = Task { @MainActor in
                try? await Task.sleep(nanoseconds: 600_000_000)
                guard !Task.isCancelled else { return }
                debounceTask = nil
                _ = startSaveLoopIfNeeded(showValidationError: false)
            }
        }
    }

    private func buildPayload(includePendingTag: Bool) -> (value: SharedTaskValue?, error: String?, hardError: Bool) {
        let trimmedTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedTitle.isEmpty else {
            return (nil, "待办标题不能为空", false)
        }
        if trimmedTitle.contains("\u{0}") || noteText.contains("\u{0}") {
            return (nil, "内容包含非法空字符", true)
        }

        let pendingTagRaw = includePendingTag ? newTagText.trimmingCharacters(in: .whitespacesAndNewlines) : ""
        var effectiveTags = tags
        var effectiveTagsDirty = tagsDirty
        if !pendingTagRaw.isEmpty {
            let merged = TodoTagHelper.mergeNewTag(existing: tags, rawInput: pendingTagRaw)
            if let error = merged.error {
                return (nil, error, true)
            }
            effectiveTags = merged.next
            if effectiveTags != tags {
                effectiveTagsDirty = true
            }
        }
        let cleanedNote = noteText.trimmingCharacters(in: .whitespacesAndNewlines)
        var cleanedChecklist: [SharedChecklistItem] = []
        cleanedChecklist.reserveCapacity(checklistItems.count)
        for item in checklistItems {
            let name = item.displayName.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !name.isEmpty else { continue }
            let scalarCount = name.unicodeScalars.count
            if scalarCount > 512 {
                return (nil, "子步骤最多 512 个字符（当前 \(scalarCount)）", true)
            }
            let id = item.id.trimmingCharacters(in: .whitespacesAndNewlines)
            cleanedChecklist.append(
                SharedChecklistItem(
                    id: id.isEmpty ? UUID().uuidString.lowercased() : id,
                    displayName: name,
                    isChecked: item.isChecked
                )
            )
        }
        let cleanedLinks = linkedResources.compactMap { link -> SharedLinkedResource? in
            guard let url = SharedInviteTokenParser.safeHttpURL(link.webUrl) else { return nil }
            let name = link.displayName?.trimmingCharacters(in: .whitespacesAndNewlines)
            return SharedLinkedResource(
                id: link.id,
                webUrl: url.absoluteString,
                displayName: (name?.isEmpty == false) ? name : nil
            )
        }

        let resolvedStatus: String = didEditStatus
            ? (isCompleted ? "completed" : "notStarted")
            : originalStatus
        let resolvedDueDateTime: SharedTaskDueDate? = didEditDueDate
            ? (hasDueDate
                ? SharedTaskDueDate(dateTime: "\(Self.formatDateKey(dueDate))T00:00:00", timeZone: TimeZone.current.identifier)
                : nil)
            : originalDueDateTime

        let resolvedTags: [String]? = if !effectiveTags.isEmpty {
            effectiveTags
        } else if effectiveTagsDirty {
            []
        } else {
            nil
        }

        let value = SharedTaskValue(
            title: String(trimmedTitle.prefix(500)),
            status: resolvedStatus,
            importance: importance,
            body: cleanedNote.isEmpty ? nil : SharedTaskBody(content: cleanedNote, contentType: "text"),
            dueDateTime: resolvedDueDateTime,
            checklistItems: cleanedChecklist.isEmpty ? nil : cleanedChecklist,
            linkedResources: cleanedLinks.isEmpty ? nil : cleanedLinks,
            assigneeUid: assigneeUid.isEmpty ? nil : assigneeUid,
            tags: resolvedTags
        )

        if SharedCopyProjection.exceedsPayloadLimit(value) {
            return (nil, "待办内容超过 32 KB 单条限制，请精简备注或子步骤", true)
        }
        return (value, nil, false)
    }

    @MainActor
    @discardableResult
    private func startSaveLoopIfNeeded(showValidationError: Bool) -> Task<AutoSaveLoopResult, Never>? {
        guard !didDelete else { return nil }
        if let existing = saveLoopTask {
            hasPendingSave = true
            pendingShowValidationError = pendingShowValidationError || showValidationError
            return existing
        }
        let loop = Task<AutoSaveLoopResult, Never> { @MainActor in
            let res = await runAutoSaveLoop(showValidationError: showValidationError)
            saveLoopTask = nil
            return res
        }
        saveLoopTask = loop
        return loop
    }

    @MainActor
    private func runAutoSaveLoop(showValidationError: Bool) async -> AutoSaveLoopResult {
        guard !didDelete else { return AutoSaveLoopResult(succeeded: true, savedVersion: nil, savedRevision: nil) }
        isSaving = true
        defer { isSaving = false }
        var showValidation = showValidationError
        var succeeded = false
        var lastSavedVersion: Int?
        var lastSavedRevision: Int?

        while true {
            hasPendingSave = false
            let includePendingTag = pendingFinalIncludeTag
            pendingFinalIncludeTag = false
            let showErr = showValidation || pendingShowValidationError
            pendingShowValidationError = false
            showValidation = false

            guard !didDelete else {
                return AutoSaveLoopResult(succeeded: true, savedVersion: lastSavedVersion, savedRevision: lastSavedRevision)
            }
            guard !(store.conflictState?.listId == listId && store.conflictState?.taskId == initialTask.id) else {
                return AutoSaveLoopResult(succeeded: false, savedVersion: lastSavedVersion, savedRevision: lastSavedRevision)
            }

            let built = buildPayload(includePendingTag: includePendingTag)
            if let validationError = built.error {
                if built.hardError || showErr {
                    failedOperation = .save
                    errorMessage = validationError
                }
                return AutoSaveLoopResult(succeeded: false, savedVersion: lastSavedVersion, savedRevision: lastSavedRevision)
            }
            guard let value = built.value else {
                return AutoSaveLoopResult(succeeded: false, savedVersion: lastSavedVersion, savedRevision: lastSavedRevision)
            }

            let submittedRevision = draftRevision
            let expectedVer = draftBaseVersion
            failedOperation = .save
            errorMessage = nil
            do {
                let outcome = try await store.mutateTask(
                    listId: listId,
                    taskId: initialTask.id,
                    expectedVersion: expectedVer,
                    value: value,
                    expectedUid: capturedUid,
                    expectedSessionId: capturedSessionId,
                    expectedMembershipInstanceId: capturedMembershipInstanceId
                )
                store.clearRecoverableDraft(listId: listId, taskId: initialTask.id)
                if let saved = outcome.task {
                    draftBaseVersion = saved.version
                    lastSavedVersion = saved.version
                    lastSavedRevision = submittedRevision
                    didSaveOnce = true
                    if draftRevision == submittedRevision && !hasPendingSave {
                        originalStatus = saved.value?.status ?? "notStarted"
                        didEditStatus = false
                        originalDueDateTime = saved.value?.dueDateTime
                        didEditDueDate = false
                        if includePendingTag, let savedTags = saved.value?.tags {
                            tags = TodoTagHelper.readTaskTags(savedTags)
                            tagsDirty = false
                            newTagText = ""
                        } else if includePendingTag {
                            newTagText = ""
                        }
                    }
                }
                succeeded = true
                if draftRevision == submittedRevision && !hasPendingSave {
                    isDirty = false
                    return AutoSaveLoopResult(succeeded: true, savedVersion: lastSavedVersion, savedRevision: lastSavedRevision)
                }
            } catch let apiError as SharedApiError {
                if apiError.code == "version_conflict" {
                    errorMessage = nil
                } else {
                    failedOperation = .save
                    errorMessage = apiError.localizedDescription
                }
                return AutoSaveLoopResult(succeeded: false, savedVersion: lastSavedVersion, savedRevision: lastSavedRevision)
            } catch {
                failedOperation = .save
                errorMessage = error.localizedDescription
                return AutoSaveLoopResult(succeeded: false, savedVersion: lastSavedVersion, savedRevision: lastSavedRevision)
            }
        }
        return AutoSaveLoopResult(succeeded: succeeded, savedVersion: lastSavedVersion, savedRevision: lastSavedRevision)
    }

    @MainActor
    private func flushAndDismiss() async {
        debounceTask?.cancel()
        debounceTask = nil
        if didDelete {
            didCompleteFinalFlush = true
            dismiss()
            return
        }
        guard commitAllSharedStepDrafts(scheduleSave: false) else {
            return
        }
        let hasConflict = store.conflictState?.listId == listId && store.conflictState?.taskId == initialTask.id
        let hasPendingTag = !newTagText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        if hasConflict {
            if !isDirty && !hasPendingTag {
                didCompleteFinalFlush = true
                dismiss()
            }
            return
        }
        if !isDirty && !hasPendingTag && saveLoopTask == nil && errorMessage == nil {
            didCompleteFinalFlush = true
            dismiss()
            return
        }
        let built = buildPayload(includePendingTag: true)
        if let validationError = built.error {
            failedOperation = .save
            errorMessage = validationError
            return
        }
        isClosing = true
        defer { isClosing = false }
        pendingFinalIncludeTag = true
        let ok: Bool
        if let running = startSaveLoopIfNeeded(showValidationError: true) {
            ok = await running.value.succeeded
        } else {
            ok = false
        }
        let stillConflicting = store.conflictState?.listId == listId && store.conflictState?.taskId == initialTask.id
        if ok && !isDirty && errorMessage == nil && !stillConflicting {
            store.clearRecoverableDraft(listId: listId, taskId: initialTask.id)
            didCompleteFinalFlush = true
            dismiss()
        }
    }

    private func handleDisappearFlush() {
        guard !didDelete, !didCompleteFinalFlush else { return }
        _ = commitAllSharedStepDrafts(scheduleSave: false)
        let hasPendingTag = !newTagText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        guard isDirty || hasPendingTag else { return }
        let built = buildPayload(includePendingTag: true)
        guard let value = built.value else { return }
        let existingLoop = saveLoopTask
        let targetListId = listId
        let targetTaskId = initialTask.id
        let fallbackVersion = draftBaseVersion
        let capturedRevision = draftRevision
        let targetUid = capturedUid
        let targetSessionId = capturedSessionId
        let targetMembershipInstanceId = capturedMembershipInstanceId
        let origStatus = originalStatus
        let editedStatus = didEditStatus
        let origDue = originalDueDateTime
        let editedDue = didEditDueDate
        let targetStore = store
        Task { @MainActor in
            let loopResult = await existingLoop?.value
            let expectedVersion = loopResult?.savedVersion ?? fallbackVersion
            if targetStore.conflictState?.listId == targetListId && targetStore.conflictState?.taskId == targetTaskId {
                targetStore.reportBackgroundSaveFailure(
                    listId: targetListId,
                    taskId: targetTaskId,
                    draft: value,
                    expectedVersion: expectedVersion,
                    membershipInstanceId: targetMembershipInstanceId,
                    originalStatus: origStatus,
                    didEditStatus: editedStatus,
                    originalDueDateTime: origDue,
                    didEditDueDate: editedDue,
                    isConflict: true,
                    message: nil,
                    expectedUid: targetUid,
                    expectedSessionId: targetSessionId
                )
                return
            }
            if loopResult?.succeeded == true && loopResult?.savedRevision == capturedRevision && !hasPendingTag {
                return
            }
            do {
                _ = try await targetStore.mutateTask(
                    listId: targetListId,
                    taskId: targetTaskId,
                    expectedVersion: expectedVersion,
                    value: value,
                    expectedUid: targetUid,
                    expectedSessionId: targetSessionId,
                    expectedMembershipInstanceId: targetMembershipInstanceId
                )
                targetStore.clearRecoverableDraft(listId: targetListId, taskId: targetTaskId)
            } catch let apiError as SharedApiError {
                targetStore.reportBackgroundSaveFailure(
                    listId: targetListId,
                    taskId: targetTaskId,
                    draft: value,
                    expectedVersion: expectedVersion,
                    membershipInstanceId: targetMembershipInstanceId,
                    originalStatus: origStatus,
                    didEditStatus: editedStatus,
                    originalDueDateTime: origDue,
                    didEditDueDate: editedDue,
                    isConflict: apiError.code == "version_conflict",
                    message: apiError.code == "version_conflict" ? nil : "保存「\(value.title)」失败：\(apiError.localizedDescription)",
                    expectedUid: targetUid,
                    expectedSessionId: targetSessionId
                )
            } catch {
                targetStore.reportBackgroundSaveFailure(
                    listId: targetListId,
                    taskId: targetTaskId,
                    draft: value,
                    expectedVersion: expectedVersion,
                    membershipInstanceId: targetMembershipInstanceId,
                    originalStatus: origStatus,
                    didEditStatus: editedStatus,
                    originalDueDateTime: origDue,
                    didEditDueDate: editedDue,
                    isConflict: false,
                    message: "保存「\(value.title)」失败：\(error.localizedDescription)",
                    expectedUid: targetUid,
                    expectedSessionId: targetSessionId
                )
            }
        }
    }

    private func deleteTask() async {
        debounceTask?.cancel()
        debounceTask = nil
        didDelete = true
        errorMessage = nil
        if let running = saveLoopTask {
            let res = await running.value
            if let v = res.savedVersion {
                draftBaseVersion = v
            }
        }
        isSaving = true
        defer { isSaving = false }
        do {
            _ = try await store.mutateTask(
                listId: listId,
                taskId: initialTask.id,
                expectedVersion: draftBaseVersion,
                value: nil,
                expectedUid: capturedUid,
                expectedSessionId: capturedSessionId,
                expectedMembershipInstanceId: capturedMembershipInstanceId
            )
            store.clearRecoverableDraft(listId: listId, taskId: initialTask.id)
            onDeleted()
            dismiss()
        } catch let apiError as SharedApiError {
            didDelete = false
            if apiError.code == "version_conflict" {
                errorMessage = nil
            } else {
                failedOperation = .delete
                errorMessage = apiError.localizedDescription
            }
        } catch {
            didDelete = false
            failedOperation = .delete
            errorMessage = error.localizedDescription
        }
    }

    private func displayName(for member: SharedListMember) -> String {
        let name = member.displayName?.trimmingCharacters(in: .whitespacesAndNewlines)
        return (name?.isEmpty == false ? name : nil) ?? String(member.uid.prefix(8))
    }

    private func memberName(_ uid: String, in members: [SharedListMember]) -> String {
        if let found = members.first(where: { $0.uid == uid }) {
            return displayName(for: found)
        }
        return String(uid.prefix(8))
    }

    private static func parseDateKey(_ key: String) -> Date? {
        let formatter = DateFormatter()
        formatter.calendar = Calendar(identifier: .gregorian)
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyy-MM-dd"
        return formatter.date(from: key)
    }

    private static func formatDateKey(_ date: Date) -> String {
        let formatter = DateFormatter()
        formatter.calendar = Calendar(identifier: .gregorian)
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyy-MM-dd"
        return formatter.string(from: date)
    }
}
