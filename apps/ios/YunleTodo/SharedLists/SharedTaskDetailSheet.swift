import SwiftUI

struct SharedTaskDetailSheet: View {
    let listId: String
    let initialTask: SharedTaskRecord
    let snapshot: SharedListSnapshot
    @Bindable var store: SharedListsStore
    let availableCategories: [String]
    let onDeleted: () -> Void

    @Environment(\.dismiss) private var dismiss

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
    @State private var categories: [String]
    @State private var categoriesDirty: Bool = false
    @State private var newCategoryText: String = ""
    @State private var noteText: String
    @State private var checklistItems: [SharedChecklistItem]
    @State private var linkedResources: [SharedLinkedResource]
    @State private var newChecklistTitle: String = ""
    @State private var newLinkUrl: String = ""
    @State private var newLinkLabel: String = ""

    @State private var draftBaseVersion: Int
    @State private var isDirty: Bool = false
    @State private var isSaving: Bool = false
    @State private var isConfirmingDelete: Bool = false
    @State private var errorMessage: String?

    private struct DraftValues: Equatable {
        let title: String
        let isCompleted: Bool
        let importance: String
        let dueDateKey: String?
        let assigneeUid: String
        let categories: [String]
        let newCategoryText: String
        let categoriesDirty: Bool
        let noteText: String
        let checklistItems: [SharedChecklistItem]
        let linkedResources: [SharedLinkedResource]
    }

    init(
        listId: String,
        initialTask: SharedTaskRecord,
        snapshot: SharedListSnapshot,
        store: SharedListsStore,
        availableCategories: [String] = [],
        onDeleted: @escaping () -> Void
    ) {
        self.listId = listId
        self.initialTask = initialTask
        self.snapshot = snapshot
        self.store = store
        self.availableCategories = availableCategories
        self.onDeleted = onDeleted

        let val = initialTask.value
        _title = State(initialValue: val?.title ?? "")
        _isCompleted = State(initialValue: val?.isCompleted ?? false)
        _originalStatus = State(initialValue: val?.status ?? "notStarted")
        _importance = State(initialValue: val?.importance ?? "normal")
        _originalDueDateTime = State(initialValue: val?.dueDateTime)
        if let dueKey = val?.dueDateKey, let parsed = Self.parseDateKey(dueKey) {
            _hasDueDate = State(initialValue: true)
            _dueDate = State(initialValue: parsed)
        } else {
            _hasDueDate = State(initialValue: false)
            _dueDate = State(initialValue: Date())
        }
        _assigneeUid = State(initialValue: val?.assigneeUid ?? "")
        _categories = State(initialValue: TodoCategoryHelper.readTaskCategories(val?.categories ?? []))
        _noteText = State(initialValue: val?.body?.content ?? "")
        _checklistItems = State(initialValue: val?.checklistItems ?? [])
        _linkedResources = State(initialValue: val?.linkedResources ?? [])
        _draftBaseVersion = State(initialValue: initialTask.version)
    }

    var body: some View {
        let latestSnapshot = store.snapshotsByListId[listId] ?? snapshot
        let latestTask = latestSnapshot.tasks.first(where: { $0.id == initialTask.id }) ?? initialTask
        let activeMembers = latestSnapshot.members.filter(\.active)
        let activeConflict = (store.conflictState?.listId == listId && store.conflictState?.taskId == initialTask.id)
            ? store.conflictState
            : nil
        let canDelete = latestSnapshot.list.role == .owner || latestTask.createdByUid == store.activeUid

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
                                    if let serverTask = activeConflict.serverTask {
                                        syncFromTask(serverTask)
                                    }
                                    store.clearConflict()
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.small)

                                Button("覆盖保存我的修改") {
                                    if let serverTask = activeConflict.serverTask {
                                        draftBaseVersion = serverTask.version
                                    }
                                    store.clearConflict()
                                    Task { await saveChanges() }
                                }
                                .buttonStyle(.borderedProminent)
                                .controlSize(.small)
                            }
                        }
                        .padding(.vertical, 4)
                    }
                }

                Section {
                    HStack(alignment: .top, spacing: 10) {
                        Button {
                            isCompleted.toggle()
                            didEditStatus = true
                            isDirty = true
                            if isCompleted {
                                TodoFeedbackEngine.shared.playTaskCompleted()
                            } else {
                                TodoFeedbackEngine.shared.playTaskUncompleted()
                            }
                        } label: {
                            Image(systemName: isCompleted ? "checkmark.circle.fill" : "circle")
                                .font(.title2)
                                .foregroundStyle(isCompleted ? TodoColors.todayGreen : .secondary)
                                .contentTransition(.symbolEffect(.replace))
                                .frame(minWidth: 44, minHeight: 44)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.borderless)
                        .accessibilityLabel(isCompleted ? "标记为未完成" : "标记为已完成")

                        TextField("待办标题", text: Binding(
                            get: { title },
                            set: { title = $0; isDirty = true }
                        ), axis: .vertical)
                        .font(.headline)
                        .strikethrough(isCompleted)
                        .foregroundStyle(isCompleted ? .secondary : .primary)
                        .padding(.vertical, 10)

                        Button {
                            TodoFeedbackEngine.shared.playLightTap()
                            importance = (importance == "high") ? "normal" : "high"
                            isDirty = true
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
                }

                Section("协作与排期") {
                    Picker("指派成员", selection: Binding(
                        get: { assigneeUid },
                        set: { assigneeUid = $0; isDirty = true }
                    )) {
                        Text("未指派").tag("")
                        ForEach(activeMembers) { member in
                            Text(displayName(for: member)).tag(member.uid)
                        }
                    }
                    Picker("重要程度", selection: Binding(
                        get: { importance },
                        set: { importance = $0; isDirty = true }
                    )) {
                        Text("低").tag("low")
                        Text("普通").tag("normal")
                        Text("重要").tag("high")
                    }
                    Toggle("设置截止日期", isOn: Binding(
                        get: { hasDueDate },
                        set: { hasDueDate = $0; didEditDueDate = true; isDirty = true }
                    ))
                    if hasDueDate {
                        DatePicker(
                            "日期",
                            selection: Binding(
                                get: { dueDate },
                                set: { dueDate = $0; didEditDueDate = true; isDirty = true }
                            ),
                            displayedComponents: .date
                        )
                    }
                }

                Section("标签（\(categories.count)/\(TodoCategoryHelper.maxCount)）") {
                    if !categories.isEmpty {
                        FlowLayout(spacing: 8, lineSpacing: 6) {
                            ForEach(categories, id: \.self) { tag in
                                HStack(spacing: 5) {
                                    Circle()
                                        .fill(TodoColors.categoryAccentColor(for: tag))
                                        .frame(width: 7, height: 7)
                                    Text("#\(tag)")
                                        .font(.caption.weight(.medium))
                                    Button {
                                        removeCategoryTag(tag)
                                    } label: {
                                        Image(systemName: "xmark.circle.fill")
                                            .font(.caption2)
                                    }
                                    .buttonStyle(.borderless)
                                    .accessibilityLabel("移除标签 \(tag)")
                                }
                                .foregroundStyle(.primary)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 5)
                                .background(Color(.secondarySystemBackground), in: Capsule())
                            }
                        }
                    }

                    HStack(spacing: 8) {
                        TextField(
                            categories.count >= TodoCategoryHelper.maxCount
                                ? "已达 \(TodoCategoryHelper.maxCount) 个标签上限"
                                : "添加标签（如 工作 / 红色类别）",
                            text: $newCategoryText
                        )
                        .disabled(categories.count >= TodoCategoryHelper.maxCount)
                        .onSubmit {
                            addCategoryTag(newCategoryText)
                        }

                        let canAdd = !newCategoryText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                            && categories.count < TodoCategoryHelper.maxCount
                        if canAdd {
                            Button("添加") {
                                addCategoryTag(newCategoryText)
                            }
                            .buttonStyle(.borderless)
                        }
                    }

                    let existingKeys = Set(categories.map { TodoCategoryHelper.tagKey($0) })
                    let suggestions: [String] = {
                        var seen = existingKeys
                        var list: [String] = []
                        for tag in availableCategories + TodoCategoryHelper.presets {
                            let cleaned = TodoCategoryHelper.normalizeSingle(tag, maxCodePoints: TodoCategoryHelper.maxLength)
                            guard !cleaned.isEmpty else { continue }
                            let key = TodoCategoryHelper.canonicalKey(cleaned)
                            guard !seen.contains(key) else { continue }
                            seen.insert(key)
                            list.append(cleaned)
                            if list.count >= 10 { break }
                        }
                        return list
                    }()
                    if !suggestions.isEmpty && categories.count < TodoCategoryHelper.maxCount {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 6) {
                                ForEach(suggestions, id: \.self) { tag in
                                    Button {
                                        addCategoryTag(tag, fromSuggestion: true)
                                    } label: {
                                        HStack(spacing: 5) {
                                            Circle()
                                                .fill(TodoColors.categoryAccentColor(for: tag))
                                                .frame(width: 7, height: 7)
                                            Text("+ \(tag)")
                                                .font(.caption)
                                        }
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 5)
                                        .background(Color(.secondarySystemBackground), in: Capsule())
                                    }
                                    .buttonStyle(.borderless)
                                }
                            }
                        }
                    }
                }

                Section("子步骤") {
                    ForEach($checklistItems) { $item in
                        HStack {
                            Button {
                                item.isChecked.toggle()
                                isDirty = true
                            } label: {
                                Image(systemName: item.isChecked ? "checkmark.square.fill" : "square")
                                    .foregroundStyle(item.isChecked ? TodoColors.todayGreen : .secondary)
                            }
                            .buttonStyle(.plain)

                            TextField("子步骤", text: Binding(
                                get: { item.displayName },
                                set: { item.displayName = $0; isDirty = true }
                            ))
                            .strikethrough(item.isChecked)

                            Button(role: .destructive) {
                                checklistItems.removeAll { $0.id == item.id }
                                isDirty = true
                            } label: {
                                Image(systemName: "trash")
                                    .foregroundStyle(.secondary)
                            }
                            .buttonStyle(.plain)
                        }
                    }

                    HStack {
                        TextField("新增子步骤…", text: $newChecklistTitle)
                            .submitLabel(.done)
                            .onSubmit { appendChecklistItem() }
                        Button("添加") { appendChecklistItem() }
                            .disabled(newChecklistTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                }

                Section("纯文本备注") {
                    TextEditor(text: Binding(
                        get: { noteText },
                        set: { noteText = $0; isDirty = true }
                    ))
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
                                isDirty = true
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
                    }
                }
            }
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle("待办详情")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(isSaving ? "保存中…" : "保存") {
                        Task { await saveChanges() }
                    }
                    .fontWeight(.semibold)
                    .disabled(isSaving || title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
            .onChange(of: latestTask) { _, updatedTask in
                if !isDirty {
                    syncFromTask(updatedTask)
                }
            }
            .confirmationDialog("确认删除此待办？", isPresented: $isConfirmingDelete, titleVisibility: .visible) {
                Button("删除待办", role: .destructive) {
                    Task { await deleteTask() }
                }
                Button("取消", role: .cancel) {}
            }
            .alert("保存失败", isPresented: Binding(
                get: { errorMessage != nil },
                set: { if !$0 { errorMessage = nil } }
            )) {
                Button("确定", role: .cancel) { errorMessage = nil }
            } message: {
                Text(errorMessage ?? "")
            }
        }
    }

    private func currentDraftSnapshot() -> DraftValues {
        DraftValues(
            title: title,
            isCompleted: isCompleted,
            importance: importance,
            dueDateKey: hasDueDate ? Self.formatDateKey(dueDate) : nil,
            assigneeUid: assigneeUid,
            categories: categories,
            newCategoryText: newCategoryText,
            categoriesDirty: categoriesDirty,
            noteText: noteText,
            checklistItems: checklistItems,
            linkedResources: linkedResources
        )
    }

    private func syncFromTask(_ task: SharedTaskRecord) {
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
        categories = TodoCategoryHelper.readTaskCategories(val?.categories ?? [])
        categoriesDirty = false
        newCategoryText = ""
        noteText = val?.body?.content ?? ""
        checklistItems = val?.checklistItems ?? []
        linkedResources = val?.linkedResources ?? []
        draftBaseVersion = task.version
        isDirty = false
    }

    private func addCategoryTag(_ raw: String, fromSuggestion: Bool = false) {
        let merged = TodoCategoryHelper.mergeNewCategory(existing: categories, rawInput: raw)
        if let error = merged.error {
            errorMessage = error
            return
        }
        if !fromSuggestion {
            newCategoryText = ""
        }
        guard merged.next != categories else { return }
        categories = merged.next
        categoriesDirty = true
        isDirty = true
    }

    private func removeCategoryTag(_ tag: String) {
        let key = TodoCategoryHelper.tagKey(tag)
        let next = categories.filter { TodoCategoryHelper.tagKey($0) != key }
        guard next != categories else { return }
        categories = next
        categoriesDirty = true
        isDirty = true
    }

    private func appendChecklistItem() {
        let trimmed = newChecklistTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        checklistItems.append(
            SharedChecklistItem(
                id: UUID().uuidString.lowercased(),
                displayName: String(trimmed.prefix(500)),
                isChecked: false
            )
        )
        newChecklistTitle = ""
        isDirty = true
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
        isDirty = true
    }

    private func saveChanges() async {
        let trimmedTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedTitle.isEmpty else { return }
        if trimmedTitle.contains("\u{0}") || noteText.contains("\u{0}") {
            errorMessage = "内容包含非法空字符"
            return
        }

        let submittedDraft = currentDraftSnapshot()
        let pendingCategoryRaw = newCategoryText.trimmingCharacters(in: .whitespacesAndNewlines)
        var effectiveCategories = categories
        var effectiveCategoriesDirty = categoriesDirty
        if !pendingCategoryRaw.isEmpty {
            let merged = TodoCategoryHelper.mergeNewCategory(existing: categories, rawInput: pendingCategoryRaw)
            if let error = merged.error {
                errorMessage = error
                return
            }
            effectiveCategories = merged.next
            if effectiveCategories != categories {
                effectiveCategoriesDirty = true
            }
        }
        let cleanedNote = noteText.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanedChecklist = checklistItems.compactMap { item -> SharedChecklistItem? in
            let name = item.displayName.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !name.isEmpty else { return nil }
            let id = item.id.trimmingCharacters(in: .whitespacesAndNewlines)
            return SharedChecklistItem(
                id: id.isEmpty ? UUID().uuidString.lowercased() : id,
                displayName: String(name.prefix(500)),
                isChecked: item.isChecked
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

        let resolvedCategories: [String]? = if !effectiveCategories.isEmpty {
            effectiveCategories
        } else if effectiveCategoriesDirty {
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
            categories: resolvedCategories
        )

        if SharedCopyProjection.exceedsPayloadLimit(value) {
            errorMessage = "待办内容超过 32 KB 单条限制，请精简备注或子步骤"
            return
        }

        isSaving = true
        defer { isSaving = false }

        do {
            let outcome = try await store.mutateTask(
                listId: listId,
                taskId: initialTask.id,
                expectedVersion: draftBaseVersion,
                value: value
            )
            if let saved = outcome.task {
                draftBaseVersion = saved.version
                if currentDraftSnapshot() == submittedDraft {
                    syncFromTask(saved)
                    dismiss()
                } else {
                    // User kept editing while save was in-flight; keep live edits dirty on top of saved version.
                    isDirty = true
                }
            } else {
                dismiss()
            }
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func deleteTask() async {
        isSaving = true
        defer { isSaving = false }
        do {
            _ = try await store.mutateTask(
                listId: listId,
                taskId: initialTask.id,
                expectedVersion: draftBaseVersion,
                value: nil
            )
            onDeleted()
            dismiss()
        } catch {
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
